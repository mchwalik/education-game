/* Zastępuje pakiet `phonemizer` (eSpeak, plan awaryjny @eg/tts) w workerze wersji Play: gdy misaki-js zawiedzie,
   aplikacja odtwarza głosem systemowym zamiast ładować kolejne megabajty. */
export async function phonemize() {
  throw new Error('eSpeak niedostępny w wersji Play');
}
