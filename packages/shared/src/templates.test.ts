import { describe, expect, it } from 'vitest';
import { MAX_DESCRIPTION_LENGTH } from './mutations/issue.ts';
import {
  MAX_DUE_IN_DAYS,
  MAX_TEMPLATE_NAME_LENGTH,
  MAX_TEMPLATES_PER_TEAM,
  templateFields,
  templateInput,
  templateUpdateInput,
} from './templates.ts';

const GUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TEAM = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('the limits', () => {
  it('a team keeps at most 50 templates and a template names at most 80 characters', () => {
    expect(MAX_TEMPLATES_PER_TEAM).toBe(50);
    expect(MAX_TEMPLATE_NAME_LENGTH).toBe(80);
    expect(MAX_DUE_IN_DAYS).toBe(365);
  });
});

describe('template fields', () => {
  it('accepts every field an issue can start with', () => {
    const fields = {
      title: 'Crash on save',
      description: '## Steps\n- [ ] one',
      stateId: GUID,
      priority: 2,
      estimate: 3,
      assigneeId: GUID,
      labelIds: [GUID],
      dueInDays: 7,
    };
    expect(templateFields.parse(fields)).toEqual(fields);
  });

  it('accepts none of them: an empty template is a template', () => {
    expect(templateFields.parse({})).toEqual({});
  });

  it('is strict: an unknown key is an error', () => {
    expect(templateFields.safeParse({ colour: 'red' }).success).toBe(false);
    expect(templateFields.safeParse({ dueDate: '2026-12-31' }).success).toBe(false);
  });

  it('keeps the limits of an issue', () => {
    expect(templateFields.safeParse({ title: 'x'.repeat(256) }).success).toBe(false);
    expect(templateFields.safeParse({ title: 'x'.repeat(255) }).success).toBe(true);
    expect(templateFields.safeParse({ title: '   ' }).success).toBe(false);
    expect(
      templateFields.safeParse({ description: 'x'.repeat(MAX_DESCRIPTION_LENGTH + 1) }).success,
    ).toBe(false);
    expect(templateFields.safeParse({ priority: 5 }).success).toBe(false);
    expect(templateFields.safeParse({ priority: -1 }).success).toBe(false);
    expect(templateFields.safeParse({ estimate: 65 }).success).toBe(false);
    expect(templateFields.safeParse({ estimate: 1.5 }).success).toBe(false);
    expect(templateFields.safeParse({ labelIds: Array(51).fill(GUID) }).success).toBe(false);
  });

  it('lets an estimate and an assignee be cleared with null', () => {
    expect(templateFields.parse({ estimate: null, assigneeId: null })).toEqual({
      estimate: null,
      assigneeId: null,
    });
  });

  it('keeps the due date as a number of days after creation, from 0 to 365', () => {
    expect(templateFields.safeParse({ dueInDays: 0 }).success).toBe(true);
    expect(templateFields.safeParse({ dueInDays: 365 }).success).toBe(true);
    expect(templateFields.safeParse({ dueInDays: 366 }).success).toBe(false);
    expect(templateFields.safeParse({ dueInDays: -1 }).success).toBe(false);
    expect(templateFields.safeParse({ dueInDays: 1.5 }).success).toBe(false);
  });

  it('stores ids in lower case', () => {
    expect(templateFields.parse({ stateId: GUID.toUpperCase() })).toEqual({ stateId: GUID });
  });
});

describe('a template to create', () => {
  it('needs a name, a team and fields', () => {
    expect(templateInput.parse({ name: 'Bug report', teamId: TEAM, fields: {} })).toEqual({
      name: 'Bug report',
      teamId: TEAM,
      fields: {},
    });
    expect(templateInput.safeParse({ teamId: TEAM, fields: {} }).success).toBe(false);
    expect(templateInput.safeParse({ name: 'Bug report', fields: {} }).success).toBe(false);
    expect(templateInput.safeParse({ name: 'Bug report', teamId: TEAM }).success).toBe(false);
  });

  it('trims the name and refuses an empty or a long one', () => {
    expect(templateInput.parse({ name: '  Bug  ', teamId: TEAM, fields: {} }).name).toBe('Bug');
    expect(templateInput.safeParse({ name: '   ', teamId: TEAM, fields: {} }).success).toBe(false);
    expect(
      templateInput.safeParse({ name: 'x'.repeat(81), teamId: TEAM, fields: {} }).success,
    ).toBe(false);
  });

  it('is strict: an unknown key is an error', () => {
    expect(
      templateInput.safeParse({ name: 'Bug', teamId: TEAM, fields: {}, shared: true }).success,
    ).toBe(false);
  });
});

describe('a change to a template', () => {
  it('may rename it, replace its fields, or both', () => {
    expect(templateUpdateInput.parse({ name: 'New' })).toEqual({ name: 'New' });
    expect(templateUpdateInput.parse({ fields: { priority: 1 } })).toEqual({
      fields: { priority: 1 },
    });
    expect(templateUpdateInput.parse({ name: 'New', fields: {} })).toEqual({
      name: 'New',
      fields: {},
    });
  });

  it('is never a different team: a template does not move', () => {
    expect(templateUpdateInput.safeParse({ teamId: TEAM }).success).toBe(false);
    expect(templateUpdateInput.safeParse({ name: 'New', teamId: TEAM }).success).toBe(false);
  });

  it('needs something to change', () => {
    expect(templateUpdateInput.safeParse({}).success).toBe(false);
  });
});
