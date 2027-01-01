import type { DocumentCategory } from '../workspace/documents.ts';
import type { StagedExtractionWarning, StagedStructuredKind } from './file-extractor.ts';

export type WorkspaceActionKind =
  | 'create_subject'
  | 'create_chapter'
  | 'update_chapter'
  | 'delete_chapter'
  | 'create_task'
  | 'update_task'
  | 'complete_task'
  | 'delete_task'
  | 'create_session'
  | 'create_exam'
  | 'update_event'
  | 'delete_event'
  | 'create_folder'
  | 'save_staged_document'
  | 'move_document';

export interface WorkspaceSubjectSummary {
  readonly id: string;
  readonly name: string;
  readonly code: string | null;
  readonly professor: string | null;
  readonly color: string | null;
}

export interface WorkspaceFolderSummary {
  readonly id: string | null;
  readonly name: string;
  readonly parentId: string | null;
  readonly path: string;
}

export interface WorkspaceTaskSummary {
  readonly id: string;
  readonly title: string;
  readonly dueDate: string;
  readonly priority: 'high' | 'medium' | 'low';
  readonly completed: boolean;
  readonly subjectId: string | null;
}

export interface WorkspaceEventSummary {
  readonly id: string;
  readonly title: string;
  readonly kind: 'university' | 'exam' | 'revision';
  readonly startsAt: string;
  readonly endsAt: string;
  readonly localDate?: string;
  readonly localStartTime?: string;
  readonly localEndTime?: string;
  readonly room: string | null;
  readonly professor: string | null;
  readonly subjectId: string;
}

export interface WorkspaceChapterSummary {
  readonly id: string;
  readonly subjectId: string;
  readonly number: number;
  readonly title: string;
  readonly level: string;
  readonly difficulty: string | null;
  readonly estimatedHours: number | null;
}

export interface WorkspaceDocumentSummary {
  readonly id: string;
  readonly title: string;
  readonly fileName: string;
  readonly folderId: string | null;
  readonly subjectId: string | null;
  readonly category: string;
}

export interface WorkspaceLiveSnapshot {
  readonly studentName?: string | null;
  readonly timeZone: string;
  readonly todayIso: string;
  readonly nowLocalIso: string;
  readonly subjects: readonly WorkspaceSubjectSummary[];
  readonly folders: readonly WorkspaceFolderSummary[];
  readonly tasks: readonly WorkspaceTaskSummary[];
  readonly events: readonly WorkspaceEventSummary[];
  readonly chapters: readonly WorkspaceChapterSummary[];
  readonly documents: readonly WorkspaceDocumentSummary[];
}

export type WorkspaceExportFormat = 'json' | 'csv' | 'ics' | 'markdown';
export type WorkspaceExportInclude =
  | 'events'
  | 'exams'
  | 'tasks'
  | 'subjects'
  | 'chapters'
  | 'documents'
  | 'folders'
  | 'conversation';

export interface WorkspaceExportSpec {
  readonly format: WorkspaceExportFormat;
  readonly fileName: string;
  readonly title: string;
  readonly include: readonly WorkspaceExportInclude[];
  readonly daysAhead: number | null;
  readonly includeCompletedTasks: boolean;
  readonly subjectId: string | null;
}

export interface WorkspaceGeneratedFile {
  readonly fileName: string;
  readonly title: string;
  readonly format: WorkspaceExportFormat;
  readonly mimeType: string;
  readonly content: string;
  readonly sizeBytes: number;
  readonly itemCount: number;
}

export interface StagedFilePromptContext {
  readonly fileId?: string;
  readonly fileName: string;
  readonly structuredKind: StagedStructuredKind;
  readonly libraryCompatible: boolean;
  readonly extractedText: string;
  readonly summaryHint: string;
  readonly extractionWarning: StagedExtractionWarning;
  readonly duplicateFolderPath: string | null;
  readonly duplicateDocumentId?: string | null;
}

export type WorkspaceActionPayload =
  | {
      readonly name: string;
      readonly code: string | null;
      readonly professor: string | null;
      readonly coefficient: number | null;
      readonly color: string;
    }
  | {
      readonly subjectId: string | null;
      readonly subjectRef: string | null;
      readonly subjectName?: string | null;
      readonly number: number;
      readonly title: string;
      readonly description: string | null;
      readonly difficulty: 'easy' | 'medium' | 'hard' | null;
      readonly estimatedHours: number | null;
      readonly level: 'not_started' | 'beginner' | 'intermediate' | 'mastered';
    }
  | {
      readonly targetChapterId: string;
      readonly targetTitle: string;
      readonly title: string | null;
      readonly difficulty: 'easy' | 'medium' | 'hard' | null;
      readonly estimatedHours: number | null;
      readonly level: 'not_started' | 'beginner' | 'intermediate' | 'mastered' | null;
    }
  | {
      readonly targetChapterId: string;
      readonly targetTitle: string;
    }
  | {
      readonly title: string;
      readonly dueDate: string;
      readonly priority: 'high' | 'medium' | 'low';
      readonly subjectId: string | null;
      readonly subjectRef: string | null;
      readonly subjectName?: string | null;
      readonly description: string | null;
      readonly subtasks: readonly string[];
    }
  | {
      readonly targetTaskId: string;
      readonly targetTitle: string;
      readonly title: string | null;
      readonly dueDate: string | null;
      readonly priority: 'high' | 'medium' | 'low' | null;
      readonly subjectId: string | null;
      readonly subjectRef: string | null;
      readonly description: string | null;
      readonly completed: boolean | null;
    }
  | {
      readonly targetTaskId: string;
      readonly targetTitle: string;
      readonly completed: boolean;
    }
  | {
      readonly targetTaskId: string;
      readonly targetTitle: string;
    }
  | {
      readonly title: string;
      readonly kind: 'university' | 'revision' | 'exam';
      readonly subjectId: string | null;
      readonly subjectRef: string | null;
      readonly subjectName?: string | null;
      readonly startsAt: string;
      readonly endsAt: string;
      readonly localDate?: string;
      readonly localStartTime?: string;
      readonly localEndTime?: string;
      readonly timeZone: string;
      readonly room: string | null;
      readonly professor: string | null;
      readonly coefficient?: number | null;
      readonly allowedMaterial?: string | null;
      readonly description: string | null;
    }
  | {
      readonly targetEventId: string;
      readonly targetTitle: string;
      readonly title: string | null;
      readonly startsAt: string | null;
      readonly endsAt: string | null;
      readonly localDate?: string | null;
      readonly localStartTime?: string | null;
      readonly localEndTime?: string | null;
      readonly timeZone: string;
      readonly room: string | null;
      readonly professor: string | null;
      readonly description: string | null;
      readonly attended: boolean | null;
    }
  | {
      readonly targetEventId: string;
      readonly targetTitle: string;
    }
  | {
      readonly name: string;
      readonly parentFolderId: string | null;
      readonly parentFolderRef: string | null;
      readonly parentFolderPath?: string | null;
    }
  | {
      readonly fileName: string;
      readonly title: string;
      readonly category: DocumentCategory;
      readonly folderId: string | null;
      readonly folderRef: string | null;
      readonly folderPath: string;
      readonly subjectId: string | null;
      readonly subjectRef: string | null;
      readonly subjectName: string | null;
    }
  | {
      readonly targetDocumentId: string;
      readonly targetTitle: string;
      readonly folderId: string | null;
      readonly folderRef: string | null;
      readonly folderPath?: string | null;
      readonly subjectId: string | null;
      readonly subjectRef: string | null;
      readonly subjectName?: string | null;
      readonly title: string | null;
      readonly category: DocumentCategory | null;
    };

export interface WorkspaceActionProposal {
  readonly id: string;
  readonly kind: WorkspaceActionKind;
  readonly refId?: string | null;
  readonly summary: string;
  readonly destructive: boolean;
  readonly conflictWarning?: string | null;
  readonly payload: Record<string, unknown>;
}

export type WorkspaceSnapshotDisplayKind = 'schedule' | 'tasks' | 'documents' | 'subjects' | null;

export interface ValidatedWorkspaceAssistantTurn {
  readonly reply: string;
  readonly snapshotKind: WorkspaceSnapshotDisplayKind;
  readonly exportSpec?: WorkspaceExportSpec | null;
  readonly actions: readonly WorkspaceActionProposal[];
  readonly warnings: readonly string[];
}

export interface WorkspaceActionExecutionItemResult {
  readonly actionId: string;
  readonly kind: WorkspaceActionKind;
  readonly ok: boolean;
  readonly createdId?: string | null;
  readonly createdIds?: readonly string[];
  readonly error?: string | null;
}

export interface WorkspaceBatchExecutionResult {
  readonly ok: boolean;
  readonly results: readonly WorkspaceActionExecutionItemResult[];
  readonly resolvedSubjectRefs: Readonly<Record<string, string>>;
  readonly resolvedFolderRefs: Readonly<Record<string, string>>;
}
