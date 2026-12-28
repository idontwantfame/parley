import { describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import Setup from '../src/pages/Setup.jsx';
import { advance, deferred, httpError, mockApi, renderPage, settle, systemStatus } from './helpers.jsx';

const baseConfig = {
  summarizerProvider: 'gemini', summarizerModel: 'gemini-model', summarizerFallbackProvider: null, summarizerFallbackModel: '',
  summaryPrompt: null, overviewPrompt: null, ollamaThink: false, sttProvider: 'sidecar', sttModel: null, whisperModel: 'small',
  language: 'auto', summaryLanguage: 'auto', notesChannelId: null, useThread: true, botNickname: null, autoJoin: false,
  autoJoinMinPeople: 2, autoJoinChannelIds: null, keepAudio: false, sharedMicUserIds: [],
};
const settings = (config = {}, rest = {}) => ({
  config: { ...baseConfig, ...config },
  providers: [{ provider: 'gemini', ok: true }, { provider: 'openai', ok: false }, { provider: 'openrouter', ok: false }, { provider: 'ollama', ok: true }],
  sttProviders: [{ provider: 'sidecar', label: 'Local', ok: true, models: [] }],
  channels: [], voiceChannels: [], secrets: { gemini: true }, defaultModels: { ollama: 'llama' },
  defaultSummaryPrompt: 'Summarize.', defaultOverviewPrompt: 'Recap.', ...rest,
});

// Saves are kept like the server does: the reply holds the new configuration.
async function openSettings({ data = settings(), admin = true, ...calls } = {}) {
  let { config } = data;
  const api = mockApi({
    config: async () => ({ ...data, config }),
    saveConfig: async (_g, patch) => {
      const { provider, model, ...rest } = patch;
      config = { ...config, ...rest, ...(provider ? { summarizerProvider: provider, summarizerModel: model } : {}) };
      return { ok: true, config };
    },
    vocabulary: async () => ({ vocabulary: '' }), speakerNames: async () => [], importCapability: async () => ({ available: true }),
    providerModels: async () => ({ source: 'live', models: [] }),
    ...calls,
  }, { isAdmin: admin });
  await renderPage(<Setup />);
  return api;
}
const summarizer = () => screen.getByRole('heading', { name: 'Summarizer' }).closest('section');
const pickProvider = (value) => settle(() => fireEvent.change(
  within(summarizer()).getByRole('group', { name: 'Provider' }).querySelector('select'), { target: { value } }));

describe('the provider key field', () => {
  test('starts empty when another provider is chosen', async () => {
    const data = settings({ summarizerProvider: 'openai' }, { secrets: {} });
    const api = await openSettings({ data });
    fireEvent.click(within(summarizer()).getByRole('button', { name: 'Add key' }));
    fireEvent.change(screen.getByLabelText('openai API key'), { target: { value: 'typed-for-openai' } });
    await pickProvider('openrouter');
    expect(screen.getByLabelText('openrouter API key').value).toBe('');
    expect(api.saveConfig).not.toHaveBeenCalled();
  });

  test('opens by itself for a provider without a key', async () => {
    await openSettings();
    await pickProvider('openai');
    expect(screen.getByLabelText('openai API key')).toBeTruthy();
  });
});

describe('the bot name', () => {
  const field = () => screen.getByRole('textbox', { name: 'Bot name' });
  const saveName = (value) => settle(() => {
    fireEvent.change(field(), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
  });

  test('keeps the message when Discord refuses the name', async () => {
    await openSettings({ saveConfig: async (_g, { botNickname }) => ({ config: { ...baseConfig, botNickname }, nicknameError: 'Missing Permissions' }) });
    await saveName('Scribe');
    expect(screen.getByText(/Discord didn't apply it: Missing Permissions/)).toBeTruthy();
    expect(field().value).toBe('Scribe');
  });

  test('shows the name as the server stored it', async () => {
    await openSettings({ saveConfig: async () => ({ config: { ...baseConfig, botNickname: 'Stored name' } }) });
    await saveName('  typed name  ');
    expect(field().value).toBe('Stored name');
  });

  test('keeps a name that is still being typed when another setting is saved', async () => {
    await openSettings();
    fireEvent.change(field(), { target: { value: 'Half typed' } });
    await settle(() => fireEvent.click(screen.getByRole('checkbox', { name: /Auto-join voice/ })));
    expect(field().value).toBe('Half typed');
  });

  test('keeps what is typed while the name is being saved', async () => {
    const reply = deferred();
    await openSettings({ saveConfig: () => reply.promise });
    await saveName('First');
    fireEvent.change(field(), { target: { value: 'Second' } });
    await settle(() => reply.resolve({ config: { ...baseConfig, botNickname: 'First' } }));
    expect(field().value).toBe('Second');
  });

  test('stays as typed when it could not be saved', async () => {
    await openSettings({ saveConfig: async () => { throw httpError(400, 'Too long.'); } });
    await saveName('Refused name');
    expect(screen.getByText('Too long.')).toBeTruthy();
    expect(field().value).toBe('Refused name');
  });

  test('can be cleared', async () => {
    const api = await openSettings({ data: settings({ botNickname: 'Scribe' }) });
    await saveName('');
    expect(api.saveConfig).toHaveBeenCalledWith('g1', { botNickname: null });
    expect(field().value).toBe('');
  });
});

test('the models of the previous provider cannot be picked while the new list loads', async () => {
  const models = deferred();
  await openSettings({ providerModels: async (p) => (p === 'gemini' ? { source: 'live', models: [{ id: 'gemini-model' }, { id: 'gemini-other' }] } : models.promise) });
  await pickProvider('ollama');
  fireEvent.focus(within(summarizer()).getAllByRole('combobox', { name: '' }).find((el) => el.tagName === 'INPUT'));
  expect(screen.queryByRole('option', { name: 'gemini-other' })).toBeNull();
  await settle(() => models.resolve({ source: 'live', models: [{ id: 'llama' }] }));
  expect(screen.getByRole('option', { name: 'llama' })).toBeTruthy();
});

describe('the message after saving', () => {
  const toggle = () => settle(() => fireEvent.click(screen.getByRole('checkbox', { name: /Auto-join voice/ })));

  test('an error stays until the next action', async () => {
    vi.useFakeTimers();
    let failing = true;
    await openSettings({ saveConfig: async (_g, patch) => {
      if (failing) throw httpError(400, 'Choose a text channel.');
      return { config: { ...baseConfig, ...patch } };
    } });
    await toggle();
    await advance(60_000);
    expect(screen.getByText('Choose a text channel.')).toBeTruthy();
    failing = false;
    await toggle();
    expect(screen.queryByText('Choose a text channel.')).toBeNull();
    expect(screen.getByText('Saved')).toBeTruthy();
  });

  test('"Saved" still goes away by itself', async () => {
    vi.useFakeTimers();
    await openSettings();
    await toggle();
    expect(screen.getByText('Saved')).toBeTruthy();
    await advance(3000);
    expect(screen.queryByText('Saved')).toBeNull();
  });

  test('an error that follows a success is not cleared by its timer', async () => {
    vi.useFakeTimers();
    let failing = false;
    await openSettings({ saveConfig: async (_g, patch) => {
      if (failing) throw httpError(400, 'Choose a text channel.');
      return { config: { ...baseConfig, ...patch } };
    } });
    await toggle();
    failing = true;
    await advance(1000);
    await toggle();
    await advance(5000);
    expect(screen.getByText('Choose a text channel.')).toBeTruthy();
  });
});

describe('a sidecar that Parley does not manage', () => {
  const external = (sidecar) => openSettings({ systemStatus: async () => systemStatus({
    sidecar: { managed: false, state: 'stopped', running: false, url: 'http://sidecar:8000', ...sidecar } }) });

  test('shows that transcription runs on the slow CPU', async () => {
    await external({ device: 'cpu', model: 'small', batchSize: 8 });
    expect(screen.getByTitle('STT on cpu (small · batch 8)')).toBeTruthy();
    expect(screen.getByText(/transcription is roughly 7x slower than GPU/)).toBeTruthy();
  });

  test('shows the GPU without a warning', async () => {
    await external({ device: 'cuda', model: 'small' });
    expect(screen.getByTitle('STT on cuda (small)').textContent).toContain('GPU');
    expect(screen.queryByText(/roughly 7x slower/)).toBeNull();
  });

  test('shows no badge while the device is unknown', async () => {
    await external({ device: null });
    expect(screen.getByText(/managed outside this process/)).toBeTruthy();
    expect(screen.queryByTitle(/^STT on/)).toBeNull();
  });
});

describe('the Discord connection', () => {
  test('offers members no controls that the server refuses', async () => {
    await openSettings({ admin: false });
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit credentials' })).toBeNull();
  });

  test('keeps them for admins', async () => {
    await openSettings();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Edit credentials' })).toBeTruthy();
  });
});
