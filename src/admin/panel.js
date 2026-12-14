// SysOp Admin Panel - Web-based administration for The Nodehouse
const express = require('express');
const db = require('../core/database');
const { createExpressRateLimit } = require('../server/guardrails');
const { CommunityService, cleanText } = require('../core/community-service');
const { ACCESS, safeActor, requirePermission } = require('./authz');
const { canWrite } = require('../core/caller-access');

const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MIN_ADMIN_PASSWORD_LENGTH = 12;

function setupAdminPanel(app, nodeManager, config, services = {}) {
  const ADMIN_SESSIONS = new Map();
  const community = new CommunityService(db);
  const fileService = services.fileService || null;
  const maintenance = services.maintenance || null;
  const loginRateLimit = createExpressRateLimit({
    max: 10,
    windowMs: 15 * 60 * 1000,
    message: 'Too many admin login attempts. Please try again later.',
  });

  function isLastActiveSysOp(user) {
    return canWrite(user) && user.access_level >= ACCESS.SYSOP &&
      db.users.countActiveAtLevel(ACCESS.SYSOP) <= 1;
  }

  app.use('/admin/api', express.json({ limit: '16kb' }));

  function generateToken() {
    return require('crypto').randomBytes(32).toString('hex');
  }

  function requireAuth(req, res, next) {
    const token = req.headers['x-admin-token'];
    const session = ADMIN_SESSIONS.get(token);
    if (session && session.expiresAt > Date.now()) {
      const current = db.users.getById(session.actor.id);
      if (!canWrite(current) || current.access_level < ACCESS.MODERATOR) {
        ADMIN_SESSIONS.delete(token);
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      session.actor = safeActor(current);
      req.adminActor = session.actor;
      next();
    } else {
      if (token) ADMIN_SESSIONS.delete(token);
      res.status(401).json({ error: 'Unauthorized' });
    }
  }

  function invalidateUserSessions(userId) {
    for (const [token, session] of ADMIN_SESSIONS) {
      if (Number(session.actor.id) === Number(userId)) ADMIN_SESSIONS.delete(token);
    }
  }

  // ─── Auth ───
  app.post('/admin/api/login', loginRateLimit, async (req, res, next) => {
    try {
      const { username, password } = req.body;
      if (typeof username !== 'string' || typeof password !== 'string') {
        return res.status(400).json({ error: 'Username and password are required' });
      }
      const user = await db.users.authenticateAsync(username, password);
      if (canWrite(user) && user.access_level >= ACCESS.MODERATOR) {
        const token = generateToken();
        const actor = safeActor(user);
        ADMIN_SESSIONS.set(token, { expiresAt: Date.now() + ADMIN_SESSION_TTL_MS, actor });
        res.json({ token, id: actor.id, username: user.username, accessLevel: actor.accessLevel });
      } else {
        res.status(401).json({ error: 'Invalid credentials or insufficient access' });
      }
    } catch (error) {
      next(error);
    }
  });

  app.post('/admin/api/logout', (req, res) => {
    const token = req.headers['x-admin-token'];
    ADMIN_SESSIONS.delete(token);
    res.json({ ok: true });
  });

  app.get('/admin/api/me', requireAuth, (req, res) => {
    res.json(req.adminActor);
  });

  // ─── Dashboard ───
  app.get('/admin/api/stats', requireAuth, (req, res) => {
    const userStats = db.users.getStats();
    const uptime = process.uptime();
    const hours = Math.floor(uptime / 3600);
    const mins = Math.floor((uptime % 3600) / 60);

    res.json({
      totalUsers: userStats.totalUsers,
      totalMessages: db.messages.getTotal(),
      totalCalls: userStats.totalCalls,
      nodesOnline: nodeManager.getOnlineCount(),
      maxNodes: config.maxNodes,
      uptime: `${hours}h ${mins}m`,
      onlineUsers: nodeManager.getOnlineUsers(),
      recentCalls: db.callLog.getRecent(10),
    });
  });

  // ─── Users ───
  app.get('/admin/api/users', requireAuth, requirePermission('MANAGE_USERS'), (req, res) => {
    res.json(db.users.getAll().map((user) => {
      const full = db.users.getById(user.id) || {};
      return { ...user, state: full.state, guest: full.guest ? 1 : 0 };
    }));
  });

  app.get('/admin/api/users/pending', requireAuth, requirePermission('MANAGE_USERS'), (req, res) => {
    res.json(db.users.listPending());
  });

  app.post('/admin/api/users/:id/validate', requireAuth, requirePermission('MANAGE_USERS'), (req, res) => {
    const id = parseInt(req.params.id);
    if (!db.users.getById(id)) return res.status(404).json({ error: 'User not found' });
    db.users.setState(id, 'active');
    community.recordAudit(req.adminActor, 'user.validate', 'user', req.params.id);
    res.json({ ok: true });
  });

  app.post('/admin/api/users/:id/reject', requireAuth, requirePermission('MANAGE_USERS'), (req, res) => {
    const id = parseInt(req.params.id);
    const target = db.users.getById(id);
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (isLastActiveSysOp(target)) {
      return res.status(409).json({ error: 'The last active SysOp account cannot be rejected' });
    }
    db.users.setState(id, 'rejected');
    community.recordAudit(req.adminActor, 'user.reject', 'user', req.params.id);
    res.json({ ok: true });
  });

  app.get('/admin/api/users/:id', requireAuth, requirePermission('MANAGE_USERS'), (req, res) => {
    const user = db.users.getById(parseInt(req.params.id));
    if (!user) return res.status(404).json({ error: 'User not found' });
    const { password_hash, password_salt, ...safe } = user;
    res.json(safe);
  });

  app.put('/admin/api/users/:id', requireAuth, requirePermission('MANAGE_USERS'), (req, res) => {
    const targetId = parseInt(req.params.id);
    const target = db.users.getById(targetId);
    if (!target) return res.status(404).json({ error: 'User not found' });
    const requestedAccess = Object.prototype.hasOwnProperty.call(req.body || {}, 'access_level')
      ? Number(req.body.access_level) : target.access_level;
    if (!Number.isInteger(requestedAccess) || requestedAccess < ACCESS.CALLER || requestedAccess > 255) {
      return res.status(400).json({ error: 'Access level must be an integer from 10 to 255' });
    }
    if (requestedAccess < ACCESS.SYSOP && isLastActiveSysOp(target)) {
      return res.status(409).json({ error: 'The last SysOp account cannot be demoted' });
    }
    db.users.update(targetId, req.body);
    community.recordAudit(req.adminActor, 'user.update', 'user', req.params.id, { fields: Object.keys(req.body || {}) });
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'access_level')) invalidateUserSessions(targetId);
    res.json({ ok: true });
  });

  app.delete('/admin/api/users/:id', requireAuth, requirePermission('MANAGE_USERS'), (req, res) => {
    const targetId = parseInt(req.params.id);
    if (targetId === req.adminActor.id) return res.status(400).json({ error: 'You cannot delete your own active account' });
    const target = db.users.getById(targetId);
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (isLastActiveSysOp(target)) {
      return res.status(409).json({ error: 'The last SysOp account cannot be deleted' });
    }
    community.recordAudit(req.adminActor, 'user.delete', 'user', req.params.id);
    db.users.delete(targetId);
    invalidateUserSessions(targetId);
    res.json({ ok: true });
  });

  app.post('/admin/api/users/:id/reset-password', requireAuth, requirePermission('MANAGE_USERS'), async (req, res, next) => {
    try {
      if (typeof req.body.password !== 'string' || req.body.password.length < MIN_ADMIN_PASSWORD_LENGTH) {
        return res.status(400).json({
          error: `Password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters`,
        });
      }
      const targetId = parseInt(req.params.id);
      const target = db.users.getById(targetId);
      if (!target) return res.status(404).json({ error: 'User not found' });
      await db.users.resetPasswordAsync(targetId, req.body.password);
      community.recordAudit(req.adminActor, 'user.password_reset', 'user', req.params.id);
      invalidateUserSessions(targetId);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  // ─── Messages ───
  // A moderator may browse and moderate the conferences they can actually
  // reach; only the SysOp sees the restricted SysOp Corner.
  const accessibleBaseIds = (actor) => config.messageBases
    .filter((base) => base.accessLevel <= actor.accessLevel)
    .map((base) => base.id);

  app.get('/admin/api/messages/:baseId', requireAuth, (req, res) => {
    const baseId = parseInt(req.params.baseId);
    if (!accessibleBaseIds(req.adminActor).includes(baseId)) {
      return res.status(403).json({ error: 'Conference is not available to this account' });
    }
    res.json(db.messages.getByBase(baseId));
  });

  app.delete('/admin/api/messages/:id', requireAuth, (req, res) => {
    const message = db.messages.getById(parseInt(req.params.id));
    if (!message) return res.status(404).json({ error: 'Message not found' });
    if (!accessibleBaseIds(req.adminActor).includes(Number(message.base_id))) {
      return res.status(403).json({ error: 'Conference is not available to this account' });
    }
    db.messages.delete(message.id);
    community.recordAudit(req.adminActor, 'message.delete', 'message', req.params.id);
    res.json({ ok: true });
  });

  // ─── Bulletins ───
  app.get('/admin/api/bulletins', requireAuth, (req, res) => {
    res.json(db.bulletins.getAll());
  });

  app.post('/admin/api/bulletins', requireAuth, requirePermission('MANAGE_SYSTEM'), (req, res) => {
    const title = cleanText(req.body.title, 100);
    const body = cleanText(req.body.body, 4000, { multiline: true });
    if (!title || !body) return res.status(400).json({ error: 'Title and body are required' });
    db.bulletins.create(title, body, req.adminActor.username);
    community.recordAudit(req.adminActor, 'bulletin.create', 'bulletin', null, { title });
    res.json({ ok: true });
  });

  app.delete('/admin/api/bulletins/:id', requireAuth, requirePermission('MANAGE_SYSTEM'), (req, res) => {
    const removed = db.bulletins.delete(parseInt(req.params.id));
    if (!removed) return res.status(404).json({ error: 'Bulletin not found' });
    community.recordAudit(req.adminActor, 'bulletin.delete', 'bulletin', req.params.id);
    res.json({ ok: true });
  });

  app.post('/admin/api/bulletins/:id/toggle', requireAuth, requirePermission('MANAGE_SYSTEM'), (req, res) => {
    const changed = db.bulletins.toggle(parseInt(req.params.id));
    if (!changed) return res.status(404).json({ error: 'Bulletin not found' });
    community.recordAudit(req.adminActor, 'bulletin.toggle', 'bulletin', req.params.id);
    res.json({ ok: true });
  });

  // ─── Nodes ───
  app.get('/admin/api/nodes', requireAuth, (req, res) => {
    res.json(nodeManager.getOnlineUsers());
  });

  // ─── Maintenance ───
  app.get('/admin/api/maintenance', requireAuth, requirePermission('MANAGE_SYSTEM'), (req, res) => {
    res.json(maintenance ? maintenance.status() : { draining: false, jobs: [] });
  });

  app.post('/admin/api/maintenance/drain', requireAuth, requirePermission('MANAGE_SYSTEM'), async (req, res) => {
    if (!maintenance) return res.status(503).json({ error: 'Maintenance is unavailable' });
    const result = await maintenance.beginDrain({ timeoutMs: 5000 });
    community.recordAudit(req.adminActor, 'maintenance.drain', 'system', null, result);
    res.json(result);
  });

  app.post('/admin/api/maintenance/open', requireAuth, requirePermission('MANAGE_SYSTEM'), (req, res) => {
    if (!maintenance) return res.status(503).json({ error: 'Maintenance is unavailable' });
    maintenance.endDrain();
    community.recordAudit(req.adminActor, 'maintenance.open', 'system', null, {});
    res.json({ draining: false });
  });

  app.post('/admin/api/maintenance/backup', requireAuth, requirePermission('MANAGE_SYSTEM'), (req, res) => {
    if (!maintenance) return res.status(503).json({ error: 'Maintenance is unavailable' });
    res.json(maintenance.runJob('backup'));
  });

  // ─── File library moderation ───
  app.get('/admin/api/files/pending', requireAuth, requirePermission('MODERATE_COMMUNITY'), (req, res) => {
    res.json(db.fileLibrary.pending());
  });

  app.post('/admin/api/files/:id/approve', requireAuth, requirePermission('MODERATE_COMMUNITY'), (req, res) => {
    if (!fileService) return res.status(503).json({ error: 'File storage is unavailable' });
    const file = fileService.approve(parseInt(req.params.id));
    if (!file) return res.status(404).json({ error: 'Pending file not found' });
    community.recordAudit(req.adminActor, 'file.approve', 'file', req.params.id, { filename: file.filename });
    res.json(file);
  });

  app.post('/admin/api/files/:id/reject', requireAuth, requirePermission('MODERATE_COMMUNITY'), (req, res) => {
    if (!fileService) return res.status(503).json({ error: 'File storage is unavailable' });
    const file = fileService.reject(parseInt(req.params.id));
    if (!file) return res.status(404).json({ error: 'Pending file not found' });
    community.recordAudit(req.adminActor, 'file.reject', 'file', req.params.id, { filename: file.filename });
    res.json(file);
  });

  // ─── Community control desk ───
  app.get('/admin/api/community/profiles', requireAuth, (req, res, next) => {
    try {
      if (!db.communityProfiles || typeof db.communityProfiles.listAll !== 'function') {
        return res.status(503).json({ error: 'Community profile storage is unavailable' });
      }
      res.json(db.communityProfiles.listAll({
        search: cleanText(req.query.search, 60),
        limit: Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100),
        offset: Math.max(parseInt(req.query.offset) || 0, 0),
      }));
    } catch (error) { next(error); }
  });

  app.post('/admin/api/community/profiles/:userId/visibility', requireAuth,
    requirePermission('MODERATE_COMMUNITY'), (req, res, next) => {
      try {
        if (req.body.visible !== false) return res.status(400).json({ error: 'Only the caller may opt a profile into the directory' });
        const profile = community.saveProfile(parseInt(req.params.userId), { profile_visible: false });
        community.recordAudit(req.adminActor, 'profile.visibility', 'user_profile', req.params.userId,
          { visible: false });
        res.json(profile);
      } catch (error) { next(error); }
    });

  app.get('/admin/api/community/porch', requireAuth, (req, res, next) => {
    try { res.json(community.listPorch(req.query, { includeUnapproved: true })); }
    catch (error) { next(error); }
  });

  app.post('/admin/api/community/porch', requireAuth, requirePermission('MODERATE_COMMUNITY'), (req, res, next) => {
    try {
      const post = community.createPorchPost(req.adminActor, req.body);
      community.recordAudit(req.adminActor, 'porch.create', 'porch_post', post && post.id, { type: req.body.type });
      res.status(201).json(post);
    } catch (error) { next(error); }
  });

  app.post('/admin/api/community/porch/:id/moderate', requireAuth,
    requirePermission('MODERATE_COMMUNITY'), (req, res, next) => {
      try {
        const post = community.moderatePost(req.params.id, req.body.state, req.adminActor, req.body.reason);
        if (!post) return res.status(404).json({ error: 'Porch post not found' });
        res.json(post);
      } catch (error) { next(error); }
    });

  app.get('/admin/api/audit', requireAuth, (req, res) => {
    if (!db.auditLog || typeof db.auditLog.list !== 'function') {
      return res.status(503).json({ error: 'Audit storage is unavailable' });
    }
    res.json(db.auditLog.list({ limit: Math.min(Math.max(parseInt(req.query.limit) || 100, 1), 250) }));
  });

  app.get('/admin/api/moderation', requireAuth, requirePermission('MODERATE_COMMUNITY'), (req, res) => {
    if (!db.moderationQueue) return res.status(503).json({ error: 'Moderation storage is unavailable' });
    const allowed = new Set(['open', 'in_review', 'resolved', 'dismissed']);
    const requestedState = req.query.state === undefined ? 'open' : cleanText(req.query.state, 24);
    if (requestedState !== 'all' && !allowed.has(requestedState)) {
      return res.status(400).json({ error: 'Unknown moderation state' });
    }
    const state = requestedState === 'all' ? null : requestedState;
    res.json(db.moderationQueue.list({ state, limit: Math.min(Math.max(parseInt(req.query.limit) || 100, 1), 250) }));
  });

  app.post('/admin/api/moderation/:id', requireAuth, requirePermission('MODERATE_COMMUNITY'), (req, res) => {
    if (!db.moderationQueue) return res.status(503).json({ error: 'Moderation storage is unavailable' });
    const allowed = new Set(['open', 'in_review', 'resolved', 'dismissed']);
    const state = cleanText(req.body.state, 24);
    if (!allowed.has(state)) return res.status(400).json({ error: 'Unknown moderation state' });
    const item = db.moderationQueue.update(parseInt(req.params.id), {
      state,
      assignedToUserId: req.adminActor.id,
      resolution: cleanText(req.body.resolution, 500, { multiline: true }),
    });
    if (!item) return res.status(404).json({ error: 'Moderation item not found' });
    community.recordAudit(req.adminActor, 'moderation.update', 'moderation_item', req.params.id, { state });
    res.json(item);
  });

  app.get('/admin/api/system/status', requireAuth, (req, res) => {
    const memory = process.memoryUsage();
    res.json({
      database: typeof db.healthCheck === 'function' ? db.healthCheck() : { ok: true },
      uptimeSeconds: Math.floor(process.uptime()),
      nodesOnline: nodeManager.getOnlineCount(),
      maxNodes: config.maxNodes,
      pendingPages: nodeManager.invitations ? Array.from(nodeManager.invitations.values()).filter((i) => i.status === 'pending').length : 0,
      activePrivateChats: nodeManager.chats ? nodeManager.chats.size : 0,
      memory: { rss: memory.rss, heapUsed: memory.heapUsed },
    });
  });

  app.use('/admin/api', (error, req, res, next) => {
    if (res.headersSent) return next(error);
    const clientError = error instanceof TypeError;
    res.status(clientError ? 400 : 500).json({ error: clientError ? error.message : 'Control desk operation failed' });
  });

  // ─── Admin Panel HTML ───
  app.get('/admin', (req, res) => {
    res.send(getAdminHTML(config));
  });
}

function getAdminHTML(config) {
  const bbsName = config.bbsName || 'The Nodehouse';
  const messageBases = JSON.stringify(
    config.messageBases.map(({ id, name, section, accessLevel }) => ({ id, name, section, accessLevel }))
  );

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${bbsName} SysOp Panel</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: 'Courier New', monospace;
      background: #0a0a0a;
      color: #00ff88;
      min-height: 100vh;
    }
    .login-screen {
      display: flex; align-items: center; justify-content: center;
      min-height: 100vh; flex-direction: column;
    }
    .login-screen h1 { color: #00bfff; margin-bottom: 20px; font-size: 24px; }
    .login-screen form { display: flex; flex-direction: column; width: 250px; }
    .login-screen label {
      color: #00bfff; font-size: 13px; margin-top: 8px; text-align: left;
    }
    .login-screen input {
      background: #1a1a1a; border: 1px solid #00ff88; color: #00ff88;
      padding: 10px 15px; margin: 5px 0; width: 100%; font-family: inherit;
      font-size: 14px;
    }
    .login-screen button {
      background: #00ff88; color: #0a0a0a; border: none;
      padding: 10px 30px; margin-top: 10px; cursor: pointer;
      font-family: inherit; font-weight: bold; font-size: 14px;
    }
    .login-screen button:hover { background: #00bfff; }
    .login-error { color: #ff4444; margin-top: 10px; min-height: 1.2em; }

    #admin { display: none; }
    .header {
      background: #111; border-bottom: 2px solid #00ff88;
      padding: 15px 20px; display: flex; justify-content: space-between;
      align-items: center;
    }
    .header h1 { color: #00bfff; font-size: 18px; }
    .header-right { display: flex; align-items: center; gap: 15px; flex-wrap: wrap; }
    .header-actor { color: #00ff88; font-size: 13px; }
    .header button {
      background: #333; color: #ff4444; border: 1px solid #ff4444;
      padding: 5px 15px; cursor: pointer; font-family: inherit;
    }
    .nav {
      background: #111; padding: 10px 20px;
      border-bottom: 1px solid #333; display: flex; gap: 10px;
    }
    .nav button {
      background: #1a1a1a; color: #00ff88; border: 1px solid #333;
      padding: 8px 16px; cursor: pointer; font-family: inherit;
    }
    .nav button:hover, .nav button.active { background: #00ff88; color: #0a0a0a; }
    .content { padding: 20px; max-width: 1200px; margin: 0 auto; }
    [hidden] { display: none !important; }
    .panel { display: none; }
    .panel.active { display: block; }
    .stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 15px; margin: 20px 0; }
    .stat-card {
      background: #1a1a1a; border: 1px solid #333; padding: 20px; text-align: center;
    }
    .stat-card .value { font-size: 32px; color: #00bfff; }
    .stat-card .label { color: #666; margin-top: 5px; }
    table { width: 100%; border-collapse: collapse; margin: 10px 0; }
    th { background: #1a1a1a; color: #00bfff; text-align: left; padding: 10px; border: 1px solid #333; }
    td { padding: 8px 10px; border: 1px solid #222; }
    tr:hover { background: #1a1a1a; }
    .btn {
      background: #333; color: #00ff88; border: 1px solid #00ff88;
      padding: 4px 10px; cursor: pointer; font-family: inherit; font-size: 12px;
    }
    .btn.danger { color: #ff4444; border-color: #ff4444; }
    .btn:hover { background: #00ff88; color: #0a0a0a; }
    .btn.danger:hover { background: #ff4444; color: #0a0a0a; }
    .btn:disabled { opacity: 0.4; cursor: not-allowed; }
    .btn:disabled:hover { background: #333; color: #00ff88; }
    .btn.danger:disabled:hover { background: #333; color: #ff4444; }
    .panel-error {
      display: none; background: #2a1111; border: 1px solid #ff4444;
      color: #ff7777; padding: 10px 12px; margin: 10px 0; white-space: pre-wrap;
    }
    .empty { color: #666; }
    h2 { color: #00bfff; margin-bottom: 15px; margin-top: 20px; }
    .online-dot { color: #00ff88; }
  </style>
</head>
<body>

<div class="login-screen" id="loginScreen">
  <h1>${bbsName} Admin Panel</h1>
  <form id="loginForm" novalidate>
    <label for="loginUser">Username</label>
    <input type="text" id="loginUser" name="username" placeholder="Username" autocomplete="username" autocapitalize="off" spellcheck="false" autofocus>
    <label for="loginPass">Password</label>
    <input type="password" id="loginPass" name="password" placeholder="Password" autocomplete="current-password">
    <button type="submit">Login</button>
  </form>
  <div class="login-error" id="loginError" role="alert" aria-live="polite"></div>
</div>

<div id="admin">
  <div class="header">
    <h1>${bbsName} Admin Panel</h1>
    <div class="header-right">
      <span class="header-actor" id="headerActor"></span>
      <button type="button" onclick="doLogout()">Logout</button>
    </div>
  </div>
  <div class="nav">
    <button type="button" class="active" data-panel="dashboard" onclick="showPanel('dashboard', this)">Dashboard</button>
    <button type="button" data-panel="users" data-min-level="200" onclick="showPanel('users', this)">Users</button>
    <button type="button" data-panel="messages" onclick="showPanel('messages', this)">Messages</button>
    <button type="button" data-panel="bulletins" onclick="showPanel('bulletins', this)">Bulletins</button>
    <button type="button" data-panel="files" data-min-level="100" onclick="showPanel('files', this)">Files</button>
    <button type="button" data-panel="nodes" onclick="showPanel('nodes', this)">Nodes</button>
    <button type="button" data-panel="control" onclick="showPanel('control', this)">Control Desk</button>
    <button type="button" data-panel="maintenance" data-min-level="200" onclick="showPanel('maintenance', this)">Maintenance</button>
  </div>
  <div class="content">

    <div class="panel active" id="panel-dashboard">
      <h2>Dashboard</h2>
      <div class="panel-error" id="error-dashboard" role="alert" aria-live="polite"></div>
      <div class="stat-grid" id="statsGrid"></div>
      <h2>Recent Calls</h2>
      <table id="recentCalls"><tr><th>User</th><th>Node</th><th>Login</th><th>Logout</th></tr></table>
    </div>

    <div class="panel" id="panel-users">
      <h2>User Management</h2>
      <div class="panel-error" id="error-users" role="alert" aria-live="polite"></div>
      <table id="usersTable"><tr><th>Username</th><th>Real Name</th><th>Level</th><th>Calls</th><th>Posts</th><th>Last Call</th><th>Actions</th></tr></table>
      <h2>Pending Registrations</h2>
      <table id="pendingUsersTable"><tr><th>Username</th><th>Real Name</th><th>Registered</th><th>Actions</th></tr></table>
    </div>

    <div class="panel" id="panel-messages">
      <h2>Message Management</h2>
      <div class="panel-error" id="error-messages" role="alert" aria-live="polite"></div>
      <div id="msgBaseSelect" style="margin-bottom:15px;"></div>
      <table id="messagesTable"><tr><th>ID</th><th>From</th><th>To</th><th>Subject</th><th>Date</th><th>Actions</th></tr></table>
    </div>

    <div class="panel" id="panel-bulletins">
      <h2>Bulletins</h2>
      <div class="panel-error" id="error-bulletins" role="alert" aria-live="polite"></div>
      <div id="bulletinForm" data-min-level="200" style="margin-bottom:15px;">
        <input id="bulTitle" placeholder="Title" style="background:#1a1a1a;border:1px solid #333;color:#00ff88;padding:5px;font-family:inherit;width:300px;">
        <button type="button" class="btn" onclick="addBulletin()">Add Bulletin</button>
      </div>
      <textarea id="bulBody" placeholder="Body" rows="4" data-min-level="200" style="background:#1a1a1a;border:1px solid #333;color:#00ff88;padding:5px;font-family:inherit;width:100%;margin-bottom:10px;"></textarea>
      <table id="bulletinsTable"><tr><th>ID</th><th>Title</th><th>Author</th><th>Active</th><th>Date</th><th>Actions</th></tr></table>
    </div>

    <div class="panel" id="panel-files">
      <h2>Pending File Uploads</h2>
      <div class="panel-error" id="error-files" role="alert" aria-live="polite"></div>
      <table id="filesTable"><tr><th>ID</th><th>Filename</th><th>Description</th><th>Area</th><th>Size</th><th>Uploaded By</th><th>Submitted</th><th>Actions</th></tr></table>
    </div>

    <div class="panel" id="panel-nodes">
      <h2>Online Nodes</h2>
      <div class="panel-error" id="error-nodes" role="alert" aria-live="polite"></div>
      <table id="nodesTable"><tr><th>Node</th><th>User</th><th>Activity</th><th>Connected</th></tr></table>
    </div>

    <div class="panel" id="panel-control">
      <h2>Community Control Desk</h2>
      <div class="panel-error" id="error-control" role="alert" aria-live="polite"></div>
      <div class="stat-grid" id="systemStatus"></div>
      <h2>Porch &amp; Moderation</h2>
      <table id="porchTable"><tr><th>Type</th><th>Title</th><th>Caller</th><th>Status</th><th>Actions</th></tr></table>
      <h2>Caller Cards</h2>
      <table id="profilesTable"><tr><th>Caller</th><th>Name</th><th>Interests</th><th>Visible</th><th>Actions</th></tr></table>
      <h2>Reports</h2>
      <table id="moderationTable"><tr><th>Target</th><th>Reason</th><th>State</th><th>Actions</th></tr></table>
      <h2>Recent Audit Trail</h2>
      <table id="auditTable"><tr><th>When</th><th>Action</th><th>Target</th><th>Actor</th></tr></table>
    </div>

    <div class="panel" id="panel-maintenance">
      <h2>Maintenance</h2>
      <div class="panel-error" id="error-maintenance" role="alert" aria-live="polite"></div>
      <div class="stat-grid" id="maintenanceStatus"></div>
      <div style="margin-bottom:15px; display:flex; gap:10px; flex-wrap:wrap;">
        <button type="button" class="btn" onclick="maintenanceAction('drain')">Drain Board</button>
        <button type="button" class="btn" onclick="maintenanceAction('open')">Reopen Board</button>
        <button type="button" class="btn" onclick="maintenanceAction('backup')">Run Backup</button>
      </div>
      <h2>Maintenance Jobs</h2>
      <table id="maintenanceJobs"><tr><th>Job</th><th>Last Run</th><th>Status</th><th>Result</th><th>Error</th></tr></table>
    </div>

  </div>
</div>

<script>
const tokenKey = 'nodehouse_admin_token';
const actorKey = 'nodehouse_admin_actor';
const legacyTokenKeys = ['packetbbs_admin_token', 'vibebbs_admin_token'];
const ACCESS_MODERATOR = 100;
const ACCESS_SYSOP = 200;

let token = localStorage.getItem(tokenKey) || legacyTokenKeys.map(key => localStorage.getItem(key)).find(Boolean);
if (token && !localStorage.getItem(tokenKey)) localStorage.setItem(tokenKey, token);
legacyTokenKeys.forEach(key => localStorage.removeItem(key));
let actor = null;
try {
  const rawActor = localStorage.getItem(actorKey);
  actor = rawActor ? JSON.parse(rawActor) : null;
} catch (e) {
  actor = null;
}
if (!actor || typeof actor !== 'object' || !actor.username) actor = null;

function saveActor() {
  if (actor) localStorage.setItem(actorKey, JSON.stringify(actor));
  else localStorage.removeItem(actorKey);
}

function accessLevel() {
  return actor ? Number(actor.accessLevel) || 0 : 0;
}

function hasAccess(minimum) {
  return accessLevel() >= minimum;
}

function roleLabel(level) {
  const value = Number(level) || 0;
  if (value >= ACCESS_SYSOP) return 'SysOp';
  if (value >= ACCESS_MODERATOR) return 'Moderator';
  if (value >= 10) return 'Caller';
  return 'Operator';
}

function updateHeader() {
  const el = document.getElementById('headerActor');
  if (!el) return;
  if (!actor) {
    el.textContent = '';
    return;
  }
  el.textContent = 'Signed in as ' + actor.username + ' (' + roleLabel(actor.accessLevel) +
    ', level ' + actor.accessLevel + ')';
}

function applyActorUI() {
  document.querySelectorAll('[data-min-level]').forEach(el => {
    const allowed = hasAccess(Number(el.dataset.minLevel));
    if (el.closest('.nav')) {
      el.style.display = allowed ? '' : 'none';
    } else {
      el.hidden = !allowed;
    }
  });
}

async function api(path, opts = {}) {
  opts.headers = { ...opts.headers, 'x-admin-token': token, 'Content-Type': 'application/json' };
  let r;
  try {
    r = await fetch('/admin/api/' + path, opts);
  } catch (e) {
    throw new Error('Connection error');
  }
  let data = null;
  try {
    const text = await r.text();
    data = text ? JSON.parse(text) : null;
  } catch (e) {
    data = null;
  }
  if (r.status === 401) {
    const message = (data && data.error) || 'Unauthorized';
    doLogout();
    const loginError = document.getElementById('loginError');
    if (loginError) loginError.textContent = 'Session expired. Please sign in again.';
    throw new Error(message);
  }
  if (!r.ok) {
    const message = (data && data.error) || ('Request failed (HTTP ' + r.status + ')');
    throw new Error(message);
  }
  return data;
}

function setPanelError(name, message) {
  const el = document.getElementById('error-' + name);
  if (!el) return;
  el.textContent = message ? String(message) : '';
  el.style.display = message ? 'block' : 'none';
}

function clearPanelError(name) {
  setPanelError(name, '');
}

async function doLogin() {
  const errEl = document.getElementById('loginError');
  errEl.textContent = '';
  const u = document.getElementById('loginUser').value;
  const p = document.getElementById('loginPass').value;
  try {
    const r = await fetch('/admin/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: p })
    });
    let d = null;
    try { d = await r.json(); } catch (e) { d = null; }
    if (r.ok && d && d.token) {
      token = d.token;
      actor = { id: d.id, username: d.username, accessLevel: d.accessLevel };
      localStorage.setItem(tokenKey, token);
      saveActor();
      document.getElementById('loginPass').value = '';
      showAdmin();
      applyActorUI();
      updateHeader();
      loadDashboard();
    } else {
      errEl.textContent = (d && d.error) || 'Login failed';
    }
  } catch (e) {
    errEl.textContent = 'Connection error';
  }
}

function resetPanels() {
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav button').forEach(b => b.classList.remove('active'));
  const dashboard = document.getElementById('panel-dashboard');
  if (dashboard) dashboard.classList.add('active');
  const dashboardBtn = document.querySelector('.nav button[data-panel="dashboard"]');
  if (dashboardBtn) dashboardBtn.classList.add('active');
}

function doLogout() {
  const oldToken = token;
  token = null;
  actor = null;
  localStorage.removeItem(tokenKey);
  localStorage.removeItem(actorKey);
  legacyTokenKeys.forEach(key => localStorage.removeItem(key));
  if (oldToken) {
    fetch('/admin/api/logout', {
      method: 'POST',
      headers: { 'x-admin-token': oldToken }
    }).catch(() => {});
  }
  const loginScreen = document.getElementById('loginScreen');
  const adminEl = document.getElementById('admin');
  if (loginScreen) loginScreen.style.display = 'flex';
  if (adminEl) adminEl.style.display = 'none';
  const errEl = document.getElementById('loginError');
  if (errEl) errEl.textContent = '';
  resetPanels();
  updateHeader();
  applyActorUI();
  const userField = document.getElementById('loginUser');
  if (userField) userField.focus();
}

function showAdmin() {
  document.getElementById('loginScreen').style.display = 'none';
  document.getElementById('admin').style.display = 'block';
  updateHeader();
  applyActorUI();
}

function showPanel(name, btn) {
  const panel = document.getElementById('panel-' + name);
  if (!panel) return;
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav button').forEach(b => b.classList.remove('active'));
  panel.classList.add('active');
  if (btn) {
    btn.classList.add('active');
  } else {
    const navBtn = document.querySelector('.nav button[data-panel="' + name + '"]');
    if (navBtn) navBtn.classList.add('active');
  }
  if (name === 'dashboard') loadDashboard();
  if (name === 'users') loadUsers();
  if (name === 'messages') loadMessages();
  if (name === 'bulletins') loadBulletins();
  if (name === 'files') loadFiles();
  if (name === 'nodes') loadNodes();
  if (name === 'control') loadControlDesk();
  if (name === 'maintenance') loadMaintenance();
}

async function loadDashboard() {
  clearPanelError('dashboard');
  let d;
  try {
    d = await api('stats');
  } catch (e) {
    setPanelError('dashboard', e.message);
    return;
  }
  if (!d) return;
  document.getElementById('statsGrid').innerHTML =
    statCard('Users', d.totalUsers) + statCard('Messages', d.totalMessages) +
    statCard('Total Calls', d.totalCalls) + statCard('Nodes Online', d.nodesOnline + '/' + d.maxNodes) +
    statCard('Uptime', d.uptime);
  let rows = '<tr><th>User</th><th>Node</th><th>Login</th><th>Logout</th></tr>';
  (d.recentCalls || []).forEach(c => {
    rows += '<tr><td>' + esc(c.username) + '</td><td>' + c.node_num + '</td><td>' + c.login_time + '</td><td>' +
      (c.logout_time || '<span class="online-dot">● online</span>') + '</td></tr>';
  });
  document.getElementById('recentCalls').innerHTML = rows;
}

function statCard(label, value) {
  return '<div class="stat-card"><div class="value">' + value + '</div><div class="label">' + label + '</div></div>';
}

function isGuestUser(u) {
  return Boolean(u && (u.guest || String(u.username || '').toUpperCase() === 'GUEST'));
}

function isActiveSysOpUser(u) {
  return Boolean(u && !isGuestUser(u) && Number(u.access_level) >= ACCESS_SYSOP && u.state === 'active');
}

async function loadUsers() {
  clearPanelError('users');
  let users;
  let pending;
  try {
    const results = await Promise.all([api('users'), api('users/pending')]);
    users = results[0];
    pending = results[1];
  } catch (e) {
    setPanelError('users', e.message);
    return;
  }
  if (!Array.isArray(users)) {
    setPanelError('users', 'Unexpected user list response');
    return;
  }
  const activeSysops = users.filter(isActiveSysOpUser);
  const canDelete = u => {
    if (isGuestUser(u)) return { allowed: false, reason: 'The seeded GUEST account cannot be deleted' };
    if (isActiveSysOpUser(u) && activeSysops.length <= 1) {
      return { allowed: false, reason: 'The last active SysOp cannot be deleted' };
    }
    if (actor && Number(actor.id) === Number(u.id)) {
      return { allowed: false, reason: 'You cannot delete your own active account' };
    }
    return { allowed: true, reason: '' };
  };
  let rows = '<tr><th>Username</th><th>Real Name</th><th>Level</th><th>Calls</th><th>Posts</th><th>Last Call</th><th>Actions</th></tr>';
  users.forEach(u => {
    const del = canDelete(u);
    const action = del.allowed
      ? '<button type="button" class="btn danger" onclick="deleteUser(' + u.id + ')">Del</button>'
      : '<button type="button" class="btn danger" disabled title="' + esc(del.reason) + '">Del</button>';
    rows += '<tr><td>' + esc(u.username) + '</td><td>' + esc(u.real_name || '') + '</td><td>' +
      u.access_level + '</td><td>' + u.total_calls + '</td><td>' + u.total_posts + '</td><td>' +
      esc(u.last_call_date || 'Never') + '</td><td>' + action + '</td></tr>';
  });
  document.getElementById('usersTable').innerHTML = rows;

  let pendingRows = '<tr><th>Username</th><th>Real Name</th><th>Registered</th><th>Actions</th></tr>';
  if (!Array.isArray(pending) || pending.length === 0) {
    pendingRows += '<tr><td colspan="4" class="empty">No pending registrations.</td></tr>';
  } else {
    pending.forEach(u => {
      pendingRows += '<tr><td>' + esc(u.username) + '</td><td>' + esc(u.real_name || '') + '</td><td>' +
        esc(u.created_at || '') + '</td><td>' +
        '<button type="button" class="btn" onclick="reviewPendingUser(' + u.id + ', &#39;validate&#39;)">Validate</button> ' +
        '<button type="button" class="btn danger" onclick="reviewPendingUser(' + u.id + ', &#39;reject&#39;)">Reject</button>' +
        '</td></tr>';
    });
  }
  document.getElementById('pendingUsersTable').innerHTML = pendingRows;
}

async function deleteUser(id) {
  clearPanelError('users');
  if (!confirm('Delete this user?')) return;
  try {
    await api('users/' + id, { method: 'DELETE' });
  } catch (e) {
    setPanelError('users', e.message);
    return;
  }
  loadUsers();
}

async function reviewPendingUser(id, action) {
  clearPanelError('users');
  try {
    await api('users/' + id + '/' + action, { method: 'POST' });
  } catch (e) {
    setPanelError('users', e.message);
    return;
  }
  loadUsers();
}

async function loadMessages(baseId) {
  clearPanelError('messages');
  const allMessageBases = ${messageBases};
  const bases = allMessageBases.filter(b => b.accessLevel === undefined || hasAccess(Number(b.accessLevel)));
  const selectEl = document.getElementById('msgBaseSelect');
  if (bases.length === 0) {
    selectEl.innerHTML = '';
    setPanelError('messages', 'No conferences are available to this account');
    return;
  }
  const selected = baseId || bases[0].id;
  let sel = '<select onchange="loadMsgBase(this.value)" style="background:#1a1a1a;border:1px solid #333;color:#00ff88;padding:5px;font-family:inherit;">';
  bases.forEach(b => {
    sel += '<option value="' + b.id + '"' + (Number(b.id) === Number(selected) ? ' selected' : '') + '>' +
      esc(b.name) + '</option>';
  });
  sel += '</select>';
  selectEl.innerHTML = sel;
  await loadMsgBase(selected);
}

async function loadMsgBase(baseId) {
  clearPanelError('messages');
  let msgs;
  try {
    msgs = await api('messages/' + baseId);
  } catch (e) {
    setPanelError('messages', e.message);
    return;
  }
  if (!Array.isArray(msgs)) {
    setPanelError('messages', 'Unexpected message list response');
    return;
  }
  let rows = '<tr><th>ID</th><th>From</th><th>To</th><th>Subject</th><th>Date</th><th>Actions</th></tr>';
  if (msgs.length === 0) {
    rows += '<tr><td colspan="6" class="empty">No messages in this conference.</td></tr>';
  }
  msgs.forEach(m => {
    rows += '<tr><td>' + m.id + '</td><td>' + esc(m.from_user) + '</td><td>' + esc(m.to_user) + '</td><td>' +
      esc(m.subject) + '</td><td>' + esc(m.created_at) + '</td><td><button type="button" class="btn danger" onclick="deleteMsg(' +
      m.id + ')">Del</button></td></tr>';
  });
  document.getElementById('messagesTable').innerHTML = rows;
}

async function deleteMsg(id) {
  clearPanelError('messages');
  if (!confirm('Delete this message?')) return;
  try {
    await api('messages/' + id, { method: 'DELETE' });
  } catch (e) {
    setPanelError('messages', e.message);
    return;
  }
  loadMessages();
}

async function loadBulletins() {
  clearPanelError('bulletins');
  let buls;
  try {
    buls = await api('bulletins');
  } catch (e) {
    setPanelError('bulletins', e.message);
    return;
  }
  if (!Array.isArray(buls)) {
    setPanelError('bulletins', 'Unexpected bulletin list response');
    return;
  }
  const manage = hasAccess(ACCESS_SYSOP);
  let rows = '<tr><th>ID</th><th>Title</th><th>Author</th><th>Active</th><th>Date</th><th>Actions</th></tr>';
  buls.forEach(b => {
    const actions = manage
      ? '<button type="button" class="btn" onclick="toggleBul(' + b.id + ')">Toggle</button> ' +
        '<button type="button" class="btn danger" onclick="deleteBul(' + b.id + ')">Del</button>'
      : '<span class="empty">View only</span>';
    rows += '<tr><td>' + b.id + '</td><td>' + esc(b.title) + '</td><td>' + esc(b.author) + '</td><td>' +
      (b.active ? '✓' : '✗') + '</td><td>' + esc(b.created_at) + '</td><td>' + actions + '</td></tr>';
  });
  document.getElementById('bulletinsTable').innerHTML = rows;
}

async function addBulletin() {
  clearPanelError('bulletins');
  const titleEl = document.getElementById('bulTitle');
  const bodyEl = document.getElementById('bulBody');
  const title = titleEl.value;
  const body = bodyEl.value;
  if (!title || !body) {
    setPanelError('bulletins', 'Title and body are required');
    return;
  }
  try {
    await api('bulletins', { method: 'POST', body: JSON.stringify({ title, body }) });
  } catch (e) {
    setPanelError('bulletins', e.message);
    return;
  }
  titleEl.value = '';
  bodyEl.value = '';
  await loadBulletins();
}

async function toggleBul(id) {
  clearPanelError('bulletins');
  try {
    await api('bulletins/' + id + '/toggle', { method: 'POST' });
  } catch (e) {
    setPanelError('bulletins', e.message);
    return;
  }
  loadBulletins();
}

async function deleteBul(id) {
  clearPanelError('bulletins');
  if (!confirm('Delete?')) return;
  try {
    await api('bulletins/' + id, { method: 'DELETE' });
  } catch (e) {
    setPanelError('bulletins', e.message);
    return;
  }
  loadBulletins();
}

async function loadFiles() {
  clearPanelError('files');
  let files;
  try {
    files = await api('files/pending');
  } catch (e) {
    setPanelError('files', e.message);
    return;
  }
  if (!Array.isArray(files)) {
    setPanelError('files', 'Unexpected pending file response');
    return;
  }
  let rows = '<tr><th>ID</th><th>Filename</th><th>Description</th><th>Area</th><th>Size</th><th>Uploaded By</th><th>Submitted</th><th>Actions</th></tr>';
  if (files.length === 0) {
    rows += '<tr><td colspan="8" class="empty">No pending uploads.</td></tr>';
  }
  files.forEach(f => {
    rows += '<tr><td>' + f.id + '</td><td>' + esc(f.filename || '') + '</td><td>' + esc(f.description || '') +
      '</td><td>' + esc(f.area_id) + '</td><td>' + esc(f.size) + '</td><td>' + esc(f.uploaded_by) +
      '</td><td>' + esc(f.created_at || '') + '</td><td>' +
      '<button type="button" class="btn" onclick="reviewFile(' + f.id + ', &#39;approve&#39;)">Approve</button> ' +
      '<button type="button" class="btn danger" onclick="reviewFile(' + f.id + ', &#39;reject&#39;)">Reject</button>' +
      '</td></tr>';
  });
  document.getElementById('filesTable').innerHTML = rows;
}

async function reviewFile(id, action) {
  clearPanelError('files');
  try {
    await api('files/' + id + '/' + action, { method: 'POST' });
  } catch (e) {
    setPanelError('files', e.message);
    return;
  }
  loadFiles();
}

async function loadNodes() {
  clearPanelError('nodes');
  let nodes;
  try {
    nodes = await api('nodes');
  } catch (e) {
    setPanelError('nodes', e.message);
    return;
  }
  if (!Array.isArray(nodes)) {
    setPanelError('nodes', 'Unexpected node list response');
    return;
  }
  let rows = '<tr><th>Node</th><th>User</th><th>Activity</th><th>Connected</th></tr>';
  nodes.forEach(n => {
    rows += '<tr><td>' + n.nodeNum + '</td><td>' + esc(n.username || '(logging in)') + '</td><td>' +
      esc(n.activity || 'Idle') + '</td><td>' + esc(n.connectedAt) + '</td></tr>';
  });
  document.getElementById('nodesTable').innerHTML = rows;
}

async function loadControlDesk() {
  clearPanelError('control');
  const results = await Promise.allSettled([
    api('system/status'),
    api('community/porch'),
    api('audit?limit=50'),
    api('moderation'),
    api('community/profiles')
  ]);
  const failures = [];
  const valueAt = index => {
    const result = results[index];
    if (result.status === 'fulfilled') return result.value;
    failures.push(result.reason && result.reason.message ? result.reason.message : 'Request failed');
    return null;
  };
  const status = valueAt(0);
  const posts = valueAt(1);
  const audit = valueAt(2);
  const moderation = valueAt(3);
  const profiles = valueAt(4);
  if (failures.length) setPanelError('control', Array.from(new Set(failures)).join(' | '));

  if (status) {
    document.getElementById('systemStatus').innerHTML = statCard('Database', status.database ? 'ONLINE' : 'UNKNOWN') +
      statCard('Private Chats', status.activePrivateChats) + statCard('Pending Pages', status.pendingPages) +
      statCard('Memory', Math.round(status.memory.rss / 1048576) + ' MB');
  }
  if (Array.isArray(posts)) {
    let rows = '<tr><th>Type</th><th>Title</th><th>Caller</th><th>Status</th><th>Actions</th></tr>';
    posts.forEach(p => {
      rows += '<tr><td>' + esc(p.notice_type) + '</td><td>' + esc(p.title) + '</td><td>' +
        esc(p.author_username) + '</td><td>' + esc(p.status) + '</td><td>' +
        '<button type="button" class="btn" onclick="moderatePorch(' + p.id + ', &#39;active&#39;)">Approve</button> ' +
        '<button type="button" class="btn danger" onclick="moderatePorch(' + p.id + ', &#39;removed&#39;)">Remove</button></td></tr>';
    });
    document.getElementById('porchTable').innerHTML = rows;
  }
  if (Array.isArray(audit)) {
    let rows = '<tr><th>When</th><th>Action</th><th>Target</th><th>Actor</th></tr>';
    audit.forEach(e => {
      rows += '<tr><td>' + esc(e.created_at) + '</td><td>' + esc(e.action) +
        '</td><td>' + esc(e.target_type + (e.target_id ? ':' + e.target_id : '')) + '</td><td>' +
        esc(e.actor_user_id || 'system') + '</td></tr>';
    });
    document.getElementById('auditTable').innerHTML = rows;
  }
  if (Array.isArray(moderation)) {
    let rows = '<tr><th>Target</th><th>Reason</th><th>State</th><th>Actions</th></tr>';
    moderation.forEach(m => {
      rows += '<tr><td>' + esc(m.target_type + ':' + m.target_id) + '</td><td>' +
        esc(m.reason) + '</td><td>' + esc(m.state) + '</td><td>' +
        '<button type="button" class="btn" onclick="resolveReport(' + m.id + ', &#39;resolved&#39;)">Resolve</button> ' +
        '<button type="button" class="btn danger" onclick="resolveReport(' + m.id + ', &#39;dismissed&#39;)">Dismiss</button>' +
        '</td></tr>';
    });
    document.getElementById('moderationTable').innerHTML = rows;
  }
  if (Array.isArray(profiles)) {
    let rows = '<tr><th>Caller</th><th>Name</th><th>Interests</th><th>Visible</th><th>Actions</th></tr>';
    profiles.forEach(p => {
      rows += '<tr><td>' + esc(p.username) + '</td><td>' + esc(p.display_name) + '</td><td>' +
        esc(p.interests) + '</td><td>' + (p.profile_visible ? 'yes' : 'no') + '</td><td>' +
        (p.profile_visible ? '<button type="button" class="btn" onclick="setProfileVisibility(' + p.user_id + ',false)">Hide</button>' : '—') +
        '</td></tr>';
    });
    document.getElementById('profilesTable').innerHTML = rows;
  }
}

async function moderatePorch(id, state) {
  clearPanelError('control');
  try {
    await api('community/porch/' + id + '/moderate', { method: 'POST', body: JSON.stringify({ state }) });
  } catch (e) {
    setPanelError('control', e.message);
    return;
  }
  loadControlDesk();
}

async function resolveReport(id, state) {
  clearPanelError('control');
  try {
    await api('moderation/' + id, { method: 'POST', body: JSON.stringify({ state }) });
  } catch (e) {
    setPanelError('control', e.message);
    return;
  }
  loadControlDesk();
}

async function setProfileVisibility(userId, visible) {
  clearPanelError('control');
  try {
    await api('community/profiles/' + userId + '/visibility', {
      method: 'POST', body: JSON.stringify({ visible: visible })
    });
  } catch (e) {
    setPanelError('control', e.message);
    return;
  }
  loadControlDesk();
}

async function loadMaintenance() {
  clearPanelError('maintenance');
  let data;
  try {
    data = await api('maintenance');
  } catch (e) {
    setPanelError('maintenance', e.message);
    return;
  }
  if (!data) return;
  document.getElementById('maintenanceStatus').innerHTML =
    statCard('Board State', data.draining ? 'DRAINING' : 'OPEN') +
    statCard('Drain Active', data.draining ? 'YES' : 'NO');
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  let rows = '<tr><th>Job</th><th>Last Run</th><th>Status</th><th>Result</th><th>Error</th></tr>';
  if (jobs.length === 0) {
    rows += '<tr><td colspan="5" class="empty">No maintenance jobs.</td></tr>';
  }
  jobs.forEach(job => {
    rows += '<tr><td>' + esc(job.name) + '</td><td>' + esc(job.lastRunAt || 'Never') + '</td><td>' +
      esc(job.lastStatus || '') + '</td><td>' + esc(job.lastResult || '') + '</td><td>' +
      esc(job.lastError || '') + '</td></tr>';
  });
  document.getElementById('maintenanceJobs').innerHTML = rows;
}

async function maintenanceAction(action) {
  clearPanelError('maintenance');
  try {
    await api('maintenance/' + action, { method: 'POST' });
  } catch (e) {
    setPanelError('maintenance', e.message);
    return;
  }
  await loadMaintenance();
}

function esc(s) {
  const d = document.createElement('div');
  d.textContent = s === undefined || s === null ? '' : String(s);
  return d.innerHTML;
}

document.getElementById('loginForm').addEventListener('submit', function (event) {
  event.preventDefault();
  doLogin();
});

async function startSession() {
  if (!token) {
    const userField = document.getElementById('loginUser');
    if (userField) userField.focus();
    return;
  }
  showAdmin();
  if (!actor) {
    try {
      const me = await api('me');
      if (me && me.username) {
        actor = me;
        saveActor();
      }
    } catch (e) {
      return;
    }
  }
  applyActorUI();
  updateHeader();
  loadDashboard();
}

startSession();

</script>
</body>
</html>`;
}

module.exports = { setupAdminPanel };
