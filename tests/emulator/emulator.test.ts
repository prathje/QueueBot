/**
 * Tests of the emulation itself: the places where it deliberately behaves like Discord / discord.js / mongoose
 * instead of like a permissive fake. The end-to-end tests in tests/e2e rely on these.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import {
  EmulatedButtonInteraction,
  EmulatedCategory,
  EmulatedClient,
  EmulatedCommandInteraction,
  EmulatedDiscord,
  EmulatedModalSubmitInteraction,
  EmulatedSelectInteraction,
  EmulatedTextChannel,
  EmulatedVoiceChannel,
  InMemoryDb,
  LIMITS,
  NotEmulatedError,
} from './index';

function button(customId: string, label: string = customId): ButtonBuilder {
  return new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(ButtonStyle.Primary);
}

function row(...buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);
}

describe('emulated Discord', () => {
  let discord: EmulatedDiscord;
  let client: EmulatedClient;

  async function connect(): Promise<EmulatedClient> {
    const session = discord.connect();
    await session.login('token');
    return session;
  }

  async function textChannel(name = 'general', options: Record<string, unknown> = {}): Promise<EmulatedTextChannel> {
    return discord.guild.channels.create({ name, type: ChannelType.GuildText, ...options });
  }

  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] });
    discord = new EmulatedDiscord();
    client = await connect();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('gaps are loud', () => {
    it('throws "not emulated" for discord.js members it does not implement', async () => {
      const channel = await textChannel();
      const message = await channel.send('hello');

      expect(() => (channel as any).bulkDelete(5)).toThrow(new NotEmulatedError('TextChannel.bulkDelete'));
      expect(() => (message as any).react('👍')).toThrow('not emulated: Message.react');
      expect(() => (discord.guild as any).bans).toThrow('not emulated: Guild.bans');
      expect(() => (discord.guild.channels as any).fetchActiveThreads()).toThrow(
        'not emulated: GuildChannelManager.fetchActiveThreads',
      );
      expect(() => (client as any).fetchInvite('x')).toThrow('not emulated: Client.fetchInvite');
    });

    it('leaves names alone that discord.js does not have either', async () => {
      const channel = await textChannel();
      expect((channel as any).somethingJestMightProbe).toBeUndefined();
    });

    it('rejects message options and channel types it does not model', async () => {
      const channel = await textChannel();
      await expect(channel.send({ content: 'x', poll: {} })).rejects.toThrow('not emulated: message option "poll"');
      await expect(discord.guild.channels.create({ name: 'forum', type: ChannelType.GuildForum })).rejects.toThrow(
        'not emulated: channel type GuildForum',
      );
    });
  });

  describe('client', () => {
    it('has no user or application before login and emits ready after it', async () => {
      const session = discord.connect();
      expect(session.user).toBeNull();
      expect(session.application).toBeNull();

      const ready = jest.fn();
      session.once('ready', ready);
      await session.login('token');
      await Promise.resolve();

      expect(ready).toHaveBeenCalledWith(session);
      expect(session.user?.id).toBe(discord.botUser.id);
      expect(session.application?.id).toBe(discord.applicationId);
    });

    it('rejects a login without a token', async () => {
      await expect(discord.connect().login('')).rejects.toThrow(/invalid token/i);
    });

    it('fails every REST call once the client is destroyed', async () => {
      const channel = await textChannel();
      const message = await channel.send('hello');
      await client.destroy();

      await expect(channel.send('again')).rejects.toThrow('Expected token to be set for this request');
      await expect(message.edit('edited')).rejects.toThrow('Expected token to be set for this request');
      await expect(discord.guild.channels.create({ name: 'x' })).rejects.toThrow('Expected token to be set');
    });

    it('resolves the guild by id and rejects unknown guilds and users', async () => {
      await expect(client.guilds.fetch(discord.guild.id)).resolves.toBe(discord.guild);
      await expect(client.guilds.fetch('1')).rejects.toMatchObject({ code: 10004 });
      await expect(client.users.fetch('1')).rejects.toMatchObject({ code: 10013 });
    });

    it('records the calls and can make one fail', async () => {
      const channel = await textChannel();
      discord.failNext('channel.send', new Error('boom'));

      await expect(channel.send('one')).rejects.toThrow('boom');
      await expect(channel.send('two')).resolves.toBeDefined();
      expect(discord.calls).toEqual(['channels.create', 'channel.send', 'channel.send']);
    });
  });

  describe('channels', () => {
    it('normalises text channel names but not category or voice names', async () => {
      const category = await discord.guild.channels.create({ name: 'My Category', type: ChannelType.GuildCategory });
      const text = await textChannel('Some Text  Channel', { parent: category.id });
      const voice = await discord.guild.channels.create({ name: 'Voice A', type: ChannelType.GuildVoice });

      expect(category).toBeInstanceOf(EmulatedCategory);
      expect(category.name).toBe('My Category');
      expect(text.name).toBe('some-text-channel');
      expect(voice).toBeInstanceOf(EmulatedVoiceChannel);
      expect(voice.name).toBe('Voice A');
    });

    it('relates channels to their category, given as id or as object', async () => {
      const category = await discord.guild.channels.create({ name: 'cat', type: ChannelType.GuildCategory });
      const byId = await textChannel('a', { parent: category.id });
      const byObject = await textChannel('b', { parent: category });
      const topLevel = await textChannel('c');

      expect(byId.parentId).toBe(category.id);
      expect(byObject.parent).toBe(category);
      expect(topLevel.parentId).toBeNull();
      expect(category.channels).toEqual([byId, byObject]);
      expect(discord.guild.channels.cache.find((channel) => channel.name === 'b')).toBe(byObject);
    });

    it('rejects a parent that is not an existing category', async () => {
      const text = await textChannel();
      await expect(textChannel('x', { parent: text.id })).rejects.toMatchObject({ code: 50035 });
      await expect(textChannel('x', { parent: '12345' })).rejects.toMatchObject({ code: 50035 });
    });

    it('fetches existing channels and rejects for unknown and deleted ones', async () => {
      const channel = await textChannel();
      await expect(discord.guild.channels.fetch(channel.id)).resolves.toBe(channel);

      await channel.delete();

      expect(discord.guild.channels.cache.has(channel.id)).toBe(false);
      await expect(discord.guild.channels.fetch(channel.id)).rejects.toMatchObject({ code: 10003 });
      await expect(channel.delete()).rejects.toMatchObject({ code: 10003, message: 'Unknown Channel' });
      await expect(channel.send('x')).rejects.toMatchObject({ code: 10003 });
    });

    it('allows at most 50 channels in a category', async () => {
      const category = await discord.guild.channels.create({ name: 'cat', type: ChannelType.GuildCategory });
      for (let i = 0; i < LIMITS.channelsPerCategory; i++) await textChannel(`c${i}`, { parent: category.id });

      await expect(textChannel('one-too-many', { parent: category.id })).rejects.toThrow(
        /Maximum number of channels in category/,
      );
    });

    it('moves the channels of a deleted category to the top level', async () => {
      const category = await discord.guild.channels.create({ name: 'cat', type: ChannelType.GuildCategory });
      const text = await textChannel('a', { parent: category.id });

      await category.delete();

      expect(text.deleted).toBe(false);
      expect(text.parentId).toBeNull();
    });
  });

  describe('messages', () => {
    it('stores what the real builders serialise to', async () => {
      const channel = await textChannel();
      const embed = new EmbedBuilder().setTitle('Title').setDescription('Text').addFields({ name: 'A', value: 'B' });

      const message = await channel.send({ content: 'hello', embeds: [embed], components: [row(button('go', 'Go!'))] });

      expect(message.author.id).toBe(discord.botUser.id);
      expect(message.content).toBe('hello');
      expect(message.embeds[0].title).toBe('Title');
      expect(message.field('A')).toBe('B');
      expect(message.text).toBe('hello\nTitle\nText\nA\nB');
      expect(message.buttons).toEqual([
        { customId: 'go', label: 'Go!', style: ButtonStyle.Primary, disabled: false, row: 0 },
      ]);
    });

    it('finds buttons by custom id, label, part of the label or pattern', async () => {
      const channel = await textChannel();
      const message = await channel.send({
        content: 'x',
        components: [row(button('join_q', 'Join Queue'), button('leave_q', 'Leave Queue'))],
      });

      expect(message.button('join_q').label).toBe('Join Queue');
      expect(message.button('Leave Queue').customId).toBe('leave_q');
      expect(message.button('join').customId).toBe('join_q');
      expect(message.button(/^leave/i).customId).toBe('leave_q');
      expect(message.findButton('Refresh')).toBeUndefined();
      expect(() => message.button('Refresh')).toThrow('Buttons: "Join Queue" (join_q), "Leave Queue" (leave_q)');
      expect(() => message.button('queue')).toThrow(/ambiguous/);
    });

    it('edits only what the edit names and counts the edits', async () => {
      const channel = await textChannel();
      const message = await channel.send({ content: 'hello', embeds: [new EmbedBuilder().setTitle('T')] });

      await message.edit({ content: 'changed' });
      expect(message.content).toBe('changed');
      expect(message.embeds).toHaveLength(1);

      await message.edit({ embeds: [] });
      expect(message.embeds).toHaveLength(0);
      expect(message.editCount).toBe(2);
      expect(message.editedTimestamp).not.toBeNull();
    });

    it('rejects what Discord rejects', async () => {
      const channel = await textChannel();

      await expect(channel.send({})).rejects.toMatchObject({ code: 50006 });
      await expect(channel.send({ content: '' })).rejects.toMatchObject({ code: 50006 });
      await expect(channel.send('x'.repeat(2001))).rejects.toMatchObject({ code: 50035 });
      await expect(channel.send({ embeds: [{ fields: [{ name: 'a', value: '' }] }] })).rejects.toMatchObject({
        code: 50035,
      });
      await expect(
        channel.send({ content: 'x', components: [row(button('same')), row(button('same'))] }),
      ).rejects.toThrow(/custom id cannot be duplicated/);

      const message = await channel.send('fine');
      await expect(message.edit({ content: '' })).rejects.toMatchObject({ code: 50006 });
    });

    it('fails to edit or delete a message that is gone', async () => {
      const channel = await textChannel();
      const first = await channel.send('first');
      const second = await channel.send('second');

      await first.delete();
      await expect(first.edit('x')).rejects.toMatchObject({ code: 10008, message: 'Unknown Message' });
      await expect(first.delete()).rejects.toMatchObject({ code: 10008 });
      expect(channel.history).toEqual([second]);

      await channel.delete();
      await expect(second.edit('x')).rejects.toMatchObject({ code: 10003 });
    });

    it('fetches the newest messages first, up to the limit', async () => {
      const channel = await textChannel();
      for (let i = 1; i <= 5; i++) await channel.send(`message ${i}`);

      const fetched = await channel.messages.fetch({ limit: 3 });

      expect(fetched.map((message: { content: string }) => message.content)).toEqual([
        'message 5',
        'message 4',
        'message 3',
      ]);
      expect(fetched.find((message: { content: string }) => message.content.startsWith('message')).content).toBe(
        'message 5',
      );
      await expect(channel.messages.fetch(channel.history[0].id)).resolves.toBe(channel.history[0]);
      await expect(channel.messages.fetch('1')).rejects.toMatchObject({ code: 10008 });
    });
  });

  describe('users and members', () => {
    it('delivers DMs and keeps them as the history of the DM channel', async () => {
      const alice = discord.addUser('alice');
      const user = await client.users.fetch(alice.id);

      const message = await user.send({ content: 'psst' });
      await message.edit({ content: 'psst!' });

      expect(alice.dm.history.map((dm) => dm.content)).toEqual(['psst!']);
    });

    it('rejects DMs to a user who closed them', async () => {
      const alice = discord.addUser('alice', { dmsOpen: false });
      await expect(alice.send('psst')).rejects.toMatchObject({ code: 50007 });
    });

    it('resolves members with their display name and rejects for non-members', async () => {
      const nick = discord.addUser('alice', { nickname: 'Ally', globalName: 'Alice A.' });
      const global = discord.addUser('bob', { globalName: 'Bobby' });
      const plain = discord.addUser('carol');
      const stranger = discord.addUser('dave', { member: false });

      expect((await discord.guild.members.fetch(nick.id)).displayName).toBe('Ally');
      expect((await discord.guild.members.fetch(global.id)).displayName).toBe('Bobby');
      expect((await discord.guild.members.fetch(plain.id)).displayName).toBe('carol');
      await expect(discord.guild.members.fetch(stranger.id)).rejects.toMatchObject({ code: 10007 });
    });

    it('adds and removes roles', async () => {
      const alice = discord.addUser('alice');
      const role = await discord.guild.roles.create({ name: 'lfg', mentionable: true });
      const member = await discord.guild.members.fetch(alice.id);

      expect(discord.guild.roles.cache.find((candidate) => candidate.name === 'lfg')).toBe(role);
      expect(member.roles.cache.has(role.id)).toBe(false);
      await member.roles.add(role);
      expect(member.roles.cache.has(role.id)).toBe(true);
      expect(member.hasRole('lfg')).toBe(true);
      await member.roles.remove(role);
      expect(member.roles.cache.has(role.id)).toBe(false);
      await expect(member.roles.add('1')).rejects.toMatchObject({ code: 10011 });
    });
  });

  describe('permissions', () => {
    const privateTo = (userIds: string[]) => [
      { id: discord.guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] },
      ...userIds.map((id) => ({ id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] })),
    ];

    it('uses the guild id as the id of @everyone', () => {
      expect(discord.guild.roles.everyone.id).toBe(discord.guild.id);
    });

    it('shows a private channel to the users with an overwrite, to admins and to nobody else', async () => {
      const alice = discord.addUser('alice');
      const bob = discord.addUser('bob');
      const admin = discord.addUser('admin', { admin: true });
      const stranger = discord.addUser('stranger', { member: false });
      await client.users.fetch(alice.id);

      const open = await textChannel('open');
      const secret = await textChannel('secret', { permissionOverwrites: privateTo([alice.id]) });

      expect(open.viewableBy(bob)).toBe(true);
      expect(open.viewableBy(stranger)).toBe(false);
      expect(secret.viewableBy(alice)).toBe(true);
      expect(discord.canSend(alice.id, secret)).toBe(true);
      expect(secret.viewableBy(bob)).toBe(false);
      expect(secret.viewableBy(admin)).toBe(true);
      expect(secret.viewableBy(discord.botUser)).toBe(true);
    });

    it('applies role overwrites and lets a member overwrite win over them', async () => {
      const alice = discord.addUser('alice');
      const bob = discord.addUser('bob');
      const role = await discord.guild.roles.create({ name: 'writers' });
      await (await discord.guild.members.fetch(alice.id)).roles.add(role);
      await (await discord.guild.members.fetch(bob.id)).roles.add(role);

      const channel = await textChannel('read-only', {
        permissionOverwrites: [
          { id: discord.guild.id, deny: [PermissionFlagsBits.SendMessages] },
          { id: role.id, allow: [PermissionFlagsBits.SendMessages] },
          { id: bob.id, deny: [PermissionFlagsBits.SendMessages] },
        ],
      });

      expect(discord.canSend(alice.id, channel)).toBe(true);
      expect(discord.canSend(bob.id, channel)).toBe(false);
      expect(discord.canSend(discord.addUser('carol').id, channel)).toBe(false);
    });

    it('only resolves an overwrite for a bare user id if the user is in the client cache, like discord.js', async () => {
      const alice = discord.addUser('alice');

      await expect(textChannel('secret', { permissionOverwrites: privateTo([alice.id]) })).rejects.toThrow(
        'Supplied parameter is not a cached User or Role.',
      );

      await client.users.fetch(alice.id);
      await expect(textChannel('secret', { permissionOverwrites: privateTo([alice.id]) })).resolves.toBeDefined();

      // A new session (a restarted bot) starts with an empty cache again.
      client = await connect();
      await expect(textChannel('secret-2', { permissionOverwrites: privateTo([alice.id]) })).rejects.toThrow(
        /cached User or Role/,
      );
    });

    it('replaces the overwrites with permissionOverwrites.set', async () => {
      const bob = discord.addUser('bob');
      const channel = await textChannel('secret', { permissionOverwrites: privateTo([]) });
      expect(channel.viewableBy(bob)).toBe(false);

      await channel.permissionOverwrites.set([{ id: discord.guild.id, allow: [PermissionFlagsBits.ViewChannel] }]);

      expect(channel.viewableBy(bob)).toBe(true);
    });

    it('starts a channel without overwrites of its own with those of its category', async () => {
      const bob = discord.addUser('bob');
      const category = await discord.guild.channels.create({
        name: 'hidden',
        type: ChannelType.GuildCategory,
        permissionOverwrites: privateTo([]),
      });

      const inherited = await textChannel('inherited', { parent: category.id });
      const own = await textChannel('own', { parent: category.id, permissionOverwrites: [] });

      expect(inherited.viewableBy(bob)).toBe(false);
      expect(own.viewableBy(bob)).toBe(true);
    });

    it('separates seeing from joining a voice channel', async () => {
      const alice = discord.addUser('alice');
      await client.users.fetch(alice.id);
      const voice: EmulatedVoiceChannel = await discord.guild.channels.create({
        name: 'Team',
        type: ChannelType.GuildVoice,
        permissionOverwrites: [
          { id: discord.guild.id, deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] },
          { id: alice.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] },
        ],
      });

      expect(voice.connectableBy(alice)).toBe(true);
      expect(voice.connectableBy(discord.addUser('bob'))).toBe(false);
    });
  });

  describe('voice', () => {
    let lounge: EmulatedVoiceChannel;
    let room: EmulatedVoiceChannel;
    let seen: Array<[string | null, string | null]>;

    beforeEach(async () => {
      lounge = await discord.guild.channels.create({ name: 'Lounge', type: ChannelType.GuildVoice });
      room = await discord.guild.channels.create({
        name: 'Room',
        type: ChannelType.GuildVoice,
        permissionOverwrites: [{ id: discord.guild.id, deny: [PermissionFlagsBits.Connect] }],
      });
      seen = [];
      client.on('voiceStateUpdate', (before: any, after: any) => seen.push([before.channelId, after.channelId]));
    });

    it('knows who is where, and moves members, also into a channel they could not join', async () => {
      const alice = discord.addUser('alice');
      expect(() => discord.joinVoice(alice.id, room)).toThrow('may not join');
      discord.joinVoice(alice.id, lounge);
      expect([...lounge.members.keys()]).toEqual([alice.id]);
      expect(discord.guild.memberList.get(alice.id)?.voice.channelId).toBe(lounge.id);

      await discord.guild.voiceStates.cache.get(alice.id)?.setChannel(room);
      expect(lounge.members.size).toBe(0);
      expect([...room.members.keys()]).toEqual([alice.id]);
      discord.leaveVoice(alice.id);
      await Promise.resolve();
      expect(seen).toEqual([
        [null, lounge.id],
        [lounge.id, room.id],
        [room.id, null],
      ]);
      expect(discord.guild.memberList.get(alice.id)?.voice.channelId).toBeNull();
    });

    it('refuses to move somebody who is not in voice, into a channel that is gone, or without the permission', async () => {
      const alice = discord.addUser('alice');
      const voice = () => discord.guild.memberList.get(alice.id)!.voice;
      await expect(voice().setChannel(room)).rejects.toMatchObject({ code: 40032 });
      discord.joinVoice(alice.id, lounge);
      discord.deleteChannelManually(room);
      await expect(voice().setChannel(room)).rejects.toMatchObject({ code: 10003 });
      discord.guild.members.me!.roles.cache.clear();
      await expect(voice().setChannel(lounge)).rejects.toMatchObject({ code: 50013 });
    });

    it('disconnects everybody when the voice channel is deleted', async () => {
      const alice = discord.addUser('alice');
      discord.joinVoice(alice.id, lounge);
      await lounge.delete();
      expect(discord.guild.voiceStates.cache.size).toBe(0);
      expect(discord.guild.voiceMoves.map((move) => move.by)).toEqual(['user', 'deletion']);
    });
  });

  it('keeps an audit log of overwrites changed by hand', async () => {
    const channel = await textChannel();
    const [admin, bob] = [discord.addUser('boss', { admin: true }), discord.addUser('bob')];
    discord.setOverwriteManually(channel, bob, { allow: PermissionFlagsBits.ViewChannel }, { by: admin });
    discord.removeOverwriteManually(channel, bob, { by: admin });

    const { entries } = await discord.guild.fetchAuditLogs({ limit: 5 });
    expect(entries.map((entry) => [entry.executorId, entry.targetId, entry.extra.id])).toEqual([
      [admin.id, channel.id, bob.id],
      [admin.id, channel.id, bob.id],
    ]);
    discord.guild.members.me!.roles.cache.clear();
    await expect(discord.guild.fetchAuditLogs()).rejects.toMatchObject({ code: 50013 });
  });

  describe('interactions', () => {
    let channel: EmulatedTextChannel;
    const ephemeral = { flags: MessageFlags.Ephemeral } as const;

    /** Sends a message with one button, registers `handler` and clicks the button as a new user. */
    async function click(handler: (interaction: any) => Promise<void>): Promise<EmulatedButtonInteraction> {
      const message = await channel.send({ content: 'x', components: [row(button('go'))] });
      client.on('interactionCreate', handler);
      const interaction = new EmulatedButtonInteraction(discord, discord.addUser('alice'), message, 'go');
      await discord.dispatch(interaction);
      return interaction;
    }

    beforeEach(async () => {
      channel = await textChannel();
    });

    it('delivers a button click with its user, message and type guards', async () => {
      const seen: any[] = [];
      const interaction = await click(async (received) => {
        seen.push(received);
        await received.reply({ content: 'hi', ...ephemeral });
      });

      expect(seen).toEqual([interaction]);
      expect(interaction.isButton()).toBe(true);
      expect(interaction.isChatInputCommand()).toBe(false);
      expect(interaction.customId).toBe('go');
      expect(interaction.channelId).toBe(channel.id);
      expect(interaction.acknowledgedBy).toBe('reply');
      expect(interaction.replied).toBe(true);
      expect(interaction.response?.content).toBe('hi');
      // The clicking user is now known to the client.
      expect(client.users.resolve(interaction.user.id)).toBe(interaction.user);
    });

    it('keeps an ephemeral reply out of the channel and posts a public one to it', async () => {
      const hidden = await click((interaction) => interaction.reply({ content: 'secret', ...ephemeral }));
      expect(hidden.ephemeral).toBe(true);
      expect(channel.history.map((message) => message.content)).not.toContain('secret');

      client.removeAllListeners('interactionCreate');
      const shown = await click((interaction) => interaction.reply({ content: 'public' }));
      expect(shown.ephemeral).toBe(false);
      expect(channel.latest?.content).toBe('public');
    });

    it('still accepts the deprecated `ephemeral: true`', async () => {
      const interaction = await click((received) => received.reply({ content: 'x', ephemeral: true }));
      expect(interaction.ephemeral).toBe(true);
    });

    const modal = () =>
      new ModalBuilder()
        .setCustomId('form')
        .setTitle('Form')
        .addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder().setCustomId('why').setLabel('Why').setStyle(TextInputStyle.Short),
          ),
        );

    it('shows a modal as the first response only, and hands over what was typed', async () => {
      const opened = await click((interaction) => interaction.showModal(modal()));
      expect(opened.modal).toMatchObject({ customId: 'form', inputs: [{ customId: 'why', required: true }] });

      client.removeAllListeners('interactionCreate');
      const late = await click(async (interaction) => {
        await interaction.deferReply(ephemeral);
        await interaction.showModal(modal());
      });
      expect(String(late.listenerErrors[0])).toContain('already been sent or deferred');

      client.removeAllListeners('interactionCreate');
      client.on('interactionCreate', async (interaction: any) => {
        await interaction.deferUpdate();
        await interaction.editReply({ content: interaction.fields.getTextInputValue('why'), components: [] });
      });
      const message = opened.message;
      const submit = new EmulatedModalSubmitInteraction(discord, opened.user, channel, 'form', { why: 'so' }, message);
      await discord.dispatch(submit);
      expect(submit.listenerErrors).toEqual([]);
      expect(submit.isModalSubmit()).toBe(true);
      // editReply() after deferUpdate() edits the message the component is on.
      expect(message.content).toBe('so');
      expect(message.buttons).toEqual([]);
    });

    it('checks select menus like Discord and delivers the picked values', async () => {
      const menu = (options: number) =>
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId('pick')
            .setPlaceholder('Pick one')
            .addOptions(Array.from({ length: options }, (_, i) => ({ label: `Option ${i}`, value: `o${i}` }))),
        );
      const none = { type: 1, components: [{ type: 3, custom_id: 'pick', options: [] }] };
      await expect(channel.send({ content: 'x', components: [none] })).rejects.toThrow('between 1 and 25');
      const twice = {
        type: 1,
        components: [{ type: 3, custom_id: 'p', options: Array(2).fill({ label: 'a', value: 'a' }) }],
      };
      await expect(channel.send({ content: 'x', components: [twice] })).rejects.toThrow('already used');

      const message = await channel.send({ content: 'x', components: [menu(3)] });
      expect(message.buttons).toEqual([]);
      expect(message.select('pick').options.map((option) => option.label)).toEqual([
        'Option 0',
        'Option 1',
        'Option 2',
      ]);
      const received: string[] = [];
      client.on('interactionCreate', async (interaction: any) => {
        if (interaction.isStringSelectMenu()) received.push(...interaction.values);
        await interaction.update({ content: 'picked', components: [] });
      });
      await discord.dispatch(new EmulatedSelectInteraction(discord, discord.addUser('al'), message, 'pick', ['o1']));
      expect(received).toEqual(['o1']);
      expect(message.content).toBe('picked');
    });

    it('throws when replying twice', async () => {
      const interaction = await click(async (received) => {
        await received.reply('one');
        await received.reply('two');
      });

      expect(interaction.listenerErrors).toHaveLength(1);
      expect(String(interaction.listenerErrors[0])).toContain('already been sent or deferred');
      expect(interaction.response?.content).toBe('one');
    });

    it('throws when replying after deferring', async () => {
      const interaction = await click(async (received) => {
        await received.deferReply();
        await received.reply('late');
      });

      expect(String(interaction.listenerErrors[0])).toContain('already been sent or deferred');
    });

    it('rejects the second of two concurrent replies like the API does', async () => {
      const interaction = await click(async (received) => {
        await Promise.all([received.reply('one'), received.reply('two')]);
      });

      expect(interaction.listenerErrors[0]).toMatchObject({ code: 40060 });
    });

    it('throws for editReply and followUp before a reply or defer', async () => {
      const edit = await click((interaction) => interaction.editReply('x'));
      expect(String(edit.listenerErrors[0])).toContain('has not been sent or deferred');
      expect(edit.acknowledgedBy).toBeNull();

      client.removeAllListeners('interactionCreate');
      const followUp = await click((interaction) => interaction.followUp('x'));
      expect(String(followUp.listenerErrors[0])).toContain('has not been sent or deferred');
    });

    it('resolves a deferred reply with editReply, keeping it ephemeral', async () => {
      const interaction = await click(async (received) => {
        await received.deferReply(ephemeral);
        expect(received.deferred).toBe(true);
        expect(received.replied).toBe(false);
        await received.editReply({ content: 'done' });
        await received.editReply({ content: 'done!' });
        await received.followUp({ content: 'and more', ...ephemeral });
      });

      expect(interaction.listenerErrors).toEqual([]);
      expect(interaction.acknowledgedBy).toBe('deferReply');
      expect(interaction.replied).toBe(true);
      expect(interaction.response?.content).toBe('done!');
      expect(interaction.response?.ephemeral).toBe(true);
      expect(interaction.followUps.map((message) => message.content)).toEqual(['and more']);
      expect(channel.history).toHaveLength(1);
    });

    it('edits the clicked message with update()', async () => {
      const interaction = await click((received) => received.update({ content: 'clicked', components: [] }));

      expect(interaction.acknowledgedBy).toBe('update');
      expect(interaction.message.content).toBe('clicked');
      expect(interaction.message.buttons).toEqual([]);
    });

    it('fails an acknowledgement that comes later than 3 seconds', async () => {
      const interaction = await click(async (received) => {
        jest.advanceTimersByTime(LIMITS.interactionAckMs + 1);
        await received.reply('too late');
      });

      expect(interaction.listenerErrors[0]).toMatchObject({ code: 10062, message: 'Unknown interaction' });
      expect(interaction.acknowledgedBy).toBeNull();
      expect(interaction.replied).toBe(false);
    });

    it('lets a deferred interaction be answered later, but not after 15 minutes', async () => {
      const interaction = await click(async (received) => {
        await received.deferReply();
        jest.advanceTimersByTime(60 * 1000);
        await received.editReply('a minute later');
        jest.advanceTimersByTime(LIMITS.interactionTokenMs);
        await received.followUp('much later');
      });

      expect(interaction.response?.content).toBe('a minute later');
      expect(interaction.listenerErrors[0]).toMatchObject({ code: 50027 });
    });

    it('reports an interaction nobody acknowledged and one that could not be delivered', async () => {
      const ignored = await click(async () => undefined);
      expect(ignored.acknowledgedBy).toBeNull();

      await client.destroy();
      const message = channel.history[0];
      const undelivered = new EmulatedButtonInteraction(discord, discord.addUser('bob'), message, 'go');
      await expect(discord.dispatch(undelivered)).resolves.toBe(false);
    });

    it('delivers slash commands with their options', async () => {
      let seen: any;
      client.on('interactionCreate', async (interaction: any) => {
        seen = {
          isCommand: interaction.isChatInputCommand(),
          isButton: interaction.isButton(),
          map: interaction.options.getString('map', true),
          missing: interaction.options.getString('other'),
        };
        expect(() => interaction.options.getString('other', true)).toThrow(/other/);
        expect(() => interaction.options.getChannel('map')).toThrow(
          'not emulated: CommandInteractionOptionResolver.getChannel',
        );
        await interaction.reply('ok');
      });
      const interaction = new EmulatedCommandInteraction(discord, discord.addUser('alice'), channel, 'map_add', {
        map: 'ctf1',
      });
      await discord.dispatch(interaction);

      expect(interaction.listenerErrors).toEqual([]);
      expect(interaction.commandName).toBe('map_add');
      expect(seen).toEqual({ isCommand: true, isButton: false, map: 'ctf1', missing: null });
    });

    it('resolves a user option, given as the id of the user', async () => {
      const bob = discord.addUser('bob');
      let seen: any;
      client.on('interactionCreate', async (interaction: any) => {
        seen = { user: interaction.options.getUser('user', true), missing: interaction.options.getUser('other') };
        expect(() => interaction.options.getUser('other', true)).toThrow(/other/);
        expect(() => interaction.options.getUser('stranger')).toThrow(/stranger/);
        await interaction.reply('ok');
      });
      const interaction = new EmulatedCommandInteraction(discord, discord.addUser('alice'), channel, 'unban', {
        user: bob.id,
        stranger: 'no-such-id',
      });
      await discord.dispatch(interaction);

      expect(interaction.listenerErrors).toEqual([]);
      expect(seen).toEqual({ user: bob, missing: null });

      discord.commands = [
        new SlashCommandBuilder()
          .setName('unban')
          .setDescription('x')
          .addUserOption((option) => option.setName('user').setDescription('x').setRequired(true))
          .toJSON(),
      ];
      expect(() => discord.validateCommand(bob.id, 'unban', { user: bob.id })).not.toThrow();
      expect(() => discord.validateCommand(bob.id, 'unban', { user: 'no-such-id' })).toThrow(/id of a user/);
      expect(() => discord.validateCommand(bob.id, 'unban', { user: 5 })).toThrow(/has to be a string/);
    });

    it('checks a slash command invocation against the deployed definition', () => {
      discord.commands = [
        new SlashCommandBuilder()
          .setName('set_mode')
          .setDescription('x')
          .addStringOption((option) =>
            option.setName('mode').setDescription('x').setRequired(true).addChoices({ name: 'Fast', value: 'fast' }),
          )
          .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
          .toJSON(),
      ];
      const admin = discord.addUser('admin', { admin: true });
      const alice = discord.addUser('alice');

      expect(() => discord.validateCommand(admin.id, 'set_mode', { mode: 'fast' })).not.toThrow();
      expect(() => discord.validateCommand(admin.id, 'nope', {})).toThrow('There is no slash command /nope');
      expect(() => discord.validateCommand(alice.id, 'set_mode', { mode: 'fast' })).toThrow(/not available/);
      expect(() => discord.validateCommand(admin.id, 'set_mode', {})).toThrow(/required option "mode" is missing/);
      expect(() => discord.validateCommand(admin.id, 'set_mode', { mode: 'slow' })).toThrow(/not a choice/);
      expect(() => discord.validateCommand(admin.id, 'set_mode', { mode: 'fast', x: 1 })).toThrow(/no option "x"/);
    });
  });
});

describe('in-memory database', () => {
  let db: InMemoryDb;

  const matchFields = (overrides: Record<string, unknown> = {}) => ({
    matchId: 'm1',
    queueId: 'q',
    gamemodeId: 'g',
    players: ['a', 'b'],
    teams: { team1: ['a'], team2: ['b'] },
    map: 'ctf1',
    ...overrides,
  });

  const resultFields = (overrides: Record<string, unknown> = {}) => ({
    matchId: 'm1',
    queueId: 'q',
    gamemodeId: 'g',
    winningTeam: 1,
    map: 'ctf1',
    teams: { team1: ['a'], team2: ['b'] },
    players: ['a', 'b'],
    startedAt: new Date('2026-01-01T10:00:00Z'),
    completedAt: new Date('2026-01-01T10:10:00Z'),
    ...overrides,
  });

  beforeEach(() => {
    db = new InMemoryDb();
  });

  it('applies the defaults of the real schema and drops fields the schema does not have', async () => {
    const { Match } = db.models;

    const match = new Match(matchFields({ notInTheSchema: 'x' }));
    await match.save();

    const [stored] = db.docs('Match');
    expect(stored).toMatchObject({ matchId: 'm1', state: 'initial', readyPlayers: [], discordChannelId: null });
    expect(stored.votes).toEqual({ team1: [], team2: [], cancel: [] });
    expect(stored).not.toHaveProperty('notInTheSchema');
    expect(stored.createdAt).toBeInstanceOf(Date);
    expect(stored.updatedAt).toBeInstanceOf(Date);
  });

  it('validates on save like mongoose', async () => {
    const { Match, MatchResult } = db.models;

    await expect(new Match(matchFields({ queueId: undefined })).save()).rejects.toThrow(/`queueId` is required/);
    await expect(new Match(matchFields({ state: 'bogus' })).save()).rejects.toThrow(/not a valid enum value/);
    await expect(new MatchResult(resultFields({ winningTeam: 3 })).save()).rejects.toThrow(/winningTeam/);
    expect(db.docs('Match')).toEqual([]);
  });

  it('enforces the unique indexes of the schema', async () => {
    const { Match, Rating } = db.models;
    await new Match(matchFields()).save();
    await expect(new Match(matchFields())).toBeDefined();
    await expect(new Match(matchFields()).save()).rejects.toMatchObject({ code: 11000 });

    const rating = {
      player: 'a',
      gamemode: 'g',
      matchId: 'm1',
      before: { mu: 25, sigma: 8 },
      after: { mu: 26, sigma: 7 },
      ordinalBefore: 1,
      ordinalAfter: 5,
      ordinalDiff: 4,
    };
    await Rating.insertMany([rating, { ...rating, player: 'b' }]);
    await expect(Rating.insertMany([{ ...rating, player: 'c' }, rating])).rejects.toThrow(/E11000/);
    // Ordered insert: the row before the duplicate was stored.
    expect(db.docs('Rating').map((row) => row.player)).toEqual(['a', 'b', 'c']);
  });

  it('updates with plain fields, $set and dotted paths, casting through the schema', async () => {
    const { Match } = db.models;
    await new Match(matchFields()).save();

    const result = await Match.updateOne({ matchId: 'm1' }, { state: 'ready_up', notInTheSchema: 1 });
    await Match.updateOne({ matchId: 'm1' }, { $set: { 'votes.team1': ['a'], startedAt: '2026-01-01T00:00:00Z' } });
    const missed = await Match.updateOne({ matchId: 'nope' }, { state: 'closed' });

    expect(result).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
    expect(missed).toMatchObject({ matchedCount: 0, modifiedCount: 0 });
    const [stored] = db.docs('Match');
    expect(stored.state).toBe('ready_up');
    expect(stored.votes.team1).toEqual(['a']);
    expect(stored.startedAt).toEqual(new Date('2026-01-01T00:00:00Z'));
    expect(stored).not.toHaveProperty('notInTheSchema');
  });

  it('answers the filters the bot uses', async () => {
    const { Match, Player } = db.models;
    db.seed(
      'Match',
      matchFields({ matchId: 'active', state: 'in_progress' }),
      matchFields({ matchId: 'closed', state: 'closed' }),
      matchFields({ matchId: 'leftover', state: 'closed', discordChannelId: 'c1' }),
    );
    db.seed('Player', { discordId: 'a', username: 'A' }, { discordId: 'b', username: 'B' });

    const leftovers = await Match.find({
      $or: [{ state: { $nin: ['closed', 'cancelled'] } }, { discordChannelId: { $ne: null } }],
    });
    expect(leftovers.map((match: { matchId: string }) => match.matchId)).toEqual(['active', 'leftover']);
    expect(leftovers[0].toObject()).toMatchObject({ matchId: 'active' });

    expect((await Match.find({ players: 'a' })).length).toBe(3);
    expect((await Match.find({ players: { $in: ['zzz'] } })).length).toBe(0);
    expect((await Player.findOne({ discordId: 'b' })).username).toBe('B');
    expect(await Player.findOne({ discordId: 'c' })).toBeNull();
    expect((await Player.find({ discordId: { $in: ['a', 'c'] } }).lean()).map((p: any) => p.discordId)).toEqual(['a']);
    expect(await Match.exists({ matchId: 'closed' })).toEqual({ _id: expect.any(Number) });
    expect(await Match.countDocuments({ state: 'closed' })).toBe(2);
    expect(await Player.updateMany({}, { $set: { currentMatch: 'x' } })).toMatchObject({ modifiedCount: 2 });
  });

  it('sorts, limits and breaks ties by creation order', async () => {
    const { MatchResult } = db.models;
    const sameTime = new Date('2026-01-02T00:00:00Z');
    db.seed(
      'MatchResult',
      resultFields({ matchId: 'late', completedAt: new Date('2026-01-03T00:00:00Z') }),
      resultFields({ matchId: 'first-of-two', completedAt: sameTime }),
      resultFields({ matchId: 'second-of-two', completedAt: sameTime }),
    );

    const ordered = await MatchResult.find({ gamemodeId: 'g' }).sort({ completedAt: 1, _id: 1 }).lean();
    const newest = await MatchResult.findOne({}).sort({ completedAt: -1 });
    const limited = await MatchResult.find({}).sort({ completedAt: 1, _id: -1 }).limit(1);

    expect(ordered.map((result: any) => result.matchId)).toEqual(['first-of-two', 'second-of-two', 'late']);
    expect(newest.matchId).toBe('late');
    expect(limited.map((result: any) => result.matchId)).toEqual(['second-of-two']);
  });

  it('runs the aggregations the bot uses', async () => {
    const { MatchResult } = db.models;
    db.seed(
      'MatchResult',
      resultFields({ matchId: 'm1', winningTeam: 1 }),
      resultFields({ matchId: 'm2', winningTeam: 2, map: 'ctf2', completedAt: new Date('2026-01-02T00:00:00Z') }),
      resultFields({ matchId: 'm3', winningTeam: 1, completedAt: new Date('2026-01-03T00:00:00Z') }),
    );

    const wins = await MatchResult.aggregate([
      { $match: { gamemodeId: 'g' } },
      { $project: { winners: { $cond: [{ $eq: ['$winningTeam', 1] }, '$teams.team1', '$teams.team2'] } } },
      { $unwind: '$winners' },
      { $group: { _id: '$winners', wins: { $sum: 1 } } },
    ]);
    const lastMaps = await MatchResult.aggregate([
      { $match: { queueId: 'q', players: { $in: ['a'] } } },
      { $sort: { completedAt: -1 } },
      { $unwind: '$players' },
      { $match: { players: { $in: ['a'] } } },
      { $group: { _id: '$players', map: { $first: '$map' } } },
    ]);

    expect(wins).toEqual([
      { _id: 'a', wins: 2 },
      { _id: 'b', wins: 1 },
    ]);
    expect(lastMaps).toEqual([{ _id: 'a', map: 'ctf1' }]);
  });

  it('hands out copies, so changing a result does not change the store', async () => {
    const { Player } = db.models;
    await new Player({ discordId: 'a', username: 'A' }).save();

    const found = await Player.findOne({ discordId: 'a' });
    found.currentQueues.push('q');
    const plain = found.toObject();
    plain.username = 'changed';

    expect(db.docs('Player')[0]).toMatchObject({ username: 'A', currentQueues: [] });
  });

  it('throws "not emulated" for what it does not support', async () => {
    const { Match } = db.models;

    expect(() => Match.findById('x')).toThrow('not emulated: Match.findById');
    expect(() => Match.findOneAndUpdate({}, {})).toThrow('not emulated: Match.findOneAndUpdate');
    expect(() => Match.find({}).populate('x')).toThrow('not emulated: Query.populate');
    db.seed('Match', matchFields());
    await expect(Match.find({ map: { $regex: 'x' } })).rejects.toThrow('not emulated: query operator $regex');
    await expect(Match.updateOne({}, { $push: { players: 'c' } })).rejects.toThrow(
      'not emulated: update operator $push',
    );
    await expect(Match.aggregate([{ $lookup: {} }])).rejects.toThrow('not emulated: aggregation stage $lookup');
  });

  it('records operations and can make one fail or wait', async () => {
    const { Player } = db.models;
    db.failNext('Player.save', new Error('disk full'));

    await expect(new Player({ discordId: 'a', username: 'A' }).save()).rejects.toThrow('disk full');
    await new Player({ discordId: 'a', username: 'A' }).save();

    const gate = db.pause('Player.findOne');
    let found: unknown = 'pending';
    const query = Player.findOne({ discordId: 'a' }).then((player: unknown) => (found = player));
    await gate.reached;
    expect(found).toBe('pending');
    gate.release();
    await query;

    expect(found).toMatchObject({ discordId: 'a' });
    expect(db.ops).toEqual(['Player.save', 'Player.save', 'Player.findOne']);
  });
});
