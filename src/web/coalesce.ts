/**
 * Joins a burst of "something changed" signals into few reloads.
 *
 * `trigger()` runs `load` right away when nothing ran lately, else once as soon as the last run is
 * `minGapMs` old. Never two runs at the same time: a signal that arrives while `load` is running
 * marks the data dirty and runs it once more when it returns. The last signal always gets a run
 * after it, so the page ends on the final state.
 *
 * The gap is also at least as long as the last run took (a slow server gets breathing room in
 * proportion), and in a hidden tab the run waits until the tab is shown again: what it would load
 * then is the same, and a tab nobody looks at asks the server for nothing.
 */
export function coalesced(load: () => unknown, minGapMs = 4000): (() => void) & { cancel: () => void } {
  let running = false;
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastEnd = -Infinity;
  let lastTook = 0;
  let waitingToBeShown = false;

  const hidden = () => typeof document !== 'undefined' && document.hidden;
  const onVisible = () => {
    if (hidden()) return;
    document.removeEventListener('visibilitychange', onVisible);
    waitingToBeShown = false;
    schedule();
  };

  const run = () => {
    timer = null;
    if (hidden()) {
      if (!waitingToBeShown) document.addEventListener('visibilitychange', onVisible);
      waitingToBeShown = true;
      return;
    }
    running = true;
    dirty = false;
    const started = Date.now();
    const done = () => {
      running = false;
      lastEnd = Date.now();
      lastTook = lastEnd - started;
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
    if (running || timer || waitingToBeShown) return;
    // Wait as long as the last load took (a slow server gets breathing room), but never more
    // than 30 s, so one stalled load cannot keep the page out of date for as long.
    const gap = Math.max(minGapMs, Math.min(lastTook, 30000));
    timer = setTimeout(run, Math.max(0, lastEnd + gap - Date.now()));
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
    if (waitingToBeShown) document.removeEventListener('visibilitychange', onVisible);
    waitingToBeShown = false;
  };
  return trigger;
}
