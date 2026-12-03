import { describe, expect, it } from 'vitest';
import { ApiError } from '../api.ts';
import { templateErrorMessage } from './errors.ts';

describe('templateErrorMessage', () => {
  it('has a text in each language for the refusals a template write can get', () => {
    expect(templateErrorMessage('en', new ApiError(409, 'template_limit', 'x'))).toBe(
      'A team keeps at most 50 templates. Delete one first.',
    );
    expect(templateErrorMessage('it', new ApiError(409, 'template_limit', 'x'))).toBe(
      'Un team può avere al massimo 50 modelli. Eliminane uno prima.',
    );
    for (const code of ['invalid_input', 'forbidden', 'not_found']) {
      expect(templateErrorMessage('en', new ApiError(400, code, 'server text'))).not.toBe(
        'server text',
      );
    }
  });

  it('says the server could not be reached when there was no answer', () => {
    expect(templateErrorMessage('en', new ApiError(0, 'network', 'x'))).toContain(
      'Could not reach',
    );
  });

  it('shows the server text for a code this version does not know', () => {
    expect(
      templateErrorMessage('en', new ApiError(422, 'brand_new_code', 'The server says no.')),
    ).toBe('The server says no.');
  });

  it('is generic for anything that is not an answer of the server', () => {
    expect(templateErrorMessage('en', new Error('boom'))).toBe('The template could not be saved.');
  });
});
