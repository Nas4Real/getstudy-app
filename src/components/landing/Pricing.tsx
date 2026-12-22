import React, { useState, useEffect, useRef } from 'react';
import { LazyMotion, MotionConfig, domMax, m, AnimatePresence } from 'framer-motion';
import {
  Check,
  ArrowRight,
  ChevronDown,
  Mail,
} from 'lucide-react';
import { PLAN_CATALOG } from '@/lib/plans/catalog';

interface PricingProps {
  onNavigateApp?: () => void;
  onOpenAuth?: (mode: 'signin' | 'signup') => void;
}

type BillingCycle = 'monthly' | 'yearly';

export const Pricing: React.FC<PricingProps> = ({ onNavigateApp, onOpenAuth }) => {
  const [billingCycle, setBillingCycle] = useState<BillingCycle>('yearly');
  const [openFaq, setOpenFaq] = useState<number | null>(null);

  const headerRef = useRef<HTMLDivElement>(null);
  const cardStarterRef = useRef<HTMLDivElement>(null);
  const cardProRef = useRef<HTMLDivElement>(null);
  const cardOrgRef = useRef<HTMLDivElement>(null);
  const faqRef = useRef<HTMLDivElement>(null);

  const [visibleHeader, setVisibleHeader] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia || typeof IntersectionObserver === 'undefined') return true;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  const [visibleCards, setVisibleCards] = useState<{ starter: boolean; pro: boolean; org: boolean }>(() => {
    if (typeof window === 'undefined' || !window.matchMedia || typeof IntersectionObserver === 'undefined') {
      return { starter: true, pro: true, org: true };
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    return { starter: reduced, pro: reduced, org: reduced };
  });

  const [visibleFaq, setVisibleFaq] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia || typeof IntersectionObserver === 'undefined') return true;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  // Reveal header & toggle when header enters viewport
  useEffect(() => {
    if (visibleHeader || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const el = headerRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleHeader(true);
          observer.disconnect();
        }
      },
      { rootMargin: '0px 0px -40px 0px', threshold: 0.1 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visibleHeader]);

  // Reveal cards when the cards actually enter the viewport (not when section top begins)
  useEffect(() => {
    if ((visibleCards.starter && visibleCards.pro && visibleCards.org) || typeof IntersectionObserver === 'undefined') {
      return;
    }

    const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 1024;

    const cards: [React.RefObject<HTMLDivElement | null>, keyof typeof visibleCards][] = [
      [cardStarterRef, 'starter'],
      [cardProRef, 'pro'],
      [cardOrgRef, 'org'],
    ];

    const observers: IntersectionObserver[] = [];

    cards.forEach(([ref, key]) => {
      const el = ref.current;
      if (!el || visibleCards[key]) return;

      const observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            if (isDesktop) {
              // On desktop (side-by-side row), reveal all cards together so staggered delays trigger in unison
              setVisibleCards({ starter: true, pro: true, org: true });
            } else {
              // On mobile (vertical stack), reveal each card as user scrolls to it
              setVisibleCards((prev) => ({ ...prev, [key]: true }));
            }
            observer.disconnect();
          }
        },
        { rootMargin: '0px 0px -60px 0px', threshold: 0.05 }
      );

      observer.observe(el);
      observers.push(observer);
    });

    return () => {
      observers.forEach((obs) => obs.disconnect());
    };
  }, [visibleCards]);

  useEffect(() => {
    if (visibleFaq || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const el = faqRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleFaq(true);
          observer.disconnect();
        }
      },
      { rootMargin: '0px 0px -40px 0px', threshold: 0.05 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visibleFaq]);

  const revealHeader = (delayClass: string) =>
    `transition-[opacity,transform,border-color,background-color] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${delayClass} ${
      visibleHeader ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-7'
    }`;

  const revealCard = (key: 'starter' | 'pro' | 'org', delayClass: string) =>
    `transition-[opacity,transform,border-color,background-color] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${delayClass} ${
      visibleCards[key] ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-7'
    }`;

  const revealFaq = (delayClass: string) =>
    `transition-[opacity,transform,border-color,background-color] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${delayClass} ${
      visibleFaq ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-7'
    }`;

  const renderStar = (colorClass: string = 'text-black', sizeClass: string = 'w-[17px] h-[17px] sm:w-[18px] sm:h-[18px]') => (
    <svg
      className={`${sizeClass} ${colorClass} fill-current shrink-0`}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path d="M12 2C12 7.5 16.5 12 22 12C16.5 12 12 16.5 12 22C12 16.5 7.5 12 2 12C7.5 12 12 7.5 12 2Z" />
    </svg>
  );

  const handleAction = () => {
    if (onOpenAuth) {
      onOpenAuth('signup');
    } else if (onNavigateApp) {
      onNavigateApp();
    }
  };

  const handleOrgContact = () => {
    const subject = encodeURIComponent('GetStudy Academic Organisation Deployment Inquiry');
    const body = encodeURIComponent(
      'Hello GetStudy Academic Team,\n\nI am interested in deploying GetStudy for our institution/department/cohort.\n\nInstitution/Organization:\nEstimated number of seats:\nPrimary contact name:\n\nThank you!'
    );
    window.location.href = `mailto:partnerships@getstudy.edu?subject=${subject}&body=${body}`;
  };

  const toggleFaq = (index: number) => {
    setOpenFaq(openFaq === index ? null : index);
  };

  const FAQ_ITEMS = [
    {
      question: 'Can I cancel or change my plan anytime?',
      answer:
        'Yes. There are no long-term contracts. You can upgrade, downgrade, or cancel your subscription at any time directly from your account settings with a single click.',
    },
    {
      question: 'Can I switch between monthly and yearly billing anytime?',
      answer:
        'Yes. You can toggle between monthly and annual billing at any point directly from your Settings. When upgrading to annual billing, any unused time on your current monthly plan is automatically credited toward your subscription.',
    },
    {
      question: 'How does the Campus & Organisations plan work for academic institutions and universities?',
      answer:
        'The Organisation tier provides custom volume seat provisioning for faculties, teaching assistants, and entire student cohorts. It unlocks shared tutorial (TD) problem vaults, institutional Single Sign-On (SAML/OAuth), and privacy-first cohort readiness metrics without intruding on individual personal notes.',
    },
    {
      question: 'Do you offer academic grants or financial hardship scholarships?',
      answer:
        'Yes. We believe rigorous academic tools should be accessible to every ambitious student. We provide sponsored Pro scholarships for qualified students experiencing financial hardship. Contact our academic desk to apply.',
    },
    {
      question: 'Is my coursework, formula notes, and schedule kept strictly private?',
      answer:
        'Strictly private. We never monetize student data or train public AI models on your uploaded lecture notes, problem sets, or private calendars. All data is securely encrypted at rest and in transit.',
    },
  ];

  return (
    <MotionConfig reducedMotion="user">
      <LazyMotion features={domMax} strict>
        <section
          id="pricing"
      className="relative w-full pt-32 pb-24 sm:pb-28 px-6 sm:px-10 bg-[#000000] border-t border-white/[0.06] overflow-hidden scroll-mt-20 font-jakarta"
      style={{ contentVisibility: 'auto', containIntrinsicSize: '1px 900px' }}
    >
      {/* Structural Architectural Grid Ambient Glow */}
      <div className="absolute inset-0 pointer-events-none opacity-[0.03]">
        <div
          className="w-full h-full"
          style={{
            backgroundImage: `
              linear-gradient(to right, rgba(255, 255, 255, 0.15) 1px, transparent 1px),
              linear-gradient(to bottom, rgba(255, 255, 255, 0.15) 1px, transparent 1px)
            `,
            backgroundSize: '80px 80px',
          }}
        />
      </div>

      <div className="max-w-7xl mx-auto relative z-10">
        {/* Section Header: Short, Direct, Objective, Premium */}
        <div ref={headerRef} className={`text-center max-w-4xl mx-auto mb-14 ${revealHeader('')}`}>
          <h2 className={`text-4xl sm:text-6xl md:text-7xl font-extrabold text-white tracking-tight leading-[1.05] mb-5 text-balance font-jakarta`}>
            Transparent academic pricing for{' '}
            <span className="font-serif italic font-normal text-yellow-300/90">every scale.</span>
          </h2>
          <p className="text-lg sm:text-2xl text-zinc-300 max-w-3xl mx-auto leading-relaxed font-sans font-normal text-pretty">
            Precision academic software engineered for ambitious STEM students, competitive exam cohorts, and higher-education institutions.
          </p>
        </div>

        {/* Monthly / Yearly Billing Toggle with Fluid Sliding Transition */}
        <div className={`flex items-center justify-center mb-16 pt-5 ${revealHeader('delay-75')}`}>
          <div
            role="tablist"
            aria-label="Billing frequency toggle"
            className="relative inline-flex items-center p-1.5 rounded-full bg-[#08080c] border border-white/[0.08] shadow-[inset_0_1px_0_0_rgba(255,255,255,0.06)]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={billingCycle === 'monthly'}
              onClick={() => setBillingCycle('monthly')}
              className="relative z-10 px-6 sm:px-8 py-3 rounded-full text-sm sm:text-base font-bold transition-colors duration-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
            >
              {billingCycle === 'monthly' && (
                <m.div
                  layoutId="billingCycleActivePill"
                  className="absolute inset-0 bg-white rounded-full shadow-md -z-10"
                  transition={{ type: 'spring', stiffness: 450, damping: 32 }}
                />
              )}
              <span
                className={`transition-colors duration-200 ${
                  billingCycle === 'monthly'
                    ? 'text-black font-extrabold'
                    : 'text-zinc-400 hover:text-white font-semibold'
                }`}
              >
                Monthly Billing
              </span>
            </button>

            <div className="relative inline-flex">
              {/* Floating Gold Sparkle Badge (Variant 2 - Elevated Behind Button) */}
              <div className="absolute -top-5 left-1/2 -translate-x-1/2 z-0 flex items-center gap-1 px-3 py-0.5 rounded-full bg-[#facc15] border border-yellow-200/90 text-black text-[11px] font-extrabold font-jakarta shadow-[0_4px_12px_rgba(0,0,0,0.65)] tracking-wider whitespace-nowrap uppercase pointer-events-none">
                <span>✦</span>
                <span>Academic Year</span>
              </div>

              <button
                type="button"
                role="tab"
                aria-selected={billingCycle === 'yearly'}
                onClick={() => setBillingCycle('yearly')}
                className="relative z-10 px-6 sm:px-8 py-3 rounded-full text-sm sm:text-base font-bold transition-colors duration-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
              >
                {billingCycle === 'yearly' && (
                  <m.div
                    layoutId="billingCycleActivePill"
                    className="absolute inset-0 bg-white rounded-full shadow-md -z-10"
                    transition={{ type: 'spring', stiffness: 450, damping: 32 }}
                  />
                )}
                <span
                  className={`transition-colors duration-200 ${
                    billingCycle === 'yearly'
                      ? 'text-black font-extrabold'
                      : 'text-zinc-400 hover:text-white font-semibold'
                  }`}
                >
                  Yearly Billing
                </span>
              </button>
            </div>
          </div>
        </div>

        {/* 3 Pillars Grid: Elevated Hero Layout */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-stretch mb-20 lg:pt-5">
          {/* ======================================================================= */}
          {/* PILLAR 1: STUDENT STARTER                                               */}
          {/* ======================================================================= */}
          <div ref={cardStarterRef} className={`h-full flex flex-col ${revealCard('starter', 'delay-75')}`}>
          <div className="relative h-full rounded-3xl bg-gradient-to-b from-white/[0.03] to-white/[0.01] bg-[#060609] border flex flex-col justify-between overflow-hidden group transition-[transform,box-shadow,border-color] duration-300 ease-out hover:-translate-y-1.5 p-8 sm:p-9 border-emerald-500/35 hover:border-emerald-400/60 shadow-[0_20px_50px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(52,211,153,0.18)] hover:shadow-[0_25px_60px_rgba(0,0,0,0.95)]">
            {/* Top-Right Tab with Curved Concave Notch - Flush to Border */}
            <div className="absolute -top-[1px] -right-[1px] z-20 pointer-events-none">
              <svg width="200" height="52" viewBox="0 0 200 52" fill="none" xmlns="http://www.w3.org/2000/svg">
                <defs>
                  <pattern id="hatch-solo" width="7" height="7" patternTransform="rotate(45 0 0)" patternUnits="userSpaceOnUse">
                    <line x1="0" y1="0" x2="0" y2="7" stroke="rgba(4, 120, 87, 0.14)" strokeWidth="0.8" />
                  </pattern>
                </defs>
                <path d="M 0 0 C 16 0 20 12 22 22 C 24 33 32 46 48 46 L 200 46 L 200 0 Z" fill="#34d399" />
                <path d="M 0 0 C 16 0 20 12 22 22 C 24 33 32 46 48 46 L 200 46 L 200 0 Z" fill="url(#hatch-solo)" />
              </svg>
              <div className="absolute top-[11px] right-4 flex items-center gap-2 text-black font-black text-[15px] sm:text-base font-jakarta tracking-tight">
                <AnimatePresence mode="wait">
                  <m.span
                    key={billingCycle}
                    initial={{ opacity: 0, y: 3 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -3 }}
                    transition={{ duration: 0.18 }}
                  >
                    {billingCycle === 'yearly' ? PLAN_CATALOG.starter.yearlySavingsLabel : PLAN_CATALOG.starter.monthlyBadgeLabel}
                  </m.span>
                </AnimatePresence>
                {renderStar('text-black')}
              </div>
            </div>

            <div className="flex-1 flex flex-col justify-between">
              <div>
                {/* Title */}
                <h3 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight mb-5 mt-1 font-jakarta">
                  Starter
                </h3>

                {/* Animated Pricing Row switching smoothly between Yearly & Monthly */}
                <div className="h-20 mb-6 flex items-center overflow-hidden">
                  <AnimatePresence mode="wait">
                    <m.div
                      key={billingCycle}
                      initial={{ opacity: 0, y: 10, filter: 'blur(4px)' }}
                      animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                      exit={{ opacity: 0, y: -10, filter: 'blur(4px)' }}
                      transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                      className="flex items-baseline gap-2.5"
                    >
                      {/* Strikethrough Price (shown on yearly) */}
                      {billingCycle === 'yearly' && (
                        <span className="text-4xl sm:text-5xl font-normal text-zinc-500 line-through decoration-zinc-500 decoration-2 mr-1">
                          {PLAN_CATALOG.starter.monthlyPrice}
                        </span>
                      )}
                      {/* Active Price - Clean White */}
                      <span className="text-5xl sm:text-6xl font-extrabold text-white tracking-tight font-jakarta">
                        {billingCycle === 'yearly' ? PLAN_CATALOG.starter.yearlyPrice : PLAN_CATALOG.starter.monthlyPrice}
                      </span>
                      <span className="text-sm sm:text-base font-semibold text-zinc-200 font-jakarta ml-1.5">
                        / month (USD)
                      </span>
                    </m.div>
                  </AnimatePresence>
                </div>

                {/* Description */}
                <p className="text-sm sm:text-base text-zinc-300 leading-relaxed font-sans mb-8 text-pretty">
                  Core AI study scheduling, formula capture, and daily revision tracking for STEM coursework.
                </p>

                {/* Feature Checklist */}
                <div className="space-y-4 mb-8 pt-6 border-t border-white/[0.08]">
                  <div className="text-xs font-jakarta font-extrabold text-zinc-200 uppercase tracking-wider flex items-center gap-1.5">
                    <span>Included Capabilities:</span>
                  </div>
                  <ul className="space-y-3.5 text-sm sm:text-[15px] text-zinc-200">
                    <li className="flex items-start gap-3">
                      <Check className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                      <span>Single-Timetable Engine & Conflict-Free Calendar</span>
                    </li>
                    <li className="flex items-start gap-3">
                      <Check className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                      <span>Course & Tutorial (TD) Task Board with Deadline Alerts</span>
                    </li>
                    <li className="flex items-start gap-3">
                      <Check className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                      <span>Formula KaTeX Flashcards with Spaced Repetition (SRS)</span>
                    </li>
                    <li className="flex items-start gap-3">
                      <Check className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                      <span>Exam Countdown Clocks & Target Revision Goals</span>
                    </li>
                    <li className="flex items-start gap-3">
                      <Check className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                      <span>Offline-First Encrypted Local Cache</span>
                    </li>
                  </ul>
                </div>
              </div>

              {/* Action Button: Start 3-Day Free Trial */}
              <button
                type="button"
                onClick={handleAction}
                className="w-full py-4 px-6 rounded-full text-sm font-bold text-white transition-[background-color,border-color,color,transform,opacity,box-shadow] cursor-pointer active:scale-95 flex items-center justify-center gap-2 mt-auto shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_1px_3px_rgba(0,0,0,0.5)] bg-[#121215] hover:bg-[#18181c] border border-emerald-500/35 hover:border-emerald-400/60 hover:text-emerald-200"
              >
                <span>Get Started</span>
                <ArrowRight className="w-4 h-4 text-zinc-400" />
              </button>
            </div>
          </div>
          </div>

          {/* ======================================================================= */}
          {/* PILLAR 2: SCHOLAR PRO (Elevated Hero Layout)                           */}
          {/* ======================================================================= */}
          <div ref={cardProRef} className={`h-full flex flex-col ${revealCard('pro', 'delay-150')}`}>
          <div className="relative h-full rounded-3xl bg-gradient-to-b from-white/[0.03] to-white/[0.01] bg-[#060609] border border-yellow-400/40 hover:border-yellow-400/70 p-8 sm:p-9 flex flex-col justify-between overflow-hidden group transition-[transform,box-shadow,border-color] duration-300 ease-out lg:-translate-y-4 shadow-[0_20px_50px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(250,204,21,0.18)] hover:shadow-[0_28px_60px_rgba(0,0,0,0.95)]">
            {/* Top-Right Tab with Curved Concave Notch - Flush to Border */}
            <div className="absolute -top-[1px] -right-[1px] z-20 pointer-events-none">
              <svg width="200" height="52" viewBox="0 0 200 52" fill="none" xmlns="http://www.w3.org/2000/svg">
                <defs>
                  <pattern id="hatch-pro-calm" width="6" height="6" patternTransform="rotate(45 0 0)" patternUnits="userSpaceOnUse">
                    <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(161, 98, 7, 0.22)" strokeWidth="0.8" />
                  </pattern>
                </defs>
                <path d="M 0 0 C 16 0 20 12 22 22 C 24 33 32 46 48 46 L 200 46 L 200 0 Z" fill="#facc15" />
                <path d="M 0 0 C 16 0 20 12 22 22 C 24 33 32 46 48 46 L 200 46 L 200 0 Z" fill="url(#hatch-pro-calm)" />
              </svg>
              <div className="absolute top-[11px] right-[18px] flex items-center gap-2 text-black font-black text-base sm:text-[17px] font-jakarta tracking-tight">
                <AnimatePresence mode="wait">
                  <m.span
                    key={billingCycle}
                    initial={{ opacity: 0, y: 3 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -3 }}
                    transition={{ duration: 0.18 }}
                  >
                    {billingCycle === 'yearly' ? PLAN_CATALOG.pro.yearlySavingsLabel : PLAN_CATALOG.pro.monthlyBadgeLabel}
                  </m.span>
                </AnimatePresence>
                {renderStar('text-black')}
              </div>
            </div>

            <div>
              {/* Title */}
              <h3 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight mb-5 mt-1 font-jakarta">
                Pro
              </h3>

              {/* Animated Pricing Row switching smoothly between Yearly & Monthly */}
              <div className="h-20 mb-6 flex items-center overflow-hidden">
                <AnimatePresence mode="wait">
                  <m.div
                    key={billingCycle}
                    initial={{ opacity: 0, y: 10, filter: 'blur(4px)' }}
                    animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                    exit={{ opacity: 0, y: -10, filter: 'blur(4px)' }}
                    transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                    className="flex items-baseline gap-2.5"
                  >
                    {/* Strikethrough Price (shown on yearly) */}
                    {billingCycle === 'yearly' && (
                      <span className="text-4xl sm:text-5xl font-normal text-zinc-500 line-through decoration-zinc-500 decoration-2 mr-1">
                        {PLAN_CATALOG.pro.monthlyPrice}
                      </span>
                    )}
                    {/* Active Price - Clean White */}
                    <span className="text-5xl sm:text-6xl font-extrabold text-white tracking-tight font-jakarta">
                      {billingCycle === 'yearly' ? PLAN_CATALOG.pro.yearlyPrice : PLAN_CATALOG.pro.monthlyPrice}
                    </span>
                    <span className="text-sm sm:text-base font-semibold text-zinc-200 font-jakarta ml-1.5">
                      / month (USD)
                    </span>
                  </m.div>
                </AnimatePresence>
              </div>

              {/* Description */}
              <p className="text-sm sm:text-base text-zinc-300 leading-relaxed font-sans mb-8 text-pretty">
                Autonomous AI study workflows, unlimited formula scanning, and advanced exam preparation.
              </p>

              {/* Feature Checklist */}
              <div className="space-y-4 mb-8 pt-6 border-t border-white/[0.08]">
                <div className="text-xs font-jakarta font-extrabold text-zinc-200 uppercase tracking-wider flex items-center gap-1.5">
                  <span>Everything in Starter, plus:</span>
                </div>
                <ul className="space-y-3.5 text-sm sm:text-[15px] text-zinc-200">
                  <li className="flex items-start gap-3">
                    <Check className="w-4 h-4 text-white shrink-0 mt-0.5" />
                    <span className="font-semibold text-white">
                      Autonomous AI Co-pilot with Direct Calendar Scheduling
                    </span>
                  </li>
                  <li className="flex items-start gap-3">
                    <Check className="w-4 h-4 text-white shrink-0 mt-0.5" />
                    <span className="font-semibold text-white">
                      Unlimited LaTeX / KaTeX Formula & Proof Extraction
                    </span>
                  </li>
                  <li className="flex items-start gap-3">
                    <Check className="w-4 h-4 text-[#facc15] shrink-0 mt-0.5" />
                    <span>Leitner Algorithmic Spaced Repetition & Retention Heatmaps</span>
                  </li>
                  <li className="flex items-start gap-3">
                    <Check className="w-4 h-4 text-[#facc15] shrink-0 mt-0.5" />
                    <span>Comprehensive Exam Preparation Vault with Mastery Scoring</span>
                  </li>
                  <li className="flex items-start gap-3">
                    <Check className="w-4 h-4 text-[#facc15] shrink-0 mt-0.5" />
                    <span>Multi-Device Instant Cloud Backup & CalDAV/PDF Export</span>
                  </li>
                  <li className="flex items-start gap-3">
                    <Check className="w-4 h-4 text-[#facc15] shrink-0 mt-0.5" />
                    <span>Priority Low-Latency Compute Queue for Formula Queries</span>
                  </li>
                </ul>
              </div>
            </div>

            {/* Action Button: Crisp White Button */}
            <button
              type="button"
              onClick={handleAction}
              className="w-full py-4 px-6 rounded-full text-sm font-extrabold text-black bg-white hover:bg-zinc-200 transition-[background-color,border-color,color,transform,opacity,box-shadow] cursor-pointer shadow-[0_2px_20px_rgba(255,255,255,0.18)] flex items-center justify-center gap-2 active:scale-95 mt-auto"
            >
              <span>Unlock Pro</span>
              <ArrowRight className="w-4 h-4 text-black" />
            </button>
          </div>
          </div>

          {/* ======================================================================= */}
          {/* PILLAR 3: ORGANISATIONS (Custom Contact, No Price, Monochrome Shell)   */}
          {/* ======================================================================= */}
          <div ref={cardOrgRef} className={`h-full flex flex-col ${revealCard('org', 'delay-225')}`}>
          <div className="relative h-full rounded-3xl bg-gradient-to-b from-white/[0.03] to-white/[0.01] bg-[#060609] border border-white/[0.08] hover:border-white/[0.16] p-8 sm:p-9 flex flex-col justify-between overflow-hidden shadow-[0_20px_50px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] group transition-[transform,box-shadow,border-color] duration-300 ease-out hover:-translate-y-1.5 hover:shadow-[0_25px_60px_rgba(0,0,0,0.95)]">
            {/* Top-Right Tab with Curved Concave Notch - Flush to Border */}
            <div className="absolute -top-[1px] -right-[1px] z-20 pointer-events-none">
              <svg width="200" height="52" viewBox="0 0 200 52" fill="none" xmlns="http://www.w3.org/2000/svg">
                <defs>
                  <pattern id="hatch-org" width="6" height="6" patternTransform="rotate(45 0 0)" patternUnits="userSpaceOnUse">
                    <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(255,255,255,0.06)" strokeWidth="0.8" />
                  </pattern>
                </defs>
                <path d="M 0 0 C 16 0 20 12 22 22 C 24 33 32 46 48 46 L 200 46 L 200 0 Z" fill="#0d0d12" />
                <path d="M 0 0 C 16 0 20 12 22 22 C 24 33 32 46 48 46 L 200 46 L 200 0 Z" fill="url(#hatch-org)" />
                <path d="M 0 0 C 16 0 20 12 22 22 C 24 33 32 46 48 46 L 200 46" stroke="rgba(255,255,255,0.12)" strokeWidth="1" />
              </svg>
              <div className="absolute top-[11px] right-4 flex items-center gap-2 text-white font-extrabold text-base sm:text-[16.5px] font-jakarta tracking-tight">
                <span>Institutional</span>
                {renderStar('text-white')}
              </div>
            </div>

            <div className="flex-1 flex flex-col justify-between">
              <div>
                {/* Title */}
                <h3 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight mb-5 mt-1 font-jakarta">
                  Organisations
                </h3>

                {/* Custom Pricing Row (No Price Numbers, Quote/Contact Based) */}
                <div className="h-20 mb-6 flex items-center">
                  <div className="flex items-baseline gap-2.5">
                    <span className="text-4xl sm:text-5xl font-extrabold text-white tracking-tight font-jakarta">
                      Custom
                    </span>
                    <span className="text-xs sm:text-sm font-mono text-zinc-300 font-semibold tracking-wide uppercase px-2 py-0.5 rounded-full bg-white/[0.06] border border-white/10">
                      Annual License
                    </span>
                  </div>
                </div>

                {/* Description */}
                <p className="text-sm sm:text-base text-zinc-300 leading-relaxed font-sans mb-8 text-pretty">
                  Institutional deployment for university faculties, study groups, and exam prep organizations.
                </p>

                {/* Feature Checklist */}
                <div className="space-y-4 mb-8 pt-6 border-t border-white/[0.08]">
                  <div className="text-xs font-jakarta font-extrabold text-zinc-200 uppercase tracking-wider flex items-center gap-1.5">
                    <span>Everything in Pro, plus:</span>
                  </div>
                  <ul className="space-y-3.5 text-sm sm:text-[15px] text-zinc-200">
                    <li className="flex items-start gap-3">
                      <Check className="w-4 h-4 text-white shrink-0 mt-0.5" />
                      <span className="font-semibold text-white">
                        Centralized Cohort Management & Custom Seat Provisioning
                      </span>
                    </li>
                    <li className="flex items-start gap-3">
                      <Check className="w-4 h-4 text-white shrink-0 mt-0.5" />
                      <span>Shared Departmental Tutorial (TD) Problem Vaults</span>
                    </li>
                    <li className="flex items-start gap-3">
                      <Check className="w-4 h-4 text-white shrink-0 mt-0.5" />
                      <span>Institutional Single Sign-On (SAML, Google, Microsoft Entra)</span>
                    </li>
                    <li className="flex items-start gap-3">
                      <Check className="w-4 h-4 text-white shrink-0 mt-0.5" />
                      <span>Professor & TA Coursework Broadcast Feeds</span>
                    </li>
                    <li className="flex items-start gap-3">
                      <Check className="w-4 h-4 text-white shrink-0 mt-0.5" />
                      <span>Cohort Mastery Analytics (Privacy-Preserving Readiness Scores)</span>
                    </li>
                    <li className="flex items-start gap-3">
                      <Check className="w-4 h-4 text-white shrink-0 mt-0.5" />
                      <span>FERPA & GDPR Compliant Data Privacy Architecture</span>
                    </li>
                    <li className="flex items-start gap-3">
                      <Check className="w-4 h-4 text-white shrink-0 mt-0.5" />
                      <span>Dedicated Institutional Onboarding Specialist & 99.9% Uptime SLA</span>
                    </li>
                  </ul>
                </div>
              </div>

              {/* Action Button: Contact Sales / Partnerships */}
              <button
                type="button"
                onClick={handleOrgContact}
                className="w-full py-4 px-6 rounded-full text-sm font-bold text-white bg-[#121215] hover:bg-[#18181c] border border-white/[0.09] hover:border-white/20 transition-[background-color,border-color,color,transform,opacity,box-shadow] cursor-pointer active:scale-95 flex items-center justify-center gap-2 mt-auto shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_1px_3px_rgba(0,0,0,0.5)]"
              >
                <Mail className="w-4 h-4 text-zinc-400" />
                <span>Contact Academic Team</span>
              </button>
            </div>
          </div>
          </div>
        </div>

        {/* Frequently Asked Questions Accordion */}
        <div ref={faqRef} className="max-w-4xl mx-auto">
          <h3 className={`text-3xl sm:text-4xl font-extrabold text-white text-center mb-10 font-jakarta tracking-tight ${revealFaq('')}`}>
            Frequently Asked Questions
          </h3>

          <div className={`space-y-4 ${revealFaq('delay-75')}`}>
            {FAQ_ITEMS.map((item, index) => {
              const isOpen = openFaq === index;
              return (
                <div
                  key={index}
                  className="rounded-2xl border border-white/[0.08] bg-[#060609] overflow-hidden transition-colors shadow-[inset_0_1px_0_0_rgba(255,255,255,0.04)]"
                >
                  <button
                    type="button"
                    onClick={() => toggleFaq(index)}
                    aria-expanded={isOpen}
                    className="w-full py-6 px-7 text-left flex items-center justify-between gap-4 cursor-pointer hover:bg-white/[0.02] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
                  >
                    <span className="text-base sm:text-lg font-bold text-white font-jakarta">
                      {item.question}
                    </span>
                    <ChevronDown
                      className={`w-5 h-5 text-zinc-400 shrink-0 transition-transform duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
                        isOpen ? 'rotate-180 text-white' : ''
                      }`}
                    />
                  </button>

                  <AnimatePresence initial={false}>
                    {isOpen && (
                      <m.div
                        key={`faq-content-${index}`}
                        initial={{ height: 0, opacity: 0 }}
                        animate={{
                          height: 'auto',
                          opacity: 1,
                          transition: {
                            height: { duration: 0.28, ease: [0.16, 1, 0.3, 1] },
                            opacity: { duration: 0.2, delay: 0.05, ease: 'easeOut' },
                          },
                        }}
                        exit={{
                          height: 0,
                          opacity: 0,
                          transition: {
                            height: { duration: 0.22, ease: [0.16, 1, 0.3, 1] },
                            opacity: { duration: 0.15, ease: 'easeIn' },
                          },
                        }}
                        className="overflow-hidden"
                      >
                        <div className="px-7 pb-6 pt-2 text-base sm:text-[17px] text-zinc-300 leading-relaxed font-sans border-t border-white/[0.06]">
                          {item.answer}
                        </div>
                      </m.div>
                    )}
                  </AnimatePresence>
                </div>
              );
            })}
          </div>

          <div className={`text-center mt-14 ${revealFaq('delay-150')}`}>
            <p className="text-base text-zinc-400 font-sans">
              Need custom cohort provisioning for your university department or prep school?{' '}
              <button
                type="button"
                onClick={handleOrgContact}
                className="text-white underline hover:text-zinc-200 font-bold cursor-pointer ml-1"
              >
                Speak with our Academic Team
              </button>
            </p>
          </div>
        </div>
      </div>
        </section>
      </LazyMotion>
    </MotionConfig>
  );
};

export default Pricing;
