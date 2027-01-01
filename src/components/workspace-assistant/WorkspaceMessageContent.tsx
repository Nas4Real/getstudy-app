'use client';

import { Fragment, useState, type ReactNode } from 'react';
import {
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileCode2,
  FileSpreadsheet,
  FileText,
} from 'lucide-react';
import type { WorkspaceGeneratedFile } from '@/lib/workspace-assistant/types';
import { FOCUS_RING } from '../common/uiTokens';

const LANG_EXT: Readonly<Record<string, { readonly label: string; readonly ext: string; readonly mime: string }>> = {
  json: { label: 'JSON', ext: 'json', mime: 'application/json;charset=utf-8' },
  csv: { label: 'CSV', ext: 'csv', mime: 'text/csv;charset=utf-8' },
  ics: { label: 'ICS Calendar', ext: 'ics', mime: 'text/calendar;charset=utf-8' },
  ical: { label: 'ICS Calendar', ext: 'ics', mime: 'text/calendar;charset=utf-8' },
  c: { label: 'C', ext: 'c', mime: 'text/plain;charset=utf-8' },
  cpp: { label: 'C++', ext: 'cpp', mime: 'text/plain;charset=utf-8' },
  'c++': { label: 'C++', ext: 'cpp', mime: 'text/plain;charset=utf-8' },
  h: { label: 'C Header', ext: 'h', mime: 'text/plain;charset=utf-8' },
  py: { label: 'Python', ext: 'py', mime: 'text/plain;charset=utf-8' },
  python: { label: 'Python', ext: 'py', mime: 'text/plain;charset=utf-8' },
  ts: { label: 'TypeScript', ext: 'ts', mime: 'text/plain;charset=utf-8' },
  typescript: { label: 'TypeScript', ext: 'ts', mime: 'text/plain;charset=utf-8' },
  tsx: { label: 'TSX', ext: 'tsx', mime: 'text/plain;charset=utf-8' },
  js: { label: 'JavaScript', ext: 'js', mime: 'text/plain;charset=utf-8' },
  javascript: { label: 'JavaScript', ext: 'js', mime: 'text/plain;charset=utf-8' },
  jsx: { label: 'JSX', ext: 'jsx', mime: 'text/plain;charset=utf-8' },
  java: { label: 'Java', ext: 'java', mime: 'text/plain;charset=utf-8' },
  sql: { label: 'SQL', ext: 'sql', mime: 'text/plain;charset=utf-8' },
  html: { label: 'HTML', ext: 'html', mime: 'text/html;charset=utf-8' },
  css: { label: 'CSS', ext: 'css', mime: 'text/css;charset=utf-8' },
  bash: { label: 'Bash', ext: 'sh', mime: 'text/plain;charset=utf-8' },
  sh: { label: 'Shell', ext: 'sh', mime: 'text/plain;charset=utf-8' },
  md: { label: 'Markdown', ext: 'md', mime: 'text/markdown;charset=utf-8' },
  markdown: { label: 'Markdown', ext: 'md', mime: 'text/markdown;charset=utf-8' },
  tex: { label: 'LaTeX', ext: 'tex', mime: 'text/plain;charset=utf-8' },
  yaml: { label: 'YAML', ext: 'yaml', mime: 'text/plain;charset=utf-8' },
  yml: { label: 'YAML', ext: 'yml', mime: 'text/plain;charset=utf-8' },
  xml: { label: 'XML', ext: 'xml', mime: 'application/xml;charset=utf-8' },
  txt: { label: 'Text', ext: 'txt', mime: 'text/plain;charset=utf-8' },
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
          className="rounded-md border border-white/[0.10] bg-white/[0.08] px-1.5 py-0.5 font-mono text-[13.5px] text-sky-200"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={key++} className="font-bold text-white">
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
  const parts: ReactNode[] = [];
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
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
  }
  if (last < line.length) parts.push(line.slice(last));
  return parts;
}

function CodeBlockCard({ lang, code }: { readonly lang: string; readonly code: string }) {
  const [copied, setCopied] = useState(false);
  const normLang = lang.trim().toLowerCase();
  const meta = LANG_EXT[normLang] ?? {
    label: normLang ? normLang.toUpperCase() : 'CODE',
    ext: 'txt',
    mime: 'text/plain;charset=utf-8',
  };

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  }

  function handleDownload() {
    triggerBlobDownload(`snippet.${meta.ext}`, code.endsWith('\n') ? code : `${code}\n`, meta.mime);
  }

  const isJson = normLang === 'json';
  const lines = code.split('\n');

  return (
    <div className="my-3 rounded-xl border border-white/[0.14] bg-black overflow-hidden">
      <div className="px-3.5 py-2 border-b border-white/[0.08] bg-white/[0.02] flex items-center justify-between gap-2">
        <span className="text-[11.5px] font-bold uppercase tracking-[0.08em] text-zinc-400">
          {meta.label}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className={`inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border border-white/[0.12] bg-[#050507] hover:bg-white/[0.08] text-[12px] font-semibold text-zinc-300 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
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
            onClick={handleDownload}
            className={`inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border border-white/[0.12] bg-[#050507] hover:bg-white/[0.08] text-[12px] font-semibold text-zinc-300 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            <span>.{meta.ext}</span>
          </button>
        </div>
      </div>
      <pre className="p-3.5 overflow-x-auto max-h-[380px] text-[13px] leading-[1.6] font-mono text-zinc-100">
        <code>
          {isJson
            ? lines.map((line, i) => (
                <Fragment key={i}>
                  {highlightJsonLine(line)}
                  {i < lines.length - 1 ? '\n' : ''}
                </Fragment>
              ))
            : code}
        </code>
      </pre>
    </div>
  );
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  return /^\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed);
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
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
        <div key={`${keyPrefix}-tbl-${k++}`} className="my-3 overflow-x-auto rounded-xl border border-white/[0.12]">
          <table className="w-full text-left border-collapse text-[14px]">
            <thead>
              <tr className="bg-white/[0.04] border-b border-white/[0.10]">
                {headers.map((h, hi) => (
                  <th key={hi} className="px-3.5 py-2.5 font-bold text-white whitespace-nowrap">
                    {renderInlineMarkdown(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {rows.map((r, ri) => (
                <tr key={ri} className="hover:bg-white/[0.02]">
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-3.5 py-2 text-zinc-200 align-top">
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
          ? 'text-[19px] font-bold text-white mt-3 mb-1.5'
          : level === 2
            ? 'text-[17px] font-bold text-white mt-3 mb-1'
            : 'text-[15.5px] font-bold text-zinc-100 mt-2.5 mb-1';
      out.push(
        <p key={`${keyPrefix}-h-${k++}`} dir="auto" className={cls}>
          {renderInlineMarkdown(headingMatch[2]!)}
        </p>,
      );
      i += 1;
      continue;
    }

    // Blockquote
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
          className="my-2 pl-3.5 border-l-2 border-sky-400/60 text-zinc-300 space-y-1"
        >
          {quoteLines.map((ql, qi) => (
            <p key={qi}>{renderInlineMarkdown(ql)}</p>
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
        <ul key={`${keyPrefix}-ul-${k++}`} dir="auto" className="my-2 space-y-1.5 pl-5 list-disc marker:text-zinc-500">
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

    // Normal paragraph (group consecutive plain lines)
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

export function WorkspaceMessageContent({ text }: { readonly text: string }) {
  // O(n) line-by-line fence parser (handles unclosed fences at EOF, never splits on inline ``` and zero ReDoS)
  const segments: (
    | { readonly kind: 'prose'; readonly text: string }
    | { readonly kind: 'code'; readonly lang: string; readonly code: string }
  )[] = [];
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

  return (
    <div className="space-y-2 text-[15.5px] sm:text-[16px]">
      {segments.map((seg, idx) =>
        seg.kind === 'code' ? (
          <CodeBlockCard key={`code-${idx}`} lang={seg.lang} code={seg.code} />
        ) : (
          <Fragment key={`prose-${idx}`}>{renderProseBlocks(seg.text, `seg-${idx}`)}</Fragment>
        ),
      )}
    </div>
  );
}

export function WorkspaceGeneratedFileCard({ file }: { readonly file: WorkspaceGeneratedFile }) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const Icon =
    file.format === 'json'
      ? FileCode2
      : file.format === 'csv'
        ? FileSpreadsheet
        : file.format === 'ics'
          ? Calendar
          : FileText;

  const badgeColor =
    file.format === 'json'
      ? 'text-sky-400'
      : file.format === 'csv'
        ? 'text-emerald-400'
        : file.format === 'ics'
          ? 'text-violet-400'
          : 'text-amber-300';

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(file.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  }

  return (
    <div className="mt-4 rounded-2xl border border-white/[0.16] bg-black overflow-hidden">
      <div className="px-4 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="h-10 w-10 rounded-xl border border-white/[0.12] bg-[#050507] flex items-center justify-center shrink-0">
            <Icon className={`w-5 h-5 ${badgeColor}`} aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <p className="text-[14.5px] font-bold text-white truncate">{file.title}</p>
            <p className="text-[12.5px] text-zinc-400 truncate">
              <span className="font-mono text-zinc-300">{file.fileName}</span> · {formatBytes(file.sizeBytes)} ·{' '}
              {file.itemCount} item{file.itemCount === 1 ? '' : 's'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setPreviewOpen((v) => !v)}
            className={`inline-flex items-center gap-1 h-9 px-3 rounded-full border border-white/[0.16] bg-[#050507] hover:bg-white/[0.08] text-[13px] font-semibold text-zinc-200 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
          >
            <span>{previewOpen ? 'Hide' : 'Preview'}</span>
            {previewOpen ? <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" /> : <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />}
          </button>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className={`inline-flex items-center gap-1.5 h-9 px-3 rounded-full border border-white/[0.16] bg-[#050507] hover:bg-white/[0.08] text-[13px] font-semibold text-zinc-200 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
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
            className={`inline-flex items-center gap-1.5 h-9 px-4 rounded-full bg-white hover:bg-zinc-200 text-[13px] font-bold text-black transition-colors cursor-pointer ${FOCUS_RING}`}
          >
            <Download className="w-3.5 h-3.5 stroke-[2.5]" aria-hidden="true" />
            <span>Download</span>
          </button>
        </div>
      </div>

      {previewOpen && (() => {
        const MAX_PREVIEW_CHARS = 24_000;
        const previewText =
          file.content.length > MAX_PREVIEW_CHARS
            ? `${file.content.slice(0, MAX_PREVIEW_CHARS)}\n\n... [Preview truncated — click Download for full ${formatBytes(file.sizeBytes)} file]`
            : file.content;
        return (
          <div className="border-t border-white/[0.08] bg-[#040406]">
            <pre className="p-4 overflow-x-auto max-h-[360px] text-[12.5px] leading-[1.6] font-mono text-zinc-200">
              <code>
                {file.format === 'json'
                  ? previewText.split('\n').map((line, i, arr) => (
                      <Fragment key={i}>
                        {highlightJsonLine(line)}
                        {i < arr.length - 1 ? '\n' : ''}
                      </Fragment>
                    ))
                  : previewText}
              </code>
            </pre>
          </div>
        );
      })()}
    </div>
  );
}
