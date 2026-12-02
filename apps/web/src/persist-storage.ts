/**
 * Prosi o trwały magazyn (`navigator.storage.persist()`), żeby Android nie czyścił IndexedDB/Cache Storage
 * przy braku miejsca — tam leżą model, cache audio, paczki książek i NIEWYSŁANE zdarzenia (utrata = utrata ocen).
 * Zwraca: 'granted' | 'denied' | 'unsupported' (nigdy nie rzuca).
 */
export type PersistResult = 'granted' | 'denied' | 'unsupported';

export async function requestPersistentStorage(
  storage: Pick<StorageManager, 'persist' | 'persisted'> | undefined = typeof navigator ===
  'undefined'
    ? undefined
    : navigator.storage,
): Promise<PersistResult> {
  if (!storage || typeof storage.persist !== 'function') return 'unsupported';
  try {
    if (typeof storage.persisted === 'function' && (await storage.persisted())) return 'granted';
    return (await storage.persist()) ? 'granted' : 'denied';
  } catch {
    return 'denied';
  }
}
