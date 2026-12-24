import { expect } from 'vitest';
import { PEOPLE, type PersonKey } from '../mcp-fixtures.ts';
import type { MatrixGroup } from './types.ts';

// What each person sees of the teams, from the permission rules: a public team is visible to everyone who is not a
// guest, a guest and a member of a private team see the teams they belong to.
const TEAMS: Record<PersonKey, string[]> = {
  owner: ['ENG', 'OPS'],
  admin: ['ENG'],
  member: ['ENG', 'OPS'],
  publicMember: ['ENG'],
  guest: ['ENG'],
  outsider: ['ENG'],
  stranger: ['ENG', 'OPS'],
};

export const ME: MatrixGroup = {
  name: 'me',
  tools: ['me'],
  rows: [
    {
      tool: 'me',
      target: 'the caller',
      args: () => ({}),
      allowed: PEOPLE,
      check(person, data, world) {
        const me = data as {
          member: { id: string };
          workspace: { id: string };
          teams: { key: string }[];
        };
        // Only themselves, in their own workspace.
        expect(me.member.id).toBe(world.people[person].memberId);
        expect(me.workspace.id).toBe(world.people[person].workspaceId);
        expect(me.teams.map((team) => team.key).sort()).toEqual(TEAMS[person]);
      },
    },
  ],
};
