import React, { type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Dialog } from './Dialog';
import { CLOSE_ICON_BUTTON, SANS_STYLE } from './uiTokens';

export interface ModalShellProps {
  /** Accessible dialog name passed to native <dialog aria-label>. */
  label: string;
  onClose: () => void;
  /** Optional width preset or Tailwind max-width class. Defaults to max-w-[540px]. */
  maxWidthClass?: string;
  /** Optional z-index class for backdrop. Defaults to z-[120]. */
  zIndexClass?: string;
  /** Whether clicking the backdrop dismisses the modal. Defaults to true. */
  closeOnBackdrop?: boolean;
  /** Optional custom header content rendered inside the solid #000000 top band. */
  header?: ReactNode;
  /** Optional title shorthand when you want the standard #000000 framed header with close X. */
  title?: ReactNode;
  /** Optional subtitle rendered under `title`. */
  subtitle?: ReactNode;
  /** Optional id for the heading element (for aria-labelledby). */
  titleId?: string;
  /** Whether to show the top-right close button when using `title` shorthand. Defaults to true. */
  showCloseButton?: boolean;
  /** Disable close button during async submission. */
  closeDisabled?: boolean;
  /** Optional band rendered directly above the solid #000000 footer (stays pinned outside body scroll). */
  beforeFooter?: ReactNode;
  /** Optional solid #000000 bottom footer band. */
  footer?: ReactNode;
  /** Extra classes for the modal surface <section>. */
  surfaceClassName?: string;
  /** Extra classes for the body container. */
  bodyClassName?: string;
  /** Optional autofocus target on section itself (for details modals without an input). */
  autofocusSurface?: boolean;
  children: ReactNode;
}

/**
 * Canonical obsidian modal frame (#050507 body, #000000 framed header & footer bands)
 * backed by the native focus-trapping <Dialog>.
 */
export const ModalShell: React.FC<ModalShellProps> = ({
  label,
  onClose,
  maxWidthClass = 'max-w-[540px]',
  zIndexClass = 'z-[120]',
  closeOnBackdrop = true,
  header,
  title,
  subtitle,
  titleId,
  showCloseButton = true,
  closeDisabled = false,
  beforeFooter,
  footer,
  surfaceClassName = '',
  bodyClassName = '',
  autofocusSurface = false,
  children,
}) => {
  const hasFramedHeader = header !== undefined || title !== undefined;

  return (
    <Dialog label={label} onClose={onClose}>
      <div
        style={SANS_STYLE}
        className={`fixed inset-0 ${zIndexClass} flex items-center justify-center p-4 bg-black/85`}
        onClick={closeOnBackdrop ? onClose : undefined}
      >
        <section
          tabIndex={-1}
          data-autofocus={autofocusSurface ? '' : undefined}
          aria-labelledby={titleId}
          onClick={(e) => e.stopPropagation()}
          style={{ contain: 'layout paint style' }}
          className={`relative w-full ${maxWidthClass} max-h-[90vh] rounded-2xl bg-[#050507] border border-white/[0.14] overflow-hidden flex flex-col outline-none focus:outline-none focus-visible:outline-none ${surfaceClassName}`}
        >
          {hasFramedHeader && (
            <div className="px-6 sm:px-7 pt-5 pb-4 bg-[#000000] border-b border-white/[0.1] shrink-0">
              {header ?? (
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <h2
                      id={titleId}
                      className="text-[20px] sm:text-[22px] font-extrabold text-white tracking-[-0.025em] leading-[1.2]"
                    >
                      {title}
                    </h2>
                    {subtitle && (
                      <p className="mt-1.5 text-[13.5px] text-white/60 leading-relaxed">
                        {subtitle}
                      </p>
                    )}
                  </div>
                  {showCloseButton && (
                    <button
                      type="button"
                      disabled={closeDisabled}
                      onClick={onClose}
                      aria-label={`Close ${label.toLowerCase()}`}
                      title="Close (Esc)"
                      className={`${CLOSE_ICON_BUTTON} -mr-1.5 -mt-0.5`}
                    >
                      <X className="w-[18px] h-[18px]" aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <div className={bodyClassName}>{children}</div>

          {beforeFooter}

          {footer !== undefined && (
            <div className="px-5 sm:px-6 py-3.5 border-t border-white/[0.1] bg-[#000000] shrink-0">
              {footer}
            </div>
          )}
        </section>
      </div>
    </Dialog>
  );
};
