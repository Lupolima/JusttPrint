import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const makeThumbnail = vi.fn(async () => ({ image: null, stored: false }));
vi.mock('../api', () => ({ callAction: vi.fn(async () => null), settings: { get: vi.fn(async () => null) } }));
vi.mock('../library/models', () => ({ refreshGrid: vi.fn() }));
vi.mock('./pipeline', () => ({ makeThumbnail, renderSettings: {} }));

const refresh = vi.fn();
const slot = { isConnected: true } as HTMLElement;
const model = () => ({ filePath: '/lib/cube.stl' }) as never;
let cards: typeof import('./cards');

beforeEach(async () => {
  vi.useFakeTimers();
  (globalThis as unknown as { window: unknown }).window = { libraryGrid: { refresh } };
  vi.resetModules();
  cards = await import('./cards');
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('card renders while the grid is about to reload', () => {
  it('a card asks for nothing meanwhile, and the grid is drawn again once after it', async () => {
    cards.setReloadPending(true);
    cards.queueCardThumbnail(model(), slot, 0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(makeThumbnail).not.toHaveBeenCalled();
    expect(cards.thumbnailQueue.size).toBe(0);
    expect(refresh).not.toHaveBeenCalled();
    cards.setReloadPending(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh).toHaveBeenCalledTimes(1);
    cards.queueCardThumbnail(model(), slot, 0);
    expect(makeThumbnail).toHaveBeenCalledTimes(1);
  });

  it('no extra redraw when no card wanted a render (or it has its image)', async () => {
    cards.setReloadPending(true);
    cards.queueCardThumbnail({ filePath: '/lib/cube.stl', hasThumbnail: true } as never, slot, 0);
    cards.setReloadPending(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("the end of a reload does not end the pause of the server's bulk job, nor the other way round", () => {
    cards.setBulkJobActive(true);
    cards.setReloadPending(true);
    cards.setReloadPending(false);
    expect(cards.thumbnailQueue.paused).toBe(true);
    cards.setReloadPending(true);
    cards.setBulkJobActive(false);
    expect(cards.thumbnailQueue.paused).toBe(true);
    cards.setReloadPending(false);
    expect(cards.thumbnailQueue.paused).toBe(false);
  });

  it('a group card without any image asks again after the reload, unless it left the page', async () => {
    const { groupImagesVersion, loadGroupImages } = await import('../library/groups');
    const record = { groupKey: 'zip', children: [{ filePath: '/lib/kit.zip::cube.stl' }] } as never;
    cards.setReloadPending(true);
    const stop = loadGroupImages(record, () => {});
    await vi.advanceTimersByTimeAsync(100);
    expect(makeThumbnail).not.toHaveBeenCalled();
    const before = groupImagesVersion();
    cards.setReloadPending(false);
    // Group cards load their images again when the version goes up.
    expect(groupImagesVersion()).toBe(before + 1);
    loadGroupImages(record, () => {});
    await vi.advanceTimersByTimeAsync(100);
    expect(makeThumbnail).toHaveBeenCalledTimes(1);

    cards.setReloadPending(true);
    const left = loadGroupImages(record, () => {});
    await vi.advanceTimersByTimeAsync(100);
    left();
    stop();
    cards.setReloadPending(false);
    expect(groupImagesVersion()).toBe(before + 1);
  });
});
