export type JobStatus = 'queued' | 'running' | 'paused' | 'done' | 'error' | 'canceled';
export type TtsProvider = 'elevenlabs' | 'openrouter';
export const OPENROUTER_DEFAULT_MODEL = 'fish-audio/s3-pro:free';

export interface ChapterBlock {
  id: string;
  index: number; // 1-based within chapter
  text: string;
  charCount: number;
  selected: boolean;
}

export interface Chapter {
  id: string;
  index: number; // 1-based, ordine di lettura (spine)
  title: string;
  contentType?: 'main' | 'front-matter' | 'back-matter' | 'navigation' | 'reference' | 'unknown';
  text: string;
  charCount: number;
  selected: boolean;
  blocks: ChapterBlock[];
}

export interface BookMeta {
  id: string;
  title: string;
  author?: string;
  language: string;
  coverDataUrl?: string; // data:image/...;base64,... (anteprima + export)
  year?: string; // anno di pubblicazione (dc:date), se presente
  totalChars: number;
  chapterCount: number;
}

export interface Book extends BookMeta {
  chapters: Chapter[];
}

export interface VoiceSettings {
  stability: number; // 0..1
  similarityBoost: number; // 0..1
  style: number; // 0..1
  speed: number; // 0.7..1.2
  useSpeakerBoost: boolean;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  stability: 0.5,
  similarityBoost: 0.75,
  style: 0.2,
  speed: 1.0,
  useSpeakerBoost: true,
};

export interface ElevenLabsVoice {
  voiceId: string;
  name: string;
  category?: string;
  description?: string;
  previewUrl?: string;
  labels?: Record<string, string>;
  languages?: string[];
}

export interface ElevenLabsModel {
  modelId: string;
  name: string;
  description?: string;
  canDoTextToSpeech?: boolean;
  languages?: { languageId: string; name: string }[];
}

export interface ChapterJob {
  chapterId: string;
  index: number;
  title: string;
  status: JobStatus;
  blocksTotal: number;
  blocksDone: number;
  charCount: number;
  durationSec?: number;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface SynthesisJob {
  id: string;
  createdAt: string;
  updatedAt: string;
  status: JobStatus;
  book: BookMeta;
  provider: TtsProvider;
  modelId: string;
  voiceId: string;
  voiceName?: string;
  hasVoiceReference?: boolean; // true se il job usa un campione vocale (copia per-job in IndexedDB)
  voiceReferenceTranscript?: string;
  outputFormat: string; // es. mp3_44100_128
  settings: VoiceSettings;
  totalChars: number;
  doneChars: number;
  chapters: ChapterJob[];
  error?: string;
  m4bStatus?: 'idle' | 'running' | 'done' | 'error';
  m4bError?: string;
}

export interface CreateJobChapter {
  chapterId: string;
  index: number;
  title: string;
  blocks: Array<{
    id: string;
    index: number;
    text: string;
    charCount: number;
  }>;
}

export interface PreviewRequest {
  provider: TtsProvider;
  text: string;
  modelId: string;
  voiceId?: string;
  outputFormat?: string;
  settings: VoiceSettings;
  voiceReference?: Blob;
  voiceReferenceMimeType?: string;
  voiceReferenceTranscript?: string;
}
