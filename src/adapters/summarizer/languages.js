// Whisper language codes (list B). Shared by /setup pickers, validation, and the
// summary-language prompt instruction so the set stays in one place.
export const LANGUAGES = [
  { code: 'de', name: 'German' },
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Spanish' },
  { code: 'fr', name: 'French' },
  { code: 'it', name: 'Italian' },
  { code: 'pt', name: 'Portuguese' },
  { code: 'pl', name: 'Polish' },
  { code: 'nl', name: 'Dutch' },
  { code: 'ru', name: 'Russian' },
  { code: 'ja', name: 'Japanese' },
  { code: 'zh', name: 'Chinese' },
];

const CODE_TO_NAME = Object.fromEntries(LANGUAGES.map((l) => [l.code, l.name]));

// Transcription accepts the listed languages + 'auto' (Whisper auto-detect).
export const LANGUAGE_CODES = new Set([...LANGUAGES.map((l) => l.code), 'auto']);

// Summary accepts the listed languages + 'match' (follow the transcription language).
export const SUMMARY_LANGUAGE_VALUES = new Set([...LANGUAGES.map((l) => l.code), 'match']);

// Resolve the effective summary language code. 'match' follows the guild's
// transcription language; an unset value defaults to English.
export function resolveSummaryLanguage(cfg = {}) {
  const sl = cfg.summaryLanguage || 'en';
  if (sl === 'match') return cfg.language || 'auto';
  return sl;
}

// One-line instruction appended to every summarizer prompt. 'auto' means the
// transcription language is unknown, so let the model mirror the transcript.
export function summaryLanguageInstruction(effective) {
  if (!effective || effective === 'auto') {
    return '\n\nWrite the entire summary in the same language as the transcript.';
  }
  const name = CODE_TO_NAME[effective];
  if (!name) return '';
  return `\n\nWrite the entire summary in ${name}.`;
}

/**
 * The same instruction for the end of a long prompt. A small model loses sight
 * of what stands before thousands of characters of transcript, and then writes
 * in any language. Empty when the language is not fixed.
 */
export function languageReminder(effective) {
  const name = CODE_TO_NAME[effective];
  return name ? `\n\nWrite every text of your answer in ${name}, whatever language the material above is in. Keep names as they are.` : '';
}

export const languageName = (code) => CODE_TO_NAME[code];

// The alphabet of each language besides the Latin one, which names and terms
// use everywhere. "Common" are letters of no alphabet, such as 𝓣.
const OWN_LETTERS = {
  ru: /[\p{Script=Cyrillic}\p{Script=Latin}\p{Script=Common}]/u,
  ja: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Latin}\p{Script=Common}]/u,
  zh: /[\p{Script=Han}\p{Script=Latin}\p{Script=Common}]/u,
};
const LATIN_LETTERS = /[\p{Script=Latin}\p{Script=Common}]/u;
const MIN_OTHER_LETTERS = 4; // a symbol or an abbreviation is not a language
const MIN_OTHER_SHARE = 0.25; // less than that is a name or a quoted word

/**
 * True when a good part of a text is in an alphabet that `language` is not
 * written in, also when the rest of it was translated. The wrong language in the
 * same alphabet is not noticed.
 */
export function isInOtherScript(text, language) {
  if (!CODE_TO_NAME[language]) return false;
  const own = OWN_LETTERS[language] ?? LATIN_LETTERS;
  const letters = String(text ?? '').match(/\p{L}/gu) ?? [];
  const others = letters.filter((letter) => !own.test(letter)).length;
  return others >= MIN_OTHER_LETTERS && others >= letters.length * MIN_OTHER_SHARE;
}
