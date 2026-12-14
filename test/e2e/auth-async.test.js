'use strict';

// Authentication paths that now hash and verify asynchronously: Telnet login,
// new-caller registration, and the admin REST login.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startBoard, register, login, adminLogin } = require('../helpers/board');

let board;

test.before(async () => {
  board = await startBoard();
});

test.after(async () => {
  if (board) await board.stop();
});

async function continueFromLogonSummary(client) {
  const afterSummary = client.mark();
  await client.send('');
  await client.waitFor(/Message of the Day|Main command \(|\bMain> /, { timeout: 12000, from: afterSummary });
  if (/Message of the Day/.test(client.since(afterSummary))) {
    const afterMotd = client.mark();
    await client.send('');
    await client.waitFor(/Main command \(|\bMain> /, { timeout: 12000, from: afterMotd });
  }
}

test('Telnet login survives a bad password and then succeeds asynchronously', async () => {
  const client = await board.connectTelnet();
  try {
    await client.waitFor(/Username: /, { timeout: 12000 });
    await client.sendAndWait('SysOp', /Password: /, { timeout: 12000 });
    await client.sendAndWait('definitely-wrong', /Invalid username or password/, { timeout: 12000 });
    await client.sendAndWait('SysOp', /Password: /, { timeout: 12000 });
    await client.sendAndWait(board.sysopPassword, /SINCE YOUR LAST CALL/, { timeout: 12000 });
    await continueFromLogonSummary(client);
    assert.match(client.text(), /Main command \(|\bMain> /);
  } finally {
    client.close();
  }
});

test('new registration hashes asynchronously and the new caller can sign in', async () => {
  const client = await board.connectTelnet();
  let credentials;
  try {
    credentials = await register(client, { username: 'AsyncE2E' });
    assert.match(client.text(), /SINCE YOUR LAST CALL/);
  } finally {
    client.close();
  }

  const returning = await board.connectTelnet();
  try {
    await login(returning, { username: credentials.username, password: credentials.password });
    assert.match(returning.text(), /Main command \(|\bMain> /);
  } finally {
    returning.close();
  }
});

test('admin login verifies asynchronously and still rejects a bad password', async () => {
  const token = await adminLogin(board);
  assert.ok(token);

  const rejected = await board.fetchJson('/admin/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'SysOp', password: 'definitely-wrong' }),
  });
  assert.equal(rejected.status, 401);
});
