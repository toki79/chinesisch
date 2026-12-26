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
export function prepare(text) {
  if (currentVoice() === EINGEBAUT) fetch(speakUrl(text, false)).catch(() => {});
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
  playing.start();
}

export async function speak(text, { slow = false } = {}) {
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

async function toWav(blob) {
  const rate = 16000;
  const context = new AudioContext();
  const audio = await context.decodeAudioData(await blob.arrayBuffer()).finally(() => context.close());
  const offline = new OfflineAudioContext(1, Math.ceil(audio.duration * rate), rate);
  const source = offline.createBufferSource();
  source.buffer = audio;
  source.connect(offline.destination);
  source.start();
  return wav((await offline.startRendering()).getChannelData(0), rate);
}

const DENKPAUSE = 2500; // Wer noch lernt, braucht zwischen den Wörtern Zeit.

// Meldet, wann das Mikrofon wirklich liefert, und beendet die Aufnahme von selbst,
// sobald nach dem Sprechen länger Ruhe ist.
function watchMicrophone(stream, { onReady, stop }) {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 2048;
  context.createMediaStreamSource(stream).connect(analyser);
  const data = new Float32Array(analyser.fftSize);
  const started = Date.now();
  let floor = 1;
  let ready = false;
  let spoke = 0;
  let last = started;
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(data);
    const level = Math.sqrt(data.reduce((sum, x) => sum + x * x, 0) / data.length);
    // Direkt nach dem Start liefern manche Mikrofone noch Nullen.
    if (level > 0.0001) floor = Math.min(floor, level);
    const now = Date.now();
    if (!ready && (level > 0.0001 || now - started > 1500)) {
      ready = true;
      onReady();
    }
    if (level > Math.max(0.005, floor * 3)) {
      spoke += 1;
      last = now;
    }
    if (spoke >= 3 ? now - last > DENKPAUSE : now - started > 10_000) stop();
  }, 80);
  return () => {
    clearInterval(timer);
    context.close();
  };
}

async function listenService(onReady, onAudio) {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    throw new Error(FEHLER[error.name === 'NotFoundError' ? 'audio-capture' : 'not-allowed']);
  }
  const recorder = new MediaRecorder(stream);
  const chunks = [];
  recorder.ondataavailable = (event) => chunks.push(event.data);
  const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
  recorder.start();
  const stop = () => recorder.state !== 'inactive' && recorder.stop();
  const unwatch = watchMicrophone(stream, { onReady, stop });
  const limit = setTimeout(stop, 25_000); // Gemma nimmt höchstens 30 Sekunden an
  const result = stopped.then(async () => {
    clearTimeout(limit);
    unwatch();
    stream.getTracks().forEach((t) => t.stop());
    const body = await toWav(new Blob(chunks, { type: recorder.mimeType }));
    onAudio(body);
    const response = await fetch('/api/transcribe', { method: 'POST', headers: { 'content-type': 'audio/wav' }, body });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    if (!data.text) throw new Error(FEHLER['no-speech']);
    return data.text;
  });
  return { result, stop, stopped };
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
export function micButton(button, { mode, onStatus = () => {}, onInterim = () => {}, onText, onError }) {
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
    hush();
    replay.remove();
    onStatus('Moment, das Mikrofon startet …');
    button.textContent = 'Stopp';
    button.classList.add('recording');
    try {
      const service = mode() !== 'browser';
      const ready = () => { if (!run.cancelled) onStatus('Sprich jetzt …'); };
      const keep = (audio) => {
        recording = audio;
        if (!run.cancelled) button.after(replay);
      };
      if (!service) ready();
      session = await (service ? listenService(ready, keep) : listenBrowser((text) => { if (!run.cancelled) onInterim(text); }));
      run.stop = session.stop;
      if (run.cancelled) session.stop();
      if (service) session.stopped.then(() => { if (!run.cancelled) onStatus('Einen Moment …'); });
      const text = await session.result;
      if (!run.cancelled) onText(text);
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
