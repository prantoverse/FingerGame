// Finger Run — walk two fingers in front of the camera to play a side-scroller.
// Tracking: MediaPipe Hand Landmarker (21 points). Index tip = 8, middle tip = 12,
// knuckles = 5 / 9 / 13, wrist = 0. All sizes are in "hand units" (hs = wrist→middle knuckle)
// so the game scales with how close the hand is to the camera.

const MP = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3";
const MODEL = "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

// ---- Tuning (open Debug in-game to see live values) ----
const TUNE = {
  stepMin: 0.06,        // smallest step swing counted (finger lengths) — lower = more sensitive
  stepSens: 0.45,       // step threshold as a fraction of your own recent swing (adaptive)
  stepGapMs: 110,       // ignore steps closer together than this (jitter)
  stepAvg: 0.06,        // how fast the detector adapts to your angle (per frame)
  cadenceWindow: 1.5,   // seconds of steps averaged into cadence
  speedPerStep: 0.85,   // world speed (hand units / s) per step/s
  maxSpeed: 4.2,
  calibSteps: 6,        // steps needed before countdown
  beltY: 0.7,           // treadmill belt height on screen (fraction of screen height)
  handMin: 0.08, handMax: 0.3, // good hand size (wrist→knuckle as fraction of screen height)
  lostPause: 0.4,       // seconds without a hand before pausing
  duckRatio: 0.78,      // wire/crow bottom sits at this fraction of your standing knuckle height
  // Treadmill: the belt runs on its own and speeds up; your walking has to keep pace.
  beltWarmup: 3, beltStart: 1.2, beltRamp: 0.012, beltMax: 3.4, // hand units / s
  gapMax: 8, gapStart: 6, hitPenalty: 2.2,  // gap = how far back the dog is; falling behind the belt closes it
};

const NOEL = { style: {}, classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, appendChild() {} };
const $ = id => document.getElementById(id) || NOEL; // missing element (e.g. stale cached HTML) never crashes the game
const cv = $("cv"), ctx = cv.getContext("2d"), video = $("cam");
const rand = (a, b) => a + Math.random() * (b - a);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const avg = (...p) => ({ x: p.reduce((s, q) => s + q.x, 0) / p.length, y: p.reduce((s, q) => s + q.y, 0) / p.length });

// Analytics hook: works with Vercel Web Analytics (window.va) or any tracker you add.
const track = (name, data) => { try { window.va?.("event", { name, data }); } catch (e) {} };

// On-screen error bar so phone bugs can be seen without devtools
function showErr(t) {
  let b = document.getElementById("frErr");
  if (!b) { b = document.createElement("div"); b.id = "frErr"; b.style.cssText = "position:fixed;left:8px;right:8px;bottom:60px;z-index:99;background:#c0122f;color:#fff;font:13px/1.35 ui-monospace,monospace;padding:8px 10px;border-radius:10px;white-space:pre-wrap;word-break:break-word"; document.body.appendChild(b); }
  b.textContent = "Error: " + t;
}
addEventListener("error", e => showErr((e.message || e.error) + (e.filename ? "\n" + e.filename.split("/").pop() + ":" + e.lineno : "")));
addEventListener("unhandledrejection", e => showErr(e.reason?.message || e.reason));

// ---------- Device check + screens ----------
const ua = navigator.userAgent;
const isMobile = /Android|iPhone|iPod|iPad|Mobile|Silk|Kindle/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
const params = new URLSearchParams(location.search);
const SIM = params.has("sim");
track("visit", { device: isMobile ? "mobile" : "desktop", src: params.get("src") || "direct" });

function show(id) {
  document.querySelectorAll(".screen").forEach(s => s.classList.toggle("on", s.id === id));
}

if (isMobile || params.has("play") || SIM) show("menu");
else {
  const url = location.origin + location.pathname + "?src=qr";
  $("deskUrl").textContent = url;
  try {
    const q = qrcode(0, "M"); q.addData(url); q.make();
    $("qr").innerHTML = q.createSvgTag({ cellSize: 6, margin: 0, scalable: true });
  } catch (e) { $("qr").textContent = "QR unavailable — open the link above on your phone."; }
  show("desk");
}
$("deskPlay").onclick = () => { track("desktop_play"); settings.cam = "user"; syncSeg(); show("menu"); };

// ---------- Settings ----------
const settings = { cam: "environment", dir: 1 };
try { Object.assign(settings, JSON.parse(localStorage.getItem("fr_settings") || "{}")); } catch (e) {}
function syncSeg() {
  document.querySelectorAll("[data-cam]").forEach(b => b.setAttribute("aria-pressed", b.dataset.cam === settings.cam));
  document.querySelectorAll("[data-dir]").forEach(b => b.setAttribute("aria-pressed", +b.dataset.dir === settings.dir));
  try { localStorage.setItem("fr_settings", JSON.stringify(settings)); } catch (e) {}
}
document.querySelectorAll("[data-cam]").forEach(b => b.onclick = () => { settings.cam = b.dataset.cam; syncSeg(); });
document.querySelectorAll("[data-dir]").forEach(b => b.onclick = () => { settings.dir = +b.dataset.dir; syncSeg(); });
syncSeg();

let best = 0;
try { best = +localStorage.getItem("fr_best") || 0; } catch (e) {}

// ---------- Audio (tiny synth, no files) ----------
let ac = null;
function beep(f = 440, d = 0.08, type = "square", v = 0.06) {
  if (!ac) return;
  const o = ac.createOscillator(), g = ac.createGain();
  o.type = type; o.frequency.value = f;
  g.gain.setValueAtTime(v, ac.currentTime); g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + d);
  o.connect(g).connect(ac.destination); o.start(); o.stop(ac.currentTime + d);
}

// ---------- Tracker + camera ----------
let landmarker = null, stream = null, mirror = false;
const status = t => $("status").textContent = t;

async function loadTracker() {
  status("Loading hand tracker…");
  const { FilesetResolver, HandLandmarker } = await import(MP + "/vision_bundle.mjs");
  const fs = await FilesetResolver.forVisionTasks(MP + "/wasm");
  const opts = delegate => ({
    baseOptions: { modelAssetPath: MODEL, delegate },
    runningMode: "VIDEO", numHands: 1,
    minHandDetectionConfidence: 0.5, minHandPresenceConfidence: 0.5, minTrackingConfidence: 0.5,
  });
  try { landmarker = await HandLandmarker.createFromOptions(fs, opts("GPU")); dbg.delegate = "GPU"; }
  catch (e) { landmarker = await HandLandmarker.createFromOptions(fs, opts("CPU")); dbg.delegate = "CPU (GPU failed: " + (e?.message || e) + ")"; }
}

async function openCam() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("nocam");
  status("Opening camera…");
  stream?.getTracks().forEach(t => t.stop());
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: settings.cam }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
  });
  video.srcObject = stream;
  await video.play();
  mirror = settings.cam === "user";
}

function errText(e) {
  if (e?.message === "nocam") return "Camera isn't available here. Open the game over https on your phone.";
  if (e?.name === "NotAllowedError") return "Camera permission was blocked. Allow it in your browser settings and try again.";
  if (e?.name === "NotFoundError") return "No camera found.";
  return "Something failed to load: " + (e?.message || e);
}

$("startBtn").onclick = async () => {
  $("startBtn").disabled = true;
  try {
    if (!ac) { try { ac = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) {} }
    ac?.resume?.();
    if (!SIM) { if (!landmarker) await loadTracker(); await openCam(); }
    status("");
    track("start", { cam: settings.cam });
    begin();
  } catch (e) { console.error(e); stopCam(); show("menu"); status(errText(e)); }
  $("startBtn").disabled = false;
};
$("againBtn").onclick = () => { track("retry"); begin(); };
$("menuBtn").onclick = () => { stopCam(); show("menu"); };
function stopCam() { state = "off"; stream?.getTracks().forEach(t => t.stop()); stream = null; $("hud").hidden = true; $("frDebugBtn").hidden = true; msg(""); }

// ---------- Canvas ----------
let W = 0, H = 0, dpr = 1;
function resize() {
  dpr = Math.min(2, devicePixelRatio || 1);
  W = innerWidth; H = innerHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
addEventListener("resize", resize); resize();

function cover() {
  const vw = video.videoWidth || 1280, vh = video.videoHeight || 720;
  const s = Math.max(W / vw, H / vh);
  return { vw, vh, s, ox: (W - vw * s) / 2, oy: (H - vh * s) / 2 };
}

// ---------- Game state ----------
let state = "off";       // off | calib | count | run | over
let hand = null, hs = 0, ground = null, phase = 0, steps = [], cadence = 0, lost = 0;
let knuck = null, standK = 0.8, standSamples = [], ext = 1, handX = 0;
let speed = 0, belt = 0, elapsed = 0, gap = 0, scroll = 0, meters = 0, chai = 0, travel = 0, nextAt = 3;
let hits = 0, msgHold = 0, obs = [], fx = [], inv = 0, shake = 0, countdown = 0, calibCount = 0, prevT = 0, lastVT = -1, frame = 0;
const dbg = {};
let groundLocked = false, zoneOK = false, zoneHint = "";
let stepStat = { n: 0, mx: 0, my: 0, xx: 0, xy: 0, yy: 0, ex: 1, ey: 0 };

function begin() {
  show(null);
  $("hud").hidden = false; $("frDebugBtn").hidden = false;
  stepStat = { n: 0, mx: 0, my: 0, xx: 0, xy: 0, yy: 0, ex: 1, ey: 0 };
  groundLocked = false; zoneOK = false;
  state = "calib"; hand = null; hs = 0; ground = null; phase = 0; steps = []; cadence = 0; lost = 0;
  standSamples = []; standK = 0.8; speed = 0; belt = 0; elapsed = 0; gap = TUNE.gapStart; scroll = 0; meters = 0;
  chai = 0; hits = 0; travel = 0; nextAt = 3; obs = []; fx = []; inv = 0; shake = 0; calibCount = 0; prevT = 0;
  requestAnimationFrame(loop);
}

function onStep(now) {
  steps.push(now);
  if (state === "calib" && zoneOK) calibCount++;
}

function readHand(res) {
  const l = res?.landmarks?.[0];
  if (!l) { hand = null; return; }
  const c = cover();
  hand = l.map(p => {
    let x = c.ox + p.x * c.vw * c.s;
    if (mirror) x = W - x;
    return { x, y: c.oy + p.y * c.vh * c.s };
  });
}

function senseHand(now) {
  const P = hand;
  const raw = dist(P[0], P[9]);
  hs = hs ? hs + (raw - hs) * 0.2 : raw;
  const iT = P[8], mT = P[12];
  const low = Math.max(iT.y, mT.y);
  if (ground == null) ground = low;
  else if (!groundLocked) ground += (low - ground) * (low > ground ? 0.35 : 0.004);
  else if (Math.abs(low - ground) < 0.35 * hs) ground += (low - ground) * 0.002; // belt stays put, tiny drift only
  // Angle-independent step detector: the vector between the two fingertips swings back and
  // forth as you walk. Track its recent mean + covariance, find the main swing axis (PCA),
  // and count a step each time it crosses an adaptive threshold on that axis.
  const len = (dist(P[8], P[5]) + dist(P[12], P[9])) / 2 || hs;
  const vx = (iT.x - mT.x) / len, vy = (iT.y - mT.y) / len, a = TUNE.stepAvg, S = stepStat;
  if (S.n++ === 0) { S.mx = vx; S.my = vy; }
  S.mx += (vx - S.mx) * a; S.my += (vy - S.my) * a;
  const dx = vx - S.mx, dy = vy - S.my;
  S.xx += (dx * dx - S.xx) * a; S.xy += (dx * dy - S.xy) * a; S.yy += (dy * dy - S.yy) * a;
  const th2 = 0.5 * Math.atan2(2 * S.xy, S.xx - S.yy);
  let ex = Math.cos(th2), ey = Math.sin(th2);
  if (ex * S.ex + ey * S.ey < 0) { ex = -ex; ey = -ey; }
  S.ex = ex; S.ey = ey;
  const lam = (S.xx + S.yy) / 2 + Math.sqrt(((S.xx - S.yy) / 2) ** 2 + S.xy ** 2);
  const sig = dx * ex + dy * ey, thr = Math.max(TUNE.stepMin, TUNE.stepSens * Math.sqrt(lam));
  const okGap = now - (steps[steps.length - 1] || 0) > TUNE.stepGapMs;
  if (phase !== 1 && sig > thr) { phase = 1; if (okGap) onStep(now); }
  else if (phase !== -1 && sig < -thr) { phase = -1; if (okGap) onStep(now); }
  const d = sig; dbg.thr = thr.toFixed(3);
  handX = (iT.x + mT.x) / 2;
  knuck = avg(P[5], P[9], P[13]);
  ext = (dist(P[8], P[5]) + dist(P[12], P[9])) / 2 / hs;
  Object.assign(dbg, { d: d.toFixed(3), hs: hs.toFixed(0), ext: ext.toFixed(2), knuckH: ((ground - knuck.y) / hs).toFixed(2) });
}

// ---------- Obstacles ----------
// kind: ground (jump over), puddle (lift both fingers), air (duck under), chai (collect)
const TYPES = {
  brick:  { kind: "ground", w: 0.5, h: 0.34 },
  puddle: { kind: "puddle", w: 1.05, h: 0.07 },
  wire:   { kind: "air", w: 1.6, band: 0.22 },
  crow:   { kind: "air", w: 0.5, band: 0.26, v: 1.3 },
  chai:   { kind: "chai", w: 0.3 },
};

function spawn() {
  const t = elapsed;
  const pool = t < 8 ? ["brick", "brick", "puddle", "chai"]
             : ["brick", "brick", "puddle", "puddle", "wire", "crow", "chai", "chai"];
  const type = pool[Math.floor(Math.random() * pool.length)];
  const T = TYPES[type], w = T.w * hs;
  const o = { type, ...T, x: settings.dir > 0 ? W + 20 : -w - 20, hit: false, t: Math.random() * 6 };
  if (type === "chai") o.alt = Math.random() < 0.5 ? 0.18 : 0.62; // high cups need a jump
  obs.push(o);
}

function rectOf(o) {
  const w = o.w * hs;
  if (o.kind === "ground") return { x: o.x, y: ground - o.h * hs, w, h: o.h * hs };
  if (o.kind === "puddle") return { x: o.x, y: ground - 0.14 * hs, w, h: 0.2 * hs };
  if (o.kind === "air") { const bot = ground - standK * TUNE.duckRatio * hs; return { x: o.x, y: bot - o.band * hs, w, h: o.band * hs }; }
  const r = 0.15 * hs; return { x: o.x, y: ground - o.alt * hs - r, w: r * 2, h: r * 2 };
}
const inside = (p, r, pad = 0) => p.x > r.x + pad && p.x < r.x + r.w - pad && p.y > r.y + pad && p.y < r.y + r.h - pad;

function collide(o) {
  const P = hand, r = rectOf(o), tips = [P[8], P[12]];
  if (o.kind === "ground") return tips.some(p => inside(p, r, 0.06 * hs));
  if (o.kind === "puddle") return tips.some(p => p.x > r.x && p.x < r.x + r.w && p.y > r.y);
  if (o.kind === "air") {
    const head = headPos();
    const pts = [P[5], P[9], P[13], { x: head.x, y: head.y + head.r * 0.4 }];
    return pts.some(p => p.x > r.x && p.x < r.x + r.w && p.y < r.y + r.h);
  }
  const c = { x: r.x + r.w / 2, y: r.y + r.h / 2 }, rad = r.w * 0.9;
  return [P[8], P[12], P[7], P[11]].some(p => dist(p, c) < rad);
}

function headPos() {
  return { x: knuck.x, y: knuck.y - 0.22 * hs, r: 0.3 * hs };
}

// ---------- Hand zone (where your hand should be) ----------
function zone() {
  const w = Math.min(W * 0.66, 360), h = Math.min(H * 0.36, 320), belt = H * TUNE.beltY;
  return { x: W / 2 - w / 2, y: belt - h, w, h, belt };
}
function checkZone() {
  if (!hand) { zoneOK = false; zoneHint = "Show your hand"; return; }
  const z = zone(), low = Math.max(hand[8].y, hand[12].y), r = hs / H;
  zoneOK = false;
  if (handX < z.x) zoneHint = "Move your hand right →";
  else if (handX > z.x + z.w) zoneHint = "← Move your hand left";
  else if (r < TUNE.handMin) zoneHint = "Move the phone closer";
  else if (r > TUNE.handMax) zoneHint = "Move the phone back";
  else if (low < z.belt - z.h * 0.3) zoneHint = "Lower your fingertips to the belt ↓";
  else if (low > z.belt + H * 0.1) zoneHint = "Raise your hand to the belt ↑";
  else { zoneOK = true; zoneHint = ""; }
}

// ---------- Update ----------
function update(dt, now) {
  steps = steps.filter(s => now - s < TUNE.cadenceWindow * 1000);
  cadence = steps.length / TUNE.cadenceWindow;
  if (hand) { lost = 0; senseHand(now); } else lost += dt;
  checkZone();

  if (state === "calib") {
    if (!hand) msg("Show your hand", "Fit it in the box: two fingers down like legs, fingertips on the belt");
    else if (!zoneOK) msg(zoneHint, "Fit your hand in the box, fingertips on the belt");
    else {
      msg(`Walk your fingers\n${"●".repeat(Math.min(calibCount, TUNE.calibSteps))}${"○".repeat(Math.max(0, TUNE.calibSteps - calibCount))}`, "Walk on the belt, on the spot");
      if (knuck) { standSamples.push((ground - knuck.y) / hs); if (standSamples.length > 90) standSamples.shift(); }
      if (calibCount >= TUNE.calibSteps) {
        const s = [...standSamples].sort((a, b) => a - b);
        standK = Math.min(1.3, Math.max(0.45, s[Math.floor(s.length / 2)] || 0.8));
        state = "count"; countdown = 3; groundLocked = true; beep(520, 0.1);
      }
    }
    return;
  }
  if (state === "count") {
    const before = Math.ceil(countdown);
    countdown -= dt;
    if (countdown > 0) {
      if (Math.ceil(countdown) !== before) beep(520, 0.1);
      msg(String(Math.ceil(countdown)));
      return;
    }
    state = "run"; beep(880, 0.15); msg("Run!"); msgHold = 0.7;
  }
  if (state !== "run") return;

  if (lost > TUNE.lostPause) { msg("Hand lost", "Bring your fingers back into view"); msgHold = 0; return; }
  if (!hand) return;
  if (msgHold > 0) msgHold -= dt;
  else if (!zoneOK && (handX < zone().x || handX > zone().x + zone().w)) msg(zoneHint);
  else if (elapsed > TUNE.beltWarmup && speed < belt * 0.8) msg("Walk faster!", "Keep up with the belt or it carries you to the dog");
  else msg("");

  elapsed += dt;
  // Your walking speed, from step cadence
  const target = Math.min(TUNE.maxSpeed, cadence * TUNE.speedPerStep);
  speed += (target - speed) * Math.min(1, dt * 3);
  // The belt runs whether you walk or not: road and obstacles always come at you at belt speed
  const beltTarget = Math.min(TUNE.beltMax, TUNE.beltStart + Math.max(0, elapsed - TUNE.beltWarmup) * TUNE.beltRamp);
  belt = elapsed < TUNE.beltWarmup ? beltTarget * (elapsed / TUNE.beltWarmup) : beltTarget;
  const px = belt * hs * dt;
  scroll += px; travel += belt * dt; meters += Math.min(speed, belt) * dt * 0.6;
  // Walk slower than the belt and it carries you back toward the dog; match or beat it to hold your ground
  if (elapsed > TUNE.beltWarmup) gap = Math.min(TUNE.gapMax, gap + (speed - belt) * dt * 0.8);

  if (travel >= nextAt) { spawn(); travel = 0; nextAt = rand(2.6, 4.6) * Math.max(0.55, 1 - elapsed / 150); }

  inv = Math.max(0, inv - dt); shake = Math.max(0, shake - dt * 3);
  for (const o of obs) {
    o.x -= settings.dir * (px + (o.v || 0) * hs * dt);
    o.t += dt;
    if (o.hit) continue;
    if (collide(o)) {
      if (o.kind === "chai") { o.hit = true; chai++; beep(1200, 0.08, "triangle", 0.08); fx.push({ x: o.x, y: rectOf(o).y, t: 0, txt: "+1 chai" }); }
      else if (inv <= 0) {
        o.hit = true; inv = 1.2; shake = 1; hits++; gap -= TUNE.hitPenalty;
        beep(140, 0.25, "sawtooth", 0.09); navigator.vibrate?.(90);
        fx.push({ x: handX, y: ground - 1.2 * hs, t: 0, txt: o.type === "puddle" ? "Splash!" : "Ouch!" });
      }
    }
  }
  obs = obs.filter(o => (settings.dir > 0 ? o.x + o.w * hs > -60 : o.x < W + 60) && !(o.kind === "chai" && o.hit));
  fx = fx.filter(f => (f.t += dt) < 0.9);

  if (gap <= 0) gameOver();
}

function gameOver() {
  state = "over"; beep(110, 0.5, "sawtooth", 0.1);
  const m = Math.floor(meters);
  if (m > best) { best = m; try { localStorage.setItem("fr_best", m); } catch (e) {} }
  track("game_over", { meters: m, chai });
  $("oDist").textContent = m; $("oChai").textContent = chai; $("oBest").textContent = best;
  $("overTitle").textContent = m >= best && m > 0 ? "New best!" : "The dog got you";
  $("hud").hidden = true; msg("");
  setTimeout(() => show("over"), 500);
}

// ---------- Draw ----------
const C = { ink: "#1b1033", pink: "#ff2e88", yel: "#ffd400", teal: "#00b3a4", paper: "#fff7e6", brick: "#c8452c", clay: "#b5562b" };

function draw(now) {
  ctx.save();
  if (shake > 0) ctx.translate(rand(-1, 1) * 8 * shake, rand(-1, 1) * 8 * shake);
  const c = cover();
  ctx.fillStyle = C.ink; ctx.fillRect(-20, -20, W + 40, H + 40);
  if (video.readyState >= 2) {
    if (mirror) { ctx.save(); ctx.translate(W, 0); ctx.scale(-1, 1); }
    ctx.drawImage(video, c.ox, c.oy, c.vw * c.s, c.vh * c.s);
    if (mirror) ctx.restore();
  }
  ctx.fillStyle = "rgba(27,16,51,.18)"; ctx.fillRect(0, 0, W, H);

  const u = hs || H * 0.15, g = groundLocked && ground != null ? ground : zone().belt;
  drawBelt(g, u);

  if (ground != null && hs) {
    for (const o of obs) drawObs(o, now);
    drawDog(now);
  }
  if (SIM && hand) drawSimHand();
  if (hand && hs) drawRunner(now);
  drawZone(state === "calib" || state === "count" || !zoneOK);
  for (const f of fx) {
    ctx.globalAlpha = 1 - f.t / 0.9; ctx.fillStyle = C.yel; ctx.font = `800 ${Math.round(u * 0.28)}px "Baloo 2",sans-serif`;
    ctx.textAlign = "center"; ctx.fillText(f.txt, f.x, f.y - f.t * 40); ctx.globalAlpha = 1;
  }
  if (debugOn && hand) drawDebug();
  ctx.restore();
}

// Treadmill belt: slats scroll backwards under your fingers at your walking speed
function drawBelt(g, u) {
  const bh = Math.max(18, u * 0.34), d = settings.dir;
  const grd = ctx.createLinearGradient(0, g + bh, 0, H);
  grd.addColorStop(0, "rgba(12,8,32,.75)"); grd.addColorStop(1, "rgba(12,8,32,.35)");
  ctx.fillStyle = grd; ctx.fillRect(0, g + bh, W, H - g - bh);
  ctx.fillStyle = "rgba(24,16,48,.88)"; ctx.fillRect(0, g, W, bh);
  const sp = bh * 1.1, off = ((scroll * d) % sp + sp) % sp;
  ctx.fillStyle = "rgba(255,255,255,.14)";
  for (let x = -off - sp; x < W + sp; x += sp) ctx.fillRect(x, g + 4, sp * 0.42, bh - 8);
  if (belt > 0.15) {
    const cs = sp * 4, co = ((scroll * d) % cs + cs) % cs, a = d * bh * 0.22;
    ctx.strokeStyle = "rgba(255,212,0,.7)"; ctx.lineWidth = 3; ctx.lineCap = "round";
    for (let x = -co - cs; x < W + cs; x += cs) {
      ctx.beginPath(); ctx.moveTo(x + a, g + bh * 0.25); ctx.lineTo(x - a, g + bh * 0.5); ctx.lineTo(x + a, g + bh * 0.75); ctx.stroke();
    }
  }
  ctx.fillStyle = C.yel; ctx.fillRect(0, g - 2, W, 4);
  ctx.fillStyle = "#0c0820"; ctx.fillRect(0, g + bh, W, 6);
  // rollers
  ctx.fillStyle = "#3d2f66";
  for (const x of [bh * 0.6, W - bh * 0.6]) { ctx.beginPath(); ctx.arc(x, g + bh / 2, bh * 0.42, 0, Math.PI * 2); ctx.fill(); }
  if (state === "run") {
    ctx.fillStyle = C.yel; ctx.font = `800 ${Math.round(Math.max(13, bh * 0.5))}px "Baloo 2",sans-serif`;
    const ok = speed >= belt * 0.95, y = g + bh + Math.max(22, bh * 0.9);
    ctx.textAlign = "center";
    ctx.fillText(`Belt ${(belt * 1.6).toFixed(1)} km/h`, W / 2, y);
    ctx.fillStyle = ok ? C.teal : C.pink;
    ctx.fillText(`You ${(speed * 1.6).toFixed(1)} km/h ${ok ? "✓" : "↑"}`, W / 2, y + Math.max(18, bh * 0.7));
  }
}

// Target box showing where the hand goes; bright while calibrating or when the hand drifts out
function drawZone(strong) {
  const z = zone(), col = zoneOK ? C.teal : "#ffffff", L = Math.min(34, z.w * 0.15);
  ctx.save();
  ctx.globalAlpha = strong ? 0.95 : 0.3; ctx.strokeStyle = col; ctx.lineWidth = 5; ctx.lineCap = "round";
  const cs = [[z.x, z.y, 1, 1], [z.x + z.w, z.y, -1, 1], [z.x, z.belt, 1, -1], [z.x + z.w, z.belt, -1, -1]];
  for (const [x, y, sx, sy] of cs) { ctx.beginPath(); ctx.moveTo(x, y + sy * L); ctx.lineTo(x, y); ctx.lineTo(x + sx * L, y); ctx.stroke(); }
  if (strong && !zoneOK) {
    // ghost hand: two finger-legs standing on the belt
    const cx = z.x + z.w / 2, k = { x: cx, y: z.belt - z.h * 0.5 }, fw = Math.max(10, z.w * 0.07);
    ctx.globalAlpha = 0.35; ctx.strokeStyle = "#fff"; ctx.lineWidth = fw;
    ctx.beginPath(); ctx.moveTo(k.x, k.y); ctx.lineTo(cx - z.w * 0.12, z.belt - fw / 2); ctx.moveTo(k.x, k.y); ctx.lineTo(cx + z.w * 0.1, z.belt - fw / 2); ctx.stroke();
    ctx.beginPath(); ctx.ellipse(k.x + settings.dir * -z.w * 0.08, k.y - z.h * 0.08, z.w * 0.2, z.h * 0.13, -0.3 * settings.dir, 0, Math.PI * 2); ctx.fillStyle = "#fff"; ctx.fill();
  }
  ctx.restore();
}

function drawObs(o, now) {
  const r = rectOf(o);
  if (o.type === "brick") {
    const rows = 2, bh = r.h / rows;
    for (let i = 0; i < rows; i++) {
      const n = i % 2 ? 2 : 3, bw = r.w / n;
      for (let j = 0; j < n; j++) {
        ctx.fillStyle = (i + j) % 2 ? C.brick : "#d9573a";
        ctx.fillRect(r.x + j * bw + 1.5, r.y + i * bh + 1.5, bw - 3, bh - 3);
      }
    }
  } else if (o.type === "puddle") {
    ctx.fillStyle = "rgba(0,179,164,.75)";
    ctx.beginPath(); ctx.ellipse(r.x + r.w / 2, ground + 2, r.w / 2, 0.08 * hs, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "rgba(255,255,255,.6)";
    ctx.beginPath(); ctx.ellipse(r.x + r.w * 0.35, ground, r.w * 0.14, 0.025 * hs, 0, 0, Math.PI * 2); ctx.fill();
  } else if (o.type === "wire") {
    ctx.strokeStyle = "#111"; ctx.lineWidth = Math.max(3, hs * 0.05);
    for (let k = 0; k < 3; k++) {
      const y = r.y + (k + 0.5) * r.h / 3;
      ctx.beginPath(); ctx.moveTo(r.x, y - r.h * 0.2); ctx.quadraticCurveTo(r.x + r.w / 2, y + r.h * 0.45, r.x + r.w, y - r.h * 0.2); ctx.stroke();
    }
    ctx.fillStyle = C.yel; ctx.font = `800 ${Math.round(hs * 0.16)}px "Baloo 2",sans-serif`; ctx.textAlign = "center";
    ctx.fillText("DUCK", r.x + r.w / 2, r.y - 6);
  } else if (o.type === "crow") {
    const cx = r.x + r.w / 2, cy = r.y + r.h / 2, flap = Math.sin(o.t * 14) * r.h * 0.5, d = -settings.dir;
    ctx.fillStyle = "#151515";
    ctx.beginPath(); ctx.ellipse(cx, cy, r.w * 0.38, r.h * 0.3, 0, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.moveTo(cx - r.w * 0.15, cy); ctx.lineTo(cx + r.w * 0.05, cy - r.h * 0.2 - flap); ctx.lineTo(cx + r.w * 0.2, cy); ctx.fill();
    ctx.beginPath(); ctx.arc(cx + d * r.w * 0.35, cy - r.h * 0.12, r.h * 0.22, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = C.yel; ctx.beginPath();
    ctx.moveTo(cx + d * r.w * 0.5, cy - r.h * 0.16); ctx.lineTo(cx + d * r.w * 0.7, cy - r.h * 0.08); ctx.lineTo(cx + d * r.w * 0.5, cy - r.h * 0.02); ctx.fill();
  } else if (o.type === "chai") {
    const cx = r.x + r.w / 2, top = r.y + r.h * 0.25, bw = r.w, bh = r.h * 0.75;
    ctx.fillStyle = C.clay; ctx.beginPath();
    ctx.moveTo(cx - bw * 0.42, top); ctx.lineTo(cx + bw * 0.42, top); ctx.lineTo(cx + bw * 0.3, top + bh); ctx.lineTo(cx - bw * 0.3, top + bh); ctx.fill();
    ctx.fillStyle = "#e9c79a"; ctx.fillRect(cx - bw * 0.42, top, bw * 0.84, bh * 0.12);
    ctx.strokeStyle = "rgba(255,255,255,.7)"; ctx.lineWidth = 2;
    const s = Math.sin(o.t * 4) * bw * 0.06;
    ctx.beginPath(); ctx.moveTo(cx - bw * 0.1, top - 4); ctx.quadraticCurveTo(cx - bw * 0.2 + s, top - bh * 0.35, cx - bw * 0.05, top - bh * 0.6); ctx.stroke();
  }
}

function drawDog(now) {
  const d = settings.dir, x = handX - d * (gap * hs * 0.55 + hs * 0.9), s = hs * 0.75, y = ground;
  if (x < -s * 1.5 || x > W + s * 1.5) return;
  const t = now / 1000, leg = Math.sin(t * 16) * s * 0.12;
  ctx.save(); ctx.translate(x, y); ctx.scale(d, 1);
  ctx.fillStyle = "#a8743f";
  ctx.beginPath(); ctx.ellipse(0, -s * 0.42, s * 0.5, s * 0.2, 0, 0, Math.PI * 2); ctx.fill();               // body
  ctx.beginPath(); ctx.ellipse(s * 0.5, -s * 0.62, s * 0.2, s * 0.16, -0.3, 0, Math.PI * 2); ctx.fill();     // head
  ctx.beginPath(); ctx.ellipse(s * 0.68, -s * 0.56, s * 0.12, s * 0.07, 0, 0, Math.PI * 2); ctx.fill();     // snout
  ctx.fillStyle = "#7a4f28";
  ctx.beginPath(); ctx.ellipse(s * 0.42, -s * 0.78, s * 0.06, s * 0.12, -0.5, 0, Math.PI * 2); ctx.fill();   // ear
  ctx.fillRect(-s * 0.35 + leg, -s * 0.3, s * 0.09, s * 0.3); ctx.fillRect(s * 0.28 - leg, -s * 0.3, s * 0.09, s * 0.3);
  ctx.fillRect(-s * 0.2 - leg, -s * 0.3, s * 0.09, s * 0.3); ctx.fillRect(s * 0.15 + leg, -s * 0.3, s * 0.09, s * 0.3);
  ctx.strokeStyle = "#a8743f"; ctx.lineWidth = s * 0.06; ctx.lineCap = "round";
  ctx.beginPath(); ctx.moveTo(-s * 0.48, -s * 0.45); ctx.lineTo(-s * 0.7, -s * 0.65 + leg); ctx.stroke();       // tail
  ctx.fillStyle = "#111"; ctx.beginPath(); ctx.arc(s * 0.55, -s * 0.66, s * 0.03, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = C.pink; ctx.fillRect(s * 0.66, -s * 0.5, s * 0.08, s * 0.1);                                 // tongue
  ctx.restore();
}

function drawShoe(tip, dip) {
  const a = Math.atan2(tip.y - dip.y, tip.x - dip.x), w = hs * 0.3, h = hs * 0.2;
  ctx.save(); ctx.translate(tip.x, tip.y); ctx.rotate(a - Math.PI / 2);
  ctx.scale(settings.dir, 1); // toe points the way you run
  ctx.fillStyle = C.pink;
  ctx.beginPath(); ctx.ellipse(w * 0.15, -h * 0.25, w * 0.55, h * 0.55, 0, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = C.paper; ctx.fillRect(-w * 0.45, h * 0.12, w * 1.15, h * 0.22);
  ctx.fillStyle = C.yel; ctx.fillRect(-w * 0.15, -h * 0.55, w * 0.1, h * 0.5); ctx.fillRect(w * 0.05, -h * 0.55, w * 0.1, h * 0.5);
  ctx.restore();
}

function drawRunner(now) {
  const P = hand;
  const blink = inv > 0 && Math.floor(now / 90) % 2 === 0;
  if (blink) ctx.globalAlpha = 0.45;
  drawShoe(P[8], P[7]); drawShoe(P[12], P[11]);
  const h = headPos(), d = settings.dir;
  ctx.fillStyle = C.yel; ctx.beginPath(); ctx.arc(h.x, h.y, h.r, 0, Math.PI * 2); ctx.fill();
  // gamcha headband (red/white check)
  ctx.save(); ctx.beginPath(); ctx.arc(h.x, h.y, h.r, 0, Math.PI * 2); ctx.clip();
  const bandY = h.y - h.r * 0.55, sq = h.r * 0.22;
  for (let i = -6; i < 6; i++) { ctx.fillStyle = i % 2 ? "#e0262b" : "#fff"; ctx.fillRect(h.x + i * sq, bandY, sq, h.r * 0.3); }
  ctx.restore();
  const ex = h.x + d * h.r * 0.35, ey = h.y - h.r * 0.05;
  ctx.fillStyle = C.ink;
  if (inv > 0) { ctx.font = `800 ${Math.round(h.r * 0.6)}px sans-serif`; ctx.textAlign = "center"; ctx.fillText("x x", ex - d * h.r * 0.1, ey + h.r * 0.2); }
  else { ctx.beginPath(); ctx.arc(ex, ey, h.r * 0.11, 0, Math.PI * 2); ctx.arc(ex + d * h.r * 0.3, ey, h.r * 0.11, 0, Math.PI * 2); ctx.fill(); }
  ctx.strokeStyle = C.ink; ctx.lineWidth = Math.max(2, h.r * 0.08);
  ctx.beginPath(); ctx.arc(h.x + d * h.r * 0.4, h.y + h.r * 0.3, h.r * 0.2, 0.2, Math.PI - 0.2); ctx.stroke();
  ctx.globalAlpha = 1;
}

function drawSimHand() {
  const P = hand;
  ctx.fillStyle = "#c98a5e"; ctx.beginPath();
  [0, 5, 9, 13, 17].forEach((i, n) => n ? ctx.lineTo(P[i].x, P[i].y) : ctx.moveTo(P[i].x, P[i].y));
  ctx.closePath(); ctx.fill();
  ctx.strokeStyle = "#c98a5e"; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.lineWidth = hs * 0.16;
  for (const f of [[0, 5], [5, 6, 7, 8], [9, 10, 11, 12]]) {
    ctx.beginPath(); f.forEach((i, n) => n ? ctx.lineTo(P[i].x, P[i].y) : ctx.moveTo(P[i].x, P[i].y)); ctx.stroke();
  }
  ctx.lineWidth = hs * 0.55; ctx.beginPath(); ctx.moveTo(P[0].x, P[0].y); ctx.lineTo(P[0].x - settings.dir * hs * 2, P[0].y - hs * 2); ctx.stroke();
}

function drawDebug() {
  ctx.fillStyle = "#0ff";
  for (const p of hand) { ctx.beginPath(); ctx.arc(p.x, p.y, 3, 0, Math.PI * 2); ctx.fill(); }
  ctx.strokeStyle = "rgba(0,255,255,.5)"; ctx.setLineDash([6, 6]);
  const k = ground - standK * TUNE.duckRatio * hs;
  ctx.beginPath(); ctx.moveTo(0, k); ctx.lineTo(W, k); ctx.stroke(); ctx.setLineDash([]);
}

// ---------- HUD + messages ----------
let lastMsg = "";
function msg(t, sub = "") {
  const key = t + "|" + sub; if (key === lastMsg) return; lastMsg = key;
  const el = $("msg"); el.textContent = t;
  if (sub) { const s = document.createElement("small"); s.textContent = sub; el.appendChild(s); }
}
function hud() {
  $("hDist").textContent = Math.floor(meters) + " m";
  $("hChai").textContent = "Chai " + chai;
  const pct = Math.max(0, Math.min(1, gap / TUNE.gapMax));
  const e = $("hDog"); e.style.width = (pct * 100).toFixed(0) + "%"; e.classList.toggle("near", pct < 0.3);
  if (debugOn) $("frDebug").textContent =
    `tracker ${SIM ? "sim" : dbg.delegate || "-"}  video ${video.readyState} ${video.videoWidth}x${video.videoHeight}  frames ${dbg.frames || 0}\n${dbg.detectErr ? "detectErr " + dbg.detectErr + "\n" : ""}hand ${hand ? "yes" : "no"}  state ${state}\nstep ${dbg.d ?? "-"}  thr ±${dbg.thr ?? "-"}  steps ${steps.length}\ncadence ${cadence.toFixed(1)}/s  you ${speed.toFixed(2)}  belt ${belt.toFixed(2)}\nhs ${dbg.hs ?? "-"}px  ext ${dbg.ext ?? "-"}\nknuckle h ${dbg.knuckH ?? "-"}  stand ${standK.toFixed(2)}\ndog gap ${gap.toFixed(1)}  hits ${hits}  obs ${obs.map(o => o.type[0]).join('')}`;
}
let debugOn = params.has("debug");
$("frDebugBtn").onclick = () => { debugOn = !debugOn; $("frDebug").hidden = !debugOn; };
$("frDebug").hidden = !debugOn;


// ---------- Sim mode (?sim): a fake hand that walks, jumps and ducks on its own ----------
function simHand(now) {
  const t = now / 1000, gy = H * TUNE.beltY, u = H * 0.17, cx = W * 0.5;
  let lift = 0, duck = 0;
  for (const o of obs) {
    const r = rectOf(o), dx = settings.dir > 0 ? r.x - cx : cx - (r.x + r.w);
    if (dx < u * 0.7 && dx > -r.w - u * 0.3) {
      if (o.kind === "ground" || o.kind === "puddle") lift = Math.max(lift, o.kind === "puddle" ? 0.45 : 0.6);
      if (o.kind === "air") duck = 1;
    }
  }
  const sh = (simLift += (lift - simLift) * 0.35), dk = (simDuck += (duck - simDuck) * 0.3);
  const base = gy - sh * u, legLen = u * (0.95 - dk * 0.4);
  const K = { x: cx, y: base - legLen };
  const wr = { x: cx + settings.dir * -0.55 * u, y: K.y - 0.7 * u };
  if (params.get("sim") !== "still" || state === "calib") simPh += (Math.max(1.5, (belt * 1.08) / (2 * TUNE.speedPerStep)) * Math.PI * 2) * (1 / 60);
  const ph = simPh;
  const leg = (p, side) => {
    const sw = Math.sin(p) * 0.35 * u * settings.dir, up = Math.max(0, Math.cos(p)) * 0.25 * u;
    const tip = { x: K.x + side * 0.08 * u + sw, y: base - up };
    const pt = f => ({ x: K.x + (tip.x - K.x) * f + Math.sin(p) * 0.04 * u, y: K.y + (tip.y - K.y) * f });
    return [{ x: K.x + side * 0.08 * u, y: K.y }, pt(0.4), pt(0.72), tip];
  };
  const I = leg(ph, -1), M = leg(ph + Math.PI, 1);
  const curl = i => ({ x: K.x - settings.dir * (0.1 + i * 0.05) * u, y: K.y + 0.15 * u });
  return [wr, curl(0), curl(1), curl(2), curl(3), ...I, ...M,
          { x: K.x + 0.16 * u, y: K.y }, curl(1), curl(2), curl(3),
          { x: K.x + 0.22 * u, y: K.y - 0.02 * u }, curl(1), curl(2), curl(3)];
}
let simLift = 0, simDuck = 0, simPh = 0;

// ---------- Loop ----------
function loop() {
  if (state === "off") return;
  if (state !== "over") requestAnimationFrame(loop);
  const now = performance.now();
  const dt = prevT ? Math.min(0.05, (now - prevT) / 1000) : 0; prevT = now;
  if (SIM) hand = simHand(now);
  else if (landmarker && video.readyState >= 2 && video.currentTime !== lastVT) {
    lastVT = video.currentTime;
    try { readHand(landmarker.detectForVideo(video, now)); dbg.frames = (dbg.frames || 0) + 1; }
    catch (e) { hand = null; dbg.detectErr = String(e?.message || e); if (!dbg.shownDetect) { dbg.shownDetect = 1; showErr("tracking: " + dbg.detectErr); } }
  }
  try { update(dt, now); draw(now); }
  catch (e) { if (!dbg.shownLoop) { dbg.shownLoop = 1; showErr("game loop: " + (e?.message || e) + "\n" + String(e?.stack || "").split("\n").slice(1, 3).join("\n")); } }
  if ((frame++ & 3) === 0) hud();
}

document.addEventListener("visibilitychange", () => { if (document.hidden && state === "run") { prevT = 0; } });
