// ═══════════════════════════════════════════════════════════
//  The Nodehouse, powered by Nodehouse
//  Hybrid Telnet + Web Terminal | Multi-Node | Persistent
// ═══════════════════════════════════════════════════════════

require('dotenv').config();
const http = require('http');
const path = require('path');
const fs = require('fs');
const express = require('express');
const config = require('./config.json');
const { version } = require('./package.json');
const db = require('./src/core/database');
const NodeManager = require('./src/server/node-manager');
const { createTelnetServer } = require('./src/server/telnet');
const { createWebSocketServer } = require('./src/server/websocket');
const { setupAdminPanel } = require('./src/admin/panel');
const { PacketService } = require('./src/services/packet-service');
const { FileService } = require('./src/services/file-service');
const { setupTransferRoutes } = require('./src/server/transfers');
const { Maintenance } = require('./src/server/maintenance');const { resolveRuntimeConfig } = require('./src/server/runtime-config');
const { normalizeAddress, resolveTrustedProxies } = require('./src/server/guardrails');

const runtime = resolveRuntimeConfig(config);
const trustedProxies = resolveTrustedProxies(process.env);

// Ensure data directory exists
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

// Ensure file area directories exist
for (const area of config.fileAreas) {
  const areaPath = path.join(__dirname, area.path);
  if (!fs.existsSync(areaPath)) fs.mkdirSync(areaPath, { recursive: true });
}

// Initialize database
db.init();

// Create node manager
const nodeManager = new NodeManager(config.maxNodes);
nodeManager.setTelegramSender((fromUser, toUser, message) => {
  const recipient = db.users.findByUsername(toUser);
  if (!recipient) return false;
  return db.privateMail.sendTelegram(fromUser, recipient.username, message);
});
const packetService = new PacketService({ database: db, config });
const fileService = new FileService({
  database: db,
  config,
  root: process.env.NODEHOUSE_FILES_ROOT || path.join(__dirname, 'files'),
});
const maintenance = new Maintenance({ config, nodeManager });
maintenance.start();
const packetCleanupInterval = setInterval(() => packetService.cleanup(), 5 * 60 * 1000);
packetCleanupInterval.unref();
const fileCleanupInterval = setInterval(() => fileService.cleanup(), 30 * 60 * 1000);
fileCleanupInterval.unref();
const startTime = Date.now();

// ─── Express app (serves web terminal + admin panel) ────
const app = express();
app.disable('x-powered-by');
if (runtime.trustProxy) {
  app.set('trust proxy', (address) => trustedProxies.has(normalizeAddress(address)));
}
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  next();
});

app.get('/healthz', (req, res) => {
  const databaseHealthy = db.healthCheck();
  res.set('Cache-Control', 'no-store');
  res.status(databaseHealthy ? 200 : 503).json({
    status: databaseHealthy ? 'ok' : 'unhealthy',
    service: 'nodehouse',
    version,
    uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
    database: databaseHealthy ? 'ok' : 'unavailable',
    nodesOnline: nodeManager.getOnlineCount(),
  });
});

// Vendored browser assets (xterm.js and its addons). Serving them ourselves
// keeps the terminal off a third-party CDN at runtime.
app.use('/vendor', express.static(path.join(__dirname, 'src', 'web', 'vendor'), {
  maxAge: '1h',
}));

// Serve the web terminal
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'src', 'web', 'index.html'));
});

// Setup admin panel routes
setupAdminPanel(app, nodeManager, config, { fileService, maintenance });
setupTransferRoutes(app, packetService, fileService);

// ─── HTTP server (for WebSocket upgrade + web terminal) ──
const httpServer = http.createServer(app);

// ─── WebSocket server ────────────────────────────────────
const webSocketServer = createWebSocketServer(httpServer, nodeManager, config, { packetService, fileService, maintenance });

// ─── Telnet server ───────────────────────────────────────
const telnetServer = createTelnetServer(nodeManager, config, { packetService, fileService, maintenance });

// ─── Start everything ────────────────────────────────────
telnetServer.listen(runtime.telnetPort, runtime.host, () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════════════════╗');
  console.log('  ║                  THE NODEHOUSE                   ║');
  console.log('  ║               powered by Nodehouse               ║');
  console.log('  ╚══════════════════════════════════════════════════╝');
  console.log('');
  console.log(`  Telnet server listening on ${runtime.host}:${runtime.telnetPort}`);
});

httpServer.listen(runtime.webPort, runtime.host, () => {
  const publicWebUrl = process.env.NODEHOUSE_PUBLIC_WEB_URL || process.env.PACKETBBS_PUBLIC_WEB_URL ||
    (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null);
  const publicTelnetHost = process.env.NODEHOUSE_PUBLIC_TELNET_HOST ||
    process.env.PACKETBBS_PUBLIC_TELNET_HOST || process.env.RAILWAY_TCP_PROXY_DOMAIN;
  const publicTelnetPort = process.env.NODEHOUSE_PUBLIC_TELNET_PORT ||
    process.env.PACKETBBS_PUBLIC_TELNET_PORT || process.env.RAILWAY_TCP_PROXY_PORT;
  console.log(`  Web terminal:  ${publicWebUrl || `http://localhost:${runtime.webPort}`}`);
  console.log(`  Admin panel:   ${(publicWebUrl || `http://localhost:${runtime.webPort}`)}/admin`);
  console.log(`  Health check:  ${(publicWebUrl || `http://localhost:${runtime.webPort}`)}/healthz`);
  console.log(`  Telnet:        ${publicTelnetHost && publicTelnetPort
    ? `telnet ${publicTelnetHost} ${publicTelnetPort}`
    : `telnet localhost ${runtime.telnetPort}`}`);
  console.log('');
  console.log(`  Max nodes: ${config.maxNodes}`);
  console.log(`  SysOp: ${config.sysopName}`);
  if (!runtime.production) console.log('  Development SysOp default is enabled only for fresh development/test databases.');
  console.log('');
  console.log(`  ${config.bbsName} v${version} is online. Stay curious!`);
  console.log('');
});

// Graceful shutdown
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(packetCleanupInterval);
  clearInterval(fileCleanupInterval);
  maintenance.stop();
  console.log(`\n  Shutting down ${config.bbsName}...`);

  for (const client of webSocketServer.clients) client.terminate();
  webSocketServer.close();

  let openServers = 2;
  const finish = () => {
    openServers -= 1;
    if (openServers > 0) return;
    db.close();
    process.exit(0);
  };
  const forceExit = setTimeout(() => {
    db.close();
    process.exit(1);
  }, 10000);
  forceExit.unref();

  telnetServer.close(finish);
  httpServer.close(finish);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
