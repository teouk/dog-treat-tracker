'use client';
import { useEffect, useId, useRef } from 'react';
import { IconX } from '@/components/Icons';

type Props = {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** Max width of the panel. */
  width?: 'md' | 'lg' | 'xl';
  /** Stop Escape and backdrop clicks from closing, e.g. while saving. */
  locked?: boolean;
};

const WIDTHS = { md: 'max-w-lg', lg: 'max-w-2xl', xl: 'max-w-3xl' };

/**
 * Modal shell built on the native <dialog> element, which supplies focus
 * containment, Escape handling and the top layer without a library.
 */
export default function Dialog({
  open, onClose, title, description, children, footer, width = 'lg', locked = false,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  // Several dialogs are mounted at once, so each needs a title of its own to be named by.
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={e => { e.preventDefault(); if (!locked) onClose(); }}
      onClick={e => { if (e.target === e.currentTarget && !locked) onClose(); }}
      className={`m-auto w-[calc(100%-2rem)] ${WIDTHS[width]} max-h-[calc(100dvh-2rem)] overflow-hidden rounded-xl border border-line bg-surface p-0 shadow-lift`}
    >
      <div className="flex max-h-[calc(100dvh-2rem)] flex-col">
        <div className="flex items-start justify-between gap-4 border-b border-line-soft px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="type-wide text-lg font-semibold text-ink">{title}</h2>
            {description && <p className="mt-1 text-sm text-ink-2">{description}</p>}
          </div>
          <button
            onClick={onClose}
            disabled={locked}
            className="-mr-1.5 grid h-8 w-8 shrink-0 place-items-center rounded-md text-ink-2 transition-colors hover:bg-raised hover:text-ink disabled:opacity-40"
            aria-label="Close"
          >
            <IconX size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        {footer && <div className="border-t border-line-soft bg-raised/60 px-5 py-3.5">{footer}</div>}
      </div>
    </dialog>
  );
}
