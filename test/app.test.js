import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { isWord, openDb, parseSentences } from '../src/db.js';
import { parseJson } from '../src/ki.js';
import { addAiSentences, checkLocally, listWords, nextSentence, recordAttempt, sentenceWithWords, stats } from '../src/lernen.js';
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

test('Lernstand: dreimal richtig wird bekannt, ein Fehler setzt zurück, Benutzer bleiben getrennt', () => {
  const own = openDb(':memory:');
  own.exec("INSERT INTO users (id, name) VALUES (2, 'Zwei')");
  const s = byHanzi(own, '我喝茶。');
  const status = (h, user = 1) => listWords(own, user).find((w) => w.hanzi === h).status;
  const attempt = (verdict, wrongWords) => recordAttempt(own, 1, s, { direction: 'zh-de', answer: 'x', verdict, judgedBy: 'ki', wrongWords });
  attempt('richtig');
  assert.equal(status('茶'), 'lernen');
  attempt('richtig');
  attempt('richtig');
  assert.equal(status('茶'), 'bekannt');
  attempt('fast', ['茶']);
  assert.equal(status('茶'), 'lernen');
  assert.equal(status('喝'), 'bekannt');
  assert.equal(status('茶', 2), 'neu');
  assert.deepEqual(stats(own, 2), { total: 300, learning: 0, known: 0, today: 0 });
  assert.equal(stats(own, 1).today, 4);
});

test('Satzauswahl: leicht anfangen, nicht sofort wiederholen, Fehler kommen zurück', () => {
  const own = openDb(':memory:');
  const first = nextSentence(own, 1, 'zh-de');
  assert.equal(first.tokens.filter((t) => t.id).length, 1);
  recordAttempt(own, 1, first, { direction: 'zh-de', answer: '', verdict: 'falsch', judgedBy: 'aufgedeckt' });
  for (let i = 0; i < 5; i += 1) {
    const s = nextSentence(own, 1, 'zh-de');
    assert.notEqual(s.id, first.id);
    recordAttempt(own, 1, s, { direction: 'zh-de', answer: 'x', verdict: 'richtig', judgedBy: 'ki' });
  }
  assert.equal(nextSentence(own, 1, 'zh-de').id, first.id);
});

test('KI-Sätze mit fremden Wörtern oder Dubletten werden verworfen', () => {
  const own = openDb(':memory:');
  const added = addAiSentences(own, 1, [
    { woerter: ['我', '喝', '牛奶', '。'], deutsch: 'Ich trinke Milch.' },
    { woerter: ['我', '喝', '啤酒', '。'], deutsch: 'Ich trinke Bier.' },
    { woerter: ['我', '喝', '茶', '。'], deutsch: 'Ich trinke Tee.' },
    { woerter: 'kaputt', deutsch: 'x' }, null,
  ]);
  assert.equal(added, 1);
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

const judgement = JSON.stringify({ urteil: 'fast', rueckmeldung: 'Es ist Tee.', korrektur: 'Ich trinke Tee.', falsche_woerter: ['茶', '水'] });

test('Ollama: Modelle laden, bewerten, Fehler melden', async () => {
  await post('settings', { provider: 'ollama', baseUrl: fakeUrl, model: 'testmodell' });
  reply = (req) => (req.url === '/api/tags' ? [200, { models: [{ name: 'testmodell' }] }] : [200, { message: { content: judgement } }]);
  assert.deepEqual((await post('models', { provider: 'ollama' })).data.models, ['testmodell']);
  const s = byHanzi(db, '我喝茶。');
  const { data } = await post('answer', { sentenceId: s.id, direction: 'zh-de', answer: 'Ich trinke Wasser' });
  assert.equal(data.verdict, 'fast');
  assert.deepEqual(data.wrongWords, ['茶']);
  assert.equal(requests.at(-1).url, '/api/chat');
  assert.equal(requests.at(-1).body.format.type, 'object');
  reply = () => [404, { error: 'model not found' }];
  const failed = await post('answer', { sentenceId: s.id, direction: 'zh-de', answer: 'Ich trinke Wasser' });
  assert.equal(failed.data.verdict, 'offen');
  assert.match(failed.data.error, /model not found/);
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

test('Fremde Webseiten kommen nicht an die App', async () => {
  assert.equal((await post('settings', { provider: 'ohne' }, { origin: 'https://boese.example' })).status, 403);
  assert.equal((await fetch(`${url}/../package.json`)).status, 404);
  assert.equal((await fetch(`${url}/api/word-status`, { method: 'POST', body: '{}' })).status, 415);
});
