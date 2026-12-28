import { SERVER_VERSION } from '@torch/mcp';
import { describe, expect, it } from 'vitest';
import { versionNote } from './remote.ts';

describe('an instance of another version', () => {
  it('is nothing to say when it serves what this was built for', () => {
    expect(versionNote(SERVER_VERSION, 'https://tracker.example.test')).toBeNull();
  });

  it('is said, with where to get the matching companion, and is no refusal', () => {
    const note = versionNote('99.0.0', 'https://tracker.example.test');
    expect(note).toContain('99.0.0');
    expect(note).toContain(SERVER_VERSION);
    expect(note).toContain('https://tracker.example.test/mcp/companion.tgz');
  });

  it('shows of the version only what a version looks like', () => {
    const control = String.fromCharCode(27);
    const note = versionNote(
      `1${control}[2J evil text\n`,
      'https://tracker.example.test',
    ) as string;
    expect(note).not.toContain('evil');
    expect(note).not.toContain(control);
    expect(note).toContain('unknown');
  });
});
