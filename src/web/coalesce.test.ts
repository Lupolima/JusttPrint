import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coalesced } from './coalesce';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** A load that stays "in flight" until the test lets it return. */
function slowLoad() {
  const calls: Array<() => void> = [];
  const load = vi.fn(() => new Promise<void>((resolve) => calls.push(resolve)));
  return { load, finish: () => calls.shift()?.() };
}

describe('coalesced', () => {
  it('turns 20 signals in a burst into one request, and a later signal into one more', async () => {
    const load = vi.fn(async () => {});
    const trigger = coalesced(load, 4000);
    for (let i = 0; i < 20; i++) trigger();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(1);
    // Signals during the quiet gap wait for its end: at most 2 requests for the whole burst.
    for (let i = 0; i < 20; i++) trigger();
    await vi.advanceTimersByTimeAsync(3999);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never runs two at once: a signal during a request gives exactly one more after it returns', async () => {
    const { load, finish } = slowLoad();
    const trigger = coalesced(load, 1000);
    trigger();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) trigger();
    await vi.advanceTimersByTimeAsync(30000);
    expect(load).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(1000);
    expect(load).toHaveBeenCalledTimes(2);
    // The second one has no signal behind it: nothing else runs once it returns.
    finish();
    await vi.advanceTimersByTimeAsync(30000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('always ends with a request after the last signal', async () => {
    const seen: number[] = [];
    let state = 0;
    // The loop leaves `state` at 11 after the last signal (10), so the value to find is 11.
    const trigger = coalesced(async () => void seen.push(state), 3000);
    for (state = 1; state <= 10; state++) {
      trigger();
      await vi.advanceTimersByTimeAsync(700);
    }
    await vi.advanceTimersByTimeAsync(10000);
    expect(seen[seen.length - 1]).toBe(11);
    expect(seen.length).toBeLessThanOrEqual(4);
  });

  it('survives a load that fails', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
    const trigger = coalesced(load, 100);
    trigger();
    await vi.advanceTimersByTimeAsync(0);
    trigger();
    await vi.advanceTimersByTimeAsync(200);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('cancel drops a waiting run', async () => {
    const load = vi.fn(async () => {});
    const trigger = coalesced(load, 1000);
    trigger();
    trigger.cancel();
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).not.toHaveBeenCalled();
  });
});
