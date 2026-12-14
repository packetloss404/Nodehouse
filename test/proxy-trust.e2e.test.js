'use strict';

// Proxy trust regressions: the admin login limiter must key on the direct
// socket address unless that socket belongs to an explicitly trusted proxy.
// Untrusted or spoofed X-Forwarded-For headers must never reset the window.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startBoard } = require('./helpers/board');

const CLEAR_PROXY_ENV = {
  NODEHOUSE_TRUSTED_PROXIES: '',
  TRUST_PROXY: '',
  RAILWAY_ENVIRONMENT_NAME: '',
  RAILWAY_PROJECT_ID: '',
};

async function postAdminLogin(board, forwardedFor) {
  const headers = { 'Content-Type': 'application/json' };
  if (forwardedFor) headers['X-Forwarded-For'] = forwardedFor;
  return board.fetchJson('/admin/api/login', {
    method: 'POST',
    headers,
    body: JSON.stringify({ username: 'SysOp', password: 'definitely-wrong-password' }),
  });
}

test('spoofed X-Forwarded-For does not reset the admin login rate limit when no proxy is trusted', async () => {
  const board = await startBoard({ env: CLEAR_PROXY_ENV });
  try {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const res = await postAdminLogin(board, `198.51.100.${attempt + 1}`);
      assert.equal(res.status, 401, `attempt ${attempt + 1} should be a normal failed login`);
    }
    const refused = await postAdminLogin(board, '203.0.113.99');
    assert.equal(refused.status, 429, 'a fresh spoofed address must not bypass the limiter');
    assert.match(refused.body.error, /too many admin login attempts/i);
  } finally {
    await board.stop();
  }
});

test('a trusted proxy uses the forwarded client address, not the leftmost spoofed entry', async () => {
  const board = await startBoard({
    env: { ...CLEAR_PROXY_ENV, NODEHOUSE_TRUSTED_PROXIES: '127.0.0.1' },
  });
  try {
    const clientAddress = '198.51.100.10';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const res = await postAdminLogin(board, clientAddress);
      assert.equal(res.status, 401, `attempt ${attempt + 1} should be a normal failed login`);
    }
    const refused = await postAdminLogin(board, clientAddress);
    assert.equal(refused.status, 429, 'the forwarded client should be rate limited');

    const spoofedPrefix = `203.0.113.250, ${clientAddress}`;
    const stillRefused = await postAdminLogin(board, spoofedPrefix);
    assert.equal(stillRefused.status, 429, 'the rightmost forwarded entry is still the same client');

    const otherClient = await postAdminLogin(board, '203.0.113.250, 198.51.100.11');
    assert.equal(otherClient.status, 401, 'a different forwarded client gets its own budget');
  } finally {
    await board.stop();
  }
});

test('legacy TRUST_PROXY=1 trusts loopback only and honors loopback-forwarded clients', async () => {
  const board = await startBoard({
    env: { ...CLEAR_PROXY_ENV, TRUST_PROXY: '1' },
  });
  try {
    const clientAddress = '198.51.100.30';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const res = await postAdminLogin(board, clientAddress);
      assert.equal(res.status, 401, `attempt ${attempt + 1} should be a normal failed login`);
    }
    assert.equal((await postAdminLogin(board, clientAddress)).status, 429);
    assert.equal((await postAdminLogin(board, '198.51.100.31')).status, 401);
  } finally {
    await board.stop();
  }
});
