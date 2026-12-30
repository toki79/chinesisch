import { isWord, transaction } from './db.js';
import { lookalikes, nextPair } from './paare.js';
import { containsHanzi, normalizeChinese, normalizeGerman, normalizePinyin } from './text.js';

// Lesen, Sagen und Hören sind verschiedene Fertigkeiten, jedes Wort hat für jede einen eigenen Stand.
export const FERTIGKEITEN = { 'zh-de': 'lesen', 'de-zh': 'sagen', hoeren: 'hoeren' };
export const RICHTUNGEN = Object.keys(FERTIGKEITEN);
const PAUSE = 5; // ein Satz kommt möglichst erst nach so vielen anderen wieder ...
const PAUSE_ENDET = 60 * 60_000; // ... außer die letzte Übung ist über eine Stunde her
const ABSTAENDE = [0, 1, 3, 7, 16, 35, 90]; // Tage bis zur nächsten Wiederholung, je Stufe
const BEKANNT_AB = 3; // ab dieser Stufe gilt ein Wort als bekannt
const SERIE = 3; // so oft hintereinander gewusst, gilt ein Wort auch vor Ablauf der Abstände als bekannt
const KURZ = 10 * 60_000; // unsichere Wörter kommen nach zehn Minuten wieder
const KARTE_NACH = 3; // so viele Aufgaben nach dem Fehler kommt das Wort als Karte
const WENIG_UNSICHER = 3;
const MAX_UNSICHER = 10; // erst wenn weniger Wörter unsicher sind, kommen neue dazu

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
    LEFT JOIN user_words uw ON uw.word_id = w.id AND uw.user_id = ? AND uw.skill = 'lesen' WHERE w.hanzi = ?`);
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

// Bis zu welcher HSK-Stufe wird gelernt? Wörter darüber ruhen, ihr Stand bleibt erhalten.
export const levelOf = (db, userId) => db.prepare('SELECT level FROM users WHERE id = ?').get(userId)?.level ?? 1;

const hearsInMix = (db, userId) => db.prepare('SELECT hear FROM users WHERE id = ?').get(userId)?.hear !== 0;

// Welche Richtungen gehören zur gewählten Übung? Ohne Stimme (mute) fällt Hören beim Mischen weg.
const directionsFor = (db, userId, { direction = 'mix', mute = false }) => (direction !== 'mix' ? [direction]
  : RICHTUNGEN.filter((d) => d !== 'hoeren' || (!mute && hearsInMix(db, userId))));

// Die nächste Aufgabe: ein Satz, ein einzelnes Wort, das gerade gefehlt hat, oder beim Lesen ein
// Paar verwechselter Wörter. Zwei Karten
// hintereinander gibt es nur, wenn sonst nichts zu üben ist.
export function nextTask(db, userId, options = {}) {
  const directions = directionsFor(db, userId, options);
  const cards = pendingCards(db, userId).filter((c) => directions.includes(c.direction));
  const last = db.prepare('SELECT attempt_id FROM reviews WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId);
  const ripe = cards.find((c) => c.since >= KARTE_NACH);
  if (ripe && last.attempt_id !== null) return { card: ripe, sentence: null };
  const reads = directions.includes('zh-de');
  const pair = reads ? nextPair(db, userId, options) : null;
  if (pair) return { pair, card: null, sentence: null };
  const sentence = nextSentence(db, userId, { ...options, free: false });
  const card = sentence ? null : ripe ?? cards[0] ?? null;
  const left = reads && !sentence && !card ? nextPair(db, userId, { ...options, force: true }) : null;
  if (left) return { pair: left, card: null, sentence: null };
  return { card, sentence: sentence ?? (card || !options.free ? null : nextSentence(db, userId, options)) };
}

// Falsche oder neu nachgeschlagene Wörter, die seitdem weder im Satz noch als Karte gewusst wurden, die ältesten zuerst.
// since zählt die Aufgaben seitdem.
function pendingCards(db, userId) {
  const rows = db.prepare(`SELECT r.skill, w.id, w.hanzi, w.pinyin, w.german,
      (SELECT count(DISTINCT ifnull(x.attempt_id, -x.id)) FROM reviews x
        WHERE x.user_id = r.user_id AND x.id > r.id AND (x.attempt_id IS NULL OR x.attempt_id IS NOT r.attempt_id)) AS since
    FROM user_words uw
    JOIN reviews r ON r.id = (SELECT max(id) FROM reviews WHERE user_id = uw.user_id AND word_id = uw.word_id AND skill = uw.skill)
    JOIN words w ON w.id = uw.word_id
    WHERE uw.user_id = ? AND w.level <= ? AND (r.grade = 'fehler' OR r.grade = 'unsicher' AND uw.box = 0) ORDER BY r.id`)
    .all(userId, levelOf(db, userId));
  return rows.map(({ skill, ...word }) => ({ ...word, direction: RICHTUNGEN.find((d) => FERTIGKEITEN[d] === skill) }));
}

// Wie oft hintereinander wurde das Wort zuletzt gewusst, in Sätzen und auf Karten?
const STREAK = (uw) => `(SELECT count(*) FROM reviews r WHERE r.user_id = ${uw}.user_id AND r.word_id = ${uw}.word_id
  AND r.skill = ${uw}.skill AND r.id > ifnull((SELECT max(id) FROM reviews x WHERE x.user_id = r.user_id
  AND x.word_id = r.word_id AND x.skill = r.skill AND x.grade <> 'gut'), 0))`;

// Eine Karte frischt nur auf: Die Abstände bestimmen die Sätze. Für „dreimal hintereinander“ zählt sie mit.
export function recordCard(db, userId, wordId, direction, known, now = new Date()) {
  const skill = FERTIGKEITEN[direction];
  const old = db.prepare(`SELECT *, ${STREAK('uw')} AS streak FROM user_words uw WHERE user_id = ? AND word_id = ? AND skill = ?`)
    .get(userId, wordId, skill);
  if (!old) return false;
  return transaction(db, () => {
    db.prepare('INSERT INTO reviews (user_id, word_id, skill, grade, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(userId, wordId, skill, known ? 'gut' : 'fehler', now.toISOString());
    if (known) {
      const { box, due } = afterStreak({ box: old.box, due: old.due_at }, old.streak + 1, now);
      db.prepare('UPDATE user_words SET status = ?, box = ?, due_at = ? WHERE user_id = ? AND word_id = ? AND skill = ?')
        .run(statusFor(box), box, due, userId, wordId, skill);
    }
    return true;
  });
}

// Reihenfolge: fällige Wörter, dann neue. Sitzen zu viele Wörter noch nicht, kommen erst diese dran.
// Mit free geht es am Ende mit schon bekannten Sätzen weiter. Bei 'mix' wechseln sich die Richtungen ab.
// Ins Chinesische geht es dann erst mit Wörtern, die beim Lesen schon sitzen, zum Hören mit solchen,
// die beim Lesen schon einmal vorkamen.
export function nextSentence(db, userId, { direction = 'mix', mute = false, free = false, now = new Date(), random = Math.random } = {}) {
  const mix = direction === 'mix';
  const level = levelOf(db, userId);
  const levels = new Map(db.prepare('SELECT hanzi, level FROM words WHERE level <= ?').all(level).map((w) => [w.hanzi, w.level]));
  const states = Object.fromEntries(Object.values(FERTIGKEITEN).map((skill) => [skill, new Map()]));
  for (const row of db.prepare(`SELECT w.hanzi, uw.skill, uw.status, uw.due_at, uw.box FROM user_words uw
    JOIN words w ON w.id = uw.word_id WHERE uw.user_id = ? AND w.level <= ?`).all(userId, level)) states[row.skill].set(row.hanzi, row);
  const nowIso = now.toISOString();
  const since = db.prepare('SELECT sentence_id, direction FROM attempts WHERE user_id = ? AND created_at > ? ORDER BY id DESC')
    .all(userId, sqlTime(new Date(now.getTime() - PAUSE_ENDET)));
  const recent = new Set(since.slice(0, PAUSE).map((r) => r.sentence_id));
  const lastHour = new Set(since.map((r) => r.sentence_id));
  const counts = new Map(db.prepare('SELECT sentence_id, direction, count(*) AS n FROM attempts WHERE user_id = ? GROUP BY 1, 2')
    .all(userId).map((r) => [`${r.direction} ${r.sentence_id}`, r.n]));
  const sentences = db.prepare('SELECT id, tokens FROM sentences WHERE user_id IS NULL OR user_id = ?').all(userId)
    .map((s) => ({ id: s.id, words: [...new Set(JSON.parse(s.tokens).filter(isWord))] }))
    .filter((s) => s.words.every((w) => levels.has(w)));

  const pick = (list, score) => {
    let best = null;
    for (const s of list) {
      const value = score(s) + random() * 5;
      if (!best || value < best.value) best = { id: s.id, value };
    }
    return best;
  };
  // Lieber ein anderer Satz als der, in dem das Wort eben gefehlt hat
  const review = (s) => s.unknown * 50 - (s.due + s.shaky) * 10 + s.seen * 3 + (lastHour.has(s.id) ? 15 : 0);
  const familiar = (s) => s.seen * 3;

  const canStart = (dir, word) => {
    const read = states.lesen.get(word);
    return dir === 'de-zh' ? read?.status === 'bekannt' : !!read;
  };

  // Die Stufen einer Richtung, die dringendste zuerst
  const stepsFor = (dir) => {
    const mine = states[FERTIGKEITEN[dir]];
    const all = sentences.map(({ id, words }) => ({
      id,
      unknown: words.filter((w) => !mine.has(w)).length,
      due: words.filter((w) => mine.get(w)?.due_at <= nowIso).length,
      shaky: words.filter((w) => mine.get(w)?.box === 0).length,
      waiting: words.filter((w) => mine.get(w)?.box === 0 && mine.get(w).due_at > nowIso).length,
      seen: counts.get(`${dir} ${id}`) ?? 0,
      // Gerade gelesene Sätze wären nur nachgesprochen oder wiedererkannt.
      // Ähnliche Zeichen nicht zusammen einführen, das verwirrt eher.
      clash: words.some((w) => !mine.has(w) && lookalikes(w).some((o) => mine.get(o)?.box === 0 || (words.includes(o) && !mine.has(o)))),
      // Neue Wörter der höheren Stufe erst, wenn die darunter alle angefangen sind
      later: Math.max(0, ...words.filter((w) => !mine.has(w)).map((w) => levels.get(w) - 1)),
      ready: !mix || dir === 'zh-de' || (!lastHour.has(id) && words.every((w) => canStart(dir, w))),
    }));
    const rested = all.filter((s) => !recent.has(s.id));
    const shaky = [...mine.values()].filter((w) => w.box === 0).length;
    // Wer fast alles kann, bekommt zwei neue Wörter auf einmal, sonst eines.
    const target = shaky < WENIG_UNSICHER ? 2 : 1;
    // Eben erst Verfehltes soll ruhen: zuerst die Karte, dann ein anderer Satz.
    const introduce = (s) => Math.abs(s.unknown - target) * 10 + (s.waiting - s.due) * 5 + (s.clash ? 15 : 0) + s.later * 1000;
    const known = all.filter((s) => s.unknown === 0);
    return [
      () => pick(rested.filter((s) => s.due > 0 && s.unknown === 0), review),
      () => (shaky < MAX_UNSICHER ? pick(all.filter((s) => s.unknown > 0 && s.ready), introduce) : null),
      () => pick(rested.filter((s) => s.shaky > 0 && s.unknown === 0), review),
      // Übrig bleiben gerade geübte Sätze und von Hand hinzugefügte Wörter.
      () => pick(all.filter((s) => s.due > 0 || s.shaky > 0), review),
      () => (free ? pick(known.filter((s) => !recent.has(s.id)), familiar) : null),
      () => (free ? pick(known, familiar) : null),
    ];
  };
  // Dran ist, was am längsten nicht vorkam.
  const last = new Map(db.prepare('SELECT direction, max(id) AS id FROM attempts WHERE user_id = ? GROUP BY 1').all(userId).map((r) => [r.direction, r.id]));
  const order = directionsFor(db, userId, { direction, mute }).sort((a, b) => (last.get(a) ?? 0) - (last.get(b) ?? 0));
  const plans = order.map((dir) => ({ dir, steps: stepsFor(dir) }));
  for (let i = 0; i < plans[0].steps.length; i += 1) {
    for (const { dir, steps } of plans) {
      const found = steps[i]();
      if (found) return { ...sentenceWithWords(db, userId, found.id), direction: dir };
    }
  }
  return null;
}

// Vergleicht mit den hinterlegten Lösungen. null heißt: nicht eindeutig, KI oder Mensch entscheidet.
export function checkLocally(sentence, direction, answer) {
  if (direction !== 'de-zh') {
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

// Wie gut saß jedes einzelne Wort? helpWords sind Wörter, deren Pinyin oder Bedeutung nachgeschlagen wurde.
function gradeWord(word, known, { verdict, wrong, help }) {
  if (wrong.has(word.hanzi) && verdict !== 'richtig') return 'fehler';
  if (help.has(word.hanzi)) return verdict === 'falsch' ? 'fehler' : 'unsicher';
  if (verdict === 'richtig') return 'gut';
  // „Fast“ ohne falsches Wort: Der Fehler lag woanders, etwa in der Grammatik.
  if (verdict === 'fast') return 'gut';
  if (wrong.size > 0) return 'unsicher';
  // Ohne genaue Angabe: bei „falsch“ liegt es eher an den Wörtern, die noch nicht sitzen.
  return help.size === 0 && !known ? 'fehler' : 'unsicher';
}

// Zur Sicherheit fragt die App nach der Serie schon nach drei statt sieben Tagen wieder.
function afterStreak({ box, due }, streak, now) {
  if (box >= BEKANNT_AB || streak < SERIE) return { box, due };
  const check = dueAfter(BEKANNT_AB - 1, now);
  return { box: BEKANNT_AB, due: due > check ? due : check };
}

function schedule(old, grade, now) {
  const box = old?.box ?? 0;
  if (grade === 'fehler') return { box: Math.max(0, Math.min(box - 2, 1)), due: dueAfter(0, now) };
  // Auf Anhieb gewusst: Das Wort war schon bekannt und muss nicht erst gelernt werden.
  if (!old && grade === 'gut') return { box: BEKANNT_AB, due: dueAfter(BEKANNT_AB, now) };
  // Wer vor der Zeit übt, verliert nichts, rückt aber auch nicht vor. Unsichere Wörter dürfen jederzeit.
  if (old?.box > 0 && old.due_at > now.toISOString()) return { box, due: old.due_at };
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
  const skill = FERTIGKEITEN[direction];
  const find = db.prepare('SELECT * FROM user_words WHERE user_id = ? AND word_id = ? AND skill = ?');
  const streak = db.prepare(`SELECT ${STREAK('uw')} AS n FROM user_words uw WHERE user_id = ? AND word_id = ? AND skill = ?`);
  const save = db.prepare(`INSERT INTO user_words
      (user_id, word_id, skill, status, correct, wrong, box, due_at, introduced_at, last_seen)
    VALUES (:user, :word, :skill, :status, :ok, :bad, :box, :due, :now, :now)
    ON CONFLICT (user_id, word_id, skill) DO UPDATE SET status = :status, correct = correct + :ok, wrong = wrong + :bad,
      box = :box, due_at = :due, last_seen = :now`);
  const context = { verdict, wrong: new Set(wrongWords), help: new Set(helpWords) };
  const before = [];
  const grades = [];
  for (const word of words.values()) {
    const old = find.get(userId, word.id, skill);
    before.push({ id: word.id, old: old ?? null });
    const grade = gradeWord(word, old?.status === 'bekannt', context);
    grades.push([word.id, grade]);
    const row = (grade === 'gut' ? streak.get(userId, word.id, skill)?.n ?? 0 : -1) + 1;
    const { box, due } = afterStreak(schedule(old, grade, now), row, now);
    save.run({
      user: userId, word: word.id, skill, status: statusFor(box), box, due, now: now.toISOString(),
      ok: grade === 'gut' ? 1 : 0, bad: grade === 'fehler' ? 1 : 0,
    });
  }
  const { lastInsertRowid } = db.prepare(`INSERT INTO attempts
      (user_id, sentence_id, direction, answer, verdict, judged_by, feedback, words_before, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(userId, sentence.id, direction, answer, verdict, judgedBy, feedback, JSON.stringify(before), sqlTime(now));
  const log = db.prepare('INSERT INTO reviews (attempt_id, user_id, word_id, skill, grade, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  for (const [wordId, grade] of grades) log.run(lastInsertRowid, userId, wordId, skill, grade, now.toISOString());
  return Number(lastInsertRowid);
}

// Nimmt die letzte Bewertung zurück und trägt das eigene Urteil ein, falls die KI danebenlag.
export function overrideAttempt(db, userId, attemptId, verdict, now = new Date()) {
  const last = db.prepare('SELECT * FROM attempts WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId);
  if (!last || last.id !== attemptId) return null;
  // Bewertungen aus der Zeit vor den getrennten Lernständen lassen sich nicht zurücknehmen.
  if (!db.prepare('SELECT 1 FROM reviews WHERE attempt_id = ?').get(attemptId)) return null;
  return transaction(db, () => {
    const remove = db.prepare('DELETE FROM user_words WHERE user_id = ? AND word_id = ? AND skill = ?');
    for (const { id, old } of JSON.parse(last.words_before)) {
      remove.run(userId, id, FERTIGKEITEN[last.direction]);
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

// Wie oft muss man es noch hintereinander wissen, bis es als bekannt gilt? NULL, wenn es nicht gelernt wird.
const MISSING = (uw) => `CASE WHEN ${uw}.status = 'lernen' THEN max(1, ${SERIE} - ${STREAK(uw)}) END`;

export function listWords(db, userId) {
  return db.prepare(`SELECT w.id, w.hanzi, w.pinyin, w.german, w.level, ifnull(uw.status, 'neu') AS status, ifnull(sagen.status, 'neu') AS say,
      ifnull(hoeren.status, 'neu') AS hear, hoeren.due_at AS hearDue, ${MISSING('hoeren')} AS hearMissing,
      ifnull(uw.correct, 0) AS correct, ifnull(uw.wrong, 0) AS wrong, uw.due_at AS due, sagen.due_at AS sayDue,
      ${MISSING('uw')} AS missing, ${MISSING('sagen')} AS sayMissing
    FROM words w LEFT JOIN user_words uw ON uw.word_id = w.id AND uw.user_id = :user AND uw.skill = 'lesen'
    LEFT JOIN user_words sagen ON sagen.word_id = w.id AND sagen.user_id = :user AND sagen.skill = 'sagen'
    LEFT JOIN user_words hoeren ON hoeren.word_id = w.id AND hoeren.user_id = :user AND hoeren.skill = 'hoeren'
    WHERE w.level <= :level ORDER BY w.level, w.id`).all({ user: userId, level: levelOf(db, userId) });
}

export function setWordStatus(db, userId, wordId, status, { skill = 'lesen', now = new Date() } = {}) {
  if (!db.prepare('SELECT 1 FROM words WHERE id = ?').get(wordId)) return false;
  if (status === 'neu') {
    db.prepare('DELETE FROM user_words WHERE user_id = ? AND word_id = ? AND skill = ?').run(userId, wordId, skill);
  } else {
    // Von Hand eingetragene Wörter zählen nicht als heute neu gelernt.
    const box = status === 'bekannt' ? BEKANNT_AB : 0;
    db.prepare(`INSERT INTO user_words (user_id, word_id, skill, status, box, due_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (user_id, word_id, skill) DO UPDATE SET status = excluded.status, box = excluded.box, due_at = excluded.due_at`)
      .run(userId, wordId, skill, status, box, status === 'bekannt' ? dueAfter(box, now) : now.toISOString());
  }
  return true;
}

export function stats(db, userId, now = new Date()) {
  const count = (sql, ...args) => db.prepare(sql).get(userId, ...args).n;
  // Ist Hören beim Mischen aus, zählen seine Wiederholungen nicht als fällig.
  const active = hearsInMix(db, userId) ? '' : " AND skill <> 'hoeren'";
  const inLevel = ` AND word_id IN (SELECT id FROM words WHERE level <= ${Number(levelOf(db, userId))})`;
  const words = `SELECT count(*) AS n FROM user_words WHERE user_id = ?${inLevel}`;
  const read = `${words} AND skill = 'lesen'`;
  return {
    total: db.prepare('SELECT count(*) AS n FROM words WHERE level <= ?').get(levelOf(db, userId)).n,
    learning: count(`${read} AND status = 'lernen'`),
    known: count(`${read} AND status = 'bekannt'`),
    canSay: count(`${words} AND skill = 'sagen' AND status = 'bekannt'`),
    canHear: count(`${words} AND skill = 'hoeren' AND status = 'bekannt'`),
    due: count(`${words}${active} AND due_at <= ?`, now.toISOString()),
    nextDue: db.prepare(`SELECT min(due_at) AS at FROM user_words WHERE user_id = ?${inLevel}${active} AND due_at > ?`).get(userId, now.toISOString()).at,
    newToday: count(`${read} AND introduced_at >= ?`, startOfDay(now).toISOString()),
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
  const vocabulary = new Set(listWords(db, userId).map((w) => w.hanzi));
  const duplicate = db.prepare('SELECT 1 FROM sentences WHERE hanzi = ? AND (user_id IS NULL OR user_id = ?)');
  const insert = db.prepare('INSERT INTO sentences (tokens, hanzi, german, user_id) VALUES (?, ?, ?, ?)');
  let added = 0;
  transaction(db, () => {
    for (const item of items) {
      if (!item?.woerter || typeof item.deutsch !== 'string' || !item.deutsch.trim()) continue;
      // Kleine Modelle trennen Wörter oft anders als die Liste, etwa „不是“ statt „不“ und „是“.
      const isKnown = (w) => vocabulary.has(w);
      const tokens = [item.woerter].flat().flatMap((t) => {
        const text = String(t).replace(/\s+/g, '');
        return isKnown(text) ? [text] : splitWords(text, isKnown) ?? [text];
      });
      const words = tokens.filter(isWord);
      const hanzi = tokens.join('');
      // Modelle halten sich nicht immer an die Vorgabe: Sätze mit fremden Wörtern verwerfen.
      if (words.length < 2 || !words.every(isKnown) || duplicate.get(hanzi, userId)) continue;
      insert.run(JSON.stringify(tokens), hanzi, JSON.stringify([item.deutsch.trim()]), userId);
      added += 1;
    }
  });
  return added;
}
