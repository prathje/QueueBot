/** `t:<tournamentId>:<action>[:<arg>]`, the custom id of every button, menu and form of the tournament layer. */
export const BUTTON_PREFIX = 't';
export const buttonId = (tournamentId: string, action: string, arg?: string): string =>
  [BUTTON_PREFIX, tournamentId, action, ...(arg === undefined ? [] : [arg])].join(':');
