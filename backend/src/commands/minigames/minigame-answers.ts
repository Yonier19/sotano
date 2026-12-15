import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BotMessage, DiscordButtonComponent } from '../../core/interactionHelper.js';
import {
  extractOfficialAnswerFromResult,
  isIrrelevantSotanoText,
  stripSotanoMarkdown,
} from './sotanoMessageFilter.js';

export { extractOfficialAnswerFromResult, isIrrelevantSotanoText };

export type MinigameType = 'trivia' | 'emoji' | 'pelicula' | 'anime';

export type MinigameDictionary = Record<MinigameType, Record<string, string>>;

export interface MinigameLookupMatch {
  type: MinigameType;
  matchedKey: string;
  answer: string;
  matchMode: 'exact' | 'substring' | 'emoji';
}

export const MINIGAME_TYPES: readonly MinigameType[] = ['trivia', 'emoji', 'pelicula', 'anime'];

export interface MinigameSeedEntry {
  category: MinigameType;
  question: string;
  answer: string;
}

/**
 * Semilla inicial oficial de 25 respuestas reales de SótanoBot (12 originales + 13 trivia),
 * precargada en MongoDB (`MinigameEntry`) al iniciar sin duplicar registros existentes.
 */
export const INITIAL_MINIGAME_SEED: readonly MinigameSeedEntry[] = [
  {
    category: 'pelicula',
    question: 'Un ex-marine parapléjico controla un cuerpo biológico azul en el planeta Pandora.',
    answer: 'Avatar',
  },
  {
    category: 'pelicula',
    question:
      'Un niño es olvidado accidentalmente por su familia en Navidad y defiende su casa de dos ladrones.',
    answer: 'Mi Pobre Angelito',
  },
  {
    category: 'pelicula',
    question:
      'Un arqueólogo aventurero busca reliquias históricas usando un sombrero Fedora y un látigo.',
    answer: 'Indiana Jones',
  },
  {
    category: 'anime',
    question:
      'Dos hermanos alquimistas buscan la Piedra Filosofal tras perder partes de sus cuerpos.',
    answer: 'Fullmetal Alchemist',
  },
  {
    category: 'anime',
    question: 'Un niño sale de su isla para hacer el examen de Cazador y encontrar a su padre.',
    answer: 'Hunter X Hunter',
  },
  {
    category: 'anime',
    question:
      'Cazarrecompensas espaciales viajan en la nave Bebop atrapando criminales por todo el sistema solar.',
    answer: 'Cowboy Bebop',
  },
  {
    category: 'trivia',
    question: '¿Quién pintó La última cena?',
    answer: 'Leonardo Da Vinci',
  },
  {
    category: 'trivia',
    question: '¿Cuál es la moneda oficial del Reino Unido?',
    answer: 'Libra esterlina',
  },
  {
    category: 'trivia',
    question: '¿Cuál es el mamífero más grande del planeta?',
    answer: 'Ballena',
  },
  {
    category: 'trivia',
    question: '¿Quién es el autor de La Odisea?',
    answer: 'Homero',
  },
  {
    category: 'trivia',
    question: '¿Quién descubrió la penicilina?',
    answer: 'Alexander Fleming',
  },
  {
    category: 'trivia',
    question: '¿Cuál es el planeta más grande del sistema solar?',
    answer: 'Júpiter',
  },
  {
    category: 'trivia',
    question: '¿Cuál es el elemento químico cuyo símbolo es Au?',
    answer: 'Oro',
  },
  {
    category: 'trivia',
    question: '¿Cómo se llama el proceso por el que las plantas fabrican su alimento?',
    answer: 'Fotosíntesis',
  },
  {
    category: 'trivia',
    question: '¿Cuántos corazones tiene un pulpo?',
    answer: '3',
  },
  {
    category: 'trivia',
    question: '¿Cuál es el país más grande del mundo en superficie?',
    answer: 'Rusia',
  },
  {
    category: 'trivia',
    question: '¿Cuál es el metal líquido a temperatura ambiente?',
    answer: 'Mercurio',
  },
  {
    category: 'trivia',
    question: '¿Cuántos huesos tiene el cuerpo humano adulto?',
    answer: '206',
  },
  {
    category: 'trivia',
    question: '¿Quién pintó el Guernica?',
    answer: 'Pablo Picasso',
  },
  {
    category: 'trivia',
    question: '¿Qué planeta es conocido como el planeta rojo?',
    answer: 'Marte',
  },
  {
    category: 'trivia',
    question: '¿Cuántos lados tiene un heptágono?',
    answer: '7',
  },
  {
    category: 'trivia',
    question: '¿Cuál es el elemento químico con símbolo Fe?',
    answer: 'Hierro',
  },
  {
    category: 'emoji',
    question: '🦇 🚗 🃏 🌃',
    answer: 'Batman',
  },
  {
    category: 'emoji',
    question: '🦖 🏝️ 🧬 🚙',
    answer: 'Jurassic Park',
  },
  {
    category: 'emoji',
    question: '🏐 🐦‍⬛ 🧡 🤾‍♂️',
    answer: 'Haikyuu',
  },
];

const EMPTY_DICTIONARY: MinigameDictionary = {
  trivia: {},
  emoji: {},
  pelicula: {},
  anime: {},
};

/**
 * Resolves the editable local `minigame-answers.json` path cleanly in both `src/` (tsx/vitest)
 * and compiled `dist/` environments.
 */
export function resolveDefaultMinigameAnswersPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '..', '..', '..', 'data', 'minigames-db.json'),
    path.resolve(process.cwd(), 'data', 'minigames-db.json'),
    path.resolve(process.cwd(), 'backend', 'data', 'minigames-db.json'),
    path.resolve(currentDir, 'minigame-answers.json'),
    path.resolve(currentDir, '..', '..', '..', 'src', 'commands', 'minigames', 'minigame-answers.json'),
    path.resolve(process.cwd(), 'src', 'commands', 'minigames', 'minigame-answers.json'),
    path.resolve(process.cwd(), 'backend', 'src', 'commands', 'minigames', 'minigame-answers.json'),
  ];
  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0]!;
}

function sanitizeDictionary(raw: unknown): MinigameDictionary {
  const result: MinigameDictionary = {
    trivia: {},
    emoji: {},
    pelicula: {},
    anime: {},
  };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return result;
  }
  const obj = raw as Record<string, unknown>;
  for (const type of MINIGAME_TYPES) {
    const section = obj[type];
    if (typeof section === 'object' && section !== null && !Array.isArray(section)) {
      for (const [k, v] of Object.entries(section as Record<string, unknown>)) {
        if (typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim()) {
          result[type][k.trim()] = v.trim();
        }
      }
    }
  }
  return result;
}

export function loadMinigameDictionarySync(
  filePath: string = resolveDefaultMinigameAnswersPath(),
): MinigameDictionary {
  try {
    const content = fsSync.readFileSync(filePath, 'utf8');
    return sanitizeDictionary(JSON.parse(content));
  } catch {
    return structuredClone(EMPTY_DICTIONARY);
  }
}

/**
 * Editable local JSON store backed by `minigame-answers.json`.
 * Keeps an in-memory cache synchronized with disk for instant lookups and live UI editing.
 */
export class MinigameDictionaryStore {
  public readonly filePath: string;
  private readonly disableDiskPersistence: boolean;
  private dictionary: MinigameDictionary;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    options: {
      filePath?: string;
      initialDictionary?: MinigameDictionary;
      disableDiskPersistence?: boolean;
    } = {},
  ) {
    this.filePath = options.filePath ?? resolveDefaultMinigameAnswersPath();
    this.disableDiskPersistence = options.disableDiskPersistence ?? false;
    this.dictionary = options.initialDictionary
      ? sanitizeDictionary(options.initialDictionary)
      : loadMinigameDictionarySync(this.filePath);
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(op, op);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persistAtomic(): Promise<void> {
    if (this.disableDiskPersistence) return;
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tempPath, `${JSON.stringify(this.dictionary, null, 2)}\n`, 'utf8');
    await fs.rename(tempPath, this.filePath);
  }

  getAll(): MinigameDictionary {
    return structuredClone(this.dictionary);
  }

  getCategory(type: MinigameType): Record<string, string> {
    return { ...(this.dictionary[type] ?? {}) };
  }

  /**
   * Direct read-only reference for zero-copy hot lookups inside event handlers.
   */
  getLiveRef(): MinigameDictionary {
    return this.dictionary;
  }

  reload(): MinigameDictionary {
    this.dictionary = loadMinigameDictionarySync(this.filePath);
    return this.getAll();
  }

  /**
   * Hydrates entries loaded from MongoDB (`MinigameEntry` collection) into the live cache.
   */
  hydrateFromEntries(
    entries: Array<{ category: MinigameType; question: string; answer: string }>,
  ): void {
    const next: MinigameDictionary = {
      trivia: {},
      emoji: {},
      pelicula: {},
      anime: {},
    };
    for (const entry of entries) {
      if (!MINIGAME_TYPES.includes(entry.category)) continue;
      const q = entry.question?.trim();
      const a = entry.answer?.trim();
      if (q && a) {
        next[entry.category][q] = a;
      }
    }
    for (const type of MINIGAME_TYPES) {
      this.dictionary[type] = next[type];
    }
  }

  async upsertEntry(
    type: MinigameType,
    question: string,
    answer: string,
    previousQuestion?: string,
  ): Promise<MinigameDictionary> {
    const cleanQ = question.trim();
    const cleanA = answer.trim();
    if (!cleanQ || !cleanA) {
      throw new Error('La pregunta y la respuesta deben ser textos no vacíos');
    }

    return this.enqueue(async () => {
      if (previousQuestion && previousQuestion.trim() && previousQuestion.trim() !== cleanQ) {
        delete this.dictionary[type][previousQuestion.trim()];
      }
      this.dictionary[type][cleanQ] = cleanA;
      await this.persistAtomic();
      return this.getAll();
    });
  }

  async deleteEntry(type: MinigameType, question: string): Promise<MinigameDictionary> {
    const cleanQ = question.trim();
    return this.enqueue(async () => {
      delete this.dictionary[type][cleanQ];
      await this.persistAtomic();
      return this.getAll();
    });
  }
}

export const defaultMinigameDictionaryStore = new MinigameDictionaryStore();

/**
 * Diccionario estático cargado desde `minigame-answers.json`.
 */
export const MINIGAME_ANSWERS: MinigameDictionary = defaultMinigameDictionaryStore.getLiveRef();

export function stripMinigameMarkdown(text: string): string {
  return stripSotanoMarkdown(text);
}

/**
 * Normalizes text for resilient dictionary lookup:
 * strips markdown, lowercases, removes diacritics/accents, collapses whitespace,
 * and trims outer punctuation.
 */
export function normalizeMinigameText(text: string): string {
  return stripMinigameMarkdown(text)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[¿?¡!.,:;"'()[\]{}—–-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes an emoji sequence by stripping variation selectors (\uFE0F) and whitespace.
 */
export function normalizeEmojiSequence(text: string): string {
  return stripMinigameMarkdown(text)
    .replace(/\uFE0F/g, '')
    .replace(/\s+/g, '')
    .trim();
}

/**
 * Computes the indexed `normalizedQuestion` key used in MongoDB `MinigameEntry`.
 */
export function normalizeMinigameKey(type: MinigameType, question: string): string {
  return type === 'emoji' ? normalizeEmojiSequence(question) : normalizeMinigameText(question);
}

/**
 * Extracts combined raw text from Discord message content and all embed parts
 * (`content`, `embed.title`, `embed.description`, `embed.fields`, `embed.footer`).
 */
export function extractMinigameRawText(message: BotMessage | null | undefined): string {
  if (!message) return '';
  const parts: string[] = [];
  if (message.content) parts.push(message.content);
  for (const embed of message.embeds ?? []) {
    if (embed.title) parts.push(embed.title);
    if (embed.description) parts.push(embed.description);
    for (const field of embed.fields ?? []) {
      const name = field.name?.trim() ?? '';
      const value = field.value?.trim() ?? '';
      if (name && value) parts.push(`${name.replace(/:+$/, '')}: ${value}`);
      else if (name) parts.push(name);
      else if (value) parts.push(value);
    }
    if (embed.footer?.text) parts.push(embed.footer.text);
  }
  return parts.join('\n').trim();
}

/**
 * Returns `true` when a SótanoBot message is an irrelevant economy/other command response
 * (e.g. `trabajaste en EL SÓTANO`, `Cofre Misterioso`, `Guardaste`, `Retiraste`,
 * `Finanzas de`, `Sacaste`, `recompensa diaria`, `¡Correcto` without `Era ...`,
 * or `Sotcoins` without `Era ...`) that must be silently ignored by the minigame listener,
 * `DiagnosticEngine`, and `LiveLogStore`.
 */
export function isIrrelevantSotanoMessage(message: BotMessage | null | undefined): boolean {
  if (!message) return false;
  const raw = extractMinigameRawText(message);
  if (!raw) return false;

  if (extractOfficialAnswerFromResult(raw) !== null) {
    return false;
  }

  if (parseSotanoMinigameMessage(message) !== null) {
    return false;
  }

  const embedTitlesNorm = normalizeMinigameText(
    (message.embeds ?? []).map((e) => e.title ?? '').join(' '),
  );
  const hasMinigamePromptTitle = /\b(trivia|emojis?|peliculas?|animes?|adivina)\b/i.test(
    embedTitlesNorm,
  );

  return isIrrelevantSotanoText(raw, { isMinigamePrompt: hasMinigamePromptTitle });
}

/**
 * Parses exact SótanoBot minigame prompt formats from `content` and/or `embeds`:
 * - Película: `🎬 Adivina la Película` -> text after `🔎 Pista:`
 * - Anime: `📺 Adivina el Anime` -> text after `🔎 Pista:`
 * - Trivia: `🌍 Trivia de Cultura General` -> text after `Pregunta:`
 * - Emoji: `🕵️ Adivina por Emojis` -> emoji line before `⏳ Escribe tu respuesta`
 */
export function parseSotanoMinigameMessage(
  message: BotMessage | null | undefined,
): { category: MinigameType; question: string } | null {
  if (!message) return null;
  const raw = extractMinigameRawText(message);
  if (!raw) return null;

  const clean = stripMinigameMarkdown(raw);
  const norm = normalizeMinigameText(clean);

  const isPelicula = /adivina\s+la\s+pelicula/i.test(norm);
  const isAnime = /adivina\s+el\s+anime/i.test(norm);
  const isTrivia = /trivia\s+de\s+cultura\s+general/i.test(norm);
  const isEmoji = /adivina\s+por\s+emojis?/i.test(norm);

  const trimTrailingPromptFooter = (text: string): string => {
    const lines = text.split(/\r?\n/).map((l) => l.trim());
    const kept: string[] = [];
    for (const line of lines) {
      if (!line) continue;
      if (
        /^(?:⏳|escribe\s+tu\s+respuesta|tienes\s+\d+|responde\s+en|recompensa|premio)/i.test(
          normalizeMinigameText(line),
        ) ||
        line.startsWith('⏳')
      ) {
        break;
      }
      kept.push(line);
    }
    return kept.join(' ').replace(/\s+/g, ' ').trim();
  };

  if (isPelicula || isAnime) {
    const category: MinigameType = isPelicula ? 'pelicula' : 'anime';
    const pistaMatch = clean.match(/(?:🔎\s*)?pista\s*:+\s*([\s\S]+)/i);
    if (pistaMatch?.[1]) {
      const extracted = trimTrailingPromptFooter(pistaMatch[1]);
      if (extracted) return { category, question: extracted };
    }
  }

  if (isTrivia) {
    const qMatch = clean.match(/pregunta\s*:+\s*([\s\S]+)/i);
    if (qMatch?.[1]) {
      const extracted = trimTrailingPromptFooter(qMatch[1]);
      if (extracted) return { category: 'trivia', question: extracted };
    }
  }

  if (isEmoji) {
    const lines = clean
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const footerIdx = lines.findIndex(
      (l) => l.includes('⏳') || /escribe\s+tu\s+respuesta/i.test(normalizeMinigameText(l)),
    );
    const headerIdx = lines.findIndex((l) =>
      /adivina\s+por\s+emojis?/i.test(normalizeMinigameText(l)),
    );

    const start = headerIdx >= 0 ? headerIdx + 1 : 0;
    const end = footerIdx > start ? footerIdx : lines.length;
    const bodyLines = lines.slice(start, end).filter((l) => {
      const ln = normalizeMinigameText(l);
      return !/^(?:tienes\s+\d+|recompensa|premio|pista:?$)/i.test(ln);
    });

    if (bodyLines.length > 0) {
      // Pick the line right before `⏳ Escribe tu respuesta` (or join if single emoji block)
      const emojiLine =
        footerIdx > start ? bodyLines[bodyLines.length - 1]! : bodyLines.join(' ').trim();
      const cleanedEmoji = emojiLine.replace(/^(?:🔎\s*)?(?:pista|emojis?)\s*:\s*/i, '').trim();
      if (cleanedEmoji) {
        return { category: 'emoji', question: cleanedEmoji };
      }
    }
  }

  return null;
}

/**
 * Detects whether a message is a round result / closure / cooldown message
 * (so we never try to answer or log finished rounds as missing questions).
 */
export function isMinigameResultMessage(text: string): boolean {
  if (extractOfficialAnswerFromResult(text) !== null) {
    return true;
  }
  const normalized = normalizeMinigameText(text);
  if (!normalized) return false;
  return /\b(correcto|incorrecto|fallaste|excelente|acertaste|acerto|ganador|ganadora|ganaste|gano|punto para|tiempo agotado|se acabo el tiempo|tiempo terminado|nadie acerto|la respuesta era|respuesta correcta|ya hay un minijuego|espera .* para)\b/i.test(
    normalized,
  );
}

/**
 * Infers which SótanoBotAPP minigame a Discord message belongs to, or null if unrelated.
 */
export function detectMinigameType(message: BotMessage | null | undefined): MinigameType | null {
  if (!message) return null;

  const parsedExact = parseSotanoMinigameMessage(message);
  if (parsedExact) {
    return parsedExact.category;
  }

  if (isIrrelevantSotanoMessage(message)) {
    return null;
  }

  const titles = (message.embeds ?? [])
    .map((e) => e.title ?? '')
    .join(' ')
    .trim();
  const normalizedTitles = normalizeMinigameText(titles);

  if (/\btrivia\b/.test(normalizedTitles)) return 'trivia';
  if (/\bemojis?\b/.test(normalizedTitles)) return 'emoji';
  if (/\bpeliculas?\b/.test(normalizedTitles)) return 'pelicula';
  if (/\banimes?\b/.test(normalizedTitles)) return 'anime';

  const fullNormalized = normalizeMinigameText(extractMinigameRawText(message));
  if (!fullNormalized) return null;

  const hasMinigameContext =
    /adivina|tienes \d+\s*(s|seg|segundos)|responde|minijuego|pregunta|pista|sinopsis|gana .* sotcoins|punto/.test(
      fullNormalized,
    ) || Boolean(message.embeds && message.embeds.length > 0);

  if (!hasMinigameContext) {
    return null;
  }

  if (/\btrivia\b|pregunta de trivia/.test(fullNormalized)) return 'trivia';
  if (/\bemojis?\b/.test(fullNormalized)) return 'emoji';
  if (/\bpeliculas?\b/.test(fullNormalized)) return 'pelicula';
  if (/\banimes?\b/.test(fullNormalized)) return 'anime';

  return null;
}

/**
 * Extracts the cleanest question/clue string from a minigame message for lookup,
 * Gemini fallback, passive auto-learning, and Terminal 3 diagnostics.
 */
export function extractMinigameQuestionText(message: BotMessage | null | undefined): string {
  if (!message) return '';

  const parsedExact = parseSotanoMinigameMessage(message);
  if (parsedExact?.question) {
    return parsedExact.question;
  }

  for (const embed of message.embeds ?? []) {
    if (embed.description && embed.description.trim().length > 0) {
      return stripMinigameMarkdown(embed.description).trim();
    }
    for (const field of embed.fields ?? []) {
      const nameNorm = normalizeMinigameText(field.name ?? '');
      if (/pregunta|pista|emoji|sinopsis|acertijo|clave/.test(nameNorm) && field.value?.trim()) {
        return stripMinigameMarkdown(field.value).trim();
      }
    }
    if (embed.fields && embed.fields.length > 0 && embed.fields[0]?.value?.trim()) {
      return stripMinigameMarkdown(embed.fields[0].value).trim();
    }
    if (embed.title && embed.title.trim().length > 0) {
      return stripMinigameMarkdown(embed.title).trim();
    }
  }

  return stripMinigameMarkdown(message.content ?? '').trim();
}

/**
 * Finds the option button whose `label` matches the expected trivia/minigame answer
 * (accent-insensitive, Markdown-insensitive, and ignoring common option prefixes like `A) ` or `1. `).
 */
export function findMatchingAnswerButton(
  buttons: DiscordButtonComponent[],
  answer: string,
): DiscordButtonComponent | null {
  const targetNorm = normalizeMinigameText(answer);
  if (!targetNorm) return null;

  const stripOptionPrefix = (raw: string): string =>
    raw.replace(/^\s*(?:[A-Za-z]|[1-9])\s*[).:\-–]\s*/, '').trim();

  // Pass 1: exact normalized label match (with or without option prefix)
  for (const btn of buttons) {
    if (btn.disabled === true) continue;
    const rawLabel = btn.label ?? '';
    const normFull = normalizeMinigameText(rawLabel);
    const normStripped = normalizeMinigameText(stripOptionPrefix(rawLabel));
    if (normFull === targetNorm || normStripped === targetNorm) {
      return btn;
    }
  }

  // Pass 2: containment match (e.g. button label has emoji or extra parenthetical info)
  for (const btn of buttons) {
    if (btn.disabled === true) continue;
    const normStripped = normalizeMinigameText(stripOptionPrefix(btn.label ?? ''));
    if (!normStripped) continue;
    if (
      normStripped.includes(targetNorm) ||
      (normStripped.length >= 2 && targetNorm.includes(normStripped))
    ) {
      return btn;
    }
  }

  return null;
}

function buildCandidateSegments(messageOrText: string | BotMessage): string[] {
  if (typeof messageOrText === 'string') {
    const raw = messageOrText.trim();
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return Array.from(new Set([raw, ...lines]));
  }

  const segments: string[] = [];
  const parsedExact = parseSotanoMinigameMessage(messageOrText);
  if (parsedExact?.question) segments.push(parsedExact.question);
  const full = extractMinigameRawText(messageOrText);
  if (full) segments.push(full);
  if (messageOrText.content?.trim()) segments.push(messageOrText.content.trim());
  for (const embed of messageOrText.embeds ?? []) {
    if (embed.description?.trim()) segments.push(embed.description.trim());
    if (embed.title?.trim()) segments.push(embed.title.trim());
    for (const field of embed.fields ?? []) {
      if (field.value?.trim()) segments.push(field.value.trim());
      if (field.name?.trim()) segments.push(field.name.trim());
    }
  }

  const expanded: string[] = [];
  for (const seg of segments) {
    expanded.push(seg);
    for (const line of seg.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) expanded.push(trimmed);
    }
  }
  return Array.from(new Set(expanded));
}

/**
 * Looks up a minigame message or raw text against the editable JSON dictionary.
 * Priority:
 * 1. Exact normalized match within preferred/detected category
 * 2. Emoji sequence match (for `emoji`)
 * 3. Longest-key substring match
 */
export function findMinigameAnswer(
  messageOrText: string | BotMessage,
  preferredType?: MinigameType | null,
  dictionary: MinigameDictionary = defaultMinigameDictionaryStore.getLiveRef(),
): MinigameLookupMatch | null {
  const segments = buildCandidateSegments(messageOrText);
  if (segments.length === 0) return null;

  const detected =
    preferredType ??
    (typeof messageOrText === 'string' ? null : detectMinigameType(messageOrText));

  const allTypes: MinigameType[] = ['trivia', 'emoji', 'pelicula', 'anime'];
  const orderedTypes: MinigameType[] = detected
    ? [detected, ...allTypes.filter((t) => t !== detected)]
    : allTypes;

  const normalizedSegments = segments.map((s) => normalizeMinigameText(s)).filter(Boolean);
  const emojiSegments = segments.map((s) => normalizeEmojiSequence(s)).filter(Boolean);

  // Pass 1: Exact normalized match
  for (const type of orderedTypes) {
    const entries = Object.entries(dictionary[type] ?? {});
    for (const [key, answer] of entries) {
      if (type === 'emoji') {
        const keyEmoji = normalizeEmojiSequence(key);
        if (keyEmoji && emojiSegments.some((seg) => seg === keyEmoji)) {
          return { type, matchedKey: key, answer, matchMode: 'exact' };
        }
      }
      const normKey = normalizeMinigameText(key);
      if (normKey && normalizedSegments.some((seg) => seg === normKey)) {
        return { type, matchedKey: key, answer, matchMode: 'exact' };
      }
    }
  }

  // Pass 2: Emoji containment match (handles embeds like "Adivina la película: 🦁 👑 (20s)")
  for (const type of orderedTypes) {
    if (type !== 'emoji') continue;
    const entries = Object.entries(dictionary.emoji ?? {}).sort(
      (a, b) => normalizeEmojiSequence(b[0]).length - normalizeEmojiSequence(a[0]).length,
    );
    for (const [key, answer] of entries) {
      const keyEmoji = normalizeEmojiSequence(key);
      if (keyEmoji.length >= 2 && emojiSegments.some((seg) => seg.includes(keyEmoji))) {
        return { type: 'emoji', matchedKey: key, answer, matchMode: 'emoji' };
      }
    }
  }

  // Pass 3: Substring containment match (longest key first to avoid short false positives)
  for (const type of orderedTypes) {
    if (type === 'emoji') continue;
    const entries = Object.entries(dictionary[type] ?? {})
      .map(([key, answer]) => ({ key, answer, normKey: normalizeMinigameText(key) }))
      .filter((item) => item.normKey.length >= 6)
      .sort((a, b) => b.normKey.length - a.normKey.length);

    for (const item of entries) {
      if (normalizedSegments.some((seg) => seg.includes(item.normKey))) {
        return { type, matchedKey: item.key, answer: item.answer, matchMode: 'substring' };
      }
    }
  }

  return null;
}
