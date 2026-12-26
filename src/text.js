export const SATZZEICHEN = /^[\p{P}\p{S}]+$/u;

const ohneZeichen = (s) => s.replace(/[\p{P}\p{S}\s]/gu, '');

const ZIFFERN = '零一二三四五六七八九';
const STELLEN = ['', '十', '百', '千'];

// Spracherkennungen schreiben oft „8点“ statt „八点“.
function zahlwort(digits) {
  const n = Number(digits);
  if (n === 0 || digits.length > 4) return [...digits].map((d) => ZIFFERN[d]).join('');
  let out = '';
  let gap = false;
  [...String(n)].forEach((d, i, all) => {
    if (d === '0') {
      gap = out !== '';
      return;
    }
    out += (gap ? '零' : '') + ZIFFERN[d] + STELLEN[all.length - 1 - i];
    gap = false;
  });
  return out.replace(/^一十/, '十');
}

export const normalizeChinese = (s) => ohneZeichen(s.normalize('NFKC')).replace(/[0-9]+/g, zahlwort);

export const normalizeGerman = (s) =>
  s.normalize('NFKC').toLowerCase().replace(/ß/g, 'ss').replace(/['’`´]/g, '')
    .replace(/[\p{P}\p{S}]/gu, ' ').replace(/\s+/g, ' ').trim();

// Pinyin ohne Töne: „nǐ hǎo“, „ni3 hao3“ und „nihao“ werden gleich; ü darf auch v sein.
export const normalizePinyin = (s) =>
  ohneZeichen(s.normalize('NFD').toLowerCase().replace(/u\u0308/g, 'v')
    .replace(/u([\u0300-\u036f])\u0308/g, 'v').replace(/[\u0300-\u036f]/g, ''))
    .replace(/[0-9]/g, '');

export const containsHanzi = (s) => /\p{Script=Han}/u.test(s);
