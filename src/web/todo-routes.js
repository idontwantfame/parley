// src/web/todo-routes.js
// Action items: the reassign picker's people list and the admin-only edit,
// delete (soft, with restore) and merge routes. The read-only lists live in
// api.js next to the other guild lists.
import { requireAdmin } from './auth.js';
import { TODO_MERGE_MAX, todoPatchOf } from './api-input.js';

const TODO_ERROR_STATUS = { INVALID: 400, NOT_FOUND: 404, DUPLICATE: 409 };

// A db error with a known code becomes its status; anything else is rethrown.
function sendTodoError(res, e) {
  const status = TODO_ERROR_STATUS[e.code];
  if (!status) throw e;
  res.status(status).json({ error: e.message });
}

export function mountTodoRoutes(r, { db }) {
  // People who attended this server's meetings, for the reassign picker.
  r.get('/guilds/:g/people', (req, res) => {
    res.json(db.listPeople(req.params.g));
  });

  // Edit an action item: any of { done, task, assignees }.
  r.patch('/todos/:id', requireAdmin, (req, res) => {
    const { patch, error } = todoPatchOf(req.body);
    if (error) return res.status(400).json({ error });
    try {
      const todo = db.updateTodo(Number(req.params.id), patch);
      if (!todo) return res.status(404).json({ error: 'Action item not found.' });
      res.json({ ok: true, todo });
    } catch (e) { sendTodoError(res, e); }
  });

  // Soft delete: the item can be restored, and a re-summarize won't bring it back.
  r.delete('/todos/:id', requireAdmin, (req, res) => {
    if (!db.deleteTodo(Number(req.params.id))) return res.status(404).json({ error: 'Action item not found.' });
    res.json({ ok: true });
  });

  r.post('/todos/:id/restore', requireAdmin, (req, res) => {
    if (!db.restoreTodo(Number(req.params.id))) return res.status(404).json({ error: 'Action item not found.' });
    res.json({ ok: true, todo: db.getTodo(Number(req.params.id)) });
  });

  // Fold duplicates into the oldest of `ids`.
  r.post('/todos/merge', requireAdmin, (req, res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length > TODO_MERGE_MAX) {
      return res.status(400).json({ error: `ids must be a list of up to ${TODO_MERGE_MAX} action items.` });
    }
    try {
      res.json({ ok: true, todo: db.mergeTodos(ids) });
    } catch (e) { sendTodoError(res, e); }
  });
}
