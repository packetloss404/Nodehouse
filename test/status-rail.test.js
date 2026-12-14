'use strict';

// Row-25 status rail contracts:
//  - login sets the 24-row scroll region and targets row 25 with save/restore,
//  - every screen clear re-emits the rail without moving the cursor,
//  - the flattened stream keeps the rail on its own <=80-column line,
//  - short terminals and the explicit disable switch suppress it,
//  - disconnect resets the scroll region.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodehouse-rail-'));
const testDbPath = path.join(testDir, 'nodehouse.db');
const originalNodeEnv = process.env.NODE_ENV;
process.env.NODEHOUSE_DB_PATH = testDbPath;
process.env.NODE_ENV = 'test';

const database = require('../src/core/database');
const BBSSession = require('../src/core/bbs');
const NodeManager = require('../src/server/node-manager');
const ansi = require('../src/core/ansi');

let db;

test.after(() => {
  if (db && db.open) db.close();
  delete process.env.NODEHOUSE_DB_PATH;
  delete process.env.NODEHOUSE_TERMINAL_ROWS;
  delete process.env.NODEHOUSE_STATUS_RAIL;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  fs.rmSync(testDir, { recursive: true, force: true });
});

function createSession(security = {}) {
  const output = [];
  const transport = {
    write(data) { output.push(data); },
    end() {},
  };
  const nodeManager = new NodeManager(8);
  const nodeNum = nodeManager.allocateNode(null);
  const session = new BBSSession(transport, nodeNum, nodeManager, security);
  nodeManager.nodes.get(nodeNum).session = session;
  return { session, output };
}

const ROW_25 = /\x1b\[s\x1b\[25;1H\x1b\[2K/;
const ROW_25_ANY = /\x1b\[s(?:\r\n)?\x1b\[25;1H\x1b\[2K/;

test('login sets the scroll region and rails target row 25 inside 80 columns', () => {
  if (!db || !db.open) db = database.init();
  const { session, output } = createSession({ rows: 30 });
  session.loginUser(database.users.findByUsername('SysOp'));

  const raw = output.join('');
  assert.match(raw, /\x1b\[1;24r/, 'login should set the 24-row scrolling region');
  assert.match(raw, ROW_25_ANY, 'the rail should be drawn at row 25');

  // A prompt write emits the canonical sequence and keeps a newline boundary:
  // flattened, the rail is its own line.
  const mark = output.length;
  session.prompt('Main> ');
  const promptRaw = output.slice(mark).join('');
  assert.match(promptRaw, ROW_25, 'the prompt rail sequence should save, target row 25, clear, draw, restore');
  assert.match(promptRaw, /\x1b\[25;1H\x1b\[2K.*?\x1b\[u/);
  const flattened = ansi.stripCodes(promptRaw);
  const railLine = flattened.split(/\r?\n/).find((line) => line.includes('| Mail '));
  assert.ok(railLine, 'expected a rail line in the flattened prompt output');
  assert.match(railLine, /^ N\d+ \| SysOp \| Mail \d+ \| New \d+ \| [A-Z]+ \| \d{2}:\d{2}/);
  assert.ok([...railLine].length <= 80, `rail too wide: ${railLine}`);
  assert.doesNotMatch(flattened, /N\d+ \| SysOp.*Main> /, 'rail must not merge with the prompt');
  assert.match(flattened, /\r?\n    Main> /);
});

test('every screen clear re-emits the rail without disturbing the cursor', () => {
  if (!db || !db.open) db = database.init();
  const { session, output } = createSession({ rows: 30 });
  session.loginUser(database.users.findByUsername('SysOp'));

  const before = output.length;
  session.showMainMenu(true);
  const raw = output.slice(before).join('');
  const clearAt = raw.indexOf('\x1b[2J');
  const railAt = raw.indexOf('\x1b[25;1H', clearAt);
  assert.ok(clearAt >= 0, 'main menu should clear the screen');
  assert.ok(railAt > clearAt, 'a rail redraw should follow the screen clear');
  assert.match(raw, ROW_25_ANY);

  // Overlay draws wrap CRLF inside save/restore so the cursor returns exactly
  // where the content left it, while flattened output keeps the rail separate.
  const overlay = ansi.railOverlay({ nodeNum: 1, username: 'SysOp', unreadMail: 0, unreadMessages: 0 });
  assert.match(overlay, /^\x1b\[s\r\n\x1b\[25;1H\x1b\[2K/);
  assert.match(overlay, /\r\n\x1b\[u$/);
  const overlayLines = ansi.stripCodes(overlay).split(/\r?\n/);
  assert.equal(overlayLines[0], '', 'leading boundary should start a new line');
  assert.match(overlayLines[1], /^ N1 \| SysOp/);
  assert.ok([...overlayLines[1]].length <= 80);

  // Every flattened rail line stays within 80 columns and stands alone.
  const lines = ansi.stripCodes(output.join('')).split(/\r?\n/);
  const railLines = lines.filter((line) => /\| Mail \d+ \| New \d+ \|/.test(line));
  assert.ok(railLines.length >= 2);
  for (const line of railLines) {
    assert.ok([...line].length <= 80, `rail exceeds 80 columns: ${line}`);
    assert.match(line, /^ N\d+ \| SysOp \| Mail \d+ \| New \d+ \| [A-Z]+ \| \d{2}:\d{2} +\s*$/);
  }
});

test('short terminals and the disable switch suppress the rail and its region', () => {
  if (!db || !db.open) db = database.init();
  const short = createSession({ rows: 24 });
  short.session.loginUser(database.users.findByUsername('SysOp'));
  const shortRaw = short.output.join('');
  assert.doesNotMatch(shortRaw, /\x1b\[25;1H/, 'a 24-row terminal has no row 25');
  assert.doesNotMatch(shortRaw, /\x1b\[1;24r/);
  assert.doesNotMatch(ansi.stripCodes(shortRaw), /\| Mail \d+ \| New \d+ \|/);

  process.env.NODEHOUSE_STATUS_RAIL = '0';
  try {
    const disabled = createSession({ rows: 40 });
    disabled.session.loginUser(database.users.findByUsername('SysOp'));
    const disabledRaw = disabled.output.join('');
    assert.doesNotMatch(disabledRaw, /\x1b\[25;1H/);
    assert.doesNotMatch(disabledRaw, /\x1b\[1;24r/);
  } finally {
    delete process.env.NODEHOUSE_STATUS_RAIL;
  }

  process.env.NODEHOUSE_TERMINAL_ROWS = '24';
  try {
    const envShort = createSession();
    envShort.session.loginUser(database.users.findByUsername('SysOp'));
    assert.doesNotMatch(envShort.output.join(''), /\x1b\[25;1H/);
  } finally {
    delete process.env.NODEHOUSE_TERMINAL_ROWS;
  }
});

test('disconnect resets the scroll region', () => {
  if (!db || !db.open) db = database.init();
  const { session, output } = createSession({ rows: 30 });
  session.loginUser(database.users.findByUsername('SysOp'));
  const mark = output.length;
  session.disconnect();
  const raw = output.slice(mark).join('');
  assert.match(raw, /\x1b\[r/, 'disconnect should restore the full-screen scroll region');
  assert.doesNotMatch(raw, /\x1b\[25;1H/, 'no rail redraw after disconnect');
});
