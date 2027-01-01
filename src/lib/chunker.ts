export interface TextChunk {
  index: number;
  text: string;
  charCount: number;
}

/**
 * Divide il testo in blocchi per il TTS, preferendo i confini paragrafo/frase.
 * maxChars deve essere <= del limite del provider (default sicuro ElevenLabs: 2500).
 */
export function splitTextIntoChunks(text: string, maxChars: number): TextChunk[] {
  const cleaned = normalizeText(text);
  if (!cleaned) return [];

  const hardMax = Math.max(200, maxChars);
  const paragraphs = cleaned.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);

  const units: string[] = [];
  for (const para of paragraphs) {
    if (para.length <= hardMax) {
      units.push(para);
      continue;
    }
    const sentences = splitIntoSentences(para);
    for (const sentence of sentences) {
      if (sentence.length <= hardMax) {
        units.push(sentence);
      } else {
        units.push(...hardSplit(sentence, hardMax));
      }
    }
  }

  // Unisce le unità piccole in blocchi fino a maxChars
  const chunks: string[] = [];
  let current = '';

  const pushCurrent = () => {
    const t = current.trim();
    if (t) chunks.push(t);
    current = '';
  };

  for (const unit of units) {
    if (!unit.trim()) continue;
    if (!current) {
      current = unit;
      continue;
    }
    const candidate = current + '\n\n' + unit;
    if (candidate.length <= hardMax) {
      current = candidate;
    } else {
      pushCurrent();
      if (unit.length > hardMax) {
        const parts = hardSplit(unit, hardMax);
        for (let i = 0; i < parts.length - 1; i++) chunks.push(parts[i].trim());
        current = parts[parts.length - 1] || '';
      } else {
        current = unit;
      }
    }
  }
  pushCurrent();

  return chunks.map((text, i) => ({
    index: i,
    text,
    charCount: text.length,
  }));
}

function normalizeText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[\t\f\v]+/g, ' ')
    .replace(/ +/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitIntoSentences(text: string): string[] {
  const parts: string[] = [];
  const re = /([^.!?…]+[.!?…]+(?:(?=["')\]]\s)|(?=\s)|$)|[^.!?…]+$)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const s = match[0].trim();
    if (s) parts.push(s);
  }
  if (parts.length === 0 && text.trim()) return [text.trim()];
  // Unisce virgolette/parentesi rimaste sole con la frase precedente
  const merged: string[] = [];
  for (const p of parts) {
    if (merged.length > 0 && /^[”"')\]]+$/.test(p)) {
      merged[merged.length - 1] += p;
    } else {
      merged.push(p);
    }
  }
  return merged;
}

function hardSplit(text: string, maxChars: number): string[] {
  const result: string[] = [];
  let remaining = text.trim();
  while (remaining.length > maxChars) {
    let cut = remaining.lastIndexOf(' ', maxChars);
    if (cut < Math.floor(maxChars * 0.5)) {
      cut = remaining.lastIndexOf('\n', maxChars);
    }
    if (cut < Math.floor(maxChars * 0.5)) {
      cut = maxChars;
    }
    const part = remaining.slice(0, cut).trim();
    if (part) result.push(part);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) result.push(remaining);
  return result;
}
