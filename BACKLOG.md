# Backlog

## PacketNet — trusted store-and-forward federation [high/XL, planned]

PacketNet is feature 10 in the Nodehouse roadmap. It is intentionally backlog-only until local message identity, threading, moderation, offline-packet replay protection, and delivery auditability are proven.

### 1. Protocol and threat model

- Define versioned canonical JSON envelopes with stable global message IDs, parent IDs, content hashes, origin, path, hop limits, and timestamps.
- Use Ed25519 node identities with explicit operator-approved key fingerprints; claimed node addresses never establish trust.
- Sign bounded batches transported over TLS and document key rotation, retention, deletion, moderation, and gateway policy.

### 2. Local spool foundation

- Add peers, area subscriptions, delivery queues, batches, acknowledgements, ingress history, quarantine, audit records, and dead-letter state.
- Make queue transitions idempotent, bound message/batch sizes and retry counts, and quarantine global-ID/content-hash conflicts.
- Use exponential backoff and recover cleanly from process restarts during send or receive.

### 3. Controlled hub lab

- Begin with one trusted hub and two operator-controlled Nodehouse systems using scheduled poll-based mail runs.
- Allowlist initial echoes such as `PACKET.GENERAL`, `PACKET.PROJECTS`, and `PACKET.BBSDEV`.
- Exclude public discovery, arbitrary transit, binary files, and mesh routing from the pilot.

### 4. Operator and moderation controls

- Provide peer enable/disable, directional area subscriptions, posting permissions, quarantine review, retry/dead-letter controls, path inspection, and a caller-visible Mailer Status screen.
- Rate-limit by peer, user, area, and destination; imported control fields never grant local authorization.

### 5. Pilot exit criteria

- A threaded message crosses two nodes exactly once, including after retries and duplicate batch delivery.
- Invalid signatures, expired batches, unknown keys, excessive hops, unauthorized areas, and conflicting content are rejected or quarantined.
- Operators can trace, retry, quarantine, block, and audit every delivery without database surgery.
- FTN/FidoNet and NNTP remain later adapters across this spool boundary; imported packet bytes never become Nodehouse's canonical message model.

## Portfolio audit backlog — 2026-07-17
_Findings from a 2026-07-17 code audit, preserved for later._

### Later / deferred
- **[low/M]** Reader follow-ups
  - Subscriptions, scan order, catch-up, mark-unread, threads, search, drafts with a resume shelf, quote ranges and editor commands all ship. Remaining: pagination for lists longer than one screen, and richer mailbox state (sent, saved, multiple recipients).
- **[low/L]** File libraries are list-only — `handleFileList` returns to the library selector, with no upload/download transfer
  - Superseded: uploads now quarantine, the SysOp approves them, and downloads use one-use links with `FILE_ID.DIZ` descriptions and tag-and-batch ZIPs. Remaining polish is a per-file description editor and CD-ROM-style read-only collections.
- **[low/M]** Extend end-to-end coverage
  - The suite now drives the real server end to end: the Telnet and WebSocket transports, reader/newscan, mail and live new-mail push, polls, the Front Porch and caller cards, the Node Lobby, all five doors, offline packets over HTTP, the admin REST API, deployment guardrails, multi-node broadcasts, and a real-browser Playwright pass over the web terminal and SysOp panel. Remaining targets: long multi-user soak runs and a hostile-input soak test.
- **[low/S]** QWK compatibility gaps
  - `DOOR.ID` declares `CONTROLTYPE` without the `CONTROLNAME` the QWK spec requires alongside it, and `importRep` does not verify the packet `BBSID` (Nodehouse's own export writes none). `CONTROL.DAT` now carries the spec's total-message and conference-count lines. The remaining deviations are interop-only and do not affect Nodehouse's own QWK/REP round trip.
- **[low/M]** Per-listener rate limits are independent
  - Telnet and WebSocket each construct their own connection/login/registration limiters, so one source address can consume both budgets (for example 30 connections/min per transport rather than a combined 30). A shared limiter would be stronger; the current split is a hardening item, not a live defect.
- **[low/S]** "Callers since last call" uses second-resolution timestamps
  - The count compares `login_time` at one-second resolution, so a caller who logs in within the same wall-clock second as the caller's previous call is not counted. Exact enough for a social summary; a higher-resolution or id-based cursor would make it precise.

### Structural refactors scoped in the 1.3.0 review (deferred, not dismissed)
- **[medium/M]** Extract one session host for Telnet and WebSocket so limiter constants and idle wiring cannot drift.
- **[medium/L]** Replace the 62-case dispatch in `src/core/bbs.js` with a declarative state table shared by prompts and read-only input rules.
- **[medium/L]** Split `src/core/database.js` into repositories over an injected connection; remove `config.json` from the data layer and cache prepared statements.
- **[medium/M]** Unify message and mail compose flows; the mail editor still lacks `/L /E /I /X /T` and drafts.
- **[low/M]** File libraries: garbage-collect orphaned quarantine blobs left by crashes.

### Resolved in 1.3.2 and 1.3.3
- Persistent row-25 status rail with a 24-row scroll region, browser-reported rows, and suppression on short terminals.
- Asynchronous scrypt verification with a concurrency cap; pipelined login input is buffered rather than dropped.
- Explicit `NODEHOUSE_TRUSTED_PROXIES` replaces hop-count proxy trust; the rate-limit map is hard-capped.

### Known limitations (deliberate - not planned)
- /admin static HTML served without requireAuth; only /admin/api/* routes gated
