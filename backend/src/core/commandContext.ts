import type { CasinoSessionStatsStore } from '../data/casinoStatsStore.js';
import type { LiveLogStore } from '../data/liveLogStore.js';
import type { LocalRepository } from '../data/localRepository.js';
import type { SotanoBalanceStore } from '../data/sotanoBalanceStore.js';
import type {
  AccountCommandOverride,
  AccountProfile,
  AppState,
  BotCommand,
  ConsoleLog,
  ConsoleLogLevel,
} from '../data/models.js';
import type { ScheduleStateStore } from '../data/scheduleStateStore.js';
import type { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import type { MinigameAutoResponder } from '../commands/minigames/minigameCommand.js';
import type { BotMessage, InteractionHelper } from './interactionHelper.js';
import type { AutoRepairManager, MissionManager } from './managers.js';

export interface LiveMessageEvent {
  type: 'MESSAGE_CREATE' | 'MESSAGE_UPDATE';
  message: BotMessage;
}

export type MessageEventSubscriber = (
  handler: (event: LiveMessageEvent) => void,
) => () => void;

export interface CommandLogger {
  log(level: ConsoleLogLevel, message: string, metadata?: Record<string, unknown>): ConsoleLog;
  debug(message: string, metadata?: Record<string, unknown>): ConsoleLog;
  info(message: string, metadata?: Record<string, unknown>): ConsoleLog;
  warn(message: string, metadata?: Record<string, unknown>): ConsoleLog;
  error(message: string, metadata?: Record<string, unknown>): ConsoleLog;
  success(message: string, metadata?: Record<string, unknown>): ConsoleLog;
}

export interface SendMessageOptions {
  /** Skip `/typing` and artificial typing delay for instant minigame answers. */
  immediate?: boolean;
}

export interface WaitForResponseOptions {
  channelId?: string;
  timeoutMs?: number;
  predicate?: (message: BotMessage) => boolean;
}

export interface ResolvedCommandConfig {
  command: BotCommand;
  override: AccountCommandOverride | null;
  channelId: string;
  commandText: string;
  intervalSec: number;
  enabled: boolean;
}

export interface CommandLifecycleContext {
  account: AccountProfile;
  currentState: AppState;
  repository: LocalRepository;
  liveLogStore: LiveLogStore;
  logger: CommandLogger;
}

export interface CommandContext extends CommandLifecycleContext {
  /** Resolved BotCommand with per-account overrides already applied. */
  command: BotCommand;
  /** Applied override if present on the account profile. */
  commandOverride: AccountCommandOverride | null;
  /** Effective channel ID (override.channelId ?? account.channelId). */
  channelId: string;
  /** Effective command text (override.commandText ?? command.commandText). */
  commandText: string;
  /** Effective interval in seconds (override.intervalSec ?? command.intervalSec). */
  intervalSec: number;
  /** Effective enabled state (override.enabled ?? command.enabled). */
  enabled: boolean;
  interactionHelper: InteractionHelper;
  autoRepairManager: AutoRepairManager;
  missionManager: MissionManager;
  scheduleStateStore?: ScheduleStateStore;
  diagnosticEngine?: DiagnosticEngine;
  casinoStatsStore?: CasinoSessionStatsStore;
  sotanoBalanceStore?: SotanoBalanceStore;
  minigameResponder?: MinigameAutoResponder;
  readonly isDryRun: boolean;

  sendMessage(
    content: string,
    channelId?: string,
    options?: SendMessageOptions,
  ): Promise<BotMessage | null>;
  sendImmediateMessage?(content: string, channelId?: string): Promise<BotMessage | null>;
  waitForNekotinaResponse(options?: WaitForResponseOptions): Promise<BotMessage | null>;
  sendAndWait(content: string, options?: WaitForResponseOptions): Promise<BotMessage | null>;
  subscribeToMessageEvents(handler: (event: LiveMessageEvent) => void): () => void;
  scheduleChainedCommand(
    targetCommandId: string,
    delayMinSec: number,
    delayMaxSec: number,
  ): Promise<number>;
}

export function resolveAccountCommand(
  account: AccountProfile,
  command: BotCommand,
): ResolvedCommandConfig {
  const override = account.commandOverrides[command.id] ?? null;
  const enabled = override?.enabled ?? command.enabled;
  const commandText = override?.commandText ?? command.commandText;
  const intervalSec = override?.intervalSec ?? command.intervalSec;
  const channelId = override?.channelId ?? account.channelId;

  const resolvedCommand: BotCommand = {
    ...command,
    enabled,
    commandText,
    intervalSec,
  };

  return {
    command: resolvedCommand,
    override,
    channelId,
    commandText,
    intervalSec,
    enabled,
  };
}

export function createCommandLogger(
  liveLogStore: LiveLogStore,
  source: string,
  accountId?: string,
  commandId?: string,
): CommandLogger {
  const emit = (
    level: ConsoleLogLevel,
    message: string,
    metadata?: Record<string, unknown>,
  ): ConsoleLog =>
    liveLogStore.append({
      level,
      source,
      accountId,
      commandId,
      message,
      metadata,
    });

  return {
    log: emit,
    debug: (message, metadata) => emit('debug', message, metadata),
    info: (message, metadata) => emit('info', message, metadata),
    warn: (message, metadata) => emit('warn', message, metadata),
    error: (message, metadata) => emit('error', message, metadata),
    success: (message, metadata) => emit('success', message, metadata),
  };
}

export interface CreateCommandContextOptions {
  account: AccountProfile;
  command: BotCommand;
  repository: LocalRepository;
  liveLogStore: LiveLogStore;
  interactionHelper: InteractionHelper;
  autoRepairManager: AutoRepairManager;
  missionManager: MissionManager;
  scheduleStateStore?: ScheduleStateStore;
  diagnosticEngine?: DiagnosticEngine;
  casinoStatsStore?: CasinoSessionStatsStore;
  sotanoBalanceStore?: SotanoBalanceStore;
  minigameResponder?: MinigameAutoResponder;
  sendMessage: (
    content: string,
    channelId: string,
    options?: SendMessageOptions,
  ) => Promise<BotMessage | null>;
  sendImmediateMessage?: (content: string, channelId: string) => Promise<BotMessage | null>;
  waitForNekotinaResponse: (options?: WaitForResponseOptions) => Promise<BotMessage | null>;
  subscribeToMessageEvents?: MessageEventSubscriber;
  onScheduleChain?: (
    accountId: string,
    targetCommandId: string,
    delaySec: number,
  ) => Promise<void> | void;
  randomFn?: () => number;
}

export function createCommandContext(options: CreateCommandContextOptions): CommandContext {
  const resolved = resolveAccountCommand(options.account, options.command);
  const logger = createCommandLogger(
    options.liveLogStore,
    `cmd:${options.command.id}`,
    options.account.id,
    options.command.id,
  );
  const randomFn = options.randomFn ?? Math.random;

  const sendMessage = (
    content: string,
    channelId?: string,
    sendOptions?: SendMessageOptions,
  ): Promise<BotMessage | null> => {
    const targetChannel = channelId ?? resolved.channelId;
    return options.sendMessage(content, targetChannel, sendOptions);
  };

  const waitForNekotinaResponse = (
    waitOptions?: WaitForResponseOptions,
  ): Promise<BotMessage | null> => {
    return options.waitForNekotinaResponse({
      channelId: resolved.channelId,
      ...waitOptions,
    });
  };

  const sendAndWait = async (
    content: string,
    waitOptions?: WaitForResponseOptions,
  ): Promise<BotMessage | null> => {
    await sendMessage(content, waitOptions?.channelId);
    return waitForNekotinaResponse(waitOptions);
  };

  const scheduleChainedCommand = async (
    targetCommandId: string,
    delayMinSec: number,
    delayMaxSec: number,
  ): Promise<number> => {
    const safeMin = Math.max(0, delayMinSec);
    const safeMax = Math.max(safeMin, delayMaxSec);
    const delaySec =
      safeMax === safeMin ? safeMin : Math.round((safeMin + randomFn() * (safeMax - safeMin)) * 100) / 100;

    if (options.scheduleStateStore) {
      options.scheduleStateStore.setNextRun(
        options.account.id,
        targetCommandId,
        Date.now() + Math.round(delaySec * 1000),
      );
    }

    if (options.onScheduleChain) {
      await options.onScheduleChain(options.account.id, targetCommandId, delaySec);
    }

    logger.debug(`Encadenado "${targetCommandId}" programado en ${delaySec}s.`);
    return delaySec;
  };

  return {
    account: options.account,
    command: resolved.command,
    commandOverride: resolved.override,
    channelId: resolved.channelId,
    commandText: resolved.commandText,
    intervalSec: resolved.intervalSec,
    enabled: resolved.enabled,
    get currentState(): AppState {
      return options.repository.currentState;
    },
    get isDryRun(): boolean {
      return options.repository.currentState.dryRun;
    },
    repository: options.repository,
    liveLogStore: options.liveLogStore,
    logger,
    interactionHelper: options.interactionHelper,
    autoRepairManager: options.autoRepairManager,
    missionManager: options.missionManager,
    scheduleStateStore: options.scheduleStateStore,
    diagnosticEngine: options.diagnosticEngine,
    casinoStatsStore: options.casinoStatsStore,
    sotanoBalanceStore: options.sotanoBalanceStore,
    minigameResponder: options.minigameResponder,
    sendMessage,
    sendImmediateMessage: options.sendImmediateMessage
      ? (content: string, channelId?: string) =>
          options.sendImmediateMessage!(content, channelId ?? resolved.channelId)
      : undefined,
    waitForNekotinaResponse,
    sendAndWait,
    subscribeToMessageEvents: options.subscribeToMessageEvents ?? (() => () => undefined),
    scheduleChainedCommand,
  };
}
