'use client';

import { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

interface AdminCollapsibleBlockProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly icon?: ReactNode;
  readonly summaryBadge?: ReactNode;
  readonly headerAction?: ReactNode;
  readonly defaultOpen?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}

export function AdminCollapsibleBlock({
  title,
  subtitle,
  icon,
  summaryBadge,
  headerAction,
  defaultOpen = false,
  className = '',
  children,
}: AdminCollapsibleBlockProps) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <section
      className={`rounded-2xl border border-white/[0.15] bg-[#050507] overflow-hidden ${className}`}
    >
      <div
        className={`px-6 py-5 bg-[#0a0a0d] flex flex-wrap items-center justify-between gap-4 ${
          open ? 'border-b border-white/[0.12]' : ''
        }`}
      >
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(prev => !prev)}
          className="flex-1 min-w-[240px] flex items-center gap-3.5 text-left group cursor-pointer focus:outline-none"
        >
          {icon && <span className="shrink-0 text-white">{icon}</span>}
          <div className="min-w-0 space-y-1">
            <h2 className="text-[22px] sm:text-[24px] font-bold text-white leading-snug group-hover:text-zinc-100">
              {title}
            </h2>
            {subtitle && (
              <p className="text-[16px] font-medium text-zinc-200 leading-relaxed">
                {subtitle}
              </p>
            )}
          </div>
        </button>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          {summaryBadge}
          {headerAction}
          <button
            type="button"
            aria-expanded={open}
            aria-label={open ? `Collapse ${title}` : `Expand ${title}`}
            onClick={() => setOpen(prev => !prev)}
            className="w-10 h-10 rounded-full border border-white/[0.18] bg-[#000000] hover:bg-white/[0.10] flex items-center justify-center text-white transition-colors cursor-pointer"
          >
            <ChevronDown
              className={`w-5 h-5 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
            />
          </button>
        </div>
      </div>

      {open && <div>{children}</div>}
    </section>
  );
}
