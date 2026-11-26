const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { chromium, expect } = require('playwright/test');
const { createClient } = require('@supabase/supabase-js');

const app = 'http://127.0.0.1:' + Number(process.env.GETSTUDY_TEST_PORT ?? 3100);
const localApi = 'http://127.0.0.1:55421';
const options = { auth: { persistSession: false, autoRefreshToken: false } };

function data({ data, error }) {
  if (error) throw new Error(error.message);
  return data;
}

async function signIn(page, { email, password }) {
  await page.goto(app + '/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(app + '/dashboard');
  await page.getByRole('button', { name: 'Subjects', exact: true }).click();
  await page.waitForURL(app + '/subjects');
}

test('large curriculum, on-demand chapters, mastery and shared task picker', async (t) => {
  const status = JSON.parse(execFileSync(process.env.SUPABASE_CLI || 'supabase', ['status', '-o', 'json'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
  assert.equal(status.API_URL, localApi);
  const admin = createClient(localApi, status.SERVICE_ROLE_KEY, options);
  async function student() {
    const email = 'curriculum-' + randomUUID() + '@example.com';
    const password = 'Local-' + randomUUID() + '-7!';
    const { user } = data(await admin.auth.admin.createUser({ email, password, email_confirm: true }));
    t.after(async () => { data(await admin.auth.admin.deleteUser(user.id)); });
    const client = createClient(localApi, status.PUBLISHABLE_KEY, options);
    data(await client.auth.signInWithPassword({ email, password }));
    return { email, password, client };
  }
  const owner = await student();
  const other = await student();
  const subjects = Array.from({ length: 1001 }, (_, i) => ({
    name: 'Curriculum fixture ' + String(i).padStart(4, '0'), color: '#06b6d4',
  }));
  const boundaryName = 'Curriculum fixture 0499 ("quotes", \\)';
  subjects[499].name = subjects[500].name = boundaryName;
  for (let i = 0; i < subjects.length; i += 500) {
    data(await owner.client.from('subjects').insert(subjects.slice(i, i + 500)));
  }
  const first = data(await owner.client.from('subjects').select('id').eq('name', subjects[0].name).single()).id;
  const lastName = 'Zulu final subject';
  const last = data(await owner.client.from('subjects').insert({ name: lastName, color: '#22c55e' }).select('id').single()).id;
  const literal = '*_% (proof), "quotes"';
  const passage = 'A lecture note comparing two approaches to integration. '.repeat(74).trim();
  const chapters = Array.from({ length: 26 }, (_, i) => ({
    subject_id: first, number: i + 1, title: 'Paged chapter ' + (i + 1), level: 'not_started', difficulty: 'easy',
  }));
  chapters.push({ subject_id: last, number: 103, title: 'Beyond cap chapter', description: literal + ' ' + passage, level: 'mastered', difficulty: 'hard' });
  data(await owner.client.from('chapters').insert(chapters));

  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const chapterRequests = [];
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === '/rest/v1/chapters') {
      chapterRequests.push(url.searchParams.get('subject_id')?.replace(/^eq\./, ''));
    } else if (request.method() === 'POST' && url.pathname === '/rest/v1/rpc/list_curriculum_chapters') {
      chapterRequests.push(request.postDataJSON().p_subject_id);
    }
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const heading = (name) => page.getByRole('heading', { name, exact: true });
  const accordion = (name) => page.getByRole('button').filter({ has: heading(name) });
  const mastery = (ready, total) => page.getByText(ready + ' of ' + total + ' chapters exam-ready', { exact: false });

  await page.route('**/rest/v1/rpc/get_curriculum_subjects', (route) => route.fulfill({
    status: 400, contentType: 'application/json', body: JSON.stringify({ message: 'Temporary summary failure' }),
  }), { times: 1 });
  await signIn(page, owner);
  await expect(page.getByRole('alert').filter({ hasText: 'Could not load the curriculum' })).toBeVisible();
  await expect(page.locator('#cta-new-chapter')).toBeDisabled();
  await button('Retry').click();
  await expect(mastery(1, 27)).toBeVisible();
  await expect(page.getByText('1002 subjects', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Curriculum fixture \d+/ })).toHaveCount(25);
  const subjectPages = page.getByRole('navigation', { name: 'Subject pages', exact: true });
  await subjectPages.getByRole('button', { name: 'Next' }).click();
  await expect(heading(subjects[25].name)).toBeVisible();
  await subjectPages.getByRole('button', { name: 'Previous' }).click();
  assert.deepEqual(chapterRequests, []);

  await accordion(subjects[0].name).press('Enter');
  await expect(heading('Paged chapter 1')).toBeVisible();
  const chapterPages = page.getByRole('navigation', { name: 'Chapter pages for ' + subjects[0].name });
  await chapterPages.getByRole('button', { name: 'Next' }).click();
  await expect(heading('Paged chapter 26')).toBeVisible();
  await expect(heading('Paged chapter 1')).toHaveCount(0);
  assert(chapterRequests.length >= 2 && chapterRequests.every((id) => id === first));

  const search = page.getByPlaceholder('Search chapters, theorems, formulas, or subjects...');
  await search.fill('zulu final');
  await expect(heading(lastName)).toBeVisible();
  await expect(heading(subjects[0].name)).toHaveCount(0);
  await Promise.all([
    page.waitForResponse((response) => {
      if (!new URL(response.url()).pathname.endsWith('/get_curriculum_subjects')) return false;
      const args = response.request().postDataJSON();
      return args?.p_search === literal && args.p_subject_ids.includes(last);
    }),
    search.fill(literal),
  ]);
  await accordion(lastName).click();
  await expect(heading('Beyond cap chapter')).toBeVisible();
  assert(chapterRequests.includes(last));

  await accordion(lastName).click();
  await search.fill(passage);
  assert.equal((await search.inputValue()).length, passage.length, 'Pasting a passage must preserve the entire query');
  await expect(heading(lastName)).toBeVisible();
  await accordion(lastName).click();
  await expect(heading('Beyond cap chapter')).toBeVisible();
  await page.reload();
  await expect(search).toHaveValue(passage);
  await accordion(lastName).click();
  await expect(heading('Beyond cap chapter')).toBeVisible();

  const addChapter = button('Add Chapter to ' + lastName);
  const dialog = page.getByRole('dialog', { name: 'Add Chapter', exact: true });
  await addChapter.click();
  await expect(dialog.getByRole('spinbutton')).toHaveValue('104');
  await dialog.getByPlaceholder(/Séries Entières/).fill('Saved from curriculum');
  await dialog.getByRole('button', { name: 'Add Chapter', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(mastery(1, 28)).toBeVisible();
  const saved = data(await owner.client.from('chapters').select('number,subject_id').eq('title', 'Saved from curriculum').single());
  assert.deepEqual(saved, { number: 104, subject_id: last });
  await addChapter.click();
  await expect(dialog.getByRole('spinbutton')).toHaveValue('105');
  await page.keyboard.press('Escape');

  const changeLevel = page.getByTitle('Click to change chapter level', { exact: true });
  await changeLevel.click();
  await button('Beginner Learning concepts').click();
  await expect(mastery(0, 28)).toBeVisible();
  await expect(changeLevel).toHaveText('Beginner');
  assert.equal(data(await owner.client.from('chapters').select('level').eq('subject_id', last).eq('number', 103).single()).level, 'beginner');

  await button('Tasks').click();
  await button('New Task').first().click();
  const task = page.getByRole('dialog', { name: 'Add New Task', exact: true });
  await task.getByPlaceholder(/Task title/).fill('Task on late subject');
  await task.getByRole('button', { name: 'No subject', exact: true }).click();
  await expect(task.getByRole('button', { name: boundaryName, exact: true })).toHaveCount(2);
  await task.getByRole('button', { name: lastName, exact: true }).click();
  await task.getByRole('button', { name: 'Create Task', exact: true }).click();
  await expect(task).toHaveCount(0);
  assert.equal(data(await owner.client.from('tasks').select('subject_id').eq('title', 'Task on late subject').single()).subject_id, last);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/rest/v1/rpc/list_curriculum_chapters', (route) => route.fulfill({
    status: 400, contentType: 'application/json', body: JSON.stringify({ message: 'Temporary chapter failure' }),
  }), { times: 1 });
  const filters = new URLSearchParams({ subject: last, level: 'in_progress', difficulty: 'hard', q: literal });
  await page.goto(app + '/subjects?' + filters);
  const chapterError = page.getByRole('alert').filter({ hasText: 'Could not load chapters' });
  await chapterError.getByRole('button', { name: 'Retry' }).click();
  await expect(heading('Beyond cap chapter')).toBeVisible();
  await expect(heading('Saved from curriculum')).toHaveCount(0);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  assert.deepEqual(data(await other.client.rpc('get_curriculum_subjects', { p_subject_ids: [first, last] })), []);
  assert.deepEqual(data(await other.client.from('chapters').select('id').eq('subject_id', last)), []);
  assert.deepEqual(errors, []);
});
