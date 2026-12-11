import type { Orm } from '../db.ts';
import type { ActorResolver } from '../permissions/load-actor.ts';

/** What every planning router is given: the database, the actor resolver and the clock of the process. */
export type PlanningRouteDeps = { orm: Orm; auth: ActorResolver; now?: () => Date };
