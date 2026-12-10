import type { EstimateScale } from '../db/enums.ts';

const OPTIONS: Record<EstimateScale, readonly number[]> = {
  off: [],
  linear: [0, 1, 2, 3, 4, 5],
  fibonacci: [0, 1, 2, 3, 5, 8, 13, 21],
  exponential: [0, 1, 2, 4, 8, 16, 32, 64],
};

/** The values a team's estimate picker offers. The server stays lenient (0-64); the scale only drives the UI. */
export function estimateOptions(scale: EstimateScale): readonly number[] {
  return OPTIONS[scale];
}
