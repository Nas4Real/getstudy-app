import React, { useState, useMemo } from 'react';
import { LazyMotion, MotionConfig, domAnimation, m, AnimatePresence, useReducedMotion } from 'framer-motion';
import {
  FileText,
  Image as ImageIcon,
  Calendar,
  Check,
  Loader2,
  X,
  ChevronDown,
  ChevronUp,
  Search,
} from 'lucide-react';
import type { UploadedFileItem } from './onboardingData';

const COLLAPSED_VISIBLE_COUNT = 3;
const SEARCH_THRESHOLD = 6;

interface UploadedFilesListProps {
  files: UploadedFileItem[];
  scanningId: string | null;
  scanningLabel?: string;
  onRemove: (id: string) => void;
  onClearAll?: () => void;
}

const getExtensionLabel = (fileName: string): string => {
  const parts = fileName.split('.');
  if (parts.length < 2) return 'FILE';
  return parts[parts.length - 1].slice(0, 4).toUpperCase();
};

const renderFormatIcon = (fileName: string, className = 'w-6 h-6') => {
  const ext = getExtensionLabel(fileName);
  if (ext === 'PNG' || ext === 'JPG' || ext === 'JPEG' || ext === 'WEBP') {
    return <ImageIcon className={className} aria-hidden="true" />;
  }
  if (ext === 'ICS') {
    return <Calendar className={className} aria-hidden="true" />;
  }
  return <FileText className={className} aria-hidden="true" />;
};

const ScanningProgressBar: React.FC<{ reducedMotion: boolean }> = ({ reducedMotion }) => (
  <div
    aria-hidden="true"
    className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-white/[0.06] overflow-hidden"
  >
    <m.div
      initial={reducedMotion ? { x: '0%' } : { x: '-100%' }}
      animate={reducedMotion ? { x: '0%' } : { x: '200%' }}
      transition={
        reducedMotion
          ? { duration: 0 }
          : { repeat: Infinity, duration: 1.25, ease: [0.22, 1, 0.36, 1] }
      }
      className="h-full w-1/2 bg-gradient-to-r from-transparent via-[#facc15] to-transparent"
    />
  </div>
);

export const UploadedFilesList: React.FC<UploadedFilesListProps> = ({
  files,
  scanningId,
  scanningLabel = 'Reading file...',
  onRemove,
  onClearAll,
}) => {
  const prefersReducedMotion = Boolean(useReducedMotion());
  const [isExpanded, setIsExpanded] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const hasOverflow = files.length > COLLAPSED_VISIBLE_COUNT;
  const effectiveExpanded = hasOverflow && isExpanded;

  const filteredFiles = useMemo(() => {
    if (!effectiveExpanded || !searchQuery.trim()) return files;
    const q = searchQuery.trim().toLowerCase();
    return files.filter((f) => f.name.toLowerCase().includes(q));
  }, [files, effectiveExpanded, searchQuery]);

  if (files.length === 0) return null;

  const visibleFiles = effectiveExpanded
    ? filteredFiles
    : files.slice(0, COLLAPSED_VISIBLE_COUNT);
  const hiddenCount = Math.max(0, files.length - COLLAPSED_VISIBLE_COUNT);

  const motionProps = {
    initial: prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 6 },
    animate: { opacity: 1, y: 0 },
    exit: prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: -4 },
    transition: { duration: 0.2, ease: [0.16, 1, 0.3, 1] as const },
  };

  return (
    <MotionConfig reducedMotion="user">
      <LazyMotion features={domAnimation} strict>
        <div className="space-y-3.5 font-jakarta">
      {/* Clear, Readable Header Row */}
      <div className="flex items-center justify-between gap-3">
        <span className="text-base sm:text-[17px] font-bold text-white tracking-[-0.015em] tabular-nums">
          {files.length} {files.length === 1 ? 'file attached' : 'files attached'}
        </span>

        {onClearAll && files.length > 1 && (
          <button
            type="button"
            onClick={() => {
              setSearchQuery('');
              setIsExpanded(false);
              onClearAll();
            }}
            className="text-sm font-semibold text-zinc-400 hover:text-rose-400 transition-colors cursor-pointer px-2 py-1 rounded-lg hover:bg-white/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
          >
            Clear all
          </button>
        )}
      </div>

      {/* Inline Search Filter (When Expanded with Many Files) */}
      {effectiveExpanded && files.length >= SEARCH_THRESHOLD && (
        <div className="relative">
          <Search
            className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={`Search ${files.length} selected files...`}
            aria-label="Filter selected files"
            className="w-full min-h-[44px] pl-10 pr-9 rounded-xl bg-[#07070b] border border-white/[0.11] hover:border-white/20 focus:border-white/35 text-[15px] font-medium text-white placeholder:text-zinc-500 outline-none transition-colors"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear file filter"
              className="w-7 h-7 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/10 absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Refined Classic Cards (Bounded Scrollable Container When Expanded) */}
      <div
        className={
          effectiveExpanded
            ? 'space-y-2.5 max-h-[348px] overflow-y-auto pr-1'
            : 'space-y-2.5'
        }
      >
        {visibleFiles.length === 0 ? (
          <div className="rounded-2xl border border-white/[0.08] bg-[#07070b] px-5 py-6 text-center text-[15px] font-medium text-zinc-400">
            No files match &ldquo;{searchQuery}&rdquo;.
          </div>
        ) : (
          <AnimatePresence initial={false}>
            {visibleFiles.map((f) => {
              const scanning = scanningId === f.id;
              return (
                <m.div
                  key={f.id}
                  {...motionProps}
                  className="group relative overflow-hidden rounded-2xl border border-white/[0.11] hover:border-white/[0.22] bg-[#07070b] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] px-4 sm:px-5 py-4 flex items-center justify-between gap-4 transition-colors"
                >
                  <div className="flex items-center gap-4 min-w-0">
                    <div
                      className={`relative w-[52px] h-[52px] rounded-2xl flex items-center justify-center shrink-0 border transition-colors ${
                        scanning
                          ? 'bg-[#facc15]/10 border-[#facc15]/35 text-[#facc15]'
                          : 'bg-[#121216] border-white/[0.1] text-zinc-100'
                      }`}
                    >
                      {scanning ? (
                        <Loader2 className="w-6 h-6 animate-spin" />
                      ) : (
                        <>
                          {renderFormatIcon(f.name, 'w-6 h-6')}
                          <span
                            aria-hidden="true"
                            className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-emerald-400 text-black flex items-center justify-center ring-2 ring-[#07070b]"
                          >
                            <Check className="w-3 h-3 stroke-[3.2]" />
                          </span>
                        </>
                      )}
                    </div>

                    <div className="min-w-0">
                      <div className="text-[17px] sm:text-[18px] font-bold text-white tracking-[-0.015em] leading-snug truncate">
                        {f.name}
                      </div>
                      <div className="text-sm sm:text-[14.5px] font-medium text-zinc-300 tabular-nums flex items-center gap-2 mt-1">
                        {scanning ? (
                          <span className="text-[#facc15] font-semibold">{scanningLabel}</span>
                        ) : (
                          <>
                            <span>{f.sizeLabel}</span>
                            <span className="text-zinc-600">·</span>
                            <span className="text-emerald-400 font-semibold">Selected</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => onRemove(f.id)}
                    aria-label={`Remove ${f.name}`}
                    className="w-10 h-10 rounded-xl flex items-center justify-center text-zinc-400 hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
                  >
                    <X className="w-[18px] h-[18px]" />
                  </button>

                  {scanning && <ScanningProgressBar reducedMotion={prefersReducedMotion} />}
                </m.div>
              );
            })}
          </AnimatePresence>
        )}
      </div>

      {/* Expand / Collapse Bar for Large Uploads (4..40+ Files) */}
      {hasOverflow && (
        <button
          type="button"
          onClick={() => {
            setIsExpanded((prev) => {
              if (prev) setSearchQuery('');
              return !prev;
            });
          }}
          className="w-full min-h-[48px] px-4 rounded-xl bg-[#09090b] hover:bg-[#121216] border border-white/[0.1] hover:border-white/25 text-[15px] font-semibold text-zinc-200 hover:text-white transition-colors cursor-pointer flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
        >
          {effectiveExpanded ? (
            <>
              <ChevronUp className="w-4 h-4 shrink-0" />
              <span>Show fewer files</span>
            </>
          ) : (
            <>
              <ChevronDown className="w-4 h-4 shrink-0" />
              <span>
                Show all {files.length} files (+{hiddenCount} more)
              </span>
            </>
          )}
        </button>
      )}
        </div>
      </LazyMotion>
    </MotionConfig>
  );
};
