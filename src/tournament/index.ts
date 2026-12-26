/**
 * Pure domain core of tournaments: no Discord, no database, no clock, no randomness of its own.
 *
 * A tournament is a configuration plus an append-only log of events; `replay(config, events)` is its state.
 * Commands (commands.ts) check a request against the state and return the events to append, queries
 * (queries.ts, schedule.ts) read the state, format.ts renders it as text for Discord.
 *
 * Persistence: config and events are all that has to be stored (the state can be stored too, as a cache; it is
 * plain JSON as well). Ids are strings, times are epoch milliseconds, there are no Dates or database types. Event
 * ids are `e<position in the log>`, so "append only if the log still has the length the command saw" doubles as
 * the concurrency check: applyEvent refuses an event whose id is already in the log.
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
