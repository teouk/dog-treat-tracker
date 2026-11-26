'use client';
import { IconAlert, IconCheck, IconX, Spinner } from '@/components/Icons';

export type NoticeTone = 'working' | 'done' | 'error';
export type Notice = { text: string; tone: NoticeTone };

const TONE: Record<NoticeTone, { bar: string; icon: React.ReactNode }> = {
  working: { bar: 'bg-kraft', icon: <Spinner size={15} className="text-kraft" /> },
  done: { bar: 'bg-ok', icon: <IconCheck size={16} className="text-ok" /> },
  error: { bar: 'bg-out', icon: <IconAlert size={16} className="text-out" /> },
};

/**
 * Sync progress and results. Pinned to the corner rather than the header so
 * it is visible wherever the table is scrolled, and announced politely to
 * screen readers (assertively for errors).
 */
export default function Toast({ notice, onDismiss }: { notice: Notice | null; onDismiss: () => void }) {
  return (
    <div
      aria-live={notice?.tone === 'error' ? 'assertive' : 'polite'}
      className="pointer-events-none fixed inset-x-4 bottom-4 z-40 flex justify-end sm:inset-x-6 sm:bottom-6"
    >
      {notice && (
        <div
          key={notice.text}
          role={notice.tone === 'error' ? 'alert' : 'status'}
          className="toast-in pointer-events-auto relative flex w-full max-w-md items-start gap-3 overflow-hidden rounded-lg border border-line bg-raised py-3 pl-4 pr-2 shadow-lift"
        >
          <span aria-hidden className={`absolute inset-y-0 left-0 w-1 ${TONE[notice.tone].bar}`} />
          <span className="mt-0.5 shrink-0">{TONE[notice.tone].icon}</span>
          <p className="min-w-0 flex-1 text-sm leading-snug text-ink">{notice.text}</p>
          <button
            onClick={onDismiss}
            className="grid h-7 w-7 shrink-0 place-items-center rounded text-ink-3 hover:bg-surface hover:text-ink"
            aria-label="Dismiss"
          >
            <IconX size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
