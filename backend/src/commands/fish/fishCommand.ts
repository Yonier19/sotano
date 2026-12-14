import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { CommandContext } from '../../core/commandContext.js';
import type { BotCommand } from '../../data/models.js';

export const FISH_COMMAND_ID = 'fish';
export const DEFAULT_FISH_INTERVAL_SEC = 60;

export class FishCommandModule extends BaseCommandModule {
  readonly id = FISH_COMMAND_ID;
  readonly name = 'Fish';
  readonly defaultIntervalSec = DEFAULT_FISH_INTERVAL_SEC;
  readonly chainKey = 'fish';

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '!fish 10',
      botTarget: 'Nekotina',
      intervalSec: this.defaultIntervalSec,
      enabled: true,
      autoConfirmButton: false,
      buttonKeywords: [],
      buttonCustomIds: [],
      chainAfterId: 'mine',
      chainDelayMinSec: 4,
      chainDelayMaxSec: 9,
    };
  }

  matches(command: BotCommand): boolean {
    if (command.id.toLowerCase() === this.id) return true;
    const text = command.commandText.trim().toLowerCase();
    return text === '!fish' || text.startsWith('!fish ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Ejecutando "${context.commandText}" en canal ${context.channelId}`);
    const response = await context.sendAndWait(context.commandText);

    const cooldownSec = context.interactionHelper.detectCooldownSec(response);
    if (cooldownSec !== null) {
      context.logger.warn(`Fish en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    context.logger.success('Fish ejecutado correctamente.');
    return { status: 'ok' };
  }
}
