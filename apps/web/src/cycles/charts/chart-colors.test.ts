import { readFileSync } from 'node:fs';
import { contrastRatio, parseTokenCss } from '@torch/shared/theme/contrast';
import { describe, expect, it } from 'vitest';
import { CHART_TOKENS } from './series.ts';

describe('chart colours', () => {
  const css = readFileSync(new URL('../../design/tokens.css', import.meta.url), 'utf8');
  const tokens = parseTokenCss(css);

  it('uses only tokens that exist', () => {
    for (const theme of ['light', 'dark'] as const) {
      for (const name of Object.values(CHART_TOKENS)) {
        expect(tokens[theme][name], `${theme} --${name}`).toBeDefined();
      }
    }
  });

  for (const theme of ['light', 'dark'] as const) {
    for (const [role, name] of Object.entries(CHART_TOKENS)) {
      if (role === 'grid') continue;
      it(`${theme}: the ${role} line (--${name}) is at least 3:1 on the plot`, () => {
        const line = tokens[theme][name];
        const plot = tokens[theme]['bg-elevated'];
        expect(contrastRatio(line as string, plot as string)).toBeGreaterThanOrEqual(3);
      });
    }
  }
});
