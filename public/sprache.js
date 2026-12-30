// Sprachausgabe und Spracherkennung. Die Oberfläche kennt nur speak() und listen().
const store = localStorage;

// --- Vorlesen: eingebaute Stimme oder eine des Betriebssystems ---

export const EINGEBAUT = 'eingebaut';
const synth = window.speechSynthesis;
let speaking = null; // Verweis halten, sonst brechen manche Browser mitten im Satz ab
let builtin = false; // Ist die eingebaute Stimme geladen?

// Diese macOS-Stimmen klingen verzerrt oder geben nur Geräusche von sich. Auch Firefox
// sortiert sie seit Version 155 aus: https://bugzilla.mozilla.org/show_bug.cgi?id=2058219
const DEFEKT = /^(Eddy|Flo|Grandma|Grandpa|Oma|Opa|Reed|Rocko|Sandy|Shelley)\b/;

export const voices = () => (synth?.getVoices() ?? [])
  .filter((v) => /^(zh|cmn)/i.test(v.lang) && !/HK|TW|yue/i.test(v.lang) && !DEFEKT.test(v.name))
  .sort((a, b) => Number(b.localService) - Number(a.localService));

export function onVoices(callback) {
  callback();
  synth?.addEventListener?.('voiceschanged', callback);
}

export const setBuiltin = (ready) => { builtin = ready; };

// Ohne eigene Wahl gilt die eingebaute Stimme, sobald sie geladen ist.
export function currentVoice() {
  const list = voices();
  const saved = store.getItem('voice');
  if (builtin && (saved === EINGEBAUT || !list.some((v) => v.voiceURI === saved))) return EINGEBAUT;
  return (list.find((v) => v.voiceURI === saved) ?? list[0])?.voiceURI ?? '';
}

let output = null;
let playing = null;
let turn = 0; // Nur der jüngste Auftrag darf klingen

// Safari gibt Ton nur frei, wenn er bei einem Klick eingeschaltet wird.
document.addEventListener('click', () => {
  output ??= new AudioContext();
  if (output.state !== 'running') output.resume();
}, true);

const speakUrl = (text, slow) => `/api/speak?${new URLSearchParams({ text, slow: slow ? 1 : 0 })}`;

// Lässt den Satz schon sprechen, während du ihn liest. Dann kommt der Ton beim Klick sofort.
// Wer schnell weiterklickt, wartet nicht auf alte Sätze: Der Browser hält nur sechs Verbindungen offen.
let preparing = null;
export function prepare(text) {
  if (recorded.has(text)) return;
  if (currentVoice() !== EINGEBAUT) return;
  preparing?.abort();
  preparing = new AbortController();
  fetch(speakUrl(text, false), { signal: preparing.signal }).catch(() => {});
}

async function speakBuiltin(text, slow) {
  const mine = turn;
  const response = await fetch(speakUrl(text, slow));
  if (!response.ok) throw new Error((await response.json()).error);
  await play(await response.arrayBuffer(), mine);
}

async function play(data, mine) {
  output ??= new AudioContext();
  const buffer = await output.decodeAudioData(data);
  if (mine !== turn) return;
  playing = output.createBufferSource();
  playing.buffer = buffer;
  playing.connect(output.destination);
  playing.onended = ({ target }) => { if (playing === target) playing = null; };
  playing.start();
}

// Einzelne Wörter spricht die Computerstimme oft mit falschem Ton. Dafür gibt es echte Aufnahmen.
let recorded = new Set();
export const setRecorded = (words) => { recorded = new Set(words); };
export const canSpeak = () => currentVoice() !== '';

export async function playRecording(query, slow = false) {
  hush();
  const audio = new Audio(`/api/recording?${new URLSearchParams(query)}`);
  audio.playbackRate = slow ? 0.7 : 1; // die Tonhöhe bleibt dabei gleich
  playing = { stop: () => audio.pause() };
  const mine = playing;
  audio.addEventListener('ended', () => { if (playing === mine) playing = null; });
  try {
    await audio.play();
  } catch (error) {
    if (playing === mine) playing = null;
    if (error.name !== 'AbortError') throw new Error('Die Aufnahme ließ sich nicht abspielen. Klicke noch einmal auf „Anhören“.');
  }
}

// Browser geben Ton erst nach dem ersten Klick frei.
export const mayAutoplay = () => navigator.userActivation?.hasBeenActive ?? true;

export async function speak(text, { slow = false } = {}) {
  if (recorded.has(text)) return playRecording({ word: text }, slow);
  hush();
  const uri = currentVoice();
  if (uri === EINGEBAUT) return speakBuiltin(text, slow);
  if (!uri) throw new Error('Es gibt noch keine chinesische Stimme. Lade in den Einstellungen die eingebaute Stimme.');
  speaking = new SpeechSynthesisUtterance(text);
  speaking.lang = 'zh-CN';
  speaking.voice = voices().find((v) => v.voiceURI === uri);
  speaking.rate = slow ? 0.5 : 0.85;
  synth.speak(speaking);
}

function hush() {
  turn += 1;
  synth?.cancel();
  playing?.stop();
  playing = null;
}

// --- Erkennen im Browser ---

const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
const LOKAL = { langs: ['zh-CN'], processLocally: true };

// 'available': läuft auf dem Rechner, 'downloadable': Sprachpaket lässt sich laden, sonst über den Browserhersteller
export async function localRecognition() {
  try {
    return await Recognition.available(LOKAL);
  } catch {
    return 'unavailable';
  }
}
export const installRecognition = () => Recognition.install(LOKAL);

const FEHLER = {
  'not-allowed': 'Das Mikrofon ist gesperrt. Erlaube es im Browser für diese Seite.',
  'service-not-allowed': 'Der Browser erlaubt die Spracherkennung nicht. In Safari muss in den Systemeinstellungen Siri oder Diktieren eingeschaltet sein.',
  'audio-capture': 'Es wurde kein Mikrofon gefunden.',
  'no-speech': 'Ich habe nichts gehört. Versuch es noch einmal.',
  'language-not-supported': 'Dieser Browser erkennt kein Chinesisch. Probier Chrome oder Safari.',
  network: 'Die Spracherkennung des Browsers ist nicht erreichbar.',
};

async function listenBrowser(onInterim) {
  if (!Recognition) throw new Error('Dieser Browser hat keine Spracherkennung. Nimm Chrome oder Safari oder stell einen eigenen Dienst ein.');
  const local = (await localRecognition()) === 'available';
  const recognition = new Recognition();
  recognition.lang = 'zh-CN';
  recognition.interimResults = true;
  if (local) recognition.processLocally = true;
  let text = '';
  const result = new Promise((resolve, reject) => {
    recognition.onresult = (event) => {
      text = [...event.results].map((r) => r[0].transcript).join('');
      onInterim(text);
    };
    recognition.onerror = (event) => {
      if (event.error !== 'aborted') reject(new Error(FEHLER[event.error] ?? `Spracherkennung: ${event.error}`));
    };
    recognition.onend = () => (text ? resolve(text) : reject(new Error(FEHLER['no-speech'])));
  });
  recognition.start();
  return { result, stop: () => recognition.stop() };
}

// --- Erkennen über einen eigenen Dienst ---

function wav(samples, rate) {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true));
  return view.buffer;
}

const RATE = 16000;

async function toWav(blocks, rate) {
  const length = blocks.reduce((sum, b) => sum + b.length, 0);
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil((length / rate) * RATE)), RATE);
  const buffer = offline.createBuffer(1, Math.max(1, length), rate);
  let at = 0;
  for (const b of blocks) {
    buffer.copyToChannel(b, 0, at);
    at += b.length;
  }
  const source = offline.createBufferSource();
  source.buffer = buffer;
  source.connect(offline.destination);
  source.start();
  return wav((await offline.startRendering()).getChannelData(0), RATE);
}

const DENKPAUSE = 2500; // Wer noch lernt, braucht zwischen den Wörtern Zeit.
const VORLAUF = 0.3; // Sekunden vor dem Klick, die noch zur Aufnahme gehören
const BEREIT = 60_000; // so lange bleibt das Mikrofon nach einer Aufnahme offen
const loudness = (block) => Math.sqrt(block.reduce((sum, x) => sum + x * x, 0) / block.length);

// Ein Mikrofon zu öffnen dauert auf manchen Rechnern über eine Sekunde. Darum bleibt es
// zwischen zwei Sätzen kurz offen. Außerhalb einer Aufnahme wird der Ton nur verworfen.
let microphone = null;
let closing;

function closeMicrophone() {
  clearTimeout(closing);
  const old = microphone;
  microphone = null;
  old?.then(({ stream, context }) => {
    stream.getTracks().forEach((t) => t.stop());
    context.close();
  }).catch(() => {});
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && !active) closeMicrophone();
});

async function openMicrophone() {
  const context = new AudioContext(); // noch im Klick, sonst bleibt es in Safari stumm
  try {
    // Die Filter für Telefonate starten langsam, blenden Anfänge aus und verschlechtern
    // in Firefox auf dem Mac die Wiedergabe. Das Sprachmodell braucht sie nicht.
    const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    const [stream] = await Promise.all([
      navigator.mediaDevices.getUserMedia({ audio }).catch((error) => {
        throw new Error(FEHLER[error.name === 'NotFoundError' ? 'audio-capture' : 'not-allowed']);
      }),
      context.audioWorklet.addModule('/aufnahme.js'),
    ]);
    const node = new AudioWorkletNode(context, 'aufnahme', { numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
    context.createMediaStreamSource(stream).connect(node);
    const mic = { stream, context, before: [], live: false, onBlock: null };
    node.port.onmessage = ({ data }) => {
      // Manche Mikrofone liefern beim Start zuerst nur Nullen.
      mic.live ||= loudness(data) > 0;
      mic.before.push(data);
      if (mic.before.length * data.length > VORLAUF * context.sampleRate) mic.before.shift();
      mic.onBlock?.(data);
    };
    stream.getTracks()[0].addEventListener('ended', closeMicrophone); // abgesteckt oder gesperrt
    return mic;
  } catch (error) {
    context.close();
    throw error;
  }
}

async function listenService({ query, onReady, onAudio, useLead }) {
  clearTimeout(closing);
  if (!microphone) {
    microphone = openMicrophone();
    fetch('/api/recognition').catch(() => {}); // lädt das Modell, während du sprichst
  }
  let mic;
  try {
    mic = await microphone;
  } catch (error) {
    microphone = null;
    throw error;
  }
  const rate = mic.context.sampleRate;
  const blocks = mic.live && useLead ? [...mic.before] : [];
  const levels = blocks.map(loudness);
  const started = Date.now();
  let ready = false;
  let spoke = 0;
  let last = started;
  let peak = 0;
  let finish;
  const stopped = new Promise((resolve) => { finish = resolve; });
  // Der Takt läuft auch, wenn das Mikrofon gar nichts liefert.
  const timer = setInterval(() => {
    const now = Date.now();
    if (!ready && (mic.live || now - started > 3000)) {
      ready = true;
      last = now;
      onReady();
    }
    if (now - started > 25_000 || (spoke >= 4 ? now - last > DENKPAUSE : now - started > 12_000)) finish(); // Gemma nimmt höchstens 30 Sekunden an
  }, 50);
  mic.onBlock = (block) => {
    blocks.push(block);
    const level = loudness(block);
    levels.push(level);
    peak = Math.max(peak, level);
    // Grundrauschen: das leiseste Zehntel der Aufnahme
    const floor = levels.toSorted((a, b) => a - b)[Math.floor(levels.length / 10)];
    const speech = Math.max(0.002, floor * 3);
    if (level > speech) spoke += 1;
    if (level > Math.min(speech, peak / 4)) last = Date.now();
  };
  const result = stopped.then(async () => {
    clearInterval(timer);
    mic.onBlock = null;
    closing = setTimeout(closeMicrophone, BEREIT);
    const body = await toWav(blocks, rate);
    onAudio(body);
    const response = await fetch(`/api/transcribe${query}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    if (!data.text) throw new Error(FEHLER['no-speech']);
    return data;
  });
  return { result, stop: finish, stopped };
}

let active = null; // laufende Aufnahme: { cancelled, stop }

// Beim Wechsel zum nächsten Satz oder Bereich: Ton aus, Aufnahme verwerfen
export function quiet() {
  hush();
  if (!active) return;
  active.cancelled = true;
  active.stop?.();
}

// Verdrahtet einen Knopf: erster Klick nimmt auf, zweiter beendet.
// Danach lässt sich die eigene Aufnahme anhören, um sie mit dem Text zu vergleichen.
// query() geht an die Erkennung der App mit, onText bekommt dann als Zweites deren ganze Antwort.
export function micButton(button, { mode, query = () => '', onStatus = () => {}, onInterim = () => {}, onText, onError }) {
  const label = button.textContent;
  let session = null;
  let recording = null;
  const replay = document.createElement('button');
  replay.type = 'button';
  replay.textContent = 'Meine Aufnahme';
  replay.addEventListener('click', () => {
    hush();
    play(recording.slice(0), turn).catch((error) => onError(error.message));
  });
  button.addEventListener('click', async () => {
    if (session) {
      session.stop();
      return;
    }
    if (active) return;
    const run = { cancelled: false };
    active = run;
    // Was gerade noch vorgelesen wurde, gehört nicht in die Aufnahme.
    const useLead = !playing && !synth?.speaking;
    hush();
    replay.remove();
    onStatus('Moment, das Mikrofon startet …');
    button.textContent = 'Moment …';
    try {
      const service = mode() !== 'browser';
      const ready = () => {
        if (run.cancelled) return;
        button.textContent = 'Stopp';
        button.classList.add('recording');
        onStatus('Sprich jetzt …');
      };
      const keep = (audio) => {
        recording = audio;
        if (!run.cancelled) button.after(replay);
      };
      if (!service) ready();
      session = await (service ? listenService({ query: query(), onReady: ready, onAudio: keep, useLead }) : listenBrowser((text) => { if (!run.cancelled) onInterim(text); }));
      run.stop = session.stop;
      if (run.cancelled) session.stop();
      if (service) session.stopped.then(() => { if (!run.cancelled) onStatus('Einen Moment …'); });
      const result = await session.result;
      if (!run.cancelled) onText(...(service ? [result.text, result] : [result]));
    } catch (error) {
      if (!run.cancelled) onError(error.message);
    } finally {
      session = null;
      active = null;
      button.textContent = label;
      button.classList.remove('recording');
    }
  });
}
