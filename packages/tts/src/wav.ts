import { audioToMeta, type AudioMeta, type SentenceAudio } from '@eg/contracts';

/** Rozmiar nagłówka kanonicznego WAV (RIFF/fmt/data) w bajtach. */
export const WAV_HEADER_BYTES = 44;

/**
 * Koder WAV: PCM 16-bit little-endian, mono (lub `channels` kanałów przeplecionych) → plik `audio/wav`.
 * Używany w `scripts/node-eval.ts` oraz w planie awaryjnym (komputer generuje audio i wysyła je do API).
 */
export function encodeWav(pcm: Int16Array, sampleRate: number, channels = 1): Uint8Array {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0)
    throw new Error(`Nieprawidłowa częstotliwość próbkowania: ${sampleRate}`);
  if (!Number.isInteger(channels) || channels <= 0)
    throw new Error(`Nieprawidłowa liczba kanałów: ${channels}`);
  const dataBytes = pcm.length * 2;
  const out = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const v = new DataView(out.buffer);
  const tag = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(offset + i, s.charCodeAt(i));
  };
  tag(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  v.setUint32(16, 16, true); // rozmiar bloku fmt
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels * 2, true); // bajtów na sekundę
  v.setUint16(32, channels * 2, true); // wyrównanie bloku
  v.setUint16(34, 16, true); // bity na próbkę
  tag(36, 'data');
  v.setUint32(40, dataBytes, true);
  // jawny zapis little-endian (niezależny od endianowości platformy)
  for (let i = 0; i < pcm.length; i++) v.setInt16(WAV_HEADER_BYTES + i * 2, pcm[i]!, true);
  return out;
}

/** WAV z audio zdania (`SentenceAudio.pcm` + `sampleRate`). */
export function sentenceAudioToWav(audio: Pick<SentenceAudio, 'pcm' | 'sampleRate'>): Uint8Array {
  return encodeWav(audio.pcm, audio.sampleRate);
}

export interface AudioUpload {
  /** Ciało `PUT /v1/audio/:sentence_id` (typ `mime`). */
  wav: Uint8Array;
  mime: 'audio/wav';
  /** Ciało `PUT /v1/audio/:sentence_id/meta`. */
  meta: AudioMeta;
}

/**
 * Plan awaryjny: komplet do wysłania z komputera — WAV + metadane (znaczniki słów, `text_hash`, `engine_key`).
 * Zdanie bez PCM (np. odczyt przez `speechSynthesis`) nie ma czego wysłać → błąd.
 */
export function audioUploadParts(
  audio: SentenceAudio,
  options: { voice: string; channels?: number },
): AudioUpload {
  if (audio.pcm.length === 0)
    throw new Error(
      `Zdanie ${audio.sentenceId} nie ma PCM (silnik bez nagrania) — nie ma co wysyłać`,
    );
  return {
    wav: encodeWav(audio.pcm, audio.sampleRate, options.channels ?? 1),
    mime: 'audio/wav',
    meta: audioToMeta(audio, {
      voice: options.voice,
      mime: 'audio/wav',
      channels: options.channels,
    }),
  };
}
