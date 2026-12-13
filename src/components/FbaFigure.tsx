'use client';
import { useEffect, useId, useRef, useState } from 'react';
import { count } from '@/lib/format';

export type FbaBreakdown = {
  total: number;
  fulfillable: number;
  inbound: number;
  reserved: number;
  unfulfillable: number;
};

const ZERO = 'text-ink-3 opacity-50';

/**
 * The FBA figure, with what Amazon holds broken down on hover or focus.
 *
 * Amazon's total already counts units on their way in, so the inbound badge
 * says how much of the figure is still travelling rather than adding to it.
 * The card is positioned against the viewport: the table clips its overflow
 * to keep the sticky header working, which would cut off a card placed inside.
 */
export default function FbaFigure({ b, children }: { b: FbaBreakdown; children: React.ReactNode }) {
  const id = useId();
  const ref = useRef<HTMLSpanElement>(null);
  const [at, setAt] = useState<{ right: number; top?: number; bottom?: number } | null>(null);
  const detailed = b.fulfillable + b.inbound + b.reserved + b.unfulfillable > 0;

  function show() {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const right = Math.max(8, window.innerWidth - r.right - 8);
    setAt(window.innerHeight - r.bottom > 170
      ? { right, top: r.bottom + 6 }
      : { right, bottom: window.innerHeight - r.top + 6 });
  }

  // A fixed card would drift from its cell on scroll; close it instead.
  useEffect(() => {
    if (!at) return;
    const hide = () => setAt(null);
    window.addEventListener('scroll', hide, { passive: true, capture: true });
    return () => window.removeEventListener('scroll', hide, { capture: true });
  }, [at]);

  if (!detailed) return <>{children}</>;

  const rows: Array<[string, number, string?]> = [
    ['Fulfillable', b.fulfillable, 'Ready to sell'],
    ['Inbound', b.inbound, 'On its way to Amazon'],
    ['Reserved', b.reserved, 'Being picked or moved'],
    ['Unfulfillable', b.unfulfillable, 'Damaged or expired'],
  ];

  return (
    <span
      ref={ref}
      tabIndex={0}
      aria-describedby={id}
      onPointerEnter={show}
      onPointerLeave={() => setAt(null)}
      onFocus={show}
      onBlur={() => setAt(null)}
      className="inline-flex cursor-default items-center justify-end gap-1.5 rounded outline-none focus-visible:shadow-[0_0_0_1px_var(--kraft)]"
    >
      {b.inbound > 0 && (
        <span className="whitespace-nowrap rounded bg-[color-mix(in_oklab,var(--transfer)_13%,transparent)] px-1 text-[10.5px] font-semibold leading-4 text-[color-mix(in_oklab,var(--transfer)_80%,var(--ink-2))]">
          {count(b.inbound)} in
        </span>
      )}
      {children}
      <span
        id={id}
        role="tooltip"
        hidden={!at}
        style={at ? { right: at.right, top: at.top, bottom: at.bottom } : undefined}
        className="pointer-events-none fixed z-50 w-60 rounded-lg border border-line bg-raised p-3 text-left text-xs text-ink-2 shadow-lift"
      >
        <span className="mb-1.5 block text-sm font-semibold text-ink">At Amazon</span>
        {rows.map(([label, n, hint]) => (
          <span key={label} className="flex items-baseline justify-between gap-3 py-0.5">
            <span>
              <span className="font-medium text-ink">{label}</span>
              <span className="ml-1.5 text-ink-3">{hint}</span>
            </span>
            <span className={`font-semibold ${n === 0 ? ZERO : label === 'Inbound' ? 'text-transfer' : 'text-ink'}`}>{count(n)}</span>
          </span>
        ))}
        <span className="mt-1.5 flex justify-between gap-3 border-t border-line-soft pt-1.5">
          <span>FBA total, inbound included</span>
          <span className="font-semibold text-ink">{count(b.total)}</span>
        </span>
      </span>
    </span>
  );
}

/** Add up the breakdown of several SKUs, for a product family's row. */
export function sumBreakdown(items: Array<{
  fba_quantity: number; fba_fulfillable: number; fba_inbound: number; fba_reserved: number; fba_unfulfillable: number;
}>): FbaBreakdown {
  const b: FbaBreakdown = { total: 0, fulfillable: 0, inbound: 0, reserved: 0, unfulfillable: 0 };
  for (const i of items) {
    b.total += i.fba_quantity || 0;
    b.fulfillable += i.fba_fulfillable || 0;
    b.inbound += i.fba_inbound || 0;
    b.reserved += i.fba_reserved || 0;
    b.unfulfillable += i.fba_unfulfillable || 0;
  }
  return b;
}
