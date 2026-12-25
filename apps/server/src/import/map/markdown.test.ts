import { describe, expect, it } from 'vitest';
import { importedId } from '../ids.ts';
import { embeddedFileId, type MarkdownContext, rewriteMarkdown } from './markdown.ts';

const WS = '11111111-1111-4111-8111-111111111111';
const OWNER = { type: 'issue' as const, externalId: 'iss-1', id: importedId(WS, 'issue', 'iss-1') };

const ctx: MarkdownContext = {
  workspaceId: WS,
  fileHosts: ['uploads.linear.app'],
  owner: OWNER,
  orgUrlKeys: ['orchard', 'orchard-old'],
  identifiers: new Map([
    ['ENG-12', 'ENG-12'],
    ['ENG-31', 'ENG-31'],
    ['OPS-9', 'ENG-31'],
  ]),
  handles: new Map([
    ['Ada Okafor', 'ada-okafor'],
    ['ada', 'ada-okafor'],
    ['Ben Lindqvist', 'ben'],
    ['J. Ünal (ops)', 'j-unal-ops'],
  ]),
};

const up = (path: string) => `https://uploads.linear.app/${path}`;
const key = (path: string) => up(path);
const emb = (path: string) => `embed:${embeddedFileId(WS, OWNER, key(path))}`;
const run = (text: string, over: Partial<MarkdownContext> = {}) =>
  rewriteMarkdown(text, { ...ctx, ...over });
const out = (text: string) => run(text).text;

describe('rewriteMarkdown: files', () => {
  it('turns an upload address into embed:<id> and drops its query', () => {
    const result = run(`![pixel](${up('ws/abc/pixel.png?signature=x&t=1')})`);
    expect(result.text).toBe(`![pixel](${emb('ws/abc/pixel.png')})`);
    expect(result.files).toEqual([
      {
        id: embeddedFileId(WS, OWNER, key('ws/abc/pixel.png')),
        sourceKey: key('ws/abc/pixel.png'),
      },
    ]);
  });

  it('keeps the label and the title of a link to a file', () => {
    expect(out(`[demo](${up('a/demo.mp4')})`)).toBe(`[demo](${emb('a/demo.mp4')})`);
    expect(out(`[a](${up('a/b.png')} "a title")`)).toBe(`[a](${emb('a/b.png')} "a title")`);
    expect(out(`[a](<${up('a/b.png')}>)`)).toBe(`[a](${emb('a/b.png')})`);
  });

  it('writes a bare address as [file](embed:<id>), also inside angle brackets', () => {
    expect(out(`see ${up('a/b.pdf?x=1')} now`)).toBe(`see [file](${emb('a/b.pdf')}) now`);
    expect(out(`<${up('a/b.pdf')}>`)).toBe(`[file](${emb('a/b.pdf')})`);
    expect(out(`(${up('a/b.pdf')}).`)).toBe(`([file](${emb('a/b.pdf')})).`);
  });

  it('a link that shows its own address gets a plain label', () => {
    const url = up('a/b.pdf?sig=1');
    expect(out(`[${url}](${url})`)).toBe(`[file](${emb('a/b.pdf')})`);
  });

  it('lists a file once however often it is used, and gives each file one id', () => {
    const result = run(`${up('a/b.png')} and ![x](${up('a/b.png?v=2')}) and ${up('a/c.png')}`);
    expect(result.files.map((f) => f.sourceKey)).toEqual([key('a/b.png'), key('a/c.png')]);
  });

  it('the id depends on the owner, so two owners never share a file row', () => {
    const other = {
      type: 'document' as const,
      externalId: 'd1',
      id: importedId(WS, 'document', 'd1'),
    };
    expect(rewriteMarkdown(up('a/b.png'), { ...ctx, owner: other }).text).not.toBe(
      out(up('a/b.png')),
    );
  });

  it('leaves other hosts alone, also when they only look like the upload host', () => {
    for (const text of [
      'https://uploads.linear.app.evil.test/a/b.png',
      'https://uploads.linear.app@evil.test/a.png',
      'https://evil.test/https://uploads.linear.app/a.png',
      '[x](https://evil.test/?u=https://uploads.linear.app/a.png)',
      'https://UPLOADS-linear.app/a.png',
      'https://uploads.linear.app',
      'http://uploads.linear.app/plain.png',
      'https://cdn.example.test/a.png',
    ]) {
      expect(out(text), text).toBe(text);
    }
  });

  it('knows the host of a local stand-in when it is given', () => {
    const result = run('![p](http://127.0.0.1:4444/pixel.png?x=1)', {
      fileHosts: ['127.0.0.1:4444'],
    });
    expect(result.files).toHaveLength(1);
    expect(result.files[0]?.sourceKey).toBe('http://127.0.0.1:4444/pixel.png');
    // The same address is untouched when that host is not allowed.
    expect(run('![p](http://127.0.0.1:4444/pixel.png)').files).toHaveLength(0);
  });
});

describe('rewriteMarkdown: issues', () => {
  const ENG12 = 'https://linear.app/orchard/issue/ENG-12/some-slug';
  it('turns an address of an imported issue into its identifier', () => {
    expect(out(ENG12)).toBe('ENG-12');
    expect(out('https://linear.app/orchard/issue/ENG-12')).toBe('ENG-12');
    expect(out('see https://linear.app/orchard/issue/ENG-12/x?a=1#b, ok')).toBe('see ENG-12, ok');
    expect(out('https://linear.app/orchard-old/issue/ENG-12/slug')).toBe('ENG-12');
  });
  it('follows a previous identifier to the current one', () => {
    expect(out('https://linear.app/orchard/issue/OPS-9/moved')).toBe('ENG-31');
  });
  it('a link whose label is the identifier or the address becomes the identifier', () => {
    expect(out(`[ENG-12](${ENG12})`)).toBe('ENG-12');
    expect(out(`[${ENG12}](${ENG12})`)).toBe('ENG-12');
    expect(out(`[](${ENG12})`)).toBe('ENG-12');
  });
  it('a link with another label keeps it and adds the identifier', () => {
    expect(out(`[the picking board](${ENG12})`)).toBe('the picking board (ENG-12)');
  });
  it('leaves an issue that was not imported as it is and counts it', () => {
    const text =
      'https://linear.app/orchard/issue/ENG-999/gone and [x](https://linear.app/orchard/issue/ENG-998)';
    const result = run(text);
    expect(result.text).toBe(text);
    expect(result.unresolved).toBe(2);
  });
  it("leaves another workspace's address alone, and does not count it", () => {
    const text = 'https://linear.app/other/issue/ENG-12/x';
    expect(run(text)).toMatchObject({ text, unresolved: 0 });
  });
  it('leaves an image of an issue address alone', () => {
    const text = `![x](${ENG12})`;
    expect(out(text)).toBe(text);
  });
});

describe('rewriteMarkdown: people', () => {
  it('turns a profile address into @handle', () => {
    expect(out('https://linear.app/orchard/profiles/ada')).toBe('@ada-okafor');
    expect(out('by https://linear.app/orchard/profiles/Ada?x=1.')).toBe('by @ada-okafor.');
    expect(out('[@Ada](https://linear.app/orchard/profiles/ada)')).toBe('@ada-okafor');
    expect(out('[ada](https://linear.app/orchard/profiles/ada)')).toBe('@ada-okafor');
    expect(out('[our admin](https://linear.app/orchard/profiles/ada)')).toBe(
      'our admin (@ada-okafor)',
    );
  });
  it('turns @name into @handle for a known display name, longest first', () => {
    expect(out('ping @Ada Okafor please')).toBe('ping @ada-okafor please');
    expect(out('ping @ada please')).toBe('ping @ada-okafor please');
    expect(out('(@ada)')).toBe('(@ada-okafor)');
    expect(out('@Ben Lindqvist, @J. Ünal (ops).')).toBe('@ben, @j-unal-ops.');
    expect(out('@ada.')).toBe('@ada-okafor.');
  });
  it('does not read a mention inside a word or an unknown name', () => {
    for (const text of [
      'a@ada.test',
      'mail ada@ada',
      '@adalovelace',
      '@ada-lovelace',
      '@nobody',
      'x@@ada',
      '@',
    ]) {
      expect(out(text), text).toBe(text);
    }
  });
  it('counts a profile address nobody here has', () => {
    const text = 'https://linear.app/orchard/profiles/stranger';
    expect(run(text)).toMatchObject({ text, unresolved: 1 });
  });
});

describe('rewriteMarkdown: collapsible sections', () => {
  it('turns +++ Title into bold and drops the closing +++', () => {
    expect(out('+++ Details\nbody\n+++\nafter')).toBe('**Details**\nbody\nafter');
    expect(out('before\n\n+++ More\n\nline\n\n+++')).toBe('before\n\n**More**\n\nline\n\n');
    expect(out('+++ Only title')).toBe('**Only title**');
    expect(out('+++ T\r\nx')).toBe('**T**\r\nx');
  });
  it('keeps what is not a section line', () => {
    for (const text of ['+++Title', 'a +++ b', '++ x', '++++', 'x\n  +++ y']) {
      expect(out(text), text).toBe(text);
    }
  });
  it('rewrites the rest of a title line', () => {
    expect(out(`+++ See ${ENG()} now\nx\n+++`)).toBe('**See ENG-12 now**\nx\n');
  });
});

function ENG() {
  return 'https://linear.app/orchard/issue/ENG-12';
}

describe('rewriteMarkdown: code is never touched', () => {
  const dangerous = [
    up('a/b.png'),
    ENG(),
    'https://linear.app/orchard/profiles/ada',
    '@Ada Okafor',
    '+++ Title',
  ];
  it('a fenced block, with backticks or tildes, closed or not', () => {
    for (const bad of dangerous) {
      for (const fence of ['```', '~~~', '````']) {
        const closed = `a\n${fence}\n${bad}\n${fence}\nb`;
        expect(out(closed), closed).toBe(closed);
        const open = `a\n${fence}ts\n${bad}\nmore`;
        expect(out(open), open).toBe(open);
      }
    }
  });
  it('an inline span, of any width, also across a line', () => {
    for (const bad of dangerous.slice(0, 4)) {
      for (const tick of ['`', '``', '```']) {
        const text = `x ${tick}${bad}${tick} y`;
        expect(out(text), text).toBe(text);
      }
      const across = `x \`line\n${bad}\` y`;
      expect(out(across), across).toBe(across);
    }
  });
  it('text after a closed span or fence is still rewritten', () => {
    expect(out(`\`code\` ${ENG()}`)).toBe('`code` ENG-12');
    expect(out(`\`\`\`\nx\n\`\`\`\n${ENG()}`)).toBe('```\nx\n```\nENG-12');
  });
  it('an unmatched backtick is a plain character', () => {
    expect(out(`a \` ${ENG()}`)).toBe('a ` ENG-12');
    expect(out(`a \`\` ${ENG()} \` b`)).toBe('a `` ENG-12 ` b');
  });
});

describe('rewriteMarkdown: everything else stays as it is', () => {
  it('is byte for byte on text it has nothing to do with', () => {
    const text =
      '# Title\r\n\r\n* list [link](https://example.test/a?b=c) <b>raw</b>\n\n| a | b |\n|---|---|\n\u00e9\u202e\u0000 end \\[x\\] ![alt](img.png) www.example.test';
    expect(out(text)).toBe(text);
  });
  it('running it on its own output changes nothing', () => {
    const text = [
      `![p](${up('a/b.png?x=1')}) ${up('a/c.pdf')}`,
      `[ENG-12](${ENG()}) ${ENG()}/s [label](${ENG()})`,
      '@Ada Okafor and https://linear.app/orchard/profiles/ada and [x](https://linear.app/orchard/profiles/ada)',
      '+++ Section\nbody\n+++',
      '`code` ```\nfenced\n```',
    ].join('\n\n');
    const once = run(text);
    const twice = run(once.text);
    expect(twice.text).toBe(once.text);
    expect(twice.files).toEqual([]);
  });
  it('treats text that is not a string as empty', () => {
    expect(run('')).toEqual({ text: '', files: [], unresolved: 0 });
  });
});

describe('rewriteMarkdown: hostile input stays linear', () => {
  const N = 50_000;
  const cases: Record<string, string> = {
    'opening brackets': '['.repeat(N),
    'opening brackets and parentheses': '[a]('.repeat(N / 4),
    'bracketed images': '![['.repeat(N / 3),
    backticks: '`'.repeat(N),
    'single backticks': '` '.repeat(N / 2),
    'runs of growing backticks': Array.from({ length: 300 }, (_, i) => '`'.repeat(i + 1)).join(' '),
    'plus signs': '+'.repeat(N),
    'plus lines': '+++ x\n'.repeat(N / 6),
    'at signs': '@'.repeat(N),
    'at and name': '@ada '.repeat(N / 5),
    schemes: 'https://'.repeat(N / 8),
    'spaced schemes': 'https://a '.repeat(N / 10),
    'long address': `https://linear.app/orchard/issue/ENG-${'1'.repeat(N)}`,
    'angle brackets': '<https://'.repeat(N / 9),
  };
  for (const [name, text] of Object.entries(cases)) {
    it(name, () => {
      const started = performance.now();
      const result = run(text);
      expect(performance.now() - started).toBeLessThan(1500);
      expect(typeof result.text).toBe('string');
    });
  }

  it('grows in proportion to the text: twice the text takes about twice the time', () => {
    const paragraph = `Some words and a link [here](https://example.test/x) and ${ENG()} and ${up('a/b.png?q=1')} \`code\` @Ada Okafor.\n+++ Open\ntext\n+++\n`;
    const timed = (n: number) => {
      const text = paragraph.repeat(n);
      let best = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 5; i++) {
        const started = performance.now();
        run(text);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    timed(100); // warm up
    const small = timed(500);
    const large = timed(1000);
    // Linear is about 2; a generous bound still fails for anything that grows with the square.
    expect(large / Math.max(small, 0.2)).toBeLessThan(4.5);
  });
});
