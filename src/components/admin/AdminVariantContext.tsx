'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AdminLayoutVariant } from './AdminMetricStrip';

export type VariantChoice = 1 | 2 | 3;
export type SidebarVariantChoice = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type AdminFontFamilyId =
  | 'jakarta'
  | 'inter'
  | 'manrope'
  | 'space_grotesk'
  | 'dm_sans'
  | 'ibm_plex';

export interface AdminFontOption {
  readonly id: AdminFontFamilyId;
  readonly label: string;
  readonly meta: string;
  readonly cssFamily: string;
}

export const ADMIN_FONT_OPTIONS: readonly AdminFontOption[] = [
  {
    id: 'jakarta',
    label: 'Plus Jakarta Sans',
    meta: 'Modern geometric',
    cssFamily: '"Plus Jakarta Sans", sans-serif',
  },
  {
    id: 'inter',
    label: 'Inter',
    meta: 'Linear / Vercel UI',
    cssFamily: '"Inter", sans-serif',
  },
  {
    id: 'manrope',
    label: 'Manrope',
    meta: 'Bold executive',
    cssFamily: '"Manrope", sans-serif',
  },
  {
    id: 'space_grotesk',
    label: 'Space Grotesk',
    meta: 'Technical studio',
    cssFamily: '"Space Grotesk", sans-serif',
  },
  {
    id: 'dm_sans',
    label: 'DM Sans',
    meta: 'Minimalist clarity',
    cssFamily: '"DM Sans", sans-serif',
  },
  {
    id: 'ibm_plex',
    label: 'IBM Plex Sans',
    meta: 'Enterprise terminal',
    cssFamily: '"IBM Plex Sans", sans-serif',
  },
];

export type AdminElementSlot = 'sidebar' | 'kpi' | 'table' | 'chart' | 'controls';

export interface AdminVariantPrefs {
  readonly sidebar: SidebarVariantChoice;
  readonly kpi: VariantChoice;
  readonly table: VariantChoice;
  readonly chart: VariantChoice;
  readonly controls: VariantChoice;
  readonly fontFamily: AdminFontFamilyId;
  readonly activeTabStyle: VariantChoice; // 1 = Left Rail, 2 = Outline, 3 = Minimal Stem
}

const DEFAULT_PREFS: AdminVariantPrefs = {
  sidebar: 6, // Locked to Unified Tree
  kpi: 1,
  table: 1,
  chart: 1,
  controls: 1,
  fontFamily: 'jakarta',
  activeTabStyle: 1,
};

const STORAGE_KEY = 'getstudy.admin.elementVariants.v1';
const PAGE_STORAGE_KEY = 'getstudy.admin.pageVariants.v1';

interface AdminVariantContextValue {
  readonly prefs: AdminVariantPrefs;
  readonly setSlotVariant: (slot: AdminElementSlot, choice: VariantChoice) => void;
  readonly setSidebarVariant: (choice: SidebarVariantChoice) => void;
  readonly setFontFamily: (font: AdminFontFamilyId) => void;
  readonly setActiveTabStyle: (style: VariantChoice) => void;
  readonly setAllVariants: (choice: VariantChoice) => void;
  readonly getPageVariant: (pageKey: string, fallback?: VariantChoice) => VariantChoice;
  readonly setPageVariant: (pageKey: string, choice: VariantChoice) => void;
  readonly legacyLayoutVariant: AdminLayoutVariant;
}

const AdminVariantContext = createContext<AdminVariantContextValue>({
  prefs: DEFAULT_PREFS,
  setSlotVariant: () => {},
  setSidebarVariant: () => {},
  setFontFamily: () => {},
  setActiveTabStyle: () => {},
  setAllVariants: () => {},
  getPageVariant: (_k, fallback = 1) => fallback,
  setPageVariant: () => {},
  legacyLayoutVariant: 'editorial',
});

function isChoice(v: unknown): v is VariantChoice {
  return v === 1 || v === 2 || v === 3;
}

function isFontId(v: unknown): v is AdminFontFamilyId {
  return (
    v === 'jakarta' ||
    v === 'inter' ||
    v === 'manrope' ||
    v === 'space_grotesk' ||
    v === 'dm_sans' ||
    v === 'ibm_plex'
  );
}

export function AdminVariantProvider({ children }: { readonly children: ReactNode }) {
  const [prefs, setPrefs] = useState<AdminVariantPrefs>(DEFAULT_PREFS);
  const [pagePrefs, setPagePrefs] = useState<Readonly<Record<string, VariantChoice>>>({});

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<Record<keyof AdminVariantPrefs, unknown>>;
          setPrefs({
            sidebar: 6,
            kpi: isChoice(parsed.kpi) ? parsed.kpi : 1,
            table: isChoice(parsed.table) ? parsed.table : 1,
            chart: isChoice(parsed.chart) ? parsed.chart : 1,
            controls: isChoice(parsed.controls) ? parsed.controls : 1,
            fontFamily: 'jakarta',
            activeTabStyle: 1,
          });
        }
        const rawPages = window.localStorage.getItem(PAGE_STORAGE_KEY);
        if (rawPages) {
          const parsedPages = JSON.parse(rawPages) as Record<string, unknown>;
          const clean: Record<string, VariantChoice> = {};
          for (const [k, v] of Object.entries(parsedPages)) {
            if (isChoice(v)) clean[k] = v;
          }
          setPagePrefs(clean);
        }
      } catch {
        // Ignore storage read errors
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const persist = useCallback((next: AdminVariantPrefs) => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage write errors
    }
  }, []);

  const setSlotVariant = useCallback(
    (slot: AdminElementSlot, choice: VariantChoice) => {
      setPrefs(prev => {
        const next = { ...prev, [slot]: choice };
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const setSidebarVariant = useCallback(
    (choice: SidebarVariantChoice) => {
      setPrefs(prev => {
        const next = { ...prev, sidebar: choice };
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const setFontFamily = useCallback(
    (fontFamily: AdminFontFamilyId) => {
      setPrefs(prev => {
        const next = { ...prev, fontFamily };
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const setActiveTabStyle = useCallback(
    (activeTabStyle: VariantChoice) => {
      setPrefs(prev => {
        const next = { ...prev, activeTabStyle };
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const setAllVariants = useCallback(
    (choice: VariantChoice) => {
      setPrefs(prev => {
        const next: AdminVariantPrefs = {
          ...prev,
          kpi: choice,
          table: choice,
          chart: choice,
          controls: choice,
        };
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const getPageVariant = useCallback(
    (pageKey: string, fallback: VariantChoice = 1): VariantChoice => pagePrefs[pageKey] ?? fallback,
    [pagePrefs],
  );

  const setPageVariant = useCallback((pageKey: string, choice: VariantChoice) => {
    setPagePrefs(prev => {
      const next = { ...prev, [pageKey]: choice };
      try {
        window.localStorage.setItem(PAGE_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage write errors
      }
      return next;
    });
  }, []);

  const legacyLayoutVariant: AdminLayoutVariant = 'editorial';

  const contextValue = useMemo<AdminVariantContextValue>(
    () => ({
      prefs,
      setSlotVariant,
      setSidebarVariant,
      setFontFamily,
      setActiveTabStyle,
      setAllVariants,
      getPageVariant,
      setPageVariant,
      legacyLayoutVariant,
    }),
    [
      prefs,
      setSlotVariant,
      setSidebarVariant,
      setFontFamily,
      setActiveTabStyle,
      setAllVariants,
      getPageVariant,
      setPageVariant,
      legacyLayoutVariant,
    ],
  );

  return (
    <AdminVariantContext.Provider value={contextValue}>
      {children}
    </AdminVariantContext.Provider>
  );
}

export function useAdminVariants() {
  return useContext(AdminVariantContext);
}

interface AdminElementVariantPickerProps {
  readonly label?: string;
  readonly value: VariantChoice;
  readonly onChange: (choice: VariantChoice) => void;
  readonly options?: readonly [string, string, string];
  readonly compact?: boolean;
}

export function AdminElementVariantPicker({
  label,
  value,
  onChange,
  options = ['1', '2', '3'],
  compact = false,
}: AdminElementVariantPickerProps) {
  return (
    <div
      role="group"
      aria-label={label ? `${label} layout variant` : 'Element layout variant'}
      className="inline-flex items-center rounded-full border border-white/[0.16] bg-[#000000] p-1 gap-1 shrink-0"
    >
      {([1, 2, 3] as const).map((choice, idx) => {
        const active = value === choice;
        return (
          <button
            key={choice}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(choice)}
            className={`rounded-full font-bold whitespace-nowrap transition-colors cursor-pointer ${
              compact ? 'px-3 py-1 text-[15px] leading-snug' : 'px-3.5 py-1.5 text-[15px] leading-snug'
            } ${active ? 'bg-white text-black' : 'text-zinc-200 hover:text-white hover:bg-white/[0.08]'}`}
          >
            {options[idx]}
          </button>
        );
      })}
    </div>
  );
}
