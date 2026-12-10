// The shape of one hand-written row of the HTTP half of the permission matrix, shared by `matrix.test.ts` and the row
// modules of the planning features (`http-rows-*.ts`), which append their rows without touching that file.
import type { Role } from '@torch/shared/permissions';

export type HttpRow = { endpoint: string; status: Record<Role, number> };

/** The status each role gets from the endpoint case of this name: owner, admin, member, guest. */
export const http = (
  endpoint: string,
  owner: number,
  admin: number,
  member: number,
  guest: number,
): HttpRow => ({ endpoint, status: { owner, admin, member, guest } });
