// The way back from migration 0018 is written for the operator in prose: the migration only adds, so the previous build
// runs on it, and taking the tables out is a manual step after a backup. No statement is given for it on purpose.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const deploy = readFileSync(join(root, 'docs', 'deploy.md'), 'utf8');
const section = deploy.slice(deploy.indexOf('**Going back from the import tables.**'));

describe('docs/deploy.md: going back from the import tables', () => {
  it('has the paragraph, and it names everything the migration adds', () => {
    expect(deploy).toContain('**Going back from the import tables.**');
    for (const name of [
      'import_connection',
      'import_run',
      'import_item',
      'import_note',
      'embedded_file',
      'external_ref.base',
      'team.moving_from',
    ]) {
      expect(section, name).toContain(name);
    }
  });

  it('says the migration only adds, that the previous build runs on it, and that removing is manual, after a backup', () => {
    expect(section).toMatch(/only adds/i);
    expect(section).toMatch(/previous (build|version)/i);
    expect(section).toMatch(/manual/i);
    expect(section).toMatch(/backup/i);
    expect(section).toMatch(/SECRETS_KEY/);
  });

  it('warns about a team that is held while the code goes back', () => {
    expect(section).toMatch(/moving_from/);
    expect(section).toMatch(/new issues/i);
  });

  it('holds no statement to run', () => {
    expect(section).not.toMatch(/^\s*(drop|delete|truncate|alter)\s/im);
    expect(section).not.toContain('```');
  });
});
