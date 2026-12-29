'use client';

import { useEffect, useMemo, useState } from 'react';
import { Pencil, Plus, Trash2, X } from 'lucide-react';
import { ModalShell } from '../common/ModalShell';
import { ObsidianSelect } from '../common/ObsidianSelect';
import { CLOSE_ICON_BUTTON, FOCUS_RING, NUMERAL_STYLE, PRIMARY_PILL } from '../common/uiTokens';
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

interface ScopedMemoryItem {
  prefKey: string;
  summary: string;
  subjectId: string | null;
  subjectLabel: string | null;
  updatedAt?: string;
}

const DEFAULT_RIGOR_HABITS: RigorHabit[] = ['use_course_notation'];

const DEFAULT_PROFILE: ProfileState = {
  academicLevel: 'licence',
  academicLevelSource: 'default',
  detectedTrack: '',
  detectedSource: '',
  teachingMode: 'concept_first',
  rigorHabits: DEFAULT_RIGOR_HABITS,
  autoLearn: true,
  memoryEnabled: true,
};

const ACADEMIC_LEVELS: readonly { value: AcademicLevel; label: string }[] = [
  { value: 'lycee', label: 'Lycée' },
  { value: 'bac', label: 'Bac' },
  { value: 'prepa', label: 'Prépa / CPGE' },
  { value: 'licence', label: 'Licence' },
  { value: 'master', label: 'Master' },
  { value: 'ingenieur', label: 'Cycle Ingénieur' },
];

function formatStudyContextLine(profile: ProfileState): string {
  const levelLabel =
    ACADEMIC_LEVELS.find((item) => item.value === profile.academicLevel)?.label ?? 'Licence';
  if (profile.detectedTrack && profile.academicLevelSource === 'auto_detected') {
    return `${levelLabel} · ${profile.detectedTrack}`;
  }
  return levelLabel;
}

export function TutorMemoryDrawer({ onClose }: { readonly onClose: () => void }) {
  const { notify, subjects } = useWorkspace();
  const { conversations } = useChats();
  const [profile, setProfile] = useState<ProfileState>(DEFAULT_PROFILE);
  const [scopedItems, setScopedItems] = useState<ScopedMemoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingContext, setEditingContext] = useState(false);
  const [savingLevel, setSavingLevel] = useState(false);
  const [togglingPause, setTogglingPause] = useState(false);
  const [proactiveEnabled, setProactiveEnabled] = useState(true);
  const [togglingProactive, setTogglingProactive] = useState(false);
  const [newNoteText, setNewNoteText] = useState('');
  const [selectedFilterId, setSelectedFilterId] = useState<string>('all');
  const [noteSubjectId, setNoteSubjectId] = useState<string>('');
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
          rigorHabits:
            Array.isArray(p.rigorHabits) && p.rigorHabits.length > 0
              ? p.rigorHabits
              : DEFAULT_RIGOR_HABITS,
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

  const visibleItems = useMemo(() => {
    if (selectedFilterId === 'all') return scopedItems;
    if (selectedFilterId === 'general') {
      return scopedItems.filter((item) => !item.subjectId && !item.subjectLabel);
    }
    const targetSubject = subjects.find((s) => s.id === selectedFilterId);
    return scopedItems.filter(
      (item) =>
        item.subjectId === selectedFilterId ||
        (targetSubject &&
          item.subjectLabel?.toLowerCase() === targetSubject.name.toLowerCase()),
    );
  }, [scopedItems, selectedFilterId, subjects]);

  const filterSelectOptions = useMemo(
    () => [
      { value: 'all', label: 'All' },
      { value: 'general', label: 'General' },
      ...subjects.map((s) => ({ value: s.id, label: s.name })),
    ],
    [subjects],
  );

  const noteScopeSelectOptions = useMemo(
    () => [
      { value: '', label: 'General' },
      ...subjects.map((s) => ({ value: s.id, label: s.name })),
    ],
    [subjects],
  );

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
          teachingMode: resetToAuto ? DEFAULT_PROFILE.teachingMode : profile.teachingMode,
          rigorHabits: resetToAuto ? DEFAULT_RIGOR_HABITS : profile.rigorHabits,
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
        throw new Error(body.error?.code ? `Unable to save (${body.error.code}).` : 'Unable to update study context.');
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
      setEditingContext(false);
      const chosenLabel =
        ACADEMIC_LEVELS.find((l) => l.value === nextLevel)?.label ?? nextLevel;
      notify(resetToAuto ? 'Study context set to auto' : 'Study context updated', {
        kind: 'modify',
        subtitle: resetToAuto ? 'Auto-detected' : chosenLabel,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update study context.');
    } finally {
      setSavingLevel(false);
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
      notify(nextEnabled ? 'Proactive study suggestions enabled' : 'Proactive study suggestions paused', {
        kind: 'modify',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update proactive suggestions setting.');
    } finally {
      setTogglingProactive(false);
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
        setEditingContext(false);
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
              rigorHabits:
                Array.isArray(p.rigorHabits) && p.rigorHabits.length > 0
                  ? p.rigorHabits
                  : DEFAULT_RIGOR_HABITS,
              autoLearn: p.autoLearn !== false,
              memoryEnabled: true,
            });
          }
        } catch {
          // Keep defaults on resume
        }
      }
      notify(nextEnabled ? 'Memory resumed' : 'Memory paused', {
        kind: nextEnabled ? 'complete' : 'modify',
      });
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
    const chosenSubject = subjects.find((s) => s.id === noteSubjectId) ?? null;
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
      const created = body.item;
      setScopedItems((prev) => [created, ...prev.filter((i) => i.prefKey !== created.prefKey)]);
      setNewNoteText('');
      notify('Memory note saved', {
        kind: 'create',
        subtitle: created.summary,
        undo: {
          restoredMessage: 'Memory note removed',
          onUndo: async () => {
            const delRes = await fetch(
              `/api/assistant/memory?prefKey=${encodeURIComponent(created.prefKey)}`,
              { method: 'DELETE', cache: 'no-store' },
            );
            if (!delRes.ok) throw new Error('Could not remove note.');
            setScopedItems((prev) => prev.filter((item) => item.prefKey !== created.prefKey));
          },
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save note.');
    } finally {
      setAddingNote(false);
    }
  }

  async function handleDeleteScopedNote(target: ScopedMemoryItem) {
    if (deletingKey) return;
    setDeletingKey(target.prefKey);
    setError('');
    try {
      const res = await fetch(`/api/assistant/memory?prefKey=${encodeURIComponent(target.prefKey)}`, {
        method: 'DELETE',
        cache: 'no-store',
      });
      if (!res.ok) throw new Error('Could not remove note.');
      setScopedItems((prev) => prev.filter((item) => item.prefKey !== target.prefKey));
      notify('Memory note removed', {
        kind: 'delete',
        subtitle: target.summary,
        undo: {
          restoredMessage: 'Memory note restored',
          onUndo: async () => {
            const restoreRes = await fetch('/api/assistant/memory', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              cache: 'no-store',
              body: JSON.stringify({
                prefKey: target.prefKey,
                summary: target.summary,
                subjectId: target.subjectId,
                subjectLabel: target.subjectLabel,
              }),
            });
            const restoreBody = (await restoreRes.json().catch(() => ({}))) as {
              item?: ScopedMemoryItem;
            };
            if (!restoreRes.ok || !restoreBody.item) {
              throw new Error('Could not restore note.');
            }
            const restoredItem = restoreBody.item;
            setScopedItems((prev) => [
              restoredItem,
              ...prev.filter((i) => i.prefKey !== restoredItem.prefKey),
            ]);
          },
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove note.');
    } finally {
      setDeletingKey(null);
    }
  }

  const canSaveNote =
    profile.memoryEnabled && !addingNote && newNoteText.trim().length >= 2;

  return (
    <ModalShell
      label="Memory"
      titleId="tutor-memory-heading"
      onClose={onClose}
      maxWidthClass="max-w-[620px]"
      header={
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h2
              id="tutor-memory-heading"
              className="text-[23px] font-extrabold leading-none tracking-[-0.025em] text-white"
            >
              Memory
            </h2>
            <p className="mt-1.5 text-[15px] font-medium text-zinc-300">
              Personal study context used across conversations.
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-3">
            <button
              type="button"
              role="switch"
              aria-checked={profile.memoryEnabled}
              aria-label="Enable tutor memory"
              disabled={togglingPause || loading}
              onClick={() => void handleTogglePauseMemory()}
              className={`flex h-7 w-12 shrink-0 items-center rounded-full border p-0.5 transition-colors cursor-pointer disabled:opacity-40 ${FOCUS_RING} ${
                profile.memoryEnabled
                  ? 'justify-end border-white bg-white'
                  : 'justify-start border-white/[0.20] bg-[#050507]'
              }`}
            >
              <span
                className={`h-5 w-5 rounded-full transition-colors ${
                  profile.memoryEnabled ? 'bg-black' : 'bg-white/55'
                }`}
              />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close memory settings"
              title="Close (Esc)"
              className={CLOSE_ICON_BUTTON}
            >
              <X className="h-[18px] w-[18px]" aria-hidden="true" />
            </button>
          </div>
        </div>
      }
      bodyClassName="flex-1 overflow-y-auto overscroll-contain scrollbar-hide px-6 py-5 space-y-6"
    >
      {loading ? (
        <div className="py-8 text-[16px] text-zinc-300" role="status">
          Loading memory…
        </div>
      ) : (
        <>
          {error && (
            <div
              role="alert"
              className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-3 text-[15px] font-medium text-red-200"
            >
              {error}
            </div>
          )}

          {!profile.memoryEnabled && (
            <div className="rounded-xl border border-white/[0.14] bg-[#000000] px-4 py-3.5 text-[15px] font-medium text-zinc-200">
              Memory is paused. Turn the switch on above to resume saving context.
            </div>
          )}

          {/* Study Context — inline card, NO dropdown <select> */}
          <div className="space-y-4 rounded-2xl border border-white/[0.12] bg-[#000000] px-5 py-4">
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <span className="block text-[12.5px] font-bold uppercase tracking-[0.09em] text-zinc-400">
                  Study Context
                </span>
                <div className="mt-1 truncate text-[17px] font-bold text-white">
                  {savingLevel ? 'Saving…' : formatStudyContextLine(profile)}
                </div>
              </div>
              <button
                type="button"
                disabled={!profile.memoryEnabled || savingLevel}
                onClick={() => setEditingContext((v) => !v)}
                className={`inline-flex h-10 shrink-0 items-center gap-2 rounded-xl border border-white/[0.14] bg-[#050507] px-4 text-[14.5px] font-semibold text-white transition-colors hover:border-white/30 cursor-pointer disabled:opacity-40 ${FOCUS_RING}`}
              >
                <Pencil className="h-4 w-4" aria-hidden="true" />
                <span>{editingContext ? 'Close' : 'Edit'}</span>
              </button>
            </div>

            {editingContext && profile.memoryEnabled && (
              <div className="space-y-2.5 border-t border-white/[0.08] pt-3.5">
                <div
                  role="radiogroup"
                  aria-label="Academic level"
                  className="grid grid-cols-3 gap-1.5"
                >
                  {ACADEMIC_LEVELS.map((item) => {
                    const selected = profile.academicLevel === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={savingLevel}
                        onClick={() => void handleAcademicLevelChange(item.value, false)}
                        className={`h-10 rounded-xl border px-2 text-[14px] font-bold transition-colors cursor-pointer disabled:opacity-40 ${FOCUS_RING} ${
                          selected
                            ? 'border-white bg-white text-black'
                            : 'border-white/[0.12] bg-[#050507] text-zinc-200 hover:border-white/30 hover:text-white'
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
                {profile.academicLevelSource === 'user_override' && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={savingLevel}
                      onClick={() => void handleAcademicLevelChange('licence', true)}
                      className="text-[13.5px] font-semibold text-zinc-300 underline underline-offset-4 hover:text-white cursor-pointer disabled:opacity-40"
                    >
                      Reset to automatic detection
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Proactive Study Suggestions Toggle */}
          <div className="flex items-center justify-between gap-4 rounded-2xl border border-white/[0.12] bg-[#000000] px-5 py-4">
            <div className="min-w-0 flex-1">
              <span className="block text-[12.5px] font-bold uppercase tracking-[0.09em] text-zinc-400">
                Study Coach
              </span>
              <div className="mt-1 text-[15.5px] font-bold text-white">
                Proactive study suggestions
              </div>
              <p className="mt-0.5 text-[13.5px] text-zinc-400">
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
              className={`inline-flex h-10 shrink-0 items-center justify-center rounded-xl px-4 text-[14px] font-bold transition-colors cursor-pointer disabled:opacity-40 ${
                proactiveEnabled
                  ? 'bg-white text-black hover:bg-zinc-200'
                  : 'border border-white/[0.14] bg-[#050507] text-zinc-200 hover:border-white/30'
              } ${FOCUS_RING}`}
            >
              {togglingProactive ? 'Saving…' : proactiveEnabled ? 'On' : 'Off'}
            </button>
          </div>

          {/* Generous Textarea Note Composer with Inline Subject Select */}
          <div className="rounded-2xl border border-white/[0.14] bg-[#000000] p-4 transition-colors focus-within:border-white/40">
            <textarea
              rows={3}
              maxLength={140}
              disabled={!profile.memoryEnabled}
              value={newNoteText}
              onChange={(e) => setNewNoteText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void handleAddScopedNote();
                }
              }}
              placeholder="Write a study preference, notation rule, or personal note GetStudy should remember…"
              aria-label="Add memory note"
              className="min-h-[84px] w-full resize-none bg-transparent text-[16px] font-medium leading-relaxed text-white placeholder:text-zinc-500 focus:outline-none disabled:opacity-40 caret-white"
            />

            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.08] pt-3">
              <ObsidianSelect
                ariaLabel="Subject scope for new memory note"
                disabled={!profile.memoryEnabled}
                value={noteSubjectId}
                options={noteScopeSelectOptions}
                onChange={(nextId) => setNoteSubjectId(nextId)}
                placement="top"
                className="min-w-[160px]"
                triggerClassName="h-10 rounded-xl bg-[#050507] border-white/[0.14] px-3.5 text-[14.5px] font-semibold text-white"
                menuClassName="min-w-[200px]"
              />

              <div className="ml-auto flex items-center gap-3">
                <span
                  style={NUMERAL_STYLE}
                  className="text-[13px] font-semibold tabular-nums text-zinc-500"
                >
                  {newNoteText.length}/140
                </span>
                <button
                  type="button"
                  disabled={!canSaveNote}
                  onClick={() => void handleAddScopedNote()}
                  aria-label="Save memory note"
                  className={`${PRIMARY_PILL} h-10 px-5 text-[14.5px]`}
                >
                  <Plus className="h-4 w-4 stroke-[2.5]" aria-hidden="true" />
                  <span>Add Note</span>
                </button>
              </div>
            </div>
          </div>

          {/* Saved Notes with Inline Subject Filter */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-[13px] font-bold uppercase tracking-[0.09em] text-zinc-400">
                Saved Notes ({visibleItems.length})
              </h3>

              <ObsidianSelect
                ariaLabel="Filter saved notes by subject"
                value={selectedFilterId}
                options={filterSelectOptions}
                onChange={(next) => setSelectedFilterId(next)}
                placement="top"
                align="right"
                triggerClassName="h-9 rounded-xl bg-[#000000] border-white/[0.14] px-3.5 text-[13.5px] font-semibold text-zinc-200"
                menuClassName="min-w-[180px]"
              />
            </div>

            {visibleItems.length === 0 ? (
              <div className="rounded-2xl border border-white/[0.10] bg-[#000000] px-5 py-8 text-center text-[15.5px] text-zinc-400">
                {scopedItems.length === 0
                  ? 'No saved notes yet.'
                  : 'No notes saved under this subject yet.'}
              </div>
            ) : (
              <div className="overflow-hidden rounded-2xl border border-white/[0.12] bg-[#000000] divide-y divide-white/[0.07]">
                {visibleItems.map((item) => (
                  <div
                    key={item.prefKey}
                    className="group flex items-start justify-between gap-3 px-5 py-4"
                  >
                    <div className="min-w-0">
                      <span className="block text-[13.5px] font-bold text-zinc-400">
                        {item.subjectLabel || 'General'}
                      </span>
                      <p className="mt-1 break-words text-[16.5px] font-medium leading-relaxed text-white">
                        {item.summary}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={deletingKey === item.prefKey}
                      onClick={() => void handleDeleteScopedNote(item)}
                      aria-label={`Remove memory: ${item.summary}`}
                      className={`flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-400 opacity-75 transition-all hover:bg-red-500/15 hover:text-red-400 group-hover:opacity-100 focus:opacity-100 ${FOCUS_RING}`}
                      title="Remove"
                    >
                      <Trash2 className="h-[18px] w-[18px]" aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </ModalShell>
  );
}
