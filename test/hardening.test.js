const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const database = require('../src/core/database');
const {
  FixedWindowLimiter,
  getRequestAddress,
  isAllowedWebSocketOrigin,
  parseTrustedProxies,
  resolveTrustedProxies,
} = require('../src/server/guardrails');
const {
  isProductionEnvironment,
  parsePort,
  resolveRuntimeConfig,
} = require('../src/server/runtime-config');

test('runtime configuration honors Railway and dedicated Telnet ports', () => {
  const runtime = resolveRuntimeConfig(
    { webPort: 8088, telnetPort: 2323 },
    {
      PORT: '9000',
      TELNET_PORT: '2444',
      RAILWAY_ENVIRONMENT_NAME: 'production',
    },
  );
  assert.deepEqual(runtime, {
    host: '0.0.0.0',
    webPort: 9000,
    telnetPort: 2444,
    production: true,
    trustProxy: true,
  });
  assert.equal(parsePort(undefined, 8088, 'HTTP port'), 8088);
  assert.equal(
    resolveRuntimeConfig(
      { webPort: 8088, telnetPort: 2323 },
      { PORT: '9000', RAILWAY_TCP_APPLICATION_PORT: '2555' },
    ).telnetPort,
    2555,
  );
  assert.throws(() => parsePort('70000', 8088, 'HTTP port'), /between 1 and 65535/);
  assert.throws(
    () => resolveRuntimeConfig({ webPort: 8088, telnetPort: 2323 }, { PORT: '9000', TELNET_PORT: '9000' }),
    /must be different/,
  );
  assert.equal(isProductionEnvironment({ RAILWAY_PROJECT_ID: 'project-id' }), true);
});

test('fresh production databases require a strong explicit SysOp password', () => {
  assert.throws(
    () => database.resolveBootstrapSysopPassword({ NODE_ENV: 'production' }),
    /requires NODEHOUSE_SYSOP_PASSWORD/,
  );
  assert.throws(
    () => database.resolveBootstrapSysopPassword({ NODEHOUSE_SYSOP_PASSWORD: 'short' }),
    /at least 12 characters/,
  );
  assert.equal(
    database.resolveBootstrapSysopPassword({ NODE_ENV: 'production', NODEHOUSE_SYSOP_PASSWORD: 'correct-horse-battery' }),
    'correct-horse-battery',
  );
  assert.equal(database.resolveBootstrapSysopPassword({ NODE_ENV: 'test' }), 'sysop');
  assert.equal(
    database.resolveDatabasePath({ RAILWAY_VOLUME_MOUNT_PATH: '/app/data' }),
    path.join('/app/data', 'nodehouse.db'),
  );
});

test('fixed-window guardrails reject excess attempts and recover after reset', () => {
  const limiter = new FixedWindowLimiter({ max: 2, windowMs: 1000 });
  assert.equal(limiter.consume('caller', 100).allowed, true);
  assert.equal(limiter.consume('caller', 200).allowed, true);
  const blocked = limiter.consume('caller', 300);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterMs, 800);
  assert.equal(limiter.consume('caller', 1100).allowed, true);
});

test('fixed-window guardrails keep their key map bounded', () => {
  const limiter = new FixedWindowLimiter({ max: 2, windowMs: 1000, maxEntries: 3 });
  for (let index = 0; index < 50; index += 1) {
    assert.equal(limiter.consume(`caller-${index}`, 100).allowed, true);
  }
  assert.ok(limiter.entries.size <= 3, 'active keys must not grow past maxEntries');
  assert.equal(limiter.consume('caller-49', 200).allowed, true);
  assert.equal(limiter.consume('caller-49', 300).allowed, false);
  assert.equal(limiter.consume('caller-48', 2000).allowed, true);
  assert.ok(limiter.entries.size <= 3);
});

test('proxy trust is explicit and falls back to loopback for legacy TRUST_PROXY', () => {
  const parsed = parseTrustedProxies('10.80.13.11, loopback, ::ffff:192.0.2.4');
  assert.deepEqual([...parsed].sort(), ['10.80.13.11', '127.0.0.1', '192.0.2.4', '::1'].sort());
  assert.throws(() => parseTrustedProxies('not-an-ip'), /must be an IP address or "loopback"/);
  assert.equal(resolveTrustedProxies({}).size, 0);
  assert.equal(resolveTrustedProxies({ TRUST_PROXY: '1' }).has('127.0.0.1'), true);
  assert.equal(resolveTrustedProxies({ TRUST_PROXY: '1' }).has('::1'), true);
  const explicit = resolveTrustedProxies({ NODEHOUSE_TRUSTED_PROXIES: '10.80.13.11', TRUST_PROXY: '1' });
  assert.deepEqual([...explicit], ['10.80.13.11']);
  assert.equal(resolveRuntimeConfig(
    { webPort: 8088, telnetPort: 2323 },
    { TRUST_PROXY: '1' },
  ).trustProxy, true);
});

test('request address uses the direct socket unless that socket is a trusted proxy', () => {
  const trusted = new Set(['127.0.0.1']);
  const loopbackSocket = { ip: '203.0.113.9', socket: { remoteAddress: '::ffff:127.0.0.1' } };
  assert.equal(getRequestAddress(loopbackSocket), '127.0.0.1');
  assert.equal(getRequestAddress(loopbackSocket, trusted), '203.0.113.9');
  assert.equal(
    getRequestAddress({ ip: '203.0.113.9', socket: { remoteAddress: '192.0.2.5' } }, trusted),
    '192.0.2.5',
  );
});

test('browser WebSockets accept same-origin and configured origins only', () => {
  const sameOrigin = { headers: { host: 'bbs.example.com', origin: 'https://bbs.example.com' } };
  const configured = { headers: { host: 'bbs.example.com', origin: 'https://terminal.example.net' } };
  const foreign = { headers: { host: 'bbs.example.com', origin: 'https://attacker.example' } };
  assert.equal(isAllowedWebSocketOrigin(sameOrigin), true);
  assert.equal(isAllowedWebSocketOrigin(configured, 'https://terminal.example.net'), true);
  assert.equal(isAllowedWebSocketOrigin(foreign), false);
  assert.equal(isAllowedWebSocketOrigin({ headers: { host: 'bbs.example.com' } }), true);
});

test('Railway config requires persistent data and listener health', () => {
  const railway = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'railway.json'), 'utf8'));
  const compose = fs.readFileSync(path.join(__dirname, '..', 'compose.yaml'), 'utf8');
  assert.equal(railway.deploy.requiredMountPath, '/app/data');
  assert.equal(railway.deploy.numReplicas, 1);
  assert.equal(railway.deploy.healthcheckPath, '/healthz');
  assert.equal(railway.deploy.startCommand, 'npm start');
  assert.doesNotMatch(compose, /^\s+NODEHOUSE_DB_PATH:/m);
});
