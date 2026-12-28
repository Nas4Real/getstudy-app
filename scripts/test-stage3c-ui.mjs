import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepo(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function findFilesByName(dir, targetName, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) findFilesByName(full, targetName, out);
    else if (entry.name === targetName) out.push(path.relative(ROOT, full));
  }
  return out;
}

test('H14: toastStore enforces strictly one active host across root + nested dialogs and owns a single expiration timer', async () => {
  const { createToastStore } = await import('../src/components/common/toastStore.ts');

  let scheduled = [];
  let cancelled = [];
  let nextHandle = 1;

  const store = createToastStore({
    durationMs: 3200,
    schedule: (fn, ms) => {
      const handle = nextHandle++;
      scheduled.push({ handle, fn, ms });
      return handle;
    },
    cancel: (handle) => {
      cancelled.push(handle);
    },
  });

  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });

  // Initial server/empty snapshot
  assert.equal(store.getServerSnapshot().toast, null);
  assert.equal(store.getServerSnapshot().activeHostId, null);
  assert.equal(store.getSnapshot().activeHostId, null);

  // Register root host
  const unregisterRoot = store.registerHost('root-workspace', 'root');
  assert.equal(store.getSnapshot().activeHostId, 'root-workspace');

  // Show toast -> single store-owned timer scheduled
  const id1 = store.show('Task saved.', 'success');
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 3200);
  assert.equal(store.getSnapshot().toast?.id, id1);
  assert.equal(store.getSnapshot().toast?.message, 'Task saved.');
  assert.equal(store.getSnapshot().activeHostId, 'root-workspace');

  // Open modal dialog -> activeHostId switches strictly to dialog, NO new timer
  const unregisterDialog1 = store.registerHost('dialog-1', 'dialog');
  assert.equal(store.getSnapshot().activeHostId, 'dialog-1');
  assert.equal(store.getSnapshot().toast?.message, 'Task saved.');
  assert.equal(scheduled.length, 1);

  // Open nested modal dialog -> activeHostId switches strictly to topmost dialog
  const unregisterDialog2 = store.registerHost('dialog-2', 'dialog');
  assert.equal(store.getSnapshot().activeHostId, 'dialog-2');
  assert.equal(scheduled.length, 1);

  // Replace toast while nested dialog is open -> previous timer cancelled, single new timer scheduled
  const id2 = store.show('Could not save.', 'error');
  assert.deepEqual(cancelled, [1]);
  assert.equal(scheduled.length, 2);
  assert.equal(store.getSnapshot().toast?.id, id2);
  assert.equal(store.getSnapshot().toast?.tone, 'error');
  assert.equal(store.getSnapshot().activeHostId, 'dialog-2');

  // Closing nested dialog falls back cleanly to dialog-1 without duplicating timers
  unregisterDialog2();
  assert.equal(store.getSnapshot().activeHostId, 'dialog-1');
  assert.equal(store.getSnapshot().toast?.id, id2);
  assert.equal(scheduled.length, 2);

  // Closing dialog-1 falls back cleanly to root host
  unregisterDialog1();
  assert.equal(store.getSnapshot().activeHostId, 'root-workspace');
  assert.equal(store.getSnapshot().toast?.id, id2);

  // Stale first timer firing does nothing; active second timer clears toast
  scheduled[0].fn();
  assert.equal(store.getSnapshot().toast?.id, id2);
  scheduled[1].fn();
  assert.equal(store.getSnapshot().toast, null);
  assert.equal(store.getSnapshot().activeHostId, 'root-workspace');

  // Snapshot stability when nothing changes
  const snapBefore = store.getSnapshot();
  const notifBefore = notifications;
  store.dismiss();
  assert.equal(store.getSnapshot(), snapBefore);
  assert.equal(notifications, notifBefore);

  unregisterRoot();
  assert.equal(store.getSnapshot().activeHostId, null);
  unsub();
});

test('Perimeter Trace toastStore: pause/resume, single-flight undo, restored morph, error fallback, and session-clear isolation', async () => {
  const { createToastStore, UNDO_TOAST_DURATION_MS, RESTORED_TOAST_DURATION_MS } = await import(
    '../src/components/common/toastStore.ts'
  );

  let currentTime = 10_000;
  let scheduled = [];
  let cancelled = [];
  let nextHandle = 1;

  const store = createToastStore({
    now: () => currentTime,
    schedule: (fn, ms) => {
      const handle = nextHandle++;
      scheduled.push({ handle, fn, ms });
      return handle;
    },
    cancel: (handle) => {
      cancelled.push(handle);
    },
  });

  // 1. Undo toast defaults to 6000ms and preserves kind + subtitle
  let resolveUndo;
  let undoCalls = 0;
  const id1 = store.show('Task deleted', {
    kind: 'delete',
    subtitle: 'Linear Algebra Review',
    undo: {
      restoredMessage: 'Task restored',
      onUndo: () => {
        undoCalls += 1;
        return new Promise((resolve) => {
          resolveUndo = resolve;
        });
      },
    },
  });

  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, UNDO_TOAST_DURATION_MS);
  assert.equal(store.getSnapshot().toast?.kind, 'delete');
  assert.equal(store.getSnapshot().toast?.subtitle, 'Linear Algebra Review');
  assert.equal(store.getSnapshot().toast?.phase, 'active');

  // 2. Pause after 1800ms clears timer and stores remaining 4200ms; resume re-arms for 4200ms
  currentTime += 1800;
  store.pause(id1);
  assert.deepEqual(cancelled, [1]);
  assert.equal(store.getSnapshot().toast?.paused, true);
  assert.equal(store.getSnapshot().toast?.remainingMs, 4200);

  currentTime += 5000; // wall-clock time spent paused does not consume remainingMs
  store.resume(id1);
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].ms, 4200);
  assert.equal(store.getSnapshot().toast?.paused, false);

  // 3. Single-flight triggerUndo prevents double execution on double-click
  const p1 = store.triggerUndo(id1);
  const p2 = store.triggerUndo(id1);
  assert.equal(undoCalls, 1);
  assert.equal(store.getSnapshot().toast?.phase, 'undoing');
  assert.equal(await p2, false);

  // Resolve undo -> transitions to restored state with emerald confirmation timer
  resolveUndo();
  assert.equal(await p1, true);
  assert.equal(store.getSnapshot().toast?.phase, 'restored');
  assert.equal(store.getSnapshot().toast?.message, 'Task restored');
  assert.equal(store.getSnapshot().toast?.subtitle, 'Linear Algebra Review');
  assert.equal(store.getSnapshot().toast?.undo, undefined);
  assert.equal(scheduled.at(-1)?.ms, RESTORED_TOAST_DURATION_MS);

  // Restored timer clears toast
  scheduled.at(-1).fn();
  assert.equal(store.getSnapshot().toast, null);

  // 4. Undo failure surfaces an error toast without losing subtitle
  const id2 = store.show('Chapter deleted', {
    kind: 'delete',
    subtitle: 'Eigenvalues',
    undo: {
      onUndo: async () => {
        throw new Error('Could not restore chapter.');
      },
    },
  });
  const ok = await store.triggerUndo(id2);
  assert.equal(ok, false);
  assert.equal(store.getSnapshot().toast?.tone, 'error');
  assert.equal(store.getSnapshot().toast?.kind, 'error');
  assert.equal(store.getSnapshot().toast?.message, 'Could not restore chapter.');
  assert.equal(store.getSnapshot().toast?.subtitle, 'Eigenvalues');

  // 5. Replacing a toast mid-undo prevents stale undo from overwriting the newer toast
  let resolveStale;
  const id3 = store.show('Session deleted', {
    kind: 'delete',
    undo: {
      restoredMessage: 'Session restored',
      onUndo: () => new Promise((resolve) => { resolveStale = resolve; }),
    },
  });
  const stalePromise = store.triggerUndo(id3);
  const id4 = store.show('Subject created', { kind: 'create', subtitle: 'Physics' });
  resolveStale();
  assert.equal(await stalePromise, false);
  assert.equal(store.getSnapshot().toast?.id, id4);
  assert.equal(store.getSnapshot().toast?.message, 'Subject created');

  // 6. WorkspaceApp clears active toast/undo closures on signOut and auth change
  const workspaceApp = readRepo('src/components/workspace/WorkspaceApp.tsx');
  assert.match(workspaceApp, /dismissToast\(\)/);
});

test('Slice 3C.1: Sentry bundle tree-shaking, named capture, unused deps and dead admin shell removed', () => {
  const nextConfig = readRepo('next.config.ts');
  for (const flag of [
    'excludeDebugStatements: true',
    'excludeTracing: true',
    'excludeReplayIframe: true',
    'excludeReplayShadowDom: true',
    'excludeReplayWorker: true',
  ]) {
    assert.match(nextConfig, new RegExp(flag), `next.config.ts missing ${flag}`);
  }

  const instrClient = readRepo('src/instrumentation-client.ts');
  assert.match(instrClient, /import\('\.\/lib\/sentry-client-init'\)/);
  assert.doesNotMatch(instrClient, /import\('@sentry\/nextjs'\)/);

  const clientInit = readRepo('src/lib/sentry-client-init.ts');
  assert.match(clientInit, /import\s+\{\s*init\s*\}\s+from\s+'@sentry\/nextjs'/);

  const globalError = readRepo('src/app/global-error.tsx');
  assert.doesNotMatch(globalError, /import\s+\*\s+as\s+Sentry/);
  assert.match(globalError, /captureException\(error\)/);

  const pkg = JSON.parse(readRepo('package.json'));
  assert.equal(pkg.dependencies['@iconify-json/lucide'], undefined);
  assert.equal(pkg.dependencies['iconify-icon'], undefined);
  assert.equal(fs.existsSync(path.join(ROOT, 'src/components/admin/AdminDashboardShell.tsx')), false);

  const tailwindConfig = readRepo('tailwind.config.js');
  assert.doesNotMatch(tailwindConfig, /\.\/index\.html/);
});

test('Slice 3C.2: /login removes framer-motion, preserves role=dialog aria-modal=true, and preloads Supabase on interaction', () => {
  const modal = readRepo('src/components/landing/alula/AlulaAuthModal.tsx');
  assert.doesNotMatch(modal, /framer-motion/);
  assert.doesNotMatch(modal, /^import\s+\{\s*browserSupabase\s*\}\s+from\s+'@\/lib\/supabase\/client'/m);
  assert.match(modal, /import\('@\/lib\/supabase\/client'\)\.catch\(/);
  assert.match(modal, /supabaseClientPromise\s*=\s*null/);
  assert.match(modal, /preloadBrowserSupabase\(\)\.catch\(\(\) => \{\}\)/);
  assert.match(modal, /onFocusCapture=\{warmAuthClient\}/);
  assert.match(modal, /onKeyDownCapture=\{warmAuthClient\}/);
  assert.match(modal, /role=\{inline \? 'dialog' : undefined\}/);
  assert.match(modal, /aria-modal=\{inline \? 'true' : undefined\}/);
  // Autofocus effect must be decoupled from unstable close/loading state
  assert.match(modal, /target\?\.focus\(\);\s*\}, \[isOpen, inline, mode\]\)/);

  const loginClient = readRepo('src/app/login/LoginClient.tsx');
  assert.doesNotMatch(loginClient, /ssr:\s*false/);
  assert.match(loginClient, /\binline\b/);
  assert.match(loginClient, /initialAuthParam/);
  assert.match(loginClient, /useCallback/);
});

test('Slice 3C.3: Single ToastHost, portaled fixed ObsidianSelect, and isolated memoized AiChatComposer', () => {
  const workspaceApp = readRepo('src/components/workspace/WorkspaceApp.tsx');
  assert.doesNotMatch(workspaceApp, /ToastContext\.Provider/);
  assert.match(workspaceApp, /<ToastHost\s+layer="root"\s*\/>/);

  const dialog = readRepo('src/components/common/Dialog.tsx');
  assert.doesNotMatch(dialog, /useContext\(ToastContext\)/);
  assert.match(dialog, /<ToastHost\s+layer="dialog"\s*\/>/);

  const select = readRepo('src/components/common/ObsidianSelect.tsx');
  assert.match(select, /createPortal\(/);
  assert.match(select, /closest\('dialog'\)\s*\?\?\s*document\.body/);
  assert.match(select, /position:\s*'fixed'/);
  assert.match(select, /menuRef\.current\?\.contains\(target\)/);
  assert.match(select, /computeFloatingMenuGeometry/);
  assert.match(select, /normalizePortaledMenuClassName/);

  const drawer = readRepo('src/components/ai/TutorMemoryDrawer.tsx');
  assert.match(drawer, /ModalShell/);
  assert.doesNotMatch(drawer, /menuClassName="w-full"/);

  const composer = readRepo('src/components/ai/AiChatComposer.tsx');
  assert.match(composer, /export const AiChatComposer = memo\(/);
  assert.match(composer, /const \[inputText, setInputText\] = useState\(''\)/);

  const aiView = readRepo('src/components/ai/AiAssistantView.tsx');
  assert.doesNotMatch(aiView, /const \[inputText, setInputText\]/);
  assert.match(aiView, /<AiChatComposer/);
});

test('Slice 3C.3: portaled ObsidianSelect geometry clamps maxWidth to viewport edge and strips fixed w-full', async () => {
  const { computeFloatingMenuGeometry, normalizePortaledMenuClassName } = await import(
    '../src/components/common/obsidianSelectGeometry.ts'
  );

  // Stripping w-full from portaled fixed menuClassName
  const norm = normalizePortaledMenuClassName('w-full bg-black');
  assert.equal(norm.wantsTriggerWidth, true);
  assert.equal(norm.className, 'bg-black');
  assert.equal(normalizePortaledMenuClassName('min-w-[190px]').wantsTriggerWidth, false);

  // Desktop right-anchored TutorMemoryDrawer (500px drawer on 1440px viewport, trigger at left=972, width=432)
  const desktopDrawer = computeFloatingMenuGeometry({
    rect: { top: 320, bottom: 368, left: 972, right: 1404, width: 432 },
    viewportWidth: 1440,
    viewportHeight: 900,
    placement: 'bottom',
    align: 'left',
    matchTriggerWidth: true,
  });
  assert.equal(desktopDrawer.left, 972);
  assert.equal(desktopDrawer.width, 432);
  assert.equal(desktopDrawer.maxWidth, 1440 - 972 - 8);
  assert.ok(desktopDrawer.left + desktopDrawer.maxWidth <= 1440 - 8);

  // Wide label in align="left" subject selector inside right drawer must not overflow right edge
  const subjectSelect = computeFloatingMenuGeometry({
    rect: { top: 520, bottom: 568, left: 972, right: 1116, width: 144 },
    viewportWidth: 1440,
    viewportHeight: 900,
    placement: 'bottom',
    align: 'left',
    matchTriggerWidth: false,
  });
  assert.equal(subjectSelect.width, undefined);
  assert.equal(subjectSelect.maxWidth, 1440 - 972 - 8);
  assert.ok(subjectSelect.left + subjectSelect.maxWidth <= 1440 - 8);

  // Mobile 390px viewport right-drawer trigger
  const mobileDrawer = computeFloatingMenuGeometry({
    rect: { top: 240, bottom: 288, left: 43, right: 367, width: 324 },
    viewportWidth: 390,
    viewportHeight: 844,
    placement: 'bottom',
    align: 'left',
    matchTriggerWidth: true,
  });
  assert.equal(mobileDrawer.width, 324);
  assert.ok(mobileDrawer.left + mobileDrawer.width <= 390 - 8);
  assert.ok(mobileDrawer.left + mobileDrawer.maxWidth <= 390 - 8);

  // Right-aligned menu (AiChatComposer style selector)
  const rightAligned = computeFloatingMenuGeometry({
    rect: { top: 760, bottom: 800, left: 220, right: 360, width: 140 },
    viewportWidth: 390,
    viewportHeight: 844,
    placement: 'top',
    align: 'right',
  });
  assert.equal(rightAligned.right, 30);
  assert.equal(rightAligned.maxWidth, 390 - 30 - 8);
});

test('Slice 3C.4 (H27): Zero loading.tsx above auth/404 gates; auth executes before Suspense; admin overview uses lightweight loader', () => {
  const loadingFiles = findFilesByName(path.join(ROOT, 'src/app'), 'loading.tsx');
  assert.deepEqual(loadingFiles, [], `Unexpected automatic loading.tsx boundaries: ${loadingFiles.join(', ')}`);

  const reqUser = readRepo('src/lib/workspace/requireWorkspaceUser.ts');
  assert.match(reqUser, /export const getAuthenticatedWorkspaceContext = cache\(/);

  for (const pagePath of ['src/app/(workspace)/dashboard/page.tsx', 'src/app/(workspace)/tasks/page.tsx']) {
    const src = readRepo(pagePath);
    const exportIdx = src.indexOf('export default async function');
    assert.ok(exportIdx !== -1, `${pagePath} must export default async function`);
    const body = src.slice(exportIdx);
    const authIdx = body.indexOf('getWorkspaceBootstrap()');
    const suspenseIdx = body.indexOf('<Suspense ');
    assert.ok(authIdx !== -1 && suspenseIdx !== -1 && authIdx < suspenseIdx, `${pagePath} must await getWorkspaceBootstrap() before <Suspense>`);
  }

  const adminLoader = readRepo('src/lib/admin/loadAdminDashboardData.ts');
  assert.match(adminLoader, /export const loadAdminCoreOverview = cache\(/);
  assert.match(adminLoader, /export const loadAdminDashboardData = cache\(/);

  for (const adminPath of [
    'src/app/admin/layout.tsx',
    'src/app/admin/users/page.tsx',
    'src/app/admin/workers/page.tsx',
    'src/app/admin/product/page.tsx',
    'src/app/admin/ai/traces/page.tsx',
    'src/app/admin/analytics/page.tsx',
    'src/app/admin/analytics/learning/page.tsx',
    'src/app/admin/analytics/forecast/page.tsx',
  ]) {
    const src = readRepo(adminPath);
    assert.match(src, /loadAdminCoreOverview\(/, `${adminPath} should use loadAdminCoreOverview()`);
    assert.match(src, /notFound\(\)/, `${adminPath} must preserve notFound() gate`);
  }
});
