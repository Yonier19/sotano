import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { CommandContext, LiveMessageEvent } from '../../core/commandContext.js';
import type {
  BotMessage,
  DiscordButtonComponent,
  InteractionHelper,
} from '../../core/interactionHelper.js';
import type { BotCommand } from '../../data/models.js';

export const CRIME_COMMAND_ID = 'crime';
export const DEFAULT_CRIME_INTERVAL_SEC = 63; // Exact 63 seconds
export const DEFAULT_CRIME_BUTTON_KEYWORDS = [
  'asaltar',
  'saquear barco',
  'lavar dinero',
] as const;

const RANDOM_KEYWORDS = new Set(['random', 'aleatorio', 'azar', '*']);

/**
 * Recognizes Nekotina's edited turn-end embed (`Resultado en ...`) after pressing a crime option.
 */
export function isCrimeResultEmbed(
  message: BotMessage | null | undefined,
  helper: InteractionHelper,
): boolean {
  if (!message) return false;
  const text = helper.messageText(message);
  return /\bresultado\s+en\b/i.test(text);
}

function matchesKeyword(button: DiscordButtonComponent, keyword: string): boolean {
  const normalized = keyword.trim().toLowerCase();
  if (!normalized) return false;
  const label = button.label?.toLowerCase() ?? '';
  const cid = button.custom_id?.toLowerCase() ?? '';
  const emoji = button.emoji?.name?.toLowerCase() ?? '';
  return label.includes(normalized) || cid.includes(normalized) || emoji.includes(normalized);
}

export class CrimeCommandModule extends BaseCommandModule {
  readonly id = CRIME_COMMAND_ID;
  readonly name = 'Crime';
  readonly defaultIntervalSec = DEFAULT_CRIME_INTERVAL_SEC;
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
      commandText: '!crime',
      botTarget: 'Nekotina',
      intervalSec: this.defaultIntervalSec,
      enabled: true,
      autoConfirmButton: true,
      buttonKeywords: [...DEFAULT_CRIME_BUTTON_KEYWORDS],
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

  private selectCrimeButton(
    message: BotMessage,
    context: CommandContext,
  ): { button: DiscordButtonComponent | null; selectionMode: 'customId' | 'keyword' | 'random' | 'style' | 'none' } {
    const enabledButtons = context.interactionHelper.findEnabledButtons(message);
    if (enabledButtons.length === 0) {
      return { button: null, selectionMode: 'none' };
    }

    // 1. Explicit customIds always take top priority
    if (context.command.buttonCustomIds.length > 0) {
      const byId = context.interactionHelper.findButton(message, {
        customIds: context.command.buttonCustomIds,
      });
      if (byId) {
        return { button: byId, selectionMode: 'customId' };
      }
    }

    const configuredKeywords = context.command.buttonKeywords
      .map((kw) => kw.trim())
      .filter((kw) => kw.length > 0);
    const wantsRandom = configuredKeywords.some((kw) => RANDOM_KEYWORDS.has(kw.toLowerCase()));
    const filterKeywords = configuredKeywords.filter((kw) => !RANDOM_KEYWORDS.has(kw.toLowerCase()));
    const effectiveKeywords =
      filterKeywords.length > 0 ? filterKeywords : [...DEFAULT_CRIME_BUTTON_KEYWORDS];

    // 2. Random selection among enabled matching crime buttons (or any enabled button)
    if (wantsRandom) {
      const matching = enabledButtons.filter((btn) =>
        effectiveKeywords.some((kw) => matchesKeyword(btn, kw)),
      );
      const pool = matching.length > 0 ? matching : enabledButtons;
      const idx = Math.min(pool.length - 1, Math.floor(this.randomFn() * pool.length));
      return { button: pool[idx] ?? null, selectionMode: 'random' };
    }

    // 3. Ordered keyword match (default includes "asaltar", "saquear barco", "lavar dinero")
    const byKeyword = context.interactionHelper.findButton(message, {
      keywords: effectiveKeywords,
    });
    if (byKeyword) {
      return { button: byKeyword, selectionMode: 'keyword' };
    }

    // 4. Fallback to enabled green button (style === 3) to preserve existing behavior
    const byStyle = context.interactionHelper.findButton(message, { style: 3 });
    if (byStyle) {
      return { button: byStyle, selectionMode: 'style' };
    }

    return { button: null, selectionMode: 'none' };
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    context.logger.info(`Ejecutando "${context.commandText}" en canal ${context.channelId}`);

    let targetMessageId: string | null = null;
    let editedResultEmbed: BotMessage | null = null;
    const unsubscribe = context.subscribeToMessageEvents((event: LiveMessageEvent) => {
      if (event.type !== 'MESSAGE_UPDATE') return;
      if (event.message.channelId !== context.channelId) return;
      if (targetMessageId && event.message.id !== targetMessageId) return;
      if (isCrimeResultEmbed(event.message, context.interactionHelper)) {
        editedResultEmbed = event.message;
      }
    });

    try {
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

      targetMessageId = response.id;

      if (isCrimeResultEmbed(response, context.interactionHelper)) {
        context.logger.success('Crime: embed "Resultado en ..." detectado (fin de turno).');
        return {
          status: 'ok',
          clickedCustomId: null,
          metadata: { turnCompleted: true, resultEmbedDetected: true },
        };
      }

      const { button, selectionMode } = this.selectCrimeButton(response, context);

      if (button) {
        const afterClick = await context.interactionHelper.clickButton(response, button);
        const resultDetected =
          isCrimeResultEmbed(afterClick, context.interactionHelper) || editedResultEmbed !== null;

        context.logger.success(
          `Crime botón pulsado (${selectionMode}): ${button.label ?? button.custom_id ?? 'style=3'}${
            resultDetected ? ' — Resultado en progreso (fin de turno)' : ''
          }`,
        );
        return {
          status: 'ok',
          clickedCustomId: button.custom_id ?? null,
          metadata: {
            selectionMode,
            clickedLabel: button.label ?? null,
            turnCompleted: resultDetected,
            resultEmbedDetected: resultDetected,
          },
        };
      }

      context.logger.info('Crime completado sin botones habilitados para pulsar.');
      return { status: 'ok', clickedCustomId: null };
    } finally {
      unsubscribe();
    }
  }
}
