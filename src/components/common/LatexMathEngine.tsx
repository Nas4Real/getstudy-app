import React, { useMemo, memo } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { KATEX_SAFE_OPTIONS, validateSafeLatexInput } from '@/lib/security/math-render-safety';

export interface LatexMathEngineProps {
  math: string;
  displayMode?: boolean;
  className?: string;
}

const MAX_CACHE_ENTRIES = 500;
const katexRenderCache = new Map<string, string>();

/**
 * Normalizes mathematical formulas that may contain mixed Unicode, fractions, or plain ASCII
 * into clean standard LaTeX for KaTeX.
 */
function normalizeLatex(input: string): string {
  if (!input) return '';
  let s = input.trim();

  s = s.replace(/→/g, '\\to ');
  s = s.replace(/∑/g, '\\sum ');
  s = s.replace(/∫/g, '\\int ');
  s = s.replace(/∞/g, '\\infty ');
  s = s.replace(/⇔/g, '\\iff ');
  s = s.replace(/⇒/g, '\\implies ');
  s = s.replace(/≤/g, '\\le ');
  s = s.replace(/≥/g, '\\ge ');
  s = s.replace(/·/g, '\\cdot ');
  s = s.replace(/α/g, '\\alpha ');
  s = s.replace(/β/g, '\\beta ');
  s = s.replace(/λ/g, '\\lambda ');
  s = s.replace(/μ/g, '\\mu ');
  s = s.replace(/γ/g, '\\gamma ');

  s = s.replace(/(^|[^\\a-zA-Z])lim_\{/g, '$1\\lim_{');
  s = s.replace(/(^|[^\\a-zA-Z])dim\(/g, '$1\\dim(');
  s = s.replace(/(^|[^\\a-zA-Z])ker\(/g, '$1\\ker(');
  s = s.replace(/(^|[^\\a-zA-Z])max\(/g, '$1\\max(');

  s = s.replace(/\|\|/g, '\\|');

  return s;
}

function renderKatexCached(math: string, displayMode: boolean): string | null {
  const rawSafety = validateSafeLatexInput(math);
  if (!rawSafety.safe) return null;

  const cacheKey = `${displayMode ? 'D' : 'I'}:${math}`;
  const cached = katexRenderCache.get(cacheKey);
  if (cached !== undefined) return cached;

  // Validate post-normalization string too so 1-char Unicode -> TeX macro expansion
  // cannot bypass MAX_MATH_INPUT_CHARS (4,000) or safety rules (#22).
  const normalized = normalizeLatex(math);
  const normalizedSafety = validateSafeLatexInput(normalized);
  if (!normalizedSafety.safe) return null;

  let html: string;
  try {
    html = katex.renderToString(normalized, {
      ...KATEX_SAFE_OPTIONS,
      displayMode,
    });
  } catch {
    return null;
  }

  if (katexRenderCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = katexRenderCache.keys().next().value;
    if (oldestKey !== undefined) {
      katexRenderCache.delete(oldestKey);
    }
  }
  katexRenderCache.set(cacheKey, html);
  return html;
}

const LatexMathEngineComponent: React.FC<LatexMathEngineProps> = ({
  math,
  displayMode = false,
  className = '',
}) => {
  const html = useMemo(() => renderKatexCached(math, displayMode), [math, displayMode]);
  if (html === null) {
    return <span className={`inline-math-container select-text ${className}`}>{math}</span>;
  }

  return (
    <span
      className={`inline-math-container select-text ${className}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
};

export const LatexMathEngine = memo(LatexMathEngineComponent);
export default LatexMathEngine;
