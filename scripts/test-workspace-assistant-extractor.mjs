import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync, deflateSync } from 'node:zlib';
import {
  extractStagedFileContent,
  isDocumentsLibraryCompatibleExtension,
  StagedFileExtractionError,
} from '../src/lib/workspace-assistant/file-extractor.ts';

/** Minimal valid uncompressed/deflated ZIP builder for DOCX/XLSX/PPTX unit tests. */
function buildTestZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const compress = entry.compress !== false;
    const dataBuf = compress ? deflateRawSync(rawBuf) : rawBuf;
    const method = compress ? 8 : 0;

    // Local file header (30 bytes + filename + data)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, dataBuf);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildTestFlatePdf(textStream) {
  const compressed = deflateSync(Buffer.from(textStream, 'latin1'));
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length ' + compressed.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'),
    compressed,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
}

test('extracts JSON college timetable cleanly and marks as non-library structured data', () => {
  const timetable = {
    semester: 'S2',
    sessions: [
      { subject: 'Programmation C', day: 'Monday', start: '08:30', end: '10:00', room: 'Amphi A', professor: 'Dr. Ben Ali' },
      { subject: 'Analyse 2', day: 'Tuesday', start: '10:15', end: '11:45', room: 'Salle B12' },
    ],
  };
  const bytes = Buffer.from(JSON.stringify(timetable), 'utf8');
  const result = extractStagedFileContent({
    fileName: 'college_timetable.json',
    mimeType: 'application/json',
    bytes,
  });

  assert.equal(result.extension, 'json');
  assert.equal(result.structuredKind, 'json');
  assert.equal(result.libraryCompatible, false);
  assert.equal(result.sha256.length, 64);
  assert.match(result.extractedText, /Programmation C/);
  assert.match(result.extractedText, /Amphi A/);
  assert.match(result.extractedText, /Analyse 2/);
  assert.equal(result.extractionWarning, null);
});

test('extracts iCalendar (.ics) VEVENT entries with folded lines', () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'SUMMARY:Cours Traitement du',
    '  Signal',
    'DTSTART:20270105T083000Z',
    'DTEND:20270105T100000Z',
    'LOCATION:Amphi 2',
    'RRULE:FREQ=WEEKLY;COUNT=10',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const result = extractStagedFileContent({
    fileName: 'emploi_du_temps.ics',
    mimeType: 'text/calendar',
    bytes: Buffer.from(ics, 'utf8'),
  });

  assert.equal(result.structuredKind, 'icalendar');
  assert.match(result.extractedText, /Cours Traitement du Signal/);
  assert.match(result.extractedText, /20270105T083000Z/);
  assert.match(result.extractedText, /Amphi 2/);
  assert.match(result.extractedText, /FREQ=WEEKLY;COUNT=10/);
});

test('extracts CSV schedule preserving quoted commas and headers', () => {
  const csv = 'Subject,Day,Time,Room\n"Mathématiques, Analyse",Monday,09:00-10:30,B104\nPhysique,Wednesday,14:00-15:30,Lab 3\n';
  const result = extractStagedFileContent({
    fileName: 'schedule.csv',
    mimeType: 'text/csv',
    bytes: Buffer.from(csv, 'utf8'),
  });

  assert.equal(result.structuredKind, 'csv');
  assert.match(result.extractedText, /Mathématiques, Analyse/);
  assert.match(result.extractedText, /B104/);
  assert.match(result.extractedText, /Lab 3/);
});

test('extracts DOCX paragraphs and table rows (e.g. Word timetable or TD brief)', () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:r><w:t>Emploi du temps &amp; Examens</w:t></w:r></w:p>
        <w:tbl>
          <w:tr>
            <w:tc><w:p><w:r><w:t>Lundi</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>08:30-10:00</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>Electronique</w:t></w:r></w:p></w:tc>
          </w:tr>
        </w:tbl>
      </w:body>
    </w:document>`;
  const zip = buildTestZip([{ name: 'word/document.xml', content: docXml }]);
  const result = extractStagedFileContent({
    fileName: 'Emploi_du_temps.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    bytes: zip,
  });

  assert.equal(result.extension, 'docx');
  assert.equal(result.structuredKind, 'docx');
  assert.equal(result.libraryCompatible, true);
  assert.match(result.extractedText, /Emploi du temps & Examens/);
  assert.match(result.extractedText, /Lundi \| 08:30-10:00 \| Electronique/);
});

test('extracts XLSX sheets using sharedStrings and inline cell values', () => {
  const sharedStrings = `<?xml version="1.0" encoding="UTF-8"?>
    <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <si><t>Matière</t></si>
      <si><t>Date</t></si>
      <si><t>Algèbre</t></si>
      <si><t>2027-01-15</t></si>
    </sst>`;
  const sheet1 = `<?xml version="1.0" encoding="UTF-8"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c><c r="C2"><v>2.5</v></c></row>
      </sheetData>
    </worksheet>`;
  const zip = buildTestZip([
    { name: 'xl/sharedStrings.xml', content: sharedStrings },
    { name: 'xl/worksheets/sheet1.xml', content: sheet1 },
  ]);
  const result = extractStagedFileContent({
    fileName: 'exam_dates.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    bytes: zip,
  });

  assert.equal(result.structuredKind, 'xlsx');
  assert.match(result.extractedText, /Matière \| Date/);
  assert.match(result.extractedText, /Algèbre \| 2027-01-15 \| 2\.5/);
});

test('extracts PPTX slides in natural slide number order', () => {
  const slide2 = `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Second Slide Content</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  const slide10 = `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Tenth Slide Content</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  const zip = buildTestZip([
    { name: 'ppt/slides/slide10.xml', content: slide10 },
    { name: 'ppt/slides/slide2.xml', content: slide2 },
  ]);
  const result = extractStagedFileContent({
    fileName: 'Chapter3_Signals.pptx',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    bytes: zip,
  });

  assert.equal(result.structuredKind, 'pptx');
  assert.ok(result.extractedText.indexOf('Second Slide Content') < result.extractedText.indexOf('Tenth Slide Content'));
});

test('extracts FlateDecode PDF text cleanly and marks scanned PDFs honestly', () => {
  const pdf = buildTestFlatePdf('BT /F1 12 Tf (Chapitre 5: Les pointeurs en C) Tj [(TD a rendre le ) -20 (2027-01-12)] TJ ET');
  const result = extractStagedFileContent({
    fileName: 'Chapitre_5_Pointeurs.pdf',
    mimeType: 'application/pdf',
    bytes: pdf,
  });

  assert.equal(result.structuredKind, 'pdf');
  assert.equal(result.libraryCompatible, true);
  assert.match(result.extractedText, /Chapitre 5: Les pointeurs en C/);
  assert.match(result.extractedText, /2027-01-12/);
  assert.equal(result.extractionWarning, null);

  const emptyPdf = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\n%%EOF', 'latin1');
  const scanned = extractStagedFileContent({
    fileName: 'scan_exam.pdf',
    mimeType: 'application/pdf',
    bytes: emptyPdf,
  });
  assert.equal(scanned.extractionWarning, 'scanned_or_empty_pdf');
});

test('rejects invalid extensions, empty buffers, oversized files, and zip bombs', () => {
  assert.throws(
    () => extractStagedFileContent({ fileName: 'virus.exe', mimeType: 'application/octet-stream', bytes: Buffer.from('MZ') }),
    (err) => err instanceof StagedFileExtractionError && err.code === 'unsupported_file_type',
  );
  assert.throws(
    () => extractStagedFileContent({ fileName: 'empty.json', mimeType: 'application/json', bytes: Buffer.alloc(0) }),
    (err) => err instanceof StagedFileExtractionError && err.code === 'empty_file',
  );
  assert.throws(
    () => extractStagedFileContent({ fileName: '../escape.txt', mimeType: 'text/plain', bytes: Buffer.from('hi') }),
    (err) => err instanceof StagedFileExtractionError && err.code === 'invalid_file_name',
  );

  // Zip bomb guard: uncompressed > 2 MB inside a single XML entry
  const hugeXml = `<w:document>${'A'.repeat(2_500_000)}</w:document>`;
  const bombZip = buildTestZip([{ name: 'word/document.xml', content: hugeXml }]);
  assert.throws(
    () => extractStagedFileContent({ fileName: 'bomb.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: bombZip }),
    (err) => err instanceof StagedFileExtractionError && err.code === 'archive_limit_exceeded',
  );

  assert.equal(isDocumentsLibraryCompatibleExtension('pdf', 'application/pdf'), true);
  assert.equal(isDocumentsLibraryCompatibleExtension('docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), true);
  assert.equal(isDocumentsLibraryCompatibleExtension('docx', 'application/zip'), false);
  assert.equal(isDocumentsLibraryCompatibleExtension('json', 'application/json'), false);
  assert.equal(isDocumentsLibraryCompatibleExtension('ics', 'text/calendar'), false);
});

test('handles XLSX self-closing empty cells without corrupting following sharedString cell', () => {
  const sharedStrings = `<?xml version="1.0" encoding="UTF-8"?>
    <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <si><t>Lundi</t></si>
      <si><t>Traitement du Signal</t></si>
    </sst>`;
  const sheet1 = `<?xml version="1.0" encoding="UTF-8"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>
        <row r="1">
          <c r="A1" t="s"><v>0</v></c>
          <c r="B1" s="1"/>
          <c r="C1" t="s"><v>1</v></c>
        </row>
      </sheetData>
    </worksheet>`;
  const zip = buildTestZip([
    { name: 'xl/sharedStrings.xml', content: sharedStrings },
    { name: 'xl/worksheets/sheet1.xml', content: sheet1 },
  ]);
  const result = extractStagedFileContent({
    fileName: 'styled_timetable.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    bytes: zip,
  });
  assert.match(result.extractedText, /Lundi \|  \| Traitement du Signal/);
});

test('blocks multi-stream PDF aggregate decompression bomb and avoids UTF-8 mojibake for legacy .doc', () => {
  const bigStream = deflateSync(Buffer.from('A'.repeat(1_500_000), 'latin1'));
  const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
  // 7 streams * 1.5 MB = 10.5 MB > 8 MB aggregate cap
  for (let i = 1; i <= 7; i += 1) {
    parts.push(
      Buffer.from(`${i} 0 obj\n<< /Length ${bigStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      bigStream,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    );
  }
  parts.push(Buffer.from('%%EOF\n', 'latin1'));
  const bombPdf = Buffer.concat(parts);

  assert.throws(
    () => extractStagedFileContent({ fileName: 'bomb.pdf', mimeType: 'application/pdf', bytes: bombPdf }),
    (err) => err instanceof StagedFileExtractionError && err.code === 'archive_limit_exceeded',
  );

  const legacyDoc = extractStagedFileContent({
    fileName: 'old_syllabus.doc',
    mimeType: 'application/msword',
    bytes: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  });
  assert.equal(legacyDoc.extractedText, '');
  assert.equal(legacyDoc.extractionWarning, 'legacy_doc_binary');
  assert.equal(legacyDoc.libraryCompatible, true);
});
