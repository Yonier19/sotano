import { EventEmitter } from 'node:events';
import type { CommandExecutionResult } from '../core/commandModule.js';
import type { CommandRegistry } from '../core/commandRegistry.js';
import { CasinoSessionStatsStore } from '../data/casinoStatsStore.js';
import type { LiveLogStore } from '../data/liveLogStore.js';
import type { LocalRepository } from '../data/localRepository.js';
import { MAX_ACCOUNTS } from '../data/models.js';
import type { ScheduleStateStore } from '../data/scheduleStateStore.js';
import { SotanoBalanceStore, type SotanoBalanceState } from '../data/sotanoBalanceStore.js';
import type { DiagnosticEngine } from '../diagnostic/diagnosticEngine.js';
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
}

export interface EngineManagerEvents {
  statusChange: (payload: { running: boolean; engines: AccountEngineStatus[] }) => void;
  captcha: (alert: CaptchaAlert) => void;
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

  private readonly engines = new Map<string, DiscordAccountEngine>();
  private serviceRunning = false;
  private signalHandlersRegistered = false;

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

    this.missionManager.on('captcha', (alert) => {
      this.emit('captcha', alert);
      this.emitStatus();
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
      message: `Servicio Sótano iniciado (dryRun=${this.repository.currentState.dryRun}).`,
    });
    await this.syncWithState();
  }

  async stopService(): Promise<void> {
    this.serviceRunning = false;
    const stopPromises = Array.from(this.engines.values()).map((engine) => engine.stop());
    await Promise.allSettled(stopPromises);
    this.engines.clear();
    this.scheduleStateStore.clearAll();
    this.liveLogStore.append({
      level: 'warn',
      source: 'engineManager',
      message: 'Servicio Sótano detenido; todas las conexiones cerradas.',
    });
    this.emitStatus();
  }

  /**
   * Synchronizes active account engines with `repository.currentState`.
   * Starts enabled accounts (not paused by captcha) and stops removed/disabled/paused accounts.
   */
  async syncWithState(): Promise<void> {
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
        });
        this.engines.set(account.id, engine);
        await engine.start();
      } else {
        engine.resyncSchedules();
      }
    }

    this.emitStatus();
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
    });

    return oneShotEngine.runCommandNow(commandId, commandTextOverride);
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
