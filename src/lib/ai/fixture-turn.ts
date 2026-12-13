import type { Json } from '@backend/database.types';
import type { RunRequest } from './request';
import { packEvidence, type CanonicalEvidenceSpan } from './packing.ts';
import { fuseFamilyRrf } from './retrieval.ts';
import { validateRouteEnvelope } from './gateway-policy.ts';
import { compileTutorPrompt } from './tutor-context.ts';
import { validateTutorDraft } from './tutor-output.ts';

// Called only with a fresh, authorized SQL result, never a client-supplied citation array.
// No model transport. Project verified excerpts and discard the compiled prompt.
export function projectFixtureTurn(input: RunRequest, result: Json, elapsedSeconds: number) {
  if (!result || typeof result !== 'object' || Array.isArray(result) ||
      result.state !== 'completed' || typeof result.runId !== 'string' || !Array.isArray(result.citations)) {
    throw new Error('invalid retrieval result');
  }
  const { runId, outcome, citations } = result;
  const base = { runId, remoteAttempts: 0, blocks: [] };
  const budget = validateRouteEnvelope('discovery', {
    elapsedSeconds, plansPerRound:[1], newSubquestions:0, remoteAttempts:0, reservedMicroUsd:0n,
  });
  if (!budget.ok) throw new Error('discovery budget exceeded');
  if (outcome !== 'excerpts') {
    if (citations.length || !['clarify','no_evidence','unsupported'].includes(String(outcome))) {
      throw new Error('invalid retrieval outcome');
    }
    return {...base, outcome};
  }
  if (!citations.length || citations.length > 12) throw new Error('invalid citation count');
  const spans = citations.map((citation, i) => {
    if (!citation || typeof citation !== 'object' || Array.isArray(citation)) throw new Error('invalid span');
    // packEvidence validates every provenance field, codepoint offset, hash and authorized scope.
    return {...citation, id: String(i)} as CanonicalEvidenceSpan;
  });
  const ranked = fuseFamilyRrf([{family:'lexical', variantId:'fr', candidates:spans}], {limit:6});
  const {packed} = packEvidence(ranked.map(hit => spans[Number(hit.id)]), {
    allowedScope:input, maxChars:6000, maxSpans:6,
  });
  if (!packed.length) return {...base, outcome:'insufficient_evidence'};
  const prompt = compileTutorPrompt({
    question:input.message, skillId:'course_explainer_v1',
    preferences:{language:'fr',depth:'standard',courseFirst:true}, evidence:packed, maxTotalChars:24000,
  });
  const checked = validateTutorDraft({
    outcome:'answer',
    blocks:packed.map(span => ({
      type:'text_block', provenance:'source', text:span.quote,
      citations:[{spanId:span.id, quote:span.quote}],
    })),
  }, {canonicalSpans:packed});
  if (checked.status !== 'completed') return {...base, outcome:'insufficient_evidence'};
  return {...base, outcome, blocks:checked.blocks, skillVersion:prompt.skill.version};
}
