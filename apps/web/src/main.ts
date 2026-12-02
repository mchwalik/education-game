import { requestPersistentStorage } from './persist-storage';
import { registerServiceWorker } from './register-sw';

// Trwały magazyn przy starcie (Android może czyścić IndexedDB bez tej zgody — tam są niewysłane zdarzenia).
void requestPersistentStorage().then((r) => {
  if (r === 'denied')
    console.warn('Przeglądarka nie przyznała trwałego magazynu (storage.persist)');
});

if (import.meta.env.PROD) {
  window.addEventListener('load', () => {
    registerServiceWorker().catch((err: unknown) => {
      console.error('Rejestracja service workera nie powiodła się', err);
    });
  });
}
