// Persistenza su IndexedDB: stato dei job, audio dei blocchi, MP3 per capitolo,
// campioni vocali. Tutto resta nel browser dell'utente.

import { createStore, get, set, del, keys } from 'idb-keyval';
import type { SynthesisJob } from './types';

export interface StoredBlock {
  id: string;
  index: number;
  text: string;
  charCount: number;
}

export interface StoredChapter {
  chapterId: string;
  index: number;
  title: string;
  blocks: StoredBlock[];
}

export interface StoredJob {
  job: SynthesisJob;
  chapters: StoredChapter[];
}

export interface StoredChapterAudio {
  blob: Blob;
  durationSec: number;
}

export interface StoredVoiceRef {
  blob: Blob;
  mimeType: string;
  name: string;
  transcript?: string;
}

// Un unico store per tutto (job, audio, campioni vocali, M4B): i record si
// distinguono per prefisso della chiave. NOTA: idb-keyval non gestisce
// l'upgrade di database esistenti, quindi NON usare store multipli sullo
// stesso DB (il secondo store non verrebbe mai creato).
const store = createStore('epub-audiobook', 'kv');

// --- Job ---

const jobKey = (jobId: string) => `job:${jobId}`;

export async function saveStoredJob(stored: StoredJob): Promise<void> {
  await set(jobKey(stored.job.id), stored, store);
}

export async function getStoredJob(jobId: string): Promise<StoredJob | null> {
  return (await get(jobKey(jobId), store)) ?? null;
}

export async function listStoredJobs(): Promise<StoredJob[]> {
  const all: StoredJob[] = [];
  const allKeys = await keys(store);
  for (const k of allKeys) {
    if (typeof k !== 'string' || !k.startsWith('job:')) continue;
    const stored = await get(k, store);
    if (stored) all.push(stored as StoredJob);
  }
  all.sort((a, b) => (a.job.createdAt < b.job.createdAt ? 1 : -1));
  return all;
}

export async function deleteStoredJob(jobId: string): Promise<void> {
  await del(jobKey(jobId), store);
  const blobKeys = await keys(store);
  for (const k of blobKeys) {
    if (typeof k !== 'string') continue;
    if (k.startsWith(`chunk:${jobId}:`) || k.startsWith(`chapter:${jobId}:`) || k === `voiceRef:job:${jobId}` || k === `m4b:${jobId}`) {
      await del(k, store);
    }
  }
}

// --- Blocchi audio (chunk MP3 per blocco) ---

const chunkKey = (jobId: string, chapterId: string, blockIndex: number) =>
  `chunk:${jobId}:${chapterId}:${blockIndex}`;

export async function setChunkBlob(jobId: string, chapterId: string, blockIndex: number, blob: Blob): Promise<void> {
  await set(chunkKey(jobId, chapterId, blockIndex), blob, store);
}

export async function getChunkBlob(jobId: string, chapterId: string, blockIndex: number): Promise<Blob | undefined> {
  return await get(chunkKey(jobId, chapterId, blockIndex), store);
}

// --- MP3 per capitolo (concatenato + tag ID3) ---

const chapterKey = (jobId: string, chapterId: string) => `chapter:${jobId}:${chapterId}`;

export async function setChapterAudio(jobId: string, chapterId: string, audio: StoredChapterAudio): Promise<void> {
  await set(chapterKey(jobId, chapterId), audio, store);
}

export async function getChapterAudio(jobId: string, chapterId: string): Promise<StoredChapterAudio | undefined> {
  return await get(chapterKey(jobId, chapterId), store);
}

// --- Campione vocale ---

export async function setCurrentVoiceRef(ref: StoredVoiceRef | undefined): Promise<void> {
  if (!ref) {
    await del('voiceRef:current', store);
    return;
  }
  await set('voiceRef:current', ref, store);
}

export async function getCurrentVoiceRef(): Promise<StoredVoiceRef | undefined> {
  return await get('voiceRef:current', store);
}

export async function copyVoiceRefToJob(jobId: string): Promise<boolean> {
  const ref = await getCurrentVoiceRef();
  if (!ref) return false;
  await set(`voiceRef:job:${jobId}`, ref, store);
  return true;
}

export async function getJobVoiceRef(jobId: string): Promise<StoredVoiceRef | undefined> {
  return await get(`voiceRef:job:${jobId}`, store);
}

// --- M4B generato ---

export async function setJobM4b(jobId: string, blob: Blob): Promise<void> {
  await set(`m4b:${jobId}`, blob, store);
}

export async function getJobM4b(jobId: string): Promise<Blob | undefined> {
  return await get(`m4b:${jobId}`, store);
}

// --- Contatore giornaliero richieste OpenRouter (per impronta di chiave) ---

export interface OpenRouterUsage {
  day: string; // giorno UTC YYYY-MM-DD
  counts: Record<string, number>; // fingerprint chiave -> richieste effettuate oggi
}

const OR_USAGE_KEY = 'orusage:daily';

export function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export async function getOpenRouterUsage(): Promise<OpenRouterUsage> {
  const stored = await get(OR_USAGE_KEY, store) as OpenRouterUsage | undefined;
  return { day: stored?.day || utcDay(), counts: stored?.counts || {} };
}

export async function saveOpenRouterUsage(usage: OpenRouterUsage): Promise<void> {
  await set(OR_USAGE_KEY, usage, store);
}

// --- Spazio usato ---

export async function storageEstimate(): Promise<string> {
  try {
    if (navigator.storage?.estimate) {
      const { usage, quota } = await navigator.storage.estimate();
      if (usage != null) {
        const mb = usage / (1024 * 1024);
        if (quota != null) {
          const gb = quota / (1024 * 1024 * 1024);
          return `${mb.toFixed(0)} MB usati (quota ~${gb.toFixed(1)} GB)`;
        }
        return `${mb.toFixed(0)} MB usati`;
      }
    }
  } catch { /* ignore */ }
  return 'n/d';
}
