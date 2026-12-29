'use client';

import React, { useMemo, useState, lazy, Suspense, memo } from 'react';
import { Check, Copy } from 'lucide-react';
import {
  tokenizeRichMarkdownBlocks,
  tokenizeRichMathText,
  type RichInlineToken,
  type RichMarkdownBlock,
  type RichMathToken,
} from './rich-text-scanner';

const loadKatexEngine = () => import('./LatexMathEngine');
const LazyLatexMathEngine = lazy(loadKatexEngine);

export function preloadKatex(): void {
  void loadKatexEngine();
}

interface LatexMathProps {
  math: string;
  displayMode?: boolean;
  className?: string;
}

export const LatexMath: React.FC<LatexMathProps> = memo(
  function LatexMath({ math, displayMode = false, className = '' }: LatexMathProps) {
    return (
      <bdi dir="ltr" className={displayMode ? 'block' : 'inline'}>
        <Suspense fallback={<span className={`inline-math-container ${className}`}>{math}</span>}>
          <LazyLatexMathEngine math={math} displayMode={displayMode} className={className} />
        </Suspense>
      </bdi>
    );
  },
);

const CodeFenceBlock: React.FC<{ readonly language: string; readonly code: string }> = memo(
  function CodeFenceBlock({ language, code }) {
    const [copied, setCopied] = useState(false);

    async function handleCopy() {
      try {
        await navigator.clipboard.writeText(code);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      } catch {
        // Clipboard unavailable
      }
    }

    return (
      <div
        dir="ltr"
        className="my-3 overflow-hidden rounded-xl border border-white/[0.12] bg-black text-left"
      >
        <div className="flex items-center justify-between border-b border-white/[0.08] bg-white/[0.03] px-3.5 py-1.5 text-[12px] font-mono text-zinc-400">
          <span className="uppercase tracking-wider">{language || 'code'}</span>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-zinc-300 hover:bg-white/[0.08] hover:text-white transition-colors cursor-pointer"
            aria-label="Copy code"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                <span className="text-emerald-300">Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
        <pre className="overflow-x-auto p-4 text-[14.5px] leading-[1.6] font-mono text-zinc-100">
          <code>{code}</code>
        </pre>
      </div>
    );
  },
);

function renderInlineTokens(tokens: readonly RichInlineToken[], keyPrefix: string): React.ReactNode {
  return tokens.map((tok, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (tok.type) {
      case 'text':
        return <React.Fragment key={key}>{tok.value}</React.Fragment>;
      case 'inline_math':
        return (
          <LatexMath
            key={key}
            math={tok.value}
            displayMode={false}
            className="mx-[1px] align-baseline"
          />
        );
      case 'display_math':
        return (
          <LatexMath
            key={key}
            math={tok.value}
            displayMode
            className="my-2 block"
          />
        );
      case 'inline_code':
        return (
          <code
            key={key}
            dir="ltr"
            className="mx-[1px] rounded-md border border-white/[0.12] bg-white/[0.07] px-1.5 py-[1px] font-mono text-[0.88em] text-zinc-100"
          >
            {tok.value}
          </code>
        );
      case 'bold':
        return (
          <strong key={key} className="font-bold text-white">
            {renderInlineTokens(tok.children, `${key}-b`)}
          </strong>
        );
      case 'italic':
        return (
          <em key={key} className="italic text-zinc-100">
            {renderInlineTokens(tok.children, `${key}-i`)}
          </em>
        );
    }
  });
}

const HAS_RICH_TOKEN_RE = /\$|\\\(|\\\[|[*`]/;

interface RichMathTextProps {
  text: string;
  className?: string;
}

/**
 * Renders prose containing LaTeX math, inline code, fenced code blocks, bold, and strict italic
 * via a zero-dependency linear O(N) non-backtracking scanner. Pure React elements, zero raw HTML,
 * RTL-safe (`dir="auto"`) with explicit LTR isolation on math and code.
 */
export const RichMathText: React.FC<RichMathTextProps> = memo(function RichMathText({
  text,
  className = '',
}: RichMathTextProps) {
  const hasRich = Boolean(text) && HAS_RICH_TOKEN_RE.test(text);

  const tokens = useMemo<readonly RichMathToken[] | null>(() => {
    if (!text || !hasRich) return null;
    return tokenizeRichMathText(text);
  }, [text, hasRich]);

  if (!tokens) {
    return (
      <span dir="auto" className={className}>
        {text}
      </span>
    );
  }

  return (
    <span dir="auto" className={className}>
      {tokens.map((tok, idx) => {
        if (tok.type === 'code_block') {
          return <CodeFenceBlock key={`cb-${idx}`} language={tok.language} code={tok.value} />;
        }
        return <React.Fragment key={`in-${idx}`}>{renderInlineTokens([tok], `t-${idx}`)}</React.Fragment>;
      })}
    </span>
  );
});

/**
 * Safe block-level Markdown + LaTeX + fenced-code renderer for AI tutor `text_block`s (Q4).
 * Renders headings, bullet lists, numbered lists, paragraphs, and code blocks as pure React
 * elements with zero raw HTML, zero auto external images, and RTL-safe `dir="auto"`.
 */
export const RichTutorMarkdown: React.FC<RichMathTextProps> = memo(function RichTutorMarkdown({
  text,
  className = '',
}: RichMathTextProps) {
  const blocks = useMemo<readonly RichMarkdownBlock[]>(
    () => (text ? tokenizeRichMarkdownBlocks(text) : []),
    [text],
  );

  if (blocks.length === 0) return null;

  return (
    <div dir="auto" className={`space-y-3 ${className}`}>
      {blocks.map((blk, idx) => {
        const key = `md-${idx}`;
        switch (blk.type) {
          case 'code_block':
            return <CodeFenceBlock key={key} language={blk.language} code={blk.value} />;
          case 'heading': {
            const headingCls =
              blk.level === 2
                ? 'text-[18.5px] font-bold text-white tracking-tight pt-1'
                : 'text-[16.5px] font-semibold text-zinc-100 pt-0.5';
            return (
              <h3 key={key} className={headingCls}>
                {renderInlineTokens(blk.tokens, `${key}-h`)}
              </h3>
            );
          }
          case 'ul':
            return (
              <ul key={key} className="list-disc ps-5 space-y-1.5 text-zinc-100">
                {blk.items.map((item, iIdx) => (
                  <li key={`${key}-li-${iIdx}`} className="leading-[1.68]">
                    {renderInlineTokens(item, `${key}-li-${iIdx}`)}
                  </li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={key} start={blk.start} className="list-decimal ps-5 space-y-2 text-zinc-100">
                {blk.items.map((item, iIdx) => (
                  <li key={`${key}-ol-${iIdx}`} className="leading-[1.68]">
                    {renderInlineTokens(item, `${key}-ol-${iIdx}`)}
                  </li>
                ))}
              </ol>
            );
          case 'paragraph':
            return (
              <p key={key} className="leading-[1.72] whitespace-pre-line">
                {renderInlineTokens(blk.tokens, `${key}-p`)}
              </p>
            );
        }
      })}
    </div>
  );
});
