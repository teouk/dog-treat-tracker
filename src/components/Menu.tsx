'use client';
import { useEffect, useId, useRef, useState } from 'react';
import { Spinner } from '@/components/Icons';

export type MenuItem =
  | {
      kind: 'action';
      key: string;
      label: string;
      hint?: string;
      icon?: React.ReactNode;
      disabled?: boolean;
      busy?: boolean;
      /** Receives the event so callers can read modifiers (Shift-click). */
      onSelect: (e: React.MouseEvent<HTMLButtonElement>) => void;
    }
  | { kind: 'link'; key: string; label: string; hint?: string; icon?: React.ReactNode; href: string; external?: boolean }
  | { kind: 'divider'; key: string };

type Props = {
  /** Accessible name of the trigger, e.g. "More sync actions". */
  label: string;
  items: MenuItem[];
  /** Content of the trigger button. */
  children: React.ReactNode;
  buttonClassName: string;
  /**
   * Where the list anchors. By default it hangs from the trigger's right edge;
   * pass `rootClassName` without `relative` to anchor it to a wider ancestor
   * instead, and `panelClassName` to choose its edge.
   */
  rootClassName?: string;
  panelClassName?: string;
  disabled?: boolean;
  title?: string;
};

/**
 * A menu button: the trigger opens a list of actions below it, aligned to its
 * right edge. Keyboard as in the WAI-ARIA menu button pattern — ↑/↓ move,
 * Home/End jump, Enter/Space choose, Escape or Tab close — and a click
 * anywhere else closes it.
 */
export default function Menu({
  label, items, children, buttonClassName, rootClassName = 'relative', panelClassName = 'right-0', disabled, title,
}: Props) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  function itemsEls() {
    return Array.from(listRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? []);
  }

  function focusAt(index: number) {
    const els = itemsEls();
    if (els.length === 0) return;
    els[(index + els.length) % els.length].focus();
  }

  function close(returnFocus = true) {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  }

  // First enabled item takes focus as the menu opens.
  useEffect(() => {
    if (open) listRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus();
  }, [open]);

  // Clicks outside close the menu.
  useEffect(() => {
    if (!open) return;
    function onDown(e: PointerEvent) {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  function onListKey(e: React.KeyboardEvent) {
    const els = itemsEls();
    const at = els.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); focusAt(at + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); focusAt(at - 1); }
    else if (e.key === 'Home') { e.preventDefault(); focusAt(0); }
    else if (e.key === 'End') { e.preventDefault(); focusAt(els.length - 1); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Tab') close(false);
  }

  const row =
    'flex w-full items-start gap-2.5 px-3 py-2 text-left text-sm outline-none transition-colors ' +
    'focus:bg-surface hover:bg-surface aria-disabled:cursor-not-allowed aria-disabled:opacity-45';

  return (
    <div ref={rootRef} className={`flex ${rootClassName}`}>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={label}
        title={title}
        disabled={disabled}
        onClick={() => setOpen(o => !o)}
        onKeyDown={e => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true); }
        }}
        className={buttonClassName}
      >
        {children}
      </button>

      {open && (
        <div
          ref={listRef}
          id={id}
          role="menu"
          aria-label={label}
          onKeyDown={onListKey}
          className={`absolute top-full z-40 mt-1.5 w-72 max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg border border-line bg-raised py-1 shadow-lift ${panelClassName}`}
        >
          {items.map(item => {
            if (item.kind === 'divider') return <div key={item.key} role="separator" className="my-1 h-px bg-line-soft" />;
            const body = (
              <>
                <span aria-hidden className="mt-0.5 grid w-4 shrink-0 place-items-center text-ink-2">
                  {item.kind === 'action' && item.busy ? <Spinner size={13} /> : item.icon}
                </span>
                <span className="min-w-0">
                  <span className="block font-semibold text-ink">{item.label}</span>
                  {item.hint && <span className="block text-xs text-ink-3">{item.hint}</span>}
                </span>
              </>
            );
            if (item.kind === 'link') {
              return (
                <a
                  key={item.key}
                  role="menuitem"
                  tabIndex={-1}
                  href={item.href}
                  {...(item.external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
                  onClick={() => close(false)}
                  className={row}
                >
                  {body}
                </a>
              );
            }
            const off = item.disabled || item.busy;
            return (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                tabIndex={-1}
                aria-disabled={off || undefined}
                onClick={e => {
                  if (off) return;
                  close();
                  item.onSelect(e);
                }}
                className={row}
              >
                {body}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
