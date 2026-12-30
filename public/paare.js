// Verwechselte Wörter: nebeneinander vergleichen und mit einem Klick unterscheiden üben.
import { mayAutoplay, speak } from './sprache.js';

// Beide Wörter groß nebeneinander, dazu die Merkhilfe
export function compareView(el, { words, hint }) {
  const status = el('span', { className: 'error' });
  status.setAttribute('role', 'status');
  const cards = words.map((w) => {
    const b = el('button', { type: 'button', title: 'Anhören' }, el('span', { className: 'zh', lang: 'zh-CN', textContent: w.hanzi }),
      el('span', { textContent: w.pinyin }), el('span', { className: 'muted', textContent: w.german }));
    b.addEventListener('click', () => speak(w.hanzi).catch((error) => { status.textContent = error.message; }));
    return b;
  });
  return el('div', { className: 'compare' }, el('div', { className: 'pair' }, ...cards), hint ? el('p', { textContent: hint }) : null, status);
}

// „Verwechselt mit …?“ unter der Lösung. Das gewählte Paar übt die App dann öfter.
export function confusionPicker({ el, api }) {
  const node = el('div', { className: 'confusion', hidden: true });
  let shown = '';
  const rowFor = async (hanzi) => {
    const { words, self } = await api(`pair-candidates?word=${encodeURIComponent(hanzi)}`);
    const result = el('div');
    result.setAttribute('role', 'status');
    const row = el('div', { className: 'actions' }, el('span', { className: 'muted', textContent: `${hanzi} verwechselt mit` }));
    const add = async (other) => {
      try {
        const { pair } = await api('pair-add', { words: [self.id, other.id] });
        result.replaceChildren(compareView(el, pair), el('p', { className: 'muted', textContent: 'Gemerkt. Die App fragt dieses Paar bald gezielt ab.' }));
      } catch (error) {
        result.replaceChildren(el('p', { className: 'error', textContent: error.message }));
      }
    };
    for (const other of words) {
      const b = el('button', { type: 'button', lang: 'zh-CN', textContent: other.hanzi });
      b.addEventListener('click', () => add(other));
      row.append(b);
    }
    const more = el('button', { type: 'button', textContent: 'anderes …' });
    more.addEventListener('click', async () => {
      const all = (await api('words')).words.filter((w) => w.id !== self.id);
      const list = el('datalist', { id: 'pair-words' }, ...all.map((w) => el('option', { value: w.hanzi, label: `${w.pinyin} ${w.german}` })));
      const field = el('input', { ariaLabel: `Womit hast du ${hanzi} verwechselt?`, placeholder: 'Zeichen, Pinyin oder Deutsch', autocomplete: 'off' });
      field.setAttribute('list', 'pair-words');
      field.addEventListener('input', () => {
        const other = all.find((w) => w.hanzi === field.value.trim());
        if (other) add(other);
      });
      more.replaceWith(field, list);
      field.focus();
    });
    row.append(more);
    return el('div', {}, row, result);
  };
  return {
    node,
    async show(missed) {
      const key = missed.join();
      if (key === shown) return;
      shown = key;
      const rows = await Promise.all(missed.slice(0, 3).map((h) => rowFor(h))).catch(() => []);
      if (key !== shown) return;
      node.hidden = rows.length === 0;
      node.replaceChildren(...rows);
    },
  };
}

// Die Aufgabe: Welches der beiden Zeichen passt?
export function showPairTask({ box, el, api, task, next, showStats, showError }) {
  const { cloze, words } = task;
  const right = words.find((w) => w.id === task.answer);
  const gaps = [];
  const question = cloze && el('div', { className: 'sentence', lang: 'zh-CN' }, ...cloze.tokens.map((t) => {
    const span = el('span', { textContent: t.gap ? '＿' : t.hanzi, title: t.pinyin && !t.gap ? `${t.pinyin}: ${t.german}` : '' });
    if (t.gap) {
      span.className = 'gapword';
      gaps.push(span);
    }
    return span;
  }));
  const choices = el('div', { className: 'pair' }, ...words.map((w) => {
    const b = el('button', { type: 'button' }, el('span', { className: 'zh', lang: 'zh-CN', textContent: w.hanzi }));
    b.addEventListener('click', async () => {
      for (const other of choices.children) other.disabled = true;
      const ok = w.id === right.id;
      for (const g of gaps) g.textContent = right.hanzi;
      const go = el('button', { type: 'button', className: 'primary', textContent: 'Weiter' });
      go.addEventListener('click', next);
      choices.replaceWith(el('p', { className: ok ? 'verdict good' : 'verdict bad', textContent: ok ? 'Richtig!' : `Es ist ${right.hanzi}, nicht ${w.hanzi}.` }),
        compareView(el, task), el('div', { className: 'actions' }, go));
      go.focus();
      if (cloze && mayAutoplay()) speak(cloze.tokens.map((t) => t.hanzi).join('')).catch(() => {});
      try {
        showStats((await api('pair-answer', { words: words.map((x) => x.id), right: ok })).stats);
      } catch (error) {
        showError(error.message);
      }
    });
    return b;
  }));
  box.replaceChildren(el('p', { className: 'muted kind', textContent: 'Verwechslung: Welches Zeichen passt?' }),
    el('p', { className: 'german', textContent: cloze ? cloze.german : right.german }), question ?? '', choices);
  choices.firstChild.focus();
}

// Im Wortschatz: eigene Paare ansehen und entfernen, Vorschläge hinzufügen
export async function pairList({ el, api, box }) {
  const { own, suggestions } = await api('pairs');
  const detail = el('div');
  const label = ({ words }) => words.map((w) => w.hanzi).join(' / ');
  const chips = (list, open) => el('div', { className: 'actions' }, ...list.map((p) => {
    const b = el('button', { type: 'button', lang: 'zh-CN', textContent: label(p) });
    b.addEventListener('click', () => open(p));
    return b;
  }));
  const change = (path, textContent, pair) => {
    const b = el('button', { type: 'button', textContent });
    b.addEventListener('click', async () => {
      try {
        await api(path, { words: pair.words.map((w) => w.id) });
        await pairList({ el, api, box });
      } catch (error) {
        detail.replaceChildren(el('p', { className: 'error', textContent: error.message }));
      }
    });
    return b;
  };
  const show = (path, text) => (pair) => detail.replaceChildren(compareView(el, pair), el('div', { className: 'actions' }, change(path, text, pair)));
  box.replaceChildren(
    el('p', { className: 'muted', textContent: own.length ? 'Diese Paare fragt die App beim Lesen und bei „Gemischt“ gezielt ab:' : 'Tippe beim Üben nach dem Aufdecken das falsche Wort an und wähle, womit du es verwechselt hast.' }),
    chips(own, show('pair-remove', 'Nicht mehr üben')),
    el('details', { open: false }, el('summary', { textContent: 'Weitere ähnliche Zeichen' }), chips(suggestions, show('pair-add', 'Dieses Paar üben'))),
    detail,
  );
}
