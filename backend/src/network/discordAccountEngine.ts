import WebSocket from 'ws';
import {
  extractMinigameRawText,
  extractOfficialAnswerFromResult,
  isMinigameResultMessage,
  parseSotanoCooldownMs,
  parseSotanoMinigameMessage,
} from '../commands/minigames/minigame-answers.js';
import {
  DEFAULT_SOTANO_COFRE_INTERVAL_SEC,
  SOTANO_COFRE_COMMAND_ID,
} from '../commands/sotano-cofre/sotanoCofreCommand.js';
import {
  DEFAULT_SOTANO_WORK_INTERVAL_SEC,
  SOTANO_WORK_COMMAND_ID,
} from '../commands/sotano-work/sotanoWorkCommand.js';
import {
  ACTIVE_MINIGAME_LOCK_TTL_MS,
  MINIGAME_COMMAND_ID_BY_TYPE,
  MinigameAutoResponder,
  isMinigameCommandId,
} from '../commands/minigames/minigameCommand.js';
import {
  createCommandContext,
  createCommandLogger,
  resolveAccountCommand,
  type LiveMessageEvent,
  type SendMessageOptions,
  type WaitForResponseOptions,
} from '../core/commandContext.js';
import type {
  BotMessage,
  DiscordActionRow,
  DiscordAttachment,
  DiscordEmbed,
} from '../core/interactionHelper.js';
import type { CommandExecutionResult } from '../core/commandModule.js';
import type { CommandRegistry } from '../core/commandRegistry.js';
import type { CasinoSessionStatsStore } from '../data/casinoStatsStore.js';
import type { LiveLogStore } from '../data/liveLogStore.js';
import type { LocalRepository } from '../data/localRepository.js';
import type { SotanoBalanceStore } from '../data/sotanoBalanceStore.js';
import {
  inferBotTarget,
  normalizeBotTarget,
  type AccountProfile,
  type BotCommand,
} from '../data/models.js';
import type { ScheduleStateStore } from '../data/scheduleStateStore.js';
import type { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import type { HybridAutoRepairManager } from './autoRepairManager.js';
import type { ExtraLifeManager } from './extraLifeManager.js';
import type { GolemManager } from './golemManager.js';
import type { FetchLike, NetworkInteractionHelper } from './interactionHelper.js';
import type { NetworkMissionManager } from './missionManager.js';

export type ConnectionState = 'IDLE' | 'CONNECTING' | 'CONNECTED';

export const DISCORD_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
export const DISCORD_API_V9_BASE = 'https://discord.com/api/v9';
export const NEKOTINA_BOT_ID = '429457053791158281';

interface GatewayPayload {
  op: number;
  d: unknown;
  s?: number | null;
  t?: string | null;
}

interface PendingWaiter {
  channelId: string;
  predicate?: (message: BotMessage) => boolean;
  resolve: (message: BotMessage | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface DiscordAccountEngineDeps {
  accountId: string;
  repository: LocalRepository;
  liveLogStore: LiveLogStore;
  scheduleStateStore: ScheduleStateStore;
  commandRegistry: CommandRegistry;
  interactionHelper: NetworkInteractionHelper;
  autoRepairManager: HybridAutoRepairManager;
  golemManager: GolemManager;
  extraLifeManager: ExtraLifeManager;
  missionManager: NetworkMissionManager;
  diagnosticEngine: DiagnosticEngine;
  casinoStatsStore?: CasinoSessionStatsStore;
  sotanoBalanceStore?: SotanoBalanceStore;
  minigameResponder?: MinigameAutoResponder;
  fetchFn?: FetchLike;
  gatewayUrl?: string;
  typingDelayMsRange?: [number, number];
  responseTimeoutMs?: number;
  commandExecutionTimeoutMs?: number;
  /** Fixed continuous dispatch loop cadence in ms (default: 5000ms -> 1 command every 5s). */
  dispatchCadenceMs?: number;
}

export interface AccountEngineStatus {
  accountId: string;
  running: boolean;
  connectionState: ConnectionState;
  dryRun: boolean;
  pausedByCaptcha: boolean;
  reconnectAttempts: number;
  hasSessionId: boolean;
}

function normalizeDiscordMessage(raw: Record<string, unknown>): BotMessage {
  const author = raw.author as { id?: string; bot?: boolean; username?: string } | undefined;
  return {
    id: String(raw.id ?? ''),
    channelId: String(raw.channel_id ?? ''),
    guildId: raw.guild_id ? String(raw.guild_id) : undefined,
    authorId: author?.id ? String(author.id) : undefined,
    authorBot: typeof author?.bot === 'boolean' ? author.bot : undefined,
    authorUsername: typeof author?.username === 'string' ? author.username : undefined,
    applicationId: raw.application_id ? String(raw.application_id) : undefined,
    flags: typeof raw.flags === 'number' ? raw.flags : undefined,
    content: typeof raw.content === 'string' ? raw.content : '',
    embeds: Array.isArray(raw.embeds) ? (raw.embeds as DiscordEmbed[]) : [],
    components: Array.isArray(raw.components) ? (raw.components as DiscordActionRow[]) : [],
    attachments: Array.isArray(raw.attachments) ? (raw.attachments as DiscordAttachment[]) : [],
    timestamp: Date.now(),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Independent execution & Gateway engine for a single Discord account.
 * - Reads live config from `repository.currentState`.
 * - Serializes account actions via a per-account async queue/lock.
 * - Connects to Discord Gateway v10 with heartbeat, IDENTIFY, exponential backoff,
 *   and IDLE/CONNECTING/CONNECTED connection guard.
 * - Sends commands via REST v9 with `/typing` + natural delay or simulates them in `dry-run` mode.
 */
export class DiscordAccountEngine {
  public readonly accountId: string;
  private readonly deps: DiscordAccountEngineDeps;
  private readonly fetchFn: FetchLike;
  private readonly gatewayUrl: string;
  private readonly typingDelayMsRange: [number, number];
  private readonly responseTimeoutMs: number;
  private readonly commandExecutionTimeoutMs: number;
  private readonly dispatchCadenceMs: number;
  private readonly minigameResponder: MinigameAutoResponder;

  private running = false;
  private connectionState: ConnectionState = 'IDLE';
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private dispatcherTimer: ReturnType<typeof setInterval> | null = null;
  private lastSequence: number | null = null;
  private heartbeatAcked = true;
  private reconnectAttempts = 0;

  private actionQueue: Promise<void> = Promise.resolve();
  private readonly commandTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly scheduledIntervalSecByCommand = new Map<string, number>();
  private readonly inFlightCommands = new Set<string>();
  private readonly inFlightByChannel = new Map<string, Set<string>>();
  private readonly channelQuietUntil = new Map<string, number>();
  private readonly activeMinigameByChannel = new Map<
    string,
    { commandId: string; startedAt: number; expiresAt: number }
  >();
  private readonly lastSentCommandByChannel = new Map<
    string,
    { commandId: string; commandText: string; sentAt: number }
  >();
  private readonly readyQueue: string[] = [];
  private roundRobinCursor = 0;
  private lastDispatchedAt = 0;
  private readonly pendingWaiters: PendingWaiter[] = [];
  private readonly messageEventListeners = new Set<(event: LiveMessageEvent) => void>();
  private readonly channelGuildCache = new Map<string, string>();
  private readonly messageMetaCache = new Map<
    string,
    { guildId?: string; authorId?: string; applicationId?: string }
  >();
  private golemTimer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: DiscordAccountEngineDeps) {
    this.accountId = deps.accountId;
    this.deps = deps;
    this.fetchFn =
      deps.fetchFn ??
      ((url, init) =>
        globalThis.fetch(url, init) as Promise<{
          ok: boolean;
          status: number;
          text(): Promise<string>;
        }>);
    this.gatewayUrl = deps.gatewayUrl ?? DISCORD_GATEWAY_URL;
    this.typingDelayMsRange = deps.typingDelayMsRange ?? [450, 1250];
    this.responseTimeoutMs = deps.responseTimeoutMs ?? 12_000;
    this.commandExecutionTimeoutMs = deps.commandExecutionTimeoutMs ?? 28_000;
    this.dispatchCadenceMs = Math.max(50, deps.dispatchCadenceMs ?? 5_000);
    this.minigameResponder = deps.minigameResponder ?? new MinigameAutoResponder();
  }

  private getAccountProfile(): AccountProfile | null {
    return (
      this.deps.repository.currentState.accounts.find((acc) => acc.id === this.accountId) ?? null
    );
  }

  private isDryRun(): boolean {
    return this.deps.repository.currentState.dryRun;
  }

  private getLogger(source = 'engine') {
    return createCommandLogger(this.deps.liveLogStore, source, this.accountId);
  }

  getStatus(): AccountEngineStatus {
    const profile = this.getAccountProfile();
    return {
      accountId: this.accountId,
      running: this.running,
      connectionState: this.connectionState,
      dryRun: this.isDryRun(),
      pausedByCaptcha: profile?.pausedByCaptcha ?? false,
      reconnectAttempts: this.reconnectAttempts,
      hasSessionId: this.deps.interactionHelper.getSessionId(this.accountId) !== null,
    };
  }

  /**
   * Serializes async operations for this account so commands/repairs/golems never collide.
   */
  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.actionQueue.then(task, task);
    this.actionQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async start(): Promise<void> {
    const profile = this.getAccountProfile();
    if (!profile || !profile.enabled) {
      return;
    }

    if (profile.pausedByCaptcha) {
      this.getLogger().warn(
        `Motor para "${profile.alias}" no iniciado: cuenta pausada por captcha.`,
      );
      return;
    }

    if (this.running) {
      return;
    }

    this.running = true;
    const logger = this.getLogger();

    if (this.isDryRun()) {
      this.connectionState = 'CONNECTED';
      this.deps.interactionHelper.setSessionId(this.accountId, `dry-run-${this.accountId}`);
      logger.info(`Motor iniciado en modo simulación (dry-run) para "${profile.alias}".`);
      this.scheduleInitialCommands();
      this.startContinuousDispatcher();
      this.startGolemMonitor();
      return;
    }

    try {
      await this.connectGateway();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      logger.error(`Error inicial conectando Gateway (el motor seguirá reintentando): ${detail}`);
      this.deps.diagnosticEngine.recordError('gateway', 'Initial Gateway connect failed', detail, {
        accountId: this.accountId,
      });
    }
    this.scheduleInitialCommands();
    this.startContinuousDispatcher();
    this.startGolemMonitor();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.clearAllTimers(true);
    this.deps.scheduleStateStore.clearAccount(this.accountId);
    this.flushWaiters();
    await this.disconnectGateway();
    this.connectionState = 'IDLE';
    this.getLogger().info(`Motor detenido para cuenta ${this.accountId}.`);
  }

  getActiveTimerCount(): number {
    return this.commandTimers.size;
  }

  isDispatcherActive(): boolean {
    return this.dispatcherTimer !== null;
  }

  private clearCommandTimers(): void {
    for (const timer of this.commandTimers.values()) {
      clearTimeout(timer);
    }
    this.commandTimers.clear();
  }

  private clearAllTimers(includeDispatcher = false): void {
    this.clearCommandTimers();
    this.scheduledIntervalSecByCommand.clear();
    this.inFlightCommands.clear();
    this.inFlightByChannel.clear();
    this.channelQuietUntil.clear();
    this.activeMinigameByChannel.clear();
    this.lastSentCommandByChannel.clear();
    this.readyQueue.length = 0;

    if (includeDispatcher && this.dispatcherTimer) {
      clearInterval(this.dispatcherTimer);
      this.dispatcherTimer = null;
    }
    if (this.golemTimer) {
      clearInterval(this.golemTimer);
      this.golemTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Starts the uninterrupted 5-second continuous command dispatcher loop.
   * Each tick is fully isolated in try/catch and launches commands without blocking
   * subsequent ticks, ensuring commands keep flowing even after network/HTTP/Gemini failures.
   */
  private startContinuousDispatcher(): void {
    if (this.dispatcherTimer) {
      clearInterval(this.dispatcherTimer);
      this.dispatcherTimer = null;
    }
    this.dispatcherTimer = setInterval(() => {
      this.runDispatcherTick();
    }, this.dispatchCadenceMs);
  }

  private enqueueReadyCommand(commandId: string): void {
    if (!this.readyQueue.includes(commandId)) {
      this.readyQueue.push(commandId);
    }
  }

  private runDispatcherTick(): void {
    try {
      if (!this.running) return;
      const profile = this.getAccountProfile();
      if (!profile || !profile.enabled || profile.pausedByCaptcha) return;

      const now = Date.now();
      const commands = this.getEffectiveCommands(profile);
      const activeNonChained: BotCommand[] = [];

      for (const cmd of commands) {
        const resolved = resolveAccountCommand(profile, cmd);
        if (!resolved.enabled || cmd.chainAfterId) continue;
        activeNonChained.push(cmd);

        if (this.inFlightCommands.has(cmd.id)) continue;

        const effectiveIntervalSec = this.resolveEffectiveIntervalSec(profile, cmd);
        const lastExecutedAt = this.deps.scheduleStateStore.getLastExecuted(this.accountId, cmd.id);
        const nextRunAt = this.deps.scheduleStateStore.getNextRun(this.accountId, cmd.id);
        const minDueFromLast =
          lastExecutedAt !== null ? lastExecutedAt + Math.round(effectiveIntervalSec * 1000) : 0;
        const dueAt = Math.max(nextRunAt ?? 0, minDueFromLast);

        if (dueAt <= now) {
          this.enqueueReadyCommand(cmd.id);
        }
      }

      if (activeNonChained.length === 0) return;

      this.dispatchNextReadyCommand(activeNonChained.map((c) => c.id));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.getLogger('dispatcher').error(
        `Error aislado en despachador continuo de 5s (el bucle continúa): ${detail}`,
      );
      this.deps.diagnosticEngine.recordError(
        'dispatcher',
        'Dispatcher tick error',
        detail,
        { accountId: this.accountId },
      );
    }
  }

  private markChannelCommandStart(channelId: string, commandId: string): void {
    if (!channelId) return;
    let active = this.inFlightByChannel.get(channelId);
    if (!active) {
      active = new Set<string>();
      this.inFlightByChannel.set(channelId, active);
    }
    active.add(commandId);
  }

  private markChannelCommandEnd(channelId: string, commandId: string): void {
    if (!channelId) return;
    const active = this.inFlightByChannel.get(channelId);
    if (!active) return;
    active.delete(commandId);
    if (active.size === 0) {
      this.inFlightByChannel.delete(channelId);
    }
  }

  private markActiveMinigame(channelId: string, commandId: string): void {
    if (!channelId) return;
    const now = Date.now();
    this.activeMinigameByChannel.set(channelId, {
      commandId,
      startedAt: now,
      expiresAt: now + ACTIVE_MINIGAME_LOCK_TTL_MS,
    });
  }

  private releaseActiveMinigame(channelId: string): void {
    if (!channelId) return;
    this.activeMinigameByChannel.delete(channelId);
  }

  /**
   * Returns true while a minigame (`*trivia`, `*emoji`, `*pelicula`, `*anime`) is active in `channelId`
   * (until SótanoBot sends its result banner or the 20-second round TTL expires).
   */
  hasActiveMinigameInChannel(channelId: string): boolean {
    if (!channelId) return false;
    const active = this.activeMinigameByChannel.get(channelId);
    if (!active) return false;
    if (Date.now() >= active.expiresAt) {
      this.activeMinigameByChannel.delete(channelId);
      return false;
    }
    return true;
  }

  /**
   * Returns true while a previous command in `channelId` is still waiting for a bot response,
   * clicking interactive buttons, waiting the 1000ms minigame reply delay, or settling its answer.
   * Prevents the next command from firing prematurely and hijacking SótanoBot's collector.
   */
  isChannelAwaitingResponse(channelId: string): boolean {
    if (!channelId) return false;
    const inFlight = this.inFlightByChannel.get(channelId);
    if (inFlight && inFlight.size > 0) return true;
    if (this.pendingWaiters.some((w) => w.channelId === channelId)) return true;
    if (this.minigameResponder.hasActiveInFlightForChannel(channelId)) return true;
    const quietUntil = this.channelQuietUntil.get(channelId) ?? 0;
    if (quietUntil > Date.now()) return true;
    if (quietUntil > 0) {
      this.channelQuietUntil.delete(channelId);
    }
    return false;
  }

  private dispatchNextReadyCommand(activeIds?: string[]): boolean {
    if (!this.running || this.readyQueue.length === 0) return false;

    const profile = this.getAccountProfile();
    if (!profile || !profile.enabled || profile.pausedByCaptcha) return false;

    const effectiveCommands = this.getEffectiveCommands(profile);
    const commandById = new Map(effectiveCommands.map((c) => [c.id, c]));

    const allowedSet = activeIds ? new Set(activeIds) : null;
    const queueLen = this.readyQueue.length;
    const startIdx = this.roundRobinCursor % queueLen;

    for (let offset = 0; offset < queueLen; offset += 1) {
      const idx = (startIdx + offset) % this.readyQueue.length;
      const candidateId = this.readyQueue[idx]!;

      if (allowedSet && !allowedSet.has(candidateId)) {
        this.readyQueue.splice(idx, 1);
        return this.dispatchNextReadyCommand(activeIds);
      }

      if (this.inFlightCommands.has(candidateId)) {
        continue;
      }

      const candidateCmd = commandById.get(candidateId);
      const targetChannelId = candidateCmd
        ? resolveAccountCommand(profile, candidateCmd).channelId
        : profile.channelId;

      if (isMinigameCommandId(candidateId) && this.hasActiveMinigameInChannel(targetChannelId)) {
        // Exclusive 1-minigame-at-a-time lock per channel until SótanoBot finishes or 20s expires
        continue;
      }

      if (this.isChannelAwaitingResponse(targetChannelId)) {
        // Keep candidate queued until the previous command in this channel finishes its response
        continue;
      }

      this.readyQueue.splice(idx, 1);
      this.roundRobinCursor = (idx + 1) % Math.max(1, this.readyQueue.length);
      this.lastDispatchedAt = Date.now();

      // Fire non-blocking so the 5-second interval is never stalled by slow responses or errors
      void this.runCommandById(candidateId, { fromScheduler: true }).catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        this.getLogger('dispatcher').error(
          `Excepción aislada despachando "${candidateId}" (el motor continúa): ${detail}`,
        );
        this.deps.diagnosticEngine.recordError(
          'dispatcher',
          `Unhandled command error (${candidateId})`,
          detail,
          { accountId: this.accountId, commandId: candidateId },
        );
      });
      return true;
    }

    return false;
  }

  private flushWaiters(): void {
    while (this.pendingWaiters.length > 0) {
      const waiter = this.pendingWaiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(null);
      }
    }
    this.messageEventListeners.clear();
  }

  // --- Gateway v10 Connection Guard & Lifecycle ---

  async connectGateway(): Promise<void> {
    if (!this.running || this.isDryRun()) {
      return;
    }
    // Guard against double simultaneous connections BEFORE any async await
    if (this.connectionState === 'CONNECTING' || this.connectionState === 'CONNECTED') {
      return;
    }

    this.connectionState = 'CONNECTING';
    const token = await this.deps.repository.getAccountToken(this.accountId);
    if (!this.running || this.isDryRun()) {
      this.connectionState = 'IDLE';
      return;
    }
    if (!token) {
      this.getLogger('gateway').error(
        `No se encontró token cifrado para cuenta ${this.accountId}; conexión omitida.`,
      );
      this.deps.diagnosticEngine.recordError(
        'discordAccountEngine',
        'Missing account token',
        `Account ${this.accountId} has no token stored in SecretStore.`,
        { accountId: this.accountId },
      );
      this.connectionState = 'IDLE';
      return;
    }

    this.lastSequence = null;
    this.heartbeatAcked = true;

    const ws = new WebSocket(this.gatewayUrl);
    this.ws = ws;

    ws.on('open', () => {
      if (this.ws !== ws) return;
      this.getLogger('gateway').info('WebSocket Gateway v10 abierto.');
    });

    ws.on('message', (data) => {
      if (this.ws !== ws) return;
      try {
        const payload = JSON.parse(String(data)) as GatewayPayload;
        void this.handleGatewayPayload(payload, token);
      } catch (err) {
        this.deps.diagnosticEngine.recordError(
          'gateway',
          'Malformed Gateway payload',
          err instanceof Error ? err.message : String(err),
          { accountId: this.accountId },
        );
      }
    });

    ws.on('close', (code, reason) => {
      if (this.ws !== ws) return;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      this.ws = null;
      this.connectionState = 'IDLE';

      const reasonText = reason.toString('utf8');
      this.getLogger('gateway').warn(
        `Gateway cerrado (code=${code}${reasonText ? `, reason=${reasonText}` : ''}).`,
      );

      if (this.running && !this.isDryRun()) {
        // Fatal auth close codes (4004 Authentication failed) should not reconnect endlessly
        if (code === 4004 || code === 4010 || code === 4011 || code === 4014) {
          this.deps.diagnosticEngine.recordError(
            'gateway',
            `Fatal Discord Gateway close (${code})`,
            `Stopped reconnecting for account ${this.accountId} after close code ${code}.`,
            { accountId: this.accountId },
          );
          return;
        }
        this.scheduleReconnect();
      }
    });

    ws.on('error', (err) => {
      if (this.ws !== ws) return;
      this.getLogger('gateway').error(`Error de Gateway: ${err.message}`);
      this.deps.diagnosticEngine.recordError('gateway', 'WebSocket error', err.message, {
        accountId: this.accountId,
      });
    });
  }

  private async disconnectGateway(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      await new Promise<void>((resolve) => {
        if (socket.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        socket.once('close', () => resolve());
        try {
          socket.close(1000, 'Sotano engine shutdown');
        } catch {
          resolve();
        }
      });
    }
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const baseMs = Math.min(60_000, 1000 * 2 ** Math.min(this.reconnectAttempts - 1, 6));
    const jitterMs = Math.floor(Math.random() * 750);
    const delayMs = baseMs + jitterMs;

    this.getLogger('gateway').info(
      `Reconectando Gateway en ${Math.round(delayMs / 1000)}s (intento #${this.reconnectAttempts}).`,
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectGateway();
    }, delayMs);
  }

  private sendGatewayPayload(payload: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private async handleGatewayPayload(payload: GatewayPayload, token: string): Promise<void> {
    if (typeof payload.s === 'number') {
      this.lastSequence = payload.s;
    }

    switch (payload.op) {
      case 10: {
        // HELLO
        const hello = payload.d as { heartbeat_interval?: number } | undefined;
        const intervalMs = hello?.heartbeat_interval ?? 41_250;
        this.startHeartbeat(intervalMs);
        this.sendIdentify(token);
        break;
      }
      case 11: {
        // HEARTBEAT ACK
        this.heartbeatAcked = true;
        break;
      }
      case 1: {
        // Server requested immediate heartbeat
        this.sendGatewayPayload({ op: 1, d: this.lastSequence });
        break;
      }
      case 7:
      case 9: {
        // RECONNECT or INVALID SESSION
        this.getLogger('gateway').warn(`Gateway solicitó reconexión (op=${payload.op}).`);
        this.ws?.close(4000, 'Reconnect requested');
        break;
      }
      case 0: {
        // DISPATCH
        await this.handleDispatchEvent(payload.t ?? '', payload.d as Record<string, unknown>);
        break;
      }
      default:
        break;
    }
  }

  private startHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
    this.heartbeatAcked = true;
    this.heartbeatTimer = setInterval(() => {
      if (!this.heartbeatAcked) {
        this.getLogger('gateway').warn('Heartbeat ACK perdido; reiniciando conexión.');
        this.ws?.terminate();
        return;
      }
      this.heartbeatAcked = false;
      this.sendGatewayPayload({ op: 1, d: this.lastSequence });
    }, intervalMs);
  }

  private sendIdentify(token: string): void {
    this.sendGatewayPayload({
      op: 2,
      d: {
        token,
        properties: {
          os: 'windows',
          browser: 'Chrome',
          device: '',
        },
        compress: false,
      },
    });
  }

  async handleDispatchEvent(eventName: string, data: Record<string, unknown>): Promise<void> {
    if (eventName === 'READY') {
      const wasReconnect = this.reconnectAttempts > 0;
      this.connectionState = 'CONNECTED';
      this.reconnectAttempts = 0;
      const sessionId = typeof data.session_id === 'string' ? data.session_id : '';
      if (sessionId) {
        this.deps.interactionHelper.setSessionId(this.accountId, sessionId);
      }
      this.getLogger('gateway').success('Gateway READY recibido y session_id capturado.');
      if (wasReconnect && this.running) {
        this.resyncSchedules();
      }
      return;
    }

    if (eventName === 'MESSAGE_CREATE' || eventName === 'MESSAGE_UPDATE') {
      const message = normalizeDiscordMessage(data);

      // Preserve guildId/authorId/applicationId across partial MESSAGE_UPDATE payloads
      const prevMeta = this.messageMetaCache.get(message.id);
      if (message.guildId) {
        this.channelGuildCache.set(message.channelId, message.guildId);
      } else {
        message.guildId = prevMeta?.guildId ?? this.channelGuildCache.get(message.channelId);
      }
      if (!message.authorId && prevMeta?.authorId) {
        message.authorId = prevMeta.authorId;
      }
      if (!message.applicationId && prevMeta?.applicationId) {
        message.applicationId = prevMeta.applicationId;
      }
      if (message.id) {
        this.messageMetaCache.set(message.id, {
          guildId: message.guildId,
          authorId: message.authorId,
          applicationId: message.applicationId,
        });
        if (this.messageMetaCache.size > 500) {
          const oldest = this.messageMetaCache.keys().next().value;
          if (oldest) this.messageMetaCache.delete(oldest);
        }
      }

      const allowedBots = new Set<string>([
        NEKOTINA_BOT_ID,
        ...this.deps.repository.getAllowedBotIds(),
      ]);
      const hasExplicitSotanoId = this.deps.repository.currentState.settings.sotanoBotId.trim().length > 0;
      const rawMinigameText = extractMinigameRawText(message);
      if (rawMinigameText && isMinigameResultMessage(rawMinigameText)) {
        this.channelQuietUntil.delete(message.channelId);
        this.releaseActiveMinigame(message.channelId);
        this.minigameResponder.markChannelRoundClosed(message.channelId);
      } else {
        const parsedPrompt = parseSotanoMinigameMessage(message);
        if (parsedPrompt && message.channelId) {
          this.markActiveMinigame(
            message.channelId,
            MINIGAME_COMMAND_ID_BY_TYPE[parsedPrompt.category],
          );
        }
      }
      const isSotanoMinigameText =
        parseSotanoMinigameMessage(message) !== null ||
        extractOfficialAnswerFromResult(rawMinigameText) !== null;
      const isAllowedAuthor =
        !message.authorId ||
        allowedBots.has(message.authorId) ||
        isSotanoMinigameText ||
        (!hasExplicitSotanoId &&
          (message.authorBot === true ||
            Boolean(message.embeds?.length) ||
            Boolean(message.components?.length)));

      this.resolveMatchingWaiters(message);
      if (isAllowedAuthor) {
        for (const listener of Array.from(this.messageEventListeners)) {
          try {
            listener({ type: eventName, message });
          } catch {
            // Keep other subscribers healthy
          }
        }
      }
      await this.processIncomingMessage(eventName, message);
    }
  }

  private resolveMatchingWaiters(message: BotMessage): void {
    const allowedBots = new Set<string>([
      NEKOTINA_BOT_ID,
      ...this.deps.repository.getAllowedBotIds(),
    ]);
    for (let i = this.pendingWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.pendingWaiters[i]!;
      const channelMatch = waiter.channelId === message.channelId;
      const isAllowedBot =
        !message.authorId ||
        allowedBots.has(message.authorId) ||
        message.authorBot === true ||
        parseSotanoMinigameMessage(message) !== null ||
        Boolean(message.embeds?.length) ||
        Boolean(message.components?.length);
      const predicateMatch = waiter.predicate ? waiter.predicate(message) : true;

      if (channelMatch && isAllowedBot && predicateMatch) {
        clearTimeout(waiter.timer);
        this.pendingWaiters.splice(i, 1);
        waiter.resolve(message);
      }
    }
  }

  private async processIncomingMessage(
    eventType: 'MESSAGE_CREATE' | 'MESSAGE_UPDATE',
    message: BotMessage,
  ): Promise<void> {
    const profile = this.getAccountProfile();
    if (!profile || !profile.enabled) return;

    // Only react to messages in channels monitored by this account
    const watchedChannels = new Set<string>([
      profile.channelId,
      ...Object.values(profile.commandOverrides)
        .map((ov) => ov.channelId)
        .filter((cid): cid is string => Boolean(cid)),
    ]);
    if (watchedChannels.size > 0 && !watchedChannels.has(message.channelId)) {
      return;
    }

    const dummyCommand: BotCommand = {
      id: 'event-listener',
      name: 'Event Listener',
      commandText: '!event',
      botTarget: 'Nekotina',
      intervalSec: 60,
      enabled: true,
      autoConfirmButton: false,
      buttonKeywords: [],
      buttonCustomIds: [],
      chainAfterId: null,
      chainDelayMinSec: 0,
      chainDelayMaxSec: 0,
    };

    const ctx = this.buildCommandContext(profile, dummyCommand);

    // 1. Check captcha & unknown interactive flows
    const inspection = await this.deps.missionManager.inspectMessage(message, ctx);
    if (inspection.captchaDetected) {
      this.clearAllTimers();
      this.flushWaiters();
      this.deps.scheduleStateStore.clearAccount(this.accountId);
      return;
    }

    if (profile.pausedByCaptcha) {
      return;
    }

    // 1b. Parse real SótanoBot cooldown responses (`⏳ @..., debes esperar Xm Ys para volver a usar este comando`)
    // and immediately synchronize `nextRunAt` in memory (ScheduleStateStore + timer) and MongoDB.
    const rawIncomingText = extractMinigameRawText(message);
    const sotanoCooldownMs = rawIncomingText ? parseSotanoCooldownMs(rawIncomingText) : null;
    if (sotanoCooldownMs !== null && message.channelId) {
      const activeInChannel = Array.from(this.inFlightByChannel.get(message.channelId) ?? []);
      const inFlightEcoId = activeInChannel.find(
        (id) => id === SOTANO_WORK_COMMAND_ID || id === SOTANO_COFRE_COMMAND_ID,
      );
      const lastCmd = this.lastSentCommandByChannel.get(message.channelId);
      const targetCommandId =
        inFlightEcoId ??
        (lastCmd && Date.now() - lastCmd.sentAt <= 60_000 ? lastCmd.commandId : null);
      const targetCommandText =
        inFlightEcoId === SOTANO_WORK_COMMAND_ID
          ? '*work'
          : inFlightEcoId === SOTANO_COFRE_COMMAND_ID
            ? '*cofre'
            : (lastCmd?.commandText ?? targetCommandId ?? '');

      if (targetCommandId) {
        const nowMs = Date.now();
        const nextRunAt = nowMs + sotanoCooldownMs;
        const waitSec = Math.round(sotanoCooldownMs / 1000);
        this.deps.scheduleStateStore.recordExecutionOutcome({
          accountId: this.accountId,
          commandId: targetCommandId,
          executedAt: nowMs,
          success: true,
          status: 'cooldown',
          reason: `Cooldown real SótanoBot: reprogramado en ${waitSec}s`,
          nextRunAt,
        });
        this.scheduleCommandAtTimestamp(targetCommandId, nextRunAt, targetCommandText, true);
        this.getLogger('scheduler').warn(
          `⏳ Cooldown real de SótanoBot para ${targetCommandText}: reprogramado en ${waitSec}s.`,
          {
            commandId: targetCommandId,
            cooldownMs: sotanoCooldownMs,
            nextRunAt,
          },
        );
      }
    }

    // 2. Handle ExtraLife loss and SótanoBotAPP minigames (with Gemini fallback) in parallel,
    // outside `actionQueue` and isolated in try/catch so the 5-second command dispatcher never stalls.
    await Promise.allSettled([
      (async () => {
        try {
          await this.deps.extraLifeManager.handleMessageEvent(eventType, message, ctx);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          this.getLogger('extraLife').error(`Error aislado en ExtraLife: ${detail}`);
          this.deps.diagnosticEngine.recordError('extraLife', 'ExtraLife handler failed', detail, {
            accountId: this.accountId,
          });
        }
      })(),
      (async () => {
        try {
          await this.minigameResponder.handleMessageEvent(eventType, message, ctx);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          this.getLogger('minigames').error(`Error aislado en minijuegos/Gemini: ${detail}`);
          this.deps.diagnosticEngine.recordError('minigames', 'Minigame handler failed', detail, {
            accountId: this.accountId,
          });
        }
      })(),
    ]);
  }

  // --- REST v9 Messaging with /typing + natural delay & dry-run support ---

  async sendMessage(
    content: string,
    channelId: string,
    options?: SendMessageOptions,
  ): Promise<BotMessage | null> {
    const logger = this.getLogger('rest');

    if (this.isDryRun()) {
      logger.info(`[DRY-RUN] Enviando "${content}" en canal ${channelId}`);
      return {
        id: `dry-${Date.now()}`,
        channelId,
        content,
        timestamp: Date.now(),
      };
    }

    const token = await this.deps.repository.getAccountToken(this.accountId);
    if (!token) {
      throw new Error(`No token stored for account "${this.accountId}"`);
    }

    // For instant minigame replies (`immediate: true`), bypass /typing and artificial sleep
    // so the answer hits Discord REST immediately inside the 20-second round window.
    if (!options?.immediate) {
      await this.fetchFn(`${DISCORD_API_V9_BASE}/channels/${channelId}/typing`, {
        method: 'POST',
        headers: {
          Authorization: token,
        },
      }).catch(() => undefined);

      const [minDelay, maxDelay] = this.typingDelayMsRange;
      const naturalDelay = minDelay + Math.floor(Math.random() * Math.max(1, maxDelay - minDelay));
      if (naturalDelay > 0) {
        await sleep(naturalDelay);
      }
    }

    const response = await this.fetchFn(`${DISCORD_API_V9_BASE}/channels/${channelId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ content }),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      const msg = `Discord POST /messages failed (HTTP ${response.status}): ${errorText}`;
      this.deps.diagnosticEngine.recordError('discordRest', 'Message send failed', msg, {
        accountId: this.accountId,
      });
      throw new Error(msg);
    }

    const rawText = await response.text().catch(() => '');
    if (!rawText) return null;
    try {
      return normalizeDiscordMessage(JSON.parse(rawText) as Record<string, unknown>);
    } catch {
      return null;
    }
  }

  waitForNekotinaResponse(options?: WaitForResponseOptions): Promise<BotMessage | null> {
    if (this.isDryRun()) {
      return Promise.resolve({
        id: `dry-resp-${Date.now()}`,
        channelId: options?.channelId ?? this.getAccountProfile()?.channelId ?? 'dry-channel',
        authorId: NEKOTINA_BOT_ID,
        content: '[DRY-RUN] Respuesta simulada de Nekotina.',
        embeds: [],
        components: [],
        timestamp: Date.now(),
      });
    }

    const channelId = options?.channelId ?? this.getAccountProfile()?.channelId ?? '';
    const timeoutMs = options?.timeoutMs ?? this.responseTimeoutMs;

    return new Promise<BotMessage | null>((resolve) => {
      const waiter: PendingWaiter = {
        channelId,
        predicate: options?.predicate,
        resolve,
        timer: setTimeout(() => {
          const idx = this.pendingWaiters.indexOf(waiter);
          if (idx >= 0) {
            this.pendingWaiters.splice(idx, 1);
          }
          resolve(null);
        }, timeoutMs),
      };
      this.pendingWaiters.push(waiter);
    });
  }

  // --- Command Scheduling via CommandRegistry ---

  private getEffectiveCommands(profile: AccountProfile): BotCommand[] {
    const state = this.deps.repository.currentState;
    return [...state.commands, ...profile.customCommands];
  }

  /**
   * Strict effective interval resolution:
   * `account.commandOverrides[cmd.id]?.intervalSec ?? cmd.intervalSec` (never defaultIntervalSec).
   * Enforces the 305s minimum (5m + 5s margin) for SótanoBot `*work` and `*cofre` when configured below 5m.
   */
  resolveEffectiveIntervalSec(profile: AccountProfile, command: BotCommand): number {
    const overrideInterval = profile.commandOverrides[command.id]?.intervalSec;
    const rawInterval = overrideInterval !== undefined ? overrideInterval : command.intervalSec;
    if (command.id === SOTANO_WORK_COMMAND_ID && rawInterval < 300) {
      return DEFAULT_SOTANO_WORK_INTERVAL_SEC;
    }
    if (command.id === SOTANO_COFRE_COMMAND_ID && rawInterval < 300) {
      return DEFAULT_SOTANO_COFRE_INTERVAL_SEC;
    }
    return rawInterval;
  }

  private scheduleInitialCommands(): void {
    const profile = this.getAccountProfile();
    if (!profile || !profile.enabled || profile.pausedByCaptcha) return;

    this.clearCommandTimers();
    const now = Date.now();
    const commands = this.getEffectiveCommands(profile);
    let staggerSec = 2;

    for (const command of commands) {
      const resolved = resolveAccountCommand(profile, command);
      if (!resolved.enabled) continue;
      // Chained commands (e.g. fish after mine) wait for their trigger command
      if (command.chainAfterId) continue;

      const effectiveIntervalSec = this.resolveEffectiveIntervalSec(profile, command);
      this.scheduledIntervalSecByCommand.set(command.id, effectiveIntervalSec);

      const lastExecutedAt = this.deps.scheduleStateStore.getLastExecuted(this.accountId, command.id);
      const existingNextRunAt = this.deps.scheduleStateStore.getNextRun(this.accountId, command.id);
      const minDueFromLast =
        lastExecutedAt !== null ? lastExecutedAt + Math.round(effectiveIntervalSec * 1000) : null;
      const targetDueAt = Math.max(
        minDueFromLast ?? 0,
        existingNextRunAt !== null && existingNextRunAt > now ? existingNextRunAt : 0,
      );

      if (targetDueAt > now) {
        this.scheduleCommandAtTimestamp(command.id, targetDueAt, resolved.commandText);
      } else {
        this.scheduleCommandExecution(command.id, staggerSec, resolved.commandText);
        staggerSec += 3;
      }
    }
  }

  /**
   * Immediately recalculates timers & ScheduleStateStore timestamps (`nextRunAt`) when global commands,
   * master bot switches, presets, or per-account overrides are updated from the web API.
   * Always clears all previous command timers for this account first to guarantee zero parallel loops.
   */
  resyncSchedules(options?: { forceBotTarget?: string; forceAll?: boolean }): void {
    if (!this.running) return;
    const profile = this.getAccountProfile();
    if (!profile || !profile.enabled || profile.pausedByCaptcha) {
      this.clearAllTimers();
      this.deps.scheduleStateStore.clearAccount(this.accountId);
      return;
    }

    const previousIntervals = new Map(this.scheduledIntervalSecByCommand);
    const hadTimerBefore = new Set(this.commandTimers.keys());
    this.clearCommandTimers();

    const forcedTarget = options?.forceBotTarget
      ? normalizeBotTarget(options.forceBotTarget).toLowerCase()
      : null;
    const forceAll = options?.forceAll === true;

    const now = Date.now();
    const commands = this.getEffectiveCommands(profile);
    const activeNonChainedIds = new Set<string>();

    for (const command of commands) {
      const resolved = resolveAccountCommand(profile, command);
      if (!resolved.enabled || command.chainAfterId) {
        continue;
      }

      activeNonChainedIds.add(command.id);
      const effectiveIntervalSec = this.resolveEffectiveIntervalSec(profile, command);
      const previousIntervalSec = previousIntervals.get(command.id);
      const hadTimer = hadTimerBefore.has(command.id);
      const matchesForcedBot =
        forceAll ||
        (forcedTarget !== null && inferBotTarget(command).toLowerCase() === forcedTarget);

      this.scheduledIntervalSecByCommand.set(command.id, effectiveIntervalSec);

      const lastExecutedAt = this.deps.scheduleStateStore.getLastExecuted(this.accountId, command.id);
      const existingNextRunAt = this.deps.scheduleStateStore.getNextRun(this.accountId, command.id);
      const minDueFromLast =
        lastExecutedAt !== null ? lastExecutedAt + Math.round(effectiveIntervalSec * 1000) : null;

      if (!hadTimer || previousIntervalSec !== effectiveIntervalSec || matchesForcedBot) {
        const freshTarget =
          minDueFromLast !== null && minDueFromLast > now
            ? minDueFromLast
            : now + Math.round(effectiveIntervalSec * 1000);
        this.scheduleCommandAtTimestamp(command.id, freshTarget, resolved.commandText);
      } else {
        const preservedTarget = Math.max(
          existingNextRunAt ?? now + Math.round(effectiveIntervalSec * 1000),
          minDueFromLast ?? 0,
        );
        this.scheduleCommandAtTimestamp(command.id, preservedTarget, resolved.commandText, false);
      }
    }

    // Clear state & intervals for commands that were disabled or removed
    for (const commandId of Array.from(previousIntervals.keys())) {
      if (!activeNonChainedIds.has(commandId)) {
        this.scheduledIntervalSecByCommand.delete(commandId);
        this.deps.scheduleStateStore.clearNextRun(this.accountId, commandId);
      }
    }
    const currentSnapshot = this.deps.scheduleStateStore.getSnapshot()[this.accountId] ?? {};
    for (const commandId of Object.keys(currentSnapshot)) {
      if (!activeNonChainedIds.has(commandId)) {
        this.deps.scheduleStateStore.clearNextRun(this.accountId, commandId);
      }
    }
  }

  recalculateDueTimesForBot(botTarget: string): void {
    this.resyncSchedules({ forceBotTarget: botTarget });
  }

  private scheduleCommandAtTimestamp(
    commandId: string,
    nextRunTimestamp: number,
    commandLabel?: string,
    emitLog = true,
  ): void {
    if (!this.running) return;
    const existing = this.commandTimers.get(commandId);
    if (existing) {
      clearTimeout(existing);
    }

    const now = Date.now();
    const safeDelayMs = Math.max(0, Math.round(nextRunTimestamp - now));
    const safeDelaySec = Math.round((safeDelayMs / 1000) * 100) / 100;
    this.deps.scheduleStateStore.setNextRun(this.accountId, commandId, nextRunTimestamp);

    if (emitLog) {
      this.getLogger('scheduler').info(
        `Reprogramado ${commandLabel ?? commandId} en ${Math.round(safeDelaySec)}s`,
      );
    }

    const timer = setTimeout(() => {
      this.commandTimers.delete(commandId);
      if (!this.running) return;
      this.enqueueReadyCommand(commandId);

      // Dispatch immediately if the 5-second cadence window (or shorter command interval) has elapsed;
      // otherwise the continuous 5-second dispatcher tick will pick it up on the very next cycle.
      const intervalSec = this.scheduledIntervalSecByCommand.get(commandId) ?? 5;
      const effectiveCadenceMs = Math.min(this.dispatchCadenceMs, Math.max(50, intervalSec * 1000));
      if (Date.now() - this.lastDispatchedAt >= effectiveCadenceMs) {
        this.dispatchNextReadyCommand();
      }
    }, safeDelayMs);

    this.commandTimers.set(commandId, timer);
  }

  scheduleCommandExecution(commandId: string, delaySec: number, commandLabel?: string): void {
    if (!this.running) return;
    const safeDelaySec = Math.max(0, delaySec);
    const nextRunTimestamp = Date.now() + Math.round(safeDelaySec * 1000);
    this.scheduleCommandAtTimestamp(commandId, nextRunTimestamp, commandLabel, true);
  }

  private buildCommandContext(profile: AccountProfile, command: BotCommand) {
    const subscribeMessageEvents = (handler: (event: LiveMessageEvent) => void) => {
      this.messageEventListeners.add(handler);
      return () => {
        this.messageEventListeners.delete(handler);
      };
    };

    const scopedInteractionHelper = this.deps.interactionHelper.forAccount(
      this.accountId,
      () => this.deps.repository.getAccountToken(this.accountId),
      {
        subscribeMessageEvents,
        onButtonConfirmed: () => {
          this.deps.scheduleStateStore.incrementButtonsConfirmed(this.accountId, command.id);
        },
      },
    );

    return createCommandContext({
      account: profile,
      command,
      repository: this.deps.repository,
      liveLogStore: this.deps.liveLogStore,
      scheduleStateStore: this.deps.scheduleStateStore,
      diagnosticEngine: this.deps.diagnosticEngine,
      casinoStatsStore: this.deps.casinoStatsStore,
      sotanoBalanceStore: this.deps.sotanoBalanceStore,
      minigameResponder: this.minigameResponder,
      interactionHelper: scopedInteractionHelper,
      autoRepairManager: this.deps.autoRepairManager,
      missionManager: this.deps.missionManager,
      sendMessage: (content, channelId, sendOptions) =>
        this.sendMessage(content, channelId, sendOptions),
      sendImmediateMessage: (content, channelId) =>
        this.isDryRun()
          ? this.sendMessage(content, channelId)
          : this.sendMessage(content, channelId, { immediate: true }),
      waitForNekotinaResponse: (opts) => this.waitForNekotinaResponse(opts),
      subscribeToMessageEvents: subscribeMessageEvents,
      onScheduleChain: (_accountId, targetCommandId, delaySec) => {
        this.scheduleCommandExecution(targetCommandId, delaySec);
      },
    });
  }

  async runCommandById(
    commandId: string,
    options: { fromScheduler?: boolean } = {},
  ): Promise<void> {
    if (!this.running) return;
    if (this.inFlightCommands.has(commandId)) {
      this.getLogger('scheduler').warn(
        `Candado anti-duplicados: "${commandId}" ya está en ejecución; envío omitido.`,
      );
      return;
    }

    const profile = this.getAccountProfile();
    if (!profile || !profile.enabled || profile.pausedByCaptcha) {
      return;
    }

    const command = this.getEffectiveCommands(profile).find((c) => c.id === commandId);
    if (!command) return;

    const resolved = resolveAccountCommand(profile, command);
    if (!resolved.enabled) return;

    const effectiveIntervalSec = this.resolveEffectiveIntervalSec(profile, command);
    const now = Date.now();
    const lastExecutedAt = this.deps.scheduleStateStore.getLastExecuted(this.accountId, command.id);
    const scheduledNextRunAt = this.deps.scheduleStateStore.getNextRun(this.accountId, command.id);

    // Strict anti-duplicate & interval guard
    if (!command.chainAfterId) {
      const minNextByInterval =
        lastExecutedAt !== null ? lastExecutedAt + Math.round(effectiveIntervalSec * 1000) : null;
      const strictDueAt = Math.max(
        options.fromScheduler || lastExecutedAt !== null ? (scheduledNextRunAt ?? 0) : 0,
        minNextByInterval ?? 0,
      );

      if (strictDueAt > now) {
        const missingSec = Math.ceil((strictDueAt - now) / 1000);
        this.getLogger('scheduler').warn(
          `Candado anti-duplicados bloqueó "${resolved.commandText}" (faltan ${missingSec}s para nextRunAt); reprogramado exactamente.`,
        );
        this.scheduleCommandAtTimestamp(command.id, strictDueAt, resolved.commandText, false);
        return;
      }
    }

    this.inFlightCommands.add(commandId);
    this.markChannelCommandStart(resolved.channelId, commandId);
    if (isMinigameCommandId(command.id) && resolved.channelId && !this.isDryRun()) {
      this.markActiveMinigame(resolved.channelId, command.id);
    }
    if (resolved.channelId) {
      this.lastSentCommandByChannel.set(resolved.channelId, {
        commandId: command.id,
        commandText: resolved.commandText,
        sentAt: Date.now(),
      });
    }
    const module = this.deps.commandRegistry.resolve(resolved.command);
    const context = this.buildCommandContext(profile, command);

    let executionTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const executedAt = Date.now();
      const elapsedSec =
        lastExecutedAt !== null ? Math.max(0, Math.round((executedAt - lastExecutedAt) / 1000)) : 0;

      const result = await Promise.race([
        module.execute(context),
        new Promise<never>((_resolve, reject) => {
          executionTimer = setTimeout(() => {
            reject(
              new Error(
                `Timeout de seguridad (${Math.round(this.commandExecutionTimeoutMs / 1000)}s) liberando Mutex para "${command.id}"`,
              ),
            );
          }, this.commandExecutionTimeoutMs);
        }),
      ]);

      // Release active minigame lock immediately if command hit cooldown or errored (no active round)
      if (
        isMinigameCommandId(command.id) &&
        resolved.channelId &&
        (result.status === 'cooldown' || result.status === 'error' || result.metadata?.timedOut === true)
      ) {
        this.releaseActiveMinigame(resolved.channelId);
      }

      // After answering a live minigame, allow a brief settle window (released early on result message)
      // so SótanoBot registers the answer cleanly before the next command enters the same channel.
      if (!this.isDryRun() && result.metadata?.answered === true && resolved.channelId) {
        this.channelQuietUntil.set(resolved.channelId, Date.now() + 1_500);
      }

      const completedAt = Date.now();
      const isSuccess = result.status === 'ok' || result.status === 'cooldown';

      // Re-schedule standalone commands strictly using max(effectiveIntervalSec, cooldown)
      if (!command.chainAfterId && this.running) {
        if (result.metadata?.pauseSchedule === true) {
          this.deps.scheduleStateStore.clearNextRun(this.accountId, command.id);
          this.deps.scheduleStateStore.recordExecutionOutcome({
            accountId: this.accountId,
            commandId: command.id,
            executedAt: completedAt,
            success: isSuccess,
            status: result.status,
            reason: result.message ?? 'pausado',
            nextRunAt: null,
          });
          this.getLogger('scheduler').warn(
            `Reintento automático pausado para ${resolved.commandText} (${result.message ?? 'acción requerida'}).`,
          );
        } else {
          const freshProfile = this.getAccountProfile() ?? profile;
          const freshCommand =
            this.getEffectiveCommands(freshProfile).find((c) => c.id === command.id) ?? command;
          const freshIntervalSec = this.resolveEffectiveIntervalSec(freshProfile, freshCommand);
          const nextDelaySec =
            result.status === 'cooldown' &&
            result.cooldownRemainingSec !== undefined &&
            result.cooldownRemainingSec > 0
              ? result.cooldownRemainingSec
              : result.nextDelaySec !== undefined && result.nextDelaySec > 0
                ? result.nextDelaySec
                : freshIntervalSec;

          const nextRunAt = completedAt + Math.round(nextDelaySec * 1000);
          const reasonMsg = `Ejecutado tras ${elapsedSec}s | Próximo en ${nextDelaySec}s`;

          this.deps.scheduleStateStore.recordExecutionOutcome({
            accountId: this.accountId,
            commandId: command.id,
            executedAt: completedAt,
            success: isSuccess,
            status: result.status,
            reason: reasonMsg,
            nextRunAt,
          });

          this.getLogger('scheduler').info(`${resolved.commandText}: ${reasonMsg}`);

          this.scheduledIntervalSecByCommand.set(command.id, freshIntervalSec);
          this.scheduleCommandAtTimestamp(command.id, nextRunAt, resolved.commandText, true);
        }
      } else {
        this.deps.scheduleStateStore.recordExecutionOutcome({
          accountId: this.accountId,
          commandId: command.id,
          executedAt: completedAt,
          success: isSuccess,
          status: result.status,
          reason: `Ejecutado tras ${elapsedSec}s`,
        });
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const failedAt = Date.now();
      context.logger.error(`Error ejecutando "${command.id}": ${detail}`);
      this.deps.diagnosticEngine.recordError('commandExecution', `Failed ${command.id}`, detail, {
        accountId: this.accountId,
        commandId: command.id,
      });

      const nextRunAt = !command.chainAfterId && this.running
        ? failedAt + Math.round(effectiveIntervalSec * 1000)
        : null;

      this.deps.scheduleStateStore.recordExecutionOutcome({
        accountId: this.accountId,
        commandId: command.id,
        executedAt: failedAt,
        success: false,
        status: 'error',
        reason: detail,
        nextRunAt,
      });

      if (nextRunAt !== null) {
        this.scheduledIntervalSecByCommand.set(command.id, effectiveIntervalSec);
        this.scheduleCommandAtTimestamp(command.id, nextRunAt, resolved.commandText, true);
      }
    } finally {
      this.inFlightCommands.delete(commandId);
      this.markChannelCommandEnd(resolved.channelId, commandId);
      if (executionTimer) {
        clearTimeout(executionTimer);
      }
    }
  }

  /**
   * Executes a command manually on demand inside the account's Mutex queue,
   * optionally overriding `commandText` and respecting `dry-run` mode.
   */
  async runCommandNow(
    commandId: string,
    commandTextOverride?: string,
  ): Promise<CommandExecutionResult> {
    return this.enqueue(async () => {
      const profile = this.getAccountProfile();
      if (!profile) {
        throw new Error(`Account "${this.accountId}" not found`);
      }
      if (profile.pausedByCaptcha) {
        return {
          status: 'skipped',
          message: `Cuenta "${profile.alias}" pausada por captcha`,
        };
      }

      const foundCommand =
        this.getEffectiveCommands(profile).find((c) => c.id === commandId) ??
        this.deps.commandRegistry.get(commandId)?.defaultCommand();

      if (!foundCommand) {
        throw new Error(`Command "${commandId}" not found`);
      }

      const effectiveCommand: BotCommand =
        commandTextOverride && commandTextOverride.trim().length > 0
          ? { ...foundCommand, commandText: commandTextOverride.trim() }
          : foundCommand;

      const resolved = resolveAccountCommand(profile, effectiveCommand);
      const finalCommand: BotCommand =
        commandTextOverride && commandTextOverride.trim().length > 0
          ? { ...resolved.command, commandText: commandTextOverride.trim() }
          : resolved.command;

      const module = this.deps.commandRegistry.resolve(finalCommand);
      const context = this.buildCommandContext(profile, finalCommand);
      if (commandTextOverride && commandTextOverride.trim().length > 0) {
        context.commandText = commandTextOverride.trim();
        context.command = { ...context.command, commandText: commandTextOverride.trim() };
      }

      let executionTimer: ReturnType<typeof setTimeout> | null = null;
      this.markChannelCommandStart(resolved.channelId, commandId);
      if (resolved.channelId) {
        this.lastSentCommandByChannel.set(resolved.channelId, {
          commandId: finalCommand.id,
          commandText: context.commandText,
          sentAt: Date.now(),
        });
      }
      try {
        return await Promise.race([
          module.execute(context),
          new Promise<never>((_resolve, reject) => {
            executionTimer = setTimeout(() => {
              reject(
                new Error(
                  `Timeout de seguridad (${Math.round(this.commandExecutionTimeoutMs / 1000)}s) en ejecución manual de "${commandId}"`,
                ),
              );
            }, this.commandExecutionTimeoutMs);
          }),
        ]);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        context.logger.error(`Error ejecutando "${commandId}" manualmente: ${detail}`);
        this.deps.diagnosticEngine.recordError('manualExecution', `Failed ${commandId}`, detail, {
          accountId: this.accountId,
          commandId,
        });
        return { status: 'error', message: detail };
      } finally {
        this.markChannelCommandEnd(resolved.channelId, commandId);
        if (executionTimer) {
          clearTimeout(executionTimer);
        }
      }
    });
  }

  private startGolemMonitor(): void {
    if (this.golemTimer) {
      clearInterval(this.golemTimer);
    }
    this.golemTimer = setInterval(() => {
      if (!this.running) return;
      const profile = this.getAccountProfile();
      if (!profile || !profile.enabled || profile.pausedByCaptcha) return;
      const golemConfig = this.deps.repository.currentState.golem;
      if (!golemConfig.enabled) return;

      const dummyGolemCmd: BotCommand = {
        id: 'golem-check',
        name: 'Golem Check',
        commandText: golemConfig.mineGolemCommand,
        botTarget: 'Nekotina',
        intervalSec: golemConfig.checkIntervalMin * 60,
        enabled: true,
        autoConfirmButton: true,
        buttonKeywords: golemConfig.buttonKeywords,
        buttonCustomIds: golemConfig.buttonCustomIds,
        chainAfterId: null,
        chainDelayMinSec: 0,
        chainDelayMaxSec: 0,
      };

      void this.enqueue(async () => {
        const ctx = this.buildCommandContext(profile, dummyGolemCmd);
        await this.deps.golemManager.checkDueGolems(ctx);
      });
    }, 60_000);
  }
}
