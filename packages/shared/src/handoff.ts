// What a handoff is made of, shared by the server and the web: no Node imports, nothing here touches the database.
export { HANDOFF_STATUSES, type HandoffStatus } from './db/enums.ts';

/** How long a sent handoff is held back so the sender can take it back; nothing leaves before this has passed. */
export const UNDO_SEND_SECONDS = 60;

/** A sender nudges one recipient of one handoff at most once in this many seconds. */
export const NUDGE_INTERVAL_SECONDS = 3600;
