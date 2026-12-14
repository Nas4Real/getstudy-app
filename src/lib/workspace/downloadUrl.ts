/**
 * Validates a Supabase Storage signed URL against the configured Supabase origin
 * and appends `?download=<fileName>` once cleanly via URLSearchParams to avoid
 * `@supabase/storage-js`'s `encodeURI` double-encoding of UTF-8 / special filenames.
 */
export function buildSafeSignedDownloadUrl(
  signedUrl: string,
  fileName: string,
  configuredSupabaseUrl: string | undefined,
): string | null {
  if (!configuredSupabaseUrl || !signedUrl || !fileName) return null;
  let expected: URL;
  let candidate: URL;
  try {
    expected = new URL(configuredSupabaseUrl);
    candidate = new URL(signedUrl);
  } catch {
    return null;
  }
  if (candidate.protocol !== 'https:' && candidate.protocol !== 'http:') return null;
  if (candidate.origin !== expected.origin) return null;
  if (!candidate.pathname.startsWith('/storage/v1/object/sign/')) return null;
  candidate.searchParams.set('download', fileName);
  return candidate.toString();
}
