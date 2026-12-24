import { expect } from 'vitest';
import { PEOPLE, type PersonKey } from '../mcp-fixtures.ts';
import type { MatrixGroup, MatrixRow } from './types.ts';

// Handoffs, the team views and the upload line. A handoff is private to the people it was passed between: in the world
// it goes from `member` to `admin`, so an owner who is not a party is refused like everybody else (the rule of the app:
// no role grants it). The rows run in this order and the runner calls every row as every person, so the ones that change
// the handoff come after the ones that read it, and the cancel is last.
const PARTIES: readonly PersonKey[] = ['member', 'admin'];
const NON_GUESTS: readonly PersonKey[] = PEOPLE.filter((person) => person !== 'guest');

const listOf = (data: unknown) =>
  (data as { items: { ref: string }[] }).items.map((item) => item.ref);

const teamViewRow = (tool: string, target: string): MatrixRow => ({
  tool,
  target,
  args: () => ({}),
  // The same rule as the app: everybody but a guest.
  allowed: NON_GUESTS,
  denied: 'forbidden',
  check(person, data, world) {
    // The second workspace sees nothing of the first.
    if (person === 'stranger') expect(JSON.stringify(data)).not.toContain('World');
    // Titles and numbers, never the text of a handoff.
    expect(JSON.stringify(data)).not.toContain('only for the two of them');
    expect(world.secrets.length).toBeGreaterThan(0);
  },
});

export const HANDOFFS: MatrixGroup = {
  name: 'handoffs',
  tools: [
    'handoff_send',
    'handoff_inbox',
    'handoff_sent',
    'handoff_get',
    'handoff_set_status',
    'handoff_nudge',
    'handoff_cancel',
    'handoff_close_for',
    'handoff_read_file',
    'attachment_upload_url',
    'team_list',
    'team_load',
    'handoff_report',
  ],
  rows: [
    {
      tool: 'handoff_get',
      target: 'a handoff between two other people',
      args: (world) => ({ handoff: world.handoff.ref }),
      allowed: PARTIES,
      check(person, data) {
        const { handoff } = data as { handoff: { body: string } };
        expect(handoff.body, person).toContain('only for the two of them');
      },
    },
    {
      tool: 'handoff_get',
      target: 'the same handoff by id',
      args: (world) => ({ handoff: world.handoff.id }),
      allowed: PARTIES,
    },
    {
      tool: 'handoff_inbox',
      target: 'the caller’s own inbox',
      args: () => ({ all: true, detail: true }),
      allowed: PEOPLE,
      check(person, data, world) {
        // Only the recipient finds it.
        expect(listOf(data).includes(world.handoff.ref), person).toBe(person === 'admin');
      },
    },
    {
      tool: 'handoff_sent',
      target: 'what the caller sent',
      args: () => ({ all: true, detail: true }),
      allowed: PEOPLE,
      check(person, data, world) {
        // Only the sender finds it.
        expect(listOf(data).includes(world.handoff.ref), person).toBe(person === 'member');
      },
    },
    {
      tool: 'handoff_read_file',
      target: 'a file that is nobody’s',
      args: () => ({ file: '00000000-0000-4000-8000-000000000000' }),
      allowed: [],
    },
    {
      tool: 'handoff_set_status',
      target: 'a handoff, as its recipient',
      args: (world) => ({ handoff: world.handoff.ref, status: 'working' }),
      // The recipient only: the sender has no step of their own.
      allowed: ['admin'],
    },
    {
      tool: 'handoff_nudge',
      target: 'a handoff, as its sender',
      args: (world) => ({ handoff: world.handoff.ref }),
      allowed: ['member'],
    },
    {
      tool: 'handoff_close_for',
      target: 'a handoff, as its sender',
      args: (world) => ({ handoff: world.handoff.ref }),
      allowed: ['member'],
    },
    {
      tool: 'handoff_send',
      target: 'a reply to a handoff between two other people',
      args: (world) => ({
        to: [world.people.outsider.memberId],
        title: 'Matrix reply',
        body: 'A reply.',
        replyTo: world.handoff.ref,
      }),
      allowed: PARTIES,
    },
    {
      tool: 'attachment_upload_url',
      target: 'a new staged file',
      args: () => ({ path: 'matrix/a.txt', size: 3 }),
      // Any active person of any workspace may stage a file, a guest included.
      allowed: PEOPLE,
    },
    {
      tool: 'team_list',
      target: 'the people the caller can see',
      args: () => ({}),
      allowed: PEOPLE,
      check(person, data, world) {
        const ids = (data as { people: { id: string }[] }).people.map((entry) => entry.id);
        const own = world.people[person].workspaceId === world.w1.workspaceId ? world.w1 : world.w2;
        const mine = [
          ...Object.values(own.members).map((entry) => entry.id),
          ...Object.values(world.people)
            .filter((other) => other.workspaceId === own.workspaceId)
            .map((other) => other.memberId),
        ];
        // Nobody of another workspace, and the caller sees themselves.
        for (const id of ids) expect(mine).toContain(id);
        expect(ids).toContain(world.people[person].memberId);
        // A guest does not see a person who shares no team with them.
        if (person === 'guest') expect(ids).not.toContain(world.people.outsider.memberId);
      },
    },
    teamViewRow('team_load', 'the open handoffs of the workspace'),
    teamViewRow('handoff_report', 'the report of the workspace'),
    {
      tool: 'handoff_cancel',
      target: 'a handoff, as its sender',
      args: (world) => ({ handoff: world.handoff.ref }),
      allowed: ['member'],
    },
  ],
};
