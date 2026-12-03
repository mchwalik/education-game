import { Service, ServiceError } from './service';
import { progressPct, readBatches } from './plan';
import { noteView, type NoteView } from './coordinator';
import { noteKey, noteStatus } from './notes';

/**
 * Minimalny serwer MCP (Model Context Protocol) w transporcie „Streamable HTTP”, bez sesji:
 * każde POST niesie jedną wiadomość JSON-RPC, odpowiedź to jeden obiekt application/json
 * (dozwolone przez specyfikację: https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).
 * GET/DELETE -> 405 (brak strumienia SSE i sesji).
 *
 * Po co MCP: strona artefaktu claude.ai nie może wołać obcych hostów (CSP: „fetch, XMLHttpRequest and WebSocket
 * to other hosts are blocked”). Może za to wołać konektory użytkownika przez capability `mcp`
 * (`claude.use("mcp")`), a konektor łączy się z Workerem z infrastruktury Anthropic.
 */

export const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
/** Nazwa serwera MCP = nazwa konektora w claude.ai = MCP_SERVER w aplikacji. */
export const SERVER_INFO = { name: 'Education game batches', version: '0.1.0' };

const bookProp = {
  type: 'string',
  description: 'Numer książki Project Gutenberg, np. "45" (albo "gutenberg:45").',
};

export const TOOLS = [
  {
    name: 'book_progress',
    title: 'Zgłoś postęp czytania',
    description:
      'Zgłasza najdalej przeczytane zdanie. Serwer liczy, których kolejnych batchy brakuje (reguła: okno 1…k+1, k = batch tego zdania — po skończeniu batcha k rusza k+2), ' +
      'i uruchamia ich przetwarzanie tylko dla statusu pending. Wywołanie powtórzone niczego nie uruchamia drugi raz.',
    inputSchema: {
      type: 'object',
      properties: {
        book: bookProp,
        sentence_id: {
          type: ['string', 'null'],
          description:
            'Identyfikator zdania, np. "g45:c03:s0120"; puste/null = przed rozpoczęciem czytania.',
        },
      },
      required: ['book'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'book_manifest',
    title: 'Manifest książki',
    description:
      'Zwraca manifest książki (lista batchy ze statusami, postęp przetwarzania) z gałęzi wyników.',
    inputSchema: {
      type: 'object',
      properties: { book: bookProp },
      required: ['book'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'book_batch',
    title: 'Pobierz batch',
    description:
      'Zwraca plik batcha NNN.json jako tekst, w kawałkach: pole chunk + next_offset (null = koniec). ' +
      'Aplikacja skleja kawałki i parsuje JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        book: bookProp,
        n: { type: 'integer', minimum: 1, maximum: 999, description: 'Numer batcha (1…).' },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Początek kawałka (znaki); domyślnie 0.',
        },
      },
      required: ['book', 'n'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'book_search',
    title: 'Szukaj książki',
    description:
      'Szuka angielskich książek Project Gutenberg po tytule lub autorze (Gutendex; gdy nie odpowiada — tytuły z lustra GITenberg). ' +
      'Zwraca {query, source, hits: [{num, title, author, language, downloads, available}]}; available=false = book_add odrzuci.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 2, maxLength: 120, description: 'Tytuł albo autor.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'book_add',
    title: 'Dodaj książkę',
    description:
      'Dodaje książkę do przygotowania: sprawdza ją (katalog Project Gutenberg, angielski tekst, rozmiar) i zleca batche startowe 1–2 ' +
      '(płatne przetwarzanie, w ramach dziennych limitów). Powtórzenie niczego nie uruchamia drugi raz.',
    inputSchema: {
      type: 'object',
      properties: { book: bookProp },
      required: ['book'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'book_status',
    title: 'Stan uruchomień i limitów',
    description:
      'Diagnostyka: które batche Worker już uruchomił (i kiedy) oraz dzisiejsze zużycie limitów.',
    inputSchema: {
      type: 'object',
      properties: { book: bookProp },
      required: ['book'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'notes_list',
    title: 'Uwagi Marcina — lista',
    description:
      'Lista uwag głosowych Marcina z aplikacji (bez zrzutów ekranu), od najstarszej: number (np. U-P001), id, created_at, ' +
      'screen {id, name}, text, context, status, has_shot. Domyślnie tylko status „nowa”.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['nowa', 'zrobione', 'wszystkie'],
          description: 'Filtr statusu; domyślnie „nowa”.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Najwyżej tyle uwag; domyślnie 50.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'notes_get',
    title: 'Uwaga Marcina — szczegóły',
    description:
      'Pełny rekord jednej uwagi (po number, np. "U-P001", albo id); zrzut ekranu, jeśli jest, jako obraz w treści odpowiedzi.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'string', description: 'Numer uwagi, np. "U-P001".' },
        id: { type: 'string', description: 'Identyfikator uwagi (uuid).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'notes_set_status',
    title: 'Uwaga Marcina — zmiana statusu',
    description:
      'Ustawia status uwagi: „nowa” albo „zrobione”. Uwagi „zrobione” są usuwane po 90 dniach od zmiany statusu.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'string', description: 'Numer uwagi, np. "U-P001".' },
        id: { type: 'string', description: 'Identyfikator uwagi (uuid).' },
        status: { type: 'string', enum: ['nowa', 'zrobione'] },
      },
      required: ['status'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'notes_reset_owner',
    title: 'Uwagi — zwolnij właściciela',
    description:
      'Zwalnia urządzenie właściciela uwag (np. po zmianie telefonu): następne urządzenie, które wyśle uwagę, zostanie nowym właścicielem. Uwagi zostają.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
] as const;

type Id = string | number | null;

function rpcResult(id: Id, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}
function rpcError(id: Id, code: number, message: string, data?: unknown) {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function toolOk(data: Record<string, unknown>) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
    isError: false,
  };
}
function toolErr(code: string, message: string, details?: unknown) {
  const data = details === undefined ? { error: code, message } : { error: code, message, details };
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
    isError: true,
  };
}

export async function handleRpc(msg: unknown, svc: Service): Promise<object | null> {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg))
    return rpcError(null, -32600, 'Invalid Request');
  const m = msg as {
    jsonrpc?: string;
    id?: Id;
    method?: unknown;
    params?: Record<string, unknown>;
  };
  const isNotification = !('id' in m);
  const id: Id = m.id ?? null;
  if (m.jsonrpc !== '2.0' || typeof m.method !== 'string')
    return isNotification ? null : rpcError(id, -32600, 'Invalid Request');
  if (isNotification) return null; // notifications/initialized, notifications/cancelled… — nic do odpowiedzi

  switch (m.method) {
    case 'initialize': {
      const asked =
        typeof m.params?.protocolVersion === 'string' ? (m.params.protocolVersion as string) : '';
      const protocolVersion = SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'Serwer kolejkowania batchy książek Education game. Narzędzia: book_search, book_add, book_progress, book_manifest, book_batch, book_status. ' +
          'Uwagi głosowe Marcina z aplikacji: notes_list, notes_get, notes_set_status, notes_reset_owner.',
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS });
    case 'tools/call': {
      const name = m.params?.name;
      const args = (m.params?.arguments ?? {}) as Record<string, unknown>;
      if (typeof name !== 'string' || !TOOLS.some((t) => t.name === name)) {
        return rpcError(id, -32602, `Unknown tool: ${String(name)}`);
      }
      try {
        return rpcResult(id, await callTool(name, args, svc));
      } catch (e) {
        if (e instanceof ServiceError) return rpcResult(id, toolErr(e.code, e.message, e.details));
        return rpcResult(id, toolErr('internal', 'Błąd wewnętrzny Workera.'));
      }
    }
    default:
      return rpcError(id, -32601, 'Method not found');
  }
}

async function callNotes(name: string, args: Record<string, unknown>, svc: Service) {
  const coord = svc.coord();
  const now = svc.now();
  switch (name) {
    case 'notes_list': {
      const status = args.status === undefined ? 'nowa' : noteStatus(args.status, true);
      const lim = args.limit === undefined ? 50 : args.limit;
      if (typeof lim !== 'number' || !Number.isInteger(lim) || lim < 1 || lim > 200)
        throw new ServiceError('bad_limit', 400, 'limit: liczba całkowita 1–200.');
      const [notes, counts, owner] = await Promise.all([
        // NoteView.context: unknown — typ RPC stubu go nie przenosi, wartość tak (JSON)
        coord.notesList(status, lim, now) as unknown as Promise<NoteView[]>,
        coord.notesCount(),
        coord.notesOwner(null),
      ]);
      return toolOk({ status, count: notes.length, totals: counts, claimed: owner.claimed, notes });
    }
    case 'notes_get': {
      const r = await coord.notesGet(noteKey(args));
      if (!r) throw new ServiceError('note_not_found', 404, 'Nie ma takiej uwagi.');
      const data: Record<string, unknown> = { ...noteView(r) };
      const out = toolOk(data) as { content: object[] };
      const m = r.shot ? /^data:(image\/[a-z]+);base64,(.*)$/s.exec(r.shot) : null;
      if (m) out.content.push({ type: 'image', data: m[2], mimeType: m[1] });
      return out;
    }
    case 'notes_set_status': {
      const status = noteStatus(args.status);
      const r = await coord.notesSetStatus(noteKey(args), status, now);
      if (!r) throw new ServiceError('note_not_found', 404, 'Nie ma takiej uwagi.');
      return toolOk({ ok: true, note: noteView(r) });
    }
    case 'notes_reset_owner': {
      return toolOk({ ok: true, ...(await coord.notesResetOwner()) });
    }
  }
  throw new ServiceError('unknown_tool', 400, 'Nieznane narzędzie.');
}

async function callTool(name: string, args: Record<string, unknown>, svc: Service) {
  if (name.startsWith('notes_')) return callNotes(name, args, svc);
  if (name === 'book_search')
    return toolOk({ query: args.query, ...(await svc.search(args.query)) });
  const num = svc.book(args.book);
  switch (name) {
    case 'book_progress': {
      const r = await svc.progress(num, args.sentence_id);
      return toolOk({ ...r });
    }
    case 'book_manifest': {
      const m = await svc.manifestText(num);
      let manifest: unknown;
      try {
        manifest = JSON.parse(m.body);
      } catch {
        throw new ServiceError('manifest_invalid', 502, 'Manifest nie jest poprawnym JSON-em.');
      }
      // progress_pct = gotowe batche / wszystkie × 100 (decyzja Marcina 03.12.2026; pipeline liczy wagą zdań)
      const bs = readBatches(manifest);
      if (bs && manifest && typeof manifest === 'object') {
        const mm = manifest as Record<string, unknown>;
        mm.batches_total = bs.length;
        mm.batches_ready = bs.filter((b) => b.status === 'ready').length;
        mm.progress_pct = progressPct(bs);
      }
      // stan przebiegów: nieudany run wykryty od razu (auto-ponowienie / failed), nie po wygaśnięciu blokady
      let worker: Record<string, unknown> = { failed: [], retried: [] };
      if (bs) {
        try {
          const chk = await svc.checkRuns(num, bs);
          const st = await svc.workerState(num);
          worker = { failed: st.failed, retried: chk.retried };
        } catch {
          /* diagnostyka nie może psuć odczytu manifestu */
        }
      }
      return toolOk({ book_id: `gutenberg:${num}`, etag: m.etag, manifest, worker });
    }
    case 'book_batch': {
      const b = await svc.batchText(num, args.n);
      const off = args.offset === undefined ? 0 : args.offset;
      if (typeof off !== 'number' || !Number.isInteger(off) || off < 0 || off > b.body.length) {
        throw new ServiceError('bad_offset', 400, 'Niepoprawny offset.');
      }
      const end = Math.min(b.body.length, off + svc.cfg.mcpChunkChars);
      return toolOk({
        book_id: `gutenberg:${num}`,
        batch: args.n as number,
        etag: b.etag,
        offset: off,
        next_offset: end < b.body.length ? end : null,
        total_chars: b.body.length,
        chunk: b.body.slice(off, end),
      });
    }
    case 'book_add': {
      return toolOk({ ...(await svc.add(num)) });
    }
    case 'book_status': {
      return toolOk({ book_id: `gutenberg:${num}`, ...(await svc.snapshot(num)) });
    }
  }
  throw new ServiceError('unknown_tool', 400, 'Nieznane narzędzie.');
}
