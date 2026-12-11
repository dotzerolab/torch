import { describe, expect, it } from 'vitest';
import { ESTIMATE_SCALES } from '../db/enums.ts';
import { estimateOptions } from './estimates.ts';

describe('estimate scales', () => {
  it('lists the options of each scale', () => {
    expect(estimateOptions('off')).toEqual([]);
    expect(estimateOptions('linear')).toEqual([0, 1, 2, 3, 4, 5]);
    expect(estimateOptions('fibonacci')).toEqual([0, 1, 2, 3, 5, 8, 13, 21]);
    expect(estimateOptions('exponential')).toEqual([0, 1, 2, 4, 8, 16, 32, 64]);
  });

  it('keeps the Fibonacci scale equal to the picker the app ships today', () => {
    // The literal of apps/web/src/issues/pickers/EstimatePicker.tsx (ESTIMATE_SCALE).
    expect(estimateOptions('fibonacci')).toEqual([0, 1, 2, 3, 5, 8, 13, 21]);
  });

  it('knows every scale of the enum', () => {
    for (const scale of ESTIMATE_SCALES) expect(Array.isArray(estimateOptions(scale))).toBe(true);
  });

  it('stays inside the 0-64 range the server accepts', () => {
    for (const scale of ESTIMATE_SCALES) {
      for (const value of estimateOptions(scale)) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(64);
      }
    }
  });
});
