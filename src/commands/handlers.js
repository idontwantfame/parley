// What each slash command does. The recording side is passed in as `voice`
// (see src/bot.js), so the commands can be tested without Discord.
//
// Await every reply: a rejected one (expired interaction, missing permission)
// that escapes the try/catch below reaches the client as an 'error' event.
import { ChannelType } from 'discord.js';
import { config } from '../config/env.js';
import { getGuildConfig, setGuildConfig } from '../store/config.js';
import { resolveSummaryLanguage } from '../adapters/summarizer/languages.js';
import { askCampaign, recapCampaign, resolveCampaign } from '../campaign/ask.js';
import { createQuestionLimit } from '../campaign/question-limit.js';
import { chunk, missingTurns, renderNotesChunks } from '../delivery/discord-notes.js';
import { QUIET_MESSAGE, neutralizeMaskedLinks } from '../delivery/discord-safe.js';
import { notesThreadName } from '../delivery/post.js';
import { handleAutocomplete } from './autocomplete.js';
import { renderHistory, renderStatus, resolveGuildMeeting } from './meeting-lookup.js';
import { ADMIN_ONLY_REPLY, lacksManageGuild } from './permissions.js';
import { formatConfigReply, validateSetup } from './setup-logic.js';
import { joinOutcomeReply, joinRefusal } from './voice-replies.js';

const RAW_LINES = 20;
const NO_CAMPAIGN = '❌ No campaign found. An admin can create one with `/campaign create` (or on the dashboard\'s Campaigns page).';
const EMPTY_JOURNAL = '_The journal is empty. It fills in automatically after each session in this campaign._';

const replyPrivately = (interaction, content, extra = {}) => interaction.reply({ content, ephemeral: true, ...extra });

async function replyInParts(interaction, parts, extra = {}) {
  await replyPrivately(interaction, parts[0], extra);
  for (const part of parts.slice(1)) await interaction.followUp({ content: part, ephemeral: true, ...extra });
}

async function join(interaction, { voice }) {
  const { guild, member } = interaction;
  const channel = member.voice?.channel ?? null;
  const refusal = joinRefusal({
    channel, accepting: voice.accepting(),
    activeChannelId: voice.activeChannel(guild.id),
    joiningChannelId: voice.joiningChannel(guild.id),
  });
  if (refusal) return replyPrivately(interaction, refusal);
  await interaction.deferReply({ ephemeral: true });
  return interaction.editReply(joinOutcomeReply(await voice.join(channel)));
}

async function leave(interaction, { voice }) {
  const { guild, member } = interaction;
  const channelId = member.voice?.channel?.id;
  if (channelId && voice.activeChannel(guild.id) === channelId) {
    await interaction.deferReply({ ephemeral: true });
    await voice.stop(guild.id, channelId);
    return interaction.editReply('✅ Stopped. Processing — notes will post shortly.');
  }
  if (channelId && voice.cancelJoin(guild.id, channelId)) {
    return replyPrivately(interaction, "🛑 Cancelled — I was still joining, and I'll leave without recording.");
  }
  return replyPrivately(interaction, "❌ I'm not recording here.");
}

const requestedMeeting = (interaction, db) => resolveGuildMeeting(db, interaction.guild.id, interaction.options.getInteger('meeting'));

/** The notes of the requested meeting as Discord messages, or null without notes. */
function requestedNotes(interaction, db) {
  const meeting = requestedMeeting(interaction, db);
  const summary = meeting ? db.getSummary(meeting.id) : null;
  if (!summary) return null;
  const cfg = getGuildConfig(db, interaction.guild.id);
  const parts = renderNotesChunks(summary.notes, summary.talktime, {
    channelName: meeting.channel_name, date: meeting.started_at,
    endedAt: meeting.ended_at,
    summaryLanguage: resolveSummaryLanguage(cfg),
    missingTurns: missingTurns(meeting),
  });
  return { meeting, cfg, parts };
}

async function summary(interaction, { db }) {
  const notes = requestedNotes(interaction, db);
  if (!notes) return replyPrivately(interaction, '❌ No summary found.');
  return replyInParts(interaction, notes.parts, QUIET_MESSAGE);
}

async function post(interaction, { db }) {
  const notes = requestedNotes(interaction, db);
  if (!notes) return replyPrivately(interaction, '❌ No summary found.');
  const { meeting, cfg, parts } = notes;
  await interaction.deferReply({ ephemeral: true });
  let target = interaction.channel;
  if (cfg.useThread && interaction.channel?.type === ChannelType.GuildText) {
    // Fall back to the channel itself if thread creation fails (e.g. missing perms).
    target = await interaction.channel.threads
      .create({ name: notesThreadName(meeting.channel_name, meeting.started_at) })
      .catch(() => interaction.channel);
  }
  for (const part of parts) await target.send({ content: part, ...QUIET_MESSAGE });
  const where = target === interaction.channel ? 'this channel' : `thread <#${target.id}>`;
  return interaction.editReply(`✅ Posted summary for meeting #${meeting.id} in ${where}.`);
}

const history = (interaction, { db }) => replyPrivately(interaction, renderHistory(db.listRecent(interaction.guild.id, 10)));

const status = (interaction, { db, voice }) => replyPrivately(interaction, renderStatus({
  guildId: interaction.guild.id, active: voice.listActive(), recent: db.listRecent(interaction.guild.id, 5),
}));

async function raw(interaction, { db }) {
  const meeting = requestedMeeting(interaction, db);
  if (!meeting) return replyPrivately(interaction, '❌ No meeting found.');
  const utterances = db.listUtterances(meeting.id);
  const saved = db.getSummary(meeting.id);
  const payload = {
    meeting,
    attendees: db.listAttendees(meeting.id).map((a) => ({ user_id: a.user_id, display_name: a.display_name })),
    utteranceCount: utterances.length,
    utterances: utterances.slice(0, RAW_LINES).map((u) => ({ speaker: u.display_name, start_ms: u.start_ms, end_ms: u.end_ms, text: u.text })),
    summary: saved ? { model: saved.model_used, created: saved.created_at } : null,
  };
  const parts = chunk(JSON.stringify(payload, null, 2), 1900);
  return replyInParts(interaction, parts.map((part) => '```json\n' + part + '\n```'));
}

async function search(interaction, { db }) {
  const keyword = interaction.options.getString('keyword');
  const hits = db.searchUtterances(interaction.guild.id, keyword);
  if (!hits.length) return replyPrivately(interaction, `No matches for "${keyword}".`);
  const text = neutralizeMaskedLinks(hits.slice(0, 10).map((h) => `#${h.meeting_id} ${h.display_name}: ${h.text}`).join('\n'));
  return replyPrivately(interaction, chunk(text)[0], QUIET_MESSAGE);
}

const requestedCampaign = (interaction, db) => resolveCampaign(db, interaction.guild.id, {
  campaign: interaction.options.getString('campaign'),
  voiceChannelId: interaction.member.voice?.channelId,
});

async function journal(interaction, { db }) {
  const campaign = requestedCampaign(interaction, db);
  if (!campaign) return replyPrivately(interaction, NO_CAMPAIGN);
  const { name, journal: text } = db.getCampaign(campaign.id);
  return replyInParts(interaction, chunk(neutralizeMaskedLinks(`📜 **${name} — Campaign journal**\n\n${text?.trim() || EMPTY_JOURNAL}`)), QUIET_MESSAGE);
}

// /ask and /recap: `answer(campaign)` asks the model and resolves the reply text.
async function askModel(interaction, { db, questionLimit }, answer) {
  const campaign = requestedCampaign(interaction, db);
  if (!campaign) return replyPrivately(interaction, NO_CAMPAIGN);
  const question = questionLimit.start(interaction.user.id);
  if (question.refused) return replyPrivately(interaction, `⏳ ${question.refused}`);
  try {
    const ephemeral = !interaction.options.getBoolean('public');
    await interaction.deferReply({ ephemeral });
    const parts = chunk(neutralizeMaskedLinks(await answer(campaign)));
    await interaction.editReply({ content: parts[0], ...QUIET_MESSAGE });
    for (const part of parts.slice(1)) await interaction.followUp({ content: part, ephemeral, ...QUIET_MESSAGE });
  } finally {
    question.end();
  }
}

const ask = (interaction, ctx) => askModel(interaction, ctx, async (campaign) => {
  const question = interaction.options.getString('question');
  return `**Q:** ${question}\n_${campaign.name}_\n\n${await ctx.askCampaign(ctx.db, campaign.id, question)}`;
});

const recap = (interaction, ctx) => askModel(interaction, ctx, async (campaign) => {
  const sessions = interaction.options.getInteger('sessions') ?? 1;
  return `🎲 **Previously on ${campaign.name}…**\n\n${await ctx.recapCampaign(ctx.db, campaign.id, { sessions })}`;
});

function renderCampaigns(campaigns) {
  if (!campaigns.length) return 'No campaigns yet. Create one with `/campaign create`.';
  return chunk(campaigns.map((c) => {
    const channels = c.channels.length ? c.channels.map((ch) => `<#${ch.channel_id}>`).join(', ') : 'no linked channel';
    return `**${c.name}** — ${c.session_count} session${c.session_count === 1 ? '' : 's'} • ${channels}`;
  }).join('\n'))[0];
}

// Link a voice channel to the campaign; returns what to add to the reply.
function linkVoiceChannel(interaction, db, campaign) {
  const channel = interaction.options.getChannel('voice_channel');
  if (!channel) return '';
  const includePast = !!interaction.options.getBoolean('include_past');
  const attached = db.linkCampaignChannel(campaign.id, { guildId: interaction.guild.id, channelId: channel.id, channelName: channel.name, includePast });
  const linked = ` Recordings in <#${channel.id}> now join it.`;
  if (!attached) return linked;
  return `${linked} Added ${attached} earlier recording${attached === 1 ? '' : 's'} — use **Update journal** on the dashboard's Campaigns page to fold ${attached === 1 ? 'it' : 'them'} into the journal.`;
}

async function campaign(interaction, { db }) {
  const { guild, options } = interaction;
  const sub = options.getSubcommand();
  if (sub === 'list') return replyPrivately(interaction, renderCampaigns(db.listCampaigns(guild.id)));
  if (sub === 'create') {
    const created = db.getCampaign(db.createCampaign({ guildId: guild.id, name: options.getString('name').trim() }));
    return replyPrivately(interaction, `✅ Created campaign **${created.name}**.${linkVoiceChannel(interaction, db, created)}`);
  }
  const existing = resolveCampaign(db, guild.id, { campaign: options.getString('campaign') });
  if (!existing) return replyPrivately(interaction, '❌ Campaign not found.');
  return replyPrivately(interaction, `✅ Updated **${existing.name}**.${linkVoiceChannel(interaction, db, existing)}`);
}

// The options of /setup, by the names validateSetup knows; undefined = not given.
function setupInput(options) {
  const text = (name) => options.getString(name) ?? undefined;
  const flag = (name) => options.getBoolean(name) ?? undefined;
  return {
    provider: text('provider'),
    model: text('model'),
    fallbackProvider: text('fallback_provider'),
    fallbackModel: text('fallback_model'),
    sttProvider: text('stt_provider'),
    sttModel: text('stt_model'),
    whisperModel: text('whisper_model'),
    notesChannelId: options.getChannel('notes_channel')?.id,
    useThread: flag('thread'),
    autoJoin: flag('autojoin'),
    autoJoinMinPeople: options.getInteger('autojoin_min_people') ?? undefined,
    language: text('language'),
    summary_language: text('summary_language'),
  };
}

async function setup(interaction, { db, env }) {
  const guildId = interaction.guild.id;
  const result = validateSetup(setupInput(interaction.options), env, getGuildConfig(db, guildId));
  if (!result.ok) return replyPrivately(interaction, `❌ ${result.error}`);
  return replyPrivately(interaction, formatConfigReply(setGuildConfig(db, guildId, result.patch)));
}

const COMMANDS = new Map(Object.entries({
  join, leave, summary, post, history, status, raw, search, ask, recap, journal, campaign, setup,
}));

async function reportError(interaction, err) {
  console.error('interaction error:', err);
  const content = `❌ Error: ${err.message}`;
  const answered = interaction.deferred || interaction.replied;
  // Discord refused the first reply, so it may refuse this one as well.
  await (answered ? interaction.editReply(content) : replyPrivately(interaction, content)).catch(() => {});
}

/**
 * The 'interactionCreate' listener; it never rejects. `voice` is the recording
 * side: accepting(), activeChannel(guildId), joiningChannel(guildId),
 * listActive(), join(channel), stop(guildId, channelId), cancelJoin(guildId, channelId).
 */
export function createInteractionHandler({
  db, voice, env = config, questionLimit = createQuestionLimit(), ...models
}) {
  const ctx = { db, voice, env, questionLimit, askCampaign, recapCampaign, ...models };
  return async function handleInteraction(interaction) {
    // Model options are free text backed by the provider's live catalog. An
    // autocomplete interaction can only be respond()ed to, never replied to.
    if (interaction.isAutocomplete()) return handleAutocomplete(interaction, { db, env });
    if (!interaction.isChatInputCommand()) return;
    try {
      if (lacksManageGuild(interaction)) await replyPrivately(interaction, ADMIN_ONLY_REPLY);
      else await COMMANDS.get(interaction.commandName)?.(interaction, ctx);
    } catch (err) {
      await reportError(interaction, err);
    }
  };
}
