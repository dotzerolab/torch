import type { ReactNode } from 'react';
import { navigate } from '../navigation.ts';

/** A link inside the app: a plain click moves without loading the page, any other click is the browser's own. */
export function AppLink({
  href,
  className,
  testId,
  children,
  ...rest
}: {
  href: string;
  className?: string;
  testId?: string;
  children: ReactNode;
  'aria-label'?: string;
}) {
  return (
    <a
      href={href}
      className={className}
      data-testid={testId}
      {...rest}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}
