// What the server answers for the charts of one cycle. No Node imports: this file reaches the browser bundle.

export type CycleStatsDay = {
  /** The local calendar day in the zone the cycle was planned in (`YYYY-MM-DD`). */
  day: string;
  /** Scope and completed work at the end of that day, in the chosen unit. */
  scope: number;
  completed: number;
  /** The same two numbers counted in issues, whatever the unit. */
  scopeCount: number;
  completedCount: number;
};

export type CycleStats = {
  cycleId: string;
  /** `points` when any issue of the cycle has an estimate, else `count`. */
  unit: 'points' | 'count';
  /** One entry per day that has ended, plus today while the cycle runs. */
  days: CycleStatsDay[];
  summary: {
    scopeAtStart: number;
    /** Issues put into the cycle by a person after it started. */
    added: number;
    /** Issues taken out of it by a person after it started. */
    removed: number;
    completed: number;
    /** Issues that came in from the cycle before, and those that went on to the next one, at the changeover. */
    rolledOverIn: number;
    rolledOverOut: number;
    remaining: number;
  };
  byState: { stateType: string; count: number; points: number }[];
};
