import type { AppEnv } from './env';

export interface DispatchResult {
  ok: boolean;
  httpStatus: number | null;
  error?: string;
}

/**
 * repository_dispatch -> GitHub Actions (workflow book.yml nasluchuje typu `import_book`).
 * Endpoint: POST /repos/{owner}/{repo}/dispatches, sukces = 204 (https://docs.github.com/rest/repos/repos#create-a-repository-dispatch-event).
 * Token i repo tylko z sekretow Workera; brak = blad "dispatch_not_configured" (bez wywolania sieci).
 */
export async function dispatchImportBook(
  env: AppEnv,
  doFetch: typeof fetch,
  payload: { book_id: string; job_id: string },
): Promise<DispatchResult> {
  if (!env.GITHUB_DISPATCH_TOKEN || !env.GITHUB_REPO) {
    return { ok: false, httpStatus: null, error: 'dispatch_not_configured' };
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPO)) {
    return { ok: false, httpStatus: null, error: 'dispatch_bad_repo' };
  }
  const base = (env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
  try {
    const res = await doFetch(`${base}/repos/${env.GITHUB_REPO}/dispatches`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'eg-api-worker',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ event_type: 'import_book', client_payload: payload }),
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 204) return { ok: true, httpStatus: 204 };
    return { ok: false, httpStatus: res.status, error: `github_http_${res.status}` };
  } catch {
    return { ok: false, httpStatus: null, error: 'github_unreachable' };
  }
}
