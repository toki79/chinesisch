import { isWord, transaction } from './db.js';
import { containsHanzi, normalizeChinese, normalizeGerman, normalizePinyin } from './text.js';

export const RICHTUNGEN = ['zh-de', 'de-zh'];
const BEKANNT_AB = 3; // so oft hintereinander richtig
const PAUSE = 5; // ein Satz kommt frühestens nach so vielen anderen wieder

export function sentenceWithWords(db, userId, id) {
  const row = db.prepare('SELECT * FROM sentences WHERE id = ? AND (user_id IS NULL OR user_id = ?)').get(id, userId);
  if (!row) return null;
  const find = db.prepare(`SELECT w.id, w.hanzi, w.pinyin, w.german, uw.status FROM words w
    LEFT JOIN user_words uw ON uw.word_id = w.id AND uw.user_id = ? WHERE w.hanzi = ?`);
  return {
    id: row.id,
    hanzi: row.hanzi,
    german: JSON.parse(row.german),
    alternatives: JSON.parse(row.alternatives),
    fromAi: row.user_id !== null,
    tokens: JSON.parse(row.tokens).map((text) => {
      const word = isWord(text) ? find.get(userId, text) : null;
      return word ? { ...word, status: word.status ?? 'neu' } : { hanzi: text };
    }),
  };
}

// Bevorzugt zuletzt falsche Sätze, dann neue Sätze mit möglichst wenigen unbekannten Wörtern.
export function nextSentence(db, userId, direction, random = Math.random) {
  const seen = new Set(db.prepare(`SELECT w.hanzi FROM user_words uw JOIN words w ON w.id = uw.word_id
    WHERE uw.user_id = ?`).all(userId).map((r) => r.hanzi));
  const history = new Map();
  const attempts = db.prepare(`SELECT sentence_id, direction, verdict FROM attempts
    WHERE user_id = ? ORDER BY id DESC`).all(userId);
  const recent = new Set(attempts.slice(0, PAUSE).map((a) => a.sentence_id));
  for (const a of attempts) {
    if (a.direction !== direction) continue;
    const h = history.get(a.sentence_id) ?? { last: a.verdict, count: 0 };
    h.count += 1;
    history.set(a.sentence_id, h);
  }
  let best = null;
  for (const s of db.prepare('SELECT id, tokens FROM sentences WHERE user_id IS NULL OR user_id = ?').all(userId)) {
    if (recent.has(s.id)) continue;
    const h = history.get(s.id);
    const unknown = new Set(JSON.parse(s.tokens).filter((t) => isWord(t) && !seen.has(t))).size;
    let score = unknown * 10 + random() * 5;
    if (h) score += h.last === 'richtig' ? 15 * h.count : -10;
    if (!best || score < best.score) best = { id: s.id, score };
  }
  return best && sentenceWithWords(db, userId, best.id);
}

// Vergleicht mit den hinterlegten Lösungen. null heißt: nicht eindeutig, KI oder Mensch entscheidet.
export function checkLocally(sentence, direction, answer) {
  if (direction === 'zh-de') {
    const given = normalizeGerman(answer);
    return sentence.german.some((g) => normalizeGerman(g) === given) ? { verdict: 'richtig', feedback: '' } : null;
  }
  const given = normalizeChinese(answer);
  if ([sentence.hanzi, ...sentence.alternatives].some((h) => normalizeChinese(h) === given)) {
    return { verdict: 'richtig', feedback: '' };
  }
  const pinyin = sentence.tokens.map((t) => t.pinyin ?? '').join('');
  if (!containsHanzi(answer) && normalizePinyin(pinyin) === normalizePinyin(answer)) {
    return { verdict: 'richtig', feedback: 'Pinyin stimmt. Die Töne wurden nicht geprüft.' };
  }
  return null;
}

export function recordAttempt(db, userId, sentence, { direction, answer, verdict, judgedBy, feedback = '', wrongWords = [] }) {
  const words = new Map(sentence.tokens.filter((t) => t.id).map((t) => [t.id, t]));
  const wrong = new Set(wrongWords);
  const upsert = db.prepare(`INSERT INTO user_words (user_id, word_id, status, correct, wrong, streak, last_seen)
    VALUES (:user, :word, 'lernen', :ok, :bad, :ok, CURRENT_TIMESTAMP)
    ON CONFLICT (user_id, word_id) DO UPDATE SET
      correct = correct + :ok, wrong = wrong + :bad,
      streak = CASE WHEN :bad THEN 0 ELSE streak + :ok END,
      status = CASE WHEN :bad THEN 'lernen' WHEN streak + :ok >= ${BEKANNT_AB} THEN 'bekannt' ELSE status END,
      last_seen = CURRENT_TIMESTAMP`);
  transaction(db, () => {
    db.prepare(`INSERT INTO attempts (user_id, sentence_id, direction, answer, verdict, judged_by, feedback)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(userId, sentence.id, direction, answer, verdict, judgedBy, feedback);
    for (const word of words.values()) {
      const bad = verdict !== 'richtig' && wrong.has(word.hanzi) ? 1 : 0;
      upsert.run({ user: userId, word: word.id, ok: verdict === 'richtig' ? 1 : 0, bad });
    }
  });
}

export function listWords(db, userId) {
  return db.prepare(`SELECT w.id, w.hanzi, w.pinyin, w.german, w.level, ifnull(uw.status, 'neu') AS status,
      ifnull(uw.correct, 0) AS correct, ifnull(uw.wrong, 0) AS wrong
    FROM words w LEFT JOIN user_words uw ON uw.word_id = w.id AND uw.user_id = ? ORDER BY w.id`).all(userId);
}

export function setWordStatus(db, userId, wordId, status) {
  if (!db.prepare('SELECT 1 FROM words WHERE id = ?').get(wordId)) return false;
  if (status === 'neu') {
    db.prepare('DELETE FROM user_words WHERE user_id = ? AND word_id = ?').run(userId, wordId);
  } else {
    db.prepare(`INSERT INTO user_words (user_id, word_id, status) VALUES (?, ?, ?)
      ON CONFLICT (user_id, word_id) DO UPDATE SET status = excluded.status, streak = 0`).run(userId, wordId, status);
  }
  return true;
}

export function stats(db, userId) {
  const count = (sql) => db.prepare(sql).get(userId).n;
  return {
    total: db.prepare('SELECT count(*) AS n FROM words').get().n,
    learning: count("SELECT count(*) AS n FROM user_words WHERE status = 'lernen' AND user_id = ?"),
    known: count("SELECT count(*) AS n FROM user_words WHERE status = 'bekannt' AND user_id = ?"),
    today: count("SELECT count(*) AS n FROM attempts WHERE date(created_at, 'localtime') = date('now', 'localtime') AND user_id = ?"),
  };
}

export function addAiSentences(db, userId, items) {
  const exists = db.prepare('SELECT 1 FROM words WHERE hanzi = ?');
  const duplicate = db.prepare('SELECT 1 FROM sentences WHERE hanzi = ? AND (user_id IS NULL OR user_id = ?)');
  const insert = db.prepare('INSERT INTO sentences (tokens, hanzi, german, user_id) VALUES (?, ?, ?, ?)');
  let added = 0;
  transaction(db, () => {
    for (const item of items) {
      if (!Array.isArray(item?.woerter) || typeof item.deutsch !== 'string' || !item.deutsch.trim()) continue;
      const tokens = item.woerter.map((t) => String(t).trim()).filter(Boolean);
      const words = tokens.filter(isWord);
      const hanzi = tokens.join('');
      // Modelle halten sich nicht immer an die Vorgabe: Sätze mit fremden Wörtern verwerfen.
      if (words.length < 2 || !words.every((w) => exists.get(w)) || duplicate.get(hanzi, userId)) continue;
      insert.run(JSON.stringify(tokens), hanzi, JSON.stringify([item.deutsch.trim()]), userId);
      added += 1;
    }
  });
  return added;
}
