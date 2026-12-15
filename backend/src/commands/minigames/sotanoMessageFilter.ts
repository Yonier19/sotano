/**
 * Pure, zero-dependency helpers for SótanoBot minigame result extraction
 * and early filtering of irrelevant SótanoBot economy/other messages.
 *
 * Shared across `minigame-answers.ts`, `minigameCommand.ts`,
 * `DiagnosticEngine`, `LiveLogStore`, and `NetworkMissionManager`
 * without introducing circular imports.
 */

export function stripSotanoMarkdown(text: string): string {
  return text.replace(/[*_`~>|]/g, '');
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
 * Extracts the official answer from a SótanoBot result message matching `Era <respuesta>.`
 * or `Era <respuesta> (+...)`, e.g.:
 * - `⏰ Tiempo agotado. Era Homero.` -> `Homero`
 * - `❌ Incorrecto. Era Leonardo Da Vinci.` -> `Leonardo Da Vinci`
 * - `❌ Fallaste. Era Hunter X Hunter.` -> `Hunter X Hunter`
 * - `🎉 ¡Excelente ...! Era Jurassic Park (+5,211 Sotcoins).` -> `Jurassic Park`
 * - `Era Mercurio (+` -> `Mercurio`
 */
export function extractOfficialAnswerFromResult(rawText: string): string | null {
  if (!rawText || !rawText.trim()) return null;
  const clean = stripSotanoMarkdown(rawText);

  const match =
    clean.match(/(?:^|[.!?:,;¡¿—–\-⏰❌🎉🏆✅\n]\s*)(?:la\s+respuesta\s+)?era\s+([^\r\n]+)/i) ??
    clean.match(/\bla\s+respuesta\s+era\s+([^\r\n]+)/i);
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
