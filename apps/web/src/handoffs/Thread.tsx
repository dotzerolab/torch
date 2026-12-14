// The reply thread of a handoff: what the API returned for it, oldest first, and nothing else. It shows only when there is
// more than the handoff itself.
import { formatMoment } from '../comments/format.ts';
import { useLocale, useT } from '../design/locale.tsx';
import type { HandoffDto } from '../inbox/types.ts';
import { navigate } from '../navigation.ts';

export function Thread({ items, currentId }: { items: HandoffDto[]; currentId: string }) {
  const t = useT();
  const locale = useLocale();
  if (items.length < 2) return null;
  return (
    <section className="handoff-detail__section" aria-label={t('handoff.thread')}>
      <h3 className="handoff-detail__heading">{t('handoff.thread')}</h3>
      <ol className="handoff-thread">
        {items.map((item) => {
          const href = `/inbox/handoffs/${encodeURIComponent(item.id)}`;
          const current = item.id === currentId;
          return (
            <li key={item.id} aria-current={current ? 'true' : undefined}>
              {current ? (
                <span>{item.title}</span>
              ) : (
                <a
                  href={href}
                  onClick={(event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey)
                      return;
                    event.preventDefault();
                    navigate(href);
                  }}
                >
                  {item.title}
                </a>
              )}{' '}
              <time className="handoff-thread__time" dateTime={item.createdAt}>
                {formatMoment(locale, item.createdAt)}
              </time>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
