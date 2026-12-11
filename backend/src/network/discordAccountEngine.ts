import WebSocket from 'ws';
import {
  createCommandContext,
  createCommandLogger,
  resolveAccountCommand,
  type LiveMessageEvent,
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
import type { AccountProfile, BotCommand } from '../data/models.js';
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
  fetchFn?: FetchLike;
  gatewayUrl?: string;
  typingDelayMsRange?: [number, number];
  responseTimeoutMs?: number;
  commandExecutionTimeoutMs?: number;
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
  const author = raw.author as { id?: string } | undefined;
  return {
    id: String(raw.id ?? ''),
    channelId: String(raw.channel_id ?? ''),
    guildId: raw.guild_id ? String(raw.guild_id) : undefined,
    authorId: author?.id ? String(author.id) : undefined,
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

  private running = false;
  private connectionState: ConnectionState = 'IDLE';
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSequence: number | null = null;
  private heartbeatAcked = true;
  private reconnectAttempts = 0;

  private actionQueue: Promise<void> = Promise.resolve();
  private readonly commandTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly scheduledIntervalSecByCommand = new Map<string, number>();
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
      this.startGolemMonitor();
      return;
    }

    await this.connectGateway();
    this.scheduleInitialCommands();
    this.startGolemMonitor();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.clearAllTimers();
    this.deps.scheduleStateStore.clearAccount(this.accountId);
    this.flushWaiters();
    await this.disconnectGateway();
    this.connectionState = 'IDLE';
    this.getLogger().info(`Motor detenido para cuenta ${this.accountId}.`);
  }

  private clearAllTimers(): void {
    for (const timer of this.commandTimers.values()) {
      clearTimeout(timer);
    }
    this.commandTimers.clear();
    this.scheduledIntervalSecByCommand.clear();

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
    // Guard against double simultaneous connections
    if (this.connectionState === 'CONNECTING' || this.connectionState === 'CONNECTED') {
      return;
    }

    const token = await this.deps.repository.getAccountToken(this.accountId);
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

    this.connectionState = 'CONNECTING';
    this.lastSequence = null;
    this.heartbeatAcked = true;

    const ws = new WebSocket(this.gatewayUrl);
    this.ws = ws;

    ws.on('open', () => {
      this.getLogger('gateway').info('WebSocket Gateway v10 abierto.');
    });

    ws.on('message', (data) => {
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
      this.connectionState = 'CONNECTED';
      this.reconnectAttempts = 0;
      const sessionId = typeof data.session_id === 'string' ? data.session_id : '';
      if (sessionId) {
        this.deps.interactionHelper.setSessionId(this.accountId, sessionId);
      }
      this.getLogger('gateway').success('Gateway READY recibido y session_id capturado.');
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
      const isAllowedAuthor =
        !message.authorId ||
        allowedBots.has(message.authorId) ||
        (!hasExplicitSotanoId &&
          (Boolean(message.embeds?.length) || Boolean(message.components?.length)));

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

    // 2. Check ExtraLife loss on both MESSAGE_CREATE and MESSAGE_UPDATE (edited embeds)
    await this.enqueue(async () => {
      await this.deps.extraLifeManager.handleMessageEvent(eventType, message, ctx);
    });
  }

  // --- REST v9 Messaging with /typing + natural delay & dry-run support ---

  async sendMessage(content: string, channelId: string): Promise<BotMessage | null> {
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

    // Send /typing indicator + natural human-like delay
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
   */
  resolveEffectiveIntervalSec(profile: AccountProfile, command: BotCommand): number {
    const overrideInterval = profile.commandOverrides[command.id]?.intervalSec;
    return overrideInterval !== undefined ? overrideInterval : command.intervalSec;
  }

  private scheduleInitialCommands(): void {
    const profile = this.getAccountProfile();
    if (!profile || !profile.enabled || profile.pausedByCaptcha) return;

    const commands = this.getEffectiveCommands(profile);
    let staggerSec = 2;

    for (const command of commands) {
      const resolved = resolveAccountCommand(profile, command);
      if (!resolved.enabled) continue;
      // Chained commands (e.g. fish after mine) wait for their trigger command
      if (command.chainAfterId) continue;

      const effectiveIntervalSec = this.resolveEffectiveIntervalSec(profile, command);
      this.scheduledIntervalSecByCommand.set(command.id, effectiveIntervalSec);
      this.scheduleCommandExecution(command.id, staggerSec, resolved.commandText);
      staggerSec += 3;
    }
  }

  /**
   * Immediately recalculates timers & ScheduleStateStore timestamps when global commands
   * or per-account overrides are updated from the web API.
   */
  resyncSchedules(): void {
    if (!this.running) return;
    const profile = this.getAccountProfile();
    if (!profile || !profile.enabled || profile.pausedByCaptcha) {
      this.clearAllTimers();
      this.deps.scheduleStateStore.clearAccount(this.accountId);
      return;
    }

    const commands = this.getEffectiveCommands(profile);
    const activeNonChainedIds = new Set<string>();

    for (const command of commands) {
      const resolved = resolveAccountCommand(profile, command);
      if (!resolved.enabled || command.chainAfterId) {
        continue;
      }

      activeNonChainedIds.add(command.id);
      const effectiveIntervalSec = this.resolveEffectiveIntervalSec(profile, command);
      const previousIntervalSec = this.scheduledIntervalSecByCommand.get(command.id);
      const hasTimer = this.commandTimers.has(command.id);

      if (!hasTimer || previousIntervalSec !== effectiveIntervalSec) {
        this.scheduledIntervalSecByCommand.set(command.id, effectiveIntervalSec);
        this.scheduleCommandExecution(command.id, effectiveIntervalSec, resolved.commandText);
      }
    }

    // Cancel timers for commands that were disabled or removed
    for (const [commandId, timer] of Array.from(this.commandTimers.entries())) {
      if (!activeNonChainedIds.has(commandId)) {
        clearTimeout(timer);
        this.commandTimers.delete(commandId);
        this.scheduledIntervalSecByCommand.delete(commandId);
        this.deps.scheduleStateStore.clearNextRun(this.accountId, commandId);
      }
    }
  }

  scheduleCommandExecution(commandId: string, delaySec: number, commandLabel?: string): void {
    if (!this.running) return;
    const existing = this.commandTimers.get(commandId);
    if (existing) {
      clearTimeout(existing);
    }

    const safeDelaySec = Math.max(0, delaySec);
    const safeDelayMs = Math.round(safeDelaySec * 1000);
    const nextRunTimestamp = Date.now() + safeDelayMs;
    this.deps.scheduleStateStore.setNextRun(this.accountId, commandId, nextRunTimestamp);

    this.getLogger('scheduler').info(
      `Reprogramado ${commandLabel ?? commandId} en ${safeDelaySec}s`,
    );

    const timer = setTimeout(() => {
      this.commandTimers.delete(commandId);
      void this.enqueue(() => this.runCommandById(commandId));
    }, safeDelayMs);

    this.commandTimers.set(commandId, timer);
  }

  private buildCommandContext(profile: AccountProfile, command: BotCommand) {
    const scopedInteractionHelper = this.deps.interactionHelper.forAccount(this.accountId, () =>
      this.deps.repository.getAccountToken(this.accountId),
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
      interactionHelper: scopedInteractionHelper,
      autoRepairManager: this.deps.autoRepairManager,
      missionManager: this.deps.missionManager,
      sendMessage: (content, channelId) => this.sendMessage(content, channelId),
      waitForNekotinaResponse: (opts) => this.waitForNekotinaResponse(opts),
      subscribeToMessageEvents: (handler) => {
        this.messageEventListeners.add(handler);
        return () => {
          this.messageEventListeners.delete(handler);
        };
      },
      onScheduleChain: (_accountId, targetCommandId, delaySec) => {
        this.scheduleCommandExecution(targetCommandId, delaySec);
      },
    });
  }

  async runCommandById(commandId: string): Promise<void> {
    if (!this.running) return;

    const profile = this.getAccountProfile();
    if (!profile || !profile.enabled || profile.pausedByCaptcha) {
      return;
    }

    const command = this.getEffectiveCommands(profile).find((c) => c.id === commandId);
    if (!command) return;

    const resolved = resolveAccountCommand(profile, command);
    if (!resolved.enabled) return;

    const module = this.deps.commandRegistry.resolve(resolved.command);
    const context = this.buildCommandContext(profile, command);
    const effectiveIntervalSec = this.resolveEffectiveIntervalSec(profile, command);

    let executionTimer: ReturnType<typeof setTimeout> | null = null;
    try {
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

      // Re-schedule standalone commands strictly using effectiveIntervalSec (unless real bot cooldown, dynamic buff delay, or paused retry)
      if (!command.chainAfterId && this.running) {
        if (result.metadata?.pauseSchedule === true) {
          this.deps.scheduleStateStore.clearNextRun(this.accountId, command.id);
          this.getLogger('scheduler').warn(
            `Reintento automático pausado para ${resolved.commandText} (${result.message ?? 'acción requerida'}).`,
          );
        } else {
          const freshProfile = this.getAccountProfile() ?? profile;
          const freshCommand =
            this.getEffectiveCommands(freshProfile).find((c) => c.id === command.id) ?? command;
          const freshIntervalSec = this.resolveEffectiveIntervalSec(freshProfile, freshCommand);
          const nextDelaySec =
            result.status === 'cooldown' && result.cooldownRemainingSec !== undefined
              ? result.cooldownRemainingSec
              : result.nextDelaySec !== undefined && result.nextDelaySec > 0
                ? result.nextDelaySec
                : freshIntervalSec;

          this.scheduledIntervalSecByCommand.set(command.id, freshIntervalSec);
          this.scheduleCommandExecution(command.id, nextDelaySec, resolved.commandText);
        }
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      context.logger.error(`Error ejecutando "${command.id}": ${detail}`);
      this.deps.diagnosticEngine.recordError('commandExecution', `Failed ${command.id}`, detail, {
        accountId: this.accountId,
        commandId: command.id,
      });

      if (!command.chainAfterId && this.running) {
        this.scheduledIntervalSecByCommand.set(command.id, effectiveIntervalSec);
        this.scheduleCommandExecution(command.id, effectiveIntervalSec, resolved.commandText);
      }
    } finally {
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
