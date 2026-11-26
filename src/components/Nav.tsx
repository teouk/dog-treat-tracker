'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const items = [
  { href: '/', label: 'Inventory' },
  { href: '/history', label: 'History' },
];

/**
 * Page tabs. The active tab is marked by a kraft rule along the bottom edge
 * of the app bar, so it reads as a place rather than as a button.
 */
export default function Nav() {
  const pathname = usePathname();
  return (
    <nav aria-label="Pages" className="flex h-full items-stretch gap-1">
      {items.map(item => {
        const active = item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? 'page' : undefined}
            className={`relative flex items-center px-3 text-sm font-semibold transition-colors ${
              active ? 'text-ink' : 'text-ink-2 hover:text-ink'
            }`}
          >
            {item.label}
            <span
              aria-hidden
              className={`absolute inset-x-3 -bottom-px h-0.5 rounded-full ${active ? 'bg-kraft' : 'bg-transparent'}`}
            />
          </Link>
        );
      })}
    </nav>
  );
}
