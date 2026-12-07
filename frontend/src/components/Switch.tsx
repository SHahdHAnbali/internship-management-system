/** Space kept around a revealed switch: its focus ring (2px outline, 2px offset). */
const FOCUS_RING = 4;

/**
 * Keyboard focus on a switch inside a horizontally scrolling table card (`.ims-table-card`, e.g. the active flag of the
 * evaluation criteria on a phone): browsers leave a partly visible control where it is, so the card alone is scrolled
 * just enough to show the whole switch and its focus ring (WCAG 2.2 "focus not obscured"). Nothing happens for pointer
 * focus (`:focus-visible` does not match), outside a table card, or when the switch is already fully visible; the page
 * itself never scrolls. Scrolling by a difference works the same in RTL and LTR.
 */
function revealInTableCard(control: HTMLElement) {
  const card = control.closest<HTMLElement>('.ims-table-card');
  if (!card) return;
  try {
    if (!control.matches(':focus-visible')) return;
  } catch {
    return; // an environment without `:focus-visible`
  }
  const start = card.getBoundingClientRect().left + card.clientLeft;
  const end = start + card.clientWidth;
  const box = control.getBoundingClientRect();
  if (box.left < start + FOCUS_RING) card.scrollLeft -= start + FOCUS_RING - box.left;
  else if (box.right > end - FOCUS_RING) card.scrollLeft += box.right - (end - FOCUS_RING);
}

/** On/off switch (`role="switch"`), RTL-aware. */
export function Switch({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      onFocus={(event) => revealInTableCard(event.currentTarget)}
      className={`relative inline-flex h-7 w-12 flex-none items-center rounded-full border-2 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand ${
        checked ? 'border-primary bg-primary' : 'border-muted bg-surface-subtle'
      }`}
    >
      <span
        aria-hidden="true"
        className={`absolute top-1/2 size-5 -translate-y-1/2 rounded-full transition-[inset-inline-start] ${
          checked ? 'start-[calc(100%-1.375rem)] bg-white' : 'start-0.5 bg-muted'
        }`}
      />
    </button>
  );
}
