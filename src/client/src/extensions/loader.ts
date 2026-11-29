import { useEffect, useState } from 'react';
import { listExtensions, type ExtensionInfo } from './api';
import { EXTENSION_CLIENT_API_VERSION, type ClientExtension, type ClientExtensionModule } from './host';

export interface LoadedClientExtension {
  info: ExtensionInfo;
  exports: ClientExtension;
}

export interface ClientExtensionState {
  extensions: LoadedClientExtension[];
  /** Extensions whose client bundle failed to load, with the reason. */
  failed: Array<{ id: string; error: string }>;
}

// Loaded once per page: server-side extensions only change on restart, so the
// client set is fixed for the page's lifetime. A failed list fetch (e.g. 401
// before login) is not cached, so the next caller retries.
let cached: Promise<ClientExtensionState> | null = null;

/** Import function, swappable in tests (vitest can't import server URLs). */
export let importModule = (url: string): Promise<unknown> => import(/* @vite-ignore */ url);
export function setImportModuleForTests(fn: (url: string) => Promise<unknown>): void {
  importModule = fn;
  cached = null;
}

async function load(): Promise<ClientExtensionState> {
  const infos = await listExtensions();
  const state: ClientExtensionState = { extensions: [], failed: [] };
  for (const info of infos) {
    if (!info.loaded || info.removed || !info.hasClient || !info.client) continue;
    try {
      const mod = (await importModule(`/api/extensions/${info.id}/files/${info.client}`)) as Partial<ClientExtensionModule> & { default?: Partial<ClientExtensionModule> };
      const activate = mod.activate ?? mod.default?.activate;
      if (typeof activate !== 'function') throw new Error(`${info.client} does not export activate()`);
      state.extensions.push({ info, exports: (await activate({ apiVersion: EXTENSION_CLIENT_API_VERSION })) ?? {} });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.error(`[ext:${info.id}] client failed to load:`, err);
      state.failed.push({ id: info.id, error });
    }
  }
  return state;
}

export function loadClientExtensions(): Promise<ClientExtensionState> {
  if (!cached) {
    cached = load();
    cached.catch(() => { cached = null; });
  }
  return cached;
}

export function useClientExtensions(): ClientExtensionState | null {
  const [state, setState] = useState<ClientExtensionState | null>(null);
  useEffect(() => {
    let alive = true;
    loadClientExtensions().then((s) => { if (alive) setState(s); }).catch(() => { if (alive) setState({ extensions: [], failed: [] }); });
    return () => { alive = false; };
  }, []);
  return state;
}

/**
 * The extension that provides the session Diff panel (e.g. SnapDiff).
 * `undefined` while the extension list is still loading; `null` when none is installed.
 */
export function useDiffPanelExtension(): LoadedClientExtension | null | undefined {
  const state = useClientExtensions();
  if (!state) return undefined;
  return state.extensions.find((e) => e.info.contributes?.sessionPanel?.replacesBuiltin === 'diff' && e.exports.sessionPanel) ?? null;
}
