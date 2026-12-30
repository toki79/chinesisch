import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SATZZEICHEN } from './text.js';

export const STUFEN = [1, 2]; // HSK-Stufen mit Wörtern und Sätzen in data/
const datei = (name) => fileURLToPath(new URL(`../data/${name}`, import.meta.url));

// Inhalte (words, sentences) nutzen alle gemeinsam.
// Alles Persönliche hängt an user_id, damit später mehrere Personen lernen können.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'ohne'
);
CREATE TABLE IF NOT EXISTS provider_settings (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  base_url TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, provider)
);
CREATE TABLE IF NOT EXISTS words (
  id INTEGER PRIMARY KEY,
  hanzi TEXT NOT NULL UNIQUE,
  pinyin TEXT NOT NULL,
  german TEXT NOT NULL,
  level INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sentences (
  id INTEGER PRIMARY KEY,
  tokens TEXT NOT NULL,                 -- JSON: Wörter und Satzzeichen
  hanzi TEXT NOT NULL,
  german TEXT NOT NULL,                 -- JSON: gültige deutsche Lösungen
  alternatives TEXT NOT NULL DEFAULT '[]', -- JSON: weitere chinesische Lösungen
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE -- NULL: für alle
);
CREATE UNIQUE INDEX IF NOT EXISTS sentences_unique ON sentences (hanzi, ifnull(user_id, 0));
CREATE TABLE IF NOT EXISTS user_words (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('lernen', 'bekannt')),
  correct INTEGER NOT NULL DEFAULT 0,
  wrong INTEGER NOT NULL DEFAULT 0,
  streak INTEGER NOT NULL DEFAULT 0,
  last_seen TEXT,
  PRIMARY KEY (user_id, word_id)
);
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sentence_id INTEGER NOT NULL REFERENCES sentences(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  answer TEXT NOT NULL,
  verdict TEXT NOT NULL,
  judged_by TEXT NOT NULL,
  feedback TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS attempts_user ON attempts (user_id, id);
`;

// Jede Stufe hebt eine vorhandene Datenbank auf den nächsten Stand. Nie ändern, nur ergänzen.
const MIGRATIONS = [
  // 1: Wiederholung in Abständen, neue Wörter pro Tag, korrigierbare Bewertungen
  `ALTER TABLE users ADD COLUMN new_per_day INTEGER NOT NULL DEFAULT 5;
   ALTER TABLE user_words ADD COLUMN box INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE user_words ADD COLUMN due_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z';
   ALTER TABLE user_words ADD COLUMN introduced_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z';
   ALTER TABLE attempts ADD COLUMN words_before TEXT;
   UPDATE user_words SET box = 3, due_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days') WHERE status = 'bekannt';`,
  // 2: Das Tempo richtet sich nach den Antworten statt nach einem festen Tagesziel
  'ALTER TABLE users DROP COLUMN new_per_day',
  // 3: Spracherkennung im Browser oder über einen eigenen Dienst
  "ALTER TABLE users ADD COLUMN speech TEXT NOT NULL DEFAULT 'browser'",
  // 4: Stimmlage der Person in Halbtönen über 100 Hz, als Bezug für die Töne
  'ALTER TABLE users ADD COLUMN pitch REAL',
  // 5: Eigener Lernstand je Fertigkeit (lesen, sagen). Der bisherige gilt für das Lesen und, wenn das
  // Wort schon einmal ins Chinesische übersetzt wurde, auch für das Sagen. Dazu jede Bewertung einzeln.
  `CREATE TABLE user_words_neu (
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
     skill TEXT NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('lernen', 'bekannt')),
     correct INTEGER NOT NULL DEFAULT 0,
     wrong INTEGER NOT NULL DEFAULT 0,
     last_seen TEXT,
     box INTEGER NOT NULL DEFAULT 0,
     due_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
     introduced_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
     PRIMARY KEY (user_id, word_id, skill)
   );
   INSERT INTO user_words_neu
     SELECT user_id, word_id, 'lesen', status, correct, wrong, last_seen, box, due_at, introduced_at FROM user_words;
   INSERT INTO user_words_neu
     SELECT user_id, word_id, 'sagen', status, correct, wrong, last_seen, box, due_at, introduced_at FROM user_words
     WHERE (user_id, word_id) IN (SELECT a.user_id, json_extract(w.value, '$.id')
       FROM attempts a, json_each(a.words_before) w WHERE a.direction = 'de-zh');
   DROP TABLE user_words;
   ALTER TABLE user_words_neu RENAME TO user_words;
   CREATE TABLE reviews (
     id INTEGER PRIMARY KEY,
     attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
     skill TEXT NOT NULL,
     grade TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX reviews_attempt ON reviews (attempt_id);
   CREATE INDEX reviews_word ON reviews (user_id, word_id, skill)`,
  // 6: Bewertungen einzelner Wortkarten gehören zu keinem Satz
  `CREATE TABLE reviews_neu (
     id INTEGER PRIMARY KEY,
     attempt_id INTEGER REFERENCES attempts(id) ON DELETE CASCADE, -- NULL: Wortkarte
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
     skill TEXT NOT NULL,
     grade TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   INSERT INTO reviews_neu SELECT * FROM reviews;
   DROP TABLE reviews;
   ALTER TABLE reviews_neu RENAME TO reviews;
   CREATE INDEX reviews_attempt ON reviews (attempt_id);
   CREATE INDEX reviews_word ON reviews (user_id, word_id, skill)`,
  // 7: Dreimal hintereinander gewusst gilt jetzt als bekannt, auch rückwirkend
  `UPDATE user_words SET status = 'bekannt', box = 3 WHERE box < 3 AND 3 = (SELECT count(*) FROM (
     SELECT grade FROM reviews r WHERE r.user_id = user_words.user_id AND r.word_id = user_words.word_id
       AND r.skill = user_words.skill ORDER BY id DESC LIMIT 3) WHERE grade = 'gut')`,
  // 8: Hören beim gemischten Üben abschaltbar, Antworten der Tonübung
  `ALTER TABLE users ADD COLUMN hear INTEGER NOT NULL DEFAULT 1;
   CREATE TABLE tone_answers (
     id INTEGER PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     syllable TEXT NOT NULL,
     tone INTEGER NOT NULL,
     answer INTEGER NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX tone_answers_user ON tone_answers (user_id, id)`,
  // 9: Verwechselte Wörter als Paare. Häufige Paare gleich für alle, die beide Wörter schon lesen.
  `CREATE TABLE pairs (
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     word_a INTEGER NOT NULL REFERENCES words(id),
     word_b INTEGER NOT NULL REFERENCES words(id),
     level INTEGER NOT NULL DEFAULT 0,
     due_at TEXT NOT NULL,
     after_review INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (user_id, word_a, word_b)
   );
   INSERT INTO pairs (user_id, word_a, word_b, due_at)
     SELECT x.user_id, min(a.id, b.id), max(a.id, b.id), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     FROM words a JOIN words b ON a.hanzi || b.hanzi IN ('买卖', '坐做', '在再', '他她')
     JOIN user_words x ON x.word_id = a.id AND x.skill = 'lesen'
     JOIN user_words y ON y.word_id = b.id AND y.skill = 'lesen' AND y.user_id = x.user_id`,
  // 10: HSK 2 zuschaltbar
  'ALTER TABLE users ADD COLUMN level INTEGER NOT NULL DEFAULT 1',
];

function migrate(db) {
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  for (let i = version; i < MIGRATIONS.length; i += 1) {
    transaction(db, () => db.exec(`${MIGRATIONS[i]}; PRAGMA user_version = ${i + 1}`));
  }
}

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  // Die Datei enthält Zugangsschlüssel, also nur für den eigenen Benutzer lesbar.
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  migrate(db);
  transaction(db, () => {
    db.exec("INSERT OR IGNORE INTO users (id, name) VALUES (1, 'Ich')");
    loadWords(db);
    loadSentences(db);
  });
  return db;
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function loadWords(db) {
  const insert = db.prepare(`INSERT INTO words (hanzi, pinyin, german, level) VALUES (?, ?, ?, ?)
    ON CONFLICT (hanzi) DO UPDATE SET pinyin = excluded.pinyin, german = excluded.german, level = excluded.level`);
  for (const level of STUFEN) {
    const lines = readFileSync(datei(`hsk${level}.tsv`), 'utf8').trim().split('\n').slice(1);
    for (const line of lines) insert.run(...line.split('\t'), level);
  }
}

export function parseSentences(text) {
  const split = (part) => (part ?? '').split(' / ').map((s) => s.trim()).filter(Boolean);
  return text.split('\n').filter((l) => l.trim() && !l.startsWith('#')).map((line) => {
    const [zh, de, alt] = line.split('|');
    const tokens = zh.trim().split(/\s+/);
    return {
      tokens,
      hanzi: tokens.join(''),
      german: split(de),
      alternatives: split(alt).map((s) => s.replace(/\s+/g, '')),
    };
  });
}

function loadSentences(db) {
  const find = db.prepare('SELECT id FROM sentences WHERE hanzi = ? AND user_id IS NULL');
  const insert = db.prepare('INSERT INTO sentences (tokens, german, alternatives, hanzi) VALUES (?, ?, ?, ?)');
  const update = db.prepare('UPDATE sentences SET tokens = ?, german = ?, alternatives = ? WHERE id = ?');
  for (const s of STUFEN.flatMap((level) => parseSentences(readFileSync(datei(`saetze-hsk${level}.txt`), 'utf8')))) {
    const values = [JSON.stringify(s.tokens), JSON.stringify(s.german), JSON.stringify(s.alternatives)];
    const row = find.get(s.hanzi);
    if (row) update.run(...values, row.id);
    else insert.run(...values, s.hanzi);
  }
}

export const isWord = (token) => !SATZZEICHEN.test(token);
