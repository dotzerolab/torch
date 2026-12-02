// A Markdown textarea with a Write/Preview tab pair and the menus of `/`, `@` and `#` under the field. It is a plain
// textarea: the text is Markdown, what is stored is exactly what is typed, and the preview is the same renderer that shows
// it afterwards. No editor library. The menu never takes the focus; Escape closes only the menu (also inside a dialog),
// Cmd or Ctrl+Enter and every key the editor does not use go to the host untouched, and nothing opens or is accepted
// while an input method is composing a character.
import {
  type KeyboardEvent,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { MarkdownContent } from '../comments/MarkdownContent.tsx';
import { Textarea } from '../design/components/Textarea.tsx';
import { useT } from '../design/locale.tsx';
import { matchSlashCommands } from './slash-commands.ts';
import { entryId, type MenuEntry, TriggerMenu } from './TriggerMenu.tsx';
import { applyCompletion, detectTrigger } from './triggers.ts';
import './editor.css';

export type MarkdownEditorProps = {
  value: string;
  onChange(next: string): void;
  /** The accessible name of the field. */
  label: string;
  placeholder?: string;
  maxLength: number;
  workspaceId: string;
  teamId: string | null;
  rows?: number;
  autoFocus?: boolean;
  disabled?: boolean;
  id?: string;
  ref?: Ref<HTMLTextAreaElement>;
  className?: string;
  /** Called for every key the editor does not use itself, Cmd or Ctrl+Enter included. */
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onBlur?: () => void;
};

type View = 'write' | 'preview';

/** What replacing a range of the field with some text needs to know about it. */
type Edit = { from: number; to: number; insert: string; caretAt?: number | undefined };

/** The key combination of a plain press: no modifier at all. */
const plain = (event: KeyboardEvent) =>
  !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;

export function MarkdownEditor(props: MarkdownEditorProps) {
  const {
    value,
    onChange,
    label,
    placeholder,
    maxLength,
    rows,
    autoFocus,
    disabled = false,
    id,
    ref,
    className,
    onKeyDown,
    onBlur,
  } = props;
  const t = useT();
  const baseId = useId();
  const menuId = `${baseId}-menu`;
  const field = useRef<HTMLTextAreaElement | null>(null);
  const composing = useRef(false);
  const selection = useRef<[number, number]>([0, 0]);
  const returning = useRef(false);

  const [view, setView] = useState<View>('write');
  const [caret, setCaret] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState<{ kind: string; from: number } | null>(null);
  const [highlight, setHighlight] = useState<{ key: string; index: number }>({ key: '', index: 0 });

  const setField = useCallback(
    (node: HTMLTextAreaElement | null) => {
      field.current = node;
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );

  const trigger = useMemo(
    () => (disabled || view !== 'write' ? null : detectTrigger(value, caret)),
    [value, caret, disabled, view],
  );
  const slash = useMemo(
    () => (trigger?.kind === 'slash' ? matchSlashCommands(trigger.query, t) : []),
    [trigger, t],
  );
  const entries = useMemo<MenuEntry[]>(
    () => slash.map((command) => ({ id: command.id, label: t(command.labelKey) })),
    [slash, t],
  );

  const suppressed =
    dismissed !== null && trigger?.from === dismissed.from && trigger.kind === dismissed.kind;
  const open =
    focused && trigger !== null && !suppressed && !composing.current && entries.length > 0;
  const key = trigger ? `${trigger.kind}:${trigger.from}:${trigger.query}` : '';
  const active =
    highlight.key === key ? Math.min(highlight.index, Math.max(entries.length - 1, 0)) : 0;

  // A dismissed menu may open again once the trigger it was dismissed for is gone.
  useEffect(() => {
    if (trigger === null) setDismissed(null);
  }, [trigger]);

  const close = useCallback(() => {
    if (trigger) setDismissed({ kind: trigger.kind, from: trigger.from });
  }, [trigger]);

  // Escape closes the menu and nothing else. A dialog listens for Escape on the document while the event is still going
  // down, ahead of this field, so the menu takes it one step earlier, on the window, and stops it there.
  useEffect(() => {
    if (!open) return;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.target !== field.current || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onEscape, true);
    return () => window.removeEventListener('keydown', onEscape, true);
  }, [open, close]);

  const remember = (el: HTMLTextAreaElement) => {
    setCaret(el.selectionStart);
    selection.current = [el.selectionStart, el.selectionEnd];
  };

  /** Puts `edit.insert` in place of a range. Goes through the browser's own insertion so that undo undoes it. */
  const replace = (edit: Edit): boolean => {
    const el = field.current;
    if (!el) return false;
    if (value.length - (edit.to - edit.from) + edit.insert.length > maxLength) return false;
    el.focus();
    el.setSelectionRange(edit.from, edit.to);
    const done =
      typeof document.execCommand === 'function' &&
      document.execCommand('insertText', false, edit.insert);
    if (!done) {
      el.setRangeText(edit.insert, edit.from, edit.to, 'end');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const at = edit.from + (edit.caretAt ?? edit.insert.length);
    el.setSelectionRange(at, at);
    setCaret(at);
    return true;
  };

  const accept = (index: number) => {
    if (!trigger) return;
    const command = slash[index];
    if (!command) return;
    const done = applyCompletion(value, trigger, caret, command.insert, command.caretOffset);
    replace({
      from: trigger.from,
      to: caret,
      insert: command.insert,
      caretAt: done.caret - trigger.from,
    });
  };

  /** Wraps the selection in a pair of markers; with nothing selected the caret lands between them. */
  const wrap = (marker: string) => {
    const el = field.current;
    if (!el) return;
    const { selectionStart: start, selectionEnd: end } = el;
    const inner = el.value.slice(start, end);
    if (!replace({ from: start, to: end, insert: `${marker}${inner}${marker}` })) return;
    el.setSelectionRange(start + marker.length, start + marker.length + inner.length);
    setCaret(start + marker.length + inner.length);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const typing = composing.current || event.nativeEvent.isComposing;
    if (!typing && open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setHighlight({ key, index: (active + step + entries.length) % entries.length });
        return;
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && plain(event)) {
        event.preventDefault();
        accept(active);
        return;
      }
    }
    if (!typing && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      const marker =
        event.key.toLowerCase() === 'b' ? '**' : event.key.toLowerCase() === 'i' ? '_' : null;
      if (marker) {
        event.preventDefault();
        wrap(marker);
        return;
      }
    }
    onKeyDown?.(event);
  };

  const show = (next: View) => {
    if (next === view) return;
    if (next === 'preview' && field.current) {
      selection.current = [field.current.selectionStart, field.current.selectionEnd];
    }
    setView(next);
  };

  // Back on Write by a press on its tab, the field takes the focus again with the selection it had when the person left.
  useEffect(() => {
    const el = field.current;
    if (view !== 'write' || !returning.current || !el) return;
    returning.current = false;
    el.focus();
    el.setSelectionRange(...selection.current);
  }, [view]);

  const tabId = (name: View) => `${baseId}-tab-${name}`;
  const panelId = `${baseId}-panel`;

  return (
    <div className={className ? `md-editor ${className}` : 'md-editor'}>
      <div role="tablist" aria-label={t('editor.tabs')} className="md-editor__tabs">
        {(['write', 'preview'] as const).map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            id={tabId(name)}
            aria-selected={view === name}
            aria-controls={panelId}
            className="md-editor__tab"
            onClick={() => {
              returning.current = name === 'write' && view === 'preview';
              show(name);
            }}
          >
            {t(name === 'write' ? 'editor.write' : 'editor.preview')}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={panelId} aria-labelledby={tabId(view)}>
        <div className="md-editor__field" hidden={view !== 'write'}>
          <Textarea
            ref={setField}
            {...(id ? { id } : {})}
            aria-label={label}
            aria-autocomplete="list"
            {...(open
              ? {
                  'aria-controls': menuId,
                  'aria-activedescendant': entries[active]
                    ? entryId(menuId, entries[active])
                    : undefined,
                }
              : {})}
            {...(placeholder === undefined ? {} : { placeholder })}
            {...(rows === undefined ? {} : { rows })}
            value={value}
            maxLength={maxLength}
            autoFocus={autoFocus}
            disabled={disabled}
            onChange={(event) => {
              remember(event.target);
              onChange(event.target.value);
            }}
            onSelect={(event) => remember(event.currentTarget)}
            onKeyDown={handleKeyDown}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false);
              onBlur?.();
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={(event) => {
              composing.current = false;
              remember(event.currentTarget);
            }}
          />
          {open ? (
            <TriggerMenu
              id={menuId}
              label={t('editor.menu')}
              entries={entries}
              active={active}
              onPick={accept}
              onHover={(index) => setHighlight({ key, index })}
            />
          ) : null}
        </div>
        {view === 'preview' ? (
          <div className="md-editor__preview">
            {value.trim() === '' ? (
              <p className="md-editor__empty">{t('editor.previewEmpty')}</p>
            ) : (
              <MarkdownContent source={value} />
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
