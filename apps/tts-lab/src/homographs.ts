/**
 * Homografy do odsłuchu. `index` = indeks tokenu (podział po białych znakach), `phonemes` = ręcznie podana
 * wymowa w alfabecie Kokoro/misaki (A=eɪ, I=aɪ, O=oʊ, W=aʊ, Y=ɔɪ; ˈ = akcent główny).
 */
export interface Homograph {
  id: string;
  text: string;
  index: number;
  phonemes: string;
  expect: string;
}

export const HOMOGRAPHS: Homograph[] = [
  {
    id: 'read-past',
    text: 'She read the book yesterday.',
    index: 1,
    phonemes: 'ɹˈɛd',
    expect: 'read = „red” (czas przeszły)',
  },
  {
    id: 'read-pres',
    text: 'I read every day.',
    index: 1,
    phonemes: 'ɹˈid',
    expect: 'read = „reed” (czas teraźniejszy)',
  },
  {
    id: 'lead-metal',
    text: 'The lead pipe was heavy.',
    index: 1,
    phonemes: 'lˈɛd',
    expect: 'lead = „led” (ołów)',
  },
  {
    id: 'lead-verb',
    text: 'He will lead us home.',
    index: 2,
    phonemes: 'lˈid',
    expect: 'lead = „leed” (prowadzić)',
  },
  {
    id: 'row-fight',
    text: 'They had a row last night.',
    index: 3,
    phonemes: 'ɹˈW',
    expect: 'row = rymuje się z „cow” (kłótnia)',
  },
  {
    id: 'row-boat',
    text: 'Row the boat gently.',
    index: 0,
    phonemes: 'ɹˈO',
    expect: 'row = rymuje się z „go” (wiosłować)',
  },
  {
    id: 'bow-bend',
    text: 'He took a bow.',
    index: 3,
    phonemes: 'bˈW',
    expect: 'bow = rymuje się z „cow” (ukłon)',
  },
  {
    id: 'bow-hair',
    text: 'She wore a bow in her hair.',
    index: 3,
    phonemes: 'bˈO',
    expect: 'bow = rymuje się z „go” (kokarda)',
  },
  {
    id: 'wind-verb',
    text: 'Wind the clock before bed.',
    index: 0,
    phonemes: 'wˈInd',
    expect: 'wind = „waind” (nakręcać)',
  },
  {
    id: 'wind-noun',
    text: 'The wind blew hard.',
    index: 1,
    phonemes: 'wˈɪnd',
    expect: 'wind = „wind” (wiatr)',
  },
  {
    id: 'tears-cry',
    text: 'She wept tears of joy.',
    index: 2,
    phonemes: 'tˈɪɹz',
    expect: 'tears = „tiirz” (łzy)',
  },
  {
    id: 'tears-rip',
    text: 'He tears the paper in half.',
    index: 1,
    phonemes: 'tˈɛɹz',
    expect: 'tears = „teerz” (drze)',
  },
  {
    id: 'live-verb',
    text: 'I live here now.',
    index: 1,
    phonemes: 'lˈɪv',
    expect: 'live = „liv” (mieszkać)',
  },
  {
    id: 'live-adj',
    text: 'We watched a live show.',
    index: 3,
    phonemes: 'lˈIv',
    expect: 'live = „laiv” (na żywo)',
  },
];
