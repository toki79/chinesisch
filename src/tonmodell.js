// Kleines Modell, das Silben samt Ton hört. Es ergänzt die gemessene Tonhöhe in ton.js.
import { KiFehler } from './ki.js';
import { createModel, lazy, loadSherpa } from './modelle.js';

const NAME = 'sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01';
const datei = (teil) => `${teil}-epoch-12-avg-2-chunk-16-left-64.onnx`;
const QUELLE = {
  name: NAME,
  url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/${NAME}.tar.bz2`,
  sha256: 'b2f7c89690dc8ce4c6ed6afeab7cd800c36ad1421fb6b6302b4a4b194cf7f35f',
  bytes: 32_654_866,
  files: [...['encoder', 'decoder', 'joiner'].map(datei), 'tokens.txt'],
};
const RATE = 16000;
const ZEICHEN = { '\u0304': 1, '\u0301': 2, '\u030c': 3, '\u0300': 4 };
// Dieses Modell meldet eine Silbe im Mittel so viel später als die Spracherkennung.
const VERZUG = 0.25;

const toneOf = (token) => ZEICHEN[[...token.normalize('NFD')].find((c) => ZEICHEN[c])] ?? 5;
const isFinal = (token) => /[aeiouü]/.test(token.normalize('NFD')) || toneOf(token) !== 5;

export function createToneModel(folder, source = QUELLE) {
  const model = createModel(folder, source);
  const recognizer = lazy(async () => new (await loadSherpa()).OnlineRecognizer({
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: model.path(datei('encoder')), decoder: model.path(datei('decoder')), joiner: model.path(datei('joiner')) },
      tokens: model.path('tokens.txt'),
      numThreads: 2,
    },
    decodingMethod: 'greedy_search',
  }));

  return {
    ...model,
    // Der gehörte Ton zu jedem Silbenbeginn, null wo keiner passt
    async hear(samples, starts) {
      if (!model.installed()) throw new KiFehler('Lade zuerst in den Einstellungen die Tonprüfung.');
      const r = await recognizer();
      const stream = r.createStream();
      const padded = new Float32Array(samples.length + RATE * 0.3);
      padded.set(samples);
      stream.acceptWaveform({ samples: padded, sampleRate: RATE });
      stream.inputFinished();
      while (r.isReady(stream)) r.decode(stream);
      const { tokens = [], timestamps = [] } = r.getResult(stream);
      const heard = tokens.map((token, i) => ({ token, at: timestamps[i] - VERZUG })).filter((t) => isFinal(t.token));
      if (heard.length === starts.length) return heard.map((t) => toneOf(t.token));
      return starts.map((start) => {
        const near = heard.filter((t) => Math.abs(t.at - start) < 0.2).sort((a, b) => Math.abs(a.at - start) - Math.abs(b.at - start));
        return near.length ? toneOf(near[0].token) : null;
      });
    },
  };
}
