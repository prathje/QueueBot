/**
 * The slash command definitions that get deployed to Discord. Renaming a command or an option, or dropping a
 * choice, silently breaks the handlers that look them up by name.
 */
jest.mock('../src/models', () => ({}));
jest.mock('../src/models/MatchResult', () => ({ MatchResult: {} }));
jest.mock('../src/models/Player', () => ({ Player: {} }));
jest.mock('../src/services/players', () => ({ PlayerService: { getInstance: jest.fn() } }));

import { ApplicationCommandOptionType, PermissionFlagsBits } from 'discord.js';
import { commands } from '../src/commands';
import { exportCommands } from '../src/commands/export';
import { MatchmakingAlgorithm } from '../src/services/matchmaking';

const definitions = commands.map((command) => command.toJSON());
const definition = (name: string) => definitions.find((candidate) => candidate.name === name)!;

describe('slash command definitions', () => {
  test('defines exactly the known commands, each once', () => {
    expect(definitions.map((candidate) => candidate.name)).toEqual([
      'queue_disable',
      'queue_enable',
      'queue_set_algorithm',
      'queue_map_add',
      'queue_map_remove',
      'queue_unban',
      'export_matches',
      'export_players',
    ]);
  });

  test('includes the export commands', () => {
    exportCommands.forEach((command) => expect(commands).toContain(command));
  });

  test('every command is restricted to administrators by default', () => {
    definitions.forEach((candidate) => {
      expect(candidate.default_member_permissions).toBe(PermissionFlagsBits.Administrator.toString());
    });
  });

  test('every command and option satisfies the limits Discord enforces', () => {
    definitions.forEach((candidate) => {
      expect(candidate.name).toMatch(/^[a-z0-9_-]{1,32}$/);
      expect(candidate.description.length).toBeGreaterThan(0);
      expect(candidate.description.length).toBeLessThanOrEqual(100);
      (candidate.options ?? []).forEach((option) => {
        expect(option.name).toMatch(/^[a-z0-9_-]{1,32}$/);
        expect(option.description.length).toBeGreaterThan(0);
        expect(option.description.length).toBeLessThanOrEqual(100);
      });
    });
  });

  test.each(['queue_disable', 'queue_enable', 'export_matches', 'export_players'])('%s takes no options', (name) => {
    expect(definition(name).options ?? []).toEqual([]);
  });

  test('queue_unban takes one required user option "user"', () => {
    expect(definition('queue_unban').options).toEqual([
      expect.objectContaining({ name: 'user', type: ApplicationCommandOptionType.User, required: true }),
    ]);
  });

  test.each(['queue_map_add', 'queue_map_remove'])('%s takes one required free-text option "map"', (name) => {
    const options = definition(name).options as any[];

    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({
      name: 'map',
      type: ApplicationCommandOptionType.String,
      required: true,
    });
    expect(options[0].choices ?? []).toEqual([]);
  });

  describe('queue_set_algorithm', () => {
    const options = definition('queue_set_algorithm').options as any[];

    test('takes one required string option "algorithm"', () => {
      expect(options).toHaveLength(1);
      expect(options[0]).toMatchObject({
        name: 'algorithm',
        type: ApplicationCommandOptionType.String,
        required: true,
      });
    });

    test('offers exactly the algorithms the matchmaker knows, by their stored value', () => {
      const values = options[0].choices.map((choice: { value: string }) => choice.value);

      expect([...values].sort()).toEqual(Object.values(MatchmakingAlgorithm).sort());
      expect(new Set(values).size).toBe(values.length);
    });

    test('every choice has a distinct label', () => {
      const names = options[0].choices.map((choice: { name: string }) => choice.name);

      names.forEach((name: string) => expect(name.length).toBeGreaterThan(0));
      expect(new Set(names).size).toBe(names.length);
    });
  });

  // Queues store the algorithm by value; changing a value orphans existing queue documents.
  test('the stored values of the matchmaking algorithms are unchanged', () => {
    expect(MatchmakingAlgorithm).toEqual({
      RANDOM_TEAMS: 'random teams',
      FAIR_TEAMS: 'fair teams',
      FAIR_TOP_2: 'fair top 2',
      FAIR_TOP_3: 'fair top 3',
      FAIR_TOP_4: 'fair top 4',
    });
  });
});
