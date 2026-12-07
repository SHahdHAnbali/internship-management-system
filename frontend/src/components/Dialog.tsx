import { useEffect, useId, useRef, type ReactNode } from 'react';

/**
 * Modal dialog on the native <dialog> element (focus trap, Esc to close, top layer). Content is rendered only while open.
 * On close (or when it is removed) the focus returns to what opened it, if that is still on the page and the focus would
 * otherwise be lost.
 */
export function Dialog({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || !open) return;
    // What had the focus when the dialog opened (usually the button that opened it), to give the focus back on close.
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }
    return () => {
      if (dialog.open) {
        if (typeof dialog.close === 'function') dialog.close();
        else dialog.removeAttribute('open');
      }
      // Only when the focus would otherwise be lost (left in the closed dialog or on the page itself), and only to a
      // trigger that is still on the page: a row that was filtered out or moved is skipped, focus already moved
      // elsewhere (another dialog, the navigation) is kept, and a page that moves the focus afterwards still wins.
      const active = document.activeElement;
      const lost = !active || active === document.body || dialog.contains(active);
      if (
        lost &&
        trigger &&
        trigger !== document.body &&
        trigger.isConnected &&
        !dialog.contains(trigger)
      ) {
        trigger.focus();
      }
    };
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="m-auto w-[min(480px,95vw)] rounded-card border-0 bg-surface p-0 text-body shadow-raised backdrop:bg-overlay"
    >
      {open && (
        <div className="p-6">
          <h2 id={titleId} className="text-h2 font-bold text-heading">
            {title}
          </h2>
          <div className="mt-5">{children}</div>
        </div>
      )}
    </dialog>
  );
}
