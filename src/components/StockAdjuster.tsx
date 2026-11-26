'use client';
import { useEffect, useRef, useState } from 'react';
import { IconCheck, IconMinus, IconPlus, Spinner } from '@/components/Icons';

type Props = {
  sku: string;
  value: number;
  onChange: (sku: string, next: number) => void;
  /** Full-width control with large touch targets, for the mobile card layout. */
  block?: boolean;
  /** Read out with the input, e.g. "Bully sticks 15 cm". */
  label?: string;
};

const MAX = 1_000_000;

/**
 * The DEPO stock editor: the one figure in the table a person changes.
 *
 * Type the count on the shelf, or nudge it with − / + (Arrow keys do the
 * same; Shift steps by ten). Nothing is written until Enter or the save
 * button, and Enter then moves to the next DEPO cell so a stock count runs
 * down the column like a spreadsheet. Escape, or leaving the cell, puts the
 * stored figure back: a half-typed number left behind by a stray click must
 * never be written as stock.
 *
 * The write is an absolute set — "the shelf has 50" is a statement about the
 * shelf, not about someone else's edit — so two people counting the same SKU
 * at once is last-writer-wins.
 */
export default function StockAdjuster({ sku, value, onChange, block = false, label }: Props) {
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

  // Follow the server value unless the user is mid-edit, so a sync or another
  // row's update does not overwrite what is being typed.
  useEffect(() => {
    if (!dirtyRef.current) setDraft(String(value));
  }, [value]);

  useEffect(() => () => { if (savedTimer.current) clearTimeout(savedTimer.current); }, []);

  const trimmed = draft.trim();
  const parsed = /^\d+$/.test(trimmed) ? parseInt(trimmed, 10) : NaN;
  const valid = Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX;
  const dirty = trimmed !== '' && String(value) !== trimmed;
  const delta = valid ? parsed - value : 0;
  const canSubmit = valid && dirty && !busy;

  function setDraftValue(next: string) {
    dirtyRef.current = true;
    setDraft(next);
    setError('');
    setSaved(false);
  }

  function step(by: number) {
    const base = valid ? parsed : value;
    setDraftValue(String(Math.min(MAX, Math.max(0, base + by))));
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
        // Absolute set — the API applies this value verbatim.
        body: JSON.stringify({ shop_stock: parsed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Update failed');
      dirtyRef.current = false;
      onChange(sku, data.shop_stock);
      setDraft(String(data.shop_stock));
      flashSaved();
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
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      step((e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const willSave = canSubmit;
      if (willSave) void commit();
      // Only advance when there was nothing to save or the save is valid;
      // an invalid entry keeps focus so it can be corrected.
      if (willSave || !dirty) moveFocus(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      revert();
      inputRef.current?.blur();
    }
  }

  const tone = error
    ? 'border-out'
    : dirty
      ? valid ? 'border-kraft' : 'border-out'
      : 'border-[color-mix(in_oklab,var(--kraft)_38%,var(--line))] hover:border-kraft';

  const stepBtn =
    'grid shrink-0 place-items-center text-ink-2 transition-colors hover:bg-[color-mix(in_oklab,var(--kraft)_14%,transparent)] hover:text-ink disabled:opacity-40 ' +
    (block ? 'h-11 w-12' : 'h-[30px] w-7');

  const describedBy = `depo-${sku}-state`;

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
            disabled={busy || (valid ? parsed : value) <= 0}
            className={stepBtn}
            aria-label={`Decrease DEPO stock for ${label || sku}`}
          >
            <IconMinus size={block ? 18 : 14} />
          </button>
          <input
            ref={inputRef}
            data-depo-input=""
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="off"
            disabled={busy}
            value={draft}
            aria-label={`DEPO stock for ${label || sku}`}
            aria-describedby={describedBy}
            aria-invalid={dirty && !valid ? true : undefined}
            onFocus={e => e.currentTarget.select()}
            onChange={e => setDraftValue(e.target.value.replace(/[^\d]/g, ''))}
            onKeyDown={onKeyDown}
            className={`min-w-0 bg-transparent text-center font-semibold text-ink outline-none disabled:opacity-60 ${
              block ? 'h-11 flex-1 text-lg' : 'h-[30px] w-12 text-sm'
            }`}
          />
          <button
            type="button"
            tabIndex={-1}
            onMouseDown={e => e.preventDefault()}
            onClick={() => { step(1); inputRef.current?.focus(); }}
            disabled={busy}
            className={stepBtn}
            aria-label={`Increase DEPO stock for ${label || sku}`}
          >
            <IconPlus size={block ? 18 : 14} />
          </button>
        </div>

        {/*
          Fixed-width status slot so the column never shifts: save button
          while editing, spinner while saving, a tick once stored.
        */}
        <div className={`flex shrink-0 items-center ${block ? 'w-[92px]' : 'w-[52px]'}`}>
          {busy ? (
            <span className="flex w-full items-center justify-center text-kraft"><Spinner /></span>
          ) : dirty && valid ? (
            <button
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={commit}
              className={`flex w-full items-center justify-center gap-1 rounded-md bg-kraft font-semibold text-kraft-ink transition-colors hover:bg-kraft-strong ${
                block ? 'h-11 text-sm' : 'h-[30px] text-xs'
              }`}
              aria-label={`Save DEPO stock ${parsed} for ${label || sku}, was ${value}`}
              title="Save (Enter)"
            >
              <IconCheck size={block ? 16 : 13} />
              {delta > 0 ? `+${delta}` : delta}
            </button>
          ) : saved ? (
            <span className="flex w-full items-center justify-center gap-1 text-xs font-semibold text-ok">
              <IconCheck size={14} /> Saved
            </span>
          ) : null}
        </div>
      </div>

      <p id={describedBy} role={error ? 'alert' : undefined} className={error ? 'mt-1 text-xs font-medium text-out' : 'sr-only'}>
        {error || (saved ? 'Saved' : dirty ? `Unsaved, was ${value}` : '')}
      </p>
    </div>
  );
}
