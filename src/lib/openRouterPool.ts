// Pool di chiavi OpenRouter: fino a 50 richieste per chiave al giorno
// (reset a mezzanotte UTC), poi switch alla chiave successiva.
// In caso di errore su una chiave si passa immediatamente alla successiva,
// senza ritentare la stessa chiave per il resto della corsa del job.

import * as keyStore from './keys';
import { synthesize, type SynthesizeParams } from './providers';
import { getOpenRouterUsage, saveOpenRouterUsage, utcDay } from './storage';
import { InterruptedError } from './errors';

export const OPENROUTER_DAILY_LIMIT = 50;

/** Impronta stabile della chiave: permette di contare le richieste senza salvare la chiave in chiaro in IndexedDB. */
export function keyFingerprint(key: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(16)}-${key.length}`;
}

export interface OpenRouterKeyStatus {
  key: string;
  fingerprint: string;
  used: number;
  limit: number;
  remaining: number;
}

export class OpenRouterQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpenRouterQuotaError';
  }
}

// Serializza letture/scritture del contatore per evitare perdite di aggiornamenti
// se un'anteprima e un job girano contemporaneamente.
let usageQueue: Promise<unknown> = Promise.resolve();
function withUsageLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = usageQueue.then(fn, fn);
  usageQueue = next.catch(() => { /* ignore */ });
  return next;
}

/** Stato giornaliero di tutte le chiavi OpenRouter configurate. */
export async function getOpenRouterKeyStatuses(): Promise<OpenRouterKeyStatus[]> {
  return withUsageLock(async () => {
    const keys = keyStore.getKeys('openrouter');
    const usage = await getOpenRouterUsage();
    const counts = usage.day === utcDay() ? usage.counts : {};
    return keys.map((key) => {
      const fingerprint = keyFingerprint(key);
      const used = counts[fingerprint] ?? 0;
      return {
        key,
        fingerprint,
        used,
        limit: OPENROUTER_DAILY_LIMIT,
        remaining: Math.max(0, OPENROUTER_DAILY_LIMIT - used),
      };
    });
  });
}

/** Incrementa di 1 il contatore giornaliero della chiave e restituisce il nuovo totale. */
export async function recordOpenRouterRequest(fingerprint: string): Promise<number> {
  return withUsageLock(async () => {
    const usage = await getOpenRouterUsage();
    const day = utcDay();
    const counts = usage.day === day ? { ...usage.counts } : {};
    counts[fingerprint] = (counts[fingerprint] ?? 0) + 1;
    await saveOpenRouterUsage({ day, counts });
    return counts[fingerprint];
  });
}

export type OpenRouterSynthesizeParams = Omit<SynthesizeParams, 'provider' | 'apiKey'>;

/**
 * Sintetizza provando le chiavi OpenRouter in ordine:
 * - salta quelle che hanno già esaurito le 50 richieste giornaliere;
 * - conta ogni richiesta inviata (anche se fallisce) per non superare il limite;
 * - in caso di errore segna la chiave in `failedKeys` e passa alla successiva;
 * - se non resta nessuna chiave utilizzabile, lancia OpenRouterQuotaError.
 */
export async function synthesizeOpenRouter(
  params: OpenRouterSynthesizeParams,
  failedKeys: Set<string>,
  shouldStop: () => boolean,
): Promise<Blob> {
  if (shouldStop()) throw new InterruptedError();

  const statuses = await getOpenRouterKeyStatuses();
  const candidates = statuses.filter((s) => s.remaining > 0 && !failedKeys.has(s.fingerprint));

  if (candidates.length === 0) {
    const withBudget = statuses.filter((s) => s.remaining > 0);
    if (withBudget.length === 0) {
      throw new OpenRouterQuotaError(
        `Tutte le chiavi OpenRouter hanno raggiunto il limite di ${OPENROUTER_DAILY_LIMIT} richieste giornaliere (reset a mezzanotte UTC). Aggiungi un'altra chiave o riprendi il job domani.`,
      );
    }
    throw new OpenRouterQuotaError(
      'Tutte le chiavi OpenRouter disponibili hanno restituito un errore. Controlla le chiavi inserite o riprendi il job più tardi.',
    );
  }

  const errors: string[] = [];
  for (const candidate of candidates) {
    if (shouldStop()) throw new InterruptedError();
    await recordOpenRouterRequest(candidate.fingerprint);
    try {
      return await synthesize({
        ...params,
        provider: 'openrouter',
        apiKey: candidate.key,
      });
    } catch (err) {
      failedKeys.add(candidate.fingerprint);
      errors.push(`${keyStore.maskKey(candidate.key)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new OpenRouterQuotaError(`Tutte le chiavi OpenRouter hanno fallito. ${errors.join(' | ')}`);
}
