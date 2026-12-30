// Verwechselte Zeichen: Paare, die immer wieder als Auswahl gegeneinander geübt werden.
import { readFileSync } from 'node:fs';
import { isWord } from './db.js';

const LISTE = readFileSync(new URL('../data/paare.tsv', import.meta.url), 'utf8').trim().split('\n').slice(1)
  .map((line) => line.split('\t')).map(([one, two, hint]) => ({ one, two, hint }));
const ABSTAND = 4; // so viele andere Aufgaben liegen zwischen zwei Paaraufgaben
const TAGE = [0, 0, 1, 3, 7, 16, 35, 90]; // Pause je Stufe, zuerst zweimal am selben Tag

const same = (p, x, y) => (p.one === x && p.two === y) || (p.one === y && p.two === x);
const hintFor = (x, y) => LISTE.find((p) => same(p, x, y))?.hint ?? '';
// Ähnliche Wörter zu einem Wort, ohne Rücksicht auf den eigenen Wortschatz
export const lookalikes = (hanzi) => LISTE.filter((p) => p.one === hanzi || p.two === hanzi).map((p) => (p.one === hanzi ? p.two : p.one));

const wordByHanzi = (db, hanzi) => db.prepare('SELECT id, hanzi, pinyin, german, level FROM words WHERE hanzi = ?').get(hanzi);
const LEVEL = (column) => `(SELECT level FROM words WHERE id = ${column})`;
const wordById = (db, id) => db.prepare('SELECT id, hanzi, pinyin, german, level FROM words WHERE id = ?').get(id);
const inLevel = (db, userId) => {
  const { level } = db.prepare('SELECT level FROM users WHERE id = ?').get(userId);
  return (w) => w.level <= level;
};
const sorted = (x, y) => [x, y].map(Number).sort((a, b) => a - b);
const lastReview = (db, userId) => db.prepare('SELECT ifnull(max(id), 0) AS id FROM reviews WHERE user_id = ?').get(userId).id;

function view(db, row) {
  const words = [wordById(db, row.word_a), wordById(db, row.word_b)];
  return { words, hint: hintFor(words[0].hanzi, words[1].hanzi), level: row.level, due: row.due_at };
}

// Womit könnte man dieses Wort verwechselt haben? Ähnliches aus der Liste, dann Gleichklingendes.
export function candidates(db, userId, hanzi) {
  const word = wordByHanzi(db, hanzi);
  if (!word) return null;
  const learns = inLevel(db, userId);
  const alike = lookalikes(hanzi).map((h) => wordByHanzi(db, h)).filter((w) => w && learns(w));
  const sound = db.prepare('SELECT id, hanzi, pinyin, german, level FROM words WHERE pinyin = ? AND id <> ? AND length(hanzi) = ?')
    .all(word.pinyin, word.id, hanzi.length).filter((w) => learns(w) && !alike.some((a) => a.id === w.id));
  return { self: word, words: [...alike, ...sound].slice(0, 5) };
}

export function listPairs(db, userId) {
  const own = db.prepare('SELECT * FROM pairs WHERE user_id = ? ORDER BY due_at').all(userId).map((row) => view(db, row));
  const suggestions = LISTE.filter((p) => !own.some(({ words }) => same(p, words[0].hanzi, words[1].hanzi)))
    .map((p) => ({ words: [wordByHanzi(db, p.one), wordByHanzi(db, p.two)], hint: p.hint })).filter((p) => p.words.every((w) => w && inLevel(db, userId)(w)));
  return { own, suggestions };
}

export function addPair(db, userId, x, y, now = new Date()) {
  const [a, b] = sorted(x, y);
  if (a === b || !wordById(db, a) || !wordById(db, b)) return null;
  db.prepare(`INSERT INTO pairs (user_id, word_a, word_b, level, due_at, after_review) VALUES (?, ?, ?, 0, ?, ?)
    ON CONFLICT DO UPDATE SET level = 0, due_at = excluded.due_at, after_review = excluded.after_review`)
    .run(userId, a, b, now.toISOString(), lastReview(db, userId));
  return view(db, db.prepare('SELECT * FROM pairs WHERE user_id = ? AND word_a = ? AND word_b = ?').get(userId, a, b));
}

export function removePair(db, userId, x, y) {
  return db.prepare('DELETE FROM pairs WHERE user_id = ? AND word_a = ? AND word_b = ?').run(userId, ...sorted(x, y)).changes > 0;
}

// Das fälligste Paar als Aufgabe. force: Es gibt sonst nichts zu üben, also ohne Abstand.
export function nextPair(db, userId, { now = new Date(), force = false, random = Math.random } = {}) {
  const row = db.prepare(`SELECT * FROM pairs WHERE user_id = ? AND due_at <= ? AND max(${LEVEL('word_a')}, ${LEVEL('word_b')}) <= (SELECT level FROM users WHERE id = user_id)
    ORDER BY level, due_at LIMIT 1`).get(userId, now.toISOString());
  if (!row) return null;
  const last = db.prepare('SELECT max(after_review) AS id FROM pairs WHERE user_id = ?').get(userId).id;
  const since = db.prepare('SELECT count(DISTINCT ifnull(attempt_id, -id)) AS n FROM reviews WHERE user_id = ? AND id > ?').get(userId, last).n;
  if (!force && since < ABSTAND) return null;
  const pair = view(db, row);
  const answer = pair.words[random() < 0.5 ? 0 : 1];
  // Zuerst das einzelne Wort, danach Lücken in echten Sätzen
  const cloze = row.level > 0 ? findCloze(db, userId, pair, answer, random) : null;
  return { ...pair, answer: answer.id, cloze };
}

function findCloze(db, userId, pair, answer, random) {
  const [other] = pair.words.filter((w) => w.id !== answer.id);
  const read = new Set(db.prepare(`SELECT w.hanzi FROM user_words uw JOIN words w ON w.id = uw.word_id
    WHERE uw.user_id = ? AND uw.skill = 'lesen'`).all(userId).map((w) => w.hanzi));
  const active = new Set(db.prepare('SELECT hanzi FROM words WHERE level <= (SELECT level FROM users WHERE id = ?)').all(userId).map((w) => w.hanzi));
  let best = null;
  for (const s of db.prepare('SELECT tokens, german FROM sentences WHERE user_id IS NULL OR user_id = ?').all(userId)) {
    const tokens = JSON.parse(s.tokens);
    if (!tokens.includes(answer.hanzi) || tokens.includes(other.hanzi) || !tokens.every((t) => !isWord(t) || active.has(t))) continue;
    const value = tokens.filter((t) => isWord(t) && !read.has(t)).length * 5 + random() * 4;
    if (!best || value < best.value) best = { value, tokens, german: JSON.parse(s.german)[0] };
  }
  const word = db.prepare('SELECT pinyin, german FROM words WHERE hanzi = ?');
  return best && {
    german: best.german,
    tokens: best.tokens.map((hanzi) => ({ hanzi, ...(isWord(hanzi) ? word.get(hanzi) : {}), gap: hanzi === answer.hanzi })),
  };
}

export function answerPair(db, userId, [x, y], right, now = new Date()) {
  const [a, b] = sorted(x, y);
  const row = db.prepare('SELECT * FROM pairs WHERE user_id = ? AND word_a = ? AND word_b = ?').get(userId, a, b);
  if (!row) return false;
  const level = right ? Math.min(row.level + 1, TAGE.length - 1) : Math.min(row.level, 1);
  const due = new Date(now);
  if (right && TAGE[level]) {
    due.setHours(0, 0, 0, 0);
    due.setDate(due.getDate() + TAGE[level]);
  }
  db.prepare('UPDATE pairs SET level = ?, due_at = ?, after_review = ? WHERE user_id = ? AND word_a = ? AND word_b = ?')
    .run(level, due.toISOString(), lastReview(db, userId), userId, a, b);
  return true;
}
