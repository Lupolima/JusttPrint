import { beforeAll, describe, expect, it, vi } from 'vitest';

// The worker page's bulk job (worker.ts): its reports carry the server's job id, and a job sent
// while one runs starts when that one ends instead of being dropped (the server waits for it).

const handlers: Record<string, (...args: any[]) => void> = {};
const calls: { name: string; args: any[] }[] = [];
let release: (() => void) | null = null;

vi.hoisted(() => {
  (globalThis as any).window = { location: { search: '?pv-thumbnail-worker=1' } };
});
vi.mock('./jobs', () => ({ handlePageEvent: (channel: string, handler: (...args: any[]) => void) => (handlers[channel] = handler) }));
vi.mock('./formats', () => ({ isFailurePlaceholder: () => false }));
vi.mock('./pipeline', () => ({
  // The first model waits until the test lets it go, so a second job arrives while the first runs.
  makeThumbnail: () =>
    release ? Promise.resolve({ image: null, stored: true }) : new Promise((resolve) => (release = () => resolve({ image: null, stored: true })))
}));
vi.mock('../api', () => ({
  settings: { get: () => Promise.resolve(null) },
  callAction: (name: string, ...args: any[]) => {
    calls.push({ name, args });
    if (name === 'get-models-without-thumbnails') return Promise.resolve([{ filePath: '/lib/a.stl' }]);
    return Promise.resolve(true);
  }
}));

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 1));
};
const ends = () => calls.filter((c) => c.name === 'report-server-thumbnail-complete').map((c) => c.args[0]);

describe('server thumbnail worker page', () => {
  beforeAll(async () => {
    await import('./worker');
  });

  it('runs a job sent while another runs once that one ends, each reporting its own id', async () => {
    handlers['run-server-thumbnail-job']({ mode: 'missing', jobId: 1 });
    await until(() => !!release);
    handlers['run-server-thumbnail-job']({ mode: 'missing', jobId: 2 });
    release!();
    await until(() => ends().length === 2);
    expect(ends().map((e) => e.jobId)).toEqual([1, 2]);
    const progress = calls.filter((c) => c.name === 'report-server-thumbnail-progress').map((c) => c.args[0].jobId);
    expect(progress.length).toBeGreaterThan(0);
    expect(new Set(progress)).toEqual(new Set([1, 2]));
  });
});
