// Testy jednostkowe czystych funkcji modułu uwag (src/notes.js → window.EGNotesLib), bez przeglądarki.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'notes.js');
function loadLib() {
  const ctx = { crypto: globalThis.crypto, Uint8Array, JSON, Math, Date, Promise, String };
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(SRC, 'utf8'), ctx);
  return ctx.EGNotesLib;
}
const L = loadLib();
const plain = (o) => JSON.parse(JSON.stringify(o));

test('screenFor: stały screen.id i polska nazwa dla każdego ekranu', () => {
  const cases = [
    [{}, 'start'],
    [{ file: 'biblioteka' }, 'biblioteka'],
    [{ file: 'biblioteka', view: 'dodaj' }, 'biblioteka.dodaj'],
    [{ file: 'czytanie' }, 'czytanie'],
    [{ file: 'kolekcja' }, 'kolekcja'],
    [{ file: 'kolekcja', settings: true }, 'kolekcja.ustawienia'],
    [{ file: 'utrwalanie' }, 'utrwalanie'],
    [{ file: 'utrwalanie', game: 1 }, 'utrwalanie.luka'],
    [{ file: 'utrwalanie', game: 2 }, 'utrwalanie.rozsypanka'],
    [{ file: 'utrwalanie', game: 3 }, 'utrwalanie.definicja'],
    [{ file: 'utrwalanie', game: 4 }, 'utrwalanie.podstawienie'],
    [{ file: 'utrwalanie', game: 5 }, 'utrwalanie.krzyzowka'],
    [{ file: 'utrwalanie', game: 6 }, 'utrwalanie.pary'],
    [{ file: 'info' }, 'info'],
    [{ file: 'privacy' }, 'prywatnosc'],
    [{ file: 'cos-innego' }, 'inny'],
  ];
  for (const [st, id] of cases) {
    const s = L.screenFor(st);
    assert.equal(s.id, id, JSON.stringify(st));
    assert.ok(s.name && s.name.length > 2, 'nazwa dla ' + id);
  }
  assert.equal(L.screenFor({ file: 'utrwalanie', game: 5 }).name, 'Utrwalanie · gra 5: Krzyżówka');
  assert.equal(L.screenFor({ file: 'info' }).name, 'Offline i internet');
});

test('fitContext: kontekst ≤ 4 KB (UTF-8), najpierw skraca widoczny tekst', () => {
  const big = {
    bookId: 45,
    sentenceIndex: 12,
    url: '/screens/czytanie.html?book=45',
    headings: Array.from({ length: 6 }, (_, i) => 'Nagłówek ' + i),
    visibleText: 'żółć '.repeat(3000),
  };
  const c = L.fitContext(big);
  assert.ok(L.byteLen(JSON.stringify(c)) <= 4096);
  assert.equal(c.bookId, 45);
  assert.equal(c.sentenceIndex, 12);
  assert.equal(c.url, big.url);
  const small = { gameId: 'luka' };
  assert.deepEqual(plain(L.fitContext(small)), small);
  assert.equal(L.byteLen('ż'), 2);
  assert.equal(L.byteLen('🎤'), 4);
});

test('makeNote: pola kontraktu, limity tekstu i zrzutu', () => {
  const n = L.makeNote({
    text: '  Za mały przycisk  ',
    screen: { id: 'czytanie', name: 'Czytanie' },
    context: { bookId: 45 },
    app_version: 'play 1.5',
    shot: 'data:image/jpeg;base64,AAAA',
  });
  assert.match(n.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(n.text, 'Za mały przycisk');
  assert.deepEqual(plain(n.screen), { id: 'czytanie', name: 'Czytanie' });
  assert.equal(n.context.bookId, 45);
  assert.ok(!isNaN(Date.parse(n.created_at)));
  assert.equal(n.shot, 'data:image/jpeg;base64,AAAA');
  const long = L.makeNote({ text: 'a'.repeat(5000), screen: { id: 'x', name: 'x' } });
  assert.equal(long.text.length, 4000);
  const huge = L.makeNote({ text: 'a', shot: 'data:image/jpeg;base64,' + 'A'.repeat(410 * 1024) });
  assert.equal(huge.shot, undefined);
  const png = L.makeNote({ text: 'a', shot: 'data:image/png;base64,AAAA' });
  assert.equal(png.shot, undefined);
  assert.throws(() => L.makeNote({ text: '   ' }));
});

function memStore(items) {
  const m = new Map(items.map((x) => [x.id, x]));
  return {
    m,
    all: async () => [...m.values()],
    del: async (id) => void m.delete(id),
  };
}
const note = (id, t) => ({ id, text: 't' + id, created_at: t, screen: { id: 's', name: 'S' } });

test('flushQueue: wysyła w kolejności, usuwa wysłane, numer z odpowiedzi; 200 przy powtórzeniu = sukces', async () => {
  const st = memStore([note('b', '2026-12-03T10:00:01Z'), note('a', '2026-12-03T10:00:00Z')]);
  const order = [];
  const r = await L.flushQueue(st, async (n) => {
    order.push(n.id);
    return n.id === 'a'
      ? { status: 201, body: { ok: true, id: 'a', number: 'U-P001' } }
      : { status: 200, body: { ok: true, id: 'b', number: 'U-P002' } };
  });
  assert.deepEqual(order, ['a', 'b']);
  assert.deepEqual(plain(r.sent.map((s) => s.number)), ['U-P001', 'U-P002']);
  assert.equal(r.pending, 0);
  assert.equal(r.stopped, null);
});

test('flushQueue: brak sieci / 5xx / 429 / 403 zatrzymują i zostawiają kolejkę', async () => {
  for (const [send, why] of [
    [
      async () => {
        throw new TypeError('Failed to fetch');
      },
      'offline',
    ],
    [async () => ({ status: 503, body: {} }), 'server'],
    [async () => ({ status: 429, body: { error: 'limit' } }), 'limit'],
    [async () => ({ status: 403, body: { error: 'not_owner' } }), 'not_owner'],
  ]) {
    const st = memStore([note('a', '1'), note('b', '2')]);
    const r = await L.flushQueue(st, send);
    assert.equal(r.stopped, why);
    assert.equal(r.pending, 2);
    assert.equal(r.sent.length, 0);
  }
});

test('flushQueue: uwaga odrzucona (400) nie blokuje kolejnych', async () => {
  const st = memStore([note('a', '1'), note('b', '2')]);
  const r = await L.flushQueue(st, async (n) =>
    n.id === 'a'
      ? { status: 400, body: { error: 'bad_note', message: 'zły format' } }
      : { status: 201, body: { number: 'U-P003' } },
  );
  assert.equal(r.rejected.length, 1);
  assert.equal(r.sent[0].number, 'U-P003');
  assert.equal(r.pending, 0);
});

test('showButton: owner=true albo claimed=false', () => {
  assert.equal(L.showButton({ owner: true, claimed: true }), true);
  assert.equal(L.showButton({ owner: false, claimed: false }), true);
  assert.equal(L.showButton({ owner: false, claimed: true }), false);
  assert.equal(L.showButton(null), false);
});
