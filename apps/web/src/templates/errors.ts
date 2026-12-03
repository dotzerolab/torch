// What a person reads when a template write was refused. The server's own texts are English developer fallbacks, so each
// code this version knows has an EN and IT text; only a code it does not know shows the server's text.
import { type Locale, t } from '@torch/shared/i18n';
import { ApiError } from '../api.ts';

const KNOWN = new Set(['template_limit', 'invalid_input', 'forbidden', 'not_found']);

export function templateErrorMessage(locale: Locale, error: unknown): string {
  if (error instanceof ApiError) {
    if (KNOWN.has(error.code)) return t(locale, `templates.error.${error.code}`);
    if (error.code === 'network') return t(locale, 'templates.error.network');
    if (error.message) return error.message;
  }
  return t(locale, 'templates.error.unknown');
}
