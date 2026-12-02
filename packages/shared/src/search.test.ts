import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_QUERY_LENGTH,
  MAX_SEARCH_LIMIT,
  MIN_QUERY_LENGTH,
  searchParams,
} from './search.ts';

const GUID = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';

describe('search parameters', () => {
  it('trims the query and applies the defaults', () => {
    expect(searchParams.parse({ q: '  ab ' })).toEqual({
      q: 'ab',
      includeArchived: false,
      limit: DEFAULT_SEARCH_LIMIT,
    });
    expect(DEFAULT_SEARCH_LIMIT).toBe(20);
  });

  it('refuses a query of one character and of 201 characters, accepts 2 and 200', () => {
    expect(MIN_QUERY_LENGTH).toBe(2);
    expect(MAX_QUERY_LENGTH).toBe(200);
    expect(searchParams.safeParse({ q: 'a' }).success).toBe(false);
    expect(searchParams.safeParse({ q: ' a ' }).success).toBe(false);
    expect(searchParams.safeParse({ q: 'a'.repeat(201) }).success).toBe(false);
    expect(searchParams.safeParse({ q: 'ab' }).success).toBe(true);
    expect(searchParams.safeParse({ q: 'a'.repeat(200) }).success).toBe(true);
  });

  it('needs a query', () => {
    expect(searchParams.safeParse({}).success).toBe(false);
  });

  it('lower-cases the team id and refuses what is not a guid', () => {
    expect(searchParams.parse({ q: 'ab', teamId: GUID }).teamId).toBe(GUID.toLowerCase());
    expect(searchParams.safeParse({ q: 'ab', teamId: 'nope' }).success).toBe(false);
  });

  it('reads includeArchived as the text true or false only', () => {
    expect(searchParams.parse({ q: 'ab', includeArchived: 'true' }).includeArchived).toBe(true);
    expect(searchParams.parse({ q: 'ab', includeArchived: 'false' }).includeArchived).toBe(false);
    expect(searchParams.safeParse({ q: 'ab', includeArchived: '1' }).success).toBe(false);
    expect(searchParams.safeParse({ q: 'ab', includeArchived: 'yes' }).success).toBe(false);
  });

  it('reads limit as an integer text from 1 to 50', () => {
    expect(searchParams.parse({ q: 'ab', limit: '5' }).limit).toBe(5);
    expect(searchParams.parse({ q: 'ab', limit: String(MAX_SEARCH_LIMIT) }).limit).toBe(50);
    for (const bad of ['0', '51', '-1', '1.5', 'x', '', '1e1', ' 5']) {
      expect(searchParams.safeParse({ q: 'ab', limit: bad }).success, bad).toBe(false);
    }
  });

  it('is strict: an unknown key is an error', () => {
    expect(searchParams.safeParse({ q: 'ab', sort: 'new' }).success).toBe(false);
  });
});
