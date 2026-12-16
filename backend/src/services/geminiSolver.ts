import { GoogleGenAI } from '@google/genai';
import { normalizeMinigameText, type MinigameType } from '../commands/minigames/minigame-answers.js';

export const GEMINI_MINIGAME_MODEL = 'gemini-2.5-flash';
export const GEMINI_FALLBACK_MODELS: readonly string[] = [
  'gemini-2.5-flash-lite',
];
export const DEFAULT_GEMINI_TIMEOUT_MS = 8_000;

export interface GeminiMinigameSolveParams {
  category: MinigameType;
  question: string;
  options?: string[];
  timeoutMs?: number;
  apiKey?: string;
  /** Optional custom client for deterministic unit tests. */
  client?: Pick<GoogleGenAI, 'models'>;
}

export interface GeminiMinigameSolveResult {
  answer: string | null;
  error?: string;
  skipped?: boolean;
}

export type GeminiMinigameSolverFn = (
  params: GeminiMinigameSolveParams,
) => Promise<GeminiMinigameSolveResult>;

const CATEGORY_LABELS: Record<MinigameType, string> = {
  trivia: 'trivia (cultura general / preguntas y respuestas)',
  emoji: 'adivina el emoji (película, serie, canción, personaje o concepto representado por emojis)',
  pelicula: 'adivina la película',
  anime: 'adivina el anime',
};

let cachedClientKey = '';
let cachedClient: GoogleGenAI | null = null;
let preferredWorkingModel: string | null = null;

function isModelNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /NOT_FOUND|404|no longer available|not found/i.test(msg);
}

function getOrCreateGeminiClient(apiKey: string): GoogleGenAI {
  if (cachedClient && cachedClientKey === apiKey) {
    return cachedClient;
  }
  cachedClient = new GoogleGenAI({ apiKey });
  cachedClientKey = apiKey;
  return cachedClient;
}

export function buildGeminiMinigamePrompt(params: {
  category: MinigameType;
  question: string;
  options?: string[];
}): string {
  const categoryDesc = CATEGORY_LABELS[params.category] ?? params.category;
  const cleanOptions = (params.options ?? []).map((o) => o.trim()).filter((o) => o.length > 0);

  const lines: string[] = [
    `Estás jugando un minijuego de Discord de categoría: ${categoryDesc}.`,
    'Responde ÚNICAMENTE con la respuesta exacta.',
    'NO incluyas explicaciones, saludos, comillas, viñetas, Markdown, puntos finales ni texto adicional.',
  ];

  if (cleanOptions.length > 0) {
    lines.push(
      'El mensaje tiene botones con opciones. DEBES responder EXACTAMENTE con el texto de una sola de estas opciones (cópialo idéntico):',
    );
    for (const opt of cleanOptions) {
      lines.push(`- ${opt}`);
    }
  }

  lines.push('', `Pregunta o pista: ${params.question.trim()}`);
  return lines.join('\n');
}

/**
 * Strips extra formatting, quotes, prefixes, and trailing punctuation from Gemini output,
 * snapping to the exact button option label when `options` are provided.
 */
export function cleanGeminiMinigameAnswer(rawText: string, options?: string[]): string | null {
  const firstLine = rawText
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```/g, ''))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  if (!firstLine) return null;

  const stripped = firstLine
    .replace(/^(?:respuesta|answer|opci[oó]n)\s*[:\-]\s*/i, '')
    .replace(/^[-*•\d.)\s]+(?=[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9])/u, '')
    .replace(/^["'`«»]+|["'`«»]+$/g, '')
    .replace(/[.。!¡]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!stripped) return null;

  const cleanOptions = (options ?? []).map((o) => o.trim()).filter((o) => o.length > 0);
  if (cleanOptions.length > 0) {
    const normStripped = normalizeMinigameText(stripped);
    const exactOpt = cleanOptions.find((opt) => normalizeMinigameText(opt) === normStripped);
    if (exactOpt) return exactOpt;

    const containedOpt = cleanOptions.find((opt) => {
      const normOpt = normalizeMinigameText(opt);
      return (
        normOpt.length >= 2 &&
        (normStripped.includes(normOpt) || normOpt.includes(normStripped))
      );
    });
    if (containedOpt) return containedOpt;
  }

  return stripped;
}

export function isGeminiConfigured(apiKeyOverride?: string): boolean {
  return Boolean((apiKeyOverride ?? process.env.GEMINI_API_KEY ?? '').trim());
}

/**
 * Solves an unknown Discord minigame question using Gemini (`gemini-2.5-flash`) with a strict
 * answer-only prompt and a short timeout (default 8s).
 * Always fault-tolerant: never throws unhandled exceptions.
 */
export async function solveMinigameWithGeminiDetailed(
  params: GeminiMinigameSolveParams,
): Promise<GeminiMinigameSolveResult> {
  const apiKey = (params.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
  if (!apiKey && !params.client) {
    return { answer: null, skipped: true };
  }

  const question = params.question.trim();
  if (!question) {
    return { answer: null, skipped: true };
  }

  const timeoutMs = Math.max(500, params.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS);
  const prompt = buildGeminiMinigamePrompt({
    category: params.category,
    question,
    options: params.options,
  });

  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    const client = params.client ?? getOrCreateGeminiClient(apiKey);
    const configuredPrimary =
      process.env.GEMINI_MODEL?.trim() || preferredWorkingModel || GEMINI_MINIGAME_MODEL;
    const candidateModels = params.client
      ? [GEMINI_MINIGAME_MODEL]
      : Array.from(new Set([configuredPrimary, GEMINI_MINIGAME_MODEL, ...GEMINI_FALLBACK_MODELS]));

    const runWithModelFallback = async () => {
      let lastError: unknown = null;
      for (let i = 0; i < candidateModels.length; i += 1) {
        const modelName = candidateModels[i]!;
        try {
          const res = await client.models.generateContent({
            model: modelName,
            contents: prompt,
            config: {
              temperature: 0.1,
              maxOutputTokens: 128,
              ...(!params.client && modelName.startsWith('gemini-2.5-')
                ? { thinkingConfig: { thinkingBudget: 0 } }
                : {}),
            },
          });
          if (!params.client) {
            preferredWorkingModel = modelName;
          }
          return res;
        } catch (err) {
          lastError = err;
          if (!params.client && isModelNotFoundError(err) && i < candidateModels.length - 1) {
            continue;
          }
          throw err;
        }
      }
      throw lastError ?? new Error('No Gemini model available');
    };

    const response = await Promise.race([
      runWithModelFallback(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Gemini timeout (${Math.round(timeoutMs / 1000)}s)`));
        }, timeoutMs);
      }),
    ]);

    const rawText = typeof response?.text === 'string' ? response.text : '';
    const cleaned = cleanGeminiMinigameAnswer(rawText, params.options);
    if (!cleaned) {
      return { answer: null, error: 'Gemini devolvió una respuesta vacía' };
    }
    return { answer: cleaned };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { answer: null, error: message };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Convenience wrapper returning the exact answer string or `null` if unavailable/failed.
 */
export async function solveMinigameWithGemini(
  params: GeminiMinigameSolveParams,
): Promise<string | null> {
  const result = await solveMinigameWithGeminiDetailed(params);
  return result.answer;
}
