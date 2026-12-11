'use strict';

// File library extras: FILE_ID.DIZ extraction and tag-and-batch downloads.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startBoard, register, adminLogin, adminFetch } = require('../helpers/board');
const { createZip, readZip } = require('../../src/packets/archive');
const { extractDiz } = require('../../src/services/file-service');

test('FILE_ID.DIZ becomes the default description, bounded to 10x45', () => {
  const diz = Buffer.from(
    Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join('\r\n') + '\r\n' + 'x'.repeat(80),
    'latin1',
  );
  const archive = createZip([
    { name: 'FILE_ID.DIZ', data: diz },
    { name: 'PAYLOAD.TXT', data: 'body' },
  ]);
  const text = extractDiz(archive);
  const lines = text.split('\n');
  assert.equal(lines.length, 10, 'no more than ten lines');
  for (const line of lines) assert.ok(line.length <= 45, `line too wide: ${line}`);

  assert.equal(extractDiz(Buffer.from('not a zip')), '');
  assert.equal(extractDiz(createZip([{ name: 'OTHER.TXT', data: 'x' }])), '');
});

test('tagged files download as one bounded batch', async () => {
  const board = await startBoard();
  try {
    const client = await board.connectTelnet();
    await register(client, { username: 'BatchE2E' });
    const token = await adminLogin(board);

    const uploaded = [];
    await client.sendAndWait('F', /Area #: /);
    await client.sendAndWait('1', /Command: /);
    for (const name of ['one.txt', 'two.txt']) {
      await client.sendAndWait('U', /Upload filename: /);
      const mark = client.mark();
      await client.sendAndWait(name, /Press Enter to continue/);
      const path = client.since(mark).match(/\/transfers\/file\/upload\/\d+\/[A-Za-z0-9_-]+/)[0];
      await client.sendAndWait('', /Command: /);
      const posted = await board.fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: Buffer.from(`contents of ${name}\n`),
      });
      assert.equal(posted.status, 201);
      uploaded.push((await posted.json()).file);
    }

    for (const file of uploaded) {
      const approved = await adminFetch(board, token, `/admin/api/files/${file.id}/approve`, { method: 'POST' });
      assert.equal(approved.status, 200);
    }

    await client.sendAndWait(`T${uploaded[0].id}`, /Command: /);
    await client.sendAndWait(`T${uploaded[1].id}`, /Command: /);
    await client.sendAndWait('B', /Press Enter to continue/);
    const batchPath = client.text().match(/\/transfers\/file\/batch\/[A-Za-z0-9_-]+/)[0];

    const batch = await board.fetch(batchPath);
    assert.equal(batch.status, 200);
    const entries = readZip(Buffer.from(await batch.arrayBuffer()));
    assert.deepEqual([...entries.keys()].sort(), ['one.txt', 'two.txt']);

    const replay = await board.fetch(batchPath);
    assert.equal(replay.status, 404, 'a batch link works once');

    client.close();
  } finally {
    await board.stop();
  }
});
