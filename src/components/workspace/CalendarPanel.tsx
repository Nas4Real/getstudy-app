'use client';

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { CalendarView } from '@/components/calendar/CalendarView';
import type { CalendarSession } from '@/components/calendar/calendarEvents';
import type { SessionFormValues } from '@/components/modals/NewSessionModal';
import { browserSupabase } from '@/lib/supabase/client';
import { calendarRange, eventInstants, instantDate, isValidIsoDate, printTime, workspaceToday } from '@/lib/workspace/dates';
import { check, getCalendarEvents, getExam, toSession, type EventRow, type SubjectRow } from '@/lib/workspace/data';
import type { CalendarViewType, ExamData } from '@/types';
import { useResource } from './useResource';
import { useWorkspace } from './WorkspaceContext';

const NewSessionModal = lazy(() =>
  import('@/components/modals/NewSessionModal').then((m) => ({ default: m.NewSessionModal })),
);
const SessionDetailsModal = lazy(() =>
  import('@/components/modals/SessionDetailsModal').then((m) => ({ default: m.SessionDetailsModal })),
);
const ExamDetailsModal = lazy(() =>
  import('@/components/modals/ExamDetailsModal').then((m) => ({ default: m.ExamDetailsModal })),
);

interface CalendarPanelProps {
  initialDate?: string;
  initialEvent?: string;
  initialAction?: 'edit' | 'delete';
  draft?: { title: string; subjectId: string };
  initialEvents?: EventRow[];
  initialRangeKey?: string;
}

export function CalendarPanel({
  initialDate,
  initialEvent,
  initialAction,
  draft,
  initialEvents,
  initialRangeKey,
}: CalendarPanelProps) {
  const { user, subjects, zone, notify, refreshReminders, invalidateCache } = useWorkspace();
  const router = useRouter();
  const today = workspaceToday(zone);
  const [view, setView] = useState<CalendarViewType>(initialDate ? 'day' : 'week');
  const [date, setDate] = useState(() => (initialDate && isValidIsoDate(initialDate) ? initialDate : today));
  const [editor, setEditor] = useState<{ date: string; row?: EventRow; draft?: CalendarPanelProps['draft'] } | undefined>(
    () => draft && subjects.some((item) => item.id === draft.subjectId) ? { date, draft } : undefined,
  );
  const [selected, setSelected] = useState<{ row: EventRow; exam?: ExamData }>();
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [updating, setUpdating] = useState(false);
  const openedInitialEvent = useRef(false);
  // Day and week share the same seven-day header and exam indicators.
  const range = calendarRange(date, view === 'day' ? 'week' : view);
  const rangeKey = `calendar:range:${range.from}:${range.through}`;
  const load = useCallback(() => getCalendarEvents(browserSupabase(), range.from, range.through), [range.from, range.through]);
  const result = useResource(load, 0, {
    ownerId: user.id,
    key: rangeKey,
    staleTimeMs: 30_000,
    initialData: initialRangeKey === rangeKey ? initialEvents : undefined,
  });
  const sessions = useMemo(() => (result.value ?? []).map((row) => toCalendarSession(row, subjects, zone)), [result.value, subjects, zone]);
  const loadNextExam = useCallback(async () => {
    if (view !== 'day') return null;
    return check(await browserSupabase().from('calendar_events').select('*').eq('kind', 'exam')
      .gt('starts_at', new Date().toISOString()).order('starts_at').order('id').limit(1).maybeSingle());
  }, [view]);
  const upcoming = useResource(
    loadNextExam,
    0,
    view === 'day'
      ? { ownerId: user.id, key: 'calendar:nextExam', staleTimeMs: 30_000 }
      : undefined,
  );
  const nextExam = upcoming.value ? toCalendarSession(upcoming.value, subjects, zone) : undefined;

  function refresh() {
    invalidateCache(['calendar:', 'dashboard:']);
    result.refresh();
    upcoming.refresh();
    refreshReminders();
  }

  useEffect(() => {
    if (!initialEvent || openedInitialEvent.current || !result.value) return;
    const row = result.value.find((event) => event.id === initialEvent);
    if (!row) return;
    let active = true;
    if (initialAction === 'edit') {
      openedInitialEvent.current = true;
      queueMicrotask(() => {
        if (active) setEditor({ date: instantDate(row.starts_at, zone), row });
      });
      return () => { active = false; };
    }
    const details = row.kind === 'exam' ? getExam(browserSupabase(), row, subjects, zone) : Promise.resolve(undefined);
    void details.then(
      (exam) => {
        if (active) {
          openedInitialEvent.current = true;
          setSelected({ row, exam });
          setConfirmDelete(initialAction === 'delete');
        }
      },
      (cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : 'Could not open the session.'); },
    );
    return () => { active = false; };
  }, [initialEvent, initialAction, result.value, subjects, zone]);

  function add(onDate: string) {
    if (!subjects.length) router.push('/subjects?new=1');
    else setEditor({ date: onDate });
  }

  async function select(id?: string) {
    const row = result.value?.find((event) => event.id === id);
    if (!row) return;
    setConfirmDelete(false);
    setError('');
    try {
      const exam = row.kind === 'exam' ? await getExam(browserSupabase(), row, subjects, zone) : undefined;
      setSelected({ row, exam });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not open the exam.');
    }
  }

  async function changeSelected(remove: boolean) {
    if (!selected || updating) return;
    setUpdating(true);
    setError('');
    try {
      const client = browserSupabase();
      const row = selected.row;
      const isExam = row.kind === 'exam';
      const entityLabel = isExam ? 'Exam' : 'Session';

      if (remove) {
        const [chapterLinksRes, docLinksRes] = await Promise.all([
          isExam
            ? client.from('exam_chapters').select('chapter_id').eq('exam_id', row.id)
            : Promise.resolve({ data: [], error: null }),
          client.from('event_documents').select('document_id').eq('event_id', row.id),
        ]);
        const chapterIds = (check(chapterLinksRes) ?? []).map((link) => link.chapter_id);
        const documentIds = (docLinksRes.error ? [] : (docLinksRes.data ?? [])).map((link) => link.document_id);

        const changed = check(await client.from('calendar_events').delete().eq('id', row.id).select('id').maybeSingle());
        if (!changed) throw new Error('That session is no longer available.');
        setSelected(undefined);
        refresh();
        notify(`${entityLabel} deleted`, {
          kind: 'delete',
          subtitle: row.title,
          undo: {
            restoredMessage: `${entityLabel} restored`,
            onUndo: async () => {
              const undoClient = browserSupabase();
              const restored = check(
                await undoClient
                  .from('calendar_events')
                  .insert({
                    subject_id: row.subject_id,
                    title: row.title,
                    kind: row.kind,
                    time_zone: row.time_zone,
                    starts_at: row.starts_at,
                    ends_at: row.ends_at,
                    room: row.room,
                    professor: row.professor,
                    description: row.description,
                    coefficient: row.coefficient,
                    allowed_material: row.allowed_material,
                    format_guidelines: row.format_guidelines,
                    attended: row.attended,
                    notes: row.notes,
                    notes_version: row.notes_version,
                  })
                  .select('id')
                  .single(),
              );
              if (!restored) throw new Error(`Could not restore ${entityLabel.toLowerCase()}.`);
              if (chapterIds.length > 0) {
                await undoClient.from('exam_chapters').insert(
                  chapterIds.map((chapter_id) => ({ exam_id: restored.id, chapter_id, subject_id: row.subject_id })),
                );
              }
              if (documentIds.length > 0) {
                await undoClient.from('event_documents').insert(
                  documentIds.map((document_id) => ({ event_id: restored.id, document_id })),
                );
              }
              refresh();
            },
          },
        });
      } else {
        const previousAttended = row.attended;
        const nextAttended = !previousAttended;
        const changed = check(
          await client.from('calendar_events').update({ attended: nextAttended }).eq('id', row.id).select('id').maybeSingle(),
        );
        if (!changed) throw new Error('That session is no longer available.');
        setSelected(undefined);
        refresh();
        notify(nextAttended ? 'Marked attended' : 'Attendance cleared', {
          kind: nextAttended ? 'complete' : 'modify',
          subtitle: row.title,
          undo: {
            restoredMessage: 'Attendance reverted',
            onUndo: async () => {
              const reverted = check(
                await browserSupabase()
                  .from('calendar_events')
                  .update({ attended: previousAttended })
                  .eq('id', row.id)
                  .select('id')
                  .maybeSingle(),
              );
              if (!reverted) throw new Error('That session is no longer available.');
              refresh();
            },
          },
        });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update the session.');
    } finally {
      setUpdating(false);
    }
  }

  function closeDetails() {
    if (updating) return;
    setConfirmDelete(false);
    setError('');
    setSelected(undefined);
  }

  function editDetails() {
    if (!selected || updating) return;
    setEditor({ date, row: selected.row });
    closeDetails();
  }

  function deleteDetails() {
    if (updating) return;
    if (confirmDelete) void changeSelected(true);
    else setConfirmDelete(true);
  }

  const selectedSession = useMemo(
    () => (selected && !selected.exam ? toSession(selected.row, subjects, zone) : null),
    [selected, subjects, zone],
  );

  const bannerError = (!selected && error) || result.error || upcoming.error;
  const detailsActions = selected && <>
    {error && <span role="alert" className="text-sm text-rose-300">{error}</span>}
    <button type="button" className="rounded-xl px-3 py-2 text-sm font-semibold text-zinc-300 hover:bg-cardHover"
      disabled={updating} onClick={() => void changeSelected(false)}>
      {selected.row.attended ? 'Undo attendance' : 'Mark attended'}
    </button>
  </>;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {bannerError && <p role="alert" className="px-4 py-2 text-sm text-rose-300">{bannerError} <button type="button" className="underline" onClick={() => { setError(''); refresh(); }}>Retry</button></p>}
      {result.pending && <span role="status" className="sr-only">Loading calendar events</span>}
      <CalendarView currentView={view} date={date} today={today} sessions={sessions} nextExam={nextExam}
        onViewChange={setView} onDateChange={setDate} onOpenNewSession={add} onSelectSession={(item) => void select(item.id)} />
      <Suspense fallback={null}>
        {editor && <EventEditor subjects={subjects} zone={zone} date={editor.date} row={editor.row} draft={editor.draft}
          onClose={() => setEditor(undefined)} onSaved={({ date: newDate, savedId, title, kind: eventKind, previousRow }) => {
            setEditor(undefined);
            setSelected(undefined);
            setDate(newDate);
            refresh();
            const entityLabel = eventKind === 'exam' ? 'Exam' : 'Session';
            if (previousRow) {
              notify(`${entityLabel} updated`, {
                kind: 'modify',
                subtitle: title,
                undo: {
                  restoredMessage: `${entityLabel} restored`,
                  onUndo: async () => {
                    const reverted = check(
                      await browserSupabase()
                        .from('calendar_events')
                        .update({
                          subject_id: previousRow.subject_id,
                          title: previousRow.title,
                          kind: previousRow.kind,
                          time_zone: previousRow.time_zone,
                          starts_at: previousRow.starts_at,
                          ends_at: previousRow.ends_at,
                          room: previousRow.room,
                          professor: previousRow.professor,
                          description: previousRow.description,
                          coefficient: previousRow.coefficient,
                          allowed_material: previousRow.allowed_material,
                          format_guidelines: previousRow.format_guidelines,
                        })
                        .eq('id', previousRow.id)
                        .select('id')
                        .maybeSingle(),
                    );
                    if (!reverted) throw new Error('That session is no longer available.');
                    refresh();
                  },
                },
              });
            } else {
              notify(`${entityLabel} created`, {
                kind: 'create',
                subtitle: title,
                undo: {
                  restoredMessage: `${entityLabel} removed`,
                  onUndo: async () => {
                    const removed = check(
                      await browserSupabase().from('calendar_events').delete().eq('id', savedId).select('id').maybeSingle(),
                    );
                    if (!removed) throw new Error('That session is no longer available.');
                    refresh();
                  },
                },
              });
            }
          }} />}
        {selected && (selected.exam
          ? <ExamDetailsModal isOpen exam={selected.exam} onClose={closeDetails} onEdit={editDetails}
              onFilesChange={(attachedFiles) => {
                const targetExamId = selected.row.id;
                setSelected((current) => current && current.exam && current.row.id === targetExamId
                  ? { ...current, exam: { ...current.exam, attachedFiles, filesCount: attachedFiles.length } }
                  : current);
                refresh();
              }}
              onDelete={deleteDetails} deleteLabel={confirmDelete ? 'Confirm delete' : undefined} extraActions={detailsActions} />
          : selectedSession && <SessionDetailsModal isOpen session={selectedSession} onClose={closeDetails} onEdit={editDetails}
              onNotesChange={(eventId, notes, notesVersion) => {
                setSelected((current) => current && current.row.id === eventId
                  ? { ...current, row: { ...current.row, notes, notes_version: notesVersion } }
                  : current);
                refresh();
              }}
              onFilesCountChange={(eventId) => {
                if (selected.row.id === eventId) refresh();
                else invalidateCache(['dashboard:', 'calendar:']);
              }}
              onDelete={deleteDetails} deleteLabel={confirmDelete ? 'Confirm delete' : undefined} extraActions={detailsActions} />)}
      </Suspense>
    </div>
  );
}

function toCalendarSession(row: EventRow, subjects: SubjectRow[], zone: string): CalendarSession {
  const end = Date.parse(row.ends_at);
  return {
    ...toSession(row, subjects, zone),
    id: row.id,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    startTime: printTime(row.starts_at, zone),
    endTime: printTime(row.ends_at, zone),
    endDate: instantDate(new Date(end - 1).toISOString(), zone),
    durationMinutes: Math.round((end - Date.parse(row.starts_at)) / 60000),
    coefficient: row.coefficient ?? undefined,
    allowedMaterial: row.allowed_material ?? undefined,
  };
}

interface SavedEventResult {
  readonly date: string;
  readonly savedId: string;
  readonly title: string;
  readonly kind: SessionFormValues['type'];
  readonly previousRow?: EventRow;
}

interface EventEditorProps {
  subjects: SubjectRow[];
  zone: string;
  date: string;
  row?: EventRow;
  draft?: CalendarPanelProps['draft'];
  onClose: () => void;
  onSaved: (result: SavedEventResult) => void;
}

function EventEditor({ subjects, zone, date, row, draft, onClose, onSaved }: EventEditorProps) {
  const eventZone = row?.time_zone ?? zone;
  const kind = row?.kind;
  const initialData: SessionFormValues = {
    type: kind === 'exam' ? kind : kind === 'revision' || draft ? 'revision' : 'university',
    title: row?.title ?? draft?.title ?? '',
    subjectId: row?.subject_id ?? draft?.subjectId ?? subjects[0]?.id ?? '',
    date: row ? instantDate(row.starts_at, eventZone) : date,
    start: row ? printTime(row.starts_at, eventZone) : '08:00',
    duration: row ? String(Math.round((Date.parse(row.ends_at) - Date.parse(row.starts_at)) / 60000)) : '60',
    room: row?.room ?? '',
    professor: row?.professor ?? '',
    description: row?.description ?? '',
    coefficient: row?.coefficient?.toString() ?? '',
    allowedMaterial: row?.allowed_material ?? '',
    formatGuidelines: row?.format_guidelines.join('\n') ?? '',
  };

  async function save(data: SessionFormValues) {
    try {
      const isExam = data.type === 'exam';
      const saved = {
        subject_id: data.subjectId, title: data.title, kind: data.type, time_zone: eventZone,
        ...eventInstants(data.date, data.start, data.duration, eventZone),
        room: data.room || null, professor: data.professor || null, description: data.description || null,
        coefficient: isExam && data.coefficient ? Number(data.coefficient) : null,
        allowed_material: isExam ? data.allowedMaterial || null : null,
        format_guidelines: isExam ? data.formatGuidelines.split('\n').map((line) => line.trim()).filter(Boolean) : [],
      };
      const query = browserSupabase().from('calendar_events');
      const response = row ? await query.update(saved).eq('id', row.id).select('id').maybeSingle() : await query.insert(saved).select('id').single();
      const savedRow = check(response);
      if (!savedRow) throw new Error('That session is no longer available.');
      onSaved({
        date: instantDate(saved.starts_at, zone),
        savedId: savedRow.id,
        title: saved.title,
        kind: data.type,
        previousRow: row,
      });
    } catch (cause) {
      if (cause instanceof RangeError) throw new Error('Choose a start time that occurs exactly once in the event time zone.');
      throw cause;
    }
  }

  return <NewSessionModal subjects={subjects} initialData={initialData} today={workspaceToday(eventZone)} zone={eventZone}
    mode={row ? 'edit' : 'create'} onClose={onClose} onSubmit={save} />;
}
