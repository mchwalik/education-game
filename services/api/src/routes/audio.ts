import { validateAudioMeta } from '@eg/contracts';
import type { AppEnv, Limits } from '../env';
import { HttpError, json, readBodyLimited, sha256Hex } from '../http';

const audioKey = (sentenceId: string): string => `audio/${sentenceId}`;
const metaKey = (sentenceId: string): string => `audio-meta/${sentenceId}.json`;

/** Metadane jednego zdania to kilka KiB (znaczniki ~150 B/slowo); 256 KiB to duzy zapas. */
export const MAX_AUDIO_META_BYTES = 256 * 1024;

/**
 * PUT /v1/audio/:sentence_id - plan awaryjny TTS (komputer generuje, telefon pobiera). Body = bajty audio,
 * Content-Type: audio/*. TTS produkuje PCM 16-bit mono (24 kHz), czyli zwykle audio/wav; API przyjmuje dowolny
 * audio/* i niczego nie transkoduje. Znaczniki slow ida osobno: PUT /v1/audio/:sentence_id/meta.
 */
export async function putAudio(
  request: Request,
  env: AppEnv,
  limits: Limits,
  sentenceId: string,
): Promise<Response> {
  const ctype = request.headers.get('content-type') ?? '';
  if (!/^audio\/[A-Za-z0-9.+-]+/i.test(ctype))
    throw new HttpError(415, 'unsupported_media_type', 'Wymagany Content-Type: audio/*.');
  const bytes = await readBodyLimited(request, limits.maxAudioBytes);
  if (bytes.byteLength === 0) throw new HttpError(400, 'empty_body', 'Pusty plik audio.');
  const sha = await sha256Hex(bytes);
  const meta: Record<string, string> = { sha256: sha };
  const voice = request.headers.get('x-audio-voice');
  const model = request.headers.get('x-audio-model');
  if (voice && /^[A-Za-z0-9._-]{1,64}$/.test(voice)) meta.voice = voice;
  if (model && /^[A-Za-z0-9._-]{1,64}$/.test(model)) meta.model = model;
  await env.BUCKET.put(audioKey(sentenceId), bytes, {
    httpMetadata: { contentType: ctype.split(';')[0]!.trim().toLowerCase() },
    customMetadata: meta,
  });
  return json({ sentence_id: sentenceId, size: bytes.byteLength, sha256: sha }, 201);
}

export async function getAudio(
  request: Request,
  env: AppEnv,
  sentenceId: string,
): Promise<Response> {
  const obj = await env.BUCKET.get(audioKey(sentenceId));
  if (!obj) throw new HttpError(404, 'not_found', 'Brak audio dla tego zdania.');
  const etag = obj.customMetadata?.sha256 ? `"${obj.customMetadata.sha256}"` : obj.httpEtag;
  if (request.headers.get('if-none-match') === etag) {
    await obj.body.cancel().catch(() => undefined);
    return new Response(null, {
      status: 304,
      headers: { etag, 'cache-control': 'private, no-cache' },
    });
  }
  return new Response(obj.body, {
    status: 200,
    headers: {
      'content-type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
      etag,
      'cache-control': 'private, no-cache',
    },
  });
}

/**
 * PUT /v1/audio/:sentence_id/meta - metadane audio (znaczniki slow w sekundach, schemat `audio-meta` z @eg/contracts).
 * Walidacja schematem (TypeBox, bez eval) + kontrola spojnosci znacznikow; sentence_id w tresci musi rownac sie sciezce.
 * Kolejnosc wzgledem PUT audio jest dowolna.
 */
export async function putAudioMeta(
  request: Request,
  env: AppEnv,
  sentenceId: string,
): Promise<Response> {
  const ctype = (request.headers.get('content-type') ?? '').toLowerCase();
  if (!ctype.startsWith('application/json'))
    throw new HttpError(415, 'unsupported_media_type', 'Wymagany Content-Type: application/json.');
  const bytes = await readBodyLimited(request, MAX_AUDIO_META_BYTES);
  if (bytes.byteLength === 0) throw new HttpError(400, 'empty_body', 'Puste metadane audio.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw new HttpError(400, 'invalid_json', 'Cialo zadania nie jest poprawnym JSON-em UTF-8.');
  }
  const r = validateAudioMeta(parsed);
  if (!r.ok) {
    const details = r.issues
      .slice(0, 50)
      .map((i) => ({ index: 0, field: i.path || '(audio-meta)', message: i.message }));
    throw new HttpError(
      400,
      'validation_failed',
      'Metadane audio nie spelniaja schematu audio-meta.',
      details,
    );
  }
  if (r.value.sentence_id !== sentenceId) {
    throw new HttpError(
      400,
      'validation_failed',
      'sentence_id w metadanych nie zgadza sie ze sciezka.',
      [{ index: 0, field: 'sentence_id', message: `Oczekiwano ${sentenceId}.` }],
    );
  }
  const sha = await sha256Hex(bytes);
  await env.BUCKET.put(metaKey(sentenceId), bytes, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { sha256: sha },
  });
  return json({ sentence_id: sentenceId, size: bytes.byteLength, sha256: sha }, 201);
}

export async function getAudioMeta(
  request: Request,
  env: AppEnv,
  sentenceId: string,
): Promise<Response> {
  const obj = await env.BUCKET.get(metaKey(sentenceId));
  if (!obj) throw new HttpError(404, 'not_found', 'Brak metadanych audio dla tego zdania.');
  const etag = obj.customMetadata?.sha256 ? `"${obj.customMetadata.sha256}"` : obj.httpEtag;
  if (request.headers.get('if-none-match') === etag) {
    await obj.body.cancel().catch(() => undefined);
    return new Response(null, {
      status: 304,
      headers: { etag, 'cache-control': 'private, no-cache' },
    });
  }
  return new Response(obj.body, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      etag,
      'cache-control': 'private, no-cache',
    },
  });
}
