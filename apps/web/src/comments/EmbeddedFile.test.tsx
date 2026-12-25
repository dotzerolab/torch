// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ShellState } from '../shell/ShellContext.ts';
import { ShellContext } from '../shell/ShellContext.ts';
import { MarkdownContent } from './MarkdownContent.tsx';

const WS = '11111111-2222-4333-8444-555555555555';
const ID = 'a1b2c3d4-e5f6-4789-8abc-def012345678';
const shell = { workspace: { id: WS } } as unknown as ShellState;

function show(source: string, withShell = true) {
  const tree = <MarkdownContent source={source} />;
  return render(
    withShell ? <ShellContext.Provider value={shell}>{tree}</ShellContext.Provider> : tree,
  ).container;
}

describe('a file embedded in a text', () => {
  it('embed image: a lazy picture from the server address, at most 480 px high, that opens the file on a click', () => {
    const root = show(`![a photo](embed:${ID})`);
    const img = root.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe(`/api/w/${WS}/files/${ID}?inline=1`);
    expect(img?.getAttribute('alt')).toBe('a photo');
    expect(img?.getAttribute('loading')).toBe('lazy');
    expect(img?.classList.contains('md-embedded-image')).toBe(true);
    const link = img?.closest('a');
    expect(link?.getAttribute('href')).toBe(`/api/w/${WS}/files/${ID}`);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(img).toHaveAttribute('referrerpolicy', 'no-referrer');
  });

  it('load error falls back to a link with the alt text', () => {
    const root = show(`![the spec](embed:${ID})`);
    fireEvent.error(root.querySelector('img') as HTMLImageElement);

    expect(root.querySelector('img')).toBeNull();
    const link = screen.getByRole('link', { name: 'the spec' });
    expect(link).toHaveAttribute('href', `/api/w/${WS}/files/${ID}`);
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('a link to a file opens it in a new tab, without the inline form', () => {
    show(`[spec.pdf](embed:${ID})`);
    const link = screen.getByRole('link', { name: 'spec.pdf' });
    expect(link).toHaveAttribute('href', `/api/w/${WS}/files/${ID}`);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  });

  it('embed:../../x, embed:<uuid>?x=1 and data: are dropped', () => {
    const root = show(
      [
        '[a](embed:../../x)',
        `[b](embed:${ID}?x=1)`,
        `[c](embed:${ID}/more)`,
        `[d](embed:${ID}#frag)`,
        '[f](embed:)',
        `[g](EMBED:${ID})`,
        `[h](embed:${ID}.png)`,
        '[i](embed:not-a-uuid)',
        '[j](data:text/html,<b>x</b>)',
        `![k](embed:${ID}?inline=1)`,
        '![l](embed:../../x)',
        '![m](data:image/png;base64,AAAA)',
      ].join('\n\n'),
    );
    expect(root.querySelector('a')).toBeNull();
    expect(root.querySelector('img')).toBeNull();
    expect(root.innerHTML).not.toContain('/files/');
  });

  it('the address comes from the workspace of the shell and the id, never from the text', () => {
    const root = show(
      [
        `![x](embed:${ID})`,
        `[other](/api/w/99999999-9999-4999-8999-999999999999/files/${ID})`,
        `![y](/api/w/99999999-9999-4999-8999-999999999999/files/${ID}?inline=1)`,
      ].join('\n\n'),
    );
    const addresses = [...root.querySelectorAll('[src], [href]')].map(
      (el) => el.getAttribute('src') ?? el.getAttribute('href'),
    );
    expect(addresses.every((a) => a?.startsWith(`/api/w/${WS}/files/${ID}`))).toBe(true);
    expect(root.innerHTML).not.toContain('99999999');
  });

  it('without a workspace around it (no shell) a reference is its text only', () => {
    const root = show(`![alone](embed:${ID}) and [file](embed:${ID})`, false);
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('a')).toBeNull();
    expect(root.textContent).toContain('alone');
    expect(root.textContent).toContain('file');
  });

  it('a remote image is still a link', () => {
    const root = show('![remote](https://example.test/a.png)');
    expect(root.querySelector('img')).toBeNull();
    expect(screen.getByRole('link', { name: 'remote' })).toHaveAttribute(
      'href',
      'https://example.test/a.png',
    );
  });

  it('an image with no alt text still falls back to a link a person can read', () => {
    const root = show(`![](embed:${ID})`);
    fireEvent.error(root.querySelector('img') as HTMLImageElement);
    expect(screen.getByRole('link').textContent?.trim().length).toBeGreaterThan(0);
  });
});
