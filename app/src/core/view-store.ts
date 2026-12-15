import type { LayerId } from '../../../shared/layers';
import { parseSelection, selectionParams, validLayer, type PublicSelection } from '../../../worker/public-selection';
import type { ViewState } from './contracts';
import { mapLegacyFragment } from './legacy-fragment';

export interface ViewStoreDeps {
  initialLayer?: LayerId;
  hash?: string;
  history?: Pick<History, 'pushState' | 'replaceState'>;
  location?: Pick<Location, 'pathname' | 'search' | 'hash'>;
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
}

export interface ViewStore {
  snapshot(): ViewState;
  subscribe(listener: (state: ViewState) => void): () => void;
  navigate(layer: LayerId, selection?: PublicSelection | null, replace?: boolean): void;
  /** Apply a navigation frame without owning or writing browser history. */
  setView(layer: LayerId, selection: PublicSelection | null, remember?: boolean): void;
  setFilter(key: string, value: string): void;
  restore(hash: string): void;
}

export function readViewFragment(hash: string, fallback: LayerId) {
  const params = new URLSearchParams(mapLegacyFragment(hash).replace(/^#/, ''));
  const candidate = params.get('layer');
  const selection: Record<string, string> = {};
  for (const key of ['kind', 'id', 'module']) { const value = params.get(key); if (value) selection[key] = value; }
  const hasLayer = validLayer(candidate);
  return { layer: hasLayer ? candidate : fallback, selection: parseSelection(selection), directory: params.get('jos') === '1', hasLayer };
}

export function writeViewFragment(layer: LayerId, selection: PublicSelection | null, directory = false, base = ''): string {
  const params = new URLSearchParams(base.replace(/^#/, ''));
  params.set('layer', layer);
  for (const key of ['kind', 'id', 'module', 'jos']) params.delete(key);
  for (const [key, value] of Object.entries(selectionParams(selection) ?? {})) params.set(key, value);
  if (directory) params.set('jos', '1');
  return `#${params}`;
}

export function createViewStore(deps: ViewStoreDeps = {}): ViewStore {
  const perLayer: Partial<Record<LayerId, Record<string, string>>> = {};
  // Private tab state only. It never becomes a URL or a presentation message.
  try {
    const stored: unknown = JSON.parse(deps.storage?.getItem('vidikovac.view-filters') ?? '{}');
    if (stored && typeof stored === 'object') for (const [layer, values] of Object.entries(stored)) {
      if (!validLayer(layer) || !values || typeof values !== 'object') continue;
      perLayer[layer] = Object.fromEntries(Object.entries(values).filter((entry): entry is [string,string] => /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(entry[0]) && typeof entry[1] === 'string' && entry[1].length <= 200));
    }
  } catch { /* storage is optional */ }
  let state: ViewState = { layer: deps.initialLayer ?? 'grad-sada', selection: null, filters: {} };
  const listeners = new Set<(state: ViewState) => void>();
  const emit = () => { for (const listener of listeners) listener(state); };
  function restore(hash: string): void {
    const { layer, selection } = readViewFragment(hash, state.layer);
    setView(layer, selection);
  }
  function assignView(layer: LayerId, selection: PublicSelection | null, remember: boolean): void {
    state = { layer, selection, filters: perLayer[layer] ?? {} };
    if (remember) {
      try { deps.storage?.setItem('vidikovac.layer', layer); } catch { /* storage optional */ }
    }
  }
  function setView(layer: LayerId, selection: PublicSelection | null, remember = false): void {
    if (!validLayer(layer)) return;
    assignView(layer, selection, remember);
    emit();
  }
  function write(replace: boolean): void {
    const location = deps.location;
    if (!location || !deps.history) return;
    const url = `${location.pathname}${location.search}${writeViewFragment(state.layer, state.selection, false, location.hash)}`;
    deps.history[replace ? 'replaceState' : 'pushState'](null, '', url);
  }
  restore(deps.hash ?? deps.location?.hash ?? '');
  return {
    snapshot: () => state,
    subscribe(listener) { listeners.add(listener); listener(state); return () => { listeners.delete(listener); }; },
    navigate(layer, selection = null, replace = false) {
      if (!validLayer(layer)) return;
      assignView(layer, selection, true);
      write(replace);
      emit();
    },
    setView,
    setFilter(key, value) {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(key)) return;
      const filters = { ...state.filters, [key]: value.slice(0, 200) };
      perLayer[state.layer] = filters;
      try { deps.storage?.setItem('vidikovac.view-filters', JSON.stringify(perLayer)); } catch { /* tab still works */ }
      state = { ...state, filters };
      // Search text stays in browser memory, not URLs or the shared screen.
      emit();
    },
    restore,
  };
}
