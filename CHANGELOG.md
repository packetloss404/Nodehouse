# Changelog

## 1.3.4 — 2026-12-14

### Changed
- Documentation only: reconciled BACKLOG and the case study with the 1.3.2/1.3.3 changes (row-25 rail, async auth, trusted proxies) and recorded the deferred structural refactors.

## 1.3.3 — 2026-12-14

### Fixed
- Pipelined login input is buffered while async password verification runs instead of being dropped, so scripted clients sending username and password in one write still log in.

## 1.3.2 — 2026-12-14

The three structural follow-ups from the 1.3.x reviews.

### Added
- Persistent status rail pinned on row 25 outside a 24-row scroll region. It is repainted after every screen clear, the region is reset on disconnect, and short terminals suppress it. Browser terminals report their row count; Telnet defaults to 25 rows or NODEHOUSE_TERMINAL_ROWS.
- NODEHOUSE_TRUSTED_PROXIES for explicit reverse-proxy trust (addresses or loopback). Rate-limit keys use the direct socket address unless the peer is trusted; hop counts are never used. Legacy TRUST_PROXY=1 means loopback only.

### Changed
- Password hashing and verification run asynchronously with a four-operation concurrency cap, so a login no longer blocks the event loop. Existing stored hashes verify unchanged; startup seeding keeps the synchronous path.
- The admin login route and password reset await the async variants.

### Security
- Spoofed X-Forwarded-For headers can no longer reset the admin login rate limit unless the proxy is explicitly trusted.
- The fixed-window limiter prunes expired entries even when full and enforces a hard entry cap.
## 1.3.1 — 2026-12-14

Follow-up hardening and UX pass from the 1.3.0 review. No migration required.

### Fixed
- The web terminal now takes keyboard focus after DIAL IN and after every redial, so typing works without clicking first.
- Screen readers get an accessible terminal label, a status announcement on connect, and xterm screen-reader mode.
- Narrow viewports shrink the terminal font to fit 80 columns, or tell the caller to rotate rather than wrapping every border.
- The admin SPA surfaces API errors instead of showing an empty table, keeps typed input when a save fails, and uses a real form with labels so Enter submits.
- Duplicate file uploads reuse the existing quarantine blob instead of failing.
- Batch archives are removed when the download finishes or the request is aborted.

### Added
- Admin queues for pending uploads and pending registrations, plus maintenance controls (status, drain, reopen, backup) for SysOps.
- Role-aware admin navigation and a signed-in username/role header.
- Per-user upload quota (16 MiB pending) and rate limits (10 uploads and 10 batches per 15 minutes).
- Guest account is protected from deletion in the UI, with the last SysOp and own account.

### Changed
- Admin message list filters restricted conferences for moderators.
## 1.3.0 — 2026-12-13

A modernization and hardening release. No data migration is required; existing
databases are upgraded in place with additive columns and indexes.

### Fixed

- **Private replies could be published.** A QWK/REP reply marked private carried a status byte and recipient that the importer ignored, so a private reply composed offline was posted publicly. It now becomes local mail, and a private reply with an unknown recipient is rejected rather than posted.
- **One address could hold every node.** Nodes were allocated before authentication, so a single client could open sockets and sit at the login prompt until all 16 were taken. A shared per-IP pending cap now applies across both transports.
- **Idle handling used one clock for everyone.** A single 300-second timeout both cut off readers and gave idle sockets five free minutes. Pre-authentication sockets now get a short leash; identified callers get a longer session limit with a 30-second warning.
- **Gallery art decoded with the wrong code page.** The high-half table was CP850, so box-drawing glyphs rendered as accented letters. It is now CP437, and SAUCE iCE colours render as bright backgrounds.
- **Long output was silently truncated.** The pager was dead code; messages and bulletins now page at 22 lines with `[C]ontinue [S]top [N]onstop`, and EXPERT/SUPER modes skip it.
- **Door days reset at UTC midnight.** Daily turns now roll at a configurable local hour, and seasons open and close lazily.
- **Bulletins and the MOTD cut long lines.** Both now wrap.
- **A duplicate poll vote reported success.** The second vote now says the caller has already voted.
- **Page SysOp always claimed nobody was available.** It now reports actual delivery.
- **Admin mutations reported success for unknown targets.** Reset-password, porch moderation, message and bulletin delete/toggle return 404; the moderation list rejects unknown states.
- **A moderator could read a restricted conference through the admin API.** Message listing and deletion now honour the account's conference access.
- **The editor's `/D` was ambiguous.** `/D` saves a draft and `/D n` deleted a line; line deletion is now `/X n`.
- **File area counts included quarantined uploads.** Only published files are counted.
- **The web terminal could open two sessions.** Redial reopened xterm and left the previous socket; both are now handled.
- **The nightly backup resolved the wrong database.** Production uses the legacy database through discovery rules the backup did not apply, so the job would have failed; it now reuses the application's resolver.
- **Telnet subnegotiations desynchronised input.** A split `SB…SE` wrote its payload into the caller's input line; the parser now keeps state across reads.
- **ANSI stripping missed OSC and non-SGR CSI**, producing wrong widths for echoed content.

### Added

- Status rail before every prompt: node, caller, mail, new messages, menu mode and the clock, within 80 columns. Disable with `statusRail: false` or `NODEHOUSE_STATUS_RAIL=0`.
- File library: uploads into quarantine, operator approval into content-addressed storage, one-use download links, `FILE_ID.DIZ` descriptions, and tag-and-batch ZIPs.
- Scan Desk (`N`), quote picker (`C`), editor commands (`/L /E /I /X /T /?`), draft shelf, guest line, First Call Quest, Caller Log 2.0, Validation Desk, House Calendar, Note to the Next Caller, Door Lobby, Time Bank, maintenance drain with a nightly verified backup, and the call ledger.
- Indexes for the queries that run on every login and screen (`call_log`, `messages`, `private_mail`, `users.state`).
- Handler exceptions are logged to the server console instead of only being shown to the caller.

### Changed

- New accounts can be held in a pending state when validation is required; they read immediately and post after approval.
- The main menu uses the full 80 columns.
- `npm test` runs with bounded concurrency to stop ephemeral-port collisions.

### Security

- `ws` updated for GHSA-37g9-w4hg-h9qr (unbounded pong responses).
- Admin message routes now enforce conference access for the acting account.

## Unreleased

- Renamed the product to **The Nodehouse**, powered by **Nodehouse**, and renamed the repository/package identity to `Nodehouse`/`nodehouse`.
- Added `NODEHOUSE_*` configuration names and `nodehouse.db` defaults while retaining legacy PacketBBS settings and database discovery for existing installations.
- Added personal conference subscriptions and scan order, remembered conference state, catch-up, mark-unread, stable thread identity, thread view, and access-scoped literal message search.
- Added a guided Daily Call covering mail, subscribed conferences, bulletins, files, callers, and polls.
- Added private-by-default caller cards, the moderated Front Porch, role-separated community controls, a moderation queue, and bounded audit history.
- Added caller presence states, consent-based node pages/private chat, and telegram fallback to durable local E-Mail.
- Added trusted persistent doors with daily launch limits, scores, league tables, and season-ready storage.
- Added bounded Packet Briefcase and QWK/REP offline workflows with expiring one-use transfers, atomic import, access/parent validation, and replay protection.
- Added a curated 80-column ANSI art gallery with SAUCE metadata support and terminal-control sanitization.
- Kept PacketNet federation as an explicitly planned backlog item; this release does not create network peers or exchange federated messages.

### Fixed
- Repaired the SysOp panel: an invalid escape inside the panel's template literal emitted a client-side `SyntaxError`, so the entire `/admin` single-page app failed to run in a browser.
- Vibe Wars now charges the price it quotes. Sector prices are rolled once on arrival and held stable, instead of re-rolling on every redraw, quote, and charge.
- The sealed Dungeon of the Vibe Lords no longer consumes a daily door turn, and the door menu now says no turn was used.
- Front Porch expiry works: expiry timestamps are stored in SQLite's canonical form and compared with `datetime()`, so expiring cards actually disappear.
- Bulletins and the MOTD wrap their bodies to the frame instead of silently truncating long lines.
- The Voting Booth no longer reports "Vote recorded!" for a discarded duplicate vote.
- Page SysOp reports delivery honestly instead of always claiming the SysOp is unavailable.
- Admin API: `reset-password`, porch moderation, message delete, and bulletin delete/toggle now return `404` for an unknown target instead of a false success; `GET /admin/api/moderation` rejects an unknown state with `400`.
- Front Porch cards can be filed as a notice, event, classified, or help-wanted item (each still enters moderation), and the terminal directory is searchable.
- QWK `CONTROL.DAT` now carries the spec's total-message and conference-count lines, and a fresh board seeds the advertised Front Porch AutoMessage.
- Personal newscan default order no longer drifts with read history; it follows the conference list until the caller reorders it.
- The Daily Call counts the whole board on a first call instead of reporting zero bulletins and files.
- Removed a dead `MESSAGE_WRITE_CONFIRM` dispatch whose handler never existed.
- The main-menu entry for the node lobby now reads "Node Lobby", matching the documentation.

### Added
- A status rail above every prompt: node, caller, mail, new messages, menu mode and the clock, never wider than 80 columns.
- File library transfers: upload into quarantine, operator approval into content-addressed storage, one-use download links, `FILE_ID.DIZ` descriptions, and tag-and-batch ZIP downloads.
- End-to-end suite (`test/e2e/`) that boots the real server on ephemeral ports and drives the Telnet, WebSocket, HTTP, and admin REST surfaces across the advertised features.
- Real-browser Playwright suite (`test/browser/`) for the web terminal and the SysOp panel, wired into CI.
- Shared end-to-end harness (`test/helpers/board.js`) with Telnet and WebSocket clients.
- The browser terminal is now reached by a deliberate dial-in step: a landing card with a modem log and a synthesized carrier tone, a CRT glow, a mutable sound toggle, and a redial button after `NO CARRIER`. No session is created until the caller dials.

### Changed
- `npm test` runs `test/**/*.test.js`; added `npm run test:e2e` and `npm run test:browser`.
- The web terminal now serves xterm.js and its addons from `/vendor` instead of `cdn.jsdelivr.net`. The packages stay pinned as devDependencies, and a Playwright test proves the terminal works with the CDN blocked.
- Updated the release gate and documented the VPS deployment contract in `docs/OPERATIONS.md`.
- Production dependency audit is clean again (`express`, `body-parser`, and `proxy-addr` updated; `qs` pinned via an override).
- Corrected README drift: main-menu labels, the database table count, and the deployment target.

## 1.2.1 — 2026-08-01

- Made HTTP and Telnet ports deployment-aware while keeping both transports active.
- Added `/healthz`, Railway config-as-code, a required `/app/data` volume contract, and an operations runbook.
- Removed the known production SysOp seed password on fresh databases.
- Added connection, login, registration, admin, payload, origin, and terminal-input guardrails.
- Added CI plus repeatable local and public HTTP/Telnet smoke checks.

## 1.2.0 — 2026-08-01

- Added the traditional caller summary, new-message scan, Last Callers, menu modes, and public/private reply split.
- Reframed the original Vibe content as Vibe Community inside the broader community BBS system.
- Added traditional-BBS research, migration-safe database updates, and caller-loop regression tests.
