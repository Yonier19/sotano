import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { CommandContext } from '../../core/commandContext.js';
import type { BotCommand } from '../../data/models.js';

export const GENERIC_COMMAND_ID = 'generic';
export const DEFAULT_GENERIC_INTERVAL_SEC = 60;

/**
 * Fallback CommandModule for custom commands created from the web UI.
 * Supports cooldown detection and optional `autoConfirmButton` interaction.
 */
export class GenericCommandModule extends BaseCommandModule {
  readonly id = GENERIC_COMMAND_ID;
  readonly name = 'Generic';
  readonly defaultIntervalSec = DEFAULT_GENERIC_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '!custom',
      botTarget: 'Nekotina',
      intervalSec: this.defaultIntervalSec,
      enabled: true,
      autoConfirmButton: false,
      buttonKeywords: [],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };
  }

  matches(_command: BotCommand): boolean {
    return true;
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(
      `Ejecutando comando genérico "${context.commandText}" (${context.command.id})`,
    );
    const response = await context.sendAndWait(context.commandText);

    const cooldownSec = context.interactionHelper.detectCooldownSec(response);
    if (cooldownSec !== null) {
      context.logger.warn(
        `Comando "${context.command.id}" en cooldown: ${cooldownSec}s restantes.`,
      );
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    let clickedCustomId: string | null = null;
    if (context.command.autoConfirmButton && response) {
      const button = context.interactionHelper.findButton(response, {
        customIds: context.command.buttonCustomIds,
        keywords: context.command.buttonKeywords,
        style: 3,
      });
      if (button) {
        await context.interactionHelper.clickButton(response, button);
        clickedCustomId = button.custom_id ?? null;
        context.logger.success(
          `Botón de confirmación pulsado para "${context.command.id}": ${
            button.custom_id ?? button.label ?? 'style=3'
          }`,
        );
      }
    }

    return {
      status: 'ok',
      clickedCustomId,
    };
  }
}
