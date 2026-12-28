import React, { lazy, Suspense, useState, useCallback, useEffect, useRef } from 'react';
import Lenis from 'lenis';
import 'lenis/dist/lenis.css';
import { AlulaNavbar } from './AlulaNavbar';
import { AlulaHero } from './AlulaHero';
import { AlulaFeatures } from './AlulaFeatures';
import { AlulaFooter } from './AlulaFooter';
import type { LandingSignedInUser } from '../HomeClient';

// Below-the-fold & modal chunks: deferred so Hero LCP paints without waiting on Framer Motion
const AlulaCopilot = lazy(() => import('./AlulaCopilot'));
const AlulaConnectedWorkflow = lazy(() => import('./AlulaConnectedWorkflow'));
const Pricing = lazy(() => import('../Pricing').then((m) => ({ default: m.Pricing })));
const AlulaAuthModal = lazy(() => import('./AlulaAuthModal'));

interface DeferredSectionProps {
  anchorId: string;
  minHeight: string;
  rootMargin?: string;
  forceMount?: boolean;
  children: React.ReactNode;
}

const DeferredSection: React.FC<DeferredSectionProps> = ({
  anchorId,
  minHeight,
  rootMargin = '700px 0px',
  forceMount = false,
  children,
}) => {
  const [observedMount, setObservedMount] = useState(false);
  const shouldMount = forceMount || observedMount;
  const slotRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (shouldMount) return;
    if (typeof IntersectionObserver === 'undefined') {
      const timer = window.setTimeout(() => setObservedMount(true), 0);
      return () => window.clearTimeout(timer);
    }
    const el = slotRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setObservedMount(true);
          observer.disconnect();
        }
      },
      { rootMargin }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [shouldMount, rootMargin]);

  if (shouldMount) {
    return (
      <Suspense fallback={<div id={anchorId} className="w-full bg-[#000000]" style={{ minHeight }} />}>
        {children}
      </Suspense>
    );
  }

  return (
    <div
      ref={slotRef}
      id={anchorId}
      className="w-full bg-[#000000]"
      style={{ minHeight }}
    />
  );
};

interface AlulaLandingProps {
  user?: LandingSignedInUser | null;
  signingOut?: boolean;
  signOutError?: string;
  onNavigateApp?: () => void;
  onNavigateSettings?: () => void;
  onStartOnboarding?: (userName?: string) => void;
  onSignOut?: () => boolean | void | Promise<boolean | void>;
}

export const AlulaLanding: React.FC<AlulaLandingProps> = ({
  user = null,
  signingOut = false,
  signOutError = '',
  onNavigateApp,
  onNavigateSettings,
  onStartOnboarding,
  onSignOut,
}) => {
  const lenisRef = useRef<Lenis | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReducedMotion) return;

    const lenis = new Lenis({
      autoRaf: true,
      lerp: 0.12,
      wheelMultiplier: 1.15,
      touchMultiplier: 1,
      smoothWheel: true,
      orientation: 'vertical',
      gestureOrientation: 'vertical',
      infinite: false,
    });

    lenisRef.current = lenis;
    (window as Window & { __lenis?: Lenis }).__lenis = lenis;

    const handleVisibilityChange = () => {
      if (document.hidden) {
        lenis.stop();
      } else {
        lenis.start();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      lenis.destroy();
      lenisRef.current = null;
      delete (window as Window & { __lenis?: Lenis }).__lenis;
    };
  }, []);

  const [authModal, setAuthModal] = useState<{isOpen:boolean; mode:'signin'|'signup'}>({isOpen:false, mode:'signin'});
  const [forcedSections, setForcedSections] = useState<Record<string, boolean>>({});

  const handleNavigateSection = useCallback((id: string) => {
    if (id === 'pricing') {
      setForcedSections((prev) => ({ ...prev, 'ai-copilot': true, workflow: true, pricing: true }));
    } else if (id === 'workflow' || id === 'second-brain' || id === 'cockpit') {
      setForcedSections((prev) => ({ ...prev, 'ai-copilot': true, workflow: true }));
    } else if (id === 'ai-copilot') {
      setForcedSections((prev) => ({ ...prev, 'ai-copilot': true }));
    }
  }, []);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const params = new URLSearchParams(window.location.search);
      const mode = params.get('auth');
      if (!user) {
        if (mode === 'login' || mode === 'signin') setAuthModal({ isOpen: true, mode: 'signin' });
        if (mode === 'register' || mode === 'signup') setAuthModal({ isOpen: true, mode: 'signup' });
      }
      handleNavigateSection(params.has('workflow') ? 'workflow' : window.location.hash.slice(1));
    });
    return () => {
      active = false;
    };
  }, [handleNavigateSection, user]);

  const handlePreloadAuth = useCallback(() => {
    if (!user) void import('./AlulaAuthModal');
  }, [user]);

  const handleOpenAuth = useCallback(
    (mode: 'signin' | 'signup') => {
      if (user) {
        onNavigateApp?.();
        return;
      }
      setAuthModal({ isOpen: true, mode });
      if (typeof window !== 'undefined') {
        const url = new URL(window.location.href);
        url.searchParams.set('auth', mode === 'signin' ? 'login' : 'signup');
        window.history.replaceState(window.history.state, '', url.toString());
      }
    },
    [onNavigateApp, user],
  );

  const handleCloseAuth = useCallback(() => {
    setAuthModal((prev) => ({ ...prev, isOpen: false }));
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.delete('auth');
      window.history.replaceState(window.history.state, '', url.toString());
    }
  }, []);

  const handleAuthSuccess = useCallback(
    (completedMode?: 'signin' | 'signup', userName?: string) => {
      handleCloseAuth();
      if (completedMode === 'signup' && onStartOnboarding) {
        onStartOnboarding(userName);
        return;
      }
      onNavigateApp?.();
    },
    [handleCloseAuth, onNavigateApp, onStartOnboarding]
  );

  useEffect(() => {
    const lenis = lenisRef.current;
    if (!lenis) return;
    if (authModal.isOpen) {
      lenis.stop();
    } else {
      lenis.start();
    }
  }, [authModal.isOpen]);

  return (
    <div data-landing="true" className="min-h-screen w-full bg-[#050507] text-white font-jakarta selection:bg-white selection:text-black antialiased overflow-x-clip">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-[200] focus:px-4 focus:py-2.5 focus:rounded-xl focus:bg-white focus:text-black focus:font-bold focus:text-sm focus:shadow-lg"
      >
        Skip to main content
      </a>

      {/* 1. Substantive & Clear Navbar */}
      <AlulaNavbar
        user={user}
        signingOut={signingOut}
        signOutError={signOutError}
        onNavigateApp={onNavigateApp}
        onNavigateSettings={onNavigateSettings}
        onSignOut={onSignOut}
        onOpenAuth={handleOpenAuth}
        onPreloadAuth={handlePreloadAuth}
        onNavigateSection={handleNavigateSection}
      />

      <main id="main-content" tabIndex={-1} className="outline-none">
        {/* 2. Spacious Editorial Hero (Zero Framer Motion, Instant LCP) */}
        <AlulaHero
          isSignedIn={Boolean(user)}
          onNavigateApp={onNavigateApp}
          onOpenAuth={handleOpenAuth}
          onPreloadAuth={handlePreloadAuth}
        />

        {/* 3. Core Academic Features (GPU CSS Reveal, Zero Framer Motion) */}
        <AlulaFeatures onNavigateApp={onNavigateApp} onOpenAuth={handleOpenAuth} />

        {/* 4. AI Copilot Section (Scroll-driven execution, lazy chunked) */}
        <DeferredSection
          anchorId="ai-copilot"
          minHeight="900px"
          rootMargin="750px 0px"
          forceMount={Boolean(forcedSections['ai-copilot'])}
        >
          <AlulaCopilot onNavigateApp={onNavigateApp} onOpenAuth={handleOpenAuth} />
        </DeferredSection>

        {/* 5. Connected Study Loop Section (Documents -> Subjects -> Calendar -> Flashcards) */}
        <DeferredSection
          anchorId="workflow"
          minHeight="760px"
          rootMargin="650px 0px"
          forceMount={Boolean(forcedSections.workflow)}
        >
          <AlulaConnectedWorkflow onNavigateApp={onNavigateApp} onOpenAuth={handleOpenAuth} />
        </DeferredSection>

        {/* 6. Pricing Pillars (Monthly/Yearly & Organisations, deferred until near viewport) */}
        <DeferredSection
          anchorId="pricing"
          minHeight="1050px"
          rootMargin="650px 0px"
          forceMount={Boolean(forcedSections['pricing'])}
        >
          <Pricing onNavigateApp={onNavigateApp} onOpenAuth={handleOpenAuth} />
        </DeferredSection>
      </main>

      {/* 7. Refined Footer */}
      <AlulaFooter />

      {/* Premium Alula Auth Popup Modal (Mounted only when open; preloaded on button hover/focus) */}
      {authModal.isOpen && (
        <Suspense fallback={null}>
          <AlulaAuthModal
            isOpen={authModal.isOpen}
            initialMode={authModal.mode}
            onClose={handleCloseAuth}
            onSuccess={handleAuthSuccess}
          />
        </Suspense>
      )}
    </div>
  );
};

export default AlulaLanding;
