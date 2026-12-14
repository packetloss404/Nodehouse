'use strict';

// Real-browser coverage of the dial-in web terminal: the landing ritual, the
// WebSocket connection, the shared session engine, and a clean logoff.

const { test, expect } = require('@playwright/test');
const { startBoard } = require('../helpers/board');
const {
  readTerminal,
  countOccurrences,
  waitForTerminalText,
  waitForMoreOccurrences,
  typeLine,
  openTerminal,
  terminalLogin,
} = require('./support/terminal');

let board;

test.beforeAll(async () => {
  board = await startBoard();
});

test.afterAll(async () => {
  if (board) await board.stop();
});

test('the dial-in screen is a deliberate step before any session exists', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(board.baseUrl + '/');

  // The landing screen is the front door; no terminal and no session yet.
  await expect(page.locator('#dialin')).toBeVisible();
  await expect(page.locator('#dialinBtn')).toHaveText(/dial in/i);
  await expect(page.getByRole('button', { name: /dial in/i })).toBeEnabled();
  await expect(page.locator('#dialinHint')).toHaveText(/or type GUEST to look around/i);
  await expect(page.locator('#terminal-container')).toBeHidden();
  await expect(page.locator('#status')).toHaveText('Off hook');

  await page.locator('#dialinBtn').click();

  await expect(page.locator('#status')).toHaveText(
    'Connected — type GUEST to browse, NEW to register',
    { timeout: 20000 },
  );
  await expect(page.locator('#dialin')).toBeHidden();
  await expect(page.locator('#terminal-container')).toBeVisible();
  await expect(page.locator('#terminal .xterm')).toBeVisible();

  await waitForTerminalText(page, /THE NODEHOUSE/);
  await waitForTerminalText(page, /Username: /);
  expect(errors, `page errors: ${errors.join('; ')}`).toEqual([]);
});

test('the terminal works with the public CDN blocked', async ({ page }) => {
  const cdnRequests = [];
  await page.route(/cdn\.jsdelivr\.net/, (route) => {
    cdnRequests.push(route.request().url());
    return route.abort();
  });

  await openTerminal(page, board.baseUrl);
  await waitForTerminalText(page, /THE NODEHOUSE/);
  await waitForTerminalText(page, /Username: /);

  // Every asset came from this board; nothing reached for the internet.
  expect(cdnRequests).toEqual([]);
});

test('a caller can dial in, log in, navigate, and log off in the browser', async ({ page }) => {
  await openTerminal(page, board.baseUrl);
  await terminalLogin(page, 'SysOp', board.sysopPassword);

  expect(await readTerminal(page)).toMatch(/MAIN MENU/);
  expect(await readTerminal(page)).toMatch(/Message Conferences/);

  // Last Callers, then back to the main menu (a fresh main menu is rendered).
  await typeLine(page, 'L');
  await waitForTerminalText(page, /LAST CALLERS/);
  const menuPromptsBefore = await countOccurrences(page, /Main command \(/);
  await typeLine(page, '');
  await waitForMoreOccurrences(page, /Main command \(/, menuPromptsBefore);

  // Deliberate logoff shows the goodbye art and drops the carrier.
  await typeLine(page, 'G');
  await waitForTerminalText(page, /Thanks for calling The Nodehouse/);
  await expect(page.locator('#status')).toHaveText('NO CARRIER', { timeout: 20000 });
  await expect(page.locator('#redial')).toBeVisible();
});

test('redial reconnects after NO CARRIER without opening a second session', async ({ page }) => {
  await openTerminal(page, board.baseUrl);
  await terminalLogin(page, 'SysOp', board.sysopPassword);

  // Deliberate logoff drops the carrier.
  await typeLine(page, 'G');
  await waitForTerminalText(page, /Thanks for calling The Nodehouse/);
  await expect(page.locator('#status')).toHaveText('NO CARRIER', { timeout: 20000 });
  await expect(page.locator('#redial')).toBeVisible();

  // Redial returns to a fresh login prompt on the same terminal, focused.
  await page.locator('#redial').click();
  await expect(page.locator('#status')).toHaveText(/^Connected/, { timeout: 20000 });
  await waitForTerminalText(page, /Username: /);
  await expect(page.locator('#redial')).toBeHidden();
  await expect.poll(
    () => page.evaluate(() => Boolean(document.activeElement?.classList.contains('xterm-helper-textarea'))),
  ).toBe(true);
  await page.keyboard.type('GUEST', { delay: 5 });
  await page.keyboard.press('Enter');
  await waitForTerminalText(page, /Password: /);
});

test('the browser transport and the telnet transport share one session engine', async ({ page }) => {
  await openTerminal(page, board.baseUrl);
  await terminalLogin(page, 'SysOp', board.sysopPassword);

  // Who's Online should report at least this browser node.
  await typeLine(page, 'W');
  await waitForTerminalText(page, /Who's Online/i);
  expect(await readTerminal(page)).toMatch(/SysOp/);
});

test('dialing in focuses the terminal so typing reaches the board without clicking', async ({ page }) => {
  await page.goto(board.baseUrl + '/');
  await page.getByRole('button', { name: /dial in/i }).click();
  await expect(page.locator('#status')).toHaveText(/^Connected/, { timeout: 20000 });
  await waitForTerminalText(page, /Username: /);

  // The terminal exposes an accessible name and holds keyboard focus.
  const terminal = page.getByRole('application', {
    name: 'The Nodehouse terminal. Type GUEST to browse, NEW to register.',
  });
  await expect(terminal).toBeVisible();
  await expect(page.locator('.xterm-helper-textarea')).toHaveAttribute(
    'aria-label',
    'The Nodehouse terminal. Type GUEST to browse, NEW to register.',
  );
  await expect.poll(
    () => page.evaluate(() => Boolean(document.activeElement?.classList.contains('xterm-helper-textarea'))),
  ).toBe(true);

  // No click on the terminal: keyboard input goes straight to the server.
  await page.keyboard.type('GUEST', { delay: 5 });
  await page.keyboard.press('Enter');
  await waitForTerminalText(page, /Password: /);
  expect(await readTerminal(page)).toMatch(/Username: /);
});

test('narrow viewports fit 80 columns or show the rotate notice', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTerminal(page, board.baseUrl);
  await waitForTerminalText(page, /Username: /);

  const metrics = await page.evaluate(() => ({
    cols: term.cols,
    fontSize: term.options.fontSize,
    noticeVisible: !document.getElementById('rotateNotice').hidden,
  }));
  if (metrics.cols < 80) {
    expect(metrics.fontSize).toBe(8);
    expect(metrics.noticeVisible).toBe(true);
    await expect(page.locator('#rotateNotice')).toHaveText('Rotate to landscape — this board needs 80 columns');
  } else {
    expect(metrics.fontSize).toBeGreaterThanOrEqual(8);
    expect(metrics.noticeVisible).toBe(false);
  }
});
