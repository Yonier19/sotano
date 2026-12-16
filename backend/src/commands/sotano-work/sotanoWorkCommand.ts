import type { CommandContext } from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { BotCommand } from '../../data/models.js';
import { parseSotanoCooldownMs } from '../minigames/sotanoMessageFilter.js';

export const SOTANO_WORK_COMMAND_ID = 'sotano-work';
export const DEFAULT_SOTANO_WORK_INTERVAL_SEC = 305;

export function parseSotanoWorkEarnings(text: string): number | null {
  const match = text.match(/ganaste\s+([\d,]+)\s+Sotcoins/i);
  if (!match?.[1]) return null;
  const parsed = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export class SotanoWorkCommandModule extends BaseCommandModule {
  readonly id = SOTANO_WORK_COMMAND_ID;
  readonly name = 'Sótano Work';
  readonly defaultIntervalSec = DEFAULT_SOTANO_WORK_INTERVAL_SEC;
  readonly chainKey = 'sotano-work';

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*work',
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
    return text === '*work' || text.startsWith('*work ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Ejecutando "${context.commandText}" (SótanoBotAPP)`);
    const response = await context.sendAndWait(context.commandText);

    const text = context.interactionHelper.messageText(response);
    const sotanoCooldownMs = parseSotanoCooldownMs(text);
    const cooldownSec =
      sotanoCooldownMs !== null
        ? Math.ceil(sotanoCooldownMs / 1000)
        : context.interactionHelper.detectCooldownSec(response);
    if (cooldownSec !== null) {
      context.logger.warn(`*work en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    const earned = parseSotanoWorkEarnings(text);

    if (earned !== null) {
      context.sotanoBalanceStore?.addSessionEarned(context.account.id, earned);
      context.logger.success(`*work completado: +${earned.toLocaleString()} Sotcoins.`);
    } else {
      context.logger.info('*work ejecutado.');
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
