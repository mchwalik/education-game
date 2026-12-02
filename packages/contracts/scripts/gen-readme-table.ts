/**
 * Wstawia do README.md tabele generowane z kodu (żeby nie rozjeżdżały się z kontraktami):
 *   <!-- MAPPING:BEGIN --> … <!-- MAPPING:END -->   tabela „pole mockupu → pole kontraktu”
 *   <!-- EVENTS:BEGIN --> … <!-- EVENTS:END -->     typy zdarzeń i pola payloadu
 *   <!-- ENDPOINTS:BEGIN --> … <!-- ENDPOINTS:END --> endpointy API
 * Tryb `--check` tylko porównuje z dyskiem.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MOCKUP_FIELD_MAP } from '../src/mockup-map.ts';
import { ENDPOINTS } from '../src/api.ts';
import { BOOK_REQUIRED_TYPES, EVENT_TYPES, PAYLOADS } from '../src/events.ts';
import { PKG_DIR, finish, formatFile, writeOrCheck } from './lib.ts';

const check = process.argv.includes('--check');
const path = join(PKG_DIR, 'README.md');
let text = readFileSync(path, 'utf8');

const esc = (s: string) => s.replace(/\|/g, '\\|');
const cell = (s: string | undefined) => esc(s ?? '');

const HOW: Record<string, string> = {
  same: 'bez zmian',
  renamed: 'zmiana nazwy',
  changed: 'zmiana kształtu',
  derived: 'wyliczane',
  runtime: 'tylko w czasie działania',
  dropped: 'nie przenoszone',
};

const mapping = [
  '| Obszar mockupu | Pole mockupu | Pole kontraktu | Rodzaj | Uwagi |',
  '| --- | --- | --- | --- | --- |',
  ...MOCKUP_FIELD_MAP.map(
    (m) =>
      `| \`${m.area}\` | \`${cell(m.field)}\` | ${m.contract === '—' ? '—' : cell(m.contract)} | ${HOW[m.how]} | ${cell(m.note)} |`,
  ),
].join('\n');

const propsOf = (schema: unknown): string => {
  const s = schema as { properties?: Record<string, unknown>; required?: string[] };
  const req = new Set(s.required ?? []);
  return Object.keys(s.properties ?? {})
    .map((k) => `\`${k}\`${req.has(k) ? '' : '?'}`)
    .join(', ');
};
const events = [
  '| Typ | `book_id` w kopercie (ścisły schemat `Event`) | Pola payloadu (`?` = opcjonalne) |',
  '| --- | --- | --- |',
  ...EVENT_TYPES.map((t) => {
    const raw = JSON.parse(JSON.stringify(PAYLOADS[t]));
    return `| \`${t}\` | ${BOOK_REQUIRED_TYPES.includes(t) ? 'wymagane' : 'opcjonalne'} | ${propsOf(raw)} |`;
  }),
].join('\n');

const endpoints = [
  '| Metoda i ścieżka | Bramka | Żądanie | Odpowiedzi | Uwagi |',
  '| --- | --- | --- | --- | --- |',
  ...ENDPOINTS.map((e) => {
    const parts: string[] = [];
    if (e.request.query) parts.push(`query: \`${e.request.query}\``);
    for (const q of e.request.queryParams ?? [])
      parts.push(`query \`${q.name}\`: ${cell(q.description)}`);
    for (const h of e.request.headers ?? [])
      parts.push(`nagłówek \`${h.name}\`${h.required ? '' : '?'}: ${cell(h.description)}`);
    if (typeof e.request.body === 'string') parts.push(`body: \`${e.request.body}\``);
    else if (e.request.body) parts.push(`body: bajty \`${e.request.body.contentTypes}\``);
    const req = parts.length ? parts.join('<br>') : '—';
    const res = Object.entries(e.responses)
      .map(([code, name]) => `${code}: ${name.startsWith('(') ? name : `\`${name}\``}`)
      .join('<br>');
    return `| \`${e.method} ${e.path}\`${e.optional ? ' (opcjonalny)' : ''} | \`${e.auth}\` | ${req} | ${res} | ${cell(e.summary)} |`;
  }),
].join('\n');

const put = (name: string, body: string) => {
  const re = new RegExp(`(<!-- ${name}:BEGIN -->)[\\s\\S]*?(<!-- ${name}:END -->)`);
  if (!re.test(text)) throw new Error(`README.md: brak znaczników ${name}`);
  text = text.replace(re, `$1\n\n${body}\n\n$2`);
};
put('MAPPING', mapping);
put('EVENTS', events);
put('ENDPOINTS', endpoints);

const content = await formatFile(path, text);
finish(writeOrCheck([{ path, content }], check), 'README (tabele generowane)');
