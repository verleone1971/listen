import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Book,
  ElevenLabsModel,
  ElevenLabsVoice,
  SynthesisJob,
  TtsProvider,
  VoiceSettings,
} from './lib/types';
import { DEFAULT_VOICE_SETTINGS, OPENROUTER_DEFAULT_MODEL } from './lib/types';
import { parseEpub } from './lib/epub';
import { listElevenLabsModels, listElevenLabsVoices, synthesize } from './lib/providers';
import * as keyStore from './lib/keys';
import * as db from './lib/storage';
import type { StoredJob } from './lib/storage';
import { jobRunner, resumeJob } from './lib/jobRunner';
import {
  getOpenRouterKeyStatuses,
  OPENROUTER_DAILY_LIMIT,
  synthesizeOpenRouter,
  type OpenRouterKeyStatus,
} from './lib/openRouterPool';
import { buildZip, slugify } from './lib/zip';
import { buildM4b, type FfmpegProgress } from './lib/m4b';
import { PasswordGate } from './gate/PasswordGate';
import { isUnlocked, lock } from './gate/auth';

const PREVIEW_TEXT = "Ciao! Questa è un'anteprima della voce selezionata per il tuo audiolibro.";

const M4B_BITRATES = [
  { value: '48k', label: '48 kbps (più piccolo)' },
  { value: '64k', label: '64 kbps (consigliato)' },
  { value: '96k', label: '96 kbps' },
  { value: '128k', label: '128 kbps (migliore)' },
];

type Notice = { kind: 'success' | 'error' | 'info'; text: string } | null;

export function App() {
  const [unlocked, setUnlocked] = useState(() => isUnlocked());

  if (!unlocked) {
    return <PasswordGate onUnlocked={() => setUnlocked(true)} />;
  }
  return <MainApp onLock={() => setUnlocked(false)} />;
}

// ---------------------------------------------------------------------------
// App principale (dopo lo sblocco)
// ---------------------------------------------------------------------------

function MainApp({ onLock }: { onLock: () => void }) {
  // --- chiavi API (solo storage locale) ---
  const [hasElevenKey, setHasElevenKey] = useState(false);
  const [orKeys, setOrKeys] = useState<OpenRouterKeyStatus[]>([]);
  const hasOpenRouterKey = orKeys.length > 0;
  const orRemainingTotal = orKeys.reduce((n, k) => n + k.remaining, 0);
  const [rememberKeys, setRememberKeys] = useState(true);
  const [elevenKeyInput, setElevenKeyInput] = useState('');
  const [openRouterKeyInput, setOpenRouterKeyInput] = useState('');
  const [configBusy, setConfigBusy] = useState(false);
  const [configNotice, setConfigNotice] = useState<Notice>(null);

  const [selectedProvider, setSelectedProvider] = useState<TtsProvider>('elevenlabs');

  // --- campione vocale (OpenRouter) ---
  const [voiceRefName, setVoiceRefName] = useState('');
  const [voiceRefPresent, setVoiceRefPresent] = useState(false);
  const [voiceRefTranscript, setVoiceRefTranscript] = useState('');

  // --- libro ---
  const [book, setBook] = useState<Book | null>(null);
  const [parseBusy, setParseBusy] = useState(false);
  const [parseNotice, setParseNotice] = useState<Notice>(null);

  // --- voci/modelli ElevenLabs ---
  const [voices, setVoices] = useState<ElevenLabsVoice[]>([]);
  const [models, setModels] = useState<ElevenLabsModel[]>([]);
  const [voicesBusy, setVoicesBusy] = useState(false);
  const [voicesNotice, setVoicesNotice] = useState<Notice>(null);

  const [selectedVoiceId, setSelectedVoiceId] = useState('');
  const [selectedModelId, setSelectedModelId] = useState('eleven_multilingual_v2');
  const [settings, setSettings] = useState<VoiceSettings>({ ...DEFAULT_VOICE_SETTINGS });
  const [voiceFilter, setVoiceFilter] = useState('');

  // --- job ---
  const [job, setJob] = useState<SynthesisJob | null>(null);
  const [jobBusy, setJobBusy] = useState(false);
  const [jobNotice, setJobNotice] = useState<Notice>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [storedJobs, setStoredJobs] = useState<StoredJob[]>([]);
  const [storageUse, setStorageUse] = useState('');

  // --- M4B ---
  const [m4bBusy, setM4bBusy] = useState(false);
  const [m4bProgress, setM4bProgress] = useState<FfmpegProgress | null>(null);
  const [m4bBitrate, setM4bBitrate] = useState('64k');

  // --- UI capitoli ---
  const [expandedChapters, setExpandedChapters] = useState<Set<string>>(new Set());
  const [budgetChars, setBudgetChars] = useState<number>(10000);
  const [expandedBlocks, setExpandedBlocks] = useState<Set<string>>(new Set());
  const [splitPoints, setSplitPoints] = useState<Record<string, number>>({});
  const splitPointsRef = useRef<Record<string, number>>({});
  const bootstrappedRef = useRef(false);

  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const chapterUrlsRef = useRef<Map<string, string>>(new Map());
  const [chapterUrls, setChapterUrls] = useState<Record<string, string>>({});

  const getApiKey = useCallback((provider: TtsProvider): string | undefined => {
    return keyStore.getKey(provider === 'openrouter' ? 'openrouter' : 'elevenlabs');
  }, []);

  const refreshOrKeys = useCallback(async () => {
    try {
      setOrKeys(await getOpenRouterKeyStatuses());
    } catch { /* storage non disponibile: lascia lo stato precedente */ }
  }, []);

  // aggiorna i contatori giornalieri mentre la pagina è aperta (anche durante un job)
  useEffect(() => {
    void refreshOrKeys();
    const id = window.setInterval(() => void refreshOrKeys(), 10000);
    return () => window.clearInterval(id);
  }, [refreshOrKeys]);

  const refreshStoredJobs = useCallback(async () => {
    const all = await db.listStoredJobs();
    setStoredJobs(all);
    setStorageUse(await db.storageEstimate());
  }, []);

  // --- bootstrap: chiavi, campione vocale, job salvati ---
  useEffect(() => {
    if (bootstrappedRef.current) return;
    bootstrappedRef.current = true;

    const state = keyStore.loadKeyState();
    setHasElevenKey(!!state.elevenlabs);
    setRememberKeys(state.remember);

    void (async () => {
      const ref = await db.getCurrentVoiceRef();
      if (ref) {
        setVoiceRefPresent(true);
        setVoiceRefName(ref.name);
        setVoiceRefTranscript(ref.transcript || '');
      }

      // i job "running" sono stati interrotti dalla chiusura della pagina → paused
      const all = await db.listStoredJobs();
      let changed = false;
      for (const s of all) {
        if (s.job.status === 'running' || s.job.status === 'queued') {
          s.job.status = 'paused';
          s.job.updatedAt = new Date().toISOString();
          for (const ch of s.job.chapters) {
            if (ch.status === 'running' || ch.status === 'queued') ch.status = 'paused';
          }
          await db.saveStoredJob(s);
          changed = true;
        }
      }
      setStoredJobs(changed ? await db.listStoredJobs() : all);
      setStorageUse(await db.storageEstimate());

      // se c'è un job non completato, mostralo come corrente
      const pending = all.find((s) => s.job.status === 'paused' || s.job.status === 'error');
      if (pending) setJob(pending.job);
    })();
  }, []);

  // auto-carica voci/modelli se la chiave ElevenLabs c'è già
  useEffect(() => {
    if (hasElevenKey && voices.length === 0 && !voicesBusy) {
      void loadVoicesAndModels();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasElevenKey]);

  // iscrizione agli aggiornamenti del runner
  useEffect(() => {
    if (unsubscribeRef.current) {
      unsubscribeRef.current();
      unsubscribeRef.current = null;
    }
    if (!job?.id) return;
    const unsub = jobRunner.subscribe(job.id, (updated) => {
      setJob({ ...updated });
    });
    unsubscribeRef.current = unsub;
    return () => {
      unsub();
      if (unsubscribeRef.current === unsub) unsubscribeRef.current = null;
    };
  }, [job?.id]);

  // URL audio dei capitoli completati (per il player inline)
  useEffect(() => {
    if (!job) return;
    const doneIds = job.chapters.filter((c) => c.status === 'done').map((c) => c.chapterId);
    let canceled = false;
    void (async () => {
      const next: Record<string, string> = {};
      for (const id of doneIds) {
        const existing = chapterUrlsRef.current.get(id);
        if (existing) {
          next[id] = existing;
          continue;
        }
        const audio = await db.getChapterAudio(job.id, id);
        if (audio && !canceled) {
          const url = URL.createObjectURL(audio.blob);
          chapterUrlsRef.current.set(id, url);
          next[id] = url;
        }
      }
      // revoca gli URL non più necessari
      for (const [id, url] of chapterUrlsRef.current) {
        if (!next[id]) {
          URL.revokeObjectURL(url);
          chapterUrlsRef.current.delete(id);
        }
      }
      if (!canceled) setChapterUrls(next);
    })();
    return () => { canceled = true; };
  }, [job?.id, job?.updatedAt]);

  // ------------------------------------------------------------------
  // Chiavi API
  // ------------------------------------------------------------------

  const saveElevenKey = async () => {
    setConfigBusy(true);
    setConfigNotice(null);
    try {
      keyStore.setKey('elevenlabs', elevenKeyInput || undefined, rememberKeys);
      setHasElevenKey(!!elevenKeyInput.trim());
      setElevenKeyInput('');
      setConfigNotice({
        kind: 'success',
        text: elevenKeyInput.trim() ? 'Chiave ElevenLabs salvata in questo browser.' : 'Chiave ElevenLabs rimossa.',
      });
      if (!elevenKeyInput.trim()) {
        setVoices([]);
        setModels([]);
      }
    } catch (err) {
      setConfigNotice({ kind: 'error', text: errMsg(err) });
    } finally {
      setConfigBusy(false);
    }
  };

  const saveOpenRouterKey = async () => {
    const value = openRouterKeyInput.trim();
    if (!value) {
      setConfigNotice({ kind: 'error', text: 'Inserisci una API key OpenRouter da aggiungere.' });
      return;
    }
    setConfigBusy(true);
    setConfigNotice(null);
    try {
      if (keyStore.getKeys('openrouter').includes(value)) {
        setConfigNotice({ kind: 'error', text: 'Questa chiave OpenRouter è già presente.' });
        return;
      }
      keyStore.addOpenRouterKey(value, rememberKeys);
      setOpenRouterKeyInput('');
      await refreshOrKeys();
      setConfigNotice({
        kind: 'success',
        text: `Chiave OpenRouter aggiunta in questo browser. Chiavi configurate: ${keyStore.getKeys('openrouter').length}.`,
      });
    } catch (err) {
      setConfigNotice({ kind: 'error', text: errMsg(err) });
    } finally {
      setConfigBusy(false);
    }
  };

  const deleteOpenRouterKey = async (key: string) => {
    setConfigBusy(true);
    setConfigNotice(null);
    try {
      keyStore.removeOpenRouterKey(key);
      await refreshOrKeys();
      setConfigNotice({ kind: 'success', text: 'Chiave OpenRouter rimossa.' });
    } catch (err) {
      setConfigNotice({ kind: 'error', text: errMsg(err) });
    } finally {
      setConfigBusy(false);
    }
  };

  const toggleRememberKeys = async (remember: boolean) => {
    setRememberKeys(remember);
    keyStore.setRemember(remember);
  };

  const loadVoicesAndModels = useCallback(async () => {
    const apiKey = keyStore.getKey('elevenlabs');
    if (!apiKey) {
      setVoicesNotice({ kind: 'error', text: 'Inserisci prima la chiave ElevenLabs.' });
      return;
    }
    setVoicesBusy(true);
    setVoicesNotice(null);
    try {
      const [voicesRes, modelsRes] = await Promise.all([
        listElevenLabsVoices(apiKey),
        listElevenLabsModels(apiKey),
      ]);
      setVoices(voicesRes);
      setModels(modelsRes);
      setSelectedModelId((prev) => {
        if (prev && modelsRes.some((m) => m.modelId === prev)) return prev;
        const preferred = modelsRes.find((m) => m.modelId === 'eleven_multilingual_v2');
        return preferred?.modelId || modelsRes[0]?.modelId || prev;
      });
      setVoicesNotice({ kind: 'success', text: `Caricate ${voicesRes.length} voci e ${modelsRes.length} modelli.` });
    } catch (err) {
      setVoicesNotice({ kind: 'error', text: errMsg(err) });
    } finally {
      setVoicesBusy(false);
    }
  }, []);

  // ------------------------------------------------------------------
  // Campione vocale
  // ------------------------------------------------------------------

  const onVoiceRefChange = async (file: File | null) => {
    if (!file) return;
    const accepted = new Set(['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/ogg', 'audio/webm', 'audio/flac', 'audio/x-flac']);
    let mime = (file.type || '').split(';')[0].trim().toLowerCase();
    if (!accepted.has(mime)) {
      setVoicesNotice({ kind: 'error', text: 'Formato audio non supportato. Usa WAV, MP3, M4A, OGG, WebM o FLAC.' });
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setVoicesNotice({ kind: 'error', text: 'Il campione supera 20 MB.' });
      return;
    }
    if (mime === 'audio/x-wav' || mime === 'audio/wave') mime = 'audio/wav';
    if (mime === 'audio/mp3') mime = 'audio/mpeg';
    if (mime === 'audio/x-m4a' || mime === 'audio/m4a') mime = 'audio/mp4';
    if (mime === 'audio/x-flac') mime = 'audio/flac';

    await db.setCurrentVoiceRef({ blob: file, mimeType: mime, name: file.name, transcript: voiceRefTranscript });
    setVoiceRefPresent(true);
    setVoiceRefName(file.name);
    setVoicesNotice({ kind: 'success', text: 'Campione vocale salvato in questo browser. Verrà inviato a OpenRouter insieme ai testi da sintetizzare.' });
  };

  const saveVoiceRefTranscript = async (text: string) => {
    setVoiceRefTranscript(text);
    const ref = await db.getCurrentVoiceRef();
    if (ref) {
      await db.setCurrentVoiceRef({ ...ref, transcript: text });
    }
  };

  const removeVoiceRef = async () => {
    await db.setCurrentVoiceRef(undefined);
    setVoiceRefPresent(false);
    setVoiceRefName('');
    setVoiceRefTranscript('');
    setVoicesNotice({ kind: 'info', text: 'Campione rimosso. I job già creati conservano la propria copia per poter riprendere la generazione.' });
  };

  // ------------------------------------------------------------------
  // EPUB
  // ------------------------------------------------------------------

  const onFileChange = async (file: File | null) => {
    if (!file) return;
    setParseBusy(true);
    setParseNotice(null);
    setBook(null);
    setExpandedChapters(new Set());
    setExpandedBlocks(new Set());
    setSplitPoints({});
    splitPointsRef.current = {};
    try {
      const parsed = await parseEpub(await file.arrayBuffer(), file.name);
      parsed.chapters = parsed.chapters.map((c) => {
        const chapterSelected = c.selected && c.charCount >= 40;
        const blocks = (c.blocks || []).map((b) => ({
          ...b,
          selected: chapterSelected && b.charCount >= 10,
        }));
        return {
          ...c,
          selected: blocks.some((b) => b.selected),
          blocks,
        };
      });
      setBook(parsed);
      const totalBlocks = parsed.chapters.reduce((s, c) => s + (c.blocks?.length || 0), 0);
      setParseNotice({ kind: 'success', text: `EPUB caricato: ${parsed.chapters.length} capitoli, ${totalBlocks} blocchi.` });
    } catch (err) {
      setParseNotice({ kind: 'error', text: errMsg(err) });
    } finally {
      setParseBusy(false);
    }
  };

  // (editing blocchi: identico alla versione precedente)
  const toggleChapter = (chapterId: string) => {
    setBook((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        chapters: prev.chapters.map((c) => {
          if (c.id !== chapterId) return c;
          const anySelected = (c.blocks || []).some((b) => b.selected);
          const nextSelected = !anySelected;
          const blocks = (c.blocks || []).map((b) => ({ ...b, selected: nextSelected }));
          return { ...c, selected: nextSelected, blocks };
        }),
      };
    });
  };

  const selectChapterUpToBudget = (chapterId: string) => {
    const limit = Math.max(0, Math.floor(budgetChars || 0));
    let usedByOthers = 0;
    for (const ch of book?.chapters || []) {
      if (ch.id === chapterId) continue;
      for (const b of ch.blocks || []) {
        if (b.selected) usedByOthers += b.charCount;
      }
    }
    let remaining = Math.max(0, limit - usedByOthers);
    setBook((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        chapters: prev.chapters.map((c) => {
          if (c.id !== chapterId) return c;
          const blocks = (c.blocks || []).map((b) => {
            if (remaining >= b.charCount) {
              remaining -= b.charCount;
              return { ...b, selected: true };
            }
            return { ...b, selected: false };
          });
          return { ...c, blocks, selected: blocks.some((b) => b.selected) };
        }),
      };
    });
  };

  const toggleBlock = (chapterId: string, blockId: string) => {
    setBook((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        chapters: prev.chapters.map((c) => {
          if (c.id !== chapterId) return c;
          const blocks = (c.blocks || []).map((b) => (b.id === blockId ? { ...b, selected: !b.selected } : b));
          return { ...c, blocks, selected: blocks.some((b) => b.selected) };
        }),
      };
    });
  };

  const toggleExpanded = (chapterId: string) => {
    setExpandedChapters((prev) => {
      const next = new Set(prev);
      if (next.has(chapterId)) next.delete(chapterId);
      else next.add(chapterId);
      return next;
    });
  };

  const setAllExpanded = (expanded: boolean) => {
    if (!book) return;
    setExpandedChapters(expanded ? new Set(book.chapters.map((c) => c.id)) : new Set());
  };

  const setAllChapters = (selected: boolean) => {
    setBook((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        chapters: prev.chapters.map((c) => ({
          ...c,
          selected,
          blocks: (c.blocks || []).map((b) => ({ ...b, selected })),
        })),
      };
    });
  };

  const selectUpToBudget = () => {
    const limit = Math.max(0, Math.floor(budgetChars || 0));
    let remaining = limit;
    setBook((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        chapters: prev.chapters.map((c) => {
          const blocks = (c.blocks || []).map((b) => {
            if (remaining >= b.charCount) {
              remaining -= b.charCount;
              return { ...b, selected: true };
            }
            return { ...b, selected: false };
          });
          return { ...c, blocks, selected: blocks.some((b) => b.selected) };
        }),
      };
    });
  };

  const toggleBlockText = (blockId: string) => {
    setExpandedBlocks((prev) => {
      const next = new Set(prev);
      if (next.has(blockId)) next.delete(blockId);
      else next.add(blockId);
      return next;
    });
  };

  const setSplitPoint = (blockId: string, pos: number, max: number) => {
    const clamped = Math.max(1, Math.min(pos, Math.max(1, max - 1)));
    splitPointsRef.current[blockId] = clamped;
    setSplitPoints((prev) => ({ ...prev, [blockId]: clamped }));
  };

  const snapSplitToSentence = (blockId: string, text: string) => {
    const current = splitPointsRef.current[blockId] ?? Math.floor(text.length / 2);
    const window = 220;
    const start = Math.max(1, current - window);
    const end = Math.min(text.length - 1, current + window);
    let best = current;
    let bestDist = Infinity;

    const consider = (i: number) => {
      const dist = Math.abs(i - current);
      const bias = i < current ? 0.5 : 0;
      if (dist + bias < bestDist) {
        bestDist = dist + bias;
        best = i;
      }
    };

    for (let i = start; i <= end; i++) {
      const prev = text[i - 1] || '';
      const next = text[i] || '';
      const isSentenceEnd = ['.', '!', '?', '…'].includes(prev);
      const isBoundary = (isSentenceEnd && (next === ' ' || next === '\n' || next === '\r' || next === '"' || next === "'" || next === '”' || next === '’' || next === ')' || next === ']')) ||
        (prev === '\n' && next !== '\n');
      if (isBoundary) consider(i);
    }

    if (bestDist === Infinity) {
      for (let i = start; i <= end; i++) {
        if (/\s/.test(text[i - 1] || '') && !/\s/.test(text[i] || '')) consider(i);
      }
    }

    setSplitPoint(blockId, best, text.length);
  };

  const updateBlockText = (chapterId: string, blockId: string, text: string) => {
    setBook((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        chapters: prev.chapters.map((ch) => {
          if (ch.id !== chapterId) return ch;
          const blocks = (ch.blocks || []).map((block) =>
            block.id === blockId ? { ...block, text, charCount: text.length } : block,
          );
          const chapterText = blocks.map((block) => block.text).filter(Boolean).join('\n\n');
          return {
            ...ch,
            blocks,
            text: chapterText,
            charCount: chapterText.length,
            selected: blocks.some((block) => block.selected),
          };
        }),
      };
    });
  };

  const splitBlock = (chapterId: string, blockId: string) => {
    setBook((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        chapters: prev.chapters.map((ch) => {
          if (ch.id !== chapterId) return ch;
          const blocks = ch.blocks || [];
          const idx = blocks.findIndex((b) => b.id === blockId);
          if (idx < 0) return ch;
          const block = blocks[idx];
          const rawPos = splitPointsRef.current[blockId] ?? Math.floor(block.text.length / 2);
          const pos = Math.max(1, Math.min(rawPos, block.text.length - 1));
          const leftText = block.text.slice(0, pos).trimEnd();
          const rightText = block.text.slice(pos).trimStart();
          if (!leftText || !rightText) return ch;

          const left = { ...block, id: newBlockId(), text: leftText, charCount: leftText.length, selected: block.selected };
          const right = { ...block, id: newBlockId(), text: rightText, charCount: rightText.length, selected: block.selected };

          const nextBlocks = [...blocks.slice(0, idx), left, right, ...blocks.slice(idx + 1)].map((b, i) => ({
            ...b,
            index: i + 1,
          }));
          const chapterText = nextBlocks.map((b) => b.text).filter(Boolean).join('\n\n');

          return {
            ...ch,
            blocks: nextBlocks,
            text: chapterText,
            charCount: chapterText.length,
            selected: nextBlocks.some((b) => b.selected),
          };
        }),
      };
    });
  };

  // ------------------------------------------------------------------
  // Anteprima voce
  // ------------------------------------------------------------------

  const onPreviewVoice = async () => {
    if (selectedProvider === 'elevenlabs' && !selectedVoiceId) {
      setVoicesNotice({ kind: 'error', text: 'Seleziona prima una voce.' });
      return;
    }
    const apiKey = getApiKey(selectedProvider);
    if (!apiKey) {
      setVoicesNotice({ kind: 'error', text: `Inserisci prima la chiave ${selectedProvider === 'openrouter' ? 'OpenRouter' : 'ElevenLabs'}.` });
      return;
    }
    setPreviewBusy(true);
    setVoicesNotice(null);
    try {
      let voiceReference: Blob | undefined;
      let voiceRefMime: string | undefined;
      if (selectedProvider === 'openrouter') {
        const ref = await db.getCurrentVoiceRef();
        if (ref) {
          voiceReference = ref.blob;
          voiceRefMime = ref.mimeType;
        }
      }
      const blob = selectedProvider === 'openrouter'
        ? await synthesizeOpenRouter({
          voiceReference,
          voiceReferenceMimeType: voiceRefMime,
          voiceReferenceTranscript: voiceRefTranscript || undefined,
          text: PREVIEW_TEXT,
          modelId: OPENROUTER_DEFAULT_MODEL,
          settings,
        }, new Set(), () => false)
        : await synthesize({
          provider: selectedProvider,
          apiKey,
          voiceReference,
          voiceReferenceMimeType: voiceRefMime,
          text: PREVIEW_TEXT,
          voiceId: selectedVoiceId,
          modelId: selectedModelId,
          outputFormat: 'mp3_44100_128',
          settings,
        });
      void refreshOrKeys();
      const url = URL.createObjectURL(blob);
      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
        previewAudioRef.current.src = url;
        await previewAudioRef.current.play();
      } else {
        const audio = new Audio(url);
        previewAudioRef.current = audio;
        await audio.play();
      }
    } catch (err) {
      setVoicesNotice({ kind: 'error', text: errMsg(err) });
    } finally {
      setPreviewBusy(false);
    }
  };

  // ------------------------------------------------------------------
  // Generazione
  // ------------------------------------------------------------------

  const selectedChapters = useMemo(
    () => (book?.chapters || []).filter((c) => (c.blocks || []).some((b) => b.selected)),
    [book],
  );
  const selectedChars = useMemo(() => {
    let n = 0;
    for (const ch of book?.chapters || []) for (const b of ch.blocks || []) if (b.selected) n += b.charCount;
    return n;
  }, [book]);
  const selectedBlockCount = useMemo(() => {
    let n = 0;
    for (const ch of book?.chapters || []) for (const b of ch.blocks || []) if (b.selected) n++;
    return n;
  }, [book]);

  const onStartJob = async () => {
    if (!book) return;
    if (selectedProvider === 'elevenlabs' && !selectedVoiceId) {
      setJobNotice({ kind: 'error', text: 'Seleziona una voce prima di avviare la generazione.' });
      return;
    }
    const apiKey = getApiKey(selectedProvider);
    if (!apiKey) {
      setJobNotice({ kind: 'error', text: `Inserisci prima la chiave ${selectedProvider === 'openrouter' ? 'OpenRouter' : 'ElevenLabs'}.` });
      return;
    }

    const chaptersToSend = (book.chapters || [])
      .map((c) => ({
        chapterId: c.id,
        index: c.index,
        title: c.title,
        blocks: (c.blocks || [])
          .filter((b) => b.selected && b.text.trim().length > 0)
          .map((b) => ({ id: b.id, index: b.index, text: b.text, charCount: b.charCount })),
      }))
      .filter((c) => c.blocks.length > 0);

    if (chaptersToSend.length === 0) {
      setJobNotice({ kind: 'error', text: 'Seleziona almeno un blocco da convertire.' });
      return;
    }

    setJobBusy(true);
    setJobNotice(null);
    try {
      const jobId = newBlockId();
      const totalChars = chaptersToSend.reduce(
        (sum, c) => sum + c.blocks.reduce((s, b) => s + (b.charCount || b.text.length), 0),
        0,
      );

      let hasVoiceReference = false;
      if (selectedProvider === 'openrouter') {
        const ref = await db.getCurrentVoiceRef();
        if (ref) {
          hasVoiceReference = await db.copyVoiceRefToJob(jobId);
        }
      }

      const now = new Date().toISOString();
      const newJob: SynthesisJob = {
        id: jobId,
        createdAt: now,
        updatedAt: now,
        status: 'queued',
        book: {
          id: book.id,
          title: book.title,
          author: book.author,
          language: book.language,
          coverDataUrl: book.coverDataUrl,
          year: book.year,
          totalChars,
          chapterCount: chaptersToSend.length,
        },
        provider: selectedProvider,
        modelId: selectedProvider === 'openrouter' ? OPENROUTER_DEFAULT_MODEL : selectedModelId,
        voiceId: selectedProvider === 'elevenlabs' ? selectedVoiceId : '',
        voiceName: selectedProvider === 'elevenlabs'
          ? voices.find((v) => v.voiceId === selectedVoiceId)?.name
          : (voiceRefPresent ? (voiceRefName || 'Voce di riferimento') : 'Voce predefinita'),
        hasVoiceReference,
        voiceReferenceTranscript: selectedProvider === 'openrouter' && hasVoiceReference ? voiceRefTranscript.trim() || undefined : undefined,
        outputFormat: selectedProvider === 'openrouter' ? 'mp3' : 'mp3_44100_128',
        settings: { ...settings },
        totalChars,
        doneChars: 0,
        chapters: chaptersToSend.map((c, i) => ({
          chapterId: c.chapterId,
          index: i + 1,
          title: c.title,
          status: 'queued' as const,
          blocksTotal: c.blocks.length,
          blocksDone: 0,
          charCount: c.blocks.reduce((s, b) => s + (b.charCount || b.text.length), 0),
        })),
        m4bStatus: 'idle',
      };

      await db.saveStoredJob({
        job: newJob,
        chapters: chaptersToSend,
      });

      setJob(newJob);
      setJobNotice({ kind: 'info', text: 'Generazione avviata. Tieni aperta questa pagina: puoi metterla in secondo piano.' });
      jobRunner.start(jobId, getApiKey);
      void refreshStoredJobs();
    } catch (err) {
      setJobNotice({ kind: 'error', text: errMsg(err) });
    } finally {
      setJobBusy(false);
    }
  };

  const onPause = () => {
    if (!job) return;
    jobRunner.pause(job.id);
  };
  const onResume = async () => {
    if (!job) return;
    try {
      const updated = await resumeJob(job.id, getApiKey);
      setJob({ ...updated });
    } catch (err) {
      setJobNotice({ kind: 'error', text: errMsg(err) });
    }
  };
  const onCancel = () => {
    if (!job) return;
    jobRunner.cancel(job.id);
  };

  const openStoredJob = (s: StoredJob) => {
    setJob(s.job);
    setJobNotice(null);
  };

  const resumeStoredJob = async (s: StoredJob) => {
    try {
      const updated = await resumeJob(s.job.id, getApiKey);
      setJob({ ...updated });
      void refreshStoredJobs();
    } catch (err) {
      setJobNotice({ kind: 'error', text: errMsg(err) });
    }
  };

  const deleteStoredJobById = async (jobId: string) => {
    await db.deleteStoredJob(jobId);
    if (job?.id === jobId) {
      setJob(null);
      // revoca URL audio
      for (const url of chapterUrlsRef.current.values()) URL.revokeObjectURL(url);
      chapterUrlsRef.current.clear();
      setChapterUrls({});
    }
    void refreshStoredJobs();
    setJobNotice({ kind: 'info', text: 'Job eliminato e spazio liberato.' });
  };

  // ------------------------------------------------------------------
  // Export
  // ------------------------------------------------------------------

  const doneChapterList = (j: SynthesisJob) => j.chapters.filter((c) => c.status === 'done');

  const downloadBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  };

  const onDownloadChapter = async (chapterId: string, index: number, title: string) => {
    if (!job) return;
    const audio = await db.getChapterAudio(job.id, chapterId);
    if (!audio) {
      setJobNotice({ kind: 'error', text: 'Audio capitolo non disponibile.' });
      return;
    }
    downloadBlob(audio.blob, `${String(index).padStart(3, '0')}-${slugify(title)}.mp3`);
  };

  const onExportZip = async () => {
    if (!job) return;
    const completed = doneChapterList(job);
    if (completed.length === 0) return;
    setJobBusy(true);
    setJobNotice({ kind: 'info', text: 'Preparo lo ZIP…' });
    try {
      const stored = await db.getStoredJob(job.id);
      const chapters: Array<{ index: number; title: string; blob: Blob; durationSec?: number; fileName: string }> = [];
      for (const c of completed) {
        const audio = await db.getChapterAudio(job.id, c.chapterId);
        if (!audio) continue;
        chapters.push({
          index: c.index,
          title: c.title,
          blob: audio.blob,
          durationSec: c.durationSec ?? audio.durationSec,
          fileName: `${String(c.index).padStart(3, '0')}-${slugify(c.title)}.mp3`,
        });
      }
      const blob = await buildZip(job, chapters, stored?.chapters ?? []);
      downloadBlob(blob, `${slugify(job.book.title)}-mp3.zip`);
      setJobNotice({ kind: 'success', text: 'ZIP pronto e scaricato.' });
    } catch (err) {
      setJobNotice({ kind: 'error', text: errMsg(err) });
    } finally {
      setJobBusy(false);
    }
  };

  const onExportM4b = async () => {
    if (!job) return;
    const completed = doneChapterList(job);
    if (completed.length === 0) return;
    setM4bBusy(true);
    setM4bProgress(null);
    setJobNotice({ kind: 'info', text: 'Genero M4B…' });
    try {
      const chapters = [];
      for (const c of completed) {
        const audio = await db.getChapterAudio(job.id, c.chapterId);
        if (!audio) continue;
        chapters.push({
          index: c.index,
          title: c.title,
          blob: audio.blob,
          durationSec: c.durationSec ?? audio.durationSec,
        });
      }
      if (chapters.length === 0) throw new Error('Nessun audio capitolo disponibile.');

      const blob = await buildM4b({
        title: job.book.title || 'Audiolibro',
        author: job.book.author,
        year: job.book.year,
        chapters,
        coverDataUrl: job.book.coverDataUrl,
        bitrate: m4bBitrate,
        onProgress: (p) => setM4bProgress(p),
      });

      await db.setJobM4b(job.id, blob);
      downloadBlob(blob, `${slugify(job.book.title)}.m4b`);
      setJob((j) => (j ? { ...j, m4bStatus: 'done', m4bError: undefined } : j));
      setJobNotice({ kind: 'success', text: 'M4B generato e scaricato.' });
    } catch (err) {
      setJob((j) => (j ? { ...j, m4bStatus: 'error', m4bError: errMsg(err) } : j));
      setJobNotice({ kind: 'error', text: errMsg(err) });
    } finally {
      setM4bBusy(false);
      setM4bProgress(null);
    }
  };

  const onDownloadM4b = async () => {
    if (!job) return;
    const blob = await db.getJobM4b(job.id);
    if (!blob) {
      setJobNotice({ kind: 'error', text: 'M4B non trovato: rigeneralo.' });
      return;
    }
    downloadBlob(blob, `${slugify(job.book.title)}.m4b`);
  };

  // ------------------------------------------------------------------
  // Render
  // ------------------------------------------------------------------

  const filteredVoices = useMemo(() => {
    const q = voiceFilter.trim().toLowerCase();
    const list = voices.filter((v) => {
      if (!q) return true;
      const hay = [v.name, v.category, v.description, ...(v.labels ? Object.values(v.labels) : []), ...(v.languages || [])]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
    return list.sort((a, b) => scoreVoice(b) - scoreVoice(a) || a.name.localeCompare(b.name));
  }, [voices, voiceFilter]);

  const progressPct = job && job.totalChars > 0 ? Math.min(100, (job.doneChars / job.totalChars) * 100) : 0;
  const providerKeyPresent = selectedProvider === 'openrouter' ? hasOpenRouterKey : hasElevenKey;
  const hasDoneChapters = !!job && job.chapters.some((c) => c.status === 'done');
  const canWasm = typeof WebAssembly === 'object';

  return (
    <div className="page">
      <header className="hero">
        <div className="hero-inner">
          <p className="eyebrow">Strumento personale</p>
          <h1>Epub <span className="arrow">→</span> Audiolibro</h1>
          <p className="subtitle">
            Carica un EPUB e genera un audiolibro con ElevenLabs oppure OpenRouter. Tutto avviene nel tuo browser.
          </p>
          <div className="hero-badges">
            <span className={`badge ${providerKeyPresent ? 'ok' : 'warn'}`}>
              {selectedProvider === 'openrouter'
                ? (hasOpenRouterKey ? `OpenRouter · ${orKeys.length} chiave/i` : 'Chiave OpenRouter mancante')
                : (hasElevenKey ? 'ElevenLabs configurato' : 'Chiave ElevenLabs mancante')}
            </span>
            <span className={`badge ${canWasm ? 'ok' : 'warn'}`}>
              {canWasm ? 'M4B: ffmpeg nel browser (1° download ~35 MB)' : 'WebAssembly non disponibile'}
            </span>
            <button className="btn small ghost lock-btn" onClick={() => { lock(); onLock(); }}>Blocca</button>
          </div>
        </div>
      </header>

      <main className="container">
        {/* STEP 1: chiavi */}
        <section className="card">
          <div className="card-header">
            <div className="step">1</div>
            <div>
              <h2>Provider e chiavi API</h2>
              <p className="muted">
                Le chiavi restano <strong>solo in questo browser</strong> (storage locale) e vengono inviate
                esclusivamente al provider che scegli. Nessun server le vede: ognuno usa la propria.
              </p>
            </div>
          </div>

          <div className="provider-choice">
            <label className={`provider-option ${selectedProvider === 'elevenlabs' ? 'selected' : ''}`}>
              <input type="radio" name="provider" checked={selectedProvider === 'elevenlabs'} onChange={() => {
                setSelectedProvider('elevenlabs');
                setSelectedModelId('eleven_multilingual_v2');
              }} />
              <span><strong>ElevenLabs</strong><small>Voce dalla libreria del tuo account</small></span>
            </label>
            <label className={`provider-option ${selectedProvider === 'openrouter' ? 'selected' : ''}`}>
              <input type="radio" name="provider" checked={selectedProvider === 'openrouter'} onChange={() => {
                setSelectedProvider('openrouter');
                setSelectedModelId(OPENROUTER_DEFAULT_MODEL);
                setSelectedVoiceId('');
              }} />
              <span><strong>OpenRouter · Fish Audio S3 Pro free</strong><small>Voice cloning opzionale con campione audio</small></span>
            </label>
          </div>

          <label className="checkbox-inline" style={{ marginBottom: 10 }}>
            <input type="checkbox" checked={rememberKeys} onChange={(e) => void toggleRememberKeys(e.target.checked)} />
            Ricorda le chiavi su questo dispositivo (sennò valgono solo per questa sessione)
          </label>

          <div className="key-grid">
            <div className="key-row">
              <label className="field-label">
                Chiave ElevenLabs {hasElevenKey && <span className="muted">(salvata {keyStore.maskKey(keyStore.getKey('elevenlabs'))})</span>}
              </label>
              <div className="row gap wrap">
                <input type="password" className="input grow" placeholder="API key ElevenLabs" value={elevenKeyInput} onChange={(e) => setElevenKeyInput(e.target.value)} />
                <button className="btn" onClick={() => void saveElevenKey()} disabled={configBusy}>
                  {hasElevenKey && !elevenKeyInput ? 'Rimuovi' : 'Salva chiave'}
                </button>
                <button className="btn" onClick={() => void loadVoicesAndModels()} disabled={voicesBusy || !hasElevenKey}>
                  {voicesBusy ? 'Carico…' : 'Ricarica voci/modelli'}
                </button>
              </div>
            </div>
            <div className="key-row">
              <label className="field-label">
                Chiavi OpenRouter {hasOpenRouterKey && <span className="muted">({orKeys.length} salvat{orKeys.length === 1 ? 'a' : 'e'})</span>}
              </label>
              {orKeys.length > 0 && (
                <ul className="key-list">
                  {orKeys.map((k, i) => (
                    <li key={k.fingerprint} className="key-item">
                      <span className="grow">
                        Chiave {i + 1} <span className="muted">{keyStore.maskKey(k.key)}</span> · oggi {k.used}/{OPENROUTER_DAILY_LIMIT} · residue {k.remaining}
                      </span>
                      <button className="btn small danger" onClick={() => void deleteOpenRouterKey(k.key)} disabled={configBusy}>
                        Rimuovi
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="row gap wrap">
                <input type="password" className="input grow" placeholder="Nuova API key OpenRouter" value={openRouterKeyInput} onChange={(e) => setOpenRouterKeyInput(e.target.value)} />
                <button className="btn" onClick={() => void saveOpenRouterKey()} disabled={configBusy || !openRouterKeyInput.trim()}>
                  Aggiungi chiave
                </button>
              </div>
              <p className="hint">
                Ogni chiave consente {OPENROUTER_DAILY_LIMIT} richieste al giorno. Le richieste passano in rotazione alla chiave successiva quando una chiave
                raggiunge il limite o restituisce un errore; il blocco non viene perso e i blocchi già generati vengono saltati. Il contatore si azzera a
                mezzanotte UTC (01:00 in Italia d'inverno, 02:00 d'estate). Il conteggio è locale: i limiti reali li applica OpenRouter.
              </p>
            </div>
          </div>
          {configNotice && <NoticeBox notice={configNotice} />}
          {voicesNotice && <NoticeBox notice={voicesNotice} />}
        </section>

        {/* STEP 2: upload */}
        <section className="card">
          <div className="card-header">
            <div className="step">2</div>
            <div>
              <h2>Importa EPUB</h2>
              <p className="muted">Il file viene analizzato interamente nel tuo browser. Supporto per EPUB standard (non DRM).</p>
            </div>
          </div>

          <div className="upload-row">
            <label className={`upload-box ${parseBusy ? 'busy' : ''}`}>
              <input
                type="file"
                accept=".epub,application/epub+zip"
                disabled={parseBusy}
                onChange={(e) => void onFileChange(e.target.files?.[0] || null)}
              />
              <span className="upload-icon">📚</span>
              <span className="upload-title">{parseBusy ? 'Analisi in corso…' : 'Scegli un file .epub'}</span>
              <span className="upload-sub">oppure trascinalo qui</span>
            </label>

            {book && (
              <div className="book-meta">
                {book.coverDataUrl && <img className="cover" src={book.coverDataUrl} alt="Copertina" />}
                <div>
                  <p className="book-title">{book.title}</p>
                  {book.author && <p className="muted">di {book.author}</p>}
                  <p className="muted small">
                    Lingua: <strong>{book.language}</strong>{book.year ? ` · ${book.year}` : ''} · {book.chapterCount} capitoli · {book.totalChars.toLocaleString('it-IT')} caratteri
                  </p>
                  <p className="muted small">
                    Durata stimata: ~{formatDuration(estimateDurationSec(book.totalChars))}
                  </p>
                </div>
              </div>
            )}
          </div>
          {parseNotice && <NoticeBox notice={parseNotice} />}
        </section>

        {/* STEP 3: capitoli */}
        <section className="card">
          <div className="card-header">
            <div className="step">3</div>
            <div>
              <h2>Capitoli</h2>
              <p className="muted">Seleziona i capitoli da convertire. I capitoli molto corti (indice, colophon) possono essere esclusi.</p>
            </div>
          </div>

          {!book && <p className="muted">Carica un EPUB per vedere i capitoli.</p>}

          {book && (
            <>
              <div className="budget-bar">
                <div className="budget-left">
                  <label className="budget-label" htmlFor="budgetChars">Crediti/caratteri disponibili</label>
                  <input
                    id="budgetChars"
                    className="input budget-input"
                    type="number"
                    min={0}
                    step={500}
                    value={budgetChars}
                    onChange={(e) => setBudgetChars(Number(e.target.value || 0))}
                  />
                  <button className="btn small" onClick={selectUpToBudget}>Seleziona fino al budget</button>
                </div>
                <div className="budget-right">
                  <span className={`budget-pill ${selectedChars > budgetChars && budgetChars > 0 ? 'over' : 'ok'}`}>
                    Selezionati: <strong>{selectedChars.toLocaleString('it-IT')}</strong> / {budgetChars.toLocaleString('it-IT')} caratteri
                  </span>
                  <span className="muted small">{selectedBlockCount} blocchi · {selectedChapters.length} capitoli</span>
                </div>
              </div>
              {budgetChars > 0 && selectedChars > budgetChars && (
                <div className="notice warn" style={{ marginTop: 10 }}>
                  Hai selezionato <strong>{selectedChars.toLocaleString('it-IT')}</strong> caratteri, ma il budget impostato è <strong>{budgetChars.toLocaleString('it-IT')}</strong>.
                  La generazione potrebbe fermarsi per crediti insufficienti (puoi comunque riprendere dopo).
                </div>
              )}

              <div className="row gap wrap space-between" style={{ marginTop: 12 }}>
                <div className="row gap wrap">
                  <button className="btn small" onClick={() => setAllChapters(true)}>Seleziona tutti</button>
                  <button className="btn small" onClick={() => setAllChapters(false)}>Deseleziona tutti</button>
                  <span className="toolbar-sep" />
                  <button className="btn small ghost" onClick={() => setAllExpanded(true)}>Espandi</button>
                  <button className="btn small ghost" onClick={() => setAllExpanded(false)}>Chiudi</button>
                </div>
                <p className="muted small">
                  Totale libro: {book.totalChars.toLocaleString('it-IT')} caratteri
                </p>
              </div>

              <div className="chapters-list">
                {book.chapters.map((ch) => {
                  const isOpen = expandedChapters.has(ch.id);
                  const blocks = ch.blocks || [];
                  const selectedBlocksInChapter = blocks.filter((b) => b.selected).length;
                  const selectedCharsInChapter = blocks.filter((b) => b.selected).reduce((s, b) => s + b.charCount, 0);
                  const allBlocksSelected = blocks.length > 0 && selectedBlocksInChapter === blocks.length;
                  return (
                    <div key={ch.id} className={`chapter-item ${selectedBlocksInChapter > 0 ? 'selected' : ''} ${isOpen ? 'open' : ''}`}>
                      <div className="chapter-row">
                        <label className="chapter-check" title={allBlocksSelected ? 'Deseleziona tutti i blocchi' : 'Seleziona tutti i blocchi'}>
                          <input
                            type="checkbox"
                            checked={allBlocksSelected}
                            ref={(el) => { if (el) el.indeterminate = selectedBlocksInChapter > 0 && !allBlocksSelected; }}
                            onChange={() => toggleChapter(ch.id)}
                          />
                        </label>
                        <span className="chapter-index">{ch.index}</span>
                        <button
                          type="button"
                          className="chapter-title-btn"
                          onClick={() => toggleExpanded(ch.id)}
                          aria-expanded={isOpen}
                          aria-controls={`chapter-body-${ch.id}`}
                          title={isOpen ? 'Nascondi blocchi/testo' : 'Mostra blocchi e testo'}
                        >
                          <span className="chapter-title">{ch.title}</span>
                          <span className="chapter-preview-hint">
                            {selectedBlocksInChapter}/{blocks.length} blocchi
                          </span>
                        </button>
                        <span className="chapter-chars">{selectedCharsInChapter.toLocaleString('it-IT')} / {ch.charCount.toLocaleString('it-IT')} car.</span>
                        <button
                          type="button"
                          className="chapter-toggle"
                          onClick={() => toggleExpanded(ch.id)}
                          aria-label={isOpen ? 'Chiudi capitolo' : 'Apri capitolo'}
                          aria-expanded={isOpen}
                        >
                          <span className={`chevron ${isOpen ? 'open' : ''}`}>▸</span>
                        </button>
                      </div>

                      {isOpen && (
                        <div className="chapter-body" id={`chapter-body-${ch.id}`}>
                          <div className="chapter-body-meta">
                            <span>{blocks.length} blocchi</span>
                            <span>{ch.charCount.toLocaleString('it-IT')} caratteri</span>
                            <span>~{formatDuration(estimateDurationSec(ch.charCount))}</span>
                            <span className="muted">Seleziona i blocchi da trascrivere (utili per gestire i crediti)</span>
                            <button type="button" className="link-btn" onClick={() => selectChapterUpToBudget(ch.id)}>Seleziona questo capitolo fino al budget</button>
                          </div>

                          <div className="blocks-list">
                            {blocks.map((b) => {
                              const blockOpen = expandedBlocks.has(b.id);
                              const preview = b.text.replace(/\s+/g, ' ').trim().slice(0, 140);
                              const splitAt = splitPoints[b.id] ?? Math.min(Math.floor(b.text.length / 2), b.text.length - 1);
                              const safeSplitAt = Math.max(1, Math.min(splitAt, Math.max(1, b.text.length - 1)));
                              const leftCount = safeSplitAt;
                              const rightCount = Math.max(0, b.text.length - safeSplitAt);
                              return (
                                <div key={b.id} className={`block-item ${b.selected ? 'selected' : ''}`}>
                                  <div className="block-row">
                                    <label className="chapter-check" title={b.selected ? 'Deseleziona blocco' : 'Seleziona blocco'}>
                                      <input type="checkbox" checked={b.selected} onChange={() => toggleBlock(ch.id, b.id)} />
                                    </label>
                                    <span className="block-index">B{b.index}</span>
                                    <button
                                      type="button"
                                      className="block-preview-btn"
                                      onClick={() => toggleBlockText(b.id)}
                                      aria-expanded={blockOpen}
                                    >
                                      <span className="block-preview">{preview}{b.text.length > 140 ? '…' : ''}</span>
                                      <span className="block-toggle-text">{blockOpen ? 'nascondi' : 'testo'}</span>
                                    </button>
                                    <span className="block-chars">{b.charCount.toLocaleString('it-IT')} car.</span>
                                  </div>
                                  {blockOpen && (
                                    <div className="block-body">
                                      <textarea
                                        className="block-text-editor"
                                        aria-label={`Testo del blocco ${b.index} del capitolo ${ch.title}`}
                                        value={b.text || ''}
                                        onChange={(e) => updateBlockText(ch.id, b.id, e.target.value)}
                                        onClick={(e) => {
                                          const pos = (e.target as HTMLTextAreaElement).selectionStart || 0;
                                          if (pos > 0 && pos < b.text.length) setSplitPoint(b.id, pos, b.text.length);
                                        }}
                                        onKeyUp={(e) => {
                                          const pos = (e.target as HTMLTextAreaElement).selectionStart || 0;
                                          if (pos > 0 && pos < b.text.length) setSplitPoint(b.id, pos, b.text.length);
                                        }}
                                        onSelect={(e) => {
                                          const el = e.target as HTMLTextAreaElement;
                                          const pos = el.selectionStart || 0;
                                          if (pos > 0 && pos < b.text.length) setSplitPoint(b.id, pos, b.text.length);
                                        }}
                                      />
                                      <p className="muted small editor-hint">
                                        Puoi modificare il testo: il conteggio caratteri e l'audio useranno questa versione.
                                      </p>
                                      <div className="split-bar">
                                        <div className="split-bar-left">
                                          <label className="split-label">
                                            Dividi al carattere
                                            <input
                                              type="number"
                                              className="input split-input"
                                              min={1}
                                              max={Math.max(1, b.text.length - 1)}
                                              value={safeSplitAt}
                                              onChange={(e) => setSplitPoint(b.id, Number(e.target.value || 1), b.text.length)}
                                            />
                                          </label>
                                          <span className="muted small">
                                            Prima: <strong>{leftCount.toLocaleString('it-IT')}</strong> car. · Dopo: <strong>{rightCount.toLocaleString('it-IT')}</strong> car.
                                          </span>
                                        </div>
                                        <div className="split-bar-right">
                                          <button
                                            type="button"
                                            className="btn small ghost"
                                            onClick={() => snapSplitToSentence(b.id, b.text)}
                                            title="Sposta il punto di divisione alla fine frase più vicina"
                                          >
                                            Aggancia a fine frase
                                          </button>
                                          <button
                                            type="button"
                                            className="btn small"
                                            onClick={() => splitBlock(ch.id, b.id)}
                                            disabled={b.text.length < 40}
                                            title="Dividi questo blocco in due blocchi separati"
                                          >
                                            Dividi blocco
                                          </button>
                                        </div>
                                      </div>
                                      <p className="muted small split-hint">
                                        Suggerimento: clicca nel testo per posizionare il cursore nel punto di taglio, poi premi “Dividi blocco”.
                                      </p>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </section>

        {/* STEP 4: voce */}
        <section className="card">
          <div className="card-header">
            <div className="step">4</div>
            <div>
              <h2>Voce e impostazioni</h2>
              <p className="muted">{selectedProvider === 'openrouter' ? 'Fish Audio S3 Pro rileva la lingua dal testo. Puoi fornire un campione vocale per il voice cloning.' : 'Scegli la voce ElevenLabs e i parametri. Puoi fare una breve anteprima.'}</p>
            </div>
          </div>

          {selectedProvider === 'elevenlabs' ? (
            <>
              <div className="grid-2">
                <div className="field">
                  <label>Modello</label>
                  <select className="input" value={selectedModelId} onChange={(e) => setSelectedModelId(e.target.value)}>
                    {models.length === 0 && <option value={selectedModelId}>{selectedModelId}</option>}
                    {models.map((m) => <option key={m.modelId} value={m.modelId}>{m.name} ({m.modelId})</option>)}
                  </select>
                  <p className="hint">Consigliato per italiano: <code>eleven_multilingual_v2</code>.</p>
                </div>
                <div className="field">
                  <label>Cerca voce</label>
                  <input className="input" placeholder="Filtra per nome, lingua, categoria..." value={voiceFilter} onChange={(e) => setVoiceFilter(e.target.value)} />
                  <p className="hint">{filteredVoices.length} voci mostrate.</p>
                </div>
              </div>
              <div className="voice-list">
                {voices.length === 0 && <p className="muted">Nessuna voce caricata. Configura la chiave ElevenLabs e premi “Ricarica voci/modelli”.</p>}
                {filteredVoices.map((v) => (
                  <label key={v.voiceId} className={`voice-row ${selectedVoiceId === v.voiceId ? 'selected' : ''}`}>
                    <input type="radio" name="voice" checked={selectedVoiceId === v.voiceId} onChange={() => setSelectedVoiceId(v.voiceId)} />
                    <div className="voice-main">
                      <div className="voice-name-line"><span className="voice-name">{v.name}</span>{v.category && <span className="pill">{v.category}</span>}{isItalianVoice(v) && <span className="pill it">IT / multilingue</span>}</div>
                      <div className="voice-meta">{v.labels && Object.entries(v.labels).slice(0, 4).map(([k, val]) => <span key={k} className="meta-tag">{k}: {val}</span>)}{v.description && <span className="meta-tag">{v.description}</span>}</div>
                    </div>
                    {v.previewUrl && <a className="btn small ghost" href={v.previewUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>Anteprima ElevenLabs</a>}
                  </label>
                ))}
              </div>
              <div className="settings-grid">
                <RangeField label="Stabilità" value={settings.stability} min={0} max={1} step={0.05} onChange={(v) => setSettings((s) => ({ ...s, stability: v }))} />
                <RangeField label="Similarità" value={settings.similarityBoost} min={0} max={1} step={0.05} onChange={(v) => setSettings((s) => ({ ...s, similarityBoost: v }))} />
                <RangeField label="Stile" value={settings.style} min={0} max={1} step={0.05} onChange={(v) => setSettings((s) => ({ ...s, style: v }))} />
                <RangeField label="Velocità" value={settings.speed} min={0.7} max={1.2} step={0.05} onChange={(v) => setSettings((s) => ({ ...s, speed: v }))} />
              </div>
              <label className="checkbox-inline"><input type="checkbox" checked={settings.useSpeakerBoost} onChange={(e) => setSettings((s) => ({ ...s, useSpeakerBoost: e.target.checked }))} /> Speaker boost</label>
            </>
          ) : (
            <div className="openrouter-voice-box">
              <div className="field">
                <label>Modello TTS</label>
                <div className="input readonly-value">{OPENROUTER_DEFAULT_MODEL}</div>
                <p className="hint">Modello multilingue. Senza campione usa la voce predefinita resa disponibile dal modello.</p>
              </div>
              <div className="field">
                <label>Campione vocale per cloning (opzionale)</label>
                <input className="input" type="file" accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac" onChange={(e) => void onVoiceRefChange(e.target.files?.[0] || null)} />
                <p className="hint">{voiceRefPresent ? `Campione caricato: ${voiceRefName}` : 'Carica un campione pulito della voce (max 20 MB). Il supporto effettivo dipende dall’endpoint gratuito.'}</p>
                {voiceRefPresent && <button type="button" className="btn small ghost" onClick={() => void removeVoiceRef()}>Rimuovi campione</button>}
              </div>
              <div className="field">
                <label>Testo pronunciato nel campione (facoltativo)</label>
                <textarea className="input reference-transcript" value={voiceRefTranscript} onChange={(e) => void saveVoiceRefTranscript(e.target.value)} placeholder="Trascrizione esatta del campione; può aiutare il cloning." />
              </div>
              <div className="notice info">Per prima cosa prova una breve anteprima: l’endpoint gratuito può avere parametri o limiti diversi dal modello standard. Il campione resta in questo browser e viene copiato in ogni job che lo usa.</div>
            </div>
          )}

          <div className="row gap wrap" style={{ marginTop: 12 }}>
            <button
              className="btn"
              onClick={() => void onPreviewVoice()}
              disabled={previewBusy || (selectedProvider === 'elevenlabs' && !selectedVoiceId) || !providerKeyPresent}
            >
              {previewBusy ? 'Genero anteprima…' : '▶ Prova voce (breve)'}
            </button>
            <span className="muted small">Testo anteprima: “{PREVIEW_TEXT}”</span>
          </div>
        </section>

        {/* STEP 5: genera */}
        <section className="card">
          <div className="card-header">
            <div className="step">5</div>
            <div>
              <h2>Genera audiolibro</h2>
              <p className="muted">La generazione avviene in questa pagina: puoi metterla in pausa, riprendere e anche chiudere e riaprire il browser (i progressi sono salvati).</p>
            </div>
          </div>

          {/* Job salvati nel browser */}
          {storedJobs.length > 0 && (
            <div className="stored-jobs">
              <div className="stored-jobs-header">
                <h3>Job in questo browser</h3>
                <span className="muted small">Spazio occupato: {storageUse}</span>
              </div>
              {storedJobs.map((s) => (
                <div key={s.job.id} className={`stored-job-row ${job?.id === s.job.id ? 'current' : ''}`}>
                  <div className="stored-job-main">
                    <span className="chapter-index">{s.job.book.title}</span>
                    <StatusPill status={s.job.status} />
                    <span className="muted small">
                      {s.job.doneChars.toLocaleString('it-IT')} / {s.job.totalChars.toLocaleString('it-IT')} car.
                      {s.job.chapters.some((c) => c.status === 'done') ? ` · ${s.job.chapters.filter((c) => c.status === 'done').length}/${s.job.chapters.length} capitoli pronti` : ''}
                    </span>
                  </div>
                  <div className="row gap wrap">
                    {(s.job.status === 'paused' || s.job.status === 'error') && (
                      <button className="btn small" onClick={() => void resumeStoredJob(s)}>Riprendi</button>
                    )}
                    <button className="btn small ghost" onClick={() => openStoredJob(s)}>Apri</button>
                    <button className="btn small danger" onClick={() => void deleteStoredJobById(s.job.id)}>Elimina</button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="summary-box">
            <div><span className="summary-label">Capitoli selezionati</span><span className="summary-value">{selectedChapters.length}</span></div>
            <div><span className="summary-label">Blocchi selezionati</span><span className="summary-value">{selectedBlockCount}</span></div>
            <div><span className="summary-label">Caratteri</span><span className="summary-value">{selectedChars.toLocaleString('it-IT')}</span></div>
            <div><span className="summary-label">Durata stimata</span><span className="summary-value">~{formatDuration(estimateDurationSec(selectedChars))}</span></div>
            {selectedProvider === 'openrouter' && <div><span className="summary-label">Richieste TTS stimate</span><span className="summary-value">{selectedBlockCount}*</span></div>}
            {selectedProvider === 'openrouter' && <div><span className="summary-label">Richieste residue oggi</span><span className="summary-value">{orRemainingTotal}</span></div>}
          </div>
          {selectedProvider === 'openrouter' && <p className="hint">* Stima: una richiesta per blocco selezionato (blocchi molto lunghi possono richiederne più di una). Le richieste sono distribuite sulle chiavi salvate, {OPENROUTER_DAILY_LIMIT} al giorno per chiave, con reset a mezzanotte UTC.</p>}
          {budgetChars > 0 && selectedChars > budgetChars && (
            <div className="notice warn" style={{ marginBottom: 14 }}>
              Attenzione: hai selezionato <strong>{selectedChars.toLocaleString('it-IT')}</strong> caratteri ma il budget è <strong>{budgetChars.toLocaleString('it-IT')}</strong>. La generazione può fermarsi quando i crediti finiscono (puoi riprendere dopo).
            </div>
          )}

          <div className="row gap wrap">
            <button
              className="btn primary big"
              onClick={() => void onStartJob()}
              disabled={jobBusy || !book || (selectedProvider === 'elevenlabs' && !selectedVoiceId) || !providerKeyPresent || selectedChapters.length === 0 || job?.status === 'running'}
            >
              {jobBusy ? 'Avvio…' : 'Avvia generazione'}
            </button>

            {job && (job.status === 'running' || job.status === 'queued') && (
              <button className="btn" onClick={onPause}>Pausa</button>
            )}
            {job && (job.status === 'paused' || job.status === 'error') && (
              <button className="btn" onClick={() => void onResume()}>Riprendi</button>
            )}
            {job && (job.status === 'running' || job.status === 'queued' || job.status === 'paused') && (
              <button className="btn danger" onClick={onCancel}>Annulla</button>
            )}
          </div>

          {jobNotice && <NoticeBox notice={jobNotice} />}

          {job && (
            <div className="job-panel">
              <div className="job-header">
                <div>
                  <p className="job-title">Job: {job.book.title}</p>
                  <p className="muted small">
                    Stato: <StatusPill status={job.status} /> · {job.doneChars.toLocaleString('it-IT')} / {job.totalChars.toLocaleString('it-IT')} caratteri
                  </p>
                </div>
                <div className="job-percent">{progressPct.toFixed(1)}%</div>
              </div>

              <div className="progress-bar">
                <div className="progress-fill" style={{ width: `${progressPct}%` }} />
              </div>

              {job.error && <div className="notice error"><strong>Errore:</strong> {job.error}</div>}

              <div className="chapters-status">
                {job.chapters.map((ch) => (
                  <div key={ch.chapterId} className="chapter-status-row">
                    <div className="chapter-status-main">
                      <span className="chapter-index">{ch.index}</span>
                      <span className="chapter-title">{ch.title}</span>
                      <StatusPill status={ch.status} />
                      <span className="muted small">
                        {ch.blocksTotal > 0 ? `${ch.blocksDone}/${ch.blocksTotal} blocchi` : ''}
                        {ch.durationSec ? ` · ${formatDuration(ch.durationSec)}` : ''}
                      </span>
                    </div>
                    <div className="chapter-status-actions">
                      {ch.status === 'done' && chapterUrls[ch.chapterId] && (
                        <>
                          <audio controls preload="none" src={chapterUrls[ch.chapterId]} className="audio-inline" />
                          <a
                            className="btn small"
                            href={chapterUrls[ch.chapterId]}
                            download={`${String(ch.index).padStart(3, '0')}-${slugify(ch.title)}.mp3`}
                          >
                            Scarica MP3
                          </a>
                        </>
                      )}
                      {ch.status === 'error' && <span className="error-text small">{ch.error}</span>}
                    </div>
                  </div>
                ))}
              </div>

              <div className="export-box">
                <h3>Export</h3>
                <p className="muted small">
                  Ogni capitolo MP3 esce con tag completi (titolo, autore, album, traccia, copertina). Lo ZIP contiene MP3, testi e playlist; l'M4B ha capitoli, metadati e copertina.
                </p>
                <div className="row gap wrap">
                  <button
                    className={`btn ${hasDoneChapters ? '' : 'disabled'}`}
                    onClick={() => void onExportZip()}
                    disabled={!hasDoneChapters || jobBusy}
                  >
                    Scarica ZIP (MP3)
                  </button>

                  <div className="row gap" style={{ alignItems: 'center' }}>
                    <label className="muted small" htmlFor="m4bBitrate">Bitrate AAC:</label>
                    <select
                      id="m4bBitrate"
                      className="input"
                      style={{ width: 'auto' }}
                      value={m4bBitrate}
                      onChange={(e) => setM4bBitrate(e.target.value)}
                      disabled={m4bBusy}
                    >
                      {M4B_BITRATES.map((b) => <option key={b.value} value={b.value}>{b.label}</option>)}
                    </select>
                    <button
                      className="btn"
                      onClick={() => void onExportM4b()}
                      disabled={m4bBusy || !hasDoneChapters || !canWasm}
                    >
                      {m4bBusy ? 'Genero M4B…' : 'Genera M4B (con capitoli)'}
                    </button>
                  </div>

                  {job.m4bStatus === 'done' && (
                    <button className="btn primary" onClick={() => void onDownloadM4b()}>Scarica M4B</button>
                  )}
                </div>

                {m4bBusy && m4bProgress && (
                  <div className="m4b-progress">
                    <div className="progress-bar">
                      <div
                        className="progress-fill"
                        style={{ width: `${Math.round((m4bProgress.ratio ?? 0) * 100)}%` }}
                      />
                    </div>
                    <p className="muted small">
                      {m4bProgress.phase === 'download-core' && 'Scarico il motore ffmpeg (una volta sola, ~0,1 MB)…'}
                      {m4bProgress.phase === 'download-wasm' && `Scarico il motore ffmpeg (una volta sola, ~35 MB)… ${m4bProgress.total ? `${Math.round((m4bProgress.loaded ?? 0) / 1024 / 1024)} / ${Math.round(m4bProgress.total / 1024 / 1024)} MB` : `${Math.round((m4bProgress.loaded ?? 0) / 1024 / 1024)} MB`}`}
                      {m4bProgress.phase === 'init' && 'Inizializzo ffmpeg…'}
                      {m4bProgress.phase === 'encode' && `Encoding AAC: capitolo ${m4bProgress.chapter ?? '?'}…`}
                      {m4bProgress.phase === 'mux' && 'Unisco capitoli e scrivo i metadati…'}
                    </p>
                  </div>
                )}

                {job.m4bStatus === 'error' && job.m4bError && (
                  <div className="notice error" style={{ marginTop: 10 }}><strong>Errore M4B:</strong> {job.m4bError}</div>
                )}
              </div>
            </div>
          )}
        </section>
      </main>

      <footer className="footer">
        <p>
          Tutto avviene nel tuo browser · I testi vengono inviati solo al provider selezionato
          ({selectedProvider === 'openrouter' ? 'OpenRouter' : 'ElevenLabs'}) · Le API key restano in questo dispositivo
        </p>
      </footer>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Componenti e utility
// ---------------------------------------------------------------------------

function RangeField(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="field">
      <label>{props.label} <span className="muted">({props.value.toFixed(2)})</span></label>
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
    </div>
  );
}

function NoticeBox({ notice }: { notice: { kind: 'success' | 'error' | 'info'; text: string } }) {
  return <div className={`notice ${notice.kind}`}>{notice.text}</div>;
}

function StatusPill({ status }: { status: string }) {
  const labels: Record<string, string> = {
    queued: 'In coda',
    running: 'In corso',
    paused: 'In pausa',
    done: 'Completato',
    error: 'Errore',
    canceled: 'Annullato',
  };
  return <span className={`pill status-${status}`}>{labels[status] || status}</span>;
}

function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function newBlockId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'b-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
}

function estimateDurationSec(chars: number): number {
  return Math.round(chars / 13);
}

function formatDuration(totalSec: number): string {
  if (!Number.isFinite(totalSec) || totalSec <= 0) return '0:00';
  const s = Math.round(totalSec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function isItalianVoice(v: ElevenLabsVoice): boolean {
  const hay = [
    v.name,
    v.category,
    v.description,
    ...(v.labels ? Object.values(v.labels) : []),
    ...(v.languages || []),
  ].join(' ').toLowerCase();
  return /\b(it|ita|italian|italiano|multilingual)\b/.test(hay);
}

function scoreVoice(v: ElevenLabsVoice): number {
  let score = 0;
  const hay = [
    v.name,
    v.category,
    v.description,
    ...(v.labels ? Object.values(v.labels) : []),
    ...(v.languages || []),
  ].join(' ').toLowerCase();
  if (/\b(italian|italiano)\b/.test(hay)) score += 10;
  if (/\b(it|ita)\b/.test(hay)) score += 5;
  if (/multilingual/.test(hay)) score += 3;
  return score;
}
