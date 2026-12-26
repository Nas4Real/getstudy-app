import React, { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import {
  LayoutGrid,
  Calendar,
  ListTodo,
  GraduationCap,
  Files,
  Brain,
  Sparkles,
  Settings as SettingsIcon,
  LogOut,
  User,
  CreditCard,
  SlidersHorizontal,
  HelpCircle,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { PageType } from '../../types';

export type SidebarStyle = 'floating' | 'rail' | 'panel';

interface SidebarProps {
  currentPage: PageType;
  pendingTasks?: number;
  dueCards?: number;
  onPrefetchPage?: (page: PageType) => void;
  name: string;
  email: string;
  onSignOut?: () => void;
  onCloseMobile?: () => void;
  isMobile?: boolean;
  styleVariant?: SidebarStyle;
}

interface NavItem {
  id: PageType;
  label: string;
  icon: LucideIcon;
}

interface NavCategory {
  id: string;
  title: string;
  items: NavItem[];
}

const CATEGORIES: NavCategory[] = [
  {
    id: 'workspace',
    title: 'Operations',
    items: [
      {
        id: 'dashboard',
        label: 'Dashboard',
        icon: LayoutGrid,
      },
      {
        id: 'calendar',
        label: 'Calendar',
        icon: Calendar,
      },
    ],
  },
  {
    id: 'academics',
    title: 'Academic Hub',
    items: [
      {
        id: 'tasks',
        label: 'Tasks',
        icon: ListTodo,
      },
      {
        id: 'subjects',
        label: 'Subjects',
        icon: GraduationCap,
      },
      {
        id: 'documents',
        label: 'Documents',
        icon: Files,
      },
      {
        id: 'flashcards',
        label: 'Flashcards',
        icon: Brain,
      },
    ],
  },
  {
    id: 'intelligence',
    title: 'Cognitive AI',
    items: [
      {
        id: 'ai-assistant',
        label: 'AI Assistant',
        icon: Sparkles,
      },
    ],
  },
];

interface TabStyleOutput {
  container: string;
  icon: string;
  label: string;
  badge: string;
}

const getActiveTabStyles = (isActive: boolean): TabStyleOutput => {
  if (!isActive) {
    return {
      container:
        'border-transparent text-zinc-300 hover:text-white hover:bg-white/[0.04]',
      icon: 'text-zinc-400 group-hover:text-zinc-100',
      label: 'text-zinc-300 group-hover:text-white font-semibold',
      badge: 'bg-white/[0.06] text-zinc-300 border border-white/[0.08] font-bold',
    };
  }

  // Subtle variant: whisper 6% dark tint with restrained hairline, zero glow
  return {
    container: 'bg-white/[0.06] border-white/[0.08] text-white font-bold',
    icon: 'text-white',
    label: 'text-white font-bold',
    badge: 'bg-white/[0.12] text-white border border-white/[0.14] font-bold',
  };
};

export const Sidebar: React.FC<SidebarProps> = React.memo(function Sidebar({
  currentPage,
  onPrefetchPage,
  name, email, onSignOut, pendingTasks, dueCards,
  onCloseMobile,
  isMobile = false,
  styleVariant,
}: SidebarProps) {
  const [isProfileMenuOpen, setIsProfileMenuOpen] = useState(false);
  const profileCardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (profileCardRef.current && !profileCardRef.current.contains(e.target as Node)) {
        setIsProfileMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsProfileMenuOpen(false);
      }
    };
    if (isProfileMenuOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('keydown', handleKeyDown);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isProfileMenuOpen]);
  const style = styleVariant ?? 'floating';

  const closeDrawerOnNav = () => {
    if (isMobile && onCloseMobile) {
      onCloseMobile();
    }
  };

  /* -------------------------------------------------------------------------- */
  /* BRAND HEADER (Matches landing page header with golden star ✦)              */
  /* -------------------------------------------------------------------------- */
  const renderMinimalHeader = () => (
    <div className="px-2 pt-2 pb-1 flex items-center justify-between text-white shrink-0">
      <Link
        href="/dashboard"
        prefetch={false}
        onClick={closeDrawerOnNav}
        onMouseEnter={() => onPrefetchPage?.('dashboard')}
        onFocus={() => onPrefetchPage?.('dashboard')}
        className="flex items-center gap-2 group cursor-pointer text-left select-none"
        aria-label="GetStudy Dashboard"
      >
        <span className="font-extrabold text-2xl tracking-tight text-white group-hover:text-zinc-100 transition-colors font-jakarta">
          GetStudy
        </span>
        <span className="text-amber-400 text-lg font-serif select-none drop-shadow-[0_0_10px_rgba(251,191,36,0.6)] group-hover:rotate-12 transition-transform duration-200">
          ✦
        </span>
      </Link>
      {isMobile && onCloseMobile && (
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation menu"
          className="w-9 h-9 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
        >
          <X className="w-5 h-5" />
        </button>
      )}
    </div>
  );

  /* -------------------------------------------------------------------------- */
  /* RENDER NAVIGATION LINK (Semantic Next.js Link with controlled prefetch)    */
  /* -------------------------------------------------------------------------- */
  const renderNavButton = (
    id: PageType,
    label: string,
    IconComponent: LucideIcon
  ) => {
    const badge = id === 'tasks' ? pendingTasks : id === 'flashcards' ? dueCards : undefined;
    const isActive = currentPage === id;
    const tabStyles = getActiveTabStyles(isActive);
    return (
      <Link
        key={id}
        href={`/${id}`}
        prefetch={false}
        onClick={closeDrawerOnNav}
        onMouseEnter={() => onPrefetchPage?.(id)}
        onFocus={() => onPrefetchPage?.(id)}
        aria-current={isActive ? 'page' : undefined}
        className={`flex items-center gap-3.5 min-h-[44px] 2xl:min-h-[50px] px-4 py-2.5 2xl:py-3.5 rounded-xl border transition-all text-[15px] 2xl:text-base text-left w-full group cursor-pointer font-jakarta ${tabStyles.container}`}
      >
        <IconComponent
          className={`w-[22px] h-[22px] shrink-0 transition-colors ${tabStyles.icon}`}
        />
        <span className={`flex-1 truncate ${tabStyles.label}`}>
          {label}
        </span>
        {(id === 'ai-assistant' || (badge !== undefined && badge > 0)) && (
          <span aria-hidden="true"
            className={`px-3 py-0.5 rounded-full text-xs font-mono tracking-wide ${tabStyles.badge}`}
          >
            {id === 'ai-assistant' ? 'AI' : badge}
          </span>
        )}
      </Link>
    );
  };

  /* -------------------------------------------------------------------------- */
  /* UNIFIED TABLE PROFILE CARD (Options + User Identity in Same Parent Element) */
  /* -------------------------------------------------------------------------- */
  const renderProfileBox = () => (
    <div
      ref={profileCardRef}
      className={`w-full rounded-2xl border transition-all duration-200 font-jakarta overflow-hidden select-none ${
        isProfileMenuOpen
          ? 'bg-[#050507] border-white/[0.14] shadow-2xl shadow-black/80'
          : currentPage === 'settings'
          ? 'bg-white/[0.04] border-white/[0.12]'
          : 'bg-white/[0.02] border-white/[0.06] hover:border-white/[0.12] hover:bg-white/[0.04]'
      }`}
    >
      {/* Expanded Table Rows: In the very same parent element, sharing exact same width */}
      {isProfileMenuOpen && (
        <div className="divide-y divide-white/[0.06] border-b border-white/[0.06] bg-[#050507] animate-in fade-in duration-150">
          {/* Row 1: Profile & Account */}
          <Link
            href="/settings"
            prefetch={false}
            onClick={() => {
              closeDrawerOnNav();
              setIsProfileMenuOpen(false);
            }}
            onMouseEnter={() => onPrefetchPage?.('settings')}
            onFocus={() => onPrefetchPage?.('settings')}
            className="w-full flex items-center gap-3.5 px-4 py-3 text-sm font-semibold text-zinc-200 hover:text-white hover:bg-white/[0.04] transition-colors text-left cursor-pointer group"
          >
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/[0.04] text-zinc-300 border border-white/[0.08] group-hover:text-white group-hover:border-white/[0.15] group-hover:bg-white/[0.08] transition-colors shrink-0">
              <User className="w-4 h-4" />
            </div>
            <span className="truncate">Profile & Account</span>
          </Link>

          {/* Row 2: Preferences & Theme */}
          <Link
            href="/settings"
            prefetch={false}
            onClick={() => {
              closeDrawerOnNav();
              setIsProfileMenuOpen(false);
            }}
            onMouseEnter={() => onPrefetchPage?.('settings')}
            onFocus={() => onPrefetchPage?.('settings')}
            className="w-full flex items-center gap-3.5 px-4 py-3 text-sm font-semibold text-zinc-200 hover:text-white hover:bg-white/[0.04] transition-colors text-left cursor-pointer group"
          >
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/[0.04] text-zinc-300 border border-white/[0.08] group-hover:text-white group-hover:border-white/[0.15] group-hover:bg-white/[0.08] transition-colors shrink-0">
              <SlidersHorizontal className="w-4 h-4" />
            </div>
            <span className="truncate">Preferences & Theme</span>
          </Link>

          {/* Row 5: Sign Out */}
          <button
            type="button"
            onClick={() => {
              onSignOut?.();
              setIsProfileMenuOpen(false);
            }}
            className="w-full flex items-center gap-3.5 px-4 py-3 text-sm font-semibold text-zinc-400 hover:text-red-400 hover:bg-red-500/10 transition-colors text-left cursor-pointer group"
          >
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/[0.02] text-zinc-400 border border-white/[0.06] group-hover:text-red-400 group-hover:border-red-500/20 group-hover:bg-red-500/10 transition-colors shrink-0">
              <LogOut className="w-4 h-4" />
            </div>
            <span className="truncate">Sign Out</span>
          </button>
        </div>
      )}

      <div className="w-full flex items-center justify-between p-3.5 bg-[#050507]">
        {/* Left: User Identity - clicking toggles the table options */}
        <button
          type="button"
          onClick={() => setIsProfileMenuOpen((prev) => !prev)}
          aria-expanded={isProfileMenuOpen}
          aria-label="User profile and account options"
          className="flex items-center gap-3.5 overflow-hidden min-w-0 flex-1 text-left cursor-pointer group"
        >
          <div className="w-12 h-12 rounded-full overflow-hidden shrink-0 border border-white/[0.15] group-hover:border-white/[0.30] transition-colors shadow-sm">
            <span aria-hidden="true" className="flex w-full h-full items-center justify-center bg-white/10 font-bold text-white">{name.slice(0, 1).toUpperCase()}</span>
          </div>
          <div className="flex flex-col overflow-hidden min-w-0 flex-1">
            <span className="text-base font-semibold text-zinc-100 truncate block group-hover:text-white transition-colors leading-tight">
              {name}
            </span>
            <div className="flex items-center gap-2 mt-1">
              <span className="px-1.5 py-0.5 rounded text-[11px] font-bold uppercase tracking-wider bg-white/[0.08] text-zinc-300 border border-white/[0.12]">Student</span>
              <span className="text-xs font-medium text-zinc-400 group-hover:text-zinc-300 tracking-wide flex items-center gap-1.5 truncate transition-colors">
                <Sparkles className="w-3.5 h-3.5 text-zinc-500 group-hover:text-zinc-400 shrink-0 transition-colors" />
                <span className="truncate" title={email}>{email}</span>
              </span>
            </div>
          </div>
        </button>

        {/* Right: Dedicated Settings Action Link */}
        <div className="flex items-center shrink-0 ml-2">
          <Link
            href="/settings"
            prefetch={false}
            onClick={closeDrawerOnNav}
            onMouseEnter={() => onPrefetchPage?.('settings')}
            onFocus={() => onPrefetchPage?.('settings')}
            aria-label="Settings"
            aria-current={currentPage === 'settings' ? 'page' : undefined}
            className={`w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center transition-all cursor-pointer ${
              currentPage === 'settings'
                ? 'text-white bg-white/[0.10]'
                : 'text-zinc-400 hover:text-white hover:bg-white/[0.06]'
            }`}
            title="Settings"
          >
            <SettingsIcon className="w-5 h-5" />
          </Link>
        </div>
      </div>
    </div>
  );

  /* -------------------------------------------------------------------------- */
  /* FLOATING ISLAND SIDEBAR                                                    */
  /* -------------------------------------------------------------------------- */
  if (style === 'floating') {
    return (
      <aside
        className={
          isMobile
            ? 'w-[315px] max-w-[85vw] h-full flex flex-col justify-between p-5 bg-[#050507] text-white border-r border-white/[0.06] overflow-y-auto shrink-0 select-none font-jakarta'
            : 'hidden lg:flex w-[295px] xl:w-[320px] h-full flex flex-col justify-between p-5 bg-[#050507] border border-white/[0.06] rounded-2xl text-white shrink-0 select-none font-jakarta'
        }
      >
        <div className="flex flex-col gap-4 2xl:gap-6 min-h-0 flex-1">
          {/* Minimal Wordmark Header */}
          {renderMinimalHeader()}

          {/* Navigation Body */}
          <div className="flex-1 overflow-y-auto scrollbar-hide pr-0.5 pb-3">
            <nav className="flex flex-col gap-4 2xl:gap-6 text-white" aria-label="Main navigation">
              {CATEGORIES.map((cat) => (
                <div key={cat.id} className="flex flex-col gap-1.5 2xl:gap-2">
                  {/* Category Title: Larger, Clearer, Poppins Bold */}
                  <div className="px-3.5 pt-1.5 pb-0.5 2xl:pt-2.5 2xl:pb-1">
                    <span className="text-[16px] 2xl:text-lg font-bold text-zinc-100 font-jakarta tracking-tight">
                      {cat.title}
                    </span>
                  </div>

                  <div className="flex flex-col gap-1">
                    {cat.items.map((item) =>
                      renderNavButton(item.id, item.label, item.icon)
                    )}
                  </div>
                </div>
              ))}
            </nav>
          </div>
        </div>

        {/* Bottom Section - Profile Box with Integrated Settings */}
        <div className="pt-3.5 shrink-0 border-t border-white/[0.06]">
          {renderProfileBox()}
        </div>
      </aside>
    );
  }

  /* -------------------------------------------------------------------------- */
  /* RAIL / PANEL STYLES (Fallbacks)                                            */
  /* -------------------------------------------------------------------------- */
  return (
    <aside
      className={
        isMobile
          ? 'w-[315px] max-w-[85vw] h-full flex flex-col justify-between py-6 px-4 bg-[#050507] text-white border-r border-white/[0.06] overflow-y-auto shrink-0 select-none font-jakarta'
          : 'hidden lg:flex w-[295px] xl:w-[320px] h-full flex flex-col justify-between py-7 px-4 bg-[#050507] border-r border-white/[0.06] text-white shrink-0 select-none font-jakarta'
      }
    >
      <div className="flex flex-col gap-6 min-h-0 flex-1">
        {renderMinimalHeader()}

        <div className="flex-1 overflow-y-auto scrollbar-hide pr-0.5">
          <nav className="flex flex-col gap-6 text-white" aria-label="Main navigation">
            {CATEGORIES.map((cat) => (
              <div key={cat.id} className="flex flex-col gap-2">
                <div className="px-3.5 pt-2.5 pb-1">
                  <span className="text-lg font-bold text-zinc-100 font-jakarta tracking-tight">
                    {cat.title}
                  </span>
                </div>

                <div className="flex flex-col gap-1">
                  {cat.items.map((item) =>
                    renderNavButton(item.id, item.label, item.icon)
                  )}
                </div>
              </div>
            ))}
          </nav>
        </div>
      </div>

      <div className="pt-3.5 shrink-0 border-t border-white/[0.06]">
        {renderProfileBox()}
      </div>
    </aside>
  );
});
