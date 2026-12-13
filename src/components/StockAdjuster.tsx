'use client';
import { useEffect, useRef, useState } from 'react';
import { IconCheck, IconMinus, IconPlus, Spinner } from '@/components/Icons';
import { DEPO_MAX, formatDelta, parseDepoEntry, sanitizeDepoInput } from '@/lib/depo-entry';
import { count } from '@/lib/format';

export type DepoSave = { sku: string; before: number; after: number };

type Props = {
  sku: string;
  value: number;
  onChange: (sku: string, next: number) => void;
  /** After every stored change, with the figure it replaced — drives Undo. */
  onSaved?: (save: DepoSave) => void;
  /** Full-width control with large touch targets, for the mobile card layout. */
  block?: boolean;
  /** Oversized but not full width, for Count mode's table. */
  large?: boolean;
  /**
   * The figure has been checked: Enter on it without a change, or a save.
   * Count mode marks the SKU verified on this.
   */
  onConfirm?: (sku: string) => void;
  /** Read out with the input, e.g. "Bully sticks 15 cm". */
  label?: string;
};

const clamp = (n: number) => Math.min(DEPO_MAX, Math.max(0, n));

/**
 * The DEPO stock editor: the one figure in the table a person changes.
 *
 * Type the count on the shelf ("120"), or what changed ("+50" for a delivery
 * put away, "-12" for stock pulled), or nudge it with − / + (Arrow keys do the
 * same; Shift steps by ten). The slot beside the input always shows what was
 * not typed — the change for a count, the resulting count for a change — so
 * the arithmetic is checked before it is saved.
 *
 * Nothing is written until Enter or the save button, and Enter then moves to
 * the next DEPO cell so a stock count runs down the column like a
 * spreadsheet. Escape, or leaving the cell, puts the stored figure back: a
 * half-typed number left behind by a stray click must never be written.
 *
 * A count is an absolute set — "the shelf has 50" is a statement about the
 * shelf — so two people counting the same SKU at once is last-writer-wins. A
 * change is applied by the database to whatever it holds at that moment.
 */
export default function StockAdjuster({ sku, value, onChange, onSaved, onConfirm, block = false, large = false, label }: Props) {
  const big = block || large;
  const [draft, setDraft] = useState(String(value));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  // Refs, not state, because the blur that follows Enter runs before React
  // has re-rendered with busy=true.
  const busyRef = useRef(false);
  const dirtyRef = useRef(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Follow the server value unless the user is mid-edit, so a sync, an Undo
  // or another row's update does not overwrite what is being typed.
  useEffect(() => {
    if (!dirtyRef.current) setDraft(String(value));
  }, [value]);

  useEffect(() => () => { if (savedTimer.current) clearTimeout(savedTimer.current); }, []);

  const entry = parseDepoEntry(draft, value);
  const valid = entry.kind === 'absolute' || entry.kind === 'relative';
  const target = valid ? entry.target : value;
  const relative = entry.kind === 'relative';
  const edited = draft.trim() !== '' && draft.trim() !== String(value);
  const changes = valid && target !== value;
  const canSubmit = changes && !busy;
  const delta = target - value;

  function setDraftValue(next: string) {
    dirtyRef.current = next.trim() !== String(value);
    setDraft(next);
    setError('');
    setSaved(false);
  }

  function step(by: number) {
    if (entry.kind === 'relative') {
      // Keep the entry a change: "+50" then ↑ is "+51", not "974".
      const nextDelta = clamp(value + entry.delta + by) - value;
      setDraftValue(nextDelta === 0 ? String(value) : formatDelta(nextDelta));
      return;
    }
    setDraftValue(String(clamp((valid ? target : value) + by)));
  }

  function revert() {
    dirtyRef.current = false;
    setDraft(String(value));
    setError('');
  }

  function flashSaved() {
    setSaved(true);
    if (savedTimer.current) clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => setSaved(false), 1800);
    shellRef.current?.animate(
      [
        { boxShadow: '0 0 0 3px color-mix(in oklab, var(--ok) 55%, transparent)', backgroundColor: 'color-mix(in oklab, var(--ok) 22%, var(--raised))' },
        { boxShadow: '0 0 0 0 transparent', backgroundColor: 'var(--raised)' },
      ],
      { duration: 1100, easing: 'ease-out' },
    );
  }

  async function commit() {
    if (!canSubmit) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/inventory/${encodeURIComponent(sku)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        // A change is applied in SQL to the stored figure; a count is set verbatim.
        body: JSON.stringify(entry.kind === 'relative' ? { adjust: entry.delta } : { shop_stock: target }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Update failed');
      const after = Number(data.shop_stock);
      const applied = Number(data.applied) || 0;
      dirtyRef.current = false;
      onChange(sku, after);
      setDraft(String(after));
      flashSaved();
      if (applied !== 0) onSaved?.({ sku, before: after - applied, after });
      onConfirm?.(sku);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Update failed');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  /** Move focus to the DEPO cell above or below, like Enter in a spreadsheet. */
  function moveFocus(direction: 1 | -1) {
    const cells = Array.from(document.querySelectorAll<HTMLInputElement>('input[data-depo-input]'))
      .filter(el => el.offsetParent !== null);
    const at = cells.indexOf(inputRef.current as HTMLInputElement);
    const next = cells[at + direction];
    if (next) { next.focus(); next.select(); }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (busyRef.current) {
      // Hold the cell still until the save lands; Tab and ⌘Z still pass.
      if (['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(e.key)) e.preventDefault();
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      step((e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (canSubmit) {
        void commit();
        moveFocus(e.shiftKey ? -1 : 1);
      } else if (!edited || valid) {
        // Nothing to save ("+0", "-5" on an empty shelf): tidy up and move on.
        // An entry that cannot be read keeps focus so it can be corrected.
        // Either way the figure stands as it is, which is what a count confirms.
        if (edited) revert();
        onConfirm?.(sku);
        moveFocus(e.shiftKey ? -1 : 1);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      revert();
      inputRef.current?.blur();
    }
  }

  const tone = error
    ? 'border-out'
    : edited
      ? valid ? 'border-kraft' : 'border-out'
      : 'border-[color-mix(in_oklab,var(--kraft)_38%,var(--line))] hover:border-kraft';

  const stepBtn =
    'grid shrink-0 place-items-center text-ink-2 transition-colors hover:bg-[color-mix(in_oklab,var(--kraft)_14%,transparent)] hover:text-ink disabled:opacity-40 ' +
    (block ? 'h-11 w-12' : large ? 'h-11 w-11' : 'h-[30px] w-7');

  const describedBy = `depo-${sku}-state`;
  const name = label || sku;
  const description = error
    || (saved ? 'Saved'
      : changes ? (relative ? `Will set to ${target}, was ${value}` : `Unsaved, was ${value}`)
        : edited && valid ? 'No change' : '');

  return (
    <div className={block ? 'w-full' : 'inline-flex flex-col items-end'}>
      <div className={`flex items-center gap-1.5 ${block ? 'w-full' : ''}`}>
        <div
          ref={shellRef}
          onBlur={e => {
            // Leaving the whole control (not moving between its parts) abandons the edit.
            if (shellRef.current?.contains(e.relatedTarget as Node)) return;
            if (!busyRef.current && dirtyRef.current) revert();
          }}
          className={`flex items-stretch overflow-hidden rounded-md border bg-raised transition-colors focus-within:border-kraft focus-within:shadow-[0_0_0_1px_var(--kraft)] ${tone} ${block ? 'flex-1' : ''}`}
        >
          <button
            type="button"
            tabIndex={-1}
            onMouseDown={e => e.preventDefault()}
            onClick={() => { step(-1); inputRef.current?.focus(); }}
            disabled={busy || target <= 0}
            className={stepBtn}
            aria-label={`Decrease DEPO stock for ${name}`}
          >
            <IconMinus size={big ? 18 : 14} />
          </button>
          <input
            ref={inputRef}
            data-depo-input=""
            // Read by the page's ⌘Z handler: an untouched cell has no typing to undo.
            data-depo-edited={edited ? 'true' : undefined}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            // Read-only rather than disabled while saving, so focus stays put
            // when there is no next cell to move to.
            readOnly={busy}
            aria-busy={busy || undefined}
            value={draft}
            aria-label={`DEPO stock for ${name}`}
            aria-describedby={describedBy}
            aria-invalid={edited && !valid ? true : undefined}
            onFocus={e => e.currentTarget.select()}
            onChange={e => setDraftValue(sanitizeDepoInput(e.target.value))}
            onKeyDown={onKeyDown}
            className={`min-w-0 bg-transparent text-center font-semibold text-ink outline-none read-only:opacity-60 ${
              block ? 'h-11 flex-1 text-lg' : large ? 'h-11 w-20 text-xl' : 'h-[30px] w-12 text-sm'
            }`}
          />
          <button
            type="button"
            tabIndex={-1}
            onMouseDown={e => e.preventDefault()}
            onClick={() => { step(1); inputRef.current?.focus(); }}
            disabled={busy}
            className={stepBtn}
            aria-label={`Increase DEPO stock for ${name}`}
          >
            <IconPlus size={big ? 18 : 14} />
          </button>
        </div>

        {/*
          Fixed-width status slot so the column never shifts. While editing it
          is the save button and shows what was not typed: "+50" previews the
          resulting count, "120" previews the change. Then a spinner, then a tick.
        */}
        <div className={`flex shrink-0 items-center ${big ? 'w-[92px]' : 'w-[64px]'}`}>
          {busy ? (
            <span className="flex w-full items-center justify-center text-kraft"><Spinner /></span>
          ) : changes ? (
            <button
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={commit}
              className={`flex w-full items-center justify-center gap-1 whitespace-nowrap rounded-md bg-kraft px-1 font-semibold text-kraft-ink transition-colors hover:bg-kraft-strong ${
                big ? 'h-11 text-sm' : 'h-[30px] text-xs'
              }`}
              aria-label={`Save DEPO stock ${target} for ${name}, was ${value}`}
              title={relative ? `Save: ${count(value)} ${delta > 0 ? '+' : '−'} ${count(Math.abs(delta))} = ${count(target)} (Enter)` : 'Save (Enter)'}
            >
              {relative ? (
                <>
                  <span aria-hidden className="opacity-70">→</span>
                  {count(target)}
                </>
              ) : (
                <>
                  <IconCheck size={big ? 16 : 13} />
                  {delta > 0 ? `+${count(delta)}` : `−${count(Math.abs(delta))}`}
                </>
              )}
            </button>
          ) : saved ? (
            <span className="flex w-full items-center justify-center gap-1 text-xs font-semibold text-ok">
              <IconCheck size={14} /> Saved
            </span>
          ) : null}
        </div>
      </div>

      <p id={describedBy} role={error ? 'alert' : undefined} className={error ? 'mt-1 text-xs font-medium text-out' : 'sr-only'}>
        {description}
      </p>
    </div>
  );
}
