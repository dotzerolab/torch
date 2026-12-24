import * as RadixDialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { type ReactNode, useRef } from 'react';
import { cx } from '../cx.ts';
import { useT } from '../locale.tsx';
import { IconButton } from './IconButton.tsx';

/** What Radix puts on the content of an open dialog; a closing one is `closed` or already gone. */
const OPEN_DIALOG = '[role="dialog"][data-state="open"]';

/**
 * A modal. Focus moves inside when it opens, Tab stays inside, Escape closes it and focus returns to what
 * opened it. The title is always required (it names the dialog); `hideTitle` keeps it for assistive technology only.
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  variant = 'center',
  hideTitle = false,
  className,
  closeOnOutsideClick = true,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children?: ReactNode;
  /** `drawer` slides in from the left edge (the sidebar on a phone). */
  variant?: 'center' | 'drawer';
  hideTitle?: boolean;
  className?: string;
  /** `false` keeps a click or tap outside from closing it (Escape and the close button still do). */
  closeOnOutsideClick?: boolean;
}) {
  const t = useT();
  // The dialog is controlled and has no Radix trigger, so remember what had focus when it opened.
  const returnFocusTo = useRef<HTMLElement | null>(null);
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="dialog-overlay" />
        <RadixDialog.Content
          className={cx('dialog', variant === 'drawer' && 'dialog--drawer', className)}
          onInteractOutside={(event) => {
            if (!closeOnOutsideClick) event.preventDefault();
          }}
          onOpenAutoFocus={() => {
            returnFocusTo.current = document.activeElement as HTMLElement | null;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target = returnFocusTo.current;
            returnFocusTo.current = null;
            // Radix runs this from a timer queued when the dialog closed. By then this dialog's content is already out
            // of the DOM, so any open dialog found is another one. The topmost (the last one added to the page) owns the
            // focus: if the opener is not inside it, another dialog opened in the meantime and handing the focus back
            // would take it away. If the opener is inside it (a confirmation opened from a dialog that stays open), the
            // focus goes back to it as usual.
            const topmost = [...document.querySelectorAll(OPEN_DIALOG)].at(-1);
            if (topmost && !topmost.contains(target)) return;
            if (target?.isConnected) target.focus();
          }}
          // Without a description Radix would warn about a missing one: say there is none on purpose.
          {...(description ? {} : { 'aria-describedby': undefined })}
        >
          <RadixDialog.Title className={hideTitle ? 'visually-hidden' : 'dialog__title'}>
            {title}
          </RadixDialog.Title>
          {description ? (
            <RadixDialog.Description className="dialog__description">
              {description}
            </RadixDialog.Description>
          ) : null}
          <div className="dialog__body">{children}</div>
          {/* Last in the DOM so the first thing to take focus is the dialog's own content. */}
          <RadixDialog.Close asChild>
            <IconButton
              label={t('common.close')}
              icon={<X size={16} aria-hidden="true" />}
              tooltip={false}
              className="dialog__close"
            />
          </RadixDialog.Close>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
