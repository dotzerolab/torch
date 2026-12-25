// Helpers for the tests of the mapping: the staged small world, looked up by kind and id, and a context built from it.
import { importedId } from '../../import/ids.ts';
import { ContextBuilder, type ContextInput } from '../../import/map/context.ts';
import type { HereMember } from '../../import/map/people.ts';
import type { MapContext, Mapped, SourceItem } from '../../import/map/types.ts';
import type { Staged } from './staged.ts';

export const NOW = new Date('2025-04-20T00:00:00.000Z');

/** A member who is here already, with the address of the person called Mara in the invented workspace. */
export const MARA: HereMember = {
  id: '00000000-0000-4000-8000-0000000000aa',
  email: 'existing.member@example.test',
  name: 'Mara Here',
  handle: 'mara',
  role: 'member',
  kind: 'person',
  deactivatedAt: null,
  activatedAt: new Date('2025-01-01T00:00:00Z'),
};

export function mapWorld(staged: Staged) {
  const workspaceId = staged.run.fixture.workspaceId;
  const items = (kind: string): SourceItem[] =>
    staged.items.filter((i) => i.kind === kind).map((i) => i as unknown as SourceItem);
  const item = (kind: string, id: string): SourceItem => {
    const found = items(kind).find((i) => i.externalId === id);
    if (!found) throw new Error(`no ${kind} ${id}`);
    return found;
  };
  const clone = (source: SourceItem, payload: Record<string, unknown>): SourceItem => ({
    ...source,
    payload: { ...source.payload, ...payload },
  });
  const id = (kind: Parameters<typeof importedId>[1], external: string) =>
    importedId(workspaceId, kind, external);

  function build(
    over: Partial<Omit<ContextInput, 'options'>> & {
      options?: Partial<ContextInput['options']>;
    } = {},
    extra: { kind: string; item: SourceItem }[] = [],
  ): MapContext {
    const { options: optionsOver, ...rest } = over;
    const builder = new ContextBuilder({
      workspaceId,
      now: NOW,
      orgUrlKeys: ['orchard', 'orchard-old'],
      fileHosts: staged.fileHosts,
      hereMembers: [MARA],
      refs: new Map(),
      hereTeams: [],
      ...rest,
      options: {
        teamIds: items('team').map((t) => t.externalId),
        privateTeamIds: [],
        emailOverrides: {},
        workspaceDocumentsTeamId: null,
        conflicts: 'keep_local',
        confirmExposure: false,
        ...optionsOver,
      },
    });
    for (const i of staged.items) builder.add(i.kind, i as unknown as SourceItem);
    for (const e of extra) builder.add(e.kind as never, e.item);
    return builder.finish();
  }

  const mapped = (m: Mapped | null): Extract<Mapped, { fields: unknown }> => {
    if (!m || 'skip' in m) throw new Error(`expected a mapped object, got ${JSON.stringify(m)}`);
    return m;
  };

  return { workspaceId, items, item, clone, id, build, mapped };
}
