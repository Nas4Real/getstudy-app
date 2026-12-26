export interface TriggerRect {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
}

export interface FloatingMenuStyle {
  readonly top?: number;
  readonly bottom?: number;
  readonly left?: number;
  readonly right?: number;
  readonly width?: number;
  readonly minWidth: number;
  readonly maxWidth: number;
}

export const MENU_GAP_PX = 8;
export const VIEWPORT_MARGIN_PX = 8;
export const ESTIMATED_MENU_MAX_HEIGHT_PX = 248;

const W_FULL_TOKEN_RE = /(?:^|\s)w-full(?=\s|$)/g;

/**
 * Strips Tailwind `w-full` from a portaled `position: fixed` menu class string
 * because `width: 100%` inside a fixed portal resolves to viewport width instead
 * of the trigger width. Returns whether trigger-width matching was requested.
 */
export function normalizePortaledMenuClassName(menuClassName: string): {
  readonly className: string;
  readonly wantsTriggerWidth: boolean;
} {
  const wantsTriggerWidth = W_FULL_TOKEN_RE.test(menuClassName);
  W_FULL_TOKEN_RE.lastIndex = 0;
  const className = wantsTriggerWidth
    ? menuClassName.replace(W_FULL_TOKEN_RE, ' ').replace(/\s+/g, ' ').trim()
    : menuClassName;
  return { className, wantsTriggerWidth };
}

/**
 * Computes viewport-clamped `position: fixed` geometry for a portaled ObsidianSelect listbox.
 * Ensures `maxWidth` never exceeds the remaining horizontal space to the viewport edge and
 * constrains `width` to the trigger's width when `matchTriggerWidth` is enabled.
 */
export function computeFloatingMenuGeometry({
  rect,
  viewportWidth,
  viewportHeight,
  placement = 'bottom',
  align = 'left',
  matchTriggerWidth = false,
}: {
  readonly rect: TriggerRect;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly placement?: 'top' | 'bottom';
  readonly align?: 'left' | 'right';
  readonly matchTriggerWidth?: boolean;
}): FloatingMenuStyle {
  const spaceBelow = viewportHeight - rect.bottom - MENU_GAP_PX - VIEWPORT_MARGIN_PX;
  const spaceAbove = rect.top - MENU_GAP_PX - VIEWPORT_MARGIN_PX;
  const resolvedPlacement =
    placement === 'top'
      ? (spaceAbove < Math.min(180, ESTIMATED_MENU_MAX_HEIGHT_PX) && spaceBelow > spaceAbove
        ? 'bottom'
        : 'top')
      : (spaceBelow < Math.min(180, ESTIMATED_MENU_MAX_HEIGHT_PX) && spaceAbove > spaceBelow
        ? 'top'
        : 'bottom');

  const viewportMaxWidth = Math.max(120, viewportWidth - VIEWPORT_MARGIN_PX * 2);
  const triggerWidth = Math.max(0, Math.min(rect.width, viewportMaxWidth));

  let left: number | undefined;
  let right: number | undefined;
  let maxWidth: number;

  if (align === 'right') {
    const resolvedRight = Math.max(
      VIEWPORT_MARGIN_PX,
      Math.min(viewportWidth - rect.right, viewportWidth - triggerWidth - VIEWPORT_MARGIN_PX),
    );
    right = resolvedRight;
    maxWidth = Math.max(
      Math.min(triggerWidth, viewportMaxWidth),
      Math.min(viewportMaxWidth, viewportWidth - resolvedRight - VIEWPORT_MARGIN_PX),
    );
  } else {
    const resolvedLeft = Math.max(
      VIEWPORT_MARGIN_PX,
      Math.min(rect.left, viewportWidth - triggerWidth - VIEWPORT_MARGIN_PX),
    );
    left = resolvedLeft;
    maxWidth = Math.max(
      Math.min(triggerWidth, viewportMaxWidth),
      Math.min(viewportMaxWidth, viewportWidth - resolvedLeft - VIEWPORT_MARGIN_PX),
    );
  }

  const minWidth = Math.min(triggerWidth, maxWidth);
  const width = matchTriggerWidth ? minWidth : undefined;

  return {
    ...(resolvedPlacement === 'top'
      ? { bottom: Math.max(VIEWPORT_MARGIN_PX, viewportHeight - rect.top + MENU_GAP_PX) }
      : { top: Math.min(viewportHeight - VIEWPORT_MARGIN_PX, rect.bottom + MENU_GAP_PX) }),
    ...(left !== undefined ? { left } : {}),
    ...(right !== undefined ? { right } : {}),
    ...(width !== undefined ? { width } : {}),
    minWidth,
    maxWidth,
  };
}
