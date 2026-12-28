// The title of a long meeting. Its notes are written part by part, and every
// part names only its own stretch: the first one is often about small talk.
import { isInOtherScript, languageReminder, summaryLanguageInstruction } from './languages.js';
import { stripThinking } from './parse.js';

const MAX_TITLE_LENGTH = 100;
const AROUND_TITLE = /^[\s"'„“”«»*_#`]+|[\s"'„“”«»*_`.]+$/gu;

const titlePrompt = (overview, language) => `Write a title of 3 to 8 words for the meeting described below. Name its main events or subject, never the date or the word "meeting" or "session". Return only the title.${summaryLanguageInstruction(language)}\n\n${overview}${languageReminder(language)}`;

function cleanTitle(reply) {
  const [firstLine = ''] = stripThinking(reply).split('\n').filter((line) => line.trim());
  return firstLine.replace(AROUND_TITLE, '');
}

/**
 * A title for the whole meeting, or `fallback` when the model gives no usable one.
 * @param {string} overview
 * @param {{ language?: string, fallback: string, ask: (prompt: string) => Promise<string> }} options
 * @returns {Promise<string>}
 */
export async function titleFromOverview(overview, { language, fallback, ask }) {
  try {
    const title = cleanTitle(await ask(titlePrompt(overview, language)));
    if (title && title.length <= MAX_TITLE_LENGTH && !isInOtherScript(title, language)) return title;
    console.warn('[ollama] no usable title for the whole meeting; the title of its first part is used.');
  } catch (error) {
    console.warn(`[ollama] the title for the whole meeting failed (${error.message}); the title of its first part is used.`);
  }
  return fallback;
}
