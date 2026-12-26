import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { isWord, openDb, parseSentences } from '../src/db.js';
import { parseJson } from '../src/ki.js';
import { addAiSentences, checkLocally, listWords, nextSentence, overrideAttempt, recordAttempt, sentenceWithWords, setNewPerDay, setWordStatus, stats } from '../src/lernen.js';
import { normalizePinyin } from '../src/text.js';
import { createApp } from '../src/server.js';

const listen = (server) => new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${server.address().port}`)));
const byHanzi = (db, hanzi, user = 1) => sentenceWithWords(db, user, db.prepare('SELECT id FROM sentences WHERE hanzi = ?').get(hanzi).id);

let app, fake, url, fakeUrl, db;
const requests = [];
let reply;

before(async () => {
  db = openDb(':memory:');
  app = createApp(db);
  url = await listen(app);
  fake = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    requests.push({ url: req.url, headers: req.headers, body: body && JSON.parse(body) });
    const [status, data] = reply(req, body && JSON.parse(body));
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  });
  fakeUrl = await listen(fake);
});
after(() => { app.close(); fake.close(); });

const post = async (path, body, headers = {}) => {
  const r = await fetch(`${url}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
};

test('300 HSK-1-Wörter, alle kommen in Übungssätzen vor, kein Satz nutzt fremde Wörter', () => {
  const words = new Set(listWords(db, 1).map((w) => w.hanzi));
  assert.equal(words.size, 300);
  const used = new Set();
  for (const s of parseSentences(readFileSync(new URL('../data/saetze-hsk1.txt', import.meta.url), 'utf8'))) {
    assert.ok(s.german.length > 0, s.hanzi);
    for (const t of s.tokens.filter(isWord)) {
      assert.ok(words.has(t), `${t} in ${s.hanzi}`);
      used.add(t);
    }
  }
  assert.deepEqual([...words].filter((w) => !used.has(w)), []);
});

test('Vergleich ohne KI', () => {
  const s = byHanzi(db, '我喝茶。');
  assert.equal(checkLocally(s, 'zh-de', 'ich trinke tee').verdict, 'richtig');
  assert.equal(checkLocally(s, 'zh-de', 'Ich trinke Wasser'), null);
  assert.equal(checkLocally(s, 'de-zh', '我喝茶').verdict, 'richtig');
  assert.equal(checkLocally(s, 'de-zh', 'wo3 he1 cha2').verdict, 'richtig');
  assert.equal(checkLocally(s, 'de-zh', 'wǒ hē shuǐ'), null);
  assert.equal(normalizePinyin("nǚ'ér"), normalizePinyin('nv3 er2'));
});

const T0 = new Date(2026, 11, 26, 20, 0);
const day = (n, hour = 9) => new Date(2026, 11, 26 + n, hour, 0);
const word = (own, h, user = 1) => listWords(own, user).find((w) => w.hanzi === h);

test('Wiederholung: Abstände wachsen, Fehler werfen zurück, Benutzer bleiben getrennt', () => {
  const own = openDb(':memory:');
  own.exec("INSERT INTO users (id, name) VALUES (2, 'Zwei')");
  const attempt = (now, verdict, wrongWords) =>
    recordAttempt(own, 1, byHanzi(own, '我喝茶。'), { direction: 'zh-de', answer: 'x', verdict, judgedBy: 'ki', wrongWords, now });
  attempt(T0, 'richtig');
  assert.equal(word(own, '茶').due, day(1, 0).toISOString());
  attempt(new Date(T0.getTime() + 60_000), 'richtig'); // vor der Zeit: rückt nicht vor
  assert.equal(word(own, '茶').due, day(1, 0).toISOString());
  attempt(day(1), 'richtig');
  assert.equal(word(own, '茶').due, day(4, 0).toISOString());
  assert.equal(word(own, '茶').status, 'lernen');
  attempt(day(4), 'richtig');
  assert.equal(word(own, '茶').due, day(11, 0).toISOString());
  assert.equal(word(own, '茶').status, 'bekannt');
  attempt(day(11), 'fast', ['茶']);
  assert.equal(word(own, '茶').status, 'lernen');
  assert.equal(word(own, '茶').due, new Date(day(11).getTime() + 600_000).toISOString());
  assert.equal(word(own, '喝').due, day(27, 0).toISOString());
  assert.equal(word(own, '茶', 2).status, 'neu');
  assert.equal(stats(own, 2).learning, 0);
});

test('Nachgeschlagene Wörter gelten nicht als gewusst', () => {
  const own = openDb(':memory:');
  recordAttempt(own, 1, byHanzi(own, '我喝茶。'), { direction: 'zh-de', answer: 'x', verdict: 'richtig', judgedBy: 'ki', helpWords: ['茶'], now: T0 });
  assert.equal(word(own, '茶').due, new Date(T0.getTime() + 600_000).toISOString());
  assert.equal(word(own, '喝').due, day(1, 0).toISOString());
});

test('Tagesablauf: Tagesziel, Fertig, Weiterüben, am nächsten Tag zuerst Wiederholung', () => {
  const own = openDb(':memory:');
  const play = (now, options = {}) => {
    const s = nextSentence(own, 1, { now, ...options });
    if (s) recordAttempt(own, 1, s, { direction: 'zh-de', answer: 'x', verdict: 'richtig', judgedBy: 'ki', now });
    return s;
  };
  let rounds = 0;
  while (play(T0)) assert.ok((rounds += 1) < 50, 'kein Ende');
  assert.equal(stats(own, 1, T0).newToday, 5);
  const extra = play(T0, { free: true });
  assert.ok(extra.tokens.filter((t) => t.id).every((t) => t.status !== 'neu'));
  const review = nextSentence(own, 1, { now: day(1) });
  assert.ok(review.tokens.filter((t) => t.id).every((t) => t.status !== 'neu'));
  setNewPerDay(own, 1, 0);
  while (play(day(1))) assert.ok((rounds += 1) < 100, 'kein Ende');
  assert.equal(stats(own, 1, day(1)).newToday, 0);
});

test('Zwei Monate Lernen bringen alle 300 Wörter ein, ohne dass der Ablauf hängen bleibt', () => {
  const own = openDb(':memory:');
  let max = 0;
  for (let d = 0; d < 75; d += 1) {
    let n = 0;
    for (;;) {
      const s = nextSentence(own, 1, { now: day(d) });
      if (!s) break;
      recordAttempt(own, 1, s, { direction: 'zh-de', answer: 'x', verdict: 'richtig', judgedBy: 'ki', now: day(d) });
      assert.ok((n += 1) < 200, `Tag ${d} endet nicht`);
    }
    max = Math.max(max, n);
  }
  const s = stats(own, 1, day(75));
  assert.equal(s.known + s.learning, 300);
  assert.ok(max < 60, `${max} Sätze an einem Tag`);
});

test('Viele unsichere Wörter bremsen neue', () => {
  const own = openDb(':memory:');
  for (const w of listWords(own, 1).slice(0, 10)) setWordStatus(own, 1, w.id, 'lernen', day(3));
  assert.equal(nextSentence(own, 1, { now: T0 }), null);
});

test('Bewertung ändern stellt den alten Lernstand her', () => {
  const own = openDb(':memory:');
  const s = byHanzi(own, '我喝茶。');
  recordAttempt(own, 1, s, { direction: 'zh-de', answer: 'x', verdict: 'richtig', judgedBy: 'ki', now: T0 });
  const id = recordAttempt(own, 1, s, { direction: 'zh-de', answer: 'x', verdict: 'falsch', judgedBy: 'ki', wrongWords: ['茶'], now: day(1) });
  assert.equal(word(own, '茶').wrong, 1);
  assert.ok(overrideAttempt(own, 1, id, 'richtig', day(1)));
  assert.equal(word(own, '茶').wrong, 0);
  assert.equal(word(own, '茶').due, day(4, 0).toISOString());
  assert.equal(own.prepare('SELECT count(*) AS n FROM attempts').get().n, 2);
  assert.equal(overrideAttempt(own, 1, id - 1, 'falsch'), null);
});

test('Datenbank aus Version 1 behält den Lernstand', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chinesisch-'));
  try {
    const file = join(dir, 'alt.sqlite');
    const old = new DatabaseSync(file);
    old.exec(readFileSync(new URL('./version1.sql', import.meta.url), 'utf8'));
    old.close();
    const own = openDb(file);
    assert.equal(word(own, '茶').status, 'bekannt');
    assert.ok(word(own, '茶').due > new Date().toISOString());
    assert.equal(word(own, '喝').status, 'lernen');
    assert.equal(stats(own, 1).due, 1);
    own.close();
    openDb(file).close(); // zweiter Start ändert nichts mehr
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('KI-Sätze mit fremden Wörtern oder Dubletten werden verworfen', () => {
  const own = openDb(':memory:');
  const added = addAiSentences(own, 1, [
    { woerter: ['我', '喝', '牛奶', '。'], deutsch: 'Ich trinke Milch.' },
    { woerter: ['我', '喝', '啤酒', '。'], deutsch: 'Ich trinke Bier.' },
    { woerter: ['我', '喝', '茶', '。'], deutsch: 'Ich trinke Tee.' },
    { woerter: 'kaputt', deutsch: 'x' }, null,
    { woerter: ['他', '不是', '医生', '。'], deutsch: 'Er ist kein Arzt.' },
    { woerter: '她喝牛奶。', deutsch: 'Sie trinkt Milch.' },
  ]);
  assert.equal(added, 3);
  const tokens = (h) => JSON.parse(own.prepare('SELECT tokens FROM sentences WHERE hanzi = ?').get(h).tokens);
  assert.deepEqual(tokens('他不是医生。'), ['他', '不', '是', '医生', '。']);
  assert.deepEqual(tokens('她喝牛奶。'), ['她', '喝', '牛奶', '。']);
  const row = own.prepare('SELECT id, user_id FROM sentences WHERE hanzi = ?').get('我喝牛奶。');
  assert.equal(row.user_id, 1);
  assert.equal(sentenceWithWords(own, 2, row.id), null);
});

test('JSON wird auch mit Text drumherum gelesen', () => {
  assert.deepEqual(parseJson('<think>{hm}</think>Hier:\n```json\n{"a":1}\n```'), { a: 1 });
  assert.throws(() => parseJson('kein JSON'), /Format/);
});

test('Ohne KI bewertet man selbst', async () => {
  const s = byHanzi(db, '我喝茶。');
  const open = await post('answer', { sentenceId: s.id, direction: 'zh-de', answer: 'Tee trinke ich' });
  assert.equal(open.data.verdict, 'offen');
  assert.equal(open.data.stats.today, 0);
  const self = await post('answer', { sentenceId: s.id, direction: 'zh-de', answer: 'Tee trinke ich', selfVerdict: 'richtig' });
  assert.equal(self.data.stats.today, 1);
});

test('Im Kopf übersetzt: Aufdecken zählt nicht, erst das eigene Urteil', async () => {
  const s = byHanzi(db, '太贵了！');
  const before = stats(db, 1);
  const shown = await post('answer', { sentenceId: s.id, direction: 'zh-de', answer: '' });
  assert.equal(shown.data.revealed, true);
  assert.equal(shown.data.solutions[0], 'Zu teuer!');
  assert.deepEqual([stats(db, 1).today, stats(db, 1).learning], [before.today, before.learning]);
  await post('answer', { sentenceId: s.id, direction: 'zh-de', answer: '', selfVerdict: 'richtig' });
  assert.equal(stats(db, 1).today, before.today + 1);
  assert.equal(listWords(db, 1).find((w) => w.hanzi === '贵').correct, 1);
});

const judgement = JSON.stringify({ urteil: 'fast', rueckmeldung: 'Es ist Tee.', korrektur: 'Ich trinke Tee.', falsche_woerter: ['茶', '水'] });

test('Ollama: Modelle laden, bewerten, Fehler melden', async () => {
  await post('settings', { provider: 'ollama', baseUrl: fakeUrl, model: 'testmodell' });
  reply = (req) => (req.url === '/api/tags' ? [200, { models: [{ name: 'testmodell' }] }] : [200, { message: { content: judgement } }]);
  assert.deepEqual((await post('models', { provider: 'ollama' })).data.models, ['testmodell']);
  const s = byHanzi(db, '我喝茶。');
  const { data } = await post('answer', { sentenceId: s.id, direction: 'zh-de', answer: 'Ich trinke Wasser' });
  assert.equal(data.verdict, 'fast');
  assert.deepEqual(data.wrongWords, ['茶']);
  const changed = await post('override', { attemptId: data.attemptId, verdict: 'richtig' });
  assert.equal(changed.status, 200);
  assert.equal(requests.at(-1).url, '/api/chat');
  assert.equal(requests.at(-1).body.format.type, 'object');
  reply = () => [404, { error: 'model not found' }];
  const failed = await post('answer', { sentenceId: s.id, direction: 'zh-de', answer: 'Ich trinke Wasser' });
  assert.equal(failed.data.verdict, 'offen');
  assert.match(failed.data.error, /model not found/);
});

test('Ollama-Modell ohne festes Antwortformat und ohne Denkschalter', async () => {
  await post('settings', { provider: 'ollama', baseUrl: fakeUrl, model: 'mlx' });
  const start = requests.length;
  reply = (_req, body) => {
    if (body.format) return [501, { error: 'structured output is unavailable' }];
    if ('think' in body) return [400, { error: '"mlx" does not support thinking' }];
    return [200, { message: { content: 'Gern:\n```json\n{"saetze":[{"woerter":["她","喝","水","。"],"deutsch":"Sie trinkt Wasser."}]}\n```' } }];
  };
  const { status, data } = await post('sentences', {});
  assert.equal(status, 200, data.error);
  assert.deepEqual(data, { added: 1, received: 1 });
  assert.equal(requests.length - start, 3);
});

test('OpenAI-kompatibel: Schlüssel wird benutzt, aber nie ausgeliefert, und gilt nur für seine Adresse', async () => {
  const saved = await post('settings', { provider: 'openai', baseUrl: `${fakeUrl}/v1`, model: 'm', apiKey: 'geheim-123' });
  assert.ok(!JSON.stringify(saved.data).includes('geheim-123'));
  assert.ok(!(await (await fetch(`${url}/api/state`)).text()).includes('geheim-123'));
  // Dienst ohne response_format: zweiter Versuch ohne
  reply = (_req, body) => (body.response_format ? [400, { error: { message: 'unsupported' } }] : [200, { choices: [{ message: { content: judgement } }] }]);
  const s = byHanzi(db, '我喝茶。');
  const { data } = await post('answer', { sentenceId: s.id, direction: 'zh-de', answer: 'Ich trinke Wasser' });
  assert.equal(data.verdict, 'fast');
  assert.equal(requests.at(-1).headers.authorization, 'Bearer geheim-123');
  const moved = await post('settings', { provider: 'openai', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' });
  assert.equal(moved.data.providers.find((p) => p.id === 'openai').hasKey, false);
});

test('Claude: Anfrage und Antwort über das SDK', async () => {
  process.env.ANTHROPIC_BASE_URL = fakeUrl;
  try {
    await post('settings', { provider: 'anthropic', apiKey: 'sk-test' });
    reply = () => [200, { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-6', stop_reason: 'end_turn', content: [{ type: 'text', text: judgement }], usage: { input_tokens: 1, output_tokens: 1 } }];
    const s = byHanzi(db, '我喝茶。');
    const { data } = await post('answer', { sentenceId: s.id, direction: 'zh-de', answer: 'Ich trinke Wasser' });
    assert.equal(data.verdict, 'fast', data.error);
    const sent = requests.at(-1);
    assert.equal(sent.url, '/v1/messages');
    assert.equal(sent.headers.authorization, 'Bearer sk-test');
    assert.equal(sent.body.model, 'claude-opus-5-6');
    assert.equal(sent.body.output_config.format.type, 'json_schema');
  } finally {
    delete process.env.ANTHROPIC_BASE_URL;
  }
});

test('Lernziel nimmt nur sinnvolle Zahlen', async () => {
  assert.equal((await post('goal', { newPerDay: 8 })).data.stats.newPerDay, 8);
  assert.equal((await post('goal', { newPerDay: -1 })).status, 400);
  assert.equal((await post('goal', { newPerDay: null })).status, 400);
});

test('Fremde Webseiten kommen nicht an die App', async () => {
  assert.equal((await post('settings', { provider: 'ohne' }, { origin: 'https://boese.example' })).status, 403);
  assert.equal((await fetch(`${url}/../package.json`)).status, 404);
  assert.equal((await fetch(`${url}/api/word-status`, { method: 'POST', body: '{}' })).status, 415);
});
