// Test del parser EPUB (con polyfill DOMParser via linkedom, solo per i test
// in Node: nel browser si usa il DOMParser nativo).
// Uso: npx tsx scripts/test-epub.ts

import { parseHTML } from 'linkedom';
import { readFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';

// polyfill DOMParser per Node
(globalThis as unknown as { DOMParser: unknown }).DOMParser = class {
  parseFromString(html: string, _type: string) {
    return parseHTML(html).document;
  }
};

async function main() {
  const epubPath = '/tmp/test-book.epub';
  if (!existsSync(epubPath)) {
    execSync('npx tsx scripts/make-test-epub.ts', { stdio: 'inherit', cwd: process.cwd() });
  }

  const { parseEpub } = await import('../src/lib/epub.ts');
  const buffer = readFileSync(epubPath);
  const book = await parseEpub(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer, 'test-book.epub');

  let failures = 0;
  const check = (cond: boolean, label: string) => {
    if (cond) {
      console.log(`  ✓ ${label}`);
    } else {
      failures++;
      console.error(`  ✗ ${label}`);
    }
  };

  console.log('Parser EPUB:');
  check(book.title === 'Il Test di Mezzanotte', `titolo (attuale: "${book.title}")`);
  check(book.author === 'Aura Testi', `autore (attuale: "${book.author}")`);
  check(book.language === 'it', `lingua (attuale: "${book.language}")`);
  check(book.year === '2021', `anno da dc:date (attuale: "${book.year}")`);
  check(!!book.coverDataUrl?.startsWith('data:image/png;base64,'), 'copertina estratta come data URL PNG');

  check(book.chapters.length === 3, `3 capitoli (attuali: ${book.chapters.length})`);
  const [ch1, ch2, ch3] = book.chapters;

  check(ch1?.title === '1. Sacerdoti e pirati' || ch1?.title === 'Sacerdoti e pirati', `titolo capitolo 1 dal pattern numero+titolo (attuale: "${ch1?.title}")`);
  check(ch2?.title === 'La baia segreta', `titolo capitolo 2 dal TOC/heading (attuale: "${ch2?.title}")`);
  check(ch3?.title === 'Copyright', `titolo capitolo 3 (attuale: "${ch3?.title}")`);

  check(ch1.selected === true, 'capitolo 1 selezionato di default');
  check(ch2.selected === true, 'capitolo 2 selezionato di default');
  check(ch3.selected === false, 'capitolo copyright deselezionato dalle euristiche');

  check((ch1?.blocks?.length ?? 0) >= 2, `capitolo 1 diviso in più blocchi (attuali: ${ch1?.blocks?.length})`);
  check(ch1.blocks.every((b) => b.charCount === b.text.length), 'charCount coerente col testo');
  check(ch1.blocks.every((b) => b.charCount <= 2500), 'tutti i blocchi entro 2500 caratteri');

  // il testo TTS non deve contenere il titolo due volte
  const titleOccurrences = ch1.text.toLowerCase().split('sacerdoti e pirati').length - 1;
  check(titleOccurrences === 1, `titolo presente una sola volta nel testo (presenze: ${titleOccurrences})`);

  if (failures > 0) {
    console.error(`\n${failures} assertion fallite.`);
    process.exit(1);
  }
  console.log('\nTutti i test EPUB superati. ✓');
}

void main();
