/**
 * Filtr treści nowych tytułów (ocena wiekowa aplikacji — kwestionariusz IARC / PEGI).
 *
 * Kryteria oparte na danych katalogu Project Gutenberg (pg_catalog.csv z lustra PGLAF, 03.12.2026, 79 769 pozycji;
 * 62 161 angielskich tekstów), a nie na zgadywanych nazwach:
 *  - półki: „Category: Sexuality & Erotica” (125 pozycji, 69 angielskich), „Erotic Fiction” (16 / 7),
 *  - tematy LCSH: „Erotic fiction”, „Erotic literature”, „Erotic poetry, …”, „Pornography”, „Bawdy poetry”,
 *    „Sadomasochism -- Fiction”, „Sadism -- Fiction”, „Masochism -- Fiction”,
 *    „Sexual dominance and submission -- Fiction”, „Sexual intercourse”, „Sex instruction …”.
 * Te same nazwy zwracają RDF katalogu (pgterms:bookshelf, dcterms:subject) i Gutendex (bookshelves, subjects).
 *
 * Świadomie NIE blokujemy tematów „Rape -- Fiction”, „Prostitution -- Fiction”, „Seduction -- Fiction”,
 * „Courtesans -- Fiction”, „Incest -- Fiction”, „Flagellation”: w danych trafiają głównie w klasykę bez treści
 * dosłownych (Tess, Clarissa, Moll Flanders, Zmartwychwstanie, Dama kameliowa, White Jacket Melville’a).
 */

/** Tematy/półki/tytuły wskazujące na treści erotyczne (bez rozróżniania wielkości liter). */
export const BLOCKED_SUBJECT =
  /erotic|pornograph|sexually explicit|obscen|bawdy|\b(?:sado)?masochism\b|\bsadism\b|sexual dominance|sexual intercourse|sex instruction/i;

export function isBlockedSubjects(subjects: string[]): boolean {
  return subjects.some((s) => BLOCKED_SUBJECT.test(s));
}

/**
 * Domyślna lista zablokowanych numerów (łączona z PUBLIC_BLOCKED_BOOKS).
 * Uzasadnienie: katalog PG klasyfikuje tematy i półki osobno dla każdego wydania/tomu, niespójnie. Dla dzieł,
 * których CHOĆ JEDNO wydanie PG oznaczył jako erotykę, pozostałe tomy/wydania tego samego dzieła przechodzą
 * filtr metadanych — blokujemy je numerami (stan katalogu 03.12.2026, tylko teksty angielskie).
 */
const DEFAULT_BLOCKED_GROUPS: Record<string, string> = {
  // Pamiętniki Casanovy: tomy 09 (2959), 15 (2965) i Vol. V (39305) mają półkę „Sexuality & Erotica”; reszta nie.
  casanova:
    '2951,2952,2953,2954,2955,2956,2957,2958,2960,2961,2962,2963,2964,2966,2967,2968,2969,2970,2971,2972,' +
    '2973,2974,2975,2976,2977,2978,2979,2980,2981,39301,39302,39303,39304,39306',
  // Satyricon (Petroniusz): „Complete” (5225) na półce „Erotic Fiction”, tom 07 (5224) w „Sexuality & Erotica”.
  satyricon: '5218,5219,5220,5221,5222,5223,5611',
  // Dekameron: tomy I/II (3726, 13102) na półce „Erotic Fiction”; inne wydania bez półki.
  decameron: '23700,52617,52618',
  // „The Book of the Thousand Nights and a Night” + „Supplemental Nights” w przekładzie R. F. Burtona — wydanie
  // nieocenzurowane z przypisami i „Terminal Essay” o praktykach seksualnych; PG nie daje mu tematów erotycznych.
  burton_nights:
    '3435,3436,3437,3438,3439,3440,3441,3442,3443,3444,3445,3446,3447,3448,3449,3450,51252,51775,52564,' +
    '53254,54257,54525,54778,55091,55587,58360,59156,59953,60889,61974,62140,63266,64384',
};

export const DEFAULT_BLOCKED_BOOKS: readonly string[] = Object.values(DEFAULT_BLOCKED_GROUPS)
  .join(',')
  .split(',');
