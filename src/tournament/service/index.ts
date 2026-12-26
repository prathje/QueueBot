/**
 * The Discord-facing layer of tournaments, on top of the pure core (..) and the store (../storage).
 *
 *   manager.ts         one per bot: the button listener, the tick timer, the slash commands
 *   service.ts         one per gamemode: creation, registration, status message, phases, cancellation
 *   channels.ts        the permanent channels, the council check, the match category
 *   meta.ts            the versioned service data kept in the store's `meta`
 *   enrolment.ts       the sign-up records and their pure rules
 *   render.ts          every text and message of the layer
 *   time.ts            the start time an administrator types
 *   slash_commands.ts  the command definitions
 */
export * from './channels';
export * from './enrolment';
export * from './limits';
export * from './manager';
export * from './meta';
export * from './render';
export * from './service';
export * from './slash_commands';
export * from './time';
