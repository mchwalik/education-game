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
enrich-v3.4 (03.12.2026, uwaga Marcina U007 z aplikacji: „months” -> „weeks” — zdanie dalej poprawne, nie da się zgadnąć):
- gra Podstawienie (SYSTEM_GAMES, wspólny z trybem lite): „sub” z INNEJ kategorii znaczeniowej niż oryginał, tak żeby zdanie
  stało się wyraźnie niespójne / niedorzeczne w kontekście (four months -> four spoons), a nie tylko zmieniło szczegół;
  zakaz liczb, liczebników, jednostek czasu i miary, dni, miesięcy, pór roku, kolorów, kierunków, członków rodziny,
  synonimów, antonimów i słów z tej samej wąskiej klasy; „field” = kategoria słowa „sub”, „why” = dlaczego zdanie jest
  niedorzeczne. W kodzie: walidator substitution-check@2 (validators.py) odrzuca takie podstawienia niezależnie od modelu.
- gra Luka (uwaga toru N1: w batchach 1–2 książki 45 wszystkie luki odrzucone przez gap-ambiguity@2): model dawał jako
  dystraktory formy tego samego słowa (meet -> met/meets/meeting) albo słowa pasujące (parlor -> bedroom, four -> six);
  teraz 5 dystraktorów innych słów, zdanie z każdym wyraźnie błędne; kod wybiera 3 przechodzące test walidatora.
enrich-v3.5 (04.12.2026, uwagi Marcina U035/U036 z aplikacji, książka 11: „change the subject of conversation” i
  „in a low trembling voice” pokazane jako jedna fraza):
- „phrases”: TYLKO utrwalone wyrażenia (idiom, czasownik frazowy, stała kolokacja) i w MINIMALNEJ formie — indeksy
  obejmują wyłącznie słowa wyrażenia, bez dopełnień i określeń dookoła (change the subject of conversation -> tylko
  „change the subject”); zakaz zwykłych grup wyrazów: przyimek + przymiotniki + rzeczownik opisujące sposób
  (in a low trembling voice, in a soothing tone, with great curiosity), przymiotnik + rzeczownik o znaczeniu sumy słów
  (poor child, long sigh), rzeczownik + of + rzeczownik dosłownie (saucer of milk), luźne porównania (like a candle),
  fragmenty zdań z zaimkami osobowymi (as she spoke); test: czy polski odpowiednik to coś więcej niż przekład słów po kolei.
- W kodzie: `phrase_filter.judge` (phrase-filter@1) przycina zakres do słów klucza i odrzuca wolne grupy niezależnie od
  modelu (ten sam algorytm działa w aplikacji na już przetworzonych książkach).
"""

PROMPT_VERSION = "enrich-v3.5"

# --- wspólne reguły trybów full i lite (enrich-v3.5 / enrich-lite-v5) -------------------------------------------------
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
  ("haven't you", "ain't it", "isn't it") or "a little", "a lot", "look at", "good night", "in this case", "just as";
- a phrase is ONE unit to learn, so give it in its MINIMAL form: the indices cover ONLY the words of the expression, never
  the objects, complements or modifiers around it ("in a great hurry to change the subject of conversation" -> only
  "change the subject"; "worth the trouble of" -> "worth the trouble");
- NEVER return ordinary word groups whose meaning is just the sum of their words — they are learnt as single words:
  preposition + adjective(s) + noun describing manner ("in a low trembling voice", "in a soothing tone",
  "with great curiosity", "in a natural way"), adjective + noun ("poor child", "long sigh", "good practice"),
  literal noun + of + noun ("saucer of milk", "a chorus of voices"), loose comparisons ("like a candle", "very like a
  mouse"), parts of the sentence with he/she/they/we ("as she spoke"); test: return a group only if its Polish equivalent
  is more than a word-by-word translation (idiom, phrasal verb, fixed collocation such as "change the subject",
  "make up one's mind", "at once", "in the nick of time");'''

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
                   "bad": <true if the replaced sentence is still correct>, "field": "semantic category of sub",
                   "why": "Polish explanation why the replacement does not fit", "gl_orig": "PL", "gl_sub": "PL"}],
 "gap": [{"sentence_id": "...", "token_index": <i>, "distractors": ["word", "word", "word", "word", "word"]}]}

Rules:
- return exactly ONE item in EACH of "definition", "substitution" and "gap" for EVERY candidate (use only the provided
  sentence_id values; token_index must be one of the candidate's tokens);
- distractors must have the same part of speech as the answer;
- definition: define the BASE (dictionary) form of the lemma in the sense used in this sentence; distractors are lemmas
  (base forms), preferably from "pool", none of them a synonym of the answer;
- substitution: "sub" is ONE common English word with the same part of speech and grammatical form (tense, number,
  degree) as the original, but from a CLEARLY DIFFERENT semantic category, so that the sentence with "sub" becomes
  obviously inconsistent or absurd in its context and a careful reader can spot the odd word without knowing the original
  (e.g. "I've only been in it four months" -> "four spoons", "she poured the tea" -> "she poured the ladder", "he drove the
  horse" -> "he drove the idea"). NEVER substitute a word that only changes a detail and leaves a sensible sentence: no
  numbers or numerals, no units of time or measure (second, minute, day, week, month, year, mile, pound...), no days,
  months, seasons, colours, directions, family members, no synonyms, antonyms (big/small, early/late) or words of the same
  narrow class as the original (months -> weeks, red -> blue, walked -> ran, cat -> dog are all WRONG). "field" = the
  semantic category of "sub" (different from the original's); "why" = Polish explanation why the sentence with "sub" is
  absurd (never write that it is still correct); set "bad": true if the sentence with "sub" could still be correct and
  natural — then choose another "sub" instead; "gl_orig"/"gl_sub" are Polish dictionary forms;
- gap: the answer is the word in the sentence; give 5 distractors (the best 3 are used): DIFFERENT words, never another
  form of the answer's lemma (for "meet" NOT "met"/"meets"/"meeting"), each in the same grammatical form as the answer
  (tense, person, number, degree: answer "dipped" -> e.g. "painted", "borrowed"), chosen so that the sentence with any of
  them is clearly wrong or absurd in context: EXACTLY ONE option (the answer) may fit — no synonyms, no words of the same
  narrow class (numbers, colours, units of time, rooms: "parlor" -> NOT "bedroom"), no words that would also make a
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
# enrich-lite-v4 (03.12.2026, uwagi Marcina z aplikacji U007 i U009):
# - gra Podstawienie: wspólny SYSTEM_GAMES z enrich-v3.4 („sub” z innej kategorii znaczeniowej, zdanie wyraźnie niedorzeczne;
#   zakaz liczb, jednostek czasu, dni, kolorów, synonimów/antonimów, wąskiej klasy oryginału);
# - słownik (SYSTEM_LEXICON): glosa MUSI mieć część mowy i formę zgodną z upos (triangular ADJ -> „trójkątny”, nie „trójkąt”),
#   formy stopniowane -> znaczenie formy podstawowej (bloomiest -> „kwitnący”, nie „najbardziej kwitnący”); w kodzie kontrola
#   `lexicon.clean_gloss` + jedno żądanie naprawcze (LEXICON_REPAIR_NOTE) dla odrzuconych glos.
# enrich-lite-v5 (04.12.2026, uwagi Marcina U035/U036): wspólne _PHRASES_BANNED z enrich-v3.5 — frazy tylko utrwalone i w
#   minimalnej formie, zakaz zwykłych grup wyrazów (przyimek + przymiotniki + rzeczownik, przymiotnik + rzeczownik, luźne
#   porównania, fragmenty zdań z zaimkami); w kodzie filtr `phrase_filter` (phrase-filter@1) w `_apply_sentence`.
PROMPT_VERSION_LITE = "enrich-lite-v5"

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
- the gloss MUST have the same part of speech as "upos": ADJ -> Polish adjectives (e.g. "triangular" ADJ -> "trójkątny",
  NEVER the noun "trójkąt"), NOUN -> nouns, VERB -> infinitives, ADV -> adverbs; only senses of that part of speech
  (e.g. "hollow" ADJ -> "pusty; wklęsły", NOUN -> "dolina; zagłębienie"), never mix parts of speech in one gloss;
- the lemma is the base form: gloss the BASE meaning even when the example is a comparative or superlative (e.g.
  "bloomy" with example "bloomiest" -> "kwitnący; ukwiecony", not "najbardziej kwitnący");
- the most common 1-3 senses, separated by "; ", short (no explanations, no brackets unless needed to disambiguate);
- never empty; for a word you do not know, give your best Polish equivalent."""

# Dopisek żądania naprawczego słownika (enrich.repair_lexicon): pole "rejected" = glosy odrzucone przez kontrolę formy.
LEXICON_REPAIR_NOTE = ("\"rejected\" holds your previous glosses that have the WRONG part of speech or form for the given upos "
                       "(e.g. a noun for an ADJ, a noun for a VERB). Give a new gloss for every n in that part of speech: "
                       "ADJ -> adjectives in the masculine nominative singular, VERB -> infinitives, NOUN -> nouns.")


def prompt_version(mode: str) -> str:
    """Wersja promptu dla trybu wzbogacenia (full = PROMPT_VERSION, lite = PROMPT_VERSION_LITE)."""
    return PROMPT_VERSION_LITE if mode == "lite" else PROMPT_VERSION


# --- zdania „z codziennego języka” (games.daily, od 07.12.2026) --------------------------------------------------------------
# daily-v1: jedno zadanie modelu na batch, po zbudowaniu słownika batcha (glosy znane). Wejście: lista lematów uczonych w batchu
# (z glosami); wyjście: po jednym prostym zdaniu A2–B1 z codziennego języka (NIE z książki) na lemat + dystraktory luki + podstawienie.
# Kod (daily.py) sam buduje `toks`, flagi funkcyjne, `pre`/`post` i mieszanie opcji, a odrzuca elementy niezgodne z regułami.
# Wersja trafia do payloadu (pole "v") — każda zmiana treści MUSI podnieść DAILY_PROMPT_VERSION (klucz cache zawiera cały prompt).
DAILY_PROMPT_VERSION = "daily-v2"

SYSTEM_DAILY = """You write simple everyday English practice sentences for a Polish adult learner (level A2-B1).
You receive JSON: {"task": "daily", "v": "daily-v2", "items": [[k, "lemma", "UPOS", "Polish gloss"], ...]}.
For EVERY item write ONE sentence that uses the target word in everyday life (home, work, shopping, travel, food, weather,
conversation). The sentences are NOT from a book: invent them, keep them short and natural.

Return ONLY one JSON object, no prose, no code fences, as COMPACT JSON on ONE line (no indentation, no line breaks, no spaces
after ":" or ","):
{"d":[{"k":<item number>,"en":"English sentence.","pl":"natural Polish translation","f":"the target word exactly as it stands in the sentence",
"w":["Polish","Polish","..."],"x":["distractor","distractor","distractor"],"s":["sub","Polish reason","category","Polish of the original word","Polish of sub"]}]}
Use "s":null when no good substitution exists. Keep every "k" unchanged; one entry per item, in any order.

Rules for "en":
- 5 to 12 words, one complete sentence in simple present, past or future, level A2-B1 vocabulary except for the target word;
- it must contain the target word (any inflected form of the lemma, same part of speech as the UPOS) used in its common meaning
  that matches the Polish gloss;
- the target word must be neither the first nor the last word of the sentence and must not be directly followed by a comma or
  other punctuation (so put some words after it); end the sentence with . or ? or !;
- plain words only: no digits, no quotation marks, no dashes, no proper names (no names of people, places, brands), no
  capital letters except the first word and "I"; no quotations, no sentences you remember from books, films or songs;
- varied situations across the items; everyday, neutral and suitable for a school student: no violence, weapons, drugs,
  alcohol, sex, death, crime or politics;
- never the same sentence frame twice in the list.

Rules for "pl": natural, idiomatic Polish translation of the whole sentence (not word for word), consistent register ("ty").

Rules for "w": one SHORT Polish gloss (1-3 words, lower case) for EVERY word of "en", in the same order and the same number
as the words of "en" (split "en" on spaces; ignore the end punctuation), giving the meaning of that word as used in this sentence
(for "the", "a", "to" etc. a short grammatical note such as "ten/ta (przedimek)" or "do" is fine).

Rules for "x" (cloze game: the target word is blanked out and the learner picks one of 4 words):
- exactly 3 distractors: DIFFERENT words with the same part of speech and the same grammatical form as the target as it stands
  in the sentence (tense, number, degree), lower case, one word each;
- the sentence with ANY distractor must be clearly wrong, absurd or ungrammatical in meaning: exactly ONE of the 4 words may fit.
  No synonyms, no antonyms, no other form of the same lemma, no words of the same narrow class (numbers, colours, days, family
  members, rooms), nothing that would make a plausible sentence.

Rules for "s" (substitution game: replace the target word with "sub" so that the sentence becomes absurd):
- "sub" is ONE common English word with the same part of speech and grammatical form as the target, from a CLEARLY DIFFERENT
  semantic category, so that the sentence turns obviously odd (never a word that only changes a detail: no numbers, units of
  time or measure, days, months, seasons, colours, directions, family members, synonyms, antonyms);
- "Polish reason": one short Polish sentence saying why the sentence with "sub" is absurd; "category" = semantic category of
  "sub" in Polish (one or two words); the two Polish words are dictionary-form glosses of the original and of "sub" as used here.

Example item: [1, "bench", "NOUN", "ławka"] ->
{"k":1,"en":"We sat on a bench in the park.","pl":"Usiedliśmy na ławce w parku.","f":"bench","w":["my","siedzieliśmy","na","jakaś (przedimek)","ławka","w","ten (przedimek)","park"],"x":["cloud","sandwich","bottle"],"s":["rainbow","Nie da się usiąść na tęczy.","zjawisko pogodowe","ławka","tęcza"]}"""
