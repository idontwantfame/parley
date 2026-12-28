import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../src/App.jsx';
import { SystemProvider } from '../src/SystemContext.jsx';
import Onboarding from '../src/pages/Onboarding.jsx';
import { ThemeProvider } from '../src/ThemeContext.jsx';
import { deferred, meetingData, mockApi, settle, systemStatus } from './helpers.jsx';

// The whole app, because leaving the page is the router's business.
async function startUpload() {
  window.history.replaceState(null, '', '/commands');
  const upload = deferred();
  let signal;
  mockApi({
    commands: async () => ({ commands: [] }),
    config: async () => ({ config: {}, channels: [] }),
    importCapability: async () => ({ available: true, speakerDetection: false }),
    importRecording: (_g, _file, _params, options) => { signal = options.signal; return upload.promise; },
    meeting: async () => meetingData(),
    meetings: async () => [],
  });
  render(<ThemeProvider><App /></ThemeProvider>);
  await settle();
  await goto('Meetings');
  // Pages load on demand, so the first visit of each takes a moment.
  const importLink = await screen.findByRole('link', { name: 'Import recording' });
  await settle(() => fireEvent.click(importLink));
  await screen.findByText('Import a recording');
  const file = new File(['sound'], 'talk.mp3', { type: 'audio/mpeg' });
  fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [file] } });
  await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Import and transcribe' })));
  expect(screen.getByText(/Uploading/)).toBeTruthy();
  return { upload, aborted: () => signal.aborted };
}
const goto = (name) => settle(() => fireEvent.click(screen.getByRole('link', { name })));
const closeTab = () => {
  const event = new Event('beforeunload', { cancelable: true });
  act(() => { window.dispatchEvent(event); });
  return event.defaultPrevented;
};

let confirm;
beforeEach(() => { confirm = vi.spyOn(window, 'confirm').mockReturnValue(false); });
afterEach(() => { confirm.mockRestore(); });

describe('leaving the import page during an upload', () => {
  test('asks first, and staying keeps the upload running', async () => {
    const { aborted } = await startUpload();
    await goto('Analytics');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Uploading/)).toBeTruthy();
    expect(window.location.pathname).toBe('/import');
    expect(aborted()).toBe(false);
  });

  test('cancels the upload once confirmed', async () => {
    const { aborted } = await startUpload();
    confirm.mockReturnValue(true);
    await goto('Commands');
    expect(await screen.findByRole('heading', { name: 'Commands' })).toBeTruthy();
    expect(aborted()).toBe(true);
  });

  test('also asks for the Back button', async () => {
    const { aborted } = await startUpload();
    window.history.back();
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/Uploading/)).toBeTruthy();
    expect(aborted()).toBe(false);
  });

  test('also asks when the tab is closed', async () => {
    const { upload } = await startUpload();
    expect(closeTab()).toBe(true);
    await settle(() => upload.reject(new Error('The disk is full.')));
    expect(closeTab()).toBe(false);
  });

  test('a finished upload opens the meeting without a question', async () => {
    const { upload } = await startUpload();
    await settle(() => upload.resolve({ meetingId: 5 }));
    expect(await screen.findByRole('heading', { name: 'Weekly planning' })).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
    await goto('Commands');
    expect(confirm).not.toHaveBeenCalled();
  });
});

test('the setup page does not promise that only this computer reaches the dashboard', async () => {
  mockApi({ systemStatus: async () => systemStatus({ bot: { state: 'stopped', hasCreds: false } }) });
  render(<SystemProvider><Onboarding /></SystemProvider>);
  await settle();
  expect(screen.queryByText(/binds to localhost only/)).toBeNull();
  expect(screen.getByText('WEB_UI_HOST')).toBeTruthy();
});
