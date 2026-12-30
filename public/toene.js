// Tonübung: Silbe hören, Ton wählen, danach alle vier Töne vergleichen.
import { mayAutoplay, playRecording } from './sprache.js';

export async function showToneTask(ui) {
  const { box, el, api, toneCurve, TONNAMEN, TONKURVEN } = ui;
  const task = await api('tone-task');
  const note = el('p', { className: 'hint' });
  note.setAttribute('role', 'status');
  const fail = (error) => note.replaceChildren(el('span', { className: 'error', textContent: error.message }));
  const play = (tone, slow) => playRecording({ syllable: `${task.syllable}${tone}` }, slow).catch(fail);
  let answered = false;

  const listen = el('div', { className: 'actions' }, ...[['Anhören', false], ['Langsam', true]].map(([textContent, slow]) => {
    const b = el('button', { type: 'button', textContent });
    b.addEventListener('click', () => play(task.tone, slow));
    return b;
  }));
  const score = el('p', { className: 'muted' });
  const showScore = ({ count, right, confused }) => {
    score.textContent = count ? `Von den letzten ${count}: ${right} richtig.${confused ? ` Oft verwechselt: ${confused[0]}. und ${confused[1]}. Ton.` : ''}` : '';
  };
  const choices = el('div', { className: 'tones' }, ...task.options.map(({ tone, pinyin, word }) => {
    const label = el('span', { className: 'muted', textContent: TONNAMEN[tone] });
    const b = el('button', { type: 'button' }, toneCurve({ expected: tone, curve: TONKURVEN[tone] }), el('span', { textContent: `${tone}. Ton` }), label);
    b.addEventListener('click', async () => {
      if (answered) {
        play(tone);
        return;
      }
      answered = true;
      const right = tone === task.tone;
      [...choices.children].forEach((other, i) => {
        const o = task.options[i];
        other.classList.toggle('right', o.tone === task.tone);
        other.classList.toggle('wrong', !right && o.tone === tone);
        other.lastChild.textContent = o.word ? `${o.pinyin} ${o.word.hanzi} ${o.word.german}` : o.pinyin;
      });
      note.textContent = `${right ? 'Richtig!' : `Das war der ${task.tone}. Ton (${TONNAMEN[task.tone]}).`} Tippe auf die Töne, um sie zu vergleichen.`;
      const next = el('button', { type: 'button', className: 'primary', textContent: 'Weiter' });
      next.addEventListener('click', () => showToneTask(ui).catch(fail));
      box.append(el('div', { className: 'actions' }, next));
      next.focus();
      try {
        showScore((await api('tone-answer', { syllable: task.syllable, tone: task.tone, answer: tone })).stats);
      } catch (error) {
        fail(error);
      }
    });
    return b;
  }));
  showScore(task.stats);
  box.replaceChildren(el('p', { className: 'muted kind', textContent: 'Töne: Welchen Ton hörst du?' }), listen, choices, note, score);
  listen.firstChild.focus();
  if (mayAutoplay()) play(task.tone);
}
