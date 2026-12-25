import { useRef, useState } from 'react';
import { browserSupabase } from '@/lib/supabase/client';
import { fileSizeLabel, uploadDocument, type DocumentReservation } from '@/lib/workspace/documents';
import { PLAN_CONFIGS, type UploadedFileItem } from './onboardingData';

type Selection = UploadedFileItem & { file: File };
type Kind = 'schedule' | 'course';

export function useSetupFiles(ownerId: string) {
  const [timetableFiles, setTimetableFiles] = useState<Selection[]>([]);
  const [courseFiles, setCourseFiles] = useState<Selection[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const reservations = useRef(new Map<string, DocumentReservation>());
  const completed = useRef(new Set<string>());
  const timetable = useRef<HTMLInputElement>(null);
  const courses = useRef<HTMLInputElement>(null);
  const scheduleLimit = PLAN_CONFIGS.free.maxTimetables ?? 1;
  const courseLimit = PLAN_CONFIGS.free.maxCourseFiles ?? 2;

  function select(kind: Kind, list: FileList | null) {
    if (!list?.length || sending.current) return;
    const schedule = kind === 'schedule';
    const files = Array.from(list);
    const current = schedule ? timetableFiles : courseFiles;
    if (current.length + files.length > (schedule ? scheduleLimit : courseLimit)) {
      return setError('Choose one timetable and up to two course PDFs.');
    }
    if (files.some(file => !(schedule ? /\.(pdf|png|jpe?g)$/i : /\.pdf$/i).test(file.name)
      || !file.size || file.size > 50 * 1024 * 1024)) {
      return setError('Choose a supported, nonempty file up to 50 MB.');
    }
    setError('');
    const next = files.map(file => ({file, id:crypto.randomUUID(), name:file.name, sizeLabel:fileSizeLabel(file.size)}));
    (schedule ? setTimetableFiles : setCourseFiles)([...current,...next]);
  }

  async function save() {
    if (sending.current) return false;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const client = browserSupabase();
      const uploads: Array<{ item: Selection; category: 'schedule' | 'course_notes' }> = [
        ...timetableFiles.map((item) => ({ item, category: 'schedule' as const })),
        ...courseFiles.map((item) => ({ item, category: 'course_notes' as const })),
      ];
      let uploadedSchedule = false;
      for (const { item, category } of uploads) {
        if (completed.current.has(item.id)) continue;
        const {data,error} = await client.auth.getUser();
        if (error || data.user?.id !== ownerId) throw new Error('session changed');
        await uploadDocument(client,null,{
          title:item.name.slice(0,100), category, subjectId:null, file:item.file,
        },reservations.current.get(item.id), reservation => reservations.current.set(item.id,reservation));
        completed.current.add(item.id);
        if (category === 'schedule') uploadedSchedule = true;
        setTimetableFiles(prev => prev.filter(f => f.id !== item.id));
        setCourseFiles(prev => prev.filter(f => f.id !== item.id));
      }
      if (uploadedSchedule) {
        // Non-blocking timetable auto-detection trigger (never fails or blocks onboarding)
        try {
          await fetch('/api/assistant/preferences', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'detect_context' }),
          });
        } catch {
          // Ignore AI pause or transient network errors during onboarding
        }
      }
      return true;
    } catch {
      setError('Could not save all files. Check Documents for saved or pending uploads. Retry here or go back to remove a file.');
      return false;
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return { timetableFiles,setTimetableFiles,courseFiles,setCourseFiles,select,save,error,busy,timetable,courses,
    canAddMoreTimetables:timetableFiles.length < scheduleLimit,canAddMoreCourses:courseFiles.length < courseLimit };
}
