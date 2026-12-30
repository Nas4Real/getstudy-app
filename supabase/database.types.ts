export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  public: {
    Tables: {
      ai_action_proposals: {
        Row: {
          action_kind: string
          cancelled_at: string | null
          client_request_id: string
          confirmed_at: string | null
          created_at: string
          expires_at: string
          id: string
          owner_id: string
          payload: Json
          payload_sha256: string
          result_entity_id: string | null
          result_entity_type: string | null
          status: string
          summary: string
        }
        Insert: {
          action_kind: string
          cancelled_at?: string | null
          client_request_id: string
          confirmed_at?: string | null
          created_at?: string
          expires_at: string
          id?: string
          owner_id?: string
          payload: Json
          payload_sha256: string
          result_entity_id?: string | null
          result_entity_type?: string | null
          status?: string
          summary: string
        }
        Update: {
          action_kind?: string
          cancelled_at?: string | null
          client_request_id?: string
          confirmed_at?: string | null
          created_at?: string
          expires_at?: string
          id?: string
          owner_id?: string
          payload?: Json
          payload_sha256?: string
          result_entity_id?: string | null
          result_entity_type?: string | null
          status?: string
          summary?: string
        }
        Relationships: []
      }
      ai_tutor_preferences: {
        Row: {
          academic_level: string
          academic_level_source: string
          auto_learn: boolean
          course_first: boolean
          depth: string
          depth_source: string
          detected_confidence: number
          detected_source: string
          detected_source_key_hash: string | null
          detected_track: string
          language: string
          owner_id: string
          rigor_habits: string[]
          rigor_habits_source: string
          study_goal: string
          study_notes: string
          teaching_mode: string
          teaching_mode_source: string
          updated_at: string
        }
        Insert: {
          academic_level?: string
          academic_level_source?: string
          auto_learn?: boolean
          course_first?: boolean
          depth?: string
          depth_source?: string
          detected_confidence?: number
          detected_source?: string
          detected_source_key_hash?: string | null
          detected_track?: string
          language?: string
          owner_id?: string
          rigor_habits?: string[]
          rigor_habits_source?: string
          study_goal?: string
          study_notes?: string
          teaching_mode?: string
          teaching_mode_source?: string
          updated_at?: string
        }
        Update: {
          academic_level?: string
          academic_level_source?: string
          auto_learn?: boolean
          course_first?: boolean
          depth?: string
          depth_source?: string
          detected_confidence?: number
          detected_source?: string
          detected_source_key_hash?: string | null
          detected_track?: string
          language?: string
          owner_id?: string
          rigor_habits?: string[]
          rigor_habits_source?: string
          study_goal?: string
          study_notes?: string
          teaching_mode?: string
          teaching_mode_source?: string
          updated_at?: string
        }
        Relationships: []
      }
      ai_ui_preferences: {
        Row: {
          depth: string
          depth_source: string
          examples_frequency: string
          language: string
          owner_id: string
          teaching_mode: string
          teaching_mode_source: string
          updated_at: string
        }
        Insert: {
          depth?: string
          depth_source?: string
          examples_frequency?: string
          language?: string
          owner_id: string
          teaching_mode?: string
          teaching_mode_source?: string
          updated_at?: string
        }
        Update: {
          depth?: string
          depth_source?: string
          examples_frequency?: string
          language?: string
          owner_id?: string
          teaching_mode?: string
          teaching_mode_source?: string
          updated_at?: string
        }
        Relationships: []
      }
      announcement_reads: {
        Row: {
          announcement_id: string
          read_at: string
          user_id: string
        }
        Insert: {
          announcement_id: string
          read_at?: string
          user_id?: string
        }
        Update: {
          announcement_id?: string
          read_at?: string
          user_id?: string
        }
        Relationships: []
      }
      calendar_events: {
        Row: {
          allowed_material: string | null
          attended: boolean
          coefficient: number | null
          description: string | null
          ends_at: string
          format_guidelines: string[]
          id: string
          kind: string
          notes: string[]
          notes_version: number
          owner_id: string
          professor: string | null
          room: string | null
          starts_at: string
          subject_id: string
          time_zone: string
          title: string
        }
        Insert: {
          allowed_material?: string | null
          attended?: boolean
          coefficient?: number | null
          description?: string | null
          ends_at: string
          format_guidelines?: string[]
          id?: string
          kind: string
          notes?: string[]
          notes_version?: number
          owner_id?: string
          professor?: string | null
          room?: string | null
          starts_at: string
          subject_id: string
          time_zone: string
          title: string
        }
        Update: {
          allowed_material?: string | null
          attended?: boolean
          coefficient?: number | null
          description?: string | null
          ends_at?: string
          format_guidelines?: string[]
          id?: string
          kind?: string
          notes?: string[]
          notes_version?: number
          owner_id?: string
          professor?: string | null
          room?: string | null
          starts_at?: string
          subject_id?: string
          time_zone?: string
          title?: string
        }
        Relationships: [
          {
            foreignKeyName: "calendar_events_subject_owner_fkey"
            columns: ["owner_id", "subject_id"]
            isOneToOne: false
            referencedRelation: "subjects"
            referencedColumns: ["owner_id", "id"]
          },
        ]
      }
      chapter_documents: {
        Row: {
          chapter_id: string
          document_id: string
          owner_id: string
        }
        Insert: {
          chapter_id: string
          document_id: string
          owner_id?: string
        }
        Update: {
          chapter_id?: string
          document_id?: string
          owner_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "chapter_documents_chapter_fkey"
            columns: ["owner_id", "chapter_id"]
            isOneToOne: false
            referencedRelation: "chapters"
            referencedColumns: ["owner_id", "id"]
          },
          {
            foreignKeyName: "chapter_documents_document_fkey"
            columns: ["owner_id", "document_id"]
            isOneToOne: false
            referencedRelation: "documents"
            referencedColumns: ["owner_id", "id"]
          },
          {
            foreignKeyName: "chapter_documents_document_fkey"
            columns: ["owner_id", "document_id"]
            isOneToOne: false
            referencedRelation: "library_documents"
            referencedColumns: ["owner_id", "id"]
          },
        ]
      }
      chapters: {
        Row: {
          description: string | null
          difficulty: string | null
          estimated_hours: number | null
          id: string
          last_studied_at: string | null
          level: string
          number: number
          owner_id: string
          subject_id: string
          title: string
        }
        Insert: {
          description?: string | null
          difficulty?: string | null
          estimated_hours?: number | null
          id?: string
          last_studied_at?: string | null
          level?: string
          number: number
          owner_id?: string
          subject_id: string
          title: string
        }
        Update: {
          description?: string | null
          difficulty?: string | null
          estimated_hours?: number | null
          id?: string
          last_studied_at?: string | null
          level?: string
          number?: number
          owner_id?: string
          subject_id?: string
          title?: string
        }
        Relationships: [
          {
            foreignKeyName: "chapters_subject_owner_fkey"
            columns: ["owner_id", "subject_id"]
            isOneToOne: false
            referencedRelation: "subjects"
            referencedColumns: ["owner_id", "id"]
          },
        ]
      }
      document_folders: {
        Row: {
          id: string
          name: string
          owner_id: string
          parent_id: string | null
        }
        Insert: {
          id?: string
          name: string
          owner_id?: string
          parent_id?: string | null
        }
        Update: {
          id?: string
          name?: string
          owner_id?: string
          parent_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "document_folders_parent_fkey"
            columns: ["owner_id", "parent_id"]
            isOneToOne: false
            referencedRelation: "document_folders"
            referencedColumns: ["owner_id", "id"]
          },
        ]
      }
      document_pdf_passages: {
        Row: {
          document_id: string
          embedding: string | null
          extraction_method: string
          owner_id: string
          page_number: number
          passage: string
          passage_number: number
          search_terms: unknown
          storage_object_id: string
          storage_version: string | null
        }
        Insert: {
          document_id: string
          embedding?: string | null
          extraction_method?: string
          owner_id: string
          page_number: number
          passage: string
          passage_number: number
          search_terms?: unknown
          storage_object_id: string
          storage_version?: string | null
        }
        Update: {
          document_id?: string
          embedding?: string | null
          extraction_method?: string
          owner_id?: string
          page_number?: number
          passage?: string
          passage_number?: number
          search_terms?: unknown
          storage_object_id?: string
          storage_version?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "document_pdf_passages_owner_id_document_id_fkey"
            columns: ["owner_id", "document_id"]
            isOneToOne: false
            referencedRelation: "documents"
            referencedColumns: ["owner_id", "id"]
          },
          {
            foreignKeyName: "document_pdf_passages_owner_id_document_id_fkey"
            columns: ["owner_id", "document_id"]
            isOneToOne: false
            referencedRelation: "library_documents"
            referencedColumns: ["owner_id", "id"]
          },
        ]
      }
      documents: {
        Row: {
          category: string
          content_sha256: string | null
          created_at: string
          file_name: string
          folder_id: string | null
          id: string
          owner_id: string
          storage_path: string | null
          subject_id: string | null
          title: string
        }
        Insert: {
          category: string
          content_sha256?: string | null
          created_at?: string
          file_name: string
          folder_id?: string | null
          id?: string
          owner_id?: string
          storage_path?: string | null
          subject_id?: string | null
          title: string
        }
        Update: {
          category?: string
          content_sha256?: string | null
          created_at?: string
          file_name?: string
          folder_id?: string | null
          id?: string
          owner_id?: string
          storage_path?: string | null
          subject_id?: string | null
          title?: string
        }
        Relationships: [
          {
            foreignKeyName: "documents_folder_fkey"
            columns: ["owner_id", "folder_id"]
            isOneToOne: false
            referencedRelation: "document_folders"
            referencedColumns: ["owner_id", "id"]
          },
          {
            foreignKeyName: "documents_subject_fkey"
            columns: ["owner_id", "subject_id"]
            isOneToOne: false
            referencedRelation: "subjects"
            referencedColumns: ["owner_id", "id"]
          },
        ]
      }
      event_documents: {
        Row: {
          document_id: string
          event_id: string
          owner_id: string
        }
        Insert: {
          document_id: string
          event_id: string
          owner_id?: string
        }
        Update: {
          document_id?: string
          event_id?: string
          owner_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "event_documents_document_fkey"
            columns: ["owner_id", "document_id"]
            isOneToOne: false
            referencedRelation: "documents"
            referencedColumns: ["owner_id", "id"]
          },
          {
            foreignKeyName: "event_documents_document_fkey"
            columns: ["owner_id", "document_id"]
            isOneToOne: false
            referencedRelation: "library_documents"
            referencedColumns: ["owner_id", "id"]
          },
          {
            foreignKeyName: "event_documents_event_fkey"
            columns: ["owner_id", "event_id"]
            isOneToOne: false
            referencedRelation: "calendar_events"
            referencedColumns: ["owner_id", "id"]
          },
        ]
      }
      exam_chapters: {
        Row: {
          chapter_id: string
          event_kind: string | null
          exam_id: string
          owner_id: string
          subject_id: string
        }
        Insert: {
          chapter_id: string
          event_kind?: string | null
          exam_id: string
          owner_id?: string
          subject_id: string
        }
        Update: {
          chapter_id?: string
          event_kind?: string | null
          exam_id?: string
          owner_id?: string
          subject_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "exam_chapters_chapter_fkey"
            columns: ["owner_id", "subject_id", "chapter_id"]
            isOneToOne: false
            referencedRelation: "chapters"
            referencedColumns: ["owner_id", "subject_id", "id"]
          },
          {
            foreignKeyName: "exam_chapters_exam_fkey"
            columns: ["owner_id", "subject_id", "exam_id", "event_kind"]
            isOneToOne: false
            referencedRelation: "calendar_events"
            referencedColumns: ["owner_id", "subject_id", "id", "kind"]
          },
        ]
      }
      flashcards: {
        Row: {
          back: string
          chapter_number: number | null
          correct_count: number
          created_at: string
          formula: string | null
          front: string
          id: string
          mastery: string
          next_review_date: string
          note: string
          owner_id: string
          review_count: number
          streak: number
          subject_id: string | null
          tags: string[]
          updated_at: string
        }
        Insert: {
          back: string
          chapter_number?: number | null
          correct_count?: number
          created_at?: string
          formula?: string | null
          front: string
          id?: string
          mastery?: string
          next_review_date?: string
          note?: string
          owner_id?: string
          review_count?: number
          streak?: number
          subject_id?: string | null
          tags?: string[]
          updated_at?: string
        }
        Update: {
          back?: string
          chapter_number?: number | null
          correct_count?: number
          created_at?: string
          formula?: string | null
          front?: string
          id?: string
          mastery?: string
          next_review_date?: string
          note?: string
          owner_id?: string
          review_count?: number
          streak?: number
          subject_id?: string | null
          tags?: string[]
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "flashcards_subject_owner_fkey"
            columns: ["owner_id", "subject_id"]
            isOneToOne: false
            referencedRelation: "subjects"
            referencedColumns: ["owner_id", "id"]
          },
        ]
      }
      notification_preferences: {
        Row: {
          ai_digest: boolean
          assignment_24h: boolean
          assignment_2h: boolean
          class_15m: boolean
          drive_sync: boolean
          exam_48h: boolean
          exam_morning: boolean
          owner_id: string
          sound_effects: boolean
        }
        Insert: {
          ai_digest?: boolean
          assignment_24h?: boolean
          assignment_2h?: boolean
          class_15m?: boolean
          drive_sync?: boolean
          exam_48h?: boolean
          exam_morning?: boolean
          owner_id?: string
          sound_effects?: boolean
        }
        Update: {
          ai_digest?: boolean
          assignment_24h?: boolean
          assignment_2h?: boolean
          class_15m?: boolean
          drive_sync?: boolean
          exam_48h?: boolean
          exam_morning?: boolean
          owner_id?: string
          sound_effects?: boolean
        }
        Relationships: []
      }
      notifications: {
        Row: {
          category: string
          created_at: string
          dismissed: boolean
          id: string
          is_read: boolean
          message: string
          owner_id: string
          reminder_kind: string
          source_id: string
          subject_id: string | null
          target_at: string
          title: string
        }
        Insert: {
          category: string
          created_at?: string
          dismissed?: boolean
          id?: string
          is_read?: boolean
          message: string
          owner_id: string
          reminder_kind: string
          source_id: string
          subject_id?: string | null
          target_at: string
          title: string
        }
        Update: {
          category?: string
          created_at?: string
          dismissed?: boolean
          id?: string
          is_read?: boolean
          message?: string
          owner_id?: string
          reminder_kind?: string
          source_id?: string
          subject_id?: string | null
          target_at?: string
          title?: string
        }
        Relationships: []
      }
      profiles: {
        Row: {
          id: string
          onboarding_completed_at: string | null
          time_zone: string
        }
        Insert: {
          id?: string
          onboarding_completed_at?: string | null
          time_zone?: string
        }
        Update: {
          id?: string
          onboarding_completed_at?: string | null
          time_zone?: string
        }
        Relationships: []
      }
      student_feedback: {
        Row: {
          created_at: string
          detail: string
          id: string
          kind: string
          run_id: string | null
          summary: string
          user_id: string
        }
        Insert: {
          created_at?: string
          detail?: string
          id?: string
          kind: string
          run_id?: string | null
          summary: string
          user_id?: string
        }
        Update: {
          created_at?: string
          detail?: string
          id?: string
          kind?: string
          run_id?: string | null
          summary?: string
          user_id?: string
        }
        Relationships: []
      }
      subjects: {
        Row: {
          code: string | null
          coefficient: number | null
          color: string
          id: string
          name: string
          owner_id: string
          professor: string | null
        }
        Insert: {
          code?: string | null
          coefficient?: number | null
          color: string
          id?: string
          name: string
          owner_id?: string
          professor?: string | null
        }
        Update: {
          code?: string | null
          coefficient?: number | null
          color?: string
          id?: string
          name?: string
          owner_id?: string
          professor?: string | null
        }
        Relationships: []
      }
      subtasks: {
        Row: {
          completed: boolean
          id: string
          owner_id: string
          position: number
          task_id: string
          text: string
        }
        Insert: {
          completed?: boolean
          id?: string
          owner_id?: string
          position: number
          task_id: string
          text: string
        }
        Update: {
          completed?: boolean
          id?: string
          owner_id?: string
          position?: number
          task_id?: string
          text?: string
        }
        Relationships: [
          {
            foreignKeyName: "subtasks_task_owner_fkey"
            columns: ["owner_id", "task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["owner_id", "id"]
          },
        ]
      }
      tasks: {
        Row: {
          completed: boolean
          created_at: string
          description: string | null
          due_date: string
          id: string
          owner_id: string
          priority: string
          subject_id: string | null
          title: string
          updated_at: string
        }
        Insert: {
          completed?: boolean
          created_at?: string
          description?: string | null
          due_date: string
          id?: string
          owner_id?: string
          priority: string
          subject_id?: string | null
          title: string
          updated_at?: string
        }
        Update: {
          completed?: boolean
          created_at?: string
          description?: string | null
          due_date?: string
          id?: string
          owner_id?: string
          priority?: string
          subject_id?: string | null
          title?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "tasks_subject_owner_fkey"
            columns: ["owner_id", "subject_id"]
            isOneToOne: false
            referencedRelation: "subjects"
            referencedColumns: ["owner_id", "id"]
          },
        ]
      }
    }
    Views: {
      chapter_library_documents: {
        Row: {
          chapter_id: string | null
          document_id: string | null
          file_name: string | null
          mime_type: string | null
          size_bytes: number | null
          storage_path: string | null
          title: string | null
        }
        Relationships: []
      }
      event_library_documents: {
        Row: {
          document_id: string | null
          event_id: string | null
          file_name: string | null
          mime_type: string | null
          size_bytes: number | null
          storage_path: string | null
          title: string | null
        }
        Relationships: []
      }
      library_documents: {
        Row: {
          category: string | null
          created_at: string | null
          file_name: string | null
          folder_id: string | null
          id: string | null
          mime_type: string | null
          owner_id: string | null
          size_bytes: number | null
          storage_path: string | null
          subject_color: string | null
          subject_id: string | null
          subject_name: string | null
          title: string | null
        }
        Relationships: [
          {
            foreignKeyName: "documents_folder_fkey"
            columns: ["owner_id", "folder_id"]
            isOneToOne: false
            referencedRelation: "document_folders"
            referencedColumns: ["owner_id", "id"]
          },
          {
            foreignKeyName: "documents_subject_fkey"
            columns: ["owner_id", "subject_id"]
            isOneToOne: false
            referencedRelation: "subjects"
            referencedColumns: ["owner_id", "id"]
          },
        ]
      }
      pending_documents: {
        Row: {
          created_at: string | null
          file_name: string | null
          folder_id: string | null
          id: string | null
          title: string | null
        }
        Insert: {
          created_at?: string | null
          file_name?: string | null
          folder_id?: string | null
          id?: string | null
          title?: string | null
        }
        Update: {
          created_at?: string | null
          file_name?: string | null
          folder_id?: string | null
          id?: string | null
          title?: string | null
        }
        Relationships: []
      }
    }
    Functions: {
      admin_get_analytics_snapshot: { Args: { p_days?: number }; Returns: Json }
      admin_get_user_detail: { Args: { p_user_id: string }; Returns: Json }
      admin_get_workers_snapshot: { Args: never; Returns: Json }
      admin_list_users: {
        Args: { p_limit?: number; p_offset?: number; p_search?: string }
        Returns: Json
      }
      accept_proactive_coach_offer: {
        Args: {
          p_include_attachment?: boolean
          p_offer_id: string
        }
        Returns: Json
      }
      admin_revoke_user_sessions: {
        Args: {
          p_reason?: string
          p_session_id?: string
          p_step_up_confirmed?: boolean
          p_user_id: string
        }
        Returns: Json
      }
      admin_set_role: {
        Args: {
          p_active: boolean
          p_reason?: string
          p_role: string
          p_step_up_confirmed?: boolean
          p_target_user_id: string
        }
        Returns: Json
      }
      advance_prune_telemetry_cursor: {
        Args: { p_next_index: number }
        Returns: number
      }
      apply_detected_student_context: {
        Args: {
          p_academic_level: string
          p_confidence: number
          p_detected_source: string
          p_detected_track: string
          p_expected_epoch: number
          p_source_key: string
        }
        Returns: Json
      }
      calendar_notes_valid: { Args: { p_notes: string[] }; Returns: boolean }
      cancel_ai_action_proposal: {
        Args: { p_proposal_id: string }
        Returns: Json
      }
      check_ai_runtime_gate: { Args: never; Returns: Json }
      claim_pdf_index_job: {
        Args: never
        Returns: {
          attempt: number
          document_id: string
          job_id: number
          storage_object_id: string
          storage_version: string
        }[]
      }
      claim_pdf_index_job_v2: {
        Args: never
        Returns: {
          attempt: number
          document_id: string
          enqueued_at: string
          job_id: number
          storage_object_id: string
          storage_version: string
        }[]
      }
      claim_pdf_index_job_v3: {
        Args: {
          p_lease_seconds?: number
          p_max_lease_seconds?: number
          p_worker_id?: string
        }
        Returns: {
          attempt: number
          document_id: string
          enqueued_at: string
          expires_at: string
          job_id: number
          lease_token: string
          max_lease_expires_at: string
          owner_id: string
          storage_object_id: string
          storage_version: string
        }[]
      }
      claim_pdf_index_job_v4: {
        Args: {
          p_lease_seconds?: number
          p_max_global_concurrent?: number
          p_max_lease_seconds?: number
          p_max_owner_concurrent?: number
          p_worker_id?: string
        }
        Returns: {
          attempt: number
          document_id: string
          enqueued_at: string
          expires_at: string
          job_id: number
          lease_token: string
          max_lease_expires_at: string
          owner_id: string
          storage_object_id: string
          storage_version: string
        }[]
      }
      clear_ai_tutor_preferences: { Args: never; Returns: Json }
      commit_staged_pdf_evidence_job: {
        Args: {
          p_attempt: number
          p_job_id: number
          p_pages?: Json
          p_source_sha256?: string
        }
        Returns: number
      }
      commit_staged_pdf_evidence_lease: {
        Args: {
          p_attempt: number
          p_job_id: number
          p_lease_token: string
          p_pages?: Json
          p_source_sha256?: string
        }
        Returns: number
      }
      commit_staged_pdf_evidence_lease_v2: {
        Args: {
          p_attempt: number
          p_embedding_config_key?: string
          p_job_id: number
          p_lease_token: string
          p_ocr_artifacts?: Json
          p_ocr_config_key?: string
          p_pages: Json
          p_reused_sources?: Json
          p_source_sha256: string
        }
        Returns: Json
      }
      complete_onboarding: { Args: never; Returns: string }
      confirm_ai_action_proposal: {
        Args: { p_expected_payload_sha256: string; p_proposal_id: string }
        Returns: Json
      }
      consume_assistant_query: { Args: never; Returns: number }
      course_ai_account_export: { Args: { p_after?: string | null }; Returns: Json }
      course_ai_admin_actor: { Args: never; Returns: Json }
      course_ai_admin_audit_export: {
        Args: { p_limit?: number }
        Returns: Json
      }
      course_ai_admin_clear_canary_traces: {
        Args: { p_reason?: string }
        Returns: Json
      }
      course_ai_admin_create_draft: {
        Args: { p_config_json: Json; p_environment: string; p_reason: string }
        Returns: Json
      }
      course_ai_admin_get_account_usage_detail: {
        Args: {
          p_account_id: string
          p_attempt_limit?: number
          p_period_key?: string
        }
        Returns: Json
      }
      course_ai_admin_get_analytics_summary: {
        Args: { p_period_key?: string }
        Returns: Json
      }
      course_ai_admin_list_account_usage: {
        Args: { p_after?: string; p_limit?: number; p_period_key?: string }
        Returns: Json
      }
      course_ai_admin_list_canary_traces: {
        Args: { p_limit?: number; p_outcome?: string; p_search?: string }
        Returns: Json
      }
      course_ai_admin_authorize_probe_request: {
        Args: {
          p_endpoint_id: string
          p_reason: string
          p_step_up_confirmed: boolean
        }
        Returns: Json
      }
      course_ai_admin_list_release_governance: {
        Args: { p_limit?: number; p_revision_id: string }
        Returns: Json
      }
      course_ai_admin_list_revisions: {
        Args: { p_environment?: string; p_limit?: number }
        Returns: Json
      }
      course_ai_admin_list_uncertain_attempts: {
        Args: { p_limit?: number }
        Returns: Json
      }
      course_ai_admin_overview: {
        Args: { p_environment?: string }
        Returns: Json
      }
      course_ai_admin_publish_revision: {
        Args: {
          p_expected_binding: string
          p_expected_generation: number
          p_reason: string
          p_revision_id: string
          p_step_up_confirmed: boolean
        }
        Returns: Json
      }
      course_ai_admin_reconcile_attempt: {
        Args: {
          p_attempt_id: string
          p_final_state: string
          p_input_tokens: number
          p_output_tokens: number
          p_reason: string
          p_receipt_id: string
          p_step_up_confirmed: boolean
        }
        Returns: Json
      }
      course_ai_admin_record_evaluation_run: {
        Args: {
          p_corpus_digest: string
          p_corpus_id: string
          p_expected_binding: string
          p_expected_generation: number
          p_metrics_json: Json
          p_passed: boolean
          p_reason: string
          p_report_digest: string
          p_revision_id: string
          p_scorer_version: string
          p_step_up_confirmed: boolean
        }
        Returns: Json
      }
      course_ai_admin_record_release_approval: {
        Args: {
          p_decision: string
          p_evaluation_run_id: string
          p_expected_binding: string
          p_expected_generation: number
          p_rationale: string
          p_revision_id: string
          p_step_up_confirmed: boolean
        }
        Returns: Json
      }
      course_ai_admin_rollback_config: {
        Args: {
          p_environment: string
          p_expected_generation: number
          p_reason: string
          p_step_up_confirmed: boolean
          p_target_revision_id: string
        }
        Returns: Json
      }
      course_ai_admin_set_account_quota: {
        Args: {
          p_account_id: string
          p_ai_paused: boolean
          p_cap_micro_usd: number
          p_expires_at: string
          p_period_key: string
          p_reason: string
          p_step_up_confirmed: boolean
        }
        Returns: Json
      }
      course_ai_admin_set_budget_policy: {
        Args: {
          p_default_account_cap_micro_usd: number
          p_global_cap_micro_usd: number
          p_period_key: string
          p_reason: string
          p_shared_pool_micro_usd: number
          p_step_up_confirmed: boolean
          p_student_pool_micro_usd: number
        }
        Returns: Json
      }
      course_ai_admin_set_canary_account: {
        Args: {
          p_enabled: boolean
          p_environment: string
          p_expires_at?: string
          p_reason: string
          p_step_up_confirmed: boolean
          p_user_id: string
        }
        Returns: Json
      }
      course_ai_admin_set_emergency_control: {
        Args: {
          p_control_key: string
          p_disabled: boolean
          p_reason: string
          p_step_up_confirmed: boolean
        }
        Returns: Json
      }
      course_ai_admin_set_endpoint_status: {
        Args: {
          p_approval_status: string
          p_endpoint_id: string
          p_reason: string
          p_step_up_confirmed: boolean
        }
        Returns: Json
      }
      course_ai_admin_set_release_posture: {
        Args: {
          p_environment: string
          p_posture: string
          p_reason: string
          p_step_up_confirmed: boolean
        }
        Returns: Json
      }
      course_ai_admin_set_release_posture_v2: {
        Args: {
          p_commercial_hosting_attested?: boolean
          p_environment: string
          p_evaluation_run_id?: string
          p_kill_switch_drill_attested?: boolean
          p_posture: string
          p_reason: string
          p_runtime_contract_sha256?: string
          p_step_up_confirmed: boolean
        }
        Returns: Json
      }
      course_ai_admin_set_v83_deployment_control: {
        Args: {
          p_environment: string
          p_min_deployment_epoch: number
          p_reason: string
          p_step_up_confirmed: boolean
          p_v83_enabled: boolean
        }
        Returns: Json
      }
      course_ai_admin_stage_metrics_summary: {
        Args: { p_window_days?: number }
        Returns: Json
      }
      course_ai_admin_update_draft: {
        Args: {
          p_config_json: Json
          p_expected_draft_rev: number
          p_reason: string
          p_revision_id: string
        }
        Returns: Json
      }
      course_ai_admin_upsert_endpoint: {
        Args: {
          p_approval_status: string
          p_capability_class: string
          p_endpoint_id: string
          p_expires_at: string
          p_input_nano_usd_per_token: number
          p_max_concurrency: number
          p_max_rpm: number
          p_max_tpm: number
          p_modality: string
          p_model_revision: string
          p_output_nano_usd_per_token: number
          p_private_data_approved: boolean
          p_provider: string
          p_reason: string
          p_region: string
          p_retention_policy: string
          p_step_up_confirmed: boolean
        }
        Returns: Json
      }
      course_ai_admin_upsert_endpoint_v2: {
        Args: {
          p_approval_status: string
          p_capability_class: string
          p_endpoint_id: string
          p_exact_endpoint_slug?: string
          p_expires_at: string
          p_input_nano_usd_per_token: number
          p_max_concurrency: number
          p_max_rpm: number
          p_max_tpm: number
          p_modality: string
          p_model_revision: string
          p_output_nano_usd_per_token: number
          p_private_data_approved: boolean
          p_provider: string
          p_qualification_receipt_id?: string
          p_reason: string
          p_region: string
          p_retention_policy: string
          p_safety_retention?: boolean
          p_step_up_confirmed: boolean
        }
        Returns: Json
      }
      course_ai_admin_validate_draft: {
        Args: { p_revision_id: string }
        Returns: Json
      }
      course_ai_cancel: { Args: { p_run: string }; Returns: Json }
      course_ai_claim: {
        Args: { p_document: string; p_owner: string }
        Returns: Json
      }
      course_ai_claim_dispatch: {
        Args: { p_attempt_id: string; p_user_id: string }
        Returns: Json
      }
      course_ai_claim_envelope_leaf_dispatch: {
        Args: { p_attempt_id: string; p_envelope_id: string; p_user_id: string }
        Returns: Json
      }
      course_ai_claim_run: { Args: { p_run?: string }; Returns: Json }
      course_ai_control: {
        Args: { p_action: string; p_document: string; p_key: string }
        Returns: Json
      }
      course_ai_convert_envelope_to_leaf_attempt: {
        Args: {
          p_capability: string
          p_endpoint_id: string
          p_envelope_id: string
          p_est_input_tokens: number
          p_est_output_tokens: number
          p_idempotency_key: string
          p_job_id?: string
          p_payload_sha256: string
          p_stage_index: number
          p_stage_name: string
          p_user_id: string
        }
        Returns: Json
      }
      course_ai_enqueue: {
        Args: {
          p_document: string
          p_message: string
          p_request: string
          p_source: string
        }
        Returns: Json
      }
      course_ai_claim_navigation_offer: {
        Args: {
          p_jwt_aal: string
          p_owner_id: string
          p_session_id: string
          p_situation_kind: string
        }
        Returns: Json
      }
      course_ai_export: {
        Args: { p_document: string; p_source: string }
        Returns: Json
      }
      course_ai_file: {
        Args: {
          p_document: string
          p_head?: boolean
          p_range?: string
          p_source: string
        }
        Returns: Json
      }
      course_ai_finish_run: {
        Args: { p_attempt: number; p_run: string }
        Returns: boolean
      }
      course_ai_fixture_read: {
        Args: { p_from?: string; p_kind: string; p_to?: string }
        Returns: Json
      }
      course_ai_get_active_routing_state: {
        Args: {
          p_environment?: string
          p_period_key?: string
          p_user_id?: string
        }
        Returns: Json
      }
      course_ai_issue_proactive_offer: {
        Args: {
          p_attach_document_id?: string | null
          p_coach_action_kind: string
          p_jwt_aal: string
          p_owner_id: string
          p_payload: Json
          p_replaces_offer_id?: string | null
          p_session_id: string
          p_situation_kind: string
          p_summary: string
        }
        Returns: Json
      }
      course_ai_publish: {
        Args: {
          p_document: string
          p_object: string
          p_owner: string
          p_pdf: string
          p_result: Json
          p_version: string
        }
        Returns: string
      }
      course_ai_release_unused_envelope: {
        Args: { p_envelope_id: string; p_user_id: string }
        Returns: Json
      }
      course_ai_reserve_attempt: {
        Args: {
          p_capability: string
          p_endpoint_id: string
          p_est_input_tokens: number
          p_est_output_tokens: number
          p_idempotency_key: string
          p_job_id: string
          p_payload_sha256: string
          p_period_key: string
          p_quota_group: string
          p_run_id: string
          p_user_id: string
        }
        Returns: Json
      }
      course_ai_reserve_workflow_envelope: {
        Args: {
          p_idempotency_key: string
          p_payload_sha256: string
          p_period_key: string
          p_quota_group: string
          p_run_id: string
          p_stages: Json
          p_user_id: string
          p_workflow_kind: string
        }
        Returns: Json
      }
      course_ai_run: {
        Args: {
          p_document: string
          p_message: string
          p_request: string
          p_source: string
        }
        Returns: Json
      }
      course_ai_settle_attempt:
        | {
            Args: {
              p_attempt_id: string
              p_http_status?: number
              p_input_tokens: number
              p_outcome: string
              p_output_tokens: number
              p_receipt_id: string
              p_retry_after_sec?: number
            }
            Returns: Json
          }
        | {
            Args: {
              p_attempt_id: string
              p_cached_input_tokens: number
              p_http_status: number
              p_input_tokens: number
              p_outcome: string
              p_output_tokens: number
              p_reasoning_output_tokens: number
              p_receipt_id: string
              p_reported_micro_usd: number
              p_retry_after_sec: number
              p_served_model_revision: string
            }
            Returns: Json
          }
      course_ai_settle_attempt_v2: {
        Args: {
          p_attempt_id: string
          p_cached_input_tokens: number
          p_http_status: number
          p_input_tokens: number
          p_outcome: string
          p_output_tokens: number
          p_reasoning_output_tokens: number
          p_receipt_id: string
          p_reported_micro_usd: number
          p_retry_after_sec: number
          p_served_model_revision: string
          p_served_provider?: string
        }
        Returns: Json
      }
      course_ai_settle_envelope_leaf: {
        Args: {
          p_attempt_id: string
          p_cached_input_tokens?: number
          p_envelope_id: string
          p_http_status?: number
          p_input_tokens: number
          p_outcome: string
          p_output_tokens: number
          p_reasoning_output_tokens?: number
          p_receipt_id: string
          p_reported_micro_usd?: number
          p_retry_after_sec?: number
          p_served_model_revision?: string
        }
        Returns: Json
      }
      course_ai_service_check_continuous_go_drift: {
        Args: {
          p_environment: string
          p_runtime_contract_sha256: string
        }
        Returns: Json
      }
      course_ai_service_mint_qualification_receipt: {
        Args: {
          p_capability_profile: Json
          p_financial_limits?: Json
          p_probe_matrix_summary?: Json
          p_reasoning_behavior?: Json
          p_run_id: string
          p_supported_parameters?: Json
          p_ttl_days?: number
        }
        Returns: Json
      }
      course_ai_service_mint_qualification_receipt_v2: {
        Args: {
          p_capability_profile: Json
          p_financial_limits?: Json
          p_probe_matrix_summary?: Json
          p_reasoning_behavior?: Json
          p_run_id: string
          p_supported_parameters?: Json
          p_ttl_days?: number
        }
        Returns: Json
      }
      course_ai_service_record_qualification_probe: {
        Args: {
          p_account_guardrail_id?: string
          p_actor_user_id: string
          p_byok_private_policy?: string
          p_endpoint_id: string
          p_exact_endpoint_slug?: string
          p_probe_key: string
          p_probe_result: Json
          p_region_or_tier?: string
          p_run_id: string
          p_safety_retention?: boolean
          p_schema_fingerprint?: string
          p_verified_zdr_status?: string
        }
        Returns: Json
      }
      course_ai_service_record_qualification_probe_v2: {
        Args: {
          p_account_guardrail_id?: string
          p_actor_user_id: string
          p_byok_private_policy?: string
          p_endpoint_id: string
          p_exact_endpoint_slug?: string
          p_probe_key: string
          p_probe_result: Json
          p_prompt_contract_version?: string
          p_region_or_tier?: string
          p_run_id: string
          p_safety_retention?: boolean
          p_schema_fingerprint?: string
          p_schema_version?: string
          p_verified_zdr_status?: string
        }
        Returns: Json
      }
      course_ai_service_reserve_admin_probe: {
        Args: {
          p_actor_user_id: string
          p_endpoint_id: string
          p_est_input_tokens: number
          p_est_output_tokens: number
          p_idempotency_key: string
          p_payload_sha256: string
          p_period_key: string
        }
        Returns: Json
      }
      course_ai_service_settle_admin_probe: {
        Args: {
          p_attempt_id: string
          p_cached_input_tokens?: number
          p_http_status?: number
          p_input_tokens: number
          p_outcome: string
          p_output_tokens: number
          p_receipt_id: string
          p_reasoning_output_tokens?: number
          p_reported_micro_usd?: number
          p_retry_after_sec?: number
          p_served_model_revision?: string
          p_served_provider?: string
        }
        Returns: Json
      }
      course_ai_snapshot: { Args: { p_run: string }; Returns: Json }
      course_ai_source: { Args: { p_document: string }; Returns: Json }
      course_ai_sweep_stale_ledger_attempts: {
        Args: {
          p_batch_limit?: number
          p_stale_reserved_seconds?: number
          p_stale_sending_seconds?: number
        }
        Returns: Json
      }
      course_ai_ticket: {
        Args: { p_document: string; p_owner: string }
        Returns: Json
      }
      course_ai_upload: {
        Args: { p_action: string; p_id: string }
        Returns: Json
      }
      course_ai_upload_result: {
        Args: { p_document: string; p_result: string; p_token: string }
        Returns: boolean
      }
      course_ai_upload_task: {
        Args: { p_cleanup: boolean; p_document: string }
        Returns: Json
      }
      course_ai_v83_bind_run_workflow: {
        Args: { p_run_id: string; p_workflow_run_id: string }
        Returns: Json
      }
      course_ai_v83_bind_workflow_run_id: {
        Args: {
          p_run_id: string
          p_worker_claim_token: string
          p_workflow_run_id: string
        }
        Returns: Json
      }
      course_ai_v83_cancel_student_run: {
        Args: { p_reason?: string; p_run_id: string }
        Returns: Json
      }
      course_ai_v83_cancel_workflow_run: {
        Args: {
          p_owner_id: string
          p_reason?: string
          p_run_id: string
        }
        Returns: Json
      }
      course_ai_v83_claim_outbox_start: {
        Args: {
          p_deployment_epoch?: number
          p_lease_seconds?: number
          p_run_id: string
          p_worker_claim_token: string
        }
        Returns: Json
      }
      course_ai_v83_claim_stage_dispatch: {
        Args: {
          p_capability: string
          p_deployment_epoch?: number
          p_endpoint_id: string
          p_est_input_tokens: number
          p_est_output_tokens: number
          p_owner_id: string
          p_payload_sha256: string
          p_period_key: string
          p_repair_gen: number
          p_run_id: string
          p_stage_name: string
        }
        Returns: Json
      }
      course_ai_v83_create_or_recover_run: {
        Args: {
          p_assumption_revision: string
          p_conversation_id: string
          p_deadline_seconds?: number
          p_deployment_epoch?: number
          p_environment: string
          p_evidence_excerpts: Json
          p_idempotency_key: string
          p_lease_epoch: string
          p_max_repairs?: number
          p_memory_epoch: string
          p_owner_id: string
          p_payload_sha256: string
          p_permission_epoch: string
          p_policy_epoch: string
          p_question_digest: string
          p_question_text: string
          p_representation_digest: string
          p_required_obligations: Json
          p_source_documents: Json
        }
        Returns: Json
      }
      course_ai_v83_enqueue_workflow_outbox: {
        Args: {
          p_deadline_seconds?: number
          p_deployment_epoch?: number
          p_environment: string
          p_idempotency_key: string
          p_owner_id: string
          p_payload_sha256: string
        }
        Returns: Json
      }
      course_ai_v83_get_run: {
        Args: { p_run_id: string }
        Returns: Json
      }
      course_ai_v83_invalidate_answer_revision: {
        Args: {
          p_owner_id: string
          p_reason_code?: string
          p_revision_id: string
          p_run_id: string
        }
        Returns: Json
      }
      course_ai_v83_list_conversation_runs: {
        Args: { p_conversation_id: string; p_limit?: number }
        Returns: Json
      }
      course_ai_v83_load_run_for_worker: {
        Args: { p_deployment_epoch?: number; p_run_id: string }
        Returns: Json
      }
      course_ai_v83_mark_run_terminal: {
        Args: {
          p_financial_state?: string
          p_owner_id: string
          p_reason_code?: string
          p_run_id: string
          p_student_visible_state: string
        }
        Returns: Json
      }
      course_ai_v83_publish_run: {
        Args: {
          p_deployment_epoch?: number
          p_financial_state?: string
          p_owner_id: string
          p_revision_id: string
          p_run_id: string
          p_verification_label: string
        }
        Returns: Json
      }
      course_ai_v83_record_check_receipts: {
        Args: {
          p_financial_state?: string
          p_owner_id: string
          p_receipts_json: Json
          p_revision_id: string
          p_run_id: string
          p_stage_name: string
        }
        Returns: Json
      }
      course_ai_v83_reserve_stage_claim: {
        Args: {
          p_capability: string
          p_deployment_epoch?: number
          p_endpoint_id: string
          p_est_input_tokens: number
          p_est_output_tokens: number
          p_owner_id: string
          p_payload_sha256: string
          p_period_key: string
          p_repair_gen: number
          p_run_id: string
          p_stage_name: string
        }
        Returns: Json
      }
      course_ai_v83_save_answer_revision: {
        Args: {
          p_answer_digest: string
          p_block_digests_json: Json
          p_blocks_json: Json
          p_financial_state?: string
          p_owner_id: string
          p_revision_number: number
          p_run_id: string
          p_solver_endpoint_id: string
          p_solver_model_family: string
        }
        Returns: Json
      }
      course_ai_v83_set_manifest_crop_digests: {
        Args: {
          p_authorized_crop_digests: Json
          p_owner_id: string
          p_run_id: string
        }
        Returns: Json
      }
      course_ai_v83_settle_and_checkpoint_stage: {
        Args: {
          p_cached_input_tokens: number
          p_checkpoint_json?: Json
          p_deployment_epoch?: number
          p_http_status: number
          p_input_tokens: number
          p_outcome: string
          p_output_tokens: number
          p_owner_id: string
          p_reasoning_output_tokens: number
          p_receipt_id: string
          p_repair_gen: number
          p_reported_micro_usd: number
          p_retry_after_sec: number
          p_run_id: string
          p_served_model_revision: string
          p_served_provider: string
          p_stage_name: string
        }
        Returns: Json
      }
      create_ai_action_proposal: {
        Args: {
          p_action_kind: string
          p_client_request_id: string
          p_payload: Json
          p_summary: string
        }
        Returns: Json
      }
      create_ai_action_proposals_batch: {
        Args: {
          p_batch_idempotency_key: string
          p_items: Json
        }
        Returns: Json
      }
      delete_student_scoped_memory: {
        Args: { p_pref_key: string }
        Returns: Json
      }
      disable_ai_memory_privacy: { Args: never; Returns: Json }
      dismiss_proactive_coach_offer: {
        Args: {
          p_disable_all?: boolean
          p_navigation_id?: string | null
          p_offer_id?: string | null
        }
        Returns: Json
      }
      discover_assistant_documents: {
        Args: {
          p_boost_all_terms?: boolean
          p_document_ids?: string[]
          p_embedding?: string
          p_limit?: number
          p_query: string
        }
        Returns: {
          document_id: string
          file_name: string
          has_passages: boolean
          match_score: number
          metadata_match: boolean
          passage_hits: number
          subject_name: string
          title: string
        }[]
      }
      discover_assistant_documents_corrective: {
        Args: { p_folded_terms: string[]; p_limit?: number }
        Returns: {
          document_id: string
          file_name: string
          has_passages: boolean
          match_score: number
          metadata_match: boolean
          passage_hits: number
          subject_name: string
          title: string
        }[]
      }
      find_assistant_documents: {
        Args: { p_chapter_id?: string; p_name: string }
        Returns: {
          document_id: string
          file_name: string
          in_chapter: boolean
          title: string
        }[]
      }
      find_owner_document_by_sha256: {
        Args: { p_content_sha256: string }
        Returns: {
          can_retry: boolean
          created_at: string
          document_id: string
          file_name: string
          hash_verified: boolean
          index_status: string
          storage_object_id: string
          storage_version: string
          title: string
        }[]
      }
      finish_pdf_index_job: {
        Args: { p_attempt: number; p_job_id: number; p_outcome: string }
        Returns: boolean
      }
      finish_pdf_index_lease: {
        Args: {
          p_attempt: number
          p_job_id: number
          p_lease_token: string
          p_outcome: string
        }
        Returns: boolean
      }
      flashcard_tags_valid: { Args: { p_tags: string[] }; Returns: boolean }
      get_ai_privacy_state: { Args: never; Returns: Json }
      get_ai_tutor_preferences: { Args: never; Returns: Json }
      get_ai_ui_preferences_v1: { Args: never; Returns: Json }
      get_assistant_conversation_working_set: {
        Args: { p_conversation_id: string }
        Returns: Json
      }
      get_assistant_document_page_summary: {
        Args: { p_chapter_id?: string; p_document_id: string }
        Returns: {
          document_id: string
          max_page: number
          passage_count: number
        }[]
      }
      get_assistant_document_pages: {
        Args: {
          p_chapter_id?: string
          p_document_id: string
          p_limit?: number
          p_pages: number[]
        }
        Returns: {
          document_id: string
          document_max_page: number
          extraction_method: string
          mime_type: string
          page_number: number
          page_total_passages: number
          passage: string
          passage_number: number
          storage_version: string
          title: string
        }[]
      }
      get_assistant_document_provenance: {
        Args: { p_document_ids: string[] }
        Returns: {
          document_id: string
          source_sha256: string
          storage_version: string
        }[]
      }
      get_assistant_index_status: {
        Args: { p_document_id: string }
        Returns: 'ready' | 'not_found' | 'not_indexed' | 'indexing' | 'index_failed'
      }
      get_assistant_passage_neighbors: {
        Args: { p_anchors: Json; p_chapter_id?: string }
        Returns: {
          anchor_document_id: string
          anchor_page_number: number
          anchor_passage_number: number
          document_id: string
          extraction_method: string
          page_number: number
          passage: string
          passage_number: number
          relation: string
        }[]
      }
      get_calendar_dashboard: { Args: never; Returns: Json }
      get_curriculum_subjects: {
        Args: {
          p_difficulty?: string
          p_level?: string
          p_search?: string
          p_subject_ids: string[]
        }
        Returns: {
          beginner_count: number
          chapter_count: number
          hard_unmastered_count: number
          intermediate_count: number
          last_number: number
          mastered_count: number
          matching_count: number
          subject_id: string
        }[]
      }
      get_document_crop_source: {
        Args: { p_document_id: string; p_page: number; p_region: number | null }
        Returns: Json
      }
      get_document_index_source: {
        Args: { p_document_id: string }
        Returns: {
          mime_type: string
          storage_object_id: string
          storage_path: string
          storage_version: string
        }[]
      }
      get_document_index_source_lease: {
        Args: { p_attempt: number; p_job_id: number; p_lease_token: string }
        Returns: {
          document_id: string
          mime_type: string
          owner_id: string
          size_bytes: number
          storage_object_id: string
          storage_path: string
          storage_version: string
        }[]
      }
      get_document_page_evidence: {
        Args: { p_document_id: string; p_page: number }
        Returns: Json
      }
      get_document_pdf_source: {
        Args: { p_document_id: string }
        Returns: {
          storage_object_id: string
          storage_path: string
          storage_version: string
        }[]
      }
      get_documents_index_status: {
        Args: { p_document_ids: string[] }
        Returns: {
          attempt_count: number
          can_retry: boolean
          document_id: string
          enqueued_at: string
          failed_at: string
          retries_remaining: number
          status: string
        }[]
      }
      get_flashcard_deck_summary: { Args: { p_today: string }; Returns: Json }
      get_notification_counts: { Args: never; Returns: Json }
      get_pdf_index_health: { Args: never; Returns: Json }
      get_proactive_coach_preferences: { Args: never; Returns: Json }
      get_prune_telemetry_cursor: { Args: never; Returns: number }
      get_subject_progress: {
        Args: never
        Returns: {
          chapter_count: number
          mastered_count: number
          progress: number
          subject_id: string
        }[]
      }
      get_task_dashboard: { Args: never; Returns: Json }
      healthz_ping: { Args: never; Returns: boolean }
      is_ai_memory_source_revoked: { Args: { p_source_key: string }; Returns: boolean }
      list_ai_action_proposals: { Args: { p_limit?: number }; Returns: Json }
      list_calendar_events: {
        Args: { p_from: string; p_through: string }
        Returns: {
          allowed_material: string | null
          attended: boolean
          coefficient: number | null
          description: string | null
          ends_at: string
          format_guidelines: string[]
          id: string
          kind: string
          notes: string[]
          notes_version: number
          owner_id: string
          professor: string | null
          room: string | null
          starts_at: string
          subject_id: string
          time_zone: string
          title: string
        }[]
        SetofOptions: {
          from: "*"
          to: "calendar_events"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      list_curriculum_chapters: {
        Args: {
          p_difficulty?: string
          p_level?: string
          p_limit?: number
          p_offset?: number
          p_search?: string
          p_subject_id: string
        }
        Returns: {
          description: string | null
          difficulty: string | null
          estimated_hours: number | null
          id: string
          last_studied_at: string | null
          level: string
          number: number
          owner_id: string
          subject_id: string
          title: string
        }[]
        SetofOptions: {
          from: "*"
          to: "chapters"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      list_document_folder_paths: {
        Args: {
          p_cursor_id?: string
          p_cursor_path?: string
          p_limit?: number
          p_search?: string
        }
        Returns: {
          depth: number
          full_path: string
          id: string
          name: string
          parent_id: string
        }[]
      }
      list_flashcards_page: {
        Args: {
          p_cursor_created_at?: string
          p_cursor_id?: string
          p_general_only?: boolean
          p_hide_mastered?: boolean
          p_limit?: number
          p_mastery_filter?: string
          p_review_filter?: string
          p_search?: string
          p_subject_id?: string
          p_today: string
        }
        Returns: {
          back: string
          chapter_number: number | null
          correct_count: number
          created_at: string
          formula: string | null
          front: string
          id: string
          mastery: string
          next_review_date: string
          note: string
          owner_id: string
          review_count: number
          streak: number
          subject_id: string | null
          tags: string[]
          updated_at: string
        }[]
        SetofOptions: {
          from: "*"
          to: "flashcards"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      list_student_scoped_memory: { Args: never; Returns: Json }
      list_study_flashcards: {
        Args: {
          p_card_id?: string
          p_chapter_number?: number
          p_due_only?: boolean
          p_formulas_only?: boolean
          p_general_only?: boolean
          p_limit?: number
          p_subject_id?: string
          p_today: string
        }
        Returns: {
          back: string
          chapter_number: number | null
          correct_count: number
          created_at: string
          formula: string | null
          front: string
          id: string
          mastery: string
          next_review_date: string
          note: string
          owner_id: string
          review_count: number
          streak: number
          subject_id: string | null
          tags: string[]
          updated_at: string
        }[]
        SetofOptions: {
          from: "*"
          to: "flashcards"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      list_tasks: {
        Args: {
          p_after_due_date?: string
          p_after_id?: string
          p_completed?: boolean
          p_due_from?: string
          p_due_through?: string
          p_limit?: number
          p_subject_id?: string
        }
        Returns: Json
      }
      lookup_pdf_embedding_reuse_lease: {
        Args: {
          p_attempt: number
          p_embedding_config_key: string
          p_job_id: number
          p_lease_token: string
          p_max_response_bytes?: number
          p_passage_sha256s: string[]
        }
        Returns: {
          embedding_json: string
          passage_sha256: string
          source_artifact_generation: string
          source_document_id: string
        }[]
      }
      lookup_pdf_ocr_reuse_lease: {
        Args: {
          p_attempt: number
          p_job_id: number
          p_lease_token: string
          p_max_response_bytes?: number
          p_ocr_config_key: string
          p_ocr_input_sha256s: string[]
        }
        Returns: {
          is_empty: boolean
          ocr_input_sha256: string
          ocr_text: string
          source_artifact_generation: string
          source_document_id: string
        }[]
      }
      prune_expired_telemetry: {
        Args: { p_batch_size?: number; p_max_batches?: number }
        Returns: Json
      }
      prune_expired_telemetry_step: {
        Args: { p_batch_size?: number; p_table: string }
        Returns: Json
      }
      publish_pdf_evidence_job: {
        Args: {
          p_attempt: number
          p_embeddings: Json
          p_job_id: number
          p_pages: Json
          p_passages: Json
          p_source_sha256: string
        }
        Returns: number
      }
      publish_pdf_evidence_lease: {
        Args: {
          p_attempt: number
          p_embeddings: Json
          p_job_id: number
          p_lease_token: string
          p_pages: Json
          p_passages: Json
          p_source_sha256: string
        }
        Returns: number
      }
      publish_pdf_evidence_lease_v2: {
        Args: {
          p_attempt: number
          p_embedding_config_key?: string
          p_embeddings: Json
          p_job_id: number
          p_lease_token: string
          p_ocr_artifacts?: Json
          p_ocr_config_key?: string
          p_pages: Json
          p_passages: Json
          p_reused_sources?: Json
          p_source_sha256: string
        }
        Returns: Json
      }
      publish_pdf_index_job: {
        Args: {
          p_attempt: number
          p_embeddings?: Json
          p_job_id: number
          p_passages: Json
        }
        Returns: number
      }
      purge_orphaned_pdf_index_jobs: { Args: never; Returns: number }
      record_ai_canary_debug_trace: {
        Args: {
          p_active_profile?: string
          p_active_skill?: string
          p_attempts?: Json
          p_cached_input_tokens?: number
          p_conversation_id?: string
          p_correlation_id: string
          p_detected_language?: string
          p_endpoint_id?: string
          p_environment?: string
          p_failure_code?: string
          p_input_context?: Json
          p_input_tokens?: number
          p_model_revision?: string
          p_outcome?: string
          p_output_tokens?: number
          p_owner_id: string
          p_prompt_text?: string
          p_provider_name?: string
          p_raw_model_output?: string
          p_reasoning_output_tokens?: number
          p_response_payload?: Json
          p_route_event?: string
          p_route_intent?: string
          p_route_tier?: string
          p_schema_version?: string
          p_settled_micro_usd?: number
          p_stages?: Json
          p_system_prompt_meta?: Json
          p_total_ms?: number
        }
        Returns: string
      }
      record_ai_run_stage_metric: {
        Args: {
          p_failure_code?: string
          p_outcome: string
          p_owner_id: string
          p_profile_id: string
          p_stages?: Json
          p_tokens_per_sec: number
          p_total_micro_usd?: number
          p_total_ms: number
          p_ttft_ms: number
        }
        Returns: undefined
      }
      record_ai_run_stage_metric_v2: {
        Args: {
          p_billed_micro_usd?: number
          p_endpoint_id?: string
          p_escalated?: boolean
          p_escalation_reason?: string
          p_failure_code?: string
          p_intent_kind?: string
          p_is_retry?: boolean
          p_outcome: string
          p_owner_id: string
          p_profile_id: string
          p_route_tier?: string
          p_stages?: Json
          p_tokens_per_sec: number
          p_total_micro_usd?: number
          p_total_ms: number
          p_ttft_ms: number
          p_validated_answer?: boolean
        }
        Returns: undefined
      }
      record_ai_safety_event: {
        Args: { p_event_kind: string; p_route_template: string }
        Returns: undefined
      }
      record_assistant_turn_provenance: {
        Args: {
          p_content_sha256: string
          p_conversation_id: string
          p_grounding_kind: string
          p_input_manifest_sha256: string
          p_owner_id: string
          p_privacy_epoch?: number
          p_role: string
          p_source_documents?: Json
        }
        Returns: Json
      }
      record_flashcard_reviews: {
        Args: { p_results: Json; p_today: string }
        Returns: {
          back: string
          chapter_number: number | null
          correct_count: number
          created_at: string
          formula: string | null
          front: string
          id: string
          mastery: string
          next_review_date: string
          note: string
          owner_id: string
          review_count: number
          streak: number
          subject_id: string | null
          tags: string[]
          updated_at: string
        }[]
        SetofOptions: {
          from: "*"
          to: "flashcards"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      record_flashcard_session: {
        Args: { p_results: Json; p_session_id: string; p_today: string }
        Returns: {
          back: string
          chapter_number: number | null
          correct_count: number
          created_at: string
          formula: string | null
          front: string
          id: string
          mastery: string
          next_review_date: string
          note: string
          owner_id: string
          review_count: number
          streak: number
          subject_id: string | null
          tags: string[]
          updated_at: string
        }[]
        SetofOptions: {
          from: "*"
          to: "flashcards"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      record_pdf_index_metric: {
        Args: {
          p_attempt: number
          p_document_id: string
          p_error_code?: string
          p_job_id: number
          p_outcome: string
          p_passage_count?: number
          p_process_ms?: number
          p_queue_wait_ms?: number
          p_worker_id?: string
        }
        Returns: number
      }
      record_pdf_worker_heartbeat: {
        Args: {
          p_failed_delta?: number
          p_last_error_code?: string
          p_pid?: number
          p_processed_delta?: number
          p_semantic_enabled?: boolean
          p_status: string
          p_worker_id: string
        }
        Returns: Json
      }
      record_session_telemetry: {
        Args: {
          p_asn?: string
          p_auth_method?: string
          p_browser?: string
          p_device_type?: string
          p_fingerprint_hmac: string
          p_ip_address?: unknown
          p_location_label?: string
          p_os?: string
          p_session_id: string
          p_user_id: string
        }
        Returns: Json
      }
      refresh_notifications: { Args: never; Returns: number }
      renew_pdf_index_job: {
        Args: { p_attempt: number; p_job_id: number }
        Returns: boolean
      }
      renew_pdf_index_lease: {
        Args: {
          p_attempt: number
          p_extend_seconds?: number
          p_job_id: number
          p_lease_token: string
        }
        Returns: boolean
      }
      replace_document_pdf_passages: {
        Args: {
          p_document_id: string
          p_passages: Json
          p_storage_object_id: string
          p_storage_version: string
        }
        Returns: number
      }
      replace_document_pdf_passages_with_embeddings: {
        Args: {
          p_document_id: string
          p_embeddings: Json
          p_passages: Json
          p_storage_object_id: string
          p_storage_version: string
        }
        Returns: number
      }
      retry_document_index: { Args: { p_document_id: string }; Returns: Json }
      revoke_ai_preference_key: {
        Args: { p_pref_key: string; p_source_key?: string }
        Returns: Json
      }
      save_ai_tutor_preferences: {
        Args: {
          p_course_first: boolean
          p_depth: string
          p_language: string
          p_study_goal?: string
          p_study_notes?: string
        }
        Returns: Json
      }
      save_ai_tutor_profile_v2: {
        Args: {
          p_academic_level: string
          p_auto_learn?: boolean
          p_reset_level_auto?: boolean
          p_rigor_habits: string[]
          p_teaching_mode: string
        }
        Returns: Json
      }
      save_ai_tutor_profile_v3: {
        Args: {
          p_academic_level: string
          p_academic_level_override?: boolean
          p_auto_learn?: boolean
          p_depth?: string
          p_examples_frequency?: string
          p_language?: string
          p_reset_level_auto?: boolean
          p_rigor_habits: string[]
          p_teaching_mode: string
        }
        Returns: Json
      }
      save_ai_ui_preferences_v1: {
        Args: {
          p_depth?: string
          p_examples_frequency?: string
          p_language?: string
          p_teaching_mode?: string
        }
        Returns: Json
      }
      save_auto_detected_scoped_memory: {
        Args: {
          p_expected_epoch?: number
          p_pref_key: string
          p_source_key?: string
          p_subject_id?: string
          p_subject_label?: string
          p_summary: string
        }
        Returns: Json
      }
      save_session_notes: {
        Args: {
          p_event_id: string
          p_expected_version: number
          p_notes: string[]
        }
        Returns: Json
      }
      save_student_scoped_memory: {
        Args: {
          p_pref_key: string
          p_subject_id?: string
          p_subject_label?: string
          p_summary: string
        }
        Returns: Json
      }
      save_task: {
        Args: {
          p_description?: string
          p_due_date: string
          p_priority: string
          p_subject_id: string | null
          p_subtasks?: Json
          p_task_id?: string
          p_title: string
        }
        Returns: Json
      }
      search_assistant_document: {
        Args: { p_document_id: string; p_limit?: number; p_query: string }
        Returns: {
          document_id: string
          extraction_method: string
          mime_type: string
          page_number: number
          passage: string
          passage_number: number
          title: string
        }[]
      }
      search_assistant_document_hybrid: {
        Args: {
          p_document_id: string
          p_embedding: string
          p_limit?: number
          p_query: string
        }
        Returns: {
          document_id: string
          extraction_method: string
          mime_type: string
          page_number: number
          passage: string
          passage_number: number
          title: string
        }[]
      }
      search_assistant_library: {
        Args: {
          p_document_ids: string[]
          p_embedding?: string
          p_limit?: number
          p_query: string
        }
        Returns: {
          document_id: string
          extraction_method: string
          mime_type: string
          page_number: number
          passage: string
          passage_number: number
          title: string
        }[]
      }
      search_assistant_passages_corrective: {
        Args: {
          p_chapter_id?: string
          p_document_id?: string
          p_document_ids?: string[]
          p_folded_terms: string[]
          p_limit?: number
        }
        Returns: {
          dense_rank: number
          dense_score: number
          document_id: string
          extraction_method: string
          lexical_rank: number
          lexical_score: number
          mime_type: string
          page_number: number
          passage: string
          passage_number: number
          title: string
        }[]
      }
      search_assistant_passages_scored: {
        Args: {
          p_chapter_id?: string
          p_document_id?: string
          p_document_ids?: string[]
          p_embedding?: string
          p_limit?: number
          p_query: string
        }
        Returns: {
          dense_rank: number
          dense_score: number
          document_id: string
          extraction_method: string
          lexical_rank: number
          lexical_score: number
          mime_type: string
          page_number: number
          passage: string
          passage_number: number
          title: string
        }[]
      }
      search_attachable_library_documents: {
        Args: {
          p_cursor_created_at?: string
          p_cursor_id?: string
          p_cursor_preferred?: boolean
          p_event_id?: string
          p_limit?: number
          p_preferred_subject_id?: string
          p_search?: string
        }
        Returns: {
          created_at: string
          file_name: string
          id: string
          mime_type: string
          preferred_match: boolean
          size_bytes: number
          storage_path: string
          subject_id: string
          title: string
        }[]
      }
      search_chapter_document_passages: {
        Args: {
          p_chapter_id: string
          p_document_id?: string
          p_embedding?: string
          p_limit?: number
          p_query: string
        }
        Returns: {
          document_id: string
          extraction_method: string
          mime_type: string
          page_number: number
          passage: string
          passage_number: number
          title: string
        }[]
      }
      search_chapter_pdf_hybrid: {
        Args: {
          p_chapter_id: string
          p_document_id?: string
          p_embedding: string
          p_limit?: number
          p_query: string
        }
        Returns: {
          document_id: string
          page_number: number
          passage: string
          passage_number: number
          title: string
        }[]
      }
      search_chapter_pdf_passages: {
        Args: {
          p_chapter_id: string
          p_document_id?: string
          p_limit?: number
          p_query: string
        }
        Returns: {
          document_id: string
          page_number: number
          passage: string
          passage_number: number
          title: string
        }[]
      }
      session_assurance_valid: { Args: never; Returns: boolean }
      set_proactive_coach_enabled: {
        Args: { p_enabled: boolean }
        Returns: Json
      }
      set_student_memory_enabled: {
        Args: { p_enabled: boolean }
        Returns: Json
      }
      stage_pdf_index_batch: {
        Args: {
          p_attempt: number
          p_batch_index: number
          p_embeddings?: Json
          p_job_id: number
          p_passages: Json
        }
        Returns: number
      }
      stage_pdf_index_batch_lease: {
        Args: {
          p_attempt: number
          p_batch_index: number
          p_embeddings?: Json
          p_job_id: number
          p_lease_token: string
          p_passages: Json
        }
        Returns: number
      }
      submit_student_feedback: {
        Args: {
          p_detail?: string
          p_kind: string
          p_run_id?: string
          p_summary: string
        }
        Returns: Json
      }
      upsert_assistant_conversation_working_set: {
        Args: {
          p_active_chapter_id?: string
          p_conversation_id: string
          p_documents?: Json
          p_expected_version?: number
          p_scope_kind: string
        }
        Returns: Json
      }
      upsert_assistant_conversation_working_set_v2: {
        Args: {
          p_active_chapter_id?: string
          p_active_topic_ref?: string
          p_conversation_id: string
          p_documents?: Json
          p_expected_version?: number
          p_last_focus_domain?: string
          p_last_turn_id?: string
          p_pending_clarification_kind?: string
          p_preserve_scope?: boolean
          p_scope_kind?: string
        }
        Returns: Json
      }
      verify_assistant_conversation_history: {
        Args: {
          p_conversation_id: string
          p_target_grounding_mode: string
          p_turns: Json
        }
        Returns: Json
      }
      verify_assistant_input_manifest: {
        Args: {
          p_document_ids: string[]
          p_expected_privacy_epoch?: number
          p_expected_sha256s: string[]
          p_expected_versions: string[]
          p_require_memory_enabled?: boolean
        }
        Returns: Json
      }
      write_scoped_ai_preference: {
        Args: {
          p_event_key: string
          p_expected_epoch: number
          p_explicit_fresh?: boolean
          p_pref_key: string
          p_pref_value: string
          p_seq: number
          p_source_key: string
        }
        Returns: Json
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const

