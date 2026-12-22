import React, { useMemo, lazy, Suspense, memo } from 'react';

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
  }
);

interface RichMathTextProps {
  text: string;
  className?: string;
}

const HAS_MATH_RE = /\$|\\\(|\\\[/;

/**
 * Renders prose containing inline ($...$ or \(...\)) or display ($$...$$ or \[...\]) LaTeX segments
 * with native KaTeX typesetting while preserving plain text with zero KaTeX bundle overhead.
 */
export const RichMathText: React.FC<RichMathTextProps> = memo(function RichMathText({ text, className = '' }: RichMathTextProps) {
  const hasMath = Boolean(text) && HAS_MATH_RE.test(text);

  const segments = useMemo(() => {
    if (!text || !hasMath) return null;
    const segmentRe = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\$[^$\n]+?\$|\\\([\s\S]+?\\\))/g;
    const parts: { type: 'text' | 'inline' | 'display'; value: string }[] = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = segmentRe.exec(text)) !== null) {
      if (match.index > lastIndex) {
        parts.push({ type: 'text', value: text.slice(lastIndex, match.index) });
      }
      const token = match[0];
      if (token.startsWith('$$') && token.endsWith('$$')) {
        parts.push({ type: 'display', value: token.slice(2, -2).trim() });
      } else if (token.startsWith('\\[') && token.endsWith('\\]')) {
        parts.push({ type: 'display', value: token.slice(2, -2).trim() });
      } else if (token.startsWith('\\(') && token.endsWith('\\)')) {
        parts.push({ type: 'inline', value: token.slice(2, -2).trim() });
      } else if (token.startsWith('$') && token.endsWith('$')) {
        parts.push({ type: 'inline', value: token.slice(1, -1).trim() });
      }
      lastIndex = segmentRe.lastIndex;
    }

    if (lastIndex < text.length) {
      parts.push({ type: 'text', value: text.slice(lastIndex) });
    }

    return parts;
  }, [text, hasMath]);

  if (!segments) {
    return (
      <span dir="auto" className={className}>
        {text}
      </span>
    );
  }

  return (
    <span dir="auto" className={className}>
      {segments.map((seg, idx) => {
        if (seg.type === 'text') {
          return <React.Fragment key={idx}>{seg.value}</React.Fragment>;
        }
        return (
          <LatexMath
            key={idx}
            math={seg.value}
            displayMode={seg.type === 'display'}
            className={seg.type === 'inline' ? 'mx-[1px] align-baseline' : 'my-2 block'}
          />
        );
      })}
    </span>
  );
});
