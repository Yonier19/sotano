import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  resolveAccountCommand,
  type CommandContext,
  type LiveMessageEvent,
} from '../../core/commandContext.js';
import { BaseCommandModule, type CommandExecutionResult } from '../../core/commandModule.js';
import type { BotMessage } from '../../core/interactionHelper.js';
import { BUILTIN_MINIGAMES } from '../../data/minigamesData.js';
import type { BotCommand } from '../../data/models.js';
import type { MongoPersistenceService } from '../../db/mongoPersistenceService.js';
import {
  DEFAULT_GEMINI_TIMEOUT_MS,
  solveMinigameWithGeminiDetailed,
  type GeminiMinigameSolverFn,
} from '../../services/geminiSolver.js';
import {
  defaultMinigameDictionaryStore,
  detectMinigameType,
  extractMinigameQuestionText,
  extractMinigameRawText,
  extractOfficialAnswerFromResult,
  findMatchingAnswerButton,
  findMinigameAnswer,
  isIrrelevantSotanoMessage,
  isMinigameResultMessage,
  normalizeMinigameKey,
  parseSotanoMinigameMessage,
  type MinigameDictionary,
  type MinigameDictionaryStore,
  type MinigameType,
} from './minigame-answers.js';

export const SOTANO_TRIVIA_COMMAND_ID = 'sotano-trivia';
export const SOTANO_EMOJI_COMMAND_ID = 'sotano-emoji';
export const SOTANO_PELICULA_COMMAND_ID = 'sotano-pelicula';
export const SOTANO_ANIME_COMMAND_ID = 'sotano-anime';

export const DEFAULT_MINIGAME_INTERVAL_SEC = 305;
export const DEFAULT_MINIGAME_ROUND_TIMEOUT_MS = 20_000;
export const ACTIVE_MINIGAME_LOCK_TTL_MS = 20_000;
export const MAX_GEMINI_REPLY_WINDOW_MS = 18_000;
export const DEFAULT_MINIGAME_ANSWER_DELAY_MS = 1_000;
export const DEFAULT_LAST_QUESTION_TTL_MS = 30_000;
export const MIN_LAST_QUESTION_TTL_MS = 25_000;
const NEKOTINA_BOT_ID = '429457053791158281';

export const MINIGAME_COMMAND_IDS = new Set<string>([
  SOTANO_TRIVIA_COMMAND_ID,
  SOTANO_EMOJI_COMMAND_ID,
  SOTANO_PELICULA_COMMAND_ID,
  SOTANO_ANIME_COMMAND_ID,
]);

export function isMinigameCommandId(commandId: string): boolean {
  return MINIGAME_COMMAND_IDS.has(commandId);
}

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
  answerSource?: 'builtin' | 'cache' | 'mongodb' | 'gemini';
  clickedCustomId?: string | null;
  answer?: string;
  matchedKey?: string;
  unknownQuestion?: string;
  learnedAnswer?: string;
  learnedQuestion?: string;
  skippedReason?:
    | 'not-sotano-bot'
    | 'irrelevant-sotano'
    | 'not-minigame'
    | 'result-message'
    | 'disabled'
    | 'duplicate-message'
    | 'stale-gemini'
    | 'empty-question';
}

export interface ActiveChannelQuestion {
  category: MinigameType;
  question: string;
  channelId: string;
  botAuthorId?: string;
  detectedAt: number;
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

function isFromSotanoBotOrAllowed(
  message: BotMessage,
  context: CommandContext,
  knownChannelBotAuthorId?: string,
): boolean {
  if (!message.authorId) {
    return true;
  }
  if (message.authorId === NEKOTINA_BOT_ID) {
    return false;
  }

  const sotanoBotId = context.currentState.settings.sotanoBotId.trim();
  const isExactSotanoFormat =
    parseSotanoMinigameMessage(message) !== null ||
    extractOfficialAnswerFromResult(extractMinigameRawText(message)) !== null;

  if (sotanoBotId.length > 0) {
    if (message.authorId === sotanoBotId) return true;
    // Never drop an exact SótanoBot minigame prompt/result from a bot even if sotanoBotId changed
    if (isExactSotanoFormat && message.authorBot === true) return true;
    return false;
  }

  // When sotanoBotId is not explicitly set, accept:
  // 1) configured allowedBotIds (non-Nekotina),
  // 2) the same bot authorId that posted the active question in this channel,
  // 3) Discord bots (`authorBot === true`), embeds, or exact SótanoBot prompt/result patterns.
  const allowedNonNeko = context.currentState.settings.allowedBotIds
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && id !== NEKOTINA_BOT_ID);
  if (allowedNonNeko.includes(message.authorId)) {
    return true;
  }
  if (knownChannelBotAuthorId && message.authorId === knownChannelBotAuthorId) {
    return true;
  }
  if (message.authorBot === true) {
    return true;
  }
  if (Boolean(message.embeds && message.embeds.length > 0)) {
    return true;
  }
  if (isExactSotanoFormat) {
    return true;
  }

  return false;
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
  private readonly mongoPersistence?: MongoPersistenceService;
  private readonly geminiSolver: GeminiMinigameSolverFn;
  private readonly geminiTimeoutMs: number;
  private readonly maxGeminiReplyWindowMs: number;
  private readonly answerDelayMs: number;
  private readonly lastQuestionTtlMs: number;
  private readonly useBuiltinDictionary: boolean;
  private readonly answeredMessageKeys = new Set<string>();
  private readonly processedQuestionIds = new Set<string>();
  private readonly inFlightMessageKeys = new Set<string>();
  private readonly inFlightChannels = new Map<string, number>();
  private readonly roundGenerationByChannel = new Map<string, number>();
  private readonly reportedUnknownKeys = new Set<string>();
  private readonly inFlightGeminiKeys = new Set<string>();
  private readonly pendingQuestions = new Map<string, UnknownMinigameQuestionEvent>();
  private readonly lastQuestionByChannel = new Map<string, ActiveChannelQuestion>();

  constructor(
    options: {
      dictionary?: MinigameDictionary;
      dictionaryStore?: MinigameDictionaryStore;
      mongoPersistence?: MongoPersistenceService;
      geminiSolver?: GeminiMinigameSolverFn;
      geminiTimeoutMs?: number;
      /** Max elapsed ms from question detection to still allow sending a Gemini reply (default: 18000ms). */
      maxGeminiReplyWindowMs?: number;
      /** Async delay in ms before sending a minigame answer so SótanoBot's collector is ready (default: 1000ms). */
      answerDelayMs?: number;
      /** Retention window in ms for `lastQuestionByChannel` (default: 30000ms, minimum 25000ms). */
      lastQuestionTtlMs?: number;
      /** Whether to check `BUILTIN_MINIGAMES` first in memory (default: true). */
      useBuiltinDictionary?: boolean;
    } = {},
  ) {
    super();
    this.customDictionary = options.dictionary;
    this.dictionaryStore = options.dictionaryStore ?? defaultMinigameDictionaryStore;
    this.mongoPersistence = options.mongoPersistence;
    this.geminiSolver = options.geminiSolver ?? solveMinigameWithGeminiDetailed;
    this.geminiTimeoutMs = options.geminiTimeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
    this.maxGeminiReplyWindowMs = Math.max(
      1_000,
      options.maxGeminiReplyWindowMs ?? MAX_GEMINI_REPLY_WINDOW_MS,
    );
    this.answerDelayMs = Math.max(0, options.answerDelayMs ?? DEFAULT_MINIGAME_ANSWER_DELAY_MS);
    this.lastQuestionTtlMs = Math.max(
      MIN_LAST_QUESTION_TTL_MS,
      options.lastQuestionTtlMs ?? DEFAULT_LAST_QUESTION_TTL_MS,
    );
    this.useBuiltinDictionary = options.useBuiltinDictionary ?? true;
  }

  getPendingUnknownQuestions(): UnknownMinigameQuestionEvent[] {
    return Array.from(this.pendingQuestions.values()).sort((a, b) =>
      b.detectedAt.localeCompare(a.detectedAt),
    );
  }

  /**
   * Returns true while a minigame answer is currently being looked up (MongoDB/Gemini)
   * or waiting its async 1000ms delivery delay in `channelId`.
   */
  hasActiveInFlightForChannel(channelId: string): boolean {
    if (!channelId) return false;
    return (this.inFlightChannels.get(channelId) ?? 0) > 0;
  }

  private getChannelRoundGeneration(channelId: string): number {
    if (!channelId) return 0;
    return this.roundGenerationByChannel.get(channelId) ?? 0;
  }

  /**
   * Advances the channel round generation whenever a minigame ends or times out,
   * immediately invalidating any late in-flight Gemini answers for that channel.
   */
  markChannelRoundClosed(channelId: string): void {
    if (!channelId) return;
    this.roundGenerationByChannel.set(channelId, this.getChannelRoundGeneration(channelId) + 1);
  }

  private pruneExpiredChannelQuestions(now: number = Date.now()): void {
    for (const [channelId, entry] of this.lastQuestionByChannel.entries()) {
      if (now - entry.detectedAt > this.lastQuestionTtlMs) {
        this.lastQuestionByChannel.delete(channelId);
      }
    }
  }

  getLastQuestionForChannel(channelId: string): ActiveChannelQuestion | null {
    const now = Date.now();
    this.pruneExpiredChannelQuestions(now);
    const found = this.lastQuestionByChannel.get(channelId);
    if (!found || now - found.detectedAt > this.lastQuestionTtlMs) {
      this.lastQuestionByChannel.delete(channelId);
      return null;
    }
    return { ...found };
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
    const activeChannelBotId = message.channelId
      ? this.getLastQuestionForChannel(message.channelId)?.botAuthorId
      : undefined;

    if (!isFromSotanoBotOrAllowed(message, context, activeChannelBotId)) {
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

    // 0. Check finished round / result messages FIRST (e.g. `Tiempo agotado`, `¡Excelente`,
    // `¡Acertaste`, `¡Correcto`, `Incorrecto`, `Fallaste`, or `Era <respuesta>`):
    // execute ONLY passive auto-learning and return immediately — NEVER answer a finished round,
    // even when SótanoBot edits (`MESSAGE_UPDATE`) the original question embed with the result.
    if (isMinigameResultMessage(rawText)) {
      if (message.channelId) {
        this.markChannelRoundClosed(message.channelId);
      }
      const officialAnswer = extractOfficialAnswerFromResult(rawText);
      const lastQuestion = message.channelId
        ? this.getLastQuestionForChannel(message.channelId)
        : null;

      if (officialAnswer && lastQuestion) {
        const passiveDedupKey = `passive:${message.channelId}:${message.id || officialAnswer.toLowerCase()}`;
        if (!this.answeredMessageKeys.has(passiveDedupKey)) {
          this.rememberBounded(this.answeredMessageKeys, passiveDedupKey);

          try {
            if (this.customDictionary) {
              this.customDictionary[lastQuestion.category][lastQuestion.question] = officialAnswer;
            } else {
              await this.dictionaryStore.upsertEntry(
                lastQuestion.category,
                lastQuestion.question,
                officialAnswer,
              );
            }
          } catch {
            // Keep MongoDB upsert flowing even if local JSON write fails
          }

          try {
            await this.mongoPersistence?.persistMinigameEntry(
              lastQuestion.category,
              lastQuestion.question,
              officialAnswer,
              undefined,
              'auto-learned',
            );
          } catch (err) {
            context.diagnosticEngine?.recordError(
              `minigames:${lastQuestion.category}`,
              'Error en auto-aprendizaje automático hacia MongoDB',
              err instanceof Error ? err.message : String(err),
              { accountId: context.account.id },
            );
          }

          this.resolvePendingQuestion({
            category: lastQuestion.category,
            questionText: lastQuestion.question,
          });

          context.logger.success(
            `🧠 Aprendido automáticamente [${lastQuestion.category}]: "${officialAnswer}"`,
            {
              minigameType: lastQuestion.category,
              question: lastQuestion.question,
              answer: officialAnswer,
              channelId: message.channelId,
              source: 'auto-learned',
              passive: true,
            },
          );

          return {
            detected: true,
            type: lastQuestion.category,
            answered: false,
            skippedReason: 'result-message',
            learnedQuestion: lastQuestion.question,
            learnedAnswer: officialAnswer,
          };
        }
      }

      return {
        detected: false,
        type: null,
        answered: false,
        skippedReason: 'result-message',
      };
    }

    // Early silent filter: ignore economy / non-minigame SótanoBot messages
    if (isIrrelevantSotanoMessage(message)) {
      return {
        detected: false,
        type: null,
        answered: false,
        skippedReason: 'irrelevant-sotano',
      };
    }

    const parsedExact = parseSotanoMinigameMessage(message);
    const detectedFromMessage = parsedExact?.category ?? detectMinigameType(message);
    const preferredType = detectedFromMessage ?? options.expectedType ?? null;
    const builtinMatch =
      this.useBuiltinDictionary && !this.customDictionary
        ? findMinigameAnswer(message, preferredType, BUILTIN_MINIGAMES)
        : null;
    const match = findMinigameAnswer(message, preferredType, this.getActiveDictionary());
    const effectiveType = builtinMatch?.type ?? match?.type ?? detectedFromMessage;

    if (!effectiveType) {
      return {
        detected: false,
        type: null,
        answered: false,
        skippedReason: 'not-minigame',
      };
    }

    const extractedQuestion = parsedExact?.question || extractMinigameQuestionText(message) || rawText;
    const compactQuestion = extractedQuestion.replace(/\s+/g, ' ').trim();

    // Always track last active question per channel for passive auto-learning / auto-correction
    if (message.channelId && compactQuestion) {
      this.lastQuestionByChannel.set(message.channelId, {
        category: effectiveType,
        question: compactQuestion,
        channelId: message.channelId,
        botAuthorId: message.authorId,
        detectedAt: Date.now(),
      });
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
    const questionIdKey = message.id ? `${context.account.id}:${message.id}` : null;
    if (
      this.answeredMessageKeys.has(dedupKey) ||
      this.inFlightMessageKeys.has(dedupKey) ||
      (questionIdKey !== null && this.processedQuestionIds.has(questionIdKey))
    ) {
      return {
        detected: true,
        type: effectiveType,
        answered: false,
        skippedReason: 'duplicate-message',
      };
    }

    // Record this SótanoBot question message ID immediately so each question is only attempted
    // ONCE (ignoring any subsequent MESSAGE_UPDATE edits of the same prompt).
    if (questionIdKey !== null) {
      this.rememberBounded(this.processedQuestionIds, questionIdKey);
    }

    // Acquire synchronous in-flight lock BEFORE any async lookup (MongoDB / Gemini / disk I/O)
    // so concurrent callers (subscribeToMessageEvents, waitForNekotinaResponse, processIncomingMessage)
    // can never send duplicate answers for the same Discord message.
    this.inFlightMessageKeys.add(dedupKey);
    const trackedChannelId = message.channelId || context.channelId;
    if (trackedChannelId) {
      this.inFlightChannels.set(
        trackedChannelId,
        (this.inFlightChannels.get(trackedChannelId) ?? 0) + 1,
      );
    }
    try {
      // 1. Priority #1: Built-in dictionary compiled directly into source code (`BUILTIN_MINIGAMES`)
      if (builtinMatch) {
        this.rememberBounded(this.answeredMessageKeys, dedupKey);
        return await this.deliverAnswer({
          type: builtinMatch.type,
          answer: builtinMatch.answer,
          matchedKey: builtinMatch.matchedKey,
          matchMode: `builtin:${builtinMatch.matchMode}`,
          answerSource: 'builtin',
          eventType,
          message,
          context,
        });
      }

      // 2. Priority #2: Direct MongoDB Atlas lookup (`MinigameEntry`) for manually added / auto-learned answers
      if (this.mongoPersistence?.isActive() && !this.customDictionary) {
        try {
          const dbEntry = await this.mongoPersistence.findMinigameEntry(effectiveType, compactQuestion);
          if (dbEntry?.answer) {
            this.rememberBounded(this.answeredMessageKeys, dedupKey);
            await this.dictionaryStore
              .upsertEntry(effectiveType, dbEntry.question, dbEntry.answer)
              .catch(() => undefined);
            return await this.deliverAnswer({
              type: effectiveType,
              answer: dbEntry.answer,
              matchedKey: dbEntry.question,
              matchMode: 'mongodb',
              answerSource: 'mongodb',
              eventType,
              message,
              context,
            });
          }
        } catch {
          // Non-fatal: fall through to hot cache / Gemini fallback
        }
      }

      if (match) {
        this.rememberBounded(this.answeredMessageKeys, dedupKey);
        return await this.deliverAnswer({
          type: match.type,
          answer: match.answer,
          matchedKey: match.matchedKey,
          matchMode: match.matchMode,
          answerSource: 'cache',
          eventType,
          message,
          context,
        });
      }

      // 2b. Direct MongoDB lookup fallback when customDictionary was provided
      if (this.mongoPersistence?.isActive() && this.customDictionary) {
        try {
          const dbEntry = await this.mongoPersistence.findMinigameEntry(effectiveType, compactQuestion);
          if (dbEntry?.answer) {
            this.rememberBounded(this.answeredMessageKeys, dedupKey);
            this.customDictionary[effectiveType][dbEntry.question] = dbEntry.answer;
            return await this.deliverAnswer({
              type: effectiveType,
              answer: dbEntry.answer,
              matchedKey: dbEntry.question,
              matchMode: 'mongodb',
              answerSource: 'mongodb',
              eventType,
              message,
              context,
            });
          }
        } catch {
          // Non-fatal: proceed to Gemini fallback / manual learning
        }
      }

      // 3. Gemini fallback when question is not yet cached in MongoDB / dictionary
      const normKey = normalizeMinigameKey(effectiveType, compactQuestion) || compactQuestion.toLowerCase();
      const geminiLockKey = `${context.account.id}:${effectiveType}:${message.id || normKey}`;

      if (this.inFlightGeminiKeys.has(geminiLockKey)) {
        return {
          detected: true,
          type: effectiveType,
          answered: false,
          skippedReason: 'duplicate-message',
        };
      }

      this.inFlightGeminiKeys.add(geminiLockKey);
      const questionDetectedAt = Date.now();
      const startRoundGeneration = this.getChannelRoundGeneration(trackedChannelId);
      const checkStaleGemini = (): string | null => {
        if (this.getChannelRoundGeneration(trackedChannelId) !== startRoundGeneration) {
          return 'ronda ya finalizada/cerrada';
        }
        const elapsedMs = Date.now() - questionDetectedAt;
        if (elapsedMs > this.maxGeminiReplyWindowMs) {
          return `${Math.round(elapsedMs / 1000)}s superó el límite de ${Math.round(
            this.maxGeminiReplyWindowMs / 1000,
          )}s`;
        }
        return null;
      };

      try {
        const enabledButtons = context.interactionHelper.findEnabledButtons(message);
        const buttonOptions = enabledButtons
          .map((b) => b.label?.trim() ?? '')
          .filter((label) => label.length > 0);

        const geminiResult = await this.geminiSolver({
          category: effectiveType,
          question: compactQuestion,
          options: buttonOptions.length > 0 ? buttonOptions : undefined,
          timeoutMs: this.geminiTimeoutMs,
        });

        if (geminiResult.answer) {
          const staleReason = checkStaleGemini();
          const roundWasClosed =
            this.getChannelRoundGeneration(trackedChannelId) !== startRoundGeneration;

          if (staleReason) {
            context.logger.warn(
              `[minigames:${effectiveType}] Respuesta tardía de Gemini descartada ("${geminiResult.answer}"): ${staleReason}.`,
              {
                minigameType: effectiveType,
                question: compactQuestion,
                answer: geminiResult.answer,
                staleReason,
                discarded: true,
              },
            );
            // Save to cache/MongoDB only if the round wasn't already closed & auto-learned with official answer
            if (!roundWasClosed) {
              try {
                if (this.customDictionary) {
                  this.customDictionary[effectiveType][compactQuestion] = geminiResult.answer;
                } else {
                  await this.dictionaryStore.upsertEntry(
                    effectiveType,
                    compactQuestion,
                    geminiResult.answer,
                  );
                }
              } catch {
                // Non-fatal
              }
              try {
                const existingDb = await this.mongoPersistence?.findMinigameEntry(
                  effectiveType,
                  compactQuestion,
                );
                if (!existingDb) {
                  await this.mongoPersistence?.persistMinigameEntry(
                    effectiveType,
                    compactQuestion,
                    geminiResult.answer,
                    undefined,
                    'gemini',
                  );
                }
              } catch {
                // Non-fatal
              }
            }
            return {
              detected: true,
              type: effectiveType,
              answered: false,
              skippedReason: 'stale-gemini',
            };
          }

          this.rememberBounded(this.answeredMessageKeys, dedupKey);
          const delivered = await this.deliverAnswer({
            type: effectiveType,
            answer: geminiResult.answer,
            matchedKey: compactQuestion,
            matchMode: 'gemini',
            answerSource: 'gemini',
            eventType,
            message,
            context,
            abortIfStale: checkStaleGemini,
          });

          if (!delivered.answered) {
            return delivered;
          }

          // Automatically cache in memory/disk AND MongoDB with source: "gemini"
          try {
            if (this.customDictionary) {
              this.customDictionary[effectiveType][compactQuestion] = geminiResult.answer;
            } else {
              await this.dictionaryStore.upsertEntry(
                effectiveType,
                compactQuestion,
                geminiResult.answer,
              );
            }
          } catch {
            // Keep MongoDB & Discord answer flowing even if local JSON write fails
          }

          try {
            await this.mongoPersistence?.persistMinigameEntry(
              effectiveType,
              compactQuestion,
              geminiResult.answer,
              undefined,
              'gemini',
            );
          } catch (persistErr) {
            context.diagnosticEngine?.recordError(
              `minigames:${effectiveType}`,
              'Error guardando respuesta de Gemini en MongoDB',
              persistErr instanceof Error ? persistErr.message : String(persistErr),
              { accountId: context.account.id },
            );
          }

          context.logger.success(
            `🤖 Gemini resolvió y guardó [${effectiveType}]: "${geminiResult.answer}"`,
            {
              minigameType: effectiveType,
              question: compactQuestion,
              answer: geminiResult.answer,
              source: 'gemini',
              answeredVia: delivered.answeredVia,
            },
          );

          return delivered;
        }

        if (geminiResult.error) {
          context.logger.warn(
            `[minigames:${effectiveType}] Respaldo Gemini falló (${geminiResult.error}); derivando a aprendizaje manual.`,
          );
          context.diagnosticEngine?.recordError(
            `minigames:${effectiveType}`,
            `Fallo en respaldo Gemini (${effectiveType})`,
            geminiResult.error,
            {
              accountId: context.account.id,
              commandId: MINIGAME_COMMAND_ID_BY_TYPE[effectiveType],
            },
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        context.logger.warn(
          `[minigames:${effectiveType}] Error inesperado en Gemini (${msg}); derivando a aprendizaje manual.`,
        );
        context.diagnosticEngine?.recordError(
          `minigames:${effectiveType}`,
          `Excepción en respaldo Gemini (${effectiveType})`,
          msg,
          {
            accountId: context.account.id,
            commandId: MINIGAME_COMMAND_ID_BY_TYPE[effectiveType],
          },
        );
      } finally {
        this.inFlightGeminiKeys.delete(geminiLockKey);
      }

      // 4. Unknown question fallback (Gemini unavailable or failed): log into Terminal 3 & emit live-learning WS event
      const unknownKey = `${effectiveType}::${message.id || extractedQuestion.toLowerCase()}`;
      if (!this.reportedUnknownKeys.has(unknownKey)) {
        this.rememberBounded(this.reportedUnknownKeys, unknownKey);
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
    } finally {
      this.inFlightMessageKeys.delete(dedupKey);
      if (trackedChannelId) {
        const remaining = (this.inFlightChannels.get(trackedChannelId) ?? 1) - 1;
        if (remaining <= 0) {
          this.inFlightChannels.delete(trackedChannelId);
        } else {
          this.inFlightChannels.set(trackedChannelId, remaining);
        }
      }
    }
  }

  private async deliverAnswer(params: {
    type: MinigameType;
    answer: string;
    matchedKey: string;
    matchMode: string;
    answerSource: 'builtin' | 'cache' | 'mongodb' | 'gemini';
    eventType: 'MESSAGE_CREATE' | 'MESSAGE_UPDATE';
    message: BotMessage;
    context: CommandContext;
    abortIfStale?: () => string | null;
  }): Promise<MinigameHandleResult> {
    const {
      type,
      answer,
      matchedKey,
      matchMode,
      answerSource,
      eventType,
      message,
      context,
      abortIfStale,
    } = params;
    // Always wait asynchronously (default 1000ms) before sending any minigame answer
    // so SótanoBot has already opened its message collector, without blocking the 5s command loop.
    if (this.answerDelayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.answerDelayMs));
    }

    const staleAfterDelay = abortIfStale?.();
    if (staleAfterDelay) {
      context.logger.warn(
        `[minigames:${type}] Envío cancelado tras delay ("${answer}"): ${staleAfterDelay}.`,
      );
      return {
        detected: true,
        type,
        answered: false,
        skippedReason: 'stale-gemini',
      };
    }

    const enabledButtons = context.interactionHelper.findEnabledButtons(message);

    if (enabledButtons.length > 0) {
      const matchedButton = findMatchingAnswerButton(enabledButtons, answer);
      if (matchedButton) {
        context.logger.success(
          `[minigames:${type}] Coincidencia (${matchMode}, ${eventType}) -> pulsando botón "${matchedButton.label ?? matchedButton.custom_id ?? answer}".`,
          {
            minigameType: type,
            matchedKey,
            answer,
            answerSource,
            buttonLabel: matchedButton.label,
            custom_id: matchedButton.custom_id,
            messageId: message.id,
          },
        );
        await context.interactionHelper.clickButton(message, matchedButton);
        return {
          detected: true,
          type,
          answered: true,
          answeredVia: 'button',
          answerSource,
          clickedCustomId: matchedButton.custom_id ?? null,
          answer,
          matchedKey,
        };
      }

      // Buttons present but none matched expected label: report to Terminal 3 and fallback to chat
      const labels = enabledButtons.map((b) => b.label ?? b.custom_id ?? '(sin etiqueta)').join(', ');
      context.diagnosticEngine?.recordUnhandled(
        `minigames:${type}`,
        `Botón de respuesta no encontrado (${type})`,
        `Respuesta esperada="${answer}", pero botones disponibles=[${labels}]. Se envía respuesta por chat como respaldo.`,
        {
          accountId: context.account.id,
          commandId: MINIGAME_COMMAND_ID_BY_TYPE[type],
          sample: { answer, buttons: enabledButtons },
        },
      );
    }

    context.logger.success(
      `[minigames:${type}] Coincidencia (${matchMode}, ${eventType}) -> respondiendo "${answer}" tras ${this.answerDelayMs}ms por chat.`,
      {
        minigameType: type,
        matchedKey,
        answer,
        answerSource,
        answerDelayMs: this.answerDelayMs,
        messageId: message.id,
      },
    );
    if (context.sendImmediateMessage) {
      await context.sendImmediateMessage(answer, message.channelId);
    } else {
      await context.sendMessage(answer, message.channelId);
    }
    return {
      detected: true,
      type,
      answered: true,
      answeredVia: 'chat',
      answerSource,
      answer,
      matchedKey,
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
        if (isIrrelevantSotanoMessage(incoming)) return;

        if (parseSotanoMinigameMessage(incoming) === null && detectMinigameType(incoming) === null) {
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
