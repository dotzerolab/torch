/**
 * How long a page that starts cold may take to show the issues of its team. The first shapes of a page are created by
 * the sync service on demand, and a page that was just reloaded reads its device copy before the states arrive, which
 * can take seconds on a busy machine (a CI runner has two cores for the database, the sync service, both servers and
 * the browser). It is the wait for the page to be ready, not a budget of the product: those keep their own, smaller
 * numbers in the specs that measure them.
 */
export const FIRST_SYNC_MS = 20_000;
