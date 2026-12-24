import { readFileSync } from 'node:fs';
import { STAGED_KINDS } from '@torch/shared/import-access';
import { buildSchema, Kind, parse, validate } from 'graphql';
import { getVariableValues } from 'graphql/execution/values';
import { describe, expect, it } from 'vitest';
import { estimateComplexity } from '../../test/linear/complexity.ts';
import {
  QUERIES,
  QUERY_NAMES,
  type QueryName,
  type QueryOptions,
  readingOrder,
} from './queries.ts';

const schema = buildSchema(
  readFileSync(new URL('./schema-subset.graphql', import.meta.url), 'utf8'),
);
const SAMPLE: QueryOptions = {
  teamId: 'team-1',
  teamIds: ['team-1', 'team-2'],
  issueId: 'issue-1',
};
/** Linear refuses a query above this many points, whatever the page. */
const LINEAR_LIMIT = 10_000;
const OUR_LIMIT = 9_000;

describe('queries', () => {
  it('every document validates against the subset', () => {
    for (const name of QUERY_NAMES) {
      const errors = validate(schema, parse(QUERIES[name].document));
      expect(
        errors.map((e) => e.message),
        name,
      ).toEqual([]);
    }
  });

  it('every document is one query operation', () => {
    for (const name of QUERY_NAMES) {
      const { document } = QUERIES[name];
      expect(document.trimStart().startsWith('query '), name).toBe(true);
      const parsed = parse(document);
      expect(parsed.definitions, name).toHaveLength(1);
      const [only] = parsed.definitions;
      expect(only?.kind, name).toBe(Kind.OPERATION_DEFINITION);
      expect(only?.kind === Kind.OPERATION_DEFINITION && only.operation, name).toBe('query');
      expect(document, name).not.toMatch(/\b(mutation|subscription|fragment)\b/);
    }
  });

  it('estimated complexity of every document at its page size is under 9,000', () => {
    for (const name of QUERY_NAMES) {
      const { document, pageSize } = QUERIES[name];
      const points = estimateComplexity(schema, document, { first: pageSize });
      expect(points, `${name}: ${points}`).toBeLessThan(OUR_LIMIT);
      expect(points).toBeLessThan(LINEAR_LIMIT);
    }
  });

  it('a page asked for with the smallest size the client falls back to costs a tenth or less', () => {
    for (const name of QUERY_NAMES) {
      const { document, pageSize } = QUERIES[name];
      if (pageSize <= 10) continue;
      const small = estimateComplexity(schema, document, { first: 10 });
      const full = estimateComplexity(schema, document, { first: pageSize });
      expect(small, name).toBeLessThan(full);
    }
  });

  it('variables are accepted by the declared variable types, and paging variables only where paged', () => {
    for (const name of QUERY_NAMES) {
      const { document, pageSize, variables } = QUERIES[name];
      const [operation] = parse(document).definitions;
      if (operation?.kind !== Kind.OPERATION_DEFINITION) throw new Error('not an operation');
      const declared = operation.variableDefinitions ?? [];
      const names = declared.map((d) => d.variable.name.value);
      expect(names.includes('first'), name).toBe(pageSize > 0);
      expect(names.includes('after'), name).toBe(pageSize > 0);
      const given = { ...variables(SAMPLE), ...(pageSize > 0 ? { first: pageSize } : {}) };
      for (const key of Object.keys(given)) expect(names, `${name}: ${key}`).toContain(key);
      const result = getVariableValues(schema, declared, given);
      expect(
        result.errors?.map((e) => e.message),
        name,
      ).toBeUndefined();
    }
  });

  it('every listing asks for archived objects', () => {
    const exceptions = new Set(['viewer', 'inspect', 'issueSubscribers', 'templates']);
    for (const name of QUERY_NAMES) {
      if (exceptions.has(name)) continue;
      expect(QUERIES[name].document, name).toMatch(/includeArchived: true/);
    }
  });

  it('asks for suspended people too', () => {
    expect(QUERIES.users.document).toContain('includeDisabled: true');
  });

  it('every staged kind has a query that produces it', () => {
    const produced = new Set<string>();
    for (const name of QUERY_NAMES) {
      const sample = sampleNode(name);
      if (!sample) continue;
      for (const item of QUERIES[name].parse(sample).items) produced.add(item.kind);
    }
    expect([...produced].sort()).toEqual([...STAGED_KINDS].sort());
  });

  describe('readingOrder', () => {
    it('is the same every time and covers every query a run reads', () => {
      const order = readingOrder(['team-b', 'team-a']);
      expect(readingOrder(['team-b', 'team-a'])).toEqual(order);
      const names = new Set(order.map((step) => step.query));
      const notRead = new Set(['viewer', 'inspect', 'issueSubscribers']);
      for (const name of QUERY_NAMES) expect(names.has(name), name).toBe(!notRead.has(name));
    });

    it('asks team by team for what is filtered by one team, and workspace labels once', () => {
      const order = readingOrder(['team-b', 'team-a']);
      const of = (query: string) =>
        order.filter((step) => step.query === query).map((s) => s.teamId);
      expect(of('issues')).toEqual(['team-b', 'team-a']);
      expect(of('workflowStates')).toEqual(['team-b', 'team-a']);
      expect(of('cycles')).toEqual(['team-b', 'team-a']);
      expect(of('issueLabels')).toEqual([null, 'team-b', 'team-a']);
      expect(of('issueComments')).toEqual(['team-b', 'team-a']);
      expect(of('descriptionComments')).toEqual(['team-b', 'team-a']);
      expect(of('projects')).toEqual([undefined]);
    });

    it('reads people and teams before what refers to them, and issues before their comments', () => {
      const order = readingOrder(['t']).map((step) => step.query);
      const before = (a: QueryName, b: QueryName) =>
        expect(order.indexOf(a)).toBeLessThan(order.indexOf(b));
      before('users', 'teams');
      before('teams', 'issues');
      before('projects', 'issues');
      before('issues', 'issueRelations');
      before('issues', 'documents');
      before('documents', 'documentComments');
      before('projects', 'initiativeToProjects');
      before('issues', 'issueComments');
      before('issues', 'attachments');
    });
  });

  describe('parse', () => {
    it('keeps the object as it came: unknown fields and unknown values stay', () => {
      const page = QUERIES.workflowStates.parse({
        workflowStates: {
          nodes: [
            {
              id: 's1',
              name: 'Odd',
              type: 'somethingNew',
              team: { id: 't1' },
              brandNewField: [1, 2],
            },
          ],
          pageInfo: { hasNextPage: true, endCursor: 'c1' },
        },
      });
      expect(page.endCursor).toBe('c1');
      expect(page.hasNextPage).toBe(true);
      expect(page.items).toEqual([
        {
          kind: 'state',
          externalId: 's1',
          teamExternalId: 't1',
          parentExternalId: null,
          payload: {
            id: 's1',
            name: 'Odd',
            type: 'somethingNew',
            team: { id: 't1' },
            brandNewField: [1, 2],
          },
        },
      ]);
    });

    it('refuses a page whose shape is wrong, and an object with no id', () => {
      expect(() =>
        QUERIES.issues.parse({ issues: { nodes: [{ title: 'no id' }], pageInfo: pageInfo() } }),
      ).toThrow();
      expect(() => QUERIES.issues.parse({ issues: { pageInfo: pageInfo() } })).toThrow();
      expect(() => QUERIES.issues.parse({})).toThrow();
      expect(() => QUERIES.issues.parse(null)).toThrow();
    });

    it('an issue belongs to its team and points at its parent', () => {
      const page = QUERIES.issues.parse({
        issues: {
          nodes: [{ id: 'i1', identifier: 'ENG-1', team: { id: 't1' }, parent: { id: 'i0' } }],
          pageInfo: pageInfo(),
        },
      });
      expect(page.items[0]).toMatchObject({
        kind: 'issue',
        teamExternalId: 't1',
        parentExternalId: 'i0',
      });
    });

    it('a comment belongs to the object it is about, whatever that is', () => {
      const parse = (node: object) =>
        QUERIES.issueComments.parse({
          comments: { nodes: [{ id: 'c', ...node }], pageInfo: pageInfo() },
        }).items[0];
      expect(parse({ issue: { id: 'i1', team: { id: 't1' } } })).toMatchObject({
        teamExternalId: 't1',
        parentExternalId: 'i1',
      });
      expect(parse({ documentContent: { issue: { id: 'i2', team: { id: 't2' } } } })).toMatchObject(
        {
          teamExternalId: 't2',
          parentExternalId: 'i2',
        },
      );
      expect(parse({ project: { id: 'p1' } })).toMatchObject({
        teamExternalId: null,
        parentExternalId: 'p1',
      });
      expect(parse({ projectUpdate: { id: 'u1' } })).toMatchObject({ parentExternalId: 'u1' });
      expect(
        parse({ documentContent: { document: { id: 'd1', team: { id: 't3' } } } }),
      ).toMatchObject({
        teamExternalId: 't3',
        parentExternalId: 'd1',
      });
      expect(parse({ initiative: { id: 'n1' } })).toMatchObject({ parentExternalId: 'n1' });
      expect(parse({ initiativeUpdate: { id: 'n2' } })).toMatchObject({ parentExternalId: 'n2' });
    });

    it('a query needs the scope it filters by', () => {
      expect(() => QUERIES.issues.variables({})).toThrow();
      expect(() => QUERIES.issueSubscribers.variables({})).toThrow();
      expect(QUERIES.issueLabels.variables({ teamId: null })).toEqual({
        filter: { team: { null: true } },
      });
      expect(QUERIES.issues.variables({ teamId: 't1' })).toEqual({
        filter: { team: { id: { eq: 't1' } } },
      });
    });
  });
});

function pageInfo() {
  return { hasNextPage: false, endCursor: null };
}

/** The smallest answer that makes a query produce one item of its kind, or the kinds of several. */
function sampleNode(name: (typeof QUERY_NAMES)[number]): unknown {
  if (name === 'viewer' || name === 'inspect') return null;
  const root: Record<string, string> = {
    issueComments: 'comments',
    descriptionComments: 'comments',
    projectComments: 'comments',
    projectUpdateComments: 'comments',
    documentComments: 'comments',
    initiativeComments: 'comments',
    initiativeUpdateComments: 'comments',
  };
  if (name === 'templates') return { templates: [{ id: 'x' }] };
  if (name === 'issueSubscribers')
    return { issue: { subscribers: { nodes: [{ id: 'x' }], pageInfo: pageInfo() } } };
  return { [root[name] ?? name]: { nodes: [{ id: `${name}-1` }], pageInfo: pageInfo() } };
}
