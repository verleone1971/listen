// Test delle utility MP3: strip ID3/Xing, concat, durata da frame, tag ID3v2.3.
// Richiede ffmpeg+ffprobe nel sistema (salta con avviso se assenti).
// Uso: npx tsx scripts/test-mp3.ts

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';

const TMP = '/tmp/ea-mp3-test';
const FFMPEG = 'ffmpeg';
const FFPROBE = 'ffprobe';

function haveBinary(name: string): boolean {
  try {
    execFileSync(name, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function genMp3(file: string, seconds: number, extra: string[] = []): void {
  execFileSync(FFMPEG, [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
    '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '1',
    ...extra,
    file,
  ]);
}

function probeDuration(file: string): number {
  const out = execFileSync(FFPROBE, [
    '-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1', file,
  ]).toString();
  return parseFloat(out.trim());
}

function probeTags(file: string): Record<string, string> {
  const out = execFileSync(FFPROBE, [
    '-v', 'error', '-show_entries', 'format_tags',
    '-of', 'json', file,
  ]).toString();
  const data = JSON.parse(out) as { format?: { tags?: Record<string, string> } };
  return data.format?.tags ?? {};
}

async function main() {
  if (!haveBinary(FFMPEG) || !haveBinary(FFPROBE)) {
    console.log('ffmpeg/ffprobe non disponibili: test MP3 saltati.');
    return;
  }

  const {
    id3v2Size, stripId3v2, stripLeadingXingFrame, concatMp3, mp3DurationSec, tagMp3,
  } = await import('../src/lib/mp3.ts');

  rmSync(TMP, { recursive: true, force: true });
  const { mkdirSync } = await import('node:fs');
  mkdirSync(TMP, { recursive: true });

  let failures = 0;
  const check = (cond: boolean, label: string, detail = '') => {
    if (cond) console.log(`  ✓ ${label}`);
    else { failures++; console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
  };

  console.log('Utility MP3:');

  // --- generazione file di test ---
  genMp3(`${TMP}/a.mp3`, 3);
  genMp3(`${TMP}/b.mp3`, 2);
  genMp3(`${TMP}/c.mp3`, 2.5);
  // VBR (con Xing header obbligatorio)
  genMp3(`${TMP}/vbr.mp3`, 4, ['-q:a', '4']);

  const a = new Uint8Array(readFileSync(`${TMP}/a.mp3`));
  const b = new Uint8Array(readFileSync(`${TMP}/b.mp3`));
  const c = new Uint8Array(readFileSync(`${TMP}/c.mp3`));
  const vbr = new Uint8Array(readFileSync(`${TMP}/vbr.mp3`));

  // --- ID3 strip ---
  // nota: ffmpeg antepone un proprio ID3v2.4 (frame TSSE) → il flusso "nudo"
  // di a.mp3 è stripId3v2(a)
  const aStream = stripId3v2(a);
  const taggedWithId3 = tagMp3(a, { title: 'x' }); // sostituisce/antepone un ID3
  check(id3v2Size(taggedWithId3) > 0, 'tagMp3 antepone un header ID3v2');
  const stripped = stripId3v2(taggedWithId3);
  check(id3v2Size(stripped) === 0 && stripped.length < taggedWithId3.length, 'stripId3v2 rimuove l\'header');
  check(stripped.length === aStream.length, 'stripId3v2 restituisce il flusso originale (senza ID3 di ffmpeg)');

  // --- Xing strip ---
  const vbrDuration = mp3DurationSec(vbr);
  check(vbrDuration != null && Math.abs(vbrDuration - 4) < 0.3, `durata VBR parsata (~4s, attuale: ${vbrDuration})`);
  const vbrStripped = stripLeadingXingFrame(vbr);
  check(vbrStripped.length < vbr.length, 'stripLeadingXingFrame rimuove il frame Xing dal file VBR');
  const vbrStrippedDuration = mp3DurationSec(vbrStripped);
  check(vbrStrippedDuration != null && Math.abs(vbrStrippedDuration - 4) < 0.3, `durata conservata dopo strip Xing (attuale: ${vbrStrippedDuration})`);

  // --- durata CBR ---
  const aDur = mp3DurationSec(a);
  const probeA = probeDuration(`${TMP}/a.mp3`);
  check(aDur != null && Math.abs(aDur - probeA) < 0.15, `durata CBR ≈ ffprobe (${aDur?.toFixed(3)} vs ${probeA.toFixed(3)})`);

  // --- concat ---
  const joined = concatMp3([a, b, c]);
  writeFileSync(`${TMP}/joined.mp3`, joined);
  const joinedDur = mp3DurationSec(joined);
  const expected = probeDuration(`${TMP}/a.mp3`) + probeDuration(`${TMP}/b.mp3`) + probeDuration(`${TMP}/c.mp3`);
  check(joinedDur != null && Math.abs(joinedDur - expected) < 0.3, `concat: durata = somma (${joinedDur?.toFixed(3)} vs ${expected.toFixed(3)})`);

  // il file concatenato deve essere decodificabile da ffmpeg senza errori
  const decodedOk = (() => {
    try {
      execFileSync(FFMPEG, ['-v', 'error', '-i', `${TMP}/joined.mp3`, '-f', 'null', '-'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();
  check(decodedOk, 'concat: ffmpeg decodifica il file senza errori');

  // --- tag ID3v2.3 completi ---
  const cover = new Uint8Array(readFileSync('/tmp/test-cover.png'));
  const tagged = tagMp3(joined, {
    title: 'Sacerdoti e pirati',
    artist: 'Aura Testi',
    album: 'Il Test di Mezzanotte',
    track: 1,
    totalTracks: 3,
    genre: 'Audiobook',
    year: '2021',
    tlenMs: Math.round((joinedDur ?? 0) * 1000),
    cover: { mime: 'image/png', data: cover },
  });
  writeFileSync(`${TMP}/tagged.mp3`, tagged);

  const tags = probeTags(`${TMP}/tagged.mp3`);
  check(tags.title === 'Sacerdoti e pirati', `tag title (attuale: "${tags.title}")`);
  check(tags.artist === 'Aura Testi', `tag artist (attuale: "${tags.artist}")`);
  check(tags.album === 'Il Test di Mezzanotte', `tag album (attuale: "${tags.album}")`);
  check(tags.track === '1/3', `tag track (attuale: "${tags.track}")`);
  check(tags.TLEN === String(Math.round((joinedDur ?? 0) * 1000)), `tag TLEN (attuale: "${tags.TLEN}")`);

  // ffprobe vede la copertina?
  const hasCover = (() => {
    try {
      const out = execFileSync(FFPROBE, ['-v', 'error', '-select_streams', 'v', '-show_streams', '-of', 'json', `${TMP}/tagged.mp3`]).toString();
      const data = JSON.parse(out) as { streams?: Array<{ codec_name?: string; disposition?: Record<string, number> }> };
      return !!data.streams?.some((s) => s.codec_name === 'png' && s.disposition?.attached_pic === 1);
    } catch {
      return false;
    }
  })();
  check(hasCover, 'copertina APIC visibile come attached_pic');

  // il tagged file decodifica ancora bene
  const taggedOk = (() => {
    try {
      execFileSync(FFMPEG, ['-v', 'error', '-i', `${TMP}/tagged.mp3`, '-f', 'null', '-'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();
  check(taggedOk, 'file taggato decodificabile senza errori');

  rmSync(TMP, { recursive: true, force: true });

  if (failures > 0) {
    console.error(`\n${failures} assertion fallite.`);
    process.exit(1);
  }
  console.log('\nTutti i test MP3 superati. ✓');
}

void main();
