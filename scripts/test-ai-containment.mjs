import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

// Guard the actual production import graph, including future indirect imports.
test('student entry points cannot reach unapproved legacy transports', () => {
  const cfg = ts.readConfigFile('tsconfig.json',ts.sys.readFile);
  const {options} = ts.parseJsonConfigFileContent(cfg.config,ts.sys,process.cwd());
  const visited = new Set();
  function scan(file, importer = null) {
    const norm = file.replaceAll('\\', '/');
    const normImporter = importer ? importer.replaceAll('\\', '/') : null;
    if (/(?:^|\/)openrouter-gateway\.ts$/.test(norm)) {
      assert.match(
        normImporter ?? '',
        /(?:^|\/)src\/lib\/ai\/(?:model-router|runtime-ledger)\.ts$/,
        'student routes may only reach openrouter-gateway.ts through the ledger-gated model-router.ts',
      );
      return;
    }
    if (visited.has(file) || file.includes('node_modules')) return;
    visited.add(file);
    assert.doesNotMatch(file,/(?:assistant(Generation|Model|Embeddings)|studio-api|studio-http|\/studio\/.+)\.ts$/);
    const source = readFileSync(file,'utf8');
    const imports = ts.preProcessFile(source,true,true).importedFiles;
    for (const {fileName} of imports) {
      const target = ts.resolveModuleName(fileName,file,options,ts.sys).resolvedModule?.resolvedFileName;
      if (target && !target.endsWith('.d.ts')) scan(target, file);
    }
  }
  for (const file of ts.sys.readDirectory('src/app/api/assistant',['.ts'],[],['**/route.ts'])) scan(file);
  for (const file of ts.sys.readDirectory('src/pages/api/assistant',['.ts'],[],['**/*.ts'])) scan(file);
  assert.ok([...visited].some(file=>file.endsWith('ask/route.ts')));
  assert.ok([...visited].some(file=>file.endsWith('versions/[sourceVersion].ts')));
});

test('browser components cannot import server-only AI runtime modules and live-tutor has no import cycle with assistant', () => {
  const cfg = ts.readConfigFile('tsconfig.json', ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(cfg.config, ts.sys, process.cwd());
  const FORBIDDEN_CLIENT_SERVER_AI_RE =
    /(?:^|\/)src\/lib\/ai\/(?:live-tutor|model-router|openrouter-gateway|runtime-ledger|tutor-output|http|evidence|events|scientific-tools|index-dedup-cache|study-workflows|beta-governance|retrieval-advanced|long-exercise-dag|learning-and-sandbox|studio-api|studio-http|studio\/.+)\.ts$/;

  const visited = new Set();
  function scanClient(file, chain = []) {
    const norm = file.replaceAll('\\', '/');
    if (norm.includes('/node_modules/')) return;
    assert.doesNotMatch(
      norm,
      FORBIDDEN_CLIENT_SERVER_AI_RE,
      `client component chain cannot import server-only AI module: ${[...chain, norm].join(' -> ')}`,
    );
    if (visited.has(norm)) return;
    visited.add(norm);
    const source = readFileSync(file, 'utf8');
    const imports = ts.preProcessFile(source, true, true).importedFiles;
    for (const { fileName } of imports) {
      assert.notEqual(
        fileName,
        'node:crypto',
        `client component graph must not reach node:crypto (${norm})`,
      );
      const target = ts.resolveModuleName(fileName, file, options, ts.sys).resolvedModule?.resolvedFileName;
      if (target && !target.endsWith('.d.ts')) scanClient(target, [...chain, norm]);
    }
  }

  const componentFiles = ts.sys.readDirectory('src/components', ['.ts', '.tsx'], [], []);
  assert.ok(componentFiles.length > 0);
  for (const file of componentFiles) scanClient(file);

  // Also assert no direct cycle between src/lib/workspace/assistant.ts and src/lib/ai/live-tutor.ts
  const assistantSource = readFileSync('src/lib/workspace/assistant.ts', 'utf8');
  const assistantImports = ts.preProcessFile(assistantSource, true, true).importedFiles.map((f) => f.fileName);
  assert.ok(
    !assistantImports.some((spec) => spec.includes('live-tutor')),
    'src/lib/workspace/assistant.ts must not import src/lib/ai/live-tutor.ts (circular dependency)',
  );
});

test('disposable test SQL is pinned to the local Docker daemon', () => {
  for (const file of ['scripts/test-course-ai.mjs','scripts/test-assistant-ask.mjs']) {
    const source = readFileSync(file,'utf8');
    assert.match(source, /execFileSync\('docker',\s*\['--host',\s*localEngine,\s*'exec',\s*'supabase_db_GetStudy'/);
    assert.doesNotMatch(source, /execFileSync\('docker',\s*\['exec'/);
  }
  const evaluation = readFileSync('scripts/test-course-ai.mjs','utf8');
  assert.match(evaluation, /DOCKER_CONTEXT:'', DOCKER_HOST:localEngine/);
});
