import { createHmac, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@backend/database.types';
import type { AskResult, Citation } from './assistant';
import { assistantRuntime, generateAssistantAnswer, maxAssistantImageBytes, privateOrigin, readAssistantBytes } from './assistantModel';
import { chooseEvidence, chooseRegion, readBounds } from './assistantRouting';
import type { Bounds, VisualPlan } from './assistantRouting';

type Client = SupabaseClient<Database>;
type Evidence = Extract<AskResult, { status: 'evidence' }>;
type CurrentCitation = { citation: Citation; objectId: string; version: string | null };
type SourceVersion = { storageObjectId: string; storageVersion: string | null };
type CropSource = {
  storage_object_id: string;
  storage_version: string | null;
  source_sha256: string;
  bounds: Bounds;
};
type VisualCitation = SourceVersion & {
  kind: 'visual';
  documentId: string;
  title: string;
  page: number;
  region?: number;
};

const maxPassages = 6;
const uuid = /^[0-9a-f-]{36}$/i;

function locator(entry: { documentId: string; page: number; passageNumber: number }) {
  return `${entry.documentId}/${entry.page}/${entry.passageNumber}`;
}

async function currentCitations(client: Client, candidates: Citation[], signal?: AbortSignal): Promise<CurrentCitation[]> {
  const valid = candidates.filter((c) => uuid.test(c.documentId) && Number.isSafeInteger(c.page) &&
    Number.isSafeInteger(c.passageNumber) && c.page > 0 && c.passageNumber > 0);
  if (!valid.length) return [];
  const predicates = valid.map((c) =>
    `and(document_id.eq.${c.documentId},page_number.eq.${c.page},passage_number.eq.${c.passageNumber})`);
  const query = client.from('document_pdf_passages')
    .select('document_id,page_number,passage_number,passage,extraction_method,storage_object_id,storage_version')
    .or(predicates.join(','));
  const { data } = await (signal ? query.abortSignal(signal) : query).throwOnError();
  const rows = new Map(data.map((row) => [
    locator({ documentId: row.document_id, page: row.page_number, passageNumber: row.passage_number }), row,
  ]));
  return valid.flatMap((citation) => {
    const row = rows.get(locator(citation));
    return row?.passage === citation.excerpt && row.extraction_method === citation.extractionMethod
      ? [{ citation, objectId: row.storage_object_id, version: row.storage_version }]
      : [];
  });
}

function textFallback(current: CurrentCitation[]): AskResult {
  return current.length
    ? { status: 'evidence', citations: current.map(({ citation }) => citation) }
    : { status: 'no_evidence' };
}

async function cropSource(client: Client, citation: Citation, region: number | null, signal?: AbortSignal): Promise<CropSource | undefined> {
  const query = client.rpc('get_document_crop_source', {
    p_document_id: citation.documentId, p_page: citation.page, p_region: region,
  });
  const { data } = await (signal ? query.abortSignal(signal) : query).throwOnError();
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const { storage_object_id, storage_version, source_sha256 } = data;
  const bounds = readBounds(data.bounds);
  if (typeof storage_object_id !== 'string' || (typeof storage_version !== 'string' && storage_version !== null) ||
      typeof source_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(source_sha256) || !bounds) return undefined;
  return { storage_object_id, storage_version, source_sha256, bounds };
}

function sameBounds(a: Bounds, b: Bounds) {
  return a.every((coordinate, index) => coordinate === b[index]);
}

function sameSource(a: CropSource, b?: CropSource) {
  return !!b && a.storage_object_id === b.storage_object_id && a.storage_version === b.storage_version &&
    a.source_sha256 === b.source_sha256 && sameBounds(a.bounds, b.bounds);
}

function sameCitations(starting: CurrentCitation[], current: CurrentCitation[]) {
  return starting.every((entry) => current.some((other) => other.citation === entry.citation &&
    other.objectId === entry.objectId && other.version === entry.version));
}

async function loadVisual(
  client: Client, plan: VisualPlan<Citation>, original: CurrentCitation, userId: string, signal: AbortSignal,
) {
  const url = privateOrigin(process.env.GETSTUDY_CROP_URL);
  const secret = process.env.GETSTUDY_CROP_SECRET;
  if (!url || !secret || !/^[0-9a-f]{64}$/i.test(secret)) return undefined;
  const citation = plan.citation;
  let selection = null;
  if (!plan.wholePage) {
    const { data } = await client.rpc('get_document_page_evidence', {
      p_document_id: citation.documentId, p_page: citation.page,
    }).throwOnError();
    selection = chooseRegion(plan, data);
    if (selection === 'ambiguous') return undefined;
  }
  const region = selection?.ordinal ?? null;
  const source = await cropSource(client, citation, region);
  if (!source || source.storage_object_id !== original.objectId || source.storage_version !== original.version ||
      !sameBounds(selection?.bounds ?? [0, 0, 1, 1], source.bounds)) return undefined;

  const { data: { session } } = await client.auth.getSession();
  if (!session || session.user.id !== userId || signal.aborted) return undefined;
  const body = JSON.stringify({
    nonce: randomUUID(), expires: Math.floor(Date.now() / 1000) + 8, session: session.access_token,
    documentId: citation.documentId, page: citation.page, region, source,
  });
  if (Buffer.byteLength(body) > 8192) return undefined;
  const signature = createHmac('sha256', Buffer.from(secret, 'hex')).update('getstudy-crop-v1:').update(body).digest('hex');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3600)]);
  const response = await fetch(new URL('/v1/document-crop', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-GetStudy-Crop-Signature': signature },
    body, signal: deadline, cache: 'no-store', redirect: 'error',
  });
  if (!response.ok || response.headers.get('content-type') !== 'image/png') {
    void response.body?.cancel().catch(() => {});
    return undefined;
  }
  const image = await readAssistantBytes(response, maxAssistantImageBytes, deadline);
  if (!image || image.length < 33 || image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return undefined;
  if (!sameSource(source, await cropSource(client, citation, region))) return undefined;
  const result: VisualCitation = {
    kind: 'visual', documentId: citation.documentId, title: citation.title, page: citation.page,
    storageObjectId: source.storage_object_id, storageVersion: source.storage_version,
  };
  if (region !== null) result.region = region;
  return { image, citation: result, source, region };
}

export async function answerAssistantEvidence(
  client: Client, evidence: Evidence, question: string, userId: string, signal: AbortSignal,
): Promise<AskResult | { status: 'answer'; answer: string; citations: ((Citation & SourceVersion) | VisualCitation)[] } |
  { status: 'insufficient_evidence'; citations: Citation[] }> {
  const runtime = assistantRuntime();
  if (!runtime || signal.aborted) return evidence;
  const candidates = evidence.citations.slice(0, maxPassages);
  const starting = await currentCitations(client, candidates);
  if (!starting.length) return { status: 'no_evidence' };
  const plan = chooseEvidence(question, starting.map(({ citation }) => citation));
  if (plan.kind === 'unresolved') return textFallback(starting);
  const original = plan.kind === 'visual' ? starting.find(({ citation }) => citation === plan.citation) : undefined;

  let visual: Awaited<ReturnType<typeof loadVisual>>;
  let model: Awaited<ReturnType<typeof generateAssistantAnswer>>;
  try {
    if (plan.kind === 'visual' && original) {
      visual = await loadVisual(client, plan, original, userId, signal);
      if (visual) {
        const { source, region, image } = visual;
        model = await generateAssistantAnswer(runtime, question, { kind: 'visual', image }, signal,
          async (deadline) => sameSource(source, await cropSource(client, original.citation, region, deadline)));
      }
    } else {
      model = await generateAssistantAnswer(runtime, question, {
        kind: 'text', passages: starting.map(({ citation }) => citation.excerpt.slice(0, 720)),
      }, signal, async (deadline) => sameCitations(starting, await currentCitations(client, candidates, deadline)));
    }
  } catch {
    // A private dependency outage falls back to currently authorized passages.
  }

  const current = await currentCitations(client, candidates);
  if (!model || !sameCitations(starting, current)) return textFallback(current);
  if (visual && original) {
    try {
      if (!sameSource(visual.source, await cropSource(client, original.citation, visual.region))) {
        return textFallback(current.filter(({ citation }) => citation.documentId !== original.citation.documentId));
      }
    } catch {
      return textFallback(current);
    }
  }
  if (model.status === 'insufficient_evidence') {
    return { status: 'insufficient_evidence', citations: current.map(({ citation }) => citation) };
  }
  const citations = visual ? [visual.citation] : model.sources.map(({ id, quote }) => {
    const { citation, objectId, version } = starting[id - 1];
    return { ...citation, excerpt: quote ?? citation.excerpt, storageObjectId: objectId, storageVersion: version };
  });
  return { status: 'answer', answer: model.answer, citations };
}
