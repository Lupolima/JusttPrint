import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const handlers: Record<string, (...args: unknown[]) => void> = {};
const runSearch = vi.fn(async () => {});
let gridLoaded: Promise<void> = Promise.resolve();

vi.mock('../page', () => ({
  onServerEvent: (channel: string, handler: (...args: unknown[]) => void) => {
    handlers[channel] = handler;
    return () => {};
  },
  showMessage: vi.fn()
}));
vi.mock('../filters/search', () => ({ runSearch, searchSettled: () => gridLoaded }));
vi.mock('../filters/store', () => ({ filterActions: {} }));
vi.mock('../api', () => ({ callAction: vi.fn(), settings: {} }));
vi.mock('../components/FolderPicker', () => ({ pickFolder: vi.fn() }));
vi.mock('../thumbnails/cache', () => ({ invalidateThumbnail: vi.fn() }));
let pending = false;
vi.mock('../thumbnails/cards', () => ({ setReloadPending: (value: boolean) => void (pending = value) }));
vi.mock('../thumbnails/jobs', () => ({ startThumbnailJob: vi.fn() }));
vi.mock('./stlHome', () => ({ stlHomeDirectories: vi.fn() }));
vi.mock('../shell/routes', () => ({ navigate: vi.fn() }));

const options = vi.fn();
const tree = vi.fn(async () => {});

beforeEach(async () => {
  vi.useFakeTimers();
  (globalThis as unknown as { window: unknown }).window = {
    libraryFilters: { reloadOptions: options },
    folderTree: { refresh: tree }
  };
  vi.resetModules();
  pending = false;
  await import('./scan');
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('the library views after server events', () => {
  it('a burst of 20 events asks for the options, tree and grid at most twice', async () => {
    for (let i = 0; i < 10; i++) {
      handlers['refresh-grid']();
      handlers['filament-check-changed']();
    }
    await vi.advanceTimersByTimeAsync(60000);
    expect(tree.mock.calls.length).toBeLessThanOrEqual(2);
    expect(runSearch.mock.calls.length).toBeLessThanOrEqual(2);
    expect(options.mock.calls.length).toBeLessThanOrEqual(2);
    expect(runSearch).toHaveBeenCalledWith({ force: true, preserveScroll: true });
  });

  it('an event while the grid is loading asks again once, after it returns, and the page ends current', async () => {
    let finish = () => {};
    runSearch.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    handlers['refresh-grid']();
    await vi.advanceTimersByTimeAsync(0);
    expect(runSearch).toHaveBeenCalledTimes(1);
    handlers['refresh-grid']();
    handlers['refresh-grid']();
    await vi.advanceTimersByTimeAsync(30000);
    expect(runSearch).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(30000);
    expect(runSearch).toHaveBeenCalledTimes(2);
  });

  it('the next reload waits until the grid has loaded all its pages, so a slow load is never started over', async () => {
    let loaded = () => {};
    gridLoaded = new Promise<void>((resolve) => (loaded = resolve));
    handlers['refresh-grid']();
    await vi.advanceTimersByTimeAsync(0);
    expect(runSearch).toHaveBeenCalledTimes(1);
    // runSearch answered after the first page; the rest is still loading when more events come.
    for (let i = 0; i < 10; i++) {
      handlers['refresh-grid']();
      await vi.advanceTimersByTimeAsync(3000);
    }
    expect(runSearch).toHaveBeenCalledTimes(1);
    gridLoaded = Promise.resolve();
    loaded();
    await vi.advanceTimersByTimeAsync(40000);
    expect(runSearch).toHaveBeenCalledTimes(2);
  });

  it('the next reload also waits for the folder tree', async () => {
    let treeDone = () => {};
    tree.mockImplementationOnce(() => new Promise<void>((resolve) => (treeDone = resolve)));
    handlers['refresh-grid']();
    await vi.advanceTimersByTimeAsync(0);
    handlers['refresh-grid']();
    await vi.advanceTimersByTimeAsync(30000);
    expect(tree).toHaveBeenCalledTimes(1);
    treeDone();
    await vi.advanceTimersByTimeAsync(40000);
    expect(tree).toHaveBeenCalledTimes(2);
  });

  it('cards render nothing between an event and the end of its reload', async () => {
    handlers['refresh-grid']();
    expect(pending).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(pending).toBe(false);
    // Within the quiet gap the grid is out of date for up to 4 s.
    handlers['refresh-grid']();
    await vi.advanceTimersByTimeAsync(3900);
    expect(runSearch).toHaveBeenCalledTimes(1);
    expect(pending).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(runSearch).toHaveBeenCalledTimes(2);
    expect(pending).toBe(false);
  });

  it('a filament change does not hold the cards', () => {
    handlers['filament-check-changed']();
    expect(pending).toBe(false);
  });

  it('a reload that fails lets the cards render again', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    runSearch.mockRejectedValueOnce(new Error('boom'));
    handlers['refresh-grid']();
    await vi.advanceTimersByTimeAsync(0);
    expect(pending).toBe(false);
    quiet.mockRestore();
  });

  it('an event during a reload holds the cards for one more reload, not for as long as events keep coming', async () => {
    const finish: (() => void)[] = [];
    const slow = () => new Promise<void>((resolve) => finish.push(resolve));
    runSearch.mockImplementationOnce(slow).mockImplementationOnce(slow);
    handlers['refresh-grid']();
    await vi.advanceTimersByTimeAsync(0);
    handlers['refresh-grid']();
    finish.shift()!();
    await vi.advanceTimersByTimeAsync(100);
    expect(pending).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(runSearch).toHaveBeenCalledTimes(2);
    handlers['refresh-grid']();
    finish.shift()!();
    await vi.advanceTimersByTimeAsync(100);
    expect(pending).toBe(false);
  });
});
