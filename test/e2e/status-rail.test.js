'use strict';

// The status rail prints as the last line before every prompt: node, caller,
// mail, new, mode and the clock, never wider than the terminal.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startBoard, login } = require('../helpers/board');

test('the rail appears before prompts and stays inside 80 columns', async () => {
  const board = await startBoard();
  try {
    const client = await board.connectTelnet();
    await login(client, { username: 'SysOp', password: board.sysopPassword });

    const rail = /N\d+ \| SysOp \| Mail \d+ \| New \d+ \| [A-Z]+ \| \d{2}:\d{2}/;
    assert.match(client.text(), rail);

    const from = client.mark();
    await client.sendAndWait('M', /Conference #:/);
    assert.match(client.since(from), rail, 'the rail should reappear on a new screen');

    await client.sendAndWait('Q', /Main command \(/);
    const lines = client.text().split(/\r?\n/).filter((line) => line.includes('|'));
    assert.ok(lines.length > 0);
    for (const line of lines) assert.ok([...line].length <= 80, `rail too wide: ${line}`);

    client.close();
  } finally {
    await board.stop();
  }
});
