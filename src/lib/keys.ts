// Gestione delle API key: SOLO storage locale del browser.
// - "ricorda" → localStorage (persiste finché non viene rimossa)
// - altrimenti → sessionStorage (sparisce chiudendo la tab)
// Le chiavi non vengono mai inviate a nessun server tranne il provider TTS
// selezionato (chiamata diretta dal browser).
// OpenRouter supporta più chiavi per ruotare il limite giornaliero di richieste.

export type KeyId = 'elevenlabs' | 'openrouter';

const STORAGE_KEY = 'ea.keys.v1';

export interface KeyState {
  elevenlabs?: string;
  openrouterKeys?: string[];
  remember: boolean;
  /** @deprecated chiave singola legacy: migrata in openrouterKeys al caricamento */
  openrouter?: string;
}

function normalize(raw: KeyState | null): KeyState | null {
  if (!raw || typeof raw !== 'object') return null;
  const list = Array.isArray(raw.openrouterKeys) ? raw.openrouterKeys : [];
  if (typeof raw.openrouter === 'string' && raw.openrouter.trim()) {
    list.unshift(raw.openrouter);
  }
  const openrouterKeys = [...new Set(list.map((k) => (typeof k === 'string' ? k.trim() : '')).filter(Boolean))];
  return {
    elevenlabs: typeof raw.elevenlabs === 'string' ? raw.elevenlabs.trim() || undefined : undefined,
    openrouterKeys,
    remember: raw.remember !== false,
  };
}

function readFrom(storage: Storage): KeyState | null {
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as KeyState;
    if (parsed && typeof parsed === 'object' && (
      parsed.elevenlabs || parsed.openrouter || parsed.openrouterKeys || parsed.remember !== undefined
    )) {
      return normalize(parsed);
    }
  } catch { /* ignore */ }
  return null;
}

/** session prima di local: le chiavi di sessione hanno la precedenza. */
export function loadKeyState(): KeyState {
  return readFrom(sessionStorage) ?? readFrom(localStorage) ?? { remember: true, openrouterKeys: [] };
}

function persist(state: KeyState): void {
  const clean = normalize(state) ?? { remember: true, openrouterKeys: [] };
  const payload = JSON.stringify({
    elevenlabs: clean.elevenlabs,
    openrouterKeys: clean.openrouterKeys,
    remember: clean.remember,
  });
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  try {
    const target = clean.remember ? localStorage : sessionStorage;
    target.setItem(STORAGE_KEY, payload);
  } catch { /* ignore */ }
}

export function getKey(id: KeyId): string | undefined {
  return getKeys(id)[0];
}

/** Tutte le chiavi disponibili per il provider, nell'ordine in cui sono state aggiunte. */
export function getKeys(id: KeyId): string[] {
  const state = loadKeyState();
  return id === 'elevenlabs'
    ? (state.elevenlabs ? [state.elevenlabs] : [])
    : (state.openrouterKeys || []);
}

/** Imposta la chiave ElevenLabs (per OpenRouter usare addOpenRouterKey / removeOpenRouterKey). */
export function setKey(id: 'elevenlabs', value: string | undefined, remember: boolean): void {
  const state = loadKeyState();
  state.remember = remember;
  state.elevenlabs = value?.trim() || undefined;
  persist(state);
}

/** Aggiunge una chiave OpenRouter (ignora duplicati e stringhe vuote). */
export function addOpenRouterKey(value: string, remember?: boolean): string[] {
  const state = loadKeyState();
  if (remember !== undefined) state.remember = remember;
  const trimmed = value.trim();
  const list = state.openrouterKeys || [];
  if (trimmed && !list.includes(trimmed)) list.push(trimmed);
  state.openrouterKeys = list;
  persist(state);
  return list;
}

/** Rimuove una chiave OpenRouter esatta. */
export function removeOpenRouterKey(value: string): string[] {
  const state = loadKeyState();
  state.openrouterKeys = (state.openrouterKeys || []).filter((k) => k !== value);
  persist(state);
  return state.openrouterKeys;
}

export function setRemember(remember: boolean): void {
  const state = loadKeyState();
  state.remember = remember;
  persist(state);
}

export function maskKey(key: string | undefined): string | undefined {
  if (!key) return undefined;
  if (key.length <= 6) return '••••';
  return `••••${key.slice(-4)}`;
}

/** Nessuna chiave né in localStorage né in sessionStorage. */
export function hasAnyKey(): boolean {
  const state = loadKeyState();
  return !!(state.elevenlabs || (state.openrouterKeys?.length ?? 0) > 0);
}
