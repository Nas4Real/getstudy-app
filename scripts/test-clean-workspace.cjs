const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { chromium, expect } = require('playwright/test');
const { createClient } = require('@supabase/supabase-js');
const { readVerifiedSupabaseStatus, resolveLocalTestTarget } = require('./local-test-target.mjs');

const target = resolveLocalTestTarget();
const app = target.appUrl;
const api = target.apiUrl;
function data({ data, error }) {
  if (error) throw error;
  return data;
}

async function workspace(t, allowSearch = false, allowTools = false) {
  const { status } = readVerifiedSupabaseStatus();
  const admin = createClient(api, status.SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const email = 'ui-' + randomUUID() + '@example.com';
  const password = randomUUID() + '!9Q';
  const { user } = data(await admin.auth.admin.createUser({ email, password, email_confirm: true }));
  t.after(async () => {
    const rows = data(await admin.from('documents').select('storage_path').eq('owner_id', user.id));
    if (rows.length) data(await admin.storage.from('study-documents').remove(rows.map(row => row.storage_path)));
    if (rows.length) data(await admin.from('documents').delete().eq('owner_id', user.id));
    data(await admin.auth.admin.deleteUser(user.id));
  });
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  await page.exposeFunction('__reportCspViolation', (detail) => {
    errors.push('CSP violation: ' + detail);
  });
  await page.addInitScript(() => {
    window.addEventListener('securitypolicyviolation', (event) => {
      if (typeof window.__reportCspViolation === 'function') {
        window.__reportCspViolation(`${event.violatedDirective}:${event.blockedURI || 'inline'}`);
      }
    });
  });
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => {
    if (msg.type() === 'error' && /Content Security Policy|Refused to/i.test(msg.text())) {
      errors.push('CSP console error: ' + msg.text());
    }
  });
  page.on('request', request => {
    const url = new URL(request.url());
    const isAllowedSearch =
      allowSearch && url.origin === app && (
        (url.pathname === '/api/assistant/ask' &&
          request.method() === 'POST' &&
          (typeof request.postDataJSON().generate === 'boolean' || request.postDataJSON().mode === 'auto')) ||
        (url.pathname === '/api/assistant/proposals' && request.method() === 'GET') ||
        (url.pathname === '/api/assistant/v83-runs' && request.method() === 'GET')
      );
    const isAllowedTools =
      allowTools && url.origin === app && (
        url.pathname === '/api/assistant/preferences' ||
        url.pathname === '/api/assistant/memory' ||
        url.pathname === '/api/assistant/proactive/preferences' ||
        url.pathname === '/api/assistant/proposals' ||
        (url.pathname === '/api/assistant/v83-runs' && request.method() === 'GET') ||
        /^\/api\/assistant\/proposals\/[0-9a-f-]+\/(?:confirm|cancel)$/i.test(url.pathname)
      );
    if (url.pathname.startsWith('/api/assistant') && !isAllowedSearch && !isAllowedTools) {
      errors.push('Unexpected assistant request: ' + url.pathname);
    }
    if (url.pathname.startsWith('/rest/v1/')) assert.equal(url.origin, api);
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const navLink = name => page.getByRole('link', { name, exact: true });
  const checkAssistantNav = async () => {
    await expect(page.getByRole('link', { name: /^(AI Assistant|AI)$/ }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /ask AI|AI suggest/i })).toHaveCount(0);
  };
  page.setDefaultTimeout(15000);
  await page.goto(app + (allowSearch ? '/ai-assistant' : '/dashboard'));
  await page.waitForURL(app + '/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await button('Sign in').click();
  await page.waitForURL(app + '/dashboard');
  await expect(navLink('Subjects')).toBeVisible({ timeout: 20000 });
  await checkAssistantNav();
  return { page, admin, user, button, navLink, errors, checkAssistantNav, serviceKey: status.SERVICE_ROLE_KEY };
}

test('signed-in navigation, personal data and mobile controls', async (t) => {
  const { page, button, navLink, errors, checkAssistantNav } = await workspace(t);
  await button('New Task').first().click();
  const dialog = page.getByRole('dialog', { name: 'Add New Task' });
  const title = 'Réviser la démonstration';
  await dialog.getByPlaceholder(/Task title/).fill(title);
  await button('Checklist').click();
  await dialog.getByLabel('Checklist step 1').fill('Lire le chapitre');
  await dialog.getByRole('button', { name: 'Create Task', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
  await navLink('Tasks').click();
  await page.waitForURL(app + '/tasks');
  await page.reload();
  await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
  await page.getByText(title, { exact: true }).first().click();
  const details = page.getByRole('dialog');
  await details.getByText('Lire le chapitre').click();
  await expect(details.getByText('1 / 1', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await button('Task options').click();
  await button('Edit Task').click();
  const edit = page.getByRole('dialog', { name: 'Edit Task' });
  const changed = title + ' II';
  await edit.getByPlaceholder(/Task title/).fill(changed);
  await button('Save Task').click();
  await expect(page.getByText(changed, { exact: true }).first()).toBeVisible();
  await button('Mark ' + changed + ' as completed').click();
  await page.getByRole('tab', { name: /^Completed 1$/ }).click();
  await expect(button('Mark ' + changed + ' as incomplete')).toBeVisible();
  await page.reload();
  await page.getByRole('tab', { name: /^Completed 1$/ }).click();
  await page.getByText(changed, { exact: true }).first().click();
  await expect(details.getByText('1 / 1', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await button('Mark ' + changed + ' as incomplete').click();
  await page.getByRole('tab', { name: /^Pending 1$/ }).click();
  await expect(button('Mark ' + changed + ' as completed')).toBeVisible();
  for (const label of ['Calendar', 'Subjects', 'Documents', 'Flashcards', 'Settings']) {
    await navLink(label).first().click();
    await page.waitForURL(app + '/' + label.toLowerCase());
    await expect(page.locator('main h1, main h2').first()).toBeVisible();
    await checkAssistantNav();
  }
  for (const width of [1024, 768, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await checkAssistantNav();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  }
  await button('Open navigation menu').click();
  await expect(page.getByRole('dialog', { name: 'Navigation' })).toBeVisible();
  await checkAssistantNav();
  await page.keyboard.press('Escape');
  await navLink('Overview').click();
  await page.waitForURL(app + '/dashboard');
  await expect(page.getByText(changed, { exact: true }).first()).toBeVisible();
  await button('User profile and account options').click();
  await button('Sign Out').click();
  await page.waitForURL(app + '/login');
  await page.goto(app + '/flashcards');
  await page.waitForURL(app + '/login');
  assert.deepEqual(errors, []);
});

test('desktop calendar retains classes across views, edits, notes and attendance', async (t) => {
  const { page, button, navLink, errors } = await workspace(t);
  await page.getByRole('button', { name: 'Open Calendar', exact: true }).click();
  await expect(page).toHaveURL(app + '/calendar');
  await navLink('Subjects').click();
  await button('New Subject').first().click();
  await page.getByLabel('Subject name', { exact: true }).fill('Analyse');
  await page.getByRole('dialog').getByRole('button', { name: /^Subject color:/ }).click();
  await page.getByRole('dialog', { name: 'Choose subject color' }).getByRole('button', { name: 'Emerald', exact: true }).click();
  await button('Add subject').click();
  await expect(page.getByText('Analyse', { exact: true }).first()).toBeVisible();
  await navLink('Calendar').click();
  await button('New Session').click();
  const title = 'Suites et intégrales';
  await page.getByLabel('Session title').fill(title);
  await button('Add class').click();
  const event = page.getByRole('button', { name: /Suites et intégrales/ });
  await expect(event).toBeVisible();
  await page.reload();
  await expect(event).toBeVisible();
  await page.getByRole('button', { name: /^month$/i }).click();
  await expect(event).toBeVisible();
  await page.getByRole('button', { name: /^day$/i }).click();
  await page.getByText(title, { exact: true }).click();
  await button('Add note').click();
  await page.getByLabel('Add session note').fill('Exercice 7');
  await page.getByLabel('Add session note').press('Enter');
  await expect(page.getByText('Exercice 7')).toBeVisible();
  await button('Edit').click();
  await page.getByLabel('Session title').fill(title + ' II');
  await button('Save').click();
  await expect(page.locator('main').getByText(title + ' II', { exact: true })).toBeVisible();
  await page.reload();
  await event.click();
  await expect(page.getByText('Exercice 7')).toBeVisible();
  await button('Mark attended').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload();
  await event.click();
  await expect(button('Undo attendance')).toBeVisible();
  await button('Delete').click();
  await button('Confirm delete').click();
  await expect(event).toHaveCount(0);
  await page.setViewportSize({ width: 1366, height: 700 });
  await button('New Session').click();
  await page.getByRole('tab', { name: 'Exam' }).click();
  await page.getByLabel('Session title').fill('Examen final');
  await page.getByRole('dialog').getByRole('button', { name: 'Details', exact: true }).click();
  await page.getByLabel('Coefficient').fill('2');
  await page.getByLabel('Allowed materials').fill('Calculatrice');
  await page.getByLabel('Format guidelines').fill('Justifier les réponses');
  await button('Add exam').click();
  const exam = page.getByRole('button', { name: /Examen final/ });
  await expect(exam).toBeVisible();
  await page.reload();
  await exam.click();
  const details = page.getByRole('dialog', { name: 'Exam details' });
  await expect(details.getByText('Calculatrice')).toBeVisible();
  await expect(details.getByText('Justifier les réponses')).toBeVisible();
  await expect(details.getByText('Coeff. 2', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  const week = page.getByRole('navigation', { name: 'Select day of week' });
  const marker = week.getByRole('button', { name: /scheduled exam/i });
  await expect(marker).toHaveCount(1);
  await week.locator('button[aria-pressed="false"]').first().click();
  await expect(page.locator('#view-day')).toBeVisible();
  await expect(marker).toHaveCount(1);
  await expect(page.getByRole('button', { name: /Examen final/ })).toHaveCount(0);

  // May 2027 spans six rows in a Monday-first calendar.
  await page.goto(app + '/calendar?date=2027-05-01');
  await page.setViewportSize({ width: 1366, height: 650 });
  await button('New Session').first().click();
  await page.getByLabel('Session title').fill('Dernier jour');
  await button('Pick another date').click();
  await page.getByRole('dialog').getByRole('button', { name: '31', exact: true }).last().click();
  await button('Add class').click();
  await page.getByRole('button', { name: /^month$/i }).click();
  const month = page.locator('#view-month');
  const grid = month.locator(':scope > div').first();
  await grid.evaluate(element => { element.scrollTop = element.scrollHeight; });
  const lastClass = month.getByRole('button', { name: /Dernier jour/ });
  await expect(lastClass).toBeInViewport();
  await lastClass.click();
  await expect(page.getByRole('dialog', { name: 'Session details' })).toContainText('Dernier jour');
  assert.deepEqual(errors, []);
});

test('desktop documents retry, download original bytes, and remove the file', async (t) => {
  const { page, button, navLink, admin, user, errors } = await workspace(t);
  await navLink('Documents').click();
  await button('Upload').click();
  const dialog = page.getByRole('dialog', { name: 'Upload Documents' });
  const file = { name: 'analyse.txt', mimeType: 'text/plain', buffer: Buffer.from('Résumé de cours') };
  await dialog.locator('input[type=file]').setInputFiles(file);
  const title = 'Cours du semestre';
  await dialog.getByLabel('Title for analyse.txt').fill(title);
  const upload = dialog.getByRole('button', { name: 'Upload', exact: true });
  await page.route('**/storage/v1/object/study-documents/**', route => route.fulfill({
    status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Unavailable', message: 'Retry' }),
  }), { times: 1 });
  await upload.click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  const registrations = async () => data(await admin.from('documents').select('id').eq('owner_id', user.id));
  const before = await registrations();
  assert.equal(before.length, 1);
  await upload.click();
  await expect(dialog).toHaveCount(0);
  assert.deepEqual(await registrations(), before);
  await page.reload();
  await page.getByText(title, { exact: true }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), button('Download').click()]);
  assert.equal(download.suggestedFilename(), file.name);
  assert.deepEqual(await require('node:fs/promises').readFile(await download.path()), file.buffer);
  await button('Delete').click();
  await button('Confirm delete').click();
  await expect(page.locator('main').getByText(title, { exact: true })).toHaveCount(0);
  assert.deepEqual(await registrations(), []);
  assert.deepEqual(errors, []);
});

test('manual flashcards retain review progress, edits, notes, and cross-device sync only for the signed-in account', async (t) => {
  const { page, button, navLink, admin, errors, user: reviewer } = await workspace(t);
  await navLink('Flashcards').click();
  await button('New Card').first().click();
  const title = 'Dérivée de sinus';
  await page.locator('#card-front').fill(title);
  await page.locator('#card-back').fill('cosinus');
  await button('Save Flashcard').click();
  await expect(page.getByText(title, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText(title, { exact: true })).toBeVisible();

  // Edit the card and verify persistence across reload
  await page.getByRole('button', { name: 'Expand card details' }).first().click();
  await button('Edit Card').click();
  const editedTitle = 'Dérivée de sin(x)';
  await page.locator('#card-front').fill(editedTitle);
  await page.locator('#card-back').fill('cosinus');
  await button('Save Changes').click();
  await expect(page.getByText(editedTitle, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText(editedTitle, { exact: true })).toBeVisible();

  // Study the card, add a synced personal note, and complete the session
  await page.getByRole('button', { name: /Study Due.*1/ }).click();
  const noteArea = page.getByPlaceholder(/Write a personal note/i);
  await noteArea.fill('Rappel trigo CPGE');
  await noteArea.blur();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await page.getByText('I remember the answer').click();
  await expect(page.getByText('cosinus', { exact: true }).first()).toBeVisible();
  // Lose the first response after the server commits. Retrying must not score twice.
  const reviewRoute = '**/rest/v1/rpc/record_flashcard_session';
  const submitted = [];
  await page.route(reviewRoute, async route => {
    submitted.push(route.request().postDataJSON().p_session_id);
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    if (submitted.length === 1) {
      await route.fulfill({ status: 503, json: { message: 'Response lost' } });
    } else {
      await route.fulfill({ response });
    }
  });
  await button('Finish Session').click();
  await expect(page.getByText('Could not save review progress. Please try again.')).toBeVisible();
  await button('Finish Session').click();
  await expect(page.getByText('Session complete', { exact: true })).toBeVisible();
  assert.ok(submitted[0]);
  assert.deepEqual(submitted, [submitted[0], submitted[0]]);
  const reviewed = data(await admin.from('flashcards').select('review_count,correct_count,streak')
    .eq('owner_id', reviewer.id).single());
  assert.deepEqual(reviewed, { review_count: 1, correct_count: 1, streak: 1 });
  await button('Practice Again').click();
  await page.getByText('I remember the answer').click();
  await button('Finish Session').click();
  await expect(page.getByText('Session complete', { exact: true })).toBeVisible();
  assert.equal(submitted.length, 3);
  assert.notEqual(submitted[2], submitted[0]);
  const repeated = data(await admin.from('flashcards').select('review_count').eq('owner_id', reviewer.id).single());
  assert.equal(repeated.review_count, 2);
  await page.reload();
  await expect(page.getByRole('button', { name: /Study Due.*0/ })).toBeDisabled();

  // Verify the saved note persisted in Supabase by reopening the card study session
  await page.getByRole('button', { name: 'Study', exact: true }).first().click();
  await expect(page.getByPlaceholder(/Write a personal note/i)).toHaveValue('Rappel trigo CPGE');
  await page.getByRole('button', { name: 'Exit study session' }).click();

  // Verify delete card with inline confirmation persists across reload
  await page.getByRole('button', { name: 'Expand card details' }).first().click();
  await button('Delete Card').click();
  await button('Confirm Delete').click();
  await expect(page.locator('main').getByText(editedTitle, { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.locator('main').getByText(editedTitle, { exact: true })).toHaveCount(0);

  // Create one more card to prove account isolation against a second signed-in user
  await button('New Card').first().click();
  await page.locator('#card-front').fill(title);
  await page.locator('#card-back').fill('cosinus');
  await button('Save Flashcard').click();
  await expect(page.getByText(title, { exact: true })).toBeVisible();

  await navLink('Settings').first().click();
  await page.getByRole('button', { name: /sign out/i }).last().click();
  await page.waitForURL(app + '/login');
  const email = 'ui-' + randomUUID() + '@example.com';
  const password = randomUUID() + '!9Q';
  const { user } = data(await admin.auth.admin.createUser({ email, password, email_confirm: true }));
  t.after(async () => data(await admin.auth.admin.deleteUser(user.id)));
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await button('Sign in').click();
  await page.waitForURL(app + '/dashboard');
  await navLink('Flashcards').click();
  await expect(page.getByRole('button', { name: /Study Due.*0/ })).toBeDisabled();
  await expect(page.getByText(title, { exact: true })).toHaveCount(0);
  assert.deepEqual(errors, []);
});

test('flashcards paginate across 65 due cards, search page 2 on the server, and study beyond page 1', async (t) => {
  const { page, admin, user, button, navLink, errors } = await workspace(t);
  const subject = data(await admin.from('subjects').insert({
    owner_id: user.id, name: 'Analyse', color: '#38bdf8',
  }).select('id').single());

  const baseTime = Date.UTC(2026, 11, 1, 10, 0, 0);
  const seededCards = Array.from({ length: 65 }, (_, idx) => {
    const num = idx + 1;
    const isOldestPage2 = num === 1;
    return {
      owner_id: user.id,
      subject_id: num <= 40 ? subject.id : null,
      front: isOldestPage2 ? 'Théorème Bolzano 50%_ unique' : `Carte pagination ${String(num).padStart(2, '0')}`,
      back: `Réponse ${num}`,
      next_review_date: '2020-01-01',
      created_at: new Date(baseTime + num * 1000).toISOString(),
    };
  });
  data(await admin.from('flashcards').insert(seededCards));

  await navLink('Flashcards').click();
  await page.waitForURL(app + '/flashcards');

  // Initial page loads 50 rows from server while bounded client window renders 16 rows initially; summary reflects all 65 due cards
  await expect(page.getByRole('button', { name: /Study Due.*65/ })).toBeEnabled();
  await expect(page.getByText('Showing 16 of 65 total cards', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Expand card details' })).toHaveCount(16);
  await expect(page.getByText('Théorème Bolzano 50%_ unique', { exact: true })).toHaveCount(0);

  // Study Due launches a 65-card session from the server before loading page 2
  await page.getByRole('button', { name: /Study Due.*65/ }).click();
  await expect(page.getByText('01 / 65', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Exit study session' }).click();

  // Server-side search finds the oldest page-2 card with literal LIKE wildcard chars (% and _)
  const searchInput = page.getByPlaceholder('Search across all prompts, subjects, and formulas...');
  await searchInput.fill('Bolzano 50%_');
  await expect(page.getByText('Théorème Bolzano 50%_ unique', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Expand card details' })).toHaveCount(1);

  // Clear search, expand local window to all 50 loaded rows, interrupt an in-flight Load more with a search change
  // to verify no loadingMore deadlock, then load page 2 via keyset pagination cleanly
  await searchInput.fill('');
  await expect(page.getByText('Showing 16 of 65 total cards', { exact: true })).toBeVisible();
  await button('Show 25 more (34 loaded)').click();
  await button('Show 9 more (9 loaded)').click();
  await expect(page.getByRole('button', { name: 'Expand card details' })).toHaveCount(50);
  let releaseDelayedPage2;
  let markPage2Handled;
  const delayedPage2 = new Promise((resolve) => { releaseDelayedPage2 = resolve; });
  const page2Handled = new Promise((resolve) => { markPage2Handled = resolve; });
  let intercepted = false;
  await page.route('**/rest/v1/rpc/list_flashcards_page', async (route) => {
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() : null;
    if (!intercepted && body && body.p_cursor_id) {
      intercepted = true;
      await delayedPage2;
      await route.fulfill({ status: 503, json: { message: 'Interrupted page 2' } });
      markPage2Handled();
      return;
    }
    await route.continue();
  });
  await button('Load more cards').click();
  await searchInput.fill('Bolzano 50%_');
  await expect(page.getByText('Théorème Bolzano 50%_ unique', { exact: true })).toBeVisible();
  releaseDelayedPage2();
  await page2Handled;
  await page.unroute('**/rest/v1/rpc/list_flashcards_page');
  await searchInput.fill('');
  await expect(page.getByText('Showing 16 of 65 total cards', { exact: true })).toBeVisible();
  await button('Show 25 more (34 loaded)').click();
  await button('Show 9 more (9 loaded)').click();
  await expect(button('Load more cards')).toBeEnabled();
  await button('Load more cards').click();
  await expect(page.getByRole('button', { name: 'Expand card details' })).toHaveCount(65);
  await expect(page.getByText('Théorème Bolzano 50%_ unique', { exact: true })).toBeVisible();
  await expect(button('Load more cards')).toHaveCount(0);
  assert.deepEqual(errors, []);
});

test('dashboard notifications open saved account preferences without triggering assistant requests', async (t) => {
  const { page, button, checkAssistantNav, errors } = await workspace(t);
  await button('Notifications').click();
  await button('Open Full Notifications Screen').click();
  await page.waitForURL(app + '/notifications');
  await checkAssistantNav();
  await button('Notification settings').click();
  const option = page.getByRole('switch', { name: 'Morning of Exam' });
  await expect(option).toHaveAttribute('aria-checked', 'true');
  await checkAssistantNav();
  await option.click();
  await button('Save Preferences').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload();
  await expect(option).toHaveAttribute('aria-checked', 'false');
  assert.deepEqual(errors, []);
});

test('assistant searches a private upload and chapter, cites the page, and clears session history', async t => {
  const { page, admin, user, button, navLink, errors } = await workspace(t, true);
  await navLink('AI Assistant').click();
  await page.waitForURL(app + '/ai-assistant');
  const input = page.getByLabel('Ask about your course');
  await expect(input).toBeVisible();
  await expect(button('Voice input')).toHaveCount(0);
  await input.fill('énergie');
  await input.press('Enter');
  await expect(page.getByText(/Choose a document or chapter/)).toBeVisible({ timeout: 12000 });
  await button('New Chat').click();
  await button('Attach file').click();
  const dialog = page.getByRole('dialog', { name: 'Upload documents' });
  const sheet = await page.context().browser().newPage();
  const excerpt = 'Le joule mesure une énergie.';
  await sheet.setContent('<p>' + excerpt + '</p>');
  const file = { name: 'energie.pdf', mimeType: 'application/pdf', buffer: await sheet.pdf() };
  await sheet.close();
  await dialog.locator('input[type=file]').setInputFiles(file);
  await dialog.getByRole('button', { name: 'Upload & attach', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const doc = data(await admin.from('documents').select('id').eq('owner_id', user.id).single());
  data(await admin.from('documents').update({ title: 'Énergie' }).eq('id', doc.id));
  const [source] = data(await admin.rpc('get_document_index_source', { p_document_id: doc.id }));
  data(await admin.rpc('replace_document_pdf_passages', {
    p_document_id: doc.id, p_storage_object_id: source.storage_object_id, p_storage_version: source.storage_version,
    p_passages: [{ page_number: 1, passage_number: 1, passage: excerpt }],
  }));
  const subject = data(await admin.from('subjects').insert({
    owner_id: user.id, name: 'Sciences', color: '#06b6d4',
  }).select('id').single());
  const chapter = data(await admin.from('chapters').insert({
    owner_id: user.id, subject_id: subject.id, title: 'Physique', number: 1,
  }).select('id').single());
  data(await admin.from('chapter_documents').insert({ owner_id: user.id, chapter_id: chapter.id, document_id: doc.id }));
  await input.fill('joule');
  const response = page.waitForResponse(app + '/api/assistant/ask');
  await button('Send message').click();
  assert.equal((await response).request().postDataJSON().documentId, doc.id);
  await expect(page.getByText(excerpt)).toBeVisible();
  const opened = page.context().waitForEvent('page');
  await page.getByRole('button', { name: /Énergie · p. 1/ }).click();
  const pdf = await opened;
  await pdf.waitForURL(/#page=1$/);
  await pdf.close();
  // Verify chapter-scoped retrieval still works at the API boundary.
  const chapterAnswer = await page.evaluate(async (chapterId) => {
    const res = await fetch('/api/assistant/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'joule', chapterId, mode: 'auto' }),
    });
    return { status: res.status, body: await res.json() };
  }, chapter.id);
  assert.equal(chapterAnswer.status, 200);
  assert.ok(JSON.stringify(chapterAnswer.body).includes(excerpt));
  await button('New Chat').click();
  await button('Attach file').click();
  const pickDialog = page.getByRole('dialog', { name: 'Upload documents' });
  await pickDialog.getByRole('button', { name: /From your documents/ }).click();
  const libraryDialog = page.getByRole('dialog', { name: 'Your documents' });
  const searchResponse1 = page.waitForResponse(res => res.url().includes('library_documents') && res.url().includes('imatch') && res.status() === 200);
  await libraryDialog.getByRole('textbox', { name: 'Search documents' }).fill('Énerg');
  await searchResponse1;
  await libraryDialog.getByRole('button', { name: /Énergie/ }).click();
  await expect(libraryDialog).toHaveCount(0);
  await input.fill('joule');
  await input.press('Enter');
  await expect(page.getByText(excerpt)).toBeVisible();
  await navLink('Dashboard').click();
  await page.waitForURL(app + '/dashboard');
  await navLink('AI Assistant').click();
  await button('Open conversation history').click();
  const historyPanel = page.getByRole('complementary', { name: 'Conversation history' });
  await historyPanel.getByRole('textbox', { name: 'Search conversations' }).fill('joule');
  await expect(historyPanel.getByRole('button', { name: 'Delete joule' })).toHaveCount(2);
  await historyPanel.getByRole('button', { name: 'Delete joule' }).last().click();
  await expect(historyPanel.getByRole('button', { name: 'Delete joule' })).toHaveCount(1);
  await page.reload();
  await button('Open conversation history').click();
  await expect(historyPanel.getByText('No conversations yet.')).toBeVisible();
  await historyPanel.getByRole('button', { name: 'Minimize conversation history' }).click();
  await button('Attach file').click();
  const searchDialog = page.getByRole('dialog', { name: 'Upload documents' });
  await searchDialog.getByRole('button', { name: /From your documents/ }).click();
  const searchLibrary = page.getByRole('dialog', { name: 'Your documents' });
  const searchResponse2 = page.waitForResponse(res => res.url().includes('library_documents') && res.url().includes('imatch') && res.status() === 200);
  await searchLibrary.getByRole('textbox', { name: 'Search documents' }).fill('Énerg');
  await searchResponse2;
  await searchLibrary.getByRole('button', { name: /Énergie/ }).click();
  await button('Remove attachment').click();
  // Unscoped question automatically discovers Énergie without paperclip or quotes.
  await input.fill('joule');
  await input.press('Enter');
  await expect(page.getByText('Found matching passages in «Énergie»')).toBeVisible();
  await expect(page.getByText(excerpt)).toBeVisible();
  await input.fill('joule dans «Énergie»');
  await input.press('Enter');
  await expect(page.getByText(excerpt)).toHaveCount(2);
  const rateLimited = route => route.fulfill({ status: 429, json: { error: { code: 'rate_limited' } } });
  await page.route('**/api/assistant/ask', rateLimited, { times: 1 });
  await input.fill('joule dans «Énergie»');
  await input.press('Enter');
  await expect(page.getByText(/Too many questions/)).toBeVisible();
  await button('Retry').click();
  await expect(page.getByText(excerpt)).toHaveCount(3);
  assert.deepEqual(errors, []);
});

test('workspace caches tab switches, invalidates cross-panel mutations, and isolates accounts on sign-out', async (t) => {
  const { page, admin, user, button, navLink, errors } = await workspace(t);
  const taskTitle = 'Cache test ' + randomUUID().slice(0, 8);
  data(await admin.from('tasks').insert({
    owner_id: user.id,
    title: taskTitle,
    due_date: new Date().toISOString().slice(0, 10),
    priority: 'medium',
  }));

  // Reload so the seeded task is present on initial dashboard load
  await page.reload();
  await expect(page.getByText(taskTitle, { exact: true }).first()).toBeVisible();

  // Track Supabase RPC/table reads across tab navigation
  let dashboardRpcCount = 0;
  let tasksRpcCount = 0;
  let unreadHeadCount = 0;
  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('/rest/v1/rpc/get_task_dashboard')) dashboardRpcCount += 1;
    if (url.includes('/rest/v1/rpc/list_tasks')) tasksRpcCount += 1;
    if (url.includes('/rest/v1/notifications') && req.method() === 'HEAD') unreadHeadCount += 1;
  });

  // Switch Dashboard -> Tasks (RSC-preloaded, 0 client fetches) -> Calendar -> Dashboard (cached!) -> Tasks (cached!)
  await navLink('Tasks').click();
  await page.waitForURL(app + '/tasks');
  await expect(page.getByText(taskTitle, { exact: true }).first()).toBeVisible();
  const initialTasksRpcCount = tasksRpcCount;
  assert.ok(initialTasksRpcCount <= 1, `expected at most 1 client list_tasks call on first Tasks visit, got ${initialTasksRpcCount}`);

  await navLink('Calendar').click();
  await page.waitForURL(app + '/calendar');
  await expect(page.locator('main h1, main h2').first()).toBeVisible();

  await navLink('Dashboard').click();
  await page.waitForURL(app + '/dashboard');
  await expect(page.getByText(taskTitle, { exact: true }).first()).toBeVisible();
  assert.equal(dashboardRpcCount, 0, 'returning to Dashboard within TTL should serve from account-scoped cache');

  await navLink('Tasks').click();
  await page.waitForURL(app + '/tasks');
  await expect(page.getByText(taskTitle, { exact: true }).first()).toBeVisible();
  assert.equal(tasksRpcCount, initialTasksRpcCount, 'returning to Tasks within TTL should serve from account-scoped cache');
  assert.equal(unreadHeadCount, 0, 'navigating between cached tabs should not poll unread notifications');

  // Mutating a task on Tasks invalidates Dashboard cache so Overview sees updated state immediately
  await button('Mark ' + taskTitle + ' as completed').click();
  await expect(page.getByRole('tab', { name: /^Completed 1$/ })).toBeVisible();

  // Observe every DOM mutation across navigation to prove stale pre-mutation Dashboard data never flashes
  await page.evaluate(() => {
    window.__staleDashboardFlashes = [];
    window.__staleDashboardObserver?.disconnect();
    const record = () => {
      const text = document.querySelector('main')?.innerText || '';
      if (text.includes('ACTIVE TASKS') && (text.includes('1 DUE TODAY') || text.includes('01\nremaining'))) {
        window.__staleDashboardFlashes.push(text.slice(0, 200));
      }
    };
    const obs = new MutationObserver(record);
    obs.observe(document.body, { subtree: true, childList: true, characterData: true });
    window.__staleDashboardObserver = obs;
  });

  await navLink('Dashboard').click();
  await page.waitForURL(app + '/dashboard');
  await expect(page.getByText('Loading dashboard…')).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await expect.poll(() => dashboardRpcCount, { message: 'completing a task must invalidate Dashboard cache' }).toBeGreaterThanOrEqual(1);
  await expect(page.getByRole('button', { name: /ACTIVE TASKS[\s\S]*100% DONE[\s\S]*00[\s\S]*remaining \(1 done\)/i })).toBeVisible();
  await expect(page.getByText('All tasks completed for today', { exact: true })).toBeVisible();
  await expect(button('Mark ' + taskTitle + ' as completed')).toHaveCount(0);
  await expect(button('Mark ' + taskTitle + ' as incomplete')).toHaveCount(1);
  const staleFlashesAfterComplete = await page.evaluate(() => {
    window.__staleDashboardObserver?.disconnect();
    return window.__staleDashboardFlashes || [];
  });
  assert.deepEqual(staleFlashesAfterComplete, [], 'stale active-task Dashboard state must never flash during navigation');

  // Re-open the task on Tasks and verify Dashboard invalidation remains race-free under a deliberately delayed RPC
  const rpcBeforeReopen = dashboardRpcCount;
  await navLink('Tasks').click();
  await page.waitForURL(app + '/tasks');
  await page.getByRole('tab', { name: /^Completed 1$/ }).click();
  await button('Mark ' + taskTitle + ' as incomplete').click();
  await expect(page.getByRole('tab', { name: /^Pending 1$/ })).toBeVisible();

  await page.route('**/rest/v1/rpc/get_task_dashboard', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 350));
    await route.continue();
  });
  await page.evaluate(() => {
    window.__staleDashboardFlashes = [];
    window.__staleDashboardObserver?.disconnect();
    const record = () => {
      const text = document.querySelector('main')?.innerText || '';
      if (text.includes('ACTIVE TASKS') && (text.includes('100% DONE') || text.includes('remaining (1 done)'))) {
        window.__staleDashboardFlashes.push(text.slice(0, 200));
      }
    };
    const obs = new MutationObserver(record);
    obs.observe(document.body, { subtree: true, childList: true, characterData: true });
    window.__staleDashboardObserver = obs;
  });

  await navLink('Dashboard').click();
  await page.waitForURL(app + '/dashboard');
  await expect(page.getByText('Loading dashboard…')).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await expect.poll(() => dashboardRpcCount, { message: 're-opening a task must trigger a fresh delayed Dashboard RPC' }).toBeGreaterThan(rpcBeforeReopen);
  await expect(page.getByRole('button', { name: /ACTIVE TASKS[\s\S]*1 DUE TODAY[\s\S]*01[\s\S]*remaining/i })).toBeVisible();
  await expect(button('Mark ' + taskTitle + ' as completed')).toHaveCount(1);
  await expect(button('Mark ' + taskTitle + ' as incomplete')).toHaveCount(0);
  const staleFlashesDuringDelay = await page.evaluate(() => {
    window.__staleDashboardObserver?.disconnect();
    return window.__staleDashboardFlashes || [];
  });
  assert.deepEqual(staleFlashesDuringDelay, [], 'stale completed-task Dashboard state must never flash during a delayed RPC');
  await page.unroute('**/rest/v1/rpc/get_task_dashboard');

  // Sign out as Account A and sign in as Account B in the same browser tab: zero cached bleed
  await navLink('Settings').first().click();
  await page.getByRole('button', { name: /sign out/i }).last().click();
  await page.waitForURL(app + '/login');
  const emailB = 'cache-b-' + randomUUID() + '@example.com';
  const passwordB = randomUUID() + '!9Q';
  const { user: userB } = data(await admin.auth.admin.createUser({ email: emailB, password: passwordB, email_confirm: true }));
  t.after(async () => data(await admin.auth.admin.deleteUser(userB.id)));
  await page.getByLabel('Email').fill(emailB);
  await page.getByLabel('Password').fill(passwordB);
  await button('Sign in').click();
  await page.waitForURL(app + '/dashboard');
  await navLink('Tasks').click();
  await page.waitForURL(app + '/tasks');
  await expect(page.getByRole('tab', { name: /^Pending 0$/ })).toBeVisible();
  await expect(page.getByRole('tab', { name: /^Completed 0$/ })).toBeVisible();
  await expect(page.getByText(taskTitle, { exact: true })).toHaveCount(0);
  assert.deepEqual(errors, []);
});

test('documents display live indexing status, support worker completion and manual retry, and purge queue jobs on delete', async (t) => {
  const { page, admin, button, navLink, errors, serviceKey } = await workspace(t);
  data(await admin.rpc('purge_orphaned_pdf_index_jobs'));

  const makePdf = async (bodyText) => {
    const sheet = await page.context().browser().newPage();
    await sheet.setContent(`<p style="font-size:18px">${bodyText}</p>`);
    const buffer = await sheet.pdf();
    await sheet.close();
    return buffer;
  };

  await navLink('Documents').click();
  await page.waitForURL(app + '/documents');

  // 1. Upload a PDF -> starts as Queued
  await button('Upload').click();
  const dialog = page.getByRole('dialog', { name: 'Upload Documents' });
  const pdf1 = await makePdf('Chapitre 3 : Théorème de Cauchy et systèmes linéaires.');
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'analyse-p3.pdf', mimeType: 'application/pdf', buffer: pdf1,
  });
  await dialog.getByLabel('Title for analyse-p3.pdf').fill('Analyse Phase 3');
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const row1 = page.getByRole('button', { name: /Analyse Phase 3/ });
  await expect(row1.locator('[data-testid="doc-index-badge"]')).toHaveAttribute('data-status', 'queued');

  // 2. Run the continuous indexing worker (--once) and verify --health telemetry
  const pyBin = process.env.GETSTUDY_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const workerEnv = {
    ...process.env,
    SUPABASE_URL: api,
    SUPABASE_INDEXER_KEY: serviceKey,
    GETSTUDY_PDF_SEMANTIC: '0',
  };
  execFileSync(
    pyBin,
    ['scripts/index_pdf.py', '--worker', '--once', '--worker-id', 'e2e-phase3-worker'],
    { env: workerEnv, stdio: 'pipe' },
  );
  const healthRaw = execFileSync(pyBin, ['scripts/index_pdf.py', '--health'], {
    env: workerEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const health = JSON.parse(healthRaw);
  assert.ok(health.recent_24h.published_count >= 1, 'health summary should record published job');
  assert.ok(
    health.workers.list.some((w) => w.worker_id === 'e2e-phase3-worker'),
    'health summary should include the worker heartbeat',
  );

  // 3. Reload -> badge transitions to Indexed and modal hides Retry button
  await page.reload();
  await expect(row1.locator('[data-testid="doc-index-badge"]')).toHaveAttribute('data-status', 'ready');
  await row1.click();
  const statusBox1 = page.locator('[data-testid="document-index-status"]');
  await expect(statusBox1).toContainText('Indexed');
  await expect(page.getByRole('button', { name: 'Retry indexing' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close document details' }).click();

  // 4. Upload a second PDF, simulate a failed job, retry from modal, then delete -> 0 orphaned jobs
  await button('Upload').click();
  const dialog2 = page.getByRole('dialog', { name: 'Upload Documents' });
  const pdf2 = await makePdf('Annexe : Méthode de variation de la constante.');
  await dialog2.locator('input[type=file]').setInputFiles({
    name: 'retry-p3.pdf', mimeType: 'application/pdf', buffer: pdf2,
  });
  await dialog2.getByLabel('Title for retry-p3.pdf').fill('Retry Test PDF');
  await dialog2.getByRole('button', { name: 'Upload', exact: true }).click();
  await expect(dialog2).toHaveCount(0);

  const claimed = data(await admin.rpc('claim_pdf_index_job_v2'));
  assert.equal(claimed.length, 1);
  data(await admin.rpc('finish_pdf_index_job', {
    p_job_id: claimed[0].job_id,
    p_attempt: claimed[0].attempt,
    p_outcome: 'failed',
  }));

  await page.reload();
  const row2 = page.getByRole('button', { name: /Retry Test PDF/ });
  await expect(row2.locator('[data-testid="doc-index-badge"]')).toHaveAttribute('data-status', 'failed');
  await row2.click();
  await expect(page.locator('[data-testid="document-index-status"]')).toContainText('Index failed');
  await page.getByRole('button', { name: 'Retry indexing' }).click();
  await expect(page.locator('[data-testid="document-index-status"]')).toContainText('Queued');

  // Deleting the queued document must purge its PGMQ job immediately
  await button('Delete').click();
  await button('Confirm delete').click();
  await expect(row2).toHaveCount(0);

  const postDeleteHealth = data(await admin.rpc('get_pdf_index_health'));
  assert.equal(postDeleteHealth.queue.queued_count, 0, 'deleting a queued PDF must leave zero orphaned PGMQ jobs');
  assert.deepEqual(errors, []);
});

test('assistant supports auto-detected memory override and inline confirm-before-write proposals without Actions popup', async (t) => {
  const { page, admin, user, button, navLink, errors } = await workspace(t, true, true);
  await navLink('AI Assistant').click();
  await page.waitForURL(app + '/ai-assistant');

  // 0. Actions popup button must not exist
  await expect(page.getByRole('button', { name: 'Draft account action' })).toHaveCount(0);

  // 1. Override academic level, add a personal note, verify reload persistence, and remove note
  await button('Open tutor memory and preferences').click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('radio', { name: /Prépa \/ CPGE/i }).click();
  await expect(page.getByText(/Prépa \/ CPGE/i).first()).toBeVisible();
  await page.getByLabel('Add memory note').fill('Prefer step-by-step proofs');
  await page.getByLabel('Save memory note').click();
  await expect(page.getByText('Prefer step-by-step proofs')).toBeVisible();
  await button('Close memory settings').click();

  await page.reload();
  await button('Open tutor memory and preferences').click();
  await expect(page.getByText(/Prépa \/ CPGE/i).first()).toBeVisible();
  await expect(page.getByText('Prefer step-by-step proofs')).toBeVisible();
  await page.getByRole('button', { name: 'Remove memory: Prefer step-by-step proofs' }).click();
  await expect(page.getByText('No saved notes yet.')).toBeVisible();
  await button('Close memory settings').click();

  // 2. Inline chat proposal preview NEVER writes to public.tasks before confirmation; Cancel leaves zero rows
  const cancelledTitle = 'Cancel draft ' + randomUUID().slice(0, 6);
  const composer = page.getByLabel('Ask about your course');
  await composer.fill(`Ajoute une tâche ${cancelledTitle} pour 2026-12-20 priorité haute`);
  await page.getByLabel('Send message').click();
  await expect(page.getByRole('button', { name: 'Add Task', exact: true }).first()).toBeVisible();

  const beforeConfirm = data(await admin.from('tasks').select('id').eq('owner_id', user.id));
  assert.equal(beforeConfirm.length, 0, 'drafting a proposal must write zero tasks before confirmation');

  await button('Cancel').first().click();
  await expect(page.getByText('Cancelled').first()).toBeVisible();
  const afterCancel = data(await admin.from('tasks').select('id').eq('owner_id', user.id));
  assert.equal(afterCancel.length, 0, 'cancelling a proposal must leave zero tasks');

  // 3. Explicit inline Add Task commits the exact previewed task and refreshes Tasks cache
  const confirmedTitle = 'Confirmed AI Task ' + randomUUID().slice(0, 6);
  await composer.fill(`Ajoute une tâche ${confirmedTitle} pour 2026-12-21 priorité haute`);
  await page.getByLabel('Send message').click();
  await expect(page.getByRole('button', { name: 'Add Task', exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Add Task', exact: true }).first().click();
  await expect(page.getByText('Applied').first()).toBeVisible();

  await navLink('Tasks').click();
  await page.waitForURL(app + '/tasks');
  await expect(page.getByText(confirmedTitle, { exact: true }).first()).toBeVisible();
  assert.deepEqual(errors, []);
});
