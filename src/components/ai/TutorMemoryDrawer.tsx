'use client';

import { useEffect, useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { Dialog } from '../common/Dialog';
import { ObsidianSelect } from '../common/ObsidianSelect';
import { DESTRUCTIVE_PILL, FOCUS_RING, SANS_STYLE, SECONDARY_PILL } from '../common/uiTokens';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { useChats } from './ChatProvider';

type AcademicLevel = 'lycee' | 'bac' | 'prepa' | 'licence' | 'master' | 'ingenieur';
type AcademicLevelSource = 'default' | 'auto_detected' | 'user_override';
type TeachingMode = 'exam_rigor' | 'guided_hints' | 'concept_first' | 'direct';
type RigorHabit =
  | 'show_all_steps'
  | 'verify_units_and_domain'
  | 'flag_common_mistakes'
  | 'use_course_notation';

interface ProfileState {
  academicLevel: AcademicLevel;
  academicLevelSource: AcademicLevelSource;
  detectedTrack: string;
  detectedSource: string;
  teachingMode: TeachingMode;
  rigorHabits: RigorHabit[];
  autoLearn: boolean;
  memoryEnabled: boolean;
}

function formatProvenanceBadge(source: AcademicLevelSource, detectedSource: string): string {
  if (source === 'user_override') return 'Manual override';
  if (source === 'auto_detected') {
    if (detectedSource === 'timetable') return 'Auto-detected from timetable';
    if (detectedSource === 'chat') return 'Auto-detected from chat';
    if (detectedSource === 'documents') return 'Auto-detected from documents';
    if (detectedSource === 'subjects') return 'Auto-detected from subjects';
    return 'Auto-detected';
  }
  return 'Auto-detects from your activity';
}

interface ScopedMemoryItem {
  prefKey: string;
  summary: string;
  subjectId: string | null;
  subjectLabel: string | null;
  updatedAt?: string;
}

const ALL_RIGOR_HABITS: RigorHabit[] = [
  'show_all_steps',
  'verify_units_and_domain',
  'flag_common_mistakes',
  'use_course_notation',
];

const DEFAULT_PROFILE: ProfileState = {
  academicLevel: 'licence',
  academicLevelSource: 'default',
  detectedTrack: '',
  detectedSource: '',
  teachingMode: 'exam_rigor',
  rigorHabits: ALL_RIGOR_HABITS,
  autoLearn: true,
  memoryEnabled: true,
};

const ACADEMIC_LEVELS: readonly { value: AcademicLevel; label: string }[] = [
  { value: 'lycee', label: 'Lycée' },
  { value: 'bac', label: 'Bac' },
  { value: 'prepa', label: 'Prépa / CPGE' },
  { value: 'licence', label: 'Licence / Undergrad' },
  { value: 'master', label: 'Master' },
  { value: 'ingenieur', label: 'Cycle Ingénieur' },
];

export function TutorMemoryDrawer({ onClose }: { onClose: () => void }) {
  const { notify, subjects } = useWorkspace();
  const { conversations } = useChats();
  const [profile, setProfile] = useState<ProfileState>(DEFAULT_PROFILE);
  const [scopedItems, setScopedItems] = useState<ScopedMemoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingLevel, setSavingLevel] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [togglingPause, setTogglingPause] = useState(false);
  const [proactiveEnabled, setProactiveEnabled] = useState(true);
  const [togglingProactive, setTogglingProactive] = useState(false);
  const [newNoteText, setNewNoteText] = useState('');
  const [newNoteSubjectId, setNewNoteSubjectId] = useState('');
  const [addingNote, setAddingNote] = useState(false);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      fetch('/api/assistant/preferences', { method: 'GET', cache: 'no-store', signal: controller.signal }),
      fetch('/api/assistant/memory', { method: 'GET', cache: 'no-store', signal: controller.signal }),
      fetch('/api/assistant/proactive/preferences', { method: 'GET', cache: 'no-store', signal: controller.signal }),
    ])
      .then(async ([prefRes, memRes, proactiveRes]) => {
        if (!prefRes.ok) throw new Error('Could not load saved memory.');
        const prefJson = (await prefRes.json()) as {
          preferences?: Partial<ProfileState>;
        };
        const memJson = memRes.ok
          ? ((await memRes.json()) as { memoryEnabled?: boolean; items?: ScopedMemoryItem[] })
          : { memoryEnabled: true, items: [] };
        const proactiveJson = proactiveRes.ok
          ? ((await proactiveRes.json()) as { preferences?: { enabled?: boolean } })
          : { preferences: { enabled: true } };
        setProactiveEnabled(proactiveJson.preferences?.enabled !== false);
        const p = prefJson.preferences ?? {};
        setProfile({
          academicLevel: p.academicLevel ?? DEFAULT_PROFILE.academicLevel,
          academicLevelSource: p.academicLevelSource ?? 'default',
          detectedTrack: typeof p.detectedTrack === 'string' ? p.detectedTrack : '',
          detectedSource: typeof p.detectedSource === 'string' ? p.detectedSource : '',
          teachingMode: p.teachingMode ?? DEFAULT_PROFILE.teachingMode,
          rigorHabits: Array.isArray(p.rigorHabits) && p.rigorHabits.length > 0 ? p.rigorHabits : ALL_RIGOR_HABITS,
          autoLearn: p.autoLearn !== false,
          memoryEnabled: memJson.memoryEnabled !== false && p.memoryEnabled !== false,
        });
        setScopedItems(Array.isArray(memJson.items) ? memJson.items : []);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : 'Could not load memory settings.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function handleAcademicLevelChange(nextLevel: AcademicLevel, resetToAuto = false) {
    if (!profile.memoryEnabled || savingLevel) return;
    const previous = profile;
    setProfile((prev) => ({
      ...prev,
      academicLevel: nextLevel,
      academicLevelSource: resetToAuto ? 'default' : 'user_override',
      ...(resetToAuto ? {} : { detectedTrack: '', detectedSource: '' }),
    }));
    setSavingLevel(true);
    setError('');
    const recentChatMessages = resetToAuto
      ? conversations
          .flatMap((c) => c.messages)
          .filter((m) => m.sender === 'user' && m.text.trim().length > 0)
          .map((m) => m.text.trim().slice(0, 400))
          .slice(-6)
          .reverse()
      : undefined;
    try {
      const res = await fetch('/api/assistant/preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          profileV2: true,
          academicLevel: nextLevel,
          teachingMode: profile.teachingMode,
          rigorHabits: ALL_RIGOR_HABITS,
          autoLearn: true,
          ...(resetToAuto ? { resetLevelToAuto: true, recentChatMessages } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        preferences?: Partial<ProfileState>;
        error?: { code?: string };
      };
      if (!res.ok) {
        setProfile(previous);
        throw new Error(body.error?.code ? `Unable to save (${body.error.code}).` : 'Unable to update academic level.');
      }
      if (body.preferences) {
        const p = body.preferences;
        setProfile((prev) => ({
          ...prev,
          academicLevel: p.academicLevel ?? prev.academicLevel,
          academicLevelSource: p.academicLevelSource ?? (resetToAuto ? 'default' : 'user_override'),
          detectedTrack: typeof p.detectedTrack === 'string' ? p.detectedTrack : '',
          detectedSource: typeof p.detectedSource === 'string' ? p.detectedSource : '',
        }));
      }
      notify(resetToAuto ? 'Academic level reset to automatic detection.' : 'Academic level updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update academic level.');
    } finally {
      setSavingLevel(false);
    }
  }

  async function handleTogglePauseMemory() {
    if (togglingPause) return;
    setTogglingPause(true);
    setError('');
    const nextEnabled = !profile.memoryEnabled;
    try {
      const res = await fetch('/api/assistant/memory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ action: 'set_enabled', enabled: nextEnabled }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
        throw new Error(body.error?.code ? `Unable to update (${body.error.code}).` : 'Could not update memory status.');
      }
      if (!nextEnabled) {
        setProfile({ ...DEFAULT_PROFILE, memoryEnabled: false });
        setScopedItems([]);
      } else {
        setProfile({ ...DEFAULT_PROFILE, memoryEnabled: true });
        try {
          const prefRes = await fetch('/api/assistant/preferences', { method: 'GET', cache: 'no-store' });
          if (prefRes.ok) {
            const prefJson = (await prefRes.json()) as { preferences?: Partial<ProfileState> };
            const p = prefJson.preferences ?? {};
            setProfile({
              academicLevel: p.academicLevel ?? DEFAULT_PROFILE.academicLevel,
              academicLevelSource: p.academicLevelSource ?? 'default',
              detectedTrack: typeof p.detectedTrack === 'string' ? p.detectedTrack : '',
              detectedSource: typeof p.detectedSource === 'string' ? p.detectedSource : '',
              teachingMode: p.teachingMode ?? DEFAULT_PROFILE.teachingMode,
              rigorHabits: ALL_RIGOR_HABITS,
              autoLearn: true,
              memoryEnabled: true,
            });
          }
        } catch {
          // Keep defaults on resume
        }
      }
      notify(nextEnabled ? 'Memory resumed.' : 'Memory paused and cleared.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update memory status.');
    } finally {
      setTogglingPause(false);
    }
  }

  async function handleAddScopedNote() {
    const trimmed = newNoteText.trim();
    if (trimmed.length < 2 || addingNote || !profile.memoryEnabled) return;
    setAddingNote(true);
    setError('');
    const chosenSubject = subjects.find((s) => s.id === newNoteSubjectId) ?? null;
    const slug =
      trimmed
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 28) || 'note';
    const prefKey = `note:${chosenSubject ? chosenSubject.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 14) + ':' : ''}${slug}_${Date.now().toString(36).slice(-4)}`.slice(0, 64);
    try {
      const res = await fetch('/api/assistant/memory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          prefKey,
          summary: trimmed.slice(0, 140),
          subjectId: chosenSubject?.id ?? null,
          subjectLabel: chosenSubject?.name ?? null,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        item?: ScopedMemoryItem;
        error?: { code?: string };
      };
      if (!res.ok || !body.item) {
        throw new Error(body.error?.code ? `Unable to save (${body.error.code}).` : 'Unable to save note.');
      }
      setScopedItems((prev) => [body.item!, ...prev.filter((i) => i.prefKey !== body.item!.prefKey)]);
      setNewNoteText('');
      notify('Memory note saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save note.');
    } finally {
      setAddingNote(false);
    }
  }

  async function handleDeleteScopedNote(prefKey: string) {
    if (deletingKey) return;
    setDeletingKey(prefKey);
    setError('');
    try {
      const res = await fetch(`/api/assistant/memory?prefKey=${encodeURIComponent(prefKey)}`, {
        method: 'DELETE',
        cache: 'no-store',
      });
      if (!res.ok) throw new Error('Could not remove note.');
      setScopedItems((prev) => prev.filter((item) => item.prefKey !== prefKey));
      notify('Memory note removed.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove note.');
    } finally {
      setDeletingKey(null);
    }
  }

  async function handleToggleProactiveSuggestions() {
    if (togglingProactive) return;
    const nextEnabled = !proactiveEnabled;
    setTogglingProactive(true);
    setError('');
    try {
      const res = await fetch('/api/assistant/proactive/preferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      if (!res.ok) {
        throw new Error('Could not update proactive suggestions setting.');
      }
      setProactiveEnabled(nextEnabled);
      notify(nextEnabled ? 'Proactive study suggestions enabled.' : 'Proactive study suggestions paused.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update proactive suggestions setting.');
    } finally {
      setTogglingProactive(false);
    }
  }

  async function handleClearAll() {
    setClearing(true);
    setError('');
    try {
      const res = await fetch('/api/assistant/preferences', {
        method: 'DELETE',
        cache: 'no-store',
      });
      if (!res.ok) throw new Error('Unable to clear memory.');
      setProfile({ ...DEFAULT_PROFILE, memoryEnabled: profile.memoryEnabled });
      setScopedItems([]);
      setConfirmClear(false);
      notify('All saved memory cleared.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to clear memory.');
    } finally {
      setClearing(false);
    }
  }

  return (
    <Dialog modal label="Memory" onClose={onClose}>
      <div
        style={SANS_STYLE}
        className="fixed inset-0 bg-black/85 z-[120] flex justify-end font-jakarta"
        onClick={onClose}
      >
        <aside
          aria-label="Memory"
          onClick={(e) => e.stopPropagation()}
          className="w-[92vw] max-w-[500px] h-[calc(100vh-24px)] m-3 rounded-2xl border border-white/[0.14] bg-[#050507] flex flex-col overflow-hidden"
        >
          {/* Header */}
          <div className="px-6 py-5 bg-black border-b border-white/[0.10] flex items-start justify-between gap-4 shrink-0">
            <div>
              <h2 className="text-[22px] font-extrabold text-white tracking-[-0.025em]">
                Memory
              </h2>
              <p className="text-[14.5px] font-medium text-zinc-300 mt-1 leading-snug">
                Auto-detected from your activity. Override or add notes anytime.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close memory settings"
              className={`w-10 h-10 rounded-full bg-[#050507] border border-white/[0.16] text-white/85 hover:text-white hover:bg-white/[0.1] hover:border-white/30 flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          {loading ? (
            <div className="p-6 text-[15.5px] text-zinc-200" role="status">
              Loading memory…
            </div>
          ) : (
            <div className="flex-1 flex flex-col min-h-0">
              <div className="flex-1 overflow-y-auto px-6 py-6 space-y-6 scrollbar-hide">
                {error && (
                  <div role="alert" className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-3 text-[14.5px] font-medium text-red-200">
                    {error}
                  </div>
                )}

                {!profile.memoryEnabled && (
                  <div className="rounded-xl border border-amber-400/35 bg-amber-400/[0.08] px-4 py-3.5 text-[14.5px] font-medium text-amber-200 flex items-center justify-between gap-3">
                    <span>Memory is paused. Nothing new is saved.</span>
                    <button
                      type="button"
                      disabled={togglingPause}
                      onClick={() => void handleTogglePauseMemory()}
                      className="px-4 py-1.5 rounded-full bg-white text-black font-bold text-[13.5px] shrink-0 cursor-pointer"
                    >
                      Resume
                    </button>
                  </div>
                )}

                {/* Section 1: Auto-Detected Level Override */}
                <section className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[13px] font-bold uppercase tracking-[0.08em] text-zinc-300">
                      Detected Context
                    </h3>
                    <button
                      type="button"
                      disabled={togglingPause}
                      onClick={() => void handleTogglePauseMemory()}
                      className="text-[14px] font-semibold text-zinc-300 hover:text-white transition-colors cursor-pointer"
                    >
                      {profile.memoryEnabled ? 'Pause Memory' : 'Resume Memory'}
                    </button>
                  </div>

                  <div className="rounded-2xl border border-white/[0.12] bg-black p-5 space-y-3">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span id="tutor-academic-level-label" className="text-[15.5px] font-bold text-white">
                        Academic Level
                      </span>
                      <span
                        className={`text-[12.5px] font-bold px-3 py-1 rounded-full border ${
                          profile.academicLevelSource === 'auto_detected'
                            ? 'border-emerald-500/35 text-emerald-300 bg-emerald-500/[0.10]'
                            : profile.academicLevelSource === 'user_override'
                              ? 'border-white/[0.18] text-zinc-100 bg-white/[0.06]'
                              : 'border-white/[0.12] text-zinc-300 bg-[#050507]'
                        }`}
                      >
                        {savingLevel ? 'Saving…' : formatProvenanceBadge(profile.academicLevelSource, profile.detectedSource)}
                      </span>
                    </div>
                    {profile.detectedTrack && profile.academicLevelSource === 'auto_detected' && (
                      <div className="flex items-center gap-2">
                        <span className="text-[13px] font-semibold text-zinc-200 bg-white/[0.06] border border-white/[0.12] px-3 py-1 rounded-lg">
                          Detected track: {profile.detectedTrack}
                        </span>
                      </div>
                    )}
                    <ObsidianSelect
                      id="tutor-academic-level"
                      ariaLabelledBy="tutor-academic-level-label"
                      disabled={!profile.memoryEnabled || savingLevel}
                      value={profile.academicLevel}
                      options={ACADEMIC_LEVELS}
                      onChange={(nextLevel) => void handleAcademicLevelChange(nextLevel, false)}
                      placement="bottom"
                      matchTriggerWidth
                      className="w-full"
                      triggerClassName="w-full h-12 rounded-xl bg-[#050507] px-4 text-[15px] font-semibold text-white"
                    />
                    {profile.academicLevelSource === 'user_override' && profile.memoryEnabled && (
                      <div className="flex justify-end pt-1">
                        <button
                          type="button"
                          disabled={savingLevel}
                          onClick={() => void handleAcademicLevelChange('licence', true)}
                          className="text-[13.5px] font-semibold text-zinc-200 hover:text-white underline underline-offset-4 cursor-pointer disabled:opacity-50"
                        >
                          Reset to Auto
                        </button>
                      </div>
                    )}
                  </div>
                </section>

                {/* Section 1b: Proactive Study Suggestions Toggle */}
                <section className="space-y-3 pt-3 border-t border-white/[0.08]">
                  <div className="rounded-2xl border border-white/[0.12] bg-black p-4 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <h3 className="text-[15px] font-bold text-white">Proactive study suggestions</h3>
                      <p className="text-[13.5px] text-zinc-300 mt-0.5 leading-snug">
                        Quietly suggest study slots, checklist steps, or flashcards when helpful.
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={proactiveEnabled}
                      disabled={togglingProactive}
                      data-testid="toggle-proactive-suggestions"
                      onClick={() => void handleToggleProactiveSuggestions()}
                      className={`min-h-[40px] px-4 rounded-xl font-bold text-[13.5px] shrink-0 transition-colors cursor-pointer disabled:opacity-50 ${
                        proactiveEnabled
                          ? 'bg-white text-black hover:bg-zinc-200'
                          : 'bg-white/[0.08] text-zinc-200 border border-white/[0.14] hover:bg-white/[0.14]'
                      } ${FOCUS_RING}`}
                    >
                      {togglingProactive ? 'Saving…' : proactiveEnabled ? 'On' : 'Off'}
                    </button>
                  </div>
                </section>

                {/* Section 2: What GetStudy Knows + Additional Info */}
                <section className="space-y-4 pt-3 border-t border-white/[0.08]">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[13px] font-bold uppercase tracking-[0.08em] text-zinc-300">
                      What GetStudy Knows ({scopedItems.length})
                    </h3>
                  </div>

                  <div className="flex gap-2">
                    <ObsidianSelect
                      ariaLabel="Subject scope for new memory note"
                      disabled={!profile.memoryEnabled}
                      value={newNoteSubjectId}
                      options={[
                        { value: '', label: 'General' },
                        ...subjects.map((s) => ({ value: s.id, label: s.name })),
                      ]}
                      onChange={(nextId) => setNewNoteSubjectId(nextId)}
                      placement="bottom"
                      className="w-[144px] shrink-0"
                      triggerClassName="w-full h-12 rounded-xl bg-black px-3.5 text-[14.5px] font-semibold text-zinc-100"
                      menuClassName="min-w-[190px]"
                    />
                    <input
                      type="text"
                      maxLength={140}
                      disabled={!profile.memoryEnabled}
                      value={newNoteText}
                      onChange={(e) => setNewNoteText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleAddScopedNote();
                        }
                      }}
                      placeholder="Add personal info or note..."
                      aria-label="Add memory note"
                      className="flex-1 min-w-0 h-12 rounded-xl bg-black border border-white/[0.14] px-4 text-[15px] text-white placeholder:text-zinc-400 focus:border-white/35 disabled:opacity-50"
                    />
                    <button
                      type="button"
                      disabled={!profile.memoryEnabled || addingNote || newNoteText.trim().length < 2}
                      onClick={() => void handleAddScopedNote()}
                      aria-label="Save memory note"
                      className={`h-12 w-12 rounded-xl bg-white/[0.08] hover:bg-white/[0.16] border border-white/[0.14] text-white flex items-center justify-center shrink-0 transition-colors cursor-pointer disabled:opacity-40 ${FOCUS_RING}`}
                    >
                      <Plus className="w-[18px] h-[18px]" aria-hidden="true" />
                    </button>
                  </div>

                  {scopedItems.length === 0 ? (
                    <div className="rounded-2xl border border-white/[0.10] bg-black px-4 py-4 text-[14.5px] text-zinc-300 leading-relaxed">
                      No saved notes yet. GetStudy picks up your habits as you chat, or add notes above anytime.
                    </div>
                  ) : (
                    <ul className="space-y-3">
                      {scopedItems.map((item) => (
                        <li
                          key={item.prefKey}
                          className="rounded-2xl border border-white/[0.12] bg-black px-4 py-3.5 flex items-start justify-between gap-3"
                        >
                          <div className="min-w-0">
                            <span className="inline-block text-[12px] font-bold uppercase tracking-[0.07em] text-zinc-400 mb-1">
                              {item.subjectLabel || 'General'}
                            </span>
                            <p className="text-[15px] font-medium text-white leading-relaxed break-words">
                              {item.summary}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={deletingKey === item.prefKey}
                            onClick={() => void handleDeleteScopedNote(item.prefKey)}
                            aria-label={`Remove memory: ${item.summary}`}
                            className={`w-9 h-9 rounded-lg hover:bg-red-500/15 text-zinc-400 hover:text-red-400 flex items-center justify-center shrink-0 transition-colors cursor-pointer ${FOCUS_RING}`}
                            title="Remove"
                          >
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>

              {/* Footer */}
              <div className="px-6 py-4 bg-black border-t border-white/[0.10] flex items-center justify-between gap-3 shrink-0">
                {confirmClear ? (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={clearing}
                      onClick={() => void handleClearAll()}
                      className={`${DESTRUCTIVE_PILL} h-11 px-4 text-[14px]`}
                    >
                      {clearing ? 'Clearing…' : 'Confirm Clear All'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClear(false)}
                      className="px-3 py-2 text-[14px] font-semibold text-zinc-300 hover:text-white cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={clearing}
                    onClick={() => setConfirmClear(true)}
                    className={`${DESTRUCTIVE_PILL} h-11 px-4 text-[14px]`}
                  >
                    Clear All Memory
                  </button>
                )}

                <button
                  type="button"
                  onClick={onClose}
                  className={`${SECONDARY_PILL} h-11 px-5 text-[14.5px] font-bold`}
                >
                  Done
                </button>
              </div>
            </div>
          )}
        </aside>
      </div>
    </Dialog>
  );
}
