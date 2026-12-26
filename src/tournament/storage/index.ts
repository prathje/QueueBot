/**
 * Storage of tournaments: the TournamentStore interface (./types.ts states the guarantees) and its in-memory
 * reference implementation.
 *
 * MongoTournamentStore is deliberately not re-exported: import it from './mongo' where the bot is wired up, so
 * that nothing else pulls mongoose in. A SQLite store would be one more file next to it.
 */
export * from './types';
export { NotJsonError, toJson } from './json';
export { InMemoryTournamentData, InMemoryTournamentStore } from './memory';
export type { StoreGate, StoreOp } from './memory';
