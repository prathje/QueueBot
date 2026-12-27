/** The slash commands of the tournament layer. They are deployed with the others (src/commands/index.ts). */
import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import {
  MAX_CHECKIN_MINUTES,
  MAX_NAME_LENGTH,
  MAX_START_GRACE_MINUTES,
  MAX_START_NOW_MINUTES,
  MAX_TEAM_SIZE,
} from './limits';
import { DEFAULT_SIMS, MAX_SIM_GAME_SECONDS, MAX_SIMS } from './sims';
import { START_FORMAT } from './time';

const gamemodeOption = (option: import('discord.js').SlashCommandStringOption) =>
  option
    .setName('gamemode')
    .setDescription('The id of the gamemode, e.g. gctf. Not needed in a channel of the gamemode')
    .setRequired(false);

export const tournamentCommands = [
  new SlashCommandBuilder()
    .setName('tournament_create')
    .setDescription('Create a tournament for this gamemode and open its registration (Admin only)')
    .addStringOption((option) =>
      option
        .setName('start')
        .setDescription(`When it starts: ${START_FORMAT}, 24 h, Europe/Berlin time unless the gamemode says otherwise`)
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('The name of the tournament; "<Gamemode> Tournament" when left out')
        .setMaxLength(MAX_NAME_LENGTH)
        .setRequired(false),
    )
    .addIntegerOption((option) =>
      option
        .setName('team_size')
        .setDescription('Players per team; default: 2 if the gamemode has a 2v2 queue, else its largest team size')
        .setMinValue(1)
        .setMaxValue(MAX_TEAM_SIZE)
        .setRequired(false),
    )
    .addStringOption((option) =>
      option
        .setName('team_size_mode')
        .setDescription('automatic: teams of 2, or of 3 if enough players are signed up when check-in opens')
        .addChoices({ name: 'fixed', value: 'fixed' }, { name: 'automatic', value: 'auto' })
        .setRequired(false),
    )
    .addBooleanOption((option) =>
      option
        .setName('rated')
        .setDescription('Whether the results count for the ratings (default: yes). No for a test tournament')
        .setRequired(false),
    )
    .addIntegerOption((option) =>
      option
        .setName('checkin_minutes')
        .setDescription('How many minutes before the start check-in opens (default: 15)')
        .setMinValue(0)
        .setMaxValue(MAX_CHECKIN_MINUTES)
        .setRequired(false),
    )
    .addIntegerOption((option) =>
      option
        .setName('grace_minutes')
        .setDescription('How many minutes after the start check-in closes and the first matches begin (default: 5)')
        .setMinValue(0)
        .setMaxValue(MAX_START_GRACE_MINUTES)
        .setRequired(false),
    )
    .addStringOption(gamemodeOption)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('tournament_cancel')
    .setDescription('Cancel the active tournament of this gamemode (Admin only)')
    .addStringOption((option) =>
      option
        .setName('reason')
        .setDescription('Shown in the weekly channel and sent to the players who signed up')
        .setMaxLength(300)
        .setRequired(true),
    )
    .addStringOption(gamemodeOption)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('tournament_start_now')
    .setDescription('Trial runs: open check-in now and start the active tournament in a few minutes (Admin only)')
    .addIntegerOption((option) =>
      option
        .setName('minutes')
        .setDescription('Minutes from now until the start (default: 5); the first matches follow when check-in closes')
        .setMinValue(1)
        .setMaxValue(MAX_START_NOW_MINUTES)
        .setRequired(false),
    )
    .addStringOption(gamemodeOption)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('tournament_close_poll')
    .setDescription('Close the time poll of the weekly tournament early, after a confirm step (Admin only)')
    .addStringOption(gamemodeOption)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('tournament_council')
    .setDescription('Add or remove members of the tournament council of this gamemode by hand (Admin only)')
    .addSubcommand((sub) =>
      sub
        .setName('add')
        .setDescription('Give somebody access to the council channel; no election takes it away')
        .addUserOption((option) => option.setName('user').setDescription('Who').setRequired(true))
        .addStringOption(gamemodeOption),
    )
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Take the access to the council channel away, also a seat from the election')
        .addUserOption((option) => option.setName('user').setDescription('Who').setRequired(true))
        .addStringOption(gamemodeOption),
    )
    .addSubcommand((sub) =>
      sub.setName('list').setDescription('Show who is in the council, and why').addStringOption(gamemodeOption),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  // Not restricted in Discord: the council (whoever sees the council channel) may use it too. The bot checks.
  new SlashCommandBuilder()
    .setName('tournament_info')
    .setDescription('Show the state of the tournament of this gamemode: ids, phase, deadlines (council only)')
    .addStringOption(gamemodeOption),

  new SlashCommandBuilder()
    .setName('tournament_log')
    .setDescription('List what was decided in the tournament of this gamemode, with the ids to undo it (council only)')
    .addIntegerOption((option) =>
      option.setName('page').setDescription('1 is the newest').setMinValue(1).setMaxValue(1000).setRequired(false),
    )
    .addStringOption(gamemodeOption),

  new SlashCommandBuilder()
    .setName('tournament_undo')
    .setDescription('Undo a decision in the tournament of this gamemode, after a confirm step (council only)')
    .addStringOption((option) =>
      option
        .setName('event')
        .setDescription('The id of the decision, e.g. e12 or m3, see /tournament_log')
        .setMaxLength(20)
        .setRequired(true),
    )
    .addStringOption(gamemodeOption),
];

/** Only deployed on a bot that allows simulated players (TOURNAMENT_TEST_PLAYERS), see sims.ts. */
export const testPlayerCommands = [
  new SlashCommandBuilder()
    .setName('tournament_test_fill')
    .setDescription('Trial runs: sign simulated players up for the active unrated tournament (Admin only)')
    .addIntegerOption((option) =>
      option
        .setName('count')
        .setDescription('How many: 7 and you make four teams of two, 3 and you make four players for 1v1')
        .setMinValue(1)
        .setMaxValue(MAX_SIMS)
        .setRequired(true),
    )
    .addBooleanOption((option) =>
      option.setName('premade').setDescription('They form teams of their own (default: no)').setRequired(false),
    )
    .addBooleanOption((option) =>
      option
        .setName('decisions')
        .setDescription('They propose maps and vote on the maps and the council (default: yes)')
        .setRequired(false),
    )
    .addIntegerOption((option) =>
      option
        .setName('game_seconds')
        .setDescription(`How long a game between simulated players takes (default: ${DEFAULT_SIMS.gameSeconds})`)
        .setMinValue(1)
        .setMaxValue(MAX_SIM_GAME_SECONDS)
        .setRequired(false),
    )
    .addBooleanOption((option) =>
      option
        .setName('scores')
        .setDescription('Games between them get a made-up score (default: no)')
        .setRequired(false),
    )
    .addStringOption(gamemodeOption)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('tournament_test_sim')
    .setDescription('Trial runs: make a simulated player misbehave, or take it out (Admin only)')
    .addStringOption((option) =>
      option
        .setName('action')
        .setDescription('What it does')
        .setRequired(true)
        .addChoices(
          { name: 'Miss the next ready-up', value: 'miss_ready' },
          { name: 'Refuse to vote for a winner', value: 'refuse_vote' },
          { name: 'Vote for a winner again', value: 'vote_again' },
          { name: 'Withdraw', value: 'withdraw' },
          { name: 'Remove (before the start: with its votes)', value: 'remove' },
        ),
    )
    .addIntegerOption((option) =>
      option
        .setName('sim')
        .setDescription('The number in its name. Left out: all of them (not for a missed ready-up or a withdrawal)')
        .setMinValue(1)
        .setMaxValue(MAX_SIMS)
        .setRequired(false),
    )
    .addStringOption(gamemodeOption)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
];

/** The commands the TournamentManager handles. */
export const TOURNAMENT_COMMAND_NAMES: ReadonlySet<string> = new Set(
  [...tournamentCommands, ...testPlayerCommands].map((command) => command.name),
);
