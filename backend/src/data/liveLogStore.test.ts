import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_MAX_LOGS, LiveLogStore } from './liveLogStore.js';
import type { ConsoleLog } from './models.js';

describe('LiveLogStore', () => {
  it('defaults to a 400-entry ring buffer and appends logs in chronological order', () => {
    const store = new LiveLogStore();
    expect(store.maxEntries).toBe(400);
    expect(DEFAULT_MAX_LOGS).toBe(400);
    expect(store.size).toBe(0);
    expect(store.getLogs()).toEqual([]);

    const first = store.append({
      level: 'info',
      source: 'runner',
      accountId: 'acc-1',
      message: 'First message',
    });
    const second = store.append({
      level: 'success',
      source: 'runner',
      accountId: 'acc-1',
      commandId: 'cmd-hunt',
      message: 'Second message',
    });

    expect(store.size).toBe(2);
    const logs = store.getLogs();
    expect(logs).toHaveLength(2);
    expect(logs[0]).toEqual(first);
    expect(logs[1]).toEqual(second);
    expect(first.id).toBeTruthy();
    expect(typeof first.timestamp).toBe('number');
  });

  it('caps stored entries at 400 and drops the oldest entries first', () => {
    const store = new LiveLogStore();

    for (let i = 1; i <= 550; i += 1) {
      store.append({
        id: `log-${i}`,
        timestamp: 1_700_000_000_000 + i,
        level: 'info',
        source: 'scheduler',
        message: `Entry #${i}`,
      });
    }

    expect(store.size).toBe(400);
    const logs = store.getLogs();
    expect(logs).toHaveLength(400);
    expect(logs[0]?.id).toBe('log-151');
    expect(logs[0]?.message).toBe('Entry #151');
    expect(logs[399]?.id).toBe('log-550');
    expect(logs[399]?.message).toBe('Entry #550');

    // Verify strict chronological order across the wrap-around boundary
    for (let i = 1; i < logs.length; i += 1) {
      expect(logs[i]!.timestamp).toBeGreaterThan(logs[i - 1]!.timestamp);
    }

    // Verify optional limit returns the latest N entries in chronological order
    const lastFive = store.getLogs(5);
    expect(lastFive.map((l) => l.id)).toEqual([
      'log-546',
      'log-547',
      'log-548',
      'log-549',
      'log-550',
    ]);
  });

  it('emits "log" and "clear" events and resets cleanly on clear()', () => {
    const store = new LiveLogStore();
    const received: ConsoleLog[] = [];
    const onClear = vi.fn();

    store.on('log', (entry) => received.push(entry));
    store.on('clear', onClear);

    store.append({ level: 'warn', source: 'captcha', message: 'Paused by captcha' });
    store.append({ level: 'error', source: 'network', message: 'Transient error' });

    expect(received).toHaveLength(2);
    expect(store.size).toBe(2);

    store.clear();

    expect(onClear).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
    expect(store.getLogs()).toEqual([]);

    // Appending after clear continues functioning properly
    const afterClear = store.append({
      level: 'info',
      source: 'system',
      message: 'Recovered',
    });
    expect(store.size).toBe(1);
    expect(store.getLogs()).toEqual([afterClear]);
    expect(received).toHaveLength(3);
  });

  it('rejects non-positive maxEntries values', () => {
    expect(() => new LiveLogStore(0)).toThrow();
    expect(() => new LiveLogStore(-10)).toThrow();
  });
});
