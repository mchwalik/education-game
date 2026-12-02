/**
 * Minimalny JSON Patch (podzbiór RFC 6902: add / replace / remove) — wystarcza do opisania
 * „celowo zepsutych” fixtures jako różnicy względem poprawnego pliku. Odpowiednik w Pythonie:
 * `apply_patch` w python/eg_contracts.py.
 */
export type PatchOp =
  | { op: 'add'; path: string; value: unknown }
  | { op: 'replace'; path: string; value: unknown }
  | { op: 'remove'; path: string };

const unescape = (s: string) => s.replace(/~1/g, '/').replace(/~0/g, '~');

export function applyPatch<T>(base: T, ops: readonly PatchOp[]): unknown {
  const doc = structuredClone(base) as unknown;
  for (const op of ops) {
    const parts = op.path.split('/').slice(1).map(unescape);
    const last = parts.pop();
    if (last === undefined) throw new Error('patch: pusta ścieżka');
    let node = doc as Record<string, unknown> | unknown[];
    for (const p of parts) {
      const next = Array.isArray(node) ? node[Number(p)] : (node as Record<string, unknown>)[p];
      if (next === undefined || next === null || typeof next !== 'object') {
        throw new Error(`patch: brak węzła ${op.path}`);
      }
      node = next as Record<string, unknown> | unknown[];
    }
    if (Array.isArray(node)) {
      const idx = last === '-' ? node.length : Number(last);
      if (op.op === 'add') node.splice(idx, 0, op.value);
      else if (op.op === 'replace') node[idx] = op.value;
      else node.splice(idx, 1);
    } else {
      if (op.op === 'remove') delete node[last];
      else if (op.op === 'replace' && !(last in node)) throw new Error(`patch: brak ${op.path}`);
      else node[last] = (op as { value: unknown }).value;
    }
  }
  return doc;
}
