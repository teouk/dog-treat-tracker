'use client';
import Image from 'next/image';
import Link from 'next/link';
import { signOut } from 'next-auth/react';
import Nav from '@/components/Nav';
import ThemeToggle from '@/components/ThemeToggle';
import { IconSignOut } from '@/components/Icons';

/**
 * The official Glorious Treats & Chews logo (public/glorious-logo.svg, 385×167).
 * Its white outline keeps it legible on both the dark and light themes.
 * Pass a height class to size it responsively; width follows the aspect ratio.
 */
export function Logo({ height = 36, className = '' }: { height?: number; className?: string }) {
  return (
    <Image
      src="/glorious-logo.svg"
      alt="Glorious Treats & Chews"
      width={Math.round((height * 385) / 167)}
      height={height}
      priority
      unoptimized
      className={`block w-auto max-w-none select-none ${className}`}
      draggable={false}
    />
  );
}

/**
 * Shared app bar. Page-specific controls (the settings button on Inventory)
 * go in `actions`; theme and sign-out are always last.
 */
export default function AppHeader({ actions }: { actions?: React.ReactNode }) {
  return (
    <header className="border-b border-line bg-canvas">
      <div className="mx-auto flex h-14 max-w-[1320px] items-stretch gap-2 px-3 sm:gap-6 sm:px-6">
        <Link href="/" className="flex shrink-0 items-center rounded-md" aria-label="Glorious Treats & Chews, Inventory">
          <Logo height={38} className="h-[30px] sm:h-[38px]" />
        </Link>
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
