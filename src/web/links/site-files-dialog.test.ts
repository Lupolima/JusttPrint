import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The download window has no render test here (vitest runs without a browser): the source is read, so the
// "Add Downloaded Files…" button for Creality Cloud cannot be dropped, or shown for the other sites, unnoticed.
const source = readFileSync(new URL('./SiteFilesDownloadDialog.tsx', import.meta.url), 'utf8');

describe('SiteFilesDownloadDialog', () => {
  it("has Add Downloaded Files… for Creality Cloud only, opening MakerWorld's window", () => {
    const button = source.match(/\{details\?\.site === 'creality' && \(([\s\S]*?)\n\s{10}\)\}/);
    expect(button).not.toBeNull();
    expect(button![1]).toContain('Add Downloaded Files…');
    expect(button![1]).toContain('window.openMakerWorldDownload?.(details)');
    expect(source.match(/Add Downloaded Files…/g)).toHaveLength(1);
  });
});
