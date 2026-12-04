import { Service, ServiceError } from './service';
import { progressPct, readBatches } from './plan';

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
        audio_only: {
          type: 'boolean',
          description:
            'true = tylko audio w miejscu czytelnika („Czytaj dalej”): zapamiętuje pozycję i dogrywa audio batcha z tym ' +
            'zdaniem i następnego (gotowy tekst). Tekstu nie zleca.',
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
      'Aplikacja skleja kawałki i parsuje JSON. partial=true: plik częściowy NNN.partial.json (okno zdań od miejsca ' +
      'czytelnika po przeskoku; partial.en_only = sam angielski, bez tłumaczeń) albo błąd batch_partial_not_found.',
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
        partial: {
          type: 'boolean',
          description:
            'true = plik częściowy NNN.partial.json (okno po przeskoku); domyślnie false.',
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
    name: 'book_audio_meta',
    title: 'Metadane audio batcha',
    description:
      'Zwraca metadane audio batcha (books/<num>/audio/NNN.json): {v, book, n, voice, format:"mp3", bitrate, sample_rate, bytes, ' +
      'asset, release, sentences:[{sid, b0, b1, dur, words:[[ti,start,end]]|null}], created}. b0/b1 = zakres bajtów zdania w pliku MP3. ' +
      'Audio niegotowe -> błąd audio_not_ready z polem details.status (pending|processing|failed|unknown).',
    inputSchema: {
      type: 'object',
      properties: {
        book: bookProp,
        n: { type: 'integer', minimum: 1, maximum: 999, description: 'Numer batcha (1…).' },
      },
      required: ['book', 'n'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'book_audio',
    title: 'Pobierz bajty audio batcha',
    description:
      'Zwraca bajty [from, to) pliku MP3 batcha jako base64: {book, n, from, to, total, data_b64, etag}. ' +
      'Najwyżej 196608 bajtów na wywołanie (to przycinane do limitu i do końca pliku; brak to = pełny kawałek od from). ' +
      'etag jest stały dla wersji pliku — zmiana etag między kawałkami = plik podmieniony, zacznij od nowa.',
    inputSchema: {
      type: 'object',
      properties: {
        book: bookProp,
        n: { type: 'integer', minimum: 1, maximum: 999, description: 'Numer batcha (1…).' },
        from: {
          type: 'integer',
          minimum: 0,
          description: 'Pierwszy bajt (włącznie); domyślnie 0.',
        },
        to: {
          type: 'integer',
          minimum: 1,
          description:
            'Koniec zakresu (bajt wyłącznie); przycinany do from+196608 i do rozmiaru pliku.',
        },
      },
      required: ['book', 'n'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'book_audio_status',
    title: 'Stan audio książki',
    description:
      'Status audio wszystkich batchy książki (pending|processing|ready|failed, audio_bytes), audio zlecone przez Workera ' +
      'i dzisiejsze zużycie dziennego limitu audio.',
    inputSchema: {
      type: 'object',
      properties: { book: bookProp },
      required: ['book'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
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
          'Serwer kolejkowania batchy książek Education game. Narzędzia: book_search, book_add, book_progress, book_manifest, book_batch, book_status, ' +
          'book_audio_meta, book_audio, book_audio_status (audio Kokoro: metadane batcha i bajty MP3 w kawałkach base64).',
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

async function callTool(name: string, args: Record<string, unknown>, svc: Service) {
  if (name === 'book_search')
    return toolOk({ query: args.query, ...(await svc.search(args.query)) });
  const num = svc.book(args.book);
  switch (name) {
    case 'book_progress': {
      if (args.audio_only === true)
        return toolOk({ ...(await svc.resumeAudio(num, args.sentence_id)) });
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
        // pola audio/audio_bytes batchy przechodzą bez zmian; tu tylko stan runów audio (blokady, porażki)
        await svc.checkAudioRuns(num, bs).catch(() => undefined);
      }
      return toolOk({ book_id: `gutenberg:${num}`, etag: m.etag, manifest, worker });
    }
    case 'book_batch': {
      if (args.partial !== undefined && typeof args.partial !== 'boolean')
        throw new ServiceError('bad_partial', 400, 'partial: true albo false.');
      const part = args.partial === true;
      const b = await svc.batchText(num, args.n, part);
      const off = args.offset === undefined ? 0 : args.offset;
      if (typeof off !== 'number' || !Number.isInteger(off) || off < 0 || off > b.body.length) {
        throw new ServiceError('bad_offset', 400, 'Niepoprawny offset.');
      }
      const end = Math.min(b.body.length, off + svc.cfg.mcpChunkChars);
      return toolOk({
        book_id: `gutenberg:${num}`,
        batch: args.n as number,
        ...(part ? { partial: true } : {}),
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
    case 'book_audio_meta': {
      const r = await svc.audioMeta(num, args.n);
      return toolOk({ ...r.meta });
    }
    case 'book_audio': {
      return toolOk({ ...(await svc.audioBytes(num, args.n, args.from, args.to)) });
    }
    case 'book_audio_status': {
      return toolOk({ ...(await svc.audioStatus(num)) });
    }
  }
  throw new ServiceError('unknown_tool', 400, 'Nieznane narzędzie.');
}
