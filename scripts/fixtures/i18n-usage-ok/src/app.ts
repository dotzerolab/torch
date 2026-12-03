declare const t: (key: string, vars?: object) => string;

export const lines = (n: number) => [
  t('shell.title'),
  t('shell.hello', { name: 'x' }),
  t('shell.same'),
  t(`issue.priority.${n}`),
];
