'use client';

import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { Dialog } from '../common/Dialog';
import { useWorkspace } from '../workspace/WorkspaceContext';

type TutorLanguage = 'fr' | 'en' | 'ar';
type TutorDepth = 'concise' | 'standard' | 'detailed';

interface MemoryState {
  language: TutorLanguage;
  depth: TutorDepth;
  courseFirst: boolean;
  studyGoal: string;
  studyNotes: string;
  hasCustomMemory: boolean;
  updatedAt: string | null;
}

const DEFAULT_STATE: MemoryState = {
  language: 'fr',
  depth: 'standard',
  courseFirst: true,
  studyGoal: '',
  studyNotes: '',
  hasCustomMemory: false,
  updatedAt: null,
};

export function TutorMemoryDrawer({ onClose }: { onClose: () => void }) {
  const { notify } = useWorkspace();
  const [form, setForm] = useState<MemoryState>(DEFAULT_STATE);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/assistant/preferences', {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error('Could not load saved memory.');
        const data = (await res.json()) as { preferences?: MemoryState };
        if (data.preferences) setForm(data.preferences);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : 'Could not load saved memory.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const res = await fetch('/api/assistant/preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          language: form.language,
          depth: form.depth,
          courseFirst: form.courseFirst,
          studyGoal: form.studyGoal,
          studyNotes: form.studyNotes,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        preferences?: MemoryState;
        error?: { code?: string };
      };
      if (!res.ok || !body.preferences) {
        throw new Error(body.error?.code ? `Unable to save (${body.error.code}).` : 'Unable to save preferences.');
      }
      setForm(body.preferences);
      notify('Tutor preferences and memory saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save preferences.');
    } finally {
      setSaving(false);
    }
  }

  async function handleClear() {
    setClearing(true);
    setError('');
    try {
      const res = await fetch('/api/assistant/preferences', {
        method: 'DELETE',
        cache: 'no-store',
      });
      const body = (await res.json().catch(() => ({}))) as {
        preferences?: MemoryState;
        error?: { code?: string };
      };
      if (!res.ok) {
        throw new Error(body.error?.code ? `Unable to clear (${body.error.code}).` : 'Unable to clear memory.');
      }
      setForm(body.preferences ?? DEFAULT_STATE);
      notify('Tutor memory cleared.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to clear memory.');
    } finally {
      setClearing(false);
    }
  }

  return (
    <Dialog modal label="Tutor memory and preferences" onClose={onClose}>
      <div
        className="fixed inset-0 bg-black/85 z-[120] flex justify-end font-jakarta"
        onClick={onClose}
      >
        <aside
          aria-label="Tutor memory and preferences"
          onClick={(e) => e.stopPropagation()}
          className="w-[92vw] max-w-[440px] h-[calc(100vh-24px)] m-3 rounded-2xl border border-white/[0.14] bg-[#050507] flex flex-col overflow-hidden"
        >
          <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.10] flex items-start justify-between gap-4">
            <div>
              <h2 className="text-base font-bold text-white tracking-tight">
                Memory &amp; Preferences
              </h2>
              <p className="text-xs text-zinc-400 mt-1">
                Private to your account. Editable or clearable anytime.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close memory preferences"
              className="w-9 h-9 rounded-full bg-[#050507] border border-white/[0.16] text-white/85 hover:text-white hover:bg-white/[0.1] hover:border-white/30 flex items-center justify-center transition-colors cursor-pointer shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          {loading ? (
            <div className="p-6 text-sm text-zinc-400" role="status">
              Loading preferences…
            </div>
          ) : (
            <form onSubmit={handleSave} className="flex-1 flex flex-col min-h-0">
              <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5 scrollbar-hide">
                {error && (
                  <div role="alert" className="rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-200">
                    {error}
                  </div>
                )}

                <div>
                  <label htmlFor="tutor-pref-language" className="block text-xs font-semibold text-zinc-400 mb-2">
                    Language
                  </label>
                  <select
                    id="tutor-pref-language"
                    value={form.language}
                    onChange={(e) => setForm((prev) => ({ ...prev, language: e.target.value as TutorLanguage }))}
                    className="w-full h-11 rounded-xl bg-black border border-white/[0.12] px-3.5 text-sm text-white focus:outline-none focus:border-white/35 transition-colors"
                  >
                    <option value="fr">Français</option>
                    <option value="en">English</option>
                    <option value="ar">العربية</option>
                  </select>
                </div>

                <div>
                  <span className="block text-xs font-semibold text-zinc-400 mb-2">
                    Explanation Depth
                  </span>
                  <div className="grid grid-cols-3 gap-2">
                    {(['concise', 'standard', 'detailed'] as const).map((depth) => {
                      const active = form.depth === depth;
                      return (
                        <button
                          key={depth}
                          type="button"
                          onClick={() => setForm((prev) => ({ ...prev, depth }))}
                          aria-pressed={active}
                          className={`h-10 px-3 rounded-xl text-sm font-semibold border capitalize transition-colors cursor-pointer ${
                            active
                              ? 'bg-white text-black border-white'
                              : 'bg-black text-zinc-300 border-white/[0.12] hover:border-white/30 hover:text-white'
                          }`}
                        >
                          {depth}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <label className="flex items-start gap-3 rounded-xl border border-white/[0.12] bg-black p-3.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.courseFirst}
                    onChange={(e) => setForm((prev) => ({ ...prev, courseFirst: e.target.checked }))}
                    className="mt-1 h-4 w-4 accent-white"
                  />
                  <span className="text-sm text-zinc-200 leading-snug">
                    <strong className="block text-white font-semibold">Course-first grounding</strong>
                    <span className="text-xs text-zinc-400">
                      Prioritize formulas and definitions from your uploaded courses.
                    </span>
                  </span>
                </label>

                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label htmlFor="tutor-pref-goal" className="text-xs font-semibold text-zinc-400">
                      Study Goal
                    </label>
                    <span className="text-xs font-space text-zinc-500 tabular-nums">{form.studyGoal.length}/400</span>
                  </div>
                  <input
                    id="tutor-pref-goal"
                    type="text"
                    maxLength={400}
                    value={form.studyGoal}
                    onChange={(e) => setForm((prev) => ({ ...prev, studyGoal: e.target.value }))}
                    placeholder="e.g. Prepare for Fourier Series & Linear ODE exams"
                    className="w-full h-11 rounded-xl bg-black border border-white/[0.12] px-3.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35 transition-colors"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label htmlFor="tutor-pref-notes" className="text-xs font-semibold text-zinc-400">
                      Study Notes &amp; Preferences
                    </label>
                    <span className="text-xs font-space text-zinc-500 tabular-nums">{form.studyNotes.length}/1200</span>
                  </div>
                  <textarea
                    id="tutor-pref-notes"
                    maxLength={1200}
                    rows={4}
                    value={form.studyNotes}
                    onChange={(e) => setForm((prev) => ({ ...prev, studyNotes: e.target.value }))}
                    placeholder="e.g. Always keep SI units explicit and explain sign conventions step-by-step."
                    className="w-full rounded-xl bg-black border border-white/[0.12] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35 resize-none transition-colors"
                  />
                </div>
              </div>

              <div className="px-6 py-4 bg-[#000000] border-t border-white/[0.10] flex items-center justify-between gap-3 shrink-0">
                <button
                  type="button"
                  disabled={saving || clearing}
                  onClick={handleClear}
                  className="px-4 py-2.5 rounded-full border border-red-500/35 text-red-300 hover:bg-red-500/10 text-sm font-semibold transition-colors cursor-pointer disabled:opacity-50"
                >
                  {clearing ? 'Clearing…' : 'Clear Memory'}
                </button>

                <button
                  type="submit"
                  disabled={saving || clearing}
                  className="px-5 py-2.5 rounded-full bg-white hover:bg-zinc-200 text-black text-sm font-bold transition-colors cursor-pointer disabled:opacity-50"
                >
                  {saving ? 'Saving…' : 'Save Preferences'}
                </button>
              </div>
            </form>
          )}
        </aside>
      </div>
    </Dialog>
  );
}
