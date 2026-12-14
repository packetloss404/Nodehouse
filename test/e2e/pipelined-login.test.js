'use strict';

// Scripted clients often send username and password in one write. Password
// verification is async, so those bytes must be buffered, not dropped.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startBoard } = require('../helpers/board');

test('a pipelined username and password still log in', async () => {
  const board = await startBoard();
  try {
    const client = await board.connectTelnet();
    await client.waitFor(/Username: /);
    await client.sendKey(Buffer.from(`SysOp\r\n${board.sysopPassword}\r\n`, 'latin1'));
    await client.waitFor(/SINCE YOUR LAST CALL/, { timeout: 8000 });
    client.close();
  } finally {
    await board.stop();
  }
});
