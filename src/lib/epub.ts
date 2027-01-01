import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import type { Book, Chapter, ChapterBlock } from './types';
import { splitTextIntoChunks } from './chunker';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  textNodeName: '#text',
  trimValues: false,
});

/** Parsing EPUB interamente nel browser (nessun server). */
export async function parseEpub(buffer: ArrayBuffer, fileName?: string): Promise<Book> {
  const zip = await JSZip.loadAsync(buffer);

  const containerXml = await readZipText(zip, 'META-INF/container.xml');
  if (!containerXml) {
    throw new Error('EPUB non valido: manca META-INF/container.xml');
  }
  const container = xmlParser.parse(containerXml);
  const rootfilePath = findRootfilePath(container);
  if (!rootfilePath) {
    throw new Error('EPUB non valido: impossibile trovare il file OPF (rootfile).');
  }

  const opfXml = await readZipText(zip, rootfilePath);
  if (!opfXml) {
    throw new Error(`EPUB non valido: file OPF non trovato (${rootfilePath}).`);
  }
  const opf = xmlParser.parse(opfXml);

  const opfDir = posixDirname(rootfilePath);
  const pkg = opf.package || opf;
  const metadata = pkg.metadata || {};
  const manifest = normalizeArray(pkg.manifest?.item);
  const spine = normalizeArray(pkg.spine?.itemref);

  const title = extractText(metadata.title) || fileName?.replace(/\.epub$/i, '') || 'Senza titolo';
  const author = extractText(metadata.creator) || undefined;
  const languageRaw = extractText(metadata.language) || 'it';
  const language = normalizeLang(languageRaw);
  const year = extractYear(metadata.date);

  // Manifest
  const manifestById = new Map<string, ManifestItem>();
  for (const item of manifest) {
    const id = str(item['@_id']);
    const href = str(item['@_href']);
    if (!id || !href) continue;
    manifestById.set(id, {
      id,
      href,
      mediaType: str(item['@_media-type']) || '',
      properties: str(item['@_properties']) || '',
    });
  }

  const coverDataUrl = await extractCover(zip, opfDir, metadata, manifestById);

  const tocTitles = await extractTocTitles(zip, opfDir, manifestById, spine, pkg);
  const landmarkTypes = await extractLandmarkTypes(zip, opfDir, manifestById);

  const chapters: Chapter[] = [];
  let index = 0;

  const spineRefs = spine.length > 0
    ? spine.map((s) => str(s['@_idref'])).filter(Boolean)
    : Array.from(manifestById.values())
        .filter((m) => isHtmlMedia(m.mediaType, m.href))
        .map((m) => m.id);

  for (const idref of spineRefs) {
    const item = manifestById.get(idref);
    if (!item) continue;
    if (!isHtmlMedia(item.mediaType, item.href)) continue;

    const props = item.properties.split(/\s+/).filter(Boolean);
    if (props.includes('nav')) continue;

    const hrefPath = resolveHref(opfDir, item.href);
    const html = await readZipText(zip, hrefPath);
    if (!html) continue;

    const extracted = extractChapterText(html);
    const text = extracted.text.trim();
    if (!text) continue;

    if (looksLikeTocPage(text, html)) continue;

    index += 1;
    const tocTitle = lookupTocTitle(tocTitles, hrefPath, item.href);
    const chapterTitle = pickBestChapterTitle({
      tocTitle,
      headingTitle: extracted.title,
      bodyText: text,
      fallbackIndex: index,
    });

    const contentType = landmarkTypes.get(normalizePathForMatch(hrefPath))
      || detectSemanticContentType(html)
      || 'unknown';
    const selectedByDefault = shouldSelectByDefault(chapterTitle, text, contentType);
    const ttsText = includeChapterTitle(chapterTitle, text);
    const blocks: ChapterBlock[] = splitTextIntoChunks(ttsText, 2500).map((b, i) => ({
      id: uuid(),
      index: i + 1,
      text: b.text,
      charCount: b.charCount,
      selected: selectedByDefault,
    }));

    chapters.push({
      id: uuid(),
      index,
      title: chapterTitle,
      contentType,
      text: ttsText,
      charCount: ttsText.length,
      selected: selectedByDefault,
      blocks,
    });
  }

  chapters.forEach((c, i) => {
    c.index = i + 1;
    if (/^Capitolo \d+$/.test(c.title)) {
      c.title = `Capitolo ${i + 1}`;
    }
  });

  if (chapters.length === 0) {
    throw new Error("Nessun testo leggibile trovato nell'EPUB. Il file potrebbe essere protetto da DRM o non contenere testo.");
  }

  const totalChars = chapters.reduce((sum, c) => sum + c.charCount, 0);

  return {
    id: uuid(),
    title,
    author,
    language,
    coverDataUrl,
    year,
    totalChars,
    chapterCount: chapters.length,
    chapters,
  };
}

// ---------------------------------------------------------------------------
// Piccole utilità POSIX (sostituiscono node:path.posix)
// ---------------------------------------------------------------------------

function posixDirname(p: string): string {
  const clean = p.replace(/\/+$/, '');
  const i = clean.lastIndexOf('/');
  if (i < 0) return '';
  return clean.slice(0, i);
}

function posixNormalize(p: string): string {
  const isAbs = p.startsWith('/');
  const parts: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!isAbs) parts.push('..');
      continue;
    }
    parts.push(seg);
  }
  return (isAbs ? '/' : '') + parts.join('/');
}

function posixJoin(dir: string, rel: string): string {
  if (!dir) return rel;
  return `${dir}/${rel}`;
}

function uuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'b-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
}

// ---------------------------------------------------------------------------
// OPF / container
// ---------------------------------------------------------------------------

interface ManifestItem {
  id: string;
  href: string;
  mediaType: string;
  properties: string;
}

function str(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  return '';
}

function normalizeArray<T>(v: T | T[] | undefined | null): T[] {
  if (Array.isArray(v)) return v;
  if (v == null) return [];
  return [v];
}

function extractText(v: unknown): string {
  if (typeof v === 'string') return cleanInline(v);
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) {
    for (const item of v) {
      const t = extractText(item);
      if (t) return t;
    }
    return '';
  }
  if (v && typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    if (typeof obj['#text'] === 'string') return cleanInline(obj['#text']);
    for (const val of Object.values(obj)) {
      if (typeof val === 'string') return cleanInline(val);
    }
  }
  return '';
}

function extractYear(v: unknown): string | undefined {
  const raw = extractText(v);
  if (!raw) return undefined;
  const m = raw.match(/(\d{4})/);
  return m ? m[1] : undefined;
}

function cleanInline(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function normalizeLang(lang: string): string {
  const l = lang.trim().toLowerCase().replace('_', '-');
  if (!l) return 'it';
  return l;
}

function findRootfilePath(container: unknown): string | null {
  const c = container as Record<string, unknown>;
  const rootfiles = (c?.container as Record<string, unknown>)?.rootfiles;
  if (!rootfiles) return null;
  const rf = (rootfiles as Record<string, unknown>).rootfile;
  const arr = normalizeArray(rf as Record<string, unknown>);
  for (const item of arr) {
    const fullPath = str((item as Record<string, unknown>)?.['@_full-path']);
    const mediaType = str((item as Record<string, unknown>)?.['@_media-type']);
    if (fullPath && (!mediaType || mediaType.includes('opf'))) return fullPath;
  }
  if (arr.length > 0) {
    const fullPath = str((arr[0] as Record<string, unknown>)?.['@_full-path']);
    if (fullPath) return fullPath;
  }
  return null;
}

function resolveHref(opfDir: string, href: string): string {
  const clean = href.split('#')[0].split('?')[0];
  const decoded = decodeURIComponentSafe(clean);
  if (!opfDir) return posixNormalize(decoded);
  return posixNormalize(posixJoin(opfDir, decoded));
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

async function readZipText(zip: JSZip, filePath: string): Promise<string | null> {
  let file = zip.file(filePath);
  if (!file) {
    const alt = filePath.replace(/^\//, '');
    file = zip.file(alt);
  }
  if (!file) {
    const lower = filePath.toLowerCase();
    const found = Object.keys(zip.files).find((k) => k.toLowerCase() === lower);
    if (found) file = zip.file(found);
  }
  if (!file || file.dir) return null;
  return await file.async('string');
}

async function readZipBytes(zip: JSZip, filePath: string): Promise<Uint8Array | null> {
  let file = zip.file(filePath);
  if (!file) {
    const lower = filePath.toLowerCase();
    const found = Object.keys(zip.files).find((k) => k.toLowerCase() === lower);
    if (found) file = zip.file(found);
  }
  if (!file || file.dir) return null;
  return new Uint8Array(await file.async('arraybuffer'));
}

function isHtmlMedia(mediaType: string, href: string): boolean {
  const mt = mediaType.toLowerCase();
  if (mt.includes('html') || mt.includes('xhtml')) return true;
  const ext = href.toLowerCase().split('.').pop();
  return ext === 'xhtml' || ext === 'html' || ext === 'htm';
}

function normalizePathForMatch(p: string): string {
  return posixNormalize(p).replace(/^\//, '').toLowerCase();
}

function lookupTocTitle(tocTitles: Map<string, string>, hrefPath: string, rawHref: string): string | undefined {
  const candidates = [
    hrefPath,
    rawHref.split('#')[0].split('?')[0],
    decodeURIComponentSafe(rawHref.split('#')[0].split('?')[0]),
  ];
  for (const c of candidates) {
    const t = tocTitles.get(normalizePathForMatch(c));
    if (t) return t;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// TOC (NCX EPUB2 / nav EPUB3)
// ---------------------------------------------------------------------------

async function extractTocTitles(
  zip: JSZip,
  opfDir: string,
  manifestById: Map<string, ManifestItem>,
  spine: Array<Record<string, unknown>>,
  pkg: Record<string, unknown>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();

  const spineTocId = str((pkg.spine as Record<string, unknown> | undefined)?.['@_toc']);
  if (spineTocId) {
    const ncxItem = manifestById.get(spineTocId);
    if (ncxItem) {
      const ncxPath = resolveHref(opfDir, ncxItem.href);
      const ncxXml = await readZipText(zip, ncxPath);
      if (ncxXml) parseNcxTitles(ncxXml, posixDirname(ncxPath), out);
    }
  }

  if (out.size === 0) {
    for (const item of manifestById.values()) {
      if (item.mediaType.includes('ncx') || item.href.toLowerCase().endsWith('.ncx')) {
        const ncxPath = resolveHref(opfDir, item.href);
        const ncxXml = await readZipText(zip, ncxPath);
        if (ncxXml) parseNcxTitles(ncxXml, posixDirname(ncxPath), out);
        if (out.size > 0) break;
      }
    }
  }

  const navItem = Array.from(manifestById.values()).find((m) => m.properties.split(/\s+/).includes('nav'));
  if (navItem) {
    const navPath = resolveHref(opfDir, navItem.href);
    const navHtml = await readZipText(zip, navPath);
    if (navHtml) parseNavTitles(navHtml, posixDirname(navPath), out);
  }

  return out;
}

function parseNcxTitles(ncxXml: string, ncxDir: string, out: Map<string, string>): void {
  try {
    const ncx = xmlParser.parse(ncxXml);
    const navMap = (ncx.ncx || ncx)?.navMap;
    if (!navMap) return;
    const points = normalizeArray((navMap as Record<string, unknown>).navPoint) as Array<Record<string, unknown>>;
    walkNcxPoints(points, ncxDir, out);
  } catch {
    // ignore
  }
}

function walkNcxPoints(points: Array<Record<string, unknown>>, ncxDir: string, out: Map<string, string>): void {
  for (const point of points) {
    const label = point.navLabel as Record<string, unknown> | undefined;
    const text = extractText(label?.text);
    const content = point.content as Record<string, unknown> | undefined;
    const src = str(content?.['@_src']);
    if (src) {
      const href = resolveHref(ncxDir, src);
      const key = normalizePathForMatch(href);
      if (text && key && !out.has(key)) out.set(key, sanitizeTitle(text));
    }
    const children = normalizeArray(point.navPoint) as Array<Record<string, unknown>>;
    if (children.length > 0) walkNcxPoints(children, ncxDir, out);
  }
}

function parseNavTitles(navHtml: string, navDir: string, out: Map<string, string>): void {
  try {
    const document = parseHtml(navHtml);
    let navEl: Element | null = null;
    const navs = Array.from(document.querySelectorAll('nav'));
    for (const n of navs) {
      const epubType = getEpubType(n);
      if (epubType.includes('toc')) { navEl = n; break; }
    }
    if (!navEl && navs.length > 0) navEl = navs[0];
    if (!navEl) return;

    const links = Array.from(navEl.querySelectorAll('a'));
    for (const a of links) {
      const hrefAttr = a.getAttribute('href') || '';
      if (!hrefAttr) continue;
      const text = normalizeWhitespace(a.textContent || '');
      if (!text) continue;
      const href = resolveHref(navDir, hrefAttr);
      const key = normalizePathForMatch(href);
      if (key && !out.has(key)) out.set(key, sanitizeTitle(text));
    }
  } catch {
    // ignore
  }
}

function sanitizeTitle(title: string): string {
  const t = normalizeWhitespace(title).replace(/^["'“”«»]+|["'“”«»]+$/g, '').trim();
  if (!t) return 'Senza titolo';
  if (t.length > 140) return t.slice(0, 137).trimEnd() + '...';
  return t;
}

// ---------------------------------------------------------------------------
// Titoli dei capitoli
// ---------------------------------------------------------------------------

function isGenericChapterTitle(title: string): boolean {
  const t = title.trim().toLowerCase();
  if (!t) return true;
  return (
    /^(capitolo|chapter|chap\.?|parte|part|sezione|section|libro|book)\s+[0-9ivxlcdm]+$/i.test(t) ||
    /^[0-9ivxlcdm]+$/.test(t) ||
    /^capitolo\s+\d+$/i.test(t)
  );
}

function pickBestChapterTitle(params: {
  tocTitle?: string;
  headingTitle?: string | null;
  bodyText: string;
  fallbackIndex: number;
}): string {
  const toc = params.tocTitle ? sanitizeTitle(params.tocTitle) : '';
  const heading = params.headingTitle ? sanitizeTitle(params.headingTitle) : '';
  const guess = guessTitleFromText(params.bodyText);

  const tocGeneric = !toc || isGenericChapterTitle(toc);
  const headingGeneric = !heading || isGenericChapterTitle(heading);

  if (heading && !headingGeneric && tocGeneric) return heading;
  if (toc && !tocGeneric) return toc;
  if (toc && heading && !headingGeneric) return heading;
  if (heading) return heading;
  if (toc) return toc;
  if (guess) return sanitizeTitle(guess);
  return `Capitolo ${params.fallbackIndex}`;
}

function guessTitleFromText(text: string): string | null {
  const firstLine = text.split(/\n+/).map((s) => s.trim()).find(Boolean);
  if (!firstLine) return null;
  if (firstLine.length > 0 && firstLine.length <= 90) {
    const words = firstLine.split(/\s+/).length;
    if (words <= 14) return firstLine;
  }
  return null;
}

function includeChapterTitle(title: string, text: string): string {
  const cleanTitle = sanitizeTitle(title);
  const firstLine = text.split(/\n+/).map((line) => line.trim()).find(Boolean) || '';
  const titleNorm = normalizeForCompare(cleanTitle);
  const firstNorm = normalizeForCompare(firstLine);

  if (titleNorm && firstNorm && (firstNorm === titleNorm || firstNorm.startsWith(`${titleNorm} `))) {
    return text;
  }
  const spokenTitle = /[.!?:;…]$/.test(cleanTitle) ? cleanTitle : `${cleanTitle}.`;
  return text ? `${spokenTitle}\n\n${text}` : spokenTitle;
}

// ---------------------------------------------------------------------------
// Landmarks / semantica EPUB3
// ---------------------------------------------------------------------------

async function extractLandmarkTypes(
  zip: JSZip,
  opfDir: string,
  manifestById: Map<string, ManifestItem>,
): Promise<Map<string, Chapter['contentType']>> {
  const out = new Map<string, Chapter['contentType']>();
  const navItem = Array.from(manifestById.values()).find((m) => m.properties.split(/\s+/).includes('nav'));
  if (!navItem) return out;

  const navPath = resolveHref(opfDir, navItem.href);
  const navHtml = await readZipText(zip, navPath);
  if (!navHtml) return out;
  try {
    const document = parseHtml(navHtml);
    const navDir = posixDirname(navPath);
    for (const nav of Array.from(document.querySelectorAll('nav'))) {
      const navType = getEpubType(nav);
      if (!navType.includes('landmarks')) continue;
      for (const link of Array.from(nav.querySelectorAll('a'))) {
        const href = link.getAttribute('href') || '';
        const type = getEpubType(link);
        const contentType = contentTypeFromTokens(type);
        if (!href || !contentType) continue;
        const key = normalizePathForMatch(resolveHref(navDir, href));
        if (key && !out.has(key)) out.set(key, contentType);
      }
    }
  } catch {
    // Landmarks sono opzionali
  }
  return out;
}

function getEpubType(element: Element): string[] {
  const raw = element.getAttribute('epub:type')
    || element.getAttributeNS('http://www.idpf.org/2007/ops', 'type')
    || '';
  return raw.toLowerCase().split(/\s+/).filter(Boolean);
}

function contentTypeFromTokens(tokens: string[]): Chapter['contentType'] | undefined {
  if (tokens.some((t) => ['toc', 'doc-toc', 'page-list', 'landmarks'].includes(t))) return 'navigation';
  if (tokens.some((t) => ['bibliography', 'doc-bibliography', 'index', 'doc-index', 'glossary', 'doc-glossary', 'endnotes', 'doc-endnotes', 'footnotes', 'doc-footnote', 'references'].includes(t))) return 'reference';
  if (tokens.some((t) => ['frontmatter', 'preface', 'doc-preface', 'foreword', 'doc-foreword', 'dedication', 'doc-dedication', 'titlepage', 'copyright-page'].includes(t))) return 'front-matter';
  if (tokens.includes('backmatter')) return 'back-matter';
  if (tokens.includes('bodymatter')) return 'main';
  return undefined;
}

function detectSemanticContentType(html: string): Chapter['contentType'] | undefined {
  try {
    const document = parseHtml(html);
    const tokens = Array.from(document.querySelectorAll('[epub\\:type], [role]'))
      .flatMap((element) => [
        ...getEpubType(element),
        (element.getAttribute('role') || '').toLowerCase(),
      ]);
    return contentTypeFromTokens(tokens);
  } catch {
    return undefined;
  }
}

function shouldSelectByDefault(
  title: string,
  text: string,
  contentType: Chapter['contentType'] = 'unknown',
): boolean {
  if (contentType === 'navigation' || contentType === 'reference' || contentType === 'front-matter') return false;
  if (contentType === 'back-matter') {
    if (!/^(appendice|appendix)\b/i.test(title.trim())) return false;
  }
  if (contentType === 'main') return text.length >= 40;

  const t = title.toLowerCase().trim();
  const junkPatterns = [
    /^(copertina|cover|indice|sommario|table of contents|contents|toc)(\b|[\s:.-])/,
    /^(colophon|copyright|diritti|ringraziamenti|acknowledg(e)?ments?)(\b|[\s:.-])/,
    /^(dedica|dedication|frontespizio|title page|pagina del titolo)(\b|[\s:.-])/,
    /^(bibliografia|bibliography|note|notes|endnotes|footnotes|glossario|glossary|indice analitico|index)(\b|[\s:.-])/,
    /^(about the author|l'autore|l’autore|sull'autore|sull’autore)$/,
  ];
  if (junkPatterns.some((p) => p.test(t))) return false;
  if (text.length < 40) return false;
  if (text.length < 200 && /copyright|tutti i diritti|all rights reserved|isbn/i.test(text)) return false;
  return true;
}

function looksLikeTocPage(text: string, html: string): boolean {
  const lines = text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  if (lines.length < 6) return false;
  const shortLines = lines.filter((l) => l.length <= 60).length;
  const shortRatio = shortLines / lines.length;

  const lowerHtml = html.toLowerCase();
  const linkCount = (lowerHtml.match(/<a\b/g) || []).length;
  const textLen = text.length;

  if (linkCount >= 8 && textLen < 2500 && shortRatio > 0.6) return true;
  if (linkCount >= 15 && shortRatio > 0.5) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Copertina
// ---------------------------------------------------------------------------

async function extractCover(
  zip: JSZip,
  opfDir: string,
  metadata: Record<string, unknown>,
  manifestById: Map<string, ManifestItem>,
): Promise<string | undefined> {
  try {
    let coverId: string | undefined;

    const metas = normalizeArray(metadata.meta as Record<string, unknown>);
    for (const m of metas) {
      const name = str((m as Record<string, unknown>)?.['@_name']).toLowerCase();
      if (name === 'cover') {
        coverId = str((m as Record<string, unknown>)?.['@_content']);
        break;
      }
    }

    let coverItem: ManifestItem | undefined;
    if (coverId) coverItem = manifestById.get(coverId);
    if (!coverItem) {
      coverItem = Array.from(manifestById.values()).find((m) => m.properties.split(/\s+/).includes('cover-image'));
    }
    if (!coverItem) {
      coverItem = Array.from(manifestById.values()).find((m) =>
        m.mediaType.startsWith('image/') && /cover/i.test(m.id + ' ' + m.href),
      );
    }
    if (!coverItem) return undefined;

    const coverPath = resolveHref(opfDir, coverItem.href);
    const buf = await readZipBytes(zip, coverPath);
    if (!buf || buf.length === 0) return undefined;
    // Limita la dimensione (evita data URL enormi)
    if (buf.length > 500 * 1024) return undefined;
    const mime = coverItem.mediaType || guessImageMime(coverItem.href);
    return `data:${mime};base64,${bytesToBase64(buf)}`;
  } catch {
    return undefined;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } | null {
  const m = dataUrl.match(/^data:([a-zA-Z0-9./+-]+);base64,(.+)$/);
  if (!m) return null;
  const binary = atob(m[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { mime: m[1], bytes };
}

function guessImageMime(href: string): string {
  const ext = href.toLowerCase().split('.').pop();
  if (ext === 'png') return 'image/png';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'svg') return 'image/svg+xml';
  return 'image/jpeg';
}

// ---------------------------------------------------------------------------
// Estrazione testo capitolo
// ---------------------------------------------------------------------------

function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

interface ExtractedChapter {
  title: string | null;
  text: string;
}

function extractChapterText(html: string): ExtractedChapter {
  const document = parseHtml(html);

  const removeSelectors = [
    'script', 'style', 'noscript', 'svg', 'img', 'picture', 'figure img',
    'nav', 'aside', 'footer', 'header[role="banner"]',
    '[role="doc-pagebreak"]', '[epub\\:type~="pagebreak"]', '[epub\\:type="pagebreak"]',
    '[aria-hidden="true"]',
  ];
  for (const sel of removeSelectors) {
    try {
      document.querySelectorAll(sel).forEach((el) => el.remove());
    } catch {
      // selettore non supportato, salta
    }
  }

  try {
    document.querySelectorAll('[class*="pagenum"], [class*="page-num"], [class*="pageNum"], [epub\\:type~="pagenum"]').forEach((el) => {
      const t = (el.textContent || '').trim();
      if (t.length < 20) el.remove();
    });
  } catch { /* ignore */ }

  try {
    document.querySelectorAll('br').forEach((br) => {
      br.replaceWith(document.createTextNode('\n'));
    });
  } catch { /* ignore */ }

  // --- Titolo ---
  let title: string | null = null;

  const heading = document.querySelector('h1, h2, h3, h4, h5, h6');
  if (heading) {
    title = normalizeWhitespace(heading.textContent || '');
  }

  if (!title) {
    const candidates = Array.from(document.querySelectorAll(
      '[class*="heading"], [class*="title"], [class*="titolo"], [class*="chapter"], [class*="intestazione"]'
    ));
    const short = candidates
      .map((el) => normalizeWhitespace(el.textContent || ''))
      .filter((t) => t.length > 0 && t.length <= 120);
    if (short.length === 1) {
      title = short[0];
    } else if (short.length >= 2) {
      const first = short[0];
      const second = short[1];
      if (isChapterNumberLike(first) && !isChapterNumberLike(second) && second.length <= 100) {
        title = `${first}. ${second}`;
      } else {
        title = first;
      }
    }
  }

  if (title && title.length > 140) title = title.slice(0, 137).trimEnd() + '...';
  if (!title) title = null;

  const body = document.body || document.documentElement;

  const blocks: string[] = [];
  const blockTags = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'pre', 'td', 'th', 'dt', 'dd', 'figcaption', 'caption']);

  const pushBlock = (text: string, tag: string) => {
    const normalized = normalizeBlockText(text);
    if (!normalized) return;
    if (/^[\d\s\-–—.]+$/.test(normalized) && normalized.length < 12) return;

    if (/^h[1-6]$/.test(tag)) {
      blocks.push(/[.!?:;…]$/.test(normalized) ? normalized : normalized + '.');
    } else {
      blocks.push(normalized);
    }
  };

  const walker = (node: Node) => {
    if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
    const el = node as Element;
    const tag = el.tagName?.toLowerCase();
    if (!tag) return;

    const ariaHidden = el.getAttribute?.('aria-hidden');
    if (ariaHidden === 'true') return;

    if (blockTags.has(tag)) {
      pushBlock(el.textContent || '', tag);
      return;
    }

    const containerTags = new Set(['div', 'section', 'article', 'main', 'header']);
    if (containerTags.has(tag)) {
      const hasBlockChild = Array.from(el.children).some((child) => {
        const ctag = (child as Element).tagName?.toLowerCase() || '';
        return blockTags.has(ctag) || containerTags.has(ctag) || ctag === 'table' || ctag === 'ul' || ctag === 'ol';
      });
      if (!hasBlockChild) {
        const directText = normalizeBlockText(el.textContent || '');
        if (directText) {
          pushBlock(directText, tag);
          return;
        }
      }
    }

    for (const child of Array.from(el.childNodes)) {
      walker(child);
    }
  };

  const hasStructuredContent = body.querySelector('p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, table, div, section, article');
  if (hasStructuredContent) {
    walker(body);
  } else {
    const raw = body.textContent || '';
    const parts = raw
      .split(/\n\s*\n+/)
      .map((s) => normalizeBlockText(s))
      .filter(Boolean);
    blocks.push(...parts);
  }

  if (blocks.length === 0) {
    const raw = normalizeBlockText(body.textContent || '');
    if (raw) blocks.push(raw);
  }

  const deduped: string[] = [];
  for (const b of blocks) {
    const prev = deduped[deduped.length - 1];
    if (!prev || prev !== b) deduped.push(b);
  }

  if (!title && deduped.length > 0) {
    const first = deduped[0].replace(/[.!?…:]+$/, '').trim();
    const second = deduped[1]?.replace(/[.!?…:]+$/, '').trim() || '';
    if (isChapterNumberLike(first) && second && second.length <= 100 && !isChapterNumberLike(second)) {
      title = `${first}. ${second}`;
    } else if (first.length > 0 && first.length <= 80 && first.split(/\s+/).length <= 12) {
      const looksLikeTitle = !/[,:;]$/.test(first) && !/\b(che|di|e|il|la|un|una|ma|per|con|nel|della|dei|delle|gli|le|lo)\b$/i.test(first);
      if (looksLikeTitle && (deduped.length > 1 || first.length <= 40)) {
        title = first;
      }
    }
  }

  if (title) {
    const tNorm = normalizeForCompare(title);
    let removed = 0;
    while (deduped.length > 0 && removed < 2) {
      const bNorm = normalizeForCompare(deduped[0]);
      if (!bNorm) { deduped.shift(); continue; }
      if (bNorm === tNorm || tNorm.includes(bNorm) || bNorm.includes(tNorm)) {
        if (deduped[0].length <= 160) {
          deduped.shift();
          removed++;
          continue;
        }
      }
      if (removed === 0 && isChapterNumberLike(deduped[0].replace(/[.!?…:]+$/, '').trim()) && tNorm.startsWith(normalizeForCompare(deduped[0]))) {
        deduped.shift();
        removed++;
        continue;
      }
      break;
    }
  }

  if (title && deduped.length > 0 && deduped[0].length > 160) {
    deduped[0] = stripTitlePrefixFromBlock(deduped[0], title);
  }

  if (deduped.length > 1) {
    const a = normalizeForCompare(deduped[0]);
    const b = normalizeForCompare(deduped[1]);
    if (a && a === b) deduped.shift();
  }

  const text = deduped.join('\n\n').trim();
  return { title: title ? sanitizeTitle(title) : null, text };
}

function isChapterNumberLike(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  if (/^[0-9]{1,4}$/.test(t)) return true;
  if (/^[ivxlcdm]{1,12}$/i.test(t)) return true;
  if (/^(capitolo|chapter|parte|part|libro|book)\s+[0-9ivxlcdm]+$/i.test(t)) return true;
  return false;
}

function normalizeForCompare(s: string): string {
  return s
    .toLowerCase()
    .replace(/[.!?…:;,"'“”«»()\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTitlePrefixFromBlock(block: string, title: string): string {
  const lines = block.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return block;

  const titleNorm = normalizeForCompare(title);
  if (!titleNorm) return block;

  if (lines.length >= 3) {
    const first = lines[0];
    const second = lines[1];
    if (isChapterNumberLike(first.replace(/[.!?…:]+$/, '').trim())) {
      const combined = normalizeForCompare(`${first} ${second}`);
      if (combined === titleNorm || titleNorm.includes(combined) || combined.includes(titleNorm)) {
        return lines.slice(2).join('\n\n').trim() || block;
      }
    }
  }

  const firstNorm = normalizeForCompare(lines[0]);
  if (firstNorm && (firstNorm === titleNorm || titleNorm === firstNorm)) {
    return lines.slice(1).join('\n\n').trim() || block;
  }

  if (firstNorm && titleNorm.includes(firstNorm) && lines[0].length <= 120) {
    if (lines.length >= 3) {
      const combined2 = normalizeForCompare(`${lines[0]} ${lines[1]}`);
      if (combined2 === titleNorm || titleNorm.includes(combined2)) {
        return lines.slice(2).join('\n\n').trim() || block;
      }
    }
    return lines.slice(1).join('\n\n').trim() || block;
  }

  return block;
}

function normalizeWhitespace(s: string): string {
  return s
    .replace(/\u00a0/g, ' ')
    .replace(/[\t\r\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/ {2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeBlockText(s: string): string {
  return s
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/ {2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
