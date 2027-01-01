// Creazione dell'M4B nel browser tramite ffmpeg.wasm (single-thread, ~35 MB
// scaricati dalla CDN solo al primo utilizzo e poi cachati dal browser).
//
// Pipeline a bassa memoria:
//   1. ogni MP3 capitolo → AAC (ADTS), un exec per volta (memoria limitata)
//   2. concatenazione binaria dei flussi ADTS (frame indipendenti)
//   3. remux finale: ffmetadata (capitoli + metadati) + copertina → .m4b

import type { FFmpeg } from '@ffmpeg/ffmpeg';
import { base64ToDataUrl } from './epub';

const FFMPEG_VERSION = '0.13.0';
const CORE_VERSION = '0.13.0';
// NB: il wrapper ESM crea un worker di tipo "module": il core deve quindi
// essere la build ESM (export default), NON la umd (importScripts only).
const CORE_BASES = [
  `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
  `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
];

export interface FfmpegProgress {
  phase: 'download-core' | 'download-wasm' | 'init' | 'encode' | 'mux';
  loaded?: number;
  total?: number;
  ratio?: number; // 0..1 sull'intera pipeline M4B
  chapter?: number;
}

// ---------------------------------------------------------------------------
// Caricamento (singleton) di ffmpeg.wasm
// ---------------------------------------------------------------------------

let ffmpegSingleton: FFmpeg | null = null;
let loadPromise: Promise<FFmpeg> | null = null;

async function fetchWithProgress(url: string, onProgress: (loaded: number, total: number) => void): Promise<Blob> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download fallito (${res.status}) per ${url}`);
  const total = Number(res.headers.get('content-length') || 0);
  if (!res.body) return await res.blob();
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      parts.push(value);
      loaded += value.length;
      onProgress(loaded, total);
    }
  }
  return new Blob(parts as BlobPart[]);
}

async function toBlobURL(url: string, mime: string, onProgress: (loaded: number, total: number) => void): Promise<string> {
  const blob = await fetchWithProgress(url, onProgress);
  // il MIME type è obbligatorio: import() di un blob senza type JavaScript
  // fallisce con "Failed to fetch dynamically imported module"
  return URL.createObjectURL(new Blob([blob], { type: mime }));
}

/** Carica ffmpeg.wasm una sola volta; scarica il core dalla CDN con progresso. */
export function loadFFmpeg(onProgress?: (p: FfmpegProgress) => void): Promise<FFmpeg> {
  if (ffmpegSingleton?.loaded) return Promise.resolve(ffmpegSingleton);
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    const { FFmpeg: FFmpegClass } = await import('@ffmpeg/ffmpeg');

    let lastErr: unknown = null;
    for (const base of CORE_BASES) {
      try {
        const coreURL = await toBlobURL(`${base}/ffmpeg-core.js`, 'text/javascript', (loaded, total) => {
          onProgress?.({ phase: 'download-core', loaded, total });
        });
        const wasmURL = await toBlobURL(`${base}/ffmpeg-core.wasm`, 'application/wasm', (loaded, total) => {
          onProgress?.({ phase: 'download-wasm', loaded, total });
        });
        onProgress?.({ phase: 'init' });

        const ff = new FFmpegClass();
        await ff.load({ coreURL, wasmURL });
        ffmpegSingleton = ff;
        return ff;
      } catch (err) {
        lastErr = err;
      }
    }
    loadPromise = null;
    throw new Error(`Impossibile caricare ffmpeg.wasm (serve una connessione per il primo download). ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
  })();

  return loadPromise;
}

export function isFfmpegLoaded(): boolean {
  return !!ffmpegSingleton?.loaded;
}

// ---------------------------------------------------------------------------
// Copertina: rasterizzazione via canvas (gestisce PNG/WebP/SVG, sfondo bianco
// per le PNG trasparenti) → JPEG compatibile con attached_pic
// ---------------------------------------------------------------------------

async function rasterizeCover(dataUrl: string, maxSide = 1200): Promise<Blob | undefined> {
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('copertina non caricabile'));
      img.src = dataUrl;
    });
    if (!img.naturalWidth || !img.naturalHeight) return undefined;
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return await new Promise<Blob | undefined>((resolve) => {
      canvas.toBlob((b) => resolve(b ?? undefined), 'image/jpeg', 0.88);
    });
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Build M4B
// ---------------------------------------------------------------------------

export interface M4bChapterInput {
  index: number;
  title: string;
  blob: Blob;
  durationSec: number; // durata esatta (da parsing frame MP3)
}

export interface M4bBuildOptions {
  title: string;
  author?: string;
  year?: string;
  chapters: M4bChapterInput[];
  coverDataUrl?: string;
  bitrate: string; // '48k' | '64k' | '96k' | '128k'
  onProgress?: (p: FfmpegProgress) => void;
}

/** Argomenti ffmpeg per l'encoding AAC (ADTS) di un capitolo. */
export function buildEncodeArgs(bitrate: string): string[] {
  return [
    '-i', 'in.mp3',
    '-vn',
    '-c:a', 'aac',
    '-b:a', bitrate,
    '-ar', '44100',
    '-ac', '1',
    '-f', 'adts',
    'out.aac',
  ];
}

/** Contenuto ffmetadata (metadati libro + capitoli con start/end in ms). */
export function buildFfmetadata(opts: {
  title: string;
  author?: string;
  year?: string;
  chapters: Array<{ title: string; durationSec: number }>;
}): string {
  let meta = ';FFMETADATA1\n';
  meta += `title=${escapeMetadata(opts.title)}\n`;
  if (opts.author) meta += `artist=${escapeMetadata(opts.author)}\n`;
  meta += `album=${escapeMetadata(opts.title)}\n`;
  meta += 'genre=Audiobook\n';
  if (opts.year) meta += `date=${escapeMetadata(opts.year)}\n`;

  let offsetMs = 0;
  for (const ch of opts.chapters) {
    const startMs = Math.round(offsetMs);
    const endMs = Math.round(offsetMs + ch.durationSec * 1000);
    meta += '\n[CHAPTER]\n';
    meta += 'TIMEBASE=1/1000\n';
    meta += `START=${startMs}\n`;
    meta += `END=${Math.max(endMs, startMs + 1)}\n`;
    meta += `title=${escapeMetadata(ch.title)}\n`;
    offsetMs += ch.durationSec * 1000;
  }
  return meta;
}

/** Argomenti ffmpeg per il remux finale AAC + metadati (+ copertina) → M4B. */
export function buildMuxArgs(hasCover: boolean): string[] {
  const args: string[] = [
    '-i', 'all.aac',
    '-i', 'meta.txt',
  ];
  if (hasCover) args.push('-i', 'cover.jpg');
  args.push(
    '-map', '0:a',
    '-map_metadata', '1',
  );
  if (hasCover) {
    args.push('-map', '2:v', '-c:v', 'copy', '-disposition:v:0', 'attached_pic');
  }
  args.push(
    '-c:a', 'copy',
    '-movflags', '+faststart',
    '-f', 'ipod',
    'out.m4b',
  );
  return args;
}

function escapeMetadata(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/=/g, '\\=')
    .replace(/;/g, '\\;')
    .replace(/#/g, '\\#')
    .replace(/\n/g, ' ');
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

/**
 * Genera il file M4B con capitoli, metadati del libro e copertina.
 * Ritorna il Blob pronto per il download.
 */
export async function buildM4b(opts: M4bBuildOptions): Promise<Blob> {
  if (opts.chapters.length === 0) throw new Error('Nessun capitolo da esportare');

  const ff = await loadFFmpeg(opts.onProgress);

  const logs: string[] = [];
  const onLog = ({ message }: { message: string }) => {
    logs.push(message);
    if (logs.length > 200) logs.shift();
  };
  ff.on('log', onLog);

  const ENCODE_WEIGHT = 0.85; // 85% del progresso: encoding per capitolo

  const progressHandler = (chapterIdx: number) => ({ progress }: { progress: number }) => {
    const clamped = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
    opts.onProgress?.({
      phase: 'encode',
      chapter: chapterIdx + 1,
      ratio: ((chapterIdx + clamped) / opts.chapters.length) * ENCODE_WEIGHT,
    });
  };

  try {
    // 1) encoding AAC per capitolo (flusso ADTS)
    const aacParts: Uint8Array[] = [];
    for (let i = 0; i < opts.chapters.length; i++) {
      const ch = opts.chapters[i];
      const handler = progressHandler(i);
      ff.on('progress', handler);
      try {
        const mp3Bytes = new Uint8Array(await ch.blob.arrayBuffer());
        await ff.writeFile('in.mp3', mp3Bytes);
        const rc = await ff.exec(buildEncodeArgs(opts.bitrate));
        if (rc !== 0) {
          throw new Error(`ffmpeg: encoding del capitolo ${ch.index} fallito (codice ${rc}). ${logs.slice(-3).join(' | ')}`);
        }
        const data = await ff.readFile('out.aac');
        aacParts.push(data as Uint8Array);
      } finally {
        ff.off('progress', handler);
        try { await ff.deleteFile('in.mp3'); } catch { /* ignore */ }
        try { await ff.deleteFile('out.aac'); } catch { /* ignore */ }
      }
    }

    // 2) concatenazione ADTS + metadati
    opts.onProgress?.({ phase: 'mux', ratio: ENCODE_WEIGHT });

    await ff.writeFile('all.aac', concatBytes(aacParts));
    aacParts.length = 0; // libera memoria

    const meta = buildFfmetadata({
      title: opts.title,
      author: opts.author,
      year: opts.year,
      chapters: opts.chapters.map((c) => ({ title: c.title, durationSec: c.durationSec })),
    });
    await ff.writeFile('meta.txt', new TextEncoder().encode(meta));

    // 3) copertina (opzionale): JPEG copiato tal quale, ogni altro formato
    //    (PNG/WebP/SVG) viene rasterizzato via canvas → JPEG, il formato con
    //    la massima compatibilità per attached_pic negli M4B
    let coverBlob: Blob | undefined;
    if (opts.coverDataUrl) {
      const decoded = base64ToDataUrl(opts.coverDataUrl);
      if (decoded?.mime === 'image/jpeg') {
        coverBlob = new Blob([decoded.bytes as BlobPart], { type: 'image/jpeg' });
      } else if (opts.coverDataUrl) {
        coverBlob = await rasterizeCover(opts.coverDataUrl);
      }
    }
    if (coverBlob) {
      await ff.writeFile('cover.jpg', new Uint8Array(await coverBlob.arrayBuffer()));
    }

    // 4) remux finale: AAC + metadati + copertina → M4B
    const args = buildMuxArgs(!!coverBlob);

    const muxHandler = ({ progress }: { progress: number }) => {
      const clamped = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
      opts.onProgress?.({ phase: 'mux', ratio: ENCODE_WEIGHT + clamped * (1 - ENCODE_WEIGHT) });
    };
    ff.on('progress', muxHandler);
    try {
      const rc = await ff.exec(args);
      if (rc !== 0) {
        throw new Error(`ffmpeg: creazione M4B fallita (codice ${rc}). ${logs.slice(-3).join(' | ')}`);
      }
      const data = await ff.readFile('out.m4b');
      opts.onProgress?.({ phase: 'mux', ratio: 1 });
      return new Blob([data as BlobPart], { type: 'audio/mp4' });
    } finally {
      ff.off('progress', muxHandler);
    }
  } finally {
    ff.off('log', onLog);
    for (const f of ['all.aac', 'meta.txt', 'cover.jpg', 'out.m4b']) {
      try { await ff.deleteFile(f); } catch { /* ignore */ }
    }
  }
}
