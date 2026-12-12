// What /api/v1 shows and accepts of an issue. The planning fields (cycle, project, milestone) belong to the app: the
// integrator contract stays as published, so they are left out of every answer and refused in every body, and the
// OpenAPI document does not move.
import { issueCreateInput, issueUpdateInput } from '@torch/shared/mutations/issue';
import { z } from 'zod';
import type { IssueDto } from '../issues/dto.ts';

const PLANNING_KEYS = ['cycleId', 'projectId', 'projectMilestoneId'] as const;

function withoutPlanning<Shape extends Record<string, z.ZodType>>(shape: Shape) {
  const rest: Record<string, z.ZodType> = { ...shape };
  for (const key of PLANNING_KEYS) delete rest[key];
  return rest as Omit<Shape, (typeof PLANNING_KEYS)[number]>;
}

/** The create body of the integrator API: the shared one without the planning fields (strict, so they are a 400). */
export const v1IssueCreateInput = z.strictObject(withoutPlanning(issueCreateInput.shape));

/** The update body of the integrator API: the shared one without the planning fields. */
export const v1IssueUpdateInput = z
  .strictObject(withoutPlanning(issueUpdateInput.shape))
  .refine((input) => Object.values(input).some((value) => value !== undefined), {
    message: 'at least one field is required',
  });

export type V1IssueDto = Omit<IssueDto, (typeof PLANNING_KEYS)[number]>;

/** An issue as the integrator API shows it: without the planning ids. */
export function toV1Issue(issue: IssueDto): V1IssueDto {
  const { cycleId: _cycle, projectId: _project, projectMilestoneId: _milestone, ...rest } = issue;
  return rest;
}
