import {
  entersState as voiceEntersState, VoiceConnectionStatus, VoiceConnectionDisconnectReason,
} from '@discordjs/voice';

// How long a Disconnected connection gets to START reconnecting (Signalling /
// Connecting) — per @discordjs/voice guidance this tells a region move or blip
// from a kick — and then how long it gets to actually reach Ready again.
export const RECONNECT_START_MS = 5_000;
export const RECONNECT_READY_MS = 20_000;

/**
 * Resolve 'ready' when a Disconnected connection recovers, 'gone' when it never
 * starts reconnecting, or 'stuck' when it starts but doesn't reach Ready in
 * time (otherwise a meeting could sit in 'recording' with no audio forever).
 */
export async function waitForReconnect(connection, {
  entersState = voiceEntersState, startMs = RECONNECT_START_MS, readyMs = RECONNECT_READY_MS,
} = {}) {
  try {
    await Promise.race([
      entersState(connection, VoiceConnectionStatus.Signalling, startMs),
      entersState(connection, VoiceConnectionStatus.Connecting, startMs),
    ]);
  } catch {
    return 'gone';
  }
  try {
    await entersState(connection, VoiceConnectionStatus.Ready, readyMs);
    return 'ready';
  } catch {
    return 'stuck';
  }
}

// Delays between rejoin attempts; the last one repeats for as long as it takes.
export const REJOIN_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000, 30_000];

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function reaches(connection, status, ms, entersState) {
  try {
    await entersState(connection, status, ms);
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep a meeting's Disconnected connection in its channel. A meeting is one
 * continuous recording until someone ends it, so when the library does not
 * recover by itself (a dropped gateway session, a kick, a voice server that
 * went away), rejoin the same channel with backoff — with no attempt limit —
 * while `shouldContinue()` holds. Resolves 'ready' once the connection is
 * Ready again, or 'ended' when the meeting is over or the connection was
 * destroyed. `onRejoin(attempt)` runs before each rejoin.
 */
export async function keepConnected(connection, {
  shouldContinue, onRejoin = () => {}, entersState = voiceEntersState, sleep = delay,
  backoffMs = REJOIN_BACKOFF_MS, startMs = RECONNECT_START_MS, readyMs = RECONNECT_READY_MS,
}) {
  if (await waitForReconnect(connection, { entersState, startMs, readyMs }) === 'ready') return 'ready';
  const live = () => connection.state.status !== VoiceConnectionStatus.Destroyed && shouldContinue();
  for (let attempt = 1; live(); attempt++) {
    onRejoin(attempt);
    if (connection.rejoin() && await reaches(connection, VoiceConnectionStatus.Ready, readyMs, entersState)) {
      return 'ready';
    }
    if (!live()) break;
    await sleep(backoffMs[Math.min(attempt, backoffMs.length) - 1]);
  }
  return 'ended';
}

/** Plain-words reason for a Disconnected state, for the log. */
export function describeDisconnect({ reason, closeCode } = {}) {
  switch (reason) {
    case VoiceConnectionDisconnectReason.WebSocketClose:
      return `the voice server closed the connection (code ${closeCode ?? 'unknown'})`;
    case VoiceConnectionDisconnectReason.AdapterUnavailable:
      return 'the Discord gateway was unavailable';
    case VoiceConnectionDisconnectReason.EndpointRemoved:
      return 'Discord removed the voice server';
    case VoiceConnectionDisconnectReason.Manual:
      return 'it was disconnected manually';
    default:
      return 'an unknown reason';
  }
}
