const SESSION_NOTE_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export const MAX_SESSION_NOTES = 50;
export const MAX_SESSION_NOTE_LENGTH = 1000;
export const MAX_SESSION_NOTES_TOTAL_BYTES = 14500;

export function normalizeSessionNotes(notes: readonly string[]): string[] {
  const cleaned: string[] = [];
  let totalBytes = 0;
  for (const raw of notes) {
    const trimmed = raw.replace(SESSION_NOTE_CONTROL_RE, '').trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_SESSION_NOTE_LENGTH) {
      throw new Error('Each note must be 1,000 characters or fewer.');
    }
    totalBytes += new TextEncoder().encode(trimmed).byteLength + 4;
    cleaned.push(trimmed);
  }
  if (cleaned.length > MAX_SESSION_NOTES) {
    throw new Error('A session can have at most 50 notes.');
  }
  if (totalBytes > MAX_SESSION_NOTES_TOTAL_BYTES) {
    throw new Error('Total session notes exceed the 16 KB limit.');
  }
  return cleaned;
}
