import { EINGEBAUT, canSpeak, currentVoice, mayAutoplay, setRecorded, quiet, installRecognition, localRecognition, micButton, onVoices, prepare, setBuiltin, speak, voices } from './sprache.js';
import { initChat, showChat } from './gespraech.js';
import { showToneTask } from './toene.js';
import { confusionPicker, pairList, showPairTask } from './paare.js';

const $ = (id) => document.getElementById(id);

// Baut Elemente nur aus Text, damit Antworten der KI nie als HTML gelesen werden.
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

async function api(path, body) {
  let response;
  try {
    response = await fetch(`/api/${path}`, body && {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch {
    throw new Error('Die App antwortet nicht. Läuft sie noch im Terminal?');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

const store = {
  get: (key, fallback) => localStorage.getItem(key) ?? fallback,
  set: (key, value) => localStorage.setItem(key, value),
};

let mode = store.get('mode', 'mix'); // gewählt: gemischt, eine feste Richtung oder die Tonübung
let direction = 'zh-de'; // Richtung des aktuellen Satzes
let current = null; // Satz
let card = null; // oder ein einzelnes Wort
let pair = null; // oder ein Paar verwechselter Wörter
let answered = false; // gewertet
let spoken = false; // Antwort kommt unverändert aus der Spracherkennung
let spokenTones = null; // dazu das Ergebnis der Tonprüfung
let solved = false; // Lösung ist zu sehen
let settings = null;
let free = false; // weiterüben, obwohl nichts fällig ist
const looked = new Set(); // nachgeschlagene Wörter im aktuellen Satz
const missed = new Set(); // nach dem Aufdecken als fehlend markiert
let onMissed = null; // aktualisiert die Knöpfe, solange man das eigene Urteil noch gibt

let lastStats = null;
function showStats(s) {
  lastStats = s;
  $('stats').textContent = `${s.due} fällig · heute ${s.newToday} neu · ${s.known} lesen, ${s.canSay} sagen, ${s.canHear} hören (von ${s.total})`;
}

// --- Üben ---

const zeit = new Intl.DateTimeFormat('de', { hour: '2-digit', minute: '2-digit' });
const tag = new Intl.DateTimeFormat('de', { day: 'numeric', month: 'long' });
function wann(iso) {
  const date = new Date(iso);
  if (date <= new Date()) return 'jetzt';
  return date.toDateString() === new Date().toDateString() ? `${zeit.format(date)} Uhr` : tag.format(date);
}

const TONNAMEN = { 1: 'hoch und gleich', 2: 'steigend', 3: 'tief', 4: 'fallend' };
// Verlauf der Töne in Halbtönen um die eigene Stimmlage
const TONKURVEN = { 1: [5, 5, 5], 2: [-1, 0, 4], 3: [-1, -5, -6, -4], 4: [6, 3, -4] };

function toneCurve({ expected, curve }) {
  const svg = (name, attributes) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    return node;
  };
  const line = (points, className) => svg('polyline', {
    class: className,
    points: points.map((y, i) => `${4 + (i * 40) / (points.length - 1)},${20 - Math.max(-9, Math.min(9, y)) * 1.8}`).join(' '),
  });
  const box = svg('svg', { viewBox: '0 0 48 40', class: 'curve', 'aria-hidden': 'true' });
  box.append(line(TONKURVEN[expected], 'target'), line(curve, 'own'));
  return box;
}

// Kurzfassung für das Gespräch, wo die Einzelheiten nur stören würden
function toneSummary({ syllables, tones }) {
  if (tones !== 'geprueft') return 'Töne nicht geprüft';
  const list = (verdict) => syllables.filter((s) => s.tone?.verdict === verdict).map((s) => s.hanzi).join('、');
  const parts = [list('falsch') && `falsch: ${list('falsch')}`, list('unsicher') && `nicht eindeutig: ${list('unsicher')}`].filter(Boolean);
  return `Töne ${parts.length ? parts.join(', ') : 'unauffällig'}`;
}

// Zeigt je Silbe, ob sie verstanden wurde und ob der Ton stimmt.
function spokenResult({ syllables, complete, tones }, spoken) {
  const wrong = syllables.filter((s) => s.tone?.verdict === 'falsch');
  const judged = syllables.filter((s) => s.tone);
  const row = el('span', { className: 'spoken' }, ...syllables.map((s) => {
    const state = !s.ok ? 'missed' : s.tone ? `tone-${s.tone.verdict}` : 'heard';
    return el('span', { className: `syllable ${state}` }, el('span', { className: 'py', textContent: s.pinyin }),
      el('span', { className: 'zh', lang: 'zh-CN', textContent: s.hanzi }), s.tone ? toneCurve(s.tone) : null);
  }));
  const lines = spoken === undefined ? [] : [complete ? 'Gut verstanden!' : `Nicht alles verstanden (gehört: ${spoken}).`];
  for (const { hanzi, tone } of wrong) {
    lines.push(`${hanzi} klang eher wie der ${tone.heard}. Ton (${TONNAMEN[tone.heard]}). Richtig ist der ${tone.expected}. Ton (${TONNAMEN[tone.expected]}).`);
  }
  const unsure = judged.filter((s) => s.tone.verdict === 'unsicher').map((s) => s.hanzi);
  if (unsure.length) lines.push(`Nicht eindeutig: ${unsure.join('、')}. Hör dir den Satz noch einmal an und vergleiche.`);
  if (tones === 'lage') lines.push('Für die Töne muss die App erst deine Stimmlage kennen. Sprich dafür einen ganzen Satz nach.');
  else if (tones === 'fehlt') lines.push('Für die Töne lade in den Einstellungen unter „Hören und Sprechen“ die Tonprüfung.');
  else if (tones === 'unklar') lines.push('Die Töne ließen sich diesmal nicht prüfen.');
  else if (tones !== 'geprueft') lines.push('Die Töne prüft nur die eingebaute Spracherkennung.');
  else if (judged.length && !wrong.length && !unsure.length) lines.push('Bei den Tönen ist nichts Falsches aufgefallen.');
  const legend = judged.length ? [el('span', { className: 'muted', textContent: 'Gestrichelt: so soll der Ton verlaufen. Durchgezogen: deine Stimme.' })] : [];
  return [row, ...lines.map((text) => el('span', { className: 'line', textContent: text })), ...legend];
}

// Knöpfe zum Anhören und, bei Übungssätzen, zum Nachsprechen
function speechBar(sentence) {
  prepare(sentence.hanzi);
  const note = el('p', { className: 'hint' });
  note.setAttribute('role', 'status');
  const bar = el('div', { className: 'actions speech' });
  const fail = (text) => note.replaceChildren(el('span', { className: 'error', textContent: text }));
  for (const [label, slow] of [['Anhören', false], ['Langsam', true]]) {
    const b = el('button', { type: 'button', textContent: label });
    b.addEventListener('click', () => speak(sentence.hanzi, { slow }).catch((error) => fail(error.message)));
    bar.append(b);
  }
  if (sentence.id) {
    const b = el('button', { type: 'button', textContent: 'Nachsprechen' });
    const compare = async (spoken, result) => {
      try {
        const comparison = result?.comparison ?? await api('compare', { sentenceId: sentence.id, spoken });
        note.replaceChildren(...spokenResult(comparison, spoken));
      } catch (error) {
        fail(error.message);
      }
    };
    if (settings.speech.mode === 'diktat') {
      const field = el('input', { hidden: true, lang: 'zh-CN', autocomplete: 'off', placeholder: 'Hier hinein diktieren', ariaLabel: 'Nachgesprochener Satz' });
      let timer;
      field.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (!field.value.trim()) return;
          compare(field.value);
          field.select(); // der nächste Versuch ersetzt diesen
        }, 400);
      });
      b.addEventListener('click', () => {
        quiet();
        field.hidden = false;
        field.focus();
        field.select();
      });
      bar.append(b);
      return el('div', {}, bar, field, note);
    }
    micButton(b, {
      mode: () => settings.speech.mode,
      query: () => `?sentence=${sentence.id}`,
      onStatus: (text) => note.replaceChildren(text),
      onError: fail,
      onText: compare,
    });
    bar.append(b);
  }
  return el('div', {}, bar, note);
}

// Mit veiled bleibt das Pinyin verdeckt: Das erste Tippen zeigt es, das zweite die Bedeutung.
function sentenceView(sentence, { veiled = false, onLook } = {}) {
  const hint = el('p', { className: 'hint', textContent: veiled
    ? 'Tippe auf ein Wort: erst erscheint das Pinyin, dann die Bedeutung. Das Wort kommt dann früher wieder.'
    : 'Tippe auf ein Wort, um seine Bedeutung zu sehen.' });
  const row = el('div', { className: `sentence${veiled ? ' veiled' : ''}`, lang: 'zh-CN' });
  for (const t of sentence.tokens) {
    if (!t.pinyin) {
      row.append(el('span', { textContent: t.hanzi }));
      continue;
    }
    const button = el('button', { type: 'button', className: `word ${t.status ?? ''}` },
      el('span', { className: 'py', textContent: t.pinyin }),
      el('span', { className: 'zh', textContent: t.hanzi }));
    button.addEventListener('click', () => {
      onLook?.(t.hanzi, button);
      if (row.classList.contains('veiled') && !button.classList.contains('open')) {
        button.classList.add('open');
        return;
      }
      row.querySelector('.active')?.classList.remove('active');
      button.classList.add('active');
      hint.textContent = `${t.hanzi} (${t.pinyin}): ${t.german ?? 'nicht in deinem Wortschatz'}`;
    });
    row.append(button);
  }
  return el('div', {}, row, hint, speechBar(sentence));
}

// Hören: Der Text bleibt bis zum Aufdecken verborgen.
function listenBar(text) {
  prepare(text);
  const note = el('p', { className: 'hint' });
  note.setAttribute('role', 'status');
  const play = (slow) => speak(text, { slow }).catch((error) => note.replaceChildren(el('span', { className: 'error', textContent: error.message })));
  const buttons = [['Anhören', false], ['Langsam', true]].map(([textContent, slow]) => {
    const b = el('button', { type: 'button', textContent });
    b.addEventListener('click', () => play(slow));
    return b;
  });
  if (mayAutoplay()) play(false);
  if (/[他她它]/.test(text)) note.textContent = '他, 她 und 它 klingen gleich: „er“, „sie“ und „es“ sind hier alle richtig.';
  return el('div', {}, el('div', { className: 'actions' }, ...buttons), note);
}

const FRAGEN = {
  'zh-de': ['Lesen', 'Was heißt das auf Deutsch?'], 'de-zh': ['Sagen', 'Wie heißt das auf Chinesisch?'], hoeren: ['Hören', 'Was heißt das auf Deutsch?'],
};
const kindLine = (dir, prefix = '') => el('p', { className: 'muted kind', textContent: `${prefix}${FRAGEN[dir].join(': ')}` });

// Vor dem Aufdecken gilt ein Tippen als Nachschlagen, danach markiert es, was gefehlt hat.
function tapWord(word, button) {
  if (!solved) {
    looked.add(word);
  } else if (onMissed) {
    if (!missed.delete(word)) missed.add(word);
    button.classList.toggle('gap', missed.has(word));
    onMissed();
  }
}

function renderCard() {
  const word = { hanzi: card.hanzi, tokens: [card] };
  const actions = el('div', { className: 'actions' });
  const show = el('button', { type: 'button', className: 'primary', textContent: 'Aufdecken' });
  actions.append(show);
  const box = $('task');
  const kind = kindLine(card.direction, 'Einzelnes Wort · ');
  const question = {
    'zh-de': () => el('div', { className: 'sentence', lang: 'zh-CN' }, el('span', { textContent: card.hanzi })),
    'de-zh': () => el('p', { className: 'german', textContent: card.german }),
    hoeren: () => listenBar(card.hanzi),
  }[card.direction]();
  box.replaceChildren(kind, question, actions);
  show.addEventListener('click', () => {
    const rate = (label, known) => {
      const b = el('button', { type: 'button', textContent: label });
      b.addEventListener('click', async () => {
        for (const other of actions.children) other.disabled = true;
        try {
          await api('card', { wordId: card.id, direction: card.direction, known });
          await next();
        } catch (error) {
          for (const other of actions.children) other.disabled = false;
          showError(error.message);
        }
      });
      return b;
    };
    actions.replaceChildren(rate('Gewusst', true), rate('Nicht gewusst', false));
    const confusion = card.direction === 'zh-de' ? confusionPicker({ el, api }) : null;
    confusion?.show([card.hanzi]);
    box.replaceChildren(kind, el('p', { className: 'german', textContent: card.german }), sentenceView(word), confusion?.node ?? '', actions);
    actions.firstChild.focus();
  });
}

function renderTask() {
  for (const b of document.querySelectorAll('[data-direction]')) {
    b.setAttribute('aria-pressed', String(b.dataset.direction === mode));
  }
  if (mode === 'toene') return;
  if (card) {
    renderCard();
  } else if (pair) {
    showPairTask({ box: $('task'), el, api, task: pair, next, showStats, showError });
  } else if (!current) {
    const more = el('button', { type: 'button', textContent: 'Trotzdem weiterüben' });
    more.addEventListener('click', () => { free = true; next(); });
    const s = lastStats;
    $('task').replaceChildren(
      el('p', { className: 'german', textContent: mode === 'mix' ? 'Für jetzt bist du fertig!' : 'Mit dieser Übung bist du für jetzt fertig!' }),
      el('p', { className: 'muted', textContent: s.nextDue ? `Die nächste Wiederholung kommt: ${wann(s.nextDue)}.` : 'Es ist nichts zu wiederholen.' }),
      s.known + s.learning > 0 ? more : '',
    );
  } else if (direction === 'zh-de') {
    $('task').replaceChildren(kindLine(direction),
      sentenceView(current, { veiled: !solved, onLook: tapWord }));
  } else if (direction === 'hoeren') {
    $('task').replaceChildren(kindLine(direction), solved ? sentenceView(current, { onLook: tapWord }) : listenBar(current.hanzi));
  } else {
    $('task').replaceChildren(kindLine(direction),
      el('p', { className: 'german', textContent: current.german[0] }));
  }
  $('dictate').hidden = direction !== 'de-zh' || settings.speech.mode === 'diktat';
  $('answer-form').hidden = !current;
  $('answer-label').textContent = direction !== 'de-zh' ? 'Deine deutsche Übersetzung' : 'Deine chinesische Übersetzung (Zeichen oder Pinyin)';
  $('answer').lang = direction !== 'de-zh' ? 'de' : 'zh-CN';
}

function showError(message) {
  $('result').className = 'card result';
  $('result').replaceChildren(el('p', { className: 'error', textContent: message }));
  $('result').hidden = false;
}

async function next() {
  quiet();
  spoken = false;
  spokenTones = null;
  if (mode === 'toene') {
    current = null;
    card = null;
    pair = null;
    $('answer-form').hidden = true;
    $('result').hidden = true;
    renderTask();
    await showToneTask({ box: $('task'), el, api, toneCurve, TONNAMEN, TONKURVEN }).catch((error) => showError(error.message));
    return;
  }
  try {
    const data = await api(`next?direction=${mode}${canSpeak() ? '' : '&mute=1'}${free ? '&free=1' : ''}`);
    current = data.sentence;
    card = data.card;
    pair = data.pair ?? null;
    direction = (current ?? card)?.direction ?? direction;
    showStats(data.stats);
  } catch (error) {
    showError(error.message);
    return;
  }
  answered = false;
  solved = false;
  looked.clear();
  missed.clear();
  onMissed = null;
  $('result').hidden = true;
  $('answer').value = '';
  $('answer').readOnly = false;
  $('answer-form').querySelector('.actions').hidden = false;
  renderTask();
  if (card) $('task').querySelector('.primary').focus();
  else if (!pair) $('answer').focus();
}

const URTEIL = { richtig: 'Richtig!', fast: 'Fast richtig', falsch: 'Noch nicht richtig', offen: 'Vergleiche selbst' };

function overrideButton(result) {
  const verdict = result.verdict === 'richtig' ? 'falsch' : 'richtig';
  const b = el('button', { type: 'button', textContent: verdict === 'richtig' ? 'Doch richtig' : 'Doch falsch' });
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      showStats((await api('override', { attemptId: result.attemptId, verdict })).stats);
      $('result').className = `card result ${verdict}`;
      $('result').querySelector('.verdict').textContent = `Von dir geändert: ${verdict}`;
      b.previousSibling.focus();
      b.remove();
    } catch (error) {
      showError(error.message);
    }
  });
  return b;
}

function showResult(result) {
  const self = result.verdict === 'offen';
  const labels = result.revealed ? ['Gewusst', 'Nicht gewusst'] : ['War richtig', 'War falsch'];
  const box = $('result');
  box.className = `card result ${result.verdict}`;
  const actions = el('div', { className: 'actions' });
  onMissed = null;
  const confusion = self && direction === 'zh-de' ? confusionPicker({ el, api }) : null;
  if (self) {
    const [good, bad] = [['richtig', labels[0]], ['falsch', labels[1]]].map(([verdict, label]) => {
      const b = el('button', { type: 'button', textContent: label });
      b.addEventListener('click', () => submit({ selfVerdict: verdict, wrongWords: [...missed] }));
      actions.append(b);
      return b;
    });
    onMissed = () => {
      good.hidden = missed.size > 0;
      bad.textContent = missed.size ? `Gefehlt: ${[...missed].join('、')}` : labels[1];
      confusion?.show([...missed]);
    };
  } else {
    const b = el('button', { type: 'button', className: 'primary', textContent: 'Weiter' });
    b.addEventListener('click', next);
    actions.append(b);
    if (result.judgedBy === 'ki') actions.append(overrideButton(result));
  }
  box.replaceChildren(...[
    el('p', { className: 'verdict', textContent: result.revealed ? 'Das ist die Lösung' : URTEIL[result.verdict] }),
    result.error ? el('p', { className: 'error', textContent: result.error }) : null,
    result.feedback ? el('p', { textContent: result.feedback }) : null,
    spokenTones ? el('div', { className: 'hint' }, 'Deine Aussprache:', ...spokenResult(spokenTones)) : null,
    result.correction ? el('p', { textContent: `Deine Antwort berichtigt: ${result.correction}` }) : null,
    direction === 'de-zh'
      ? sentenceView(result.sentence, { onLook: tapWord })
      : el('p', { textContent: `Musterlösung: ${result.solutions[0]}` }),
    result.solutions.length > 1
      ? el('p', { className: 'muted', textContent: `Auch richtig: ${result.solutions.slice(1, 4).join(' / ')}` }) : null,
    result.sentence.fromAi ? el('p', { className: 'muted', textContent: 'Diesen Satz hat die KI geschrieben.' }) : null,
    self ? el('p', { className: 'muted', textContent: 'Fehlten nur einzelne Wörter? Tippe sie im Satz an, dann übst du nur diese.' }) : null,
    confusion?.node,
    actions,
  ].filter(Boolean));
  box.hidden = false;
  actions.firstChild.focus();
}

async function submit(extra = {}) {
  if (!current || answered) return;
  const buttons = document.querySelectorAll('#ueben button');
  buttons.forEach((b) => { b.disabled = true; });
  $('check').textContent = 'Wird geprüft …';
  try {
    const result = await api('answer', { sentenceId: current.id, direction, answer: $('answer').value, helpWords: [...looked], spoken, ...extra });
    if (extra.selfVerdict) {
      // Die Lösung war schon zu sehen, also direkt weiter.
      await next();
      return;
    }
    solved = true;
    if (direction === 'hoeren') renderTask(); // jetzt mit Text
    const veiled = $('task').querySelector('.veiled');
    if (veiled) {
      veiled.classList.remove('veiled');
      veiled.nextSibling.textContent = 'Tippe auf ein Wort, um seine Bedeutung zu sehen.';
    }
    answered = result.verdict !== 'offen';
    $('answer').readOnly = true;
    $('answer-form').querySelector('.actions').hidden = true;
    $('answer-form').hidden = !!result.revealed;
    showStats(result.stats);
    showResult(result);
  } catch (error) {
    showError(error.message);
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
    $('check').textContent = 'Prüfen';
  }
}

$('answer-form').addEventListener('submit', (event) => {
  event.preventDefault();
  submit();
});
$('answer').addEventListener('input', (event) => {
  // Diktierprogramme fügen den ganzen Text auf einmal ein.
  spokenTones = null;
  spoken = event.inputType === 'insertFromPaste' || (event.inputType === 'insertText' && event.data?.length > 1);
});
micButton($('dictate'), {
  mode: () => settings.speech.mode,
  onStatus: (text) => { $('dictate-status').textContent = text; },
  onInterim: (text) => { $('answer').value = text; },
  query: () => `?sentence=${current.id}&free=1`,
  onText: (text, result) => {
    $('dictate-status').textContent = '';
    $('answer').value = text;
    spoken = true;
    spokenTones = result?.comparison ?? null;
    $('answer').focus();
  },
  onError: (text) => {
    $('dictate-status').textContent = '';
    showError(text);
  },
});
$('reveal').addEventListener('click', () => submit({ answer: '' }));
$('answer').addEventListener('keydown', (event) => {
  // Bei der chinesischen Eingabe bestätigt Enter zuerst die Zeichenauswahl.
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    if (!$('answer').readOnly) $('answer-form').requestSubmit();
  }
});
for (const b of document.querySelectorAll('[data-direction]')) {
  b.addEventListener('click', () => {
    if (b.dataset.direction === mode) return;
    mode = b.dataset.direction;
    store.set('mode', mode);
    free = false;
    next();
  });
}

// --- Wortschatz ---

let words = [];
const plain = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function renderWords() {
  const query = plain($('search').value.trim());
  const [skill, status] = $('filter').value.split(' ');
  const found = words.filter((w) => (!status || String(w[skill]) === status)
    && (!query || [w.hanzi, w.pinyin, w.german].some((s) => plain(s).includes(query))));
  $('word-count').textContent = found.length === 1 ? '1 Wort' : `${found.length} Wörter`;
  $('words').replaceChildren(...found.map((w) => {
    const stand = (label, skill, value, due) => {
      const select = el('select', { ariaLabel: `${label}: Stand von ${w.hanzi}`, title: due ? `Wiederholung: ${wann(due)}` : '' },
        ...[['neu', 'neu'], ['lernen', 'lerne ich'], ['bekannt', 'bekannt']].map(([v, text]) => el('option', { value: v, textContent: `${label}: ${text}` })));
      select.value = value;
      select.addEventListener('change', async () => {
        try {
          showStats((await api('word-status', { id: w.id, skill, status: select.value })).stats);
          words = (await api('words')).words;
          renderWords();
        } catch (error) {
          select.value = value;
          $('word-count').textContent = error.message;
        }
      });
      return select;
    };
    const hear = el('button', { type: 'button', className: 'zh', lang: 'zh-CN', title: 'Anhören', textContent: w.hanzi });
    hear.addEventListener('click', () => speak(w.hanzi).catch((error) => { $('word-count').textContent = error.message; }));
    return el('li', { title: `Lesen: ${w.correct}-mal richtig, ${w.wrong}-mal falsch` },
      hear,
      el('span', { className: 'py', textContent: w.pinyin }),
      el('span', { className: 'de' }, w.german, el('span', { className: 'level', textContent: `HSK ${w.level}` }), ...[['Lesen', w.missing], ['Sagen', w.sayMissing], ['Hören', w.hearMissing]].filter(([, n]) => n)
        .map(([label, n]) => el('span', { className: 'line muted', textContent: `${label}: noch ${n}-mal richtig` }))),
      el('span', { className: 'stand' }, stand('Lesen', 'lesen', w.status, w.due), stand('Sagen', 'sagen', w.say, w.sayDue), stand('Hören', 'hoeren', w.hear, w.hearDue)));
  }));
}
$('search').addEventListener('input', renderWords);
$('filter').addEventListener('change', renderWords);

// --- Einstellungen ---

const chosen = () => settings.providers.find((p) => p.id === $('provider').value);

function renderProvider() {
  const p = chosen();
  const none = p.id === 'ohne';
  $('url-row').hidden = !p.hasUrl;
  $('key-row').hidden = !p.needsKey;
  $('remove-key-row').hidden = !p.hasKey;
  $('model-row').hidden = none;
  $('load-models').hidden = none;
  $('invent-box').hidden = settings.active === 'ohne';
  $('base-url').value = p.baseUrl;
  $('model').value = p.model;
  $('api-key').value = '';
  $('api-key').placeholder = p.hasKey ? 'Gespeichert, leer lassen zum Behalten' : '';
  $('remove-key').checked = false;
  $('models').replaceChildren();
}

function renderSettings() {
  $('provider').replaceChildren(...settings.providers.map((p) => el('option', { value: p.id, textContent: p.label })));
  $('provider').value = settings.active;
  renderProvider();
}

function message(id, text, isError = false) {
  $(id).textContent = text;
  $(id).className = isError ? 'error' : '';
}

async function save() {
  settings = await api('settings', {
    provider: $('provider').value, baseUrl: $('base-url').value, model: $('model').value,
    apiKey: $('api-key').value, removeKey: $('remove-key').checked,
  });
  renderSettings();
}

$('provider').addEventListener('change', () => { message('settings-message', ''); renderProvider(); });
$('settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await save();
    message('settings-message', 'Gespeichert.');
  } catch (error) {
    message('settings-message', error.message, true);
  }
});
$('load-models').addEventListener('click', async () => {
  $('load-models').disabled = true;
  message('settings-message', 'Modelle werden geladen …');
  try {
    await save();
    const { models } = await api('models', { provider: $('provider').value });
    $('models').replaceChildren(...models.map((value) => el('option', { value })));
    message('settings-message', models.length
      ? `Verbindung steht. ${models.length === 1 ? 'Ein Modell' : `${models.length} Modelle`} gefunden. Wähle es im Feld „Modell“ und speichere.`
      : 'Verbindung steht, aber es ist kein Modell installiert.');
  } catch (error) {
    message('settings-message', error.message, true);
  } finally {
    $('load-models').disabled = false;
  }
});
function renderSpeech() {
  const s = settings.speech;
  $('speech-mode').value = s.mode;
  $('speech-url').value = s.baseUrl;
  $('speech-model').value = s.model;
  $('speech-key').value = '';
  $('speech-key').placeholder = s.hasKey ? 'Gespeichert, leer lassen zum Behalten' : '';
  renderSpeechMode();
}

async function renderSpeechMode() {
  const mode = $('speech-mode').value;
  $('speech-service').hidden = mode !== 'dienst';
  $('speech-dictation').hidden = mode !== 'diktat';
  $('speech-browser').hidden = mode !== 'browser';
  $('speech-builtin').hidden = mode !== 'eingebaut';
  if (mode === 'eingebaut') await Promise.all([renderBuiltin(), renderTones()]);
  if (mode !== 'browser') return;
  const local = await localRecognition();
  $('speech-where').textContent = local === 'available'
    ? 'Deine Aufnahmen werden auf diesem Rechner erkannt.'
    : 'Der Browser schickt deine Aufnahmen je nach Hersteller zur Erkennung ins Internet, Chrome zum Beispiel an Google.';
  $('speech-install').hidden = local !== 'downloadable';
}

// Zeigt, ob ein eingebautes Modell geladen ist, und verdrahtet seinen Knopf zum Laden.
function modelBox({ path, id, name, onStatus = () => {} }) {
  const button = $(`${id}-install`);
  const show = (text, isError) => message(`${id}-status`, text, isError);
  const render = async (body) => {
    try {
      const s = await api(path, body);
      button.hidden = s.installed || s.loading;
      if (s.loading) show(`${name} wird geladen: ${Math.round(s.progress * 100)} %`);
      else if (s.error) show(s.error, true);
      else show(s.installed ? `${name} ist bereit.` : `${name} fehlt noch.`);
      onStatus(s);
      if (s.loading) setTimeout(render, 700);
    } catch (error) {
      show(error.message, true);
    }
  };
  button.addEventListener('click', () => {
    button.hidden = true;
    render({});
  });
  return () => render();
}
const renderBuiltin = modelBox({ path: 'recognition', id: 'builtin', name: 'Das Sprachmodell' });
const renderTones = modelBox({ path: 'tones', id: 'tones', name: 'Die Tonprüfung für „Nachsprechen“' });

let builtinVoice = false;
let voiceLoading = false;
function renderVoices() {
  const list = voices().map((v) => el('option', { value: v.voiceURI, textContent: v.name }));
  if (builtinVoice) list.unshift(el('option', { value: EINGEBAUT, textContent: 'Eingebaut (empfohlen)' }));
  $('voice').replaceChildren(...list);
  $('voice').disabled = list.length === 0;
  $('voice').value = currentVoice();
}
const renderVoiceBox = modelBox({
  path: 'voice',
  id: 'voice',
  name: 'Die eingebaute Stimme',
  onStatus: ({ installed, loading }) => {
    // Wer die Stimme gerade geladen hat, will sie auch hören.
    if (installed && voiceLoading) store.set('voice', EINGEBAUT);
    voiceLoading = loading;
    builtinVoice = installed;
    setBuiltin(installed);
    renderVoices();
  },
});
onVoices(renderVoices);
renderVoiceBox();
$('speech-mode').addEventListener('change', renderSpeechMode);
$('speech-install').addEventListener('click', async () => {
  $('speech-install').disabled = true;
  message('speech-message', 'Das Sprachpaket wird geladen …');
  const ok = await installRecognition().catch(() => false);
  message('speech-message', ok ? 'Installiert.' : 'Das Sprachpaket ließ sich nicht laden.', !ok);
  $('speech-install').disabled = false;
  renderSpeechMode();
});
$('voice').addEventListener('change', () => {
  store.set('voice', $('voice').value);
  speak('你好！').catch((error) => message('voice-status', error.message, true));
});
$('speech-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    settings = await api('speech-settings', {
      mode: $('speech-mode').value, baseUrl: $('speech-url').value, model: $('speech-model').value, apiKey: $('speech-key').value,
    });
    renderSpeech();
    renderTask(); // die Knöpfe hängen von der Einstellung ab
    message('speech-message', 'Gespeichert.');
  } catch (error) {
    message('speech-message', error.message, true);
  }
});

async function saveLearning() {
  try {
    const data = await api('learning-settings', { hear: $('hear').checked, level: $('hsk2').checked ? 2 : 1 });
    settings = data.settings;
    showStats(data.stats);
    message('learning-message', 'Gespeichert.');
    current = null; // beim nächsten Üben neu auswählen
    free = false;
  } catch (error) {
    message('learning-message', error.message, true);
  }
  renderLearning();
}
function renderLearning() {
  $('hear').checked = settings.hear;
  $('hsk2').checked = settings.level > 1;
  $('words-title').textContent = settings.level > 1 ? 'Wortschatz HSK 1 und 2' : 'Wortschatz HSK 1';
  $('level-filter').hidden = settings.level === 1;
  if (settings.level === 1 && $('filter').value.startsWith('level')) $('filter').value = '';
}
for (const id of ['hear', 'hsk2']) $(id).addEventListener('change', saveLearning);

$('invent').addEventListener('click', async () => {
  $('invent').disabled = true;
  message('invent-message', 'Die KI schreibt …');
  try {
    const { added, received } = await api('sentences', {});
    message('invent-message', `${added} von ${received} Sätzen übernommen. Der Rest war doppelt oder enthielt unbekannte Wörter.`);
  } catch (error) {
    message('invent-message', error.message, true);
  } finally {
    $('invent').disabled = false;
  }
});

// --- Start ---

initChat({ $, el, api, sentenceView, spokenResult, toneSummary, mode: () => settings.speech.mode });

async function route() {
  const name = ['sprechen', 'woerter', 'einstellungen'].find((n) => location.hash === `#${n}`) ?? 'ueben';
  for (const section of document.querySelectorAll('main > section')) section.hidden = section.id !== name;
  for (const a of document.querySelectorAll('nav a')) {
    if (a.hash === `#${name}`) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  quiet();
  window.scrollTo(0, 0);
  try {
    if (name === 'sprechen') {
      showChat(settings);
    } else if (name === 'woerter') {
      words = (await api('words')).words;
      await pairList({ el, api, box: $('pairs') });
      renderWords();
    } else if (name === 'ueben' && !current) {
      await next();
    }
  } catch (error) {
    $('stats').textContent = error.message;
  }
}

window.addEventListener('hashchange', route);
try {
  const state = await api('state');
  settings = state.settings;
  showStats(state.stats);
  setRecorded(state.recorded);
  renderLearning();
  renderSettings();
  renderSpeech();
} catch (error) {
  $('stats').textContent = error.message;
}
route();
