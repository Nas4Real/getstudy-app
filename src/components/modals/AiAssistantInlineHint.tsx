import React from 'react';
import Link from 'next/link';
import { ArrowUpRight, Sparkles } from 'lucide-react';
import { FOCUS_RING } from '../common/uiTokens';

interface AiAssistantInlineHintProps {
  /** Text rendered immediately before the clickable "AI Assistant" link. */
  readonly prefix: string;
  /** Optional trailing punctuation or text rendered after the link. Defaults to ".". */
  readonly suffix?: string;
  /** Called when the user clicks the link (e.g. to close the modal). */
  readonly onNavigate?: () => void;
}

export const AiAssistantInlineHint: React.FC<AiAssistantInlineHintProps> = ({
  prefix,
  suffix = '.',
  onNavigate,
}) => (
  <div className="px-6 py-3 border-t border-white/[0.08] flex items-center gap-2.5 text-[13.5px] font-medium text-zinc-300 shrink-0">
    <Sparkles className="w-4 h-4 text-[#facc15] shrink-0" aria-hidden="true" />
    <p className="leading-snug">
      {prefix}{' '}
      <Link
        href="/ai-assistant"
        onClick={onNavigate}
        className={`inline-flex items-center gap-0.5 font-bold text-white underline underline-offset-4 decoration-white/35 hover:text-[#facc15] hover:decoration-[#facc15] transition-colors rounded-sm ${FOCUS_RING}`}
      >
        <span>AI Assistant</span>
        <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      </Link>
      {suffix}
    </p>
  </div>
);
