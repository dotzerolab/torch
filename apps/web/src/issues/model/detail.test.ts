import { t } from '@torch/shared/i18n';
import { describe, expect, it } from 'vitest';
import type { SyncedActivity, SyncedIssueRelation } from '../../sync/collections.ts';
import { makeRow, STATES } from '../testing.ts';
import {
  ACTIVITY_KEYS,
  type ActivityLookup,
  describeActivity,
  importedDetails,
  relationCandidates,
  relationsOf,
  subIssueProgress,
} from './detail.ts';

const rel = (type: string, from: string, to: string): SyncedIssueRelation => ({
  id: `${type}-${from}-${to}`,
  workspace_id: 'w',
  issue_id: from,
  related_issue_id: to,
  type,
  created_by: 'me',
  created_at: '2026-11-01T00:00:00Z',
});

describe('relationsOf', () => {
  it('reads each relation from the end of the issue', () => {
    const rows = [rel('blocks', 'a', 'b'), rel('related', 'b', 'c'), rel('duplicate', 'c', 'a')];
    expect(relationsOf(rows, 'a')).toEqual([
      { id: 'blocks-a-b', kind: 'blocks', otherId: 'b' },
      { id: 'duplicate-c-a', kind: 'duplicated_by', otherId: 'c' },
    ]);
    expect(relationsOf(rows, 'b')).toEqual([
      { id: 'blocks-a-b', kind: 'blocked_by', otherId: 'a' },
      { id: 'related-b-c', kind: 'related', otherId: 'c' },
    ]);
    expect(relationsOf(rows, 'c')).toEqual([
      { id: 'related-b-c', kind: 'related', otherId: 'b' },
      { id: 'duplicate-c-a', kind: 'duplicate', otherId: 'a' },
    ]);
  });

  it('skips a type it does not know', () => {
    expect(relationsOf([rel('mystery', 'a', 'b')], 'a')).toEqual([]);
  });
});

describe('relationCandidates', () => {
  // 11 issues match "ENG-3" (ENG-3 and ENG-30 to ENG-39), and ENG-3 comes after nine of them.
  const rows = [...Array.from({ length: 10 }, (_, i) => makeRow(30 + i)), makeRow(3), makeRow(1)];
  const options = { selfId: 'i1', taken: new Set<string>(), limit: 8 };

  it('lists the issue whose identifier was typed first, then the identifiers that start with it', () => {
    const found = relationCandidates(rows, 'ENG-3', options).map((row) => row.identifier);
    expect(found).toHaveLength(8);
    expect(found.slice(0, 3)).toEqual(['ENG-3', 'ENG-30', 'ENG-31']);
  });

  it('puts an identifier match before a title match, and keeps the order of the rows within a group', () => {
    const titled = [
      makeRow(7, { title: 'about ENG-9' }),
      makeRow(9),
      makeRow(90),
      makeRow(8, { title: 'about ENG-9 too' }),
    ];
    const found = relationCandidates(titled, 'eng-9', { ...options, selfId: 'none' });
    expect(found.map((row) => row.identifier)).toEqual(['ENG-9', 'ENG-90', 'ENG-7', 'ENG-8']);
  });

  it('leaves out the issue itself and the ones that are already related', () => {
    const found = relationCandidates(rows, 'ENG-3', {
      ...options,
      selfId: 'i3',
      taken: new Set(['i30']),
    });
    expect(found.map((row) => row.identifier)).not.toContain('ENG-3');
    expect(found.map((row) => row.identifier)).not.toContain('ENG-30');
  });

  it('is empty for a blank query', () => {
    expect(relationCandidates(rows, '  ', options)).toEqual([]);
  });
});

describe('subIssueProgress', () => {
  const states = new Map(STATES.map((state) => [state.id, state]));
  it('counts the completed sub-issues out of all of them', () => {
    const rows = [
      makeRow(1),
      makeRow(2, { parent_id: 'i1', state_id: 's3' }),
      makeRow(3, { parent_id: 'i1', state_id: 's1' }),
      makeRow(4, { parent_id: 'i1', state_id: 's3' }),
      makeRow(5, { parent_id: 'i9', state_id: 's3' }),
    ];
    const { children, done } = subIssueProgress(rows, 'i1', states);
    expect(children.map((row) => row.id)).toEqual(['i2', 'i3', 'i4']);
    expect(done).toBe(2);
  });
});

const lookup: ActivityLookup = {
  member: (id) => ({ m1: 'Ada' })[id],
  state: (id) => ({ s1: 'Todo' })[id],
  label: (id) => ({ l1: 'Bug' })[id],
  priority: (value) => `P${value}`,
  none: 'none',
  someone: 'someone',
};
const entry = (type: string, extra: Partial<SyncedActivity> = {}) => ({
  type,
  actor_id: 'm1',
  field: null,
  from_value: null,
  to_value: null,
  ...extra,
});
const describe1 = (row: ReturnType<typeof entry>) => describeActivity(row, lookup, (key) => key);

describe('describeActivity', () => {
  it('names the actor, and says someone for one it does not know', () => {
    expect(describe1(entry('issue.created')).vars.actor).toBe('Ada');
    expect(describe1(entry('issue.created', { actor_id: 'gone' })).vars.actor).toBe('someone');
    expect(describe1(entry('issue.created', { actor_id: null })).vars.actor).toBe('someone');
  });

  it('a field change names the field and both values', () => {
    expect(
      describe1(
        entry('issue.field_changed', { field: 'stateId', from_value: 's1', to_value: 'sx' }),
      ),
    ).toEqual({
      key: 'issue.activity.field_changed',
      vars: { actor: 'Ada', field: 'state', from: 'Todo', to: 'none' },
    });
    expect(
      describe1(entry('issue.field_changed', { field: 'priority', from_value: 0, to_value: 2 }))
        .vars,
    ).toMatchObject({ from: 'none', to: 'P2' });
  });

  it('a description change shows no text', () => {
    expect(
      describe1(
        entry('issue.field_changed', {
          field: 'description',
          from_value: 'secret',
          to_value: 'more',
        }),
      ),
    ).toEqual({ key: 'issue.activity.description', vars: { actor: 'Ada' } });
  });

  it('a label line names the label that was added or removed', () => {
    expect(describe1(entry('issue.label_added', { to_value: 'l1' })).vars.label).toBe('Bug');
    expect(describe1(entry('issue.label_removed', { from_value: 'zz' })).vars.label).toBe('none');
  });

  it('an imported issue says where it came from, by its identifier there and here', () => {
    expect(
      describe1(
        entry('issue.imported', {
          to_value: { source: 'Linear', identifier: 'ENG-12', states: [], author: 'Eve' },
        }),
      ),
    ).toEqual({ key: 'issue.activity.imported', vars: { identifier: 'ENG-12' } });
    // No identifier (an older or odd row) still reads as a sentence.
    expect(describe1(entry('issue.imported', { to_value: null })).vars.identifier).toBe('none');
    expect(
      describe1(entry('issue.imported', { to_value: { identifier: 42 } })).vars.identifier,
    ).toBe('none');
  });

  it('a later import names the fields it changed, and says nothing of a field it does not know', () => {
    expect(
      describe1(
        entry('issue.import_updated', { to_value: { fields: ['title', 'stateId', 'nonsense'] } }),
      ),
    ).toEqual({
      key: 'issue.activity.import_updated',
      vars: { fields: 'title, state' },
    });
    expect(describe1(entry('issue.import_updated', { to_value: { fields: [] } })).key).toBe(
      'issue.activity.import_updated_any',
    );
    expect(describe1(entry('issue.import_updated', { to_value: 'x' })).key).toBe(
      'issue.activity.import_updated_any',
    );
  });

  it('an unknown type or field is a plain "updated"', () => {
    expect(describe1(entry('issue.mystery')).key).toBe('issue.activity.unknown');
    expect(describe1(entry('issue.field_changed', { field: 'sortOrder' })).key).toBe(
      'issue.activity.unknown',
    );
  });

  it('every sentence exists in English and Italian', () => {
    const vars = {
      actor: 'A',
      label: 'L',
      field: 'F',
      from: 'X',
      to: 'Y',
      fields: 'F',
      identifier: 'I',
    };
    for (const key of ACTIVITY_KEYS) {
      for (const locale of ['en', 'it'] as const) {
        const text = t(locale, `issue.activity.${key}`, vars);
        expect(text, `${locale} ${key}`).not.toBe(`issue.activity.${key}`);
        // The three sentences of an import have no actor: the writer is the import itself.
        if (!key.startsWith('import')) expect(text).toContain('A');
      }
    }
  });
});

describe('importedDetails', () => {
  it('reads who created the issue, when, the earlier identifiers and the states it went through', () => {
    expect(
      importedDetails({
        source: 'Linear',
        identifier: 'ENG-12',
        url: 'https://example.test/ENG-12',
        createdAt: '2026-01-02T03:04:05.000Z',
        author: 'Eve',
        previousIdentifiers: ['OLD-3', 'OLD-4'],
        states: [
          { name: 'Todo', from: '2026-01-02T03:04:05.000Z', to: '2026-01-05T00:00:00.000Z' },
          { name: 'Doing', from: '2026-01-05T00:00:00.000Z', to: null },
        ],
      }),
    ).toEqual({
      createdAt: '2026-01-02T03:04:05.000Z',
      author: 'Eve',
      previousIdentifiers: ['OLD-3', 'OLD-4'],
      states: [
        { name: 'Todo', from: '2026-01-02T03:04:05.000Z', to: '2026-01-05T00:00:00.000Z' },
        { name: 'Doing', from: '2026-01-05T00:00:00.000Z', to: null },
      ],
    });
  });

  it('keeps only what is text and a date, and nothing at all when there is nothing to show', () => {
    expect(importedDetails(null)).toBeNull();
    expect(importedDetails('x')).toBeNull();
    expect(
      importedDetails({ identifier: 'ENG-1', states: [], previousIdentifiers: [] }),
    ).toBeNull();
    expect(
      importedDetails({
        createdAt: 'yesterday',
        author: 7,
        previousIdentifiers: ['A-1', 5, null],
        states: [{ name: 'Todo', from: 'soon', to: {} }, { name: 3 }, 'x'],
      }),
    ).toEqual({
      createdAt: null,
      author: null,
      previousIdentifiers: ['A-1'],
      states: [{ name: 'Todo', from: null, to: null }],
    });
  });
});
