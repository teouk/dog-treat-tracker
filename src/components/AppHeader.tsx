'use client';
import { signOut } from 'next-auth/react';
import Nav from '@/components/Nav';
import ThemeToggle from '@/components/ThemeToggle';
import { IconSignOut } from '@/components/Icons';

/** A kraft shelf tag — the same label that marks DEPO stock in the table. */
export function TagMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <path
        d="M3 6.5A2.5 2.5 0 0 1 5.5 4h9.2a2.5 2.5 0 0 1 1.8.8l4.3 4.7a2.5 2.5 0 0 1 0 3.4l-4.3 4.7a2.5 2.5 0 0 1-1.8.8H5.5A2.5 2.5 0 0 1 3 16.5v-10Z"
        fill="var(--kraft)"
      />
      <circle cx="16.2" cy="11.2" r="1.6" fill="var(--canvas)" />
      <path d="M6.5 9h5.5M6.5 12.5h4" stroke="var(--kraft-ink)" strokeWidth="1.6" strokeLinecap="round" opacity="0.7" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <TagMark />
      <span className="type-wide hidden truncate text-[15px] font-semibold tracking-tight text-ink sm:inline">
        Glorious Treats &amp; Chews
      </span>
    </span>
  );
}

/**
 * Shared app bar. Page-specific controls (the settings button on Inventory)
 * go in `actions`; theme and sign-out are always last.
 */
export default function AppHeader({ actions }: { actions?: React.ReactNode }) {
  return (
    <header className="border-b border-line bg-canvas">
      <div className="mx-auto flex h-14 max-w-[1320px] items-stretch gap-3 px-4 sm:gap-6 sm:px-6">
        <div className="flex items-center"><Wordmark /></div>
        <Nav />
        <div className="ml-auto flex items-center gap-1">
          {actions}
          <ThemeToggle />
          <button
            onClick={() => signOut()}
            className="grid h-9 w-9 place-items-center rounded-md text-ink-2 transition-colors hover:bg-raised hover:text-ink"
            title="Sign out"
            aria-label="Sign out"
          >
            <IconSignOut size={18} />
          </button>
        </div>
      </div>
    </header>
  );
}

/** Full-screen loading state shared by both pages while the session resolves. */
export function PageSpinner() {
  return (
    <div className="grid min-h-screen place-items-center bg-canvas">
      <span className="h-6 w-6 rounded-full border-2 border-line border-t-kraft spin" />
    </div>
  );
}
