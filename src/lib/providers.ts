// Chiamate dirette dal browser ai provider TTS (ElevenLabs / OpenRouter).
// CORS verificato su entrambi gli endpoint: la chiave API parte SOLO da qui
// e va SOLO al provider selezionato. Nessun intermediario.

import type {
  ElevenLabsModel,
  ElevenLabsVoice,
  TtsProvider,
  VoiceSettings,
} from './types';

const ELEVEN_BASE = 'https://api.elevenlabs.io/v1';
const OPENROUTER_SPEECH_URL = 'https://openrouter.ai/api/v1/audio/speech';

export class TtsError extends Error {
  status: number;
  detail?: string;

  constructor(message: string, status: number, detail?: string) {
    super(message);
    this.name = 'TtsError';
    this.status = status;
    this.detail = detail;
  }
}

async function parseError(res: Response, provider: 'elevenlabs' | 'openrouter'): Promise<TtsError> {
  let detail = '';
  try {
    const payload = await res.json() as Record<string, unknown>;
    const d = payload.detail ?? payload.message ?? payload.error;
    if (typeof d === 'string') detail = d;
    else if (d && typeof d === 'object') {
      const dd = d as Record<string, unknown>;
      detail = typeof dd.message === 'string' ? dd.message : JSON.stringify(d);
    }
  } catch {
    try { detail = await res.text(); } catch { /* ignore */ }
  }

  const name = provider === 'openrouter' ? 'OpenRouter' : 'ElevenLabs';
  let message = `Errore ${name} (${res.status})${detail ? `: ${detail}` : ''}`;
  if (res.status === 401) message = `API key ${name} non valida o mancante (401).`;
  else if (res.status === 402 && provider === 'elevenlabs') message = `Quota/crediti ElevenLabs insufficienti o piano non compatibile (402)${detail ? `: ${detail}` : ''}.`;
  else if (res.status === 402) message = `OpenRouter richiede crediti o il modello non è gratuito (402)${detail ? `: ${detail}` : ''}`;
  else if (res.status === 403) message = `Accesso negato da ${name} (403). Controlla la API key e i permessi.`;
  else if (res.status === 404) message = `Modello ${name} non trovato o endpoint non disponibile (404)${detail ? `: ${detail}` : ''}`;
  else if (res.status === 429) message = provider === 'elevenlabs'
    ? 'Rate limit o quota ElevenLabs superata (429). Riprova più tardi.'
    : `Limite di richieste OpenRouter raggiunto o servizio sovraccarico (429). Con il piano gratuito, riprova dopo il ripristino del limite giornaliero.${detail ? ` Dettaglio: ${detail}` : ''}`;
  else if (res.status >= 500) message = `Errore temporaneo del servizio ${name} (${res.status}). Riprova.${detail ? ` ${detail}` : ''}`;
  else if (res.status === 400) message = `Richiesta TTS non valida (400). Verifica formato, lunghezza del testo e parametri.${detail ? ` Dettaglio: ${detail}` : ''}`;
  return new TtsError(message, res.status, detail || undefined);
}

// ---------------------------------------------------------------------------
// ElevenLabs: voci e modelli
// ---------------------------------------------------------------------------

export async function listElevenLabsVoices(apiKey: string): Promise<ElevenLabsVoice[]> {
  const res = await fetch(`${ELEVEN_BASE}/voices`, {
    method: 'GET',
    headers: { 'xi-api-key': apiKey, Accept: 'application/json' },
  });
  if (!res.ok) throw await parseError(res, 'elevenlabs');
  const data = (await res.json()) as { voices?: Array<Record<string, unknown>> };
  const voices = Array.isArray(data.voices) ? data.voices : [];

  return voices.map((v) => {
    const labels = (v.labels && typeof v.labels === 'object')
      ? (v.labels as Record<string, string>)
      : undefined;
    const verified = v.verified_languages;
    const languages: string[] = [];
    if (Array.isArray(verified)) {
      for (const item of verified) {
        if (item && typeof item === 'object') {
          const lang = (item as Record<string, unknown>).language;
          if (typeof lang === 'string') languages.push(lang);
        }
      }
    }
    if (labels?.language) languages.push(labels.language);
    if (labels?.locale) languages.push(labels.locale);

    return {
      voiceId: String(v.voice_id || ''),
      name: String(v.name || 'Senza nome'),
      category: typeof v.category === 'string' ? v.category : undefined,
      description: typeof v.description === 'string' ? v.description : undefined,
      previewUrl: typeof v.preview_url === 'string' ? v.preview_url : undefined,
      labels,
      languages: languages.length > 0 ? Array.from(new Set(languages)) : undefined,
    };
  }).filter((v) => v.voiceId);
}

export async function listElevenLabsModels(apiKey: string): Promise<ElevenLabsModel[]> {
  const res = await fetch(`${ELEVEN_BASE}/models`, {
    method: 'GET',
    headers: { 'xi-api-key': apiKey, Accept: 'application/json' },
  });
  if (!res.ok) throw await parseError(res, 'elevenlabs');
  const data = (await res.json()) as Array<Record<string, unknown>>;
  const models = Array.isArray(data) ? data : [];

  return models
    .map((m) => {
      const langs = Array.isArray(m.languages)
        ? (m.languages as Array<Record<string, unknown>>).map((l) => ({
            languageId: String(l.language_id || ''),
            name: String(l.name || l.language_id || ''),
          }))
        : undefined;
      return {
        modelId: String(m.model_id || ''),
        name: String(m.name || m.model_id || ''),
        description: typeof m.description === 'string' ? m.description : undefined,
        canDoTextToSpeech: m.can_do_text_to_speech === true,
        languages: langs,
      };
    })
    .filter((m) => m.modelId && (m.canDoTextToSpeech === undefined || m.canDoTextToSpeech === true));
}

// ---------------------------------------------------------------------------
// Sintesi (entrambi i provider)
// ---------------------------------------------------------------------------

export interface SynthesizeParams {
  provider: TtsProvider;
  apiKey: string;
  voiceId?: string;
  text: string;
  modelId: string;
  outputFormat?: string;
  settings: VoiceSettings;
  previousText?: string; // solo ElevenLabs: continuità di prosodia
  nextText?: string;
  voiceReference?: Blob; // solo OpenRouter: voice cloning
  voiceReferenceMimeType?: string;
  voiceReferenceTranscript?: string;
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('Impossibile leggere il campione vocale.'));
    reader.readAsDataURL(blob);
  });
}

function normalizeAudioMimeType(mimeType?: string): string {
  const allowed = new Set(['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/webm', 'audio/flac']);
  return mimeType && allowed.has(mimeType) ? mimeType : 'audio/wav';
}

export async function synthesize(params: SynthesizeParams): Promise<Blob> {
  if (params.provider === 'openrouter') {
    const body: Record<string, unknown> = {
      model: params.modelId,
      input: params.text,
      response_format: 'mp3',
    };
    if (params.voiceId?.trim()) body.voice = params.voiceId.trim();

    if (params.voiceReference) {
      const mime = normalizeAudioMimeType(params.voiceReferenceMimeType || params.voiceReference.type);
      const dataUrl = await blobToDataUrl(params.voiceReference);
      const b64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : '';
      const references: Array<Record<string, unknown>> = [
        { type: 'input_audio', input_audio: { data: `data:${mime};base64,${b64}` } },
      ];
      const transcript = params.voiceReferenceTranscript?.trim();
      if (transcript) references.push({ type: 'text', text: transcript.slice(0, 2000) });
      body.input_references = references;
    }

    const res = await fetch(OPENROUTER_SPEECH_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await parseError(res, 'openrouter');
    const blob = await res.blob();
    if (blob.size === 0) throw new TtsError('OpenRouter ha restituito un audio vuoto.', 502);
    return blob;
  }

  // ElevenLabs
  const outputFormat = params.outputFormat || 'mp3_44100_128';
  const url = `${ELEVEN_BASE}/text-to-speech/${encodeURIComponent(params.voiceId || '')}?output_format=${encodeURIComponent(outputFormat)}`;

  const body: Record<string, unknown> = {
    text: params.text,
    model_id: params.modelId,
    voice_settings: {
      stability: clamp(params.settings.stability, 0, 1),
      similarity_boost: clamp(params.settings.similarityBoost, 0, 1),
      style: clamp(params.settings.style, 0, 1),
      use_speaker_boost: !!params.settings.useSpeakerBoost,
      speed: clamp(params.settings.speed, 0.7, 1.2),
    },
  };
  if (params.previousText && params.previousText.trim()) {
    body.previous_text = params.previousText.trim().slice(-500);
  }
  if (params.nextText && params.nextText.trim()) {
    body.next_text = params.nextText.trim().slice(0, 500);
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'xi-api-key': params.apiKey,
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await parseError(res, 'elevenlabs');
  const blob = await res.blob();
  if (blob.size === 0) throw new TtsError('ElevenLabs ha restituito un audio vuoto.', 500);
  return blob;
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}
