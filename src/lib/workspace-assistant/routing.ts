import { validateEndpointApproval, type EndpointApprovalRecord } from '../ai/gateway-policy.ts';
import type { StagedFilePromptContext } from './types.ts';

export type WorkspaceRoutingTier = 'routine' | 'heavy_import';

export interface WorkspaceRoutingDecision {
  readonly tier: WorkspaceRoutingTier;
  readonly reason:
    | 'standard_turn'
    | 'multi_file_batch'
    | 'structured_schedule_file'
    | 'large_document_payload'
    | 'large_pasted_input';
}

const STRUCTURED_SCHEDULE_KINDS = new Set<string>(['json', 'xlsx', 'csv', 'icalendar']);
const STRUCTURED_FILE_HEAVY_CHARS = 1_200;
const AGGREGATE_STAGED_HEAVY_CHARS = 5_000;
const LARGE_PASTED_MESSAGE_CHARS = 1_500;

/**
 * Deterministic complexity router for Workspace Assistant turns:
 * - 'routine' (~90% of traffic): routes to fast, economical strict-JSON model (gpt-6-luna -> deepseek-v4.1-flash)
 *   for chat, schedule/task queries, single-turn mutations, code snippets, file exports, and small single-file tasks.
 * - 'heavy_import' (~10% of traffic): routes to high-headroom model (gpt-6.1-terra 2400 tok -> gpt-6.2-sol 2800 tok)
 *   for heavy semester timetables, multi-file uploads, or large pasted syllabi where 2000-token models risk truncation.
 */
export function selectWorkspaceRoutingTier(input: {
  readonly message: string;
  readonly stagedFiles: readonly Pick<StagedFilePromptContext, 'structuredKind' | 'extractedText'>[];
}): WorkspaceRoutingDecision {
  if (input.stagedFiles.length >= 2) {
    return { tier: 'heavy_import', reason: 'multi_file_batch' };
  }
  if (
    input.stagedFiles.some(
      (f) => STRUCTURED_SCHEDULE_KINDS.has(f.structuredKind) && f.extractedText.length >= STRUCTURED_FILE_HEAVY_CHARS,
    )
  ) {
    return { tier: 'heavy_import', reason: 'structured_schedule_file' };
  }
  const totalStagedChars = input.stagedFiles.reduce((sum, f) => sum + f.extractedText.length, 0);
  if (totalStagedChars >= AGGREGATE_STAGED_HEAVY_CHARS) {
    return { tier: 'heavy_import', reason: 'large_document_payload' };
  }
  if (input.message.trim().length >= LARGE_PASTED_MESSAGE_CHARS) {
    return { tier: 'heavy_import', reason: 'large_pasted_input' };
  }
  return { tier: 'routine', reason: 'standard_turn' };
}

export function pickWorkspaceAssistantEndpoints(
  routing: {
    readonly primaryEndpoint: EndpointApprovalRecord | null;
    readonly backupEndpoint: EndpointApprovalRecord | null;
    readonly escalationEndpoint?: EndpointApprovalRecord | null;
    readonly escalationBackupEndpoint?: EndpointApprovalRecord | null;
  },
  tier: WorkspaceRoutingTier,
  now: Date = new Date(),
): readonly EndpointApprovalRecord[] {
  const candidates: EndpointApprovalRecord[] = [];
  const seen = new Set<string>();
  const add = (ep: EndpointApprovalRecord | null | undefined) => {
    if (!ep || seen.has(ep.endpointId)) return;
    const check = validateEndpointApproval(ep, now);
    if (!check.ok || ep.modality !== 'text') return;
    seen.add(ep.endpointId);
    candidates.push(ep);
  };

  if (tier === 'heavy_import') {
    // High-headroom paid models first (gpt-6.1-terra 2400 -> gpt-6.2-sol 2800 Azure cross-provider backup)
    add(routing.escalationEndpoint);
    add(routing.escalationBackupEndpoint);
    add(routing.primaryEndpoint);
    add(routing.backupEndpoint);
  } else {
    // Fast, 9x-cheaper strict-JSON primary first (gpt-6-luna OpenAI -> deepseek-v4.1-flash Cloudflare cross-provider backup)
    add(routing.primaryEndpoint);
    add(routing.backupEndpoint);
    add(routing.escalationEndpoint);
    add(routing.escalationBackupEndpoint);
  }
  return candidates;
}
