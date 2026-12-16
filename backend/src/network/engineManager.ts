import { EventEmitter } from 'node:events';
import {
  defaultMinigameDictionaryStore,
  type MinigameDictionaryStore,
} from '../commands/minigames/minigame-answers.js';
import {
  MinigameAutoResponder,
  type UnknownMinigameQuestionEvent,
} from '../commands/minigames/minigameCommand.js';
import type { BotMessage } from '../core/interactionHelper.js';
import type { CommandExecutionResult } from '../core/commandModule.js';
import type { CommandRegistry } from '../core/commandRegistry.js';
import { CasinoSessionStatsStore } from '../data/casinoStatsStore.js';
import type { LiveLogStore } from '../data/liveLogStore.js';
import type { LocalRepository } from '../data/localRepository.js';
import { MAX_ACCOUNTS } from '../data/models.js';
import type { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { SotanoBalanceStore, type SotanoBalanceState } from '../data/sotanoBalanceStore.js';
import type { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
import type { MongoPersistenceService } from '../db/mongoPersistenceService.js';
import { HybridAutoRepairManager } from './autoRepairManager.js';
import {
  DiscordAccountEngine,
  type AccountEngineStatus,
} from './discordAccountEngine.js';
import { ExtraLifeManager } from './extraLifeManager.js';
import { GolemManager } from './golemManager.js';
import { NetworkInteractionHelper } from './interactionHelper.js';
import { NetworkMissionManager, type CaptchaAlert } from './missionManager.js';

export interface EngineManagerDeps {
  repository: LocalRepository;
  liveLogStore: LiveLogStore;
  scheduleStateStore: ScheduleStateStore;
  commandRegistry: CommandRegistry;
  diagnosticEngine: DiagnosticEngine;
  interactionHelper?: NetworkInteractionHelper;
  autoRepairManager?: HybridAutoRepairManager;
  golemManager?: GolemManager;
  extraLifeManager?: ExtraLifeManager;
  missionManager?: NetworkMissionManager;
  casinoStatsStore?: CasinoSessionStatsStore;
  sotanoBalanceStore?: SotanoBalanceStore;
  minigameResponder?: MinigameAutoResponder;
  minigameDictionaryStore?: MinigameDictionaryStore;
  mongoPersistence?: MongoPersistenceService;
}

export interface EngineManagerEvents {
  statusChange: (payload: { running: boolean; engines: AccountEngineStatus[] }) => void;
  captcha: (alert: CaptchaAlert) => void;
  unknownMinigameQuestion: (payload: UnknownMinigameQuestionEvent) => void;
}

/**
 * Coordinates up to 10 independent DiscordAccountEngine instances,
 * synchronizes them when AppState changes, and performs clean shutdown on SIGINT/SIGTERM.
 */
export class EngineManager extends EventEmitter {
  private readonly repository: LocalRepository;
  private readonly liveLogStore: LiveLogStore;
  private readonly scheduleStateStore: ScheduleStateStore;
  private readonly commandRegistry: CommandRegistry;
  private readonly diagnosticEngine: DiagnosticEngine;

  public readonly interactionHelper: NetworkInteractionHelper;
  public readonly autoRepairManager: HybridAutoRepairManager;
  public readonly golemManager: GolemManager;
  public readonly extraLifeManager: ExtraLifeManager;
  public readonly missionManager: NetworkMissionManager;
  public readonly casinoStatsStore: CasinoSessionStatsStore;
  public readonly sotanoBalanceStore: SotanoBalanceStore;
  public readonly minigameResponder: MinigameAutoResponder;

  private readonly engines = new Map<string, DiscordAccountEngine>();
  private serviceRunning = false;
  private signalHandlersRegistered = false;
  private syncChain: Promise<void> = Promise.resolve();

  constructor(deps: EngineManagerDeps) {
    super();
    this.repository = deps.repository;
    this.liveLogStore = deps.liveLogStore;
    this.scheduleStateStore = deps.scheduleStateStore;
    this.commandRegistry = deps.commandRegistry;
    this.diagnosticEngine = deps.diagnosticEngine;

    this.interactionHelper =
      deps.interactionHelper ??
      new NetworkInteractionHelper({
        dryRun: () => this.repository.currentState.dryRun,
        liveLogStore: this.liveLogStore,
        diagnosticEngine: this.diagnosticEngine,
      });
    this.autoRepairManager = deps.autoRepairManager ?? new HybridAutoRepairManager();
    this.golemManager = deps.golemManager ?? new GolemManager();
    this.extraLifeManager = deps.extraLifeManager ?? new ExtraLifeManager();
    this.missionManager =
      deps.missionManager ??
      new NetworkMissionManager({ diagnosticEngine: this.diagnosticEngine });
    this.casinoStatsStore = deps.casinoStatsStore ?? new CasinoSessionStatsStore();
    this.sotanoBalanceStore = deps.sotanoBalanceStore ?? new SotanoBalanceStore();
    this.minigameResponder =
      deps.minigameResponder ??
      new MinigameAutoResponder({
        dictionaryStore: deps.minigameDictionaryStore ?? defaultMinigameDictionaryStore,
        mongoPersistence: deps.mongoPersistence,
      });

    this.missionManager.on('captcha', (alert) => {
      this.emit('captcha', alert);
      this.emitStatus();
    });

    this.minigameResponder.on('unknownQuestion', (payload) => {
      this.emit('unknownMinigameQuestion', payload);
    });
  }

  isRunning(): boolean {
    return this.serviceRunning;
  }

  getAccountStatuses(): AccountEngineStatus[] {
    return Array.from(this.engines.values()).map((engine) => engine.getStatus());
  }

  private emitStatus(): void {
    this.emit('statusChange', {
      running: this.serviceRunning,
      engines: this.getAccountStatuses(),
    });
  }

  async startService(): Promise<void> {
    if (this.serviceRunning) {
      await this.syncWithState();
      return;
    }
    this.serviceRunning = true;
    this.liveLogStore.append({
      level: 'info',
      source: 'engineManager',
      message: `Servicio Farmea iniciado (dryRun=${this.repository.currentState.dryRun}).`,
    });
    await this.syncWithState();
  }

  /**
   * Automatically resumes 24/7 headless execution on server boot when persisted
   * accounts are enabled (and not paused by captcha) and `serviceAutoStart` is not disabled.
   * Lifecycle lives exclusively on the Node.js server and never depends on browser/WS clients.
   */
  async autoStartIfPersistedActive(options?: {
    envAutoStart?: string;
  }): Promise<{ started: boolean; reason: string; activeAccounts: number }> {
    const state = this.repository.currentState;
    const activeAccounts = state.accounts
      .slice(0, MAX_ACCOUNTS)
      .filter((acc) => acc.enabled && !acc.pausedByCaptcha);

    const envFlag = (options?.envAutoStart ?? process.env.AUTO_START_ENGINE ?? '').trim().toLowerCase();
    if (envFlag === 'false' || envFlag === '0') {
      return {
        started: false,
        reason: 'AUTO_START_ENGINE disabled via environment',
        activeAccounts: activeAccounts.length,
      };
    }

    const forceStart = envFlag === 'true' || envFlag === '1';
    if (!forceStart && state.serviceAutoStart === false) {
      return {
        started: false,
        reason: 'serviceAutoStart is false in persisted state',
        activeAccounts: activeAccounts.length,
      };
    }

    if (activeAccounts.length === 0) {
      return {
        started: false,
        reason: 'No active persisted accounts to auto-start',
        activeAccounts: 0,
      };
    }

    await this.startService();
    this.liveLogStore.append({
      level: 'success',
      source: 'engineManager',
      message: `Auto-arranque 24/7 activado en servidor: ${activeAccounts.length} cuenta(s) reanudada(s) sin depender del navegador.`,
      metadata: { activeAccounts: activeAccounts.length, headless: true },
    });

    return {
      started: true,
      reason: 'Persisted active accounts resumed automatically',
      activeAccounts: activeAccounts.length,
    };
  }

  async stopService(): Promise<void> {
    this.serviceRunning = false;
    const stopPromises = Array.from(this.engines.values()).map((engine) => engine.stop());
    await Promise.allSettled(stopPromises);
    this.engines.clear();
    this.scheduleStateStore.clearAll();
    await this.scheduleStateStore.flushPersistence();
    this.liveLogStore.append({
      level: 'warn',
      source: 'engineManager',
      message: 'Servicio Farmea detenido; todas las conexiones cerradas.',
    });
    this.emitStatus();
  }

  /**
   * Synchronizes active account engines with `repository.currentState`.
   * Serialized through `syncChain` so concurrent calls never race to create duplicate engines or timers.
   */
  async syncWithState(options?: { forceBotTarget?: string; forceAll?: boolean }): Promise<void> {
    const run = this.syncChain.then(
      () => this.performSyncWithState(options),
      () => this.performSyncWithState(options),
    );
    this.syncChain = run.catch(() => undefined);
    return run;
  }

  private async performSyncWithState(options?: {
    forceBotTarget?: string;
    forceAll?: boolean;
  }): Promise<void> {
    if (!this.serviceRunning) {
      this.emitStatus();
      return;
    }

    const state = this.repository.currentState;
    const activeAccounts = state.accounts
      .slice(0, MAX_ACCOUNTS)
      .filter((acc) => acc.enabled && !acc.pausedByCaptcha);
    const activeIds = new Set(activeAccounts.map((acc) => acc.id));

    // Stop engines for accounts that are no longer active
    for (const [accountId, engine] of this.engines.entries()) {
      if (!activeIds.has(accountId)) {
        await engine.stop();
        this.engines.delete(accountId);
      }
    }

    // Start engines for newly active accounts, or resync schedules for already-running engines
    for (const account of activeAccounts) {
      let engine = this.engines.get(account.id);
      if (!engine) {
        engine = new DiscordAccountEngine({
          accountId: account.id,
          repository: this.repository,
          liveLogStore: this.liveLogStore,
          scheduleStateStore: this.scheduleStateStore,
          commandRegistry: this.commandRegistry,
          interactionHelper: this.interactionHelper,
          autoRepairManager: this.autoRepairManager,
          golemManager: this.golemManager,
          extraLifeManager: this.extraLifeManager,
          missionManager: this.missionManager,
          diagnosticEngine: this.diagnosticEngine,
          casinoStatsStore: this.casinoStatsStore,
          sotanoBalanceStore: this.sotanoBalanceStore,
          minigameResponder: this.minigameResponder,
        });
        this.engines.set(account.id, engine);
        await engine.start();
      } else {
        engine.resyncSchedules(options);
      }
    }

    this.emitStatus();
  }

  /**
   * Forces every running DiscordAccountEngine to immediately recalculate `dueTimes`
   * for all commands associated with `botTarget`.
   */
  async recalculateBotTargetDueTimes(botTarget: string): Promise<void> {
    await this.syncWithState({ forceBotTarget: botTarget });
  }

  async resumeAccountFromCaptcha(accountId: string): Promise<void> {
    await this.repository.updateState((state) => {
      const account = state.accounts.find((a) => a.id === accountId);
      if (!account) {
        throw new Error(`Account "${accountId}" not found`);
      }
      account.pausedByCaptcha = false;
      return state;
    });

    this.liveLogStore.append({
      level: 'success',
      source: 'engineManager',
      accountId,
      message: `Cuenta "${accountId}" reanudada tras resolución de captcha.`,
    });

    await this.syncWithState();
  }

  /**
   * Manually triggers `*bal` for a specific account through its engine (or a one-off engine
   * when the service is stopped / in dry-run) and returns the latest SotanoBalanceState.
   */
  async triggerManualSotanoBal(accountId: string): Promise<SotanoBalanceState> {
    const account = this.repository.currentState.accounts.find((a) => a.id === accountId);
    if (!account) {
      throw new Error(`Account "${accountId}" not found`);
    }

    const existingEngine = this.engines.get(accountId);
    if (existingEngine) {
      await existingEngine.enqueue(() => existingEngine.runCommandById('sotano-bal'));
      return this.sotanoBalanceStore.getBalance(accountId);
    }

    // If account engine isn't currently running, run a single-shot *bal invocation respecting dry-run
    const oneShotEngine = new DiscordAccountEngine({
      accountId,
      repository: this.repository,
      liveLogStore: this.liveLogStore,
      scheduleStateStore: this.scheduleStateStore,
      commandRegistry: this.commandRegistry,
      interactionHelper: this.interactionHelper,
      autoRepairManager: this.autoRepairManager,
      golemManager: this.golemManager,
      extraLifeManager: this.extraLifeManager,
      missionManager: this.missionManager,
      diagnosticEngine: this.diagnosticEngine,
      casinoStatsStore: this.casinoStatsStore,
      sotanoBalanceStore: this.sotanoBalanceStore,
      minigameResponder: this.minigameResponder,
    });

    if (this.repository.currentState.dryRun) {
      await oneShotEngine.sendMessage('*bal', account.channelId);
      const current = this.sotanoBalanceStore.getBalance(accountId);
      if (current.lastUpdatedAt === null) {
        return this.sotanoBalanceStore.updateBalance(accountId, {
          wallet: 10_000,
          bank: 50_000,
          total: 60_000,
        });
      }
      return current;
    }

    await oneShotEngine.sendMessage('*bal', account.channelId);
    return this.sotanoBalanceStore.getBalance(accountId);
  }

  /**
   * Executes any registered or configured command immediately for an account,
   * respecting the per-account Mutex and `dry-run` simulation mode.
   */
  async runAccountCommandNow(
    accountId: string,
    commandId: string,
    commandTextOverride?: string,
  ): Promise<CommandExecutionResult> {
    const account = this.repository.currentState.accounts.find((a) => a.id === accountId);
    if (!account) {
      throw new Error(`Account "${accountId}" not found`);
    }

    const existingEngine = this.engines.get(accountId);
    if (existingEngine) {
      return existingEngine.runCommandNow(commandId, commandTextOverride);
    }

    const oneShotEngine = new DiscordAccountEngine({
      accountId,
      repository: this.repository,
      liveLogStore: this.liveLogStore,
      scheduleStateStore: this.scheduleStateStore,
      commandRegistry: this.commandRegistry,
      interactionHelper: this.interactionHelper,
      autoRepairManager: this.autoRepairManager,
      golemManager: this.golemManager,
      extraLifeManager: this.extraLifeManager,
      missionManager: this.missionManager,
      diagnosticEngine: this.diagnosticEngine,
      casinoStatsStore: this.casinoStatsStore,
      sotanoBalanceStore: this.sotanoBalanceStore,
      minigameResponder: this.minigameResponder,
    });

    return oneShotEngine.runCommandNow(commandId, commandTextOverride);
  }

  /**
   * Sends a direct chat message through a specific account's engine (or one-shot engine when stopped),
   * used by live-learning minigames (`learn-and-reply`) and respecting `dry-run` mode.
   */
  async sendAccountMessage(
    accountId: string,
    content: string,
    channelId?: string,
  ): Promise<BotMessage | null> {
    const account = this.repository.currentState.accounts.find((a) => a.id === accountId);
    if (!account) {
      throw new Error(`Account "${accountId}" not found`);
    }
    const targetChannel = channelId?.trim() || account.channelId;
    if (!targetChannel) {
      throw new Error(`Account "${accountId}" has no target channelId configured`);
    }

    const existingEngine = this.engines.get(accountId);
    if (existingEngine) {
      return existingEngine.enqueue(() => existingEngine.sendMessage(content, targetChannel));
    }

    const oneShotEngine = new DiscordAccountEngine({
      accountId,
      repository: this.repository,
      liveLogStore: this.liveLogStore,
      scheduleStateStore: this.scheduleStateStore,
      commandRegistry: this.commandRegistry,
      interactionHelper: this.interactionHelper,
      autoRepairManager: this.autoRepairManager,
      golemManager: this.golemManager,
      extraLifeManager: this.extraLifeManager,
      missionManager: this.missionManager,
      diagnosticEngine: this.diagnosticEngine,
      casinoStatsStore: this.casinoStatsStore,
      sotanoBalanceStore: this.sotanoBalanceStore,
      minigameResponder: this.minigameResponder,
    });
    return oneShotEngine.sendMessage(content, targetChannel);
  }

  registerProcessShutdownHooks(): void {
    if (this.signalHandlersRegistered) return;
    this.signalHandlersRegistered = true;

    const handleShutdown = (signal: NodeJS.Signals) => {
      this.liveLogStore.append({
        level: 'warn',
        source: 'system',
        message: `Señal ${signal} recibida; cerrando motores y WebSockets limpiamente...`,
      });
      void this.stopService().finally(() => {
        process.exit(0);
      });
    };

    process.once('SIGINT', () => handleShutdown('SIGINT'));
    process.once('SIGTERM', () => handleShutdown('SIGTERM'));
  }

  override on<K extends keyof EngineManagerEvents>(
    eventName: K,
    listener: EngineManagerEvents[K],
  ): this {
    return super.on(eventName, listener);
  }

  override off<K extends keyof EngineManagerEvents>(
    eventName: K,
    listener: EngineManagerEvents[K],
  ): this {
    return super.off(eventName, listener);
  }
}
