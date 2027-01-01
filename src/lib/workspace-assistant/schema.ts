import type { WorkspaceActionKind } from './types.ts';

export const WORKSPACE_ASSISTANT_SCHEMA_NAME = 'getstudy_workspace_assistant_v4';
export const MAX_ACTIONS_PER_TURN = 40;
export const MAX_REPEAT_WEEKS = 16;
export const MAX_EXPANDED_OCCURRENCES_PER_BATCH = 160;

export const ALLOWED_ACTION_KINDS: readonly WorkspaceActionKind[] = [
  'create_subject',
  'create_chapter',
  'update_chapter',
  'delete_chapter',
  'create_task',
  'update_task',
  'complete_task',
  'delete_task',
  'create_session',
  'create_exam',
  'update_event',
  'delete_event',
  'create_folder',
  'save_staged_document',
  'move_document',
];

/**
 * 5-branch Resource-Family discriminated union (`anyOf`) strict JSON Schema.
 * Live-verified on OpenAI (gpt-6.1-terra), Azure (gpt-6.2-sol), and Cloudflare (deepseek-v4.1-flash).
 * Eliminates ~65-75% of null-field output token waste compared to a single flat 36-field object,
 * allowing 25-35 timetable sessions in a single turn well within 2,400 output tokens.
 */
export const WORKSPACE_ASSISTANT_STRICT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reply', 'snapshotKind', 'exportFile', 'actions'],
  properties: {
    reply: { type: 'string' },
    snapshotKind: {
      type: ['string', 'null'],
      enum: ['schedule', 'tasks', 'documents', 'subjects', null],
    },
    exportFile: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['format', 'fileName', 'title', 'include', 'daysAhead', 'includeCompletedTasks', 'subjectId'],
          properties: {
            format: { type: 'string', enum: ['json', 'csv', 'ics', 'markdown'] },
            fileName: { type: 'string' },
            title: { type: 'string' },
            include: {
              type: 'array',
              items: {
                type: 'string',
                enum: ['events', 'exams', 'tasks', 'subjects', 'chapters', 'documents', 'folders', 'conversation'],
              },
            },
            daysAhead: { type: ['integer', 'null'] },
            includeCompletedTasks: { type: ['boolean', 'null'] },
            subjectId: { type: ['string', 'null'] },
          },
        },
        { type: 'null' },
      ],
    },
    actions: {
      type: 'array',
      maxItems: MAX_ACTIONS_PER_TURN,
      items: {
        anyOf: [
          {
            // 1. Calendar family
            type: 'object',
            additionalProperties: false,
            required: [
              'kind',
              'targetId',
              'title',
              'sessionKind',
              'subjectId',
              'subjectRef',
              'date',
              'startTime',
              'endTime',
              'repeatWeeks',
              'room',
              'professor',
              'coefficient',
              'allowedMaterial',
              'description',
              'attended',
            ],
            properties: {
              kind: { type: 'string', enum: ['create_session', 'create_exam', 'update_event'] },
              targetId: { type: ['string', 'null'] },
              title: { type: ['string', 'null'] },
              sessionKind: { type: ['string', 'null'], enum: ['university', 'revision', 'exam', null] },
              subjectId: { type: ['string', 'null'] },
              subjectRef: { type: ['string', 'null'] },
              date: { type: ['string', 'null'] },
              startTime: { type: ['string', 'null'] },
              endTime: { type: ['string', 'null'] },
              repeatWeeks: { type: ['integer', 'null'] },
              room: { type: ['string', 'null'] },
              professor: { type: ['string', 'null'] },
              coefficient: { type: ['number', 'null'] },
              allowedMaterial: { type: ['string', 'null'] },
              description: { type: ['string', 'null'] },
              attended: { type: ['boolean', 'null'] },
            },
          },
          {
            // 2. Task family
            type: 'object',
            additionalProperties: false,
            required: [
              'kind',
              'targetId',
              'title',
              'dueDate',
              'priority',
              'completed',
              'subjectId',
              'subjectRef',
              'description',
              'subtasks',
            ],
            properties: {
              kind: { type: 'string', enum: ['create_task', 'update_task', 'complete_task'] },
              targetId: { type: ['string', 'null'] },
              title: { type: ['string', 'null'] },
              dueDate: { type: ['string', 'null'] },
              priority: { type: ['string', 'null'], enum: ['high', 'medium', 'low', null] },
              completed: { type: ['boolean', 'null'] },
              subjectId: { type: ['string', 'null'] },
              subjectRef: { type: ['string', 'null'] },
              description: { type: ['string', 'null'] },
              subtasks: {
                type: ['array', 'null'],
                items: { type: 'string' },
              },
            },
          },
          {
            // 3. Curriculum family (subjects & chapters)
            type: 'object',
            additionalProperties: false,
            required: [
              'kind',
              'refId',
              'targetId',
              'name',
              'code',
              'professor',
              'coefficient',
              'color',
              'subjectId',
              'subjectRef',
              'chapterNumber',
              'title',
              'description',
              'difficulty',
              'estimatedHours',
              'level',
            ],
            properties: {
              kind: { type: 'string', enum: ['create_subject', 'create_chapter', 'update_chapter'] },
              refId: { type: ['string', 'null'] },
              targetId: { type: ['string', 'null'] },
              name: { type: ['string', 'null'] },
              code: { type: ['string', 'null'] },
              professor: { type: ['string', 'null'] },
              coefficient: { type: ['number', 'null'] },
              color: { type: ['string', 'null'] },
              subjectId: { type: ['string', 'null'] },
              subjectRef: { type: ['string', 'null'] },
              chapterNumber: { type: ['integer', 'null'] },
              title: { type: ['string', 'null'] },
              description: { type: ['string', 'null'] },
              difficulty: { type: ['string', 'null'], enum: ['easy', 'medium', 'hard', null] },
              estimatedHours: { type: ['number', 'null'] },
              level: {
                type: ['string', 'null'],
                enum: ['not_started', 'beginner', 'intermediate', 'mastered', null],
              },
            },
          },
          {
            // 4. Document & folder family
            type: 'object',
            additionalProperties: false,
            required: [
              'kind',
              'refId',
              'targetId',
              'name',
              'parentFolderId',
              'parentFolderRef',
              'fileName',
              'title',
              'category',
              'folderId',
              'folderRef',
              'moveToRoot',
              'subjectId',
              'subjectRef',
            ],
            properties: {
              kind: { type: 'string', enum: ['create_folder', 'save_staged_document', 'move_document'] },
              refId: { type: ['string', 'null'] },
              targetId: { type: ['string', 'null'] },
              name: { type: ['string', 'null'] },
              parentFolderId: { type: ['string', 'null'] },
              parentFolderRef: { type: ['string', 'null'] },
              fileName: { type: ['string', 'null'] },
              title: { type: ['string', 'null'] },
              category: {
                type: ['string', 'null'],
                enum: ['course_notes', 'problem_set', 'past_exam', 'summary', 'schedule', null],
              },
              folderId: { type: ['string', 'null'] },
              folderRef: { type: ['string', 'null'] },
              moveToRoot: { type: ['boolean', 'null'] },
              subjectId: { type: ['string', 'null'] },
              subjectRef: { type: ['string', 'null'] },
            },
          },
          {
            // 5. Delete family (2 fields only!)
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'targetId'],
            properties: {
              kind: { type: 'string', enum: ['delete_task', 'delete_event', 'delete_chapter'] },
              targetId: { type: 'string' },
            },
          },
        ],
      },
    },
  },
} as const;
