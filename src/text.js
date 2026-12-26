export const SATZZEICHEN = /^[\p{P}\p{S}]+$/u;

const ohneZeichen = (s) => s.replace(/[\p{P}\p{S}\s]/gu, '');

export const normalizeChinese = (s) => ohneZeichen(s.normalize('NFKC'));

export const normalizeGerman = (s) =>
  s.normalize('NFKC').toLowerCase().replace(/ß/g, 'ss').replace(/['’`´]/g, '')
    .replace(/[\p{P}\p{S}]/gu, ' ').replace(/\s+/g, ' ').trim();

// Pinyin ohne Töne: „nǐ hǎo“, „ni3 hao3“ und „nihao“ werden gleich; ü darf auch v sein.
export const normalizePinyin = (s) =>
  ohneZeichen(s.normalize('NFD').toLowerCase().replace(/u\u0308/g, 'v')
    .replace(/u([\u0300-\u036f])\u0308/g, 'v').replace(/[\u0300-\u036f]/g, ''))
    .replace(/[0-9]/g, '');

export const containsHanzi = (s) => /\p{Script=Han}/u.test(s);
