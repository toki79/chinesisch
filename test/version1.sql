CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'ohne'
);
CREATE TABLE provider_settings (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  base_url TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, provider)
);
CREATE TABLE words (
  id INTEGER PRIMARY KEY,
  hanzi TEXT NOT NULL UNIQUE,
  pinyin TEXT NOT NULL,
  german TEXT NOT NULL,
  level INTEGER NOT NULL
);
CREATE TABLE sentences (
  id INTEGER PRIMARY KEY,
  tokens TEXT NOT NULL,                 -- JSON: Wörter und Satzzeichen
  hanzi TEXT NOT NULL,
  german TEXT NOT NULL,                 -- JSON: gültige deutsche Lösungen
  alternatives TEXT NOT NULL DEFAULT '[]', -- JSON: weitere chinesische Lösungen
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE -- NULL: für alle
);
CREATE UNIQUE INDEX sentences_unique ON sentences (hanzi, ifnull(user_id, 0));
CREATE TABLE user_words (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('lernen', 'bekannt')),
  correct INTEGER NOT NULL DEFAULT 0,
  wrong INTEGER NOT NULL DEFAULT 0,
  streak INTEGER NOT NULL DEFAULT 0,
  last_seen TEXT,
  PRIMARY KEY (user_id, word_id)
);
CREATE TABLE attempts (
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
CREATE INDEX attempts_user ON attempts (user_id, id);
INSERT INTO users (id, name) VALUES (1, 'Ich');
INSERT INTO words (id, hanzi, pinyin, german, level) VALUES (17, '茶', 'chá', 'Tee', 1), (77, '喝', 'hē', 'trinken', 1);
INSERT INTO user_words (user_id, word_id, status, correct, streak) VALUES (1, 17, 'bekannt', 3, 3), (1, 77, 'lernen', 1, 1);
