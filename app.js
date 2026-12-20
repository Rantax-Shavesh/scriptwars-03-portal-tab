'use strict';

/* PortalTab (2-Window Edition) — cross-window physics handoff.
   Peer discovery and ball transfer ride a single BroadcastChannel.
   Each window maps its viewport into shared desktop coordinates so the
   ball keeps its screen-space Y and velocity when it crosses the edge. */

const CHANNEL_NAME = 'portaltab-sync-v1';
const HEARTBEAT_INTERVAL_MS = 200;
const PEER_TIMEOUT_MS = 1500;
const EDGE_TOLERANCE_PX = 24;
const BALL_RADIUS = 18;
const WALL_RESTITUTION = 0.94;
const MAX_FLICK_SPEED = 1700;
const MIN_FLICK_SPEED = 260;
const DRAG_GAIN = 4.2;

const MAX_DT = 0.033;
const AIR_DRAG_PER_FRAME = 0.985;
const MAX_TRAIL = 12;
const MAX_SEEN_HANDOFFS = 50;
const HANDOFF_RETRY_MS = 150;
const HANDOFF_RECLAIM_MS = 700;
const MAX_HANDOFF_RETRIES = 6;
const PRUNE_INTERVAL_MS = 250;
const RESIZE_DEBOUNCE_MS = 50;
const MIN_FLICK_DRAG_PX = 12;

const canvas = document.getElementById('stage');
const ctx = canvas.getContext('2d');
const badgeEl = document.getElementById('badge');
const statusPill = document.getElementById('status-pill');
const statusText = document.getElementById('status-text');
const noticeEl = document.getElementById('notice');
const edgeEls = {
  left: document.querySelector('.portal-edge.left'),
  right: document.querySelector('.portal-edge.right'),
};

const myId = crypto.randomUUID();
const badgeId = `WIN-${myId.slice(0, 4).toUpperCase()}`;
const channel = new BroadcastChannel(CHANNEL_NAME);

const state = {
  peers: new Map(),
  portals: { left: null, right: null },
  ball: null,
  handoff: { state: 'idle' },
  handoffSeq: 0,
  seenHandoffs: new Set(),
  trail: [],
  aim: null,
  hadPeer: false,
  lastFrame: performance.now(),
};

let myGeo = getGeometry();
let rafId = 0;
let heartbeatTimer = 0;
let pruneTimer = 0;
let retryTimer = 0;
let resizeTimer = 0;
let noticeTimer = 0;
let tornDown = false;

/* ---------- small helpers ---------- */

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function randomSpread(range) {
  return (Math.random() * 2 - 1) * range;
}

/* ---------- geometry ---------- */

// Keep every read live: tests override screenX/screenY/outerWidth/outerHeight.
function getGeometry() {
  const frameX = (window.outerWidth - window.innerWidth) / 2;
  const chromeY = window.outerHeight - window.innerHeight;
  return {
    id: myId,
    x: window.screenX + frameX,
    y: window.screenY + chromeY,
    width: window.innerWidth,
    height: window.innerHeight,
    ts: Date.now(),
  };
}

function refreshGeometry() {
  myGeo = getGeometry();
}

/* ---------- peer table & portals ---------- */

function computePortals() {
  const portals = { left: null, right: null };
  const nearest = { left: Infinity, right: Infinity };

  for (const peer of state.peers.values()) {
    const overlap = Math.min(myGeo.y + myGeo.height, peer.y + peer.height) - Math.max(myGeo.y, peer.y);
    if (overlap <= 0) continue;

    const rightGap = Math.abs((myGeo.x + myGeo.width) - peer.x);
    if (rightGap <= EDGE_TOLERANCE_PX && rightGap < nearest.right) {
      portals.right = peer.id;
      nearest.right = rightGap;
    }

    const leftGap = Math.abs((peer.x + peer.width) - myGeo.x);
    if (leftGap <= EDGE_TOLERANCE_PX && leftGap < nearest.left) {
      portals.left = peer.id;
      nearest.left = leftGap;
    }
  }

  const changed = portals.left !== state.portals.left || portals.right !== state.portals.right;
  state.portals = portals;
  if (changed) updateHud();
}

function upsertPeer(geometry) {
  if (!geometry || geometry.id === myId) return;
  state.peers.set(geometry.id, { ...geometry, lastSeen: performance.now() });
  state.hadPeer = true;
  computePortals();
  updateHud();
}

function dropPeer(peerId) {
  if (!state.peers.delete(peerId)) return;
  computePortals();
  updateHud();
}

function prunePeers() {
  const now = performance.now();
  let changed = false;
  for (const [peerId, peer] of state.peers) {
    if (now - peer.lastSeen > PEER_TIMEOUT_MS) {
      state.peers.delete(peerId);
      changed = true;
    }
  }
  if (changed) {
    computePortals();
    updateHud();
  }
  // A pending handoff whose receiver vanished must bounce back home.
  if (state.handoff.state === 'pending' && !state.peers.has(state.handoff.to)) reclaimHandoff();
}

/* ---------- messaging ---------- */

function sendHello() {
  refreshGeometry();
  channel.postMessage({ type: 'HELLO', id: myId, geometry: myGeo });
}

function sendHeartbeat() {
  if (tornDown) return;
  refreshGeometry();
  computePortals();
  channel.postMessage({ type: 'HEARTBEAT', id: myId, geometry: myGeo });
}

function onMessage(event) {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.id === myId || msg.from === myId) return;

  if (msg.type === 'HELLO' || msg.type === 'HEARTBEAT') {
    if (msg.geometry) upsertPeer(msg.geometry);
    return;
  }
  if (msg.type === 'BYE') {
    if (msg.id) dropPeer(msg.id);
    return;
  }
  if (msg.type === 'HANDOFF') {
    onHandoff(msg);
    return;
  }
  if (msg.type === 'HANDOFF_ACK') onAck(msg);
}

/* ---------- handoff protocol ---------- */

function tryHandoff(side) {
  if (state.handoff.state !== 'idle') return true;

  const peerId = state.portals[side];
  const peer = peerId ? state.peers.get(peerId) : null;
  const b = state.ball;
  if (!peer || !b || b.inFlight) return false;

  const seq = ++state.handoffSeq;
  // Ball center in desktop space, converted into receiver-local coordinates.
  const rx = (myGeo.x + b.x) - peer.x;
  const ry = (myGeo.y + b.y) - peer.y;

  b.inFlight = true; // frozen + hidden before the message leaves: no frame can re-trigger
  state.handoff = {
    state: 'pending',
    seq,
    ballId: b.id,
    to: peerId,
    side,
    sentAt: performance.now(),
    retries: 0,
    message: {
      type: 'HANDOFF',
      seq,
      from: myId,
      to: peerId,
      ball: { id: b.id, x: rx, y: ry, vx: b.vx, vy: b.vy, r: b.r },
    },
  };
  channel.postMessage(state.handoff.message);
  startRetryLoop();
  updateHud();
  return true;
}

function onHandoff(msg) {
  if (!msg.ball || msg.to !== myId) return;

  const seenKey = `${msg.ball.id}:${msg.seq}`;
  if (state.seenHandoffs.has(seenKey)) {
    // Duplicate delivery: acknowledge again, never respawn.
    channel.postMessage({ type: 'HANDOFF_ACK', seq: msg.seq, ballId: msg.ball.id, from: myId, to: msg.from });
    return;
  }
  state.seenHandoffs.add(seenKey);
  while (state.seenHandoffs.size > MAX_SEEN_HANDOFFS) {
    const oldest = state.seenHandoffs.values().next().value;
    state.seenHandoffs.delete(oldest);
  }

  const b = msg.ball;
  const r = Number.isFinite(b.r) ? b.r : BALL_RADIUS;
  state.ball = {
    id: b.id,
    x: clamp(b.x, r, window.innerWidth - r),
    y: clamp(b.y, r, window.innerHeight - r),
    vx: b.vx,
    vy: b.vy,
    r,
    inFlight: false,
  };
  state.trail.length = 0;
  state.handoff = { state: 'idle' };
  stopRetryLoop();
  channel.postMessage({ type: 'HANDOFF_ACK', seq: msg.seq, ballId: b.id, from: myId, to: msg.from });
  updateHud();
}

function onAck(msg) {
  const h = state.handoff;
  if (msg.to !== myId || h.state !== 'pending' || msg.seq !== h.seq) return;
  state.ball = null;
  state.trail.length = 0;
  state.handoff = { state: 'idle' };
  stopRetryLoop();
  updateHud();
}

function startRetryLoop() {
  stopRetryLoop();
  retryTimer = setInterval(() => {
    const h = state.handoff;
    if (h.state !== 'pending') {
      stopRetryLoop();
      return;
    }
    if (!state.peers.has(h.to) || performance.now() - h.sentAt > HANDOFF_RECLAIM_MS) {
      reclaimHandoff();
      return;
    }
    if (h.retries >= MAX_HANDOFF_RETRIES) {
      reclaimHandoff();
      return;
    }
    h.retries += 1;
    channel.postMessage(h.message);
  }, HANDOFF_RETRY_MS);
}

function stopRetryLoop() {
  if (retryTimer) {
    clearInterval(retryTimer);
    retryTimer = 0;
  }
}

// Receiver never answered: bounce the ball back instead of losing it.
function reclaimHandoff() {
  const h = state.handoff;
  const b = state.ball;
  if (h.state === 'pending' && b && b.inFlight) {
    b.inFlight = false;
    b.x = h.side === 'right' ? window.innerWidth - b.r - 1 : b.r + 1;
    b.vx = -b.vx;
  }
  state.handoff = { state: 'idle' };
  stopRetryLoop();
  updateHud();
}

/* ---------- physics ---------- */

function stepBall(dt) {
  const b = state.ball;
  if (!b || b.inFlight) return;

  b.x += b.vx * dt;
  b.y += b.vy * dt;

  const drag = Math.pow(AIR_DRAG_PER_FRAME, dt * 60);
  b.vx *= drag;
  b.vy *= drag;

  const width = window.innerWidth;
  const height = window.innerHeight;

  // Top and bottom are always solid.
  if (b.y - b.r < 0) {
    b.y = b.r;
    b.vy = Math.abs(b.vy) * WALL_RESTITUTION;
  }
  if (b.y + b.r > height) {
    b.y = height - b.r;
    b.vy = -Math.abs(b.vy) * WALL_RESTITUTION;
  }

  // Right edge: an active portal lets the ball glide out (center crossing);
  // otherwise it is a solid, restitution wall.
  let blockedRight = Boolean(state.portals.right);
  if (blockedRight && b.x > width) {
    if (tryHandoff('right')) return;
    blockedRight = false;
  }
  if (!blockedRight && b.x + b.r > width) {
    b.x = width - b.r;
    b.vx = -Math.abs(b.vx) * WALL_RESTITUTION;
  }

  // Left edge, mirrored.
  let blockedLeft = Boolean(state.portals.left);
  if (blockedLeft && b.x < 0) {
    if (tryHandoff('left')) return;
    blockedLeft = false;
  }
  if (!blockedLeft && b.x - b.r < 0) {
    b.x = b.r;
    b.vx = Math.abs(b.vx) * WALL_RESTITUTION;
  }
}

/* ---------- rendering ---------- */

function draw(now) {
  const width = window.innerWidth;
  const height = window.innerHeight;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#07090C';
  ctx.fillRect(0, 0, width, height);
  drawGrid(width, height);
  drawPortalBands(width, height, now);
  drawTrail();
  drawBall();
  drawAim();
}

function drawGrid(width, height) {
  ctx.fillStyle = 'rgba(55, 230, 255, 0.07)';
  for (let x = 24; x < width; x += 48) {
    for (let y = 24; y < height; y += 48) {
      ctx.fillRect(x, y, 1.5, 1.5);
    }
  }
}

function drawPortalBands(width, height, now) {
  const pulse = 0.75 + 0.25 * Math.sin(now / 260);

  if (state.portals.right) {
    const grad = ctx.createLinearGradient(width - 90, 0, width, 0);
    grad.addColorStop(0, 'rgba(55, 230, 255, 0)');
    grad.addColorStop(0.55, `rgba(55, 230, 255, ${0.1 * pulse})`);
    grad.addColorStop(1, `rgba(184, 242, 41, ${0.34 * pulse})`);
    ctx.fillStyle = grad;
    ctx.fillRect(width - 90, 0, 90, height);
  }
  if (state.portals.left) {
    const grad = ctx.createLinearGradient(90, 0, 0, 0);
    grad.addColorStop(0, 'rgba(55, 230, 255, 0)');
    grad.addColorStop(0.55, `rgba(55, 230, 255, ${0.1 * pulse})`);
    grad.addColorStop(1, `rgba(184, 242, 41, ${0.34 * pulse})`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 90, height);
  }
}

function drawTrail() {
  const trail = state.trail;
  for (let i = 0; i < trail.length; i++) {
    const p = trail[i];
    const t = (i + 1) / trail.length;
    ctx.beginPath();
    ctx.fillStyle = `rgba(255, 77, 36, ${0.16 * t})`;
    ctx.arc(p.x, p.y, BALL_RADIUS * (0.35 + 0.6 * t), 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawBall() {
  const b = state.ball;
  if (!b || b.inFlight) return;

  ctx.save();
  ctx.shadowColor = 'rgba(255, 77, 36, 0.9)';
  ctx.shadowBlur = 26;
  ctx.fillStyle = '#FF4D24';
  ctx.beginPath();
  ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(243, 239, 230, 0.85)';
  ctx.beginPath();
  ctx.arc(b.x, b.y, b.r - 1, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
  ctx.beginPath();
  ctx.arc(b.x - b.r * 0.32, b.y - b.r * 0.36, b.r * 0.22, 0, Math.PI * 2);
  ctx.fill();
}

function drawAim() {
  const aim = state.aim;
  if (!aim) return;
  const dx = aim.x1 - aim.x0;
  const dy = aim.y1 - aim.y0;
  const len = Math.hypot(dx, dy);
  if (len < 1) return;

  ctx.save();
  ctx.strokeStyle = 'rgba(184, 242, 41, 0.9)';
  ctx.lineWidth = 2;
  ctx.setLineDash([6, 6]);
  ctx.beginPath();
  ctx.moveTo(aim.x0, aim.y0);
  ctx.lineTo(aim.x1, aim.y1);
  ctx.stroke();
  ctx.setLineDash([]);

  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;
  ctx.fillStyle = 'rgba(184, 242, 41, 0.9)';
  ctx.beginPath();
  ctx.moveTo(aim.x1 + ux * 14, aim.y1 + uy * 14);
  ctx.lineTo(aim.x1 + px * 6, aim.y1 + py * 6);
  ctx.lineTo(aim.x1 - px * 6, aim.y1 - py * 6);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

/* ---------- main loop ---------- */

function frame(now) {
  const dt = Math.max(0, Math.min((now - state.lastFrame) / 1000, MAX_DT));
  state.lastFrame = now;

  stepBall(dt);

  const b = state.ball;
  if (b && !b.inFlight) {
    state.trail.push({ x: b.x, y: b.y });
    if (state.trail.length > MAX_TRAIL) state.trail.shift();
  }

  draw(now);
  rafId = requestAnimationFrame(frame);
}

/* ---------- canvas & input ---------- */

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(window.innerWidth * dpr);
  canvas.height = Math.round(window.innerHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function onResize() {
  resizeCanvas();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    refreshGeometry();
    computePortals();
    sendHeartbeat();
  }, RESIZE_DEBOUNCE_MS);
}

function onPointerDown(event) {
  const b = state.ball;
  if (b && b.inFlight) return;
  state.aim = {
    x0: event.clientX,
    y0: event.clientY,
    x1: event.clientX,
    y1: event.clientY,
    t0: performance.now(),
    pointerId: event.pointerId,
  };
  try {
    canvas.setPointerCapture(event.pointerId);
  } catch (error) {
    /* pointer may already be gone (synthetic events) */
  }
}

function onPointerMove(event) {
  const aim = state.aim;
  if (!aim || event.pointerId !== aim.pointerId) return;
  aim.x1 = event.clientX;
  aim.y1 = event.clientY;
}

function onPointerUp(event) {
  const aim = state.aim;
  if (!aim || event.pointerId !== aim.pointerId) return;
  state.aim = null;

  const b = state.ball;
  if (b && b.inFlight) return;

  const dx = aim.x1 - aim.x0;
  const dy = aim.y1 - aim.y0;
  const len = Math.hypot(dx, dy);

  if (len >= MIN_FLICK_DRAG_PX) {
    const speed = clamp(len * DRAG_GAIN, MIN_FLICK_SPEED, MAX_FLICK_SPEED);
    if (!b) spawnBall();
    const ball = state.ball;
    if (!ball) return;
    ball.vx = (dx / len) * speed;
    ball.vy = (dy / len) * speed;
    state.trail.length = 0;
    return;
  }

  if (!b) {
    spawnBall();
    return;
  }
  // Tiny drag counts as a click: gentle nudge toward the click point.
  const nx = aim.x0 - b.x;
  const ny = aim.y0 - b.y;
  const nlen = Math.hypot(nx, ny);
  if (nlen > 0.001) {
    b.vx = (nx / nlen) * MIN_FLICK_SPEED;
    b.vy = (ny / nlen) * MIN_FLICK_SPEED;
  }
}

function onPointerCancel() {
  state.aim = null;
}

/* ---------- HUD & controls ---------- */

function updateHud() {
  badgeEl.textContent = badgeId;

  const peerCount = state.peers.size;
  const sides = [];
  if (state.portals.left) sides.push('LEFT');
  if (state.portals.right) sides.push('RIGHT');

  let text;
  let mode;
  if (peerCount === 0) {
    if (state.hadPeer) {
      text = 'Peer lost — wall restored';
      mode = 'lost';
    } else {
      text = 'No peer — open a second window';
      mode = 'waiting';
    }
  } else if (sides.length) {
    text = `Peer connected · portal ${sides.join(' + ')}`;
    mode = 'connected';
  } else {
    text = 'Peer connected · windows not side-by-side';
    mode = 'connected';
  }

  if (statusText.textContent !== text) statusText.textContent = text;
  if (statusPill.dataset.state !== mode) statusPill.dataset.state = mode;

  for (const side of ['left', 'right']) {
    const el = edgeEls[side];
    const active = Boolean(state.portals[side]);
    el.dataset.active = String(active);
    el.dataset.wall = String(!active && peerCount > 0);
  }
}

function setNotice(text) {
  noticeEl.textContent = text;
  clearTimeout(noticeTimer);
  if (text) {
    noticeTimer = setTimeout(() => {
      noticeEl.textContent = '';
    }, 5000);
  }
}

function openSecondWindow() {
  const left = window.screenX + window.outerWidth;
  const features = `popup=yes,width=${window.innerWidth},height=${window.outerHeight},left=${left},top=${window.screenY},noopener=no`;
  const win = window.open(window.location.href, '_blank', features);
  if (!win) setNotice('Popup blocked — open this URL in a second window manually');
}

function spawnBall() {
  if (state.handoff.state === 'pending') reclaimHandoff();
  state.ball = {
    id: crypto.randomUUID(),
    x: window.innerWidth / 2,
    y: window.innerHeight / 2,
    vx: randomSpread(120),
    vy: randomSpread(120),
    r: BALL_RADIUS,
    inFlight: false,
  };
  state.trail.length = 0;
}

function reset() {
  state.aim = null;
  if (state.handoff.state === 'pending') reclaimHandoff();
  state.ball = null;
  spawnBall();
}

/* ---------- lifecycle ---------- */

function onVisibilityChange() {
  if (!document.hidden) sendHello();
}

function onFocus() {
  sendHello();
}

function init() {
  resizeCanvas();
  updateHud();
  sendHello();

  channel.addEventListener('message', onMessage);
  heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
  pruneTimer = setInterval(prunePeers, PRUNE_INTERVAL_MS);
  rafId = requestAnimationFrame(frame);

  window.addEventListener('resize', onResize);
  window.addEventListener('pagehide', teardown);
  window.addEventListener('beforeunload', teardown);
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisibilityChange);

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerCancel);

  document.getElementById('btn-open-window').addEventListener('click', openSecondWindow);
  document.getElementById('btn-spawn').addEventListener('click', spawnBall);
  document.getElementById('btn-reset').addEventListener('click', reset);
}

function teardown() {
  if (tornDown) return;
  tornDown = true;

  try {
    channel.postMessage({ type: 'BYE', id: myId });
  } catch (error) {
    /* channel already closed */
  }

  clearInterval(heartbeatTimer);
  clearInterval(pruneTimer);
  clearInterval(retryTimer);
  clearTimeout(resizeTimer);
  clearTimeout(noticeTimer);
  cancelAnimationFrame(rafId);

  window.removeEventListener('resize', onResize);
  window.removeEventListener('pagehide', teardown);
  window.removeEventListener('beforeunload', teardown);
  window.removeEventListener('focus', onFocus);
  document.removeEventListener('visibilitychange', onVisibilityChange);

  canvas.removeEventListener('pointerdown', onPointerDown);
  canvas.removeEventListener('pointermove', onPointerMove);
  canvas.removeEventListener('pointerup', onPointerUp);
  canvas.removeEventListener('pointercancel', onPointerCancel);

  channel.removeEventListener('message', onMessage);
  channel.close();
}

/* Debug/testing hook: read-only snapshot plus the two ball controls. */
window.PortalTab = {
  getState() {
    return {
      id: myId,
      geometry: { ...myGeo },
      peers: [...state.peers.values()].map((peer) => ({ id: peer.id, x: peer.x, y: peer.y, width: peer.width, height: peer.height })),
      portals: { ...state.portals },
      ball: state.ball ? { ...state.ball } : null,
      handoff: { state: state.handoff.state, seq: state.handoff.seq || 0, to: state.handoff.to || null },
    };
  },
  spawnBall,
  reset,
};

init();
