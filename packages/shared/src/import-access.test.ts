import { describe, expect, it } from 'vitest';
import {
  IMPORT_KINDS,
  IMPORT_NOTE_CODES,
  IMPORT_PHASES,
  IMPORT_RUN_STATUSES,
  importOptions,
  STAGED_KINDS,
} from './import-access.ts';

const valid = {
  teamIds: ['t1', 't2'],
  privateTeamIds: ['t2'],
  emailOverrides: { u1: 'someone@example.test' },
  workspaceDocumentsTeamId: 't1',
  conflicts: 'keep_local',
  confirmExposure: false,
};

describe('importOptions', () => {
  it('accepts a complete set of options and keeps it as it is', () => {
    expect(importOptions.parse(valid)).toEqual(valid);
    expect(
      importOptions.parse({
        ...valid,
        privateTeamIds: [],
        emailOverrides: {},
        workspaceDocumentsTeamId: null,
        conflicts: 'take_source',
        confirmExposure: true,
      }),
    ).toMatchObject({ conflicts: 'take_source', workspaceDocumentsTeamId: null });
  });

  it('refuses an unknown key', () => {
    expect(importOptions.safeParse({ ...valid, extra: true }).success).toBe(false);
  });

  it('refuses a private team outside teamIds', () => {
    expect(importOptions.safeParse({ ...valid, privateTeamIds: ['t3'] }).success).toBe(false);
  });

  it('refuses no team, 101 teams and a repeated team', () => {
    expect(importOptions.safeParse({ ...valid, teamIds: [], privateTeamIds: [] }).success).toBe(
      false,
    );
    const many = Array.from({ length: 101 }, (_, i) => `t${i}`);
    expect(importOptions.safeParse({ ...valid, teamIds: many, privateTeamIds: [] }).success).toBe(
      false,
    );
    expect(
      importOptions.safeParse({ ...valid, teamIds: many.slice(0, 100), privateTeamIds: [] })
        .success,
    ).toBe(true);
    expect(importOptions.safeParse({ ...valid, teamIds: ['t1', 't1'] }).success).toBe(false);
    expect(importOptions.safeParse({ ...valid, privateTeamIds: ['t2', 't2'] }).success).toBe(false);
  });

  it('refuses an invalid email, and writes a valid one in lower case', () => {
    for (const email of ['', 'not-an-email', 'a@b', 'x'.repeat(250) + '@example.test']) {
      expect(importOptions.safeParse({ ...valid, emailOverrides: { u1: email } }).success).toBe(
        false,
      );
    }
    expect(
      importOptions.parse({ ...valid, emailOverrides: { u1: '  Someone@Example.TEST ' } })
        .emailOverrides,
    ).toEqual({ u1: 'someone@example.test' });
  });

  it('refuses an unknown conflict rule, a missing field and an empty id', () => {
    expect(importOptions.safeParse({ ...valid, conflicts: 'ours' }).success).toBe(false);
    const { confirmExposure: _omitted, ...missing } = valid;
    expect(importOptions.safeParse(missing).success).toBe(false);
    expect(importOptions.safeParse({ ...valid, teamIds: [''], privateTeamIds: [] }).success).toBe(
      false,
    );
    expect(importOptions.safeParse({ ...valid, workspaceDocumentsTeamId: '' }).success).toBe(false);
  });
});

describe('the lists', () => {
  it('have the members the database and the phases rely on, each once', () => {
    for (const list of [IMPORT_KINDS, IMPORT_PHASES, IMPORT_RUN_STATUSES, IMPORT_NOTE_CODES]) {
      expect(new Set(list).size).toBe(list.length);
    }
    expect(IMPORT_PHASES).toEqual(['fetch', 'plan', 'write', 'publish', 'files', 'close']);
    expect(IMPORT_RUN_STATUSES).toEqual([
      'queued',
      'running',
      'paused',
      'done',
      'failed',
      'canceled',
    ]);
    expect(IMPORT_KINDS).toHaveLength(16);
  });

  it('the staged kinds hold every counted kind, the three parts that are only read, and no duplicate', () => {
    expect(new Set(STAGED_KINDS).size).toBe(STAGED_KINDS.length);
    for (const kind of IMPORT_KINDS) expect(STAGED_KINDS).toContain(kind);
    expect(
      STAGED_KINDS.filter((kind) => !(IMPORT_KINDS as readonly string[]).includes(kind)),
    ).toEqual(['membership', 'initiative_project', 'initiative_update']);
  });

  it('keeps every note code short enough for the column that stores it', () => {
    for (const code of IMPORT_NOTE_CODES) expect(code).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    expect(IMPORT_NOTE_CODES).toHaveLength(7 + 17 + 11);
  });
});
