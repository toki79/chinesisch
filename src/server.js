import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDb } from './db.js';
import * as ki from './ki.js';
import * as lernen from './lernen.js';

const TYPEN = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const DATEIEN = new Set(['/index.html', '/app.js', '/style.css', '/icon.svg']);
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

function loadSettings(db, userId, provider) {
  const active = provider ?? db.prepare('SELECT provider FROM users WHERE id = ?').get(userId).provider;
  const row = db.prepare('SELECT * FROM provider_settings WHERE user_id = ? AND provider = ?').get(userId, active);
  return {
    provider: active,
    baseUrl: row?.base_url || ki.ANBIETER[active].baseUrl || '',
    model: row?.model || ki.ANBIETER[active].model || '',
    apiKey: row?.api_key || '',
  };
}

function publicSettings(db, userId) {
  return {
    active: loadSettings(db, userId).provider,
    // Schlüssel verlassen den Server nie, die Seite erfährt nur, ob einer da ist.
    providers: Object.entries(ki.ANBIETER).map(([id, info]) => {
      const { apiKey, ...rest } = loadSettings(db, userId, id);
      return { id, label: info.label, needsKey: !!info.needsKey, hasUrl: 'baseUrl' in info, hasKey: !!apiKey, ...rest };
    }),
  };
}

function saveSettings(db, userId, input) {
  pruefe(Object.hasOwn(ki.ANBIETER, input.provider), 'Unbekannter Anbieter.');
  const old = loadSettings(db, userId, input.provider);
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
    .run(userId, input.provider, baseUrl, String(input.model ?? old.model).trim(), apiKey);
  db.prepare('UPDATE users SET provider = ? WHERE id = ?').run(input.provider, userId);
}

const solution = (sentence, direction) => (direction === 'zh-de' ? sentence.german : [sentence.hanzi, ...sentence.alternatives]);

async function answer(db, userId, input) {
  pruefe(lernen.RICHTUNGEN.includes(input.direction), 'Unbekannte Richtung.');
  const helpWords = Array.isArray(input.helpWords) ? input.helpWords.map(String) : [];
  const sentence = lernen.sentenceWithWords(db, userId, Number(input.sentenceId));
  pruefe(sentence, 'Diesen Satz gibt es nicht.', 404);
  const text = String(input.answer ?? '').trim().slice(0, 500);
  let result;
  if (input.selfVerdict) {
    pruefe(['richtig', 'falsch'].includes(input.selfVerdict), 'Unbekanntes Urteil.');
    result = { verdict: input.selfVerdict, judgedBy: 'selbst' };
  } else if (!text) {
    // Im Kopf übersetzt: erst die Lösung zeigen, gewertet wird mit dem eigenen Urteil.
    result = { verdict: 'offen', revealed: true };
  } else {
    const local = lernen.checkLocally(sentence, input.direction, text);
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

export function createApp(db) {
  // Hier kommt später die Anmeldung hin. Bis dahin gibt es nur eine Person.
  const currentUser = () => 1;

  const routes = {
    'GET /api/state': (user) => ({ stats: lernen.stats(db, user), settings: publicSettings(db, user) }),
    'GET /api/next': (user, _req, url) => {
      const direction = url.searchParams.get('direction');
      pruefe(lernen.RICHTUNGEN.includes(direction), 'Unbekannte Richtung.');
      const sentence = lernen.nextSentence(db, user, { free: url.searchParams.get('free') === '1' });
      return { sentence, stats: lernen.stats(db, user) };
    },
    'POST /api/answer': async (user, req) => answer(db, user, await readJson(req)),
    'POST /api/override': async (user, req) => {
      const { attemptId, verdict } = await readJson(req);
      pruefe(['richtig', 'falsch'].includes(verdict), 'Unbekanntes Urteil.');
      const changed = lernen.overrideAttempt(db, user, Number(attemptId), verdict);
      pruefe(changed, 'Nur die letzte Bewertung lässt sich ändern.', 409);
      return { attemptId: changed.id, stats: lernen.stats(db, user) };
    },
    'POST /api/goal': async (user, req) => {
      const { newPerDay } = await readJson(req);
      pruefe(Number.isInteger(newPerDay) && newPerDay >= 0 && newPerDay <= 50, 'Bitte eine Zahl von 0 bis 50 eingeben.');
      lernen.setNewPerDay(db, user, newPerDay);
      return { stats: lernen.stats(db, user) };
    },
    'GET /api/words': (user) => ({ words: lernen.listWords(db, user) }),
    'POST /api/word-status': async (user, req) => {
      const { id, status } = await readJson(req);
      pruefe(['neu', 'lernen', 'bekannt'].includes(status), 'Unbekannter Status.');
      pruefe(lernen.setWordStatus(db, user, Number(id), status), 'Dieses Wort gibt es nicht.', 404);
      return { stats: lernen.stats(db, user) };
    },
    'POST /api/sentences': (user) => invent(db, user),
    'POST /api/settings': async (user, req) => {
      saveSettings(db, user, await readJson(req));
      return publicSettings(db, user);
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
      if (route) return json(200, await route(currentUser(req), req, url));
      const path = url.pathname === '/' ? '/index.html' : url.pathname;
      pruefe(req.method === 'GET' && DATEIEN.has(path), 'Nicht gefunden.', 404);
      const content = await readFile(fileURLToPath(new URL(`../public${path}`, import.meta.url)));
      res.writeHead(200, {
        'content-type': `${TYPEN[extname(path)]}; charset=utf-8`,
        'cache-control': 'no-cache',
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
  const server = createApp(openDb(file));
  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE'
      ? `Port ${port} ist belegt. Starte mit einem anderen, zum Beispiel: PORT=${port + 1} npm start`
      : error);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => console.log(`Chinesisch-Trainer läuft: http://localhost:${port}`));
}
