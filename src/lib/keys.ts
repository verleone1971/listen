// Gestione delle API key: SOLO storage locale del browser.
// - "ricorda" → localStorage (persiste finché non viene rimossa)
// - altrimenti → sessionStorage (sparisce chiudendo la tab)
// Le chiavi non vengono mai inviate a nessun server tranne il provider TTS
// selezionato (chiamata diretta dal browser).

export type KeyId = 'elevenlabs' | 'openrouter';

const STORAGE_KEY = 'ea.keys.v1';

export interface KeyState {
  elevenlabs?: string;
  openrouter?: string;
  remember: boolean;
}

function readFrom(storage: Storage): KeyState | null {
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as KeyState;
    if (parsed && typeof parsed === 'object' && (parsed.elevenlabs || parsed.openrouter || parsed.remember !== undefined)) {
      return parsed;
    }
  } catch { /* ignore */ }
  return null;
}

/** session prima di local: le chiavi di sessione hanno la precedenza. */
export function loadKeyState(): KeyState {
  return readFrom(sessionStorage) ?? readFrom(localStorage) ?? { remember: true };
}

function persist(state: KeyState): void {
  const payload = JSON.stringify(state);
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  try {
    const target = state.remember ? localStorage : sessionStorage;
    target.setItem(STORAGE_KEY, payload);
  } catch { /* ignore */ }
}

export function getKey(id: KeyId): string | undefined {
  const state = loadKeyState();
  return state[id]?.trim() || undefined;
}

export function setKey(id: KeyId, value: string | undefined, remember: boolean): void {
  const state = loadKeyState();
  state.remember = remember;
  const trimmed = value?.trim();
  if (trimmed) state[id] = trimmed;
  else delete state[id];
  persist(state);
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
  return !!(state.elevenlabs || state.openrouter);
}
