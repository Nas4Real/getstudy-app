'use client';

import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  Download,
  Eye,
  FileCode2,
  FileSpreadsheet,
  FileText,
  MapPin,
  Maximize2,
  Minimize2,
  Table2,
  Terminal,
  WrapText,
} from 'lucide-react';
import type { WorkspaceGeneratedFile } from '@/lib/workspace-assistant/types';
import { FOCUS_RING, NUMERAL_STYLE, PRIMARY_PILL, SECONDARY_PILL } from '../common/uiTokens';

const MAX_HIGHLIGHT_LINE_CHARS = 600;
const MAX_RAW_PREVIEW_CHARS = 24_000;
const MAX_RAW_PREVIEW_LINES = 400;

interface LangMeta {
  readonly label: string;
  readonly ext: string;
  readonly mime: string;
  readonly family: 'json' | 'c' | 'python' | 'js' | 'sql' | 'shell' | 'markup' | 'plain';
}

const LANG_EXT: Readonly<Record<string, LangMeta>> = {
  json: { label: 'JSON', ext: 'json', mime: 'application/json;charset=utf-8', family: 'json' },
  csv: { label: 'CSV', ext: 'csv', mime: 'text/csv;charset=utf-8', family: 'plain' },
  ics: { label: 'ICS Calendar', ext: 'ics', mime: 'text/calendar;charset=utf-8', family: 'plain' },
  ical: { label: 'ICS Calendar', ext: 'ics', mime: 'text/calendar;charset=utf-8', family: 'plain' },
  c: { label: 'C', ext: 'c', mime: 'text/plain;charset=utf-8', family: 'c' },
  cpp: { label: 'C++', ext: 'cpp', mime: 'text/plain;charset=utf-8', family: 'c' },
  'c++': { label: 'C++', ext: 'cpp', mime: 'text/plain;charset=utf-8', family: 'c' },
  h: { label: 'C Header', ext: 'h', mime: 'text/plain;charset=utf-8', family: 'c' },
  java: { label: 'Java', ext: 'java', mime: 'text/plain;charset=utf-8', family: 'c' },
  py: { label: 'Python', ext: 'py', mime: 'text/plain;charset=utf-8', family: 'python' },
  python: { label: 'Python', ext: 'py', mime: 'text/plain;charset=utf-8', family: 'python' },
  ts: { label: 'TypeScript', ext: 'ts', mime: 'text/plain;charset=utf-8', family: 'js' },
  typescript: { label: 'TypeScript', ext: 'ts', mime: 'text/plain;charset=utf-8', family: 'js' },
  tsx: { label: 'TSX', ext: 'tsx', mime: 'text/plain;charset=utf-8', family: 'js' },
  js: { label: 'JavaScript', ext: 'js', mime: 'text/plain;charset=utf-8', family: 'js' },
  javascript: { label: 'JavaScript', ext: 'js', mime: 'text/plain;charset=utf-8', family: 'js' },
  jsx: { label: 'JSX', ext: 'jsx', mime: 'text/plain;charset=utf-8', family: 'js' },
  sql: { label: 'SQL', ext: 'sql', mime: 'text/plain;charset=utf-8', family: 'sql' },
  html: { label: 'HTML', ext: 'html', mime: 'text/html;charset=utf-8', family: 'markup' },
  css: { label: 'CSS', ext: 'css', mime: 'text/css;charset=utf-8', family: 'markup' },
  bash: { label: 'Bash', ext: 'sh', mime: 'text/plain;charset=utf-8', family: 'shell' },
  sh: { label: 'Shell', ext: 'sh', mime: 'text/plain;charset=utf-8', family: 'shell' },
  zsh: { label: 'Shell', ext: 'sh', mime: 'text/plain;charset=utf-8', family: 'shell' },
  powershell: { label: 'PowerShell', ext: 'ps1', mime: 'text/plain;charset=utf-8', family: 'shell' },
  md: { label: 'Markdown', ext: 'md', mime: 'text/markdown;charset=utf-8', family: 'plain' },
  markdown: { label: 'Markdown', ext: 'md', mime: 'text/markdown;charset=utf-8', family: 'plain' },
  tex: { label: 'LaTeX', ext: 'tex', mime: 'text/plain;charset=utf-8', family: 'plain' },
  yaml: { label: 'YAML', ext: 'yaml', mime: 'text/plain;charset=utf-8', family: 'plain' },
  yml: { label: 'YAML', ext: 'yml', mime: 'text/plain;charset=utf-8', family: 'plain' },
  xml: { label: 'XML', ext: 'xml', mime: 'application/xml;charset=utf-8', family: 'markup' },
  txt: { label: 'Text', ext: 'txt', mime: 'text/plain;charset=utf-8', family: 'plain' },
};

const KEYWORDS_BY_FAMILY: Readonly<Record<string, ReadonlySet<string>>> = {
  c: new Set([
    'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum',
    'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long', 'register', 'return', 'short',
    'signed', 'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile',
    'while', 'bool', 'true', 'false', 'NULL', 'nullptr', 'size_t', 'class', 'public', 'private', 'new', 'delete',
  ]),
  python: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else',
    'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'None',
    'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield',
  ]),
  js: new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do',
    'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'import', 'in',
    'instanceof', 'interface', 'let', 'new', 'null', 'of', 'readonly', 'return', 'static', 'super', 'switch',
    'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while',
  ]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'JOIN', 'LEFT',
    'RIGHT', 'INNER', 'ON', 'AS', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'AND', 'OR', 'NOT',
    'NULL', 'IS', 'IN', 'EXISTS', 'CREATE', 'TABLE', 'ALTER', 'DROP', 'PRIMARY', 'KEY', 'TRUE', 'FALSE',
  ]),
  shell: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case', 'esac', 'function',
    'return', 'exit', 'export', 'local', 'echo', 'cd', 'pwd', 'set',
  ]),
};

export function triggerBlobDownload(fileName: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function useCopyFeedback(): { readonly copied: boolean; readonly copyText: (text: string) => Promise<void> } {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      if (timerRef.current) clearTimeout(timerRef.current);
      setCopied(true);
      timerRef.current = setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1800);
    } catch {
      // Clipboard unavailable
    }
  }

  return { copied, copyText };
}

function renderInlineMarkdown(text: string): ReactNode[] {
  // Safe React-only inline formatter: `code`, **bold**, *italic* (no dangerouslySetInnerHTML)
  const nodes: ReactNode[] = [];
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={key++}
          className="rounded-md border border-white/[0.10] bg-white/[0.06] px-1.5 py-0.5 font-mono text-[13px] text-sky-200"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={key++} className="font-semibold text-white">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={key++} className="italic text-zinc-200">
          {token.slice(1, -1)}
        </em>,
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function highlightJsonLine(line: string): ReactNode {
  if (line.length > MAX_HIGHLIGHT_LINE_CHARS) return line;
  const parts: ReactNode[] = [];
  // Allowing (?:"|$) guarantees linear-time scanning even on unclosed escaped quotes
  const re = /("(?:\\.|[^"\\])*(?:"|$))(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) parts.push(line.slice(last, m.index));
    if (m[1] !== undefined) {
      if (m[2] !== undefined) {
        parts.push(<span key={k++} className="text-sky-300">{m[1]}</span>);
        parts.push(m[2]);
      } else {
        parts.push(<span key={k++} className="text-emerald-300">{m[1]}</span>);
      }
    } else if (m[3] !== undefined) {
      parts.push(<span key={k++} className="text-amber-300">{m[3]}</span>);
    } else if (m[4] !== undefined) {
      parts.push(<span key={k++} className="text-violet-300">{m[4]}</span>);
    }
    last = m.index + m[0].length;
    if (m[0].length === 0) break;
  }
  if (last < line.length) parts.push(line.slice(last));
  return parts;
}

function highlightCodeLine(line: string, family: LangMeta['family']): ReactNode {
  if (family === 'json') return highlightJsonLine(line);
  if (family === 'plain' || family === 'markup' || line.length > MAX_HIGHLIGHT_LINE_CHARS) return line;

  const trimmed = line.trimStart();
  if (family === 'c' && trimmed.startsWith('#')) {
    return <span className="text-sky-300">{line}</span>;
  }

  const kwSet = KEYWORDS_BY_FAMILY[family];
  const isSql = family === 'sql';

  // Guaranteed linear-time tokenizer: unclosed quotes/comments terminate at EOL
  const tokenRe =
    family === 'python' || family === 'shell'
      ? /(#.*$)|("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$))|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_][A-Za-z0-9_]*)\b/g
      : family === 'sql'
        ? /(--.*$)|('(?:''|[^'])*(?:'|$)|"[^"]*(?:"|$))|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_][A-Za-z0-9_]*)\b/g
        : /(\/\/.*$|\/\*.*?(?:\*\/|$))|("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|`(?:\\.|[^`\\])*(?:`|$))|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_][A-Za-z0-9_]*)\b/g;

  const parts: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;

  while ((m = tokenRe.exec(line)) !== null) {
    if (m.index > last) parts.push(line.slice(last, m.index));
    if (m[1] !== undefined) {
      parts.push(<span key={k++} className="text-zinc-400 italic">{m[1]}</span>);
    } else if (m[2] !== undefined) {
      parts.push(<span key={k++} className="text-emerald-300">{m[2]}</span>);
    } else if (m[3] !== undefined) {
      parts.push(<span key={k++} className="text-amber-300">{m[3]}</span>);
    } else if (m[4] !== undefined) {
      const word = m[4];
      const lookup = isSql ? word.toUpperCase() : word;
      if (kwSet?.has(lookup)) {
        parts.push(<span key={k++} className="text-violet-300 font-medium">{word}</span>);
      } else if (line[m.index + word.length] === '(') {
        parts.push(<span key={k++} className="text-sky-200">{word}</span>);
      } else {
        parts.push(word);
      }
    }
    last = m.index + m[0].length;
    if (m[0].length === 0) break;
  }
  if (last < line.length) parts.push(line.slice(last));
  return parts;
}

const CodeLinesView = memo(function CodeLinesView({
  lines,
  family,
  wrap,
  maxHeightClass,
  truncationNote,
}: {
  readonly lines: readonly string[];
  readonly family: LangMeta['family'];
  readonly wrap: boolean;
  readonly maxHeightClass: string;
  readonly truncationNote?: string | null;
}) {
  const gutterWidthClass = lines.length >= 100 ? 'w-11' : 'w-9';
  const highlightedLines = useMemo(
    () => lines.map((line) => (line.length === 0 ? '\u00A0' : highlightCodeLine(line, family))),
    [lines, family],
  );

  return (
    <div className={`overflow-auto ${maxHeightClass} bg-[#040406]`}>
      <div className="py-3 font-mono text-[13px] leading-[1.65] text-zinc-100 min-w-full w-fit">
        {highlightedLines.map((rendered, idx) => (
          <div
            key={idx}
            className="flex items-start px-3.5 hover:bg-white/[0.025] transition-colors"
          >
            <span
              aria-hidden="true"
              style={NUMERAL_STYLE}
              className={`${gutterWidthClass} shrink-0 select-none pr-3 text-right text-[12px] text-zinc-500 tabular-nums`}
            >
              {idx + 1}
            </span>
            <span
              className={
                wrap
                  ? 'flex-1 whitespace-pre-wrap break-words min-w-0'
                  : 'flex-1 whitespace-pre'
              }
            >
              {rendered}
            </span>
          </div>
        ))}
      </div>
      {truncationNote && (
        <p
          style={NUMERAL_STYLE}
          className="px-4 py-2.5 text-[12px] text-zinc-400 border-t border-white/[0.07] bg-black/60 tabular-nums"
        >
          {truncationNote}
        </p>
      )}
    </div>
  );
});

const CodeBlockCard = memo(function CodeBlockCard({ lang, code }: { readonly lang: string; readonly code: string }) {
  const { copied, copyText } = useCopyFeedback();
  const [wrap, setWrap] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const normLang = lang.trim().toLowerCase();
  const meta: LangMeta = LANG_EXT[normLang] ?? {
    label: normLang ? normLang.toUpperCase() : 'Code',
    ext: 'txt',
    mime: 'text/plain;charset=utf-8',
    family: 'plain',
  };

  const lines = useMemo(() => code.split('\n'), [code]);
  const isLong = lines.length > 18;
  const LangIcon = meta.family === 'shell' ? Terminal : meta.family === 'json' ? FileCode2 : Code2;

  function handleDownload() {
    triggerBlobDownload(`snippet.${meta.ext}`, code.endsWith('\n') ? code : `${code}\n`, meta.mime);
  }

  return (
    <div className="my-3.5 rounded-2xl border border-white/[0.14] bg-[#050507] overflow-hidden">
      <div className="px-4 py-2.5 border-b border-white/[0.08] bg-black flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="h-7 w-7 rounded-lg border border-white/[0.10] bg-white/[0.03] flex items-center justify-center shrink-0">
            <LangIcon className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
          </span>
          <div className="flex items-baseline gap-2 min-w-0">
            <span className="text-[13px] font-semibold text-white truncate">{meta.label}</span>
            <span
              style={NUMERAL_STYLE}
              className="text-[12px] text-zinc-400 tabular-nums shrink-0"
            >
              {lines.length} {lines.length === 1 ? 'line' : 'lines'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setWrap((v) => !v)}
            aria-pressed={wrap}
            aria-label={wrap ? 'Disable line wrap' : 'Wrap long lines'}
            title={wrap ? 'Disable line wrap' : 'Wrap long lines'}
            className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg border text-[12px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
              wrap
                ? 'border-white/30 bg-white/[0.10] text-white'
                : 'border-white/[0.10] bg-[#050507] hover:bg-white/[0.06] text-zinc-300 hover:text-white'
            }`}
          >
            <WrapText className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Wrap</span>
          </button>

          {isLong && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              aria-label={expanded ? 'Collapse code view' : 'Expand code view'}
              title={expanded ? 'Collapse code view' : 'Expand code view'}
              className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-white/[0.10] bg-[#050507] hover:bg-white/[0.06] text-[12px] font-semibold text-zinc-300 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
            >
              {expanded ? (
                <Minimize2 className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span className="hidden sm:inline">{expanded ? 'Compact' : 'Expand'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleDownload}
            aria-label={`Download ${meta.label} snippet as .${meta.ext}`}
            title={`Download as .${meta.ext}`}
            className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-white/[0.10] bg-[#050507] hover:bg-white/[0.06] text-[12px] font-semibold text-zinc-300 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="font-mono text-[11.5px]">.{meta.ext}</span>
          </button>

          <button
            type="button"
            onClick={() => void copyText(code)}
            aria-label={copied ? 'Code copied' : `Copy ${meta.label} code`}
            className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border text-[12px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
              copied
                ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                : 'border-white/[0.16] bg-white/[0.06] hover:bg-white/[0.12] text-white'
            }`}
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      </div>

      <CodeLinesView
        lines={lines}
        family={meta.family}
        wrap={wrap}
        maxHeightClass={expanded ? 'max-h-[720px]' : 'max-h-[380px]'}
      />
    </div>
  );
});

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  return /^\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed);
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
    } else if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function renderProseBlocks(blockText: string, keyPrefix: string): ReactNode[] {
  const lines = blockText.split('\n');
  const out: ReactNode[] = [];
  let i = 0;
  let k = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Markdown table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes('|')) {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      out.push(
        <div key={`${keyPrefix}-tbl-${k++}`} className="my-3 overflow-x-auto rounded-xl border border-white/[0.12] bg-[#040406]">
          <table className="w-full text-left border-collapse text-[14px]">
            <thead>
              <tr className="bg-black border-b border-white/[0.10]">
                {headers.map((h, hi) => (
                  <th key={hi} className="px-3.5 py-2.5 font-semibold text-zinc-200 whitespace-nowrap">
                    {renderInlineMarkdown(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {rows.map((r, ri) => (
                <tr key={ri} className="hover:bg-white/[0.025] transition-colors">
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-3.5 py-2.5 text-zinc-200 align-top">
                      {renderInlineMarkdown(r[ci] ?? '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const cls =
        level === 1
          ? 'text-[18.5px] font-bold tracking-[-0.02em] text-white mt-4 mb-1.5'
          : level === 2
            ? 'text-[16.5px] font-bold tracking-[-0.015em] text-white mt-3.5 mb-1'
            : 'text-[15px] font-semibold text-zinc-100 mt-3 mb-1';
      out.push(
        <p key={`${keyPrefix}-h-${k++}`} dir="auto" className={cls}>
          {renderInlineMarkdown(headingMatch[2]!)}
        </p>,
      );
      i += 1;
      continue;
    }

    // Blockquote — full bordered subtle obsidian note (no one-sided border bar)
    if (trimmed.startsWith('> ')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('> ')) {
        quoteLines.push(lines[i]!.trim().slice(2));
        i += 1;
      }
      out.push(
        <blockquote
          key={`${keyPrefix}-q-${k++}`}
          dir="auto"
          className="my-2.5 rounded-xl border border-white/[0.10] bg-white/[0.03] px-4 py-2.5 text-zinc-300 space-y-1"
        >
          {quoteLines.map((ql, qi) => (
            <p key={qi} className="leading-[1.6]">{renderInlineMarkdown(ql)}</p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^[-*•]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*•]\s+/, ''));
        i += 1;
      }
      out.push(
        <ul key={`${keyPrefix}-ul-${k++}`} dir="auto" className="my-2 space-y-1.5 pl-5 list-disc marker:text-zinc-400">
          {items.map((item, idx) => (
            <li key={idx} className="leading-[1.65] text-zinc-100">
              {renderInlineMarkdown(item)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^\d+\.\s+/, ''));
        i += 1;
      }
      out.push(
        <ol key={`${keyPrefix}-ol-${k++}`} dir="auto" className="my-2 space-y-1.5 pl-5 list-decimal marker:text-zinc-400">
          {items.map((item, idx) => (
            <li key={idx} className="leading-[1.65] text-zinc-100">
              {renderInlineMarkdown(item)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // Normal paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !/^(#{1,3})\s+/.test(lines[i]!.trim()) &&
      !/^[-*•]\s+/.test(lines[i]!.trim()) &&
      !/^\d+\.\s+/.test(lines[i]!.trim()) &&
      !lines[i]!.trim().startsWith('> ') &&
      !(lines[i]!.trim().includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    out.push(
      <p key={`${keyPrefix}-p-${k++}`} dir="auto" className="leading-[1.7] text-zinc-100 break-words">
        {paraLines.map((pl, pi) => (
          <Fragment key={pi}>
            {renderInlineMarkdown(pl)}
            {pi < paraLines.length - 1 ? <br /> : null}
          </Fragment>
        ))}
      </p>,
    );
  }

  return out;
}

type MessageSegment =
  | { readonly kind: 'prose'; readonly text: string }
  | { readonly kind: 'code'; readonly lang: string; readonly code: string };

function parseMessageSegments(text: string): readonly MessageSegment[] {
  const segments: MessageSegment[] = [];
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let proseBuf: string[] = [];
  let codeBuf: string[] = [];
  let inCode = false;
  let codeLang = '';

  const flushProse = () => {
    if (proseBuf.length > 0) {
      segments.push({ kind: 'prose', text: proseBuf.join('\n') });
      proseBuf = [];
    }
  };

  for (const line of lines) {
    if (!inCode) {
      const openMatch = /^```([a-zA-Z0-9+#._-]*)\s*$/.exec(line.trimStart());
      if (openMatch) {
        flushProse();
        inCode = true;
        codeLang = openMatch[1] ?? '';
        codeBuf = [];
        continue;
      }
      proseBuf.push(line);
    } else {
      if (/^```\s*$/.test(line.trimStart())) {
        segments.push({ kind: 'code', lang: codeLang, code: codeBuf.join('\n') });
        inCode = false;
        codeLang = '';
        codeBuf = [];
        continue;
      }
      codeBuf.push(line);
    }
  }

  if (inCode) {
    segments.push({ kind: 'code', lang: codeLang, code: codeBuf.join('\n') });
  } else {
    flushProse();
  }
  return segments;
}

export const WorkspaceMessageContent = memo(function WorkspaceMessageContent({ text }: { readonly text: string }) {
  const rendered = useMemo(() => {
    const segments = parseMessageSegments(text);
    return segments.map((seg, idx) =>
      seg.kind === 'code' ? (
        <CodeBlockCard key={`code-${idx}`} lang={seg.lang} code={seg.code} />
      ) : (
        <Fragment key={`prose-${idx}`}>{renderProseBlocks(seg.text, `seg-${idx}`)}</Fragment>
      ),
    );
  }, [text]);

  return <div className="space-y-2 text-[15.5px] sm:text-[16px]">{rendered}</div>;
});

// ============================================================================
// Structured Format Previews for Generated File Canvas
// ============================================================================

function parseCsvRows(csv: string, maxRows = 26): { readonly headers: string[]; readonly rows: string[][]; readonly totalRows: number } {
  const rows: string[][] = [];
  let curRow: string[] = [];
  let curCell = '';
  let inQuotes = false;

  for (let i = 0; i < csv.length; i += 1) {
    const ch = csv[i]!;
    if (inQuotes) {
      if (ch === '"' && csv[i + 1] === '"') {
        curCell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        curCell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      curRow.push(curCell);
      curCell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && csv[i + 1] === '\n') i += 1;
      curRow.push(curCell);
      if (curRow.some((c) => c.trim().length > 0)) rows.push(curRow);
      curRow = [];
      curCell = '';
    } else {
      curCell += ch;
    }
  }
  if (curCell.length > 0 || curRow.length > 0) {
    curRow.push(curCell);
    if (curRow.some((c) => c.trim().length > 0)) rows.push(curRow);
  }
  const headers = rows[0] ?? [];
  const dataRows = rows.slice(1);
  return { headers, rows: dataRows.slice(0, maxRows), totalRows: dataRows.length };
}

interface ParsedIcsPreviewEvent {
  readonly summary: string;
  readonly dtStart: string;
  readonly dtEnd: string;
  readonly location: string | null;
  readonly description: string | null;
}

interface ParsedIcsPreview {
  readonly timeZone: string | null;
  readonly events: readonly ParsedIcsPreviewEvent[];
}

function unescapeIcsSinglePass(s: string): string {
  return s.replace(/\\([nN,;\\])/g, (_, ch: string) => (ch === 'n' || ch === 'N' ? ' ' : ch));
}

function parseIcsPreviewEvents(ics: string): ParsedIcsPreview {
  const unfolded = ics.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);
  const events: ParsedIcsPreviewEvent[] = [];
  let timeZone: string | null = null;
  let cur: { summary?: string; dtStart?: string; dtEnd?: string; location?: string; description?: string } | null = null;

  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      cur = {};
    } else if (line === 'END:VEVENT' && cur) {
      if (cur.summary && cur.dtStart) {
        events.push({
          summary: cur.summary,
          dtStart: cur.dtStart,
          dtEnd: cur.dtEnd ?? '',
          location: cur.location ?? null,
          description: cur.description ?? null,
        });
      }
      cur = null;
    } else if (!cur && line.startsWith('X-WR-TIMEZONE:')) {
      const tz = unescapeIcsSinglePass(line.slice('X-WR-TIMEZONE:'.length)).trim();
      if (tz) timeZone = tz;
    } else if (cur) {
      const colonIdx = line.indexOf(':');
      if (colonIdx === -1) continue;
      const key = line.slice(0, colonIdx).split(';')[0]?.toUpperCase();
      const val = unescapeIcsSinglePass(line.slice(colonIdx + 1));
      if (key === 'SUMMARY') cur.summary = val;
      else if (key === 'DTSTART') cur.dtStart = val;
      else if (key === 'DTEND') cur.dtEnd = val;
      else if (key === 'LOCATION') cur.location = val;
      else if (key === 'DESCRIPTION') cur.description = val;
    }
  }
  return { timeZone, events };
}

const ICS_FORMATTER_CACHE = new Map<string, { readonly dateFmt: Intl.DateTimeFormat; readonly timeFmt: Intl.DateTimeFormat }>();

function getIcsFormatters(timeZone: string | null): { readonly dateFmt: Intl.DateTimeFormat; readonly timeFmt: Intl.DateTimeFormat } {
  const cacheKey = timeZone || '__LOCAL__';
  const existing = ICS_FORMATTER_CACHE.get(cacheKey);
  if (existing) return existing;

  let pair: { readonly dateFmt: Intl.DateTimeFormat; readonly timeFmt: Intl.DateTimeFormat };
  try {
    pair = {
      dateFmt: new Intl.DateTimeFormat('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        ...(timeZone ? { timeZone } : {}),
      }),
      timeFmt: new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        ...(timeZone ? { timeZone } : {}),
      }),
    };
  } catch {
    pair = {
      dateFmt: new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' }),
      timeFmt: new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }),
    };
  }
  if (ICS_FORMATTER_CACHE.size >= 16) ICS_FORMATTER_CACHE.clear();
  ICS_FORMATTER_CACHE.set(cacheKey, pair);
  return pair;
}

function formatIcsStampReadable(stamp: string, timeZone: string | null): { readonly date: string; readonly time: string } {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})/.exec(stamp);
  if (!m) return { date: stamp, time: '' };
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00${stamp.endsWith('Z') ? 'Z' : ''}`;
  const dt = new Date(iso);
  if (!Number.isFinite(dt.getTime())) return { date: `${m[1]}-${m[2]}-${m[3]}`, time: `${m[4]}:${m[5]}` };
  const { dateFmt, timeFmt } = getIcsFormatters(timeZone);
  return {
    date: dateFmt.format(dt),
    time: timeFmt.format(dt),
  };
}

function summarizeJsonSections(content: string): readonly { readonly label: string; readonly count: number }[] {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const out: { label: string; count: number }[] = [];
    for (const [key, val] of Object.entries(parsed)) {
      if (Array.isArray(val) && val.length > 0) {
        out.push({ label: key, count: val.length });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export const WorkspaceGeneratedFileCard = memo(function WorkspaceGeneratedFileCard({
  file,
}: {
  readonly file: WorkspaceGeneratedFile;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewMode, setPreviewMode] = useState<'formatted' | 'raw'>(
    file.format === 'json' ? 'raw' : 'formatted',
  );
  const { copied, copyText } = useCopyFeedback();

  const formatMeta =
    file.format === 'json'
      ? { Icon: FileCode2, label: 'JSON', tileClass: 'border-sky-500/25 bg-sky-500/10 text-sky-400', chipClass: 'text-sky-300 border-sky-500/25 bg-sky-500/10' }
      : file.format === 'csv'
        ? { Icon: FileSpreadsheet, label: 'CSV', tileClass: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-400', chipClass: 'text-emerald-300 border-emerald-500/25 bg-emerald-500/10' }
        : file.format === 'ics'
          ? { Icon: Calendar, label: 'ICS Calendar', tileClass: 'border-violet-500/25 bg-violet-500/10 text-violet-400', chipClass: 'text-violet-300 border-violet-500/25 bg-violet-500/10' }
          : { Icon: FileText, label: 'Markdown', tileClass: 'border-amber-500/25 bg-amber-500/10 text-amber-300', chipClass: 'text-amber-300 border-amber-500/25 bg-amber-500/10' };

  const { Icon } = formatMeta;
  const jsonSections = useMemo(
    () => (file.format === 'json' ? summarizeJsonSections(file.content) : []),
    [file.content, file.format],
  );
  const csvPreview = useMemo(
    () => (previewOpen && file.format === 'csv' ? parseCsvRows(file.content) : null),
    [file.content, file.format, previewOpen],
  );
  const icsPreview = useMemo(
    () => (previewOpen && file.format === 'ics' ? parseIcsPreviewEvents(file.content) : null),
    [file.content, file.format, previewOpen],
  );

  const hasFormattedView = file.format === 'csv' || file.format === 'ics' || file.format === 'markdown';

  const rawPreview = useMemo(() => {
    if (!previewOpen) return { lines: [] as string[], truncationNote: null as string | null };
    const charTruncated = file.content.length > MAX_RAW_PREVIEW_CHARS;
    const sliced = charTruncated ? file.content.slice(0, MAX_RAW_PREVIEW_CHARS) : file.content;
    const allLines = sliced.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const lineTruncated = allLines.length > MAX_RAW_PREVIEW_LINES;
    const lines = lineTruncated ? allLines.slice(0, MAX_RAW_PREVIEW_LINES) : allLines;
    const truncationNote =
      charTruncated || lineTruncated
        ? `Preview capped at ${lines.length} lines — click Download for the full ${formatBytes(file.sizeBytes)} file.`
        : null;
    return { lines, truncationNote };
  }, [file.content, file.sizeBytes, previewOpen]);

  const mdTruncated = file.format === 'markdown' && file.content.length > MAX_RAW_PREVIEW_CHARS;
  const mdPreviewText = useMemo(
    () =>
      previewOpen && file.format === 'markdown'
        ? file.content.slice(0, MAX_RAW_PREVIEW_CHARS)
        : '',
    [file.content, file.format, previewOpen],
  );

  return (
    <div className="mt-4 rounded-2xl border border-white/[0.14] bg-[#050507] overflow-hidden">
      <div className="px-4 sm:px-5 py-4 bg-black flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
        <div className="flex items-start sm:items-center gap-3.5 min-w-0">
          <div
            className={`h-11 w-11 rounded-xl border flex items-center justify-center shrink-0 ${formatMeta.tileClass}`}
          >
            <Icon className="w-5 h-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[15px] font-bold text-white leading-snug truncate max-w-full">
                {file.title}
              </p>
              <span
                className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${formatMeta.chipClass}`}
              >
                {formatMeta.label}
              </span>
            </div>
            <div
              style={NUMERAL_STYLE}
              className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12.5px] text-zinc-400 tabular-nums"
            >
              <span className="font-mono text-zinc-300 truncate max-w-[240px]">{file.fileName}</span>
              <span aria-hidden="true" className="text-zinc-500">·</span>
              <span>{formatBytes(file.sizeBytes)}</span>
              <span aria-hidden="true" className="text-zinc-500">·</span>
              <span>
                {file.itemCount} {file.itemCount === 1 ? 'item' : 'items'}
              </span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setPreviewOpen((v) => !v)}
            aria-expanded={previewOpen}
            className={`${SECONDARY_PILL} h-9 px-3.5 text-[13px]`}
          >
            <Eye className="w-3.5 h-3.5 text-zinc-400" aria-hidden="true" />
            <span>{previewOpen ? 'Hide' : 'Inspect'}</span>
            {previewOpen ? (
              <ChevronUp className="w-3.5 h-3.5 text-zinc-400" aria-hidden="true" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5 text-zinc-400" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={() => void copyText(file.content)}
            className={
              copied
                ? `inline-flex items-center justify-center gap-1.5 h-9 px-3.5 rounded-full border border-emerald-500/35 bg-emerald-500/15 text-emerald-300 text-[13px] font-semibold transition-colors cursor-pointer ${FOCUS_RING}`
                : `${SECONDARY_PILL} h-9 px-3.5 text-[13px]`
            }
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Copy</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => triggerBlobDownload(file.fileName, file.content, file.mimeType)}
            className={`${PRIMARY_PILL} h-9 px-4 text-[13px]`}
          >
            <Download className="w-3.5 h-3.5 stroke-[2.5]" aria-hidden="true" />
            <span>Download</span>
          </button>
        </div>
      </div>

      {jsonSections.length > 0 && (
        <div className="px-4 sm:px-5 py-2 border-t border-white/[0.07] bg-[#060609] flex flex-wrap items-center gap-2">
          <span className="text-[12px] text-zinc-400">Contains</span>
          {jsonSections.map((sec) => (
            <span
              key={sec.label}
              style={NUMERAL_STYLE}
              className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] px-2 py-0.5 text-[12px] text-zinc-300 tabular-nums"
            >
              <span className="font-semibold text-white">{sec.count}</span>
              <span className="text-zinc-400">{sec.label}</span>
            </span>
          ))}
        </div>
      )}

      {previewOpen && (
        <div className="border-t border-white/[0.08] bg-[#040406]">
          {hasFormattedView && (
            <div className="px-4 py-2 border-b border-white/[0.07] bg-black/60 flex items-center justify-between gap-2">
              <div className="inline-flex items-center rounded-lg border border-white/[0.10] bg-[#050507] p-0.5">
                <button
                  type="button"
                  aria-pressed={previewMode === 'formatted'}
                  onClick={() => setPreviewMode('formatted')}
                  className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-md text-[12px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                    previewMode === 'formatted'
                      ? 'bg-white/[0.12] text-white'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <Table2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Formatted</span>
                </button>
                <button
                  type="button"
                  aria-pressed={previewMode === 'raw'}
                  onClick={() => setPreviewMode('raw')}
                  className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-md text-[12px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                    previewMode === 'raw'
                      ? 'bg-white/[0.12] text-white'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <Code2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Raw</span>
                </button>
              </div>
              <span style={NUMERAL_STYLE} className="text-[12px] text-zinc-400 tabular-nums truncate">
                {file.fileName}
              </span>
            </div>
          )}

          {previewMode === 'formatted' && file.format === 'csv' && csvPreview ? (
            csvPreview.headers.length > 0 ? (
              <div className="overflow-auto max-h-[360px]">
                <table className="w-full text-left border-collapse text-[13px]">
                  <thead className="sticky top-0 bg-black border-b border-white/[0.10]">
                    <tr>
                      {csvPreview.headers.map((h, i) => (
                        <th key={i} className="px-3.5 py-2.5 font-semibold text-zinc-200 whitespace-nowrap">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.06]">
                    {csvPreview.rows.map((r, ri) => (
                      <tr key={ri} className="hover:bg-white/[0.025]">
                        {csvPreview.headers.map((_, ci) => (
                          <td key={ci} className="px-3.5 py-2 text-zinc-300 whitespace-nowrap">
                            {r[ci] || '—'}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {csvPreview.totalRows > csvPreview.rows.length && (
                  <p style={NUMERAL_STYLE} className="px-4 py-2.5 text-[12px] text-zinc-400 border-t border-white/[0.06] tabular-nums">
                    Showing {csvPreview.rows.length} of {csvPreview.totalRows} rows — click Download for the complete CSV.
                  </p>
                )}
              </div>
            ) : (
              <p className="px-4 py-6 text-[13px] text-zinc-400 text-center">
                No rows in this CSV export. Switch to Raw to inspect the file header.
              </p>
            )
          ) : previewMode === 'formatted' && file.format === 'ics' && icsPreview ? (
            icsPreview.events.length > 0 ? (
              <div className="divide-y divide-white/[0.06] max-h-[360px] overflow-y-auto">
                {icsPreview.events.slice(0, 30).map((ev, idx) => {
                  const start = formatIcsStampReadable(ev.dtStart, icsPreview.timeZone);
                  const end = ev.dtEnd ? formatIcsStampReadable(ev.dtEnd, icsPreview.timeZone) : null;
                  return (
                    <div key={idx} className="px-4 py-3 flex items-start justify-between gap-3 hover:bg-white/[0.02]">
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-[14px] font-semibold text-white truncate">{ev.summary}</p>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12.5px] text-zinc-400">
                          {ev.location && (
                            <span className="inline-flex items-center gap-1">
                              <MapPin className="w-3 h-3 text-zinc-400" aria-hidden="true" />
                              <span>{ev.location}</span>
                            </span>
                          )}
                          {ev.description && <span className="truncate max-w-[320px]">{ev.description}</span>}
                        </div>
                      </div>
                      <div style={NUMERAL_STYLE} className="text-right shrink-0 tabular-nums">
                        <p className="text-[12.5px] font-semibold text-zinc-200">{start.date}</p>
                        {start.time && (
                          <p className="text-[12px] text-zinc-400">
                            {start.time}
                            {end?.time ? `–${end.time}` : ''}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                })}
                {icsPreview.events.length > 30 && (
                  <p style={NUMERAL_STYLE} className="px-4 py-2.5 text-[12px] text-zinc-400 tabular-nums">
                    Showing 30 of {icsPreview.events.length} events — click Download for the complete .ics file.
                  </p>
                )}
              </div>
            ) : (
              <p className="px-4 py-6 text-[13px] text-zinc-400 text-center">
                No calendar events in this window. Switch to Raw to inspect the .ics headers.
              </p>
            )
          ) : previewMode === 'formatted' && file.format === 'markdown' ? (
            <div className="p-4 sm:p-5 max-h-[380px] overflow-y-auto">
              <WorkspaceMessageContent text={mdPreviewText} />
              {mdTruncated && (
                <p
                  style={NUMERAL_STYLE}
                  className="mt-3 pt-2.5 border-t border-white/[0.08] text-[12px] text-zinc-400 tabular-nums"
                >
                  Preview truncated at 24 KB — click Download for the full {formatBytes(file.sizeBytes)} report.
                </p>
              )}
            </div>
          ) : (
            <CodeLinesView
              lines={rawPreview.lines}
              family={file.format === 'json' ? 'json' : 'plain'}
              wrap={false}
              maxHeightClass="max-h-[380px]"
              truncationNote={rawPreview.truncationNote}
            />
          )}
        </div>
      )}
    </div>
  );
});
