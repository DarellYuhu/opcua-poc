# 2026-12-28 — OPC UA laser-marking POC design

> Source requirements: [[STI Meeting — Laser Integration — Summary (EN)]] and
> [[Meeting STI — Laser Integration — Cleaned]] (2026-12-08, MES team ↔ laser
> vendor). This POC replaces the MQTT/EZCD assumptions for the laser cell
> recorded in the 2026-11-16 meeting — the vendor integrates via **OPC UA**.
>
> ⚠️ **Correction vs. the vault notes:** both the cleaned note and the EN
> summary state "vendor laptop hosts the OPC UA server". That is **wrong** —
> it came from a garbled Whisper line at [02:01] of the raw transcript
> (`transcripts/2026_12_08/2026_12_08_13_52_13_1.md`). The decisive passage at
> **[00:07]** says: *"servernya itu adalah PC nya itu sendiri — dia ada PC
> Edwin kayak mini PC… Bapak bisa kasih ke saya adalah end point dari OPC
> client Bapak"* — i.e. the **server runs on the MES-side PC** and the vendor
> supplies their OPC **client** endpoint. The vendor's requirement is
> client-only (they will not host a server). Confirmed with the product owner
> on 2026-12-28; the architecture below follows the corrected reading.

## Problem

The laser-marking machine has no SDK and cannot be driven from outside. The
vendor's integrator (VB app on a laptop at the machine) talks OPC UA but is
**client-only by their requirement — the vendor will not host a server**.
The agreed architecture is therefore a **shared blackboard**: a thin OPC UA
**server (gateway) runs on the MES machine**, exposing the handshake
registers; the MES application talks to it through a **local client**, and the
vendor's integrator connects to it as a **remote client** over the LAN.

```
MES machine (one box)                          Vendor laptop (at the machine)
┌────────────────────────────────────┐         ┌───────────────────────────┐
│ MES app (NestJS)                   │         │ Vendor integrator (VB)    │
│   └─ local OPC UA client ──┐       │         │   OPC UA CLIENT (only)    │
│                            ▼       │  LAN /  │        │                  │
│            OPC UA SERVER (gateway) │◀───────▶│ reads ① ③ ⑥              │
│            6 flags + payload       │ Tailscale  writes ② ④ ⑤            │
└────────────────────────────────────┘         │        ▼                  │
                                               │ laser + robot + vision    │
                                               └───────────────────────────┘
```

Risky paths to prove **before** the first real connection test with the vendor:

1. The blackboard handshake (incl. the tricky ordering: *marking complete
   arrives before the vision result*) works end-to-end with **two clients on
   one server**, driven by Node.js.
2. Payload generation: concatenated, separator-free payload, with the
   MES-side timestamp — and strict validation of field widths. (The agreed
   widths — part 8–10 + machine 2 + die 2 + cavity 2 + timestamp 12 — add up
   to **26–28 digits**; the meeting's "≈40–48 digits" claim is surfaced as an
   open question, see below.)
3. Resilience: timeout → re-send (queue/outbox), MES restart mid-cycle, and
   the disconnected fallback where the laser keeps marking from the previous
   task with its own clock while MES must reconcile afterwards.
4. Shared-state safety: with two writers on the same register set, reset
   cycles must not let either side read a stale register from the previous
   cycle.

## Approach

Sibling to `mqtt-poc/` and `scanner-poc/`: a bun + turbo workspace,
`opcua-poc/`, built entirely on `node-opcua` so it runs headless — **no
hardware and no Prosys dependency in CI**. Prosys OPC UA Simulator remains the
manual cross-check against a third-party server before the vendor test.

Key decisions:

1. **Gateway on the MES side, everyone a client.** The POC runs three
   processes: the gateway server, the MES local client, and the vendor-sim
   **client**. Nothing on the "vendor" side ever listens.
2. **Register map = the vendor's real node list** (photos in
   `opcua-poc/media/`, 2026-12-28). The vendor's integrator (JAL — Jaya Alfa
   Laser) exposes its "OPC SERVER" panel with a fixed node list; every node
   is `ns=3;i=1001…1014` on their Prosys test server
   (`opc.tcp://LENOVONADI:53530/OPCUA/SimulationServer`, anonymous, none/none).
   `packages/shared/register-map.ts` now carries exactly that list — the
   gateway pads its namespace table with a filler (`urn:laser-poc:pad`) so
   our namespace lands on index **3** and the vendor's node IDs work against
   our gateway unchanged.

   | NodeId | BrowseName | PLC | Type | Writer | Maps to handshake |
   |--------|-----------|-----|------|--------|-------------------|
   | `ns=3;i=1001` | Marking Mode | M624 | Boolean | MES | ① marking mode |
   | `ns=3;i=1002` | Ready Read | M535 | Boolean | integrator | ② server ready |
   | `ns=3;i=1003` | Serial Number | M516 | String | MES | ③ payload string (assumed carrier) |
   | `ns=3;i=1004` | Cycle Start | M625 | Boolean | integrator | robot starts the cycle (observed) |
   | `ns=3;i=1005` | Part Name | M500-503 | String | MES | human-readable part name |
   | `ns=3;i=1006` | Ready To Mark | M533 | Boolean | integrator | machine ready precondition |
   | `ns=3;i=1007` | Marking Comp | M536 | Boolean | integrator | ④ marking complete (before vision) |
   | `ns=3;i=1008` | Vision OK | M580 | Boolean | integrator | ⑤ verdict OK |
   | `ns=3;i=1009` | Vision NG | M581 | Boolean | integrator | ⑤ verdict NG (both false = pending) |
   | `ns=3;i=1010` | Save Ack | M626 | Boolean | MES | ⑥ data-saved ack |
   | `ns=3;i=1011` | Reg Reset | M534 | Boolean | MES | reset pulse after Save Ack |
   | `ns=3;i=1012` | Matrix 2 | M516 | String | MES | extra mark content (unused) |
   | `ns=3;i=1013` | Matrix 3 | M516 | String | MES | extra mark content (unused) |
   | `ns=3;i=1014` | Matrix 4 | M516 | String | MES | extra mark content (unused) |

   **Provisional additions removed** — the vendor's list has no receipt-ACK
   node, no VisionDone and no sequence node, so `DataReceivedAck`,
   `VisionDone`, `PayloadSeq` and the `ACK_MODE` switch from the earlier
   draft are gone: the vision verdict is the Vision OK / Vision NG pair
   (both false = pending) and a re-send is made visible by a **clear →
   rewrite pulse** on Serial Number (write `""`, let a sampling interval
   pass, write the payload; a subscription then sees two notifications —
   verified; without the delay the notifier coalesces them).

3. **Explicit node ownership table** — with two clients writing to one
   server, every node has exactly one writer (`writtenBy` in the register
   map). The gateway is a dumb board and does not enforce it. Assumptions to
   confirm with the vendor are listed under "Open questions".

4. **Payload builder is pure and property-tested.** `buildPayload(fields)`
   concatenates part (8–10) + machine (2) + die (2) + cavity (2) + timestamp
   (12) with zero separators and asserts the 26–28 length range. Cavity width
   is **2 digits per the Dec meeting, with a config flag** because the Nov-16
   meeting said ≤1 digit — flagged for vendor confirmation.
5. **Handshake is an explicit state machine** (states below), not scattered
   booleans, so the "marking complete before vision result" ordering and the
   "ack-then-reset" close-out are testable transitions.
6. **Outbox, synchronous, SQLite.** Per the meeting: no message broker; every
   payload is persisted before it is written to the gateway; a resend loop
   covers the ~1–1.5 min feedback timeout.
7. **No ACK-timing switch** — the vendor's node list has no receipt-ACK node,
   so the meeting's option (a) "immediate data-received ACK" is not
   expressible; feedback is after-marking (Marking Comp + Vision OK/NG).
   Option (b) is what the POC implements; adding a receipt node stays a
   vendor question.

## Handshake (meeting steps → vendor nodes)

| # | Vendor node(s) | Direction | Meaning |
|---|----------------|-----------|---------|
| 1 | `Marking Mode` (i=1001) | MES → laser | MES ready, marking allowed |
| 2 | `Ready Read` (i=1002) | laser → MES | integrator healthy, ready to read |
| 3 | `Serial Number` + `Part Name` (i=1003, i=1005) | MES → laser | payload string (26–28 digits) + part name |
| 4 | `Marking Comp` (i=1007) | laser → MES | **before** vision; MES's trigger to save the record |
| 5 | `Vision OK` / `Vision NG` (i=1008, i=1009) | laser → MES | verdict pair — both false = pending |
| 6 | `Save Ack` (i=1010) → `Reg Reset` (i=1011) | MES → laser | data-saved ack, then a reset pulse; cycle restarts |
| + | `Cycle Start` (i=1004) | laser → MES | robot started the cycle (informational; MES never sends it) |
| + | `Ready To Mark` (i=1006) | laser → MES | machine ready precondition |
| + | `Matrix 2/3/4` (i=1012–1014) | MES → laser | extra mark-content strings, unused by the POC |

MES client state machine:

```
IDLE ──(1 Marking Mode=true)──▶ ARMED
ARMED ──(2 Ready Read)──▶ READY
READY ──(3 write Serial Number + Part Name)──▶ SENT
SENT ──(4 Marking Comp)──▶ MARKED        (save record; vision "floating")
MARKED ──(5 Vision OK | Vision NG)──▶ RESULT ──(6 Save Ack + Reg Reset pulse)──▶ IDLE
any state ──(timeout ~90s without 4/5/6 progress)──▶ RESEND
            (clear Serial Number → delay → rewrite payload; retry counter)
gateway unreachable ──▶ OFFLINE (vendor keeps marking from previous task, its own clock);
                         on reconnect MES reconciles via the vendor's local result mirror
```

NG products: the robot moves them autonomously — MES only **records** the
NG verdict. The POC never commands a movement.

## Components

- `packages/shared/` (`@laser/shared`)
  - `register-map.ts` — the vendor's real node list (browse names, numeric
    node ids, PLC addresses, types, ownership table).
  - `payload.ts` — pure `buildPayload` / `parsePayload`, field-width
    validation, timestamp format `yymmddhhmmss` (MES clock; WIB).
  - `handshake.ts` — the cycle state machine (events + transitions).
- `apps/gateway/` (`@laser/gateway` — bun, runs TS directly)
  - `node-opcua` server: the register board (the vendor's 14 nodes, ns=3;i=1001–1014) on
    `opc.tcp://localhost:4840`, HTTP control on `:4002` (`GET /state`,
    `POST /reset`, `POST /down {seconds}` for the link-outage scenario). Thin
    by design — no business logic, no ownership enforcement; everything else
    lives in the clients.
  - Advertises every non-internal IPv4 (or `GATEWAY_HOSTNAMES`) as endpoint
    URLs and auto-regenerates the self-signed certificate when a configured
    hostname/IP is missing from its SAN — a client connecting by IP
    (`opc.tcp://192.168.1.88:4840`) otherwise gets
    NODE-OPCUA-W27/"Cannot find suitable endpoints" (observed live).
  - Session + write diagnostics: `session_activated`/`session_closed` events
    (peer IP:port, session name, application URI) and `write_rejected` events
    for every rejected write attempt (unknown node, wrong type, bad
    attribute), so silent client-side failures are visible on the board.
- `apps/mes-client/` (`@laser/client` — NestJS, mirrors mqtt-poc server)
  - `opcua.service.ts` — local client session to the gateway, subscriptions
    to integrator-written flags, writes for the MES-owned registers, own
    reconnect/backoff.
  - `handshake.service.ts` — the state machine above; single-writer per cycle.
  - `db.service.ts` — SQLite outbox: pending → sent → acked → result; resend
    loop with 90 s timeout and bounded retries.
  - `reconcile.service.ts` — on reconnect, diff MES records against the
    vendor's backup log; surface markings made while the link was down
    (laser-clock timestamps marked as `tsSource: LASER`).
  - Dashboard (`public/`): state badge per cycle, live log, payload preview,
    chaos buttons.
- `docs/vendor-sim/` (was `apps/vendor-sim/`, `@laser/sim` — bun; a **client**, never
  a server; moved out of the turbo dev pipeline 2026-12-28 so live vendor tests
  don't need it — run on demand, and set `RECONCILE=off` on the client)
  - Simulates the vendor integrator: connects to the gateway, subscribes to
    all MES-written nodes; a non-empty `Serial Number` change is a payload
    push (the `""` write is the MES clear pulse), writes the integrator
    nodes (Ready Read, Marking Comp, Vision OK/NG, Cycle Start, Ready To
    Mark). Scenario buttons over Hono:
    happy path, NG result, slow-vision (complete before verdict), swallow
    payload (timeout), drop link (asks the gateway to go down; keeps marking
    from the previous task with **its own clock**, appends to its local
    SQL-mirror), reconnect.
  - Local SQLite "integrator backup log" — every marking stored, mimicking
    the vendor's own SQL store, used for reconciliation on reconnect.

## Scenario matrix (pass/fail checklist)

| # | Test | How | Expect | Verified |
|---|------|-----|--------|----------|
| 1 | Happy path | start all three, auto-feed a shot | full 6-flag cycle through the gateway; record saved after flag 4; vision attached; registers reset | ✅ |
| 2 | NG result | sim button "NG" | boolean NG recorded; no movement command ever issued | ✅ |
| 3 | Ordering | sim "slow vision" (complete, then verdict 3 s later) | record saved on flag 4 with vision pending; verdict updates the saved record | ✅ |
| 4 | Timeout/resend | sim "swallow payload" (no flag 4), short `FEEDBACK_TIMEOUT_MS` | client re-sends after timeout (clear → rewrite pulse on Serial Number); attempts=2; cycle completes once, no duplicate record | ✅ |
| 5 | MES restart mid-cycle | kill client after flag 3, restart | outbox resumes; cycle completes exactly once | ✅ |
| 6 | Gateway restart mid-cycle | kill gateway, restart, clients reconnect | both clients resubscribe; cycle state recovered or cleanly re-driven | ✅ |
| 7 | Disconnect fallback | sim "drop link" (gateway down 4 s) | sim keeps marking previous-task data with its own clock; client shows OFFLINE; on reconnect, markings reconciled with `tsSource: LASER` | ✅ |
| 8 | Payload validation | property tests over random field combos | always 26–28 digits, no separators, widths enforced; reject cavity >2 digits etc. | ✅ |
| 9 | Resend change pulse | resend an identical payload | clear → rewrite on Serial Number produces two notifications; sim accepts the retry and ignores an already-accepted duplicate | ✅ |
| 10 | Vendor node IDs on the wire | browse the gateway | exactly `ns=3;i=1001…1014` with the vendor browse names (padding namespace trick) | ✅ |
| 11 | Cross-check vs 3rd-party server | point a client at Prosys sim (manual) | client connects, subscribes; the vendor's own Prosys test endpoint was `opc.tcp://LENOVONADI:53530/OPCUA/SimulationServer` | manual, pending |

## Findings from the build (2026-12-28)

1. **Vendor node list captured 2026-12-28** (photos in `opcua-poc/media/`):
   14 nodes, `ns=3;i=1001–1014`, mapped to their Prosys test server at
   `opc.tcp://LENOVONADI:53530/OPCUA/SimulationServer` (anonymous, None/None).
   The integrator panel's TEST CONNECT confirms they are an OPC UA **client**.
2. **Namespace padding to hit ns=3.** A fresh node-opcua address space has
   ns=0 (OPC UA) and ns=1 (server URI); registering a filler namespace
   (`urn:laser-poc:pad`) first makes our namespace land on index 3 so every
   node id matches the vendor's `ns=3;i=…` exactly — their config can point
   at our gateway unchanged.
3. **An identical re-send is invisible to OPC UA subscriptions.** Monitored
   items fire on value change only. The vendor's list has no sequence node,
   so the POC pulses the payload node: write `""`, wait one sampling gap
   (`PAYLOAD_CLEAR_MS`, default 150 ms), write the payload again. Verified:
   a clear + rewrite with a delay produces two notifications; without the
   delay the notifier coalesces them. Vendor question: does their integrator
   subscribe or poll, and does a clear→rewrite work for them?
4. **DNS guard must be preloaded.** `node-opcua-hostname` calls
   `prepareFQDN()` at *import* time; on Bun the callback throws on the IPv6
   link-local address (`fe80::…%2`). Each app entry imports a tiny
   `preload-dns.ts` (which installs the guard) before anything that pulls in
   node-opcua.
5. **Resume race fixed.** On reconnect, the snapshot resume and the
   `Ready Read` notification can both fire; `sendPayload` has a re-entry
   guard so a resumed cycle pushes the payload once (attempt counter stays
   truthful).
6. **Drop link = the whole blackboard goes down.** Since the gateway is the
   shared board, a link outage is simulated by taking the gateway's OPC UA
   endpoint down (`POST /down`); both clients reconnect, and the vendor-sim
   starts its offline fallback markings the moment its own session drops.
7. **Vision is a pair (Vision OK / Vision NG)**, not a single boolean: both
   false = pending; exactly one true = verdict. This replaces the provisional
   `VisionDone` flag from the earlier draft.

## Security posture (real deployment, not POC)

- The MES **application** is never exposed; only the thin gateway listens,
  with a fixed, small node set.
- Mikrotik firewall: gateway port reachable **only** from the vendor's fixed
  static IP.
- OPC UA security policy on (Basic256Sha256, certificates/username) for the
  real link; the POC runs anonymous on localhost/LAN for simplicity.
- Tailscale for remote testing (already planned in the meeting).

## Out of scope (deliberate)

- The semantic mapping of the vendor's extra nodes (Cycle Start, Ready To Mark,
  Matrix 2–4) — they exist in the register map and are surfaced, but the POC
  state machine only relies on the six handshake steps.
- Vision-camera details, scanner/DPM reading (already covered by
  `scanner-poc/`), PLC parameter gating (MES-side, exists in the MES repo).
- Multi-lane/multi-machine fan-out — one gateway, one vendor client, one
  laser.

## Open questions for the vendor (blockers to convert into config)

1. **Which node carries the DataMatrix payload?** POC assumes `Serial Number`
   (ns=3;i=1003, vendor test value `CONTOH MATRIX 1`); `Part Name`
   (i=1005, `ALU1`) gets the human-readable part number, `Matrix 2/3/4`
   (i=1012–1014) are unused. Confirm — and what are Matrix 2–4 for?
2. **Cycle Start (i=1004) and Ready To Mark (i=1006)** — who writes them
   and when? The meeting said the robot starts the cycle and MES does not
   send cycle-start; the POC treats both as integrator-written observations.
3. **Ownership of `Reg Reset` (i=1011).** POC: MES pulses it after Save Ack,
   the integrator clears its own flags. Confirm the direction and whether
   Reg Reset also clears Serial Number / Part Name.
4. **Reset semantics / Vision flag clearing** — who clears Vision OK/NG, and
   when (POC clears them on Reg Reset and before a new marking).
5. **Re-send detection** — the node list has no sequence/change token. How
   does the integrator notice a re-sent identical payload? POC does
   clear (`""`) → wait ~150 ms → rewrite on Serial Number; does the vendor
   client subscribe or poll, and would a clear→rewrite be seen?
6. **No receipt-ACK node** — the meeting's option (a) "immediate data-received
   ACK" is not expressible in this node list; POC implements option (b)
   (feedback after marking: Marking Comp + Vision OK/NG). Is receipt feedback
   needed, or is Marking Comp soon enough?
7. **Payload carrier width / composition** — the vendor's String node max
   length (payload is 26–28 digits from the agreed widths vs "≈40–48" said
   in the meeting); cavity digit width (2 in the Dec meeting vs ≤1 in Nov),
   part-number length range (8–10).
8. **Offline-timestamp precision** and whether the integrator's local SQL can
   be read back for reconciliation (the POC assumes a mirrored table is
   exposed over HTTP).
9. **Namespace index** — the vendor's node list uses `ns=3` on their Prosys
   simulation server; the POC gateway pads its namespace table to expose the
   same `ns=3;i=…` ids. If their real setup uses another index, that is a
   config change only.
10. **Security** — the vendor's panel shows Anonymous, None/None. Real link
    still needs a decision (policy/cert/user) plus the network rules (Mikrotik,
    fixed static IP, Tailscale for testing).
11. Whether the vendor's client can also reach the gateway through a proxy if
    the plant later requires MES-side isolation at the network level.

## Run (built)

```bash
bun install
bun run build      # turbo: shared → client
bun run dev        # turbo: gateway (:4002 + OPC UA :4840), client (:4000); sim runs on demand from docs/vendor-sim/
bun test           # payload property tests + state-machine transitions (25 tests)
```
