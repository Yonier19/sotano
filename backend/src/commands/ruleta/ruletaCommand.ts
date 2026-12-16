import {
  checkCasinoPreconditions,
  reportUnmatchedCasinoButtons,
} from '../../core/casinoUtils.js';
import type { CommandContext, LiveMessageEvent } from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { BotMessage } from '../../core/interactionHelper.js';
import type { BotCommand, RuletaConfig } from '../../data/models.js';

export const RULETA_COMMAND_ID = 'ruleta';
export const DEFAULT_RULETA_INTERVAL_SEC = 45;

export function detectRuletaOutcome(text: string): 'win' | 'loss' | null {
  const lower = text.toLowerCase();
  if (/ganaste|premio|acertaste|victoria|you win/i.test(lower)) return 'win';
  if (/perdiste|derrota|fallaste|you lose|no acertaste/i.test(lower)) return 'loss';
  return null;
}

function resolveRuletaTarget(config: RuletaConfig): { arg: string; keywords: string[] } {
  if (config.betType === 'custom') {
    const custom = config.customArg.trim() || 'rojo';
    return { arg: custom, keywords: [custom] };
  }
  return {
    arg: config.betType,
    keywords: config.buttonKeywords[config.betType],
  };
}

export class RuletaCommandModule extends BaseCommandModule {
  readonly id = RULETA_COMMAND_ID;
  readonly name = 'Ruleta';
  readonly defaultIntervalSec = DEFAULT_RULETA_INTERVAL_SEC;
  readonly chainKey = null;

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*ruleta',
      botTarget: 'Sotano',
      intervalSec: this.defaultIntervalSec,
      enabled: false,
      autoConfirmButton: true,
      buttonKeywords: ['rojo', 'negro', 'verde', 'par', 'impar'],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };
  }

  matches(command: BotCommand): boolean {
    if (command.id.toLowerCase() === this.id) return true;
    const text = command.commandText.trim().toLowerCase();
    return text === '*ruleta' || text.startsWith('*ruleta ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const pre = checkCasinoPreconditions(context, 'ruleta');
    if (!pre.ok) {
      return {
        status: pre.nextDelaySec ? 'cooldown' : 'skipped',
        message: pre.reason,
        nextDelaySec: pre.nextDelaySec,
      };
    }

    const betAmount = pre.betAmount;
    const ruletaCfg = context.currentState.casino.ruleta;
    const target = resolveRuletaTarget(ruletaCfg);

    const fullCommand = ruletaCfg.useButtons
      ? `*ruleta ${betAmount}`
      : `*ruleta ${betAmount} ${target.arg}`;

    if (context.isDryRun) {
      await context.sendMessage(fullCommand);
      context.casinoStatsStore?.recordOutcome({
        accountId: context.account.id,
        game: 'ruleta',
        outcome: 'win',
        betAmount,
        returnedAmount: betAmount * 2,
      });
      context.logger.info(`[DRY-RUN] Ruleta simulada: ${fullCommand} (useButtons=${ruletaCfg.useButtons})`);
      return {
        status: 'ok',
        message: `Dry-run Ruleta (${target.arg})`,
        metadata: { dryRun: true, betAmount, betType: ruletaCfg.betType, arg: target.arg },
      };
    }

    context.logger.info(
      `Ejecutando Ruleta: "${fullCommand}" (betType=${ruletaCfg.betType}, useButtons=${ruletaCfg.useButtons})`,
    );

    let latestMsg: BotMessage | null = null;
    const unsubscribe = context.subscribeToMessageEvents((event: LiveMessageEvent) => {
      if (event.message.channelId === context.channelId) {
        latestMsg = event.message;
      }
    });

    try {
      const response = await context.sendAndWait(fullCommand);
      let finalMsg = response ?? latestMsg;

      if (!finalMsg) {
        return { status: 'error', message: 'Ruleta no recibió respuesta' };
      }

      let clickedCustomId: string | null = null;
      const buttons = context.interactionHelper.extractButtons(finalMsg);

      if (ruletaCfg.useButtons && buttons.length > 0) {
        const targetBtn = context.interactionHelper.findButton(finalMsg, {
          keywords: target.keywords,
        });

        if (!targetBtn) {
          reportUnmatchedCasinoButtons({
            context,
            gameId: 'ruleta',
            message: finalMsg,
            expectedKeywords: target.keywords,
          });
          return {
            status: 'error',
            message: `Botón de Ruleta ("${target.arg}") no encontrado (registrado en Terminal 3)`,
            metadata: { betAmount, betType: ruletaCfg.betType, arg: target.arg },
          };
        }

        clickedCustomId = targetBtn.custom_id ?? null;
        const afterClick = await context.interactionHelper.clickButton(finalMsg, targetBtn);
        if (afterClick) {
          finalMsg = afterClick;
        }
      }

      const text = context.interactionHelper.messageText(finalMsg);
      const outcome = detectRuletaOutcome(text);
      if (outcome) {
        const returned = outcome === 'win' ? betAmount * 2 : 0;
        context.casinoStatsStore?.recordOutcome({
          accountId: context.account.id,
          game: 'ruleta',
          outcome,
          betAmount,
          returnedAmount: returned,
        });
      }

      return {
        status: 'ok',
        clickedCustomId,
        metadata: { betAmount, betType: ruletaCfg.betType, arg: target.arg, outcome },
      };
    } finally {
      unsubscribe();
    }
  }
}
