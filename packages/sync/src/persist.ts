/**
 * `navigator.storage.persist()` przy starcie: bez tego przeglądarka (zwłaszcza Chrome na Androidzie
 * pod presją miejsca) może wyrzucić IndexedDB z niewysłaną kolejką zdarzeń. Odmowa nie jest
 * błędem — aplikacja działa dalej, a wynik trafia do diagnostyki.
 */
export interface PersistenceResult {
  supported: boolean;
  /** Czy magazyn jest trwały po wywołaniu. */
  persisted: boolean;
  /** Czy był trwały już przed wywołaniem. */
  alreadyPersisted: boolean;
}

interface StorageLike {
  persist?: () => Promise<boolean>;
  persisted?: () => Promise<boolean>;
}

export async function requestPersistentStorage(
  storage: StorageLike | undefined = typeof navigator === 'undefined'
    ? undefined
    : navigator.storage,
): Promise<PersistenceResult> {
  if (!storage || typeof storage.persist !== 'function')
    return { supported: false, persisted: false, alreadyPersisted: false };
  try {
    const already = typeof storage.persisted === 'function' ? await storage.persisted() : false;
    if (already) return { supported: true, persisted: true, alreadyPersisted: true };
    return { supported: true, persisted: await storage.persist(), alreadyPersisted: false };
  } catch {
    return { supported: true, persisted: false, alreadyPersisted: false };
  }
}
