import { describe, expect, it, vi } from 'vitest';

// The tags the chosen models have (for Remove): each model is read without its pictures, which the
// panel never shows (with many models chosen, every background refresh reads them all again).

const records: Record<string, { tags?: unknown[] }> = {
  '/a.stl': { tags: ['vase', { name: 'robot' }] },
  '/b.stl': { tags: [] },
  '/c.stl': { tags: [{ name: 'Alpha' }, 'vase'] }
};
const asked: string[] = [];
const read = (how: string) =>
  vi.fn(async (filePath: string) => {
    asked.push(`${how} ${filePath}`);
    if (filePath === '/gone.stl') throw new Error('not found');
    return records[filePath] ?? null;
  });

vi.mock('../api', () => ({
  callAction: vi.fn(),
  categories: {},
  collections: {},
  libraryValues: {},
  tags: {},
  models: { get: read('with pictures'), withoutPictures: read('without pictures'), pictures: vi.fn() }
}));
vi.mock('../page', () => ({ askText: vi.fn(), exposeGlobal: vi.fn(), onServerEvent: vi.fn(), showMessage: vi.fn() }));

describe('the chosen models’ tags', () => {
  it('reads every chosen model once, without its pictures, and lists their tags', async () => {
    const { loadOnSelected } = await import('./MultiEditPanel');
    const paths = ['/a.stl', '/b.stl', '/gone.stl', '/c.stl', '/none.stl'];
    const result = await loadOnSelected(paths);
    expect(asked).toEqual(paths.map((p) => `without pictures ${p}`));
    expect(result.tags).toEqual(['Alpha', 'robot', 'vase']);
  });
});
