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
let answered = false;
let settings = null;

function showStats(s) {
  $('stats').textContent = `${s.known} bekannt · ${s.learning} in Arbeit · ${s.total} Wörter · heute ${s.today} Sätze`;
}

// --- Üben ---

function sentenceView(sentence) {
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
    });
    row.append(button);
  }
  return el('div', {}, row, hint);
}

function renderTask() {
  if (!current) {
    $('task').replaceChildren(el('p', { textContent: 'Gerade gibt es keinen passenden Satz.' }));
  } else if (direction === 'zh-de') {
    $('task').replaceChildren(sentenceView(current));
  } else {
    $('task').replaceChildren(el('p', { className: 'german', textContent: current.german[0] }));
  }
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
    current = (await api(`next?direction=${direction}`)).sentence;
  } catch (error) {
    showError(error.message);
    return;
  }
  answered = false;
  $('result').hidden = true;
  $('answer').value = '';
  $('answer').readOnly = false;
  $('answer-form').querySelector('.actions').hidden = false;
  renderTask();
  $('answer').focus();
}

const URTEIL = { richtig: 'Richtig!', fast: 'Fast richtig', falsch: 'Noch nicht richtig', offen: 'Vergleiche selbst' };

function showResult(result) {
  const self = result.verdict === 'offen';
  const revealed = result.judgedBy === 'aufgedeckt';
  const box = $('result');
  box.className = `card result ${result.verdict}`;
  const actions = el('div', { className: 'actions' });
  if (self) {
    for (const [verdict, label] of [['richtig', 'War richtig'], ['falsch', 'War falsch']]) {
      const b = el('button', { type: 'button', textContent: label });
      b.addEventListener('click', () => submit({ selfVerdict: verdict }));
      actions.append(b);
    }
  } else {
    const b = el('button', { type: 'button', className: 'primary', textContent: 'Weiter' });
    b.addEventListener('click', next);
    actions.append(b);
  }
  box.replaceChildren(...[
    el('p', { className: 'verdict', textContent: revealed ? 'Das ist die Lösung' : URTEIL[result.verdict] }),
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
  if (!self) actions.firstChild.focus();
}

async function submit(extra = {}) {
  if (!current || answered) return;
  const buttons = document.querySelectorAll('#ueben button');
  buttons.forEach((b) => { b.disabled = true; });
  $('check').textContent = 'Wird geprüft …';
  try {
    const result = await api('answer', { sentenceId: current.id, direction, answer: $('answer').value, ...extra });
    answered = result.verdict !== 'offen';
    $('answer').readOnly = true;
    $('answer-form').querySelector('.actions').hidden = true;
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
  if ($('answer').value.trim()) submit();
  else $('answer').focus();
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
        w.status = select.value;
      } catch (error) {
        select.value = w.status;
        $('word-count').textContent = error.message;
      }
    });
    return el('li', { title: `${w.correct}-mal richtig, ${w.wrong}-mal falsch` },
      el('span', { className: 'zh', lang: 'zh-CN', textContent: w.hanzi }),
      el('span', { className: 'py', textContent: w.pinyin }),
      el('span', { className: 'de', textContent: w.german }), select);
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
} catch (error) {
  $('stats').textContent = error.message;
}
route();
