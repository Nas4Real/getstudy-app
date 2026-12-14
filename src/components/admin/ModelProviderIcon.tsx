import React from 'react';

export type ModelVendor =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'meta'
  | 'mistral'
  | 'deepseek'
  | 'qwen'
  | 'nvidia'
  | 'openrouter'
  | 'local';

export function detectModelVendor(provider?: string | null, modelRevision?: string | null): ModelVendor {
  const slug = `${modelRevision ?? ''} ${provider ?? ''}`.toLowerCase();
  if (!slug.trim() || slug.includes('local-only') || slug.trim() === 'local') return 'local';
  if (slug.includes('openai') || slug.includes('gpt-') || slug.includes('o1') || slug.includes('o3') || slug.includes('o4')) {
    return 'openai';
  }
  if (slug.includes('anthropic') || slug.includes('claude')) return 'anthropic';
  if (slug.includes('google') || slug.includes('gemini') || slug.includes('gemma')) return 'google';
  if (slug.includes('meta') || slug.includes('llama')) return 'meta';
  if (slug.includes('mistral') || slug.includes('mixtral') || slug.includes('pixtral')) return 'mistral';
  if (slug.includes('deepseek')) return 'deepseek';
  if (slug.includes('qwen')) return 'qwen';
  if (slug.includes('nvidia') || slug.includes('nemotron')) return 'nvidia';
  if (slug.includes('openrouter') || slug.includes('deepinfra') || slug.includes('together')) return 'openrouter';
  return 'local';
}

const VENDOR_META: Readonly<
  Record<ModelVendor, { readonly label: string; readonly bg: string; readonly color: string }>
> = {
  openai: {
    label: 'OpenAI',
    bg: 'bg-emerald-500/15 border-emerald-500/35',
    color: 'text-emerald-300',
  },
  anthropic: {
    label: 'Anthropic',
    bg: 'bg-amber-500/15 border-amber-500/35',
    color: 'text-amber-300',
  },
  google: {
    label: 'Google',
    bg: 'bg-sky-500/15 border-sky-500/35',
    color: 'text-sky-300',
  },
  meta: {
    label: 'Meta',
    bg: 'bg-blue-500/15 border-blue-500/35',
    color: 'text-blue-300',
  },
  mistral: {
    label: 'Mistral',
    bg: 'bg-orange-500/15 border-orange-500/35',
    color: 'text-orange-300',
  },
  deepseek: {
    label: 'DeepSeek',
    bg: 'bg-indigo-500/15 border-indigo-500/35',
    color: 'text-indigo-300',
  },
  qwen: {
    label: 'Qwen',
    bg: 'bg-violet-500/15 border-violet-500/35',
    color: 'text-violet-300',
  },
  nvidia: {
    label: 'NVIDIA',
    bg: 'bg-lime-500/15 border-lime-500/35',
    color: 'text-lime-300',
  },
  openrouter: {
    label: 'OpenRouter',
    bg: 'bg-white/[0.08] border-white/[0.18]',
    color: 'text-white',
  },
  local: {
    label: 'Local Retrieval',
    bg: 'bg-zinc-800/80 border-white/[0.15]',
    color: 'text-zinc-200',
  },
};

function renderVendorGlyph(vendor: ModelVendor) {
  switch (vendor) {
    case 'openai':
      return (
        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M12 3a4.5 4.5 0 0 1 4.1 2.65A4.5 4.5 0 0 1 19.5 12a4.5 4.5 0 0 1-2.4 3.98A4.5 4.5 0 0 1 12 21a4.5 4.5 0 0 1-4.1-2.65A4.5 4.5 0 0 1 4.5 12a4.5 4.5 0 0 1 2.4-3.98A4.5 4.5 0 0 1 12 3Z" />
          <polygon points="12 8.2 15.3 10.1 15.3 13.9 12 15.8 8.7 13.9 8.7 10.1" />
        </svg>
      );
    case 'anthropic':
      return (
        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.5 19 11 5h2l4.5 14" />
          <path d="M8.5 14h7" />
        </svg>
      );
    case 'google':
      return (
        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 3c.7 4.4 4.6 8.3 9 9-4.4.7-8.3 4.6-9 9-.7-4.4-4.6-8.3-9-9 4.4-.7 8.3-4.6 9-9Z" />
        </svg>
      );
    case 'meta':
      return (
        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 15.5c0-3.8 2.2-7 4.4-7 1.8 0 2.9 1.6 3.6 3.2.7-1.6 1.8-3.2 3.6-3.2 2.2 0 4.4 3.2 4.4 7 0 1.8-.9 3-2.3 3-1.5 0-2.6-1.3-4.2-4.1l-1.5-2.6-1.5 2.6c-1.6 2.8-2.7 4.1-4.2 4.1C4.9 18.5 4 17.3 4 15.5Z" />
        </svg>
      );
    case 'mistral':
      return (
        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="currentColor" aria-hidden="true">
          <rect x="4" y="5" width="4" height="3.5" rx="0.5" />
          <rect x="16" y="5" width="4" height="3.5" rx="0.5" />
          <rect x="4" y="10.25" width="7.5" height="3.5" rx="0.5" />
          <rect x="12.5" y="10.25" width="7.5" height="3.5" rx="0.5" />
          <rect x="4" y="15.5" width="4" height="3.5" rx="0.5" />
          <rect x="10" y="15.5" width="4" height="3.5" rx="0.5" />
          <rect x="16" y="15.5" width="4" height="3.5" rx="0.5" />
        </svg>
      );
    case 'deepseek':
      return (
        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="8" />
          <path d="M9 12c0-2 1.6-3.5 3.6-3.5 2.1 0 3.4 1.4 3.4 3.5s-1.3 3.5-3.4 3.5H9V12Z" />
        </svg>
      );
    case 'qwen':
      return (
        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polygon points="12 3.5 19.5 7.75 19.5 16.25 12 20.5 4.5 16.25 4.5 7.75" />
          <path d="M12 12l5 4.5" />
          <circle cx="12" cy="12" r="2.5" />
        </svg>
      );
    case 'nvidia':
      return (
        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.5 12c2.3-4.2 5.4-6.3 9-6.3 3.8 0 6.8 2.2 8 6.3-1.2 4.1-4.2 6.3-8 6.3-3.6 0-6.7-2.1-9-6.3Z" />
          <circle cx="12" cy="12" r="2.6" />
        </svg>
      );
    case 'openrouter':
      return (
        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="5.5" cy="12" r="2.2" />
          <circle cx="18.5" cy="7" r="2.2" />
          <circle cx="18.5" cy="17" r="2.2" />
          <path d="M7.7 11.2 16.3 7.8M7.7 12.8l8.6 3.4" />
        </svg>
      );
    case 'local':
    default:
      return (
        <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="4" y="4" width="16" height="6.5" rx="2" />
          <rect x="4" y="13.5" width="16" height="6.5" rx="2" />
          <circle cx="8" cy="7.25" r="0.9" fill="currentColor" />
          <circle cx="8" cy="16.75" r="0.9" fill="currentColor" />
        </svg>
      );
  }
}

interface ModelProviderBadgeProps {
  readonly provider?: string | null;
  readonly modelRevision?: string | null;
  readonly size?: 'sm' | 'md';
}

export function ModelProviderBadge({
  provider,
  modelRevision,
  size = 'md',
}: ModelProviderBadgeProps) {
  const vendor = detectModelVendor(provider, modelRevision);
  const meta = VENDOR_META[vendor];
  const dim = size === 'sm' ? 'h-9 w-9 rounded-xl' : 'h-11 w-11 rounded-xl';
  return (
    <span
      title={meta.label}
      aria-label={meta.label}
      className={`inline-flex items-center justify-center border shrink-0 ${dim} ${meta.bg} ${meta.color}`}
    >
      {renderVendorGlyph(vendor)}
    </span>
  );
}
