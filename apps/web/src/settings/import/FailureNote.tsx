import { Button } from '../../design/components/Button.tsx';
import { useT } from '../../design/locale.tsx';
import { navigate } from '../../navigation.ts';
import type { Failure } from './messages.ts';

/** What went wrong, in plain words, in an alert; for a sign-in that is too old, with the button that goes to the sign-in page. */
export function FailureNote({ failure }: { failure: Failure | null }) {
  const t = useT();
  if (!failure) return null;
  return (
    <div className="form__error" role="alert">
      {failure.message}
      {failure.signIn ? (
        <div className="form__actions">
          <Button size="sm" onClick={() => navigate('/login')}>
            {t('import.error.signInAgain')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
