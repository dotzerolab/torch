import { describe, expect, it } from 'vitest';
import { type ConflictWords, conflictFieldKey, conflictValue } from './conflict-values.ts';

const words: ConflictWords = {
  none: '–',
  priority: (n) => ['No priority', 'Urgent', 'High', 'Medium', 'Low'][n] ?? String(n),
  member: (id) => (id === 'm1' ? 'Ada' : undefined),
  date: (iso) => `on ${iso}`,
};

describe('conflictFieldKey', () => {
  it('names the fields of an issue with the words the pickers and the history use', () => {
    expect(conflictFieldKey('title')).toBe('import.conflicts.field.title');
    expect(conflictFieldKey('description')).toBe('import.conflicts.field.description');
    expect(conflictFieldKey('parentId')).toBe('import.conflicts.field.parent');
    expect(conflictFieldKey('stateId')).toBe('picker.state');
    expect(conflictFieldKey('priority')).toBe('picker.priority');
    expect(conflictFieldKey('assigneeId')).toBe('picker.assignee');
    expect(conflictFieldKey('dueDate')).toBe('picker.dueDate');
    expect(conflictFieldKey('estimate')).toBe('picker.estimate');
  });

  it('has no words for a field it does not know: it stays as it is', () => {
    expect(conflictFieldKey('somethingElse')).toBeNull();
    expect(conflictFieldKey('constructor')).toBeNull();
    expect(conflictFieldKey(undefined)).toBeNull();
  });
});

describe('conflictValue', () => {
  it('names a priority, whether it came as a number or as text', () => {
    expect(conflictValue('priority', 2, words)).toBe('High');
    expect(conflictValue('priority', '1', words)).toBe('Urgent');
    expect(conflictValue('priority', 9, words)).toBe('9');
  });

  it('names a person, and leaves an id nobody knows', () => {
    expect(conflictValue('assigneeId', 'm1', words)).toBe('Ada');
    expect(conflictValue('assigneeId', 'm404', words)).toBe('m404');
  });

  it('writes a date in the words of the reader, and leaves what is not a date', () => {
    expect(conflictValue('dueDate', '2026-12-31', words)).toBe('on 2026-12-31');
    expect(conflictValue('dueDate', 'soon', words)).toBe('soon');
  });

  it('shows nothing set as a dash, any other value as the text it is', () => {
    expect(conflictValue('title', null, words)).toBe('–');
    expect(conflictValue('title', '', words)).toBe('–');
    expect(conflictValue('title', undefined, words)).toBe('–');
    expect(conflictValue('title', 'Fix login', words)).toBe('Fix login');
    expect(conflictValue('estimate', 3, words)).toBe('3');
    expect(conflictValue('stateId', 'abc', words)).toBe('abc');
    expect(conflictValue('labelIds', { a: 1 }, words)).toBe('{"a":1}');
  });
});
