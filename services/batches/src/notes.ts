import type { NoteInput, NoteStatus } from './coordinator';
import { ServiceError } from './service';

/**
 * Uwagi głosowe Marcina dla Claude'a (03.12.2026): zapis z aplikacji PWA (POST /p/v1/notes), odczyt przez narzędzia
 * MCP (notes_list, notes_get, notes_set_status, notes_reset_owner). Magazyn: tabele `notes` / `notes_meta` w
 * istniejącym Durable Object `Coordinator` (SQLite). Autoryzacja TOFU: pierwsze urządzenie, które wyśle uwagę,
 * zostaje właścicielem (w DO tylko skrót SHA-256 identyfikatora, jak w limitach /p/v1).
 */

export const NOTE_TEXT_MAX = 4000;
export const NOTE_CONTEXT_MAX = 4096;
/** Limit długości data URL zrzutu (znaki = bajty, base64 jest ASCII). */
export const NOTE_SHOT_MAX = 400 * 1024;
/** Całe body: zrzut + tekst + kontekst + zapas. */
export const NOTE_BODY_MAX = NOTE_SHOT_MAX + 32 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHOT_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

const bad = (code: string, message: string) => new ServiceError(code, 400, message);

function str(v: unknown, field: string, max: number, required = true): string {
  if (v === undefined || v === null) {
    if (required) throw bad('bad_note', `Brak pola ${field}.`);
    return '';
  }
  if (typeof v !== 'string') throw bad('bad_note', `Pole ${field} musi być tekstem.`);
  if (v.length > max) throw bad('bad_note', `Pole ${field} jest za długie (max ${max}).`);
  return v;
}

/** Czyta body z limitem rozmiaru (sprawdza też content-length przed odczytem). */
export async function readNoteBody(req: Request): Promise<unknown> {
  const len = Number(req.headers.get('content-length') ?? '0');
  if (len > NOTE_BODY_MAX) throw new ServiceError('body_too_large', 413, 'Za duże body uwagi.');
  const text = await req.text();
  if (text.length > NOTE_BODY_MAX)
    throw new ServiceError('body_too_large', 413, 'Za duże body uwagi.');
  try {
    return JSON.parse(text);
  } catch {
    throw bad('bad_json', 'Body nie jest poprawnym JSON-em.');
  }
}

/** Walidacja body POST /p/v1/notes wg kontraktu; zwraca rekord do zapisu. */
export function parseNote(body: unknown): NoteInput {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw bad('bad_note', 'Body musi być obiektem JSON.');
  const b = body as Record<string, unknown>;
  const id = str(b.id, 'id', 64).trim().toLowerCase();
  if (!UUID.test(id)) throw bad('bad_note_id', 'Pole id musi być uuid.');
  const text = str(b.text, 'text', NOTE_TEXT_MAX);
  const scr = b.screen;
  if (!scr || typeof scr !== 'object' || Array.isArray(scr))
    throw bad('bad_note', 'Pole screen musi być obiektem {id, name}.');
  const s = scr as Record<string, unknown>;
  const screen_id = str(s.id, 'screen.id', 100);
  const screen_name = str(s.name, 'screen.name', 200, false);
  let context = '{}';
  if (b.context !== undefined && b.context !== null) {
    if (typeof b.context !== 'object' || Array.isArray(b.context))
      throw bad('bad_note', 'Pole context musi być obiektem.');
    context = JSON.stringify(b.context);
    if (new TextEncoder().encode(context).length > NOTE_CONTEXT_MAX)
      throw new ServiceError('context_too_large', 413, 'Pole context jest za duże (max 4 KB).');
  }
  const app_version = str(b.app_version, 'app_version', 64, false);
  const created_at = str(b.created_at, 'created_at', 40);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(created_at) || Number.isNaN(Date.parse(created_at)))
    throw bad('bad_note', 'Pole created_at musi być datą ISO 8601.');
  let shot: string | null = null;
  if (b.shot !== undefined && b.shot !== null && b.shot !== '') {
    if (typeof b.shot !== 'string') throw bad('bad_shot', 'Pole shot musi być tekstem data URL.');
    if (b.shot.length > NOTE_SHOT_MAX)
      throw new ServiceError('shot_too_large', 413, 'Zrzut ekranu jest za duży (max 400 KB).');
    if (!SHOT_RE.test(b.shot))
      throw bad('bad_shot', 'Pole shot musi być data URL obrazu (data:image/jpeg;base64,...).');
    shot = b.shot;
  }
  if (!text.trim() && !shot) throw bad('bad_note', 'Pusta uwaga (brak tekstu i zrzutu).');
  return { id, text, screen_id, screen_name, context, app_version, created_at, shot };
}

/** Klucz uwagi z argumentów narzędzia MCP: number ("U-P001", "P001", "1") albo id (uuid). */
export function noteKey(args: Record<string, unknown>): { seq?: number; id?: string } {
  const n = args.number;
  if (n !== undefined && n !== null && n !== '') {
    const m = /^(?:U-?)?P?0*(\d{1,9})$/i.exec(String(n).trim());
    if (!m || Number(m[1]) < 1)
      throw bad('bad_note_number', 'Niepoprawny numer uwagi (oczekiwano np. U-P001).');
    return { seq: Number(m[1]) };
  }
  if (typeof args.id === 'string' && args.id.trim()) return { id: args.id.trim().toLowerCase() };
  throw bad('note_key_required', 'Podaj number (np. U-P001) albo id uwagi.');
}

export function noteStatus(v: unknown, allowAll: true): NoteStatus | 'wszystkie';
export function noteStatus(v: unknown, allowAll?: false): NoteStatus;
export function noteStatus(v: unknown, allowAll = false): NoteStatus | 'wszystkie' {
  if (v === 'nowa' || v === 'zrobione') return v;
  if (allowAll && v === 'wszystkie') return v;
  throw bad(
    'bad_status',
    allowAll ? 'Status: nowa, zrobione albo wszystkie.' : 'Status: nowa albo zrobione.',
  );
}
