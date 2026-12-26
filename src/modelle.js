import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { KiFehler } from './ki.js';

// Lädt ein Modell einmalig herunter, prüft es und entpackt nur die nötigen Dateien.
export function createModel(folder, { name, url, sha256, bytes: size, files }) {
  const target = join(folder, name);
  let job = null; // laufender Download
  let progress = 0;
  let error = '';

  const installed = () => files.every((f) => existsSync(join(target, f)));

  async function download() {
    const work = join(folder, `laden-${name}`);
    try {
      rmSync(work, { recursive: true, force: true });
      mkdirSync(work, { recursive: true });
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Fehler ${response.status}`);
      const archive = join(work, 'modell.tar.bz2');
      const hash = createHash('sha256');
      let bytes = 0;
      await pipeline(Readable.fromWeb(response.body), async function* count(chunks) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          bytes += chunk.length;
          progress = Math.min(0.99, bytes / size);
          yield chunk;
        }
      }, createWriteStream(archive));
      if (hash.digest('hex') !== sha256) throw new Error('Die Datei ist beschädigt');
      await promisify(execFile)('tar', ['-xjf', archive, '-C', work, ...files.map((f) => `${name}/${f}`)]);
      rmSync(target, { recursive: true, force: true });
      renameSync(join(work, name), target);
    } catch (cause) {
      error = `Das Modell ließ sich nicht laden: ${cause.message}.`;
    } finally {
      rmSync(work, { recursive: true, force: true });
      job = null;
    }
  }

  return {
    path: (file) => join(target, file),
    installed,
    status: () => ({ installed: installed(), loading: !!job, progress, error }),
    install() {
      if (job || installed()) return;
      error = '';
      progress = 0;
      job = download();
    },
    done: () => job, // für Tests
  };
}

export async function loadSherpa() {
  try {
    return (await import('sherpa-onnx-node')).default;
  } catch {
    throw new KiFehler('Die eingebauten Sprachmodelle laufen auf diesem Rechner nicht. Führe einmal „npm install“ aus.');
  }
}

// Lädt erst beim ersten Gebrauch und versucht es nach einem Fehler erneut.
export function lazy(load) {
  let value = null;
  return () => {
    value ??= load().catch((error) => {
      value = null;
      throw error;
    });
    return value;
  };
}
