import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { isWord, openDb, parseSentences } from '../src/db.js';
import { addPair, answerPair, candidates, listPairs, removePair } from '../src/paare.js';
import { nextTone, recording, recordTone, toneStats, withTone } from '../src/toene.js';
import { parseJson } from '../src/ki.js';
import { addAiSentences, checkLocally, listWords, nextSentence, nextTask, overrideAttempt, recordAttempt, recordCard, sentenceWithWords, setWordStatus, stats } from '../src/lernen.js';
import { createRecognition, readWav } from '../src/erkennung.js';
import { pitchTrack } from '../src/ton.js';
import { createVoice, stretch, writeWav } from '../src/stimme.js';
import { annotate, compareSpeech, snapToWords, neutralSyllables, spokenTones } from '../src/sprechen.js';
import { normalizeChinese, normalizePinyin } from '../src/text.js';
import { createApp } from '../src/server.js';

const listen = (server) => new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${server.address().port}`)));
const byHanzi = (db, hanzi, user = 1) => sentenceWithWords(db, user, db.prepare('SELECT id FROM sentences WHERE hanzi = ?').get(hanzi).id);

let app, fake, url, fakeUrl, db;
const requests = [];
let reply;

before(async () => {
  db = openDb(':memory:');
  app = createApp(db, { status: () => ({ installed: true }), install() {}, warmUp() {}, transcribe: async () => heardNow }, {
    status: () => ({ installed: true }), install() {}, warmUp() {}, speak: async (text, slow) => Buffer.from(text + (slow ? ' langsam' : '')),
  }, { status: () => ({ installed: true }), installed: () => true, install() {}, hear: async () => heardTones });
  url = await listen(app);
  fake = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c.toString('latin1');
    const json = req.headers['content-type']?.startsWith('application/json');
    body = json ? JSON.parse(Buffer.from(body, 'latin1').toString()) : body;
    requests.push({ url: req.url, headers: req.headers, body });
    const [status, data] = reply(req, body);
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  });
  fakeUrl = await listen(fake);
});
after(() => { app.close(); fake.close(); });

const post = async (path, body, headers = {}) => {
  const r = await fetch(`${url}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
};

let heardNow = { text: '我鹤禅', chars: '我鹤禅', starts: [0.5, 0.8, 1.1], samples: new Float32Array(32000) };
let heardTones = [];

test('HSK 1 und 2: jedes Wort in mindestens drei Übungssätzen, kein Satz nutzt fremde Wörter', () => {
  checkContent(1, 300);
  checkContent(2, 497);
});

function checkContent(level, count) {
  const own = openDb(':memory:');
  own.exec(`UPDATE users SET level = ${level}`);
  const words = new Set(listWords(own, 1).map((w) => w.hanzi));
  assert.equal(words.size, count);
  const used = new Map();
  const seen = new Set();
  const files = Array.from({ length: level }, (_, i) => readFileSync(new URL(`../data/saetze-hsk${i + 1}.txt`, import.meta.url), 'utf8'));
  for (const s of files.flatMap(parseSentences)) {
    assert.ok(s.german.length > 0, s.hanzi);
    assert.ok(!seen.has(s.hanzi), `${s.hanzi} steht doppelt`);
    seen.add(s.hanzi);
    for (const t of new Set(s.tokens.filter(isWord))) {
      assert.ok(words.has(t), `${t} in ${s.hanzi}`);
      used.set(t, (used.get(t) ?? 0) + 1);
    }
  }
  assert.deepEqual([...words].filter((w) => !(used.get(w) >= 3)), []);
}

test('HSK 2 zuschalten: erst der Rest von HSK 1, beim Abschalten ruhen die Wörter', () => {
  const own = openDb(':memory:');
  const all = own.prepare('SELECT * FROM words').all();
  const isTwo = (s) => s.tokens.some((t) => all.find((w) => w.id === t.id)?.level === 2);
  for (const w of all.filter((x) => x.level === 1 && x.hanzi !== '狗')) setWordStatus(own, 1, w.id, 'bekannt', { now: T0 });
  const next = () => nextSentence(own, 1, { direction: 'zh-de', now: T0 });
  assert.equal(stats(own, 1, T0).total, 300);
  own.exec('UPDATE users SET level = 2');
  assert.equal(stats(own, 1, T0).total, 497);
  const first = next();
  assert.ok(first.hanzi.includes('狗') && !isTwo(first), first.hanzi);
  recordAttempt(own, 1, first, { direction: 'zh-de', answer: '', verdict: 'richtig', judgedBy: 'selbst', now: T0 });
  const second = next();
  assert.ok(isTwo(second), second.hanzi);
  recordAttempt(own, 1, second, { direction: 'zh-de', answer: '', verdict: 'falsch', judgedBy: 'selbst', now: T0 });
  const before = own.prepare('SELECT count(*) AS n FROM user_words').get().n;
  const later = new Date(T0.getTime() + 60 * 60_000);
  assert.ok(stats(own, 1, later).due > 0);
  own.exec('UPDATE users SET level = 1');
  assert.equal(stats(own, 1, later).due, 0);
  assert.equal(nextTask(own, 1, { direction: 'zh-de', now: later }).card, null);
  assert.equal(next(), null);
  assert.equal(own.prepare('SELECT count(*) AS n FROM user_words').get().n, before);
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
  attempt(T0, 'falsch', ['我', '喝', '茶']); // erst unbekannt, dann gelernt
  attempt(T0, 'richtig');
  assert.equal(word(own, '茶').due, day(1, 0).toISOString());
  attempt(new Date(T0.getTime() + 60_000), 'richtig'); // vor der Zeit: rückt nicht vor
  assert.equal(word(own, '茶').due, day(1, 0).toISOString());
  attempt(day(1), 'richtig');
  assert.equal(word(own, '茶').due, day(4, 0).toISOString());
  assert.equal(word(own, '茶').status, 'bekannt'); // dreimal hintereinander gewusst
  attempt(day(4), 'richtig');
  assert.equal(word(own, '茶').due, day(20, 0).toISOString());
  attempt(day(20), 'fast', ['茶']);
  assert.equal(word(own, '茶').status, 'lernen');
  assert.equal(word(own, '茶').due, new Date(day(20).getTime() + 600_000).toISOString());
  assert.equal(word(own, '喝').due, day(55, 0).toISOString());
  assert.equal(word(own, '茶', 2).status, 'neu');
  assert.equal(stats(own, 2).learning, 0);
});

test('Nachgeschlagene Wörter gelten nicht als gewusst', () => {
  const own = openDb(':memory:');
  recordAttempt(own, 1, byHanzi(own, '我喝茶。'), { direction: 'zh-de', answer: 'x', verdict: 'richtig', judgedBy: 'ki', helpWords: ['茶'], now: T0 });
  assert.equal(word(own, '茶').due, new Date(T0.getTime() + 600_000).toISOString());
  assert.equal(word(own, '喝').due, day(7, 0).toISOString()); // auf Anhieb gewusst
  assert.equal(word(own, '喝').status, 'bekannt');
});

// Spielt einen Tag durch. knows entscheidet je Satz, ob er gewusst wird.
const playDay = (own, now, knows, max = 400) => {
  const played = [];
  for (let s = nextSentence(own, 1, { direction: 'zh-de', now }); s && played.length < max; s = nextSentence(own, 1, { direction: 'zh-de', now })) {
    recordAttempt(own, 1, s, { direction: 'zh-de', answer: '', verdict: knows(s) ? 'richtig' : 'falsch', judgedBy: 'selbst', now });
    played.push(s);
  }
  return played;
};
const isNew = (s) => s.tokens.some((t) => t.id && t.status === 'neu');

test('Wer alles kann, bekommt ohne Limit immer weiter neue Wörter', () => {
  const own = openDb(':memory:');
  const first = playDay(own, T0, () => true);
  assert.ok(first.length < 200, `${first.length} Sätze`);
  assert.ok(first.every(isNew));
  assert.equal(stats(own, 1, T0).known, 300);
  assert.ok(nextSentence(own, 1, { direction: 'zh-de', now: T0, free: true }), 'weiterüben geht');
  assert.equal(nextSentence(own, 1, { direction: 'zh-de', now: day(6) }), null);
  assert.ok(!isNew(nextSentence(own, 1, { direction: 'zh-de', now: day(8) })));
});

test('Bei zu vielen unsicheren Wörtern kommen erst diese, danach wieder neue', () => {
  const own = openDb(':memory:');
  playDay(own, T0, () => false, 40);
  const learning = stats(own, 1, T0).learning;
  assert.ok(learning >= 10 && learning <= 13, `${learning} Wörter`);
  assert.ok(!isNew(nextSentence(own, 1, { direction: 'zh-de', now: T0 })));
  const played = playDay(own, T0, () => true, 60);
  assert.ok(played.some(isNew));
});

test('Morgens kommen fällige Wörter vor neuen', () => {
  const own = openDb(':memory:');
  playDay(own, T0, () => false, 6);
  playDay(own, T0, (s) => !isNew(s), 30);
  assert.ok(stats(own, 1, day(1)).due > 0);
  assert.ok(!isNew(nextSentence(own, 1, { direction: 'zh-de', now: day(1) })));
});

test('Dreimal hintereinander gewusst gilt als bekannt, auch am selben Tag und mit Karten', () => {
  const own = openDb(':memory:');
  const at = (min) => new Date(T0.getTime() + min * 60_000);
  const attempt = (min, verdict, more) => recordAttempt(own, 1, byHanzi(own, '我喝茶。'), { direction: 'zh-de', answer: '', verdict, judgedBy: 'ki', now: at(min), ...more });
  const state = () => [word(own, '茶').status, word(own, '茶').missing];
  attempt(0, 'falsch', { wrongWords: ['茶'] });
  assert.deepEqual(state(), ['lernen', 3]);
  attempt(20, 'richtig');
  attempt(40, 'fast'); // kleiner Fehler, aber kein Wort falsch
  assert.deepEqual(state(), ['lernen', 1]);
  attempt(60, 'richtig', { helpWords: ['茶'] }); // nachgeschlagen: von vorn
  assert.deepEqual(state(), ['lernen', 3]);
  attempt(80, 'richtig');
  recordCard(own, 1, word(own, '茶').id, 'zh-de', true, at(85));
  assert.deepEqual(state(), ['lernen', 1]);
  attempt(90, 'richtig');
  assert.deepEqual(state(), ['bekannt', null]);
  assert.equal(word(own, '茶').due, day(3, 0).toISOString());
});

test('Lesen und Sagen haben getrennte Lernstände', () => {
  const own = openDb(':memory:');
  const attempt = (direction, verdict, now) => recordAttempt(own, 1, byHanzi(own, '我喝茶。'), { direction, answer: '', verdict, judgedBy: 'selbst', now });
  attempt('zh-de', 'richtig', T0);
  assert.deepEqual([word(own, '茶').status, word(own, '茶').say], ['bekannt', 'neu']);
  const id = attempt('de-zh', 'falsch', T0);
  assert.deepEqual([word(own, '茶').status, word(own, '茶').say], ['bekannt', 'lernen']);
  assert.deepEqual([stats(own, 1, T0).known, stats(own, 1, T0).canSay, stats(own, 1, T0).newToday], [3, 0, 3]);
  assert.ok(overrideAttempt(own, 1, id, 'richtig', T0));
  assert.deepEqual([word(own, '茶').status, word(own, '茶').say], ['bekannt', 'bekannt']);
  const log = own.prepare('SELECT skill, grade, count(*) AS n FROM reviews GROUP BY 1, 2 ORDER BY 1').all().map((r) => ({ ...r }));
  assert.deepEqual(log, [{ skill: 'lesen', grade: 'gut', n: 3 }, { skill: 'sagen', grade: 'gut', n: 3 }]);
  setWordStatus(own, 1, word(own, '茶').id, 'neu', { skill: 'sagen' });
  assert.deepEqual([word(own, '茶').status, word(own, '茶').say], ['bekannt', 'neu']);
});

test('Gemischt: erst lesen, später sagen, dann im Wechsel', () => {
  const own = openDb(':memory:');
  const play = (now, count) => Array.from({ length: count }, () => {
    const s = nextSentence(own, 1, { now });
    if (s.direction === 'de-zh') assert.ok(s.tokens.every((t) => !t.id || t.status === 'bekannt'), s.hanzi);
    recordAttempt(own, 1, s, { direction: s.direction, answer: '', verdict: 'richtig', judgedBy: 'selbst', now });
    return s;
  });
  const first = play(T0, 20);
  const asked = new Set(first.filter((s) => s.direction === 'zh-de').map((s) => s.id));
  assert.ok(first.every((s) => s.direction === 'zh-de' || !asked.has(s.id)), 'gerade Gelesenes kommt nicht sofort zum Sagen');
  const later = play(new Date(T0.getTime() + 2 * 60 * 60_000), 10).map((s) => s.direction);
  assert.ok(later.every((d, i) => i < 3 || d === later[i - 3]), later.join());
  assert.equal(new Set(later).size, 3);

  // Ohne Stimme oder abgeschaltet bleibt es bei Lesen und Sagen, der eigene Knopf geht weiter.
  const now = new Date(T0.getTime() + 5 * 60 * 60_000);
  const mixed = (options) => Array.from({ length: 6 }, () => {
    const s = nextSentence(own, 1, { now, ...options });
    recordAttempt(own, 1, s, { direction: s.direction, answer: '', verdict: 'richtig', judgedBy: 'selbst', now });
    return s.direction;
  });
  assert.ok(!mixed({ mute: true }).includes('hoeren'));
  own.exec('UPDATE users SET hear = 0');
  assert.ok(!mixed({}).includes('hoeren'));
  assert.equal(nextSentence(own, 1, { now, direction: 'hoeren' }).direction, 'hoeren');
});

test('Verwechselte Paare: einzeln, dann im Lückensatz, mit wachsendem Abstand', () => {
  const own = openDb(':memory:');
  const [buy, sell] = [word(own, '买').id, word(own, '卖').id];
  assert.equal(addPair(own, 1, buy, buy), null);
  const pair = addPair(own, 1, sell, buy, T0);
  assert.match(pair.hint, /十/);
  const task = (now = T0) => nextTask(own, 1, { direction: 'zh-de', now }).pair;
  const work = (n, now = T0) => {
    for (let i = 0; i < n; i += 1) recordAttempt(own, 1, byHanzi(own, '你好！'), { direction: 'zh-de', answer: '', verdict: 'richtig', judgedBy: 'selbst', now });
  };
  assert.equal(task(), undefined, 'nicht sofort');
  work(4);
  assert.equal(nextTask(own, 1, { direction: 'de-zh', now: T0 }).pair, undefined);
  assert.equal(task().cloze, null);
  answerPair(own, 1, [buy, sell], true, T0);
  assert.equal(task(), undefined);
  work(4);
  const { cloze, answer } = task();
  const target = answer === buy ? '买' : '卖';
  assert.ok(cloze.tokens.some((t) => t.gap && t.hanzi === target));
  assert.ok(cloze.german && !cloze.tokens.some((t) => t.hanzi === (answer === buy ? '卖' : '买')));
  answerPair(own, 1, [buy, sell], true, T0);
  work(4);
  assert.equal(task(), undefined, 'erst morgen wieder');
  const tomorrow = new Date(T0.getTime() + 24 * 60 * 60_000);
  assert.ok(task(tomorrow));
  answerPair(own, 1, [buy, sell], false, tomorrow);
  work(4, tomorrow);
  assert.ok(task(tomorrow).cloze, 'nach einem Fehler gleich wieder');
  assert.equal(listPairs(own, 1).own.length, 1);
  assert.ok(removePair(own, 1, buy, sell));
  assert.ok(candidates(own, 1, '她').words.some((w) => w.hanzi === '他'));
  const twice = listPairs(own, 1).suggestions.map((p) => p.words.map((w) => w.hanzi).sort().join());
  assert.equal(new Set(twice).size, twice.length);
});

test('Hören zählt getrennt und geht auch mit Wörtern, die noch nie gelesen wurden', () => {
  const own = openDb(':memory:');
  const s = nextSentence(own, 1, { direction: 'hoeren', now: T0 });
  for (let i = 0; i < 3; i += 1) recordAttempt(own, 1, s, { direction: 'hoeren', answer: '', verdict: 'richtig', judgedBy: 'selbst', now: T0 });
  const w = listWords(own, 1).find((x) => x.hanzi === s.tokens.find((t) => t.id).hanzi);
  assert.deepEqual([w.status, w.say, w.hear], ['neu', 'neu', 'bekannt']);
  assert.ok(stats(own, 1, T0).canHear > 0);
  assert.equal(stats(own, 1, T0).known, 0);
});

test('Töne: Aufnahmen vollständig, verwechselte Töne kommen öfter', () => {
  const own = openDb(':memory:');
  assert.deepEqual(['ma', 'jiu', 'gui', 'xiao', 'yue', 'lü'].map((s) => withTone(s, 3)), ['mǎ', 'jiǔ', 'guǐ', 'xiǎo', 'yuě', 'lǚ']);
  const task = nextTone(own, 1);
  for (const { tone } of task.options) assert.ok(recording({ syllable: `${task.syllable}${tone}` }).length > 1000);
  assert.equal(recording({ word: '../LIZENZ' }), null);
  assert.equal(recordTone(own, 1, { syllable: 'xx', tone: 1, answer: 1 }), false);
  assert.equal(recordTone(own, 1, { syllable: 'ma', tone: 1, answer: 5 }), false);
  for (let i = 0; i < 4; i += 1) {
    recordTone(own, 1, { syllable: 'ma', tone: 2, answer: 3 });
    for (const tone of [1, 3, 4]) recordTone(own, 1, { syllable: 'ma', tone, answer: tone });
  }
  assert.deepEqual(toneStats(own, 1), { count: 16, right: 12, confused: [2, 3] });
  const tones = Array.from({ length: 100 }, (_, i) => nextTone(own, 1, () => i / 100).tone);
  assert.ok(tones.filter((t) => t === 2).length > 50);
});

test('Falsche Wörter kommen nach drei Aufgaben als Karte, danach in einem anderen Satz', () => {
  const own = openDb(':memory:');
  const first = byHanzi(own, '我喝茶。');
  const attempt = (s, verdict, wrongWords, now = T0) => recordAttempt(own, 1, s, { direction: 'zh-de', answer: '', verdict, wrongWords, judgedBy: 'selbst', now });
  const card = () => nextTask(own, 1, { direction: 'zh-de', now: T0 }).card;
  attempt(first, 'richtig');
  attempt(first, 'fast', ['茶']);
  assert.equal(word(own, '喝').status, 'bekannt');
  for (const h of ['你好！', '再见！', '对不起！']) {
    assert.equal(card(), null);
    attempt(byHanzi(own, h), 'richtig');
  }
  assert.deepEqual([card().hanzi, card().direction], ['茶', 'zh-de']);
  assert.equal(nextTask(own, 1, { direction: 'de-zh', now: T0 }).card, null);
  const before = word(own, '茶');
  assert.ok(recordCard(own, 1, before.id, 'zh-de', false, T0));
  assert.equal(card(), null, 'keine zwei Karten hintereinander');
  for (const h of ['你好！', '再见！', '对不起！']) attempt(byHanzi(own, h), 'richtig');
  assert.equal(card().hanzi, '茶');
  assert.ok(recordCard(own, 1, before.id, 'zh-de', true, T0));
  attempt(byHanzi(own, '你好！'), 'richtig');
  assert.equal(card(), null);
  assert.deepEqual({ ...word(own, '茶'), missing: 0 }, { ...before, missing: 0 }, 'eine Karte ändert den Lernstand nicht');
  assert.equal(recordCard(own, 1, before.id, 'de-zh', true), false);
  const later = new Date(T0.getTime() + 15 * 60_000);
  own.exec("UPDATE user_words SET due_at = '2099' WHERE box > 1");
  for (const w of listWords(own, 1)) if (w.status === 'neu') setWordStatus(own, 1, w.id, 'bekannt', { now: T0 });
  const again = nextTask(own, 1, { direction: 'zh-de', now: later }).sentence;
  assert.ok(again.hanzi.includes('茶') && again.id !== first.id, again.hanzi);
});

test('Bewertung ändern stellt den alten Lernstand her', () => {
  const own = openDb(':memory:');
  const s = byHanzi(own, '我喝茶。');
  recordAttempt(own, 1, s, { direction: 'zh-de', answer: 'x', verdict: 'falsch', judgedBy: 'ki', now: T0 });
  recordAttempt(own, 1, s, { direction: 'zh-de', answer: 'x', verdict: 'richtig', judgedBy: 'ki', now: T0 });
  const id = recordAttempt(own, 1, s, { direction: 'zh-de', answer: 'x', verdict: 'falsch', judgedBy: 'ki', wrongWords: ['茶'], now: day(1) });
  assert.equal(word(own, '茶').wrong, 2);
  assert.ok(overrideAttempt(own, 1, id, 'richtig', day(1)));
  assert.equal(word(own, '茶').wrong, 1);
  assert.equal(word(own, '茶').due, day(4, 0).toISOString());
  assert.equal(own.prepare('SELECT count(*) AS n FROM attempts').get().n, 3);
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
    assert.equal(word(own, '喝').say, 'neu');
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

test('Selbst markierte Wörter: nur diese gelten als falsch', async () => {
  const s = byHanzi(db, '书在桌子上。');
  const { data } = await post('answer', { sentenceId: s.id, direction: 'de-zh', answer: '', selfVerdict: 'falsch', wrongWords: ['桌子'] });
  assert.equal(data.verdict, 'fast');
  assert.deepEqual(['书', '桌子'].map((h) => word(db, h).say), ['bekannt', 'lernen']);
  assert.equal((await post('card', { wordId: word(db, '桌子').id, direction: 'de-zh', known: true })).status, 200);
  assert.equal((await post('card', { wordId: 99999, direction: 'de-zh', known: true })).status, 404);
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

test('Aussprache: Klang zählt, fehlende Silben werden markiert, Ziffern werden gelesen', () => {
  assert.equal(compareSpeech('她是我妈妈。', '他是我妈妈').complete, true);
  assert.equal(compareSpeech('现在八点半。', '现在8点半').complete, true);
  assert.equal(compareSpeech('我有两个儿子。', '我有2个儿子').complete, true);
  const part = compareSpeech('我想喝水。', '我喝水');
  assert.equal(part.complete, false);
  assert.deepEqual(part.syllables.map((x) => x.ok), [true, false, true, true]);
  assert.equal(compareSpeech('我喝水。', '').complete, false);
  assert.equal(compareSpeech('我喝水。', '我喝水吧').complete, false);
  assert.equal(compareSpeech('我喝水。', '我喝水呀').complete, true);
  assert.equal(compareSpeech('你呢？', '你').complete, false);
  assert.deepEqual(['10', '12', '20', '105', '2026', '0'].map(normalizeChinese), ['十', '十二', '二十', '一百零五', '二千零二十六', '零']);
});

test('KI-Text wird in bekannte Wörter zerlegt, Unbekanntes bekommt Pinyin', () => {
  const tokens = annotate('你好！你喜欢啤酒吗？', listWords(db, 1));
  assert.deepEqual(tokens.map((t) => t.hanzi), ['你好', '！', '你', '喜欢', '啤酒', '吗', '？']);
  assert.equal(tokens[4].id, undefined);
  assert.equal(tokens[4].pinyin, 'píjiǔ');
  assert.equal(tokens[1].pinyin, undefined);
  assert.deepEqual(annotate('', []), []);
});

test('Gespräch, Nachsprechen und Diktat', async () => {
  await post('settings', { provider: 'ollama', baseUrl: fakeUrl, model: 'm' });
  reply = () => [200, { message: { content: JSON.stringify({ antwort: '你好！你叫什么名字？', deutsch: 'Hallo! Wie heißt du?' }) } }];
  const { status, data } = await post('chat', { topic: 'kennenlernen', messages: [{ role: 'ich', text: '你好' }] });
  assert.equal(status, 200, data.error);
  assert.equal(data.tokens[0].german, 'hallo, guten Tag');
  assert.deepEqual(requests.at(-1).body.messages.slice(1), [{ role: 'user', content: '你好' }]);
  await post('chat', { topic: 'kennenlernen', messages: [{ role: 'ki', text: '你好！', german: 'Hallo!' }, { role: 'ich', text: '你好' }] });
  assert.deepEqual(requests.at(-1).body.messages.slice(1).map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal((await post('chat', { topic: 'constructor', messages: [] })).status, 400);
  assert.equal((await post('chat', { topic: 'familie', messages: [{ role: 'system', text: 'x' }] })).status, 400);
  const s = byHanzi(db, '她是我妈妈。');
  assert.equal((await post('compare', { sentenceId: s.id, spoken: '他是我妈妈' })).data.complete, true);
  const spoken = await post('answer', { sentenceId: s.id, direction: 'de-zh', answer: '他是我妈妈', spoken: true });
  assert.equal(spoken.data.judgedBy, 'vergleich');
  assert.equal(spoken.data.verdict, 'richtig');
});

test('Korrektur im Gespräch: nur bei echten Änderungen', async () => {
  const check = async (result) => {
    reply = () => [200, { message: { content: JSON.stringify(result) } }];
    return (await post('correct', { question: '你喜欢吃什么肉？', text: '是牛肉和猪肉' })).data;
  };
  assert.deepEqual(await check({ fehler: true, korrektur: '我喜欢吃牛肉和猪肉。', erklaerung: 'So.' }), { correction: '我喜欢吃牛肉和猪肉。', explanation: 'So.' });
  assert.equal((await check({ fehler: true, korrektur: '是牛肉和猪肉。', erklaerung: 'Punkt.' })).correction, '');
  assert.equal((await check({ fehler: true, korrektur: '我想吃面。', erklaerung: 'Ganz anderer Satz.' })).correction, '');
  assert.equal((await check({ fehler: false, korrektur: '牛肉', erklaerung: '' })).correction, '');
  assert.equal((await post('correct', { question: 'x', text: ' ' })).status, 400);
});

test('Erkannter Text rastet auf gleich klingende Wörter der Liste ein', () => {
  const words = listWords(db, 1);
  assert.equal(snapToWords('我鹤蝉', words), '我喝蝉');
  assert.equal(snapToWords('我和茶', words), '我和茶');
  assert.equal(snapToWords('那些人是谁', words), '那些人是谁'); // nicht 认识
  assert.equal(snapToWords('我喜欢啤酒', words), '我喜欢啤酒');
  assert.equal(snapToWords('现在8点', words), '现在八点');
  assert.equal(snapToWords('', words), '');
});

test('Eingebaute Erkennung: Auswahl, Formatprüfung, beschädigter Download', async () => {
  await post('speech-settings', { mode: 'eingebaut' });
  const r = await fetch(`${url}/api/transcribe`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: 'RIFF' });
  assert.deepEqual(await r.json(), { text: '我喝禅' });
  assert.throws(() => readWav(Buffer.from('RIFF')), /Format/);
  const dir = mkdtempSync(join(tmpdir(), 'modell-'));
  try {
    reply = () => [200, { kein: 'Modell' }];
    const broken = createRecognition(dir, { name: 'm', url: fakeUrl, sha256: 'x', bytes: 10, files: ['a'] });
    broken.install();
    await broken.done();
    assert.match(broken.status().error, /beschädigt/);
    assert.equal(broken.status().installed, false);
    await assert.rejects(broken.transcribe(Buffer.alloc(0)), /Lade zuerst/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('Eingebaute Stimme: Tondatei, Grenzen, fehlendes Modell', async () => {
  const spoken = await fetch(`${url}/api/speak?text=${encodeURIComponent('你好')}&slow=1`);
  assert.equal(spoken.headers.get('content-type'), 'audio/wav');
  assert.equal(await spoken.text(), '你好 langsam');
  assert.equal((await fetch(`${url}/api/speak?text=`)).status, 400);
  assert.equal((await fetch(`${url}/api/speak?text=${'a'.repeat(301)}`)).status, 400);
  const samples = readWav(writeWav(new Float32Array([0, 0.5, -1]), 16000));
  assert.equal(samples.length, 3);
  assert.ok(Math.abs(samples[1] - 0.5) < 0.001);
  // Gedehnt wird die Länge, nicht die Tonhöhe.
  const rate = 24000;
  const tone = Float32Array.from({ length: rate }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 200 * i) / rate));
  const slow = stretch(tone, rate, 0.5);
  assert.ok(Math.abs(slow.length / tone.length - 2) < 0.05);
  const crossings = slow.slice(rate / 2, rate * 1.5).filter((s, i, a) => i > 0 && a[i - 1] < 0 && s >= 0).length;
  assert.ok(Math.abs(crossings - 200) <= 2, `${crossings} Hz`);
  await assert.rejects(createVoice(join(tmpdir(), 'gibt-es-nicht')).speak('你好'), /Lade zuerst/);
});

// Obertonreicher Ton, dessen Höhe je Silbe von einer Frequenz zur anderen gleitet
function sing(...glides) {
  const samples = new Float32Array(16000 * (1 + glides.length * 0.4));
  const starts = glides.map((_, i) => 0.5 + i * 0.4);
  glides.forEach(([from, to], s) => {
    let phase = 0;
    for (let i = 0; i < 4800; i += 1) {
      phase += (2 * Math.PI * (from + ((to - from) * i) / 4800)) / 16000;
      const swell = Math.min(1, i / 300, (4800 - i) / 300);
      samples[Math.round(starts[s] * 16000) + i] = 0.2 * swell * [1, 2, 3, 4].reduce((sum, h) => sum + Math.sin(h * phase) / h, 0);
    }
  });
  return { samples, starts };
}

test('Tonhöhe: Verlauf wird genau gemessen', () => {
  const { samples } = sing([200, 200], [150, 250], [250, 130]);
  const { f0 } = pitchTrack(samples);
  const at = (t) => f0[Math.round(t * 100)];
  assert.ok(Math.abs(at(0.65) - 200) < 5, String(at(0.65)));
  assert.ok(Math.abs(at(0.95) - 160) < 25 && Math.abs(at(1.12) - 230) < 25, `${at(0.95)} ${at(1.12)}`);
  assert.equal(at(0.2), 0);
  assert.deepEqual(spokenTones('你好不是一个'), [2, 3, 2, 4, 2, 4]);
  assert.deepEqual(spokenTones('饺子', [false, true]), [3, 5]);
  assert.deepEqual(neutralSyllables([{ hanzi: '叫', pinyin: 'jiào' }, { hanzi: '名字', pinyin: 'míngzi' }, { hanzi: '？' }]), [false, false, true]);
});

test('Nachsprechen prüft die Töne und merkt sich die Stimmlage', async () => {
  await post('speech-settings', { mode: 'eingebaut' });
  const s = byHanzi(db, '他是我爸爸。'); // Töne 1 4 3 4 5
  const say = async (glides, tones) => {
    heardNow = { text: '他是我爸爸', chars: '他是我爸爸', ...sing(...glides) };
    heardTones = tones;
    const r = await fetch(`${url}/api/transcribe?sentence=${s.id}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: 'RIFF' });
    return (await r.json()).comparison;
  };
  const good = await say([[250, 250], [260, 160], [150, 140], [250, 150], [160, 150]], [1, 4, 3, 4, 5]);
  assert.equal(good.tones, 'geprueft');
  assert.equal(good.complete, true);
  assert.deepEqual(good.syllables.map((x) => x.tone?.verdict), ['gut', 'gut', 'gut', 'gut', undefined]);
  assert.ok(db.prepare('SELECT pitch FROM users').get().pitch > 5);
  const bad = await say([[250, 250], [160, 260], [150, 140], [250, 150], [160, 150]], [1, 2, 3, 4, 5]);
  assert.equal(bad.syllables[1].tone.verdict, 'falsch');
  assert.equal(bad.syllables[1].tone.heard, 2);
  assert.equal(bad.syllables[1].tone.expected, 4);
  // Einsprechen: auch ein eigener Satz bekommt seine Töne geprüft
  const own = byHanzi(db, '再见！');
  const free = await fetch(`${url}/api/transcribe?sentence=${own.id}&free=1`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: 'RIFF' });
  const freeResult = (await free.json()).comparison;
  assert.equal(freeResult.complete, true);
  assert.equal(freeResult.syllables[1].tone.verdict, 'falsch');
  const chat = await fetch(`${url}/api/transcribe?free=1`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: 'RIFF' });
  assert.equal((await chat.json()).comparison.syllables[1].tone.verdict, 'falsch');
  assert.equal((await fetch(`${url}/api/transcribe?sentence=99999`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: 'RIFF' })).status, 404);
});

test('Eigener Dienst für die Spracherkennung', async () => {
  const saved = await post('speech-settings', { mode: 'dienst', baseUrl: `${fakeUrl}/v1`, model: 'gemma4:e2b', apiKey: 'geheim-456' });
  assert.equal(saved.data.speech.mode, 'dienst');
  assert.ok(!JSON.stringify(saved.data).includes('geheim-456'));
  reply = () => [200, { text: ' 你好 ' }];
  const send = (type) => fetch(`${url}/api/transcribe`, { method: 'POST', headers: { 'content-type': type }, body: 'RIFF' });
  assert.deepEqual(await (await send('audio/wav')).json(), { text: '你好' });
  assert.equal(requests.at(-1).url, '/v1/audio/transcriptions');
  assert.match(requests.at(-1).body, /gemma4:e2b/);
  assert.equal((await send('text/plain')).status, 415);
  assert.equal((await post('speech-settings', { mode: 'diktat' })).data.speech.mode, 'diktat');
  assert.equal((await post('speech-settings', { mode: 'xyz' })).status, 400);
  assert.equal((await post('speech-settings', { mode: 'browser' })).data.speech.baseUrl, `${fakeUrl}/v1`);
});

test('Fremde Webseiten kommen nicht an die App', async () => {
  assert.equal((await post('settings', { provider: 'ohne' }, { origin: 'https://boese.example' })).status, 403);
  assert.equal((await fetch(`${url}/../package.json`)).status, 404);
  assert.equal((await fetch(`${url}/api/word-status`, { method: 'POST', body: '{}' })).status, 415);
});
