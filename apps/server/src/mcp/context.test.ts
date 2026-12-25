import { defineTool } from '@torch/mcp';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bindTool, hasNul, type ToolContext } from './context.ts';

describe('hasNul', () => {
  it('finds a NUL in a text, in a list and in a nested object, and nowhere else', () => {
    expect(hasNul('a\u0000b')).toBe(true);
    expect(hasNul(['ok', { deep: ['x', { deeper: 'y\u0000' }] }])).toBe(true);
    expect(hasNul({ a: 'fine', b: 3, c: null, d: false, e: undefined, f: ['\u2028 \u0001'] })).toBe(
      false,
    );
  });
});

describe('bindTool', () => {
  const def = defineTool({
    name: 'echo_text',
    title: 'Echo',
    description: 'Echo.',
    scope: 'read',
    hints: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    input: z.object({ text: z.string(), more: z.array(z.string()).optional() }),
    output: z.object({ text: z.string() }),
  });
  const tool = bindTool(def, async (_ctx, input) => ({ ok: true, data: { text: input.text } }));
  const ctx = {} as ToolContext;

  it('refuses a NUL character in any text as invalid_input, without running the handler', async () => {
    for (const input of [{ text: 'a\u0000' }, { text: 'a', more: ['b', '\u0000'] }]) {
      expect(await tool.run(ctx, input)).toMatchObject({ ok: false, error: 'invalid_input' });
    }
    expect(await tool.run(ctx, { text: 'fine' })).toEqual({ ok: true, data: { text: 'fine' } });
  });
});
