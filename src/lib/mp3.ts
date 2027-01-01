// Utility MP3 pure-JS (nessuna dipendenza, nessun server):
// - rimozione header ID3v2 e frame Xing/LAME dai chunk prima della concatenazione
//   (i frame Xing intermedi sono validi solo per il file originale e possono
//   causare stime di durata errate o micro-glitch nei player)
// - calcolo della durata esatta leggendo i frame MPEG (funziona anche con VBR)
// - scrittura di tag ID3v2.3 completi (titolo, autore, album, traccia, genere,
//   anno, durata TLEN e copertina APIC) sui MP3 per capitolo

// ---------------------------------------------------------------------------
// Tabelle MPEG
// ---------------------------------------------------------------------------

// Bitrate Layer III in kbps: [free, 32, 40, ...]; indice 0 = free, 15 = non valido
const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
// [versionIdx][srIdx]: versionIdx 0 = MPEG2.5, 1 = riservato, 2 = MPEG2, 3 = MPEG1
const SAMPLE_RATES: number[][] = [
  [11025, 12000, 8000],
  [0, 0, 0],
  [22050, 24000, 16000],
  [44100, 48000, 32000],
];

export interface MpegFrame {
  offset: number;
  length: number;
  versionIdx: number; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
  layer: number; // 1=Layer III
  sampleRate: number;
  bitrateKbps: number;
  mono: boolean;
  samplesPerFrame: number;
  hasCrc: boolean;
}

function parseFrameHeader(u8: Uint8Array, offset: number): MpegFrame | null {
  if (offset + 4 > u8.length) return null;
  const b0 = u8[offset];
  const b1 = u8[offset + 1];
  const b2 = u8[offset + 2];
  const b3 = u8[offset + 3];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

  const versionIdx = (b1 >> 3) & 3;
  const layerBits = (b1 >> 1) & 3;
  if (versionIdx === 1 || layerBits === 0) return null;
  if (layerBits !== 1) return null; // solo Layer III

  const hasCrc = (b1 & 1) === 0; // bit protection: 0 = CRC presente
  const bitrateIdx = (b2 >> 4) & 0xf;
  const srIdx = (b2 >> 2) & 3;
  if (bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) return null;

  const sampleRate = SAMPLE_RATES[versionIdx][srIdx];
  if (!sampleRate) return null;

  const bitrateKbps = versionIdx === 3 ? BITRATES_V1_L3[bitrateIdx] : BITRATES_V2_L3[bitrateIdx];
  if (!bitrateKbps) return null;

  const padding = (b2 >> 1) & 1;
  const mono = ((b3 >> 6) & 3) === 3;
  const samplesPerFrame = versionIdx === 3 ? 1152 : 576;
  const coef = versionIdx === 3 ? 144 : 72;
  const length = Math.floor((coef * bitrateKbps * 1000) / sampleRate) + padding;
  if (length < 24) return null; // header Minimo plausibile

  return { offset, length, versionIdx, layer: layerBits, sampleRate, bitrateKbps, mono, samplesPerFrame, hasCrc };
}

/** Primo frame MPEG del file (dopo un eventuale ID3v2). */
function findFirstFrame(u8: Uint8Array): MpegFrame | null {
  let start = id3v2Size(u8);
  // cerca il sync nei primi 64 KB
  const limit = Math.min(u8.length, start + 65536);
  while (start < limit) {
    const frame = parseFrameHeader(u8, start);
    if (frame) return frame;
    // avanza di 1 alla ricerca del sync successivo
    let next = -1;
    for (let i = start; i < limit - 1; i++) {
      if (u8[i] === 0xff && (u8[i + 1] & 0xe0) === 0xe0) { next = i; break; }
    }
    if (next < 0) return null;
    start = next;
    const f = parseFrameHeader(u8, start);
    if (f) return f;
    start++;
  }
  return null;
}

/** Dimensione (in byte) dell'header ID3v2 iniziale, 0 se assente. */
export function id3v2Size(u8: Uint8Array): number {
  if (u8.length > 10 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
    const size = ((u8[6] & 0x7f) << 21) | ((u8[7] & 0x7f) << 14) | ((u8[8] & 0x7f) << 7) | (u8[9] & 0x7f);
    const total = 10 + size;
    if (total <= u8.length) return total;
  }
  return 0;
}

/** Rimuove l'eventuale header ID3v2 iniziale. */
export function stripId3v2(u8: Uint8Array): Uint8Array {
  const size = id3v2Size(u8);
  if (size === 0) return u8;
  return u8.subarray(size);
}

/**
 * Rimuove il frame Xing/LAME "Info" in testa (se presente).
 * Quel frame contiene un header VBR valido solo per il file originale:
 * dopo la concatenazione andrebbe a segnalare durate/frame sbagliati.
 */
export function stripLeadingXingFrame(u8: Uint8Array): Uint8Array {
  const stripped = stripId3v2(u8);
  const frame = parseFrameHeader(stripped, 0);
  if (!frame) return stripped;

  // offset dei dati (dove cercare il tag Xing/Info)
  const sideInfoLen = frame.versionIdx === 3 ? (frame.mono ? 17 : 32) : (frame.mono ? 9 : 17);
  const dataOffset = 4 + (frame.hasCrc ? 2 : 0) + sideInfoLen;
  if (dataOffset + 4 > stripped.length) return stripped;

  const tag = String.fromCharCode(stripped[dataOffset], stripped[dataOffset + 1], stripped[dataOffset + 2], stripped[dataOffset + 3]);
  if (tag !== 'Xing' && tag !== 'Info') return stripped;

  const cut = frame.offset + frame.length;
  if (cut < stripped.length) return stripped.subarray(cut);
  return stripped;
}

/**
 * Concatena chunk MP3 rimuovendo da OGNI chunk header ID3v2 e frame Xing,
 * così da ottenere un flusso MPEG pulito e uniforme.
 */
export function concatMp3(chunks: Uint8Array[]): Uint8Array {
  const cleaned = chunks.map((c) => stripLeadingXingFrame(c));
  const total = cleaned.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of cleaned) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/**
 * Durata esatta in secondi: cammina tutti i frame e somma i campioni
 * (accurata anche per VBR, a differenza di una stima dal peso del file).
 */
export function mp3DurationSec(u8: Uint8Array): number | null {
  const start = id3v2Size(u8);
  let offset = start;
  let totalSamples = 0;
  let sampleRate = 0;
  let resyncs = 0;

  while (offset + 4 <= u8.length) {
    const frame = parseFrameHeader(u8, offset);
    if (!frame) {
      // prova a resyncare sul successivo sync byte
      let next = -1;
      for (let i = offset + 1; i < u8.length - 1; i++) {
        if (u8[i] === 0xff && (u8[i + 1] & 0xe0) === 0xe0) { next = i; break; }
      }
      if (next < 0) break;
      resyncs++;
      if (resyncs > 32) break; // troppa spazzatura: fermati
      offset = next;
      const f = parseFrameHeader(u8, offset);
      if (!f) { offset++; continue; }
      sampleRate = f.sampleRate;
      totalSamples += f.samplesPerFrame;
      offset += f.length;
      continue;
    }
    sampleRate = frame.sampleRate;
    totalSamples += frame.samplesPerFrame;
    offset += frame.length;
  }

  if (!sampleRate || totalSamples === 0) return null;
  return totalSamples / sampleRate;
}

// ---------------------------------------------------------------------------
// Scrittura ID3v2.3
// ---------------------------------------------------------------------------

export interface Id3Tags {
  title: string;
  artist?: string;
  album?: string;
  track?: number;
  totalTracks?: number;
  genre?: string;
  year?: string;
  tlenMs?: number; // durata esatta (TLEN)
  cover?: { mime: string; data: Uint8Array };
}

function textEncode(text: string): Uint8Array {
  // UTF-16LE con BOM (encoding 1 in ID3v2.3, massima compatibilità)
  const withBom = '\ufeff' + text;
  const out = new Uint8Array(withBom.length * 2);
  for (let i = 0; i < withBom.length; i++) {
    const code = withBom.charCodeAt(i);
    out[i * 2] = code & 0xff;
    out[i * 2 + 1] = code >> 8;
  }
  return out;
}

function makeTextFrame(id: string, value: string | undefined): Uint8Array | null {
  if (!value) return null;
  // encoding 1 = UTF-16 con BOM
  const text = textEncode(value);
  const payload = new Uint8Array(1 + text.length);
  payload[0] = 1;
  payload.set(text, 1);
  return frameHeader(id, payload);
}

function makeNumericTextFrame(id: string, value: string): Uint8Array | null {
  if (!value) return null;
  // i frame numerici usano ISO-8859-1 (encoding 0): più piccoli e universalmente letti
  const ascii = new Uint8Array(value.length + 1);
  ascii[0] = 0;
  for (let i = 0; i < value.length; i++) ascii[i + 1] = value.charCodeAt(i) & 0xff;
  return frameHeader(id, ascii);
}

function makeApicFrame(cover: { mime: string; data: Uint8Array }): Uint8Array {
  // encoding(1) + mime\0 + picture type(1) + descr\0 + dati
  const mimeBytes = new TextEncoder().encode(cover.mime);
  const size = 1 + mimeBytes.length + 1 + 1 + 1 + cover.data.length;
  const payload = new Uint8Array(size);
  let p = 0;
  payload[p++] = 0; // ISO-8859-1 per descrizione
  payload.set(mimeBytes, p); p += mimeBytes.length;
  payload[p++] = 0;
  payload[p++] = 0x03; // front cover
  payload[p++] = 0; // descrizione vuota
  payload.set(cover.data, p);
  return frameHeader('APIC', payload);
}

function frameHeader(id: string, payload: Uint8Array): Uint8Array {
  const payloadLen = payload.length;
  const out = new Uint8Array(10 + payloadLen);
  out[0] = id.charCodeAt(0);
  out[1] = id.charCodeAt(1);
  out[2] = id.charCodeAt(2);
  out[3] = id.charCodeAt(3);
  // ID3v2.3: dimensione frame = uint32 BE classica (non synchsafe)
  out[4] = (payloadLen >>> 24) & 0xff;
  out[5] = (payloadLen >>> 16) & 0xff;
  out[6] = (payloadLen >>> 8) & 0xff;
  out[7] = payloadLen & 0xff;
  out[8] = 0; // flags
  out[9] = 0;
  out.set(payload, 10);
  return out;
}

/** Scrive un tag ID3v2.3 completo e lo antepone al flusso MP3 (senza ID3 preesistenti). */
export function tagMp3(mp3Stream: Uint8Array, tags: Id3Tags): Uint8Array {
  const frames: Uint8Array[] = [];

  const push = (f: Uint8Array | null) => { if (f) frames.push(f); };

  push(makeTextFrame('TIT2', tags.title));
  push(makeTextFrame('TPE1', tags.artist));
  push(makeTextFrame('TALB', tags.album));
  if (tags.track != null) {
    const tr = tags.totalTracks != null ? `${tags.track}/${tags.totalTracks}` : String(tags.track);
    push(makeNumericTextFrame('TRCK', tr));
  }
  push(makeTextFrame('TCON', tags.genre || 'Audiobook'));
  if (tags.year) push(makeNumericTextFrame('TYER', tags.year));
  if (tags.tlenMs != null && tags.tlenMs > 0) push(makeNumericTextFrame('TLEN', String(Math.round(tags.tlenMs))));
  if (tags.cover) {
    try { frames.push(makeApicFrame(tags.cover)); } catch { /* copertina opzionale */ }
  }

  let bodyLen = 0;
  for (const f of frames) bodyLen += f.length;
  const body = new Uint8Array(bodyLen);
  let pos = 0;
  for (const f of frames) { body.set(f, pos); pos += f.length; }

  const header = new Uint8Array(10);
  header[0] = 0x49; header[1] = 0x44; header[2] = 0x33; // "ID3"
  header[3] = 3; // v2.3
  header[4] = 0;
  header[5] = 0;
  // dimensione synchsafe
  header[6] = (bodyLen >> 21) & 0x7f;
  header[7] = (bodyLen >> 14) & 0x7f;
  header[8] = (bodyLen >> 7) & 0x7f;
  header[9] = bodyLen & 0x7f;

  const clean = stripId3v2(mp3Stream);
  const out = new Uint8Array(header.length + body.length + clean.length);
  out.set(header, 0);
  out.set(body, header.length);
  out.set(clean, header.length + body.length);
  return out;
}
