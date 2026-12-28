import { expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import App from '../src/App.jsx';
import { ThemeProvider } from '../src/ThemeContext.jsx';
import { mockApi, settle } from './helpers.jsx';

test('a crash outside a page shows the reload card, not an error page of the router', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {}); // React reports the crash there
  mockApi({ guilds: async () => [{ id: 'g1', name: { not: 'text' } }], commands: async () => ({ commands: [] }) });
  render(<ThemeProvider><App /></ThemeProvider>);
  await settle();
  expect(screen.getByRole('alert').textContent).toContain('Something went wrong');
  expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
});

test('an address that does not exist shows the not-found page inside the layout', async () => {
  window.history.replaceState(null, '', '/no/such/page');
  mockApi();
  render(<ThemeProvider><App /></ThemeProvider>);
  expect(await screen.findByText(/not found/i)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Action items' })).toBeTruthy();
});
