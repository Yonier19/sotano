import { EventEmitter } from 'node:events';

/**
 * Map of accountId -> commandId -> next run Unix timestamp (ms).
 */
export type NextRunTimestampByAccountAndCommand = Record<string, Record<string, number>>;

export interface ScheduleUpdatePayload {
  accountId: string;
  commandId: string | null;
  nextRunTimestamp: number | null;
  nextRunTimestampByAccountAndCommand: NextRunTimestampByAccountAndCommand;
}

export interface ScheduleStateStoreEvents {
  update: (payload: ScheduleUpdatePayload) => void;
  change: (snapshot: NextRunTimestampByAccountAndCommand) => void;
}

/**
 * In-memory store that tracks and broadcasts next run timestamps per account and command
 * to drive real-time countdown timers in the web frontend.
 */
export class ScheduleStateStore extends EventEmitter {
  private readonly _nextRunTimestampByAccountAndCommand: NextRunTimestampByAccountAndCommand = {};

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

    const snapshot = this.getSnapshot();
    this.emit('update', {
      accountId,
      commandId,
      nextRunTimestamp,
      nextRunTimestampByAccountAndCommand: snapshot,
    });
    this.emit('change', snapshot);
  }

  clearNextRun(accountId: string, commandId: string): boolean {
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
