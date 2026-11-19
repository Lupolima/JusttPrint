import { afterEach, describe, expect, it, vi } from 'vitest';
import { imagesIn, isFailurePlaceholder, isRealImage } from './formats';
import { isStoredPicture } from './pictures';
import { parseThumbnails } from '../grid/ModelCard';

// Model pictures kept as files on the server come as their address (src/server/picture-urls.js).
const NAME = `${'ab'.repeat(32)}.webp`;
const ADDRESS = `/api/model-photo/${NAME}`;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

describe('a picture kept as a file is a stored picture like a data URL', () => {
  it('knows the addresses the server makes, and nothing else', () => {
    expect(isStoredPicture(ADDRESS)).toBe(true);
    expect(isStoredPicture(PNG)).toBe(true);
    for (const other of [
      '3d.png',
      '',
      null,
      `/api/model-photo/../${NAME}`,
      `/api/model-photo/${NAME.toUpperCase()}`,
      `https://x${ADDRESS}`,
      `${ADDRESS}?x`,
      '/api/model-photo/abc.png'
    ])
      expect(isStoredPicture(other)).toBe(false);
  });

  it('counts as a real image in the grid, the carousel and the details', () => {
    expect(isRealImage(ADDRESS)).toBe(true);
    expect(isFailurePlaceholder(ADDRESS)).toBe(false);
    // (A data URL is checked against the failure art, which needs a browser: addresses only here.)
    expect(imagesIn(`${ADDRESS}::3d.png::${ADDRESS.replace('ab', 'cd')}`)).toEqual([ADDRESS, ADDRESS.replace('ab', 'cd')]);
    expect(parseThumbnails(`${ADDRESS}::${PNG}::${ADDRESS.replace('ab', 'cd')}`)).toEqual([ADDRESS, PNG, ADDRESS.replace('ab', 'cd')]);
  });
});

describe('the page asks for addresses (src/server/api.js)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends X-JusttPrint-Pictures: url with its calls, alone and in a batch', async () => {
    vi.resetModules();
    vi.stubGlobal('window', { addEventListener: () => {}, dispatchEvent: () => {}, location: { href: '', pathname: '/', search: '' } });
    const sent: { url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string>; body: string }) => {
      sent.push({ url, headers: init.headers });
      if (url === '/api/batch') {
        const calls = JSON.parse(init.body).calls as unknown[];
        return new Response(`${calls.map((_, i) => JSON.stringify({ i, result: null })).join('\n')}\n`, { status: 200 });
      }
      return new Response(JSON.stringify({ result: null }), { status: 200 });
    });
    const { callAction } = await import('../api');
    await callAction('get-model', '/a.stl');
    await Promise.all([callAction('get-model', '/b.stl'), callAction('get-all-thumbnails', '/b.stl')]);
    expect(sent.map((s) => s.url)).toEqual(['/api/actions/get-model', '/api/batch']);
    for (const request of sent) expect(request.headers['X-JusttPrint-Pictures']).toBe('url');
  });
});
