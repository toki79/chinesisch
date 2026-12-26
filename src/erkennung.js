// Eingebaute Spracherkennung: SenseVoice läuft über sherpa-onnx direkt in der App.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { KiFehler } from './ki.js';

const NAME = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17';
const QUELLE = {
  url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${NAME}.tar.bz2`,
  sha256: '7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e',
  bytes: 163_002_883,
};
const DATEIEN = ['model.int8.onnx', 'tokens.txt'];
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
  const target = join(folder, NAME);
  let recognizer = null;
  let job = null; // laufender Download
  let progress = 0;
  let error = '';

  const installed = () => DATEIEN.every((f) => existsSync(join(target, f)));

  async function download() {
    const work = join(folder, 'laden');
    try {
      rmSync(work, { recursive: true, force: true });
      mkdirSync(work, { recursive: true });
      const response = await fetch(source.url);
      if (!response.ok) throw new Error(`Fehler ${response.status}`);
      const archive = join(work, 'modell.tar.bz2');
      const hash = createHash('sha256');
      let bytes = 0;
      await pipeline(Readable.fromWeb(response.body), async function* count(chunks) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          bytes += chunk.length;
          progress = Math.min(0.99, bytes / source.bytes);
          yield chunk;
        }
      }, createWriteStream(archive));
      if (hash.digest('hex') !== source.sha256) throw new Error('Die Datei ist beschädigt');
      await promisify(execFile)('tar', ['-xjf', archive, '-C', work, ...DATEIEN.map((f) => `${NAME}/${f}`)]);
      rmSync(target, { recursive: true, force: true });
      renameSync(join(work, NAME), target);
    } catch (cause) {
      error = `Das Sprachmodell ließ sich nicht laden: ${cause.message}.`;
    } finally {
      rmSync(work, { recursive: true, force: true });
      job = null;
    }
  }

  async function load() {
    let sherpa;
    try {
      sherpa = (await import('sherpa-onnx-node')).default;
    } catch {
      throw new KiFehler('Die eingebaute Erkennung läuft auf diesem Rechner nicht. Führe einmal „npm install“ aus.');
    }
    return sherpa.OfflineRecognizer.createAsync({
      featConfig: { sampleRate: RATE, featureDim: 80 },
      modelConfig: {
        senseVoice: { model: join(target, DATEIEN[0]), language: 'zh', useInverseTextNormalization: 0 },
        tokens: join(target, DATEIEN[1]),
        numThreads: 2,
      },
    });
  }

  return {
    status: () => ({ installed: installed(), loading: !!job, progress, error }),
    install() {
      if (job || installed()) return;
      error = '';
      progress = 0;
      job = download();
    },
    done: () => job, // für Tests
    async transcribe(wav) {
      if (!installed()) throw new KiFehler('Lade zuerst in den Einstellungen das Sprachmodell.');
      const speech = readWav(wav);
      // Kurze Sätze erkennt das Modell mit etwas Stille am Rand besser.
      const samples = new Float32Array(speech.length + RATE);
      samples.set(speech, RATE / 2);
      recognizer ??= load();
      recognizer.catch(() => { recognizer = null; });
      const r = await recognizer;
      const stream = r.createStream();
      stream.acceptWaveform({ samples, sampleRate: RATE });
      await r.decodeAsync(stream);
      return r.getResult(stream).text.trim();
    },
  };
}
