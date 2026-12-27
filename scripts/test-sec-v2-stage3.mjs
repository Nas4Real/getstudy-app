import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { escapeCsvCell } from '../src/lib/ai/studio.ts';
import {
  FORBIDDEN_MODEL_REVISION_RE as STUDIO_FORBIDDEN_RE,
  isTrimmedString,
  formatAuditExportCsv,
  formatAccountUsageExportCsv,
} from '../src/lib/ai/studio/shared.ts';
import { FORBIDDEN_MODEL_SLUG_RE as ROUTER_FORBIDDEN_RE } from '../src/lib/ai/router/shared.ts';
import { FORBIDDEN_MODEL_REVISION_RE as GATEWAY_FORBIDDEN_RE } from '../src/lib/ai/gateway/types.ts';

const ALL_HTTP_VERBS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];

test('Stage 3 (#17, #18, #37): every single /api/admin/**/route.ts exports all 7 HTTP verbs for ADM-01 zero-oracle parity', () => {
  const adminRoot = path.resolve(process.cwd(), 'src/app/api/admin');
  const routeFiles = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name === 'route.ts') routeFiles.push(full);
    }
  })(adminRoot);

  assert.ok(routeFiles.length >= 27, `expected >= 27 admin route files, got ${routeFiles.length}`);
  for (const file of routeFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);
    for (const verb of ALL_HTTP_VERBS) {
      assert.match(
        src,
        new RegExp(`export\\s+(?:async\\s+function|function|const)\\s+${verb}\\b`),
        `${rel} is missing ADM-01 zero-oracle export for HTTP ${verb}`,
      );
    }
  }
});

test('Stage 3 (#14, #15, Q16): next.config.ts disables Sentry routeManifestInjection and tunnelRoute', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'next.config.ts'), 'utf8');
  assert.match(src, /routeManifestInjection:\s*false/);
  assert.match(src, /tunnelRoute:\s*false/);
});

test('Stage 3 (#30): canonical FORBIDDEN_MODEL_REVISION_RE blocks :batch, :tee, and whitespace identically across studio, router, and gateway', () => {
  const forbiddenSlugs = [
    'openai/gpt-4.1-mini:batch',
    'openai/gpt-4.1-mini:tee',
    'openai/gpt-4.1-mini:free',
    'openai/gpt-4.1-mini:online',
    'openrouter/auto',
    'openrouter/free',
    'openai/gpt-4.1 mini',
    'openai/gpt-4.1\tmini',
  ];
  for (const slug of forbiddenSlugs) {
    assert.equal(STUDIO_FORBIDDEN_RE.test(slug), true, `studio must block ${JSON.stringify(slug)}`);
    assert.equal(ROUTER_FORBIDDEN_RE.test(slug), true, `router must block ${JSON.stringify(slug)}`);
    assert.equal(GATEWAY_FORBIDDEN_RE.test(slug), true, `gateway must block ${JSON.stringify(slug)}`);
  }
  const allowedSlug = 'openai/gpt-4.1-mini';
  assert.equal(STUDIO_FORBIDDEN_RE.test(allowedSlug), false);
  assert.equal(ROUTER_FORBIDDEN_RE.test(allowedSlug), false);
  assert.equal(GATEWAY_FORBIDDEN_RE.test(allowedSlug), false);
});

test('Stage 3 (#31, #32): escapeCsvCell and isTrimmedString neutralize control-char prefixes and semicolon-delimited formulas', () => {
  assert.equal(isTrimmedString('normal audit reason', 1, 500), true);
  assert.equal(isTrimmedString('\x01=1+1', 1, 500), false, 'non-printable control chars must be rejected by isTrimmedString');
  assert.equal(isTrimmedString('ok\x1fbad', 1, 500), false);
  assert.equal(isTrimmedString('line1\nline2', 1, 500), false);

  // Leading non-printable control bytes before formula prefix are stripped then neutralized
  assert.equal(escapeCsvCell('\x01=1+1'), `"'=1+1"`);
  assert.equal(escapeCsvCell('\x07+HYPERLINK("https://evil.example")'), `"'+HYPERLINK(""https://evil.example"")"`);

  // Semicolon-delimited formulas are both quoted and neutralized after ';' for European-locale Excel
  const semiCell = escapeCsvCell('ok;=1+1;done');
  assert.equal(semiCell, `"ok;'=1+1;done"`);
  const auditCsv = formatAuditExportCsv([
    {
      eventId: 'ev-1',
      createdAt: '2026-12-27T12:00:00Z',
      actorRole: 'config_editor',
      action: 'draft.update',
      targetType: 'config_revision',
      targetId: 'rev-1',
      environment: 'local',
      reason: 'ok;=HYPERLINK("https://evil.example","open");done',
    },
  ]);
  assert.ok(auditCsv.includes(`"ok;'=HYPERLINK(""https://evil.example"",""open"");done"`));

  const usageCsv = formatAccountUsageExportCsv('2026-12', '2026-12-27T12:00:00Z', [
    {
      accountId: '\x01=1+1;+2',
      aiPaused: false,
      hasOverride: false,
      effectiveCapMicroUsd: 1000,
      overrideCapMicroUsd: null,
      overrideExpiresAt: null,
      spentMicroUsd: 0,
      reservedMicroUsd: 0,
      uncertainMicroUsd: 0,
      committedExposureMicroUsd: 0,
      attemptCount: 0,
      runCount: 0,
      inputTokens: 0,
      outputTokens: 0,
    },
  ]);
  assert.ok(usageCsv.includes(`"'=1+1;'+2"`));
});

test('Stage 3 (#5, #19): admin/ai/overview enforces course_ai_admin_actor -> verifySameOriginIfPresent -> overview RBAC', () => {
  const overviewSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/app/api/admin/ai/overview/route.ts'),
    'utf8',
  );
  const actorIdx = overviewSrc.indexOf("rpc('course_ai_admin_actor')");
  const originIdx = overviewSrc.indexOf('verifySameOriginIfPresent(request)');
  const overviewIdx = overviewSrc.indexOf("rpc('course_ai_admin_overview'");
  assert.ok(actorIdx > 0 && originIdx > actorIdx && overviewIdx > originIdx, 'must check actor -> origin -> overview RPC in exact order');
  assert.ok(overviewSrc.includes("canRolePerform(actorRole, 'ai.usage.account.read')"), 'must filter owner-only audit rows for non-owners');
});
