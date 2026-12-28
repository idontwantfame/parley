import { describe, expect, test } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import ActionItems from '../src/pages/ActionItems.jsx';
import { deferred, httpError, mockApi, renderPage, settle } from './helpers.jsx';

const item = (id, task, name) => ({ id, task, done: 0, meeting_id: 1, created_at: '2026-03-01T10:00:00.000Z', assignees: [{ userId: name, name }] });
const items = [item(1, 'Write the plan', 'Member A'), item(2, 'Write a plan', 'Member A'), item(3, 'Order lunch', 'Member B')];

async function openItems(calls = {}) {
  const api = mockApi({ todos: async () => items, people: async () => [], ...calls });
  await renderPage(<ActionItems />);
  return api;
}
const select = (task) => fireEvent.click(screen.getByRole('checkbox', { name: `Select ${task}` }));

describe('merging duplicates', () => {
  test('leaves out selected items that a filter hides', async () => {
    const api = await openItems({ mergeTodos: async () => ({}) });
    fireEvent.click(screen.getByRole('button', { name: 'Merge duplicates' }));
    ['Write the plan', 'Write a plan', 'Order lunch'].forEach(select);
    expect(screen.getByRole('button', { name: 'Merge 3' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^MA\s*Member A/ }));
    await settle(() => fireEvent.click(screen.getByRole('button', { name: /^Merge \d/ })));
    expect(api.mergeTodos).toHaveBeenCalledWith([1, 2]);
  });

  test('counts only what can be seen and says what is left out', async () => {
    await openItems();
    fireEvent.click(screen.getByRole('button', { name: 'Merge duplicates' }));
    ['Write the plan', 'Order lunch'].forEach(select);
    fireEvent.click(screen.getByRole('button', { name: /^MB\s*Member B/ }));
    expect(screen.getByRole('button', { name: 'Merge' }).disabled).toBe(true);
    expect(screen.getByText(/1 selected item is hidden by the filter and won't be merged/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Everyone/ }));
    expect(screen.getByRole('button', { name: 'Merge 2' }).disabled).toBe(false);
  });
});

describe('undoing a deletion', () => {
  const remove = () => settle(() => fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]));

  test('can be tried again after an error', async () => {
    let failing = true;
    const api = await openItems({ deleteTodo: async () => ({}), restoreTodo: async () => { if (failing) throw httpError(500, 'No connection.'); return {}; } });
    await remove();
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Undo' })));
    expect(screen.getByRole('alert').textContent).toBe('No connection.');
    failing = false;
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Undo' })));
    expect(api.restoreTodo).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('sends one request for a double click', async () => {
    const reply = deferred();
    const api = await openItems({ deleteTodo: async () => ({}), restoreTodo: () => reply.promise });
    await remove();
    const undo = screen.getByRole('button', { name: 'Undo' });
    await settle(() => { fireEvent.click(undo); fireEvent.click(undo); });
    await settle(() => reply.resolve({}));
    expect(api.restoreTodo).toHaveBeenCalledTimes(1);
  });
});
