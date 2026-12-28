// The dashboard's "ask" and "recap" requests. Each one sends a large prompt to
// the configured model, so they share the limits of the Discord commands.
import { createQuestionLimit } from '../campaign/question-limit.js';

/** respond(req, res, answer): send what `answer()` resolves to, or the reason why not. */
export function createQuestionDesk({ limit = createQuestionLimit() } = {}) {
  return async function respond(req, res, answer) {
    const question = limit.start(req.user?.id ?? 'dashboard');
    if (question.refused) return res.status(429).json({ error: question.refused });
    try {
      return res.json(await answer());
    } catch (e) {
      return res.status(502).json({ error: e.userMessage || e.message });
    } finally {
      question.end(); // not when the client leaves: the model still works on it then
    }
  };
}
