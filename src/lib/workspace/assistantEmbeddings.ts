const model = 'intfloat/multilingual-e5-small';
const revision = '614241f622f53c4eeff9890bdc4f31cfecc418b3';
const dimension = 384;
const maxResponseBytes = 16_384;

export async function getAssistantEmbedding(question: string, requestSignal: AbortSignal): Promise<string | undefined> {
  const configured = process.env.GETSTUDY_EMBEDDINGS_URL;
  const token = process.env.GETSTUDY_EMBEDDINGS_TOKEN;
  if (!configured || !token) return undefined;

  try {
    const url = new URL(configured);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.username || url.password || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) return undefined;

    const response = await fetch(new URL('/embed', url), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question }),
      signal: AbortSignal.any([requestSignal, AbortSignal.timeout(500)]),
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok || !response.body) return undefined;
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let body = '';
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) {
        void reader.cancel().catch(() => {});
        return undefined;
      }
      body += decoder.decode(value, { stream: true });
    }
    const data = JSON.parse(body + decoder.decode());
    if (data?.model !== model || data.revision !== revision || !Array.isArray(data.embedding) ||
      data.embedding.length !== dimension) return undefined;
    const vector: unknown[] = data.embedding;
    let norm = 0;
    for (const value of vector) {
      if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1) return undefined;
      norm += value * value;
    }
    if (Math.abs(norm - 1) > 0.02) return undefined;
    return JSON.stringify(vector);
  } catch {
    // Keyword retrieval remains available when the private encoder is unavailable.
    return undefined;
  }
}
