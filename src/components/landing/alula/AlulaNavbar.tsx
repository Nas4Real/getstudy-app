import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, LayoutDashboard, LogOut, Settings } from 'lucide-react';
import type { LandingSignedInUser } from '../HomeClient';

interface AlulaNavbarProps {
  user?: LandingSignedInUser | null;
  signingOut?: boolean;
  signOutError?: string;
  onNavigateApp?: () => void;
  onNavigateSettings?: () => void;
  onSignOut?: () => boolean | void | Promise<boolean | void>;
  onOpenAuth?: (mode: 'signin' | 'signup') => void;
  onPreloadAuth?: () => void;
  onNavigateSection?: (id: string) => void;
}

type LenisWindow = Window & {
  __lenis?: { scrollTo: (target: HTMLElement | number, options?: { offset?: number; duration?: number }) => void };
};

export const AlulaNavbar: React.FC<AlulaNavbarProps> = React.memo(function AlulaNavbar({
  user = null,
  signingOut = false,
  signOutError = '',
  onNavigateApp,
  onNavigateSettings,
  onSignOut,
  onOpenAuth,
  onPreloadAuth,
  onNavigateSection,
}: AlulaNavbarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuContainerRef = useRef<HTMLDivElement>(null);
  const avatarButtonRef = useRef<HTMLButtonElement>(null);

  const isMenuOpen = Boolean(user) && menuOpen;

  useEffect(() => {
    if (!isMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (menuContainerRef.current && !menuContainerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuOpen(false);
        avatarButtonRef.current?.focus();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const items = Array.from(
          menuContainerRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
        );
        if (items.length === 0) return;
        event.preventDefault();
        const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        const nextIdx =
          event.key === 'ArrowDown'
            ? (activeIdx + 1) % items.length
            : activeIdx <= 0
              ? items.length - 1
              : activeIdx - 1;
        items[nextIdx]?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isMenuOpen]);

  const scrollTo = (id: string) => {
    onNavigateSection?.(id);
    requestAnimationFrame(() => {
      const el = document.getElementById(id);
      if (el) {
        const lenis = (window as LenisWindow).__lenis;
        if (lenis) {
          lenis.scrollTo(el, { offset: -80, duration: 0.8 });
        } else {
          el.scrollIntoView({ behavior: 'smooth' });
        }
      }
    });
  };

  const NAV_ITEMS = [
    { id: 'features', label: 'Features' },
    { id: 'ai-copilot', label: 'AI Copilot' },
    { id: 'workflow', label: 'Workflow' },
    { id: 'pricing', label: 'Pricing' },
  ];

  const userInitial = (user?.name?.trim() || user?.email?.trim() || 'S').slice(0, 1).toUpperCase();

  return (
    <header className="fixed top-0 inset-x-0 z-50 h-20 bg-[#050507]/85 backdrop-blur-md border-b border-white/[0.08] select-none shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_8px_32px_rgba(0,0,0,0.6)]">
      {/* Specular Top Rim Reflection */}
      <div className="absolute inset-x-0 top-0 h-[1px] bg-gradient-to-r from-transparent via-white/20 to-transparent pointer-events-none" />
      <div className="max-w-7xl mx-auto h-full px-6 sm:px-10 flex items-center justify-between">
        {/* Brand Mark with Restored Golden Star */}
        <a
          href="#home"
          onClick={(e) => {
            e.preventDefault();
            const lenis = (window as LenisWindow).__lenis;
            if (lenis) {
              lenis.scrollTo(0, { duration: 0.8 });
            } else {
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }
          }}
          className="flex items-center gap-2.5 group cursor-pointer"
        >
          <span className="text-white text-xl sm:text-2xl font-extrabold tracking-tight group-hover:text-zinc-100 transition-colors">
            GetStudy
          </span>
          <span className="text-amber-400 text-base sm:text-lg font-serif select-none drop-shadow-[0_0_10px_rgba(251,191,36,0.6)] group-hover:rotate-12 transition-transform duration-200">
            ✦
          </span>
        </a>

        {/* Clean & Elegant Navigation Links with Pure Glow Hover Effect */}
        <nav className="hidden md:flex items-center gap-4 lg:gap-6 text-sm sm:text-base font-medium">
          {NAV_ITEMS.map((item, idx) => (
            <button
              key={`${item.id}-${idx}`}
              type="button"
              onClick={() => scrollTo(item.id)}
              className="group relative px-3 py-2 text-zinc-300 hover:text-white transition-colors duration-200 cursor-pointer text-sm sm:text-base font-medium tracking-normal"
            >
              <span className="relative z-10 inline-block transition-[background-color,border-color,color,transform,opacity,box-shadow] duration-200 group-hover:text-white group-hover:-translate-y-0.5 group-hover:drop-shadow-[0_0_12px_rgba(255,255,255,0.55)]">
                {item.label}
              </span>
            </button>
          ))}
        </nav>

        {/* Actions: Minimalist Avatar Circle when signed in (Variant A), Dual Capsule when signed out */}
        <div className="flex items-center">
          {user ? (
            <div ref={menuContainerRef} className="relative flex items-center">
              <button
                ref={avatarButtonRef}
                type="button"
                onClick={() => setMenuOpen((prev) => !prev)}
                aria-label="Open account menu"
                aria-haspopup="menu"
                aria-expanded={isMenuOpen}
                title={user.name}
                className="relative w-10 h-10 rounded-full bg-white/[0.08] hover:bg-white/[0.14] border border-white/[0.22] hover:border-white/40 text-white text-sm font-bold flex items-center justify-center transition-all duration-150 cursor-pointer active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/45 focus-visible:ring-offset-2 focus-visible:ring-offset-[#050507]"
              >
                <span aria-hidden="true">{userInitial}</span>
                <span
                  aria-hidden="true"
                  className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-emerald-400 border-2 border-[#050507]"
                />
              </button>

              {isMenuOpen && (
                <div
                  role="menu"
                  aria-label="Account menu"
                  className="absolute right-0 top-full mt-3 w-64 max-w-[calc(100vw-2rem)] rounded-2xl bg-[#07070a] border border-white/[0.12] shadow-[0_18px_50px_rgba(0,0,0,0.92)] overflow-hidden text-left z-50 animate-fade-in motion-reduce:animate-none"
                >
                  <div className="px-4 py-3.5 border-b border-white/[0.08] flex items-center gap-3">
                    <div className="w-9 h-9 rounded-full bg-white/[0.10] border border-white/[0.18] flex items-center justify-center text-white text-sm font-bold shrink-0">
                      <span aria-hidden="true">{userInitial}</span>
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-bold text-white truncate leading-snug">
                        {user.name}
                      </p>
                      <p className="text-xs text-zinc-400 truncate mt-0.5" title={user.email}>
                        {user.email}
                      </p>
                    </div>
                  </div>

                  <div className="p-1.5 space-y-1">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onNavigateApp?.();
                      }}
                      className="w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-[13px] font-semibold text-white bg-white/[0.06] hover:bg-white/[0.11] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
                    >
                      <span className="inline-flex items-center gap-2.5">
                        <LayoutDashboard className="w-4 h-4 text-zinc-200" aria-hidden="true" />
                        <span>Open Dashboard</span>
                      </span>
                      <ArrowRight className="w-3.5 h-3.5 text-zinc-300" aria-hidden="true" />
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onNavigateSettings?.();
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-[13px] font-semibold text-zinc-300 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
                    >
                      <Settings className="w-4 h-4 text-zinc-400" aria-hidden="true" />
                      <span>Profile &amp; Settings</span>
                    </button>
                  </div>

                  <div className="p-1.5 border-t border-white/[0.08]">
                    {signOutError && (
                      <p role="alert" className="px-3 pb-1.5 text-xs font-medium text-rose-300">
                        {signOutError}
                      </p>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      disabled={signingOut}
                      onClick={() => {
                        void Promise.resolve(onSignOut?.()).then((ok) => {
                          if (ok !== false) setMenuOpen(false);
                        });
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-[13px] font-semibold text-zinc-400 hover:text-red-400 hover:bg-red-500/10 transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400/50"
                    >
                      <LogOut className="w-4 h-4" aria-hidden="true" />
                      <span>{signingOut ? 'Signing out…' : 'Sign Out'}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="flex items-center p-1 rounded-full bg-white/[0.04]">
              <button
                type="button"
                onMouseEnter={onPreloadAuth}
                onFocus={onPreloadAuth}
                onClick={onOpenAuth ? () => onOpenAuth('signin') : onNavigateApp}
                className="px-4 sm:px-4.5 py-1.5 text-xs sm:text-sm font-medium text-zinc-400 hover:text-white transition-colors duration-150 cursor-pointer whitespace-nowrap"
              >
                Log In
              </button>
              <button
                type="button"
                onMouseEnter={onPreloadAuth}
                onFocus={onPreloadAuth}
                onClick={onOpenAuth ? () => onOpenAuth('signup') : onNavigateApp}
                className="group h-9 sm:h-9.5 px-5 sm:px-5.5 rounded-full bg-white hover:bg-zinc-200/90 text-zinc-950 text-xs sm:text-sm font-semibold shadow-sm transition-colors duration-150 cursor-pointer whitespace-nowrap flex items-center gap-1.5 active:scale-95"
              >
                <span>Sign Up</span>
                <ArrowRight className="w-3.5 h-3.5 stroke-[2.2] text-zinc-950 group-hover:translate-x-0.5 transition-transform duration-150" />
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
});

export default AlulaNavbar;
