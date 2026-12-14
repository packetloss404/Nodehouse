const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodehouse-auth-async-'));
const testDbPath = path.join(testDir, 'nodehouse.db');
const originalNodeEnv = process.env.NODE_ENV;
process.env.NODEHOUSE_DB_PATH = testDbPath;
process.env.NODE_ENV = 'test';

const database = require('../src/core/database');

let db;

test.before(() => {
  db = database.init();
});

test.after(() => {
  if (db && db.open) db.close();
  delete process.env.NODEHOUSE_DB_PATH;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('existing synchronous hashes verify unchanged by the async helpers', async () => {
  const stored = database.hashPassword('correct horse battery staple');

  assert.match(stored.salt, /^[0-9a-f]{32}$/);
  assert.match(stored.hash, /^[0-9a-f]{128}$/);
  assert.equal(await database.verifyPasswordAsync('correct horse battery staple', stored.hash, stored.salt), true);
  assert.equal(await database.verifyPasswordAsync('wrong password', stored.hash, stored.salt), false);

  // Reusing the stored salt must produce the identical hash, proving the async
  // helper uses the same scrypt parameters and key length as the sync one.
  const rehashed = await database.hashPasswordAsync('correct horse battery staple', stored.salt);
  assert.equal(rehashed.salt, stored.salt);
  assert.equal(rehashed.hash, stored.hash);
  assert.equal(database.verifyPassword('correct horse battery staple', rehashed.hash, rehashed.salt), true);

  // And a newly hashed password is readable by both helpers.
  const fresh = await database.hashPasswordAsync('a fresh async password');
  assert.match(fresh.hash, /^[0-9a-f]{128}$/);
  assert.equal(database.verifyPassword('a fresh async password', fresh.hash, fresh.salt), true);
});

test('authenticateAsync returns the same result as authenticate', async () => {
  const syncUser = database.users.create('AuthSync', 'sync-side-password', 'Sync Caller');
  const asyncUser = await database.users.createAsync('AuthAsync', 'async-side-password', 'Async Caller');

  for (const [username, password] of [
    ['AuthSync', 'sync-side-password'],
    ['AuthAsync', 'async-side-password'],
    ['authsync', 'sync-side-password'],
  ]) {
    const sync = database.users.authenticate(username, password);
    const asyncResult = await database.users.authenticateAsync(username, password);
    assert.ok(sync);
    assert.ok(asyncResult);
    assert.equal(asyncResult.id, sync.id);
    assert.equal(asyncResult.username, sync.username);
  }

  for (const [username, password] of [
    ['AuthSync', 'wrong-password'],
    ['AuthAsync', 'wrong-password'],
    ['MissingCaller', 'sync-side-password'],
  ]) {
    assert.equal(database.users.authenticate(username, password), null);
    assert.equal(await database.users.authenticateAsync(username, password), null);
  }

  assert.equal(database.users.authenticate(syncUser.username, 'sync-side-password').id, syncUser.id);
  assert.equal((await database.users.authenticateAsync(asyncUser.username, 'async-side-password')).id, asyncUser.id);

  await database.users.resetPasswordAsync(syncUser.id, 'new-async-reset');
  assert.equal(await database.users.authenticateAsync(syncUser.username, 'new-async-reset') !== null, true);
  assert.equal(database.users.authenticate(syncUser.username, 'sync-side-password'), null);
});

test('concurrent scrypt operations are capped at four and queued', async () => {
  const stored = database.hashPassword('concurrency probe');
  const realScrypt = crypto.scrypt;
  let active = 0;
  let maximum = 0;

  crypto.scrypt = function instrumentedScrypt(password, salt, keylen, callback) {
    active += 1;
    maximum = Math.max(maximum, active);
    return realScrypt.call(this, password, salt, keylen, (error, derivedKey) => {
      // Hold each result briefly so overlapping operations are observable.
      setTimeout(() => {
        active -= 1;
        callback(error, derivedKey);
      }, 15);
    });
  };

  try {
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      database.verifyPasswordAsync('concurrency probe', stored.hash, stored.salt)));
    assert.ok(results.every(Boolean));
    assert.equal(maximum, 4, 'at most four scrypt operations may run at once');
  } finally {
    crypto.scrypt = realScrypt;
  }
});
