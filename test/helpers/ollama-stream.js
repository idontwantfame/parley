// A streamed Ollama /api/chat reply as fetch would return it: NDJSON with the
// content split over a few lines, then the final done line.
export function ollamaNdjson({ message = {}, done_reason = 'stop', ...rest } = {}) {
  const content = message.content ?? '';
  const middle = Math.ceil(content.length / 2);
  const pieces = [content.slice(0, middle), content.slice(middle)].filter(Boolean);
  const lines = [
    ...pieces.map((piece) => ({ message: { role: 'assistant', content: piece }, done: false })),
    { message: { role: 'assistant', content: '' }, done: true, done_reason, ...rest },
  ];
  return lines.map((line) => `${JSON.stringify(line)}\n`).join('');
}

/** A fetchImpl answering every request with `body` streamed. */
export const ollamaReply = (body) => async () => new Response(ollamaNdjson(body));
