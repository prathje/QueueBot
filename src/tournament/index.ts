/**
 * Pure domain core of tournaments: no Discord, no database, no clock, no randomness of its own.
 *
 * A tournament is a configuration plus an append-only log of events; `replay(config, events)` is its state.
 * Commands (commands.ts) check a request against the state and return the events to append, queries
 * (queries.ts, schedule.ts) read the state, format.ts renders it as text for Discord.
 */
export * from './types';
export * from './rng';
export * from './settings';
export * from './planning';
export * from './capacity';
export * from './draft';
export * from './pairing';
export * from './standings';
export * from './encounter';
export * from './reducer';
export * from './queries';
export * from './commands';
export * from './schedule';
export * from './format';
