// src/bot.js
// All Discord bot wiring. Exported as startBot() so it can be launched lazily —
// the web UI boots first (even with no credentials) and starts the bot once the
// user connects their Discord app. Returns the live client + meeting manager.
//
// One meeting per guild: Discord lets a bot sit in a single voice channel per
// guild and @discordjs/voice keeps one connection per guild, so joins, stops and
// connection teardown are all scoped to the guild's one recording.
import { Client, GatewayIntentBits, ChannelType } from 'discord.js';
import { VoiceConnectionStatus } from '@discordjs/voice';
import { config, validateEnv } from './config/env.js';
import { getGuildConfig } from './store/config.js';
import { deployCommands, clearGlobalCommands } from './commands/deploy.js';
import { MeetingManager } from './voice/meeting-manager.js';
import { TrackRegistry, attachCapture } from './voice/capture.js';
import { connectToChannel, missingVoicePermission } from './voice/connect.js';
import { keepConnected, describeDisconnect } from './voice/reconnect.js';
import { GuildVoiceGate, AUTO_LEAVE_GRACE_MS } from './voice/guild-voice-gate.js';
import { createFinalizer } from './pipeline/finalize.js';
import { shouldAutoJoin, shouldAutoLeave, botMovedAway } from './voice/decisions.js';
import { nicknameFor } from './voice/nickname.js';
import { createInteractionHandler } from './commands/handlers.js';
import { postNotes, recordingBrokenNotice } from './delivery/post.js';

// Minimal, non-privileged intents (MessageContent would fail login). Mentions
// are off by default for EVERY message: notes, LLM answers, transcripts and
// error text are posted verbatim and must never ping @everyone/@here or roles.
export const CLIENT_OPTIONS = {
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  allowedMentions: { parse: [] },
};

const REC_SIGN_MISSING = '🔴 I am recording this voice channel. I could not add [REC] to my name; please give me the Change Nickname permission.';

// The parts that talk to Discord can be replaced, so tests run without it.
export function startBot({
  db, audioRoot, client = new Client(CLIENT_OPTIONS), connect = connectToChannel,
  registerCommands = deployCommands, clearCommands = clearGlobalCommands,
}) {
  validateEnv({
    DISCORD_TOKEN: config.discordToken,
    DISCORD_CLIENT_ID: config.discordClientId,
  });

  // Verbose voice-lifecycle logging (gateway raw packets, [vSU]/[voice]/[join]
  // traces) is noisy in production; gate it behind DEBUG_VOICE=1. Errors,
  // warnings, and the meaningful lifecycle lines (Started/Stopping, Logged in)
  // stay on unconditionally.
  const DEBUG_VOICE = process.env.DEBUG_VOICE === '1';
  const debugLog = (...args) => { if (DEBUG_VOICE) console.log(...args); };

  // Always have an 'error' listener: an EventEmitter 'error' without one throws.
  client.on('error', (err) => console.error('[discord] client error:', err.message));
  client.on('raw', (packet) => {
    if (!DEBUG_VOICE) return;
    if (packet.t === 'VOICE_STATE_UPDATE' || packet.t === 'VOICE_SERVER_UPDATE') {
      console.log(`[gateway] ${packet.t}:`, JSON.stringify(packet.d).substring(0, 200));
    }
  });

  const manager = new MeetingManager({
    db, audioRoot,
    startCapture: ({ meetingId, connection, guild, audioDir }) => {
      const registry = new TrackRegistry();
      const { stopAll } = attachCapture({
        connection, guild, audioDir, registry, meetingId,
        // Record latecomers the moment they first speak (INSERT OR IGNORE keeps
        // it idempotent), so attendees isn't limited to the start snapshot.
        onSpeaker: (userId, displayName) => db.addAttendee(meetingId, userId, displayName),
        onBroken: () => sendNotice(db.getMeeting(meetingId).channel_id, recordingBrokenNotice(meetingId)),
      });
      return { registry, stopAll };
    },
    finalize: (meetingId, tracks, session) => finalizeMeeting(meetingId, tracks, session),
  });
  const gate = new GuildVoiceGate();
  const finalizingLostConnections = new Set(); // "guildId:channelId" — guards against stopping a lost session twice
  let accepting = true; // false once the controller starts shutting the bot down

  // Resolves whether the notice arrived.
  async function sendNotice(channelId, content) {
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel) throw new Error('unknown channel');
      await channel.send(content);
      return true;
    } catch (e) {
      console.warn(`Notice in channel ${channelId} not sent: ${e.message}`);
      return false;
    }
  }

  const finalizeMeeting = createFinalizer({
    db,
    post: ({ meeting, cfg, notes, talktime }) => postNotes({ client, meeting, cfg, notes, talktime }),
    notify: sendNotice,
  });

  function humanCount(channel) {
    return channel.members.filter((m) => !m.user.bot).size;
  }
  // The guild's nickname for the bot: its configured name (Settings → Bot
  // name), with a "[REC] " prefix while recording so members can see it.
  function nicknameIn(guildId, recording) {
    const { botNickname } = getGuildConfig(db, guildId);
    return nicknameFor({ name: botNickname, recording }, config.recordingNickname);
  }
  async function setRecIndicator(guild, on) {
    try {
      await guild.members.me.setNickname(nicknameIn(guild.id, on));
      return true;
    } catch (e) {
      console.warn('Nickname change failed:', e.message);
      return false;
    }
  }
  // Members must be able to see that they are recorded: without the sign in the
  // bot's name, say it once in the voice channel's chat (or the notes channel).
  async function showRecording(channel) {
    if (await setRecIndicator(channel.guild, true)) return;
    if (await sendNotice(channel.id, REC_SIGN_MISSING)) return;
    const { notesChannelId } = getGuildConfig(db, channel.guild.id);
    if (notesChannelId) await sendNotice(notesChannelId, `<#${channel.id}>: ${REC_SIGN_MISSING}`);
  }
  // Apply the configured name now (recording-aware). Rejects with Discord's
  // reason (e.g. missing Change Nickname permission) so callers can report it.
  async function applyNickname(guildId) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild?.members.me) throw new Error('The bot is not in that server.');
    await guild.members.me.setNickname(nicknameIn(guildId, Boolean(manager.activeInGuild(guildId))));
  }
  // On connect / joining a server: apply a configured name. Servers without
  // one are left alone, so a nickname set by hand in Discord survives.
  function applyConfiguredNickname(guild) {
    if (!getGuildConfig(db, guild.id).botNickname) return;
    applyNickname(guild.id).catch((e) => console.warn(`Bot name for guild ${guild.id} not applied: ${e.message}`));
  }
  function destroyConnection(connection) {
    if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
  }

  // Shared "the meeting's voice connection is gone for real" path — used by the
  // Disconnected/Destroyed recovery below. Idempotent: no-op if the session
  // already isn't active, and the re-entrancy guard prevents two concurrent
  // callers (e.g. Disconnected-timeout racing a Destroyed event) from both
  // trying to finalize the same key at once.
  async function finalizeLostConnection(guildId, channelId, connection, reason) {
    const key = `${guildId}:${channelId}`;
    if (finalizingLostConnections.has(key)) return;
    // Nothing to finalize — or the channel is already recording again on a
    // newer connection, which this stale one must not end.
    if (manager.connectionOf(guildId, channelId) !== connection) return;
    finalizingLostConnections.add(key);
    console.warn(`[voice] ${reason} for ${key} — finalizing the in-progress meeting.`);
    try {
      await stopAndLeave(guildId, channelId);
    } catch (err) {
      console.error(`[voice] failed to finalize lost connection ${key}:`, err.message);
    } finally {
      finalizingLostConnections.delete(key);
    }
  }

  // Recovery for the connection that backs a live meeting. A meeting is one
  // continuous recording until /leave, auto-leave or shutdown ends it, so a
  // drop the library doesn't recover from by itself is answered by rejoining
  // the channel (keepConnected: backoff, no attempt limit). Speech during the
  // outage is lost, but the meeting is not split. Only a channel that no longer
  // exists (deleted, or the bot removed from the server) or that the bot may no
  // longer join ends it from here.
  function watchConnection(connection, guildId, channelId) {
    const key = `${guildId}:${channelId}`;
    const isLive = () => accepting && manager.connectionOf(guildId, channelId) === connection;
    const channelJoinable = () => {
      const channel = client.channels.cache.get(channelId);
      return Boolean(channel) && !missingVoicePermission(channel);
    };
    let recovering = false; // one rejoin loop per connection; a failed rejoin re-enters Disconnected
    connection.on(VoiceConnectionStatus.Disconnected, async (_oldState, newState) => {
      if (recovering) return;
      recovering = true;
      let outcome = 'ended';
      let rejoined = false;
      try {
        outcome = await keepConnected(connection, {
          shouldContinue: () => isLive() && channelJoinable(),
          onRejoin: (attempt) => {
            rejoined = true;
            const meetingId = manager.activeInGuild(guildId)?.meetingId;
            console.warn(attempt === 1
              ? `[voice] Lost the voice connection for ${key} (${describeDisconnect(newState)}); rejoining to keep meeting #${meetingId} going.`
              : `[voice] Rejoin attempt ${attempt} for ${key}.`);
          },
        });
      } catch (err) {
        console.error(`[voice] reconnecting ${key} failed:`, err.message);
      } finally {
        recovering = false;
      }
      if (outcome === 'ready') {
        if (rejoined) console.log(`[voice] Rejoined ${key}; the meeting continues.`);
        else debugLog(`[voice] reconnected ${key}`);
        return;
      }
      if (!isLive()) return; // ended by /leave, auto-leave or shutdown, which tear down the connection
      await finalizeLostConnection(guildId, channelId, connection, 'Voice channel is gone or no longer joinable');
      destroyConnection(connection);
    });
    // Safety net: torn down elsewhere (kicked, destroyed) without recovering.
    connection.on(VoiceConnectionStatus.Destroyed, async () => {
      await finalizeLostConnection(guildId, channelId, connection, 'Voice connection destroyed');
    });
  }

  function startMeeting(channel, connection) {
    const attendees = channel.members.filter((m) => !m.user.bot).map((m) => ({ id: m.id, displayName: m.displayName }));
    const meetingId = manager.start({ guildId: channel.guild.id, channelId: channel.id, channelName: channel.name, connection, guild: channel.guild, attendees });
    watchConnection(connection, channel.guild.id, channel.id);
    console.log(`[meeting] Started #${meetingId} in ${channel.name} with ${attendees.length} attendee(s)`);
    void showRecording(channel);
  }

  // Join `channel` and start recording. Resolves 'started' | 'cancelled' (a stop
  // arrived during the join window) | 'busy' (this guild is already joining).
  // Throws when the join or the capture start fails; the connection is then
  // destroyed and auto-join backs off from this channel for a while.
  async function joinAndStart(channel) {
    const guildId = channel.guild.id;
    const active = manager.activeInGuild(guildId);
    if (active?.channelId === channel.id) return 'started';
    if (active) throw new Error(`Already recording <#${active.channelId}> in this server.`);
    // A stop still flushing holds the guild's one connection; joining now would
    // reuse it, and the stop would then destroy it under the new meeting.
    if (gate.isLeaving(guildId) || !gate.tryBeginJoin(guildId, channel.id)) {
      debugLog(`[join] ${guildId} is busy (joining ${gate.joiningChannel(guildId)}, leaving ${gate.isLeaving(guildId)})`);
      return 'busy';
    }
    let connection = null;
    try {
      connection = await connect(channel, { botUser: client.user, debugLog });
      if (gate.isCancelled(guildId) || !accepting) {
        console.log(`[meeting] Join of ${channel.name} cancelled before recording started.`);
        destroyConnection(connection);
        return 'cancelled';
      }
      startMeeting(channel, connection);
      gate.clearFailure(guildId, channel.id);
      return 'started';
    } catch (err) {
      gate.recordFailure(guildId, channel.id);
      destroyConnection(connection); // a failed start must not keep a live connection + listeners
      throw err;
    } finally {
      gate.endJoin(guildId);
    }
  }

  async function stopAndLeave(guildId, channelId) {
    console.log(`[meeting] Stopping meeting in guild:${guildId} channel:${channelId}`);
    gate.cancelLeave(guildId);
    // Capture THIS session's connection before stopping: a fresh per-guild
    // lookup could be a different (newer) connection.
    const connection = manager.connectionOf(guildId, channelId);
    gate.beginLeave(guildId);
    try {
      // stop() resolves as soon as capture is flushed; the transcribe/summarize
      // pipeline runs in the background (await result.done only if you must wait).
      const result = await manager.stop(guildId, channelId);
      const guild = client.guilds.cache.get(guildId);
      if (guild && result) void setRecIndicator(guild, false);
      return result;
    } finally {
      destroyConnection(connection);
      gate.endLeave(guildId);
    }
  }

  function cancelJoin(guildId, channelId) {
    return gate.requestCancel(guildId, channelId);
  }

  // Called by the controller before stop/restart: refuse new recordings and
  // cancel in-flight joins while live meetings are flushed and finalized.
  function quiesce() {
    accepting = false;
    gate.clear();
  }

  async function autoLeaveIfStillEmpty(guildId, channelId) {
    const channel = client.channels.cache.get(channelId);
    if (!channel || !manager.isActive(guildId, channelId)) return;
    const cfg = getGuildConfig(db, guildId);
    const minPeople = cfg.autoJoin ? cfg.autoJoinMinPeople : undefined;
    if (!shouldAutoLeave({ humanCount: humanCount(channel), connected: true, minPeople })) return;
    console.log(`[meeting] ${channel.name} stayed empty for ${AUTO_LEAVE_GRACE_MS / 1000}s — leaving.`);
    await stopAndLeave(guildId, channelId).catch((e) => console.error('auto-leave failed:', e.message));
    await autoJoinWaitingChannel(channel.guild);
  }

  // One recording per guild means a busy channel elsewhere may have been
  // skipped (e.g. the group moved channels together); pick it up now.
  async function autoJoinWaitingChannel(guild) {
    const cfg = getGuildConfig(db, guild.id);
    for (const channel of guild.channels.cache.values()) {
      if (manager.activeInGuild(guild.id) || gate.joiningChannel(guild.id)) return;
      if (channel.type === ChannelType.GuildVoice) await evaluateChannel(channel, cfg, true);
    }
  }

  // Re-evaluate one voice channel after a member moved. Auto-leave waits out a
  // grace period (a mobile reconnect must not split the meeting); auto-join
  // never targets a second channel while the guild already records or joins.
  async function evaluateChannel(voiceChannel, cfg, mayJoin) {
    const guildId = voiceChannel.guild.id;
    const connected = manager.isActive(guildId, voiceChannel.id);
    const count = humanCount(voiceChannel);
    const minPeople = cfg.autoJoin ? cfg.autoJoinMinPeople : undefined;
    debugLog(`[vSU] guild=${guildId} channel=${voiceChannel.id} humans=${count} connected=${connected} autoJoin=${cfg.autoJoin}`);
    if (shouldAutoLeave({ humanCount: count, connected, minPeople })) {
      if (gate.scheduleLeave(guildId, voiceChannel.id, () => autoLeaveIfStillEmpty(guildId, voiceChannel.id))) {
        debugLog(`[vSU] auto-leave in ${AUTO_LEAVE_GRACE_MS}ms unless people return to ${voiceChannel.id}`);
      }
      return;
    }
    if (connected) {
      if (gate.cancelLeave(guildId)) debugLog(`[vSU] participants returned to ${voiceChannel.id}; staying`);
      return;
    }
    if (!mayJoin || !accepting || gate.inBackoff(guildId, voiceChannel.id)) return;
    const guildBusy = Boolean(manager.activeInGuild(guildId) || gate.joiningChannel(guildId) || gate.isLeaving(guildId));
    if (shouldAutoJoin({
      humanCount: count, autoJoin: cfg.autoJoin, connected, minPeople, guildBusy,
      channelId: voiceChannel.id, allowedChannelIds: cfg.autoJoinChannelIds,
    })) {
      debugLog(`[vSU] auto-join triggered for ${voiceChannel.id}`);
      await joinAndStart(voiceChannel).catch((e) => console.error('auto-join failed:', e.message));
    }
  }

  // The bot's own voice state: a moderator dragging it into another channel
  // would otherwise file that channel's audio under the current meeting.
  async function handleOwnVoiceState(newState) {
    const guildId = newState.guild.id;
    const active = manager.activeInGuild(guildId);
    if (!botMovedAway({ activeChannelId: active?.channelId ?? null, newChannelId: newState.channelId })) return;
    console.warn(`[voice] Moved out of ${active.channelName} — ending meeting #${active.meetingId} instead of recording the new channel.`);
    await stopAndLeave(guildId, active.channelId).catch((e) => console.error('ending moved meeting failed:', e.message));
  }

  client.once('clientReady', async () => {
    console.log(`Logged in as ${client.user.tag}`);
    // Per-guild registration is instant; global is slow and cache-flaky (the
    // reason newly-added commands like /post showed up intermittently). Clear the
    // old global set so it can't shadow the guild commands, then register to every
    // guild the bot is in.
    await clearCommands().catch((e) => console.error('clear global commands failed:', e.message));
    for (const [guildId, guild] of client.guilds.cache) {
      // Persist the guild's human name so the web UI can label it even when read
      // without a live Discord client (e.g. the standalone API server).
      db.upsertGuild(guildId, guild.name);
      applyConfiguredNickname(guild);
      await registerCommands(config.discordClientId, config.discordToken, guildId)
        .then(() => console.log(`Registered commands in guild ${guildId}`))
        .catch((e) => console.error(`deploy to guild ${guildId} failed:`, e.message));
    }
    // Orphaned-meeting + audio-dir reconciliation now runs at process boot
    // (src/index.js → reconcileOnBoot) so it happens in web-only mode too, not
    // just when the bot logs in.
  });

  // Register commands when the bot joins a new guild, so they're available
  // immediately without waiting for a restart.
  client.on('guildCreate', (guild) => {
    db.upsertGuild(guild.id, guild.name);
    applyConfiguredNickname(guild);
    registerCommands(config.discordClientId, config.discordToken, guild.id)
      .then(() => console.log(`Registered commands in new guild ${guild.id}`))
      .catch((e) => console.error(`deploy to new guild ${guild.id} failed:`, e.message));
  });

  // Keep the stored guild name fresh when a server is renamed.
  client.on('guildUpdate', (_old, guild) => db.upsertGuild(guild.id, guild.name));

  client.on('voiceStateUpdate', async (oldState, newState) => {
    // An async listener's rejection is unhandled (and fatal on Node 22): contain it.
    try {
      if (newState.id === client.user?.id) return await handleOwnVoiceState(newState);
      const channel = newState.channel || oldState.channel;
      if (!channel) return;
      const cfg = getGuildConfig(db, newState.guild.id);
      for (const voiceChannel of new Set([oldState.channel, channel])) {
        if (voiceChannel?.type !== ChannelType.GuildVoice) continue;
        await evaluateChannel(voiceChannel, cfg, voiceChannel === channel);
      }
    } catch (err) {
      console.error('[vSU] voice state handling failed:', err);
    }
  });

  client.on('interactionCreate', createInteractionHandler({
    db,
    voice: {
      accepting: () => accepting,
      activeChannel: (guildId) => manager.activeInGuild(guildId)?.channelId ?? null,
      joiningChannel: (guildId) => gate.joiningChannel(guildId),
      listActive: () => manager.listActive(),
      join: joinAndStart, stop: stopAndLeave, cancelJoin,
    },
  }));

  // Log in. A bad/expired token rejects this promise; without a catch that
  // becomes an unhandled rejection and kills the process (taking the web
  // dashboard down with it — the very tool meant to fix the token). Surface it
  // through the client's 'error' channel instead so the controller can report it.
  client.login(config.discordToken).catch((err) => {
    client.emit('error', err instanceof Error ? err : new Error(String(err)));
  });
  return { client, manager, stopAndLeave, cancelJoin, quiesce, applyNickname };
}
