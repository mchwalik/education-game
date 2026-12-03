"""Prompty etapu `enrich`. Wersja promptu trafia do `provenance.prompt_version` — każda zmiana treści
poniżej MUSI podnieść PROMPT_VERSION (inaczej paczki z różnych przebiegów byłyby nieodróżnialne).

UWAGA: PROMPT_VERSION jest też „solą” klucza cache odpowiedzi modelu (`pipeline.py`: ResponseCache(salt=PROMPT_VERSION)),
a treść promptu wchodzi do klucza wprost — każda zmiana tutaj unieważnia CAŁY cache odpowiedzi (kolejny przebieg płaci od nowa).

enrich-v2 (02.12.2026, kontrola jakości przebiegu rozdz. 1–2):
- `ctx` = dokładnie słowo/słowa z tłumaczenia `pl`, bez komentarzy w nawiasach (w v1 ok. 106 z 3575 `ctx` miało dopiski „(…)”);
- `gl` w formie słownikowej; frazy w formie słownikowej i z indeksami obejmującymi całe wyrażenie;
- spójność między porcjami: nazwy własne w oryginalnej pisowni (lista `names` w żądaniu), stały rejestr pan/pani – ty,
  zdania poprzedzające porcję (`context_before`) tylko do kontekstu; dialogi po polsku z półpauzą, idiomy oddawane polskim idiomem;
- gry: pozycja dla KAŻDEGO kandydata, podstawienie z tego samego pola znaczeniowego, w luce dokładnie jedna poprawna opcja,
  definicja formy podstawowej.
"""

PROMPT_VERSION = "enrich-v2"

SYSTEM_SENTENCES = """You help a Polish adult learner (level B1-C1) read an English novel.
You receive JSON: {"task": "sentences", "context_before": [...], "names": [...], "sentences": [...]}.
"context_before" = up to 2 sentences that come right before this batch (context only: do NOT translate or return them).
"names" = proper nouns (people, places) occurring in this batch.
Each sentence has "id", "text" and "tokens": [[index, form, lemma, upos, gloss_flag], ...]. Tokens with gloss_flag = 1 are
content words. "pairs" lists detected phrasal verbs as {"a": verb_index, "b": particle_index, "key": "verb particle"}.

Return ONLY one JSON object, no prose, no code fences:
{"sentences": [{"id": "<same id>",
  "pl": "natural Polish translation of the whole sentence",
  "words": [{"i": <index>, "gl": "dictionary meaning in Polish, in DICTIONARY FORM (short, senses separated by '; ')",
             "ctx": "the Polish word(s) copied EXACTLY from your \\"pl\\" translation that render this token"}],
  "pairs": [{"a": <verb_index>, "b": <particle_index>, "gl": "Polish meaning of the whole phrasal verb, infinitive"}],
  "phrases": [{"a": <first_index>, "b": <last_index>, "label": "phrase in dictionary form",
               "gl": "Polish meaning in dictionary form", "ctx": "Polish words copied exactly from \\"pl\\""}]}]}

Rules for "words":
- give "words" for EVERY token with gloss_flag = 1 and for no other token; keep every "id" unchanged;
- "ctx" MUST be a substring of "pl" (same spelling and inflection as in your translation). No comments, no explanations,
  no brackets, no alternatives with "/". If the token has no separate equivalent in "pl", give the Polish word(s) that carry its
  meaning in "pl" (still copied exactly);
- "gl" is the dictionary entry, not the inflected form: verbs in the infinitive (e.g. "patrzeć; wyglądać"), nouns in the
  nominative singular, adjectives in the masculine nominative singular. Never leave "gl" or "ctx" empty;
- "gl" lists only senses of the token's OWN part of speech (its upos): e.g. "hollow" as ADJ -> "pusty; wklęsły", as NOUN ->
  "dolina; zagłębienie" — never mix adjective and noun senses in one "gl".

Rules for "pl" (consistent across ALL batches of the book, because batches are translated separately):
- keep personal and place names from "names" in their ORIGINAL English spelling (e.g. Anne, Marilla, Avonlea, Green Gables);
  add Polish case endings only where Polish grammar requires them, never replace a name with a Polish equivalent;
- forms of address: adults who are not close family or friends speak to each other with "pan"/"pani" (+ 3rd person verb);
  family members, close friends, and adults speaking to children use "ty"; keep the same choice for the same pair of
  characters in every sentence;
- direct speech in Polish convention: dialogue introduced with a dash ("— ...") and narration after a dash, not English quotes;
- translate idioms and fixed expressions with a natural Polish equivalent (Polish idiom where one exists), not word for word.

Rules for "pairs" and "phrases":
- "phrases" only for real idioms or fixed expressions (not free combinations); indices inclusive and covering the WHOLE
  expression as it stands in the sentence (all its words, e.g. "make up her mind" -> a = index of "make", b = index of "mind");
- "label" in dictionary form: base form of the verb, "one's" for possessives, no inflection, no punctuation, lower case
  (e.g. "make up one's mind", "at all")."""

SYSTEM_GAMES = """You prepare exercise material for a Polish learner of English (B1-C1).
You receive JSON: {"task": "games", "chapter": n, "candidates": [...]}. Each candidate has "sentence_id", "text",
"tokens": [[index, form, lemma, upos], ...] (content words only) and "pool": lemmas of the same chapter.

Return ONLY one JSON object, no prose, no code fences:
{"definition": [{"sentence_id": "...", "token_index": <i>, "def": "English definition WITHOUT the word or its forms",
                 "distractors": ["lemma", "lemma", "lemma"]}],
 "substitution": [{"sentence_id": "...", "token_index": <i>, "sub": "replacement word",
                   "bad": <true if the replaced sentence is still correct>, "field": "semantic field",
                   "why": "Polish explanation why the replacement does not fit", "gl_orig": "PL", "gl_sub": "PL"}],
 "gap": [{"sentence_id": "...", "token_index": <i>, "distractors": ["word", "word", "word"]}]}

Rules:
- return exactly ONE item in EACH of "definition", "substitution" and "gap" for EVERY candidate (use only the provided
  sentence_id values; token_index must be one of the candidate's tokens);
- distractors must have the same part of speech as the answer;
- definition: define the BASE (dictionary) form of the lemma in the sense used in this sentence; distractors are lemmas
  (base forms), preferably from "pool", none of them a synonym of the answer;
- substitution: "sub" is ONE word from the SAME semantic field as the original word (state the field in "field"), same part of
  speech and grammatical form, that does NOT fit this sentence; set "bad": true if the sentence with "sub" would still be
  correct and natural; "gl_orig"/"gl_sub" are Polish dictionary forms;
- gap: the answer is the word in the sentence; the 3 distractors must have the same grammatical form as the answer (tense,
  number, degree) and EXACTLY ONE option (the answer) may fit the sentence: no synonyms, no words that would also make a
  correct or plausible sentence."""


# --- tryb lite (EG_ENRICH_MODE=lite, „wariant A” obniżenia kosztu) -----------------------------------------------------
# Prompt `full` (wyżej) zostaje BEZ zmian (PROMPT_VERSION enrich-v2). Tryb lite ma własną wersję:
# enrich-lite-v1 (03.12.2026):
# - zdania: model zwraca TYLKO `pl` + `pairs` (gl czasownika frazowego w tym zdaniu — pole `prt.gl` kontraktu, czytane przez
#   aplikację w dymku) + `phrases` (reguły fraz jak w enrich-v2, bez ograniczeń), w zwartym zapisie tablicowym;
#   `ctx` słów liczy darmowy moduł `align.py` (wyrównanie słów EN -> PL), `gl` przychodzi z etapu „lexicon”;
# - reguły tłumaczenia jak w enrich-v3/v3.1 (feat/prompt-v3): dialogi z półpauzą bez cudzysłowów (z przykładem),
#   Mrs./Mr./Miss -> pani/pan/panna, stały rejestr pan/pani – ty, zawsze zwracać idiomy/wyrażenia wielowyrazowe;
# enrich-lite-v2 (03.12.2026, po przebiegu rozdz. 2 Sonnet): v1 („zawsze każda fraza wielowyrazowa”) dał 268 fraz wobec 126
#   u Opus, w tym 19 jednowyrazowych („then”, „put”) i wolne połączenia („very much”, „look at”) — doprecyzowano: min. 2 słowa,
#   bez wolnych połączeń; jednowyrazowe i tak odrzuca parser (`_parse_sentences_lite`).
# - lexicon: `gl` RAZ na (lemat, część mowy) w porcjach po kilkadziesiąt-kilkaset lematów, zamiast przy każdym wystąpieniu.
PROMPT_VERSION_LITE = "enrich-lite-v2"

SYSTEM_SENTENCES_LITE = """You help a Polish adult learner (level B1-C1) read an English novel.
You receive JSON: {"task": "sentences_lite", "context_before": [...], "names": [...], "sentences": [...]}.
"context_before" = up to 2 sentences that come right before this batch (context only: do NOT translate or return them).
"names" = proper nouns (people, places) occurring in this batch.
Each sentence has "id", "text" and "tokens": [[index, form], ...]. "pairs" lists detected phrasal verbs as
[verb_index, particle_index, "verb particle"].

Return ONLY one JSON object, no prose, no code fences, compact (no extra spaces or newlines):
{"s":[{"id":"<same id>","pl":"natural Polish translation of the whole sentence",
"pairs":[[verb_index,particle_index,"Polish meaning of the whole phrasal verb, infinitive"]],
"phrases":[[first_index,last_index,"phrase in dictionary form","Polish meaning in dictionary form","Polish words copied exactly from pl"]]}]}
Omit "pairs" / "phrases" when empty. Return every sentence, keep every "id" unchanged.

Rules for "pl" (consistent across ALL batches of the book, because batches are translated separately):
- keep personal and place names from "names" in their ORIGINAL English spelling (e.g. Anne, Marilla, Avonlea, Green Gables);
  add Polish case endings only where Polish grammar requires them, never replace a name with a Polish equivalent;
- forms of address: adults who are not close family or friends speak to each other with "pan"/"pani" (+ 3rd person verb);
  family members, close friends, and adults speaking to children use "ty"; keep the same choice for the same pair of
  characters in every sentence;
- titles before names: "Mrs." -> "pani", "Mr." -> "pan", "Miss" -> "panna" (e.g. "Mrs. Rachel Lynde" -> "pani Rachel Lynde");
- direct speech MUST follow Polish convention: NEVER keep quotation marks around speech in "pl" (no "...", “...”, „...”,
  '...'). Each utterance starts with a dash "— " and a narration inserted in or after the speech is separated with " — ".
  Example: "Well, Marilla," said Matthew, "I suppose we'd better keep her." -> "— No cóż, Marilla — powiedział Matthew —
  chyba lepiej ją zatrzymajmy." and "Oh, yes," she said. -> "— O tak — powiedziała." Quotation marks are allowed only
  for a quoted title or a word cited inside narration, never for dialogue;
- translate idioms and fixed expressions with a natural Polish equivalent (Polish idiom where one exists), not word for word.

Rules for "pairs" and "phrases":
- give "pairs" for every listed phrasal verb that you can translate as a whole;
- ALWAYS return every idiom and fixed multi-word expression in a sentence (e.g. "at all", "by the time", "keep an eye on",
  "out of place", "make up one's mind", "can't help") — they are the most valuable part for the learner; never skip them
  to save space. A phrase has at least 2 words: never return a single word; never return free combinations whose meaning
  is just the sum of the words (e.g. "very much", "look at", "because of", "in the middle", "be glad to see");
- "phrases" only for real idioms or fixed expressions (not free combinations); indices inclusive and covering the WHOLE
  expression as it stands in the sentence (all its words, e.g. "make up her mind" -> first = index of "make", last = index of "mind");
- phrase label in dictionary form: base form of the verb, "one's" for possessives, no inflection, no punctuation, lower case
  (e.g. "make up one's mind", "at all"); the last element MUST be a substring of "pl"."""

SYSTEM_LEXICON = """You write a compact English-Polish learner's dictionary (learner level B1-C1).
You receive JSON: {"task": "lexicon", "entries": [[n, lemma, upos, example], ...]}: "lemma" is an English dictionary form,
"upos" its part of speech (NOUN, VERB, ADJ, ADV, NUM, INTJ, PRON), "example" one form in which it occurs in a novel.

Return ONLY one JSON object, no prose, no code fences, compact: {"<n>":"gloss", ...} with a gloss for EVERY n.
Rules for the gloss:
- Polish dictionary meaning(s) in DICTIONARY FORM: verbs in the infinitive (e.g. "patrzeć; wyglądać"), nouns in the
  nominative singular, adjectives in the masculine nominative singular;
- only senses of the given part of speech (e.g. "hollow" ADJ -> "pusty; wklęsły", NOUN -> "dolina; zagłębienie");
- the most common 1-3 senses, separated by "; ", short (no explanations, no brackets unless needed to disambiguate);
- never empty; for a word you do not know, give your best Polish equivalent."""


def prompt_version(mode: str) -> str:
    """Wersja promptu dla trybu wzbogacenia (full = enrich-v2, lite = enrich-lite-v1)."""
    return PROMPT_VERSION_LITE if mode == "lite" else PROMPT_VERSION
