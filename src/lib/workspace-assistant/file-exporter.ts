import { Temporal } from '@js-temporal/polyfill';
import type { WorkspaceChatHistoryTurn } from './prompt.ts';
import type {
  WorkspaceExportFormat,
  WorkspaceExportSpec,
  WorkspaceGeneratedFile,
  WorkspaceLiveSnapshot,
} from './types.ts';

const MAX_EXPORT_BYTES = 256 * 1024;
const FORMULA_PREFIX_RE = /^(?:[\t\r\n]|[\s]*[=+\-@])/;

const FORMAT_META: Record<WorkspaceExportFormat, { readonly ext: string; readonly mimeType: string }> = {
  json: { ext: '.json', mimeType: 'application/json;charset=utf-8' },
  csv: { ext: '.csv', mimeType: 'text/csv;charset=utf-8' },
  ics: { ext: '.ics', mimeType: 'text/calendar;charset=utf-8' },
  markdown: { ext: '.md', mimeType: 'text/markdown;charset=utf-8' },
};

function addDaysIso(isoDate: string, days: number): string {
  try {
    return Temporal.PlainDate.from(isoDate).add({ days }).toString();
  } catch {
    return isoDate;
  }
}

function sanitizeExportFileName(rawName: string, format: WorkspaceExportFormat): string {
  const { ext } = FORMAT_META[format];
  const base = rawName
    .replace(/\.[a-z0-9]{1,8}$/i, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return `${base || 'getstudy_export'}${ext}`;
}

function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = FORMULA_PREFIX_RE.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function escapeMdCell(value: unknown): string {
  if (value === null || value === undefined) return '—';
  const text = String(value).replace(/\r\n|\r|\n/g, ' ').replace(/\|/g, '\\|').trim();
  return text || '—';
}

function formatIcsUtcStamp(iso: string): string {
  const dt = new Date(iso);
  if (!Number.isFinite(dt.getTime())) return '20270101T000000Z';
  return dt
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

function escapeIcsText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

/**
 * RFC 5545 Section 3.1 line folding by UTF-8 octets (<= 75 octets per physical line),
 * iterating Unicode code points so multi-byte UTF-8 chars & surrogate pairs are NEVER split.
 */
function foldIcsLine(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line;
  const out: string[] = [];
  let cur = '';
  let curBytes = 0;
  let limit = 75;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (curBytes > 0 && curBytes + chBytes > limit) {
      out.push(cur);
      cur = ` ${ch}`;
      curBytes = 1 + chBytes;
      limit = 75;
    } else {
      cur += ch;
      curBytes += chBytes;
    }
  }
  if (cur.length > 0) out.push(cur);
  return out.join('\r\n');
}

function buildBoundedJson(payload: Record<string, unknown>, maxBytes: number): {
  readonly content: string;
  readonly sizeBytes: number;
  readonly truncated: boolean;
} {
  let content = `${JSON.stringify(payload, null, 2)}\n`;
  let sizeBytes = Buffer.byteLength(content, 'utf8');
  if (sizeBytes <= maxBytes) return { content, sizeBytes, truncated: false };

  // Structurally trim trailing items from largest array sections until valid JSON fits <= maxBytes
  const clone: Record<string, unknown> = structuredClone(payload);
  const arrayKeys = Object.keys(clone).filter((k) => Array.isArray(clone[k]));
  clone.truncated = true;

  for (let guard = 0; guard < 2000; guard += 1) {
    content = `${JSON.stringify(clone, null, 2)}\n`;
    sizeBytes = Buffer.byteLength(content, 'utf8');
    if (sizeBytes <= maxBytes) return { content, sizeBytes, truncated: true };

    let largestKey: string | null = null;
    let largestLen = 0;
    for (const k of arrayKeys) {
      const arr = clone[k] as unknown[];
      if (arr.length > largestLen) {
        largestLen = arr.length;
        largestKey = k;
      }
    }
    if (!largestKey || largestLen === 0) break;
    const arr = clone[largestKey] as unknown[];
    const dropCount = Math.max(1, Math.ceil(arr.length * 0.25));
    arr.splice(arr.length - dropCount, dropCount);
  }

  content = `${JSON.stringify({ title: clone.title, truncated: true }, null, 2)}\n`;
  return { content, sizeBytes: Buffer.byteLength(content, 'utf8'), truncated: true };
}

function buildBoundedLines(lines: readonly string[], separator: string, maxBytes: number, footer = ''): {
  readonly content: string;
  readonly sizeBytes: number;
} {
  const sepBytes = Buffer.byteLength(separator, 'utf8');
  const footerBytes = Buffer.byteLength(footer, 'utf8');
  const kept: string[] = [];
  let bytes = footerBytes;

  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? sepBytes : 0);
    if (bytes + lineBytes > maxBytes) break;
    kept.push(line);
    bytes += lineBytes;
  }

  const content = `${kept.join(separator)}${footer}`;
  return { content, sizeBytes: Buffer.byteLength(content, 'utf8') };
}

/**
 * Deterministically builds a clean, zero-hallucination, zero-UUID-leak student export file
 * directly from the authenticated live workspace snapshot (and optional conversation history).
 */
export function buildWorkspaceExportFile(
  spec: WorkspaceExportSpec,
  snapshot: WorkspaceLiveSnapshot,
  conversationHistory: readonly WorkspaceChatHistoryTurn[] = [],
  currentUserMessage?: string,
  maxBytes = MAX_EXPORT_BYTES,
): WorkspaceGeneratedFile {
  const fileName = sanitizeExportFileName(spec.fileName, spec.format);
  const { mimeType } = FORMAT_META[spec.format];
  const includeSet = new Set(spec.include);
  const subjectNameById = new Map(snapshot.subjects.map((s) => [s.id, s.name]));
  const folderPathById = new Map(snapshot.folders.filter((f) => f.id !== null).map((f) => [f.id!, f.path]));

  const endDateIso = spec.daysAhead !== null ? addDaysIso(snapshot.todayIso, spec.daysAhead) : null;

  const filterBySubject = (subjectId: string | null | undefined): boolean =>
    !spec.subjectId || subjectId === spec.subjectId;

  const filterByWindow = (localDate: string): boolean => {
    if (localDate < snapshot.todayIso) return false;
    if (endDateIso && localDate > endDateIso) return false;
    return true;
  };

  const wantEvents = includeSet.has('events');
  const wantExams = includeSet.has('exams');

  const filteredEvents =
    wantEvents || wantExams
      ? snapshot.events
          .filter((e) => {
            if (!filterBySubject(e.subjectId)) return false;
            const date = e.localDate ?? e.startsAt.slice(0, 10);
            if (!filterByWindow(date)) return false;
            if (!wantEvents && wantExams) return e.kind === 'exam';
            return true;
          })
          .map((e) => ({
            title: e.title,
            kind: e.kind,
            subject: subjectNameById.get(e.subjectId) ?? null,
            date: e.localDate ?? e.startsAt.slice(0, 10),
            startTime: e.localStartTime ?? e.startsAt.slice(11, 16),
            endTime: e.localEndTime ?? e.endsAt.slice(11, 16),
            startsAtUtc: e.startsAt,
            endsAtUtc: e.endsAt,
            room: e.room,
            professor: e.professor,
          }))
      : [];

  const filteredExams = filteredEvents.filter((e) => e.kind === 'exam');
  const filteredSessions = filteredEvents.filter((e) => e.kind !== 'exam');

  const filteredTasks = includeSet.has('tasks')
    ? snapshot.tasks
        .filter((t) => {
          if (!filterBySubject(t.subjectId)) return false;
          if (!spec.includeCompletedTasks && t.completed) return false;
          if (endDateIso) {
            if (t.dueDate > endDateIso) return false;
            if (t.completed && t.dueDate < snapshot.todayIso) return false;
          }
          return true;
        })
        .map((t) => ({
          title: t.title,
          subject: t.subjectId ? subjectNameById.get(t.subjectId) ?? null : null,
          dueDate: t.dueDate,
          priority: t.priority,
          status: t.completed ? 'completed' : t.dueDate < snapshot.todayIso ? 'overdue' : 'pending',
        }))
    : [];

  const filteredSubjects = includeSet.has('subjects')
    ? snapshot.subjects
        .filter((s) => filterBySubject(s.id))
        .map((s) => ({
          name: s.name,
          code: s.code,
          professor: s.professor,
        }))
    : [];

  const filteredChapters = includeSet.has('chapters')
    ? snapshot.chapters
        .filter((c) => filterBySubject(c.subjectId))
        .map((c) => ({
          subject: subjectNameById.get(c.subjectId) ?? null,
          number: c.number,
          title: c.title,
          level: c.level,
          difficulty: c.difficulty,
          estimatedHours: c.estimatedHours,
        }))
    : [];

  const filteredDocuments = includeSet.has('documents')
    ? snapshot.documents
        .filter((d) => filterBySubject(d.subjectId))
        .map((d) => ({
          title: d.title,
          fileName: d.fileName,
          category: d.category,
          subject: d.subjectId ? subjectNameById.get(d.subjectId) ?? null : null,
          folder: d.folderId ? folderPathById.get(d.folderId) ?? 'Documents' : 'Documents',
        }))
    : [];

  const filteredFolders = includeSet.has('folders')
    ? snapshot.folders.map((f) => f.path)
    : [];

  const exportedConversation = includeSet.has('conversation')
    ? [
        ...conversationHistory.map((m) => ({ role: m.role, content: m.text })),
        ...(currentUserMessage ? [{ role: 'user' as const, content: currentUserMessage }] : []),
      ]
    : [];

  const fullItemCount =
    filteredEvents.length +
    filteredTasks.length +
    filteredSubjects.length +
    filteredChapters.length +
    filteredDocuments.length +
    filteredFolders.length +
    exportedConversation.length;

  if (spec.format === 'json') {
    const payload: Record<string, unknown> = {
      title: spec.title,
      exportedAt: snapshot.nowLocalIso,
      timeZone: snapshot.timeZone,
      window: {
        from: snapshot.todayIso,
        to: endDateIso,
        daysAhead: spec.daysAhead,
      },
      ...(spec.subjectId ? { subjectFilter: subjectNameById.get(spec.subjectId) ?? null } : {}),
    };
    if (wantEvents) payload.sessions = filteredSessions;
    if (wantEvents || wantExams) payload.exams = filteredExams;
    if (includeSet.has('tasks')) payload.tasks = filteredTasks;
    if (includeSet.has('subjects')) payload.subjects = filteredSubjects;
    if (includeSet.has('chapters')) payload.chapters = filteredChapters;
    if (includeSet.has('documents')) payload.documents = filteredDocuments;
    if (includeSet.has('folders')) payload.folders = filteredFolders;
    if (includeSet.has('conversation')) payload.messages = exportedConversation;

    const bounded = buildBoundedJson(payload, maxBytes);
    let emittedCount = fullItemCount;
    if (bounded.truncated) {
      try {
        const parsed = JSON.parse(bounded.content) as Record<string, unknown>;
        emittedCount = Object.values(parsed).reduce<number>(
          (sum, val) => sum + (Array.isArray(val) ? val.length : 0),
          0,
        );
      } catch {
        emittedCount = 0;
      }
    }
    return {
      fileName,
      title: spec.title,
      format: spec.format,
      mimeType,
      content: bounded.content,
      sizeBytes: bounded.sizeBytes,
      itemCount: emittedCount,
    };
  }

  if (spec.format === 'ics') {
    const stamp = formatIcsUtcStamp(new Date().toISOString());
    const headerLines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//GetStudy//Workspace Assistant//EN',
      'CALSCALE:GREGORIAN',
      foldIcsLine(`X-WR-CALNAME:${escapeIcsText(spec.title)}`),
      foldIcsLine(`X-WR-TIMEZONE:${escapeIcsText(snapshot.timeZone)}`),
    ];
    const headerStr = `${headerLines.join('\r\n')}\r\n`;
    const footerStr = 'END:VCALENDAR\r\n';
    const fixedBytes = Buffer.byteLength(headerStr, 'utf8') + Buffer.byteLength(footerStr, 'utf8');

    const eventBlocks: string[] = [];
    let totalBytes = fixedBytes;

    filteredEvents.forEach((ev, idx) => {
      const descParts = [
        ev.subject ? `Subject: ${ev.subject}` : null,
        ev.kind === 'exam' ? 'Type: Exam' : ev.kind === 'revision' ? 'Type: Revision' : 'Type: Class',
        ev.professor ? `Professor: ${ev.professor}` : null,
      ].filter(Boolean);
      const blockLines = [
        'BEGIN:VEVENT',
        `UID:getstudy-${ev.date.replace(/-/g, '')}-${idx + 1}@getstudy.app`,
        `DTSTAMP:${stamp}`,
        `DTSTART:${formatIcsUtcStamp(ev.startsAtUtc)}`,
        `DTEND:${formatIcsUtcStamp(ev.endsAtUtc)}`,
        foldIcsLine(`SUMMARY:${escapeIcsText(ev.title)}`),
      ];
      if (ev.room) blockLines.push(foldIcsLine(`LOCATION:${escapeIcsText(ev.room)}`));
      if (descParts.length > 0) blockLines.push(foldIcsLine(`DESCRIPTION:${escapeIcsText(descParts.join(' | '))}`));
      blockLines.push('END:VEVENT');
      const blockStr = `${blockLines.join('\r\n')}\r\n`;
      const blockBytes = Buffer.byteLength(blockStr, 'utf8');
      if (totalBytes + blockBytes <= maxBytes) {
        eventBlocks.push(blockStr);
        totalBytes += blockBytes;
      }
    });

    const content = `${headerStr}${eventBlocks.join('')}${footerStr}`;
    return {
      fileName,
      title: spec.title,
      format: spec.format,
      mimeType,
      content,
      sizeBytes: Buffer.byteLength(content, 'utf8'),
      itemCount: eventBlocks.length,
    };
  }

  if (spec.format === 'csv') {
    const rows: string[][] = [
      ['Type', 'Title', 'Subject', 'Date', 'Start', 'End', 'StatusOrKind', 'RoomOrPriority', 'Extra'],
    ];
    for (const ev of filteredEvents) {
      rows.push([
        ev.kind === 'exam' ? 'Exam' : 'Session',
        ev.title,
        ev.subject ?? '',
        ev.date,
        ev.startTime,
        ev.endTime,
        ev.kind,
        ev.room ?? '',
        ev.professor ?? '',
      ]);
    }
    for (const t of filteredTasks) {
      rows.push(['Task', t.title, t.subject ?? '', t.dueDate, '', '', t.status, t.priority, '']);
    }
    for (const ch of filteredChapters) {
      rows.push([
        'Chapter',
        `Ch. ${ch.number}: ${ch.title}`,
        ch.subject ?? '',
        '',
        '',
        '',
        ch.level,
        ch.difficulty ?? '',
        ch.estimatedHours !== null ? `${ch.estimatedHours}h` : '',
      ]);
    }
    for (const d of filteredDocuments) {
      rows.push(['Document', d.title, d.subject ?? '', '', '', '', d.category, d.folder, d.fileName]);
    }
    for (const fPath of filteredFolders) {
      rows.push(['Folder', fPath, '', '', '', '', '', '', '']);
    }
    for (const s of filteredSubjects) {
      rows.push(['Subject', s.name, s.code ?? '', '', '', '', '', s.professor ?? '', '']);
    }
    for (const m of exportedConversation) {
      rows.push(['Message', m.content, '', '', '', '', m.role, '', '']);
    }

    const csvLines = rows.map((r) => r.map(escapeCsvCell).join(','));
    const bounded = buildBoundedLines(csvLines, '\r\n', maxBytes, '\r\n');
    const emittedRows = Math.max(0, bounded.content.trimEnd().split('\r\n').length - 1);
    return {
      fileName,
      title: spec.title,
      format: spec.format,
      mimeType,
      content: bounded.content,
      sizeBytes: bounded.sizeBytes,
      itemCount: emittedRows,
    };
  }

  // Markdown report
  const md: string[] = [
    `# ${spec.title}`,
    '',
    `- **Generated:** ${snapshot.nowLocalIso} (${snapshot.timeZone})`,
    ...(endDateIso ? [`- **Window:** ${snapshot.todayIso} → ${endDateIso}`] : []),
    '',
  ];
  if (filteredExams.length > 0) {
    md.push('## Upcoming Exams', '', '| Date | Time | Exam | Subject | Room |', '| --- | --- | --- | --- | --- |');
    for (const ex of filteredExams) {
      md.push(
        `| ${ex.date} | ${ex.startTime}–${ex.endTime} | ${escapeMdCell(ex.title)} | ${escapeMdCell(ex.subject)} | ${escapeMdCell(ex.room)} |`,
      );
    }
    md.push('');
  }
  if (filteredSessions.length > 0) {
    md.push('## Scheduled Sessions', '', '| Date | Time | Session | Subject | Room |', '| --- | --- | --- | --- | --- |');
    for (const ev of filteredSessions) {
      md.push(
        `| ${ev.date} | ${ev.startTime}–${ev.endTime} | ${escapeMdCell(ev.title)} | ${escapeMdCell(ev.subject)} | ${escapeMdCell(ev.room)} |`,
      );
    }
    md.push('');
  }
  if (filteredTasks.length > 0) {
    md.push('## Tasks', '');
    for (const t of filteredTasks) {
      const box = t.status === 'completed' ? '[x]' : '[ ]';
      const tag = t.status === 'overdue' ? ' *(overdue)*' : '';
      md.push(`- ${box} **${t.title}** — due ${t.dueDate} · ${t.priority}${t.subject ? ` · ${t.subject}` : ''}${tag}`);
    }
    md.push('');
  }
  if (filteredChapters.length > 0) {
    md.push('## Chapters', '');
    for (const ch of filteredChapters) {
      md.push(`- **${ch.subject ?? 'Subject'} — Ch. ${ch.number}: ${ch.title}** (${ch.level})`);
    }
    md.push('');
  }
  if (filteredSubjects.length > 0) {
    md.push('## Subjects', '');
    for (const s of filteredSubjects) {
      md.push(`- **${s.name}**${s.code ? ` (${s.code})` : ''}${s.professor ? ` — ${s.professor}` : ''}`);
    }
    md.push('');
  }
  if (filteredDocuments.length > 0) {
    md.push('## Documents', '');
    for (const d of filteredDocuments) {
      md.push(`- **${d.title}** (${d.category}) — \`${d.folder}\``);
    }
    md.push('');
  }
  if (filteredFolders.length > 0) {
    md.push('## Document Folders', '');
    for (const fPath of filteredFolders) {
      md.push(`- \`${fPath}\``);
    }
    md.push('');
  }
  if (exportedConversation.length > 0) {
    md.push('## Conversation History', '');
    for (const m of exportedConversation) {
      md.push(`**${m.role === 'user' ? 'Student' : 'Assistant'}:** ${m.content}`, '');
    }
  }

  const bounded = buildBoundedLines(md, '\n', maxBytes, '\n');
  return {
    fileName,
    title: spec.title,
    format: spec.format,
    mimeType,
    content: bounded.content,
    sizeBytes: bounded.sizeBytes,
    itemCount: fullItemCount,
  };
}
