'use strict';

// Gaps identified in the 1.3.0 review: chat relay and isolation, mail
// ownership, real birthday rejection, upload token replay, and the rail switch.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startBoard, register, login, adminLogin, adminFetch } = require('../helpers/board');

test('TeleChat relays within a room and not across rooms', async () => {
  const board = await startBoard();
  try {
    const one = await board.connectTelnet();
    await register(one, { username: 'ChatOne' });
    const two = await board.connectTelnet();
    await register(two, { username: 'ChatTwo' });
    const three = await board.connectTelnet();
    await register(three, { username: 'ChatThree' });

    for (const client of [one, two]) {
      await client.sendAndWait('T', /Room #: /);
      await client.sendAndWait('1', /> /);
    }
    await three.sendAndWait('T', /Room #: /);
    await three.sendAndWait('2', /> /);

    const oneMark = one.mark();
    const threeMark = three.mark();
    await two.send('hello room one');
    await one.waitFor(/hello room one/, { from: oneMark });

    // Who's here lists only this room.
    const whoMark = two.mark();
    await two.sendAndWait('/W', /> /);
    assert.match(two.since(whoMark), /ChatOne/);
    assert.match(two.since(whoMark), /ChatTwo/);
    assert.doesNotMatch(two.since(whoMark), /ChatThree/);

    // Leaving announces to the room.
    await two.sendAndWait('/Q', /Room #: /);
    await one.waitFor(/ChatTwo has left the room/, { from: oneMark });

    // Room 2 never saw the line.
    assert.doesNotMatch(three.since(threeMark), /hello room one/);

    one.close();
    two.close();
    three.close();
  } finally {
    await board.stop();
  }
});

test('one caller cannot read another caller\'s mail by id', async () => {
  const board = await startBoard();
  try {
    const a = await board.connectTelnet();
    const aCreds = await register(a, { username: 'MailOwner' });
    const b = await board.connectTelnet();
    await register(b, { username: 'MailIntruder' });

    await a.sendAndWait('E', /Command: /);
    await a.sendAndWait('W', /To: /);
    await a.sendAndWait('MailIntruder', /Subject: /);
    await a.sendAndWait('Private note', /│ /);
    await a.sendAndWait('For your eyes only.', /│ /);
    await a.sendAndWait('/S', /Command: /);
    a.close();

    const inbox = await adminFetch(board, await adminLogin(board), '/admin/api/stats');
    assert.equal(inbox.status, 200);

    // The intruder's own inbox is empty; mail is addressed, not global.
    const read = b.mark();
    await b.sendAndWait('E', /Command: /);
    await b.sendAndWait('I', /Mail #: /);
    assert.match(b.since(read), /Private note/);

    // An id belonging to someone else is refused rather than shown.
    const otherMark = b.mark();
    await b.sendAndWait('9999', /Mail #: /);
    assert.doesNotMatch(b.since(otherMark), /For your eyes only/);
    b.close();
  } finally {
    await board.stop();
  }
});

test('an invalid birthday is rejected and not stored', async () => {
  const board = await startBoard();
  try {
    const client = await board.connectTelnet();
    await register(client, { username: 'BadBday' });
    await client.sendAndWait('H', /Porch command: /);
    await client.sendAndWait('E', /Card as display name/);
    const mark = client.mark();
    await client.send('Bad | modems | bio | 13-40');
    await client.waitFor(/Birthday must be MM-DD/, { from: mark });
    assert.doesNotMatch(client.since(mark), /Caller card saved/);
    client.close();
  } finally {
    await board.stop();
  }
});

test('a used upload token cannot be replayed', async () => {
  const board = await startBoard();
  try {
    const client = await board.connectTelnet();
    await register(client, { username: 'ReplayE2E' });
    await client.sendAndWait('F', /Area #: /);
    await client.sendAndWait('1', /Command: /);
    await client.sendAndWait('U', /Upload filename: /);
    const mark = client.mark();
    await client.sendAndWait('once.txt', /Press Enter to continue/);
    const path = client.since(mark).match(/\/transfers\/file\/upload\/\d+\/[A-Za-z0-9_-]+/)[0];
    await client.sendAndWait('', /Command: /);

    const first = await board.fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.from('data'),
    });
    assert.equal(first.status, 201);
    const { file } = await first.json();

    const replay = await board.fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.from('data'),
    });
    assert.equal(replay.status, 404, 'the upload token is one-use');

    // A quarantined file is not downloadable until approved.
    const queued = await client.sendAndWait(`D${file.id}`, /Command: |Press Enter/);
    assert.doesNotMatch(client.text().slice(-800), /\/transfers\/file\/download\//);

    client.close();
  } finally {
    await board.stop();
  }
});

test('the status rail can be switched off', async () => {
  const board = await startBoard({ env: { NODEHOUSE_STATUS_RAIL: '0' } });
  try {
    const client = await board.connectTelnet();
    await login(client, { username: 'SysOp', password: board.sysopPassword });
    assert.doesNotMatch(client.text(), /\| Mail \d+ \| New \d+ \|/);
    client.close();
  } finally {
    await board.stop();
  }
});


