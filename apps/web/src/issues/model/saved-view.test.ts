import { DEFAULT_DISPLAY, type SavedViewDto } from '@torch/shared/views';
import { describe, expect, it } from 'vitest';
import { canDeleteSavedView, canEditSavedView, sameView } from './saved-view.ts';

const record = (over: Partial<SavedViewDto> = {}): SavedViewDto => ({
  id: 'v1',
  teamId: 't1',
  ownerId: 'me',
  name: 'Mine',
  filters: { priority: [1, 2], assignee: ['me'] },
  display: DEFAULT_DISPLAY,
  shared: false,
  createdAt: '2026-12-02T09:00:00Z',
  updatedAt: '2026-12-02T09:00:00Z',
  ...over,
});

describe('sameView', () => {
  it('is true for the same filter and display', () => {
    expect(
      sameView(
        { filter: { priority: [1, 2], assignee: ['me'] }, display: DEFAULT_DISPLAY },
        record(),
      ),
    ).toBe(true);
  });

  it('does not care about the order of the values of a field or of the keys', () => {
    expect(
      sameView(
        { filter: { assignee: ['me'], priority: [2, 1] }, display: DEFAULT_DISPLAY },
        record(),
      ),
    ).toBe(true);
  });

  it('treats an empty field and an empty text as no field', () => {
    const empty = record({ filters: {} });

    expect(
      sameView({ filter: { priority: [], text: '  ' } as never, display: DEFAULT_DISPLAY }, empty),
    ).toBe(true);
  });

  it('notices another filter value, and another display option', () => {
    expect(
      sameView({ filter: { priority: [1], assignee: ['me'] }, display: DEFAULT_DISPLAY }, record()),
    ).toBe(false);
    expect(
      sameView(
        { filter: record().filters, display: { ...DEFAULT_DISPLAY, layout: 'board' } },
        record(),
      ),
    ).toBe(false);
    expect(
      sameView(
        { filter: record().filters, display: { ...DEFAULT_DISPLAY, properties: ['state'] } },
        record(),
      ),
    ).toBe(false);
  });
});

describe('canEditSavedView', () => {
  const team = { id: 't1', private: false };
  const person = (role: 'owner' | 'admin' | 'member' | 'guest', id = 'me') => ({
    workspaceId: 'w',
    memberId: id,
    role,
  });

  it('the owner of a view edits it, whatever their role', () => {
    expect(canEditSavedView(person('guest'), team, record())).toBe(true);
  });

  it("an owner or admin edits another person's shared view, a member does not", () => {
    const shared = record({ ownerId: 'other', shared: true });

    expect(canEditSavedView(person('admin'), team, shared)).toBe(true);
    expect(canEditSavedView(person('owner'), team, shared)).toBe(true);
    expect(canEditSavedView(person('member'), team, shared)).toBe(false);
    expect(canEditSavedView(person('guest'), team, shared)).toBe(false);
  });
});

describe('a guest who owns a shared view', () => {
  const team = { id: 't1', private: false };
  const guest = { workspaceId: 'w', memberId: 'me', role: 'guest' as const };
  const shared = record({ shared: true });

  it('cannot change it while it is shared, but can still delete it', () => {
    expect(canEditSavedView(guest, team, shared)).toBe(false);
    expect(canDeleteSavedView(guest, team, shared)).toBe(true);
  });

  it('changes and deletes it once it is personal', () => {
    expect(canEditSavedView(guest, team, record())).toBe(true);
    expect(canDeleteSavedView(guest, team, record())).toBe(true);
  });
});
