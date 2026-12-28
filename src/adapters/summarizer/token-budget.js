// How much text fits a model's context window. Tokens are estimated from the
// characters, on the high side: a part that is smaller than needed costs one
// more request, one that is too large loses text without a message.
const TOKENS_PER_ASCII = 0.4;       // English needs about 0.25
const TOKENS_PER_LETTER = 0.6;      // accented Latin, Greek, Cyrillic, Hebrew
const TOKENS_PER_OTHER = 1;         // Chinese, Japanese, Korean, Arabic, emoji…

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

/** `text` in consecutive parts within both limits, cut at line ends where possible. */
export function splitText(text, limits) {
  const parts = [];
  for (let start = 0; start < text.length;) {
    const limit = reach(text, start, limits);
    const newline = text.lastIndexOf('\n', limit - 1);
    let end = limit < text.length && newline > start + (limit - start) / 2 ? newline + 1 : limit;
    const cutsPair = /^[\uD800-\uDBFF]$/.test(text[end - 1]) && end < text.length;
    if (cutsPair) end += end - 1 > start ? -1 : 1;
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}
