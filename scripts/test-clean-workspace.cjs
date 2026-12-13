const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { chromium, expect } = require('playwright/test');
const { createClient } = require('@supabase/supabase-js');

const app = 'http://127.0.0.1:' + Number(process.env.GETSTUDY_TEST_PORT ?? 3100);
const api = 'http://127.0.0.1:55421';
function data({ data, error }) {
  if (error) throw error;
  return data;
}

async function workspace(t) {
  const status = JSON.parse(execFileSync(process.env.SUPABASE_CLI || 'supabase', ['status', '-o', 'json'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
  assert.equal(status.API_URL, api);
  const admin = createClient(api, status.SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const email = 'ui-' + randomUUID() + '@example.com';
  const password = randomUUID() + '!9Q';
  const { user } = data(await admin.auth.admin.createUser({ email, password, email_confirm: true }));
  t.after(async () => {
    const rows = data(await admin.from('documents').select('storage_path').eq('owner_id', user.id));
    if (rows.length) data(await admin.storage.from('study-documents').remove(rows.map(row => row.storage_path)));
    data(await admin.auth.admin.deleteUser(user.id));
  });
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/assistant')) errors.push('Unexpected assistant request');
    if (url.pathname.startsWith('/rest/v1/')) assert.equal(url.origin, api);
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const noAssistant = async () => {
    await expect(page.getByRole('button', { name: /assistant|^AI$|ask AI|AI suggest/i })).toHaveCount(0);
  };
  page.setDefaultTimeout(15000);
  await page.goto(app + '/dashboard');
  await page.waitForURL(app + '/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await button('Sign in').click();
  await page.waitForURL(app + '/dashboard');
  await expect(button('Subjects')).toBeVisible({ timeout: 20000 });
  await noAssistant();
  return { page, admin, user, button, errors, noAssistant };
}

test('signed-in navigation, personal data and mobile controls', async (t) => {
  const { page, button, errors, noAssistant } = await workspace(t);
  await button('New Task').first().click();
  const dialog = page.getByRole('dialog', { name: 'Add New Task' });
  const title = 'Réviser la démonstration';
  await dialog.getByPlaceholder(/Task title/).fill(title);
  await button('Checklist').click();
  await dialog.getByLabel('Checklist step 1').fill('Lire le chapitre');
  await dialog.getByRole('button', { name: 'Create Task', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
  await button('Tasks').click();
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
    await button(label).first().click();
    await page.waitForURL(app + '/' + label.toLowerCase());
    await expect(page.locator('main h1, main h2').first()).toBeVisible();
    await noAssistant();
  }
  for (const width of [1024, 768, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await noAssistant();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  }
  await button('Open navigation menu').click();
  await expect(page.getByRole('dialog', { name: 'Navigation' })).toBeVisible();
  await noAssistant();
  await page.keyboard.press('Escape');
  await button('Overview').click();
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
  const { page, button, errors } = await workspace(t);
  await page.getByRole('button', { name: /No classes today/ }).click();
  await expect(page).toHaveURL(app + '/calendar');
  await button('Subjects').click();
  await button('New Subject').first().click();
  await page.getByLabel('Subject name', { exact: true }).fill('Analyse');
  await page.getByRole('dialog').getByRole('button', { name: 'Details', exact: true }).click();
  await page.getByLabel('Subject color').fill('#2388aa');
  await button('Add subject').click();
  await expect(page.getByText('Analyse', { exact: true }).first()).toBeVisible();
  await button('Calendar').click();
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
  await expect(page.getByText(title + ' II', { exact: true })).toBeVisible();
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
  await page.getByText('More session details').click();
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
  await button('New Session').click();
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
  const { page, button, admin, user, errors } = await workspace(t);
  await button('Documents').click();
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
  await expect(page.getByText(title, { exact: true })).toHaveCount(0);
  assert.deepEqual(await registrations(), []);
  assert.deepEqual(errors, []);
});

test('manual flashcards retain review progress, edits, notes, and cross-device sync only for the signed-in account', async (t) => {
  const { page, button, admin, errors } = await workspace(t);
  await button('Flashcards').click();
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
  await button('Finish Session').click();
  await expect(page.getByText('Session complete', { exact: true })).toBeVisible();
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
  await expect(page.getByText(editedTitle, { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(editedTitle, { exact: true })).toHaveCount(0);

  // Create one more card to prove account isolation against a second signed-in user
  await button('New Card').first().click();
  await page.locator('#card-front').fill(title);
  await page.locator('#card-back').fill('cosinus');
  await button('Save Flashcard').click();
  await expect(page.getByText(title, { exact: true })).toBeVisible();

  await button('Settings').first().click();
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
  await button('Flashcards').click();
  await expect(page.getByRole('button', { name: /Study Due.*0/ })).toBeDisabled();
  await expect(page.getByText(title, { exact: true })).toHaveCount(0);
  assert.deepEqual(errors, []);
});

test('dashboard notifications open saved account preferences without an assistant entry', async (t) => {
  const { page, button, noAssistant, errors } = await workspace(t);
  await button('Notifications').click();
  await button('Open Full Notifications Screen').click();
  await page.waitForURL(app + '/notifications');
  await noAssistant();
  await button('Notification settings').click();
  const option = page.getByRole('switch', { name: 'Morning of Exam' });
  await expect(option).toHaveAttribute('aria-checked', 'true');
  await noAssistant();
  await option.click();
  await button('Save Preferences').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload();
  await expect(option).toHaveAttribute('aria-checked', 'false');
  assert.deepEqual(errors, []);
});
