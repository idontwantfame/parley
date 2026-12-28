// A server ("guild") with one voice channel, and the real discord.js client
// without a login. Enough to run src/bot.js and its slash commands in a test.
import { EventEmitter } from 'node:events';
import { ChannelType, Client, Collection, PermissionsBitField } from 'discord.js';
import { config } from '../../src/config/env.js';
import { CLIENT_OPTIONS, startBot } from '../../src/bot.js';

export const GUILD = 'g';
export const VOICE = 'voice';

export function fakeConnection() {
  const connection = new EventEmitter();
  connection.state = { status: 'ready' };
  connection.receiver = { speaking: new EventEmitter() };
  connection.destroy = () => {
    connection.state = { status: 'destroyed' };
    connection.emit('destroyed');
  };
  return connection;
}

export function fakeGuild({ id = GUILD } = {}) {
  const nicknames = [];
  const guild = { id, name: 'Server', channels: { cache: new Collection() }, members: { cache: new Collection() } };
  guild.nicknames = nicknames;
  guild.members.me = { setNickname: async (name) => { nicknames.push(name); }, permissionsIn: () => ({ has: () => true }) };
  return guild;
}

export function addChannel(guild, id, type = ChannelType.GuildVoice) {
  const sent = [];
  const channel = { id, name: id, type, guild, members: new Collection(), sent, send: async (m) => { sent.push(m.content ?? m); } };
  guild.channels.cache.set(id, channel);
  return channel;
}

export function addMember(channel, id, { bot = false } = {}) {
  const member = { id, displayName: id, user: { id, bot }, voice: { channel, channelId: channel.id } };
  channel.members.set(id, member);
  channel.guild.members.cache.set(id, member);
  return member;
}

/** A slash command as a member would send it. `replies` collects what they see. */
export function command(guild, member, commandName, { options = {}, permissions = [], reply } = {}) {
  const replies = [];
  const text = (message) => { replies.push(typeof message === 'string' ? message : message.content); };
  const get = (name) => options[name] ?? null;
  const interaction = {
    commandName, guild, member, guildId: guild.id, user: { id: member.id }, replies, deferred: false, replied: false,
    memberPermissions: new PermissionsBitField(permissions),
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    options: { getString: get, getInteger: get, getBoolean: get, getChannel: get, getSubcommand: () => options.subcommand ?? null },
    reply: reply ?? (async (message) => { text(message); interaction.replied = true; }),
    deferReply: async () => { interaction.deferred = true; },
    editReply: async (message) => text(message),
    followUp: async (message) => text(message),
  };
  return interaction;
}

/** Start src/bot.js on a client that is logged in, but not connected to Discord. */
export function startFakeBot({ db, audioRoot, guild, login = async () => {}, ...rest }) {
  config.discordToken = 'token';
  config.discordClientId = 'client';
  const client = new Client(CLIENT_OPTIONS);
  client.login = login;
  client.user = { id: 'bot', tag: 'Parley#1' };
  client.guilds.cache.set(guild.id, guild);
  for (const [id, channel] of guild.channels.cache) client.channels.cache.set(id, channel);
  client.channels.fetch = async (id) => client.channels.cache.get(id) ?? null;
  return startBot({
    db, audioRoot, client, connect: async () => fakeConnection(),
    registerCommands: async () => {}, clearCommands: async () => {}, ...rest,
  });
}

/** Send a command through the client, like discord.js does, and wait for its handler. */
export async function send(client, interaction) {
  client.emit('interactionCreate', interaction);
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  return interaction.replies;
}
