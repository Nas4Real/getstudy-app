import React from 'react';

const JAKARTA_FONT = '"Plus Jakarta Sans", sans-serif';

export const AlulaFooter: React.FC = React.memo(() => {
  return (
    <footer
      className="relative w-full border-t border-white/[0.08] bg-black pt-14 sm:pt-16 pb-8 sm:pb-10 px-6 sm:px-12 md:px-16 text-zinc-400 font-jakarta selection:bg-white/20"
      style={{ fontFamily: JAKARTA_FONT, contentVisibility: 'auto', containIntrinsicSize: '1px 200px' }}
    >
      {/* Top subtle monochrome specular highlight */}
      <div className="absolute top-0 inset-x-0 h-px bg-gradient-to-r from-transparent via-white/15 to-transparent pointer-events-none" />

      <div className="max-w-7xl mx-auto flex flex-col gap-10 sm:gap-12 font-jakarta">
        {/* Top Tier: Brand Statement & Columns */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-8 md:gap-12">
          {/* Brand Bio (5 cols) */}
          <div className="md:col-span-5 flex flex-col gap-4 text-center md:text-left items-center md:items-start">
            <div className="flex items-center gap-2.5">
              <span className="font-extrabold text-white text-2xl sm:text-3xl tracking-tight font-jakarta">
                GetStudy
              </span>
              <span className="text-white text-xl sm:text-2xl font-serif select-none">
                ✦
              </span>
            </div>
            <p className="text-base sm:text-[17px] text-zinc-400 leading-relaxed max-w-md font-normal font-jakarta">
              The autonomous cognitive second brain for students and researchers.
              Synchronize memory, schedule, and coursework in one unified flow.
            </p>
          </div>

          {/* Directory Columns (7 cols) */}
          <div className="md:col-span-7 grid grid-cols-3 gap-6 sm:gap-12 text-left">
            {/* Col 1: Product */}
            <div className="flex flex-col gap-4">
              <span className="text-[14.5px] sm:text-[15.5px] font-black uppercase tracking-wider text-white font-jakarta">
                Product
              </span>
              <div className="flex flex-col gap-3 sm:gap-3.5 text-base sm:text-[16.5px] text-zinc-400 font-medium font-jakarta">
                <a href="#features" className="hover:text-white transition-colors duration-150">
                  Features
                </a>
                <a href="#ai-copilot" className="hover:text-white transition-colors duration-150">
                  AI Copilot
                </a>
                <a href="#workflow" className="hover:text-white transition-colors duration-150">
                  Workflow
                </a>
                <a href="#pricing" className="hover:text-white transition-colors duration-150">
                  Pricing
                </a>
              </div>
            </div>

            {/* Col 2: Legal & Trust */}
            <div className="flex flex-col gap-4">
              <span className="text-[14.5px] sm:text-[15.5px] font-black uppercase tracking-wider text-white font-jakarta">
                Legal
              </span>
              <div className="flex flex-col gap-3 sm:gap-3.5 text-base sm:text-[16.5px] text-zinc-500 font-medium font-jakarta">
                <span>Privacy Policy</span>
                <span>Terms of Service</span>
                <span>Data Security</span>
              </div>
            </div>

            {/* Col 3: Resources */}
            <div className="flex flex-col gap-4">
              <span className="text-[14.5px] sm:text-[15.5px] font-black uppercase tracking-wider text-white font-jakarta">
                Resources
              </span>
              <div className="flex flex-col gap-3 sm:gap-3.5 text-base sm:text-[16.5px] text-zinc-400 font-medium font-jakarta">
                <a href="#features" className="hover:text-white transition-colors duration-150">
                  Overview
                </a>
                <a href="#pricing" className="hover:text-white transition-colors duration-150">
                  Academic Plans
                </a>
                <a
                  href="mailto:support@getstudy.edu"
                  className="hover:text-white transition-colors duration-150"
                >
                  Contact Support
                </a>
              </div>
            </div>
          </div>
        </div>

        {/* Bottom Tier: Baseline Bar (Resting directly at bottom, clean & elegant) */}
        <div className="pt-6 sm:pt-8 border-t border-white/[0.08] flex flex-col sm:flex-row items-center justify-between gap-4 font-jakarta">
          <span className="text-[14px] sm:text-[15px] text-zinc-400 font-normal">
            © {new Date().getFullYear()} GetStudy Inc. All rights reserved.
          </span>
          <p className="text-[15px] sm:text-[16.5px] tracking-tight">
            <span className="text-white font-bold">Engineered for</span>{' '}
            <span className="font-serif italic font-bold text-[#facc15] text-[17.5px] sm:text-[19.5px] tracking-normal drop-shadow-[0_2px_14px_rgba(250,204,21,0.35)]">
              deep focus
            </span>{' '}
            <span className="text-white font-bold">&amp;</span>{' '}
            <span className="font-serif italic font-bold text-[#facc15] text-[17.5px] sm:text-[19.5px] tracking-normal drop-shadow-[0_2px_14px_rgba(250,204,21,0.35)]">
              rigorous academics.
            </span>
          </p>
        </div>
      </div>
    </footer>
  );
});

AlulaFooter.displayName = 'AlulaFooter';
export default AlulaFooter;
