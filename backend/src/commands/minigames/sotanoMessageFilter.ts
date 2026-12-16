/**
 * Pure, zero-dependency helpers for SótanoBot minigame result extraction
 * and early filtering of irrelevant SótanoBot economy/other messages.
 *
 * Shared across `minigame-answers.ts`, `minigameCommand.ts`,
 * `DiagnosticEngine`, `LiveLogStore`, and `NetworkMissionManager`
 * without introducing circular imports.
 */

export function stripSotanoMarkdown(text: string): string {
  return text.replace(/^[ \t]*#{1,6}\s+/gm, '').replace(/[*_`~>|]/g, '');
}

function normalizeForFilter(text: string): string {
  return stripSotanoMarkdown(text)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts the official answer from a SótanoBot result message (case-insensitive), matching:
 * - `⏰ Tiempo agotado. Era Homero.` -> `Homero`
 * - `❌ Incorrecto. La película era Coco.` -> `Coco`
 * - `❌ Incorrecto. Era Leonardo Da Vinci.` -> `Leonardo Da Vinci`
 * - `❌ Fallaste. El anime era Hunter X Hunter.` -> `Hunter X Hunter`
 * - `🎉 ¡Excelente ...! Era Jurassic Park (+5,211 Sotcoins).` -> `Jurassic Park`
 * - `Era Mercurio (+` -> `Mercurio`
 */
export function extractOfficialAnswerFromResult(rawText: string): string | null {
  if (!rawText || !rawText.trim()) return null;
  const clean = stripSotanoMarkdown(rawText);
  const norm = normalizeForFilter(clean);

  // Never treat a trivia/minigame question containing the Spanish word "era" (e.g. "¿En qué era...")
  // as an official result unless a clear result banner is also present.
  const hasResultSignal =
    /\b(tiempo\s+agotado|se\s+acabo\s+el\s+tiempo|tiempo\s+terminado|incorrecto|fallaste|excelente|acertaste|correcto|nadie\s+acerto|la\s+respuesta\s+era|la\s+pelicula\s+era|el\s+anime\s+era)\b/i.test(
      norm,
    );
  const looksLikeOpenQuestion =
    (/[¿?]/.test(clean) || /\b(?:pregunta|pista)\s*:/i.test(norm)) && !hasResultSignal;
  if (looksLikeOpenQuestion) {
    return null;
  }

  const match =
    (hasResultSignal ? clean.match(/\bera\s+([^.(\r\n]+)/i) : null) ??
    clean.match(
      /(?:^|[.!?:,;¡¿—–\-⏰❌🎉🏆✅\n]\s*)(?:(?:la\s+)?(?:respuesta|pel[ií]cula|serie|canci[oó]n|palabra|frase|obra)|(?:el\s+)?(?:anime|personaje|emoji|juego|pa[ií]s|planeta|elemento|autor|artista))?\s*\bera\s+([^.(\r\n]+)/i,
    );
  if (!match?.[1]) return null;

  let extracted = match[1].trim();
  // Strip trailing parenthetical reward/info e.g. "(+5,211 Sotcoins).", "(+..." or "(extra)"
  extracted = extracted.replace(/\s*\([^)]*\)?\s*[.!¡]*\s*$/g, '');
  // Strip trailing periods, exclamation marks, or stray parentheses
  extracted = extracted.replace(/[.!¡()]+\s*$/g, '');
  // Strip surrounding quotes or parentheses if any
  extracted = extracted.replace(/^["'«»(]+|["'«»)]+$/g, '').replace(/\s+/g, ' ').trim();

  if (!extracted || extracted.length > 120) return null;
  return extracted;
}

/**
 * Explicit SótanoBot economy and non-minigame response phrases that must be ignored silently
 * when no `Era <respuesta>` official-answer pattern is present.
 */
const EXPLICIT_IRRELEVANT_SOTANO_PATTERNS: readonly RegExp[] = [
  /trabajaste\s+en\s+el\s+sotano/i,
  /cofre\s+misterioso/i,
  /\bguardaste\b/i,
  /\bretiraste\b/i,
  /\bfinanzas\s+de\b/i,
  /\bsacaste\b/i,
  /recompensa\s+diaria/i,
];

const CORRECTO_WITHOUT_ERA_PATTERN = /(?:^|[\s✅🎉🏆])¡\s*correcto\b|(?:^|[\s✅🎉🏆])correcto!/i;

/**
 * Matches finished SótanoBot minigame result banners so we NEVER attempt to answer
 * an edited or completed round (`MESSAGE_UPDATE` / `MESSAGE_CREATE`).
 */
const FINISHED_MINIGAME_RESULT_PATTERN =
  /\b(tiempo\s+agotado|se\s+acabo\s+el\s+tiempo|tiempo\s+terminado|excelente|acertaste|correcto|incorrecto|fallaste)\b/i;

export function isFinishedMinigameResultText(rawText: string): boolean {
  if (!rawText || !rawText.trim()) return false;
  if (extractOfficialAnswerFromResult(rawText) !== null) {
    return true;
  }
  const norm = normalizeForFilter(rawText);
  if (!norm) return false;
  return FINISHED_MINIGAME_RESULT_PATTERN.test(norm);
}

/**
 * Parses SótanoBot cooldown responses such as:
 * `⏳ @Yonier, debes esperar 4m 34s para volver a usar este comando`
 * `⏳ @User debes esperar 45s para volver a usar este comando`
 * `⏳ @User, debes esperar 1h 2m 10s para volver a usar este comando`
 *
 * Returns remaining milliseconds with a +3 second safety margin:
 * `(hours * 3600 + minutes * 60 + seconds + 3) * 1000` (i.e. `(X * 60 + Y + 3) * 1000` for `Xm Ys`).
 */
export function parseSotanoCooldownMs(rawText: string): number | null {
  if (!rawText || !rawText.trim()) return null;
  const norm = normalizeForFilter(rawText);
  if (!norm) return null;

  const phraseMatch = norm.match(
    /debes\s+esperar\s+([^.\n]+?)(?:\s+para\s+volver\s+a\s+usar|\s+para\s+usar|\s+antes\s+de|$)/i,
  );
  if (!phraseMatch?.[1]) return null;

  const durationChunk = phraseMatch[1];
  let totalSec = 0;
  let matched = false;

  const unitRegex =
    /(\d+)\s*(?:(h|hr|hrs|hora|horas)|(m|min|mins|minuto|minutos)|(s|sec|secs|seg|segs|segundo|segundos))\b/gi;
  let m: RegExpExecArray | null;
  while ((m = unitRegex.exec(durationChunk)) !== null) {
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val < 0) continue;
    if (m[2]) {
      totalSec += val * 3600;
      matched = true;
    } else if (m[3]) {
      totalSec += val * 60;
      matched = true;
    } else if (m[4]) {
      totalSec += val;
      matched = true;
    }
  }

  if (!matched || totalSec <= 0) return null;
  return (totalSec + 3) * 1000;
}

/**
 * Returns `true` if `rawText` matches an explicit SótanoBot economy / non-minigame response
 * (e.g. `trabajaste en EL SÓTANO`, `Cofre Misterioso`, `Guardaste`, `Retiraste`,
 * `Finanzas de`, `Sacaste`, `recompensa diaria`, `¡Correcto` without `Era ...`,
 * or `Sotcoins` without `Era ...` and not a minigame prompt).
 *
 * Always returns `false` if the text contains a valid `Era <respuesta>` pattern
 * so auto-learning is never suppressed.
 */
export function isIrrelevantSotanoText(
  rawText: string,
  options: {
    allowStructuredCommandLog?: boolean;
    isMinigamePrompt?: boolean;
  } = {},
): boolean {
  if (!rawText || !rawText.trim()) return false;

  // Never filter messages carrying an official minigame answer ("Era <respuesta>")
  if (extractOfficialAnswerFromResult(rawText) !== null) {
    return false;
  }

  const clean = stripSotanoMarkdown(rawText);
  const norm = normalizeForFilter(clean);
  if (!norm) return false;

  if (EXPLICIT_IRRELEVANT_SOTANO_PATTERNS.some((pattern) => pattern.test(norm))) {
    return true;
  }

  if (CORRECTO_WITHOUT_ERA_PATTERN.test(clean)) {
    return true;
  }

  if (options.isMinigamePrompt) {
    return false;
  }

  if (!options.allowStructuredCommandLog && /\bsotcoins\b/i.test(norm)) {
    return true;
  }

  return false;
}
