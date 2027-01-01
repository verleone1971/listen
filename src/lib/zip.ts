// Export ZIP: MP3 per capitolo (già taggati ID3), copertina, playlist M3U,
// metadata.json e testi. Gli MP3/JPEG sono già compressi → STORE (molto più
// veloce di DEFLATE), i testi restano DEFLATE.

import JSZip from 'jszip';
import type { SynthesisJob } from './types';
import { base64ToDataUrl } from './epub';
import type { StoredChapter } from './storage';

export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'audiolibro';
}

export interface ZipChapter {
  index: number;
  title: string;
  blob: Blob;
  durationSec?: number;
  fileName: string;
}

export async function buildZip(
  job: SynthesisJob,
  chapters: ZipChapter[],
  storedChapters: StoredChapter[],
): Promise<Blob> {
  const zip = new JSZip();
  const bookFolder = slugify(job.book.title || 'audiolibro');
  const folder = zip.folder(bookFolder)!;
  const textsFolder = folder.folder('testi')!;

  const metadata = {
    title: job.book.title,
    author: job.book.author,
    language: job.book.language,
    year: job.book.year,
    provider: job.provider,
    modelId: job.modelId,
    voiceName: job.voiceName,
    createdAt: job.createdAt,
    generator: 'epub-audiobook (browser)',
    chapters: chapters.map((c) => ({
      index: c.index,
      title: c.title,
      file: c.fileName,
      durationSec: c.durationSec,
    })),
  };
  folder.file('metadata.json', JSON.stringify(metadata, null, 2));

  const m3uLines = ['#EXTM3U', `#PLAYLIST:${job.book.title}`];
  for (const c of chapters) {
    const duration = c.durationSec ? Math.round(c.durationSec) : -1;
    m3uLines.push(`#EXTINF:${duration},${c.title}`);
    m3uLines.push(c.fileName);
  }
  folder.file('playlist.m3u', m3uLines.join('\n') + '\n');

  // copertina nel formato originale
  if (job.book.coverDataUrl) {
    const decoded = base64ToDataUrl(job.book.coverDataUrl);
    if (decoded) {
      const ext = decoded.mime.includes('png') ? 'png'
        : decoded.mime.includes('webp') ? 'webp'
        : decoded.mime.includes('svg') ? 'svg'
        : 'jpg';
      folder.file(`cover.${ext}`, decoded.bytes, { compression: 'STORE' });
    }
  }

  for (const c of chapters) {
    // MP3 già compressi: STORE (veloce), non DEFLATE
    folder.file(c.fileName, c.blob, { compression: 'STORE' });
    // testo capitolo (dal testo dei blocchi), compresso
    const stored = storedChapters.find((s) => s.chapterId === job.chapters.find((j) => j.index === c.index)?.chapterId);
    if (stored) {
      const text = stored.blocks.map((b) => b.text).join('\n\n');
      const txtName = c.fileName.replace(/\.mp3$/i, '.txt');
      textsFolder.file(txtName, text, { compression: 'DEFLATE' });
    }
  }

  return await zip.generateAsync({ type: 'blob' });
}
