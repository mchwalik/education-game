import { describe, expect, it, vi } from 'vitest';
import { requestPersistentStorage } from './persist-storage';

describe('requestPersistentStorage', () => {
  it('prosi o persist() i zwraca granted/denied', async () => {
    const persist = vi.fn().mockResolvedValue(true);
    expect(await requestPersistentStorage({ persist, persisted: async () => false })).toBe(
      'granted',
    );
    expect(persist).toHaveBeenCalledTimes(1);
    expect(
      await requestPersistentStorage({ persist: async () => false, persisted: async () => false }),
    ).toBe('denied');
  });

  it('nie pyta ponownie, gdy magazyn już jest trwały', async () => {
    const persist = vi.fn();
    expect(await requestPersistentStorage({ persist, persisted: async () => true })).toBe(
      'granted',
    );
    expect(persist).not.toHaveBeenCalled();
  });

  it('brak API lub wyjątek: unsupported / denied, bez rzucania', async () => {
    expect(await requestPersistentStorage(undefined)).toBe('unsupported');
    const boom = {
      persist: async () => Promise.reject(new Error('x')),
      persisted: async () => false,
    };
    expect(await requestPersistentStorage(boom)).toBe('denied');
  });
});
