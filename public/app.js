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

let direction = store.get('direction', 'zh-de');
let current = null;
let answered = false; // gewertet
let solved = false; // Lösung ist zu sehen
let settings = null;
let free = false; // nach dem Tagesziel weiterüben
const looked = new Set(); // nachgeschlagene Wörter im aktuellen Satz

let lastStats = null;
function showStats(s) {
  lastStats = s;
  $('stats').textContent = `${s.due} fällig · heute ${s.newToday} von ${s.newPerDay} neu · ${s.known} von ${s.total} bekannt`;
}

// --- Üben ---

const zeit = new Intl.DateTimeFormat('de', { hour: '2-digit', minute: '2-digit' });
const tag = new Intl.DateTimeFormat('de', { day: 'numeric', month: 'long' });
function wann(iso) {
  const date = new Date(iso);
  if (date <= new Date()) return 'jetzt';
  return date.toDateString() === new Date().toDateString() ? `${zeit.format(date)} Uhr` : tag.format(date);
}

function sentenceView(sentence, onLook) {
  const hint = el('p', { className: 'hint', textContent: 'Tippe auf ein Wort, um seine Bedeutung zu sehen.' });
  const row = el('div', { className: 'sentence', lang: 'zh-CN' });
  for (const t of sentence.tokens) {
    if (!t.id) {
      row.append(el('span', { textContent: t.hanzi }));
      continue;
    }
    const button = el('button', { type: 'button', className: `word ${t.status}` },
      $('show-pinyin').checked ? el('span', { className: 'py', textContent: t.pinyin }) : null,
      el('span', { className: 'zh', textContent: t.hanzi }));
    button.addEventListener('click', () => {
      row.querySelector('.active')?.classList.remove('active');
      button.classList.add('active');
      hint.textContent = `${t.hanzi} (${t.pinyin}): ${t.german}`;
      onLook?.(t.hanzi);
    });
    row.append(button);
  }
  return el('div', {}, row, hint);
}

function renderTask() {
  if (!current) {
    const more = el('button', { type: 'button', textContent: 'Trotzdem weiterüben' });
    more.addEventListener('click', () => { free = true; next(); });
    const s = lastStats;
    $('task').replaceChildren(
      el('p', { className: 'german', textContent: 'Für jetzt bist du fertig!' }),
      el('p', { className: 'muted', textContent: s.nextDue ? `Die nächste Wiederholung kommt: ${wann(s.nextDue)}.` : 'Erhöhe in den Einstellungen die Zahl neuer Wörter, um anzufangen.' }),
      s.known + s.learning > 0 ? more : '',
    );
  } else if (direction === 'zh-de') {
    $('task').replaceChildren(sentenceView(current, (word) => { if (!solved) looked.add(word); }));
  } else {
    $('task').replaceChildren(el('p', { className: 'german', textContent: current.german[0] }));
  }
  $('answer-form').hidden = !current;
  $('answer-label').textContent = direction === 'zh-de' ? 'Deine deutsche Übersetzung' : 'Deine chinesische Übersetzung (Zeichen oder Pinyin)';
  $('answer').lang = direction === 'zh-de' ? 'de' : 'zh-CN';
  for (const b of document.querySelectorAll('[data-direction]')) {
    b.setAttribute('aria-pressed', String(b.dataset.direction === direction));
  }
}

function showError(message) {
  $('result').className = 'card result';
  $('result').replaceChildren(el('p', { className: 'error', textContent: message }));
  $('result').hidden = false;
}

async function next() {
  try {
    const data = await api(`next?direction=${direction}${free ? '&free=1' : ''}`);
    current = data.sentence;
    showStats(data.stats);
  } catch (error) {
    showError(error.message);
    return;
  }
  answered = false;
  solved = false;
  looked.clear();
  $('result').hidden = true;
  $('answer').value = '';
  $('answer').readOnly = false;
  $('answer-form').querySelector('.actions').hidden = false;
  renderTask();
  $('answer').focus();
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
  if (self) {
    for (const [verdict, label] of [['richtig', labels[0]], ['falsch', labels[1]]]) {
      const b = el('button', { type: 'button', textContent: label });
      b.addEventListener('click', () => submit({ selfVerdict: verdict }));
      actions.append(b);
    }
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
    result.correction ? el('p', { textContent: `Deine Antwort berichtigt: ${result.correction}` }) : null,
    direction === 'de-zh'
      ? sentenceView(result.sentence)
      : el('p', { textContent: `Musterlösung: ${result.solutions[0]}` }),
    result.solutions.length > 1
      ? el('p', { className: 'muted', textContent: `Auch richtig: ${result.solutions.slice(1, 4).join(' / ')}` }) : null,
    result.sentence.fromAi ? el('p', { className: 'muted', textContent: 'Diesen Satz hat die KI geschrieben.' }) : null,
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
    const result = await api('answer', { sentenceId: current.id, direction, answer: $('answer').value, helpWords: [...looked], ...extra });
    if (extra.selfVerdict) {
      // Die Lösung war schon zu sehen, also direkt weiter.
      await next();
      return;
    }
    solved = true;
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
$('reveal').addEventListener('click', () => submit({ answer: '' }));
$('answer').addEventListener('keydown', (event) => {
  // Bei der chinesischen Eingabe bestätigt Enter zuerst die Zeichenauswahl.
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    if (!$('answer').readOnly) $('answer-form').requestSubmit();
  }
});
$('show-pinyin').checked = store.get('pinyin', '1') === '1';
$('show-pinyin').addEventListener('change', () => {
  store.set('pinyin', $('show-pinyin').checked ? '1' : '0');
  renderTask();
});
for (const b of document.querySelectorAll('[data-direction]')) {
  b.addEventListener('click', () => {
    if (b.dataset.direction === direction) return;
    direction = b.dataset.direction;
    store.set('direction', direction);
    next();
  });
}

// --- Wortschatz ---

let words = [];
const plain = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function renderWords() {
  const query = plain($('search').value.trim());
  const status = $('filter').value;
  const found = words.filter((w) => (!status || w.status === status)
    && (!query || [w.hanzi, w.pinyin, w.german].some((s) => plain(s).includes(query))));
  $('word-count').textContent = found.length === 1 ? '1 Wort' : `${found.length} Wörter`;
  $('words').replaceChildren(...found.map((w) => {
    const select = el('select', { ariaLabel: `Stand von ${w.hanzi}` },
      ...[['neu', 'Neu'], ['lernen', 'Lerne ich'], ['bekannt', 'Bekannt']].map(([value, textContent]) => el('option', { value, textContent })));
    select.value = w.status;
    select.addEventListener('change', async () => {
      try {
        showStats((await api('word-status', { id: w.id, status: select.value })).stats);
        words = (await api('words')).words;
        renderWords();
      } catch (error) {
        select.value = w.status;
        $('word-count').textContent = error.message;
      }
    });
    return el('li', { title: `${w.correct}-mal richtig, ${w.wrong}-mal falsch` },
      el('span', { className: 'zh', lang: 'zh-CN', textContent: w.hanzi }),
      el('span', { className: 'py', textContent: w.pinyin }),
      el('span', { className: 'de' }, w.german, w.due ? el('span', { className: 'due', textContent: ` · Wiederholung: ${wann(w.due)}` }) : null), select);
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

$('goal-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    showStats((await api('goal', { newPerDay: $('new-per-day').valueAsNumber })).stats);
    message('goal-message', 'Gespeichert.');
  } catch (error) {
    message('goal-message', error.message, true);
  }
});

// --- Start ---

async function route() {
  const name = ['woerter', 'einstellungen'].find((n) => location.hash === `#${n}`) ?? 'ueben';
  for (const section of document.querySelectorAll('main > section')) section.hidden = section.id !== name;
  for (const a of document.querySelectorAll('nav a')) {
    if (a.hash === `#${name}`) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  window.scrollTo(0, 0);
  try {
    if (name === 'woerter') {
      words = (await api('words')).words;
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
  renderSettings();
  $('new-per-day').value = state.stats.newPerDay;
} catch (error) {
  $('stats').textContent = error.message;
}
route();
