declare const t: (key: string, vars?: object) => string;

export const lines = (n: number) => [
  t('shell.title'),
  t('shell.setings'),
  t(`issue.priority.${n}`),
  t(`issue.severity.${n}`),
];
