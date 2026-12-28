// The comparison of the schema check, on small invented schemas: nothing is downloaded here.
import { describe, expect, it } from 'vitest';
import { buildSchema, differences, PUBLIC_SCHEMA_URL, refused } from './check-linear-schema.ts';

const ours = buildSchema(`
  type Query { teams(first: Int): [Team!]! }
  enum Kind { a b }
  input Filter { id: String }
  type Team { id: ID! name: String! kind: Kind kinds(filter: Filter): [Kind!]! }
`);

describe('the schema check', () => {
  it('a published schema with more than ours is no difference', () => {
    const published = buildSchema(`
      type Query { teams(first: Int, after: String): [Team!]! other: Int }
      enum Kind { a b c }
      input Filter { id: String name: String }
      type Team { id: ID! name: String! kind: Kind! kinds(filter: Filter): [Kind!]! extra: Int }
    `);
    expect(differences(ours, published)).toEqual([]);
    expect(refused(published, { teams: 'query T { teams(first: 1) { id name } }' })).toEqual([]);
  });

  it('says what is gone, changed, newly empty or newly required', () => {
    const published = buildSchema(`
      type Query { teams(first: String, team: ID!): [Team!]! }
      enum Kind { a }
      input Filter { other: String }
      type Team { id: ID! name: String kinds(filter: Filter): Kind }
    `);
    expect(differences(ours, published).sort()).toEqual(
      [
        'argument Query.teams(first) is String now',
        'argument Query.teams(team) is required now',
        'value Kind.b is gone',
        'input field Filter.id is gone',
        'field Team.name may be empty now',
        'field Team.kind is gone',
        'field Team.kinds is Kind now, not [Kind]',
        'type Int is gone',
      ].sort(),
    );
    expect(refused(published, { teams: 'query T { teams(first: 1) { kind } }' })).not.toEqual([]);
  });

  it('reads one public file and nothing else', () => {
    expect(new URL(PUBLIC_SCHEMA_URL).host).toBe('raw.githubusercontent.com');
    expect(PUBLIC_SCHEMA_URL.endsWith('/schema.graphql')).toBe(true);
  });
});
