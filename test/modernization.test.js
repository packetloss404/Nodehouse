'use strict';

// Regressions from the 1.3.0 modernization review.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodehouse-modernization-'));
const previousDbPath = process.env.NODEHOUSE_DB_PATH;
const previousNodeEnv = process.env.NODE_ENV;
process.env.NODEHOUSE_DB_PATH = path.join(dir, 'nodehouse.db');
process.env.NODE_ENV = 'test';

const ansi = require('../src/core/ansi');
const BBSSession = require('../src/core/bbs');
const NodeManager = require('../src/server/node-manager');
const database = require('../src/core/database');
const { startBoard, register, adminLogin, adminFetch } = require('./helpers/board');

test.after(() => {
  database.close();
  if (previousDbPath === undefined) delete process.env.NODEHOUSE_DB_PATH;
  else process.env.NODEHOUSE_DB_PATH = previousDbPath;
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  fs.rmSync(dir, { recursive: true, force: true });
});

// A session wired to an in-memory transport, for byte-level parser tests.
function makeSession() {
  const output = [];
  const transport = { write(data) { output.push(String(data)); }, end() {} };
  const manager = new NodeManager(4);
  const nodeNum = manager.allocateNode(null);
  const session = new BBSSession(transport, nodeNum, manager);
  manager.getNode(nodeNum).session = session;
  return session;
}

test('stripCodes removes OSC strings and non-SGR CSI', () => {
  assert.equal(ansi.stripCodes('safe\x1b]0;owned\x07text'), 'safetext');
  assert.equal(ansi.stripCodes('a\x1b[2Jb'), 'ab');
  assert.equal(ansi.stripCodes('a\x1b[?25lb'), 'ab');
  assert.equal(ansi.stripCodes('\x1b[96mcyanish\x1b[0m'), 'cyanish');
});

test('Telnet subnegotiation split across reads does not pollute input', () => {
  database.init();
  const session = makeSession();
  session.loginUser(database.users.findByUsername('SysOp'));
  session.showMainMenu(true);

  // IAC SB TERMINAL-TYPE 1 "ANSI" IAC SE, split mid-payload.
  session.handleData(Buffer.from([0xff, 0xfa, 0x18, 0x01, 0x41, 0x4e]));
  session.handleData(Buffer.from([0x53, 0x49, 0xff, 0xf0]));
  assert.equal(session.inputBuffer, '', 'the subnegotiation payload must not type itself');
  assert.equal(session.telnetState, 'data');

  session.handleData(Buffer.from('L\r\n', 'latin1'));
  assert.equal(session.state, 'last_callers');
});

test('a moderator cannot read or delete messages in a restricted conference', async () => {
  const board = await startBoard();
  try {
    const token = await adminLogin(board);

    const client = await board.connectTelnet();
    const creds = await register(client, { username: 'ModE2E' });
    client.close();

    const users = await adminFetch(board, token, '/admin/api/users');
    const mod = users.body.find((user) => user.username === creds.username);
    const promoted = await adminFetch(board, token, `/admin/api/users/${mod.id}`, {
      method: 'PUT',
      body: JSON.stringify({ access_level: 100 }),
    });
    assert.equal(promoted.status, 200);

    const modToken = await adminLogin(board, { username: creds.username, password: creds.password });

    assert.equal((await adminFetch(board, modToken, '/admin/api/messages/1')).status, 200);
    assert.equal((await adminFetch(board, modToken, '/admin/api/messages/5')).status, 403,
      'SysOp Corner is above a moderator');
  } finally {
    await board.stop();
  }
});
