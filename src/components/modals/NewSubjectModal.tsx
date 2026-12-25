import React, { useState, useRef, useEffect, memo } from 'react';
import { X, Plus, Minus, SlidersHorizontal, User, ChevronDown, Palette, Check } from 'lucide-react';
import { Dialog } from '../common/Dialog';
import { AiAssistantInlineHint } from './AiAssistantInlineHint';
import {
  FOCUS_RING,
  NUMERAL_STYLE as LANDING_NUMERAL_STYLE,
  SANS_STYLE as LANDING_SANS_STYLE,
} from '../common/uiTokens';
import type { SubjectData } from '../../types';

interface NewSubjectModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (subject: Omit<SubjectData, 'id' | 'chapters'>) => Promise<void>;
}

const QUICK_COEFFS = [1, 2, 3, 4, 5] as const;

const COLOR_PRESETS = [
  { hex: '#d4d4d8', name: 'Zinc' },
  { hex: '#38bdf8', name: 'Sky' },
  { hex: '#34d399', name: 'Emerald' },
  { hex: '#fbbf24', name: 'Amber' },
  { hex: '#f87171', name: 'Coral' },
  { hex: '#a78bfa', name: 'Violet' },
  { hex: '#f472b6', name: 'Pink' },
  { hex: '#fb923c', name: 'Orange' },
] as const;

const clampCoeff = (val: number) => Math.min(20, Math.max(0.5, Math.round(val * 2) / 2));

const NewSubjectModalComponent: React.FC<NewSubjectModalProps> = ({
  isOpen,
  onClose,
  onSubmit,
}) => {
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState('');
  const [coefficient, setCoefficient] = useState<number>(3);
  const [customOpen, setCustomOpen] = useState(false);
  const [customInput, setCustomInput] = useState('6');
  const [color, setColor] = useState('#38bdf8');
  const [colorPopoverOpen, setColorPopoverOpen] = useState(false);
  const [professor, setProfessor] = useState('');
  const [showDetails, setShowDetails] = useState(false);

  const nameInputRef = useRef<HTMLInputElement>(null);
  const coeffGroupRef = useRef<HTMLDivElement>(null);
  const customInputRef = useRef<HTMLInputElement>(null);
  const colorPopoverRef = useRef<HTMLDivElement>(null);
  const customColorInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!customOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (coeffGroupRef.current && !coeffGroupRef.current.contains(e.target as Node)) {
        setCustomOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [customOpen]);

  useEffect(() => {
    if (!colorPopoverOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (colorPopoverRef.current && !colorPopoverRef.current.contains(e.target as Node)) {
        setColorPopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [colorPopoverOpen]);

  useEffect(() => {
    if (customOpen) {
      requestAnimationFrame(() => {
        customInputRef.current?.focus();
        customInputRef.current?.select();
      });
    }
  }, [customOpen]);

  if (!isOpen) return null;

  const isPresetCoeff = QUICK_COEFFS.includes(coefficient as (typeof QUICK_COEFFS)[number]);
  const isCustomCoeff = !isPresetCoeff;
  const activePreset = COLOR_PRESETS.find((c) => c.hex.toLowerCase() === color.toLowerCase());
  const colorLabel = activePreset ? activePreset.name : color.toUpperCase();

  const resetForm = () => {
    setName('');
    setNameError('');
    setCoefficient(3);
    setCustomOpen(false);
    setCustomInput('6');
    setColor('#38bdf8');
    setColorPopoverOpen(false);
    setProfessor('');
    setShowDetails(false);
  };

  const handleClose = () => {
    if (saving) return;
    resetForm();
    onClose();
  };

  const openCustomPicker = () => {
    setColorPopoverOpen(false);
    if (customOpen) {
      setCustomOpen(false);
      return;
    }
    const seed = isCustomCoeff ? coefficient : 6;
    setCustomInput(String(seed));
    setCustomOpen(true);
  };

  const applyCustomValue = (raw: string) => {
    const parsed = parseFloat(raw.replace(',', '.'));
    if (!Number.isNaN(parsed) && parsed > 0) {
      const clamped = clampCoeff(parsed);
      setCoefficient(clamped);
      setCustomInput(String(clamped));
    }
  };

  const stepCustomCoeff = (delta: number) => {
    const current = parseFloat(customInput.replace(',', '.'));
    const base = Number.isNaN(current) ? coefficient : current;
    const next = clampCoeff(base + delta);
    setCoefficient(next);
    setCustomInput(String(next));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setNameError('Please enter a subject name.');
      nameInputRef.current?.focus();
      return;
    }

    setSaving(true);
    try {
      await onSubmit({
        name: trimmed,
        color,
        professor: professor.trim() || undefined,
        coefficient: coefficient || 1,
      });
      resetForm();
      onClose();
    } catch (cause) {
      setNameError(cause instanceof Error ? cause.message : 'Could not save. Try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      label="New Subject"
      onClose={() => {
        if (colorPopoverOpen) {
          setColorPopoverOpen(false);
          return;
        }
        if (customOpen) {
          setCustomOpen(false);
          return;
        }
        handleClose();
      }}
    >
      <div
        style={LANDING_SANS_STYLE}
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
        onClick={handleClose}
      >
        <section
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
          className="relative w-full max-w-[560px] rounded-2xl bg-[#050507] border border-white/[0.14] flex flex-col outline-none focus:outline-none focus-visible:outline-none"
        >
          {/* Hidden native color picker triggered by the custom palette icon */}
          <input
            ref={customColorInputRef}
            type="color"
            value={color}
            onChange={(event) => setColor(event.target.value)}
            aria-label="Custom subject color"
            className="sr-only"
          />

          <form onSubmit={handleSubmit} noValidate className="flex flex-col">
            {/* 1. Direct Quick-Capture Canvas */}
            <div className="px-6 pt-5 pb-4 flex flex-col gap-1.5">
              <div className="flex items-start justify-between gap-3">
                <input
                  ref={nameInputRef}
                  id="quick-subject-name"
                  type="text"
                  autoFocus
                  data-autofocus
                  value={name}
                  aria-label="Subject name"
                  aria-invalid={!!nameError}
                  aria-describedby={nameError ? 'quick-subject-error' : undefined}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (nameError) setNameError('');
                  }}
                  placeholder="Subject name..."
                  className="flex-1 min-w-0 bg-transparent text-[21px] sm:text-[22px] font-extrabold text-white placeholder:text-white/50 outline-none tracking-[-0.025em] leading-[1.25] caret-white"
                />

                <button
                  type="button"
                  onClick={handleClose}
                  aria-label="Close new subject popup"
                  title="Close (Esc)"
                  className={`w-8 h-8 -mr-1 -mt-0.5 rounded-full text-white/65 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                >
                  <X className="w-[18px] h-[18px]" aria-hidden="true" />
                </button>
              </div>

              {nameError && (
                <p id="quick-subject-error" role="alert" className="text-[13px] font-medium text-red-400">
                  {nameError}
                </p>
              )}
            </div>

            {/* 2. One-Row Core Controls: Coefficient Selector + Inline Color Pill */}
            <div className="px-6 pb-4 flex items-center flex-wrap gap-2">
              <div ref={coeffGroupRef} className="relative inline-flex items-center">
                <div
                  role="radiogroup"
                  aria-label="Subject coefficient"
                  className="inline-flex items-center rounded-xl bg-[#000000] border border-white/[0.14] p-0.5"
                >
                  <span className="px-2.5 text-[12.5px] font-semibold text-white/55 select-none">
                    Coeff.
                  </span>
                  {QUICK_COEFFS.map((val) => {
                    const active = coefficient === val;
                    return (
                      <button
                        key={val}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => {
                          setCoefficient(val);
                          setCustomOpen(false);
                        }}
                        style={LANDING_NUMERAL_STYLE}
                        className={`h-8 w-8 rounded-[9px] text-[13.5px] font-bold tabular-nums transition-colors cursor-pointer ${FOCUS_RING} ${
                          active
                            ? 'bg-white/[0.14] text-white'
                            : 'text-white/60 hover:text-white'
                        }`}
                      >
                        {val}
                      </button>
                    );
                  })}

                  <span
                    className="w-px h-4 bg-white/[0.12] mx-0.5 shrink-0"
                    aria-hidden="true"
                  />

                  <button
                    type="button"
                    aria-pressed={isCustomCoeff}
                    aria-haspopup="dialog"
                    aria-expanded={customOpen}
                    aria-label={
                      isCustomCoeff
                        ? `Custom coefficient ${coefficient}`
                        : 'Custom coefficient'
                    }
                    title="Custom coefficient"
                    onClick={openCustomPicker}
                    style={LANDING_NUMERAL_STYLE}
                    className={`h-8 rounded-[9px] text-[13.5px] font-bold tabular-nums flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING} ${
                      isCustomCoeff
                        ? 'px-2.5 min-w-[32px] bg-white/[0.14] text-white'
                        : customOpen
                          ? 'w-8 bg-white/[0.1] text-white'
                          : 'w-8 text-white/55 hover:text-white hover:bg-white/[0.06]'
                    }`}
                  >
                    {isCustomCoeff ? (
                      coefficient
                    ) : (
                      <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                  </button>
                </div>

                {customOpen && (
                  <div
                    role="dialog"
                    aria-label="Custom coefficient"
                    className="absolute right-0 top-full mt-2 z-30 inline-flex items-center gap-1 rounded-xl bg-[#0a0a0d] border border-white/[0.16] p-1 shadow-[0_14px_34px_rgba(0,0,0,0.85)]"
                  >
                    <button
                      type="button"
                      onClick={() => stepCustomCoeff(-1)}
                      aria-label="Decrease coefficient"
                      className={`w-8 h-8 rounded-[8px] text-white/65 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
                    >
                      <Minus className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <input
                      ref={customInputRef}
                      type="text"
                      inputMode="decimal"
                      value={customInput}
                      aria-label="Custom coefficient value"
                      onChange={(e) => {
                        const raw = e.target.value;
                        if (!/^\d*([.,]\d?)?$/.test(raw)) return;
                        setCustomInput(raw);
                        if (raw && !raw.endsWith('.') && !raw.endsWith(',')) {
                          const parsed = parseFloat(raw.replace(',', '.'));
                          if (!Number.isNaN(parsed) && parsed > 0) {
                            setCoefficient(clampCoeff(parsed));
                          }
                        }
                      }}
                      onBlur={() => applyCustomValue(customInput)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          applyCustomValue(customInput);
                          setCustomOpen(false);
                        } else if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          stepCustomCoeff(1);
                        } else if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          stepCustomCoeff(-1);
                        }
                      }}
                      style={LANDING_NUMERAL_STYLE}
                      className="w-12 h-8 rounded-[8px] bg-[#000000] border border-white/[0.14] focus:border-white/35 text-center text-[13.5px] font-bold text-white tabular-nums outline-none caret-white"
                    />
                    <button
                      type="button"
                      onClick={() => stepCustomCoeff(1)}
                      aria-label="Increase coefficient"
                      className={`w-8 h-8 rounded-[8px] text-white/65 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
                    >
                      <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>

              {/* Compact Inline Color Pill */}
              <div ref={colorPopoverRef} className="relative inline-flex items-center">
                <button
                  type="button"
                  onClick={() => {
                    setCustomOpen(false);
                    setColorPopoverOpen((prev) => !prev);
                  }}
                  aria-label={`Subject color: ${colorLabel}`}
                  aria-expanded={colorPopoverOpen}
                  aria-haspopup="dialog"
                  className={`h-9 px-3 rounded-xl bg-[#000000] border transition-colors inline-flex items-center gap-2 text-[13px] font-semibold cursor-pointer ${FOCUS_RING} ${
                    colorPopoverOpen
                      ? 'border-white/35 text-white'
                      : 'border-white/[0.14] text-zinc-200 hover:border-white/25 hover:text-white'
                  }`}
                >
                  <span
                    className="w-3 h-3 rounded-full shrink-0"
                    style={{ backgroundColor: color }}
                    aria-hidden="true"
                  />
                  <span>{colorLabel}</span>
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-white/55 transition-transform ${
                      colorPopoverOpen ? 'rotate-180' : ''
                    }`}
                    aria-hidden="true"
                  />
                </button>

                {colorPopoverOpen && (
                  <div
                    role="dialog"
                    aria-label="Choose subject color"
                    className="absolute left-0 top-full mt-2 z-30 rounded-xl bg-[#0a0a0d] border border-white/[0.16] p-2.5 shadow-[0_16px_40px_rgba(0,0,0,0.9)] flex items-center gap-1.5"
                  >
                    {COLOR_PRESETS.map((preset) => {
                      const selected = preset.hex.toLowerCase() === color.toLowerCase();
                      return (
                        <button
                          key={preset.hex}
                          type="button"
                          aria-label={preset.name}
                          aria-pressed={selected}
                          title={preset.name}
                          onClick={() => {
                            setColor(preset.hex);
                            setColorPopoverOpen(false);
                          }}
                          className={`w-6 h-6 rounded-full flex items-center justify-center transition-transform cursor-pointer ${FOCUS_RING} ${
                            selected
                              ? 'ring-2 ring-white ring-offset-2 ring-offset-[#0a0a0d] scale-105'
                              : 'hover:scale-110'
                          }`}
                          style={{ backgroundColor: preset.hex }}
                        >
                          {selected && (
                            <Check className="w-3 h-3 text-black stroke-[3]" aria-hidden="true" />
                          )}
                        </button>
                      );
                    })}
                    <span className="w-px h-4 bg-white/[0.14] mx-0.5 shrink-0" aria-hidden="true" />
                    <button
                      type="button"
                      onClick={() => customColorInputRef.current?.click()}
                      aria-label="Custom color"
                      title="Custom color"
                      className={`w-6 h-6 rounded-full border border-dashed border-white/35 hover:border-white/70 bg-white/[0.04] hover:bg-white/[0.1] text-white/75 hover:text-white flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
                    >
                      <Palette className="w-3 h-3" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* 3. Optional Instructor Drawer (Code is auto-generated in backend) */}
            {showDetails && (
              <div className="px-6 py-3.5 border-t border-white/[0.08] flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <span className="text-[12.5px] font-bold uppercase tracking-[0.08em] text-white/55">
                    Instructor
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowDetails(false)}
                    className={`text-[12.5px] font-semibold text-white/55 hover:text-white px-2 py-0.5 -mr-2 rounded-md hover:bg-white/[0.06] transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    Hide
                  </button>
                </div>

                <div className="flex items-center gap-2.5 h-10 px-3 rounded-xl bg-[#000000] border border-white/[0.14] focus-within:border-white/35 transition-colors">
                  <User className="w-3.5 h-3.5 text-white/50 shrink-0" aria-hidden="true" />
                  <input
                    type="text"
                    value={professor}
                    onChange={(e) => setProfessor(e.target.value)}
                    aria-label="Instructor (optional)"
                    placeholder="Instructor (optional)"
                    className="w-full bg-transparent text-[13.5px] font-medium text-white placeholder:text-white/45 outline-none caret-white"
                  />
                </div>
              </div>
            )}

            <AiAssistantInlineHint
              prefix="You can also create subjects by talking to the"
              onNavigate={handleClose}
            />

            {/* 4. Framed #000000 Footer */}
            <div className="px-5 sm:px-6 py-3.5 border-t border-white/[0.1] bg-[#000000] rounded-b-2xl flex items-center justify-between gap-2">
              <div className="flex items-center gap-1 -ml-2">
                {!showDetails && (
                  <button
                    type="button"
                    onClick={() => setShowDetails(true)}
                    className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-[13px] font-semibold text-white/65 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Instructor</span>
                  </button>
                )}
              </div>

              <button
                type="submit"
                disabled={saving}
                className={`inline-flex items-center gap-1.5 px-5 py-2 rounded-full bg-white hover:bg-white/90 text-black text-[14px] font-bold transition-colors cursor-pointer shrink-0 ml-auto ${FOCUS_RING}`}
              >
                <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                <span>Add subject</span>
              </button>
            </div>
          </form>
        </section>
      </div>
    </Dialog>
  );
};

export const NewSubjectModal = memo(NewSubjectModalComponent);
