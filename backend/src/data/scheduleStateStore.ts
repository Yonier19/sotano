import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Map of accountId -> commandId -> next run Unix timestamp (ms).
 */
export type NextRunTimestampByAccountAndCommand = Record<string, Record<string, number>>;

export interface CommandScheduleAuditEntry {
  accountId: string;
  commandId: string;
  lastExecutedAt: number | null;
  nextRunAt: number | null;
  successCount: number;
  failureCount: number;
  buttonsConfirmedCount: number;
  lastStatus: string | null;
  lastReason: string | null;
}

export interface ScheduleUpdatePayload {
  accountId: string;
  commandId: string | null;
  nextRunTimestamp: number | null;
  nextRunTimestampByAccountAndCommand: NextRunTimestampByAccountAndCommand;
}

export interface ScheduleStateStoreEvents {
  update: (payload: ScheduleUpdatePayload) => void;
  change: (snapshot: NextRunTimestampByAccountAndCommand) => void;
  auditChange: (entry: CommandScheduleAuditEntry) => void;
}

export interface ScheduleStateStoreOptions {
  /** Optional path to persist `lastExecutedAt`, `nextRunAt`, and audit counts across restarts. */
  filePath?: string;
}

interface PersistedScheduleFile {
  version: 1;
  entries: CommandScheduleAuditEntry[];
}

function entryKey(accountId: string, commandId: string): string {
  return `${accountId}::${commandId}`;
}

/**
 * Single source of truth for per-(accountId, commandId) `lastExecutedAt`, `nextRunAt`,
 * and execution/button-confirmation audit metrics. Optionally persists atomically to disk.
 */
export class ScheduleStateStore extends EventEmitter {
  public readonly filePath?: string;
  private readonly _nextRunTimestampByAccountAndCommand: NextRunTimestampByAccountAndCommand = {};
  private readonly auditByKey = new Map<string, CommandScheduleAuditEntry>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: ScheduleStateStoreOptions = {}) {
    super();
    this.filePath = options.filePath;
    if (this.filePath) {
      this.loadSyncFromDisk(this.filePath);
    }
  }

  private loadSyncFromDisk(filePath: string): void {
    try {
      if (!fsSync.existsSync(filePath)) return;
      const raw = fsSync.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedScheduleFile>;
      if (!Array.isArray(parsed.entries)) return;
      for (const item of parsed.entries) {
        if (!item?.accountId || !item?.commandId) continue;
        const clean: CommandScheduleAuditEntry = {
          accountId: String(item.accountId),
          commandId: String(item.commandId),
          lastExecutedAt: typeof item.lastExecutedAt === 'number' ? item.lastExecutedAt : null,
          nextRunAt: typeof item.nextRunAt === 'number' ? item.nextRunAt : null,
          successCount: typeof item.successCount === 'number' ? item.successCount : 0,
          failureCount: typeof item.failureCount === 'number' ? item.failureCount : 0,
          buttonsConfirmedCount:
            typeof item.buttonsConfirmedCount === 'number' ? item.buttonsConfirmedCount : 0,
          lastStatus: typeof item.lastStatus === 'string' ? item.lastStatus : null,
          lastReason: typeof item.lastReason === 'string' ? item.lastReason : null,
        };
        this.auditByKey.set(entryKey(clean.accountId, clean.commandId), clean);
        if (clean.nextRunAt !== null) {
          const byCmd = this._nextRunTimestampByAccountAndCommand[clean.accountId] ?? {};
          byCmd[clean.commandId] = clean.nextRunAt;
          this._nextRunTimestampByAccountAndCommand[clean.accountId] = byCmd;
        }
      }
    } catch {
      // Ignore corrupt/empty schedule file on boot
    }
  }

  private schedulePersist(): void {
    if (!this.filePath) return;
    const targetPath = this.filePath;
    const snapshot: PersistedScheduleFile = {
      version: 1,
      entries: this.getAuditEntries(),
    };
    const op = async () => {
      try {
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        const tempPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        await fs.writeFile(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
        await fs.rename(tempPath, targetPath);
      } catch {
        // Ignore transient disk errors during non-critical schedule checkpoint
      }
    };
    this.writeQueue = this.writeQueue.then(op, op);
  }

  async flushPersistence(): Promise<void> {
    await this.writeQueue;
  }

  /**
   * Hydrates persisted `lastExecutedAt`, `nextRunAt`, and audit metrics (e.g. from MongoDB)
   * on server boot so timers resume exact intervals without duplicate sends.
   */
  hydrateAuditEntries(entries: CommandScheduleAuditEntry[]): void {
    for (const item of entries) {
      if (!item?.accountId || !item?.commandId) continue;
      const clean: CommandScheduleAuditEntry = {
        accountId: String(item.accountId),
        commandId: String(item.commandId),
        lastExecutedAt: typeof item.lastExecutedAt === 'number' ? item.lastExecutedAt : null,
        nextRunAt: typeof item.nextRunAt === 'number' ? item.nextRunAt : null,
        successCount: typeof item.successCount === 'number' ? item.successCount : 0,
        failureCount: typeof item.failureCount === 'number' ? item.failureCount : 0,
        buttonsConfirmedCount:
          typeof item.buttonsConfirmedCount === 'number' ? item.buttonsConfirmedCount : 0,
        lastStatus: typeof item.lastStatus === 'string' ? item.lastStatus : null,
        lastReason: typeof item.lastReason === 'string' ? item.lastReason : null,
      };
      this.auditByKey.set(entryKey(clean.accountId, clean.commandId), clean);
      if (clean.nextRunAt !== null) {
        const byCmd = this._nextRunTimestampByAccountAndCommand[clean.accountId] ?? {};
        byCmd[clean.commandId] = clean.nextRunAt;
        this._nextRunTimestampByAccountAndCommand[clean.accountId] = byCmd;
      }
    }
  }

  private ensureAuditEntry(accountId: string, commandId: string): CommandScheduleAuditEntry {
    const key = entryKey(accountId, commandId);
    let existing = this.auditByKey.get(key);
    if (!existing) {
      existing = {
        accountId,
        commandId,
        lastExecutedAt: null,
        nextRunAt: null,
        successCount: 0,
        failureCount: 0,
        buttonsConfirmedCount: 0,
        lastStatus: null,
        lastReason: null,
      };
      this.auditByKey.set(key, existing);
    }
    return existing;
  }

  get nextRunTimestampByAccountAndCommand(): NextRunTimestampByAccountAndCommand {
    return this.getSnapshot();
  }

  setNextRun(accountId: string, commandId: string, nextRunTimestamp: number): void {
    if (!accountId.trim() || !commandId.trim()) {
      throw new Error('accountId and commandId must be non-empty strings');
    }
    if (!Number.isFinite(nextRunTimestamp) || nextRunTimestamp < 0) {
      throw new Error('nextRunTimestamp must be a non-negative finite number');
    }

    const byCommand = this._nextRunTimestampByAccountAndCommand[accountId] ?? {};
    byCommand[commandId] = nextRunTimestamp;
    this._nextRunTimestampByAccountAndCommand[accountId] = byCommand;

    const audit = this.ensureAuditEntry(accountId, commandId);
    audit.nextRunAt = nextRunTimestamp;
    this.schedulePersist();
    this.emit('auditChange', { ...audit });

    const snapshot = this.getSnapshot();
    this.emit('update', {
      accountId,
      commandId,
      nextRunTimestamp,
      nextRunTimestampByAccountAndCommand: snapshot,
    });
    this.emit('change', snapshot);
  }

  setLastExecuted(accountId: string, commandId: string, timestampMs: number): void {
    if (!accountId.trim() || !commandId.trim()) return;
    const audit = this.ensureAuditEntry(accountId, commandId);
    audit.lastExecutedAt = timestampMs;
    this.schedulePersist();
    this.emit('auditChange', { ...audit });
  }

  getLastExecuted(accountId: string, commandId: string): number | null {
    return this.auditByKey.get(entryKey(accountId, commandId))?.lastExecutedAt ?? null;
  }

  recordExecutionOutcome(params: {
    accountId: string;
    commandId: string;
    executedAt: number;
    success: boolean;
    status: string;
    reason?: string;
    nextRunAt?: number | null;
  }): CommandScheduleAuditEntry {
    const audit = this.ensureAuditEntry(params.accountId, params.commandId);
    audit.lastExecutedAt = params.executedAt;
    if (params.success) {
      audit.successCount += 1;
    } else {
      audit.failureCount += 1;
    }
    audit.lastStatus = params.status;
    audit.lastReason = params.reason ?? audit.lastReason;
    if (params.nextRunAt !== undefined) {
      audit.nextRunAt = params.nextRunAt;
    }
    this.schedulePersist();
    this.emit('auditChange', { ...audit });
    return { ...audit };
  }

  incrementButtonsConfirmed(accountId: string, commandId: string): void {
    if (!accountId.trim() || !commandId.trim()) return;
    const audit = this.ensureAuditEntry(accountId, commandId);
    audit.buttonsConfirmedCount += 1;
    this.schedulePersist();
    this.emit('auditChange', { ...audit });
  }

  getAuditEntry(accountId: string, commandId: string): CommandScheduleAuditEntry | null {
    const found = this.auditByKey.get(entryKey(accountId, commandId));
    return found ? { ...found } : null;
  }

  getAuditEntries(): CommandScheduleAuditEntry[] {
    return Array.from(this.auditByKey.values()).map((entry) => ({ ...entry }));
  }

  clearNextRun(accountId: string, commandId: string): boolean {
    const existingAudit = this.auditByKey.get(entryKey(accountId, commandId));
    if (existingAudit) {
      existingAudit.nextRunAt = null;
      this.schedulePersist();
      this.emit('auditChange', { ...existingAudit });
    }

    const byCommand = this._nextRunTimestampByAccountAndCommand[accountId];
    if (!byCommand || !Object.prototype.hasOwnProperty.call(byCommand, commandId)) {
      return false;
    }

    delete byCommand[commandId];
    if (Object.keys(byCommand).length === 0) {
      delete this._nextRunTimestampByAccountAndCommand[accountId];
    }

    const snapshot = this.getSnapshot();
    this.emit('update', {
      accountId,
      commandId,
      nextRunTimestamp: null,
      nextRunTimestampByAccountAndCommand: snapshot,
    });
    this.emit('change', snapshot);
    return true;
  }

  clearAccount(accountId: string): boolean {
    for (const entry of this.auditByKey.values()) {
      if (entry.accountId === accountId) {
        entry.nextRunAt = null;
      }
    }
    this.schedulePersist();

    if (!Object.prototype.hasOwnProperty.call(this._nextRunTimestampByAccountAndCommand, accountId)) {
      return false;
    }

    delete this._nextRunTimestampByAccountAndCommand[accountId];

    const snapshot = this.getSnapshot();
    this.emit('update', {
      accountId,
      commandId: null,
      nextRunTimestamp: null,
      nextRunTimestampByAccountAndCommand: snapshot,
    });
    this.emit('change', snapshot);
    return true;
  }

  clearAll(): void {
    for (const entry of this.auditByKey.values()) {
      entry.nextRunAt = null;
    }
    this.schedulePersist();

    for (const key of Object.keys(this._nextRunTimestampByAccountAndCommand)) {
      delete this._nextRunTimestampByAccountAndCommand[key];
    }
    const snapshot = this.getSnapshot();
    this.emit('change', snapshot);
  }

  getNextRun(accountId: string, commandId: string): number | null {
    const byCommand = this._nextRunTimestampByAccountAndCommand[accountId];
    if (!byCommand) {
      return null;
    }
    const value = byCommand[commandId];
    return value !== undefined ? value : null;
  }

  getRemainingMs(accountId: string, commandId: string, nowMs: number = Date.now()): number | null {
    const nextRun = this.getNextRun(accountId, commandId);
    if (nextRun === null) {
      return null;
    }
    return Math.max(0, nextRun - nowMs);
  }

  getSnapshot(): NextRunTimestampByAccountAndCommand {
    const clone: NextRunTimestampByAccountAndCommand = {};
    for (const [accountId, commands] of Object.entries(this._nextRunTimestampByAccountAndCommand)) {
      clone[accountId] = { ...commands };
    }
    return clone;
  }

  override on<K extends keyof ScheduleStateStoreEvents>(
    eventName: K,
    listener: ScheduleStateStoreEvents[K],
  ): this {
    return super.on(eventName, listener);
  }

  override off<K extends keyof ScheduleStateStoreEvents>(
    eventName: K,
    listener: ScheduleStateStoreEvents[K],
  ): this {
    return super.off(eventName, listener);
  }

  override once<K extends keyof ScheduleStateStoreEvents>(
    eventName: K,
    listener: ScheduleStateStoreEvents[K],
  ): this {
    return super.once(eventName, listener);
  }
}
