import type { CommandContext } from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import { CASINO_MAX_BET, CASINO_MIN_BET, type BotCommand } from '../../data/models.js';
import { parseSotanoCooldownMs } from '../minigames/sotanoMessageFilter.js';

export const SOTANO_JUEGOS_COMMAND_ID = 'sotano-juegos';
export const SOTANO_BUSCAMINAS_COMMAND_ID = 'sotano-buscaminas';
export const SOTANO_SLOTS_COMMAND_ID = 'sotano-slots';
export const SOTANO_DADOS_COMMAND_ID = 'sotano-dados';
export const SOTANO_PPT_COMMAND_ID = 'sotano-ppt';

export const DEFAULT_SOTANO_JUEGOS_INTERVAL_SEC = 3600;
export const DEFAULT_SOTANO_BUSCAMINAS_INTERVAL_SEC = 3605; // 1 hora + 5s margen
export const DEFAULT_SOTANO_SLOTS_INTERVAL_SEC = 305; // 5 min + 5s margen
export const DEFAULT_SOTANO_DADOS_INTERVAL_SEC = 305; // 5 min + 5s margen
export const DEFAULT_SOTANO_PPT_INTERVAL_SEC = 305; // 5 min + 5s margen
export const BUSCAMINAS_MAX_BET = 50_000;

export type PptChoice = 'piedra' | 'papel' | 'tijera';

function clampBet(raw: number, maxBet: number): number {
  const rounded = Math.round(raw);
  return Math.min(maxBet, Math.max(CASINO_MIN_BET, rounded));
}

function resolveCooldownFromResponse(context: CommandContext, response: Awaited<ReturnType<CommandContext['sendAndWait']>>): number | null {
  const text = context.interactionHelper.messageText(response);
  const sotanoMs = parseSotanoCooldownMs(text);
  if (sotanoMs !== null) {
    return Math.ceil(sotanoMs / 1000);
  }
  return context.interactionHelper.detectCooldownSec(response);
}

function parseBetCommand(commandText: string, prefix: string, fallbackBet: number, maxBet: number): {
  finalText: string;
  bet: number;
} {
  const trimmed = commandText.trim();
  const match = trimmed.match(new RegExp(`^\\${prefix}(?:\\s+(\\d+))?`, 'i'));
  const explicit = match?.[1] ? Number(match[1]) : NaN;
  const bet = Number.isFinite(explicit) && explicit > 0 ? clampBet(explicit, maxBet) : clampBet(fallbackBet, maxBet);
  return {
    finalText: `${prefix} ${bet}`,
    bet,
  };
}

export function parsePptCommand(
  commandText: string,
  fallbackBet: number,
): { finalText: string; choice: PptChoice; bet: number } {
  const trimmed = commandText.trim();
  const match = trimmed.match(/^\*ppt(?:\s+(piedra|papel|tijera))?(?:\s+(\d+))?/i);
  const choice = ((match?.[1]?.toLowerCase() as PptChoice | undefined) ?? 'piedra');
  const explicitBet = match?.[2] ? Number(match[2]) : NaN;
  const bet =
    Number.isFinite(explicitBet) && explicitBet > 0
      ? clampBet(explicitBet, CASINO_MAX_BET)
      : clampBet(fallbackBet, CASINO_MAX_BET);
  return {
    finalText: `*ppt ${choice} ${bet}`,
    choice,
    bet,
  };
}

/**
 * `*juegos` — Consultar juegos de casino activos hoy en SótanoBot.
 */
export class SotanoJuegosCommandModule extends BaseCommandModule {
  readonly id = SOTANO_JUEGOS_COMMAND_ID;
  readonly name = 'Casino: Ver juegos activos';
  readonly defaultIntervalSec = DEFAULT_SOTANO_JUEGOS_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*juegos',
      category: 'sotano-casino',
      botTarget: 'Sotano',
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
    return text === '*juegos' || text.startsWith('*juegos ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Consultando juegos de casino activos: "${context.commandText}"`);
    const response = await context.sendAndWait(context.commandText);
    const cooldownSec = resolveCooldownFromResponse(context, response);
    if (cooldownSec !== null) {
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }
    return {
      status: 'ok',
      message: 'Lista de juegos de casino consultada (*juegos)',
    };
  }
}

/**
 * `*buscaminas` — Encuentra diamantes y evita minas (cooldown 1 hora / 3605s, máx. 50,000).
 */
export class SotanoBuscaminasCommandModule extends BaseCommandModule {
  readonly id = SOTANO_BUSCAMINAS_COMMAND_ID;
  readonly name = 'Casino: Buscaminas';
  readonly defaultIntervalSec = DEFAULT_SOTANO_BUSCAMINAS_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*buscaminas',
      category: 'sotano-casino',
      botTarget: 'Sotano',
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
    return text === '*buscaminas' || text.startsWith('*buscaminas ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const trimmed = context.commandText.trim();
    const betMatch = trimmed.match(/^\*buscaminas\s+(\d+)/i);
    const finalText = betMatch?.[1]
      ? `*buscaminas ${clampBet(Number(betMatch[1]), BUSCAMINAS_MAX_BET)}`
      : '*buscaminas';

    context.logger.info(`Ejecutando "${finalText}" (Buscaminas, máx. ${BUSCAMINAS_MAX_BET.toLocaleString()})`);
    const response = await context.sendAndWait(finalText);
    const cooldownSec = resolveCooldownFromResponse(context, response);
    if (cooldownSec !== null) {
      context.logger.warn(`*buscaminas en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    return {
      status: 'ok',
      message: `${finalText} ejecutado`,
    };
  }
}

/**
 * `*slots <apuesta>` — Máquina tragamonedas (cooldown 5 min / 305s, apuesta configurable).
 */
export class SotanoSlotsCommandModule extends BaseCommandModule {
  readonly id = SOTANO_SLOTS_COMMAND_ID;
  readonly name = 'Casino: Slots';
  readonly defaultIntervalSec = DEFAULT_SOTANO_SLOTS_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*slots 100',
      category: 'sotano-casino',
      botTarget: 'Sotano',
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
    return text === '*slots' || text.startsWith('*slots ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const fallbackBet = context.currentState.casino.betAmount || 100;
    const { finalText, bet } = parseBetCommand(
      context.commandText,
      '*slots',
      fallbackBet,
      Math.min(CASINO_MAX_BET, context.currentState.casino.maxBet || CASINO_MAX_BET),
    );
    context.logger.info(`Ejecutando "${finalText}" (Slots)`);
    const response = await context.sendAndWait(finalText);
    const cooldownSec = resolveCooldownFromResponse(context, response);
    if (cooldownSec !== null) {
      context.logger.warn(`*slots en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }
    return {
      status: 'ok',
      message: `${finalText} ejecutado`,
      metadata: { bet },
    };
  }
}

/**
 * `*dados <apuesta>` — Duelo de dados (cooldown 5 min / 305s, apuesta configurable).
 */
export class SotanoDadosCommandModule extends BaseCommandModule {
  readonly id = SOTANO_DADOS_COMMAND_ID;
  readonly name = 'Casino: Dados';
  readonly defaultIntervalSec = DEFAULT_SOTANO_DADOS_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*dados 100',
      category: 'sotano-casino',
      botTarget: 'Sotano',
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
    return text === '*dados' || text.startsWith('*dados ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const fallbackBet = context.currentState.casino.betAmount || 100;
    const { finalText, bet } = parseBetCommand(
      context.commandText,
      '*dados',
      fallbackBet,
      Math.min(CASINO_MAX_BET, context.currentState.casino.maxBet || CASINO_MAX_BET),
    );
    context.logger.info(`Ejecutando "${finalText}" (Dados)`);
    const response = await context.sendAndWait(finalText);
    const cooldownSec = resolveCooldownFromResponse(context, response);
    if (cooldownSec !== null) {
      context.logger.warn(`*dados en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }
    return {
      status: 'ok',
      message: `${finalText} ejecutado`,
      metadata: { bet },
    };
  }
}

/**
 * `*ppt <piedra/papel/tijera> <apuesta>` — Duelo de piedra, papel o tijera (cooldown 5 min / 305s).
 */
export class SotanoPptCommandModule extends BaseCommandModule {
  readonly id = SOTANO_PPT_COMMAND_ID;
  readonly name = 'Casino: Piedra, Papel o Tijera';
  readonly defaultIntervalSec = DEFAULT_SOTANO_PPT_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*ppt piedra 100',
      category: 'sotano-casino',
      botTarget: 'Sotano',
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
    return text === '*ppt' || text.startsWith('*ppt ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const fallbackBet = context.currentState.casino.betAmount || 100;
    const { finalText, choice, bet } = parsePptCommand(context.commandText, fallbackBet);
    context.logger.info(`Ejecutando "${finalText}" (Piedra/Papel/Tijera)`);
    const response = await context.sendAndWait(finalText);
    const cooldownSec = resolveCooldownFromResponse(context, response);
    if (cooldownSec !== null) {
      context.logger.warn(`*ppt en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }
    return {
      status: 'ok',
      message: `${finalText} ejecutado`,
      metadata: { choice, bet },
    };
  }
}
