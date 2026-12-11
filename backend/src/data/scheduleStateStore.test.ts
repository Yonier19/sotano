import { describe, expect, it, vi } from 'vitest';
import { ScheduleStateStore } from './scheduleStateStore.js';

describe('ScheduleStateStore', () => {
  it('tracks and emits nextRunTimestampByAccountAndCommand updates', () => {
    const store = new ScheduleStateStore();
    const onUpdate = vi.fn();
    const onChange = vi.fn();

    store.on('update', onUpdate);
    store.on('change', onChange);

    const target = 2_000_000_000_000;
    store.setNextRun('acc-1', 'cmd-hunt', target);

    expect(store.getNextRun('acc-1', 'cmd-hunt')).toBe(target);
    expect(store.getRemainingMs('acc-1', 'cmd-hunt', target - 5_000)).toBe(5_000);
    expect(store.nextRunTimestampByAccountAndCommand).toEqual({
      'acc-1': { 'cmd-hunt': target },
    });
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);

    expect(store.clearNextRun('acc-1', 'cmd-hunt')).toBe(true);
    expect(store.getNextRun('acc-1', 'cmd-hunt')).toBeNull();
    expect(store.getSnapshot()).toEqual({});
  });
});
