# PortalTab (2-Window Edition) — Script Wars 2026 · Task 03

Flick a ball through the shared edge of two side-by-side browser windows: it leaves one window, enters the other at the same screen height, and keeps its velocity. **Live demo:** https://rantax-shavesh.github.io/scriptwars-03-portal-tab/ · Built with pure HTML, CSS and JavaScript — no libraries, no frameworks, no build step.

![Two windows connected with glowing portal edges](screenshots/two-windows.png)

## What it does

- Two windows on the same URL auto-discover each other over a single `BroadcastChannel('portaltab-sync-v1')`; the HUD pill shows *waiting*, *connected + which side*, or *lost*, next to a `WIN-XXXX` window badge.
- A dt-based `requestAnimationFrame` loop moves the ball with velocity and air drag; top/bottom and non-portal side walls bounce it with `WALL_RESTITUTION` (0.94), drawn on `<canvas>` with a fading trail.
- Click-and-flick: drag anywhere on the canvas and release. The drag vector sets direction, `DRAG_GAIN` (4.2) sets speed, clamped to 260–1700 px/s.
- Each window maps its viewport into shared desktop coordinates using `screenX/screenY`, `outerWidth/outerHeight` and `innerWidth/innerHeight`, so the ball keeps its screen-space Y across windows with different chrome offsets or vertical placement.
- Side-by-side windows open horizontal portals Left↔Right; the ball is handed off when its centre crosses, preserving velocity and vertical alignment (screen-space Y).
- Chains across 3+ windows: portals are computed per side, so a middle window shows LEFT + RIGHT and the ball crosses each window in turn (A→B→C and C→B→A verified).
- Active portal edges glow: a canvas gradient band plus a DOM edge element with an animated CSS pulse and a `PORTAL →` / `← PORTAL` label.
- Heartbeat every 200 ms; a closed/crashed peer is pruned after `PEER_TIMEOUT_MS` (1500 ms) and the edge reverts to a solid wall (≤ 2 s), while a `BYE` message removes it instantly.
- **Spawn ball** and **Reset** buttons, plus **Open 2nd window** (falls back to a notice if the popup is blocked).
- Zero console errors, bounded state (trail ≤ 12, seen handoffs ≤ 50), and an idempotent `teardown()` on `pagehide`/`beforeunload`.

## How it works

`app.js` keeps one `state` object: a `peers` Map of latest geometry (with `lastSeen` from `performance.now()`), `portals = { left, right }`, the single owned `ball`, the pending `handoff`, a bounded `seenHandoffs` Set, the trail and the current aim gesture.

- **Identity & geometry:** `myId = crypto.randomUUID()`, badge `WIN-` + first 4 chars. `getGeometry()` reads the window APIs *live* on every call (never cached): `x = screenX + (outerWidth − innerWidth) / 2`, `y = screenY + (outerHeight − innerHeight)`, `width/height = innerWidth/innerHeight`.
- **Discovery:** `HELLO` on boot/focus/visibility, `HEARTBEAT` every 200 ms (and on debounced resize), `BYE` on teardown. `upsertPeer()` stores geometry and calls `computePortals()`, which pairs edges whose horizontal gap is within `EDGE_TOLERANCE_PX` (24) and whose vertical ranges overlap, picking the nearest peer per side. `prunePeers()` runs every 250 ms and drops peers silent for more than `PEER_TIMEOUT_MS`.
- **Simulation:** `frame(now)` computes `dt = min((now − last)/1000, 0.033)`, calls `stepBall(dt)` (integrate, drag `0.985^(dt·60)`, walls), then `draw(now)` (dot grid, portal bands, trail, ball, aim arrow). Pointer handlers `onPointerDown/Move/Up` convert the drag into `vx/vy`.
- **Handoff:** `tryHandoff(side)` freezes the ball (`inFlight = true`) and posts one `HANDOFF` message; the receiver's `onHandoff()` dedupes, adopts the ball and ACKs; `onAck()` clears the sender's ball. `startRetryLoop()` re-sends the *same* message every 150 ms, and `reclaimHandoff()` bounces the ball home after 700 ms without an ACK.
- A debug hook (`window.PortalTab.getState()`) exposes a read-only snapshot used by the E2E suite.

## Answers to the brief's questions

### Q1 — What exact values are you sending over BroadcastChannel when the ball crosses over? If Window B is placed slightly lower than Window A on my screen, show me where you adjust the ball's y position so it lines up.

`tryHandoff(side)` sends one object over the channel:

```js
{ type: 'HANDOFF', seq, from: myId, to: peerId,
  ball: { id, x, y, vx, vy, r } }
```

`seq` is `++state.handoffSeq`; `vx`, `vy` and `r` are copied from the owned ball unchanged, so speed and angle survive the trip. `x` and `y` are **receiver-local**, not sender-local:

```js
const rx = (myGeo.x + b.x) - peer.x;
const ry = (myGeo.y + b.y) - peer.y;
```

where `myGeo = getGeometry()` gives `x = screenX + (outerWidth − innerWidth)/2` and `y = screenY + (outerHeight − innerHeight)`, and `peer` is the peer's latest geometry from its heartbeat. So the values encode the ball's centre in desktop screen space, translated into B's content space. If B sits 80 px lower (`peer.y = myGeo.y + 80`), `ry` becomes `b.y − 80`: B draws the ball 80 px higher in its own viewport, which is exactly the same place on the desktop. In the test setup A is at `(8, 47)` and B at `(624, 127)`; a ball at `y = 350` in A becomes `y = 270` in B. `onHandoff()` finally clamps `x` and `y` to `[r, innerWidth − r]` / `[r, innerHeight − r]` so a handoff at an edge always lands fully visible.

### Q2 — Walk me through the exact frame where the ball hits the portal edge. How do you stop the first window from sending multiple handoff messages and spawning duplicate balls?

In `frame(now)` → `stepBall(dt)`: the ball integrates, and for the right edge the check is `if (state.portals.right && b.x > window.innerWidth)`. While a portal is active the wall is skipped entirely, so the ball glides out instead of bouncing early; the centre crossing triggers `tryHandoff('right')` (mirrored for `'left'` when `b.x < 0`).

`tryHandoff()` is the lock: it returns immediately unless `state.handoff.state === 'idle'`, and **before** posting anything it sets `b.inFlight = true`. `stepBall()` ignores in-flight balls (`if (!b || b.inFlight) return;`), and `draw()` skips them too, so no later frame can re-run physics or re-trigger the crossing. The message and `seq` are stored in `state.handoff`; the retry loop re-sends that *same* object (same `seq`) every 150 ms, up to 6 tries.

The receiver's `onHandoff(msg)` dedupes on `` `${msg.ball.id}:${msg.seq}` `` in `state.seenHandoffs` (kept to the last 50 keys). A duplicate is only re-ACKed, never respawned; a first delivery replaces `state.ball` outright (single-owner model → at most one ball), then ACKs. The sender's `onAck()` requires `msg.to === myId` and a matching pending `seq`, then sets `state.ball = null` and returns `handoff` to idle. If no ACK arrives within 700 ms, `reclaimHandoff()` un-freezes the ball inside the edge and flips `vx` so it bounces back instead of vanishing. Scenarios S4-S6 of the local Playwright suite (not shipped in this repo) prove the round trip; S5 injects the same `HANDOFF` twice and asserts two ACKs but exactly one ball. A three-window chain is verified too: with A, B and C side by side the ball travels A→B→C and back C→B→A, keeping its screen-space Y (350.0 px in the probe) through both hops.

## Acceptance checklist

- [x] Two windows auto-discover via BroadcastChannel; HUD shows peer status (waiting / connected + side / lost) and window id.
- [x] Smooth dt-based rAF ball with velocity; bounces off non-portal walls with restitution; rendered on canvas.
- [x] Click-and-flick (drag) launches the ball with custom direction and speed.
- [x] Local viewport coords mapped to shared desktop coords accounting for window chrome offsets (`outerHeight − innerHeight`, `(outerWidth − innerWidth)/2`).
- [x] Side-by-side windows: ball transfers horizontally Left↔Right preserving velocity and vertical alignment (screen-space Y).
- [x] Active portal edge highlighted (glow + animated pulse + label).
- [x] Heartbeat: closing one window reverts the portal edge to a solid wall within ≤ 2 s (`PEER_TIMEOUT_MS = 1500`), plus instant `BYE` cleanup.
- [x] "Reset / Spawn Ball" button.
- [x] `OPT` 3+ connected windows - each window pairs its nearest peer per side, so a middle window exposes LEFT + RIGHT portals; verified A→B→C and C→B→A with screen-space Y and velocity preserved across every hop (vertical top/bottom handoff is not implemented).
- [x] Zero console errors; clean teardown on `beforeunload`/`pagehide`.
- [x] README: setup instructions (two side-by-side windows), screenshots, both answers.

## Screenshots

| | |
|---|---|
| ![Single window waiting for a peer](screenshots/waiting.png) | ![After the peer window closed](screenshots/peer-lost.png) |
| ![Three windows chained: the middle window shows both portals, the ball reached the right window](screenshots/three-windows.png) | |

The composite at the top is Window A (left, ball mid-flight toward the portal) and Window B (right, 80 px lower) both showing `Peer connected` and glowing edges. The three-window composite is the same ball after a two-hop handoff A→B→C: the middle window exposes LEFT + RIGHT portals and the right window owns the ball.

## Run locally

```powershell
cd scriptwars-03-portal-tab
python -m http.server 8000
```

Open http://localhost:8000 in **two side-by-side browser windows** (serve over HTTP, not `file://`, so both windows share one BroadcastChannel origin). Drag on the canvas to flick the ball toward the shared edge. `Open 2nd window` tries to place a second window beside the current one; if the popup is blocked, open the URL manually. A third window can be opened the same way: with three side by side the ball chains through the middle one, which shows both LEFT and RIGHT portals.

## Deploy notes

Static files only: `index.html`, `styles.css`, `app.js`, `.nojekyll` (plus `README.md` and `screenshots/`). Publish the repo root on GitHub Pages (`main` branch, `/` path) and the live URL above serves it directly.

## More Script Wars 2026 entries

- [CadenceLock (Lite)](https://rantax-shavesh.github.io/scriptwars-01-cadence-lock/) - keystroke rhythm authenticator
- [PixelReplay](https://rantax-shavesh.github.io/scriptwars-02-pixel-replay/) - 16×16 pixel studio with time-lapse replay
- [LogStream 50K (Lite)](https://rantax-shavesh.github.io/scriptwars-04-logstream-50k/) - zero-jank virtualized log terminal
- [GateCraft (Lite)](https://rantax-shavesh.github.io/scriptwars-05-gatecraft/) - tick-based logic simulator
