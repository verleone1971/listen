// Genera un EPUB di test in /tmp/test-book.epub (usato dai test e dall'E2E).
// Uso: npx tsx scripts/make-test-epub.ts [output]

import JSZip from 'jszip';
import { writeFileSync } from 'node:fs';

const COVER_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABgCAIAAAAip+O/AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAp0lEQVR4nO3PQQ0AIBDAsNODJETg/4kIHg3JkgnoZp39dcMFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWPHYB5fSxS+J0/zkAAAAASUVORK5CYII=';

function paragraphs(prefix: string, count: number, wordsPerPara: number): string {
  const words = ['notte', 'vento', 'silenzio', 'sussurro', 'ombra', 'luce', 'pietra', 'acqua', 'fuoco', 'montagna', 'strada', 'ricordo', 'voce', 'porta', 'finestra', 'tempo', 'cuore', 'stella', 'mare', 'nebbia'];
  const out: string[] = [];
  let seed = 42 + prefix.length;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let i = 0; i < count; i++) {
    const ws: string[] = [];
    for (let w = 0; w < wordsPerPara; w++) {
      ws.push(words[Math.floor(rnd() * words.length)]);
    }
    out.push(`<p>${prefix} ${ws.join(' ')}.</p>`);
  }
  return out.join('\n');
}

async function main() {
  const out = process.argv[2] || '/tmp/test-book.epub';
  const zip = new JSZip();

  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file('META-INF/container.xml', `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`);

  zip.file('OEBPS/content.opf', `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="it">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:12345678-1234-1234-1234-123456789abc</dc:identifier>
    <dc:title>Il Test di Mezzanotte</dc:title>
    <dc:creator>Aura Testi</dc:creator>
    <dc:language>it</dc:language>
    <dc:date>2021-05-12</dc:date>
    <meta property="dcterms:modified">2021-05-12T00:00:00Z</meta>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="css" href="style.css" media-type="text/css"/>
    <item id="cover-img" href="cover.png" media-type="image/png" properties="cover-image"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch3" href="ch3.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
    <itemref idref="ch3"/>
  </spine>
</package>`);

  zip.file('OEBPS/nav.xhtml', `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Indice</title></head>
<body>
  <nav epub:type="toc" id="toc">
    <ol>
      <li><a href="ch1.xhtml">Sacerdoti e pirati</a></li>
      <li><a href="ch2.xhtml">La baia segreta</a></li>
      <li><a href="ch3.xhtml">Copyright</a></li>
    </ol>
  </nav>
  <nav epub:type="landmarks" hidden="">
    <ol>
      <li><a epub:type="bodymatter" href="ch1.xhtml">Inizio</a></li>
    </ol>
  </nav>
</body>
</html>`);

  zip.file('OEBPS/toc.ncx', `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="urn:uuid:12345678-1234-1234-1234-123456789abc"/>
  </head>
  <docTitle><text>Il Test di Mezzanotte</text></docTitle>
  <navMap>
    <navPoint id="n1" playOrder="1"><navLabel><text>Sacerdoti e pirati</text></navLabel><content src="ch1.xhtml"/></navPoint>
    <navPoint id="n2" playOrder="2"><navLabel><text>La baia segreta</text></navLabel><content src="ch2.xhtml"/></navPoint>
    <navPoint id="n3" playOrder="3"><navLabel><text>Copyright</text></navLabel><content src="ch3.xhtml"/></navPoint>
  </navMap>
</ncx>`);

  // Capitolo 1: pattern numero + titolo, testo lungo (≈2 blocchi)
  zip.file('OEBPS/ch1.xhtml', `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>1. Sacerdoti e pirati</title><link rel="stylesheet" href="style.css"/></head>
<body>
  <div class="chapter">
    <div class="chapter-number">1</div>
    <h1 class="chapter-title">Sacerdoti e pirati</h1>
    ${paragraphs('La notte copriva', 60, 40)}
  </div>
</body>
</html>`);

  // Capitolo 2: heading classico, medio
  zip.file('OEBPS/ch2.xhtml', `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>La baia segreta</title></head>
<body>
  <h2>La baia segreta</h2>
  ${paragraphs('Il vento girava', 15, 30)}
</body>
</html>`);

  // Capitolo 3: copyright (deve essere deselezionato dalle euristiche)
  zip.file('OEBPS/ch3.xhtml', `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Copyright</title></head>
<body>
  <h2>Copyright</h2>
  <p>© 2021 Aura Testi. Tutti i diritti riservati. Nessuna parte di questo libro può essere riprodotta senza autorizzazione.</p>
  <p>ISBN 978-88-000-0000-0</p>
</body>
</html>`);

  zip.file('OEBPS/style.css', 'body { font-family: serif; }');
  zip.file('OEBPS/cover.png', COVER_PNG_B64, { base64: true });

  const buf = await zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/epub+zip',
    compression: 'DEFLATE',
  });
  writeFileSync(out, buf);
  console.log(`EPUB di test scritto: ${out} (${buf.length} byte)`);
}

void main();
