import { describe, expect, it } from 'vitest';
import { makeRow } from '../issues/testing.ts';
import { LOCAL_LIMIT, matchLocalIssues } from './local-match.ts';

const issue = (n: number, title: string, archived: string | null = null) =>
  makeRow(n, { title, archived_at: archived }).issue;

describe('matchLocalIssues', () => {
  it('matches the title without regard to case or accents, and the identifier', () => {
    const issues = [issue(1, 'Caffè macchiato'), issue(2, 'Tea time'), issue(3, 'Other')];

    expect(matchLocalIssues(issues, 'ENG', 'CAFFE').map((hit) => hit.identifier)).toEqual([
      'ENG-1',
    ]);
    expect(matchLocalIssues(issues, 'ENG', 'eng-2').map((hit) => hit.title)).toEqual(['Tea time']);
  });

  it('needs every word, in any order', () => {
    const issues = [issue(1, 'Fix the login page'), issue(2, 'Fix the logout')];

    expect(matchLocalIssues(issues, 'ENG', 'page fix').map((hit) => hit.id)).toEqual(['i1']);
  });

  it('leaves out archived issues and lists the newest first, at most the limit', () => {
    const issues = [
      issue(1, 'Match old', '2026-01-01T00:00:00Z'),
      ...Array.from({ length: LOCAL_LIMIT + 5 }, (_, n) => issue(n + 2, 'Match')),
    ];

    const found = matchLocalIssues(issues, 'ENG', 'match');

    expect(found).toHaveLength(LOCAL_LIMIT);
    expect(found[0]?.identifier).toBe(`ENG-${LOCAL_LIMIT + 6}`);
    expect(found.map((hit) => hit.identifier)).not.toContain('ENG-1');
  });

  it('finds nothing for an empty query', () => {
    expect(matchLocalIssues([issue(1, 'Anything')], 'ENG', '   ')).toEqual([]);
  });
});
