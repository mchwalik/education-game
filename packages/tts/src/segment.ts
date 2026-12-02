/** Podział długich zdań na segmenty mieszczące się w kontekście modelu (≈510 tokenów). */

export interface SegItem {
  /** liczba tokenów modelu zajmowana przez element (fonemy + spacja) */
  len: number;
  /** siła granicy PO elemencie: 0 brak, 1 przecinek, 2 średnik/dwukropek/myślnik, 3 koniec zdania */
  strength: number;
  /** czy wolno ciąć po tym elemencie (nie w środku słowa złożonego z kilku tokenów G2P) */
  cutOk: boolean;
}

/** Zwraca zakresy [from, to) elementów. Preferuje najsilniejszą interpunkcję, potem najpóźniejsze cięcie. */
export function planSegments(items: SegItem[], maxLen: number): [number, number][] {
  const out: [number, number][] = [];
  let start = 0;
  let sum = 0;
  for (let k = 0; k < items.length; k++) {
    const len = items[k]!.len;
    if (sum + len > maxLen && k > start) {
      let cut = -1;
      let best = -1;
      for (let i = start; i < k; i++) {
        const it = items[i]!;
        if (!it.cutOk) continue;
        if (it.strength > best || (it.strength === best && i > cut)) {
          best = it.strength;
          cut = i;
        }
      }
      if (cut >= 0) {
        out.push([start, cut + 1]);
        start = cut + 1;
        sum = 0;
        for (let i = start; i <= k; i++) sum += items[i]!.len;
        continue;
      }
    }
    sum += len;
  }
  if (start < items.length) out.push([start, items.length]);
  return out;
}

const STRENGTH: Record<string, number> = {
  ',': 1,
  ';': 2,
  ':': 2,
  '—': 2,
  '…': 3,
  '.': 3,
  '!': 3,
  '?': 3,
};

/** Siła granicy po tokenie wg końcowego znaku jego fonemów/tekstu. */
export function boundaryStrength(text: string): number {
  const t = text.replace(/["'”’»)\]]+$/u, '');
  return STRENGTH[t.slice(-1)] ?? 0;
}
