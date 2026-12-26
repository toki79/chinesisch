// Eingebaute Stimme: Kokoro läuft über sherpa-onnx direkt in der App.
import { KiFehler } from './ki.js';
import { createModel, lazy, loadSherpa } from './modelle.js';

const NAME = 'kokoro-int8-multi-lang-v1_1';
const REGELN = ['date-zh.fst', 'number-zh.fst', 'phone-zh.fst'];
const LEXIKA = ['lexicon-us-en.txt', 'lexicon-zh.txt'];
const QUELLE = {
  name: NAME,
  url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/${NAME}.tar.bz2`,
  sha256: '259c9c8bc906d6078e4e0570421885dabb68b539c2f970fcbb890a58eeaf3e9c',
  bytes: 147_052_523,
  files: ['model.int8.onnx', 'voices.bin', 'tokens.txt', ...LEXIKA, ...REGELN],
};
const SPRECHER = 60;
const TEMPO = { normal: 0.9, langsam: 0.65 };
const MERKEN = 40; // so viele Texte bleiben fertig gesprochen im Speicher

// Dehnt Sprache, ohne die Tonhöhe zu ändern (WSOLA): Kurze Stücke werden dort
// aneinandergesetzt, wo sie am besten zum Ende des vorigen Stücks passen.
// Kokoro selbst langsamer sprechen zu lassen, erzeugt falsche Silben am Rand.
export function stretch(samples, rate, tempo) {
  const size = Math.round(rate * 0.03) & ~1;
  const hop = size / 2;
  const search = Math.round(rate * 0.008);
  const out = new Float32Array(Math.ceil(samples.length / tempo) + size);
  const at = (i) => samples[i] ?? 0;
  let from = 0;
  for (let to = 0; to * tempo < samples.length; to += hop) {
    if (to > 0) {
      const natural = from + hop; // so ginge es ohne Dehnung weiter
      const ideal = Math.round(to * tempo);
      let best = -Infinity;
      for (let c = ideal - search; c <= ideal + search; c += 2) {
        let sum = 0;
        for (let k = 0; k < size; k += 2) sum += at(natural + k) * at(c + k);
        if (sum > best) {
          best = sum;
          from = c;
        }
      }
    }
    for (let k = 0; k < size; k += 1) {
      const weight = to === 0 && k < hop ? 1 : 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / size);
      out[to + k] += at(from + k) * weight;
    }
  }
  return out;
}

export function writeWav(samples, rate) {
  const buffer = Buffer.alloc(44 + samples.length * 2);
  buffer.write('RIFF', 0, 'latin1');
  buffer.writeUInt32LE(36 + samples.length * 2, 4);
  buffer.write('WAVEfmt ', 8, 'latin1');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'latin1');
  buffer.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((s, i) => buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 0x7fff), 44 + i * 2));
  return buffer;
}

export function createVoice(folder, source = QUELLE) {
  const model = createModel(folder, source);
  const tts = lazy(async () => (await loadSherpa()).OfflineTts.createAsync({
    model: {
      kokoro: {
        model: model.path('model.int8.onnx'),
        voices: model.path('voices.bin'),
        tokens: model.path('tokens.txt'),
        lexicon: LEXIKA.map(model.path).join(','),
      },
      numThreads: 4,
    },
    ruleFsts: REGELN.map(model.path).join(','),
  }));
  const spoken = new Map();

  function generate(text) {
    // Einzelne Wörter klingen mit Satzzeichen sauberer.
    const sentence = /[。？！?!.]$/.test(text) ? text : `${text}。`;
    if (!spoken.has(sentence)) {
      const audio = tts().then((t) => t.generateAsync({ text: sentence, sid: SPRECHER, speed: 1, enableExternalBuffer: false }));
      audio.catch(() => spoken.delete(sentence));
      spoken.set(sentence, audio);
      if (spoken.size > MERKEN) spoken.delete(spoken.keys().next().value);
    }
    return spoken.get(sentence);
  }

  return {
    ...model,
    // Das Starten dauert einige Sekunden, darum schon beim Öffnen der App.
    warmUp() {
      if (model.installed()) tts().catch(() => {}); // den Fehler zeigt dann speak()
    },
    async speak(text, slow) {
      if (!model.installed()) throw new KiFehler('Lade zuerst in den Einstellungen die eingebaute Stimme.');
      const { samples, sampleRate } = await generate(text);
      return writeWav(stretch(samples, sampleRate, slow ? TEMPO.langsam : TEMPO.normal), sampleRate);
    },
  };
}
