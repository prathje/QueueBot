import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { config } from '../config/environment';
import { MAX_MAP_NAME, MAX_REASON } from '../utils/text';
import { exportCommands } from './export';
import { testPlayerCommands, tournamentCommands } from '../tournament/service/slash_commands';

// Simple array of command data for deployment
export const commands = [
  new SlashCommandBuilder()
    .setName('queue_disable')
    .setDescription('Disable this queue (Admin only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('queue_enable')
    .setDescription('Enable this queue (Admin only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('queue_set_algorithm')
    .setDescription('Set the queue matchmaking algorithm (Admin only)')
    .addStringOption((option) =>
      option
        .setName('algorithm')
        .setDescription('The matchmaking algorithm to use')
        .setRequired(true)
        .addChoices(
          { name: 'Random Teams', value: 'random teams' },
          { name: 'Fairest', value: 'fair teams' },
          { name: 'Fair (Top 2)', value: 'fair top 2' },
          { name: 'Fair (Top 3)', value: 'fair top 3' },
          { name: 'Fair (Top 4)', value: 'fair top 4' },
        ),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('queue_set_map_selection')
    .setDescription('Set how the matches of this queue get their map (Admin only)')
    .addStringOption((option) =>
      option
        .setName('mode')
        .setDescription('Random map, map bans by the teams, or a map vote by the players')
        .setRequired(true)
        .addChoices(
          { name: 'Random', value: 'random' },
          { name: 'Ban', value: 'ban' },
          { name: 'Vote', value: 'vote' },
        ),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('queue_map_add')
    .setDescription('Add a map to the queue map pool (Admin only)')
    .addStringOption((option) =>
      option.setName('map').setDescription('The map name to add').setMaxLength(MAX_MAP_NAME).setRequired(true),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('queue_map_remove')
    .setDescription('Remove a map from the queue map pool (Admin only)')
    .addStringOption((option) => option.setName('map').setDescription('The map name to remove').setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('queue_unban')
    .setDescription('Lift the queue ban or cooldown of a player and forget their missed ready-ups (Admin only)')
    .addUserOption((option) => option.setName('user').setDescription('The player to unban').setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('match_force_result')
    .setDescription('Set the result of a running queue match (Admin only)')
    .addStringOption((option) =>
      option
        .setName('match')
        .setDescription('The match id: the 8 characters in the name of the match channel, or the full id')
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName('team')
        .setDescription('The team that won')
        .setRequired(true)
        .addChoices({ name: 'Red', value: 'red' }, { name: 'Blue', value: 'blue' }),
    )
    .addStringOption((option) =>
      option
        .setName('reason')
        .setDescription('Shown to the players in the match channel')
        .setMaxLength(MAX_REASON)
        .setRequired(false),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName('match_cancel')
    .setDescription('Cancel a running queue match without a result (Admin only)')
    .addStringOption((option) =>
      option
        .setName('match')
        .setDescription('The match id: the 8 characters in the name of the match channel, or the full id')
        .setRequired(true),
    )
    .addStringOption((option) =>
      option.setName('reason').setDescription('Sent to the players by DM').setMaxLength(MAX_REASON).setRequired(false),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  ...exportCommands,
  ...tournamentCommands,
];

/** What this bot registers with Discord: the commands for simulated players only where those are allowed. */
export const commandsToDeploy = () => [...commands, ...(config.tournament.testPlayers ? testPlayerCommands : [])];
