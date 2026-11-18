/**
 * Data that follows the library (shell figures, the dashboard).
 */
import { useEffect, useState } from 'react';
import { LIBRARY_CHANGED } from '../api';
import { coalesced } from '../coalesce';
import { onServerEvent } from '../page';

/**
 * Data that follows the library: loaded once, then again (at most once every few seconds, one at a time) after the server
 * announces a change (refresh-grid; models-changed, such as a print logged in another browser or
 * by a printer itself) or this page changes something.
 */
export function useLibraryData<T>(load: () => Promise<T>): T | null {
  const [data, setData] = useState<T | null>(null);
  useEffect(() => {
    let alive = true;
    const fetchNow = () =>
      load().then(
        (value) => {
          if (alive) setData(value);
        },
        () => {}
      );
    const refresh = coalesced(fetchNow, 2000);
    void fetchNow();
    const off = onServerEvent('refresh-grid', refresh);
    const offModels = onServerEvent('models-changed', refresh);
    const offFilament = onServerEvent('filament-check-changed', refresh);
    window.addEventListener(LIBRARY_CHANGED, refresh);
    return () => {
      alive = false;
      refresh.cancel();
      off();
      offModels();
      offFilament();
      window.removeEventListener(LIBRARY_CHANGED, refresh);
    };
  }, [load]);
  return data;
}
