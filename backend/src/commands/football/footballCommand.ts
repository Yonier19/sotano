import {
  checkCasinoPreconditions,
  reportUnmatchedCasinoButtons,
} from '../../core/casinoUtils.js';
import type { CommandContext, LiveMessageEvent } from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { BotMessage } from '../../core/interactionHelper.js';
import type { BotCommand, FootballChoice } from '../../data/models.js';

export const FOOTBALL_COMMAND_ID = 'football';
export const DEFAULT_FOOTBALL_INTERVAL_SEC = 45;

export type ResolvedFootballChoice = 'local' | 'visitante' | 'empate';

export function resolveFootballChoice(
  choice: FootballChoice,
  randomFn: () => number = Math.random,
): ResolvedFootballChoice {
  if (choice !== 'random') return choice;
  const options: ResolvedFootballChoice[] = ['local', 'visitante', 'empate'];
  const idx = Math.min(options.length - 1, Math.floor(randomFn() * options.length));
  return options[idx]!;
}

export function detectFootballOutcome(text: string): 'win' | 'loss' | 'draw' | null {
  const lower = text.toLowerCase();
  if (/ganaste|victoria|acertaste|premio|you win/i.test(lower)) return 'win';
  if (/empate.*devuel|reembols|push/i.test(lower)) return 'draw';
  if (/perdiste|derrota|fallaste|you lose|no acertaste/i.test(lower)) return 'loss';
  return null;
}

export class FootballCommandModule extends BaseCommandModule {
  readonly id = FOOTBALL_COMMAND_ID;
  readonly name = 'Football Studio';
  readonly defaultIntervalSec = DEFAULT_FOOTBALL_INTERVAL_SEC;
  readonly chainKey = null;

  private readonly randomFn: () => number;

  constructor(options: { randomFn?: () => number } = {}) {
    super();
    this.randomFn = options.randomFn ?? Math.random;
  }

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: '*football',
      botTarget: 'Sotano',
      intervalSec: this.defaultIntervalSec,
      enabled: false,
      autoConfirmButton: true,
      buttonKeywords: ['local', 'visitante', 'empate'],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };
  }

  matches(command: BotCommand): boolean {
    if (command.id.toLowerCase() === this.id) return true;
    const text = command.commandText.trim().toLowerCase();
    return text === '*football' || text.startsWith('*football ');
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const pre = checkCasinoPreconditions(context, 'football');
    if (!pre.ok) {
      return {
        status: pre.nextDelaySec ? 'cooldown' : 'skipped',
        message: pre.reason,
        nextDelaySec: pre.nextDelaySec,
      };
    }

    const betAmount = pre.betAmount;
    const footballCfg = context.currentState.casino.football;
    const resolvedChoice = resolveFootballChoice(footballCfg.choice, this.randomFn);
    const fullCommand = footballCfg.useCommandArg
      ? `*football ${betAmount} ${resolvedChoice}`
      : `*football ${betAmount}`;

    if (context.isDryRun) {
      await context.sendMessage(fullCommand);
      const payoutMult = resolvedChoice === 'empate' ? 8 : 2;
      context.casinoStatsStore?.recordOutcome({
        accountId: context.account.id,
        game: 'football',
        outcome: 'win',
        betAmount,
        returnedAmount: betAmount * payoutMult,
      });
      context.logger.info(`[DRY-RUN] Football Studio simulado: ${fullCommand} (${resolvedChoice})`);
      return {
        status: 'ok',
        message: `Dry-run Football (${resolvedChoice})`,
        metadata: { dryRun: true, betAmount, choice: resolvedChoice },
      };
    }

    context.logger.info(`Ejecutando Football Studio: "${fullCommand}" (elección=${resolvedChoice})`);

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
        return { status: 'error', message: 'Football Studio no recibió respuesta' };
      }

      let clickedCustomId: string | null = null;
      const buttons = context.interactionHelper.extractButtons(finalMsg);

      if (!footballCfg.useCommandArg && buttons.length > 0) {
        const keywords = footballCfg.buttonKeywords[resolvedChoice];
        const targetBtn = context.interactionHelper.findButton(finalMsg, { keywords });

        if (!targetBtn) {
          reportUnmatchedCasinoButtons({
            context,
            gameId: 'football',
            message: finalMsg,
            expectedKeywords: keywords,
          });
          return {
            status: 'error',
            message: `Botón de Football ("${resolvedChoice}") no encontrado (registrado en Terminal 3)`,
            metadata: { betAmount, choice: resolvedChoice },
          };
        }

        clickedCustomId = targetBtn.custom_id ?? null;
        const afterClick = await context.interactionHelper.clickButton(finalMsg, targetBtn);
        if (afterClick) {
          finalMsg = afterClick;
        }
      }

      const text = context.interactionHelper.messageText(finalMsg);
      const outcome = detectFootballOutcome(text);
      if (outcome) {
        const multiplier = resolvedChoice === 'empate' ? 8 : 2;
        const returned = outcome === 'win' ? betAmount * multiplier : outcome === 'draw' ? betAmount : 0;
        context.casinoStatsStore?.recordOutcome({
          accountId: context.account.id,
          game: 'football',
          outcome,
          betAmount,
          returnedAmount: returned,
        });
      }

      return {
        status: 'ok',
        clickedCustomId,
        metadata: { betAmount, choice: resolvedChoice, outcome },
      };
    } finally {
      unsubscribe();
    }
  }
}
