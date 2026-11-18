/**
 * Joins a burst of "something changed" signals into few reloads.
 *
 * `trigger()` runs `load` right away when nothing ran lately, else once as soon as the last run is
 * `minGapMs` old. Never two runs at the same time: a signal that arrives while `load` is running
 * marks the data dirty and runs it once more when it returns. The last signal always gets a run
 * after it, so the page ends on the final state.
 */
export function coalesced(load: () => unknown, minGapMs = 4000): (() => void) & { cancel: () => void } {
  let running = false;
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastEnd = -Infinity;

  const run = () => {
    timer = null;
    running = true;
    dirty = false;
    const done = () => {
      running = false;
      lastEnd = Date.now();
      if (dirty) schedule();
    };
    // A load that throws or rejects still frees the next one.
    try {
      Promise.resolve(load()).then(done, done);
    } catch {
      done();
    }
  };

  const schedule = () => {
    if (running || timer) return;
    timer = setTimeout(run, Math.max(0, lastEnd + minGapMs - Date.now()));
  };

  const trigger = () => {
    dirty = true;
    schedule();
  };
  /** Drop a run that is waiting (the page that wanted it is gone). */
  trigger.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    dirty = false;
  };
  return trigger;
}
