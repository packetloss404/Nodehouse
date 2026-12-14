// BBS Session - State machine for a single user connection
const ansi = require('./ansi');
const db = require('./database');
const config = require('../../config.json');
const { createReaderService } = require('./reader-service');
const { createMessageService } = require('./message-service');
const { createDailyCallService } = require('./daily-call-service');
const { canBrowse, canWrite, canAccessFileArea } = require('./caller-access');
const { CommunityService } = require('./community-service');
const { DoorService } = require('../services/door-service');
const { AnsiGallery } = require('../services/ansi-gallery');

const MAX_INPUT_BUFFER_LENGTH = 4096;
const MAX_INPUT_CHUNK_BYTES = 64 * 1024;
const MAX_LOGIN_ATTEMPTS_PER_SESSION = 5;
const MIN_USER_PASSWORD_LENGTH = 8;
// Row 25 is the pinned rail; rows 1..24 scroll. A terminal reporting fewer
// than 25 rows keeps the plain, unpinned output (and no scroll region). Clients
// that report no size (most Telnet clients) are assumed to have 25 rows; the
// browser terminal reports its real size in the WebSocket URL query.
const RAIL_ROW = 25;
const RAIL_MIN_ROWS = 25;
const DEFAULT_TERMINAL_ROWS = 25;

const STATES = {
  LOGIN_USERNAME: 'login_username',
  LOGIN_PASSWORD: 'login_password',
  NEW_USER_USERNAME: 'new_user_username',
  NEW_USER_PASSWORD: 'new_user_password',
  NEW_USER_CONFIRM: 'new_user_confirm',
  NEW_USER_REALNAME: 'new_user_realname',
  LOGON_SUMMARY: 'logon_summary',
  MAIN_MENU: 'main_menu',
  MESSAGE_BASES: 'message_bases',
  MESSAGE_LIST: 'message_list',
  MESSAGE_READ: 'message_read',
  QUOTE_PICK: 'quote_pick',
  MESSAGE_WRITE_TO: 'message_write_to',
  MESSAGE_WRITE_SUBJECT: 'message_write_subject',
  MESSAGE_WRITE_BODY: 'message_write_body',
  MORE_PROMPT: 'more_prompt',
  FILE_AREAS: 'file_areas',
  FILE_LIST: 'file_list',
  FILE_UPLOAD_NAME: 'file_upload_name',
  DOOR_GAMES: 'door_games',
  DOOR_PLAYING: 'door_playing',
  BULLETINS: 'bulletins',
  WHOS_ONLINE: 'whos_online',
  LAST_CALLERS: 'last_callers',
  SYSTEM_STATS: 'system_stats',
  USER_SETTINGS: 'user_settings',
  USER_SETTINGS_FIELD: 'user_settings_field',
  CHAT_ROOMS: 'chat_rooms',
  CHAT_ACTIVE: 'chat_active',
  GRAFFITI_WALL: 'graffiti_wall',
  GRAFFITI_WRITE: 'graffiti_write',
  NOTE_WRITE: 'note_write',
  PRIVATE_MAIL_MENU: 'private_mail_menu',
  PRIVATE_MAIL_INBOX: 'private_mail_inbox',
  PRIVATE_MAIL_READ: 'private_mail_read',
  PRIVATE_MAIL_WRITE_TO: 'private_mail_write_to',
  PRIVATE_MAIL_WRITE_SUBJECT: 'private_mail_write_subject',
  PRIVATE_MAIL_WRITE_BODY: 'private_mail_write_body',
  POLLS_LIST: 'polls_list',
  POLL_VIEW: 'poll_view',
  POLL_VOTE: 'poll_vote',
  MOTD: 'motd',
  GOODBYE: 'goodbye',
  PAGE_SYSOP: 'page_sysop',
  DAILY_CALL: 'daily_call',
  READER_SETUP: 'reader_setup',
  SCAN_DESK: 'scan_desk',
  DRAFTS: 'drafts',
  MESSAGE_SEARCH: 'message_search',
  MESSAGE_RESULTS: 'message_results',
  THREAD_LIST: 'thread_list',
  FRONT_PORCH: 'front_porch',
  DIRECTORY: 'directory',
  PROFILE_EDIT: 'profile_edit',
  PORCH_POST: 'porch_post',
  NODE_LOBBY: 'node_lobby',
  PAGE_TARGET: 'page_target',
  PAGE_MESSAGE: 'page_message',
  PAGE_RESPONSE: 'page_response',
  PRIVATE_CHAT: 'private_chat',
  TELEGRAM_TO: 'telegram_to',
  TELEGRAM_BODY: 'telegram_body',
  ANSI_GALLERY: 'ansi_gallery',
  PACKET_MENU: 'packet_menu',
  DOOR_LEADERBOARD: 'door_leaderboard',
  PAUSE: 'pause',
};

// New commands and states need an explicit browse grant. Mixed menus allow
// only their read and navigation commands, including scoped file downloads.
// How many recent messages a conference list keeps addressable in a session.
const MESSAGE_LIST_WINDOW = 200;

const READ_ONLY_INPUT = {  [STATES.LOGON_SUMMARY]: true,
  [STATES.MOTD]: true,
  [STATES.MAIN_MENU]: /^[MEFDBTCNLORVWYUHIAKZSG?]?$/,
  [STATES.MESSAGE_BASES]: /^(?:[QNC]|\d+)?$/,
  [STATES.MESSAGE_LIST]: /^(?:[QNS]|\d+)?$/,
  [STATES.MESSAGE_READ]: /^[TNPQ]?$/,
  [STATES.MORE_PROMPT]: true,
  [STATES.FILE_AREAS]: /^(?:Q|\d+)?$/,
  [STATES.FILE_LIST]: /^(?:Q|D\s*\d+)?$/,
  [STATES.DOOR_GAMES]: /^[QL]?$/,
  [STATES.DOOR_LEADERBOARD]: true,
  [STATES.BULLETINS]: true,
  [STATES.WHOS_ONLINE]: true,
  [STATES.LAST_CALLERS]: true,
  [STATES.SYSTEM_STATS]: true,
  [STATES.USER_SETTINGS]: /^Q?$/,
  [STATES.CHAT_ROOMS]: /^Q?$/,
  [STATES.GRAFFITI_WALL]: /^Q?$/,
  [STATES.PRIVATE_MAIL_MENU]: /^[QI]?$/,
  [STATES.PRIVATE_MAIL_INBOX]: /^(?:Q|\d+)?$/,
  [STATES.PRIVATE_MAIL_READ]: /^Q?$/,
  [STATES.POLLS_LIST]: /^(?:Q|\d+)?$/,
  [STATES.POLL_VIEW]: true,
  [STATES.POLL_VOTE]: /^Q?$/,
  [STATES.DAILY_CALL]: /^[NEBFHQ]?$/,
  [STATES.SCAN_DESK]: true,
  [STATES.MESSAGE_SEARCH]: true,
  [STATES.MESSAGE_RESULTS]: true,
  [STATES.THREAD_LIST]: /^(?:Q|\d+)?$/,
  [STATES.FRONT_PORCH]: /^[DQ]?$/,
  [STATES.DIRECTORY]: true,
  [STATES.NODE_LOBBY]: /^Q?$/,
  [STATES.ANSI_GALLERY]: true,
  [STATES.PACKET_MENU]: /^Q?$/,
  [STATES.PAUSE]: true,
};

function selectQuoteLines(lines, input) {
  const text = String(input || '').trim();
  if (!text) return lines.slice(0, 40);
  const picked = [];
  for (const part of text.split(',')) {
    const range = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!range) continue;
    const start = Math.max(1, Number(range[1]));
    const end = Math.min(lines.length, Number(range[2] || range[1]));
    for (let index = start; index <= end; index += 1) {
      if (lines[index - 1] !== undefined) picked.push(lines[index - 1]);
    }
  }
  return picked.slice(0, 40);
}

class BBSSession {
  constructor(transport, nodeNum, nodeManager, security = {}) {
    this.transport = transport;
    this.nodeNum = nodeNum;
    this.nodeManager = nodeManager;
    this.user = null;
    this.state = STATES.LOGIN_USERNAME;
    this.inputBuffer = '';
    this.inputEcho = true;
    this.callLogId = null;
    this.endReason = null;
    this.sessionEnded = false;
    this.security = security;
    this.reader = createReaderService(db);
    this.messageService = createMessageService(db);
    this.dailyCall = createDailyCallService(db);
    this.community = new CommunityService(db);
    this.doorService = new DoorService(db);
    this.gallery = new AnsiGallery();
    this.packetService = security.packetService || null;
    this.fileService = security.fileService || null;
    this.loginAttempts = 0;
    // Set while an async password check or account creation is in flight; any
    // further input for this session is discarded until it resolves.
    this.pendingLogin = false;
    // Bytes that arrived while password verification was in flight.
    this.pendingInput = [];
    // Telnet byte-stream parser state, kept across reads.
    this.telnetState = 'data';
    // Idle accounting: the limit depends on whether the caller has identified.
    this.lastActivity = Date.now();
    this.idleWarned = false;
    // Output paging: null when idle, { pages, index, onDone } while paging.
    this.moreState = null;
    this.moreNonstop = false;

    // State-specific data
    this.stateData = {};
    this.previousState = null;
    this.pauseCallback = null;

    // Terminal geometry reported by the transport (WebSocket query). Unknown
    // clients fall back to DEFAULT_TERMINAL_ROWS; see railRowCount().
    const reportedRows = Number(security.rows);
    this.reportedRows = Number.isFinite(reportedRows) && reportedRows > 0
      ? Math.floor(reportedRows)
      : null;
    this.scrollRegionActive = false;
    this.drawingRail = false;

    // Door game instance
    this.doorGame = null;

    this.showWelcome();
  }

  showWelcome() {
    this.write(ansi.art.welcome());
    this.write(ansi.art.loginPrompt());
    this.prompt('Username: ');
  }

  write(data) {
    try {
      // Normalize line endings: bare \n → \r\n for proper terminal display
      let normalized = data.replace(/\r?\n/g, '\r\n');
      // ESC[2J clears the whole display, including row 25. Re-pin the rail at
      // the end of the same write so every cleared screen gets its rail back
      // even when no prompt follows immediately (pagers, art, pause screens),
      // and so callers still observe one output chunk per screen.
      if (!this.drawingRail && normalized.includes('\x1b[2J')) {
        const status = this.railStatus();
        if (status) {
          this.drawingRail = true;
          try {
            normalized += ansi.railOverlay(status, RAIL_ROW);
          } finally {
            this.drawingRail = false;
          }
        }
      }
      this.transport.write(normalized);
    } catch (e) {
      // Connection may have closed
    }
  }

  prompt(text) {
    this.drawRail();
    this.write(`${ansi.brightCyan}    ${text}${ansi.brightWhite}`);
  }

  // Row-25 status rail. The actual screen is a 24-row scrolling region; the
  // rail is drawn outside it and re-emitted on every prompt and after every
  // clear, so it stays visible while the caller's content scrolls.
  railEnabled() {
    return config.statusRail !== false && process.env.NODEHOUSE_STATUS_RAIL !== '0';
  }

  railRowCount() {
    if (this.reportedRows) return this.reportedRows;
    const envRows = Number(process.env.NODEHOUSE_TERMINAL_ROWS);
    if (Number.isFinite(envRows) && envRows > 0) return Math.floor(envRows);
    return DEFAULT_TERMINAL_ROWS;
  }

  railFitsTerminal() {
    return this.railRowCount() >= RAIL_MIN_ROWS;
  }

  railCanDisplay() {
    return this.railEnabled() && this.railFitsTerminal();
  }

  // Text-entry and transient states do not get the rail: repeating a cyan bar
  // between every line of a message or chat makes the text unreadable.
  static RAIL_SUPPRESSED = new Set([
    'message_write_to', 'message_write_subject', 'message_write_body',
    'private_mail_write_to', 'private_mail_write_subject', 'private_mail_write_body',
    'chat_active', 'more_prompt', 'graffiti_write', 'note_write', 'porch_post',
    'profile_edit', 'telegram_to', 'telegram_body', 'page_target', 'page_message',
    'file_upload_name', 'goodbye',
  ]);

  railStatus() {
    if (!this.user || !this.railCanDisplay()) return null;
    if (BBSSession.RAIL_SUPPRESSED.has(this.state)) return null;
    return this.getMainStatus();
  }

  // Called just before every prompt. The leading/trailing CRLF keep the rail
  // on its own line when a client or test flattens escape sequences.
  // Replays input that arrived while an async login step was pending, one
  // chunk at a time, so scripted clients that pipeline lines still work.
  flushPendingInput() {
    if (this.pendingLogin || this.pendingInput.length === 0 || this.sessionEnded) return;
    const queued = this.pendingInput;
    this.pendingInput = [];
    for (const chunk of queued) {
      if (this.sessionEnded) return;
      this.handleData(chunk);
      if (this.pendingLogin) break;
    }
  }

  drawRail() {
    const status = this.railStatus();
    if (!status || this.drawingRail) return false;
    this.drawingRail = true;
    try {
      this.write(`\r\n${ansi.railSequence(status, RAIL_ROW)}\r\n`);
    } finally {
      this.drawingRail = false;
    }
    return true;
  }

  // Called after any write that contains ESC[2J. The save/restore pair wraps
  // the CRLF boundaries, so the caller's cursor is exactly where the content
  // left it when this returns.
  drawRailOverlay() {
    const status = this.railStatus();
    if (!status || this.drawingRail) return false;
    this.drawingRail = true;
    try {
      this.write(ansi.railOverlay(status, RAIL_ROW));
    } finally {
      this.drawingRail = false;
    }
    return true;
  }

  // Establish the 24-row scrolling area and paint the rail once at login.
  enableRailRegion() {
    if (this.scrollRegionActive || !this.railCanDisplay()) return;
    this.scrollRegionActive = true;
    this.write(ansi.scrollRegion(1, RAIL_ROW - 1));
    this.drawRailOverlay();
  }

  resetScrollRegion() {
    if (!this.scrollRegionActive) return;
    this.scrollRegionActive = false;
    this.write(ansi.resetScrollRegion);
  }

  receiveAsync(message) {
    this.write(`\r${ansi.eraseLine}${message}`);
    const prompts = {
      [STATES.CHAT_ACTIVE]: '> ', [STATES.PRIVATE_CHAT]: 'private> ',
      [STATES.MESSAGE_WRITE_BODY]: '│ ', [STATES.NODE_LOBBY]: 'Node command: ',
      [STATES.MORE_PROMPT]: 'More: ',
      [STATES.MAIN_MENU]: 'Main> ', [STATES.MESSAGE_BASES]: 'Conference #: ',
      [STATES.MESSAGE_LIST]: 'Message command: ', [STATES.MESSAGE_READ]: 'F/R/T/U/N/P/C/Q: ',
      [STATES.MESSAGE_WRITE_TO]: 'To: ', [STATES.MESSAGE_WRITE_SUBJECT]: 'Subject: ',
      [STATES.FILE_AREAS]: 'Area #: ', [STATES.FILE_LIST]: 'Command: ',
      [STATES.FILE_UPLOAD_NAME]: 'Upload filename: ',
      [STATES.DOOR_GAMES]: 'Door #: ', [STATES.USER_SETTINGS]: 'Setting #: ',
      [STATES.CHAT_ROOMS]: 'Room #: ', [STATES.GRAFFITI_WALL]: 'Command: ',
      [STATES.GRAFFITI_WRITE]: 'One-liner: ', [STATES.NOTE_WRITE]: 'Note: ',
      [STATES.PRIVATE_MAIL_MENU]: 'Command: ', [STATES.PRIVATE_MAIL_INBOX]: 'Mail #: ', [STATES.POLLS_LIST]: 'Poll #: ',
      [STATES.DAILY_CALL]: 'Daily command: ', [STATES.READER_SETUP]: 'Reader command: ',
      [STATES.SCAN_DESK]: 'Scan: ', [STATES.DRAFTS]: 'Draft #: ',
      [STATES.MESSAGE_SEARCH]: 'Search messages: ', [STATES.MESSAGE_RESULTS]: 'Result message #, or Q: ',
      [STATES.THREAD_LIST]: 'Thread message #, or Q: ', [STATES.FRONT_PORCH]: 'Porch command: ',
      [STATES.PROFILE_EDIT]: 'Caller card: ', [STATES.PORCH_POST]: 'Porch post: ',
      [STATES.PAGE_TARGET]: 'Page caller or node #: ', [STATES.PAGE_MESSAGE]: 'Page note: ',
      [STATES.TELEGRAM_TO]: 'Telegram to: ', [STATES.TELEGRAM_BODY]: 'Telegram text: ',
      [STATES.ANSI_GALLERY]: 'Gallery #: ', [STATES.PACKET_MENU]: 'Packet command: ',
    };
    this.prompt(prompts[this.state] || '> ');
    if (this.inputBuffer) this.write(this.inputEcho ? this.inputBuffer : '*'.repeat(this.inputBuffer.length));
  }

  handleData(data) {
    if (this.sessionEnded || this.pendingLogin) return;
    this.lastActivity = Date.now();
    this.idleWarned = false;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buf.length > MAX_INPUT_CHUNK_BYTES) {
      this.endConnection('Input limit exceeded.');
      return;
    }

    for (let i = 0; i < buf.length; i++) {
      const byte = buf[i];

      // Telnet parsing must survive chunk boundaries: a subnegotiation (SB…SE)
      // can arrive split across reads, and a chunk-local skip would type its
      // payload into the caller's input line.
      const telnetState = this.telnetState || 'data';
      if (telnetState !== 'data') {
        if (telnetState === 'iac') {
          if (byte === 0xFA) this.telnetState = 'sb';
          else if (byte === 0xFB || byte === 0xFC || byte === 0xFD || byte === 0xFE) this.telnetState = 'option';
          else this.telnetState = 'data';
        } else if (telnetState === 'option') {
          this.telnetState = 'data';
        } else if (telnetState === 'sb') {
          if (byte === 0xFF) this.telnetState = 'sbIac';
        } else if (telnetState === 'sbIac') {
          this.telnetState = byte === 0xF0 ? 'data' : 'sb';
        }
        continue;
      }
      if (byte === 0xFF) {
        this.telnetState = 'iac';
        continue;
      }

      // Backspace
      if (byte === 0x08 || byte === 0x7F) {
        if (this.inputBuffer.length > 0) {
          this.inputBuffer = this.inputBuffer.slice(0, -1);
          this.write('\b \b');
        }
        continue;
      }

      // Enter (CR or LF)
      if (byte === 0x0D || byte === 0x0A) {
        // Skip LF after CR
        if (byte === 0x0D && i + 1 < buf.length && buf[i + 1] === 0x0A) {
          i++;
        }
        this.write('\r\n');
        const input = this.inputBuffer.trim();
        this.inputBuffer = '';
        this.processInput(input);
        if (this.sessionEnded) return;
        // An async password check is now in flight; discard any pipelined
        // bytes from this chunk rather than acting on them early.
        if (this.pendingLogin) {
          this.inputBuffer = '';
          return;
        }
        continue;
      }

      // Regular printable character
      if (byte >= 0x20 && byte < 0x7F) {
        if (this.inputBuffer.length >= MAX_INPUT_BUFFER_LENGTH) {
          this.write('\x07');
          continue;
        }
        const char = String.fromCharCode(byte);
        this.inputBuffer += char;
        if (this.inputEcho) {
          this.write(char);
        } else {
          this.write('*');
        }
      }
    }
  }

  // Handle single-key input (no Enter required)
  handleSingleKey(data) {
    if (this.pendingLogin) return null;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    for (let i = 0; i < buf.length; i++) {
      const byte = buf[i];
      if (byte === 0xFF) { i += 2; continue; }
      if (byte >= 0x20 && byte < 0x7F) {
        return String.fromCharCode(byte).toUpperCase();
      }
      if (byte === 0x0D || byte === 0x0A) return '\r';
    }
    return null;
  }

  reportHandlerError(error) {
    // Report to the caller, and record it: an exception that only reaches the
    // terminal is invisible to the operator.
    console.error('[nodehouse] handler error', {
      state: this.state,
      user: this.user ? this.user.username : null,
      node: this.nodeNum,
      message: String(error?.message || error),
      stack: error?.stack,
    });
    const message = String(error?.message || 'Command failed')
      .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g, '')
      .replace(/[\r\n\0]/g, ' ').slice(0, 120);
    this.write(`${ansi.brightRed}    ${message}${ansi.reset}\r\n`);
    this.prompt('Try again: ');
  }

  processInput(input) {
    if (this.sessionEnded || this.pendingLogin) return;
    let result;
    try {
      result = this.processInputUnchecked(input);
    } catch (error) {
      this.reportHandlerError(error);
      return;
    }
    if (result && typeof result.then === 'function') {
      return result.catch((error) => {
        this.reportHandlerError(error);
      });
    }
    return undefined;
  }

  processInputUnchecked(input) {
    if (this.sessionEnded) return;
    if (this.user) {
      const current = db.users.getById(this.user.id);
      if (!canBrowse(current, config) || current.access_level !== this.user.access_level ||
          canWrite(current) !== canWrite(this.user)) {
        this.endConnection('Account access changed. Sign in again.');
        return;
      }
      this.user = current;
      const allowed = READ_ONLY_INPUT[this.state];
      if (!canWrite(current) && allowed !== true && !allowed?.test(input.toUpperCase())) {
        const message = current.guest
          ? 'Guest accounts can read the board but cannot post or change it. Type NEW at logon to register.'
          : 'Your account is awaiting validation. You can read, but not change the board yet.';
        this.write(`\r\n${ansi.brightYellow}    ${message}${ansi.reset}\r\n`);
        this.showMainMenu();
        return;
      }
    }
    switch (this.state) {
      case STATES.LOGIN_USERNAME:
        this.handleLoginUsername(input);
        break;
      case STATES.LOGIN_PASSWORD:
        return this.handleLoginPassword(input);
      case STATES.NEW_USER_USERNAME:
        this.handleNewUserUsername(input);
        break;
      case STATES.NEW_USER_PASSWORD:
        this.handleNewUserPassword(input);
        break;
      case STATES.NEW_USER_CONFIRM:
        this.handleNewUserConfirm(input);
        break;
      case STATES.NEW_USER_REALNAME:
        return this.handleNewUserRealname(input);
      case STATES.LOGON_SUMMARY:
        this.continueAfterLogon();
        break;
      case STATES.MAIN_MENU:
        this.handleMainMenu(input);
        break;
      case STATES.MESSAGE_BASES:
        this.handleMessageBases(input);
        break;
      case STATES.MESSAGE_LIST:
        this.handleMessageList(input);
        break;
      case STATES.MESSAGE_READ:
        this.handleMessageRead(input);
        break;
      case STATES.QUOTE_PICK:
        this.handleQuotePick(input);
        break;
      case STATES.MESSAGE_WRITE_TO:
        this.handleMessageWriteTo(input);
        break;
      case STATES.MESSAGE_WRITE_SUBJECT:
        this.handleMessageWriteSubject(input);
        break;
      case STATES.MESSAGE_WRITE_BODY:
        this.handleMessageWriteBody(input);
        break;
      case STATES.MORE_PROMPT:
        this.handleMore(input);
        break;
      case STATES.FILE_AREAS:
        this.handleFileAreas(input);
        break;
      case STATES.FILE_LIST:
        this.handleFileList(input);
        break;
      case STATES.FILE_UPLOAD_NAME:
        this.handleFileUploadName(input);
        break;
      case STATES.DOOR_GAMES:
        this.handleDoorGames(input);
        break;
      case STATES.DOOR_PLAYING:
        if (this.doorGame) {
          this.doorGame.handleInput(input);
        }
        break;
      case STATES.BULLETINS:
        this.handleBulletins(input);
        break;
      case STATES.WHOS_ONLINE:
      case STATES.LAST_CALLERS:
      case STATES.SYSTEM_STATS:
      case STATES.PAGE_SYSOP:
        this.showMainMenu();
        break;
      case STATES.DAILY_CALL:
        this.handleDailyCall(input);
        break;
      case STATES.READER_SETUP:
        this.handleReaderSetup(input);
        break;
      case STATES.SCAN_DESK:
        this.handleScanDesk(input);
        break;
      case STATES.DRAFTS:
        this.handleDrafts(input);
        break;
      case STATES.MESSAGE_SEARCH:
        this.handleMessageSearch(input);
        break;
      case STATES.MESSAGE_RESULTS:
        this.handleMessageResults(input);
        break;
      case STATES.THREAD_LIST:
        this.handleThreadList(input);
        break;
      case STATES.FRONT_PORCH:
        this.handleFrontPorch(input);
        break;
      case STATES.DIRECTORY:
        this.handleDirectory(input);
        break;
      case STATES.PROFILE_EDIT:
        this.handleProfileEdit(input);
        break;
      case STATES.PORCH_POST:
        this.handlePorchPost(input);
        break;
      case STATES.NODE_LOBBY:
        this.handleNodeLobby(input);
        break;
      case STATES.PAGE_TARGET:
        this.handlePageTarget(input);
        break;
      case STATES.PAGE_MESSAGE:
        this.handlePageMessage(input);
        break;
      case STATES.PAGE_RESPONSE:
        this.handlePageResponse(input);
        break;
      case STATES.PRIVATE_CHAT:
        this.handlePrivateChat(input);
        break;
      case STATES.TELEGRAM_TO:
        this.handleTelegramTo(input);
        break;
      case STATES.TELEGRAM_BODY:
        this.handleTelegramBody(input);
        break;
      case STATES.ANSI_GALLERY:
        this.handleAnsiGallery(input);
        break;
      case STATES.PACKET_MENU:
        this.handlePacketMenu(input);
        break;
      case STATES.DOOR_LEADERBOARD:
        this.showDoorGames();
        break;
      case STATES.PAUSE:
        if (this.pauseCallback) {
          const cb = this.pauseCallback;
          this.pauseCallback = null;
          cb();
        }
        break;
      case STATES.USER_SETTINGS:
        this.handleUserSettings(input);
        break;
      case STATES.USER_SETTINGS_FIELD:
        this.handleUserSettingsField(input);
        break;
      case STATES.CHAT_ROOMS:
        this.handleChatRooms(input);
        break;
      case STATES.CHAT_ACTIVE:
        this.handleChatActive(input);
        break;
      case STATES.GRAFFITI_WALL:
        this.handleGraffitiWall(input);
        break;
      case STATES.GRAFFITI_WRITE:
        this.handleGraffitiWrite(input);
        break;
      case STATES.NOTE_WRITE:
        this.handleNoteWrite(input);
        break;
      case STATES.PRIVATE_MAIL_MENU:
        this.handlePrivateMailMenu(input);
        break;
      case STATES.PRIVATE_MAIL_INBOX:
        this.handlePrivateMailInbox(input);
        break;
      case STATES.PRIVATE_MAIL_READ:
        this.handlePrivateMailRead(input);
        break;
      case STATES.PRIVATE_MAIL_WRITE_TO:
        this.handlePrivateMailWriteTo(input);
        break;
      case STATES.PRIVATE_MAIL_WRITE_SUBJECT:
        this.handlePrivateMailWriteSubject(input);
        break;
      case STATES.PRIVATE_MAIL_WRITE_BODY:
        this.handlePrivateMailWriteBody(input);
        break;
      case STATES.POLLS_LIST:
        this.handlePollsList(input);
        break;
      case STATES.POLL_VIEW:
        this.handlePollView(input);
        break;
      case STATES.POLL_VOTE:
        this.handlePollVote(input);
        break;
      case STATES.MOTD:
        this.showMainMenu(true);
        break;
      default:
        this.showMainMenu();
    }
  }

  // ─── LOGIN ───────────────────────────────────────────────

  handleLoginUsername(input) {
    if (!input) {
      this.prompt('Username: ');
      return;
    }

    if (input.toUpperCase() === 'NEW') {
      if (!config.allowNewUsers) {
        this.write(`\r\n${ansi.brightRed}    New user registration is currently disabled.${ansi.reset}\r\n\r\n`);
        this.prompt('Username: ');
        return;
      }
      if (this.security.consumeRegistration && !this.security.consumeRegistration()) {
        this.write(`\r\n${ansi.brightRed}    Registration limit reached. Please try again later.${ansi.reset}\r\n\r\n`);
        this.prompt('Username: ');
        return;
      }
      this.write(`\r\n${ansi.brightGreen}    ── New User Registration ──${ansi.reset}\r\n\r\n`);
      this.state = STATES.NEW_USER_USERNAME;
      this.prompt('Choose a username: ');
      return;
    }

    this.stateData.loginUsername = input;
    this.state = STATES.LOGIN_PASSWORD;
    this.inputEcho = false;
    this.prompt('Password: ');
  }

  handleLoginPassword(input) {
    this.inputEcho = true;

    const attempted = String(this.stateData.loginUsername || '');
    if (attempted.toUpperCase() === 'GUEST' && config.allowGuests !== false) {
      const guest = db.users.findByUsername('GUEST');
      // Only the seeded, flagged guest account is passwordless. A caller who
      // once registered the name GUEST must not become a passwordless login.
      if (guest && Number(guest.guest) === 1 && canBrowse(guest, config)) { this.loginUser(guest); return; }
    }

    this.pendingLogin = true;
    return db.users.authenticateAsync(attempted, input).then((user) => {
      this.pendingLogin = false;
      queueMicrotask(() => this.flushPendingInput());
      if (this.sessionEnded) return;
      if (!canBrowse(user, config)) {
        this.loginAttempts += 1;
        const remoteAllowed = this.security.recordLoginFailure
          ? this.security.recordLoginFailure()
          : true;
        if (this.loginAttempts >= MAX_LOGIN_ATTEMPTS_PER_SESSION || !remoteAllowed) {
          this.endConnection('Too many failed login attempts. Please try again later.');
          return;
        }
        this.write(`\r\n${ansi.brightRed}    Invalid username or password!${ansi.reset}\r\n\r\n`);
        this.state = STATES.LOGIN_USERNAME;
        this.prompt('Username: ');
        return;
      }

      this.loginUser(user);
    }, (error) => {
      this.pendingLogin = false;
      queueMicrotask(() => this.flushPendingInput());
      throw error;
    });
  }

  handleNewUserUsername(input) {
    if (!input || input.length < 2 || input.length > 30) {
      this.write(`${ansi.brightRed}    Username must be 2-30 characters.${ansi.reset}\r\n`);
      this.prompt('Choose a username: ');
      return;
    }

    const existing = db.users.findByUsername(input);
    if (existing) {
      this.write(`${ansi.brightRed}    That username is already taken!${ansi.reset}\r\n`);
      this.prompt('Choose a username: ');
      return;
    }
    if (/^(GUEST|SYSOP)$/i.test(input)) {
      this.write(`${ansi.brightRed}    That name is reserved. Choose another.${ansi.reset}\r\n`);
      this.prompt('Choose a username: ');
      return;
    }

    this.stateData.newUsername = input;
    this.state = STATES.NEW_USER_PASSWORD;
    this.inputEcho = false;
    this.prompt('Choose a password: ');
  }

  handleNewUserPassword(input) {
    if (!input || input.length < MIN_USER_PASSWORD_LENGTH) {
      this.write(`\r\n${ansi.brightRed}    Password must be at least ${MIN_USER_PASSWORD_LENGTH} characters.${ansi.reset}\r\n`);
      this.prompt('Choose a password: ');
      return;
    }

    this.stateData.newPassword = input;
    this.state = STATES.NEW_USER_CONFIRM;
    this.write('\r\n');
    this.prompt('Confirm password: ');
  }

  handleNewUserConfirm(input) {
    this.inputEcho = true;
    if (input !== this.stateData.newPassword) {
      this.write(`\r\n${ansi.brightRed}    Passwords do not match!${ansi.reset}\r\n`);
      this.state = STATES.NEW_USER_PASSWORD;
      this.inputEcho = false;
      this.prompt('Choose a password: ');
      return;
    }

    this.state = STATES.NEW_USER_REALNAME;
    this.write('\r\n');
    this.prompt('Your real name (optional): ');
  }

  handleNewUserRealname(input) {
    this.pendingLogin = true;
    return db.users.createAsync(this.stateData.newUsername, this.stateData.newPassword, input || '')
      .then((user) => {
        this.pendingLogin = false;
      queueMicrotask(() => this.flushPendingInput());
        if (this.sessionEnded) return;
        if (config.requireValidation === true || process.env.NODEHOUSE_REQUIRE_VALIDATION === '1') {
          db.users.setState(user.id, 'pending');
        }
        this.write(`\r\n${ansi.brightGreen}    Account created successfully! Welcome, ${user.username}!${ansi.reset}\r\n`);
        this.loginUser(user);
      }, () => {
        this.pendingLogin = false;
      queueMicrotask(() => this.flushPendingInput());
        if (this.sessionEnded) return;
        this.write(`\r\n${ansi.brightRed}    Error creating account. Please try again.${ansi.reset}\r\n`);
        this.state = STATES.LOGIN_USERNAME;
        this.prompt('Username: ');
      });
  }

  loginUser(user) {
    // A pending account is promoted automatically once the grace window passes.
    if (user.state === 'pending') {
      const grace = Number(config.validationGraceDays) || 0;
      const created = Date.parse(String(user.created_at || '').replace(' ', 'T') + 'Z');
      if (grace > 0 && Number.isFinite(created) && Date.now() - created >= grace * 86400000) {
        db.users.setState(user.id, 'active');
        user = db.users.getById(user.id);
      }
    }
    const previousLastCall = user.last_call_date;
    this.stateData.previousLastCall = previousLastCall;
    this.user = user;
    db.users.updateLastCall(user.id);
    this.callLogId = db.callLog.logLogin(user.id, user.username, this.nodeNum, {
      transport: this.security.transport || '',
      remoteAddr: this.security.remoteAddr || '',
    });
    this.user = db.users.getById(user.id);
    this.nodeManager.setUsername(this.nodeNum, user.username);
    this.nodeManager.setActivity(this.nodeNum, 'Reading logon summary');
    if (typeof this.security.onAuthenticated === 'function') this.security.onAuthenticated();
    this.enableRailRegion();

    // Broadcast login notification
    this.nodeManager.broadcast(
      `\r\n${ansi.brightYellow}    *** ${user.username} has logged in on Node ${this.nodeNum} ***${ansi.reset}\r\n`,
      this.nodeNum
    );

    const accessibleBaseIds = this.getAccessibleMessageBases().map((base) => base.id);
    const previousCaller = db.callLog.getPrevious(this.callLogId);
    this.stateData.logonSummary = {
      username: user.username,
      nodeNum: this.nodeNum,
      lastCall: formatLocalDateTime(previousLastCall) || 'First call',
      previousCaller: previousCaller ? previousCaller.username : null,
      unreadMail: db.privateMail.countUnread(user.username),
      unreadMessages: db.messages.countUnreadByBases(accessibleBaseIds, user.id),
      newFiles: db.files.countSince(previousLastCall),
      callersSince: db.callLog.countSince(previousLastCall, user.id),
      callsToday: db.callLog.countToday(),
    };
    this.showLogonSummary();
    this.announceBirthday();
    if (canWrite(this.user)) this.showNextCallerNote();
  }

  showNextCallerNote() {
    const note = db.callerNotes.take();
    if (!note) return;
    this.write(`\r\n${ansi.brightCyan}    A note from ${note.username}:${ansi.reset}\r\n`);
    for (const line of ansi.wrapText(note.body, 68).slice(0, 3)) {
      this.write(`${ansi.brightWhite}      ${line}${ansi.reset}\r\n`);
    }
  }

  announceBirthday() {
    const profile = this.community.profileForUser(this.user.id);
    if (!profile || !profile.birthday_visible || !profile.birthday) return;
    const now = new Date();
    const today = `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (profile.birthday === today) {
      this.write(`${ansi.brightYellow}    ★ Happy birthday, ${this.user.username}!${ansi.reset}\r\n`);
    }
  }

  getAccessibleMessageBases() {
    if (!this.user) return [];
    return config.messageBases.filter((base) => base.accessLevel <= this.user.access_level);
  }

  getMainStatus() {
    const accessibleBaseIds = this.getAccessibleMessageBases().map((base) => base.id);
    return {
      username: this.user.username,
      nodeNum: this.nodeNum,
      callCount: this.user.total_calls,
      unreadMail: db.privateMail.countUnread(this.user.username),
      unreadMessages: db.messages.countUnreadByBases(accessibleBaseIds, this.user.id),
      menuMode: this.user.menu_mode || 'NOVICE',
    };
  }

  showLogonSummary() {
    this.state = STATES.LOGON_SUMMARY;
    this.write(ansi.art.logonSummary(this.stateData.logonSummary));
  }

  continueAfterLogon() {
    const motdEntry = db.motd.getActive();
    if (motdEntry) {
      this.showMotd(motdEntry);
    } else {
      this.showMainMenu(true);
    }
  }

  // ─── MAIN MENU ──────────────────────────────────────────

  showMainMenu(forceFull = false) {
    this.state = STATES.MAIN_MENU;
    this.nodeManager.setActivity(this.nodeNum, 'Main Menu');
    const notice = [];
    if (this.user && this.user.guest) {
      notice.push(`${ansi.cyan}    Guest line — read only. Register any time with NEW at the login screen.${ansi.reset}`);
    }
    if (this.user && this.user.state === 'pending') {
      notice.push(`${ansi.brightYellow}    Account pending validation — read only for now.${ansi.reset}`);
    }
    if (canWrite(this.user)) {
      if (this.user.quest_done_at) {
        notice.push(`${ansi.brightYellow}    ★ First Call complete${ansi.reset}`);
      } else {
        const steps = [
          ['quest_read', 'Read a thread'],
          ['quest_liner', 'Leave a one-liner'],
          ['quest_chat', 'Say hello in chat'],
        ];
        const done = steps.filter(([key]) => this.user[key]).length;
        const labels = steps.map(([key, label]) => `${this.user[key] ? '[x]' : '[ ]'} ${label}`).join('  ');
        notice.push(`${ansi.brightCyan}    FIRST CALL ${done}/3 ${ansi.brightWhite}${labels}${ansi.reset}`);
      }
    }
    const status = this.getMainStatus();
    const menuMode = status.menuMode;
    if (forceFull || menuMode === 'NOVICE') {
      // Notices are written after the menu art: mainMenu begins with a screen
      // clear that would otherwise erase them.
      this.write(ansi.art.mainMenu(status));
      for (const line of notice) this.write(`${line}\r\n`);
      this.prompt('Main command (? for menu): ');
      return;
    }
    // Terse modes draw the prompt last so it stays the caller's cue.
    for (const line of notice) this.write(`${line}\r\n`);
    this.write(ansi.art.mainPrompt(status, menuMode === 'SUPER'));
  }

  handleMainMenu(input) {
    const cmd = (input || '').toUpperCase();
    if (!cmd) {
      this.showMainMenu();
      return;
    }
    switch (cmd) {
      case 'M':
        this.showMessageBases();
        break;
      case 'E':
        this.showPrivateMailMenu();
        break;
      case 'F':
        this.showFileAreas();
        break;
      case 'D':
        this.showDoorGames();
        break;
      case 'B':
        this.showBulletins();
        break;
      case 'T':
      case 'C': // Legacy alias
        this.showChatRooms();
        break;
      case 'N':
        this.startScanDesk();
        break;
      case 'L':
        this.showLastCallers();
        break;
      case 'O':
      case 'R': // Legacy alias
        this.showGraffitiWall();
        break;
      case 'V':
        this.showPollsList();
        break;
      case 'W':
        this.showWhosOnline();
        break;
      case 'Y':
      case 'U': // Legacy alias
        this.showUserSettings();
        break;
      case 'P':
        this.showPageSysop();
        break;
      case 'H':
        this.showFrontPorch();
        break;
      case 'I':
        this.showNodeLobby();
        break;
      case 'A':
        this.showAnsiGallery();
        break;
      case 'K':
        this.showPacketMenu();
        break;
      case 'Z':
        this.showDailyCall();
        break;
      case 'S':
        this.showSystemStats();
        break;
      case 'X':
        this.cycleMenuMode();
        break;
      case '?':
        this.showMainMenu(true);
        break;
      case 'G':
        this.doGoodbye();
        break;
      default:
        this.write(`${ansi.brightRed}    Invalid command! Press ? for the menu.${ansi.reset}\r\n`);
        this.showMainMenu();
    }
  }

  cycleMenuMode(returnToSettings = false) {
    const modes = ['NOVICE', 'EXPERT', 'SUPER'];
    const current = (this.user.menu_mode || 'NOVICE').toUpperCase();
    const currentIndex = modes.indexOf(current);
    const next = modes[(currentIndex + 1 + modes.length) % modes.length];
    db.users.update(this.user.id, { menu_mode: next });
    this.user = db.users.getById(this.user.id);
    this.write(`${ansi.brightGreen}    Menu mode set to ${next}.${ansi.reset}\r\n`);
    if (returnToSettings) {
      this.showUserSettings();
    } else {
      this.showMainMenu(next === 'NOVICE');
    }
  }

  // ─── MESSAGE BASES ──────────────────────────────────────

  showMessageBases() {
    this.state = STATES.MESSAGE_BASES;
    this.nodeManager.setActivity(this.nodeNum, 'Message Conferences');

    const bases = this.getAccessibleMessageBases()
      .map(b => ({
        ...b,
        totalMessages: db.messages.countByBase(b.id),
        newMessages: db.messages.countUnreadByBase(b.id, this.user.id),
      }));

    this.write(ansi.art.messageBases(bases));
    this.prompt('Conference #: ');
  }

  handleMessageBases(input) {
    if (!input || input.toUpperCase() === 'Q') {
      this.showMainMenu();
      return;
    }

    if (input.toUpperCase() === 'N') {
      this.startNewMessageScan();
      return;
    }

    if (input.toUpperCase() === 'R') {
      this.showReaderSetup();
      return;
    }

    if (input.toUpperCase() === 'C') {
      const bases = this.getAccessibleMessageBases();
      const currentId = canWrite(this.user)
        ? this.reader.getCurrentBase(this.user.id, bases)
        : this.stateData.currentBase?.id ?? bases[0]?.id;
      const current = bases.find(base => Number(base.id) === Number(currentId));
      if (current) {
        this.stateData.currentBase = current;
        this.showMessageList();
      } else {
        this.write(`${ansi.brightYellow}    Choose a conference first.${ansi.reset}\r\n`);
        this.prompt('Conference #: ');
      }
      return;
    }

    const baseId = parseInt(input);
    const base = config.messageBases.find(b => b.id === baseId);
    if (!base || base.accessLevel > this.user.access_level) {
      this.write(`${ansi.brightRed}    Invalid conference number!${ansi.reset}\r\n`);
      this.prompt('Conference #: ');
      return;
    }

    this.stateData.currentBase = base;
    if (canWrite(this.user)) {
      this.reader.setCurrentBase(this.user.id, base.id, this.getAccessibleMessageBases());
    }
    this.showMessageList();
  }

  // ─── SCAN DESK ──────────────────────────────────────────
  startScanDesk() {
    this.state = STATES.SCAN_DESK;
    this.write(`\r\n${ansi.brightCyan}    NODEHOUSE // SCAN DESK${ansi.reset}\r\n`);
    this.write(`${ansi.cyan}    Enter = unread   Y = to me   A = all   F <user>   S <date>   NS = no pause${ansi.reset}\r\n`);
    this.prompt('Scan: ');
  }

  handleScanDesk(input) {
    const raw = String(input || '').trim();
    const upper = raw.toUpperCase();
    const bases = this.getAccessibleMessageBases();
    const options = { userId: this.user.id, unreadOnly: true };

    if (upper === '' || upper === 'U' || upper === 'L') { this.startNewMessageScan(); return; }
    if (upper === 'NS') { this.moreNonstop = true; this.startNewMessageScan(); return; }
    if (upper === 'A') options.unreadOnly = false;
    else if (upper === 'Y') options.toUser = this.user.username;
    else if (upper.startsWith('F ')) options.fromUser = raw.slice(2).trim();
    else if (upper.startsWith('S ')) {
      const value = raw.slice(2).trim();
      options.since = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : `${new Date().getFullYear()}-${value}`;
    } else { this.startScanDesk(); return; }

    const order = new Map(bases.map((base, index) => [base.id, index]));
    const messages = db.messages.scan(bases.map((base) => base.id), options)
      .sort((a, b) => (order.get(a.base_id) ?? 99) - (order.get(b.base_id) ?? 99) || a.id - b.id);

    if (!messages.length) {
      this.write(`${ansi.brightYellow}    Nothing to scan.${ansi.reset}\r\n`);
      this.showMainMenu();
      return;
    }

    this.stateData.messages = messages;
    this.stateData.messageIndex = 0;
    this.stateData.scanMode = 'GLOBAL';
    const base = bases.find((item) => item.id === messages[0].base_id);
    if (base) this.stateData.currentBase = base;
    this.showMessage(messages[0]);
  }

  startNewMessageScan() {
    const bases = this.getAccessibleMessageBases();
    const unread = this.reader.scanUnread(this.user.id, bases, { readOnly: !canWrite(this.user) });

    if (unread.length === 0) {
      this.write(`\r\n${ansi.brightYellow}    No new messages in your accessible conferences.${ansi.reset}\r\n`);
      this.showMainMenu();
      return;
    }

    this.stateData.messages = unread;
    this.stateData.messageIndex = 0;
    this.stateData.scanMode = 'GLOBAL';
    this.write(`\r\n${ansi.brightGreen}    New-message scan: ${unread.length} message${unread.length === 1 ? '' : 's'}.${ansi.reset}\r\n`);
    this.showMessage(unread[0]);
  }

  showMessageList() {
    this.state = STATES.MESSAGE_LIST;
    const base = this.stateData.currentBase;
    // Only the newest page of headers is needed to draw twenty rows; loading an
    // entire conference (bodies included) cost seconds on a large board. The
    // newest twenty are shown oldest-first, so `N` walks forward in time.
    const msgs = db.messages.getRecentByBase(base.id, MESSAGE_LIST_WINDOW).slice(0, 20).reverse();
    this.stateData.messages = msgs;
    this.stateData.messageIndex = 0;
    this.stateData.scanMode = null;

    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const d = ansi.cyan;

    let screen = ansi.clear +
      `${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${d}    │  ${w}${base.name.padEnd(50)} ${d}│\r\n` +
      `${d}    │  ${g}${base.description.padEnd(50)} ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n` +
      `${d}    │  ${y}#     ${w}Subject                  ${c}From          ${g}Date    ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n`;

    if (msgs.length === 0) {
      screen += `${d}    │  ${w}No messages in this conference.                      ${d}│\r\n`;
    } else {
      for (const msg of msgs.slice(0, 20)) {
        const num = String(msg.id).padEnd(6);
        const subj = (msg.subject || '').substring(0, 24).padEnd(24);
        const from = (msg.from_user || '').substring(0, 13).padEnd(13);
        const date = (msg.created_at || '').substring(5, 10).padEnd(7);
        screen += `${d}    │  ${y}${num}${w}${subj} ${c}${from} ${g}${date}${d}│\r\n`;
      }
    }

    screen += `${d}    ├──────────────────────────────────────────────────────┤\r\n`;
    screen += `${d}    │  ${y}[${w}#${y}]${c}Read ${y}[${w}W${y}]${c}rite ${y}[${w}N${y}]${c}ew ${y}[${w}S${y}]${c}earch ${y}[${w}C${y}]${c}atch-up ${y}[${w}Q${y}]${c}uit ${d}│\r\n`;
    screen += `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;

    this.write(screen);
    this.prompt('Message command: ');
  }

  handleMessageList(input) {
    if (!input) {
      this.prompt('Message command: ');
      return;
    }

    const cmd = input.toUpperCase();

    if (cmd === 'Q') {
      this.showMessageBases();
      return;
    }

    if (cmd === 'W') {
      this.state = STATES.MESSAGE_WRITE_TO;
      this.stateData.newMessage = {};
      this.prompt('To (or "All"): ');
      return;
    }

    if (cmd === 'N') {
      const unread = db.messages.getUnreadByBase(this.stateData.currentBase.id, this.user.id);
      if (unread.length > 0) {
        this.stateData.messages = unread;
        this.stateData.messageIndex = 0;
        this.stateData.scanMode = 'BASE';
        this.showMessage(unread[0]);
      } else {
        this.write(`${ansi.brightYellow}    No new messages.${ansi.reset}\r\n`);
        this.prompt('Message command: ');
      }
      return;
    }

    if (cmd === 'S') {
      this.state = STATES.MESSAGE_SEARCH;
      this.prompt('Search messages: ');
      return;
    }

    if (cmd === 'C') {
      const result = this.reader.catchUp(this.user.id, this.stateData.currentBase.id,
        this.getAccessibleMessageBases());
      this.write(`${ansi.brightGreen}    Caught up ${result.markedRead || 0} message(s).${ansi.reset}\r\n`);
      this.showMessageList();
      return;
    }

    if (cmd === 'D') {
      this.showDrafts();
      return;
    }

    // Try to read a specific message number
    const msgId = parseInt(cmd);
    if (!isNaN(msgId)) {
      const msg = db.messages.getById(msgId);
      if (msg && msg.base_id === this.stateData.currentBase.id) {
        const idx = this.stateData.messages.findIndex(m => m.id === msgId);
        if (idx >= 0) this.stateData.messageIndex = idx;
        this.showMessage(msg);
        return;
      }
    }

    this.write(`${ansi.brightRed}    Invalid command!${ansi.reset}\r\n`);
    this.prompt('Message command: ');
  }

  // ─── OUTPUT PAGING ──────────────────────────────────────
  moreSuppressed() {
    const mode = String(this.user?.menu_mode || 'NOVICE').toUpperCase();
    return this.moreNonstop || mode === 'EXPERT' || mode === 'SUPER';
  }

  // Pages a rendered screen at 22 lines. The frame is allowed to scroll: a BBS
  // "more" prompt pages the output stream, not the screen.
  pageOutput(text, onDone) {
    const output = String(text);
    if (this.moreSuppressed()) {
      this.write(output);
      if (onDone) onDone();
      return;
    }
    const lines = output.split('\r\n');
    if (lines.length <= 22) {
      this.write(output);
      if (onDone) onDone();
      return;
    }
    const pages = [];
    for (let index = 0; index < lines.length; index += 22) {
      pages.push(lines.slice(index, index + 22).join('\r\n'));
    }
    this.moreState = { pages, index: 0, onDone };
    this.writeNextPage();
  }

  writeNextPage() {
    const state = this.moreState;
    if (!state) return;
    this.write(state.pages[state.index] + '\r\n');
    state.index += 1;
    if (state.index >= state.pages.length) {
      this.moreState = null;
      if (state.onDone) state.onDone();
      else this.showMainMenu();
      return;
    }
    this.state = STATES.MORE_PROMPT;
    this.write(`\r\n${ansi.morePrompt}\r\n`);
    this.prompt('More: ');
  }

  handleMore(input) {
    const command = String(input || '').trim().toUpperCase();
    const state = this.moreState;
    if (!state) { this.showMainMenu(); return; }
    if (command === 'S') {
      this.moreState = null;
      if (state.onDone) state.onDone(); else this.showMainMenu();
      return;
    }
    if (command === 'N') {
      this.moreNonstop = true;
      const rest = state.pages.slice(state.index).join('\r\n');
      this.moreState = null;
      this.write(rest + '\r\n');
      if (state.onDone) state.onDone(); else this.showMainMenu();
      return;
    }
    this.writeNextPage();
  }

  // ─── TIME BANK ──────────────────────────────────────────
  timeBankEnabled() {
    return config.timeBank === true || process.env.NODEHOUSE_TIME_BANK === '1';
  }

  earnTimeBank(minutes) {
    if (!this.timeBankEnabled() || !this.user) return;
    db.users.addTimeBank(this.user.id, minutes);
    this.user = db.users.getById(this.user.id);
  }

  // ─── FIRST CALL QUEST ───────────────────────────────────
  questStep(step) {
    if (!canWrite(this.user) || this.user.quest_done_at) return;
    db.users.markQuest(this.user.id, step);
    this.user = db.users.getById(this.user.id);
    if (this.user.quest_read && this.user.quest_liner && this.user.quest_chat) {
      db.users.completeQuest(this.user.id);
      this.user = db.users.getById(this.user.id);
      this.write(`\r\n${ansi.brightGreen}    ★ First Call complete — badge earned, one bonus door turn banked.${ansi.reset}\r\n`);
    }
  }

  showMessage(msg) {
    // List and scan rows carry headers only; fetch the body on display so a
    // caller never sees a blank message or marks unread content read.
    if (msg && !msg.body && msg.id !== undefined) {
      msg = db.messages.getById(msg.id) || msg;
    }
    this.state = STATES.MESSAGE_READ;
    this.stateData.currentMessage = msg;
    const base = config.messageBases.find(item => item.id === msg.base_id);
    if (base) this.stateData.currentBase = base;
    if (canWrite(this.user)) db.messages.markRead(msg.id, this.user.id);
    this.questStep('read');

    const display = {
      id: msg.id,
      conference: base ? base.name : `Conference ${msg.base_id}`,
      date: msg.created_at || '',
      fromUser: msg.from_user || '',
      toUser: msg.to_user || 'All',
      subject: msg.subject || '',
      body: msg.body || '',
    };

    this.pageOutput(ansi.art.messageRead(display), () => {
      this.state = STATES.MESSAGE_READ;
      this.prompt('F/R/T/U/N/P/C/Q: ');
    });
  }

  handleQuotePick(input) {
    const msg = this.stateData.quoteSource;
    if (!msg) { this.showMessageList(); return; }
    const source = String(msg.body || '').replace(/\r\n/g, '\n').split('\n')
      .filter((line) => !/^(--- |\* Origin:|\s*--\s*$)/.test(line));
    const picked = selectQuoteLines(source, input);
    const initial = (String(msg.from_user || '?').match(/[A-Za-z0-9]/) || ['?'])[0].toUpperCase();
    const quoted = picked.map((line) => `${initial}> ${line}`.slice(0, 76)).join('\n');
    this.state = STATES.MESSAGE_WRITE_SUBJECT;
    this.stateData.newMessage = {
      replyTo: msg.id,
      subject: 'Re: ' + String(msg.subject || '').replace(/^Re: /i, ''),
      to: 'All',
      prefill: quoted,
    };
    this.write(`\r\n${ansi.brightGreen}    Quoting ${picked.length} line(s)${ansi.reset}\r\n`);
    this.prompt(`Subject [${this.stateData.newMessage.subject}]: `);
  }

  rememberMessageReturn() {
    this.stateData.composeReturn = {
      source: 'MESSAGE_READ',
      messages: this.stateData.messages,
      messageIndex: this.stateData.messageIndex,
      scanMode: this.stateData.scanMode,
      currentBase: this.stateData.currentBase,
    };
  }

  finishCompose(fallback) {
    const context = this.stateData.composeReturn;
    this.stateData.composeReturn = null;
    if (context && context.source === 'MESSAGE_READ') {
      this.stateData.messages = context.messages;
      this.stateData.messageIndex = context.messageIndex;
      this.stateData.scanMode = context.scanMode;
      this.stateData.currentBase = context.currentBase;
      const message = context.messages && context.messages[context.messageIndex];
      if (message) {
        this.showMessage(message);
        return;
      }
    }
    fallback();
  }

  handleMessageRead(input) {
    const cmd = (input || '').toUpperCase();
    const msgs = this.stateData.messages;

    switch (cmd) {
      case 'F':
        this.rememberMessageReturn();
        this.state = STATES.MESSAGE_WRITE_SUBJECT;
        this.stateData.newMessage = {
          replyTo: this.stateData.currentMessage.id,
          subject: 'Re: ' + (this.stateData.currentMessage.subject || '').replace(/^Re: /i, ''),
          to: 'All',
          prefill: this.messageService.quote(this.stateData.currentMessage),
        };
        this.write(`\r\n${ansi.brightGreen}    Public follow-up in ${this.stateData.currentBase.name}${ansi.reset}\r\n`);
        this.prompt(`Subject [${this.stateData.newMessage.subject}]: `);
        break;
      case 'C':
        this.rememberMessageReturn();
        this.state = STATES.QUOTE_PICK;
        this.stateData.quoteSource = this.stateData.currentMessage;
        this.write(`\r\n${ansi.brightCyan}    Quote lines from #${this.stateData.currentMessage.id} (e.g. 3-9,12; Enter for all)${ansi.reset}\r\n`);
        this.prompt('Quote lines: ');
        break;
      case 'R':
        this.rememberMessageReturn();
        this.state = STATES.PRIVATE_MAIL_WRITE_TO;
        this.stateData.newMail = {
          to: this.stateData.currentMessage.from_user,
          subject: 'Re: ' + (this.stateData.currentMessage.subject || '').replace(/^Re: /i, ''),
        };
        this.write(`\r\n${ansi.brightGreen}    Private reply to ${this.stateData.currentMessage.from_user}${ansi.reset}\r\n`);
        this.prompt(`To [${this.stateData.newMail.to}]: `);
        break;
      case 'T': {
        const thread = this.messageService.getThread(this.stateData.currentMessage.id, {
          accessibleBaseIds: this.getAccessibleMessageBases().map((base) => base.id),
        });
        this.stateData.threadMessages = thread;
        this.state = STATES.THREAD_LIST;
        this.write(`\r\n${ansi.brightCyan}    Thread (${thread.length} message${thread.length === 1 ? '' : 's'})${ansi.reset}\r\n`);
        const depthById = new Map();
        for (const item of thread.slice(0, 30)) {
          const depth = item.reply_to ? Math.min((depthById.get(item.reply_to) || 0) + 1, 8) : 0;
          depthById.set(item.id, depth);
          const row = `${'  '.repeat(depth)}#${item.id} ${String(item.subject || '').slice(0, 36)} <${String(item.from_user || '').slice(0, 12)}>`;
          this.write(`${ansi.cyan}    ${row.slice(0, 72)}${ansi.reset}\r\n`);
        }
        this.prompt('Thread message #, or Q: ');
        break;
      }
      case 'U':
        this.reader.markUnread(this.user.id, this.stateData.currentMessage.id,
          this.getAccessibleMessageBases());
        this.write(`${ansi.brightGreen}    Marked unread.${ansi.reset}\r\n`);
        this.prompt('F/R/T/U/N/P/C/Q: ');
        break;
      case 'N':
        if (this.stateData.messageIndex < msgs.length - 1) {
          this.stateData.messageIndex++;
          this.showMessage(msgs[this.stateData.messageIndex]);
        } else {
          const scanMode = this.stateData.scanMode;
          this.stateData.scanMode = null;
          this.write(`${ansi.brightYellow}    End of ${scanMode ? 'new-message scan' : 'messages'}.${ansi.reset}\r\n`);
          if (scanMode === 'GLOBAL') {
            this.showMainMenu();
          } else if (scanMode === 'BASE') {
            this.showMessageList();
          } else {
            this.prompt('F/R/T/U/N/P/C/Q: ');
          }
        }
        break;
      case 'P':
        if (this.stateData.messageIndex > 0) {
          this.stateData.messageIndex--;
          this.showMessage(msgs[this.stateData.messageIndex]);
        } else {
          this.write(`${ansi.brightYellow}    Beginning of messages.${ansi.reset}\r\n`);
          this.prompt('F/R/T/U/N/P/C/Q: ');
        }
        break;
      case 'Q':
        if (this.stateData.scanMode === 'GLOBAL') {
          this.stateData.scanMode = null;
          this.showMainMenu();
        } else {
          this.stateData.scanMode = null;
          this.showMessageList();
        }
        break;
      default:
        this.write(`${ansi.brightRed}    Invalid command!${ansi.reset}\r\n`);
        this.prompt('F/R/T/U/N/P/C/Q: ');
        break;
    }
  }

  showReaderSetup() {
    this.state = STATES.READER_SETUP;
    this.nodeManager.setActivity(this.nodeNum, 'Reader Setup');
    const bases = this.getAccessibleMessageBases();
    const subscriptions = this.reader.getSubscriptions(this.user.id, bases);
    const byId = new Map(bases.map((base) => [base.id, base]));
    this.write(ansi.clear + `${ansi.brightCyan}    NODEHOUSE // PERSONAL NEWSCAN\r\n`);
    this.write(`${ansi.cyan}    --------------------------------------------------------${ansi.reset}\r\n`);
    subscriptions.forEach((item, index) => {
      const base = byId.get(item.base_id);
      this.write(`${ansi.brightYellow}    ${index + 1}. ${item.subscribed ? '[X]' : '[ ]'}${ansi.brightWhite} ${String(base?.name || item.base_id).slice(0, 42)}${ansi.reset}\r\n`);
    });
    this.write(`\r\n${ansi.cyan}    T# toggle  U# move up  D# move down  Q conferences${ansi.reset}\r\n`);
    this.prompt('Reader command: ');
  }

  handleReaderSetup(input) {
    const command = String(input || '').trim().toUpperCase();
    if (!command || command === 'Q') { this.showMessageBases(); return; }
    const bases = this.getAccessibleMessageBases();
    const subscriptions = this.reader.getSubscriptions(this.user.id, bases);
    const index = Number(command.slice(1)) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= subscriptions.length) {
      this.write(`${ansi.brightRed}    Use T#, U#, D#, or Q.${ansi.reset}\r\n`);
      this.prompt('Reader command: ');
      return;
    }
    if (command[0] === 'T') {
      const item = subscriptions[index];
      this.reader.setSubscription(this.user.id, item.base_id, !item.subscribed, bases);
    } else if (command[0] === 'U' || command[0] === 'D') {
      const target = command[0] === 'U' ? index - 1 : index + 1;
      if (target >= 0 && target < subscriptions.length) {
        const ordered = subscriptions.map((item) => item.base_id);
        [ordered[index], ordered[target]] = [ordered[target], ordered[index]];
        this.reader.reorderSubscriptions(this.user.id, ordered, bases);
      }
    }
    this.showReaderSetup();
  }

  handleMessageSearch(input) {
    const query = String(input || '').trim();
    if (!query) { this.showMessageList(); return; }
    const results = this.messageService.search(query, {
      accessibleBaseIds: this.getAccessibleMessageBases().map((base) => base.id), limit: 30,
    });
    this.stateData.searchResults = results;
    this.write(`\r\n${ansi.brightCyan}    Search results for "${query.slice(0, 40)}"${ansi.reset}\r\n`);
    if (!results.length) this.write(`${ansi.brightYellow}    No matching messages.${ansi.reset}\r\n`);
    for (const item of results) {
      this.write(`${ansi.brightYellow}    #${String(item.id).padEnd(6)}${ansi.brightWhite}${String(item.subject || '').slice(0, 38).padEnd(39)}${ansi.green}<${String(item.from_user || '').slice(0, 12)}>${ansi.reset}\r\n`);
    }
    this.state = STATES.MESSAGE_RESULTS;
    this.prompt('Result message #, or Q: ');
  }

  handleMessageResults(input) {
    if (!input || String(input).toUpperCase() === 'Q') { this.showMessageList(); return; }
    const id = Number(input);
    const results = this.stateData.searchResults || [];
    const message = results.find(item => Number(item.id) === id);
    if (!message) { this.prompt('Result message #, or Q: '); return; }
    this.stateData.messages = results;
    this.stateData.messageIndex = results.findIndex(item => Number(item.id) === id);
    this.stateData.scanMode = null;
    this.showMessage(message);
  }

  handleThreadList(input) {
    if (String(input || '').toUpperCase() === 'U') {
      this.reader.markUnread(this.user.id, this.stateData.currentMessage.id,
        this.getAccessibleMessageBases());
      this.write(`${ansi.brightGreen}    Marked current message unread.${ansi.reset}\r\n`);
      this.prompt('Thread message #, or Q: ');
      return;
    }
    if (!input || String(input).toUpperCase() === 'Q') {
      this.showMessage(this.stateData.currentMessage);
      return;
    }
    const id = Number(input);
    const thread = this.stateData.threadMessages || [];
    const message = thread.find(item => Number(item.id) === id);
    if (!message) { this.prompt('Thread message #, or Q: '); return; }
    this.stateData.messages = thread;
    this.stateData.messageIndex = thread.findIndex(item => Number(item.id) === id);
    this.stateData.scanMode = null;
    this.showMessage(message);
  }

  // ─── MESSAGE WRITING ────────────────────────────────────

  // ─── DRAFT SHELF ────────────────────────────────────────
  showDrafts() {
    this.state = STATES.DRAFTS;
    const drafts = this.reader.listDrafts(this.user.id);
    this.write(ansi.clear + `${ansi.brightCyan}    NODEHOUSE // DRAFT SHELF${ansi.reset}\r\n`);
    this.write(`${ansi.cyan}    --------------------------------------------------------${ansi.reset}\r\n`);
    if (!drafts.length) this.write(`${ansi.brightYellow}    No drafts saved.${ansi.reset}\r\n`);
    for (const draft of drafts) {
      const base = config.messageBases.find((item) => item.id === draft.base_id);
      this.write(`${ansi.brightYellow}    #${String(draft.id).padEnd(4)}${ansi.brightWhite}${String(draft.subject || '(no subject)').slice(0, 34).padEnd(35)}${ansi.cyan}${String(base ? base.name : 'mail').slice(0, 16)}${ansi.reset}\r\n`);
    }
    this.prompt('Draft # (R# resume, X# delete, Q back): ');
  }

  handleDrafts(input) {
    const raw = String(input || '').trim();
    const cmd = raw.toUpperCase();
    if (!cmd || cmd === 'Q') { this.showMessageList(); return; }
    const match = cmd.match(/^([RX])?\s*(\d+)$/);
    if (!match) { this.showDrafts(); return; }
    const id = Number(match[2]);

    if (match[1] === 'X') {
      this.reader.deleteDraft(this.user.id, id);
      this.write(`${ansi.brightGreen}    Draft #${id} deleted.${ansi.reset}\r\n`);
      this.showDrafts();
      return;
    }

    const draft = this.reader.getDraft(this.user.id, id);
    if (!draft) {
      this.write(`${ansi.brightRed}    No draft #${id}.${ansi.reset}\r\n`);
      this.showDrafts();
      return;
    }
    const base = config.messageBases.find((item) => item.id === draft.base_id) || this.stateData.currentBase;
    if (base) this.stateData.currentBase = base;
    this.stateData.newMessage = {
      to: draft.to_user || 'All',
      subject: draft.subject || '',
      replyTo: draft.reply_to || null,
      prefill: null,
    };
    this.stateData.messageLines = String(draft.body || '').split(/\r?\n/);
    this.stateData.resumedDraftId = draft.id;
    this.state = STATES.MESSAGE_WRITE_BODY;
    this.write(`${ansi.brightGreen}    Resuming draft #${draft.id}.${ansi.reset}\r\n`);
    for (const line of this.stateData.messageLines) this.write(`${ansi.cyan}${line}${ansi.reset}\r\n`);
    this.prompt('│ ');
  }

  handleMessageWriteTo(input) {
    const nm = this.stateData.newMessage;
    nm.to = input || nm.to || 'All';
    this.state = STATES.MESSAGE_WRITE_SUBJECT;
    if (nm.subject) {
      this.prompt(`Subject [${nm.subject}]: `);
    } else {
      this.prompt('Subject: ');
    }
  }

  handleMessageWriteSubject(input) {
    const nm = this.stateData.newMessage;
    nm.subject = input || nm.subject || '';
    if (!nm.subject) {
      this.write(`${ansi.brightRed}    Subject cannot be empty!${ansi.reset}\r\n`);
      this.prompt('Subject: ');
      return;
    }
    if (Buffer.byteLength(nm.subject, 'utf8') > this.messageService.constants.MAX_SUBJECT_LENGTH) {
      this.write(`${ansi.brightRed}    Subject is too long.${ansi.reset}\r\n`);
      this.prompt('Subject: ');
      return;
    }
    this.state = STATES.MESSAGE_WRITE_BODY;
    this.stateData.messageLines = nm.prefill ? nm.prefill.split(/\r?\n/) : [];
    this.write(`\r\n${ansi.brightGreen}    Enter your message (${ansi.brightWhite}/S${ansi.brightGreen} save, ${ansi.brightWhite}/D${ansi.brightGreen} draft, ${ansi.brightWhite}/A${ansi.brightGreen} abort, ${ansi.brightWhite}/?${ansi.brightGreen} help):${ansi.reset}\r\n`);
    this.write(`${ansi.cyan}    ──────────────────────────────────────────${ansi.reset}\r\n`);
    if (nm.prefill) this.write(`${ansi.cyan}${nm.prefill}${ansi.reset}\r\n`);
    this.prompt('│ ');
  }

  handleMessageWriteBody(input) {
    if (input.toUpperCase() === '/S') {
      const body = this.reader.applySignature(this.user.id, this.stateData.messageLines.join('\r\n'));
      if (!body.trim()) {
        this.write(`${ansi.brightRed}    Message is empty! Aborted.${ansi.reset}\r\n`);
        this.finishCompose(() => this.showMessageList());
        return;
      }

      const nm = this.stateData.newMessage;
      const base = this.stateData.currentBase;
      const messageId = this.messageService.create({
        baseId: base.id,
        fromUser: this.user.username,
        toUser: nm.to,
        subject: nm.subject,
        body,
        replyTo: nm.replyTo || null,
        accessibleBaseIds: this.getAccessibleMessageBases().map(item => item.id),
      });
      db.messages.markRead(messageId, this.user.id);
      db.users.incrementPosts(this.user.id);
      this.earnTimeBank(2);
      if (this.stateData.resumedDraftId) {
        this.reader.deleteDraft(this.user.id, this.stateData.resumedDraftId);
        this.stateData.resumedDraftId = null;
      }

      this.write(`\r\n${ansi.brightGreen}    Message saved!${ansi.reset}\r\n`);
      this.finishCompose(() => this.showMessageList());
      return;
    }

    if (input.toUpperCase() === '/A') {
      this.write(`${ansi.brightYellow}    Message aborted.${ansi.reset}\r\n`);
      this.finishCompose(() => this.showMessageList());
      return;
    }

    if (input.toUpperCase() === '/D') {
      const nm = this.stateData.newMessage;
      const saved = this.reader.saveDraft(this.user.id, {
        ...(this.stateData.resumedDraftId ? { id: this.stateData.resumedDraftId } : {}),
        baseId: this.stateData.currentBase.id,
        toUser: nm.to,
        subject: nm.subject,
        body: this.stateData.messageLines.join('\r\n'),
        replyTo: nm.replyTo || null,
      }, this.getAccessibleMessageBases());
      this.write(`${ansi.brightGreen}    Draft #${saved.id} saved.${ansi.reset}\r\n`);
      this.finishCompose(() => this.showMessageList());
      return;
    }

    const command = input.toUpperCase();
    if (command === '/L') {
      const lines = this.stateData.messageLines;
      if (!lines.length) this.write(`${ansi.brightYellow}    (empty)${ansi.reset}\r\n`);
      lines.forEach((line, index) => {
        this.write(`${ansi.cyan}${String(index + 1).padStart(3)}${ansi.brightWhite} ${line}${ansi.reset}\r\n`);
      });
      this.prompt('│ ');
      return;
    }
    if (command === '/?') {
      this.write(`${ansi.cyan}    /L list  /E n text replace  /I n text insert  /X n delete  /T stats  /S save  /D draft  /A abort${ansi.reset}\r\n`);
      this.prompt('│ ');
      return;
    }
    if (command === '/T') {
      const text = this.stateData.messageLines.join('\r\n');
      this.write(`${ansi.cyan}    ${this.stateData.messageLines.length} lines, ${Buffer.byteLength(text, 'utf8')} bytes.${ansi.reset}\r\n`);
      this.prompt('│ ');
      return;
    }
    const replace = input.match(/^\/E\s+(\d+)\s+([\s\S]*)$/i);
    if (replace) {
      const index = Number(replace[1]) - 1;
      if (index < 0 || index >= this.stateData.messageLines.length) {
        this.write(`${ansi.brightRed}    No line ${replace[1]}.${ansi.reset}\r\n`);
      } else {
        this.stateData.messageLines[index] = replace[2];
        this.write(`${ansi.brightGreen}    Line ${replace[1]} replaced.${ansi.reset}\r\n`);
      }
      this.prompt('│ ');
      return;
    }
    const insert = input.match(/^\/I\s+(\d+)\s+([\s\S]*)$/i);
    if (insert) {
      const index = Math.max(0, Math.min(Number(insert[1]) - 1, this.stateData.messageLines.length));
      this.stateData.messageLines.splice(index, 0, insert[2]);
      this.write(`${ansi.brightGreen}    Inserted at line ${index + 1}.${ansi.reset}\r\n`);
      this.prompt('│ ');
      return;
    }
    const remove = input.match(/^\/X\s+(\d+)$/i);
    if (remove) {
      const index = Number(remove[1]) - 1;
      if (index < 0 || index >= this.stateData.messageLines.length) {
        this.write(`${ansi.brightRed}    No line ${remove[1]}.${ansi.reset}\r\n`);
      } else {
        this.stateData.messageLines.splice(index, 1);
        this.write(`${ansi.brightGreen}    Line ${remove[1]} deleted.${ansi.reset}\r\n`);
      }
      this.prompt('│ ');
      return;
    }

    const proposedBytes = Buffer.byteLength([...this.stateData.messageLines, input].join('\r\n'), 'utf8');
    if (proposedBytes > this.messageService.constants.MAX_BODY_BYTES) {
      this.write(`${ansi.brightRed}    Message body limit reached. Use /S, /D, or /A.${ansi.reset}\r\n`);
      this.prompt('│ ');
      return;
    }
    this.stateData.messageLines.push(input);
    this.prompt('│ ');
  }

  // ─── FILE AREAS ─────────────────────────────────────────

  showFileAreas() {
    this.state = STATES.FILE_AREAS;
    this.nodeManager.setActivity(this.nodeNum, 'File Libraries');

    const areas = config.fileAreas.filter(area => canAccessFileArea(this.user, area, config));
    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const d = ansi.cyan;

    let screen = ansi.clear +
      `${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${d}    │${w}                  File Libraries                      ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n` +
      `${d}    │  ${y}#   ${w}Area Name                    ${g}Files              ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n`;

    for (const area of areas) {
      const num = String(area.id).padEnd(4);
      const name = area.name.padEnd(28);
      // Count only published files: quarantined and rejected uploads are not
      // in the library a caller is browsing.
      const files = String(db.fileLibrary.publishedByArea(area.id).length).padStart(5);
      screen += `${d}    │  ${y}${num}${w}${name} ${c}${files}              ${d}│\r\n`;
    }

    screen += `${d}    ├──────────────────────────────────────────────────────┤\r\n`;
    screen += `${d}    │  ${y}[${w}#${y}]${c} Select area   ${y}[${w}Q${y}]${c} Return to Main Menu         ${d}  │\r\n`;
    screen += `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;

    this.write(screen);
    this.prompt('Area #: ');
  }

  handleFileAreas(input) {
    if (!input || input.toUpperCase() === 'Q') {
      this.showMainMenu();
      return;
    }

    const areaId = parseInt(input);
    const area = config.fileAreas.find(a => a.id === areaId);
    if (!canAccessFileArea(this.user, area, config)) {
      this.write(`${ansi.brightRed}    Invalid area!${ansi.reset}\r\n`);
      this.prompt('Area #: ');
      return;
    }

    this.stateData.currentFileArea = area;
    this.showFileList();
  }

  showFileList() {
    const area = this.stateData.currentFileArea;
    if (!canAccessFileArea(this.user, area, config)) { this.showFileAreas(); return; }
    this.state = STATES.FILE_LIST;
    const files = db.fileLibrary.publishedByArea(area.id);

    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const d = ansi.cyan;

    let screen = ansi.clear +
      `${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${d}    │  ${w}${area.name.padEnd(50)} ${d}│\r\n` +
      `${d}    │  ${g}${area.description.padEnd(50)} ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n`;

    if (files.length === 0) {
      screen += `${d}    │  ${w}No files in this area yet.                           ${d}│\r\n`;
    } else {
      screen += `${d}    │  ${y}#     Filename             ${w}Size     ${c}By            ${g}DLs   ${d}│\r\n`;
      screen += `${d}    ├──────────────────────────────────────────────────────┤\r\n`;
      for (const file of files) {
        const id = String(file.id).padEnd(6);
        const name = file.filename.substring(0, 20).padEnd(20);
        const size = formatSize(file.size).padStart(8);
        const by = (file.uploaded_by || '').substring(0, 13).padEnd(13);
        const dls = String(file.download_count).padStart(5);
        screen += `${d}    │  ${y}${id}${name} ${w}${size} ${c}${by} ${g}${dls} ${d}│\r\n`;
      }
    }

    screen += `${d}    ├──────────────────────────────────────────────────────┤\r\n`;
    screen += `${d}    │  ${y}[${w}U${y}]${c} Upload  [${w}D#${y}]${c} Get  [${w}T#${y}]${c} Tag  [${w}B${y}]${c} Batch  [${w}C${y}]${c} Clear  [${w}Q${y}]${c} Back                      ${d}    │\r\n`;
    screen += `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;

    this.write(screen);
    this.prompt('Command: ');
  }

  handleFileList(input) {
    const cmd = String(input || '').trim();
    const upper = cmd.toUpperCase();
    if (!upper || upper === 'Q') { this.showFileAreas(); return; }
    if (!this.fileService) {
      this.write(`${ansi.brightYellow}    File transfers are not available on this board.${ansi.reset}\r\n`);
      this.showFileList();
      return;
    }
    if (upper === 'U') {
      this.state = STATES.FILE_UPLOAD_NAME;
      this.prompt('Upload filename: ');
      return;
    }
    const match = upper.match(/^D\s*(\d+)$/);
    if (match) {
      const fileId = Number(match[1]);
      const link = this.fileService.createDownload(this.user, fileId, this.stateData.currentFileArea?.id);
      if (!link) {
        this.write(`${ansi.brightRed}    No file #${fileId} in this library.${ansi.reset}\r\n`);
        this.showFileList();
        return;
      }
      this.write(`\r\n${ansi.brightGreen}    Download ${link.filename}:${ansi.reset}\r\n`);
      this.write(`${ansi.brightCyan}    /transfers/file/download/${fileId}/${link.token}${ansi.reset}\r\n`);
      this.write(`${ansi.cyan}    The link works once and expires in 30 minutes.${ansi.reset}\r\n`);
      this.pauseCallback = () => this.showFileList();
      this.state = STATES.PAUSE;
      this.write(ansi.pausePrompt);
      return;
    }
    const tagMatch = upper.match(/^T\s*(\d+)$/);
    if (tagMatch) {
      const fileId = Number(tagMatch[1]);
      const file = db.fileLibrary.get(fileId);
      if (!file || file.state !== 'published' || file.area_id !== this.stateData.currentFileArea?.id) {
        this.write(`${ansi.brightRed}    No file #${fileId} in this library.${ansi.reset}\r\n`);
        this.showFileList();
        return;
      }
      const on = db.fileTags.toggle(this.user.id, fileId);
      this.write(`${ansi.brightGreen}    ${on ? 'Tagged' : 'Untagged'} #${fileId} ${file.filename}.${ansi.reset}\r\n`);
      this.showFileList();
      return;
    }

    if (upper === 'B') {
      try {
        const batch = this.fileService.createBatch(this.user);
        this.write(`\r\n${ansi.brightGreen}    Batch of ${batch.count} file(s):${ansi.reset}\r\n`);
        this.write(`${ansi.brightCyan}    /transfers/file/batch/${batch.token}${ansi.reset}\r\n`);
        this.write(`${ansi.cyan}    One ZIP, works once, expires in 30 minutes.${ansi.reset}\r\n`);
        db.fileTags.clear(this.user.id);
      } catch (error) {
        this.write(`${ansi.brightRed}    ${error.message}${ansi.reset}\r\n`);
      }
      this.pauseCallback = () => this.showFileList();
      this.state = STATES.PAUSE;
      this.write(ansi.pausePrompt);
      return;
    }

    if (upper === 'C') {
      const cleared = db.fileTags.clear(this.user.id);
      this.write(`${ansi.brightGreen}    Cleared ${cleared} tag(s).${ansi.reset}\r\n`);
      this.showFileList();
      return;
    }

    this.showFileList();
  }

  handleFileUploadName(input) {
    const name = String(input || '').trim();
    if (!name || !this.fileService) { this.showFileList(); return; }
    const area = this.stateData.currentFileArea;
    try {
      const link = this.fileService.createUpload(this.user, { areaId: area.id, filename: name });
      this.write(`\r\n${ansi.brightGreen}    Upload ${link.filename}:${ansi.reset}\r\n`);
      this.write(`${ansi.brightCyan}    POST /transfers/file/upload/${area.id}/${link.token}${ansi.reset}\r\n`);
      this.write(`${ansi.cyan}    Send the raw bytes. The file waits in quarantine until the SysOp approves it.${ansi.reset}\r\n`);
    } catch (error) {
      this.write(`${ansi.brightRed}    ${error.message}${ansi.reset}\r\n`);
    }
    this.pauseCallback = () => this.showFileList();
    this.state = STATES.PAUSE;
    this.write(ansi.pausePrompt);
  }

  // ─── DOOR GAMES ─────────────────────────────────────────

  showDoorGames() {
    this.state = STATES.DOOR_GAMES;
    this.nodeManager.setActivity(this.nodeNum, 'Door Games');

    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const m = ansi.brightMagenta;
    const d = ansi.cyan;

    const screen = ansi.clear +
      `${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${d}    │${m}       ██████   ██████   ██████  ██████  ██████       ${d}│\r\n` +
      `${d}    │${m}       ██   ██ ██    ██ ██    ██ ██   ██ ██           ${d}│\r\n` +
      `${d}    │${m}       ██   ██ ██    ██ ██    ██ ██████  ██████       ${d}│\r\n` +
      `${d}    │${m}       ██   ██ ██    ██ ██    ██ ██   ██     ██       ${d}│\r\n` +
      `${d}    │${m}       ██████   ██████   ██████  ██   ██ ██████       ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n` +
      `${d}    │                                                      │\r\n` +
      `${d}    │  ${y}[${w}1${y}]${c} Vibe Wars          ${g}Intergalactic AI trading   ${d}│\r\n` +
      `${d}    │  ${y}[${w}2${y}]${c} Prompt Quest        ${g}AI dungeon crawler          ${d}│\r\n` +
      `${d}    │  ${y}[${w}3${y}]${c} Token Tycoon        ${g}Build your AI empire       ${d}│\r\n` +
      `${d}    │  ${y}[${w}4${y}]${c} Stack Overflow      ${g}Classic Hangman, dev-style  ${d}│\r\n` +
      `${d}    │  ${y}[${w}5${y}]${c} Dungeon of the      ${g}AI Dungeon Master MUD      ${d}│\r\n` +
      `${d}    │      ${c} Vibe Lords         ${g}(Claude is your DM!)       ${d}│\r\n` +
      `${d}    │                                                      │\r\n` +
      `${d}    │  ${y}[${w}L${y}]${c} League tables   ${y}[${w}Q${y}]${c} Return to Main Menu          ${d}  │\r\n` +
      `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;

    this.write(screen);
    const reset = this.doorResetCountdown();
    this.write(`${ansi.cyan}    Daily reset in ${ansi.brightWhite}${reset}${ansi.reset}\r\n`);
    const playing = new Map();
    for (const node of this.nodeManager.getOnlineUsers()) {
      const match = /^Playing (.+)$/.exec(node.activity || '');
      if (match) playing.set(match[1], (playing.get(match[1]) || 0) + 1);
    }
    for (const door of this.doorService.list()) {
      const used = db.doors.getUsage(this.user.id, door.id);
      const left = Math.max(0, door.dailyRuns - used);
      const best = db.doors.getBest(this.user.id, door.id);
      const rank = db.doors.getRank(this.user.id, door.id);
      const leaders = this.doorService.leaderboard(door.id, 1, 'all');
      const leader = leaders[0] ? `${leaders[0].username} ${leaders[0].score}` : '—';
      const here = playing.get(door.name) || 0;
      this.write(`${ansi.brightYellow}    ${door.number}. ${ansi.brightWhite}${door.name.padEnd(26)}${ansi.cyan}turns ${left}/${door.dailyRuns}${ansi.reset}\r\n`);
      this.write(`${ansi.cyan}       best ${best === null ? '—' : best}${rank ? ` (#${rank})` : ''} · leader ${leader}${here ? ` · ${here} playing` : ''}${ansi.reset}\r\n`);
    }
    this.prompt('Door #: ');
  }

  doorResetCountdown() {
    const resetHour = Number(config.doorResetHour) || 0;
    const now = new Date();
    const next = new Date(now.getTime());
    next.setHours(resetHour, 0, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    const minutes = Math.round((next - now) / 60000);
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  }

  handleDoorGames(input) {
    const cmd = (input || '').toUpperCase();
    if (cmd === 'Q' || !cmd) {
      this.showMainMenu();
      return;
    }

    if (cmd === 'B') {
      if (!this.timeBankEnabled()) {
        this.write(`${ansi.brightYellow}    The time bank is not enabled on this board.${ansi.reset}\r\n`);
        this.showDoorGames();
        return;
      }
      const banked = Number(db.users.getById(this.user.id).time_bank_minutes) || 0;
      if (banked < 30) {
        this.write(`${ansi.brightYellow}    ${banked} minute(s) banked; 30 buys an extra turn.${ansi.reset}\r\n`);
        this.showDoorGames();
        return;
      }
      if (!db.users.spendTimeBank(this.user.id, 30)) {
        this.write(`${ansi.brightYellow}    Not enough banked time.${ansi.reset}\r\n`);
        this.showDoorGames();
        return;
      }
      db.users.addBonusTurn(this.user.id, 1);
      this.user = db.users.getById(this.user.id);
      this.write(`${ansi.brightGreen}    Spent 30 banked minutes for one extra door turn.${ansi.reset}\r\n`);
      this.showDoorGames();
      return;
    }

    if (cmd === 'L') {
      this.showDoorLeaderboard();
      return;
    }

    const doorNum = parseInt(cmd);
    if (doorNum >= 1 && doorNum <= 5) {
      this.launchDoor(doorNum);
    } else {
      this.write(`${ansi.brightRed}    Invalid selection!${ansi.reset}\r\n`);
      this.prompt('Door #: ');
    }
  }

  launchDoor(doorNum) {
    const doorNames = { 1: 'VibeWars', 2: 'PromptQuest', 3: 'TokenTycoon', 4: 'StackOverflow', 5: 'DungeonOfTheVibeLords' };
    this.nodeManager.setActivity(this.nodeNum, `Playing ${doorNames[doorNum]}`);

    try {
      const launched = this.doorService.launch(this, doorNum);
      if (!launched.allowed) {
        if (launched.unavailable) {
          this.write(`${ansi.brightRed}    ${launched.definition.unavailableMessage || 'That door is not available right now.'}${ansi.reset}\r\n`);
          this.write(`${ansi.brightYellow}    No daily turn was used.${ansi.reset}\r\n`);
        } else {
          this.write(`${ansi.brightYellow}    Daily turns used. The door reopens tomorrow.${ansi.reset}\r\n`);
        }
        this.showDoorGames();
        return;
      }
      this.activeDoorRun = launched;
      this.doorGame = launched.door;
      this.state = STATES.DOOR_PLAYING;
      this.doorGame.start();
    } catch (e) {
      if (this.activeDoorRun) {
        try { this.activeDoorRun.finish(); } catch {}
      }
      this.activeDoorRun = null;
      this.doorGame = null;
      this.write(`${ansi.brightRed}    Door game not available: ${e.message}${ansi.reset}\r\n`);
      this.showDoorGames();
    }
  }

  exitDoor() {
    if (this.activeDoorRun) {
      try { this.activeDoorRun.finish(); } catch {}
    }
    this.activeDoorRun = null;
    this.doorGame = null;
    this.showDoorGames();
  }

  showDoorLeaderboard() {
    this.state = STATES.DOOR_LEADERBOARD;
    this.write(ansi.clear + `${ansi.brightCyan}    NODEHOUSE // DOOR LEAGUE TABLES${ansi.reset}\r\n`);
    for (const door of this.doorService.list()) {
      this.write(`\r\n${ansi.brightYellow}    ${door.number}. ${door.name}${ansi.reset}\r\n`);
      const leaders = this.doorService.leaderboard(door.id, 5, 'all');
      if (!leaders.length) this.write(`${ansi.cyan}       No completed runs yet.${ansi.reset}\r\n`);
      leaders.forEach((entry, index) => this.write(
        `${ansi.brightWhite}       ${index + 1}. ${String(entry.username || 'Caller').slice(0, 20).padEnd(20)} ${ansi.green}${entry.score}${ansi.reset}\r\n`
      ));
    }
    this.write(ansi.pausePrompt);
  }

  // ─── BULLETINS ──────────────────────────────────────────

  showBulletins() {
    this.state = STATES.BULLETINS;
    this.nodeManager.setActivity(this.nodeNum, 'Bulletins');

    const bulletins = db.bulletins.getActive();
    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const d = ansi.cyan;

    let screen = ansi.clear +
      `${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${d}    │${w}                   System Bulletins                   ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n`;

    if (bulletins.length === 0) {
      screen += `${d}    │  ${w}No bulletins at this time.                          ${d}│\r\n`;
    } else {
      for (const b of bulletins) {
        screen += `${d}    │  ${y}#${b.id} ${w}${b.title.padEnd(40)} ${g}${(b.created_at || '').substring(0, 10)}${d}│\r\n`;
        for (const line of ansi.wrapText(b.body, 52)) {
          screen += `${d}    │  ${c}${line.padEnd(52)}${d}│\r\n`;
        }
        screen += `${d}    │${'─'.repeat(54)}│\r\n`;
      }
    }

    screen += `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;

    this.pageOutput(screen, () => {
      this.state = STATES.BULLETINS;
      this.write(ansi.pausePrompt);
    });
  }

  handleBulletins(input) {
    this.showMainMenu();
  }

  // ─── OTHER SCREENS ──────────────────────────────────────

  showWhosOnline() {
    this.state = STATES.WHOS_ONLINE;
    this.nodeManager.setActivity(this.nodeNum, "Who's Online");
    const nodes = this.nodeManager.getOnlineUsers();
    this.write(ansi.art.whosOnline(nodes));
  }

  showLastCallers() {
    this.state = STATES.LAST_CALLERS;
    this.nodeManager.setActivity(this.nodeNum, 'Last Callers');
    const activeCallIds = new Set(
      Array.from(this.nodeManager.nodes.values())
        .map((node) => node.session && node.session.callLogId)
        .filter(Boolean)
    );
    const calls = db.callLog.getRecentUnique(15)
      .map((call) => ({
        ...call,
        login_time: formatLocalDateTime(call.login_time),
        online: activeCallIds.has(call.id),
      }));
    this.write(ansi.art.lastCallers(calls));
  }

  showSystemStats() {
    this.state = STATES.SYSTEM_STATS;
    this.nodeManager.setActivity(this.nodeNum, 'System Information');

    const userStats = db.users.getStats();
    const uptime = process.uptime();
    const hours = Math.floor(uptime / 3600);
    const mins = Math.floor((uptime % 3600) / 60);

    const stats = {
      totalUsers: userStats.totalUsers,
      totalMessages: db.messages.getTotal(),
      totalCalls: userStats.totalCalls,
      nodesOnline: this.nodeManager.getOnlineCount(),
      maxNodes: config.maxNodes,
      uptime: `${hours}h ${mins}m`,
    };

    this.write(ansi.art.systemStats(stats));
  }

  // ─── DAILY CALL / FRONT PORCH ───────────────────────────

  showDailyCall() {
    this.state = STATES.DAILY_CALL;
    this.nodeManager.setActivity(this.nodeNum, 'Daily Call');
    const report = this.dailyCall.snapshot(this.user, this.getAccessibleMessageBases(), {
      since: this.stateData.previousLastCall || null,
      firstCall: !this.stateData.previousLastCall,
      currentCallLogId: this.callLogId,
      readOnly: !canWrite(this.user),
    });
    this.write(ansi.clear + `${ansi.brightCyan}    NODEHOUSE // THE DAILY CALL${ansi.reset}\r\n`);
    this.write(`${ansi.cyan}    --------------------------------------------------------${ansi.reset}\r\n`);
    this.write(`${ansi.brightYellow}    Mail waiting:${ansi.brightWhite} ${report.mail.unread}\r\n`);
    this.write(`${ansi.brightYellow}    Subscribed conference messages:${ansi.brightWhite} ${report.conferences.totalUnread}\r\n`);
    this.write(`${ansi.brightYellow}    New bulletins / files:${ansi.brightWhite} ${report.bulletins.newSinceLastCall} / ${report.files.newSinceLastCall}\r\n`);
    this.write(`${ansi.brightYellow}    Callers since last call:${ansi.brightWhite} ${report.callers.sinceLastCall}\r\n`);
    this.write(`${ansi.brightYellow}    Active voting booths:${ansi.brightWhite} ${report.polls.active}${ansi.reset}\r\n\r\n`);
    const calendar = this.community.houseCalendar();
    if (calendar.birthdays.length || calendar.anniversaries.length) {
      const bits = [];
      if (calendar.birthdays.length) bits.push(`birthdays: ${calendar.birthdays.join(', ')}`);
      if (calendar.anniversaries.length) bits.push(`call anniversaries: ${calendar.anniversaries.join(', ')}`);
      this.write(`${ansi.brightYellow}    This week at the House:${ansi.brightWhite} ${bits.join(' · ')}${ansi.reset}\r\n\r\n`);
    }
    this.write(`${ansi.cyan}    [N] Newscan  [E] Mail  [B] Bulletins  [F] Files  [H] Porch  [Q] Main${ansi.reset}\r\n`);
    this.prompt('Daily command: ');
  }

  handleDailyCall(input) {
    const routes = { N: 'startNewMessageScan', E: 'showPrivateMailMenu', B: 'showBulletins',
      F: 'showFileAreas', H: 'showFrontPorch', Q: 'showMainMenu' };
    const method = routes[String(input || 'Q').toUpperCase()];
    if (method) this[method](); else this.showDailyCall();
  }

  showFrontPorch() {
    this.state = STATES.FRONT_PORCH;
    this.nodeManager.setActivity(this.nodeNum, 'Front Porch');
    const posts = this.community.listPorch({ limit: 12 });
    const profile = this.community.profileForUser(this.user.id);
    this.write(ansi.clear + `${ansi.brightCyan}    NODEHOUSE // FRONT PORCH${ansi.reset}\r\n`);
    this.write(`${ansi.cyan}    --------------------------------------------------------${ansi.reset}\r\n`);
    if (!posts.length) this.write(`${ansi.brightYellow}    The porch is quiet. Leave the first card on the board.${ansi.reset}\r\n`);
    for (const post of posts) {
      this.write(`${ansi.brightYellow}    ${post.pinned ? '*' : '-'} ${String(post.title).slice(0, 42)}${ansi.green} [${post.notice_type}]${ansi.reset}\r\n`);
      for (const line of ansi.wrapText(post.body, 68).slice(0, 2)) this.write(`${ansi.brightWhite}      ${line}${ansi.reset}\r\n`);
      this.write(`${ansi.cyan}      -- ${post.author_username}${ansi.reset}\r\n`);
    }
    this.write(`\r\n${ansi.cyan}    [D] Directory  [P] Post  [V] Profile ${profile?.profile_visible ? 'visible' : 'hidden'}  [E] Edit card  [Q] Main${ansi.reset}\r\n`);
    this.prompt('Porch command: ');
  }

  handleFrontPorch(input) {
    const cmd = String(input || '').toUpperCase();
    if (cmd === 'Q' || !cmd) { this.showMainMenu(); return; }
    if (cmd === 'D') { this.showDirectory(); return; }
    if (cmd === 'V') {
      const current = this.community.profileForUser(this.user.id);
      this.community.saveProfile(this.user.id, { profile_visible: !current?.profile_visible });
      this.showFrontPorch(); return;
    }
    if (cmd === 'E') {
      this.state = STATES.PROFILE_EDIT;
      this.prompt('Card as display name | interests | short bio: '); return;
    }
    if (cmd === 'P') {
      this.stateData.porchDraft = { stage: 'type' };
      this.state = STATES.PORCH_POST;
      this.prompt('Card type [N]otice [E]vent [C]lassified [H]elp wanted: '); return;
    }
    this.showFrontPorch();
  }

  showDirectory(query = '') {
    this.state = STATES.DIRECTORY;
    const search = String(query || '').trim();
    this.stateData.directoryQuery = search;
    const callers = this.community.directory({ search, limit: 30 });
    this.write(ansi.clear + `${ansi.brightCyan}    NODEHOUSE // HOUSE DIRECTORY${ansi.reset}\r\n`);
    if (search) this.write(`${ansi.cyan}    Search: ${search}${ansi.reset}\r\n`);
    if (!callers.length) {
      this.write(`${ansi.brightYellow}    ${search ? 'No callers match that search.' : 'No callers have opted into the directory yet.'}${ansi.reset}\r\n`);
    }
    for (const caller of callers) {
      this.write(`${ansi.brightYellow}    ${String(caller.username).slice(0, 18).padEnd(19)}${ansi.brightWhite}${String(caller.display_name || '').slice(0, 24)}${ansi.reset}\r\n`);
      if (caller.interests) this.write(`${ansi.cyan}      ${String(caller.interests).slice(0, 64)}${ansi.reset}\r\n`);
    }
    this.prompt('Directory search (Enter = all, Q = back): ');
  }

  handleDirectory(input) {
    const cmd = String(input || '').trim();
    if (cmd.toUpperCase() === 'Q') { this.showFrontPorch(); return; }
    this.showDirectory(cmd);
  }

  handleProfileEdit(input) {
    const parts = String(input || '').split('|').map((item) => item.trim());
    let birthday;
    const last = parts.length > 3 ? parts[parts.length - 1] : '';
    if (/^\d{1,2}-\d{1,2}$/.test(last)) {
      if (!/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(last)) {
        this.write(`${ansi.brightRed}    Birthday must be MM-DD, or leave the last field empty.${ansi.reset}\r\n`);
        this.prompt('Card as display name | interests | short bio | birthday MM-DD: ');
        return;
      }
      birthday = parts.pop();
    }
    const [display_name = '', interests = '', ...bioParts] = parts;
    this.community.saveProfile(this.user.id, {
      display_name, interests, bio: bioParts.join(' | '), ...(birthday !== undefined ? { birthday } : {}),
    });
    this.write(`${ansi.brightGreen}    Caller card saved. Visibility remains your choice.${ansi.reset}\r\n`);
    this.showFrontPorch();
  }

  handlePorchPost(input) {
    const draft = this.stateData.porchDraft;
    if (!draft || !input) { this.showFrontPorch(); return; }
    if (draft.stage === 'type') {
      const types = { N: 'notice', E: 'event', C: 'classified', H: 'help_wanted' };
      draft.type = types[String(input).toUpperCase()] || 'notice';
      draft.stage = 'title';
      this.prompt('Card title: '); return;
    }
    if (draft.stage === 'title') {
      draft.title = input; draft.stage = 'body'; this.prompt('Card text: '); return;
    }
    const post = this.community.createPorchPost({ id: this.user.id, access_level: this.user.access_level },
      { type: draft.type || 'notice', title: draft.title, body: input });
    this.stateData.porchDraft = null;
    this.write(`${ansi.brightGreen}    Porch card ${post.status === 'pending' ? 'sent to the moderation desk' : 'posted'}.${ansi.reset}\r\n`);
    this.showFrontPorch();
  }

  // ─── LIVE NODES / PAGES / TELEGRAMS ────────────────────

  showNodeLobby() {
    this.state = STATES.NODE_LOBBY;
    this.nodeManager.setActivity(this.nodeNum, 'Node Lobby');
    const nodes = this.nodeManager.getOnlineUsers();
    const pending = this.nodeManager.getPendingPages(this.nodeNum);
    this.write(ansi.clear + `${ansi.brightCyan}    NODEHOUSE // OCCUPIED NODES${ansi.reset}\r\n`);
    for (const node of nodes) this.write(`${ansi.brightYellow}    ${String(node.nodeNum).padEnd(4)}${ansi.brightWhite}${String(node.username || 'Logging in').slice(0, 18).padEnd(19)}${ansi.green}${node.presence.padEnd(10)} ${String(node.activity || '').slice(0, 25)}${ansi.reset}\r\n`);
    for (const invite of pending) {
      this.write(`${ansi.brightMagenta}    PAGE ${invite.id.slice(0, 8)} from ${String(invite.fromUsername).slice(0, 24)}${ansi.reset}\r\n`);
      for (const line of ansi.wrapText(invite.message, 68)) {
        this.write(`${ansi.brightWhite}      ${line}${ansi.reset}\r\n`);
      }
    }
    this.write(`\r\n${ansi.cyan}    [P] Page  [A id] Accept  [D id] Decline  [S status] Presence\r\n    [T] Telegram  [C] Private chat  [Q] Main${ansi.reset}\r\n`);
    this.prompt('Node command: ');
  }

  handleNodeLobby(input) {
    const value = String(input || '').trim();
    const cmd = value.toUpperCase();
    if (!cmd || cmd === 'Q') { this.showMainMenu(); return; }
    if (cmd === 'P') { this.state = STATES.PAGE_TARGET; this.prompt('Page caller or node #: '); return; }
    if (cmd === 'T') { this.state = STATES.TELEGRAM_TO; this.prompt('Telegram to: '); return; }
    if (cmd === 'C') {
      const node = this.nodeManager.getNode(this.nodeNum);
      if (!node?.privateChatId) { this.write(`${ansi.brightYellow}    No private chat is open.${ansi.reset}\r\n`); this.showNodeLobby(); return; }
      this.state = STATES.PRIVATE_CHAT; this.prompt('private> '); return;
    }
    if (cmd.startsWith('S ')) {
      try { this.nodeManager.setPresence(this.nodeNum, value.slice(2).trim()); }
      catch { this.write(`${ansi.brightRed}    Use available, away, busy, or dnd.${ansi.reset}\r\n`); }
      this.showNodeLobby(); return;
    }
    const [verb, shortId] = cmd.split(/\s+/, 2);
    if ((verb === 'A' || verb === 'D') && !shortId) {
      this.write(`${ansi.brightYellow}    Include the page ID shown above.${ansi.reset}\r\n`);
      this.showNodeLobby();
      return;
    }
    const pending = this.nodeManager.getPendingPages(this.nodeNum);
    const matches = pending.filter((item) => item.id.toUpperCase().startsWith(shortId || ''));
    const invite = matches.length === 1 ? matches[0] : null;
    if ((verb === 'A' || verb === 'D') && matches.length !== 1) {
      this.write(`${ansi.brightYellow}    Page ID is missing or ambiguous.${ansi.reset}\r\n`);
      this.showNodeLobby();
      return;
    }
    if (invite && verb === 'A') {
      const result = this.nodeManager.acceptPage(this.nodeNum, invite.id);
      if (result.ok) { this.state = STATES.PRIVATE_CHAT; this.prompt('private> '); return; }
    }
    if (invite && verb === 'D') this.nodeManager.declinePage(this.nodeNum, invite.id);
    this.showNodeLobby();
  }

  handlePageTarget(input) {
    if (!input) { this.showNodeLobby(); return; }
    this.stateData.pageTarget = /^\d+$/.test(input) ? Number(input) : input;
    this.state = STATES.PAGE_MESSAGE;
    this.prompt('Page note: ');
  }

  handlePageMessage(input) {
    const result = this.nodeManager.pageUser(this.nodeNum, this.stateData.pageTarget, input);
    this.write(`${result.ok ? ansi.brightGreen : ansi.brightYellow}    ${result.ok ? 'Page sent.' : `Page not sent (${result.code}). Use Telegram for offline callers.`}${ansi.reset}\r\n`);
    this.showNodeLobby();
  }

  handlePageResponse() { this.showNodeLobby(); }

  handlePrivateChat(input) {
    if (String(input).toUpperCase() === '/Q') {
      this.nodeManager.leavePrivateChat(this.nodeNum, `${this.user.username} left private chat.`);
      this.showNodeLobby(); return;
    }
    const result = this.nodeManager.sendPrivateChat(this.nodeNum, input);
    if (!result.ok) {
      this.write(`${ansi.brightYellow}    Private chat closed.${ansi.reset}\r\n`);
      this.showNodeLobby();
      return;
    }
    this.prompt('private> ');
  }

  handleTelegramTo(input) {
    if (!input) { this.showNodeLobby(); return; }
    this.stateData.telegramTo = input;
    this.state = STATES.TELEGRAM_BODY;
    this.prompt('Telegram text: ');
  }

  handleTelegramBody(input) {
    const result = this.nodeManager.telegram(this.nodeNum, this.stateData.telegramTo, input);
    this.write(`${result.ok ? ansi.brightGreen : ansi.brightRed}    ${result.ok ? 'Telegram queued.' : `Telegram failed (${result.code}).`}${ansi.reset}\r\n`);
    this.showNodeLobby();
  }

  // ─── ANSI GALLERY / OFFLINE PACKETS ────────────────────

  showAnsiGallery() {
    this.state = STATES.ANSI_GALLERY;
    this.nodeManager.setActivity(this.nodeNum, 'ANSI Art Gallery');
    const works = this.gallery.list();
    this.stateData.galleryWorks = works;
    this.write(ansi.clear + `${ansi.brightMagenta}    NODEHOUSE // ANSI ART GALLERY${ansi.reset}\r\n`);
    this.write(`${ansi.cyan}    --------------------------------------------------------${ansi.reset}\r\n`);
    works.forEach((work, index) => this.write(`${ansi.brightYellow}    ${index + 1}. ${ansi.brightWhite}${String(work.title).slice(0, 36).padEnd(37)}${ansi.green}${String(work.author).slice(0, 18)}${ansi.reset}\r\n`));
    this.write(`\r\n${ansi.cyan}    Choose a piece, or Q to return.${ansi.reset}\r\n`);
    this.prompt('Gallery #: ');
  }

  handleAnsiGallery(input) {
    if (!input || String(input).toUpperCase() === 'Q') { this.showMainMenu(); return; }
    const work = this.stateData.galleryWorks?.[Number(input) - 1];
    if (!work) { this.showAnsiGallery(); return; }
    try {
      const art = this.gallery.read(work.id);
      this.write(ansi.clear + art.content + `\r\n${ansi.brightCyan}    ${work.title} // ${work.author}${ansi.reset}\r\n` + ansi.pausePrompt);
      this.state = STATES.PAUSE;
      this.pauseCallback = () => this.showAnsiGallery();
    } catch (error) {
      this.write(`${ansi.brightRed}    Artwork unavailable: ${error.message}${ansi.reset}\r\n`);
      this.showAnsiGallery();
    }
  }

  showPacketMenu() {
    this.state = STATES.PACKET_MENU;
    this.nodeManager.setActivity(this.nodeNum, 'Packet Briefcase');
    this.write(ansi.clear + `${ansi.brightCyan}    NODEHOUSE // PACKET BRIEFCASE${ansi.reset}\r\n`);
    this.write(`${ansi.brightWhite}    Take the house offline. Read deliberately; reply on your next call.${ansi.reset}\r\n\r\n`);
    this.write(`${ansi.cyan}    [1] Nodehouse Briefcase ZIP   [2] QWK packet\r\n    [3] Upload Briefcase replies [4] Upload REP replies   [Q] Main${ansi.reset}\r\n`);
    this.prompt('Packet command: ');
  }

  handlePacketMenu(input) {
    const cmd = String(input || '').toUpperCase();
    if (!cmd || cmd === 'Q') { this.showMainMenu(); return; }
    if (!this.packetService) {
      this.write(`${ansi.brightYellow}    Packet transfers are unavailable on this connection.${ansi.reset}\r\n`);
      this.showPacketMenu(); return;
    }
    try {
      if (cmd === '1' || cmd === '2') {
        const format = cmd === '1' ? 'briefcase' : 'qwk';
        const packet = this.packetService.createExport(this.user, format);
        this.write(`${ansi.brightGreen}    Packet ready (${packet.messageCount} messages, expires in 15 minutes):${ansi.reset}\r\n`);
        this.write(`${ansi.brightWhite}    /transfers/packet/${format}/${packet.token}${ansi.reset}\r\n`);
      } else if (cmd === '3' || cmd === '4') {
        const format = cmd === '3' ? 'briefcase' : 'rep';
        const upload = this.packetService.createImport(this.user, format);
        this.write(`${ansi.brightGreen}    POST your packet within 15 minutes to:${ansi.reset}\r\n`);
        this.write(`${ansi.brightWhite}    /transfers/packet/${format}/${upload.token}${ansi.reset}\r\n`);
      }
    } catch (error) {
      this.write(`${ansi.brightRed}    Packet error: ${error.message}${ansi.reset}\r\n`);
    }
    this.write(ansi.pausePrompt);
    this.state = STATES.PAUSE;
    this.pauseCallback = () => this.showPacketMenu();
  }

  showUserSettings() {
    this.state = STATES.USER_SETTINGS;
    this.nodeManager.setActivity(this.nodeNum, 'User Settings');

    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const d = ansi.cyan;

    const screen = ansi.clear +
      `${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${ansi.frameRow(d, `  ${c}NODEHOUSE // YOUR SETTINGS`)}\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n` +
      `${ansi.frameRow(d, `  ${y}[${w}1${y}]${c} Real Name:    ${w}${String(this.user.real_name || 'Not set').substring(0, 30)}`)}\r\n` +
      `${ansi.frameRow(d, `  ${y}[${w}2${y}]${c} Location:     ${w}${String(this.user.location || 'Not set').substring(0, 30)}`)}\r\n` +
      `${ansi.frameRow(d, `  ${y}[${w}3${y}]${c} Email:        ${w}${String(this.user.email || 'Not set').substring(0, 30)}`)}\r\n` +
      `${ansi.frameRow(d, `  ${y}[${w}4${y}]${c} Menu Mode:    ${w}${String(this.user.menu_mode || 'NOVICE').substring(0, 30)}`)}\r\n` +
      `${ansi.frameRow(d, `  ${y}[${w}5${y}]${c} Signature:    ${w}${String(this.reader.getSignature(this.user.id) || 'Not set').substring(0, 30)}`)}\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n` +
      `${ansi.frameRow(d, `  ${y}[${w}Q${y}]${c} Return to Main Menu`)}\r\n` +
      `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;

    this.write(screen);
    this.prompt('Setting #: ');
  }

  handleUserSettings(input) {
    const cmd = (input || '').toUpperCase();
    if (cmd === 'Q' || !cmd) {
      this.showMainMenu();
      return;
    }

    const fields = { '1': 'real_name', '2': 'location', '3': 'email' };
    const labels = { '1': 'Real Name', '2': 'Location', '3': 'Email' };

    if (cmd === '4') {
      this.cycleMenuMode(true);
      return;
    }

    if (cmd === '5') {
      this.stateData.settingField = 'reader_signature';
      this.state = STATES.USER_SETTINGS_FIELD;
      this.prompt('New compact signature: ');
      return;
    }

    if (fields[cmd]) {
      this.stateData.settingField = fields[cmd];
      this.state = STATES.USER_SETTINGS_FIELD;
      this.prompt(`New ${labels[cmd]}: `);
    } else {
      this.prompt('Setting #: ');
    }
  }

  handleUserSettingsField(input) {
    if (this.stateData.settingField === 'reader_signature') {
      this.reader.setSignature(this.user.id, input || '');
      this.write(`${ansi.brightGreen}    Signature updated!${ansi.reset}\r\n`);
    } else if (input) {
      db.users.update(this.user.id, { [this.stateData.settingField]: input });
      this.user = db.users.getById(this.user.id);
      this.write(`${ansi.brightGreen}    Updated!${ansi.reset}\r\n`);
    }
    this.showUserSettings();
  }

  showPageSysop() {
    this.state = STATES.PAGE_SYSOP;
    this.nodeManager.setActivity(this.nodeNum, 'Paging SysOp');
    this.write(`\r\n${ansi.brightYellow}    *** Paging SysOp... ***${ansi.reset}\r\n`);
    this.write(`${ansi.brightCyan}    The SysOp has been notified. Please wait...${ansi.reset}\r\n`);

    // Notify online SysOps and report honestly whether anyone actually got it.
    let notified = 0;
    for (const [nodeNum, node] of this.nodeManager.nodes) {
      if (nodeNum !== this.nodeNum && node.session && node.session.user && node.session.user.access_level >= 200) {
        node.session.write(`\r\n${ansi.brightRed}${ansi.blink}    *** ${this.user.username} on Node ${this.nodeNum} is paging you! ***${ansi.reset}\r\n`);
        notified += 1;
      }
    }

    if (notified > 0) {
      this.write(`${ansi.brightGreen}    Your page was delivered to ${notified} online SysOp${notified === 1 ? '' : 's'}.${ansi.reset}\r\n`);
    } else {
      this.write(`${ansi.brightWhite}    No SysOp is online right now. Try again later!${ansi.reset}\r\n`);
    }
    this.write(ansi.pausePrompt);
  }

  // ─── CHAT ROOMS ──────────────────────────────────────────

  showChatRooms() {
    this.state = STATES.CHAT_ROOMS;
    this.nodeManager.setActivity(this.nodeNum, 'TeleChat');

    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const d = ansi.cyan;

    const screen = ansi.clear +
      `${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${ansi.frameRow(d, `  ${c}NODEHOUSE // TELECHAT`)}\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n` +
      `${ansi.frameRow(d)}\r\n` +
      `${ansi.frameRow(d, `  ${y}[${w}1${y}]${c} The Lobby           ${g}General chat for everyone`)}\r\n` +
      `${ansi.frameRow(d, `  ${y}[${w}2${y}]${c} Vibe Lounge         ${g}Chill vibes only`)}\r\n` +
      `${ansi.frameRow(d, `  ${y}[${w}3${y}]${c} Code Corner         ${g}Talk shop, share code`)}\r\n` +
      `${ansi.frameRow(d)}\r\n` +
      `${ansi.frameRow(d, `  ${y}[${w}Q${y}]${c} Return to Main Menu`)}\r\n` +
      `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;

    this.write(screen);
    this.prompt('Room #: ');
  }

  handleChatRooms(input) {
    const cmd = (input || '').toUpperCase();
    if (cmd === 'Q' || !cmd) {
      this.showMainMenu();
      return;
    }

    const roomNames = { '1': 'The Lobby', '2': 'Vibe Lounge', '3': 'Code Corner' };
    if (roomNames[cmd]) {
      this.stateData.chatRoom = cmd;
      this.stateData.chatRoomName = roomNames[cmd];
      this.enterChat();
    } else {
      this.write(`${ansi.brightRed}    Invalid room!${ansi.reset}\r\n`);
      this.prompt('Room #: ');
    }
  }

  enterChat() {
    this.state = STATES.CHAT_ACTIVE;
    this.nodeManager.setActivity(this.nodeNum, `Chat: ${this.stateData.chatRoomName}`);

    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const d = ansi.cyan;

    this.write(ansi.clear);
    this.write(`${d}    ┌──────────────────────────────────────────────────────┐\r\n`);
    this.write(`${d}    │  ${w}Chat Room: ${c}${this.stateData.chatRoomName.padEnd(39)} ${d}│\r\n`);
    this.write(`${d}    │  ${g}Type /Q to quit, /W to see who's here               ${d}│\r\n`);
    this.write(`${d}    └──────────────────────────────────────────────────────┘${r}\r\n\r\n`);

    // Announce to other chatters in same room
    this.broadcastChat(`${ansi.brightYellow}*** ${this.user.username} has entered the room ***${ansi.reset}`);
    this.prompt('> ');
  }

  handleChatActive(input) {
    if (!input) {
      this.prompt('> ');
      return;
    }

    const cmd = input.toUpperCase();

    if (cmd === '/Q') {
      this.broadcastChat(`${ansi.brightYellow}*** ${this.user.username} has left the room ***${ansi.reset}`);
      this.showChatRooms();
      return;
    }

    if (cmd === '/W') {
      const chatters = [];
      for (const [nodeNum, node] of this.nodeManager.nodes) {
        if (node.session && node.session.stateData.chatRoom === this.stateData.chatRoom &&
            node.session.state === STATES.CHAT_ACTIVE) {
          chatters.push(node.username || 'Unknown');
        }
      }
      this.write(`${ansi.brightCyan}    In room: ${ansi.brightWhite}${chatters.join(', ')}${ansi.reset}\r\n`);
      this.prompt('> ');
      return;
    }

    // Broadcast message to all users in the same chat room
    this.broadcastChat(`${ansi.brightGreen}<${this.user.username}>${ansi.reset} ${input}`);
    this.questStep('chat');
    this.prompt('> ');
  }

  broadcastChat(message) {
    for (const [nodeNum, node] of this.nodeManager.nodes) {
      if (node.session && node.session.stateData.chatRoom === this.stateData.chatRoom &&
          node.session.state === STATES.CHAT_ACTIVE) {
        if (nodeNum !== this.nodeNum) {
          node.session.write(`\r${ansi.eraseLine}    ${message}\r\n`);
          node.session.prompt('> ');
        }
      }
    }
    // The sender sees their own line too; otherwise a message in an empty room
    // looks like it vanished.
    this.write(`${ansi.brightGreen}<${this.user.username}>${ansi.reset} ${message}\r\n`);
  }

  // ─── GRAFFITI WALL ──────────────────────────────────────

  showGraffitiWall() {
    this.state = STATES.GRAFFITI_WALL;
    this.nodeManager.setActivity(this.nodeNum, 'One-Liners');

    const entries = db.graffiti.getRecent(15);
    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const d = ansi.cyan;

    let screen = ansi.clear +
      `${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${ansi.frameRow(d, `  ${c}NODEHOUSE // ONE-LINERS`)}\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n`;

    if (entries.length === 0) {
      screen += `${ansi.frameRow(d, `  ${w}No one-liners yet. Be the first to post!`)}\r\n`;
    } else {
      for (const entry of entries.reverse()) {
        const user = ansi.stripCodes(entry.username).substring(0, 12).padEnd(12);
        const msg = entry.message.substring(0, 38).padEnd(38);
        screen += `${ansi.frameRow(d, `  ${y}${user} ${w}${msg}`)}\r\n`;
      }
    }

    screen += `${d}    ├──────────────────────────────────────────────────────┤\r\n`;
    screen += `${ansi.frameRow(d, `  ${y}[${w}W${y}]${c} Write one-liner    ${y}[${w}Q${y}]${c} Return to Main Menu`)}\r\n`;
    screen += `${ansi.frameRow(d, `  ${y}[${w}N${y}]${c} Note to the next caller`)}\r\n`;
    screen += `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;

    this.write(screen);
    this.prompt('Command: ');
  }

  handleGraffitiWall(input) {
    const cmd = (input || '').toUpperCase();
    if (cmd === 'Q' || !cmd) {
      this.showMainMenu();
      return;
    }
    if (cmd === 'W') {
      this.state = STATES.GRAFFITI_WRITE;
      this.prompt('One-liner (max 38 chars): ');
      return;
    }
    if (cmd === 'N') {
      this.state = STATES.NOTE_WRITE;
      this.prompt('Note to the next caller: ');
      return;
    }
    this.prompt('Command: ');
  }

  handleNoteWrite(input) {
    if (!input) {
      this.showGraffitiWall();
      return;
    }
    db.callerNotes.create(this.user.id, this.user.username, String(input).slice(0, 200));
    this.write(`${ansi.brightGreen}    Note left for the next caller.${ansi.reset}\r\n`);
    this.showGraffitiWall();
  }

  handleGraffitiWrite(input) {
    if (!input) {
      this.showGraffitiWall();
      return;
    }

    const msg = input.substring(0, 38);
    db.graffiti.add(this.user.username, msg);
    this.earnTimeBank(1);
    this.questStep('liner');
    this.write(`${ansi.brightGreen}    One-liner posted!${ansi.reset}\r\n`);
    this.showGraffitiWall();
  }

  // ─── PRIVATE MAIL ──────────────────────────────────────

  showPrivateMailMenu() {
    this.state = STATES.PRIVATE_MAIL_MENU;
    this.nodeManager.setActivity(this.nodeNum, 'Electronic Mail');

    const unread = db.privateMail.countUnread(this.user.username);
    const inbox = db.privateMail.getInbox(this.user.username);
    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const d = ansi.cyan;

    const screen = ansi.clear +
      `${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${ansi.frameRow(d, `  ${c}NODEHOUSE // ELECTRONIC MAIL`)}\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n` +
      `${ansi.frameRow(d, `  ${g}Inbox:${w} ${inbox.length}   ${g}Unread:${w} ${unread}`)}\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n` +
      `${ansi.frameRow(d)}\r\n` +
      `${ansi.frameRow(d, `  ${y}[${w}I${y}]${c} Read Inbox        ${y}[${w}W${y}]${c} Write Mail`)}\r\n` +
      `${ansi.frameRow(d, `  ${y}[${w}Q${y}]${c} Return to Main Menu`)}\r\n` +
      `${ansi.frameRow(d)}\r\n` +
      `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;

    this.write(screen);
    this.prompt('Command: ');
  }

  handlePrivateMailMenu(input) {
    const cmd = (input || '').toUpperCase();
    if (cmd === 'Q' || !cmd) {
      this.showMainMenu();
      return;
    }
    if (cmd === 'I') {
      this.showPrivateMailInbox();
      return;
    }
    if (cmd === 'W') {
      this.state = STATES.PRIVATE_MAIL_WRITE_TO;
      this.stateData.newMail = {};
      this.prompt('To: ');
      return;
    }
    this.prompt('Command: ');
  }

  showPrivateMailInbox() {
    this.state = STATES.PRIVATE_MAIL_INBOX;
    const inbox = db.privateMail.getInbox(this.user.username);
    this.stateData.mailInbox = inbox;

    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const d = ansi.cyan;

    let screen = ansi.clear +
      `${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${d}    │${w}                      Inbox                           ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n` +
      `${d}    │  ${y}#    ${w}Subject                  ${c}From          ${g}Status ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n`;

    if (inbox.length === 0) {
      screen += `${d}    │  ${w}No mail in your inbox.                              ${d}│\r\n`;
    } else {
      for (const mail of inbox.slice(0, 20)) {
        const num = String(mail.id).padEnd(5);
        const subj = (mail.subject || '').substring(0, 24).padEnd(24);
        const from = (mail.from_user || '').substring(0, 13).padEnd(13);
        const status = mail.read ? `${d}read  ` : `${g}NEW   `;
        screen += `${d}    │  ${y}${num}${w}${subj} ${c}${from} ${status}${d}│\r\n`;
      }
    }

    screen += `${d}    ├──────────────────────────────────────────────────────┤\r\n`;
    screen += `${d}    │  ${y}[${w}#${y}]${c} Read mail   ${y}[${w}Q${y}]${c} Back to Mail Menu             ${d}  │\r\n`;
    screen += `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;

    this.write(screen);
    this.prompt('Mail #: ');
  }

  handlePrivateMailInbox(input) {
    if (!input || input.toUpperCase() === 'Q') {
      this.showPrivateMailMenu();
      return;
    }

    const mailId = parseInt(input);
    if (!isNaN(mailId)) {
      const mail = db.privateMail.getById(mailId);
      if (mail && mail.to_user.toUpperCase() === this.user.username.toUpperCase()) {
        this.showPrivateMailRead(mail);
        return;
      }
    }

    this.write(`${ansi.brightRed}    Invalid mail number!${ansi.reset}\r\n`);
    this.prompt('Mail #: ');
  }

  showPrivateMailRead(mail) {
    this.state = STATES.PRIVATE_MAIL_READ;
    this.stateData.currentMail = mail;
    if (canWrite(this.user)) db.privateMail.markRead(mail.id);

    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const d = ansi.cyan;

    this.write(`${d}    ┌──────────────────────────────────────────────────────┐\r\n`);
    this.write(`${d}    │ ${y}Mail#: ${w}${String(mail.id).substring(0, 8).padEnd(8)} ${y}Date: ${w}${String(mail.created_at || '').substring(0, 20).padEnd(20)} ${d}     │\r\n`);
    this.write(`${d}    │ ${y}From:  ${w}${String(mail.from_user || '').substring(0, 20).padEnd(20)} ${y}To: ${w}${String(mail.to_user || '').substring(0, 17).padEnd(17)} ${d}│\r\n`);
    this.write(`${d}    │ ${y}Subj:  ${w}${String(mail.subject || '').substring(0, 44).padEnd(44)} ${d}│\r\n`);
    this.write(`${d}    ├──────────────────────────────────────────────────────┤\r\n`);
    this.write(`${d}    │${r}\r\n`);

    const lines = ansi.wrapText(mail.body || '', 52);
    for (const line of lines) {
      this.write(`${d}    │  ${w}${line.padEnd(52)}${d}│\r\n`);
    }

    this.write(`${d}    │\r\n`);
    this.write(`${d}    ├──────────────────────────────────────────────────────┤\r\n`);
    this.write(`${d}    │  ${y}[${w}R${y}]${c}eply  ${y}[${w}D${y}]${c}elete  ${y}[${w}Q${y}]${c}uit to inbox            ${d}    │\r\n`);
    this.write(`${d}    └──────────────────────────────────────────────────────┘${r}\r\n`);
    this.prompt('Command: ');
  }

  handlePrivateMailRead(input) {
    const cmd = (input || '').toUpperCase();

    if (cmd === 'R') {
      this.state = STATES.PRIVATE_MAIL_WRITE_TO;
      const mail = this.stateData.currentMail;
      this.stateData.newMail = {
        to: mail.from_user,
        subject: 'Re: ' + (mail.subject || '').replace(/^Re: /i, ''),
      };
      this.write(`\r\n${ansi.brightGreen}    Replying to ${mail.from_user}${ansi.reset}\r\n`);
      this.prompt(`To [${this.stateData.newMail.to}]: `);
      return;
    }

    if (cmd === 'D') {
      db.privateMail.delete(this.stateData.currentMail.id);
      this.write(`${ansi.brightYellow}    Mail deleted.${ansi.reset}\r\n`);
      this.showPrivateMailInbox();
      return;
    }

    this.showPrivateMailInbox();
  }

  handlePrivateMailWriteTo(input) {
    const nm = this.stateData.newMail;
    nm.to = input || nm.to || '';
    if (!nm.to) {
      this.write(`${ansi.brightRed}    Recipient cannot be empty!${ansi.reset}\r\n`);
      this.prompt('To: ');
      return;
    }

    // Verify user exists
    const recipient = db.users.findByUsername(nm.to);
    if (!recipient) {
      this.write(`${ansi.brightRed}    User not found!${ansi.reset}\r\n`);
      this.prompt('To: ');
      return;
    }
    nm.to = recipient.username; // Use canonical casing

    this.state = STATES.PRIVATE_MAIL_WRITE_SUBJECT;
    if (nm.subject) {
      this.prompt(`Subject [${nm.subject}]: `);
    } else {
      this.prompt('Subject: ');
    }
  }

  handlePrivateMailWriteSubject(input) {
    const nm = this.stateData.newMail;
    nm.subject = input || nm.subject || '';
    if (!nm.subject) {
      this.write(`${ansi.brightRed}    Subject cannot be empty!${ansi.reset}\r\n`);
      this.prompt('Subject: ');
      return;
    }

    this.state = STATES.PRIVATE_MAIL_WRITE_BODY;
    this.stateData.mailLines = [];
    this.write(`\r\n${ansi.brightGreen}    Enter your message (type ${ansi.brightWhite}/S${ansi.brightGreen} to send, ${ansi.brightWhite}/A${ansi.brightGreen} to abort):${ansi.reset}\r\n`);
    this.write(`${ansi.cyan}    ──────────────────────────────────────────${ansi.reset}\r\n`);
    this.prompt('│ ');
  }

  handlePrivateMailWriteBody(input) {
    if (input.toUpperCase() === '/S') {
      const body = this.stateData.mailLines.join('\r\n');
      if (!body.trim()) {
        this.write(`${ansi.brightRed}    Message is empty! Aborted.${ansi.reset}\r\n`);
        this.finishCompose(() => this.showPrivateMailMenu());
        return;
      }

      const nm = this.stateData.newMail;
      db.privateMail.send(this.user.username, nm.to, nm.subject, body);

      // Notify recipient if online
      for (const [nodeNum, node] of this.nodeManager.nodes) {
        if (node.username && node.username.toUpperCase() === nm.to.toUpperCase() && node.session) {
          node.session.write(`\r\n${ansi.brightYellow}    *** New private mail from ${this.user.username}! ***${ansi.reset}\r\n`);
        }
      }

      this.write(`\r\n${ansi.brightGreen}    Mail sent to ${nm.to}!${ansi.reset}\r\n`);
      this.finishCompose(() => this.showPrivateMailMenu());
      return;
    }

    if (input.toUpperCase() === '/A') {
      this.write(`${ansi.brightYellow}    Mail aborted.${ansi.reset}\r\n`);
      this.finishCompose(() => this.showPrivateMailMenu());
      return;
    }

    this.stateData.mailLines.push(input);
    this.prompt('│ ');
  }

  // ─── VOTING BOOTHS / POLLS ─────────────────────────────

  showPollsList() {
    this.state = STATES.POLLS_LIST;
    this.nodeManager.setActivity(this.nodeNum, 'Voting Booths');

    const activePolls = db.polls.getActive();
    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const m = ansi.brightMagenta;
    const d = ansi.cyan;

    let screen = ansi.clear +
      `${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${d}    │${m}        ░█░█░█▀█░▀█▀░▀█▀░█▀█░█▀▀░░░░░░░░░░░░░       ${d}│\r\n` +
      `${d}    │${m}        ░▀▄▀░█░█░░█░░░█░░█░█░█░█░░░░░░░░░░░░░       ${d}│\r\n` +
      `${d}    │${m}        ░░▀░░▀▀▀░░▀░░▀▀▀░▀░▀░▀▀▀░░░░░░░░░░░░░       ${d}│\r\n` +
      `${d}    │${w}                  Voting Booths                       ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n` +
      `${d}    │  ${y}#   ${w}Question                                  ${g}By   ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n`;

    if (activePolls.length === 0) {
      screen += `${d}    │  ${w}No active polls at this time.                      ${d}│\r\n`;
    } else {
      for (const poll of activePolls) {
        const num = String(poll.id).padEnd(4);
        const q = poll.question.substring(0, 38).padEnd(38);
        const by = (poll.author || '').substring(0, 5).padEnd(5);
        screen += `${d}    │  ${y}${num}${w}${q}${g}${by}${d}│\r\n`;
      }
    }

    screen += `${d}    ├──────────────────────────────────────────────────────┤\r\n`;
    screen += `${d}    │  ${y}[${w}#${y}]${c} View/Vote poll   ${y}[${w}Q${y}]${c} Return to Main Menu      ${d}  │\r\n`;
    screen += `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;

    this.write(screen);
    this.prompt('Poll #: ');
  }

  handlePollsList(input) {
    if (!input || input.toUpperCase() === 'Q') {
      this.showMainMenu();
      return;
    }

    const pollId = parseInt(input);
    if (!isNaN(pollId)) {
      const poll = db.polls.getById(pollId);
      if (poll && poll.active) {
        this.stateData.currentPoll = poll;
        this.showPollView();
        return;
      }
    }

    this.write(`${ansi.brightRed}    Invalid poll number!${ansi.reset}\r\n`);
    this.prompt('Poll #: ');
  }

  showPollView() {
    const poll = this.stateData.currentPoll;
    const hasVoted = db.polls.hasVoted(poll.id, this.user.id);
    const results = db.polls.getResults(poll.id);
    const totalVotes = db.polls.getTotalVotes(poll.id);

    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const m = ansi.brightMagenta;
    const d = ansi.cyan;

    let screen = ansi.clear +
      `${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${d}    │  ${w}${poll.question.substring(0, 50).padEnd(50)} ${d}│\r\n` +
      `${d}    │  ${g}By: ${c}${(poll.author || '').padEnd(20)} ${g}Votes: ${c}${String(totalVotes).padEnd(17)} ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n`;

    for (const opt of results) {
      const pct = totalVotes > 0 ? Math.round((opt.votes / totalVotes) * 100) : 0;
      const barLen = totalVotes > 0 ? Math.round((opt.votes / totalVotes) * 25) : 0;
      const bar = '█'.repeat(barLen) + '░'.repeat(25 - barLen);
      const optNum = String(opt.id).padEnd(4);
      const optText = opt.option_text.substring(0, 15).padEnd(15);

      if (hasVoted) {
        screen += `${d}    │  ${y}${optText} ${m}${bar} ${w}${String(pct).padStart(3)}% ${c}(${opt.votes})${d}│\r\n`;
      } else {
        screen += `${d}    │  ${y}[${w}${optNum.trim()}${y}]${c} ${optText}                                    ${d}│\r\n`;
      }
    }

    screen += `${d}    ├──────────────────────────────────────────────────────┤\r\n`;

    if (hasVoted) {
      this.state = STATES.POLL_VIEW;
      screen += `${d}    │  ${g}You have already voted.  ${y}[${w}Q${y}]${c} Back to polls        ${d}  │\r\n`;
    } else {
      this.state = STATES.POLL_VOTE;
      screen += `${d}    │  ${y}[${w}#${y}]${c} Vote   ${y}[${w}Q${y}]${c} Back to polls without voting         ${d}  │\r\n`;
    }

    screen += `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;

    this.write(screen);
    this.prompt('Choice: ');
  }

  handlePollView(input) {
    this.showPollsList();
  }

  handlePollVote(input) {
    if (!input || input.toUpperCase() === 'Q') {
      this.showPollsList();
      return;
    }

    const optionId = parseInt(input);
    if (!isNaN(optionId)) {
      const poll = this.stateData.currentPoll;
      const options = db.polls.getOptions(poll.id);
      const validOption = options.find(o => o.id === optionId);

      if (validOption) {
        const result = db.polls.vote(poll.id, optionId, this.user.id);
        if (result && result.changes > 0) {
          this.write(`\r\n${ansi.brightGreen}    Vote recorded! Thank you for voting.${ansi.reset}\r\n\r\n`);
        } else {
          this.write(`\r\n${ansi.brightYellow}    You have already voted in this poll.${ansi.reset}\r\n\r\n`);
        }
        this.showPollView();
        return;
      }
    }

    this.write(`${ansi.brightRed}    Invalid option!${ansi.reset}\r\n`);
    this.prompt('Choice: ');
  }

  // ─── MOTD ──────────────────────────────────────────────

  showMotd(motdEntry) {
    this.state = STATES.MOTD;
    this.nodeManager.setActivity(this.nodeNum, 'Reading MOTD');

    const r = ansi.reset;
    const c = ansi.brightCyan;
    const y = ansi.brightYellow;
    const w = ansi.brightWhite;
    const g = ansi.brightGreen;
    const d = ansi.cyan;

    let screen = `\r\n${d}    ┌──────────────────────────────────────────────────────┐\r\n` +
      `${d}    │${y}              ── Message of the Day ──                 ${d}│\r\n` +
      `${d}    ├──────────────────────────────────────────────────────┤\r\n`;

    for (const line of ansi.wrapText(motdEntry.body || '', 52)) {
      screen += `${d}    │  ${w}${line.padEnd(52)}${d}│\r\n`;
    }

    screen += `${d}    │  ${g}                          - ${c}${(motdEntry.author || 'SysOp').padEnd(22)} ${d}│\r\n`;
    screen += `${d}    └──────────────────────────────────────────────────────┘${r}\r\n`;
    screen += ansi.pausePrompt;

    this.write(screen);
  }

  // ─── GOODBYE ────────────────────────────────────────────

  finalizeSession(action) {
    if (this.sessionEnded) return false;
    this.sessionEnded = true;
    this.resetScrollRegion();

    if (this.activeDoorRun) {
      try { this.activeDoorRun.finish(); } catch {}
    }
    this.activeDoorRun = null;

    if (this.callLogId) {
      const reason = this.endReason
        || (action === 'logged off from' ? 'user_logoff' : 'carrier_lost');
      db.callLog.logLogout(this.callLogId, { endReason: reason });
      this.callLogId = null;
    }

    if (this.user) {
      this.nodeManager.broadcast(
        `\r\n${ansi.brightYellow}    *** ${this.user.username} has ${action} Node ${this.nodeNum} ***${ansi.reset}\r\n`,
        this.nodeNum
      );
    }

    this.nodeManager.releaseNode(this.nodeNum);
    return true;
  }

  endConnection(message) {
    if (this.sessionEnded) return;
    this.endReason = this.endReason || 'error';
    this.write(`\r\n${ansi.brightRed}    ${message}${ansi.reset}\r\n`);
    this.finalizeSession('disconnected from');
    try {
      this.transport.end();
    } catch (e) {}
  }

  doGoodbye() {
    if (this.sessionEnded) return;
    this.state = STATES.GOODBYE;
    this.write(ansi.art.goodbye());
    this.finalizeSession('logged off from');

    setTimeout(() => {
      try {
        this.transport.end();
      } catch (e) {}
    }, 2000);
  }

  // ─── IDLE ACCOUNTING ────────────────────────────────────
  // A caller who has not identified gets a short leash; an authenticated
  // caller gets room to read. Both are overridable for tests.
  idleLimitMs() {
    const preAuthSeconds = Number(process.env.NODEHOUSE_IDLE_PREAUTH_MS)
      || (Number(config.idleTimeoutPreAuth) || 60) * 1000;
    const sessionSeconds = Number(process.env.NODEHOUSE_IDLE_SESSION_MS)
      || (Number(config.idleTimeoutSession) || 900) * 1000;
    return this.user ? sessionSeconds : preAuthSeconds;
  }

  isIdleExpired(now = Date.now()) {
    return now - this.lastActivity >= this.idleLimitMs();
  }

  shouldWarnIdle(now = Date.now()) {
    if (this.idleWarned) return false;
    const elapsed = now - this.lastActivity;
    const limit = this.idleLimitMs();
    return elapsed >= limit - 30000 && elapsed < limit;
  }

  warnIdle() {
    this.idleWarned = true;
    this.write(`\r\n${ansi.brightYellow}    Idle: the line drops in 30 seconds unless you press a key.${ansi.reset}\r\n`);
  }

  // Called when connection drops unexpectedly
  disconnect(reason = null) {
    if (reason) this.endReason = reason;
    this.finalizeSession('disconnected from');
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + 'B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + 'K';
  return (bytes / (1024 * 1024)).toFixed(1) + 'M';
}

function formatLocalDateTime(value) {
  if (!value) return '';
  const timestamp = String(value);
  const isoTimestamp = /(?:Z|[+-]\d{2}:?\d{2})$/.test(timestamp)
    ? timestamp
    : `${timestamp.replace(' ', 'T')}Z`;
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  const pad = (part) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

module.exports = BBSSession;
