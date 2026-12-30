// Tonübung: eine echte Aufnahme hören und den Ton wählen. Computerstimmen sprechen einzelne Silben
// fast immer fallend, darum kommen hier und bei einzelnen Wörtern Aufnahmen zum Einsatz.
import { readdirSync, readFileSync } from 'node:fs';
import { listWords } from './lernen.js';

const ordner = (name) => new URL(`../data/aufnahmen/${name}/`, import.meta.url);
const dateien = (name) => new Map(readdirSync(ordner(name)).map((f) => [f.normalize('NFC').replace(/\.mp3$/, ''), new URL(encodeURIComponent(f), ordner(name))]));
const WOERTER = dateien('woerter');
const SILBEN = dateien('silben');
const LAUTE = [...new Set([...SILBEN.keys()].map((s) => s.slice(0, -1)))];
const ZEICHEN = ['', '\u0304', '\u0301', '\u030c', '\u0300'];
const RUECKBLICK = 60; // so viele letzte Antworten bestimmen, welche Töne öfter kommen

export const recordedWords = () => [...WOERTER.keys()];

export function recording({ word, syllable }) {
  const file = word ? WOERTER.get(word) : SILBEN.get(syllable);
  return file ? readFileSync(file) : null;
}

// ma, 3 wird zu mǎ. Das Zeichen steht auf a, e oder o, sonst auf dem letzten Vokal.
export function withTone(syllable, tone) {
  const main = syllable.search(/[aeo]/);
  const index = main >= 0 ? main : syllable.search(/[iuü](?![iuü])/);
  return (syllable.slice(0, index + 1) + ZEICHEN[tone] + syllable.slice(index + 1)).normalize('NFC');
}

const answers = (db, userId) => db.prepare('SELECT * FROM tone_answers WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, RUECKBLICK);

export function toneStats(db, userId) {
  const list = answers(db, userId);
  const recent = list.slice(0, 20);
  const pairs = new Map();
  for (const a of list.filter((x) => x.tone !== x.answer)) {
    const key = [a.tone, a.answer].sort().join(' ');
    pairs.set(key, (pairs.get(key) ?? 0) + 1);
  }
  const [pair, n] = [...pairs].sort((a, b) => b[1] - a[1])[0] ?? [];
  return { count: recent.length, right: recent.filter((a) => a.tone === a.answer).length, confused: n >= 2 ? pair.split(' ').map(Number) : null };
}

// Töne, die zuletzt oft falsch waren, kommen öfter.
export function nextTone(db, userId, random = Math.random) {
  const list = answers(db, userId);
  const weights = [1, 2, 3, 4].map((tone) => {
    const own = list.filter((a) => a.tone === tone);
    return 1 + (own.length ? (4 * own.filter((a) => a.answer !== tone).length) / own.length : 0);
  });
  let rest = random() * weights.reduce((a, b) => a + b, 0);
  let tone = 1;
  while (tone < 4 && rest >= weights[tone - 1]) {
    rest -= weights[tone - 1];
    tone += 1;
  }
  const choice = LAUTE.filter((s) => s !== list[0]?.syllable);
  const syllable = choice[Math.floor(random() * choice.length)];
  const words = listWords(db, userId);
  const options = [1, 2, 3, 4].map((t) => {
    const pinyin = withTone(syllable, t);
    const word = words.find((w) => w.hanzi.length === 1 && w.pinyin.normalize('NFC') === pinyin);
    return { tone: t, pinyin, word: word && { hanzi: word.hanzi, german: word.german } };
  });
  return { syllable, tone, options, stats: toneStats(db, userId) };
}

export function recordTone(db, userId, { syllable, tone, answer }) {
  if (!SILBEN.has(`${syllable}${tone}`) || ![1, 2, 3, 4].includes(answer)) return false;
  db.prepare('INSERT INTO tone_answers (user_id, syllable, tone, answer, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(userId, syllable, tone, answer, new Date().toISOString());
  return true;
}
