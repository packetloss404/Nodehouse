'use strict';

// File transfer hardening: quarantine quotas, creation rate limits, duplicate
// upload reuse, batch ZIP rate limits, and batch cleanup.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startBoard, register, adminLogin, adminFetch, delay } = require('../helpers/board');

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodehouse-file-hardening-'));
const previousDbPath = process.env.NODEHOUSE_DB_PATH;
const previousNodeEnv = process.env.NODE_ENV;
process.env.NODEHOUSE_DB_PATH = path.join(fixtureDir, 'nodehouse.db');
process.env.NODE_ENV = 'test';

const db = require('../../src/core/database');
const { FileService, MAX_UPLOAD_BYTES } = require('../../src/services/file-service');

const MB = 1024 * 1024;
const config = {
  allowGuests: true,
  fileAreas: [{ id: 1, accessLevel: 10 }, { id: 2, accessLevel: 10 }],
};

test('file transfer hardening', async (t) => {
  t.after(() => {
    db.close();
    if (previousDbPath === undefined) delete process.env.NODEHOUSE_DB_PATH;
    else process.env.NODEHOUSE_DB_PATH = previousDbPath;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });
  db.init();

  const serviceFor = (name) => new FileService({
    database: db,
    config,
    root: path.join(fixtureDir, `files-${name}`),
  });

  await t.test('quarantine quota caps pending uploaded bytes per user at 16 MiB', () => {
    const service = serviceFor('quota');
    const user = db.users.create('QuotaUser', 'fixture-password');
    db.fileLibrary.createQuarantined({
      areaId: 1,
      filename: 'seed.bin',
      size: 12 * MB,
      uploadedBy: user.id,
      sha256: '1'.repeat(64),
      storageKey: '.quarantine/seed',
    });

    const link = service.createUpload(user, { areaId: 1, filename: 'big.bin' });
    const content = Buffer.alloc(MAX_UPLOAD_BYTES, 0x41);
    const result = service.consumeUpload(link.token, 1, content);
    assert.equal(result.file.state, 'quarantined');
    assert.equal(db.fileLibrary.quarantinedBytesByUploader(user.id), 16 * MB);

    assert.throws(
      () => service.createUpload(user, { areaId: 1, filename: 'over.bin' }),
      (error) => error.expose === true && /Quarantine quota exceeded/.test(error.message),
    );

    // The actual byte count is enforced on consumption too; a rejected body
    // leaves the one-use token usable for a smaller upload.
    const other = db.users.create('QuotaUserTwo', 'fixture-password');
    db.fileLibrary.createQuarantined({
      areaId: 1,
      filename: 'seed2.bin',
      size: 14 * MB,
      uploadedBy: other.id,
      sha256: '2'.repeat(64),
      storageKey: '.quarantine/seed2',
    });
    const secondLink = service.createUpload(other, { areaId: 1, filename: 'too-big.bin' });
    assert.throws(
      () => service.consumeUpload(secondLink.token, 1, content),
      /Quarantine quota exceeded/,
    );
    assert.equal(db.fileLibrary.quarantinedBytesByUploader(other.id), 14 * MB);
    const smaller = service.consumeUpload(secondLink.token, 1, Buffer.from('small enough'));
    assert.equal(smaller.file.state, 'quarantined');
    assert.equal(db.fileLibrary.quarantinedBytesByUploader(other.id), 14 * MB + Buffer.byteLength('small enough'));

    // Quota is per user.
    const third = db.users.create('QuotaUserThree', 'fixture-password');
    const thirdLink = service.createUpload(third, { areaId: 1, filename: 'fine.txt' });
    assert.equal(service.consumeUpload(thirdLink.token, 1, Buffer.from('ok')).file.filename, 'fine.txt');
  });

  await t.test('upload creation is rate limited per user', () => {
    const service = serviceFor('upload-rate');
    const user = db.users.create('RateUser', 'fixture-password');
    for (let i = 0; i < 10; i += 1) {
      const link = service.createUpload(user, { areaId: 1, filename: `u${i}.txt` });
      assert.ok(service.consumeUpload(link.token, 1, Buffer.from(`upload ${i}`)));
    }
    assert.throws(
      () => service.createUpload(user, { areaId: 1, filename: 'eleventh.txt' }),
      (error) => error.expose === true && /Upload creation limit reached/.test(error.message),
    );

    const neighbor = db.users.create('RateNeighbor', 'fixture-password');
    assert.ok(service.createUpload(neighbor, { areaId: 1, filename: 'neighbor.txt' }));
  });

  await t.test('batch creation is rate limited per user', () => {
    const service = serviceFor('batch-rate');
    const user = db.users.create('BatchRateUser', 'fixture-password');
    const link = service.createUpload(user, { areaId: 1, filename: 'tagged.txt' });
    const { file } = service.consumeUpload(link.token, 1, Buffer.from('batch content'));
    assert.ok(service.approve(file.id));
    assert.equal(db.fileTags.toggle(user.id, file.id), true);

    const batches = [];
    for (let i = 0; i < 10; i += 1) batches.push(service.createBatch(user));
    assert.equal(new Set(batches.map((batch) => batch.token)).size, 10);
    assert.throws(
      () => service.createBatch(user),
      (error) => error.expose === true && /Batch download limit reached/.test(error.message),
    );
  });

  await t.test('duplicate upload reuses the existing quarantine blob', () => {
    const service = serviceFor('duplicate');
    const user = db.users.create('DupUser', 'fixture-password');
    const payload = Buffer.from('identical bytes for duplicate upload');

    const first = service.consumeUpload(
      service.createUpload(user, { areaId: 1, filename: 'first.bin' }).token,
      1,
      payload,
    ).file;
    const blob = path.join(service.quarantineDir, first.sha256);
    const stamp = new Date(Date.now() - 60000);
    fs.utimesSync(blob, stamp, stamp);
    const before = fs.statSync(blob).mtimeMs;

    const second = service.consumeUpload(
      service.createUpload(user, { areaId: 1, filename: 'second.bin' }).token,
      1,
      payload,
    ).file;
    assert.notEqual(second.id, first.id);
    assert.equal(second.sha256, first.sha256);
    assert.equal(fs.statSync(blob).mtimeMs, before, 'existing blob should not be rewritten');

    // Rejecting one quarantined row keeps the shared blob for the other row.
    assert.equal(service.reject(first.id).state, 'rejected');
    assert.equal(fs.existsSync(blob), true);
    const published = service.approve(second.id);
    assert.equal(published.state, 'published');
    assert.deepEqual(fs.readFileSync(path.join(service.root, published.storage_key)), payload);
    assert.equal(fs.existsSync(blob), false);

    // An identical upload after publication stages and publishes cleanly too.
    const third = service.consumeUpload(
      service.createUpload(user, { areaId: 1, filename: 'third.bin' }).token,
      1,
      payload,
    ).file;
    const republished = service.approve(third.id);
    assert.equal(republished.state, 'published');
    assert.deepEqual(fs.readFileSync(path.join(service.root, republished.storage_key)), payload);
  });

  await t.test('cleanup removes old batch archives and stale staging files', () => {
    const service = serviceFor('cleanup');
    const oldDate = new Date(Date.now() - (3 * 24 * 60 * 60 * 1000));
    const files = {
      oldBatch: path.join(service.quarantineDir, 'batch-101.zip'),
      oldStaging: path.join(service.quarantineDir, '.batch-old.zip'),
      freshBatch: path.join(service.quarantineDir, 'batch-102.zip'),
      freshStaging: path.join(service.quarantineDir, '.batch-fresh.zip'),
      oldBlob: path.join(service.quarantineDir, 'a'.repeat(64)),
    };
    for (const filePath of Object.values(files)) fs.writeFileSync(filePath, 'archive');
    fs.utimesSync(files.oldBatch, oldDate, oldDate);
    fs.utimesSync(files.oldStaging, oldDate, oldDate);
    fs.utimesSync(files.oldBlob, oldDate, oldDate);

    assert.equal(service.cleanup(), 2);
    assert.equal(fs.existsSync(files.oldBatch), false);
    assert.equal(fs.existsSync(files.oldStaging), false);
    assert.equal(fs.existsSync(files.freshBatch), true);
    assert.equal(fs.existsSync(files.freshStaging), true);
    assert.equal(fs.existsSync(files.oldBlob), true, 'content-addressed uploads are left alone');
    assert.equal(service.cleanup(), 0);
  });

  await t.test('batch archive is removed after sendFile completes', async () => {
    const board = await startBoard();
    try {
      const client = await board.connectTelnet();
      await register(client, { username: 'BatchCleanupE2E' });
      const adminToken = await adminLogin(board);

      await client.sendAndWait('F', /Area #: /);
      await client.sendAndWait('1', /Command: /);
      await client.sendAndWait('U', /Upload filename: /);
      const mark = client.mark();
      await client.sendAndWait('cleanup.txt', /Press Enter to continue/);
      const uploadPath = client.since(mark).match(/\/transfers\/file\/upload\/\d+\/[A-Za-z0-9_-]+/)[0];
      await client.sendAndWait('', /Command: /);

      const posted = await board.fetch(uploadPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: Buffer.from('cleanup payload\n'),
      });
      assert.equal(posted.status, 201);
      const uploaded = (await posted.json()).file;
      const approved = await adminFetch(board, adminToken, `/admin/api/files/${uploaded.id}/approve`, { method: 'POST' });
      assert.equal(approved.status, 200);

      await client.sendAndWait(`T${uploaded.id}`, /Command: /);
      await client.sendAndWait('B', /Press Enter to continue/);
      const batchPath = client.text().match(/\/transfers\/file\/batch\/[A-Za-z0-9_-]+/)[0];
      const quarantineDir = path.join(board.dir, 'files', '.quarantine');
      const before = fs.readdirSync(quarantineDir).filter((name) => /^batch-.*\.zip$/.test(name));
      assert.equal(before.length, 1, 'one batch archive should be staged');

      const batch = await board.fetch(batchPath);
      assert.equal(batch.status, 200);
      assert.ok((await batch.arrayBuffer()).byteLength > 0);

      let remaining = before;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        remaining = fs.readdirSync(quarantineDir).filter((name) => /^batch-.*\.zip$/.test(name));
        if (remaining.length === 0) break;
        await delay(20);
      }
      assert.deepEqual(remaining, [], 'finished download should delete the batch archive');

      const replay = await board.fetch(batchPath);
      assert.equal(replay.status, 404, 'a batch link works once');
      client.close();
    } finally {
      await board.stop();
    }
  });
});
