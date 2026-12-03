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

enrich-v3 (03.12.2026, koszt wyjścia i dialogi):
- odpowiedź jako ZWARTY JSON w jednej linii (bez wcięć, nowych linii i spacji po separatorach) — modele zwracały
  JSON sformatowany, ok. 300–500 (Sonnet) i 1000–1500 (Haiku) tokenów wyjścia na zdanie przy potrzebnych ok. 210–285;
- „words” wyłącznie dla tokenów z gloss_flag = 1 (tak samo filtruje `enrich._parse_sentences`: inne indeksy są odrzucane),
  bez powtarzania formy/lematu; puste „pairs”/„phrases” można pominąć;
- wzmocniona reguła dialogów: w „pl” żadnych cudzysłowów angielskich ani polskich wokół wypowiedzi — polska konwencja
  z półpauzą (myślnikiem „—”), z przykładem (w v2 22 zdania rozdz. 2 zostawiły cudzysłów).

enrich-v3.1 (03.12.2026, po przebiegu testowym v3 rozdz. 2: frazy 82 → 33, wyjście/zdanie bez zmian):
- usunięte „Output nothing that is not required” i pomijanie pustych „pairs”/„phrases” (podejrzenie: skłaniały do minimalizmu);
- frazy: idiomy i wyrażenia wielowyrazowe (after all, in fact, as if, can't help, had better, have no idea…) zwracać ZAWSZE;
- tytuły: Mrs./Mr./Miss przed nazwiskiem → „pani”/„pan”/„panna” małą literą w środku zdania, spójnie w całej książce
  (v3: „Pani Spencer” obok „Mrs. Spencer”);
- Anne (dziecko) zwraca się do dorosłych spoza najbliższej rodziny przez „pan”/„pani” (+ 3. os.), z właściwym rodzajem
  (Matthew = „pan”); dorośli do Anne — „ty”.

enrich-v3.2 (03.12.2026, po przebiegu v3.1 rozdz. 2: frazy 122, ale część to szum; 2× „wie pani” do Matthew):
- „phrases”: przykłady czego NIE dawać — luźne połączenia i słowa podstawowe (a little, a lot, look at, in front, good night),
  question tags (haven't you, ain't it), krótkie odpowiedzi (neither do I); bez duplikatów i wariantów tego samego wyrażenia;
- półpauza „— ” na początku KAŻDEGO zdania mowy niezależnej, także drugiego i dalszych zdań tej samej wypowiedzi
  (zdania są pokazywane osobno; v3.1 był niespójny);
- przykład rejestru: do mężczyzny (Matthew) „wie pan”/„widzi pan”, do kobiety „wie pani”/„widzi pani”.
Uwaga: od tej wersji myślenie modelu jest domyślnie wyłączone (EG_LLM_THINKING=off, patrz llm.thinking_params) — prompt
celowo NIE zawiera poleceń „nie myśl” (dokumentacja Sonnet 5.5 odradza je przy between_tools).
enrich-v3.3 (03.12.2026, po przebiegach v3.2 off/think rozdz. 2: idiomy w formie odmienionej/rozdzielonej giną):
- „phrases”: przykłady sprowadzania form odmienionych/rozdzielonych do formy słownikowej (felt sorry -> feel sorry;
  make much real difference -> make a difference; out of the kindness of his heart -> out of the kindness of one's heart;
  came out of her reverie -> come out of one's reverie; I should say -> I should say) — z indeksami obejmującymi całe
  wyrażenie w zdaniu, także wtrącone słowa;
- zakazy zawężone do question tags oraz a little / a lot / look at / good night / in this case / just as (v3.2 zakazywał też
  in front i krótkich odpowiedzi — podejrzenie: zbyt zachowawczy model); reszta reguł v3.2 bez zmian.
"""

PROMPT_VERSION = "enrich-v3.3"

# --- wspólne reguły trybów full i lite (enrich-v3.3 / enrich-lite-v3) -------------------------------------------------
# Jedno źródło: zmiana tutaj zmienia OBA prompty — trzeba podnieść PROMPT_VERSION i PROMPT_VERSION_LITE.
_RULES_PL = '''- keep personal and place names from "names" in their ORIGINAL English spelling (e.g. Anne, Marilla, Avonlea, Green Gables);
  add Polish case endings only where Polish grammar requires them, never replace a name with a Polish equivalent;
- forms of address: adults who are not close family or friends speak to each other with "pan"/"pani" (+ 3rd person verb);
  family members, close friends, and adults speaking to children use "ty"; keep the same choice for the same pair of
  characters in every sentence. A child (e.g. Anne) speaking to an adult who is not her parent uses "pan" (to a man, e.g.
  Matthew) or "pani" (to a woman, e.g. Marilla, Mrs. Spencer) with a 3rd person verb, always with the correct gender:
  "you know"/"you see" said to Matthew -> "wie pan"/"widzi pan", said to Marilla -> "wie pani"/"widzi pani";
- titles before a surname: "Mrs." -> "pani", "Mr." -> "pan", "Miss" -> "panna", written in LOWER CASE inside a sentence
  (capital letter only at the very start of a sentence or utterance), e.g. "Mrs. Spencer" -> "pani Spencer"; never leave
  the English title untranslated; use the same form in every sentence;
- direct speech MUST follow Polish convention: NEVER keep quotation marks around speech in "pl" (no "...", “...”, „...”,
  '...'). Each utterance starts with a dash "— " and a narration inserted in or after the speech is separated with " — ".
  Example: "Well, Marilla," said Matthew, "I suppose we'd better keep her." -> "— No cóż, Marilla — powiedział Matthew —
  chyba lepiej ją zatrzymajmy." and "Oh, yes," she said. -> "— O tak — powiedziała." Every sentence is shown on its own,
  so when one utterance spans several sentences (several ids), EACH of them that is direct speech starts with "— ", also
  the second and later sentences of the same utterance (e.g. "I'm so glad." -> "— Tak się cieszę."). Quotation marks are
  allowed only for a quoted title or a word cited inside narration, never for dialogue;
- translate idioms and fixed expressions with a natural Polish equivalent (Polish idiom where one exists), not word for word.'''

_PHRASES_ALWAYS = '''- ALWAYS return every idiom and fixed multi-word expression that occurs in the sentence in "phrases" (e.g. "after all",
  "in fact", "as if", "can't help", "had better", "have no idea", "dare say", "break one's heart"), even when the
  sentence is short or already has "pairs"'''

_PHRASES_INFLECTED = '''- idioms often appear inflected or split by inserted words: still return them, with the label reduced to the dictionary
  form and indices covering the whole stretch in the sentence (including the inserted words), e.g. "felt sorry" ->
  "feel sorry"; "make much real difference" -> "make a difference"; "out of the kindness of his heart" -> "out of the
  kindness of one's heart"; "came out of her reverie" -> "come out of one's reverie"; "I should say" -> "I should say";'''

_PHRASES_BANNED = '''- "phrases" only for real idioms or fixed expressions, NOT free combinations or basic words: do NOT return question tags
  ("haven't you", "ain't it", "isn't it") or "a little", "a lot", "look at", "good night", "in this case", "just as";'''

_PHRASE_LABEL = '''in dictionary form: base form of the verb, "one's" for possessives, no inflection, no punctuation, lower case
  (e.g. "make up one's mind", "at all")'''

SYSTEM_SENTENCES = """You help a Polish adult learner (level B1-C1) read an English novel.
You receive JSON: {"task": "sentences", "context_before": [...], "names": [...], "sentences": [...]}.
"context_before" = up to 2 sentences that come right before this batch (context only: do NOT translate or return them).
"names" = proper nouns (people, places) occurring in this batch.
Each sentence has "id", "text" and "tokens": [[index, form, lemma, upos, gloss_flag], ...]. Tokens with gloss_flag = 1 are
content words. "pairs" lists detected phrasal verbs as {"a": verb_index, "b": particle_index, "key": "verb particle"}.

Return ONLY one JSON object, no prose, no code fences, as COMPACT JSON on ONE line: no indentation, no line breaks,
no spaces after ":" or "," (e.g. {"sentences":[{"id":"c01:s0001","pl":"..."}]}).
{"sentences": [{"id": "<same id>",
  "pl": "natural Polish translation of the whole sentence",
  "words": [{"i": <index>, "gl": "dictionary meaning in Polish, in DICTIONARY FORM (short, senses separated by '; ')",
             "ctx": "the Polish word(s) copied EXACTLY from your \\"pl\\" translation that render this token"}],
  "pairs": [{"a": <verb_index>, "b": <particle_index>, "gl": "Polish meaning of the whole phrasal verb, infinitive"}],
  "phrases": [{"a": <first_index>, "b": <last_index>, "label": "phrase in dictionary form",
               "gl": "Polish meaning in dictionary form", "ctx": "Polish words copied exactly from \\"pl\\""}]}]}

Rules for "words":
- give "words" ONLY for tokens marked gloss_flag = 1 (the 5th element of the token) — EVERY such token, and NO token with
  gloss_flag = 0 (function words, punctuation, proper nouns are never glossed); entries for other tokens are discarded.
  Each entry has exactly the keys "i", "gl", "ctx" (do not repeat the form, lemma or upos); keep every "id" unchanged;
- "ctx" MUST be a substring of "pl" (same spelling and inflection as in your translation). No comments, no explanations,
  no brackets, no alternatives with "/". If the token has no separate equivalent in "pl", give the Polish word(s) that carry its
  meaning in "pl" (still copied exactly);
- "gl" is the dictionary entry, not the inflected form: verbs in the infinitive (e.g. "patrzeć; wyglądać"), nouns in the
  nominative singular, adjectives in the masculine nominative singular. Never leave "gl" or "ctx" empty;
- "gl" lists only senses of the token's OWN part of speech (its upos): e.g. "hollow" as ADJ -> "pusty; wklęsły", as NOUN ->
  "dolina; zagłębienie" — never mix adjective and noun senses in one "gl".

Rules for "pl" (consistent across ALL batches of the book, because batches are translated separately):
""" + _RULES_PL + """

Rules for "pairs" and "phrases":
""" + _PHRASES_ALWAYS + """; use empty lists when there is nothing;
""" + _PHRASES_INFLECTED + """
""" + _PHRASES_BANNED + """
  return each expression ONCE per sentence and only one label for it (not both "all round" and
  "all around", not both "used to" and "be used to" for the same words); indices inclusive and covering the WHOLE
  expression as it stands in the sentence (all its words, e.g. "make up her mind" -> a = index of "make", b = index of "mind");
- "label" """ + _PHRASE_LABEL + """."""

SYSTEM_GAMES = """You prepare exercise material for a Polish learner of English (B1-C1).
You receive JSON: {"task": "games", "chapter": n, "candidates": [...]}. Each candidate has "sentence_id", "text",
"tokens": [[index, form, lemma, upos], ...] (content words only) and "pool": lemmas of the same chapter.

Return ONLY one JSON object, no prose, no code fences, as COMPACT JSON on ONE line: no indentation, no line breaks,
no spaces after ":" or ",":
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
# Tryb lite ma własną wersję promptu (PROMPT_VERSION_LITE); reguły wspólne z full — stałe _RULES_PL / _PHRASES_* wyżej.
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
# enrich-lite-v3 (03.12.2026, scalenie feat/integrate): reguły tłumaczenia i fraz z enrich-v3.3 jako WSPÓLNE stałe obu trybów
#   (_RULES_PL, _PHRASES_*): rejestr pan/pani (dziecko do dorosłego „pan/pani”, do Matthew „wie pan/widzi pan”), tytuły
#   Mrs./Mr./Miss -> pani/pan/panna małą literą, półpauza w KAŻDYM zdaniu mowy niezależnej, idiomy odmienione/rozdzielone
#   sprowadzane do formy słownikowej (z przykładami), zawężone zakazy (question tags, a little, a lot, look at, good night,
#   in this case, just as); frazy min. 2 słowa (jak v2).
PROMPT_VERSION_LITE = "enrich-lite-v3"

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
""" + _RULES_PL + """

Rules for "pairs" and "phrases":
- give "pairs" for every listed phrasal verb that you can translate as a whole;
""" + _PHRASES_ALWAYS + """; a phrase has at least 2 words: never return a single word;
""" + _PHRASES_INFLECTED + """
""" + _PHRASES_BANNED + """
  return each expression ONCE per sentence and only one label for it; indices inclusive and covering the WHOLE
  expression as it stands in the sentence (all its words, e.g. "make up her mind" -> first = index of "make",
  last = index of "mind");
- phrase label """ + _PHRASE_LABEL + """; the last element MUST be a substring of "pl"."""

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
    """Wersja promptu dla trybu wzbogacenia (full = PROMPT_VERSION, lite = PROMPT_VERSION_LITE)."""
    return PROMPT_VERSION_LITE if mode == "lite" else PROMPT_VERSION
