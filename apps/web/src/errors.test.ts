import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCALES, t } from '@torch/shared/i18n';
import { ADMIN_ERROR_CODES } from '@torch/shared/mutations/admin';
import { describe, expect, it } from 'vitest';
import {
  HANDOFF_ERROR_CODES,
  IMPORT_ERROR_CODES,
  INTEGRATOR_ONLY_ERROR_CODES,
  ISSUE_ERROR_CODES,
} from '../../server/src/issues/errors.ts';
import { ApiError } from './api.ts';
import {
  adminErrorMessage,
  adminFailureMessage,
  issueEditPath,
  mutationErrorMessage,
} from './errors.ts';

const CODES = [
  'unauthenticated',
  'not_found',
  'forbidden',
  'invalid_input',
  'invalid_state',
  'triage_locked',
  'invalid_assignee',
  'parent_cycle',
  'relation_exists',
  'external_ref_exists',
  'idempotency_key_reused',
  'view_limit',
] as const;

describe('mutationErrorMessage', () => {
  it.each(CODES)('shows a translated text for the server code %s, not the server text', (code) => {
    const error = new ApiError(400, code, 'developer text');

    const en = mutationErrorMessage('en', error);
    const it_ = mutationErrorMessage('it', error);

    expect(en).not.toBe('developer text');
    expect(it_).not.toBe('developer text');
    expect(it_).not.toBe(en);
    expect(en).not.toMatch(/^mutation\.error\./);
  });

  it('says how many views a person keeps in a team when the limit is reached', () => {
    const error = new ApiError(409, 'view_limit', 'developer text');

    expect(mutationErrorMessage('en', error)).toBe(
      'You can have at most 100 views in a team. Delete one before you create another.',
    );
    expect(mutationErrorMessage('it', error)).toBe(
      "In un team puoi avere al massimo 100 viste. Eliminane una prima di crearne un'altra.",
    );
  });

  it('a 403 says the person is not allowed, and names no issue rule for a write that is not an issue edit', () => {
    const error = new ApiError(403, 'forbidden', 'developer text');

    expect(mutationErrorMessage('en', error)).toBe('You are not allowed to make this change.');
    expect(mutationErrorMessage('it', error)).toBe('Non hai il permesso di fare questa modifica.');
  });

  it('a 403 on an issue edit says a guest edits only the issues they created', () => {
    const error = new ApiError(403, 'forbidden', 'developer text');

    expect(mutationErrorMessage('en', error, 'issue')).toBe(
      'You can edit only the issues you created.',
    );
    expect(mutationErrorMessage('it', error, 'issue')).toBe(
      'Puoi modificare solo le issue che hai creato.',
    );
  });

  it('the issue text is only for a 403: every other code reads the same with or without the subject', () => {
    for (const code of CODES.filter((c) => c !== 'forbidden')) {
      const error = new ApiError(400, code, 'developer text');

      expect(mutationErrorMessage('en', error, 'issue')).toBe(mutationErrorMessage('en', error));
      expect(mutationErrorMessage('it', error, 'issue')).toBe(mutationErrorMessage('it', error));
    }
  });

  it('says the server could not be reached when there was no answer', () => {
    expect(mutationErrorMessage('en', new ApiError(0, 'network', 'x'))).toBe(
      'Could not reach the server. Your change was not saved.',
    );
  });

  it('falls back to the server text for a code it does not know', () => {
    expect(mutationErrorMessage('en', new ApiError(409, 'something_new', 'Try later.'))).toBe(
      'Try later.',
    );
  });

  it('shows a generic text for anything that is not an API error', () => {
    expect(mutationErrorMessage('en', new Error('boom'))).toBe('The change could not be saved.');
  });
});

describe('issueEditPath', () => {
  it.each([
    '/api/w/w1/issues/i1',
    '/api/w/w1/issues/i1/archive',
    '/api/w/w1/issues/i1/unarchive',
    '/api/w/w1/issues/i1/relations',
    '/api/w/w1/issues/i1/relations/r1',
    '/api/w/w1/issues/i1/links',
    '/api/w/w1/issues/i1/links/l1',
    '/api/w/w1/issues/i1/subscribers/m1',
  ])('%s is an issue edit', (path) => {
    expect(issueEditPath(path)).toBe(true);
  });

  it.each([
    undefined,
    '/api/w/w1/issues',
    '/api/w/w1/issues/i1/comments',
    '/api/w/w1/issues/i1/attachments',
    '/api/w/w1/comments/c1',
    '/api/w/w1/documents/d1',
    '/api/w/w1/views/v1',
    '/api/w/w1/teams/t1/templates',
  ])('%s is not', (path) => {
    expect(issueEditPath(path)).toBe(false);
  });
});

describe('adminErrorMessage', () => {
  const ALL_KEYS = [
    ...ADMIN_ERROR_CODES.map((code) => `admin.error.${code}`),
    'admin.error.network',
    'admin.error.unknown',
  ];

  it.each(LOCALES.flatMap((locale) => ALL_KEYS.map((key) => [locale, key] as const)))(
    'has a text for %s %s',
    (locale, key) => {
      const text = t(locale, key);
      expect(text).not.toBe(key);
      expect(text.trim()).not.toBe('');
    },
  );

  it.each(ADMIN_ERROR_CODES)('translates %s: the text exists in EN and IT and differs', (code) => {
    const en = adminErrorMessage('en', code);
    const it_ = adminErrorMessage('it', code);
    expect(en).toBe(t('en', `admin.error.${code}`));
    expect(it_).toBe(t('it', `admin.error.${code}`));
    expect(it_).not.toBe(en);
  });
});

describe('adminFailureMessage', () => {
  it('turns a known server code into its translated text, ignoring the server text', () => {
    const error = new ApiError(409, 'last_owner', 'developer text');
    expect(adminFailureMessage('en', error)).toBe('A workspace needs at least one active owner.');
  });

  it('says the server could not be reached when there was no answer', () => {
    expect(adminFailureMessage('en', new ApiError(0, 'network', 'x'))).toBe(
      'Could not reach the server. Nothing was changed.',
    );
  });

  it('shows the server text for a code it does not know, and a generic one for anything else', () => {
    expect(adminFailureMessage('en', new ApiError(500, 'something_new', 'Try later.'))).toBe(
      'Try later.',
    );
    expect(adminFailureMessage('en', new Error('boom'))).toBe('The change could not be saved.');
  });
});

describe('adminFailureMessage for the workflow and label refusals', () => {
  const CODES = [
    'invalid_reference',
    'workflow_state_name_taken',
    'workflow_state_required',
    'move_target_required',
    'label_name_taken',
  ];

  it.each(LOCALES.flatMap((locale) => CODES.map((code) => [locale, code] as const)))(
    'shows a translated text for %s %s, not the server text',
    (locale, code) => {
      const text = adminFailureMessage(locale, new ApiError(422, code, 'developer text'));
      expect(text).not.toBe('developer text');
      expect(text).not.toMatch(/^admin\.error\./);
      expect(text.trim()).not.toBe('');
    },
  );
});

describe('every error code of the server', () => {
  const catalogKeys = (locale: 'en' | 'it') =>
    Object.keys(
      // The catalogs as files: the keys of one language, to look for `<screen>.error.<code>`.
      JSON.parse(readFileSync(join(sharedI18n, `${locale}.json`), 'utf8')) as Record<
        string,
        string
      >,
    );
  const sharedI18n = join(
    dirname(fileURLToPath(import.meta.url)),
    '../../../packages/shared/src/i18n',
  );

  it.each(
    ISSUE_ERROR_CODES.filter(
      (code) =>
        !INTEGRATOR_ONLY_ERROR_CODES.includes(code) &&
        !HANDOFF_ERROR_CODES.includes(code) &&
        !IMPORT_ERROR_CODES.includes(code),
    ),
  )('%s has a text in each language for the screen that can show it', (code) => {
    for (const locale of LOCALES) {
      const keys = catalogKeys(locale).filter((key) => key.endsWith(`.error.${code}`));

      expect(keys, `${locale}: no \`<screen>.error.${code}\` key`).not.toEqual([]);
    }
  });
});
