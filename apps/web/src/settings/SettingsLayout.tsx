import { type MouseEvent, type ReactNode, useEffect, useRef } from 'react';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { cx } from '../design/cx.ts';
import { useT } from '../design/locale.tsx';
import { navigate, usePathname } from '../navigation.ts';
import { settingsSections } from './access.ts';

const isPlainClick = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

/** The settings frame: a short list of sections (only those the role can use) and the page of the chosen one. */
export function SettingsLayout({
  workspace,
  children,
}: {
  workspace: SessionWorkspace;
  children: ReactNode;
}) {
  const t = useT();
  const pathname = usePathname();
  // On a phone the strip scrolls sideways: keep the active tab in sight (nearest: no jump when it already is).
  const active = useRef<HTMLAnchorElement | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the route changes, which moves `active`
  useEffect(() => {
    active.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [pathname]);
  const tabs = settingsSections(workspace).map((id) => ({
    id,
    path: `/settings/${id}`,
    label: t(`settings.nav.${id}`),
  }));
  return (
    <div className="settings">
      <nav className="settings__nav" aria-label={t('settings.nav')}>
        {tabs.map((tab) => (
          <a
            key={tab.id}
            ref={pathname === tab.path ? active : undefined}
            className={cx('settings__tab', pathname === tab.path && 'settings__tab--active')}
            href={tab.path}
            data-testid={`settings-tab-${tab.id}`}
            aria-current={pathname === tab.path ? 'page' : undefined}
            onClick={(event) => {
              if (!isPlainClick(event)) return;
              event.preventDefault();
              navigate(tab.path);
            }}
          >
            {tab.label}
          </a>
        ))}
      </nav>
      <div className="settings__body">{children}</div>
    </div>
  );
}
