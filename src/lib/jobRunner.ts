// Job runner client-side: sostituisce il JobManager del server.
// - sintesi sequenziale blocco per blocco: ElevenLabs con retry/backoff,
//   OpenRouter con rotazione fra più chiavi (max 50 richieste/chiave/giorno,
//   reset a mezzanotte UTC, skip alla chiave successiva in caso di errore)
// - ogni blocco generato viene salvato in IndexedDB → il job sopravvive a
//   chiusura/ricarica della pagina e può essere ripreso
// - a fine capitolo: concatenazione MP3 pulita + tag ID3v2.3 + durata esatta

import type { ChapterJob, SynthesisJob, TtsProvider, VoiceSettings } from './types';
import { synthesize, TtsError } from './providers';
import * as keyStore from './keys';
import { synthesizeOpenRouter } from './openRouterPool';
import { InterruptedError } from './errors';
import { splitTextIntoChunks } from './chunker';
import { concatMp3, mp3DurationSec, tagMp3 } from './mp3';
import { base64ToDataUrl } from './epub';
import {
  getChunkBlob,
  getJobVoiceRef,
  getStoredJob,
  saveStoredJob,
  setChunkBlob,
  setChapterAudio,
  type StoredJob,
} from './storage';
import { slugify } from './zip';

/**
 * Riprende un job paused/error: reimposta in coda i capitoli non completati
 * (quelli done non vengono rigenerati) e avvia il runner.
 */
export async function resumeJob(jobId: string, getApiKey: GetApiKey): Promise<SynthesisJob> {
  const stored = await getStoredJob(jobId);
  if (!stored) throw new Error('Job non trovato.');
  const job = stored.job;
  if (jobRunner.running(jobId)) return job;
  if (job.status === 'done') throw new Error('Il job è già completato.');
  if (job.status === 'canceled') throw new Error('Il job è stato annullato: crea un nuovo job.');

  for (const ch of job.chapters) {
    if (ch.status === 'error' || ch.status === 'paused' || ch.status === 'running') {
      ch.status = 'queued';
      ch.error = undefined;
    }
  }
  job.status = 'queued';
  job.error = undefined;
  job.updatedAt = new Date().toISOString();
  await saveStoredJob(stored);
  jobRunner.start(jobId, getApiKey);
  return job;
}

const MAX_CHARS_PER_CHUNK = 2500;

export { InterruptedError };

interface RunControl {
  pauseRequested: boolean;
  cancelRequested: boolean;
}

export interface JobRunnerEvents {
  onUpdate: (job: SynthesisJob) => void;
}

export type GetApiKey = (provider: TtsProvider) => string | undefined;

class JobRunner {
  private controls = new Map<string, RunControl>();
  private listeners = new Map<string, Set<(job: SynthesisJob) => void>>();

  running(jobId: string): boolean {
    return this.controls.has(jobId);
  }

  subscribe(jobId: string, cb: (job: SynthesisJob) => void): () => void {
    let set = this.listeners.get(jobId);
    if (!set) {
      set = new Set();
      this.listeners.set(jobId, set);
    }
    set.add(cb);
    return () => {
      const s = this.listeners.get(jobId);
      if (s) {
        s.delete(cb);
        if (s.size === 0) this.listeners.delete(jobId);
      }
    };
  }

  private emit(job: SynthesisJob): void {
    const set = this.listeners.get(job.id);
    if (set) {
      for (const cb of set) {
        try { cb(job); } catch { /* ignore */ }
      }
    }
  }

  pause(jobId: string): void {
    const c = this.controls.get(jobId);
    if (c) c.pauseRequested = true;
  }

  cancel(jobId: string): void {
    const c = this.controls.get(jobId);
    if (c) {
      c.cancelRequested = true;
    }
  }

  /** Avvia (o riavvia) il job. Non lancia mai: gli errori finiscono nello stato del job. */
  start(jobId: string, getApiKey: GetApiKey): void {
    if (this.controls.has(jobId)) return;
    const control: RunControl = { pauseRequested: false, cancelRequested: false };
    this.controls.set(jobId, control);
    void this.runJob(jobId, getApiKey, control)
      .catch(() => { /* gli errori sono già nello stato del job */ })
      .finally(() => this.controls.delete(jobId));
  }

  private async runJob(jobId: string, getApiKey: GetApiKey, control: RunControl): Promise<void> {
    const stored = await getStoredJob(jobId);
    if (!stored) return;
    const job = stored.job;

    // OpenRouter: la chiave viene scelta dal pool a ogni richiesta (rotazione).
    // ElevenLabs: chiave singola.
    const elevenKey = job.provider === 'openrouter' ? undefined : getApiKey(job.provider);
    const hasKey = job.provider === 'openrouter'
      ? keyStore.getKeys('openrouter').length > 0
      : !!elevenKey;
    if (!hasKey) {
      job.status = 'error';
      job.error = job.provider === 'openrouter'
        ? 'Nessuna API key OpenRouter disponibile. Aggiungila nella sezione "Provider e chiavi API".'
        : 'API key ElevenLabs mancante. Inseriscila nella sezione "Provider e chiavi API".';
      job.updatedAt = new Date().toISOString();
      await this.persist(stored);
      this.emit(job);
      return;
    }
    const apiKey = elevenKey ?? '';
    // Chiavi OpenRouter escluse per il resto di questa esecuzione (errore → skip alla successiva).
    const failedKeys = new Set<string>();

    let voiceRef: Blob | undefined;
    let voiceRefMime: string | undefined;
    if (job.hasVoiceReference) {
      const ref = await getJobVoiceRef(jobId);
      if (!ref) {
        job.status = 'error';
        job.error = 'Il campione vocale salvato per questo job non è più disponibile.';
        job.updatedAt = new Date().toISOString();
        await this.persist(stored);
        this.emit(job);
        return;
      }
      voiceRef = ref.blob;
      voiceRefMime = ref.mimeType;
    }

    job.status = 'running';
    job.error = undefined;
    job.updatedAt = new Date().toISOString();
    await this.persist(stored);
    this.emit(job);

    try {
      for (let i = 0; i < job.chapters.length; i++) {
        if (control.cancelRequested) { await this.markCanceled(stored); return; }
        if (control.pauseRequested) { await this.markPaused(stored); return; }

        const chJob = job.chapters[i];
        if (chJob.status === 'done') continue;

        const chapterData = stored.chapters.find((c) => c.chapterId === chJob.chapterId);
        if (!chapterData) {
          chJob.status = 'error';
          chJob.error = 'Dati capitolo non trovati (job incompleto).';
          job.updatedAt = new Date().toISOString();
          await this.persist(stored);
          this.emit(job);
          continue;
        }

        await this.processChapter({
          stored,
          chJob,
          chapterData,
          apiKey,
          voiceRef,
          voiceRefMime,
          control,
          failedKeys,
        });

        if (control.cancelRequested) { await this.markCanceled(stored); return; }
        if (control.pauseRequested) { await this.markPaused(stored); return; }
      }

      const failed = job.chapters.filter((c) => c.status === 'error');
      const done = job.chapters.filter((c) => c.status === 'done');
      if (failed.length > 0 && done.length === 0) {
        job.status = 'error';
        job.error = `Tutti i capitoli sono falliti. Ultimo errore: ${failed[failed.length - 1].error || 'sconosciuto'}`;
      } else if (failed.length > 0) {
        job.status = 'error';
        job.error = `${failed.length} capitolo/i falliti. Puoi riprendere il job per ritentare.`;
      } else {
        job.status = 'done';
        job.error = undefined;
      }
      job.updatedAt = new Date().toISOString();
      job.doneChars = computeDoneChars(job);
      await this.persist(stored);
      this.emit(job);
    } catch (err) {
      if (err instanceof InterruptedError || control.cancelRequested || control.pauseRequested) {
        if (control.cancelRequested) await this.markCanceled(stored);
        else await this.markPaused(stored);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      job.status = 'error';
      job.error = message;
      job.updatedAt = new Date().toISOString();
      for (const ch of job.chapters) {
        if (ch.status === 'running') {
          ch.status = 'error';
          ch.error = message;
        }
      }
      await this.persist(stored);
      this.emit(job);
    }
  }

  private async processChapter(params: {
    stored: StoredJob;
    chJob: ChapterJob;
    chapterData: { chapterId: string; index: number; title: string; blocks: Array<{ id: string; index: number; text: string; charCount: number }> };
    apiKey: string;
    voiceRef?: Blob;
    voiceRefMime?: string;
    control: RunControl;
    failedKeys: Set<string>;
  }): Promise<void> {
    const { stored, chJob, chapterData, apiKey, voiceRef, voiceRefMime, control, failedKeys } = params;
    const job = stored.job;

    chJob.status = 'running';
    chJob.error = undefined;
    chJob.startedAt = chJob.startedAt || new Date().toISOString();
    job.updatedAt = new Date().toISOString();
    await this.persist(stored);
    this.emit(job);

    const blocks = chapterData.blocks || [];
    if (blocks.length === 0) {
      chJob.status = 'error';
      chJob.error = 'Nessun blocco selezionato per questo capitolo.';
      await this.persist(stored);
      this.emit(job);
      return;
    }

    chJob.blocksTotal = blocks.length;

    // resume: quanti blocchi esistono già?
    let existing = 0;
    for (let i = 0; i < blocks.length; i++) {
      const blob = await getChunkBlob(job.id, chJob.chapterId, i);
      if (blob) existing++;
    }
    chJob.blocksDone = existing;
    job.doneChars = computeDoneChars(job);
    await this.persist(stored);
    this.emit(job);

    for (let i = 0; i < blocks.length; i++) {
      if (control.cancelRequested || control.pauseRequested) return;

      const block = blocks[i];

      // già generato (resume)
      const existingBlob = await getChunkBlob(job.id, chJob.chapterId, i);
      if (existingBlob) {
        chJob.blocksDone = Math.max(chJob.blocksDone, i + 1);
        continue;
      }

      const previousText = i > 0 ? tailText(blocks[i - 1].text, 400) : undefined;
      const nextText = i < blocks.length - 1 ? headText(blocks[i + 1].text, 400) : undefined;

      // sicurezza: se un blocco supera il limite API, lo spezza ulteriormente
      const parts = block.text.length > MAX_CHARS_PER_CHUNK
        ? splitTextIntoChunks(block.text, MAX_CHARS_PER_CHUNK)
        : [{ index: 0, text: block.text, charCount: block.text.length }];

      const partBlobs: Uint8Array[] = [];
      for (let p = 0; p < parts.length; p++) {
        if (control.cancelRequested || control.pauseRequested) return;
        const blob = await synthesizeWithRetry(failedKeys, {
          provider: job.provider,
          apiKey,
          voiceId: job.voiceId,
          voiceReference: voiceRef,
          voiceReferenceMimeType: voiceRefMime,
          voiceReferenceTranscript: job.voiceReferenceTranscript,
          text: parts[p].text,
          modelId: job.modelId,
          outputFormat: job.outputFormat,
          settings: job.settings,
          previousText: p === 0 ? previousText : tailText(parts[p - 1].text, 400),
          nextText: p === parts.length - 1 ? nextText : headText(parts[p + 1].text, 400),
        }, control);
        partBlobs.push(new Uint8Array(await blob.arrayBuffer()));
      }

      const chunkBytes = partBlobs.length === 1 ? partBlobs[0] : concatMp3(partBlobs);
      await setChunkBlob(job.id, chJob.chapterId, i, new Blob([chunkBytes as BlobPart], { type: 'audio/mpeg' }));

      chJob.blocksDone = i + 1;
      job.doneChars = computeDoneChars(job, chJob.chapterId, i + 1, blocks.length);
      job.updatedAt = new Date().toISOString();
      await this.persist(stored);
      this.emit(job);
    }

    // concatena i blocchi in un unico MP3 capitolo pulito e taggato
    const blockBytes: Uint8Array[] = [];
    for (let i = 0; i < blocks.length; i++) {
      const blob = await getChunkBlob(job.id, chJob.chapterId, i);
      if (!blob) {
        throw new Error(`Blocco ${i + 1}/${blocks.length} mancante per il capitolo "${chJob.title}".`);
      }
      blockBytes.push(new Uint8Array(await blob.arrayBuffer()));
    }

    const stream = concatMp3(blockBytes);
    const durationSec = mp3DurationSec(stream) ?? estimateDuration(chJob.charCount);

    let cover: { mime: string; data: Uint8Array } | undefined;
    if (job.book.coverDataUrl) {
      const decoded = base64ToDataUrl(job.book.coverDataUrl);
      if (decoded && decoded.mime !== 'image/svg+xml') {
        cover = { mime: decoded.mime, data: decoded.bytes };
      }
    }

    const totalDone = job.chapters.length;
    const tagged = tagMp3(stream, {
      title: chJob.title,
      artist: job.book.author,
      album: job.book.title,
      track: chJob.index,
      totalTracks: totalDone,
      genre: 'Audiobook',
      year: job.book.year,
      tlenMs: durationSec * 1000,
      cover,
    });

    await setChapterAudio(job.id, chJob.chapterId, {
      blob: new Blob([tagged as BlobPart], { type: 'audio/mpeg' }),
      durationSec,
    });

    chJob.durationSec = durationSec;
    chJob.status = 'done';
    chJob.finishedAt = new Date().toISOString();
    chJob.blocksDone = blocks.length;
    job.doneChars = computeDoneChars(job);
    job.updatedAt = new Date().toISOString();
    await this.persist(stored);
    this.emit(job);
  }

  private async markPaused(stored: StoredJob): Promise<void> {
    const job = stored.job;
    job.status = 'paused';
    job.updatedAt = new Date().toISOString();
    for (const ch of job.chapters) {
      if (ch.status === 'running' || ch.status === 'queued') ch.status = 'paused';
    }
    await this.persist(stored);
    this.emit(job);
  }

  private async markCanceled(stored: StoredJob): Promise<void> {
    const job = stored.job;
    job.status = 'canceled';
    job.updatedAt = new Date().toISOString();
    for (const ch of job.chapters) {
      if (ch.status === 'running' || ch.status === 'queued' || ch.status === 'paused') {
        ch.status = 'canceled';
      }
    }
    await this.persist(stored);
    this.emit(job);
  }

  private async persist(stored: StoredJob): Promise<void> {
    await saveStoredJob(stored);
  }
}

// ---------------------------------------------------------------------------
// Retry con backoff (politica del server originale)
// ---------------------------------------------------------------------------

async function synthesizeWithRetry(
  failedKeys: Set<string>,
  params: {
    provider: TtsProvider;
    apiKey: string;
    voiceId?: string;
    voiceReference?: Blob;
    voiceReferenceMimeType?: string;
    voiceReferenceTranscript?: string;
    text: string;
    modelId: string;
    outputFormat: string;
    settings: VoiceSettings;
    previousText?: string;
    nextText?: string;
  },
  control: RunControl,
): Promise<Blob> {
  if (params.provider === 'openrouter') {
    // Una richiesta per blocco: il pool sceglie la chiave, conta la richiesta
    // e in caso di errore passa alla chiave successiva (niente retry sulla stessa).
    const { provider: _p, apiKey: _k, ...rest } = params;
    void _p; void _k;
    return await synthesizeOpenRouter(rest, failedKeys, () => control.cancelRequested || control.pauseRequested);
  }

  const maxAttempts = 5;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (control.cancelRequested || control.pauseRequested) {
      throw new InterruptedError();
    }
    try {
      return await synthesize(params);
    } catch (err) {
      if (err instanceof InterruptedError) throw err;
      lastErr = err;
      if (err instanceof TtsError) {
        // Non ritentare errori definitivi
        if ([400, 401, 402, 403, 404].includes(err.status)) throw err;
        if (err.status === 429) {
          // ElevenLabs: rate limit temporaneo → riprova con backoff
          const delay = Math.min(60000, 2000 * Math.pow(2, attempt - 1));
          await sleep(delay, control);
          if (control.cancelRequested || control.pauseRequested) throw new InterruptedError();
          continue;
        }
        if (err.status >= 500) {
          const delay = Math.min(30000, 1500 * Math.pow(2, attempt - 1));
          await sleep(delay, control);
          if (control.cancelRequested || control.pauseRequested) throw new InterruptedError();
          continue;
        }
      }
      // Errori di rete/sconosciuti: riprova
      const delay = Math.min(20000, 1000 * Math.pow(2, attempt - 1));
      await sleep(delay, control);
      if (control.cancelRequested || control.pauseRequested) throw new InterruptedError();
    }
  }

  if (lastErr instanceof Error) throw lastErr;
  throw new Error('Errore sconosciuto durante la sintesi.');
}

function sleep(ms: number, control: RunControl): Promise<void> {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      if (control.cancelRequested || control.pauseRequested) {
        resolve();
        return;
      }
      const elapsed = Date.now() - start;
      if (elapsed >= ms) {
        resolve();
        return;
      }
      setTimeout(tick, Math.min(500, ms - elapsed));
    };
    setTimeout(tick, Math.min(500, ms));
  });
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function computeDoneChars(job: SynthesisJob, currentChapterId?: string, currentBlocksDone?: number, currentBlocksTotal?: number): number {
  let done = 0;
  for (const ch of job.chapters) {
    if (ch.status === 'done') {
      done += ch.charCount;
    } else if (ch.chapterId === currentChapterId && currentBlocksTotal && currentBlocksTotal > 0) {
      const ratio = Math.min(1, (currentBlocksDone || 0) / currentBlocksTotal);
      done += Math.round(ch.charCount * ratio);
    } else if (ch.status === 'running' && ch.blocksTotal > 0) {
      done += Math.round(ch.charCount * (ch.blocksDone / ch.blocksTotal));
    }
  }
  return done;
}

function tailText(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(-max);
}

function headText(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max);
}

/** Stima ~13 car/sec per narrativa italiana (come fallback se il parsing frame fallisce). */
function estimateDuration(chars: number): number {
  return Math.max(1, chars / 13);
}

export const jobRunner = new JobRunner();
