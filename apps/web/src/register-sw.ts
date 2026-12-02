/** Rejestruje service worker (jeśli przeglądarka go wspiera). Zwraca rejestrację lub null. */
export async function registerServiceWorker(
  nav: Pick<Navigator, 'serviceWorker'> | { serviceWorker?: undefined } = navigator,
  url = '/sw.js',
): Promise<ServiceWorkerRegistration | null> {
  if (!nav.serviceWorker) return null;
  return nav.serviceWorker.register(url);
}
