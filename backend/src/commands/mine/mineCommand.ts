import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { CommandContext } from '../../core/commandContext.js';
import type { BotCommand } from '../../data/models.js';

export const MINE_COMMAND_ID = 'mine';
export const DEFAULT_MINE_INTERVAL_SEC = 60;
const DEFAULT_FISH_CHAIN_MIN_SEC = 4;
const DEFAULT_FISH_CHAIN_MAX_SEC = 9;

export class MineCommandModule extends BaseCommandModule {
  readonly id = MINE_COMMAND_ID;
  readonly name = 'Mine';
  readonly defaultIntervalSec = DEFAULT_MINE_INTERVAL_SEC;
  readonly chainKey = 'mine';

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '!mine 10',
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

  matches(command: BotCommand): boolean {
    if (command.id.toLowerCase() === this.id) return true;
    const text = command.commandText.trim().toLowerCase();
    return text === '!mine' || text.startsWith('!mine ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Ejecutando "${context.commandText}" en canal ${context.channelId}`);
    const response = await context.sendAndWait(context.commandText);

    const cooldownSec = context.interactionHelper.detectCooldownSec(response);
    if (cooldownSec !== null) {
      context.logger.warn(`Mine en cooldown: ${cooldownSec}s restantes.`);
      return {
        status: 'cooldown',
        cooldownRemainingSec: cooldownSec,
        nextDelaySec: cooldownSec,
        message: `Cooldown detectado (${cooldownSec}s)`,
      };
    }

    const mineCount = context.autoRepairManager.incrementMineCount(context.account.id);
    const repairResult = await context.autoRepairManager.onMineCompleted(
      context,
      mineCount,
      response,
    );

    // Resolve chained fish delay from state if configured, otherwise 4-9s
    const fishCmd =
      context.account.customCommands.find((c) => c.id === 'fish') ??
      context.currentState.commands.find((c) => c.id === 'fish');
    const fishMin =
      fishCmd && fishCmd.chainAfterId === this.id && fishCmd.chainDelayMinSec > 0
        ? fishCmd.chainDelayMinSec
        : DEFAULT_FISH_CHAIN_MIN_SEC;
    const fishMax =
      fishCmd && fishCmd.chainAfterId === this.id && fishCmd.chainDelayMaxSec >= fishMin
        ? fishCmd.chainDelayMaxSec
        : DEFAULT_FISH_CHAIN_MAX_SEC;

    const chainedDelaySec = await context.scheduleChainedCommand('fish', fishMin, fishMax);

    context.logger.success(
      `Mine completado (#${mineCount}). Fish encadenado en ${chainedDelaySec}s.`,
    );

    return {
      status: 'ok',
      chainedCommandId: 'fish',
      metadata: {
        mineCount,
        autoRepairTriggered: repairResult.triggered,
        autoRepairReason: repairResult.reason,
        chainedDelaySec,
      },
    };
  }
}
