import type { CommandContext } from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { BotCommand } from '../../data/models.js';

export const SOTANO_DAILY_COMMAND_ID = 'sotano-daily';
export const DEFAULT_SOTANO_DAILY_INTERVAL_SEC = 86400; // 24h

export function parseSotanoDailyEarnings(text: string): number | null {
  const match =
    text.match(/recompensa diaria de\s+([\d,]+)\s+Sotcoins/i) ??
    text.match(/ganaste\s+([\d,]+)\s+Sotcoins/i);
  if (!match?.[1]) return null;
  const parsed = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export class SotanoDailyCommandModule extends BaseCommandModule {
  readonly id = SOTANO_DAILY_COMMAND_ID;
  readonly name = 'Sótano Daily';
  readonly defaultIntervalSec = DEFAULT_SOTANO_DAILY_INTERVAL_SEC;
  readonly chainKey = 'sotano-daily';

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*daily',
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
    return text === '*daily' || text.startsWith('*daily ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Ejecutando "${context.commandText}" (SótanoBotAPP)`);
    const response = await context.sendAndWait(context.commandText);

    const cooldownSec = context.interactionHelper.detectCooldownSec(response);
    if (cooldownSec !== null) {
      context.logger.warn(`*daily en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    const text = context.interactionHelper.messageText(response);
    const earned = parseSotanoDailyEarnings(text);

    if (earned !== null) {
      context.sotanoBalanceStore?.addSessionEarned(context.account.id, earned);
      context.logger.success(`*daily reclamado: +${earned.toLocaleString()} Sotcoins.`);
    } else {
      context.logger.info('*daily ejecutado.');
    }

    let chainedCommandId: string | null = null;
    if (earned !== null && context.currentState.sotanoEconomy.autoDepositEnabled) {
      await context.scheduleChainedCommand('sotano-dep', 2, 4);
      chainedCommandId = 'sotano-dep';
    }

    return {
      status: 'ok',
      chainedCommandId,
      metadata: {
        earned: earned ?? 0,
        autoDepositScheduled: chainedCommandId !== null,
      },
    };
  }
}
