/* Kanoniczny klucz pliku modelu w Cache Storage `eg-tts-assets`: https://huggingface.co/<model>/resolve/main/<plik>.
 * Transformers.js pyta o ścieżkę lokalną (/models/<model>/<plik>) i zdalną (…/resolve/<rewizja>/<plik>) — obie
 * mapujemy na ten sam klucz, niezależnie od tego, z jakiej rewizji/hosta plik faktycznie pobrano. */
export function canonicalKey(url, modelId, host = 'https://huggingface.co') {
  const s = String(url);
  const i = s.indexOf(modelId + '/');
  if (i < 0) return s;
  let rest = s.slice(i + modelId.length + 1);
  const m = /^resolve\/[^/]+\/(.*)$/.exec(rest);
  if (m) rest = m[1];
  return `${host.replace(/\/$/, '')}/${modelId}/resolve/main/${rest}`;
}
