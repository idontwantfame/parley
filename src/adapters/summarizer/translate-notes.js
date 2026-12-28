// Repairs notes that a model wrote in another alphabet than their language.
import { isInOtherScript, languageName, languageReminder } from './languages.js';

const ATTEMPTS = 2;

// The notes with every text a reader sees replaced. Assignees stay: names may
// be in any alphabet.
const mapTexts = (notes, change) => ({
  ...notes,
  title: change(notes.title),
  tldr: change(notes.tldr),
  topics: notes.topics.map(({ title, points }) => ({ title: change(title), points: points.map((point) => change(point)) })),
  decisions: notes.decisions.map((text) => change(text)),
  openQuestions: notes.openQuestions.map((text) => change(text)),
  actionItems: notes.actionItems.map((item) => ({ ...item, task: change(item.task) })),
});

function textsInOtherScript(notes, language) {
  const found = new Set();
  mapTexts(notes, (text) => {
    if (isInOtherScript(text, language)) found.add(text);
    return text;
  });
  return [...found];
}

const translationPrompt = (texts, language) => `Translate each line to ${languageName(language)}. Keep the numbers and the names of people and places. Return only the translated lines.

${texts.map((text, i) => `${i + 1}. ${text.replace(/\s+/g, ' ')}`).join('\n')}${languageReminder(language)}`;

/**
 * Only the wrong texts are sent, as numbered lines, and each good translation is
 * kept, so nothing else in the notes can change or get lost. A text that cannot
 * be translated stays as it is. `ask(prompt)` resolves to the model's reply.
 */
export async function translateNotes(notes, language, ask) {
  const translations = new Map();
  let left = textsInOtherScript(notes, language);
  for (let attempt = 0; attempt < ATTEMPTS && left.length; attempt++) {
    try {
      const reply = await ask(translationPrompt(left, language));
      for (const [, number, line] of reply.matchAll(/^\s*(\d+)[.)]\s*(\S.*)$/gm)) {
        const text = left[Number(number) - 1];
        if (text && !isInOtherScript(line, language)) translations.set(text, line.trim());
      }
    } catch (err) {
      console.warn(`[summarizer] could not translate a part of the notes: ${err.message}`);
    }
    left = left.filter((text) => !translations.has(text));
  }
  if (left.length) {
    console.warn(`[summarizer] ${left.length} text(s) in the notes are not in ${languageName(language)}. Regenerate the summary, or choose another model if this happens often.`);
  }
  return translations.size ? mapTexts(notes, (text) => translations.get(text) ?? text) : notes;
}
