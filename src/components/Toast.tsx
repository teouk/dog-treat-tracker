'use client';
import { IconAlert, IconCheck, IconUndo, IconX, Spinner } from '@/components/Icons';

export type NoticeTone = 'working' | 'done' | 'error';
export type Notice = {
  text: string;
  tone: NoticeTone;
  /** Muted second part of the line, e.g. "Syncing to Sheet". */
  detail?: string;
  /** One button beside the text, e.g. Undo; `shortcut` is shown with it. */
  action?: { label: string; onClick: () => void; shortcut?: string };
};

export type ToastSlot = { key: string; notice: Notice | null; onDismiss: () => void };

const TONE: Record<NoticeTone, { bar: string; icon: React.ReactNode }> = {
  working: { bar: 'bg-kraft', icon: <Spinner size={15} className="text-kraft" /> },
  done: { bar: 'bg-ok', icon: <IconCheck size={16} className="text-ok" /> },
  error: { bar: 'bg-out', icon: <IconAlert size={16} className="text-out" /> },
};

/**
 * Sync progress, results and DEPO saves, pinned to the corner so they are
 * visible wherever the table is scrolled. Each slot holds one message: a
 * running sync and the Undo for a DEPO edit stack rather than replace each
 * other. Errors are announced assertively, everything else politely.
 */
export default function Toast({ slots }: { slots: ToastSlot[] }) {
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-4 bottom-4 z-40 flex flex-col items-end gap-2 sm:inset-x-6 sm:bottom-6"
    >
      {slots.map(({ key, notice, onDismiss }) => notice && (
        <div
          key={`${key}:${notice.text}`}
          role={notice.tone === 'error' ? 'alert' : 'status'}
          className="toast-in pointer-events-auto relative flex w-full max-w-md items-center gap-3 overflow-hidden rounded-lg border border-line bg-raised py-2.5 pl-4 pr-2 shadow-lift"
        >
          <span aria-hidden className={`absolute inset-y-0 left-0 w-1 ${TONE[notice.tone].bar}`} />
          <span className="shrink-0">{TONE[notice.tone].icon}</span>
          <p className="min-w-0 flex-1 text-sm leading-snug text-ink">
            {notice.text}
            {notice.detail && <span className="text-ink-3"> · {notice.detail}</span>}
          </p>
          {notice.action && (
            <button
              onClick={notice.action.onClick}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-line px-2.5 py-1 text-[13px] font-semibold text-ink transition-colors hover:border-kraft hover:text-kraft"
            >
              <IconUndo size={14} />
              {notice.action.label}
              {notice.action.shortcut && (
                <kbd className="hidden rounded border border-line px-1 text-[10.5px] font-medium text-ink-3 sm:inline">
                  {notice.action.shortcut}
                </kbd>
              )}
            </button>
          )}
          <button
            onClick={onDismiss}
            className="grid h-7 w-7 shrink-0 place-items-center rounded text-ink-3 hover:bg-surface hover:text-ink"
            aria-label="Dismiss"
          >
            <IconX size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
