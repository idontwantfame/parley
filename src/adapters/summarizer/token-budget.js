// How much text fits a model's context window. Tokens are estimated from the
// characters, on the high side: a part that is smaller than needed costs one
// more request, one that is too large loses text without a message.
const TOKENS_PER_ASCII = 0.4;       // English needs about 0.25
const TOKENS_PER_LETTER = 0.6;      // accented Latin, Greek, Cyrillic, Hebrew
const TOKENS_PER_OTHER = 1;         // Chinese, Japanese, Korean, Arabic, emoji…
const SHORT_TAIL = 1 / 3;           // of the part before it

function tokensOf(code) {
  if (code < 0x80) return TOKENS_PER_ASCII;
  return code < 0x600 ? TOKENS_PER_LETTER : TOKENS_PER_OTHER;
}

export function estimateTokens(text) {
  let tokens = 0;
  for (let i = 0; i < text.length; i++) tokens += tokensOf(text.charCodeAt(i));
  return Math.ceil(tokens);
}

// Where text starting at `start` must end to stay within both limits.
function reach(text, start, { maxChars, maxTokens }) {
  const limit = Math.min(start + maxChars, text.length);
  let tokens = 0;
  for (let i = start; i < limit; i++) {
    tokens += tokensOf(text.charCodeAt(i));
    if (tokens > maxTokens) return Math.max(i, start + 1);
  }
  return limit;
}

// The end of a part that starts at `start` and may reach `limit`: a line end in
// its second half, else `limit`, never between the halves of one character.
function cutAt(text, start, limit) {
  const newline = text.lastIndexOf('\n', limit - 1);
  const end = limit < text.length && newline > start + (limit - start) / 2 ? newline + 1 : limit;
  const cutsPair = /^[\uD800-\uDBFF]$/.test(text[end - 1]) && end < text.length;
  if (!cutsPair) return end;
  return end - 1 > start ? end - 1 : end + 1;
}

// A last part of a few lines tells a model too little: it fills the notes with
// something else it was given. It is shared evenly with the part before it.
function shareShortTail(parts, limits) {
  if (parts.length < 2) return parts;
  const [before, last] = parts.slice(-2);
  if (last.length >= before.length * SHORT_TAIL) return parts;
  const text = before + last;
  const end = cutAt(text, 0, Math.ceil(text.length / 2));
  const halves = [text.slice(0, end), text.slice(end)];
  const fits = halves.every((half) => reach(half, 0, limits) === half.length);
  return fits ? [...parts.slice(0, -2), ...halves] : parts;
}

/** `text` in consecutive parts within both limits, cut at line ends where possible. */
export function splitText(text, limits) {
  const parts = [];
  for (let start = 0; start < text.length;) {
    const end = cutAt(text, start, reach(text, start, limits));
    parts.push(text.slice(start, end));
    start = end;
  }
  return shareShortTail(parts, limits);
}
