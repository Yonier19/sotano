import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { CommandContext } from '../../core/commandContext.js';
import {
  InteractionHelper,
  type BotMessage,
} from '../../core/interactionHelper.js';
import type { BotCommand } from '../../data/models.js';

export const NEKO_BUFF_CHECK_ID = 'neko-buff-check';
export const NEKO_USE_SCROLL_ID = 'neko-use-scroll';
export const NEKO_USE_GUSANITO_ID = 'neko-use-gusanito';
export const NEKO_USE_LINTERNA_ID = 'neko-use-linterna';
export const NEKO_USE_VIDA_ID = 'neko-use-vida';

export const DEFAULT_BUFF_CHECK_INTERVAL_SEC = 900; // 15 min
export const DEFAULT_SCROLL_INTERVAL_SEC = 1800; // 30 min
export const DEFAULT_GUSANITO_INTERVAL_SEC = 3600; // 1 h
export const DEFAULT_LINTERNA_INTERVAL_SEC = 3600; // 1 h
export const DEFAULT_VIDA_INTERVAL_SEC = 3600; // 1 h

export interface BuffEntry {
  active: boolean;
  remainingSec: number | null;
  remainingMin: number | null;
}

export interface ParsedBuffsStatus {
  hasHeader: boolean;
  extraLife: boolean;
  haste: BuffEntry;
  bait: BuffEntry;
  light: BuffEntry;
}

const textHelper = new InteractionHelper();

function extractRawText(input: BotMessage | string | null | undefined): string {
  if (!input) return '';
  if (typeof input === 'string') return input;
  return textHelper.messageText(input);
}

/**
 * Parses a duration in seconds from Nekotina Spanish/English text or Discord timestamps `<t:UNIX:R>`.
 */
export function parseDurationSecFromText(
  text: string,
  nowMs: number = Date.now(),
): number | null {
  if (!text) return null;

  const tsMatch = text.match(/<t:(\d{9,12})(?::[tTdDfFR])?>/);
  if (tsMatch?.[1]) {
    const targetSec = Number(tsMatch[1]);
    const diffSec = Math.ceil(targetSec - nowMs / 1000);
    if (diffSec > 0) {
      return diffSec;
    }
  }

  let totalSec = 0;
  let matchedUnit = false;
  const unitPattern =
    /(\d+)\s*(?:(h|hr|hrs|hora|horas|hour|hours)|(m|min|mins|minuto|minutos|minute|minutes)|(s|sec|secs|seg|segs|segundo|segundos|second|seconds))\b/gi;

  let match: RegExpExecArray | null;
  while ((match = unitPattern.exec(text)) !== null) {
    const amount = Number(match[1]);
    if (!Number.isFinite(amount)) continue;
    if (match[2]) {
      totalSec += amount * 3600;
      matchedUnit = true;
    } else if (match[3]) {
      totalSec += amount * 60;
      matchedUnit = true;
    } else if (match[4]) {
      totalSec += amount;
      matchedUnit = true;
    }
  }

  return matchedUnit && totalSec > 0 ? totalSec : null;
}

function makeInactiveBuff(): BuffEntry {
  return { active: false, remainingSec: null, remainingMin: null };
}

function parseTimedBuffFromLines(
  lines: string[],
  buffRegex: RegExp,
  nowMs: number,
): BuffEntry {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!buffRegex.test(line)) continue;
    if (/\b(?:inactivo|expirado|no activo|ninguno)\b/i.test(line)) continue;

    // Try extracting duration from the same line first, otherwise check immediate next line (e.g. Expiración)
    let remainingSec = parseDurationSecFromText(line, nowMs);
    if (remainingSec === null && i + 1 < lines.length) {
      const nextLine = lines[i + 1]!;
      if (/expiraci[oó]n|en\s+\d+|<t:\d+/i.test(nextLine)) {
        remainingSec = parseDurationSecFromText(nextLine, nowMs);
      }
    }

    return {
      active: true,
      remainingSec,
      remainingMin: remainingSec !== null ? Math.ceil(remainingSec / 60) : null,
    };
  }
  return makeInactiveBuff();
}

/**
 * Parses Nekotina `!buff` (`Potenciadores Activos`) messages into structured active buff entries.
 */
export function parseActiveBuffs(
  input: BotMessage | string | null | undefined,
  nowMs: number = Date.now(),
): ParsedBuffsStatus {
  const fullText = extractRawText(input);
  if (!fullText.trim()) {
    return {
      hasHeader: false,
      extraLife: false,
      haste: makeInactiveBuff(),
      bait: makeInactiveBuff(),
      light: makeInactiveBuff(),
    };
  }

  const hasHeader = /potenciadores\s+activos/i.test(fullText);
  const lines = fullText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const extraLife = lines.some(
    (line) =>
      /\bvida\s+extra\b|\bextra\s+life\b/i.test(line) &&
      !/sin\s+vida\s+extra|no\s+tienes.*vida\s+extra|has\s+perdido.*vida\s+extra|inactiv/i.test(
        line,
      ),
  );

  const haste = parseTimedBuffFromLines(lines, /\bhaste\b/i, nowMs);
  const bait = parseTimedBuffFromLines(lines, /\bbait\b/i, nowMs);
  const light = parseTimedBuffFromLines(lines, /\blight\b/i, nowMs);

  return {
    hasHeader,
    extraLife,
    haste,
    bait,
    light,
  };
}

/**
 * Parses remaining buff duration (seconds) from a `!use <item>` response checking
 * the specific buff keyword (`Haste` / `Bait` / `Light`) and `Expiración`.
 */
export function parseBuffExpirationSec(
  input: BotMessage | string | null | undefined,
  buffKind: 'haste' | 'bait' | 'light',
  nowMs: number = Date.now(),
): number | null {
  const fullText = extractRawText(input);
  if (!fullText.trim()) return null;

  const lines = fullText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  // 1. Explicit "Expiración" line/field (common in Nekotina !use embeds)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/expiraci[oó]n|duraci[oó]n|expira\s+en/i.test(line)) {
      const sameLine = parseDurationSecFromText(line, nowMs);
      if (sameLine !== null) return sameLine;
      if (i + 1 < lines.length) {
        const nextLine = parseDurationSecFromText(lines[i + 1]!, nowMs);
        if (nextLine !== null) return nextLine;
      }
    }
  }

  // 2. Buff-specific line (e.g. "Haste (en 28 minutos)")
  const parsed = parseActiveBuffs(fullText, nowMs);
  if (parsed[buffKind].remainingSec !== null) {
    return parsed[buffKind].remainingSec;
  }

  // 3. Fallback if message explicitly mentions the buff name alongside a duration anywhere
  const buffNameRegex = new RegExp(`\\b${buffKind}\\b`, 'i');
  if (buffNameRegex.test(fullText)) {
    return parseDurationSecFromText(fullText, nowMs);
  }

  return null;
}

/**
 * Detects Nekotina `Item no encontrado` responses (when suggestion buttons like `Usar Acero` must be ignored).
 */
export function isItemNotFoundResponse(input: BotMessage | string | null | undefined): boolean {
  const text = extractRawText(input);
  if (!text) return false;
  return /[ií]tem\s+no\s+encontrado|objeto\s+no\s+encontrado|no\s+se\s+encontr[oó]\s+el\s+[ií]tem/i.test(
    text,
  );
}

/**
 * Detects Nekotina's already-active extra life response (`Ese latido extra todavía late`).
 */
export function isExtraLifeAlreadyActiveResponse(
  input: BotMessage | string | null | undefined,
): boolean {
  const text = extractRawText(input);
  if (!text) return false;
  return /ese\s+latido\s+extra\s+todav[ií]a\s+late|ya\s+tienes\s+(?:una\s+)?vida\s+extra/i.test(
    text,
  );
}

export class NekoBuffCheckCommandModule extends BaseCommandModule {
  readonly id = NEKO_BUFF_CHECK_ID;
  readonly name = 'Potenciadores (!buff)';
  readonly defaultIntervalSec = DEFAULT_BUFF_CHECK_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '!buff',
      category: 'nekotina',
      botTarget: 'Nekotina',
      intervalSec: this.defaultIntervalSec,
      enabled: false,
      autoConfirmButton: false,
      buttonKeywords: [],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };
  }

  matches(command: BotCommand): boolean {
    if (command.id.toLowerCase() === this.id) return true;
    const text = command.commandText.trim().toLowerCase();
    return text === '!buff' || text === '!buffs' || text.startsWith('!buff ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Consultando potenciadores con "${context.commandText}" en canal ${context.channelId}`);
    const response = await context.sendAndWait(context.commandText);

    if (!response) {
      context.logger.warn('!buff no recibió respuesta de Nekotina.');
      return { status: 'ok', message: 'Sin respuesta de Nekotina' };
    }

    const buffs = parseActiveBuffs(response);
    if (!buffs.hasHeader) {
      const cooldownSec = context.interactionHelper.detectCooldownSec(response);
      if (cooldownSec !== null) {
        context.logger.warn(`!buff en cooldown: ${cooldownSec}s restantes.`);
        return {
          status: 'cooldown',
          cooldownRemainingSec: cooldownSec,
          nextDelaySec: cooldownSec,
          message: `Cooldown detectado (${cooldownSec}s)`,
        };
      }
    }
    const summaryParts: string[] = [];
    if (buffs.extraLife) summaryParts.push('Vida extra');
    if (buffs.haste.active) {
      summaryParts.push(
        `Haste${buffs.haste.remainingMin !== null ? ` (${buffs.haste.remainingMin}m)` : ''}`,
      );
    }
    if (buffs.bait.active) {
      summaryParts.push(
        `Bait${buffs.bait.remainingMin !== null ? ` (${buffs.bait.remainingMin}m)` : ''}`,
      );
    }
    if (buffs.light.active) {
      summaryParts.push(
        `Light${buffs.light.remainingMin !== null ? ` (${buffs.light.remainingMin}m)` : ''}`,
      );
    }

    const summary =
      summaryParts.length > 0 ? summaryParts.join(', ') : 'Sin potenciadores activos detectados';
    context.logger.success(`Potenciadores activos: ${summary}`);

    return {
      status: 'ok',
      message: `Potenciadores activos: ${summary}`,
      metadata: { buffs },
    };
  }
}

abstract class BaseTimedBuffUseModule extends BaseCommandModule {
  abstract readonly buffKind: 'haste' | 'bait' | 'light';
  abstract readonly buffDisplayName: string;
  abstract readonly defaultCmdText: string;
  abstract readonly matchTokens: readonly string[];

  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: this.defaultCmdText,
      category: 'nekotina',
      botTarget: 'Nekotina',
      intervalSec: this.defaultIntervalSec,
      enabled: false,
      autoConfirmButton: false,
      buttonKeywords: [],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };
  }

  matches(command: BotCommand): boolean {
    if (command.id.toLowerCase() === this.id) return true;
    const text = command.commandText.trim().toLowerCase();
    return this.matchTokens.some((token) => text === token || text.startsWith(`${token} `));
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Ejecutando "${context.commandText}" en canal ${context.channelId}`);
    const response = await context.sendAndWait(context.commandText);

    if (!response) {
      context.logger.warn(`${this.name} no recibió respuesta de Nekotina.`);
      return { status: 'ok', message: 'Sin respuesta de Nekotina' };
    }

    // 1. Item no encontrado -> NEVER click suggestion buttons (e.g. "Usar Acero") and pause retry
    if (isItemNotFoundResponse(response)) {
      const ignoredButtons = context.interactionHelper
        .extractButtons(response)
        .map((b) => b.label ?? b.custom_id ?? 'button');
      context.logger.warn(
        `${this.name}: "Item no encontrado". Se ignoraron ${ignoredButtons.length} botón(es) de sugerencia y se pausó el reintento automático.`,
        { ignoredButtons, pauseSchedule: true },
      );
      return {
        status: 'skipped',
        clickedCustomId: null,
        message: 'Item no encontrado — reintento pausado',
        metadata: {
          buffKind: this.buffKind,
          itemNotFound: true,
          pauseSchedule: true,
          ignoredButtons,
        },
      };
    }

    // 2. Parse buff expiration (Haste / Bait / Light / Expiración) BEFORE generic cooldown check
    //    because Haste descriptions literally mention "-50% de cooldown".
    const remainingSec = parseBuffExpirationSec(response, this.buffKind);
    if (remainingSec !== null && remainingSec > 0) {
      const remainingMin = Math.ceil(remainingSec / 60);
      context.logger.success(
        `${this.buffDisplayName} activo — reprogramado según expiración en ${remainingSec}s (~${remainingMin}m).`,
      );
      return {
        status: 'ok',
        nextDelaySec: remainingSec,
        message: `${this.buffDisplayName} activo (${remainingMin}m restantes)`,
        metadata: {
          buffKind: this.buffKind,
          active: true,
          remainingSec,
          remainingMin,
        },
      };
    }

    // 3. Dynamic cooldown check (when Nekotina rejects !use due to command cooldown)
    const cooldownSec = context.interactionHelper.detectCooldownSec(response);
    if (cooldownSec !== null) {
      context.logger.warn(`${this.name} en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    context.logger.success(`${this.name} ejecutado correctamente.`);
    return {
      status: 'ok',
      message: `${this.name} ejecutado`,
      metadata: {
        buffKind: this.buffKind,
        active: true,
        remainingSec: null,
      },
    };
  }
}

export class NekoUseScrollCommandModule extends BaseTimedBuffUseModule {
  readonly id = NEKO_USE_SCROLL_ID;
  readonly name = 'Usar Scroll (Haste)';
  readonly defaultIntervalSec = DEFAULT_SCROLL_INTERVAL_SEC;
  readonly buffKind = 'haste' as const;
  readonly buffDisplayName = 'Haste';
  readonly defaultCmdText = '!use scroll';
  readonly matchTokens = ['!use scroll', '!usar scroll'] as const;
}

export class NekoUseGusanitoCommandModule extends BaseTimedBuffUseModule {
  readonly id = NEKO_USE_GUSANITO_ID;
  readonly name = 'Usar Gusanito (Bait)';
  readonly defaultIntervalSec = DEFAULT_GUSANITO_INTERVAL_SEC;
  readonly buffKind = 'bait' as const;
  readonly buffDisplayName = 'Bait';
  readonly defaultCmdText = '!use gusanito';
  readonly matchTokens = ['!use gusanito', '!usar gusanito'] as const;
}

export class NekoUseLinternaCommandModule extends BaseTimedBuffUseModule {
  readonly id = NEKO_USE_LINTERNA_ID;
  readonly name = 'Usar Linterna (Light)';
  readonly defaultIntervalSec = DEFAULT_LINTERNA_INTERVAL_SEC;
  readonly buffKind = 'light' as const;
  readonly buffDisplayName = 'Light';
  readonly defaultCmdText = '!use linterna';
  readonly matchTokens = ['!use linterna', '!usar linterna'] as const;
}

export class NekoUseVidaCommandModule extends BaseCommandModule {
  readonly id = NEKO_USE_VIDA_ID;
  readonly name = 'Usar Vida Extra';
  readonly defaultIntervalSec = DEFAULT_VIDA_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '!use vida',
      category: 'nekotina',
      botTarget: 'Nekotina',
      intervalSec: this.defaultIntervalSec,
      enabled: false,
      autoConfirmButton: false,
      buttonKeywords: [],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };
  }

  matches(command: BotCommand): boolean {
    if (command.id.toLowerCase() === this.id) return true;
    const text = command.commandText.trim().toLowerCase();
    return text === '!use vida' || text.startsWith('!use vida ') || text === '!usar vida';
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Ejecutando "${context.commandText}" en canal ${context.channelId}`);
    const response = await context.sendAndWait(context.commandText);

    if (!response) {
      context.logger.warn('!use vida no recibió respuesta de Nekotina.');
      return { status: 'ok', message: 'Sin respuesta de Nekotina' };
    }

    if (isItemNotFoundResponse(response)) {
      const ignoredButtons = context.interactionHelper
        .extractButtons(response)
        .map((b) => b.label ?? b.custom_id ?? 'button');
      context.logger.warn(
        '!use vida: "Item no encontrado". Botones sugeridos ignorados y reintento pausado.',
        { ignoredButtons, pauseSchedule: true },
      );
      return {
        status: 'skipped',
        clickedCustomId: null,
        message: 'Item no encontrado — reintento pausado',
        metadata: {
          extraLifeActive: false,
          itemNotFound: true,
          pauseSchedule: true,
          ignoredButtons,
        },
      };
    }

    if (isExtraLifeAlreadyActiveResponse(response)) {
      context.logger.info(
        'Vida extra ya se encuentra activa ("Ese latido extra todavía late") — marcada como activa sin reintentar en bucle.',
      );
      return {
        status: 'ok',
        message: 'Vida extra ya activa (sin reintento en bucle)',
        metadata: {
          extraLifeActive: true,
          alreadyActive: true,
          pauseSchedule: true,
        },
      };
    }

    const cooldownSec = context.interactionHelper.detectCooldownSec(response);
    if (cooldownSec !== null) {
      context.logger.warn(`!use vida en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    context.logger.success('Vida extra activada correctamente.');
    return {
      status: 'ok',
      message: 'Vida extra activada',
      metadata: {
        extraLifeActive: true,
        alreadyActive: false,
      },
    };
  }
}
