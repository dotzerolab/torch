import { useT } from '../../design/locale.tsx';

export const STEPS = ['connect', 'teams', 'check', 'import'] as const;
export type Step = (typeof STEPS)[number];

/** The four steps, in order, with the one the page is on marked. They say where the person is; they are not buttons. */
export function StepsBar({ current }: { current: Step }) {
  const t = useT();
  const at = STEPS.indexOf(current);
  return (
    <ol className="import-steps" aria-label={t('import.steps')}>
      {STEPS.map((step, index) => (
        <li
          key={step}
          className="import-steps__step"
          data-state={index < at ? 'done' : index === at ? 'current' : 'next'}
          aria-current={index === at ? 'step' : undefined}
        >
          {t(`import.step.${step}`)}
        </li>
      ))}
    </ol>
  );
}
