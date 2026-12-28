import { NOTES_SCHEMA } from './gemini.js';
import { normalizeNotes, summaryPrompt } from './notes.js';
import { isInOtherScript, languageReminder, summaryLanguageInstruction } from './languages.js';
import { translateNotes } from './translate-notes.js';
import { mergeSameTasks } from './merge-tasks.js';
import { titleFromOverview } from './long-title.js';
import { withRetry } from './errors.js';
import { fetchWithTimeouts } from '../http.js';
import { streamOllamaChat, FIRST_TOKEN_TIMEOUT_MS, IDLE_TIMEOUT_MS } from './ollama-stream.js';
import { stripThinking } from './parse.js';
import { estimateTokens, splitText } from './token-budget.js';
import { config } from '../../config/env.js';

const CONTEXT_TOKENS = 8192;
// Replies are streamed (ollama-stream.js): the HTTP client's own header and
// body timeouts sit past both of its clocks so they never cut in first.
const CLIENT_TIMEOUT_MARGIN_MS = 60_000;
// Room a model that reasons may use before it writes the answer: Ollama counts
// those tokens against num_predict and the context window. Without it the
// reasoning can use up the whole budget and no notes are written at all.
const THINKING_TOKENS = 4096;
const TRANSCRIPT_CHUNK_SIZE = 6500; // characters, if that many fit
// Answer tokens for the notes of a whole transcript and of one part of it. When
// they do not suffice, the request is repeated with more room, up to a maximum.
const NOTES_TOKENS = 1800;
const PART_TOKENS = 1000;
const EXTRA_ANSWER_TOKENS = 700;
const MAX_ANSWER_TOKENS = 3000;
const FREE_TEXT_TOKENS = 1800;
const TITLE_TOKENS = 60;
const TOKENS_PER_CHAR = 0.42; // of an answer; Polish needs about 0.36
const WINDOW_STEP = 4096;
const RESERVED_TOKENS = 200; // chat template and the wording around the parts
const MIN_TRANSCRIPT_TOKENS = 1000; // smaller parts would lose the context of what is said
const PART_RULES = 'Extract only information supported by this excerpt. Keep each point short and use at most 3 topics, 3 decisions, 3 open questions, and 4 action items for this section.';

const secondAnswerTokens = (answerTokens) => Math.min(answerTokens + EXTRA_ANSWER_TOKENS, MAX_ANSWER_TOKENS);

// Tokens left for the transcript next to these instructions and the answer.
const transcriptRoom = (instructions, answerTokens) => CONTEXT_TOKENS - RESERVED_TOKENS
  - estimateTokens(instructions) - secondAnswerTokens(answerTokens);

/** True when a summary prompt leaves no useful room for a transcript. */
export const isPromptTooLongForOllama = (prompt) => transcriptRoom(`${prompt}\n${PART_RULES}`, PART_TOKENS) < MIN_TRANSCRIPT_TOKENS;

const PROMPT_TOO_LONG = 'The summary prompt is too long for Ollama: it leaves no room for the transcript. Shorten it in Settings.';
const OVERVIEW_GROUP_SIZE = 8;
export const DEFAULT_OVERVIEW_PROMPT = 'Write a 2–4 sentence overview using only the chronological summaries below.';
const overviewSentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });

function overviewRequests(count) {
  let requests = 0;
  while (count > 1) {
    requests += Math.floor(count / OVERVIEW_GROUP_SIZE) + Number(count % OVERVIEW_GROUP_SIZE > 1);
    count = Math.ceil(count / OVERVIEW_GROUP_SIZE);
  }
  return requests;
}

function noteKey(value) {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function uniqueBy(items, key) {
  const unique = new Map();
  for (const item of items) {
    const id = key(item);
    if (!unique.has(id)) unique.set(id, item);
  }
  return [...unique.values()];
}

function conciseOverview(text, maxSentences) {
  const sentences = Array.from(overviewSentences.segment(text), ({ segment }) => segment.trim())
    .filter((sentence) => /[.!?…]["'»”’)]*$/.test(sentence));
  const unique = uniqueBy(sentences, noteKey);
  return (unique.length > maxSentences
    ? [...unique.slice(0, maxSentences - 1), unique.at(-1)]
    : unique).join(' ');
}

function combineNotes(parts, { title, tldr }) {
  const topics = new Map();
  for (const { title, points } of parts.flatMap((part) => part.topics)) {
    const key = noteKey(title);
    if (!topics.has(key)) topics.set(key, { title, points: [] });
    topics.get(key).points.push(...points);
  }
  return {
    title,
    tldr,
    topics: [...topics.values()].map(({ title, points }) => ({ title, points: uniqueBy(points, noteKey) })),
    decisions: uniqueBy(parts.flatMap((part) => part.decisions), noteKey),
    openQuestions: uniqueBy(parts.flatMap((part) => part.openQuestions), noteKey),
    actionItems: mergeSameTasks(parts.flatMap((part) => part.actionItems)),
  };
}

// The usual window, or a larger one when a request does not fit it. Another size
// makes Ollama load the model again, so it changes in large steps only.
function windowFor(prompt, answerTokens) {
  const needed = estimateTokens(prompt) + answerTokens + RESERVED_TOKENS;
  return Math.max(CONTEXT_TOKENS, Math.ceil(needed / WINDOW_STEP) * WINDOW_STEP);
}

export class OllamaSummarizer {
  constructor(model, url = config.ollama.url, fetchImpl, {
    overviewPrompt, think = false, firstTokenMs = FIRST_TOKEN_TIMEOUT_MS, idleMs = IDLE_TIMEOUT_MS,
  } = {}) {
    this.model = model; this.url = url;
    this.think = think;
    this.firstTokenMs = firstTokenMs;
    this.idleMs = idleMs;
    this.fetchImpl = fetchImpl ?? fetchWithTimeouts(Math.max(firstTokenMs, idleMs) + CLIENT_TIMEOUT_MARGIN_MS);
    this.overviewPrompt = overviewPrompt ?? DEFAULT_OVERVIEW_PROMPT;
  }

  async chat(prompt, settings = {}) {
    const body = await withRetry(() => streamOllamaChat({
      fetchImpl: this.fetchImpl,
      url: `${this.url}/api/chat`,
      body: { model: this.model, messages: [{ role: 'user', content: prompt }], ...settings },
      firstTokenMs: this.firstTokenMs,
      idleMs: this.idleMs,
    }));
    const { num_ctx: window, num_predict: answer } = settings.options ?? {};
    if (body.prompt_eval_count + answer > window) {
      console.warn(`[ollama] a prompt of ${body.prompt_eval_count} tokens and its answer (up to ${answer}) do not fit the context window of ${window}. Ollama may have left out part of the text.`);
    }
    return body;
  }

  // Generation settings for a reply of up to `answerTokens`. Thinking off sends
  // think:false; on, the field is left out so the model reasons by default
  // (Ollama rejects think:true for a model that cannot think) and gets room.
  generation(answerTokens, { window = CONTEXT_TOKENS, ...options } = {}) {
    const reasoning = this.think ? THINKING_TOKENS : 0;
    return {
      ...(this.think ? {} : { think: false }),
      options: { num_ctx: window + reasoning, num_predict: answerTokens + reasoning, ...options },
    };
  }

  async structuredResponse(prompt, format, numPredict) {
    const request = (input, limit) => this.chat(input, { format, ...this.generation(limit, { temperature: 0.1 }) });
    let body = await request(prompt, numPredict);
    if (body.done_reason === 'length') {
      body = await request(
        `${prompt}\n\nKeep each point to one short sentence. Return a complete JSON object and omit repetitive details.`,
        secondAnswerTokens(numPredict),
      );
    }
    if (body.done_reason === 'length') throw new Error('Ollama reached its output limit while generating meeting notes.');
    return JSON.parse(body.message?.content ?? '');
  }

  async structuredNotes(prompt, numPredict, language) {
    const notes = await this.structuredResponse(prompt, NOTES_SCHEMA, numPredict);
    if (typeof notes?.tldr !== 'string' ||
        !['topics', 'decisions', 'openQuestions', 'actionItems'].every((key) => Array.isArray(notes[key]))) {
      throw new Error('Ollama returned an incomplete meeting notes object.');
    }
    return translateNotes(normalizeNotes(notes), language, async (request) =>
      (await this.chat(request, this.generation(secondAnswerTokens(numPredict), { temperature: 0.1 }))).message?.content ?? '');
  }

  async combineOverviews(parts, meta, onProgress) {
    let overviews = parts.map((part) => part.tldr.trim()).filter(Boolean);
    const language = summaryLanguageInstruction(meta.summaryLanguage);
    onProgress?.({ stage: 'overview', total: overviewRequests(overviews.length) });
    while (overviews.length > 1) {
      const finalPass = overviews.length <= OVERVIEW_GROUP_SIZE;
      const extended = finalPass && this.overviewPrompt !== DEFAULT_OVERVIEW_PROMPT;
      const maxSentences = extended ? 8 : 4;
      const stage = finalPass ? 'This is the final overview.' : 'This is an intermediate overview.';
      const merged = [];
      for (let start = 0; start < overviews.length; start += OVERVIEW_GROUP_SIZE) {
        const group = overviews.slice(start, start + OVERVIEW_GROUP_SIZE);
        if (group.length === 1) {
          merged.push(group[0]);
          continue;
        }
        const input = group.map((overview) => overview.slice(0, 600)).join('\n');
        const prompt = `${this.overviewPrompt}${language}\n\n${stage} Return only one plain-text paragraph, at most ${maxSentences} sentences, without a title or JSON.\n\n${input}${languageReminder(meta.summaryLanguage)}`;
        const started = performance.now();
        try {
          const reply = await this.chat(prompt, this.generation(extended ? 650 : 360, { temperature: 0.1 }));
          const text = reply.message?.content?.trim() ?? '';
          const overview = conciseOverview(text, maxSentences) || (reply.done_reason === 'stop' ? text : '');
          if (!overview || isInOtherScript(overview, meta.summaryLanguage)) throw new Error('No usable overview');
          merged.push(overview);
        } catch {
          // The detailed notes can still be saved when overview generation fails.
          merged.push(conciseOverview(group.join(' '), maxSentences) || group[0]);
        }
        onProgress?.({ durationMs: Math.round(performance.now() - started) });
      }
      overviews = merged;
    }
    return overviews[0] ?? '';
  }

  // The instructions for a meeting. The journal of its campaign only helps with
  // names, so it is left out when there is no room for it.
  instructionsFor(meta) {
    const build = (m) => `${summaryPrompt(m)}${summaryLanguageInstruction(m.summaryLanguage)}\n\nAttendees: ${(m.attendees || []).join(', ')}`;
    const instructions = build(meta);
    if (!isPromptTooLongForOllama(instructions)) return instructions;
    const shorter = build({ ...meta, campaignContext: undefined });
    if (isPromptTooLongForOllama(shorter)) throw new Error(PROMPT_TOO_LONG);
    console.warn('[ollama] the campaign journal was left out of a summary request: the summary prompt leaves no room for it.');
    return shorter;
  }

  async summarize(transcript, meta, { onProgress } = {}) {
    const instructions = this.instructionsFor(meta);
    if (transcript.length <= TRANSCRIPT_CHUNK_SIZE && estimateTokens(transcript) <= transcriptRoom(instructions, NOTES_TOKENS)) {
      onProgress?.({ stage: 'chunks', total: 1, overviewTotal: 0 });
      const started = performance.now();
      const notes = await this.structuredNotes(`${instructions}\n\nTranscript:\n${transcript}${languageReminder(meta.summaryLanguage)}`, NOTES_TOKENS, meta.summaryLanguage);
      onProgress?.({ durationMs: Math.round(performance.now() - started) });
      return notes;
    }

    // Keep each request inside the context window and retain the detailed notes
    // from every excerpt without asking the model to generate them a second time.
    const chunks = splitText(transcript, {
      maxChars: TRANSCRIPT_CHUNK_SIZE, maxTokens: transcriptRoom(`${instructions}\n${PART_RULES}`, PART_TOKENS),
    });
    onProgress?.({ stage: 'chunks', total: chunks.length, overviewTotal: overviewRequests(chunks.length) });
    const parts = [];
    for (const [index, chunk] of chunks.entries()) {
      const started = performance.now();
      parts.push(await this.structuredNotes(
        `${instructions}\n\n${PART_RULES}\n\nTranscript part ${index + 1} of ${chunks.length}:\n${chunk}${languageReminder(meta.summaryLanguage)}`,
        PART_TOKENS, meta.summaryLanguage,
      ));
      onProgress?.({ durationMs: Math.round(performance.now() - started) });
    }
    const tldr = await this.combineOverviews(parts, meta, onProgress);
    return combineNotes(parts, { title: await this.titleFor(parts, tldr, meta.summaryLanguage), tldr });
  }

  // A custom summary prompt may leave titles out; then the notes get none.
  async titleFor(parts, tldr, language) {
    const fallback = parts.find((part) => part.title)?.title ?? '';
    if (!fallback || !tldr) return fallback;
    return titleFromOverview(tldr, {
      language, fallback,
      ask: async (prompt) => (await this.chat(prompt, this.generation(TITLE_TOKENS, { temperature: 0.1 }))).message?.content ?? '',
    });
  }

  // `answerChars`: how long the answer may become, for more than a short one.
  async ask(prompt, { answerChars } = {}) {
    const tokens = Math.max(FREE_TEXT_TOKENS, Math.ceil((answerChars ?? 0) * TOKENS_PER_CHAR));
    const body = await this.chat(prompt, this.generation(tokens, answerChars ? { window: windowFor(prompt, tokens) } : {}));
    if (body.done_reason === 'length') throw new Error('Ollama reached its output limit.');
    return stripThinking(body.message?.content ?? '');
  }
}
