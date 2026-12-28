import { afterEach, beforeEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// jsdom does no layout, so it has no scrolling.
Element.prototype.scrollIntoView = () => {};

// The router makes a Request per navigation. Node's Request refuses the signal
// of jsdom's AbortController, and nothing here loads data through the router.
const NodeRequest = globalThis.Request;
globalThis.Request = class extends NodeRequest {
  constructor(input, { signal: _signal, ...init } = {}) { super(input, init); }
};

beforeEach(() => {
  // Tests mock the requests they expect; nothing may reach a real network.
  vi.stubGlobal('fetch', vi.fn((url) => Promise.reject(new Error(`Unexpected request: ${url}`))));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});
