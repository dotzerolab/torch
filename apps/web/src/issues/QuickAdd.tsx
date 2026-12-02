// The "+" in the header of a section or a column: adds an issue to that group with just a title. Enter adds it and keeps
// the field for the next one; Escape or leaving the field closes it.
import { Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { IconButton } from '../design/components/IconButton.tsx';
import { useT } from '../design/locale.tsx';

export function QuickAdd({ group, onAdd }: { group: string; onAdd: (title: string) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (open) field.current?.focus();
    else if (wasOpen.current) button.current?.focus();
    wasOpen.current = open;
  }, [open]);

  if (!open) {
    return (
      <IconButton
        ref={button}
        size="sm"
        label={t('issues.quickAdd.open', { group })}
        icon={<Plus size={14} aria-hidden="true" />}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
      />
    );
  }
  return (
    <input
      ref={field}
      className="quick-add__field"
      aria-label={t('issues.quickAdd.label', { group })}
      placeholder={t('issues.quickAdd.placeholder')}
      value={title}
      maxLength={255}
      onChange={(event) => setTitle(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onBlur={() => {
        setOpen(false);
        setTitle('');
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Enter') {
          event.preventDefault();
          const next = title.trim();
          if (!next) return;
          onAdd(next);
          setTitle('');
        } else if (event.key === 'Escape') {
          event.preventDefault();
          setOpen(false);
          setTitle('');
        }
      }}
    />
  );
}
