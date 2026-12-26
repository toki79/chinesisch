// Eingebaute Spracherkennung: SenseVoice läuft über sherpa-onnx direkt in der App.
import { KiFehler } from './ki.js';
import { createModel, lazy, loadSherpa } from './modelle.js';
import { containsHanzi } from './text.js';

const NAME = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17';
const QUELLE = {
  name: NAME,
  url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${NAME}.tar.bz2`,
  sha256: '7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e',
  bytes: 163_002_883,
  files: ['model.int8.onnx', 'tokens.txt'],
};
const RATE = 16000;

// Liest die WAV-Dateien, die public/sprache.js erzeugt: 16 kHz, mono, 16 Bit
export function readWav(buffer) {
  const ok = buffer.length > 44 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 36, 40) === 'data'
    && buffer.readUInt16LE(22) === 1 && buffer.readUInt32LE(24) === RATE && buffer.readUInt16LE(34) === 16;
  if (!ok) throw new KiFehler('Die Aufnahme hat ein unerwartetes Format.');
  const samples = new Float32Array(Math.floor((buffer.length - 44) / 2));
  for (let i = 0; i < samples.length; i += 1) samples[i] = buffer.readInt16LE(44 + i * 2) / 0x8000;
  return samples;
}

export function createRecognition(folder, source = QUELLE) {
  const model = createModel(folder, source);
  const recognizer = lazy(async () => (await loadSherpa()).OfflineRecognizer.createAsync({
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: model.path('model.int8.onnx'), language: 'zh', useInverseTextNormalization: 0 },
      tokens: model.path('tokens.txt'),
      numThreads: 2,
    },
  }));

  return {
    ...model,
    warmUp() {
      if (model.installed()) recognizer().catch(() => {}); // den Fehler zeigt dann transcribe()
    },
    // chars und starts: jedes erkannte Zeichen mit seinem Beginn in Sekunden innerhalb von samples
    async transcribe(wav) {
      if (!model.installed()) throw new KiFehler('Lade zuerst in den Einstellungen das Sprachmodell.');
      const speech = readWav(wav);
      // Kurze Sätze erkennt das Modell mit etwas Stille am Rand besser.
      const samples = new Float32Array(speech.length + RATE);
      samples.set(speech, RATE / 2);
      const r = await recognizer();
      const stream = r.createStream();
      stream.acceptWaveform({ samples, sampleRate: RATE });
      await r.decodeAsync(stream);
      const { text, tokens, timestamps } = r.getResult(stream);
      const spoken = tokens.map((char, i) => ({ char, start: timestamps[i] })).filter((t) => containsHanzi(t.char));
      return { text: text.trim(), chars: spoken.map((t) => t.char).join(''), starts: spoken.map((t) => t.start), samples };
    },
  };
}
