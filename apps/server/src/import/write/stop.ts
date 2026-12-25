// A run that ends on purpose: what it found while writing is not what the plan was made on, and nothing visible has been
// written yet. The report says what; a new plan (a new dry run) starts from what is stored now. Not an error of the program.

export type WriteStopCode =
  /** Somebody took an address or a handle the import counted on, or a person it matched is gone. */
  | 'people_changed'
  /** A team was written by an earlier run that is not finished, and its key no longer fits. */
  | 'team_changed';

export class WriteStop extends Error {
  readonly code: WriteStopCode;
  constructor(code: WriteStopCode) {
    super(code);
    this.code = code;
  }
}
Object.defineProperty(WriteStop.prototype, 'name', { value: 'WriteStop' });
