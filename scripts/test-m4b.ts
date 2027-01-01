// Test della pipeline M4B con ffmpeg.wasm (build Node, core locale da
// node_modules) usando ESATTAMENTE gli stessi costruttori di argomenti
// usati dal browser (buildEncodeArgs/buildFfmetadata/buildMuxArgs).
// Richiede ffmpeg+ffprobe nel sistema per generare gli input e verificare
// l'output. Uso: npx tsx scripts/test-m4b.ts

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const TMP = '/tmp/ea-m4b-test';

function haveBinary(name: string): boolean {
  try {
    execFileSync(name, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function genMp3(file: string, seconds: number): void {
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=${330 + Math.random() * 300}:duration=${seconds}`,
    '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '1',
    file,
  ]);
}

function genCoverJpg(file: string): void {
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x8e4436:s=120x180,format=yuvj420p',
    '-frames:v', '1', file,
  ]);
}

function probeJson(file: string): Record<string, unknown> {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_chapters', '-of', 'json', file]).toString();
  return JSON.parse(out) as Record<string, unknown>;
}

async function main() {
  if (!haveBinary('ffmpeg') || !haveBinary('ffprobe')) {
    console.log('ffmpeg/ffprobe non disponibili: test M4B saltati.');
    return;
  }

  // percorsi del core locale (devDependency @ffmpeg/core)
  const coreJs = path.join(process.cwd(), 'node_modules', '@ffmpeg', 'core', 'dist', 'umd', 'ffmpeg-core.js');
  const coreWasm = path.join(process.cwd(), 'node_modules', '@ffmpeg', 'core', 'dist', 'umd', 'ffmpeg-core.wasm');
  if (!existsSync(coreJs) || !existsSync(coreWasm)) {
    console.log('@ffmpeg/core non trovato in node_modules: test M4B saltati (npm install).');
    return;
  }

  const { FFmpeg } = await import('@ffmpeg/ffmpeg');
  const { buildEncodeArgs, buildFfmetadata, buildMuxArgs } = await import('../src/lib/m4b.ts');
  const { mp3DurationSec, tagMp3 } = await import('../src/lib/mp3.ts');

  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });

  let failures = 0;
  const check = (cond: boolean, label: string, detail = '') => {
    if (cond) console.log(`  ✓ ${label}`);
    else { failures++; console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
  };

  console.log('Pipeline M4B (ffmpeg.wasm, Node):');

  // input: 3 capitoli MP3 + copertina
  const chapterSecs = [3, 2, 2.5];
  const chapterTitles = ['Sacerdoti e pirati', 'La baia segreta', 'Copyright'];
  const chapterFiles = chapterSecs.map((s, i) => `${TMP}/ch${i}.mp3`);
  chapterSecs.forEach((s, i) => genMp3(chapterFiles[i], s));
  genCoverJpg(`${TMP}/cover.jpg`);

  // durate esatte col nostro parser frame
  const durations = chapterFiles.map((f) => mp3DurationSec(new Uint8Array(readFileSync(f))));
  check(durations.every((d) => d != null && d > 0), 'durata MP3 calcolata per ogni capitolo');

  // ---- pipeline identica a buildM4b (stessi argomenti) ----
  const ff = new FFmpeg();
  await ff.load({ coreURL: coreJs, wasmURL: coreWasm });

  const aacParts: Uint8Array[] = [];
  for (let i = 0; i < chapterFiles.length; i++) {
    const bytes = new Uint8Array(readFileSync(chapterFiles[i]));
    await ff.writeFile('in.mp3', bytes);
    const rc = await ff.exec(buildEncodeArgs('64k'));
    if (rc !== 0) throw new Error(`encode capitolo ${i} fallito (rc=${rc})`);
    const data = (await ff.readFile('out.aac')) as Uint8Array;
    aacParts.push(data);
    await ff.deleteFile('in.mp3');
    await ff.deleteFile('out.aac');
  }
  check(aacParts.every((p) => p.length > 0), 'encoding AAC per capitolo completato');

  // concat ADTS
  const total = aacParts.reduce((s, p) => s + p.length, 0);
  const all = new Uint8Array(total);
  let pos = 0;
  for (const p of aacParts) { all.set(p, pos); pos += p.length; }
  await ff.writeFile('all.aac', all);

  // metadati (stesso builder del browser)
  const meta = buildFfmetadata({
    title: 'Il Test di Mezzanotte',
    author: 'Aura Testi',
    year: '2021',
    chapters: chapterTitles.map((t, i) => ({ title: t, durationSec: durations[i] ?? chapterSecs[i] })),
  });
  await ff.writeFile('meta.txt', new TextEncoder().encode(meta));
  check(meta.includes('[CHAPTER]') && meta.split('[CHAPTER]').length - 1 === 3, 'ffmetadata con 3 capitoli');

  await ff.writeFile('cover.jpg', new Uint8Array(readFileSync(`${TMP}/cover.jpg`)));

  const rc = await ff.exec(buildMuxArgs(true));
  check(rc === 0, `remux finale eseguito (rc=${rc})`);

  const m4b = (await ff.readFile('out.m4b')) as Uint8Array;
  writeFileSync(`${TMP}/out.m4b`, m4b);
  check(m4b.length > 10000, `M4B prodotto (${(m4b.length / 1024).toFixed(0)} KB)`);

  // ---- verifica con ffprobe di sistema ----
  const probe = probeJson(`${TMP}/out.m4b`);
  const format = probe.format as { duration?: string; tags?: Record<string, string> } | undefined;
  const chapters = probe.chapters as Array<{ start_time?: string; end_time?: string; tags?: { title?: string } }> | undefined;

  const expectedDuration = durations.reduce((s, d) => s + (d ?? 0), 0);
  const actualDuration = parseFloat(format?.duration || '0');
  check(Math.abs(actualDuration - expectedDuration) < 0.5, `durata M4B ≈ somma capitoli (${actualDuration.toFixed(2)} vs ${expectedDuration.toFixed(2)})`);

  check(format?.tags?.title === 'Il Test di Mezzanotte', `tag title (attuale: "${format?.tags?.title}")`);
  check(format?.tags?.artist === 'Aura Testi', `tag artist (attuale: "${format?.tags?.artist}")`);
  check(format?.tags?.genre === 'Audiobook', `tag genre (attuale: "${format?.tags?.genre}")`);
  check(format?.tags?.date === '2021', `tag date/anno (attuale: "${format?.tags?.date}")`);

  check((chapters?.length ?? 0) === 3, `3 capitoli nel file (attuali: ${chapters?.length})`);
  if (chapters && chapters.length === 3) {
    const c1Start = parseFloat(chapters[0].start_time || '0');
    const c2Start = parseFloat(chapters[1].start_time || '0');
    const c3Start = parseFloat(chapters[2].start_time || '0');
    check(c1Start < 0.2, `capitolo 1 inizia a ~0 (attuale: ${c1Start})`);
    check(Math.abs(c2Start - (durations[0] ?? 0)) < 0.4, `capitolo 2 inizia dopo il capitolo 1 (${c2Start.toFixed(2)} vs ${(durations[0] ?? 0).toFixed(2)})`);
    check(Math.abs(c3Start - ((durations[0] ?? 0) + (durations[1] ?? 0))) < 0.4, `capitolo 3 inizia dopo i primi due (${c3Start.toFixed(2)})`);
    check(chapters[0].tags?.title === 'Sacerdoti e pirati', `titolo capitolo 1 (attuale: "${chapters[0].tags?.title}")`);
  }

  // copertina attached_pic
  const coverProbe = (() => {
    try {
      const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_streams', '-of', 'json', `${TMP}/out.m4b`]).toString();
      const data = JSON.parse(out) as { streams?: Array<{ codec_name?: string; disposition?: Record<string, number> }> };
      return !!data.streams?.some((s) => s.codec_name === 'mjpeg' && s.disposition?.attached_pic === 1);
    } catch {
      return false;
    }
  })();
  check(coverProbe, 'copertina JPEG incorporata come attached_pic');

  // codec audio AAC
  const audioProbe = (() => {
    try {
      const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_streams', '-of', 'json', `${TMP}/out.m4b`]).toString();
      const data = JSON.parse(out) as { streams?: Array<{ codec_name?: string; sample_rate?: string; channels?: number }> };
      const s = data.streams?.[0];
      return s?.codec_name === 'aac' && String(s?.sample_rate) === '44100' && s?.channels === 1;
    } catch {
      return false;
    }
  })();
  check(audioProbe, 'traccia audio AAC 44.1kHz mono');

  ff.terminate();
  rmSync(TMP, { recursive: true, force: true });

  if (failures > 0) {
    console.error(`\n${failures} assertion fallite.`);
    process.exit(1);
  }
  console.log('\nTutti i test M4B superati. ✓');
}

void main();
