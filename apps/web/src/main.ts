import { registerServiceWorker } from './register-sw';

if (import.meta.env.PROD) {
  window.addEventListener('load', () => {
    registerServiceWorker().catch((err: unknown) => {
      console.error('Rejestracja service workera nie powiodła się', err);
    });
  });
}
