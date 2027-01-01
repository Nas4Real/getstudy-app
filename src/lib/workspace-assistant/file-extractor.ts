import { createHash } from 'node:crypto';
import { inflateRawSync, inflateSync } from 'node:zlib';

export const MAX_STAGED_FILE_BYTES = 15 * 1024 * 1024; // 15 MB
export const MAX_EXTRACTED_TEXT_CHARS = 24_000;
const MAX_ZIP_ENTRIES = 500;
const MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES = 2 * 1024 * 1024; // 2 MB per XML part
const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 8 * 1024 * 1024; // 8 MB total
const MAX_PDF_STREAMS = 400;
const MAX_PDF_STREAM_UNCOMPRESSED_BYTES = 2 * 1024 * 1024;
const MAX_PDF_TOTAL_UNCOMPRESSED_BYTES = 8 * 1024 * 1024; // 8 MB aggregate cap
const MAX_CSV_ROWS = 220;

export type StagedStructuredKind =
  | 'json'
  | 'csv'
  | 'icalendar'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'pdf'
  | 'text'
  | 'image';

export type StagedExtractionWarning =
  | 'scanned_or_empty_pdf'
  | 'image_no_ocr'
  | 'legacy_doc_binary'
  | 'truncated_content'
  | 'invalid_json_fallback_text'
  | 'partial_archive_read'
  | null;

export interface StagedFileExtractionResult {
  readonly fileName: string;
  readonly extension: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly structuredKind: StagedStructuredKind;
  readonly libraryCompatible: boolean;
  readonly extractedText: string;
  readonly truncated: boolean;
  readonly extractionWarning: StagedExtractionWarning;
  readonly summaryHint: string;
}

export class StagedFileExtractionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'StagedFileExtractionError';
    this.code = code;
  }
}

const SUPPORTED_EXTENSIONS = new Set<string>([
  'json',
  'csv',
  'tsv',
  'ics',
  'docx',
  'xlsx',
  'pptx',
  'pdf',
  'txt',
  'md',
  'markdown',
  'tex',
  'doc',
  'png',
  'jpg',
  'jpeg',
  'webp',
]);

const LIBRARY_UPLOAD_MIME_TYPES: Readonly<Record<string, readonly string[]>> = {
  pdf: ['application/pdf'],
  doc: ['application/msword'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  txt: ['text/plain'],
  tex: ['text/plain', 'application/x-tex', 'text/x-tex'],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
};

export function isDocumentsLibraryCompatibleExtension(ext: string, mimeType?: string): boolean {
  const normalizedExt = ext.toLowerCase();
  if (!Object.hasOwn(LIBRARY_UPLOAD_MIME_TYPES, normalizedExt)) return false;
  if (!mimeType) return true;
  const trimmedMime = mimeType.trim().toLowerCase();
  if (!trimmedMime || trimmedMime === 'application/octet-stream') return true;
  return LIBRARY_UPLOAD_MIME_TYPES[normalizedExt]!.includes(trimmedMime);
}

function validateFileName(fileName: string): { readonly cleanName: string; readonly ext: string } {
  const trimmed = fileName.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 240 ||
    /[\/\\\u0000-\u001f\u007f]/u.test(trimmed) ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..')
  ) {
    throw new StagedFileExtractionError('invalid_file_name', 'File name is invalid.');
  }
  const dotIdx = trimmed.lastIndexOf('.');
  const ext = dotIdx > 0 ? trimmed.slice(dotIdx + 1).toLowerCase() : '';
  if (!ext || !SUPPORTED_EXTENSIONS.has(ext)) {
    throw new StagedFileExtractionError(
      'unsupported_file_type',
      `Unsupported file format ".${ext || 'unknown'}". Supported: JSON, CSV, ICS, DOCX, XLSX, PPTX, PDF, TXT, MD, TEX, PNG, JPG.`,
    );
  }
  return { cleanName: trimmed, ext };
}

function sanitizeExtractedText(raw: string): string {
  return raw
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function capExtractedText(raw: string): { readonly text: string; readonly truncated: boolean } {
  const cleaned = sanitizeExtractedText(raw);
  if (cleaned.length <= MAX_EXTRACTED_TEXT_CHARS) {
    return { text: cleaned, truncated: false };
  }
  return {
    text: `${cleaned.slice(0, MAX_EXTRACTED_TEXT_CHARS)}\n\n[... truncated for prompt size ...]`,
    truncated: true,
  };
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#([0-9]+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}

// ============================================================================
// Pure-TS Zip Reader (zip-bomb capped, supports Stored=0 and Deflate=8)
// ============================================================================

interface ZipEntry {
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

function readZipDirectory(bytes: Uint8Array): ZipEntry[] {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 22) {
    throw new StagedFileExtractionError('corrupt_archive', 'Office archive is truncated or invalid.');
  }
  // Search backwards for End of Central Directory signature 0x06054b50 (max comment 65535 bytes)
  const searchStart = Math.max(0, buf.length - 22 - 65_535);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) {
    throw new StagedFileExtractionError('corrupt_archive', 'Could not locate ZIP central directory.');
  }

  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new StagedFileExtractionError('archive_limit_exceeded', 'Archive contains too many entries.');
  }
  if (cdOffset + cdSize > buf.length) {
    throw new StagedFileExtractionError('corrupt_archive', 'ZIP central directory bounds are invalid.');
  }

  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries && cursor + 46 <= cdOffset + cdSize; i += 1) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new StagedFileExtractionError('corrupt_archive', 'Invalid ZIP central directory header.');
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > buf.length) {
      throw new StagedFileExtractionError('corrupt_archive', 'ZIP entry name overflows buffer.');
    }
    const name = buf.subarray(nameStart, nameEnd).toString('utf8');
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor = nameEnd + extraLen + commentLen;
  }

  return entries;
}

function readZipEntryText(
  bytes: Uint8Array,
  entry: ZipEntry,
  budget: { totalRead: number },
): string {
  if (entry.uncompressedSize > MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES) {
    throw new StagedFileExtractionError('archive_limit_exceeded', 'Archive entry exceeds safe size limit.');
  }
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const off = entry.localHeaderOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) {
    throw new StagedFileExtractionError('corrupt_archive', 'Invalid ZIP local file header.');
  }
  const localNameLen = buf.readUInt16LE(off + 26);
  const localExtraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    throw new StagedFileExtractionError('corrupt_archive', 'ZIP entry data overflows archive.');
  }
  const slice = buf.subarray(dataStart, dataEnd);
  let out: Buffer;
  if (entry.method === 0) {
    out = slice;
  } else if (entry.method === 8) {
    try {
      out = inflateRawSync(slice, { maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        throw new StagedFileExtractionError('archive_limit_exceeded', 'Decompressed entry exceeds safe size limit.');
      }
      throw new StagedFileExtractionError('corrupt_archive', 'Failed to decompress archive entry.');
    }
  } else {
    throw new StagedFileExtractionError('unsupported_archive_compression', 'Unsupported ZIP compression method.');
  }
  if (out.length > MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES) {
    throw new StagedFileExtractionError('archive_limit_exceeded', 'Decompressed entry exceeds safe size limit.');
  }
  budget.totalRead += out.length;
  if (budget.totalRead > MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES) {
    throw new StagedFileExtractionError('archive_limit_exceeded', 'Total decompressed archive exceeds safe limit.');
  }
  return out.toString('utf8');
}

// ============================================================================
// Format-Specific Extractors
// ============================================================================

function extractJsonText(bytes: Uint8Array): { readonly text: string; readonly warning: StagedExtractionWarning; readonly hint: string } {
  const raw = Buffer.from(bytes).toString('utf8');
  try {
    const parsed = JSON.parse(raw) as unknown;
    const pretty = JSON.stringify(parsed, null, 2);
    const kindHint = Array.isArray(parsed)
      ? `JSON array (${parsed.length} items)`
      : parsed && typeof parsed === 'object'
        ? `JSON object (${Object.keys(parsed as Record<string, unknown>).slice(0, 8).join(', ')})`
        : 'JSON value';
    return { text: pretty, warning: null, hint: kindHint };
  } catch {
    return { text: raw, warning: 'invalid_json_fallback_text', hint: 'Malformed JSON (read as raw text)' };
  }
}

function parseCsvRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      field = '';
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
        if (rows.length >= MAX_CSV_ROWS) break;
      }
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0) && rows.length < MAX_CSV_ROWS) {
      rows.push(row);
    }
  }
  return rows;
}

function extractCsvText(bytes: Uint8Array, delimiter: string): { readonly text: string; readonly hint: string } {
  const raw = Buffer.from(bytes).toString('utf8');
  const rows = parseCsvRows(raw, delimiter);
  const formatted = rows.map((r) => r.join(' | ')).join('\n');
  return {
    text: formatted || raw,
    hint: `${rows.length} ${delimiter === '\t' ? 'TSV' : 'CSV'} rows`,
  };
}

function extractIcsText(bytes: Uint8Array): { readonly text: string; readonly hint: string } {
  const raw = Buffer.from(bytes).toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  // Unfold RFC 5545 folded lines (CRLF + single space or tab)
  const unfolded = raw.replace(/\n[ \t]/g, '');
  const lines = unfolded.split('\n');
  const events: string[] = [];
  let inEvent = false;
  let current: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === 'BEGIN:VEVENT') {
      inEvent = true;
      current = [];
      continue;
    }
    if (trimmed === 'END:VEVENT') {
      if (current.length > 0) {
        events.push(`EVENT ${events.length + 1}:\n${current.join('\n')}`);
      }
      inEvent = false;
      current = [];
      continue;
    }
    if (!inEvent) continue;
    const colon = trimmed.indexOf(':');
    if (colon === -1) continue;
    const keyPart = trimmed.slice(0, colon).toUpperCase();
    const baseKey = keyPart.split(';')[0] ?? keyPart;
    const value = trimmed.slice(colon + 1).replace(/\\n/g, ' ').replace(/\\,/g, ',').replace(/\\;/g, ';').trim();
    if (
      baseKey === 'SUMMARY' ||
      baseKey === 'DTSTART' ||
      baseKey === 'DTEND' ||
      baseKey === 'LOCATION' ||
      baseKey === 'DESCRIPTION' ||
      baseKey === 'RRULE' ||
      baseKey === 'CATEGORIES'
    ) {
      current.push(`  ${keyPart}: ${value}`);
    }
  }

  return {
    text: events.length > 0 ? events.join('\n\n') : unfolded,
    hint: `iCalendar (${events.length} events)`,
  };
}

function extractWordRuns(xmlFragment: string): string {
  const withBreaks = xmlFragment
    .replace(/<w:tab\b[^>]*\/>/g, ' ')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<w:cr\b[^>]*\/>/g, '\n');
  const parts: string[] = [];
  const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|\n/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(withBreaks)) !== null) {
    if (match[0] === '\n') {
      parts.push('\n');
    } else if (match[1] !== undefined) {
      parts.push(decodeXmlEntities(match[1]));
    }
  }
  return parts.join('').replace(/[ \t]+/g, ' ').trim();
}

function extractDocxText(bytes: Uint8Array): { readonly text: string; readonly hint: string } {
  const entries = readZipDirectory(bytes);
  const budget = { totalRead: 0 };
  const docEntry = entries.find((e) => e.name === 'word/document.xml');
  if (!docEntry) {
    throw new StagedFileExtractionError('corrupt_archive', 'DOCX file is missing word/document.xml.');
  }
  const xml = readZipEntryText(bytes, docEntry, budget);
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i.exec(xml);
  const bodyXml = bodyMatch ? bodyMatch[1]! : xml;

  // Walk top-level paragraphs and tables in document order
  const lines: string[] = [];
  const blockRe = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(bodyXml)) !== null) {
    const chunk = block[0];
    if (chunk.startsWith('<w:tbl')) {
      const rowRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g;
      let rowMatch: RegExpExecArray | null;
      while ((rowMatch = rowRe.exec(chunk)) !== null) {
        const cellRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g;
        const cells: string[] = [];
        let cellMatch: RegExpExecArray | null;
        while ((cellMatch = cellRe.exec(rowMatch[1]!)) !== null) {
          const cellText = extractWordRuns(cellMatch[1]!).replace(/\n+/g, ' ');
          cells.push(cellText);
        }
        if (cells.some((c) => c.length > 0)) {
          lines.push(cells.join(' | '));
        }
      }
    } else {
      const paraText = extractWordRuns(chunk);
      if (paraText.length > 0) lines.push(paraText);
    }
  }

  return {
    text: lines.join('\n'),
    hint: `Word document (${lines.length} blocks)`,
  };
}

function extractXlsxText(bytes: Uint8Array): { readonly text: string; readonly hint: string } {
  const entries = readZipDirectory(bytes);
  const budget = { totalRead: 0 };

  const sharedStrings: string[] = [];
  const ssEntry = entries.find((e) => e.name === 'xl/sharedStrings.xml');
  if (ssEntry) {
    const ssXml = readZipEntryText(bytes, ssEntry, budget);
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let siMatch: RegExpExecArray | null;
    while ((siMatch = siRe.exec(ssXml)) !== null) {
      const textParts: string[] = [];
      const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      let tMatch: RegExpExecArray | null;
      while ((tMatch = tRe.exec(siMatch[1]!)) !== null) {
        textParts.push(decodeXmlEntities(tMatch[1]!));
      }
      sharedStrings.push(textParts.join(''));
    }
  }

  const sheetEntries = entries
    .filter((e) => /^xl\/worksheets\/sheet(\d+)\.xml$/i.test(e.name))
    .sort((a, b) => {
      const na = Number(/^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(a.name)?.[1] ?? 0);
      const nb = Number(/^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(b.name)?.[1] ?? 0);
      return na - nb;
    });

  if (sheetEntries.length === 0) {
    throw new StagedFileExtractionError('corrupt_archive', 'XLSX file has no readable worksheets.');
  }

  const sections: string[] = [];
  let totalRows = 0;
  for (let sIdx = 0; sIdx < sheetEntries.length; sIdx += 1) {
    const sheetXml = readZipEntryText(bytes, sheetEntries[sIdx]!, budget);
    const rowsOut: string[] = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rowMatch: RegExpExecArray | null;
    while ((rowMatch = rowRe.exec(sheetXml)) !== null) {
      const cells: string[] = [];
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(rowMatch[1]!)) !== null) {
        const attrs = cellMatch[1] ?? '';
        const body = cellMatch[2];
        if (body === undefined) {
          cells.push('');
          continue;
        }
        const typeMatch = /\bt="([^"]+)"/.exec(attrs);
        const cellType = typeMatch?.[1] ?? '';
        if (cellType === 's') {
          const idxMatch = /<v>(\d+)<\/v>/.exec(body);
          const idx = idxMatch ? Number(idxMatch[1]) : -1;
          cells.push((idx >= 0 ? sharedStrings[idx] : '') ?? '');
        } else if (cellType === 'inlineStr') {
          const tParts: string[] = [];
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
          let tm: RegExpExecArray | null;
          while ((tm = tRe.exec(body)) !== null) tParts.push(decodeXmlEntities(tm[1]!));
          cells.push(tParts.join(''));
        } else {
          const vMatch = /<v>([\s\S]*?)<\/v>/.exec(body);
          cells.push(vMatch ? decodeXmlEntities(vMatch[1]!) : '');
        }
      }
      if (cells.some((c) => c.trim().length > 0)) {
        rowsOut.push(cells.map((c) => c.trim()).join(' | '));
        totalRows += 1;
        if (totalRows >= MAX_CSV_ROWS) break;
      }
    }
    if (rowsOut.length > 0) {
      sections.push(`--- Sheet ${sIdx + 1} ---\n${rowsOut.join('\n')}`);
    }
  }

  return {
    text: sections.join('\n\n'),
    hint: `Excel workbook (${sheetEntries.length} sheets, ${totalRows} rows)`,
  };
}

function extractPptxText(bytes: Uint8Array): { readonly text: string; readonly hint: string } {
  const entries = readZipDirectory(bytes);
  const budget = { totalRead: 0 };
  const slideEntries = entries
    .filter((e) => /^ppt\/slides\/slide(\d+)\.xml$/i.test(e.name))
    .sort((a, b) => {
      const na = Number(/^ppt\/slides\/slide(\d+)\.xml$/i.exec(a.name)?.[1] ?? 0);
      const nb = Number(/^ppt\/slides\/slide(\d+)\.xml$/i.exec(b.name)?.[1] ?? 0);
      return na - nb;
    });

  if (slideEntries.length === 0) {
    throw new StagedFileExtractionError('corrupt_archive', 'PPTX file has no readable slides.');
  }

  const slidesOut: string[] = [];
  for (let i = 0; i < slideEntries.length; i += 1) {
    const xml = readZipEntryText(bytes, slideEntries[i]!, budget);
    const paras: string[] = [];
    const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
    let pMatch: RegExpExecArray | null;
    while ((pMatch = pRe.exec(xml)) !== null) {
      const tParts: string[] = [];
      const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
      let tMatch: RegExpExecArray | null;
      while ((tMatch = tRe.exec(pMatch[1]!)) !== null) {
        tParts.push(decodeXmlEntities(tMatch[1]!));
      }
      const line = tParts.join('').trim();
      if (line.length > 0) paras.push(line);
    }
    if (paras.length > 0) {
      slidesOut.push(`--- Slide ${i + 1} ---\n${paras.join('\n')}`);
    }
  }

  return {
    text: slidesOut.join('\n\n'),
    hint: `PowerPoint deck (${slideEntries.length} slides)`,
  };
}

// ============================================================================
// Pure-TS PDF Text Extractor (FlateDecode + ToUnicode CMap + BT/ET Tj/TJ)
// ============================================================================

function decodePdfLiteralString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const esc = raw[i]!;
    if (esc === 'n') out += '\n';
    else if (esc === 'r') out += '\r';
    else if (esc === 't') out += '\t';
    else if (esc === 'b') out += '\b';
    else if (esc === 'f') out += '\f';
    else if (esc === '(' || esc === ')' || esc === '\\') out += esc;
    else if (esc === '\r' || esc === '\n') {
      if (esc === '\r' && raw[i + 1] === '\n') i += 1;
    } else if (esc >= '0' && esc <= '7') {
      let oct = esc;
      for (let k = 0; k < 2 && i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7'; k += 1) {
        i += 1;
        oct += raw[i]!;
      }
      const code = Number.parseInt(oct, 8) & 0xff;
      out += String.fromCharCode(code);
    } else {
      out += esc;
    }
  }
  return out;
}

function decodeHexToUtf16OrLatin(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length === 0) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  if (padded.length >= 4 && padded.slice(0, 4).toUpperCase() === 'FEFF') {
    let out = '';
    for (let i = 4; i + 4 <= padded.length; i += 4) {
      out += String.fromCharCode(Number.parseInt(padded.slice(i, i + 4), 16));
    }
    return out;
  }
  let out = '';
  for (let i = 0; i + 2 <= padded.length; i += 2) {
    out += String.fromCharCode(Number.parseInt(padded.slice(i, i + 2), 16));
  }
  return out;
}

function parseToUnicodeCMap(text: string, cmap: Map<string, string>): void {
  const bfcharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m: RegExpExecArray | null;
  while ((m = bfcharRe.exec(text)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let p: RegExpExecArray | null;
    while ((p = pairRe.exec(m[1]!)) !== null) {
      const src = p[1]!.toUpperCase();
      const dstHex = p[2]!;
      let dst = '';
      for (let i = 0; i + 4 <= dstHex.length; i += 4) {
        dst += String.fromCharCode(Number.parseInt(dstHex.slice(i, i + 4), 16));
      }
      if (dst) cmap.set(src, dst);
    }
  }

  const bfrangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfrangeRe.exec(text)) !== null) {
    const rangeRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let r: RegExpExecArray | null;
    while ((r = rangeRe.exec(m[1]!)) !== null) {
      const start = Number.parseInt(r[1]!, 16);
      const end = Number.parseInt(r[2]!, 16);
      const dstStart = Number.parseInt(r[3]!, 16);
      const width = r[1]!.length;
      const span = Math.min(end - start, 512);
      for (let offset = 0; offset <= span; offset += 1) {
        const key = (start + offset).toString(16).toUpperCase().padStart(width, '0');
        cmap.set(key, String.fromCharCode(dstStart + offset));
      }
    }
  }
}

function decodeHexWithCMap(hex: string, cmap: Map<string, string>): string {
  const clean = hex.replace(/\s+/g, '').toUpperCase();
  if (clean.length === 0) return '';
  if (cmap.size > 0) {
    // Try 4-hex-digit (2-byte CID) lookup first, then 2-hex-digit
    if (clean.length % 4 === 0) {
      let matched = 0;
      let out = '';
      for (let i = 0; i < clean.length; i += 4) {
        const chunk = clean.slice(i, i + 4);
        const mapped = cmap.get(chunk);
        if (mapped !== undefined) {
          out += mapped;
          matched += 1;
        } else {
          out += String.fromCharCode(Number.parseInt(chunk, 16));
        }
      }
      if (matched > 0) return out;
    }
    if (clean.length % 2 === 0) {
      let matched = 0;
      let out = '';
      for (let i = 0; i < clean.length; i += 2) {
        const chunk = clean.slice(i, i + 2);
        const mapped = cmap.get(chunk);
        if (mapped !== undefined) {
          out += mapped;
          matched += 1;
        } else {
          out += String.fromCharCode(Number.parseInt(chunk, 16));
        }
      }
      if (matched > 0) return out;
    }
  }
  return decodeHexToUtf16OrLatin(clean);
}

function extractTextOperatorsFromPdfStream(streamText: string, cmap: Map<string, string>): string {
  const chunks: string[] = [];
  const btRe = /\bBT\b([\s\S]*?)\bET\b/g;
  let btMatch: RegExpExecArray | null;
  while ((btMatch = btRe.exec(streamText)) !== null) {
    const block = btMatch[1]!;
    let line = '';
    let i = 0;
    while (i < block.length) {
      const ch = block[i]!;
      if (ch === '(') {
        let depth = 1;
        let j = i + 1;
        while (j < block.length && depth > 0) {
          if (block[j] === '\\') {
            j += 2;
            continue;
          }
          if (block[j] === '(') depth += 1;
          else if (block[j] === ')') depth -= 1;
          j += 1;
        }
        const literal = block.slice(i + 1, j - 1);
        line += decodePdfLiteralString(literal);
        i = j;
        continue;
      }
      if (ch === '<' && block[i + 1] !== '<') {
        const end = block.indexOf('>', i + 1);
        if (end !== -1) {
          const hex = block.slice(i + 1, end);
          if (/^[0-9a-fA-F\s]+$/.test(hex)) {
            line += decodeHexWithCMap(hex, cmap);
          }
          i = end + 1;
          continue;
        }
      }
      // Line-break operators (Td, TD, T*, Tm, ')
      if (
        (ch === 'T' && (block[i + 1] === 'd' || block[i + 1] === 'D' || block[i + 1] === '*' || block[i + 1] === 'm')) ||
        ch === "'"
      ) {
        if (line.length > 0 && !line.endsWith('\n') && !line.endsWith(' ')) {
          line += ' ';
        }
      }
      i += 1;
    }
    const cleaned = line.replace(/[ \t]{2,}/g, ' ').trim();
    if (cleaned.length > 0) chunks.push(cleaned);
  }
  return chunks.join('\n');
}

function extractPdfText(bytes: Uint8Array): {
  readonly text: string;
  readonly warning: StagedExtractionWarning;
  readonly hint: string;
} {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const latin = buf.toString('latin1');
  if (!latin.includes('%PDF-')) {
    throw new StagedFileExtractionError('corrupt_pdf', 'File does not start with a valid PDF header.');
  }

  const textParts: string[] = [];
  let collectedTextChars = 0;
  let totalInflatedBytes = 0;
  let textStreamCount = 0;
  const cmap = new Map<string, string>();
  let streamCount = 0;
  let searchPos = 0;

  while (streamCount < MAX_PDF_STREAMS && collectedTextChars <= MAX_EXTRACTED_TEXT_CHARS + 512) {
    const streamIdx = latin.indexOf('stream', searchPos);
    if (streamIdx === -1) break;
    const dictStart = Math.max(0, streamIdx - 512);
    const headerSnippet = latin.slice(dictStart, streamIdx);
    const isFlate = /\/FlateDecode\b/.test(headerSnippet);
    const isImage = /\/Subtype\s*\/Image\b/.test(headerSnippet);

    let dataStart = streamIdx + 6;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a || buf[dataStart] === 0x0d) dataStart += 1;

    const endIdx = latin.indexOf('endstream', dataStart);
    if (endIdx === -1) break;
    searchPos = endIdx + 9;
    streamCount += 1;

    if (isImage) continue;

    let dataEnd = endIdx;
    if (dataEnd > dataStart && buf[dataEnd - 1] === 0x0a) dataEnd -= 1;
    if (dataEnd > dataStart && buf[dataEnd - 1] === 0x0d) dataEnd -= 1;
    if (dataEnd <= dataStart) continue;

    const remainingBytes = MAX_PDF_TOTAL_UNCOMPRESSED_BYTES - totalInflatedBytes;
    if (remainingBytes <= 0) {
      throw new StagedFileExtractionError('archive_limit_exceeded', 'PDF decompressed content exceeds safe size limit.');
    }

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let streamStr: string | null = null;
    if (isFlate) {
      const streamCap = Math.min(MAX_PDF_STREAM_UNCOMPRESSED_BYTES, remainingBytes);
      try {
        const inflated = inflateSync(rawSlice, { maxOutputLength: streamCap });
        totalInflatedBytes += inflated.length;
        streamStr = inflated.toString('latin1');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new StagedFileExtractionError('archive_limit_exceeded', 'PDF decompressed content exceeds safe size limit.');
        }
        streamStr = null;
      }
    } else if (rawSlice.length <= Math.min(MAX_PDF_STREAM_UNCOMPRESSED_BYTES, remainingBytes)) {
      totalInflatedBytes += rawSlice.length;
      streamStr = rawSlice.toString('latin1');
    }

    if (streamStr) {
      if (streamStr.includes('beginbfchar') || streamStr.includes('beginbfrange')) {
        parseToUnicodeCMap(streamStr, cmap);
      } else if (streamStr.includes('BT') && streamStr.includes('ET')) {
        const extracted = extractTextOperatorsFromPdfStream(streamStr, cmap);
        if (extracted.length > 0) {
          textParts.push(extracted);
          collectedTextChars += extracted.length + 2;
          textStreamCount += 1;
        }
      }
    }
  }

  const combined = textParts.join('\n\n').replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\u024f\u0600-\u06ff]/g, ' ');
  const readableChars = combined.replace(/\s+/g, '').length;

  if (readableChars < 12) {
    return {
      text: '',
      warning: 'scanned_or_empty_pdf',
      hint: 'PDF with no extractable text layer (likely scanned image)',
    };
  }

  return {
    text: combined,
    warning: null,
    hint: `PDF (${textStreamCount} text streams)`,
  };
}

// ============================================================================
// Main Entrypoint
// ============================================================================

export function extractStagedFileContent(input: {
  readonly fileName: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}): StagedFileExtractionResult {
  const { cleanName, ext } = validateFileName(input.fileName);
  if (!input.bytes || input.bytes.byteLength === 0) {
    throw new StagedFileExtractionError('empty_file', 'The uploaded file is empty.');
  }
  if (input.bytes.byteLength > MAX_STAGED_FILE_BYTES) {
    throw new StagedFileExtractionError('file_too_large', 'File exceeds the 15 MB limit for chat inspection.');
  }

  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
  const mimeType = (input.mimeType || 'application/octet-stream').trim();
  const libraryCompatible = isDocumentsLibraryCompatibleExtension(ext, mimeType);

  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp') {
    return {
      fileName: cleanName,
      extension: ext,
      mimeType,
      sizeBytes: input.bytes.byteLength,
      sha256,
      structuredKind: 'image',
      libraryCompatible,
      extractedText: '',
      truncated: false,
      extractionWarning: 'image_no_ocr',
      summaryHint: `Image (${ext.toUpperCase()})`,
    };
  }

  if (ext === 'doc') {
    return {
      fileName: cleanName,
      extension: ext,
      mimeType,
      sizeBytes: input.bytes.byteLength,
      sha256,
      structuredKind: 'docx',
      libraryCompatible,
      extractedText: '',
      truncated: false,
      extractionWarning: 'legacy_doc_binary',
      summaryHint: 'Legacy Word (.doc) — convert to .docx or .pdf for full text inspection',
    };
  }

  let rawText = '';
  let structuredKind: StagedStructuredKind = 'text';
  let warning: StagedExtractionWarning = null;
  let hint = 'Text file';

  if (ext === 'json') {
    structuredKind = 'json';
    const res = extractJsonText(input.bytes);
    rawText = res.text;
    warning = res.warning;
    hint = res.hint;
  } else if (ext === 'csv' || ext === 'tsv') {
    structuredKind = 'csv';
    const res = extractCsvText(input.bytes, ext === 'tsv' ? '\t' : ',');
    rawText = res.text;
    hint = res.hint;
  } else if (ext === 'ics') {
    structuredKind = 'icalendar';
    const res = extractIcsText(input.bytes);
    rawText = res.text;
    hint = res.hint;
  } else if (ext === 'docx') {
    structuredKind = 'docx';
    const res = extractDocxText(input.bytes);
    rawText = res.text;
    hint = res.hint;
  } else if (ext === 'xlsx') {
    structuredKind = 'xlsx';
    const res = extractXlsxText(input.bytes);
    rawText = res.text;
    hint = res.hint;
  } else if (ext === 'pptx') {
    structuredKind = 'pptx';
    const res = extractPptxText(input.bytes);
    rawText = res.text;
    hint = res.hint;
  } else if (ext === 'pdf') {
    structuredKind = 'pdf';
    const res = extractPdfText(input.bytes);
    rawText = res.text;
    warning = res.warning;
    hint = res.hint;
  } else {
    structuredKind = 'text';
    rawText = Buffer.from(input.bytes).toString('utf8');
    hint = `Text (${ext.toUpperCase()})`;
  }

  const capped = capExtractedText(rawText);
  return {
    fileName: cleanName,
    extension: ext,
    mimeType,
    sizeBytes: input.bytes.byteLength,
    sha256,
    structuredKind,
    libraryCompatible,
    extractedText: capped.text,
    truncated: capped.truncated,
    extractionWarning: warning ?? (capped.truncated ? 'truncated_content' : null),
    summaryHint: hint,
  };
}
