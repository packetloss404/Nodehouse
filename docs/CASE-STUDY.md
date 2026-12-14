# Engineering case study — The Nodehouse

A self-hosted community BBS that serves one session engine over two transports:
raw Telnet and a browser terminal. The product is deliberately period-accurate —
80-column ANSI, daily-turn door games, offline mail packets — on a modern,
single-process Node.js core.

This document records the engineering work in the 1.3.0 modernization pass:
what was wrong, what was changed, how it was verified, and what remains.

## Background

The Nodehouse is a solo project: roughly 3,300 lines in the session state
machine, 2,100 in the data layer, 700 in the admin SPA, plus doors, packet
codecs and services. Five runtime dependencies, no build step, SQLite in WAL
mode, one process, one database.

The codebase had grown feature-first. It worked and its tests passed, which is
exactly the condition in which design debt hides. The 1.3.0 pass began by
assuming the tests were describing the product accurately — they were not
always — and by measuring rather than guessing.

## What the review found

Eight independent reviews (architecture, functional, security, performance,
terminal UX, tests, documentation, release) produced evidence-backed findings.
The most consequential were not missing features but behaviours that were wrong
while looking right.

**A privacy failure.** An offline reply composed in a QWK reader carries a
status byte marking it private and a recipient field. The importer read neither,
and the import path posted every reply with `to_user = 'All'`. A caller's
private reply became a public conference post. The UI said "private"; the
storage said otherwise. This was the single most serious defect in the
repository, and no test covered the packet path end to end.

**A denial-of-service by construction.** Nodes were allocated on connection,
before authentication, guarded only by a 30-connections-per-minute limiter. One
address could open sixteen sockets, sit at the login prompt, and hold the entire
board until the 300-second idle timeout. A separate cap per source address now
applies across both transports, and idle limits differ before and after
identification (60 seconds versus 15 minutes with a warning).

**Silent truncation.** `ansi.morePrompt` existed and was never called. Any
message or bulletin longer than the screen simply scrolled its beginning away,
with no pager and no indication. The feature existed in the source and nowhere
in the product.

**A wrong character table.** The gallery's "CP437" high half was CP850. Every
double-line box glyph decoded to an accented Latin letter, so the art the
project is proudest of rendered visibly wrong on any real screen.

**A clock that reset at the wrong hour.** Daily door turns keyed on
`date('now')`, which is UTC. A caller in UTC+10 had their allowance restored
mid-morning. Season tables existed and nothing ever opened or closed a season.

**A backup that could never have run.** The nightly job resolved
`data/nodehouse.db`; production runs from a legacy `packetbbs.db` discovered at
startup. On the live host the job would have failed nightly, silently, while
the runbook claimed backups were covered.

## What was changed

The pass fixed 16 defects and shipped 19 features. The ones that demonstrate
engineering judgement rather than throughput:

**Private replies now route by intent.** The importer parses the status byte and
the recipient, routes private replies to local mail, and rejects a private reply
whose recipient does not exist instead of falling back to a public post. Three
tests pin the behaviour: private becomes mail and never a post, public still
posts, and an unknown recipient is refused rather than leaked.

**Queries were fixed rather than cached.** The status rail prints on every
prompt and originally ran two aggregate counts, including a `NOT EXISTS` over
every message. The measured cost was 9.5 ms per prompt on 16k messages and
32.7 ms at 80k — enough to stall all sixteen nodes from one keystroke. The
tempting fix was a cache; the correct one was to rewrite the count as
"total minus read rows", which touches only the caller's own read state
(measured 8.53 ms → 0.96 ms), and to give the mail count an index carrying the
same collation as the query. An index without `COLLATE NOCASE` was measurably
inert (18.7 ms scanning versus 0.07 ms searching).

**The message list stops loading a conference to show twenty rows.** It now
selects headers only, newest first, with an index that matches the ordering,
so SQLite can stop early (measured 191 ms → under a millisecond at 20k
messages on the reviewing machine).

**Two transports, one set of limits.** Telnet and WebSocket were copy-pasted;
their limiter constants had already drifted. A shared pending limiter now
enforces the per-address cap across both, and the idle governor is one policy
rather than two implementations.

**Security defaults were tightened where evidence supported it.** The admin
API's message routes now honour the acting account's conference access, so a
level-100 moderator cannot read the SysOp-only conference through the API.
Passwordless `GUEST` access now requires the seeded account's `guest` flag, so
a caller who once registered that name cannot inherit a passwordless login.
Upload bodies are no longer buffered before the one-use token is validated.
Stored terminal content is stripped of lone escape introducers and C1 controls.

## How it was verified

- Baseline before the pass: 168 node tests, 7 Playwright tests, clean audit.
- Final: **176 node tests**, **8 Playwright tests**, clean production audit,
  `npm run check` covering every source file including the new ones.
- New regression tests were written for each fixed defect where a deterministic
  test was possible (private-reply routing, node exhaustion, idle governor,
  CP437 fidelity, pager, door day, call ledger, admin conference access, upload
  replay, chat isolation, invalid birthday rejection, rail disable).
- Graceful shutdown was verified on Linux: a container sent `SIGTERM` logs the
  shutdown line and exits 0, rather than being killed mid-write.
- Performance claims come from measured before/after comparisons on a synthetic
  database (200 users, 20k messages, 120k read rows), not from estimation. The
  numbers are attributed to the machine they were taken on and are not
  presented as production figures.

## Tradeoffs and decisions

**A true row-25 rail with flattened-stream boundaries.** Login establishes a
24-row scrolling region (`ESC[1;24r`); the rail is drawn on row 25 inside a
cursor save/restore (`ESC[s ESC[25;1H ESC[2K … ESC[u`) before each prompt and
again after every `ESC[2J` clear. Screen clears wipe row 25, so the session
watches its own writes and repaints the overlay without moving the cursor. The
CRLF boundaries that keep the rail on its own line are placed inside an
overlay's save/restore pair for the clear path, and around the sequence for the
prompt path, so flattening escape codes in tests never merges rail text into a
prompt while the 80-column contracts still hold.

**Row-count rule.** The rail (and the 1..24 scroll region) is only used when the
terminal has at least 25 rows. The browser terminal reports its fitted xterm
rows/cols in the WebSocket URL query (`/ws?rows=30&cols=80`); WebSocket
sessions pass that report to `BBSSession`. Clients that report no size — most
raw Telnet clients, including the test harness — are assumed to have 25 rows so
the rail remains visible on the default 25-row presentation area. Operators can
override that assumption with `NODEHOUSE_TERMINAL_ROWS`, and
`statusRail: false` / `NODEHOUSE_STATUS_RAIL=0` disables the rail and its scroll
region entirely. Terminals reporting fewer than 25 rows keep the plain
scrolling output. Disconnect resets the scroll region with `ESC[r`. The rail is
always row 25 rather than the bottom of larger terminals, matching the 25-row
board layout.

**Fix the query, not the cache.** Caching the rail counts would have hidden a
bad query behind a staleness bug. Rewriting it made the cache unnecessary.

**Do not accept review findings blindly.** Several reviewer claims were checked
against the code before acting: two proposed indexes were measured to be inert
and were replaced with indexes matching the actual query shapes; a suggested
cache was rejected once the underlying query was fixed.

**Refactors were deferred, not dismissed.** The architecture review proposed
five large refactors (session host extraction, declarative state table,
composite database, unified compose flow, repository split). They are the right
long-term direction and are recorded in `BACKLOG.md` with acceptance criteria,
but performing them at the end of a release would have mixed behaviour changes
with structural ones and made the release unreviewable.

## Remaining limitations

- The persistent row-25 status rail is now implemented and targets the 25-row
  layout; on terminals taller than 25 rows the rows below 25 are left unused,
  and a browser resize does not renegotiate the reported row count until the
  next redial.
- The main menu is the only screen using the full 80 columns.
- Scrypt verification is synchronous, so authentication blocks the event loop;
  a bounded worker or async path is required before hostile load matters.
- Proxy trust is expressed as a hop count, which makes rate-limit keys
  spoofable if the service is exposed without an appending proxy.
- The transport servers still duplicate their session wiring.
- Session, data layer and SPA remain large single files.

## Lessons

1. **Passing tests describe the tests, not the product.** Six of the fixes were
   behaviours that no test asserted, including a privacy leak and a
   denial-of-service.
2. **Measure before optimising, and measure the alternative.** Two of my own
   index additions were inert; only the measurement revealed it.
3. **A feature can exist in the source and nowhere in the product.** The pager
   was defined, never called, and invisible to every test.
4. **Operational code needs the same review as product code.** The nightly
   backup was written, tested in isolation, and would have failed every night
   in production because it resolved a different path than the application.
5. **Layout contracts deserve golden tests.** The 80-column assertions caught a
   design change that looked fine in a browser and would have corrupted every
   Telnet screen.
