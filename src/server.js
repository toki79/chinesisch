import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STUFEN, openDb } from './db.js';
import { createRecognition } from './erkennung.js';
import * as ki from './ki.js';
import * as lernen from './lernen.js';
import * as sprechen from './sprechen.js';
import { createVoice } from './stimme.js';
import { addPair, answerPair, candidates, listPairs, removePair } from './paare.js';
import { nextTone, recordedWords, recording, recordTone, toneStats } from './toene.js';
import { createToneModel } from './tonmodell.js';

const TYPEN = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const DATEIEN = new Set(['/index.html', '/app.js', '/sprache.js', '/aufnahme.js', '/gespraech.js', '/toene.js', '/paare.js', '/style.css', '/icon.svg']);
const LOKAL = new Set(['localhost', '127.0.0.1', '[::1]']);

class Eingabefehler extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const pruefe = (ok, message, status) => {
  if (!ok) throw new Eingabefehler(message, status);
};

const SPRACHDIENST = { baseUrl: 'http://localhost:11434/v1', model: 'gemma4:e2b' };

function loadRow(db, userId, provider, defaults) {
  const row = db.prepare('SELECT * FROM provider_settings WHERE user_id = ? AND provider = ?').get(userId, provider);
  return {
    provider,
    baseUrl: row?.base_url || defaults.baseUrl || '',
    model: row?.model || defaults.model || '',
    apiKey: row?.api_key || '',
  };
}

function saveRow(db, userId, old, input) {
  const baseUrl = String(input.baseUrl ?? old.baseUrl).trim();
  if (baseUrl) {
    pruefe(URL.canParse(baseUrl) && /^https?:$/.test(new URL(baseUrl).protocol), 'Die Adresse muss mit http:// oder https:// beginnen.');
  }
  let apiKey = String(input.apiKey ?? '').trim();
  // Ein gespeicherter Schlüssel gilt nur für die Adresse, zu der er eingegeben wurde.
  if (!apiKey && !input.removeKey && baseUrl === old.baseUrl) apiKey = old.apiKey;
  db.prepare(`INSERT INTO provider_settings (user_id, provider, base_url, model, api_key) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (user_id, provider) DO UPDATE SET
      base_url = excluded.base_url, model = excluded.model, api_key = excluded.api_key`)
    .run(userId, old.provider, baseUrl, String(input.model ?? old.model).trim(), apiKey);
}

function loadSettings(db, userId, provider) {
  const active = provider ?? db.prepare('SELECT provider FROM users WHERE id = ?').get(userId).provider;
  return loadRow(db, userId, active, ki.ANBIETER[active]);
}

const speechRow = (db, userId) => loadRow(db, userId, 'sprachdienst', SPRACHDIENST);

function publicSettings(db, userId) {
  // Schlüssel verlassen den Server nie, die Seite erfährt nur, ob einer da ist.
  const hide = ({ apiKey, ...rest }) => ({ ...rest, hasKey: !!apiKey });
  return {
    active: loadSettings(db, userId).provider,
    providers: Object.entries(ki.ANBIETER).map(([id, info]) => ({
      id, label: info.label, needsKey: !!info.needsKey, hasUrl: 'baseUrl' in info, ...hide(loadSettings(db, userId, id)),
    })),
    speech: { mode: db.prepare('SELECT speech FROM users WHERE id = ?').get(userId).speech, ...hide(speechRow(db, userId)) },
    hear: db.prepare('SELECT hear FROM users WHERE id = ?').get(userId).hear === 1,
    level: lernen.levelOf(db, userId),
    topics: Object.entries(sprechen.THEMEN).map(([id, { label }]) => ({ id, label })),
  };
}

function saveSettings(db, userId, input) {
  pruefe(Object.hasOwn(ki.ANBIETER, input.provider), 'Unbekannter Anbieter.');
  saveRow(db, userId, loadSettings(db, userId, input.provider), input);
  db.prepare('UPDATE users SET provider = ? WHERE id = ?').run(input.provider, userId);
}

function saveSpeech(db, userId, input) {
  pruefe(['eingebaut', 'browser', 'dienst', 'diktat'].includes(input.mode), 'Unbekannte Spracherkennung.');
  if (input.mode === 'dienst') saveRow(db, userId, speechRow(db, userId), input);
  db.prepare('UPDATE users SET speech = ? WHERE id = ?').run(input.mode, userId);
}

const solution = (sentence, direction) => (direction !== 'de-zh' ? sentence.german : [sentence.hanzi, ...sentence.alternatives]);

async function answer(db, userId, input) {
  pruefe(lernen.RICHTUNGEN.includes(input.direction), 'Unbekannte Richtung.');
  const helpWords = Array.isArray(input.helpWords) ? input.helpWords.map(String) : [];
  const sentence = lernen.sentenceWithWords(db, userId, Number(input.sentenceId));
  pruefe(sentence, 'Diesen Satz gibt es nicht.', 404);
  const text = String(input.answer ?? '').trim().slice(0, 500);
  let result;
  if (input.selfVerdict) {
    pruefe(['richtig', 'falsch'].includes(input.selfVerdict), 'Unbekanntes Urteil.');
    const wrongWords = Array.isArray(input.wrongWords) ? input.wrongWords.map(String) : [];
    // Fehlten nur einzelne Wörter, gelten die übrigen als gewusst.
    const some = input.selfVerdict === 'falsch' && sentence.tokens.some((t) => t.id && wrongWords.includes(t.hanzi));
    result = some ? { verdict: 'fast', wrongWords, judgedBy: 'selbst' } : { verdict: input.selfVerdict, judgedBy: 'selbst' };
  } else if (!text) {
    // Im Kopf übersetzt: erst die Lösung zeigen, gewertet wird mit dem eigenen Urteil.
    result = { verdict: 'offen', revealed: true };
  } else {
    let local = lernen.checkLocally(sentence, input.direction, text);
    // Eingesprochen: Die Erkennung kann 他 und 她 nicht unterscheiden, also zählt der Klang.
    if (!local && input.spoken && input.direction === 'de-zh'
      && solution(sentence, 'de-zh').some((s) => sprechen.compareSpeech(s, text).complete)) {
      local = { verdict: 'richtig', feedback: 'Die Silben stimmen.' };
    }
    if (local) result = { ...local, judgedBy: 'vergleich' };
    else {
      const settings = loadSettings(db, userId);
      try {
        if (settings.provider !== 'ohne') {
          result = { ...(await ki.judge(settings, sentence, input.direction, text)), judgedBy: 'ki' };
        }
      } catch (error) {
        if (!(error instanceof ki.KiFehler)) throw error;
        result = { verdict: 'offen', error: error.message };
      }
      result ??= { verdict: 'offen' };
    }
  }
  const attemptId = result.verdict === 'offen' ? null
    : lernen.recordAttempt(db, userId, sentence, { ...result, helpWords, direction: input.direction, answer: text });
  return {
    ...result,
    attemptId,
    solutions: solution(sentence, input.direction),
    sentence: lernen.sentenceWithWords(db, userId, sentence.id),
    stats: lernen.stats(db, userId),
  };
}

async function invent(db, userId) {
  const words = lernen.listWords(db, userId);
  const names = (list) => list.map((w) => w.hanzi);
  const learning = words.filter((w) => w.status === 'lernen');
  const familiar = words.filter((w) => w.status !== 'neu');
  // Ganz am Anfang reichen die eigenen Wörter nicht für sinnvolle Sätze.
  const allowed = familiar.length >= 40 ? familiar : words;
  const items = await ki.inventSentences(loadSettings(db, userId), {
    focus: names(learning).slice(0, 40), allowed: names(allowed),
  });
  return { added: lernen.addAiSentences(db, userId, items), received: items.length };
}

async function readAudio(req) {
  pruefe(req.headers['content-type'] === 'audio/wav', 'WAV-Datei erwartet.', 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    chunks.push(chunk);
    size += chunk.length;
    pruefe(size < 2_000_000, 'Die Aufnahme ist zu lang.', 413);
  }
  return Buffer.concat(chunks);
}

function readChat({ topic, messages }) {
  pruefe(Object.hasOwn(sprechen.THEMEN, topic), 'Unbekanntes Thema.');
  pruefe(Array.isArray(messages) && messages.every((m) => ['ich', 'ki'].includes(m?.role) && typeof m.text === 'string'), 'Ungültiges Gespräch.');
  return [topic, messages.slice(-12).map((m) => ({ role: m.role, text: m.text.slice(0, 300), german: String(m.german ?? '').slice(0, 500) }))];
}

async function readJson(req) {
  pruefe(req.headers['content-type']?.startsWith('application/json'), 'JSON erwartet.', 415);
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    body += chunk;
    pruefe(body.length < 20_000, 'Die Anfrage ist zu groß.', 413);
  }
  try {
    const data = JSON.parse(body);
    pruefe(data && typeof data === 'object', 'Ungültiges JSON.');
    return data;
  } catch (error) {
    if (error instanceof Eingabefehler) throw error;
    throw new Eingabefehler('Ungültiges JSON.');
  }
}

export function createApp(db, recognition, voice, toneModel) {
  // Hier kommt später die Anmeldung hin. Bis dahin gibt es nur eine Person.
  const currentUser = () => 1;

  const routes = {
    'GET /api/state': (user) => ({ stats: lernen.stats(db, user), settings: publicSettings(db, user), recorded: recordedWords() }),
    'GET /api/next': (user, _req, url) => {
      const direction = url.searchParams.get('direction');
      pruefe(direction === 'mix' || lernen.RICHTUNGEN.includes(direction), 'Unbekannte Richtung.');
      const task = lernen.nextTask(db, user, {
        direction, free: url.searchParams.get('free') === '1', mute: url.searchParams.get('mute') === '1',
      });
      return { ...task, stats: lernen.stats(db, user) };
    },
    'POST /api/answer': async (user, req) => answer(db, user, await readJson(req)),
    'POST /api/card': async (user, req) => {
      const { wordId, direction, known } = await readJson(req);
      pruefe(lernen.RICHTUNGEN.includes(direction), 'Unbekannte Richtung.');
      pruefe(typeof known === 'boolean', 'Unbekanntes Urteil.');
      pruefe(lernen.recordCard(db, user, Number(wordId), direction, known), 'Dieses Wort lernst du noch nicht.', 404);
      return { stats: lernen.stats(db, user) };
    },
    'POST /api/override': async (user, req) => {
      const { attemptId, verdict } = await readJson(req);
      pruefe(['richtig', 'falsch'].includes(verdict), 'Unbekanntes Urteil.');
      const changed = lernen.overrideAttempt(db, user, Number(attemptId), verdict);
      pruefe(changed, 'Nur die letzte Bewertung lässt sich ändern.', 409);
      return { attemptId: changed.id, stats: lernen.stats(db, user) };
    },
    'GET /api/words': (user) => ({ words: lernen.listWords(db, user) }),
    'GET /api/pairs': (user) => listPairs(db, user),
    'GET /api/pair-candidates': (user, _req, url) => {
      const found = candidates(db, user, url.searchParams.get('word') ?? '');
      pruefe(found, 'Dieses Wort gibt es nicht.', 404);
      return found;
    },
    'POST /api/pair-add': async (user, req) => {
      const { words } = await readJson(req);
      const pair = Array.isArray(words) && words.length === 2 ? addPair(db, user, ...words) : null;
      pruefe(pair, 'Dieses Paar geht nicht.');
      return { pair };
    },
    'POST /api/pair-remove': async (user, req) => {
      const { words } = await readJson(req);
      pruefe(Array.isArray(words) && words.length === 2 && removePair(db, user, ...words), 'Dieses Paar gibt es nicht.', 404);
      return {};
    },
    'POST /api/pair-answer': async (user, req) => {
      const { words, right } = await readJson(req);
      pruefe(Array.isArray(words) && words.length === 2 && typeof right === 'boolean', 'Ungültige Antwort.');
      pruefe(answerPair(db, user, words, right), 'Dieses Paar gibt es nicht.', 404);
      return { stats: lernen.stats(db, user) };
    },
    'POST /api/word-status': async (user, req) => {
      const { id, status, skill = 'lesen' } = await readJson(req);
      pruefe(Object.values(lernen.FERTIGKEITEN).includes(skill), 'Unbekannte Fertigkeit.');
      pruefe(['neu', 'lernen', 'bekannt'].includes(status), 'Unbekannter Status.');
      pruefe(lernen.setWordStatus(db, user, Number(id), status, { skill }), 'Dieses Wort gibt es nicht.', 404);
      return { stats: lernen.stats(db, user) };
    },
    'POST /api/sentences': (user) => invent(db, user),
    'POST /api/settings': async (user, req) => {
      saveSettings(db, user, await readJson(req));
      return publicSettings(db, user);
    },
    'POST /api/learning-settings': async (user, req) => {
      const { hear, level } = await readJson(req);
      pruefe(typeof hear === 'boolean' && STUFEN.includes(level), 'Unbekannte Einstellung.');
      db.prepare('UPDATE users SET hear = ?, level = ? WHERE id = ?').run(hear ? 1 : 0, level, user);
      return { settings: publicSettings(db, user), stats: lernen.stats(db, user) };
    },
    'GET /api/recording': (_user, _req, url) => {
      const file = recording(Object.fromEntries(url.searchParams));
      pruefe(file, 'Diese Aufnahme gibt es nicht.', 404);
      return file;
    },
    'GET /api/tone-task': (user) => nextTone(db, user),
    'POST /api/tone-answer': async (user, req) => {
      pruefe(recordTone(db, user, await readJson(req)), 'Ungültige Antwort.');
      return { stats: toneStats(db, user) };
    },
    'POST /api/speech-settings': async (user, req) => {
      saveSpeech(db, user, await readJson(req));
      return publicSettings(db, user);
    },
    // Mit ?sentence=… wird das Gesprochene gleich mit diesem Übungssatz verglichen. Mit free=1 darf
    // es auch eine andere Lösung oder ein ganz eigener Satz sein, dann zählt, was verstanden wurde.
    // Im Gespräch gibt es keinen Satz, dort steht nur free=1.
    'POST /api/transcribe': async (user, req, url) => {
      const id = url.searchParams.get('sentence');
      const sentence = id && lernen.sentenceWithWords(db, user, Number(id));
      pruefe(!id || sentence, 'Diesen Satz gibt es nicht.', 404);
      const audio = await readAudio(req);
      const { mode } = publicSettings(db, user).speech;
      const builtin = mode === 'eingebaut' ? await recognition.transcribe(audio) : null;
      const heard = builtin?.text ?? await ki.transcribe(speechRow(db, user), audio);
      const words = lernen.listWords(db, user);
      const text = sprechen.snapToWords(heard, words);
      const free = url.searchParams.get('free') === '1';
      if (!text || (!sentence && !free)) return { text };
      let target = sentence;
      if (free && !(sentence && sprechen.compareSpeech(sentence.hanzi, heard).complete)) {
        const hanzi = sentence?.alternatives.find((s) => sprechen.compareSpeech(s, heard).complete) ?? text;
        target = { hanzi, tokens: sprechen.annotate(hanzi, words) };
      }
      const comparison = sprechen.compareSpeech(target.hanzi, heard);
      return { text, comparison: builtin ? await sprechen.checkTones(db, user, target, comparison, builtin, toneModel) : comparison };
    },
    'GET /api/recognition': () => {
      recognition.warmUp();
      return recognition.status();
    },
    'POST /api/recognition': () => {
      recognition.install();
      return recognition.status();
    },
    'GET /api/tones': () => toneModel.status(),
    'POST /api/tones': () => {
      toneModel.install();
      return toneModel.status();
    },
    'GET /api/voice': () => {
      voice.warmUp();
      return voice.status();
    },
    'POST /api/voice': () => {
      voice.install();
      return voice.status();
    },
    'GET /api/speak': (_user, _req, url) => {
      const text = (url.searchParams.get('text') ?? '').trim();
      pruefe(text && text.length <= 300, 'Dieser Text lässt sich nicht vorlesen.');
      return voice.speak(text, url.searchParams.get('slow') === '1');
    },
    'POST /api/compare': async (user, req) => {
      const { sentenceId, spoken } = await readJson(req);
      const sentence = lernen.sentenceWithWords(db, user, Number(sentenceId));
      pruefe(sentence, 'Diesen Satz gibt es nicht.', 404);
      return sprechen.compareSpeech(sentence.hanzi, String(spoken ?? '').slice(0, 300));
    },
    'POST /api/chat': async (user, req) => {
      const [topic, messages] = readChat(await readJson(req));
      return sprechen.talk(db, user, loadSettings(db, user), topic, messages);
    },
    'POST /api/correct': async (user, req) => {
      const { question, text } = await readJson(req);
      pruefe(typeof question === 'string' && typeof text === 'string' && text.trim(), 'Es fehlt ein Beitrag.');
      return sprechen.correct(loadSettings(db, user), question.slice(0, 300), text.slice(0, 300));
    },
    'POST /api/models': async (user, req) => {
      const { provider } = await readJson(req);
      pruefe(Object.hasOwn(ki.ANBIETER, provider), 'Unbekannter Anbieter.');
      return { models: await ki.listModels(loadSettings(db, user, provider)) };
    },
  };

  return createServer(async (req, res) => {
    const json = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    try {
      // Schützt davor, dass fremde Webseiten im selben Browser auf die App zugreifen.
      const host = req.headers.host ?? '';
      pruefe(LOKAL.has(host.replace(/:\d+$/, '')), 'Nur lokal erreichbar.', 403);
      pruefe(!req.headers.origin || req.headers.origin === `http://${host}`, 'Fremde Herkunft.', 403);

      const url = new URL(req.url, 'http://localhost');
      const route = routes[`${req.method} ${url.pathname}`];
      if (route) {
        const data = await route(currentUser(req), req, url);
        if (!Buffer.isBuffer(data)) return json(200, data);
        const type = url.pathname === '/api/recording' ? 'audio/mpeg' : 'audio/wav';
        res.writeHead(200, { 'content-type': type, 'cache-control': 'private, max-age=86400' });
        return res.end(data);
      }
      const path = url.pathname === '/' ? '/index.html' : url.pathname;
      pruefe(req.method === 'GET' && DATEIEN.has(path), 'Nicht gefunden.', 404);
      const content = await readFile(fileURLToPath(new URL(`../public${path}`, import.meta.url)));
      res.writeHead(200, {
        'content-type': `${TYPEN[extname(path)]}; charset=utf-8`,
        'cache-control': 'no-cache',
        'permissions-policy': 'microphone=(self)',
        'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
      });
      res.end(content);
    } catch (error) {
      if (error instanceof Eingabefehler) return json(error.status, { error: error.message });
      if (error instanceof ki.KiFehler) return json(502, { error: error.message });
      console.error(error);
      json(500, { error: 'Unerwarteter Fehler. Details stehen im Terminal.' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.env.CHINESISCH_DB ?? fileURLToPath(new URL('../lokal/chinesisch.sqlite', import.meta.url));
  const port = Number(process.env.PORT ?? 4321);
  const models = join(dirname(file), 'modelle');
  const server = createApp(openDb(file), createRecognition(models), createVoice(models), createToneModel(models));
  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE'
      ? `Port ${port} ist belegt. Starte mit einem anderen, zum Beispiel: PORT=${port + 1} npm start`
      : error);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => console.log(`Chinesisch-Trainer läuft: http://localhost:${port}`));
}
