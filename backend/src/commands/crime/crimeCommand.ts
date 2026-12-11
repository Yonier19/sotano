import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { CommandContext } from '../../core/commandContext.js';
import type { BotCommand } from '../../data/models.js';

export const CRIME_COMMAND_ID = 'crime';
export const DEFAULT_CRIME_INTERVAL_SEC = 63; // Exact 63 seconds

export class CrimeCommandModule extends BaseCommandModule {
  readonly id = CRIME_COMMAND_ID;
  readonly name = 'Crime';
  readonly defaultIntervalSec = DEFAULT_CRIME_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '!crime',
      intervalSec: this.defaultIntervalSec,
      enabled: true,
      autoConfirmButton: true,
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
    return text === '!crime' || text.startsWith('!crime ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Ejecutando "${context.commandText}" en canal ${context.channelId}`);
    const response = await context.sendAndWait(context.commandText);

    const cooldownSec = context.interactionHelper.detectCooldownSec(response);
    if (cooldownSec !== null) {
      context.logger.warn(`Crime en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    if (!response) {
      context.logger.warn('Crime no recibió respuesta de Nekotina.');
      return { status: 'ok', message: 'Sin respuesta de botones' };
    }

    // Priority: buttonCustomIds -> buttonKeywords -> enabled green button (style === 3)
    const button = context.interactionHelper.findButton(response, {
      customIds: context.command.buttonCustomIds,
      keywords: context.command.buttonKeywords,
      style: 3,
    });

    if (button) {
      await context.interactionHelper.clickButton(response, button);
      context.logger.success(
        `Crime botón pulsado: ${button.custom_id ?? button.label ?? 'style=3'}`,
      );
      return {
        status: 'ok',
        clickedCustomId: button.custom_id ?? null,
      };
    }

    context.logger.info('Crime completado sin botones habilitados para pulsar.');
    return { status: 'ok', clickedCustomId: null };
  }
}
