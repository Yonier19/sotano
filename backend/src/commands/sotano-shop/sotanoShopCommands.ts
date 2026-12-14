import type { CommandContext } from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { BotCommand } from '../../data/models.js';

export const SOTANO_SHOP_COMMAND_ID = 'sotano-shop';
export const SOTANO_BUY_COMMAND_ID = 'sotano-buy';

function hasUnresolvedPlaceholder(text: string): boolean {
  return /<[^>]+>|\[[^\]]+\]/.test(text);
}

export function validateBuyCommandText(commandText: string): {
  valid: boolean;
  itemName?: string;
  reason?: string;
} {
  const trimmed = commandText.trim();
  const match = trimmed.match(/^\*buy(?:\s+(.+))?$/i);
  if (!match) {
    return { valid: false, reason: 'El comando debe iniciar con "*buy <nombre>".' };
  }
  const arg = match[1]?.trim() ?? '';
  if (!arg || hasUnresolvedPlaceholder(arg)) {
    return {
      valid: false,
      reason: 'Debes indicar el nombre real del producto en "*buy <nombre>" (sin placeholders).',
    };
  }
  return { valid: true, itemName: arg };
}

export class SotanoShopCommandModule extends BaseCommandModule {
  readonly id = SOTANO_SHOP_COMMAND_ID;
  readonly name = 'Tienda: Ver artículos';
  readonly defaultIntervalSec = 3600;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*shop',
      category: 'sotano-shop',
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
    return text === '*shop' || text.startsWith('*shop ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Ejecutando "${context.commandText}" (Tienda EL SÓTANO)`);
    const response = await context.sendAndWait(context.commandText);
    const cooldownSec = context.interactionHelper.detectCooldownSec(response);
    if (cooldownSec !== null) {
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }
    return { status: 'ok', message: 'Catálogo *shop consultado' };
  }
}

export class SotanoBuyCommandModule extends BaseCommandModule {
  readonly id = SOTANO_BUY_COMMAND_ID;
  readonly name = 'Tienda: Comprar producto';
  readonly defaultIntervalSec = 3600;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*buy',
      category: 'sotano-shop',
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
    return text === '*buy' || text.startsWith('*buy ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const check = validateBuyCommandText(context.commandText);
    if (!check.valid) {
      context.logger.warn(`[sotano-buy] ${check.reason}`);
      return { status: 'skipped', message: check.reason };
    }

    context.logger.info(`Ejecutando "${context.commandText}" (compra: ${check.itemName})`);
    const response = await context.sendAndWait(context.commandText);
    const cooldownSec = context.interactionHelper.detectCooldownSec(response);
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
      message: `Compra "${check.itemName}" enviada`,
      metadata: { itemName: check.itemName },
    };
  }
}
