import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  APP_STATE_VERSION,
  AppStateBackupSchema,
  AppStateSchema,
  createDefaultAppState,
  type AccountProfile,
  type AppState,
  type AppStateBackup,
  type BotCommand,
} from './models.js';
import type { SecretStore } from './secureStorage.js';

export interface LocalRepositoryOptions {
  /** Absolute or relative path to the JSON config file (e.g. data/state.json). */
  configFilePath?: string;
  /** SecretStore implementation for encrypted token and secret storage. */
  secretStore: SecretStore;
  /** When true (MongoDB Atlas mode), never read or write local JSON files on disk. */
  disableDiskPersistence?: boolean;
}

function isNodeErrorWithCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === code;
}

/**
 * Repository that persists ONLY AppState configuration as atomic JSON on disk,
 * keeps a cached copy in memory (`currentState`), delegates secrets to SecretStore,
 * and supports secret-free JSON backup export/import.
 */
export class LocalRepository {
  public readonly configFilePath: string;
  private readonly secretStore: SecretStore;
  private readonly disableDiskPersistence: boolean;
  private _currentState: AppState = createDefaultAppState();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: LocalRepositoryOptions) {
    this.configFilePath =
      options.configFilePath ?? path.resolve(process.cwd(), 'data', 'state.json');
    this.secretStore = options.secretStore;
    this.disableDiskPersistence = options.disableDiskPersistence ?? false;
  }

  /**
   * Returns the underlying SecretStore instance for sharing AES-256-GCM encryption
   * with UserAuthStore and per-user token scoping.
   */
  getSecretStore(): SecretStore {
    return this.secretStore;
  }

  /**
   * Returns a deep clone of the cached in-memory AppState so external callers
   * cannot mutate internal repository state without persisting through saveState.
   */
  get currentState(): AppState {
    return structuredClone(this._currentState);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(operation, operation);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async writeStateAtomic(state: AppState): Promise<void> {
    if (this.disableDiskPersistence) return;
    const dir = path.dirname(this.configFilePath);
    await fs.mkdir(dir, { recursive: true });

    const tempPath = `${this.configFilePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    await fs.writeFile(tempPath, serialized, 'utf8');
    await fs.rename(tempPath, this.configFilePath);
  }

  /**
   * Loads persisted state from disk into memory, validating and stripping
   * any non-schema fields (such as logs or tokens). Creates a default config if absent.
   */
  async init(): Promise<AppState> {
    return this.enqueue(async () => {
      if (this.disableDiskPersistence) {
        return structuredClone(this._currentState);
      }
      try {
        const raw = await fs.readFile(this.configFilePath, 'utf8');
        const parsed = AppStateSchema.parse(JSON.parse(raw));
        this._currentState = parsed;
        return structuredClone(this._currentState);
      } catch (err) {
        if (!isNodeErrorWithCode(err, 'ENOENT')) {
          throw err;
        }
      }

      const initialState = createDefaultAppState();
      await this.writeStateAtomic(initialState);
      this._currentState = initialState;
      return structuredClone(this._currentState);
    });
  }

  /**
   * Validates and atomically persists AppState to disk (without logs or tokens).
   */
  async saveState(nextState: unknown): Promise<AppState> {
    return this.enqueue(async () => {
      const validated = AppStateSchema.parse(nextState);
      const stamped: AppState = {
        ...validated,
        updatedAt: new Date().toISOString(),
      };
      await this.writeStateAtomic(stamped);
      this._currentState = stamped;
      return structuredClone(this._currentState);
    });
  }

  async updateState(updater: (current: AppState) => AppState): Promise<AppState> {
    return this.enqueue(async () => {
      const candidate = updater(structuredClone(this._currentState));
      const validated = AppStateSchema.parse(candidate);
      const stamped: AppState = {
        ...validated,
        updatedAt: new Date().toISOString(),
      };
      await this.writeStateAtomic(stamped);
      this._currentState = stamped;
      return structuredClone(this._currentState);
    });
  }

  async upsertAccount(account: AccountProfile): Promise<AppState> {
    return this.updateState((state) => {
      const idx = state.accounts.findIndex((existing) => existing.id === account.id);
      if (idx >= 0) {
        state.accounts[idx] = account;
      } else {
        state.accounts.push(account);
      }
      return state;
    });
  }

  async deleteAccount(accountId: string): Promise<AppState> {
    const nextState = await this.updateState((state) => {
      state.accounts = state.accounts.filter((acc) => acc.id !== accountId);
      return state;
    });
    await this.secretStore.deleteAccountToken(accountId);
    return nextState;
  }

  // --- Secret delegation ---

  async getAccountToken(accountId: string): Promise<string | null> {
    return this.secretStore.getAccountToken(accountId);
  }

  async setAccountToken(accountId: string, token: string): Promise<void> {
    return this.secretStore.setAccountToken(accountId, token);
  }

  async deleteAccountToken(accountId: string): Promise<boolean> {
    return this.secretStore.deleteAccountToken(accountId);
  }

  async hasAccountToken(accountId: string): Promise<boolean> {
    const token = await this.secretStore.getAccountToken(accountId);
    return token !== null && token.length > 0;
  }

  async getTokenStatusMap(): Promise<Record<string, boolean>> {
    const status: Record<string, boolean> = {};
    for (const account of this._currentState.accounts) {
      status[account.id] = await this.hasAccountToken(account.id);
    }
    return status;
  }

  async getSecret(key: string): Promise<string | null> {
    return this.secretStore.getSecret(key);
  }

  /**
   * Returns all allowed bot IDs combining targetBotId (Nekotina), sotanoBotId (SótanoBotAPP),
   * and any additional entries in settings.allowedBotIds.
   */
  getAllowedBotIds(): string[] {
    const { targetBotId, sotanoBotId, allowedBotIds } = this._currentState.settings;
    const unique = new Set<string>();
    if (targetBotId.trim()) unique.add(targetBotId.trim());
    if (sotanoBotId.trim()) unique.add(sotanoBotId.trim());
    for (const id of allowedBotIds) {
      if (id.trim()) unique.add(id.trim());
    }
    return Array.from(unique);
  }

  getSotanoEconomyConfig() {
    return structuredClone(this._currentState.sotanoEconomy);
  }

  /**
   * Merges missing default commands into persisted AppState without overwriting
   * any existing user-configured command.
   */
  async mergeDefaultCommands(defaults: BotCommand[]): Promise<{ addedIds: string[]; state: AppState }> {
    const existingIds = new Set(this._currentState.commands.map((cmd) => cmd.id));
    const missing = defaults.filter((cmd) => !existingIds.has(cmd.id));
    if (missing.length === 0) {
      return { addedIds: [], state: this.currentState };
    }

    const updated = await this.updateState((state) => ({
      ...state,
      commands: [...state.commands, ...missing],
    }));

    return {
      addedIds: missing.map((cmd) => cmd.id),
      state: updated,
    };
  }

  async setSecret(key: string, value: string): Promise<void> {
    return this.secretStore.setSecret(key, value);
  }

  async deleteSecret(key: string): Promise<boolean> {
    return this.secretStore.deleteSecret(key);
  }

  // --- Backup export / import (always without tokens or logs) ---

  exportBackup(): AppStateBackup {
    const cleanState = AppStateSchema.parse(this._currentState);
    return AppStateBackupSchema.parse({
      format: 'sotano-backup',
      version: APP_STATE_VERSION,
      exportedAt: new Date().toISOString(),
      includesSecrets: false,
      state: cleanState,
    });
  }

  async importBackup(rawBackup: unknown): Promise<AppState> {
    const parsedEnvelope = AppStateBackupSchema.safeParse(rawBackup);
    if (parsedEnvelope.success) {
      return this.saveState(parsedEnvelope.data.state);
    }

    // Also allow importing a raw AppState JSON object directly (still validated & stripped)
    const parsedDirect = AppStateSchema.parse(rawBackup);
    return this.saveState(parsedDirect);
  }
}
