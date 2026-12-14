import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

// Guard the actual production import graph, including future indirect imports.
test('student entry points cannot reach unapproved legacy transports', () => {
  const cfg = ts.readConfigFile('tsconfig.json',ts.sys.readFile);
  const {options} = ts.parseJsonConfigFileContent(cfg.config,ts.sys,process.cwd());
  const visited = new Set();
  function scan(file) {
    if (visited.has(file) || file.includes('node_modules')) return;
    visited.add(file);
    assert.doesNotMatch(file,/(?:assistant(Generation|Model|Embeddings)|openrouter-gateway|studio-api|studio-http|\/studio\/.+)\.ts$/);
    const source = readFileSync(file,'utf8');
    const imports = ts.preProcessFile(source,true,true).importedFiles;
    for (const {fileName} of imports) {
      const target = ts.resolveModuleName(fileName,file,options,ts.sys).resolvedModule?.resolvedFileName;
      if (target && !target.endsWith('.d.ts')) scan(target);
    }
  }
  for (const file of ts.sys.readDirectory('src/app/api/assistant',['.ts'],[],['**/route.ts'])) scan(file);
  for (const file of ts.sys.readDirectory('src/pages/api/assistant',['.ts'],[],['**/*.ts'])) scan(file);
  assert.ok([...visited].some(file=>file.endsWith('ask/route.ts')));
  assert.ok([...visited].some(file=>file.endsWith('versions/[sourceVersion].ts')));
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
