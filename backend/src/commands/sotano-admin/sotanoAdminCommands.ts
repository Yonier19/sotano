import type { CommandContext } from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { BotCommand } from '../../data/models.js';

export const SOTANO_JUEGO_SOLO_COMMAND_ID = 'sotano-juego-solo';
export const SOTANO_JUEGO_TOGGLE_COMMAND_ID = 'sotano-juego-toggle';

function hasUnresolvedPlaceholder(text: string): boolean {
  return /<[^>]+>|\[[^\]]+\]/.test(text);
}

export function validateJuegoSoloCommandText(commandText: string): {
  valid: boolean;
  game?: string;
  reason?: string;
} {
  const trimmed = commandText.trim();
  const match = trimmed.match(/^\*juego\s+solo(?:\s+(\S+))?$/i);
  if (!match) {
    return { valid: false, reason: 'Formato requerido: "*juego solo <nombre>".' };
  }
  const game = match[1]?.trim() ?? '';
  if (!game || hasUnresolvedPlaceholder(game)) {
    return {
      valid: false,
      reason: 'Debes especificar un nombre de juego válido en "*juego solo <nombre>".',
    };
  }
  return { valid: true, game };
}

export function validateJuegoToggleCommandText(commandText: string): {
  valid: boolean;
  target?: string;
  state?: 'on' | 'off';
  reason?: string;
} {
  const trimmed = commandText.trim();
  const match = trimmed.match(/^\*juego\s+(\S+)\s+(\S+)$/i);
  if (!match) {
    return { valid: false, reason: 'Formato requerido: "*juego <nombre|todos> <on|off>".' };
  }
  const target = match[1]?.trim() ?? '';
  const rawState = match[2]?.trim().toLowerCase() ?? '';

  if (!target || target.toLowerCase() === 'solo' || hasUnresolvedPlaceholder(target)) {
    return {
      valid: false,
      reason: 'Debes indicar un juego o "todos" (sin placeholders) en "*juego <nombre|todos> <on|off>".',
    };
  }
  if (rawState !== 'on' && rawState !== 'off') {
    return {
      valid: false,
      reason: 'El estado debe ser "on" u "off" en "*juego <nombre|todos> <on|off>".',
    };
  }
  return { valid: true, target, state: rawState };
}

export class SotanoJuegoSoloCommandModule extends BaseCommandModule {
  readonly id = SOTANO_JUEGO_SOLO_COMMAND_ID;
  readonly name = 'Admin: Activar solo 1 juego';
  readonly defaultIntervalSec = 86400;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*juego solo spaceman',
      category: 'sotano-admin',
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
    return command.commandText.trim().toLowerCase().startsWith('*juego solo');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const check = validateJuegoSoloCommandText(context.commandText);
    if (!check.valid) {
      context.logger.warn(`[sotano-juego-solo] ${check.reason}`);
      return { status: 'skipped', message: check.reason };
    }

    context.logger.info(`Aplicando admin casino: "${context.commandText}"`);
    await context.sendAndWait(context.commandText);
    return {
      status: 'ok',
      message: `Solo "${check.game}" activado`,
      metadata: { game: check.game },
    };
  }
}

export class SotanoJuegoToggleCommandModule extends BaseCommandModule {
  readonly id = SOTANO_JUEGO_TOGGLE_COMMAND_ID;
  readonly name = 'Admin: Activar/Desactivar juegos';
  readonly defaultIntervalSec = 86400;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*juego todos on',
      category: 'sotano-admin',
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
    return text.startsWith('*juego ') && !text.startsWith('*juego solo');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const check = validateJuegoToggleCommandText(context.commandText);
    if (!check.valid) {
      context.logger.warn(`[sotano-juego-toggle] ${check.reason}`);
      return { status: 'skipped', message: check.reason };
    }

    context.logger.info(`Aplicando admin casino: "${context.commandText}"`);
    await context.sendAndWait(context.commandText);
    return {
      status: 'ok',
      message: `Juego "${check.target}" cambiado a ${check.state?.toUpperCase()}`,
      metadata: { target: check.target, state: check.state },
    };
  }
}
