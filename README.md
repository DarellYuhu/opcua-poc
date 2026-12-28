# OPC UA POC — laser-marking integrator ↔ gateway ↔ MES

Turbo + bun-workspaces monorepo. Proves the risky paths of the STI laser-marking
integration before the real connection test with the vendor.

> **Architecture note (corrected 2026-12-28):** the vendor's integrator is
> **client-only** — they will not host a server. So the OPC UA **server is a
> thin gateway on the MES machine** holding the shared register board; the MES
> application talks to it with a **local client**, and the vendor connects to
> it as a **remote client**. See `docs/plans/2026-12-28-opcua-laser-poc-design.md`
> for the transcript evidence behind this reading.

```
MES machine (one box)
┌──────────────────────────────────────┐        Vendor laptop (at the machine)
│ apps/mes-client (NestJS :4000)       │        ┌────────────────────────────┐
│   └─ local OPC UA client ──┐         │        │ apps/vendor-sim            │
│                            ▼         │        │  = integrator stand-in     │
│ apps/gateway (:4002)   OPC UA SERVER │◀──────▶│  OPC UA CLIENT (only)      │
│   the shared register board :4840    │  LAN/  │  reads ①③⑥ · writes ②④⑤   │
└──────────────────────────────────────┘Tailscale │        ▼                   │
                                               │  laser + robot + vision    │
                                               └────────────────────────────┘
```

Three processes, one contract: `packages/shared` is the single source of truth
for the register map, payload builder and handshake state machine.

## Layout

```
opcua-poc/
├── package.json            # bun workspaces + turbo scripts
├── turbo.json
├── tsconfig.base.json
├── packages/
│   └── shared/             # @laser/shared — payload builder, register map, handshake contract, DNS guard
└── apps/
    ├── gateway/            # @laser/gateway — node-opcua server, the thin register board (:4840, HTTP :4002)
    ├── vendor-sim/         # @laser/sim     — integrator stand-in, OPC UA CLIENT + scenario HTTP API (:4001) — *moved to `docs/vendor-sim/` (not started by `bun run dev`; run it on demand)*
    └── mes-client/         # @laser/client  — NestJS + local OPC UA client, dashboard (:4000)
```

## The contract (the vendor's real node list — see `packages/shared/src/register-map.ts`)

14 nodes, `ns=3;i=1001…1014` on the gateway (source: the integrator's own
"OPC SERVER" panel + node value monitor, photos in `media/`, 2026-12-28).
`writtenBy` is the ownership table — the gateway itself is a dumb board and
does not enforce it.

| NodeId | BrowseName | PLC | Type | Writer | Meaning |
|---|---|---|---|---|---|
| `ns=3;i=1001` | `Marking Mode` | M624 | Boolean | MES | ① MES ready, marking allowed |
| `ns=3;i=1002` | `Ready Read` | M535 | Boolean | laser | ② integrator healthy, ready to read |
| `ns=3;i=1003` | `Serial Number` | M516 | String | MES | ③ payload string (26–28 digits, assumed carrier) |
| `ns=3;i=1004` | `Cycle Start` | M625 | Boolean | laser | robot started the cycle (informational) |
| `ns=3;i=1005` | `Part Name` | M500-503 | String | MES | human-readable part name/number |
| `ns=3;i=1006` | `Ready To Mark` | M533 | Boolean | laser | machine ready precondition |
| `ns=3;i=1007` | `Marking Comp` | M536 | Boolean | laser | ④ marking done — before vision; MES saves the record |
| `ns=3;i=1008` | `Vision OK` | M580 | Boolean | laser | ⑤ verdict OK |
| `ns=3;i=1009` | `Vision NG` | M581 | Boolean | laser | ⑤ verdict NG (both false = pending) |
| `ns=3;i=1010` | `Save Ack` | M626 | Boolean | MES | ⑥ MES saved the record |
| `ns=3;i=1011` | `Reg Reset` | M534 | Boolean | MES | reset pulse after Save Ack |
| `ns=3;i=1012` | `Matrix 2` | M516 | String | MES | extra mark content (unused by the POC) |
| `ns=3;i=1013` | `Matrix 3` | M516 | String | MES | extra mark content (unused by the POC) |
| `ns=3;i=1014` | `Matrix 4` | M516 | String | MES | extra mark content (unused by the POC) |

The gateway pads its namespace table with a filler (`urn:laser-poc:pad`) so
its namespace lands on index **3** — the vendor's node IDs, as configured in
their integrator panel, address our gateway unchanged.

> Removed from the earlier draft: `DataReceivedAck`, `VisionDone`, `PayloadSeq`,
> `ACK_MODE`. The vendor's node list has no receipt-ack, no vision-done and no
> sequence node; the vision verdict is the **Vision OK / Vision NG pair**, and a
> re-sent identical payload is made visible by a clear→rewrite pulse on
> `Serial Number` (`""` → wait `PAYLOAD_CLEAR_MS` → payload).

**Payload composition** (`packages/shared/src/payload.ts`):

```
part number (8–10) + machine code (2) + die number (2) + cavity (2) + timestamp (12: yymmddhhmmss, WIB, MES clock)
```

> ⚠️ The meeting notes say "≈40–48 digits", but the agreed field widths add up
> to **26–28 digits** (8–10 + 2 + 2 + 2 + 12). The POC implements the agreed
> composition and surfaces the discrepancy; confirm with the vendor.

## Run

```bash
bun install
bun run build            # turbo: shared → client
bun run dev              # turbo: gateway (:4002 + OPC UA :4840) + client (:4000)
bun run dev --filter @laser/sim   # or run the sim on demand from docs/vendor-sim/

# for the timeout/resend scenario, shorten the 90 s feedback timeout:
FEEDBACK_TIMEOUT_MS=5000 bun run dev
```

Dashboard: http://localhost:4000 — shot form, simulator scenario buttons,
active cycle, records, outbox, integrator backup log, event log.

Useful env vars:
- client: `PORT=4000`, `OPCUA_ENDPOINT=opc.tcp://localhost:4840`, `SIM_URL=http://localhost:4001`,
  `FEEDBACK_TIMEOUT_MS=90000`, `MAX_RESENDS=10`, `DB_PATH=mes-client.sqlite`,
  `PAYLOAD_CLEAR_MS=150` (clear→rewrite pulse gap), `RECONCILE=off` (silence the
  sim backup-log reconcile when the sim is not running, e.g. live vendor tests)
- sim: `SIM_PORT=4001`, `OPCUA_ENDPOINT=opc.tcp://localhost:4840`, `GATEWAY_URL=http://localhost:4002`,
  `MARK_MS=800`, `VISION_MS=400`, `OFFLINE_MARK_MS=1000`, `READY_READ_MS=120`, `DB_PATH=vendor-sim.sqlite`
- gateway: `GATEWAY_PORT=4002`, `OPCUA_PORT=4840`,
  `GATEWAY_HOSTNAMES=192.168.1.88,myhost.local` (comma list of hostnames/IPs to
  advertise; default = this machine's non-internal IPv4s)

Tests (payload + handshake state machine):

```bash
bun test
```

## Pass/fail checklist (scenario matrix)

All verified against the three-process stack on 2026-12-28.

| # | Test | How | Expect | Status |
|---|------|-----|--------|--------|
| 1 | Happy path | "Send shot" | full 6-flag cycle through the gateway: record saved after marking-complete, vision attached, registers reset, cycle done | ✅ |
| 2 | NG result | sim "vision NG" then "Send shot" | `vision_ok=0` recorded; client never sends a movement command | ✅ |
| 3 | Ordering | sim "slow vision 3s" then shot | record saved on marking-complete with vision pending; verdict updates the saved record | ✅ |
| 4 | Timeout/resend | sim "swallow next payload", shot, short `FEEDBACK_TIMEOUT_MS` | client re-sends after timeout (clear → rewrite pulse on Serial Number); attempts=2; cycle completes once | ✅ |
| 5 | MES restart mid-cycle | kill client after payload sent, restart | outbox resumes on connect; cycle completes exactly once | ✅ |
| 6 | Gateway restart mid-cycle | kill gateway, restart | both clients reconnect; cycle recovered or cleanly re-driven | ✅ |
| 7 | Disconnect fallback | send one shot, then sim "drop link 4s" (gateway OPC UA down) | sim keeps marking the previous payload with its own clock (`tsSource=LASER`); client shows OFFLINE; on reconnect markings are reconciled with `ts_source=LASER` | ✅ |
| 8 | Payload validation | `bun test` + dashboard preview | always 26–28 digits, no separators, widths enforced | ✅ |
| 9 | Resend change pulse | swallow + resend | clear → rewrite on Serial Number gives two notifications; sim accepts the retry, ignores an accepted duplicate | ✅ |
| 10 | Vendor node IDs on the wire | browse the gateway | exactly `ns=3;i=1001…1014` with the vendor's browse names | ✅ |
| 11 | Prosys cross-check | point a client at the vendor's Prosys test server `opc.tcp://LENOVONADI:53530/OPCUA/SimulationServer` (manual) | connects/subscribes; node ids match the vendor list | pending (manual) |

## Findings worth taking to the vendor

- **Vendor node list captured (2026-12-28).** 14 nodes `ns=3;i=1001–1014`
  (photos in `media/`) — the integrator panel's TEST CONNECT + node list
  confirm they are an OPC UA **client**; their Prosys test server is
  `opc.tcp://LENOVONADI:53530/OPCUA/SimulationServer`, anonymous, None/None.
- **Identical re-send is invisible over OPC UA subscriptions.** The vendor
  list has no sequence node, so the POC pulses the payload node: write `""`,
  wait one sampling gap (`PAYLOAD_CLEAR_MS`, default 150 ms), write the
  payload. Verified: with the delay the subscriber sees two notifications;
  without it they coalesce. Ask the vendor whether their integrator
  subscribes or polls, and whether a clear→rewrite would be seen.
- **Vision is a pair (Vision OK / Vision NG).** Both false = pending; one
  true = verdict. This replaces the provisional `VisionDone` flag.
- **No receipt-ACK node** in the vendor list — the meeting's option (a)
  "immediate data-received ACK" is not expressible; feedback comes after
  marking (Marking Comp + Vision OK/NG).
- **Offline behavior is driven by the client's own connection loss**: when the
  vendor client loses the gateway, it marks the previous payload with its own
  clock (only the timestamp changes) — matching the meeting.
- **Confirmation needed** that `Serial Number` is the payload carrier and
  `Part Name` the part number; what `Matrix 2/3/4`, `Cycle Start` and
  `Ready To Mark` are for; and who clears what (POC: MES pulses `Reg Reset`).

## Deliberate POC shortcuts (fix for real deployment)

- **Register-map assumptions.** The vendor's node list is real, but the
  semantic mapping is ours until the vendor confirms it (Serial Number =
  payload, Part Name = part number, Reg Reset = MES pulse, ownership table).
  All of it is config in `packages/shared/src/register-map.ts`.
- **Anonymous, unencrypted OPC UA** on localhost — exactly what the vendor's
  panel shows today (Anonymous, None/None). Real link: security policy once
  the vendor endpoint is known, plus the plant network rules (the gateway
  port reachable only from the vendor's fixed static IP, Mikrotik firewall,
  Tailscale for remote tests).
- **Gateway endpoint/hostname advertisement.** The server now advertises every
  non-internal IPv4 (or `GATEWAY_HOSTNAMES`) as endpoint URLs, and regenerates
  its self-signed certificate when a hostname/IP is missing from the SAN —
  otherwise clients connecting by IP (e.g. `opc.tcp://192.168.1.88:4840`) hit
  `NODE-OPCUA-W27` / "Cannot find suitable endpoints" and strict clients may
  reject the connection (seen live with the vendor, 2026-12-28).
- **Gateway session + write diagnostics.** The gateway records
  `session_activated` / `session_closed` (peer IP:port, session name,
  application URI) and every **rejected** write attempt (`write_rejected`:
  node, attribute, status — e.g. `BadNodeIdUnknown`, `BadTypeMismatch`),
  visible via `GET :4002/state` / `/events`. Rejected attempts never reach the
  register setter, so they were previously invisible — this is what answers
  "the vendor wrote something but nothing arrived".
- **Reconciliation reads the sim's HTTP API** (`GET /backup-log`), not a real
  vendor endpoint. In the field the integrator's local SQL is not exposed to
  MES; this POC assumes some read-back channel exists (to be negotiated).
  The sim moved to `docs/vendor-sim/` and is no longer started by `bun run dev`;
  run `RECONCILE=off` on the client when the sim is absent.
- **Shots are simulated via `POST /api/shots`** — no PLC parameter gate here;
  that logic lives in the MES repo (`shei-tai-industrial-mes`).
- **SQLite everywhere** — real: PostgreSQL/TimescaleDB.
- **DNS guard preload** (`apps/*/src/preload-dns.ts` → `installDnsGuard` from
  `@laser/shared`): node-opcua-hostname resolves the FQDN at import time and
  Bun throws on the IPv6 link-local address (`fe80::…%2`). The preload module
  must stay the first import of each entry point.

## Open questions for the vendor

1. **Which node carries the DataMatrix payload?** POC assumes `Serial Number`
   (i=1003, vendor test `CONTOH MATRIX 1`); `Part Name` (i=1005, `ALU1`) gets
   the part number; `Matrix 2/3/4` (i=1012–1014) unused — what are they for?
2. **Cycle Start (i=1004) and Ready To Mark (i=1006)** — who writes them and
   when? POC treats both as integrator-written observations.
3. **Reg Reset (i=1011)** — POC: MES pulses it after Save Ack, the integrator
   clears its own flags. Confirm direction and what else gets cleared.
4. **Vision flag clearing** — who clears Vision OK/NG and when?
5. **Re-send detection** — no sequence node in the list; does their integrator
   subscribe or poll, and would a clear→rewrite (`""` → delay → payload) be
   noticed?
6. **No receipt-ACK node** — the meeting's option (a) is not expressible;
   POC implements after-marking feedback (option b). Is receipt feedback
   needed?
7. **Payload length** — 40–48 digits claimed in the meeting vs 26–28 from the
   agreed field widths; cavity digit width (2 vs ≤1); part-number length
   (8–10); max String length of the `Serial Number` node.
8. **Offline-timestamp precision** and whether the integrator's local SQL can
   be read back for reconciliation after an offline period.
9. **Namespace index** — vendor uses `ns=3` on their Prosys sim; the gateway
   pads to expose the same ids. If their real server uses another index,
   it is a config change only.
10. **Security** — Anonymous, None/None is what their panel shows now; real
    link still needs a policy decision.
