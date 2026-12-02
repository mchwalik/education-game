/**
 * Kolekcja z epokami: składanie zdarzeń `word_saved`, `word_removed`, `removal_undone` w stan.
 *
 * Wszystko poniżej jest funkcją ZBIORU zdarzeń (nie ich kolejności dotarcia): wynik zależy tylko od
 * tego, jakie zdarzenia istnieją, a tam, gdzie kolejność ma znaczenie, od porządku D5.
 *
 * REGUŁY KONFLIKTÓW (dwa urządzenia offline) — pełna lista, każda ma test w `test/collection.test.ts`:
 *
 *  K1  Hasło = epoka: `item_id = en:<lemat>#<epoka>`. Rekord epoki powstaje ze `word_saved`.
 *      Dwa zapisy tej samej epoki (oba urządzenia zapisały lemat offline jako #1): dane bierze zapis
 *      pierwszy wg D5, kontekst (zdanie źródłowe) z obu zapisów jest łączony bez duplikatów.
 *  K2  Usunięcie jest atrybutem ZDARZENIA, nie kolejności: epoka jest usunięta, gdy istnieje
 *      `word_removed` jej `item_id`, którego `event_id` nie został cofnięty przez `removal_undone`
 *      (pole `removed_event_id`). Dwa równoległe usunięcia to dwa zdarzenia — cofnięcie jednego nie
 *      przywraca hasła (usunięcie wygrywa; użytkownik mógł chcieć usunąć). Usunięcie i zapis tej
 *      samej epoki (zapis „nie wiedział” o usunięciu): usunięcie wygrywa niezależnie od `ts`.
 *  K3  Cofnięcie usuwa tylko wskazane usunięcie; `removal_undone` bez znanego `removed_event_id`
 *      (zdarzenie jeszcze nie dotarło) jest na razie bez skutku i zadziała po jego dotarciu.
 *  K4  Najwyżej jedna AKTYWNA epoka na `lemma_key`: wśród epok zapisanych i nieusuniętych wygrywa
 *      NAJWYŻSZA; niższe dostają status `superseded` (ich oceny nie wpływają na harmonogram).
 *      Przykład: A usunęło #1 i zapisało #2, B offline cofnęło usunięcie #1 → po scaleniu aktywne
 *      jest #2, #1 jest `superseded`; cofnięcie nie ma skutku po późniejszym ponownym zapisie.
 *  K5  Oceny (`rating`) należą do epoki z `item_id`. Do harmonogramu liczą się tylko oceny epoki
 *      aktywnej. Ocena epoki usuniętej/`superseded` przepada z harmonogramu, ale zostaje w rekordzie
 *      epoki (cofnięcie usunięcia odtwarza ją w całości — „TA SAMA epoka i historia ocen”).
 *  K6  Epoka bez `word_saved` (np. samo `rating`/`word_removed`, zapis jeszcze nie dotarł) nie
 *      tworzy wpisu; jej zdarzenia czekają i zadziałają po dotarciu zapisu.
 */
import {
  parseItemId,
  payloadOf,
  str,
  type Diagnostics,
  type EntryKind,
  type JournalEvent,
} from './events.ts';

export interface SentenceContext {
  sentence_id: string | null;
  sentence: string;
}

export interface RatingRecord {
  event_id: string;
  ts: string;
  device_id: string;
  game: number;
  grade: 'Good' | 'Hard' | 'Again';
  outcome: 'correct' | 'wrong' | 'dunno' | null;
  solved: boolean | null;
  task_id: string | null;
}

export type EpochStatus = 'active' | 'removed' | 'superseded';

export interface EpochRecord {
  item_id: string;
  lemma_key: string;
  epoch: number;
  kind: EntryKind;
  word: string;
  lemma: string;
  gloss: string;
  gloss_ctx: string | null;
  source: string | null;
  phrase_only: boolean;
  /** `ts` pierwszego zapisu (D5). */
  added_at: string;
  saved_event_id: string;
  contexts: SentenceContext[];
  status: EpochStatus;
  /** `event_id` nieodwołanych usunięć (puste dla aktywnej). */
  removal_event_ids: string[];
  /** Oceny po deduplikacji (item_id, task_id), w porządku D5. */
  ratings: RatingRecord[];
}

export interface CollectionState {
  /** Aktywne hasła (jedno na lemma_key), posortowane po `added_at`, potem `item_id`. */
  active: EpochRecord[];
  /** Usunięte epoki, które można cofnąć (najnowsze usunięcie pierwsze). */
  removed: EpochRecord[];
  /** Wszystkie rekordy epok (z `status`), posortowane po `item_id`. */
  epochs: EpochRecord[];
  /** Najwyższa znana epoka per `lemma_key` — z niej klient liczy następną epokę przy ponownym zapisie. */
  highestEpoch: Record<string, number>;
}

const GRADES = ['Good', 'Hard', 'Again'] as const;
const OUTCOMES = ['correct', 'wrong', 'dunno'] as const;

function asGrade(v: unknown): RatingRecord['grade'] | null {
  return (GRADES as readonly unknown[]).includes(v) ? (v as RatingRecord['grade']) : null;
}

/** Zdarzenia już przygotowane przez `prepareEvents` (posortowane D5, bez duplikatów). */
export function foldCollection(
  sorted: readonly JournalEvent[],
  diag?: Diagnostics,
): CollectionState {
  const epochs = new Map<string, EpochRecord>();
  const removalEvents = new Map<string, { itemId: string; order: number }>();
  const undone = new Set<string>();
  const ratingsByItem = new Map<string, RatingRecord[]>();
  const seenTask = new Set<string>();
  const bad = (e: JournalEvent, reason: string) =>
    diag?.badPayload.push({ event_id: e.event_id, type: e.type, reason });

  sorted.forEach((e, order) => {
    const p = payloadOf(e);
    switch (e.type) {
      case 'word_saved': {
        const itemId = str(p, 'item_id');
        const id = parseItemId(itemId);
        if (!itemId || !id) return bad(e, 'item_id nie jest w formacie D1');
        const word = str(p, 'word');
        const lemma = str(p, 'lemma');
        if (!word || !lemma) return bad(e, 'brak word/lemma');
        const sentence = str(p, 'sentence');
        const sentenceId = str(p, 'sentence_id') ?? null;
        const ctx: SentenceContext | null =
          sentence !== undefined && sentence !== '' ? { sentence_id: sentenceId, sentence } : null;
        const existing = epochs.get(itemId);
        if (existing) {
          // K1: dane z pierwszego zapisu, kontekst łączony
          if (
            ctx &&
            !existing.contexts.some(
              (c) => c.sentence_id === ctx.sentence_id && c.sentence === ctx.sentence,
            )
          )
            existing.contexts.push(ctx);
          return;
        }
        epochs.set(itemId, {
          item_id: itemId,
          lemma_key: id.lemmaKey,
          epoch: id.epoch,
          kind: id.kind,
          word,
          lemma,
          gloss: str(p, 'gloss') ?? '',
          gloss_ctx: str(p, 'gloss_ctx') ?? null,
          source: str(p, 'source') ?? null,
          phrase_only: p.phrase_only === true,
          added_at: e.ts,
          saved_event_id: e.event_id,
          contexts: ctx ? [ctx] : [],
          status: 'active',
          removal_event_ids: [],
          ratings: [],
        });
        return;
      }
      case 'word_removed': {
        const itemId = str(p, 'item_id');
        if (!itemId || !parseItemId(itemId)) return bad(e, 'item_id nie jest w formacie D1');
        removalEvents.set(e.event_id, { itemId, order });
        return;
      }
      case 'removal_undone': {
        const target = str(p, 'removed_event_id');
        if (!target) return bad(e, 'brak removed_event_id');
        undone.add(target);
        return;
      }
      case 'rating': {
        // D2: podmioty oceny = item_id (gry 1,3,4,5,6) albo item_ids (Rozsypanka, każdemu ta sama
        // ocena, z jego epoką). item_id null i brak item_ids = zadanie spoza kolekcji — bez wpływu.
        const subjects: string[] = [];
        if (typeof p.item_id === 'string') subjects.push(p.item_id);
        if (Array.isArray(p.item_ids))
          for (const x of p.item_ids) if (typeof x === 'string') subjects.push(x);
        if (subjects.length === 0) return;
        if (subjects.some((x) => !parseItemId(x))) return bad(e, 'item_id nie jest w formacie D1');
        const grade = asGrade(p.grade);
        if (!grade) return bad(e, 'grade spoza Good/Hard/Again');
        const outcome = (OUTCOMES as readonly unknown[]).includes(p.outcome)
          ? (p.outcome as RatingRecord['outcome'])
          : null;
        const taskId = str(p, 'task_id') ?? null;
        for (const itemId of subjects) {
          if (taskId !== null) {
            // jedno zadanie ocenia dane hasło raz (np. słowo dwa razy w zdaniu Rozsypanki)
            const k = `${itemId}|${taskId}`;
            if (seenTask.has(k)) continue;
            seenTask.add(k);
          }
          const rec: RatingRecord = {
            event_id: e.event_id,
            ts: e.ts,
            device_id: e.device_id,
            game: typeof p.game === 'number' ? p.game : 0,
            grade,
            outcome,
            solved: outcome === null ? null : outcome === 'correct',
            task_id: taskId,
          };
          const list = ratingsByItem.get(itemId);
          if (list) list.push(rec);
          else ratingsByItem.set(itemId, [rec]);
        }
        return;
      }
      default:
        return;
    }
  });

  // K2/K3: usunięcie = istnieje nieodwołane word_removed
  const removalsByItem = new Map<string, { id: string; order: number }[]>();
  for (const [id, r] of removalEvents) {
    if (undone.has(id)) continue;
    const l = removalsByItem.get(r.itemId) ?? [];
    l.push({ id, order: r.order });
    removalsByItem.set(r.itemId, l);
  }
  for (const rec of epochs.values()) {
    const rem = removalsByItem.get(rec.item_id);
    if (rem && rem.length > 0) {
      rec.status = 'removed';
      rec.removal_event_ids = rem.sort((a, b) => a.order - b.order).map((r) => r.id);
    }
    rec.ratings = ratingsByItem.get(rec.item_id) ?? [];
  }

  // K4: jedna aktywna epoka per lemma_key — najwyższa nieusunięta
  const bestByKey = new Map<string, EpochRecord>();
  const highestEpoch: Record<string, number> = {};
  for (const rec of epochs.values()) {
    highestEpoch[rec.lemma_key] = Math.max(highestEpoch[rec.lemma_key] ?? 0, rec.epoch);
    if (rec.status !== 'active') continue;
    const cur = bestByKey.get(rec.lemma_key);
    if (!cur || rec.epoch > cur.epoch) bestByKey.set(rec.lemma_key, rec);
  }
  for (const rec of epochs.values()) {
    if (rec.status === 'active' && bestByKey.get(rec.lemma_key) !== rec) rec.status = 'superseded';
  }

  const all = [...epochs.values()].sort((a, b) =>
    a.item_id < b.item_id ? -1 : a.item_id > b.item_id ? 1 : 0,
  );
  const byAdded = (a: EpochRecord, b: EpochRecord) =>
    a.added_at < b.added_at ? -1 : a.added_at > b.added_at ? 1 : a.item_id < b.item_id ? -1 : 1;
  const lastRemoval = (r: EpochRecord) =>
    Math.max(...r.removal_event_ids.map((id) => removalEvents.get(id)?.order ?? -1));
  return {
    active: all.filter((r) => r.status === 'active').sort(byAdded),
    removed: all
      .filter((r) => r.status === 'removed')
      .sort((a, b) => lastRemoval(b) - lastRemoval(a)),
    epochs: all,
    highestEpoch,
  };
}

/**
 * Następny `item_id` przy zapisie lematu: istniejąca aktywna epoka → ta sama (zapis nic nie robi),
 * w przeciwnym razie najwyższa znana + 1 (nowa epoka po usunięciu), a przy braku historii #1.
 */
export function nextItemIdForSave(
  state: CollectionState,
  lemmaKey: string,
): { itemId: string; alreadyActive: boolean } {
  const active = state.active.find((r) => r.lemma_key === lemmaKey);
  if (active) return { itemId: active.item_id, alreadyActive: true };
  const next = (state.highestEpoch[lemmaKey] ?? 0) + 1;
  return { itemId: `${lemmaKey}#${next}`, alreadyActive: false };
}
