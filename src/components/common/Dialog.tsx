import { useContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Toast } from './Toast';
import { ToastContext } from './ToastContext';

interface DialogProps {
  label: string;
  modal?: boolean;
  onClose?: () => void;
  children: ReactNode;
}

const TABBABLE_SELECTOR =
  'button, a[href], input, select, textarea, [contenteditable="true"], [tabindex]';

function isTabbableControl(el: HTMLElement): boolean {
  if (el.tabIndex < 0) return false;
  if (el.matches(':disabled')) return false;
  if (el.closest('[inert], [aria-hidden="true"]')) return false;
  if (el.getClientRects().length === 0) return false;
  const visibility = window.getComputedStyle(el).visibility;
  if (visibility === 'hidden' || visibility === 'collapse') return false;
  return true;
}

function getTabbableControls(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(isTabbableControl);
}

function strictlyPrecedes(before: Node, after: Node): boolean {
  if (before === after || after.contains(before)) return false;
  return (before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

/** Native modality makes the rest of the app inert and restores the opener's focus. */
export function Dialog({ label, onClose, children, modal = true }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const composingRef = useRef(false);
  const toast = useContext(ToastContext);

  useLayoutEffect(() => {
    if (!modal) return;
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog?.showModal();
    if (dialog) {
      let focused = false;
      const explicitTarget = dialog.querySelector<HTMLElement>('[data-autofocus]');
      if (
        explicitTarget &&
        !explicitTarget.matches(':disabled') &&
        !explicitTarget.closest('[inert], [aria-hidden="true"]')
      ) {
        explicitTarget.focus();
        focused = document.activeElement === explicitTarget;
      }
      if (!focused) {
        const firstTabbable = getTabbableControls(dialog)[0];
        if (firstTabbable) firstTabbable.focus();
        else dialog.focus();
      }
    }
    return () => {
      dialog?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [modal]);

  if (!modal) return children;

  if (typeof document === 'undefined') return null;

  return createPortal(
    <dialog
      ref={ref}
      tabIndex={-1}
      aria-label={label}
      className="app-dialog"
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (composingRef.current) return;
        onClose?.();
      }}
      onKeyDown={(event) => {
        // Ignore React synthetic events bubbled from portaled child dialogs.
        if (event.target instanceof Node && !event.currentTarget.contains(event.target)) {
          return;
        }
        // The top dialog owns Escape; app-level listeners must not dismiss other layers.
        if (event.key === 'Escape') {
          event.stopPropagation();
          if (event.nativeEvent.isComposing || composingRef.current) {
            event.preventDefault();
          }
          return;
        }
        if (event.nativeEvent.isComposing || composingRef.current) return;
        if (event.key !== 'Tab') return;
        event.stopPropagation();
        const dialog = event.currentTarget;
        const controls = getTabbableControls(dialog);
        if (controls.length === 0) {
          event.preventDefault();
          dialog.focus();
          return;
        }
        const first = controls[0];
        const last = controls[controls.length - 1];
        const active = document.activeElement;
        if (!(active instanceof HTMLElement) || !dialog.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
          return;
        }
        if (active === dialog) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
          return;
        }
        if (event.shiftKey) {
          if (active === first || !strictlyPrecedes(first, active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || strictlyPrecedes(last, active)) {
          event.preventDefault();
          first.focus();
        }
      }}
    >
      {children}
      <Toast message={toast?.message ?? null} tone={toast?.tone} />
    </dialog>,
    document.body,
  );
}
