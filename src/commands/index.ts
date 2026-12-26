import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { exportCommands } from './export';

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
    .setName('queue_map_add')
    .setDescription('Add a map to the queue map pool (Admin only)')
    .addStringOption((option) => option.setName('map').setDescription('The map name to add').setRequired(true))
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

  ...exportCommands,
];
