import { EmptyState } from '../design/components/EmptyState.tsx';
import { useT } from '../design/locale.tsx';

/** A screen that is not built yet: its address, its sidebar entry and its place in the app are already here. */
export function InitiativesScreen() {
  const t = useT();
  return <EmptyState title={t('nav.initiatives')} description={t('nav.placeholder')} />;
}
