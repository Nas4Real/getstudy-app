import type React from 'react';

/**
 * Canonical Student UI design-system tokens.
 * Typography uses the self-hosted next/font CSS custom properties with safe fallbacks
 * so standalone Vite sandbox builds render identically.
 */
export const SANS_STYLE: React.CSSProperties = {
  fontFamily: 'var(--font-jakarta, "Plus Jakarta Sans"), sans-serif',
};

export const NUMERAL_STYLE: React.CSSProperties = {
  fontFamily: 'var(--font-space, "Space Grotesk"), var(--font-jakarta, "Plus Jakarta Sans"), sans-serif',
};

export const FOCUS_RING =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-white/45 focus-visible:ring-offset-1 focus-visible:ring-offset-[#050507]';

export const PRIMARY_PILL =
  `inline-flex items-center justify-center gap-1.5 rounded-full bg-white hover:bg-white/90 text-black text-[13.5px] font-bold transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${FOCUS_RING}`;

export const SECONDARY_PILL =
  `inline-flex items-center justify-center gap-1.5 rounded-full border border-white/[0.14] bg-white/[0.04] hover:bg-white/[0.09] hover:border-white/[0.24] text-white/85 hover:text-white text-[13.5px] font-semibold transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${FOCUS_RING}`;

export const DESTRUCTIVE_PILL =
  `inline-flex items-center justify-center gap-1.5 rounded-full border border-red-500/35 bg-red-500/15 hover:bg-red-500/25 hover:border-red-500/50 text-red-400 hover:text-red-300 text-[13.5px] font-bold transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${FOCUS_RING}`;

export const CLOSE_ICON_BUTTON =
  `w-8 h-8 rounded-full text-white/65 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer shrink-0 disabled:opacity-45 ${FOCUS_RING}`;
