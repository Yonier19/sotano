import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  resolveAccountCommand,
  type CommandContext,
  type LiveMessageEvent,
} from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { BotMessage } from '../../core/interactionHelper.js';
import type { BotCommand } from '../../data/models.js';
import {
  defaultMinigameDictionaryStore,
  detectMinigameType,
  extractMinigameQuestionText,
  extractMinigameRawText,
  findMatchingAnswerButton,
  findMinigameAnswer,
  isMinigameResultMessage,
  type MinigameDictionary,
  type MinigameDictionaryStore,
  type MinigameType,
} from './minigame-answers.js';

export const SOTANO_TRIVIA_COMMAND_ID = 'sotano-trivia';
export const SOTANO_EMOJI_COMMAND_ID = 'sotano-emoji';
export const SOTANO_PELICULA_COMMAND_ID = 'sotano-pelicula';
export const SOTANO_ANIME_COMMAND_ID = 'sotano-anime';

export const DEFAULT_MINIGAME_INTERVAL_SEC = 300;
export const DEFAULT_MINIGAME_ROUND_TIMEOUT_MS = 20_000;
const NEKOTINA_BOT_ID = '429457053791158281';

export const MINIGAME_COMMAND_ID_BY_TYPE: Record<MinigameType, string> = {
  trivia: SOTANO_TRIVIA_COMMAND_ID,
  emoji: SOTANO_EMOJI_COMMAND_ID,
  pelicula: SOTANO_PELICULA_COMMAND_ID,
  anime: SOTANO_ANIME_COMMAND_ID,
};

export interface MinigameHandleResult {
  detected: boolean;
  type: MinigameType | null;
  answered: boolean;
  answeredVia?: 'chat' | 'button';
  clickedCustomId?: string | null;
  answer?: string;
  matchedKey?: string;
  unknownQuestion?: string;
  skippedReason?:
    | 'not-sotano-bot'
    | 'not-minigame'
    | 'result-message'
    | 'disabled'
    | 'duplicate-message'
    | 'empty-question';
}

export interface UnknownMinigameQuestionEvent {
  id: string;
  category: MinigameType;
  questionText: string;
  channelId: string;
  accountId: string;
  messageId: string;
  detectedAt: string;
  buttons?: Array<{ label?: string; custom_id?: string }>;
}

export interface MinigameAutoResponderEvents {
  unknownQuestion: (payload: UnknownMinigameQuestionEvent) => void;
}

export interface MinigameHandleOptions {
  expectedType?: MinigameType | null;
  bypassEnabledCheck?: boolean;
}

function isFromSotanoBotOrAllowed(message: BotMessage, context: CommandContext): boolean {
  if (!message.authorId) {
    return true;
  }
  if (message.authorId === NEKOTINA_BOT_ID) {
    return false;
  }

  const sotanoBotId = context.currentState.settings.sotanoBotId.trim();
  if (sotanoBotId.length > 0) {
    return message.authorId === sotanoBotId;
  }

  // When sotanoBotId is not explicitly set, require embeds or an allowed non-Nekotina bot ID
  const allowedNonNeko = context.currentState.settings.allowedBotIds
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && id !== NEKOTINA_BOT_ID);
  if (allowedNonNeko.includes(message.authorId)) {
    return true;
  }

  return Boolean(message.embeds && message.embeds.length > 0);
}

function isMinigameEnabledForAccount(type: MinigameType, context: CommandContext): boolean {
  const commandId = MINIGAME_COMMAND_ID_BY_TYPE[type];
  const allCommands = [...context.currentState.commands, ...context.account.customCommands];
  const cmd = allCommands.find((c) => c.id === commandId);
  if (!cmd) {
    return false;
  }
  return resolveAccountCommand(context.account, cmd).enabled;
}

/**
 * Stateful, deduplicated static-dictionary responder for SótanoBotAPP minigames
 * (`*trivia`, `*emoji`, `*pelicula`, `*anime`).
 *
 * Listens to both `MESSAGE_CREATE` and `MESSAGE_UPDATE` events:
 * - Immediately replies in chat when a question matches `MINIGAME_ANSWERS`.
 * - Records unknown questions in `DiagnosticEngine` (Terminal 3) for easy addition.
 */
export class MinigameAutoResponder extends EventEmitter {
  private readonly customDictionary?: MinigameDictionary;
  private readonly dictionaryStore: MinigameDictionaryStore;
  private readonly answeredMessageKeys = new Set<string>();
  private readonly reportedUnknownKeys = new Set<string>();
  private readonly pendingQuestions = new Map<string, UnknownMinigameQuestionEvent>();

  constructor(
    options: { dictionary?: MinigameDictionary; dictionaryStore?: MinigameDictionaryStore } = {},
  ) {
    super();
    this.customDictionary = options.dictionary;
    this.dictionaryStore = options.dictionaryStore ?? defaultMinigameDictionaryStore;
  }

  getPendingUnknownQuestions(): UnknownMinigameQuestionEvent[] {
    return Array.from(this.pendingQuestions.values()).sort((a, b) =>
      b.detectedAt.localeCompare(a.detectedAt),
    );
  }

  resolvePendingQuestion(params: {
    id?: string;
    category?: MinigameType;
    questionText?: string;
    messageId?: string;
  }): boolean {
    let removed = false;
    if (params.id && this.pendingQuestions.delete(params.id)) {
      removed = true;
    }
    const targetQ = params.questionText?.trim().toLowerCase();
    for (const [key, item] of Array.from(this.pendingQuestions.entries())) {
      if (
        (params.messageId && item.messageId === params.messageId) ||
        (targetQ &&
          item.questionText.trim().toLowerCase() === targetQ &&
          (!params.category || item.category === params.category))
      ) {
        this.pendingQuestions.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  override on<K extends keyof MinigameAutoResponderEvents>(
    eventName: K,
    listener: MinigameAutoResponderEvents[K],
  ): this {
    return super.on(eventName, listener);
  }

  override off<K extends keyof MinigameAutoResponderEvents>(
    eventName: K,
    listener: MinigameAutoResponderEvents[K],
  ): this {
    return super.off(eventName, listener);
  }

  private getActiveDictionary(): MinigameDictionary {
    return this.customDictionary ?? this.dictionaryStore.getLiveRef();
  }

  private rememberBounded(set: Set<string>, key: string, maxSize = 500): void {
    set.add(key);
    if (set.size > maxSize) {
      const oldest = set.values().next().value;
      if (oldest) set.delete(oldest);
    }
  }

  async handleMessageEvent(
    eventType: 'MESSAGE_CREATE' | 'MESSAGE_UPDATE',
    message: BotMessage,
    context: CommandContext,
    options: MinigameHandleOptions = {},
  ): Promise<MinigameHandleResult> {
    if (!isFromSotanoBotOrAllowed(message, context)) {
      return {
        detected: false,
        type: null,
        answered: false,
        skippedReason: 'not-sotano-bot',
      };
    }

    const rawText = extractMinigameRawText(message);
    if (!rawText) {
      return {
        detected: false,
        type: null,
        answered: false,
        skippedReason: 'empty-question',
      };
    }

    if (isMinigameResultMessage(rawText)) {
      return {
        detected: false,
        type: null,
        answered: false,
        skippedReason: 'result-message',
      };
    }

    const detectedType = options.expectedType ?? detectMinigameType(message);
    const match = findMinigameAnswer(message, detectedType, this.getActiveDictionary());
    const effectiveType = match?.type ?? detectedType;

    if (!effectiveType) {
      return {
        detected: false,
        type: null,
        answered: false,
        skippedReason: 'not-minigame',
      };
    }

    if (!options.bypassEnabledCheck && !isMinigameEnabledForAccount(effectiveType, context)) {
      return {
        detected: true,
        type: effectiveType,
        answered: false,
        skippedReason: 'disabled',
      };
    }

    const dedupKey = `${context.account.id}:${message.id || rawText.slice(0, 64)}`;
    if (this.answeredMessageKeys.has(dedupKey)) {
      return {
        detected: true,
        type: effectiveType,
        answered: false,
        skippedReason: 'duplicate-message',
      };
    }

    if (match) {
      this.rememberBounded(this.answeredMessageKeys, dedupKey);
      const enabledButtons = context.interactionHelper.findEnabledButtons(message);

      if (enabledButtons.length > 0) {
        const matchedButton = findMatchingAnswerButton(enabledButtons, match.answer);
        if (matchedButton) {
          context.logger.success(
            `[minigames:${match.type}] Coincidencia (${match.matchMode}, ${eventType}) -> pulsando botón "${matchedButton.label ?? matchedButton.custom_id ?? match.answer}".`,
            {
              minigameType: match.type,
              matchedKey: match.matchedKey,
              answer: match.answer,
              buttonLabel: matchedButton.label,
              custom_id: matchedButton.custom_id,
              messageId: message.id,
            },
          );
          await context.interactionHelper.clickButton(message, matchedButton);
          return {
            detected: true,
            type: match.type,
            answered: true,
            answeredVia: 'button',
            clickedCustomId: matchedButton.custom_id ?? null,
            answer: match.answer,
            matchedKey: match.matchedKey,
          };
        }

        // Buttons present but none matched expected label: report to Terminal 3 and fallback to chat
        const labels = enabledButtons.map((b) => b.label ?? b.custom_id ?? '(sin etiqueta)').join(', ');
        context.diagnosticEngine?.recordUnhandled(
          `minigames:${match.type}`,
          `Botón de respuesta no encontrado (${match.type})`,
          `Respuesta esperada="${match.answer}", pero botones disponibles=[${labels}]. Se envía respuesta por chat como respaldo.`,
          {
            accountId: context.account.id,
            commandId: MINIGAME_COMMAND_ID_BY_TYPE[match.type],
            sample: { answer: match.answer, buttons: enabledButtons },
          },
        );
      }

      context.logger.success(
        `[minigames:${match.type}] Coincidencia (${match.matchMode}, ${eventType}) -> respondiendo "${match.answer}" inmediatamente por chat.`,
        {
          minigameType: match.type,
          matchedKey: match.matchedKey,
          answer: match.answer,
          messageId: message.id,
        },
      );
      await context.sendMessage(match.answer, message.channelId);
      return {
        detected: true,
        type: match.type,
        answered: true,
        answeredVia: 'chat',
        answer: match.answer,
        matchedKey: match.matchedKey,
      };
    }

    // Unknown question: log into DiagnosticEngine (Terminal 3) and emit live-learning event
    const extractedQuestion = extractMinigameQuestionText(message) || rawText;
    const unknownKey = `${effectiveType}::${message.id || extractedQuestion.toLowerCase()}`;
    if (!this.reportedUnknownKeys.has(unknownKey)) {
      this.rememberBounded(this.reportedUnknownKeys, unknownKey);
      const compactQuestion = extractedQuestion.replace(/\s+/g, ' ').trim();
      const shortTitle = compactQuestion.slice(0, 90);
      const suggestedEntry = `${JSON.stringify(compactQuestion)}: "TU_RESPUESTA_AQUI",`;
      const detail = `Pregunta nueva sin respuesta en minigames-db.json | tipo=${effectiveType} | evento=${eventType} | texto="${compactQuestion.slice(
        0,
        350,
      )}" | agregar: ${suggestedEntry}`;

      context.logger.warn(`[minigames:${effectiveType}] Pregunta no encontrada: "${shortTitle}"`, {
        minigameType: effectiveType,
        extractedQuestion: compactQuestion,
        suggestedEntry,
      });

      context.diagnosticEngine?.recordMissingFeature(
        `minigames:${effectiveType}`,
        `Pregunta sin respuesta (${effectiveType}): ${shortTitle}`,
        detail,
        {
          accountId: context.account.id,
          commandId: MINIGAME_COMMAND_ID_BY_TYPE[effectiveType],
          sample: {
            type: effectiveType,
            eventType,
            messageId: message.id,
            extractedQuestion: compactQuestion,
            rawText,
            suggestedEntry,
          },
        },
      );

      const enabledButtons = context.interactionHelper.findEnabledButtons(message);
      const pendingEvent: UnknownMinigameQuestionEvent = {
        id: `unk-${crypto.randomBytes(5).toString('hex')}`,
        category: effectiveType,
        questionText: compactQuestion,
        channelId: message.channelId,
        accountId: context.account.id,
        messageId: message.id,
        detectedAt: new Date().toISOString(),
        buttons:
          enabledButtons.length > 0
            ? enabledButtons.map((b) => ({ label: b.label, custom_id: b.custom_id }))
            : undefined,
      };
      this.pendingQuestions.set(pendingEvent.id, pendingEvent);
      if (this.pendingQuestions.size > 50) {
        const oldestKey = this.pendingQuestions.keys().next().value;
        if (oldestKey) this.pendingQuestions.delete(oldestKey);
      }
      this.emit('unknownQuestion', pendingEvent);
    }

    return {
      detected: true,
      type: effectiveType,
      answered: false,
      unknownQuestion: extractedQuestion,
    };
  }
}

abstract class BaseSotanoMinigameCommandModule extends BaseCommandModule {
  abstract readonly minigameType: MinigameType;
  abstract readonly commandPrefix: `*${MinigameType}`;

  readonly defaultIntervalSec = DEFAULT_MINIGAME_INTERVAL_SEC;
  readonly chainKey = null;

  private readonly roundTimeoutMs: number;
  private readonly fallbackResponder: MinigameAutoResponder;

  constructor(options: { roundTimeoutMs?: number; dictionary?: MinigameDictionary } = {}) {
    super();
    this.roundTimeoutMs = options.roundTimeoutMs ?? DEFAULT_MINIGAME_ROUND_TIMEOUT_MS;
    this.fallbackResponder = new MinigameAutoResponder({ dictionary: options.dictionary });
  }

  defaultCommand(): BotCommand {
    return {
      id: this.id,
      name: this.name,
      commandText: this.commandPrefix,
      category: 'sotano-minigames',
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
    return text === this.commandPrefix || text.startsWith(`${this.commandPrefix} `);
  }

  async execute(context: CommandContext): Promise<CommandExecutionResult> {
    const responder = context.minigameResponder ?? this.fallbackResponder;

    if (context.isDryRun) {
      await context.sendMessage(context.commandText);
      context.logger.info(
        `[DRY-RUN] Minijuego "${context.commandText}" simulado (diccionario estático listo).`,
      );
      return {
        status: 'ok',
        message: `Dry-run ${this.commandPrefix} ejecutado`,
        metadata: { dryRun: true, minigameType: this.minigameType },
      };
    }

    context.logger.info(
      `Iniciando minijuego "${context.commandText}" (escuchando MESSAGE_CREATE / MESSAGE_UPDATE hasta ${Math.round(
        this.roundTimeoutMs / 1000,
      )}s).`,
    );

    let settled = false;

    return new Promise<CommandExecutionResult>((resolve) => {
      let unsubscribe: () => void = () => undefined;

      const finish = (result: CommandExecutionResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        unsubscribe();
        resolve(result);
      };

      const timeoutHandle = setTimeout(() => {
        context.logger.warn(
          `[minigames:${this.minigameType}] Tiempo límite (${Math.round(
            this.roundTimeoutMs / 1000,
          )}s) alcanzado sin respuesta de SótanoBotAPP.`,
        );
        finish({
          status: 'ok',
          message: `Sin pregunta detectada para ${this.commandPrefix} en ${Math.round(
            this.roundTimeoutMs / 1000,
          )}s`,
          metadata: { minigameType: this.minigameType, answered: false, timedOut: true },
        });
      }, this.roundTimeoutMs);

      const inspectEvent = async (
        eventType: 'MESSAGE_CREATE' | 'MESSAGE_UPDATE',
        incoming: BotMessage,
      ) => {
        if (settled) return;
        if (incoming.channelId !== context.channelId) return;

        const cooldownSec = context.interactionHelper.detectCooldownSec(incoming);
        if (cooldownSec !== null) {
          context.logger.warn(
            `[minigames:${this.minigameType}] Cooldown detectado: ${cooldownSec}s restantes.`,
          );
          finish({
            status: 'cooldown',
            cooldownRemainingSec: cooldownSec,
            nextDelaySec: cooldownSec,
            message: `Cooldown detectado (${cooldownSec}s)`,
          });
          return;
        }

        const handled = await responder.handleMessageEvent(eventType, incoming, context, {
          expectedType: this.minigameType,
          bypassEnabledCheck: true,
        });

        if (handled.answered) {
          finish({
            status: 'ok',
            clickedCustomId: handled.clickedCustomId ?? null,
            message:
              handled.answeredVia === 'button'
                ? `Botón de respuesta confirmado: ${handled.answer}`
                : `Respuesta enviada: ${handled.answer}`,
            metadata: {
              minigameType: handled.type ?? this.minigameType,
              answered: true,
              answeredVia: handled.answeredVia ?? 'chat',
              answer: handled.answer,
              matchedKey: handled.matchedKey,
            },
          });
          return;
        }

        if (handled.detected && handled.unknownQuestion) {
          finish({
            status: 'ok',
            message: 'Pregunta nueva registrada en Terminal 3',
            metadata: {
              minigameType: handled.type ?? this.minigameType,
              answered: false,
              unknownQuestion: handled.unknownQuestion,
            },
          });
        }
      };

      const onEvent = (event: LiveMessageEvent) => {
        void inspectEvent(event.type, event.message);
      };

      unsubscribe = context.subscribeToMessageEvents(onEvent);

      void (async () => {
        try {
          await context.sendMessage(context.commandText);
          if (!settled) {
            const initial = await context.waitForNekotinaResponse({
              timeoutMs: Math.min(8_000, this.roundTimeoutMs),
            });
            if (initial && !settled) {
              await inspectEvent('MESSAGE_CREATE', initial);
            }
          }
        } catch (err) {
          finish({
            status: 'error',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      })();
    });
  }
}

export class SotanoTriviaCommandModule extends BaseSotanoMinigameCommandModule {
  readonly id = SOTANO_TRIVIA_COMMAND_ID;
  readonly name = 'Minijuego: Trivia';
  readonly minigameType: MinigameType = 'trivia';
  readonly commandPrefix = '*trivia' as const;
}

export class SotanoEmojiCommandModule extends BaseSotanoMinigameCommandModule {
  readonly id = SOTANO_EMOJI_COMMAND_ID;
  readonly name = 'Minijuego: Adivina Emoji';
  readonly minigameType: MinigameType = 'emoji';
  readonly commandPrefix = '*emoji' as const;
}

export class SotanoPeliculaCommandModule extends BaseSotanoMinigameCommandModule {
  readonly id = SOTANO_PELICULA_COMMAND_ID;
  readonly name = 'Minijuego: Película';
  readonly minigameType: MinigameType = 'pelicula';
  readonly commandPrefix = '*pelicula' as const;
}

export class SotanoAnimeCommandModule extends BaseSotanoMinigameCommandModule {
  readonly id = SOTANO_ANIME_COMMAND_ID;
  readonly name = 'Minijuego: Anime';
  readonly minigameType: MinigameType = 'anime';
  readonly commandPrefix = '*anime' as const;
}
