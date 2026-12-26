import { micButton, speak } from './sprache.js';

let ui;
let topic = null;
let messages = [];
let spoken = null; // Tonprüfung zum Text im Eingabefeld
let round = 0; // verwirft Antworten auf ein Gespräch, das inzwischen neu begonnen wurde

export function initChat(tools) {
  ui = tools;
  const { $ } = ui;
  $('chat-start').addEventListener('click', () => {
    topic = $('topic').value;
    messages = [];
    round += 1;
    $('chat-log').replaceChildren();
    $('chat-start').textContent = 'Neu beginnen';
    ask();
  });
  $('chat-form').addEventListener('submit', (event) => {
    event.preventDefault();
    send();
  });
  $('chat-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      send();
    }
  });
  // Ein geänderter Text passt nicht mehr zur Aufnahme.
  $('chat-input').addEventListener('input', () => { spoken = null; });
  micButton($('chat-mic'), {
    mode: ui.mode,
    query: () => '?free=1',
    onStatus: (text) => note(text),
    onInterim: (text) => { $('chat-input').value = text; },
    onText: (text, result) => {
      $('chat-input').value = text;
      spoken = result?.comparison ?? null;
      note('Stimmt das so? Dann drück Enter.');
      $('chat-input').focus();
    },
    onError: (text) => note(text, true),
  });
}

export function showChat(settings) {
  const { $, el } = ui;
  const off = settings.active === 'ohne';
  $('chat-off').hidden = !off;
  $('chat-mic').hidden = settings.speech.mode === 'diktat';
  $('chat').hidden = off;
  if (!$('topic').options.length) {
    $('topic').replaceChildren(...settings.topics.map((t) => el('option', { value: t.id, textContent: t.label })));
  }
}

function note(text, isError = false) {
  ui.$('chat-message').textContent = text;
  ui.$('chat-message').className = isError ? 'error' : 'muted';
}

function send() {
  const { $, el } = ui;
  const text = $('chat-input').value.trim();
  if (!text || $('chat-send').disabled) return;
  const item = el('li', { className: 'card ich' }, el('p', { textContent: text }), spoken && el('details', { className: 'pronunciation' },
    el('summary', { textContent: ui.toneSummary(spoken) }), ...ui.spokenResult(spoken)));
  $('chat-log').append(item);
  messages.push({ role: 'ich', text, item, spoken });
  $('chat-input').value = '';
  spoken = null;
  ask();
}

// Läuft nach der Antwort, damit das Gespräch nicht stockt.
async function check(question, { text, item }) {
  const { el, api } = ui;
  try {
    const { correction, explanation } = await api('correct', { question, text });
    if (correction) item.append(el('p', { className: 'fix', textContent: `Besser: ${correction} ${explanation}` }));
  } catch (error) {
    item.append(el('p', { className: 'muted', textContent: `Keine Korrektur: ${error.message}` }));
  }
}

async function ask() {
  const { $, el, api, sentenceView } = ui;
  const mine = round;
  $('chat-form').hidden = false;
  $('chat-send').disabled = true;
  note('Die KI überlegt …');
  try {
    const reply = await api('chat', { topic, messages: messages.map(({ role, text, german }) => ({ role, text, german })) });
    if (mine !== round) return;
    const [question, mineLast] = messages.slice(-2);
    messages.push({ role: 'ki', text: reply.text, german: reply.german });
    const item = el('li', { className: 'card' },
      sentenceView({ hanzi: reply.text, tokens: reply.tokens }),
      el('details', {}, el('summary', { textContent: 'Übersetzung zeigen' }), reply.german));
    $('chat-log').append(item);
    note('');
    item.scrollIntoView({ block: 'nearest' });
    speak(reply.text).catch((error) => note(error.message, true));
    if (mineLast) check(question.text, mineLast);
  } catch (error) {
    if (mine !== round) return;
    // Beitrag zurück ins Feld, damit nichts verloren geht
    const last = messages.at(-1);
    if (last?.role === 'ich') {
      messages.pop();
      last.item.remove();
      $('chat-input').value = last.text;
      spoken = last.spoken;
    } else {
      $('chat-form').hidden = true;
    }
    note(error.message, true);
  } finally {
    if (mine === round) {
      $('chat-send').disabled = false;
      if (!$('chat-form').hidden) $('chat-input').focus();
    }
  }
}
