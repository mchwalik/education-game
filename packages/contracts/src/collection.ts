/**
 * Wpis kolekcji — model do odczytu, wyliczany z dziennika zdarzeń (`word_saved` … `word_removed`,
 * `rating`) i trzymany lokalnie w IndexedDB. Odpowiada obiektowi z magazynu `eg_saved_v1`
 * (czytanie/gry) rozszerzonemu o pola widoku Kolekcja (stan, uznane odpowiedzi, konteksty).
 */
import {
  Type,
  int,
  obj,
  opt,
  strEnum,
  BookId,
  IsoTimestamp,
  ItemId,
  LemmaKey,
  LemmaPos,
  NonEmptyString,
  SaveSource,
  SentenceId,
  type Static,
} from './common.ts';

export const ENTRY_STATE_VALUES = ['new', 'review', 'mastered'] as const;
export const EntryState = strEnum(ENTRY_STATE_VALUES, {
  description: 'Mockup: swieze = Nowe, wraca = W powtórkach, siedzi = Opanowane. Wyliczane z FSRS.',
});

export const EntryContext = obj({
  book_id: opt(BookId),
  book_title: opt(
    Type.String({ description: 'Tytuł lektury (mockup: `book`); brak = „inna lektura”.' }),
  ),
  chapter: opt(int({ minimum: 1 })),
  sentence_id: opt(SentenceId),
  text: Type.String({ minLength: 1, description: 'Zdanie bez znaczników kursywy.' }),
});

export const CollectionEntry = obj(
  {
    item_id: ItemId,
    lemma_key: LemmaKey,
    epoch: int({ minimum: 1 }),
    kind: strEnum(['word', 'phrase', 'pair'] as const),
    pos: opt(LemmaPos),
    word: NonEmptyString,
    lemma: NonEmptyString,
    gloss: Type.String(),
    gloss_ctx: opt(Type.String()),
    no_gloss: opt(Type.Boolean({ description: 'Brak polskiego znaczenia (mockup: `noGloss`).' })),
    phrase_only: opt(
      Type.Boolean({ description: 'Słowo istnieje tylko we frazie (mockup: `phraseOnly`).' }),
    ),
    source: SaveSource,
    added_at: IsoTimestamp,
    state: EntryState,
    contexts: Type.Array(EntryContext),
    accepted_answers: Type.Array(NonEmptyString, {
      description:
        'Uznane odpowiedzi użytkownika (mockup: `acc`). Zamrożony kolekcja.html je WYŚWIETLA: sekcja ' +
        '„Twoje uznane odpowiedzi” z przyciskiem „Usuń”, a `acc` wchodzi też do tekstu wyszukiwarki. ' +
        'Uznawanie odpowiedzi usunięto jednak z gier (uwagi #36, #39, #40), więc żadne zdarzenie nie zasila pola — ' +
        'zawsze `[]`. Zostaje w kontrakcie wyłącznie dla zgodności z kolekcja.html; usunięcie to decyzja koordynatora ' +
        '(zmiana mockupu), nie kontraktów.',
    }),
  },
  { title: 'CollectionEntry' },
);

export type CollectionEntry = Static<typeof CollectionEntry>;
