import { describe, expect, it, vi } from 'vitest';
import { registerServiceWorker } from './register-sw';

describe('registerServiceWorker', () => {
  it('zwraca null, gdy brak wsparcia service workera', async () => {
    expect(await registerServiceWorker({})).toBeNull();
  });

  it('rejestruje podany adres', async () => {
    const reg = { scope: '/' } as ServiceWorkerRegistration;
    const register = vi.fn().mockResolvedValue(reg);
    const nav = { serviceWorker: { register } } as unknown as Navigator;
    expect(await registerServiceWorker(nav, '/sw.js')).toBe(reg);
    expect(register).toHaveBeenCalledWith('/sw.js');
  });
});
