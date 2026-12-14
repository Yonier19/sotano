import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { CommandContext } from '../../core/commandContext.js';
import type { BotCommand } from '../../data/models.js';

export const CLAIM_COMMAND_ID = 'claim';
export const DEFAULT_CLAIM_INTERVAL_SEC = 43200; // 12 hours

export class ClaimCommandModule extends BaseCommandModule {
  readonly id = CLAIM_COMMAND_ID;
  readonly name = 'Claim';
  readonly defaultIntervalSec = DEFAULT_CLAIM_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '!claim',
      botTarget: 'Nekotina',
      intervalSec: this.defaultIntervalSec,
      enabled: false, // Disabled by default (donor-only 12h claim)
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
    return text === '!claim' || text.startsWith('!claim ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    if (!context.account.isDonor) {
      context.logger.info('Claim omitido: la cuenta no tiene el flag isDonor activo.');
      return {
        status: 'skipped',
        message: 'Cuenta no marcada como donor (isDonor=false)',
      };
    }

    context.logger.info(`Ejecutando "${context.commandText}" (isDonor=true)`);
    const response = await context.sendAndWait(context.commandText);

    const cooldownSec = context.interactionHelper.detectCooldownSec(response);
    if (cooldownSec !== null) {
      context.logger.warn(`Claim en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    context.logger.success('Claim ejecutado correctamente.');
    return { status: 'ok' };
  }
}
