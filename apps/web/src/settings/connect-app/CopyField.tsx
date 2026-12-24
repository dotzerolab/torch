import { Check, Copy } from 'lucide-react';
import { useId } from 'react';
import { Button } from '../../design/components/Button.tsx';
import { Input } from '../../design/components/Input.tsx';
import { useT } from '../../design/locale.tsx';
import { useCopy } from './useCopy.ts';

/**
 * A read-only value with a copy button: the address of the connector, and the secret of a new token. Focusing or
 * clicking the field selects all of it, so when copying is refused (and the line under it says so) the person can still
 * copy by hand. The value is only ever shown, never stored.
 */
export function CopyField({
  label,
  value,
  copyLabel,
  testId,
}: {
  label: string;
  value: string;
  copyLabel: string;
  testId?: string;
}) {
  const t = useT();
  const id = useId();
  const { state, copy } = useCopy();
  return (
    <div className="form__row">
      <label className="form__label" htmlFor={id}>
        {label}
      </label>
      <div className="copy-field">
        <Input
          id={id}
          className="field--mono"
          readOnly
          value={value}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          data-testid={testId}
          onFocus={(event) => event.currentTarget.select()}
          onClick={(event) => event.currentTarget.select()}
        />
        <Button onClick={() => void copy(value)}>
          {state === 'copied' ? (
            <Check size={14} aria-hidden="true" />
          ) : (
            <Copy size={14} aria-hidden="true" />
          )}
          {copyLabel}
        </Button>
      </div>
      <p
        className={state === 'failed' ? 'form__error' : 'form__hint'}
        role={state === 'failed' ? 'alert' : 'status'}
      >
        {state === 'copied' ? t('connectApp.copied') : null}
        {state === 'failed' ? t('connectApp.copyFailed') : null}
      </p>
    </div>
  );
}
