import { describe, expect, it } from 'vitest';
import { mergeInbox, newHandoffCount, ownStatus } from './merge.ts';
import { handoff, ME, notification, recipient } from './testing.ts';

describe('mergeInbox', () => {
  it('puts the newest first, handoffs and notifications together', () => {
    const items = mergeInbox(
      [
        handoff('h-old', { releasedAt: '2026-01-01T09:00:00.000Z' }),
        handoff('h-new', { releasedAt: '2026-01-03T09:00:00.000Z' }),
      ],
      [
        notification('n-mid', { createdAt: '2026-01-02T09:00:00.000Z' }),
        notification('n-older', { createdAt: '2026-01-01T08:00:00.000Z' }),
      ],
    );
    expect(items.map((item) => item.id)).toEqual(['h-new', 'n-mid', 'h-old', 'n-older']);
  });

  it('breaks a tie on the time by kind (a handoff first) and then by id, so a refresh never reorders the list', () => {
    const at = '2026-01-02T09:00:00.000Z';
    const items = mergeInbox(
      [handoff('h-b', { releasedAt: at }), handoff('h-a', { releasedAt: at })],
      [notification('n-b', { createdAt: at }), notification('n-a', { createdAt: at })],
    );
    expect(items.map((item) => item.key)).toEqual([
      'handoff:h-a',
      'handoff:h-b',
      'notification:n-a',
      'notification:n-b',
    ]);
  });

  it('dates a handoff by when it was released, not when it was written', () => {
    const [item] = mergeInbox(
      [
        handoff('h', {
          createdAt: '2026-01-01T00:00:00.000Z',
          releasedAt: '2026-01-05T00:00:00.000Z',
        }),
      ],
      [],
    );
    expect(item?.createdAt).toBe('2026-01-05T00:00:00.000Z');
  });

  it('leaves out the "received" notification of a handoff that is in the list, so it shows once', () => {
    const items = mergeInbox(
      [handoff('h1')],
      [
        notification('n1', {
          kind: 'handoff_received',
          handoff: { id: 'h1', number: 1, title: 'Handoff h1' },
        }),
        notification('n2', {
          kind: 'handoff_received',
          handoff: { id: 'h-closed', number: 2, title: 'Closed one' },
        }),
        notification('n3', {
          kind: 'handoff_nudged',
          handoff: { id: 'h1', number: 1, title: 'Handoff h1' },
        }),
      ],
    );
    expect(items.map((item) => item.id).sort()).toEqual(['h1', 'n2', 'n3']);
  });
});

describe('ownStatus and newHandoffCount', () => {
  it('reads the status of the viewer own row, whoever else is listed', () => {
    const h = handoff('h', {
      recipients: [
        recipient({ id: 'x', name: 'X', handle: 'x' }, { status: 'done' }),
        recipient(ME, { status: 'working' }),
      ],
    });
    expect(ownStatus(h, 'me')).toBe('working');
    expect(ownStatus(h, 'nobody')).toBeNull();
  });

  it('counts the handoffs the viewer has not opened', () => {
    expect(
      newHandoffCount(
        [
          handoff('a', { recipients: [recipient(ME, { status: 'new' })] }),
          handoff('b', { recipients: [recipient(ME, { status: 'downloaded' })] }),
          handoff('c', { recipients: [recipient(ME, { status: 'new' })] }),
        ],
        'me',
      ),
    ).toBe(2);
  });
});
