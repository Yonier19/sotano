import type { CommandContext } from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { BotCommand } from '../../data/models.js';

export const SOTANO_BAL_COMMAND_ID = 'sotano-bal';
export const DEFAULT_SOTANO_BAL_INTERVAL_SEC = 1800;

export interface ParsedSotanoBalance {
  wallet: number;
  bank: number;
  total: number;
}

function parseAmount(raw: string): number {
  return Number(raw.replace(/,/g, ''));
}

/**
 * Parses `Cartera`, `Banco`, and `Total` values from SótanoBotAPP `*bal` content or embeds.
 */
export function parseSotanoBalance(text: string): ParsedSotanoBalance | null {
  const walletMatch = text.match(/cartera[^\d]{0,30}([\d,]+)/i);
  const bankMatch = text.match(/banco[^\d]{0,30}([\d,]+)/i);
  const totalMatch = text.match(/total[^\d]{0,30}([\d,]+)/i);

  if (!walletMatch?.[1] && !bankMatch?.[1] && !totalMatch?.[1]) {
    return null;
  }

  const wallet = walletMatch?.[1] ? parseAmount(walletMatch[1]) : 0;
  const bank = bankMatch?.[1] ? parseAmount(bankMatch[1]) : 0;
  const total = totalMatch?.[1] ? parseAmount(totalMatch[1]) : wallet + bank;

  if (!Number.isFinite(wallet) || !Number.isFinite(bank) || !Number.isFinite(total)) {
    return null;
  }

  return { wallet, bank, total };
}

export class SotanoBalCommandModule extends BaseCommandModule {
  readonly id = SOTANO_BAL_COMMAND_ID;
  readonly name = 'Sótano Balance';
  readonly defaultIntervalSec = DEFAULT_SOTANO_BAL_INTERVAL_SEC;
  readonly chainKey = 'sotano-bal';

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*bal',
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
    return text === '*bal' || text.startsWith('*bal ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Consultando "${context.commandText}" (SótanoBotAPP)`);
    const response = await context.sendAndWait(context.commandText);

    const cooldownSec = context.interactionHelper.detectCooldownSec(response);
    if (cooldownSec !== null) {
      context.logger.warn(`*bal en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    const text = context.interactionHelper.messageText(response);
    const parsed = parseSotanoBalance(text);

    if (parsed) {
      const updated = context.sotanoBalanceStore?.updateBalance(context.account.id, parsed);
      const stopLossLimit = context.currentState.casino.stopLossLimit;
      const stopLossTriggered =
        context.sotanoBalanceStore?.isStopLossBreached(context.account.id, stopLossLimit) ?? false;

      context.logger.success(
        `*bal actualizado — Cartera: ${parsed.wallet.toLocaleString()} | Banco: ${parsed.bank.toLocaleString()} | Total: ${parsed.total.toLocaleString()}`,
      );

      if (stopLossTriggered) {
        context.logger.warn(
          `Stop-loss de casino activado tras *bal (Total=${parsed.total.toLocaleString()}, límite=${stopLossLimit.toLocaleString()}).`,
        );
      }

      return {
        status: 'ok',
        metadata: {
          ...parsed,
          balance: updated,
          stopLossTriggered,
        },
      };
    }

    context.logger.warn('*bal no devolvió datos reconocibles de Cartera/Banco/Total.');
    return {
      status: 'ok',
      message: 'Sin saldo parseable en respuesta',
    };
  }
}
