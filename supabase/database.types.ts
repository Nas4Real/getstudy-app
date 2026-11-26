
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[]

export type Database = {

  "public": {
          Tables: {
            "calendar_events": {
                  Row: {
                    "allowed_material": string | null,"attended": boolean,"coefficient": number | null,"description": string | null,"ends_at": string,"format_guidelines": (string)[],"id": string,"kind": string,"owner_id": string,"professor": string | null,"room": string | null,"starts_at": string,"subject_id": string,"time_zone": string,"title": string
                  }
                  Insert: {
                    "allowed_material"?: string | null,"attended"?: boolean,"coefficient"?: number | null,"description"?: string | null,"ends_at": string,"format_guidelines"?: (string)[],"id"?: string,"kind": string,"owner_id"?: string,"professor"?: string | null,"room"?: string | null,"starts_at": string,"subject_id": string,"time_zone": string,"title": string
                  }
                  Update: {
                    "allowed_material"?: string | null,"attended"?: boolean,"coefficient"?: number | null,"description"?: string | null,"ends_at"?: string,"format_guidelines"?: (string)[],"id"?: string,"kind"?: string,"owner_id"?: string,"professor"?: string | null,"room"?: string | null,"starts_at"?: string,"subject_id"?: string,"time_zone"?: string,"title"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "calendar_events_subject_owner_fkey"
      columns: ["owner_id","subject_id"]
isOneToOne: false
      referencedRelation: "subjects"
      referencedColumns: ["owner_id","id"]
    }
                  ]
                },"chapters": {
                  Row: {
                    "description": string | null,"difficulty": string | null,"estimated_hours": number | null,"id": string,"last_studied_at": string | null,"level": string,"number": number,"owner_id": string,"subject_id": string,"title": string
                  }
                  Insert: {
                    "description"?: string | null,"difficulty"?: string | null,"estimated_hours"?: number | null,"id"?: string,"last_studied_at"?: string | null,"level"?: string,"number": number,"owner_id"?: string,"subject_id": string,"title": string
                  }
                  Update: {
                    "description"?: string | null,"difficulty"?: string | null,"estimated_hours"?: number | null,"id"?: string,"last_studied_at"?: string | null,"level"?: string,"number"?: number,"owner_id"?: string,"subject_id"?: string,"title"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "chapters_subject_owner_fkey"
      columns: ["owner_id","subject_id"]
isOneToOne: false
      referencedRelation: "subjects"
      referencedColumns: ["owner_id","id"]
    }
                  ]
                },"document_folders": {
                  Row: {
                    "id": string,"name": string,"owner_id": string,"parent_id": string | null
                  }
                  Insert: {
                    "id"?: string,"name": string,"owner_id"?: string,"parent_id"?: string | null
                  }
                  Update: {
                    "id"?: string,"name"?: string,"owner_id"?: string,"parent_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "document_folders_parent_fkey"
      columns: ["owner_id","parent_id"]
isOneToOne: false
      referencedRelation: "document_folders"
      referencedColumns: ["owner_id","id"]
    }
                  ]
                },"documents": {
                  Row: {
                    "category": string,"created_at": string,"file_name": string,"folder_id": string | null,"id": string,"owner_id": string,"storage_path": string | null,"subject_id": string | null,"title": string
                  }
                  Insert: {
                    "category": string,"created_at"?: string,"file_name": string,"folder_id"?: string | null,"id"?: string,"owner_id"?: string,"storage_path"?: never,"subject_id"?: string | null,"title": string
                  }
                  Update: {
                    "category"?: string,"created_at"?: string,"file_name"?: string,"folder_id"?: string | null,"id"?: string,"owner_id"?: string,"storage_path"?: never,"subject_id"?: string | null,"title"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "documents_folder_fkey"
      columns: ["owner_id","folder_id"]
isOneToOne: false
      referencedRelation: "document_folders"
      referencedColumns: ["owner_id","id"]
    },{
      foreignKeyName: "documents_subject_fkey"
      columns: ["owner_id","subject_id"]
isOneToOne: false
      referencedRelation: "subjects"
      referencedColumns: ["owner_id","id"]
    }
                  ]
                },"exam_chapters": {
                  Row: {
                    "chapter_id": string,"event_kind": string | null,"exam_id": string,"owner_id": string,"subject_id": string
                  }
                  Insert: {
                    "chapter_id": string,"event_kind"?: never,"exam_id": string,"owner_id"?: string,"subject_id": string
                  }
                  Update: {
                    "chapter_id"?: string,"event_kind"?: never,"exam_id"?: string,"owner_id"?: string,"subject_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "exam_chapters_chapter_fkey"
      columns: ["owner_id","subject_id","chapter_id"]
isOneToOne: false
      referencedRelation: "chapters"
      referencedColumns: ["owner_id","subject_id","id"]
    },{
      foreignKeyName: "exam_chapters_exam_fkey"
      columns: ["owner_id","subject_id","exam_id","event_kind"]
isOneToOne: false
      referencedRelation: "calendar_events"
      referencedColumns: ["owner_id","subject_id","id","kind"]
    }
                  ]
                },"notification_preferences": {
                  Row: {
                    "ai_digest": boolean,"assignment_24h": boolean,"assignment_2h": boolean,"class_15m": boolean,"drive_sync": boolean,"exam_48h": boolean,"exam_morning": boolean,"owner_id": string,"sound_effects": boolean
                  }
                  Insert: {
                    "ai_digest"?: boolean,"assignment_24h"?: boolean,"assignment_2h"?: boolean,"class_15m"?: boolean,"drive_sync"?: boolean,"exam_48h"?: boolean,"exam_morning"?: boolean,"owner_id"?: string,"sound_effects"?: boolean
                  }
                  Update: {
                    "ai_digest"?: boolean,"assignment_24h"?: boolean,"assignment_2h"?: boolean,"class_15m"?: boolean,"drive_sync"?: boolean,"exam_48h"?: boolean,"exam_morning"?: boolean,"owner_id"?: string,"sound_effects"?: boolean
                  }
                  Relationships: [

                  ]
                },"notifications": {
                  Row: {
                    "category": string,"created_at": string,"dismissed": boolean,"id": string,"is_read": boolean,"message": string,"owner_id": string,"reminder_kind": string,"source_id": string,"subject_id": string | null,"target_at": string,"title": string
                  }
                  Insert: {
                    "category": string,"created_at"?: string,"dismissed"?: boolean,"id"?: string,"is_read"?: boolean,"message": string,"owner_id": string,"reminder_kind": string,"source_id": string,"subject_id"?: string | null,"target_at": string,"title": string
                  }
                  Update: {
                    "category"?: string,"created_at"?: string,"dismissed"?: boolean,"id"?: string,"is_read"?: boolean,"message"?: string,"owner_id"?: string,"reminder_kind"?: string,"source_id"?: string,"subject_id"?: string | null,"target_at"?: string,"title"?: string
                  }
                  Relationships: [

                  ]
                },"profiles": {
                  Row: {
                    "id": string,"time_zone": string
                  }
                  Insert: {
                    "id"?: string,"time_zone"?: string
                  }
                  Update: {
                    "id"?: string,"time_zone"?: string
                  }
                  Relationships: [

                  ]
                },"subjects": {
                  Row: {
                    "code": string | null,"coefficient": number | null,"color": string,"id": string,"name": string,"owner_id": string,"professor": string | null
                  }
                  Insert: {
                    "code"?: string | null,"coefficient"?: number | null,"color": string,"id"?: string,"name": string,"owner_id"?: string,"professor"?: string | null
                  }
                  Update: {
                    "code"?: string | null,"coefficient"?: number | null,"color"?: string,"id"?: string,"name"?: string,"owner_id"?: string,"professor"?: string | null
                  }
                  Relationships: [

                  ]
                },"subtasks": {
                  Row: {
                    "completed": boolean,"id": string,"owner_id": string,"position": number,"task_id": string,"text": string
                  }
                  Insert: {
                    "completed"?: boolean,"id"?: string,"owner_id"?: string,"position": number,"task_id": string,"text": string
                  }
                  Update: {
                    "completed"?: boolean,"id"?: string,"owner_id"?: string,"position"?: number,"task_id"?: string,"text"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "subtasks_task_owner_fkey"
      columns: ["owner_id","task_id"]
isOneToOne: false
      referencedRelation: "tasks"
      referencedColumns: ["owner_id","id"]
    }
                  ]
                },"tasks": {
                  Row: {
                    "completed": boolean,"created_at": string,"description": string | null,"due_date": string,"id": string,"owner_id": string,"priority": string,"subject_id": string | null,"title": string,"updated_at": string
                  }
                  Insert: {
                    "completed"?: boolean,"created_at"?: string,"description"?: string | null,"due_date": string,"id"?: string,"owner_id"?: string,"priority": string,"subject_id"?: string | null,"title": string,"updated_at"?: string
                  }
                  Update: {
                    "completed"?: boolean,"created_at"?: string,"description"?: string | null,"due_date"?: string,"id"?: string,"owner_id"?: string,"priority"?: string,"subject_id"?: string | null,"title"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "tasks_subject_owner_fkey"
      columns: ["owner_id","subject_id"]
isOneToOne: false
      referencedRelation: "subjects"
      referencedColumns: ["owner_id","id"]
    }
                  ]
                }
          }
          Views: {
            "library_documents": {
                  Row: {
                    "category": string | null,"created_at": string | null,"file_name": string | null,"folder_id": string | null,"id": string | null,"mime_type": string | null,"owner_id": string | null,"size_bytes": number | null,"storage_path": string | null,"subject_color": string | null,"subject_id": string | null,"subject_name": string | null,"title": string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "documents_folder_fkey"
      columns: ["owner_id","folder_id"]
isOneToOne: false
      referencedRelation: "document_folders"
      referencedColumns: ["owner_id","id"]
    },{
      foreignKeyName: "documents_subject_fkey"
      columns: ["owner_id","subject_id"]
isOneToOne: false
      referencedRelation: "subjects"
      referencedColumns: ["owner_id","id"]
    }
                  ]
                }
            "pending_documents": {
              Row: {
                created_at: string | null;
                file_name: string | null;
                folder_id: string | null;
                id: string | null;
                title: string | null;
              };
              Relationships: [];
            };
          }
          Functions: {
            "get_calendar_dashboard":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"get_curriculum_subjects": {
  Args: { p_difficulty?: string; p_level?: string; p_search?: string; p_subject_ids: string[] };
  Returns: {
    beginner_count: number;
    chapter_count: number;
    hard_unmastered_count: number;
    intermediate_count: number;
    last_number: number;
    mastered_count: number;
    matching_count: number;
    subject_id: string;
  }[];
},
"get_subject_progress":
{ Args: Record<PropertyKey, never>; Returns: {
              "chapter_count": number,"mastered_count": number,"progress": number,"subject_id": string
            }[]
                           },
"get_task_dashboard":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"list_calendar_events":
{ Args: { "p_from": string,"p_through": string }; Returns: {
              "allowed_material": string | null,
"attended": boolean,
"coefficient": number | null,
"description": string | null,
"ends_at": string,
"format_guidelines": (string)[],
"id": string,
"kind": string,
"owner_id": string,
"professor": string | null,
"room": string | null,
"starts_at": string,
"subject_id": string,
"time_zone": string,
"title": string
            }[]
                          SetofOptions: {
        from: "*"
        to: "calendar_events"
        isOneToOne: false
        isSetofReturn: true
      } },
"list_curriculum_chapters": {
  Args: { p_subject_id: string; p_search?: string; p_level?: string; p_difficulty?: string; p_offset?: number; p_limit?: number };
  Returns: Database['public']['Tables']['chapters']['Row'][];
  SetofOptions: { from: "*"; to: "chapters"; isOneToOne: false; isSetofReturn: true };
},
"list_tasks":
{ Args: { "p_after_due_date"?: string,"p_after_id"?: string,"p_completed"?: boolean,"p_due_from"?: string,"p_due_through"?: string,"p_limit"?: number,"p_subject_id"?: string }; Returns: Json
                           },
"refresh_notifications":
{ Args: Record<PropertyKey, never>; Returns: number
                           },
"save_task":
{ Args: { "p_description"?: string,"p_due_date": string,"p_priority": string,"p_subject_id": string | null,"p_subtasks"?: Json,"p_task_id"?: string,"p_title": string }; Returns: Json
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

type DatabaseWithoutInternals = Omit<Database, '__InternalSupabase'>

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
  ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
      Row: infer R
    }
    ? R
    : never
  : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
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
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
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
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never
> = DefaultSchemaEnumNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
  ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
  : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never
> = PublicCompositeTypeNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
  ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
  : never

export const Constants = {
  "public": {
          Enums: {

          }
        }
} as const
