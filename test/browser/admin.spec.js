'use strict';

// Real-browser coverage of the SysOp control desk (single-page admin app).

const { test, expect } = require('@playwright/test');
const { startBoard, login: telnetLogin, register, adminLogin, adminFetch } = require('../helpers/board');

let board;

test.beforeAll(async () => {
  board = await startBoard();
});

test.afterAll(async () => {
  if (board) await board.stop();
});

async function loginToPanel(page) {
  await page.goto(board.baseUrl + '/admin');
  await expect(page.locator('#loginScreen')).toBeVisible();
  await page.fill('#loginUser', 'SysOp');
  await page.fill('#loginPass', board.sysopPassword);
  await page.getByRole('button', { name: 'Login' }).click();
  await expect(page.locator('#admin')).toBeVisible();
}

function nav(page, label) {
  return page.locator('.nav button', { hasText: label });
}

test('the panel rejects a bad password and accepts the SysOp', async ({ page }) => {
  await page.goto(board.baseUrl + '/admin');
  await expect(page.locator('#loginForm')).toBeVisible();
  await expect(page.locator('label[for="loginUser"]')).toBeVisible();
  await expect(page.locator('label[for="loginPass"]')).toBeVisible();
  await expect(page.locator('#loginUser')).toHaveAttribute('autocomplete', 'username');
  await expect(page.locator('#loginPass')).toHaveAttribute('autocomplete', 'current-password');
  await page.fill('#loginUser', 'SysOp');
  await page.fill('#loginPass', 'definitely-not-the-password');
  await page.getByRole('button', { name: 'Login' }).click();
  await expect(page.locator('#loginError')).toContainText(/Invalid credentials|failed/i);
  await expect(page.locator('#admin')).toBeHidden();

  // Pressing Enter in a field submits the login form.
  await page.fill('#loginPass', board.sysopPassword);
  await page.locator('#loginPass').press('Enter');
  await expect(page.locator('#admin')).toBeVisible();
  await expect(page.locator('#headerActor')).toContainText('SysOp');
  await expect(page.locator('#headerActor')).toContainText(/SysOp/i);
});

test('dashboard, users, messages, nodes, and control desk render live data', async ({ page }) => {
  // A real Telnet call must show up on the dashboard call log.
  const telnet = await board.connectTelnet();
  await telnetLogin(telnet, { username: 'SysOp', password: board.sysopPassword });
  await telnet.send('G');
  telnet.close();

  await loginToPanel(page);

  const stats = page.locator('#statsGrid');
  await expect(stats).toContainText('Users');
  await expect(stats).toContainText('Messages');
  await expect(stats).toContainText('Total Calls');
  await expect(stats).toContainText('Nodes Online');
  await expect(page.locator('#recentCalls')).toContainText('SysOp');

  await nav(page, 'Users').click();
  await expect(page.locator('#usersTable')).toContainText('SysOp');

  await nav(page, 'Messages').click();
  await expect(page.locator('#msgBaseSelect')).toBeVisible();
  await expect(page.locator('#messagesTable')).toContainText('Welcome');

  await nav(page, 'Nodes').click();
  await expect(page.locator('#nodesTable')).toContainText('Node');

  await nav(page, 'Control Desk').click();
  await expect(page.locator('#systemStatus')).toContainText('Database');
  await expect(page.locator('#auditTable')).toBeVisible();
});

test('a SysOp can create, toggle, and delete a bulletin from the panel', async ({ page }) => {
  page.on('dialog', (dialog) => dialog.accept());
  await loginToPanel(page);
  await nav(page, 'Bulletins').click();

  const title = 'E2E Bulletin ' + Date.now();
  await page.fill('#bulTitle', title);
  await page.fill('#bulBody', 'Created by the real-browser test suite.');
  await page.getByRole('button', { name: 'Add Bulletin' }).click();

  const row = page.locator('#bulletinsTable tr', { hasText: title });
  await expect(row).toHaveCount(1);

  await row.getByRole('button', { name: 'Toggle' }).click();
  await expect(page.locator('#bulletinsTable tr', { hasText: title })).toHaveCount(1);

  await page.locator('#bulletinsTable tr', { hasText: title }).getByRole('button', { name: 'Del' }).click();
  await expect(page.locator('#bulletinsTable tr', { hasText: title })).toHaveCount(0);
});

test('a moderator sees an access error (not an empty table) on Users', async ({ page }) => {
  const username = 'Mod' + Date.now().toString().slice(-6);
  const client = await board.connectTelnet();
  let creds;
  try {
    creds = await register(client, { username });
  } finally {
    client.close();
  }

  const sysopToken = await adminLogin(board);
  const users = await adminFetch(board, sysopToken, '/admin/api/users');
  expect(users.status).toBe(200);
  const target = users.body.find((u) => u.username === creds.username);
  expect(target).toBeTruthy();
  const promoted = await adminFetch(board, sysopToken, `/admin/api/users/${target.id}`, {
    method: 'PUT',
    body: JSON.stringify({ access_level: 100 }),
  });
  expect(promoted.status).toBe(200);

  await page.goto(board.baseUrl + '/admin');
  await page.fill('#loginUser', creds.username);
  await page.fill('#loginPass', creds.password);
  await page.getByRole('button', { name: 'Login' }).click();
  await expect(page.locator('#admin')).toBeVisible();

  await expect(page.locator('#headerActor')).toContainText(creds.username);
  await expect(page.locator('#headerActor')).toContainText(/Moderator/i);
  await expect(nav(page, 'Users')).toBeHidden();
  await expect(nav(page, 'Maintenance')).toBeHidden();
  await expect(nav(page, 'Files')).toBeVisible();

  // Force-open the panel (as a stale bookmark or direct call would) and make
  // sure the 403 is surfaced inline instead of rendering an empty table.
  await page.evaluate(() => showPanel('users'));
  await expect(page.locator('#panel-users')).toBeVisible();
  await expect(page.locator('#error-users')).toBeVisible();
  await expect(page.locator('#error-users')).toContainText(/Insufficient access/i);
  await expect(page.locator('#usersTable')).not.toContainText('GUEST');
});

test('the Files queue lists a pending upload and approves it', async ({ page }) => {
  const username = 'Uploader' + Date.now().toString().slice(-5);
  const filename = 'queue-' + Date.now() + '.txt';
  const client = await board.connectTelnet();
  let uploadPath;
  try {
    await register(client, { username });
    await client.sendAndWait('F', /Area #: /);
    await client.sendAndWait('1', /Command: /);
    await client.sendAndWait('U', /Upload filename: /);
    const mark = client.mark();
    await client.sendAndWait(filename, /Press Enter to continue/);
    const match = client.since(mark).match(/\/transfers\/file\/upload\/\d+\/[A-Za-z0-9_-]+/);
    expect(match).toBeTruthy();
    uploadPath = match[0];
    await client.sendAndWait('', /Command: /);
  } finally {
    client.close();
  }
  const posted = await board.fetch(uploadPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('pending file body'),
  });
  expect(posted.status).toBe(201);

  await loginToPanel(page);
  await expect(page.locator('#headerActor')).toContainText(/SysOp/i);
  await nav(page, 'Files').click();
  const row = page.locator('#filesTable tr', { hasText: filename });
  await expect(row).toHaveCount(1);
  await row.getByRole('button', { name: 'Approve' }).click();
  await expect(page.locator('#filesTable tr', { hasText: filename })).toHaveCount(0);
});
