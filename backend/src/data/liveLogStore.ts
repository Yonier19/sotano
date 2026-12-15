import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { isIrrelevantSotanoText } from '../commands/minigames/sotanoMessageFilter.js';
import { ConsoleLogSchema, type ConsoleLog, type ConsoleLogLevel } from './models.js';

export const DEFAULT_MAX_LOGS = 400;

const STRUCTURED_SOTANO_COMMAND_SOURCES = new Set([
  'sotano-work',
  'sotano-cofre',
  'sotano-daily',
  'sotano-dep',
  'sotano-bal',
  'sotano-shop',
  'sotano-buy',
  'spaceman',
  'blackjack',
  'ruleta',
]);

export interface ConsoleLogInput {
  id?: string;
  timestamp?: number;
  level: ConsoleLogLevel;
  source: string;
  accountId?: string;
  commandId?: string;
  message: string;
  metadata?: Record<string, unknown>;
}

export interface LiveLogStoreEvents {
  log: (entry: ConsoleLog) => void;
  clear: () => void;
}

/**
 * In-memory ring buffer for real-time console logs.
 * Never persists logs to disk; caps stored entries at `maxEntries` (default: 400).
 */
export class LiveLogStore extends EventEmitter {
  public readonly maxEntries: number;
  private buffer: Array<ConsoleLog | undefined>;
  private head = 0;
  private count = 0;

  constructor(maxEntries: number = DEFAULT_MAX_LOGS) {
    super();
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new Error('maxEntries must be a positive integer');
    }
    this.maxEntries = maxEntries;
    this.buffer = new Array<ConsoleLog | undefined>(maxEntries);
  }

  get size(): number {
    return this.count;
  }

  append(input: ConsoleLogInput): ConsoleLog {
    const entry = ConsoleLogSchema.parse({
      id: input.id ?? crypto.randomUUID(),
      timestamp: input.timestamp ?? Date.now(),
      level: input.level,
      source: input.source,
      accountId: input.accountId,
      commandId: input.commandId,
      message: input.message,
      metadata: input.metadata,
    });

    const sourceLower = entry.source.trim().toLowerCase();
    const allowStructuredCommandLog = STRUCTURED_SOTANO_COMMAND_SOURCES.has(sourceLower);
    if (isIrrelevantSotanoText(entry.message, { allowStructuredCommandLog })) {
      return entry;
    }

    if (this.count < this.maxEntries) {
      const index = (this.head + this.count) % this.maxEntries;
      this.buffer[index] = entry;
      this.count += 1;
    } else {
      // Ring buffer is full: overwrite oldest entry and advance head
      this.buffer[this.head] = entry;
      this.head = (this.head + 1) % this.maxEntries;
    }

    this.emit('log', entry);
    return entry;
  }

  getLogs(limit?: number): ConsoleLog[] {
    if (this.count === 0) {
      return [];
    }

    const total = this.count;
    const take =
      limit !== undefined && Number.isInteger(limit) && limit >= 0
        ? Math.min(limit, total)
        : total;

    const startOffset = total - take;
    const result: ConsoleLog[] = new Array<ConsoleLog>(take);

    for (let i = 0; i < take; i += 1) {
      const idx = (this.head + startOffset + i) % this.maxEntries;
      const item = this.buffer[idx];
      if (item !== undefined) {
        result[i] = item;
      }
    }

    return result;
  }

  clear(): void {
    this.buffer = new Array<ConsoleLog | undefined>(this.maxEntries);
    this.head = 0;
    this.count = 0;
    this.emit('clear');
  }

  override on<K extends keyof LiveLogStoreEvents>(
    eventName: K,
    listener: LiveLogStoreEvents[K],
  ): this {
    return super.on(eventName, listener);
  }

  override off<K extends keyof LiveLogStoreEvents>(
    eventName: K,
    listener: LiveLogStoreEvents[K],
  ): this {
    return super.off(eventName, listener);
  }

  override once<K extends keyof LiveLogStoreEvents>(
    eventName: K,
    listener: LiveLogStoreEvents[K],
  ): this {
    return super.once(eventName, listener);
  }
}
