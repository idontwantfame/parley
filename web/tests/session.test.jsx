import { describe, expect, test } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import App from '../src/App.jsx';
import Account from '../src/pages/Account.jsx';
import Login from '../src/pages/Login.jsx';
import { AuthProvider } from '../src/AuthContext.jsx';
import { ThemeProvider } from '../src/ThemeContext.jsx';
import { httpError, mockApi, renderPage, settle } from './helpers.jsx';

async function openApp(url, calls) {
  window.history.replaceState(null, '', url);
  const api = mockApi({ commands: async () => ({ commands: [] }), ...calls });
  render(<ThemeProvider><App /></ThemeProvider>);
  await settle();
  return api;
}

describe('a failed sign-out', () => {
  const logout = async () => { throw httpError(503, 'The server is restarting.'); };

  test('is reported, and the user can try again', async () => {
    const api = await openApp('/commands', { logout });
    fireEvent.click(screen.getByRole('button', { name: 'Account menu' }));
    await settle(() => fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' })));
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn't sign you out, so you are still signed in: The server is restarting\./);
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
    expect(api.logout).toHaveBeenCalledTimes(2);
  });

  test('is also reported on the page that asks for a new password', async () => {
    await openApp('/', { logout, me: async () => ({ user: { id: 1, username: 'tester', isAdmin: true, mustChangePassword: true } }) });
    await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Sign out' })));
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn't sign you out/);
  });
});

test('a list of users that loads again clears the earlier error', async () => {
  let failing = true;
  mockApi({
    users: async () => { if (failing) throw httpError(500, 'Database is busy.'); return { users: [{ id: 2, username: 'second-user' }] }; },
    createUser: async () => ({}), authSettings: () => new Promise(() => {}),
  });
  await renderPage(<Account />);
  expect(screen.getByText('Database is busy.')).toBeTruthy();
  failing = false;
  fireEvent.click(screen.getByRole('button', { name: 'Add user' }));
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'second-user' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'long enough' } });
  await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Create user' })));
  expect(screen.queryByText('Database is busy.')).toBeNull();
  expect(screen.getByText('second-user')).toBeTruthy();
});

describe('single sign-on', () => {
  async function ssoLink(url) {
    window.history.replaceState(null, '', url);
    mockApi({ me: async () => ({ user: null, sso: { enabled: true, label: 'Company sign-in' } }) });
    render(<AuthProvider><Login /></AuthProvider>);
    await settle();
    const href = screen.getByRole('link', { name: 'Company sign-in' }).getAttribute('href');
    return new URL(href, window.location.origin).searchParams.get('returnTo');
  }

  test('returns to the transcript line that was linked', async () => {
    expect(await ssoLink('/meetings/5?view=full#line-12')).toBe('/meetings/5?view=full#line-12');
  });

  test('still does after a failed attempt', async () => {
    expect(await ssoLink('/meetings/5?authError=state_mismatch#line-12')).toBe('/meetings/5#line-12');
  });
});
