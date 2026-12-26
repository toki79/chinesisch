import { isWord, transaction } from './db.js';
import { containsHanzi, normalizeChinese, normalizeGerman, normalizePinyin } from './text.js';

export const RICHTUNGEN = ['zh-de', 'de-zh'];
const PAUSE = 5; // ein Satz kommt möglichst erst nach so vielen anderen wieder ...
const PAUSE_ENDET = 60 * 60_000; // ... außer die letzte Übung ist über eine Stunde her
const ABSTAENDE = [0, 1, 3, 7, 16, 35, 90]; // Tage bis zur nächsten Wiederholung, je Stufe
const BEKANNT_AB = 3; // ab dieser Stufe gilt ein Wort als bekannt
const KURZ = 10 * 60_000; // unsichere Wörter kommen nach zehn Minuten wieder
const MAX_UNSICHER = 10; // bei so vielen unsicheren Wörtern kommen keine neuen dazu

const startOfDay = (now, days = 0) => {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + days);
  return d;
};
// Ab einem Tag zählt der Kalendertag, damit abends Gelerntes schon am Morgen fällig ist.
const dueAfter = (box, now) => (box === 0 ? new Date(now.getTime() + KURZ) : startOfDay(now, ABSTAENDE[box])).toISOString();
const sqlTime = (date) => date.toISOString().slice(0, 19).replace('T', ' ');
const statusFor = (box) => (box >= BEKANNT_AB ? 'bekannt' : 'lernen');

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

function newWordBudget(db, userId, now) {
  const limit = db.prepare('SELECT new_per_day FROM users WHERE id = ?').get(userId).new_per_day;
  const introduced = db.prepare('SELECT count(*) AS n FROM user_words WHERE user_id = ? AND introduced_at >= ?')
    .get(userId, startOfDay(now).toISOString()).n;
  const shaky = db.prepare('SELECT count(*) AS n FROM user_words WHERE user_id = ? AND box = 0').get(userId).n;
  return { limit, introduced, left: shaky >= MAX_UNSICHER ? 0 : Math.max(0, limit - introduced) };
}

// Reihenfolge: fällige Wörter, dann neue Wörter bis zum Tagesziel, dann ist Schluss für heute.
// Mit free geht es danach mit schon bekannten Sätzen weiter.
export function nextSentence(db, userId, { free = false, now = new Date(), random = Math.random } = {}) {
  const mine = new Map(db.prepare(`SELECT w.hanzi, uw.due_at FROM user_words uw JOIN words w ON w.id = uw.word_id
    WHERE uw.user_id = ?`).all(userId).map((r) => [r.hanzi, r.due_at]));
  const nowIso = now.toISOString();
  const counts = new Map(db.prepare('SELECT sentence_id, count(*) AS n FROM attempts WHERE user_id = ? GROUP BY sentence_id')
    .all(userId).map((r) => [r.sentence_id, r.n]));
  const recent = new Set(db.prepare('SELECT sentence_id FROM attempts WHERE user_id = ? AND created_at > ? ORDER BY id DESC LIMIT ?')
    .all(userId, sqlTime(new Date(now.getTime() - PAUSE_ENDET)), PAUSE).map((r) => r.sentence_id));
  const all = db.prepare('SELECT id, tokens FROM sentences WHERE user_id IS NULL OR user_id = ?').all(userId).map((s) => {
    const words = [...new Set(JSON.parse(s.tokens).filter(isWord))];
    return {
      id: s.id,
      unknown: words.filter((w) => !mine.has(w)).length,
      due: words.filter((w) => mine.get(w) <= nowIso).length,
      seen: counts.get(s.id) ?? 0,
    };
  });
  const pick = (list, score) => {
    let best = null;
    for (const s of list) {
      const value = score(s) + random() * 5;
      if (!best || value < best.value) best = { id: s.id, value };
    }
    return best && sentenceWithWords(db, userId, best.id);
  };
  const review = (s) => s.unknown * 50 - s.due * 10 + s.seen * 3;
  const due = all.filter((s) => s.due > 0);
  const fresh = due.filter((s) => !recent.has(s.id));
  // Sätze ohne unbekannte Wörter zuerst, damit Wiederholen das Tagesziel nicht unterläuft.
  const found = pick(fresh.filter((s) => s.unknown === 0), review);
  if (found) return found;

  const { left, limit, introduced } = newWordBudget(db, userId, now);
  if (left > 0) {
    const withNew = all.filter((s) => s.unknown > 0);
    const fitting = withNew.filter((s) => s.unknown <= left);
    const score = (s) => s.unknown * 10 - s.due * 5;
    const next = pick(fitting, score) ?? (introduced === 0 && limit > 0 ? pick(withNew, score) : null);
    if (next) return next;
  }
  // Übrig bleiben fällige Wörter aus gerade geübten Sätzen und von Hand hinzugefügte Wörter.
  const rest = pick(due, review);
  if (rest || !free) return rest;
  const familiar = all.filter((s) => s.unknown === 0);
  return pick(familiar.filter((s) => !recent.has(s.id)), (s) => s.seen * 3) ?? pick(familiar, (s) => s.seen * 3);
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

// Wie gut saß jedes einzelne Wort? helpWords sind Wörter, deren Bedeutung nachgeschlagen wurde.
function gradeWord(word, { verdict, wrong, help }) {
  if (wrong.has(word.hanzi) && verdict !== 'richtig') return 'fehler';
  if (help.has(word.hanzi)) return verdict === 'falsch' ? 'fehler' : 'unsicher';
  if (verdict === 'richtig') return 'gut';
  if (wrong.size > 0) return verdict === 'fast' ? 'gut' : 'unsicher';
  // Ohne genaue Angabe: bei „falsch“ liegt es eher an den Wörtern, die noch nicht sitzen.
  return verdict === 'falsch' && help.size === 0 && word.status !== 'bekannt' ? 'fehler' : 'unsicher';
}

function schedule(old, grade, now) {
  const box = old?.box ?? 0;
  if (grade === 'fehler') return { box: Math.max(0, Math.min(box - 2, 1)), due: dueAfter(0, now) };
  // Wer vor der Zeit übt, verliert nichts, rückt aber auch nicht vor.
  if (old && old.due_at > now.toISOString()) return { box, due: old.due_at };
  if (grade === 'gut') {
    const next = Math.min(box + 1, ABSTAENDE.length - 1);
    return { box: next, due: dueAfter(next, now) };
  }
  return { box, due: dueAfter(Math.min(box, 1), now) };
}

export function recordAttempt(db, userId, sentence, input) {
  return transaction(db, () => writeAttempt(db, userId, sentence, input));
}

function writeAttempt(db, userId, sentence, {
  direction, answer, verdict, judgedBy, feedback = '', wrongWords = [], helpWords = [], now = new Date(),
}) {
  const words = new Map(sentence.tokens.filter((t) => t.id).map((t) => [t.id, t]));
  const find = db.prepare('SELECT * FROM user_words WHERE user_id = ? AND word_id = ?');
  const save = db.prepare(`INSERT INTO user_words
      (user_id, word_id, status, correct, wrong, box, due_at, introduced_at, last_seen)
    VALUES (:user, :word, :status, :ok, :bad, :box, :due, :now, :now)
    ON CONFLICT (user_id, word_id) DO UPDATE SET status = :status, correct = correct + :ok, wrong = wrong + :bad,
      box = :box, due_at = :due, last_seen = :now`);
  const context = { verdict, wrong: new Set(wrongWords), help: new Set(helpWords) };
  const before = [];
  for (const word of words.values()) {
    const old = find.get(userId, word.id);
    before.push({ id: word.id, old: old ?? null });
    const grade = gradeWord(word, context);
    const { box, due } = schedule(old, grade, now);
    save.run({
      user: userId, word: word.id, status: statusFor(box), box, due, now: now.toISOString(),
      ok: grade === 'gut' ? 1 : 0, bad: grade === 'fehler' ? 1 : 0,
    });
  }
  const { lastInsertRowid } = db.prepare(`INSERT INTO attempts
      (user_id, sentence_id, direction, answer, verdict, judged_by, feedback, words_before, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(userId, sentence.id, direction, answer, verdict, judgedBy, feedback, JSON.stringify(before), sqlTime(now));
  return Number(lastInsertRowid);
}

// Nimmt die letzte Bewertung zurück und trägt das eigene Urteil ein, falls die KI danebenlag.
export function overrideAttempt(db, userId, attemptId, verdict, now = new Date()) {
  const last = db.prepare('SELECT * FROM attempts WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId);
  if (!last || last.id !== attemptId || !last.words_before) return null;
  return transaction(db, () => {
    const remove = db.prepare('DELETE FROM user_words WHERE user_id = ? AND word_id = ?');
    for (const { id, old } of JSON.parse(last.words_before)) {
      remove.run(userId, id);
      if (!old) continue;
      const columns = Object.keys(old);
      db.prepare(`INSERT INTO user_words (${columns}) VALUES (${columns.map(() => '?')})`).run(...Object.values(old));
    }
    db.prepare('DELETE FROM attempts WHERE id = ?').run(last.id);
    const sentence = sentenceWithWords(db, userId, last.sentence_id);
    const id = writeAttempt(db, userId, sentence, {
      direction: last.direction, answer: last.answer, verdict, judgedBy: 'selbst', now,
    });
    return { id, sentenceId: sentence.id };
  });
}

export function listWords(db, userId) {
  return db.prepare(`SELECT w.id, w.hanzi, w.pinyin, w.german, w.level, ifnull(uw.status, 'neu') AS status,
      ifnull(uw.correct, 0) AS correct, ifnull(uw.wrong, 0) AS wrong, uw.due_at AS due
    FROM words w LEFT JOIN user_words uw ON uw.word_id = w.id AND uw.user_id = ? ORDER BY w.id`).all(userId);
}

export function setWordStatus(db, userId, wordId, status, now = new Date()) {
  if (!db.prepare('SELECT 1 FROM words WHERE id = ?').get(wordId)) return false;
  if (status === 'neu') {
    db.prepare('DELETE FROM user_words WHERE user_id = ? AND word_id = ?').run(userId, wordId);
  } else {
    // Von Hand eingetragene Wörter zählen nicht zum Tagesziel für neue Wörter.
    const box = status === 'bekannt' ? BEKANNT_AB : 0;
    db.prepare(`INSERT INTO user_words (user_id, word_id, status, box, due_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (user_id, word_id) DO UPDATE SET status = excluded.status, box = excluded.box, due_at = excluded.due_at`)
      .run(userId, wordId, status, box, status === 'bekannt' ? dueAfter(box, now) : now.toISOString());
  }
  return true;
}

export function setNewPerDay(db, userId, count) {
  db.prepare('UPDATE users SET new_per_day = ? WHERE id = ?').run(count, userId);
}

export function stats(db, userId, now = new Date()) {
  const count = (sql, ...args) => db.prepare(sql).get(userId, ...args).n;
  const words = 'SELECT count(*) AS n FROM user_words WHERE user_id = ?';
  const { limit, introduced } = newWordBudget(db, userId, now);
  return {
    total: db.prepare('SELECT count(*) AS n FROM words').get().n,
    learning: count(`${words} AND status = 'lernen'`),
    known: count(`${words} AND status = 'bekannt'`),
    due: count(`${words} AND due_at <= ?`, now.toISOString()),
    nextDue: db.prepare('SELECT min(due_at) AS at FROM user_words WHERE user_id = ? AND due_at > ?').get(userId, now.toISOString()).at,
    newToday: introduced,
    newPerDay: limit,
    today: count("SELECT count(*) AS n FROM attempts WHERE user_id = ? AND date(created_at, 'localtime') = date('now', 'localtime')"),
  };
}

// Teilt Text in bekannte Wörter, möglichst wenige und damit lange. null, wenn etwas übrig bleibt.
function splitWords(text, isKnown) {
  const best = Array(text.length + 1).fill(null);
  best[0] = [];
  for (let end = 1; end <= text.length; end += 1) {
    for (let start = 0; start < end; start += 1) {
      if (!best[start] || (best[end] && best[end].length <= best[start].length + 1)) continue;
      const part = text.slice(start, end);
      if (isKnown(part) || (end - start === 1 && !isWord(part))) best[end] = [...best[start], part];
    }
  }
  return best[text.length];
}

export function addAiSentences(db, userId, items) {
  const exists = db.prepare('SELECT 1 FROM words WHERE hanzi = ?');
  const duplicate = db.prepare('SELECT 1 FROM sentences WHERE hanzi = ? AND (user_id IS NULL OR user_id = ?)');
  const insert = db.prepare('INSERT INTO sentences (tokens, hanzi, german, user_id) VALUES (?, ?, ?, ?)');
  let added = 0;
  transaction(db, () => {
    for (const item of items) {
      if (!item?.woerter || typeof item.deutsch !== 'string' || !item.deutsch.trim()) continue;
      // Kleine Modelle trennen Wörter oft anders als die Liste, etwa „不是“ statt „不“ und „是“.
      const isKnown = (w) => !!exists.get(w);
      const tokens = [item.woerter].flat().flatMap((t) => {
        const text = String(t).replace(/\s+/g, '');
        return isKnown(text) ? [text] : splitWords(text, isKnown) ?? [text];
      });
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
