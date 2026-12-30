"use strict";
// Everything lives in its own scope: app.js has functions with the same names
// (renderAudio...), and a clash silently replaced them. Only openEditor is shared.
(() => {
// Clip editor: trim, audio mix, text and image layers, export as MP4 or GIF
// (save next to the clip, or copy to the clipboard). Uses app.js helpers.
// Nothing here touches recording; the export runs FFmpeg (see src/editor.rs).
//
// Kept light on purpose: the preview canvas is sized to the screen (not the
// clip) and only redrawn when something on it changes; per-frame work is the
// playhead and the time label. Audio plays from decoded buffers started in step
// with the video, never by seeking media elements.

const FONTS = [
  ["Segoe UI", "Clean"], ["Impact", "Meme"], ["Bahnschrift", "Gamer"], ["Arial Black", "Bold"],
  ["Comic Sans MS", "Fun"], ["Georgia", "Classy"], ["Segoe Script", "Handwritten"], ["Consolas", "Code"],
  ["Segoe UI Black", "Heavy"], ["Trebuchet MS", "Friendly"], ["Verdana", "Wide"], ["Tahoma", "Compact"],
  ["Calibri", "Soft"], ["Cambria", "Book"], ["Times New Roman", "Serif"], ["Palatino Linotype", "Elegant"],
  ["Courier New", "Typewriter"], ["Lucida Console", "Terminal"], ["Franklin Gothic Medium", "News"], ["Ink Free", "Marker"],
  ["Segoe Print", "Pen"], ["Gabriola", "Fancy"], ["Candara", "Light"], ["Constantia", "Warm"],
];
/// Fonts that come with Archy (ui/fonts, @font-face in hybrid.css): [family, what it suits].
const GAME_FONTS = [
  ["Montserrat", "Captions"],
  ["Anton", "Big caption"],
  ["Bebas Neue", "Tall"],
  ["Bangers", "Comic"],
  ["Lilita One", "Mobile game"],
  ["Luckiest Guy", "Cartoon"],
  ["Titan One", "Chunky"],
  ["Bungee", "Arcade sign"],
  ["Press Start 2P", "Pixel"],
  ["VT323", "Old terminal"],
  ["Orbitron", "Sci-fi"],
  ["Audiowide", "Racing"],
  ["Russo One", "Esports"],
  ["Black Ops One", "Army"],
  ["Permanent Marker", "Marker pen"],
];
/// The ones drawn at a single weight: bold makes no difference to them.
const ONE_WEIGHT = new Set(GAME_FONTS.map(([f]) => f).filter((f) => f !== "Montserrat" && f !== "Orbitron"));
const COLORS = ["#FFFFFF", "#FFE14D", "#4D8DFF", "#FF5C5C", "#5CFF8F", "#000000"];
const GIF_SIZES = [[320, "Small"], [480, "Medium"], [640, "Large"]];
const TRACK_INFO = {
  Everything: "Everything you heard: the game, your friends, your mic and other apps.",
  Game: "Only the game's sound.",
  Discord: "Only Discord: your friends' voices.",
  Microphone: "Only your microphone: your voice.",
};

let ed = null; // the open edit
let nextId = 1;

const fmt = (s, dec = 1) => {
  s = Math.max(0, s);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(dec).padStart(3 + dec, "0")}`;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/// Which track holds everything you heard. Clips from before track names were
/// stored say "Track N"; their track 1 is "Everything" with the default settings.
const everythingTrack = (tracks) => { const i = tracks.indexOf("Everything"); return i < 0 && tracks[0] === "Track 1" ? 0 : i; };

// ---------- drawing (clip coordinates: W x H = the clip's size) ----------
const measure = document.createElement("canvas").getContext("2d");

function textFont(it, H) { return `${it.italic ? "italic " : ""}${it.bold === false ? 400 : 700} ${Math.round(it.size * H)}px "${it.font}"`; }

/// Size of an item in clip pixels.
/// What is drawn for a text item: captions can carry the speaker's name.
function shownText(it) {
  let s = it.upper ? it.text.toUpperCase() : it.text;
  if (it.cap && ed?.cap.label) { const n = ed.cap.spk[it.speaker]?.name || `User ${it.speaker + 1}`; s = `${n}: ${it.text}`; }
  return it._frac != null && it._frac < 1 ? s.slice(0, Math.ceil(s.length * it._frac)) : s;
}

function itemSize(it, W, H) {
  if (it.kind === "cover") return [it.w * W, it.h * H];
  if (it.kind === "image" || it.kind === "video") {
    const w = it.w * W;
    return [w, w / it.aspect];
  }
  measure.font = textFont(it, H);
  measure.letterSpacing = `${it.size * H * (it.spacing || 0)}px`;
  const lines = shownText(it).split("\n");
  const px = it.size * H;
  const width = Math.max(...lines.map((l) => measure.measureText(l).width), px * 0.5);
  return [width + px * 0.3, px * 1.15 * (it.lineGap || 1) * lines.length];
}

// ---------- animations (in / out / loop) ----------
const EASE = {
  linear: (x) => x,
  smooth: (x) => 1 - Math.pow(1 - x, 3),
  inout: (x) => (x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2),
  back: (x) => { const c = 2.70158; return 1 + c * Math.pow(x - 1, 3) + 1.70158 * Math.pow(x - 1, 2); },
  elastic: (x) => (x === 0 || x === 1 ? x : Math.pow(2, -10 * x) * Math.sin((x * 10 - 0.75) * (2 * Math.PI / 3)) + 1),
  bounce: (x) => { const n = 7.5625, d = 2.75; if (x < 1 / d) return n * x * x; if (x < 2 / d) return n * (x -= 1.5 / d) * x + 0.75; if (x < 2.5 / d) return n * (x -= 2.25 / d) * x + 0.9375; return n * (x -= 2.625 / d) * x + 0.984375; },
};
const AN_IN = [["none", "None"], ["fade", "Fade"], ["slideL", "Slide from left"], ["slideR", "Slide from right"], ["slideU", "Slide up"], ["slideD", "Slide down"],
  ["pop", "Pop"], ["spin", "Spin"], ["blur", "Blur"], ["type", "Typewriter"],
  ["zoomIn", "Zoom in"], ["zoomOut", "Zoom out"], ["flipX", "Flip across"], ["flipY", "Flip down"], ["drop", "Drop"], ["rise", "Rise"],
  ["swing", "Swing"], ["bounce", "Bounce"], ["glitch", "Glitch"], ["whip", "Whip"], ["stretch", "Stretch"], ["skew", "Skew"], ["roll", "Roll"], ["flash", "Flash"], ["tilt", "Tilt"], ["jello", "Jelly"],
  ["swirl", "Swirl"], ["whirl", "Whirl zoom"], ["slam", "Slam"], ["punch", "Punch"], ["rubber", "Rubber"], ["shake", "Shake"], ["twist", "Twist"], ["slideBlur", "Slide blur"],
  ["dolly", "Dolly"], ["shutter", "Shutter"], ["cinematic", "Cinematic"], ["fall", "Fall"], ["beat", "Heartbeat"], ["strobe", "Strobe"], ["ghost", "Ghost"], ["stomp", "Stomp"],
  ["pendulum", "Pendulum"], ["wobble", "Wobble"],
  ["zoomBlur", "Zoom blur"], ["land", "Land"], ["spring", "Spring"], ["unfold", "Unfold"], ["curtain", "Curtain"], ["diagL", "Diagonal in"], ["diagR", "Diagonal back"],
  ["cornerSpin", "Corner spin"], ["flipBack", "Flip back"], ["tornado", "Tornado"], ["springL", "Spring slide"], ["springU", "Spring rise"], ["vhs", "VHS"],
  ["flicker", "Neon flicker"], ["mosaic", "Mosaic"], ["dizzy", "Dizzy"], ["lightspeed", "Light speed"], ["drift", "Drift"], ["squash", "Squash"],
  ["tada", "Tada"], ["rotateIn", "Rotate in"], ["grow", "Grow"], ["shrink", "Shrink"], ["heatwave", "Heat wave"], ["glow", "Glow"], ["ripple", "Ripple"],
  ["slinky", "Slinky"], ["snap", "Snap"], ["fan", "Fan"], ["cannon", "Cannon"], ["scatter", "Scatter"], ["hinge", "Hinge"], ["vortex", "Vortex"],
  ["peek", "Peek"], ["gravity", "Gravity"], ["bloom", "Bloom"], ["static", "Static"], ["zigzag", "Zigzag"], ["trampoline", "Trampoline"]];
const AN_EASE = [["smooth", "Smooth"], ["inout", "In-out"], ["linear", "Linear"], ["back", "Overshoot"], ["elastic", "Elastic"], ["bounce", "Bounce"]];
const AN_DEFAULT = { in: "none", out: "none", inDur: 0.6, outDur: 0.6, inDelay: 0, outDelay: 0, ease: "smooth", dist: 30, loop: "none", speed: 1, strength: 50 };
/// An item's animation with defaults filled in. Older projects stored one `delay` (the start delay).
const anOf = (it) => {
  const a = { ...AN_DEFAULT, ...(it.an || {}), loop: "none" };   // "While it shows" is retired: old projects stop looping
  if (it.an && it.an.inDelay === undefined && it.an.delay) a.inDelay = it.an.delay;
  return a;
};
const hasAnim = (it) => !!it.an && (it.an.in !== "none" || it.an.out !== "none");
/// Steady pseudo-random number in 0..1 for a step number (glitch jitter): same input, same output.
const noise = (n) => { const x = Math.sin(n * 12.9898) * 43758.5453; return x - Math.floor(x); };
const NO_STATE = { op: 1, tx: 0, ty: 0, sc: 1, rt: 0, bl: 0, type: 1, sx: 1, sy: 1, sk: 0, br: 1 };

/// Where an animated thing is `lt` seconds after it appears (of `len` shown): offset, scale, turn, flip, skew, fade, blur, brightness, typed fraction.
function animState(o, lt, len, W) {
  const s = { ...NO_STATE };
  const D = (o.dist / 100) * W, ease = EASE[o.ease] || EASE.smooth;
  // e runs 0 (not there yet) to 1 (settled); the End animation plays the same move backwards.
  const apply = (kind, e) => {
    const r = 1 - e;
    if (kind === "fade") s.op *= e;
    else if (kind === "slideL") s.tx -= r * D;
    else if (kind === "slideR") s.tx += r * D;
    else if (kind === "slideU") s.ty += r * D * 0.56;
    else if (kind === "slideD") s.ty -= r * D * 0.56;
    else if (kind === "pop") { s.sc *= 0.3 + 0.7 * e; s.op *= Math.min(1, e * 2); }
    else if (kind === "spin") { s.rt -= r * Math.PI; s.sc *= 0.4 + 0.6 * e; s.op *= e; }
    else if (kind === "blur") { s.bl = 14 * r; s.op *= 0.4 + 0.6 * e; }
    else if (kind === "type") s.type = e;
    else if (kind === "zoomIn") { s.sc *= 1 + 0.9 * r; s.op *= Math.min(1, e * 2); }
    else if (kind === "zoomOut") { s.sc *= 0.25 + 0.75 * e; s.op *= Math.min(1, e * 2); }
    else if (kind === "flipX") { s.sx *= Math.max(0.001, Math.abs(Math.cos(r * Math.PI / 2))); s.op *= Math.min(1, e * 3); }
    else if (kind === "flipY") { s.sy *= Math.max(0.001, Math.abs(Math.cos(r * Math.PI / 2))); s.op *= Math.min(1, e * 3); }
    else if (kind === "drop") { s.ty -= r * D * 1.4; s.op *= Math.min(1, e * 4); }
    else if (kind === "rise") { s.ty += r * D * 0.8; s.op *= e; }
    else if (kind === "swing") { s.rt += r * 0.7 * Math.sin(r * 9); s.op *= Math.min(1, e * 3); }
    else if (kind === "bounce") { s.sc *= EASE.bounce(e); s.op *= Math.min(1, e * 4); }
    else if (kind === "glitch") { const n = noise(Math.floor(lt * 30) + 1); s.tx += (n - 0.5) * D * r; s.op *= n > 0.25 || r < 0.1 ? 1 - r * 0.5 : 0.2; s.sx *= 1 + r * (n - 0.5) * 0.6; }
    else if (kind === "whip") { s.tx -= r * D * 3; s.bl = 20 * r; s.sx *= 1 + r * 0.8; }
    else if (kind === "stretch") { s.sx *= 1 + r * 1.2; s.sy *= Math.max(0.05, 1 - r * 0.9); s.op *= e; }
    else if (kind === "skew") { s.sk -= r * 0.8; s.tx -= r * D * 0.7; s.op *= e; }
    else if (kind === "roll") { s.tx -= r * D * 1.5; s.rt -= r * Math.PI * 2; s.op *= Math.min(1, e * 3); }
    else if (kind === "flash") { s.br = 1 + r * 5; s.op *= Math.min(1, e * 6); }
    else if (kind === "tilt") { s.rt += r * 0.5; s.ty += r * D * 0.3; s.op *= e; }
    else if (kind === "swirl") { s.rt -= r * Math.PI * 2; s.sc *= e; s.op *= Math.min(1, e * 2); }
    else if (kind === "whirl") { s.sc *= 1 + 1.5 * r; s.rt += r * Math.PI * 0.6; s.op *= Math.min(1, e * 2); s.bl = 8 * r; }
    else if (kind === "slam") { s.sc *= 1 + 2.2 * r; s.br = 1 + r * 1.5; s.op *= Math.min(1, e * 5); }
    else if (kind === "punch") { s.sc *= Math.max(0.01, 0.2 + 0.8 * EASE.back(e)); s.op *= Math.min(1, e * 4); }
    else if (kind === "rubber") { s.sx *= 1 - r * 0.7 * Math.cos(r * 12); s.sy *= 1 + r * 0.5 * Math.cos(r * 12); s.op *= Math.min(1, e * 4); }
    else if (kind === "shake") { s.tx += Math.sin(r * 40) * D * 0.12 * r; s.op *= Math.min(1, e * 4); }
    else if (kind === "twist") { s.rt -= r * 0.9; s.sk += r * 0.5; s.sc *= 0.6 + 0.4 * e; s.op *= e; }
    else if (kind === "slideBlur") { s.tx -= r * D * 1.2; s.bl = 16 * r; s.op *= Math.min(1, e * 3); }
    else if (kind === "dolly") { s.sc *= 0.6 + 0.4 * e; s.ty += r * D * 0.4; s.bl = 8 * r; s.op *= e; }
    else if (kind === "shutter") { s.sy *= Math.max(0.02, e); s.op *= Math.min(1, e * 3); }
    else if (kind === "cinematic") { s.sc *= 1 + 0.18 * r; s.bl = 6 * r; s.op *= e; }
    else if (kind === "fall") { s.ty -= r * D * 1.2; s.rt += r * 0.6; s.op *= Math.min(1, e * 4); }
    else if (kind === "beat") { s.sc *= 1 + r * 0.4 * Math.sin(r * Math.PI * 3); s.op *= Math.min(1, e * 4); }
    else if (kind === "strobe") { if (r > 0.04) s.op *= Math.floor(r * 8) % 2 === 0 ? 1 : 0.1; }
    else if (kind === "ghost") { s.op *= e * (0.6 + 0.4 * Math.sin(r * 20)); s.bl = 6 * r; }
    else if (kind === "stomp") { s.ty -= r * D * 0.9; s.sy *= 1 + r * 0.6; s.sx *= 1 - r * 0.2; s.op *= Math.min(1, e * 4); }
    else if (kind === "pendulum") { s.rt += r * 0.9 * Math.cos(r * 6); s.op *= Math.min(1, e * 4); }
    else if (kind === "wobble") { s.rt += r * 0.3 * Math.sin(r * 20); s.sx *= 1 + r * 0.15 * Math.sin(r * 20); s.op *= Math.min(1, e * 4); }
    else if (kind === "jello") { s.sx *= 1 + r * 0.5 * Math.sin(r * 14); s.sy *= 1 - r * 0.4 * Math.sin(r * 14); s.op *= Math.min(1, e * 3); }
    else if (kind === "zoomBlur") { s.sc *= 1 + 0.5 * r; s.bl = 18 * r; s.op *= Math.min(1, e * 2); }
    else if (kind === "land") { s.ty -= (1 - EASE.bounce(e)) * D * 0.9; s.op *= Math.min(1, e * 5); }
    else if (kind === "spring") { s.sc *= Math.max(0.01, EASE.elastic(e)); s.op *= Math.min(1, e * 4); }
    else if (kind === "unfold") { s.sy *= Math.max(0.02, e); s.sx *= 0.6 + 0.4 * e; s.op *= Math.min(1, e * 2); }
    else if (kind === "curtain") { s.sx *= Math.max(0.02, e); s.op *= Math.min(1, e * 3); }
    else if (kind === "diagL") { s.tx -= r * D; s.ty += r * D * 0.56; s.op *= Math.min(1, e * 3); }
    else if (kind === "diagR") { s.tx += r * D; s.ty -= r * D * 0.56; s.op *= Math.min(1, e * 3); }
    else if (kind === "cornerSpin") { s.rt += r * Math.PI * 0.5; s.tx -= r * D * 0.5; s.ty += r * D * 0.3; s.op *= e; }
    else if (kind === "flipBack") { s.sx *= Math.max(0.001, Math.abs(Math.cos(r * Math.PI))); s.op *= Math.min(1, e * 3); }
    else if (kind === "tornado") { s.rt += r * Math.PI * 4; s.sc *= Math.max(0.01, e); s.bl = 6 * r; s.op *= Math.min(1, e * 2); }
    else if (kind === "springL") { s.tx -= r * D * Math.cos(r * 10); s.op *= Math.min(1, e * 6); }
    else if (kind === "springU") { s.ty += r * D * 0.56 * Math.cos(r * 10); s.op *= Math.min(1, e * 6); }
    else if (kind === "vhs") { const n = noise(Math.floor(lt * 24) + 7); s.tx += (n - 0.5) * D * 0.3 * r; s.br = 1 + r * 0.5 * n; s.sy *= 1 + r * (n - 0.5) * 0.3; s.op *= 1 - r * 0.4 * (1 - n); }
    else if (kind === "flicker") { if (r > 0.04) s.op *= noise(Math.floor(lt * 20) + 3) > 0.4 ? 1 : 0.15; s.br = 1 + r * 0.8; }
    else if (kind === "mosaic") { s.bl = 10 * r; s.br = 1 + 0.3 * r; s.sc *= 1 + 0.05 * r; s.op *= 0.3 + 0.7 * e; }
    else if (kind === "dizzy") { s.rt += Math.sin(r * 18) * r * 0.5; s.sc *= 0.8 + 0.2 * e; s.op *= Math.min(1, e * 3); }
    else if (kind === "lightspeed") { s.tx -= r * D * 4; s.sx *= 1 + r * 3; s.bl = 24 * r; s.op *= Math.min(1, e * 3); }
    else if (kind === "drift") { s.tx += r * D * 0.25; s.ty -= r * D * 0.1; s.bl = 4 * r; s.op *= e; }
    else if (kind === "squash") { s.sy *= 1 - 0.6 * r * Math.abs(Math.sin(r * 8)); s.sx *= 1 + 0.3 * r * Math.abs(Math.sin(r * 8)); s.op *= Math.min(1, e * 4); }
    else if (kind === "tada") { s.sc *= 0.9 + 0.1 * e; s.rt += Math.sin(r * 24) * 0.15 * r; s.op *= Math.min(1, e * 4); }
    else if (kind === "rotateIn") { s.rt -= r * Math.PI / 2; s.op *= e; }
    else if (kind === "grow") { s.sc *= Math.max(0.01, e); }
    else if (kind === "shrink") { s.sc *= 1 + 3 * r; s.op *= Math.min(1, e * 3); }
    else if (kind === "heatwave") { s.rt += Math.sin(r * 30) * 0.03 * r; s.sx *= 1 + Math.sin(r * 30) * 0.05 * r; s.bl = 5 * r; s.op *= e; }
    else if (kind === "glow") { s.br = 1 + r * 2; s.bl = 10 * r; s.op *= e; }
    else if (kind === "ripple") { s.sc *= 1 + 0.1 * r * Math.sin(r * 25); s.op *= e; }
    else if (kind === "slinky") { s.ty -= D * 0.5 * r; s.sy *= 1 + 0.4 * r * Math.sin(r * 14); s.op *= Math.min(1, e * 4); }
    else if (kind === "snap") { s.sc *= 1 + 0.3 * r; s.rt += 0.15 * r; s.op *= Math.min(1, e * 6); }
    else if (kind === "fan") { s.rt -= r * 1.2; s.tx -= r * D * 0.3; s.ty += r * D * 0.3; s.sc *= 0.5 + 0.5 * e; s.op *= Math.min(1, e * 3); }
    else if (kind === "cannon") { s.tx -= r * D * 2; s.ty += r * D * 1.2; s.sc *= 0.4 + 0.6 * e; s.rt -= r * 3; s.op *= Math.min(1, e * 4); }
    else if (kind === "scatter") { const n = noise(Math.floor(lt * 30) + 11); s.tx += (n - 0.5) * D * 1.4 * r; s.ty += (noise(n * 31) - 0.5) * D * 0.8 * r; s.rt += (n - 0.5) * 2 * r; s.op *= e; }
    else if (kind === "hinge") { s.rt += r * 0.9 * Math.cos(r * 5); s.ty += r * D * 0.4; s.op *= Math.min(1, e * 3); }
    else if (kind === "vortex") { const a = r * Math.PI * 3; s.tx += Math.cos(a) * r * D * 0.6; s.ty += Math.sin(a) * r * D * 0.4; s.rt += a; s.sc *= Math.max(0.01, e); s.op *= Math.min(1, e * 3); }
    else if (kind === "peek") { s.ty += r * D * 0.56; s.sy *= 1 - 0.1 * r; s.op *= Math.min(1, e * 6); }
    else if (kind === "gravity") { s.ty -= r * r * D * 1.6; s.op *= Math.min(1, e * 5); }
    else if (kind === "bloom") { s.sc *= Math.max(0.01, EASE.back(e)); s.rt -= r * 0.5; s.br = 1 + r * 0.8; s.op *= Math.min(1, e * 3); }
    else if (kind === "static") { const n = noise(Math.floor(lt * 30) + 5); s.op *= r > 0.04 && n < r ? 0.1 : 1; s.br = 1 + r * 0.6 * n; s.tx += (n - 0.5) * D * 0.05 * r; }
    else if (kind === "zigzag") { s.tx -= r * D * 0.8; s.ty += Math.sin(r * 14) * r * D * 0.2; s.op *= Math.min(1, e * 4); }
    else if (kind === "trampoline") { s.ty -= Math.abs(Math.sin(r * 10)) * r * D * 0.5; s.sy *= 1 + 0.1 * r * Math.sin(r * 10); s.op *= Math.min(1, e * 6); }
  };
  // Start animation: waits `inDelay`, then plays for `inDur`. End animation: finishes `outDelay`
  // before the item goes away, and lasts `outDur`.
  const inT = lt - o.inDelay;
  if (o.in !== "none") {
    if (inT < 0) apply(o.in, 0);
    else if (inT < o.inDur) apply(o.in, ease(inT / o.inDur));
  }
  const rem = len - lt - o.outDelay;
  if (o.out !== "none" && rem < o.outDur) apply(o.out, 1 - ease(Math.min(1, (o.outDur - rem) / o.outDur)));
  if (o.loop !== "none") {
    const k = o.strength / 50, ph = lt * o.speed * Math.PI * 2;
    if (o.loop === "pulse") s.sc *= 1 + 0.12 * k * Math.sin(ph);
    else if (o.loop === "float") s.ty += Math.sin(ph) * W * 0.04 * k;
    else if (o.loop === "wiggle") s.rt += Math.sin(ph * 1.5) * 0.35 * k;
    else if (o.loop === "spin") s.rt += lt * o.speed * Math.PI * k;
    else if (o.loop === "shake") s.tx += Math.sin(ph * 8) * W * 0.016 * k;
    else if (o.loop === "blink") s.op *= 0.45 + 0.55 * (0.5 + 0.5 * Math.cos(ph));
    else if (o.loop === "heartbeat") { const b = Math.pow(Math.max(0, Math.sin(ph)), 8) + Math.pow(Math.max(0, Math.sin(ph - 0.9)), 8) * 0.6; s.sc *= 1 + 0.16 * k * b; }
    else if (o.loop === "swing") s.rt += Math.sin(ph) * 0.4 * k;
    else if (o.loop === "bounce") s.ty -= Math.abs(Math.sin(ph / 2)) * W * 0.05 * k;
    else if (o.loop === "jelly") { s.sx *= 1 + 0.1 * k * Math.sin(ph * 1.6); s.sy *= 1 - 0.1 * k * Math.sin(ph * 1.6); }
    else if (o.loop === "glitch") { const n = noise(Math.floor(lt * o.speed * 12)); if (n > 0.72) { s.tx += (n - 0.85) * W * 0.12 * k; s.op *= 0.6; s.sx *= 1 + (n - 0.85) * 0.5; } }
    else if (o.loop === "flash") s.br *= 1 + 0.8 * k * Math.pow(Math.max(0, Math.sin(ph)), 6);
    else if (o.loop === "breathe") { const b = Math.sin(ph / 2); s.sc *= 1 + 0.06 * k * b; s.op *= 0.85 + 0.15 * (0.5 + 0.5 * b); }
    else if (o.loop === "orbit") { s.tx += Math.cos(ph) * W * 0.02 * k; s.ty += Math.sin(ph) * W * 0.02 * k; }
  }
  return s;
}

/// Folds an item's keyframes (opacity, size, turn, depth, tilt) at `lt` seconds into its state `st`.
function applyKeyLook(st, it, lt) {
  const k = Clips.kfLook(it.kf, lt + (it.kind === "video" ? 0 : it.offset || 0));   // a range export that starts part-way into the item keeps its keys in step
  st.op *= k.op; st.sc *= k.sc; st.rt += k.rt; st.sx *= k.sx; st.sy *= k.sy;
  return st;
}

/// Draws an item with its rotation and (when `t` is given) its animation.
function drawItem(ctx, it, W, H, t) {
  if (t != null && it.hl && it.kind === "text" && it._hlw == null) it = { ...it, _hlw: Clips.wordAt(it.text, t - it.start, it.end - it.start) };
  const keyed = t != null && !!it.kf?.length;
  const animated = t != null && hasAnim(it);
  if (!animated && !keyed && !it.rot) { drawItemRaw(ctx, it, W, H); return; }
  const st = animated ? animState(anOf(it), t - it.start, it.end - it.start, W) : { ...NO_STATE };
  if (keyed) applyKeyLook(st, it, t - it.start);
  const cx = it.x * W, cy = it.y * H;
  ctx.save();
  ctx.globalAlpha *= Math.max(0, Math.min(1, st.op));
  if (st.bl > 0.2 || st.br !== 1) ctx.filter = `${st.bl > 0.2 ? `blur(${st.bl}px)` : ""} ${st.br !== 1 ? `brightness(${st.br})` : ""}`.trim();
  ctx.translate(cx + st.tx, cy + st.ty);
  ctx.rotate(st.rt + ((it.rot || 0) * Math.PI) / 180);
  if (st.sk) ctx.transform(1, 0, st.sk, 1, 0, 0);
  ctx.scale(st.sc * st.sx, st.sc * st.sy);
  ctx.translate(-cx, -cy);
  drawItemRaw(ctx, st.type < 1 && it.kind === "text" ? { ...it, _frac: st.type } : it, W, H);
  ctx.restore();
}

/// A mask hides part of a picture without touching its pixels: only the shape (or, inverted, everything but it) shows.
const MASK_SHAPES = [["rect", "Box"], ["round", "Rounded"], ["circle", "Circle"]];
const MASK_DEFAULT = { shape: "round", l: 0.1, t: 0.1, r: 0.1, b: 0.1, round: 0.4, invert: false };
function clipMask(ctx, m, x, y, w, h) {
  const l = x + w * m.l, t = y + h * m.t, rr = x + w - w * m.r, bb = y + h - h * m.b;
  const bw = rr - l, bh = bb - t;
  const p = new Path2D();
  if (bw > 1 && bh > 1) {
    if (m.shape === "circle") p.ellipse((l + rr) / 2, (t + bb) / 2, bw / 2, bh / 2, 0, 0, Math.PI * 2);
    else p.roundRect(l, t, bw, bh, m.shape === "round" ? (m.round || 0) * Math.min(bw, bh) / 2 : 0);
  }
  if (m.invert) { p.rect(x, y, w, h); ctx.clip(p, "evenodd"); } else ctx.clip(p);
}
function drawItemRaw(ctx, it, W, H) {
  const cx = it.x * W, cy = it.y * H;
  if (it.kind === "image" || it.kind === "video") {
    const [w, h] = itemSize(it, W, H);
    const src = it.kind === "video" ? it.el : it.img;
    // A video with no frame yet shows as an outline, so it can still be placed.
    if (it.kind === "video" && it.el.readyState < 2) { ctx.strokeStyle = "#B8F5D2"; ctx.lineWidth = 2; ctx.strokeRect(cx - w / 2, cy - h / 2, w, h); return; }
    ctx.save();
    if (it.opacity != null) ctx.globalAlpha *= it.opacity;
    if (it.mask) clipMask(ctx, it.mask, cx - w / 2, cy - h / 2, w, h);
    ctx.drawImage(src, cx - w / 2, cy - h / 2, w, h);
    ctx.restore();
    return;
  }
  const px = it.size * H;
  const lines = shownText(it).split("\n");
  const lh = px * 1.15 * (it.lineGap || 1);
  ctx.save();
  ctx.font = textFont(it, H);
  ctx.letterSpacing = `${px * (it.spacing || 0)}px`;
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  if (it.opacity != null) ctx.globalAlpha *= it.opacity;
  const [bw, bh] = itemSize(it, W, H);
  const align = it.align || "center";
  const ax = align === "left" ? cx - bw / 2 + px * 0.15 : align === "right" ? cx + bw / 2 - px * 0.15 : cx;
  ctx.textAlign = align;
  if (it.bg) {                                   // a coloured box behind the words
    ctx.fillStyle = it.bg;
    ctx.beginPath();
    ctx.roundRect(cx - bw / 2 - px * 0.1, cy - bh / 2 - px * 0.05, bw + px * 0.2, bh + px * 0.1, px * 0.18);
    ctx.fill();
  }
  lines.forEach((line, i) => {
    const y = cy - (lh * lines.length) / 2 + lh * (i + 0.5);
    if (it.outline) {
      ctx.strokeStyle = it.outlineColor || (it.color === "#000000" ? "#FFFFFF" : "#000000");
      ctx.lineWidth = Math.max(2, px * (it.outlineW ?? 0.14));
      ctx.strokeText(line, ax, y);
    }
    if (it.shadow) { ctx.shadowColor = "rgba(0,0,0,.8)"; ctx.shadowBlur = px * 0.12; ctx.shadowOffsetX = px * 0.05; ctx.shadowOffsetY = px * 0.05; }
    ctx.fillStyle = it.color;
    ctx.fillText(line, ax, y);
    ctx.shadowColor = "transparent";
  });
  if (it.hl && it._hlw != null && it._hlw >= 0) drawHighlight(ctx, it, lines, ax, cy, lh, align);
  ctx.restore();
}

/// Word-by-word highlight: draws the word being said again in the highlight colour over the plain line.
function drawHighlight(ctx, it, lines, ax, cy, lh, align) {
  const spoken = (it.text.match(/\S+/g) || []).length;
  let want = it._hlw, seen = 0;
  for (const line of lines) seen += (line.match(/\S+/g) || []).length;
  if (seen < spoken) return;                   // typed out so far: the word being said may not be on screen yet, so no highlight
  want += seen - spoken;                       // a speaker label in front adds words that aren't timed
  let idx = 0;
  ctx.textAlign = "left";
  ctx.fillStyle = it.hl;
  ctx.shadowColor = "transparent";
  lines.forEach((line, i) => {
    for (const m of line.matchAll(/\S+/g)) {
      if (idx++ !== want) continue;
      const w = ctx.measureText(line).width;
      const x0 = align === "left" ? ax : align === "right" ? ax - w : ax - w / 2;
      const y = cy - (lh * lines.length) / 2 + lh * (i + 0.5);
      const x = x0 + ctx.measureText(line.slice(0, m.index)).width;
      if (it.outline) { ctx.strokeStyle = it.outlineColor || "#000000"; ctx.lineWidth = Math.max(2, it.size * ctx.canvas.height * (it.outlineW ?? 0.14)); ctx.strokeText(m[0], x, y); }
      ctx.fillText(m[0], x, y);
    }
  });
}

/// Bottom layer first: video tracks, then image tracks, then text tracks (track 1 lowest).
/// Sounds aren't drawn, so they're not in it.
/// An item you moved in the stack (Layer buttons) keeps its own place (`z`); the rest sit above them in the usual order.
function drawOrder() {
  const vis = ed.items.filter((it) => it.kind !== "audio");
  const top = vis.reduce((m, it) => (it.z != null ? Math.max(m, it.z) : m), -1) + 1;
  const rank = (it) => it.z ?? top + ({ cover: -50, video: 0, image: 10, text: 20 })[it.kind] + it.lane;
  return vis.sort((a, b) => rank(a) - rank(b) || a.start - b.start);
}

/// Moves `it` in the stack of pictures: "front", "back", "up" (one in front) or "down" (one behind).
function moveLayer(it, how) {
  const order = drawOrder();
  const i = order.indexOf(it);
  if (i < 0) return;
  order.splice(i, 1);
  const to = how === "front" ? order.length : how === "back" ? 0 : how === "up" ? Math.min(order.length, i + 1) : Math.max(0, i - 1);
  order.splice(to, 0, it);
  order.forEach((o, n) => { o.z = n; });
}

const LAYER_KIND = { video: "Video", image: "Image", text: "Text", cover: "Cover-up" };
/// What a layer is called in the stack list.
function layerName(it) {
  const own = it.kind === "text" ? (it.cap ? "Caption: " : "") + (it.text || "").trim().replace(/\s+/g, " ") : it.kind === "cover" ? it.mode : it.name;
  return `${LAYER_KIND[it.kind]}${own ? ` · ${own.length > 24 ? own.slice(0, 23) + "…" : own}` : ""}`;
}

/// Puts `it` in front of / behind the others ("front", "up", "down", "back"), as one undo step.
function layerMove(it, how) {
  const order = drawOrder(), i = order.indexOf(it);
  const edge = (how === "front" || how === "up") ? i === order.length - 1 : i === 0;
  if (i < 0 || edge) { toast(how === "front" || how === "up" ? "Already in front" : "Already at the back"); return; }
  snap();
  moveLayer(it, how);
  ed.dirty = true; ed.lastT = -1;
  renderLanes(); renderProps();
}

/// Layer list for the picture: front on top. Click picks a layer, drag one to a new place, or use the step buttons.
function layerPanel(it) {
  const order = drawOrder(), n = order.length;
  const go = (how, label, title) => el("button", { class: "btn", text: label, title, onclick: () => layerMove(it, how) });
  const rows = order.slice().reverse().map((o) => el("div", {
    class: "ed-layer" + (o === it ? " on" : ""), draggable: "true", "data-id": String(o.id),
    title: "Click to pick it. Drag to move it in front of or behind the others.",
    onclick: () => select(o.id),
    ondragstart: (e) => { e.dataTransfer.setData("text/plain", String(o.id)); e.dataTransfer.effectAllowed = "move"; },
    ondragover: (e) => { e.preventDefault(); e.currentTarget.classList.add("over"); },
    ondragleave: (e) => e.currentTarget.classList.remove("over"),
    ondrop: (e) => {
      e.preventDefault();
      const from = ed.items.find((x) => String(x.id) === e.dataTransfer.getData("text/plain"));
      if (!from || from === o) return;
      snap();
      const list = drawOrder();
      list.splice(list.indexOf(from), 1);
      list.splice(list.indexOf(o) + (list.indexOf(o) >= 0 && order.indexOf(from) < order.indexOf(o) ? 1 : 0), 0, from);
      list.forEach((x, k) => { x.z = k; });
      ed.dirty = true; ed.lastT = -1;
      renderLanes(); renderProps();
    } }, el("span", { class: "ed-layer-n", text: String(order.indexOf(o) + 1) }), el("span", { class: "ed-layer-name", text: layerName(o) })));
  return el("div", { class: "ed-colorrow ed-layers" },
    el("span", { class: "ed-note", text: `Layer ${order.indexOf(it) + 1} of ${n} (higher = in front of the others)` }),
    el("div", { class: "ed-row" },
      go("front", "To front", "In front of everything (Ctrl+Shift+])"), go("up", "Forward", "One step in front (Ctrl+])"),
      go("down", "Backward", "One step behind (Ctrl+[)"), go("back", "To back", "Behind everything (Ctrl+Shift+[)")),
    n > 1 ? el("div", { class: "ed-layer-list", role: "list" }, ...rows) : null);
}

const shownAt = (it, t) => t >= it.start && t < it.end;

// ---------- open / close ----------
async function openEditor(clip, opts = {}) {
  let ready = false;
  try { ready = await invoke("editor_ready"); } catch {}
  if (!ready) { toast("The editor's video tools aren't installed yet. Update or reinstall Archy to get them."); return; }
  let info;
  try { info = await invoke("clip_info", { path: clip.path }); }
  catch (e) {
    toast(String(e));
    // A clip that won't open is often just damaged (crash, power cut): offer a repaired copy.
    if (clip.path && !opts.noRepairOffer && window.repairClipOffer) window.repairClipOffer({ path: clip.path, name: clip.name || "this clip" });
    return;
  }
  if (!$("#player").hidden) closePlayer();
  const ev = everythingTrack(info.tracks);
  ed = {
    clip, info, ev,
    // Mixer: main = master fader; sep/mute = one strip per source.
    main: 100, mmute: false,
    sep: info.tracks.map(() => 100),
    mute: info.tracks.map(() => false),
    solo: -1,
    // false: the clip's Everything track plays. true: the separate sources are mixed instead. Only the user (or the first touch of a source strip, with a notice) changes it; it never flips back by itself.
    mixSources: false,
    items: [], lanes: { text: 1, image: 1, video: 1, audio: 1, cover: 1 }, audioLanes: [], media: [], selected: null,
    cam: Clips.camNew(), camView: true, censor: { on: false, beep: true, skip: new Set() }, bleepPreview: true, audioFx: { denoise: false, normalize: false, duck: false, fill: "" }, format: opts.format || "mp4", formats: [opts.format || "mp4"], gifWidth: 480, gifFps: 15,
    // Shape of the result: "original" or a crop like "9:16"; where the frame sits.
    aspect: "original", cropView: false, reframe: { on: false, path: [] }, multi: new Set(), cropX: 0.5, cropY: 0.5, free: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 },
    quietSpeed: false, range: null, userMarks: [], loop: false, noSnap: false, shuttle: 0, undo: [], redo: [], showAim: true, aimAsk: false, aimSig: "",
    // Multi-clip timeline: every clip is a real, separate piece (see clips.js). One clock (t) drives everything.
    clips: [{
      id: 1, media: { isRec: true, path: clip.path, info, name: clip.name }, name: Clips.niceName(clip.name),
      in: 0, out: info.duration, mediaLen: info.duration, start: 0, speed: 1, zoom: 1, fit: "fit",
      vol: 100, mute: false, tr: null,
    }],
    nextClipId: 2, selClip: null, total: info.duration, t: 0, playing: false,
    pool: new Map(), gapAt: 0, snapOff: false, snapClips: false, carry: localStorage.getItem("archy.editor.carry") !== "0", snapHead: true, center: false, headGrab: false, clipTab: "video", fxKey: "", volFor: null, axisMin: 0, pad: 0, pps: 20, axisKey: "",
    audio: { ctx: null, buffers: null, gains: [], sources: [], t0: 0, at: 0 },
    cap: { voices: true, people: 0, label: true, look: "Classic", model: "parakeet110", detect: true, more: false, status: null, run: null, dl: null, spk: [], srt: false },
    // Try-on: `ghost` is a thing shown on the current frame without being on any track; `ghostPin` keeps it there until Add or Cancel.
    ghost: null, ghostPin: false, previewFirst: false,
    busy: false, dirty: true, sig: "", lastT: -1, lastLabel: "", driftAt: 0, dom: {},
  };
  buildEditor(); setWave(waveMode(), true); setThumbs(thumbsOn(), true);
  loadUserFonts();
  loadPreviewAudio();
  loadBookmarks();
  if (!localStorage.getItem("archy.editorTips2")) {
    localStorage.setItem("archy.editorTips2", "1");
    setTimeout(() => ed && toast("New in the editor: I / O export only a range, Shift+M markers, J K L, right-click a clip. Press ? for every key"), 2500);
  }
}

window.openEditor = openEditor;
window.editorOpen = () => !!ed;
window.editorBusy = () => !!ed?.busy;
window.closeEditor = () => closeEditor();
function closeEditor() {
  if (!ed) return;
  if (ed.busy) { toast("Exporting: wait for it to finish, or press Cancel export"); return; }
  stopAudio();
  document.getElementById("ver-back")?.remove();
  ed.ghost = null; ed.ghostPin = false;
  for (const it of ed.items) if (it.el) { it.el.pause(); it.el.removeAttribute("src"); it.el.load(); }
  if (ed.audio.ctx) ed.audio.ctx.close().catch(() => {});
  cancelAnimationFrame(ed.raf);
  ed.dom.camRO?.disconnect();
  clearInterval(ed.saveTimer);
  clearInterval(ed.autoTimer);
  invoke("set_editor_dirty", { dirty: false }).catch(() => {});
  ed.resize?.disconnect(); ed.dom.fit?.disconnect(); ed.dom.tlw?.disconnect();
  for (const v of [ed.dom.video, ...ed.pool.values()]) { v.pause(); v.removeAttribute("src"); v.load(); }
  ed = null;
  $("#editor").hidden = true;
  $("#editor").replaceChildren();
}

// ---------- audio ----------
/// Export/preview volumes per track. Untouched sources: play the Everything track.
/// Any source changed or muted: mix the sources instead (master scales them all).
/// A real mixer: with any source strips, Master scales the sources together and the
/// Everything track is not played. Everything alone only when it is the clip's only track.
/// Per-source settings (strips, mutes, Everything vs Separate) of a clip: its own `src`, else the edit-wide ones.
function srcOf(c) { return (c && c.src) || ed; }
/// The clip's own settings, created from the edit-wide ones the first time a source strip is changed, so split clips diverge.
function ownSrc(c) {
  if (!c) return ed;
  if (!c.src) c.src = { sep: [...ed.sep], mute: [...ed.mute], mixSources: ed.mixSources, clean: [] };
  return c.src;
}
function sourcesTouched(c) { return srcOf(c).mixSources; }
/// A source strip was used: from now on the sources are what you hear (stays until the user switches back).
function touchSource(s = ed) {
  if (s.mixSources || ed.ev < 0) return;
  s.mixSources = true;
  toast("Now playing the separate sources, not the Everything track. Switch back under Sound source");
}
/// Projects saved before the explicit switch: a touched strip meant mixing.
function legacyMix(s) { return (s.sep || []).some((v, i) => i !== ed.ev && (v !== 100 || (s.mute || [])[i])); }
function volumes(c = curClip()) {
  // Untouched sources: play Everything alone. Any source moved or muted: Everything goes
  // quiet and the sources are mixed instead (subtracting one from Everything never cancels:
  // both are separately compressed).
  // Everything holds sound no source track has (e.g. a WhatsApp call), so it plays until a source is touched.
  const s = srcOf(c), mixing = ed.ev < 0 || s.mixSources;
  return ed.info.tracks.map((_, i) => {
    if (ed.mmute) return 0;
    if (i === ed.ev) return mixing ? 0 : ed.main;
    const want = s.mute[i] ? 0 : s.sep[i];
    return mixing ? Math.round(want * ed.main / 100) : 0;
  });
}

/// Tracks whose noise is taken out in the saved video, for one clip: only separately mixed sources (the Everything track can't be cleaned apart from the game).
function cleanTracks(c = curClip()) {
  const s = srcOf(c);
  if (!s.clean || !(ed.ev < 0 || s.mixSources)) return [];
  return s.clean.map((on, i) => (on && i !== ed.ev ? i : -1)).filter((i) => i >= 0);
}

// Long sessions: decoding every track whole costs gigabytes, so only a window around the playhead is decoded.
const AUDIO_WINDOW = 120, WINDOW_MIN_CLIP = 180;

/// Loudest sample of a decoded track (every 64th sample is plenty to tell silence from sound).
function trackPeak(buf) {
  let peak = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < d.length; i += 64) { const v = Math.abs(d[i]); if (v > peak) peak = v; }
  }
  return peak;
}

/// Fail-safe: if the Everything track is silent but a source track has sound, play the sources instead of an apparently muted clip.
function pickAudibleSource(mine, buffers) {
  if (mine.mixSources || mine.ev < 0 || !buffers[mine.ev]) return;
  const peaks = buffers.map(trackPeak);
  if (!Clips.everythingSilent(peaks, mine.ev)) return;
  // The fail-safe is not an edit: keep "unsaved" as it was.
  const wasBase = mine.baseMix === mixSig(), wasSaved = mine.savedSig !== undefined && projectSig() === mine.savedSig;
  mine.mixSources = true;
  if (wasBase) mine.baseMix = mixSig();
  if (wasSaved) mine.savedSig = projectSig();
  toast("The Everything track is silent, so Archy is playing the separate sources. Switch under Sound source");
}

async function fetchAudioWindow(mine, from) {
  const windowed = mine.info.duration > WINDOW_MIN_CLIP;
  const files = await invoke("editor_tracks", { path: mine.clip.path, count: mine.info.tracks.length, from: windowed ? from : 0, len: windowed ? AUDIO_WINDOW : 0 });
  if (ed !== mine || !files.length) return false;
  const a = mine.audio;
  a.ctx ??= new AudioContext();
  const ctx = a.ctx;
  // One track that won't decode must not take the others' sound with it: it plays as silence.
  let failed = 0;
  const bad = new Set();
  const buffers = await Promise.all(files.map((f, i) =>
    fetch(fileSrc(f[0])).then((r) => r.arrayBuffer()).then((b) => ctx.decodeAudioData(b))
      .catch(() => { failed++; bad.add(i); return ctx.createBuffer(1, 1, ctx.sampleRate); })));
  if (ed !== mine) return false;
  if (failed) toast(`${failed} sound track${failed > 1 ? "s" : ""} couldn't be loaded for the preview; the rest still play`);
  if (!a.checked) {
    a.checked = true;
    if (!windowed && !bad.has(mine.ev)) pickAudibleSource(mine, buffers);
    // A whole-clip decode with a silent Microphone track: say so, so a lost mic is never a surprise at export.
    const mic = mine.info.tracks.indexOf("Microphone");
    if (!windowed && mic >= 0 && !bad.has(mic) && buffers[mic] && trackPeak(buffers[mic]) < Clips.SILENT_PEAK) toast("The Microphone track in this clip is silent: the mic was not picked up while recording");
  }
  if (!a.master) {
    a.master = ctx.createAnalyser();
    a.out = ctx.createGain();   // the bleep preview closes this for a moment
    a.master.connect(a.out);
    a.out.connect(ctx.destination);
    a.gains = buffers.map(() => { const g = ctx.createGain(); g.connect(a.master); return g; });
    // Meters tap each track before its fader, so a muted source still shows it is playing.
    a.taps = buffers.map(() => { const n = ctx.createAnalyser(); n.fftSize = 512; return n; });
    a.taps.forEach((n, i) => n.connect(a.gains[i]));
  }
  a.buffers = buffers;
  a.starts = files.map((f) => f[1] || 0);
  a.winFrom = windowed ? from : 0;
  a.winEnd = windowed && from + AUDIO_WINDOW < mine.info.duration ? from + AUDIO_WINDOW : Infinity;
  applyVolumes();
  return true;
}

async function loadPreviewAudio() {
  const mine = ed;
  mine.audio.loading = true;
  try {
    const t = mine.dom.video?.currentTime || 0;
    if (!(await fetchAudioWindow(mine, Math.max(0, t - 5)))) return;
  } catch (e) { toast("Audio preview unavailable: " + e); return; }
  finally { mine.audio.loading = false; }
  if (mine.playing && curClip()?.media.isRec && !wallClock(curClip())) startAudio(mine.dom.video.currentTime);
}

// Playhead left (or is nearing the end of) the decoded window: load the one around it.
async function moveAudioWindow(t) {
  const mine = ed;
  const a = mine.audio;
  if (a.loading) return;
  a.loading = true;
  try { await fetchAudioWindow(mine, Math.max(0, t - 5)); }
  catch (e) { toast("Audio preview unavailable: " + e); if (ed === mine) a.failed = true; return; }
  finally { a.loading = false; }
  if (ed === mine && mine.playing && curClip()?.media.isRec && !wallClock(curClip())) startAudio(mine.dom.video.currentTime);
}

function applyVolumes() {
  const vols = volumes();
  const c = curClip(), k = (c ? (c.mute ? 0 : (c.vol ?? 100) / 100) : 1) * (ed.fadeMul ?? 1);
  ed.audio.gains.forEach((g, i) => { g.gain.value = (ed.solo >= 0 ? (i === ed.solo ? 1 : 0) : vols[i] / 100) * k; });
  if (c && !c.media.isRec) mediaEl(c).volume = clamp(k, 0, 1);   // an added video plays its own sound: the fades ride on it too
}

// Per-computer nudge (ms) for sound that plays late/early in the preview on this sound device. Preview only.
const OFFSET_KEY = "archy.previewAudioOffset";
function previewOffset() { try { return Number(localStorage.getItem(OFFSET_KEY)) || 0; } catch { return 0; } }

function startAudio(at, rate = (curClip() ? Clips.speedAt(curClip(), at) : 1)) {
  stopAudio();
  const a = ed.audio;
  if (!a.buffers || a.failed) return;
  if (at < a.winFrom || at >= a.winEnd - 0.5) { moveAudioWindow(at); return; }
  // Other speeds: the sound runs at that speed too (its pitch shifts in the preview; the export keeps pitch).
  a.ctx.resume();
  const when = a.ctx.currentTime + 0.02;
  // Sound leaves the speakers outputLatency later than the picture; start that far ahead (Bluetooth can be 100+ ms).
  const ahead = (Math.min(0.5, (a.ctx.outputLatency || 0) + (a.ctx.baseLatency || 0)) + (when - a.ctx.currentTime) + previewOffset() / 1000) * rate; // + the 20 ms we wait before starting, during which the picture keeps moving
  a.sources = a.buffers.map((buf, i) => {
    // Where in this track the picture's moment is (a track that started late has silence before it).
    const pos = at + ahead - (a.starts[i] || 0);
    if (pos >= buf.duration) return null;
    const s = a.ctx.createBufferSource();
    s.buffer = buf;
    s.playbackRate.value = clamp(rate, 0.0625, 16);
    s.connect(a.taps[i]);
    if (pos >= 0) s.start(when, pos); else s.start(when - pos / rate, 0);
    return s;
  }).filter(Boolean);
  a.t0 = when;
  a.at = at;
  a.rate = rate;
}

/// Change the running sound's speed without restarting it (keeps the position model in step).
function retuneAudio(s, rate) {
  const a = ed.audio;
  if (!a.sources.length || Math.abs((a.rate || 1) - rate) < 0.03) return;
  a.at = a.at + (a.ctx.currentTime - a.t0) * (a.rate || 1);
  a.t0 = a.ctx.currentTime;
  a.rate = rate;
  for (const src of a.sources) src.playbackRate.value = clamp(rate, 0.0625, 16);
}

/// Is the recording's sound already playing at `s` (media seconds) and `rate`, within `tol` seconds?
function audioInSync(s, rate, tol) {
  const a = ed.audio;
  if (!a.sources.length || Math.abs((a.rate || 1) - rate) > 0.06) return false;
  return Math.abs(a.at + (a.ctx.currentTime - a.t0) * (a.rate || 1) - s) <= tol;
}

function stopAudio() {
  for (const s of ed.audio.sources) { try { s.stop(); } catch {} }
  ed.audio.sources = [];
}

// ---------- icons (Lucide-style, 24x24 stroke) ----------
const ED_ICONS = {
  pen: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  film: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M7 3v18M17 3v18M3 8h4M3 16h4M17 8h4M17 16h4"/>',
  type: '<path d="M4 7V4h16v3M9 20h6M12 4v16"/>',
  captions: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 12h3M14 12h3M7 15.5h6"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="1.5"/><path d="M21 15l-5-5L5 21"/>',
  sparkles: '<path d="M12 3l1.8 4.7 4.7 1.8-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z"/><path d="M19 15l.8 2.2 2.2.8-2.2.8L19 21l-.8-2.2-2.2-.8 2.2-.8z"/>',
  trans: '<path d="M4 8h13l-3-3M20 16H7l3 3"/>',
  crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14M2 6h14a2 2 0 0 1 2 2v14"/>',
  target: '<circle cx="12" cy="12" r="8"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeoff: '<path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.3 6.3C3.6 8.2 2 12 2 12s3.6 7 10 7a10 10 0 0 0 4-.8M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  play: '<path d="M7 4l13 8-13 8z" fill="currentColor"/>',
  pause: '<path d="M8 5v14M16 5v14" stroke-width="3.2"/>',
  prev: '<path d="M6 5v14M18 5l-9 7 9 7z"/>',
  next: '<path d="M18 5v14M6 5l9 7-9 7z"/>',
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
  redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/>',
  wand: '<path d="M15 4V2M15 16v-2M8 9h2M20 9h2M17.8 11.8L19 13M17.8 6.2L19 5M12.2 6.2L11 5M3 21l9-9"/>',
  cut: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4L8.1 15.9M14.5 14.5L20 20M8.1 8.1L12 12"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 10v6M14 10v6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  carry: '<rect x="3" y="13" width="18" height="7" rx="1"/><rect x="6" y="4" width="8" height="6" rx="1"/><path d="M17 5v5m-2.5-2.5L17 5l2.5 2.5"/>',
  snapclip: '<rect x="2" y="8" width="8" height="8" rx="1"/><rect x="14" y="8" width="8" height="8" rx="1"/><path d="M12 5v14"/>',
  waveform: '<path d="M3 12h2M7 8v8M11 5v14M15 9v6M19 7v10M21 12h0"/>',
  overview: '<rect x="3" y="6" width="18" height="4" rx="1"/><rect x="7" y="4" width="7" height="8" rx="1"/><path d="M3 16h18M3 20h18"/>',
  center: '<path d="M12 3v18"/><path d="M4 8l-2 4 2 4M20 8l2 4-2 4"/><path d="M7 12h3M14 12h3"/>',
  snaphead: '<path d="M12 7v14"/><path d="M7 3h10v4l-5 3-5-3z"/>',
  freeze: '<rect x="4" y="4" width="16" height="16"/><path d="M12 4v16M4 12h16"/>',
  mag: '<path d="M6 3v9a6 6 0 0 0 12 0V3"/><path d="M6 8h4M14 8h4"/>',
  zin: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3M8 11h6M11 8v6"/>',
  zout: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3M8 11h6"/>',
  exp: '<path d="M12 3v12M7 10l5 5 5-5M4 21h16"/>',
  folder: '<path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  full: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  music: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
  video: '<rect x="2" y="6" width="14" height="12" rx="2"/><path d="M22 8l-6 4 6 4z"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>',
  save: '<path d="M5 3h11l3 3v15H5z"/><path d="M8 3v6h8V3M8 21v-7h8v7"/>',
  swap: '<path d="M4 8h13l-3-3M20 16H7l3 3"/>',
  type: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
};
function edIcon(name, extra = "") {
  const w = document.createElement("span");
  w.className = `ed-ic ${extra}`.trim();
  w.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ED_ICONS[name] || ""}</svg>`;
  return w;
}
// A button holding an icon and an optional label.
function iconBtn(icon, label, attrs = {}) {
  const b = el("button", { class: "btn ed-ibtn", ...attrs });
  b.append(edIcon(icon));
  if (label) b.append(el("span", { text: label }));
  return b;
}
function setPlayIcon(playing) {
  if (!ed?.dom.play) return;
  ed.dom.play.replaceChildren(edIcon(playing ? "pause" : "play"));
  ed.dom.play.setAttribute("aria-label", playing ? "Pause" : "Play");
  ed.dom.play.classList.add("primary");
}

// ---------- layout ----------
// Previous / next cut: the nearest clip edge left or right of the playhead (lab: prevcut / nextcut).
function cutJump(dir) {
  const edges = ed.clips.flatMap((c) => [c.start, Clips.clipEnd(c)]);
  const pts = dir < 0 ? edges.filter((x) => x < ed.t - 0.05) : edges.filter((x) => x > ed.t + 0.05);
  seek(dir < 0 ? Math.max(0, ...pts, 0) : pts.length ? Math.min(...pts) : ed.total);
}

function buildEditor() {
  const { info } = ed;
  const d = ed.dom;
  d.video = el("video", { muted: true, playsinline: true, preload: "auto" });
  d.video.muted = true;
  d.video.src = fileSrc(ed.clip.path);
  d.canvas = el("canvas", { class: "ed-canvas" });
  d.cropGrip = el("div", { class: "ed-crop-grip", text: "Drag to move", role: "slider", "aria-label": "Move the crop frame", tabindex: "0" });
  d.crop = el("div", { class: "ed-crop", hidden: true }, d.cropGrip);
  d.aimOver = el("div", { class: "ed-aimover", hidden: true });
  d.aimOver.addEventListener("pointerdown", (e) => { if (e.target.closest(".msg")) return; e.preventDefault(); e.stopPropagation(); aimOverClick(e); });
  d.pathOver = el("div", { class: "ed-pathover", hidden: true });
  d.trkOver = el("div", { class: "ed-trkover", hidden: true });
  trkOverPointer(d.trkOver);
  d.ghostBar = el("div", { class: "ed-ghostbar", role: "group", "aria-label": "Preview", hidden: true });
  d.covers = el("div", { class: "ed-covers" });
  d.vig = el("div", { class: "ed-vig" });
  d.world = el("div", { class: "ed-world" }, d.video, d.vig, d.covers, d.canvas);   // the 3D camera moves this: the whole finished picture
  d.stage = el("div", { class: "ed-stage" }, d.world, d.crop, d.aimOver, d.pathOver, d.trkOver, d.ghostBar);
  cropDrag(d.cropGrip);
  // The thirds grid shows only while a handle or the frame is being dragged.
  d.crop.addEventListener("pointerdown", () => {
    d.crop.classList.add("dragging");
    const off = () => d.crop.classList.remove("dragging");
    window.addEventListener("pointerup", off, { once: true });
    window.addEventListener("pointercancel", off, { once: true });
  });
  cropHandles(d.crop);
  stagePointer(d.canvas);
  dropTarget(d.stage, (m, e) => {
    const r = d.canvas.getBoundingClientRect();
    place(m, 0, ed.t, [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]);
  }, null, "the picture (overlay)");

  d.play = el("button", { class: "btn ed-ibtn", title: "Play / pause (Space)", onclick: togglePlay });
  setPlayIcon(false);
  d.cropBtn = iconBtn("crop", "Crop", { "aria-pressed": "false", title: "Crop the picture to any shape",
    onclick: () => { ed.aspect === "original" ? gotoCrop() : setShape("original"); } });
  d.cropSel = el("select", { class: "ed-sel", title: "Crop to", "aria-label": "Crop to", onchange: (e) => setShape(e.target.value) },
    ASPECTS.map(([v, label]) => el("option", { value: v, text: v === "original" ? "Crop: Original" : `Crop: ${label}` })));
  d.time = el("span", { class: "ed-time" });
  d.head = el("div", { class: "ed-head" });
  d.snapMain = el("div", { class: "ed-snapline" });
  d.secLayer = el("div", { class: "ed-secs" });
  d.waveLayer = el("div", { class: "ed-waves" });
  d.timeline = el("div", { class: "ed-timeline ed-main-track" }, d.secLayer, d.waveLayer, d.head, d.snapMain);
  d.mainRow = el("div", { class: "ed-tl" }, el("span", { class: "ed-lane-name", text: "Main video" }), d.timeline);
  timelineDrag(d.timeline);
  dropTarget(d.timeline, (m, e) => {
    if (m.kind !== "video") { toast("Only videos become clips on the Main video track: drop images on the picture, sounds on an Audio track"); return; }
    const r = d.timeline.getBoundingClientRect();
    addMediaClip(m, Math.max(0, (e.clientX - r.left) / ed.pps));
  }, "video", "Main video track (new clip)");
  d.ruler = el("div", { class: "ed-ruler", title: "Click or drag to move the playhead" });
  timelineDrag(d.ruler);
  d.lanes = el("div", { class: "ed-lanes" });
  d.laneButtons = el("div", { class: "ed-row ed-lane-add" });

  d.bay = el("aside", { class: "ed-bay" });
  d.secPanel = el("div");
  d.audio = el("div");
  d.props = el("div");
  d.export = el("div");
  // CapCut-style layout: tool tabs on the left, monitor in the middle, what-you-picked on the right, timeline underneath.
  const tabs = (name, defs, first) => {
    const bar = el("div", { class: `ed-${name}-tabs`, role: "tablist" });
    const panes = defs.map(([id, label, body]) => el("div", { class: "ed-pane", "data-pane": id, hidden: id !== first }, body));
    const btns = defs.map(([id, label, , icon]) => {
      const b = el("button", { class: "ed-tab", role: "tab", "data-tab": id, title: label, "aria-selected": String(id === first), onclick: () => d.showTab(name, id) });
      if (icon) b.append(edIcon(icon));
      b.append(el("span", { text: label }));
      return b;
    });
    bar.append(...btns);
    return { bar, panes };
  };
  d.showTab = (name, id) => {
    if (name === "right" && id !== "sel" && (ed?.aiming || ed?.aimAsk)) cancelAim();   // the spot picker lives in the Selected tab
    const root = name === "left" ? d.leftBox : d.side;
    root.querySelectorAll(".ed-tab").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === id)));
    root.querySelectorAll(".ed-pane").forEach((p) => { p.hidden = p.dataset.pane !== id; });
    if (name === "left") { d.leftTab = id; syncCropMode(); if (id === "bleep") renderBleep(); if (id === "cam") renderCamBox(); }
  };
  const left = tabs("left", [
    ["media", "Media", d.bay, "film"],
    ["text", "Text", (d.txtBox = el("div")), "type"],
    ["captions", "Captions", (d.capBox = el("div", { class: "cap-opt" })), "captions"],
    ["bleep", "Bleep", (d.bleepBox = el("div", { class: "ed-bleep", id: "ed-bleep" })), "music"],
    ["cam", "3D camera", (d.camBox = el("div", { class: "ed-cam", id: "ed-cam" })), "eye"],
    ["images", "Images", (d.imgBox = el("div")), "film"],
    ["draw", "Draw", (d.drawBox = el("div")), "pen"],
    ["anim", "Animations", (d.animBox = el("div")), "sparkles"],
    ["trans", "Transitions", (d.trBox = el("div")), "swap"],
    ["crop", "Crop", (d.cropBox = el("div")), "crop"],
    ["bgless", "BG-less", (d.bgBox = el("div")), "wand"],
    ["automate", "Hide things", (d.autoBox = el("div", { class: "ed-hide" })), "eyeoff"],
    ["clip", "Trim & split", el("div", {}, section("Split, magnet, speed and zoom", d.secPanel)), "cut"],
  ], "media");
  d.leftBox = el("div", { class: "ed-left" }, left.bar, el("div", { class: "ed-lpanel" }, ...left.panes));
  const right = tabs("right", [
    ["sel", "Selected", d.props, "sparkles"],
    ["audio", "Audio", d.audio, "music"],
    ["proj", "Project", (d.projBox = el("div")), "save"],
  ], "audio");
  d.rhead = el("div", { class: "ed-rhead" });
  const side = (d.side = el("div", { class: "ed-side" }, d.rhead, right.bar, el("div", { class: "ed-rpanel" }, ...right.panes)));
  d.exportBtn = iconBtn("exp", "Export", { "aria-haspopup": "true", onclick: (e) => { e.stopPropagation(); d.exportPop.hidden = !d.exportPop.hidden; } });
  d.exportBtn.classList.add("primary", "ed-export-btn");
  d.exportPop = el("div", { class: "ed-pop", hidden: true }, el("h3", { text: "Export" }), d.export);
  d.exportPop.addEventListener("click", (e) => e.stopPropagation());
  d.toolsPop = el("div", { class: "ed-pop ed-finder", hidden: true });
  d.toolsPop.addEventListener("click", (e) => e.stopPropagation());
  d.toolsBtn = iconBtn("wand", "Find a tool", { "aria-haspopup": "true", title: "Can't find a feature? Markers, auto-censor, noise suppression, fades, mirror, rotate and 3D depth are listed here", onclick: (e) => { e.stopPropagation(); d.exportPop.hidden = true; if (d.toolsPop.hidden) renderFinder(); d.toolsPop.hidden = !d.toolsPop.hidden; } });
  const closePop = (e) => { if (!ed || !d.exportPop.isConnected) { document.removeEventListener("click", closePop); document.removeEventListener("keydown", popKey, true); return; } d.exportPop.hidden = true; d.toolsPop.hidden = true; };
  const popKey = (e) => { if (e.key === "Escape" && (!d.exportPop.hidden || !d.toolsPop.hidden)) { d.exportPop.hidden = true; d.toolsPop.hidden = true; e.stopPropagation(); } };
  document.addEventListener("click", closePop);
  document.addEventListener("keydown", popKey, true);

  renderCaptions();
  loadCaptionStatus();
  renderTools();
  renderCamBox();
  renderBleep();
  d.camRO = new ResizeObserver(() => { if (ed) { ed.camSize = null; ed.camCss = null; } });
  d.camRO.observe(d.stage);
  const box = el("div", { class: "ed-box", role: "dialog", "aria-modal": "true", "aria-label": "Clip editor" },
    el("div", { class: "player-bar" },
      (d.title = el("span", { class: "ed-title", text: `Edit · ${Clips.niceName(ed.clip.name)}`, title: "Click to rename (F2)" })),
      iconBtn("swap", "Change clip", { onclick: async () => { if (projectUnsaved() && !autoSaveOn() && !confirm("This project has changes you haven't saved. Change clip anyway?")) return; await flushSave(); closeEditor(); window.openPicker?.(); } }),
      (d.saveProject = iconBtn("save", "Save project", { title: "Save the edit and its clips as one project you can reopen or send to someone", onclick: () => saveProject() })),
      (d.historyBtn = iconBtn("history", "Version history", { title: "Version history: go back to an earlier save, or branch it into a new project", onclick: () => historyDialog() })),
      (d.saveChip = el("span", { class: "ed-savechip", role: "status", "aria-live": "polite" })),
      d.toolsBtn, d.exportBtn,
      (d.close = iconBtn("x", "Close", { onclick: leaveEditor }))),
    d.exportPop, d.toolsPop,
    (d.body = el("div", { class: "ed-body" },
      d.leftBox,
      el("div", { class: "ed-main" },
        d.stage,
        el("div", { class: "ed-transport" },
          iconBtn("prev", "", { title: "Previous cut", "aria-label": "Previous cut", onclick: () => cutJump(-1) }), d.play,
          iconBtn("next", "", { title: "Next cut", "aria-label": "Next cut", onclick: () => cutJump(1) }), d.time, d.cropBtn, d.cropSel,
        iconBtn("full", "Full screen", { title: "Preview full screen (F). Esc leaves.", style: "margin-left:auto", onclick: toggleFull }))),
      side,
      el("div", { class: "ed-split ed-split-l", role: "separator", "aria-orientation": "vertical", "aria-label": "Resize the tools panel" }),
      el("div", { class: "ed-split ed-split-r", role: "separator", "aria-orientation": "vertical", "aria-label": "Resize the properties panel" }),
      el("div", { class: "ed-split ed-split-t", role: "separator", "aria-orientation": "horizontal", "aria-label": "Resize the timeline" }),
      el("div", { class: "ed-timewrap" },
        el("div", { class: "ed-tooltray", role: "toolbar", "aria-label": "Timeline tools" },
          iconBtn("undo", "", { title: "Undo (Ctrl Z)", "aria-label": "Undo", onclick: undo }),
          iconBtn("redo", "", { title: "Redo (Ctrl Shift Z)", "aria-label": "Redo", onclick: redo }),
          el("span", { class: "ed-tsep" }),
          iconBtn("cut", "Split", { title: "Split at the playhead (S)", onclick: () => (selectedItem() ? splitItem() : splitHere()) }),
          iconBtn("trash", "Delete", { title: "Delete the selected item or clip (Del)", onclick: () => { if (ed.selected != null) deleteSelected(); else if (ed.selClip != null) deleteClip(ed.selClip); else toast("Select a clip or item first"); } }),
          el("span", { class: "ed-tsep" }),
          (d.magnet = iconBtn("mag", "Magnet", { title: "Magnet on: main-track clips close every gap and stay in order. Off: place clips anywhere. Hold Alt while dragging to flip it for that drag (M).", "aria-pressed": String(!ed.snapOff),
            onclick: () => { setMagnet(!ed.snapOff); toast(ed.snapOff ? "Magnet off: free placement" : "Magnet on: clips click into place"); } })),
          iconBtn("freeze", "Freeze frame", { title: "Hold the picture at the playhead as a 5 s clip, splitting the clip there. Drag its edges to make it shorter or longer (up to 60 s).", onclick: freezeHere }),
          (d.snapClipBtn = iconBtn("snapclip", "Clip snap", { title: "Clip snap on: clips and items click to other clips' and items' edges, the playhead, 0 and the end, on any track. Off: they move smoothly. Hold Alt while dragging to flip it.",
            onclick: () => { ed.snapClips = !ed.snapClips; snapLabels(); toast(ed.snapClips ? "Clip snap on: edges click together" : "Clip snap off: clips move smoothly"); } })),
          (d.carryBtn = iconBtn("carry", "Move together", { title: "Move together on: dragging a clip also moves the text, pictures and sounds that sit on it (and anything you picked). Off: the clip moves alone.",
            onclick: () => { ed.carry = !ed.carry; localStorage.setItem("archy.editor.carry", ed.carry ? "1" : "0"); snapLabels(); toast(ed.carry ? "Move together on: a clip carries the items on it" : "Move together off: clips move alone"); } })),
          (d.snapHeadBtn = iconBtn("snaphead", "Playhead snap", { title: "Playhead snap on: dragging the playhead clicks to clip and item edges. Off: it moves smoothly. Hold Alt while dragging to flip it.",
            onclick: () => { ed.snapHead = !ed.snapHead; snapLabels(); toast(ed.snapHead ? "Playhead snap on: clicks to edges" : "Playhead snap off: smooth scrubbing"); } })),
          (d.centerBtn = iconBtn("center", "Center playhead", { title: "Center playhead off: the timeline stays put (it only follows when the playhead leaves the view during playback). On: the timeline slides so the playhead stays in the middle.",
            onclick: () => { ed.center = !ed.center; snapLabels(); ed.lastT = -1; toast(ed.center ? "Center playhead on: the timeline moves with the playhead" : "Center playhead off"); } })),
          (d.ovwBtn = iconBtn("overview", "Overview", { title: "Overview strip on: a small map of the whole project above the timeline. Off: hidden.", "aria-pressed": String(overviewOn()),
            onclick: () => setOverview(!overviewOn()) })),
          (d.thumbBtn = iconBtn("image", "Clip pictures", { "aria-pressed": String(thumbsOn()), title: "Clip pictures: show a strip of frames inside each clip (on by default; click to turn off)", onclick: () => setThumbs(!thumbsOn()) })),
          (d.waveBtn = iconBtn("waveform", "", { onclick: () => setWave(WAVES[(WAVES.findIndex((w) => w[0] === waveMode()) + 1) % WAVES.length][0]) })),
          el("span", { class: "ed-tsep" }),
          (d.addClip = iconBtn("plus", "Add clip", { class: "btn ed-ibtn primary", title: "Add a video from your media to the end of the timeline", onclick: () => { d.showTab("left", "media"); toast("Pick a video in Media to add it as a clip"); } })),
          iconBtn("plus", "8s empty", { title: "Add 8 more empty seconds of room at the end of the timeline", onclick: () => { ed.pad += 8; applyAxis(); d.tls.scrollLeft = d.tls.scrollWidth; } }),
          (d.trimEnd = iconBtn("cut", "Trim empty end", { title: "Remove the extra empty room you added", disabled: true, onclick: () => { ed.pad = 0; applyAxis(); } })),
          el("span", { style: "margin-left:auto;display:flex;align-items:center;gap:6px" },
            iconBtn("zout", "", { title: "Zoom the timeline out", "aria-label": "Zoom out", onclick: () => setZoom(ed.pps / 1.4) }),
            (d.zoom = el("input", { type: "range", min: "0", max: String(ZOOM_SLIDER), step: "1", value: String(zoomToSlider(ed.pps)), "aria-label": "Timeline zoom", style: "width:110px", oninput: (e) => setZoom(zoomFromSlider(Number(e.target.value))) })),
            iconBtn("zin", "", { title: "Zoom the timeline in", "aria-label": "Zoom in", onclick: () => setZoom(ed.pps * 1.4) }))),
        (d.ovw = el("div", { class: "ed-ovw", hidden: !overviewOn(), title: "Whole project at a glance. Drag the blue box to scroll, drag its edges to zoom, click anywhere to jump there.",
          onpointerdown: overviewDown })),
        (d.tls = el("div", { class: "ed-tls" },
          (d.tlin = el("div", { class: "ed-tlin" },
            el("div", { class: "ed-tl ed-ruler-row" }, el("span", { class: "ed-lane-name" }), d.ruler),
            d.lanes, d.laneButtons))))))));
  // Drag the thin bars to resize the panels and the timeline (sizes live in CSS variables on the body).
  d.body.querySelectorAll(".ed-split").forEach((bar) => bar.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const [v, sign, lo, hi] = bar.classList.contains("ed-split-l") ? ["--lw", 1, 250, 560] : bar.classList.contains("ed-split-r") ? ["--rw", -1, 260, 480] : ["--th", -1, 170, 520];
    const horiz = v !== "--th", start = horiz ? e.clientX : e.clientY, from = parseFloat(getComputedStyle(d.body).getPropertyValue(v));
    bar.setPointerCapture(e.pointerId);
    const move = (m) => d.body.style.setProperty(v, `${Math.max(lo, Math.min(hi, from + sign * ((horiz ? m.clientX : m.clientY) - start)))}px`);
    const up = () => { bar.removeEventListener("pointermove", move); bar.removeEventListener("pointerup", up); };
    bar.addEventListener("pointermove", move); bar.addEventListener("pointerup", up);
  }));
  $("#editor").replaceChildren(box);
  $("#editor").hidden = false;
  // Size the preview in pixels (a % width inside the flex column could resolve to 0 and hide the video).
  const fitStage = () => {
    const m = d.stage.parentElement; if (!m) return;
    const cs = getComputedStyle(m), avail = m.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const availH = m.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - 56; // 56 = transport row
    const view = cropView(), sw = info.width * (view ? view.w : 1), sh = info.height * (view ? view.h : 1); // the picture the stage shows
    const w = Math.max(160, Math.min(avail, Math.max(120, availH) * sw / sh));
    d.stage.style.setProperty("--ar", String(sw / Math.max(1, sh)));
    d.stage.style.width = `${w}px`;
    d.stage.style.height = `${Math.round(w * sh / Math.max(1, sw))}px`;
  };
  d.fitStage = fitStage;
  fitStage();
  d.fit = new ResizeObserver(fitStage); d.fit.observe(d.stage.parentElement);
  dropAllSetup(box);
  // Rename from the header: click the title or press F2. The file moves on disk, so keep ed.clip in step.
  const renameHere = () => {
    if (d.title.querySelector("input")) return;
    d.title.textContent = "";
    const holder = el("span");
    d.title.append("Edit · ", holder);
    window.startRename(holder, ed.clip, (n) => { ed.clip.path = n.path; ed.clip.name = n.name; d.title.textContent = `Edit · ${Clips.niceName(n.name)}`; });
  };
  d.title.classList.add("renameable");
  d.title.addEventListener("click", renameHere);
  d.stage.addEventListener("dblclick", toggleFull);
  // Full screen: a visible way out (the page keeps no focus there, so the box never sees keys), shown while the mouse moves.
  d.fsBar = el("div", { class: "ed-fsbar" },
    el("button", { class: "btn", text: "Exit full screen", title: "Exit full screen (F or Esc)", onclick: (e) => { e.stopPropagation(); toggleFull(); } }),
    el("span", { class: "ed-fshint", text: "F or Esc to exit" }));
  d.stage.append(d.fsBar);
  let fsIdle = 0;
  const fsWake = () => { d.stage.classList.remove("idle"); clearTimeout(fsIdle); fsIdle = setTimeout(() => d.stage.classList.add("idle"), 2500); };
  d.stage.addEventListener("mousemove", () => { if (document.fullscreenElement === d.stage) fsWake(); });
  d.stage.addEventListener("fullscreenchange", () => { ed.fsChangedAt = performance.now(); if (document.fullscreenElement === d.stage) fsWake(); else { clearTimeout(fsIdle); d.stage.classList.remove("idle"); } });
  box.addEventListener("keydown", (e) => { if (e.key === "F2" && !e.target.closest("input,textarea")) {
    e.preventDefault();
    const it = ed.selected != null ? selectedItem() : null;
    if (it && !ed.multi.size) renameItem(it);
    else if (ed.selClip != null && clipById(ed.selClip)) renameClip(clipById(ed.selClip));
    else renameHere();
  } });

  const v = d.video;
  v.addEventListener("loadedmetadata", () => { const c = curClip(); if (c?.media.isRec) v.currentTime = Clips.srcTime(c, ed.t); });
  v.addEventListener("playing", () => { const c = curClip(); if (ed.playing && c?.media.isRec && !wallClock(c)) startAudio(v.currentTime, Clips.speedAt(c, v.currentTime)); });
  v.addEventListener("pause", stopAudio);
  v.addEventListener("seeking", stopAudio);
  v.addEventListener("waiting", stopAudio);
  v.addEventListener("seeked", () => { ed.dirty = true; const c = curClip(); if (ed.playing && !v.paused && c?.media.isRec && !wallClock(c)) startAudio(v.currentTime, Clips.speedAt(c, v.currentTime)); });

  // The canvas matches its on-screen size (sharp, and far cheaper than clip size).
  ed.resize = new ResizeObserver(() => {
    const r = d.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    d.canvas.width = Math.max(1, Math.round(r.width * dpr));
    d.canvas.height = Math.max(1, Math.round(r.height * dpr));
    ed.dirty = true;
  });
  ed.resize.observe(d.canvas);

  d.tlw = new ResizeObserver(() => applyAxis()); d.tlw.observe(d.tls);
  let tickRaf = 0;
  d.tls.addEventListener("scroll", () => { if (!tickRaf) tickRaf = requestAnimationFrame(() => { tickRaf = 0; if (ed?.dom.ruler) drawTicks(); }); }, { passive: true });
  d.tls.addEventListener("scroll", () => syncOverviewView(), { passive: true });
  d.tls.addEventListener("wheel", (e) => {              // Ctrl + wheel zooms the timeline around the pointer, so what you aim at stays put
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoomAround(e.clientX, ed.pps * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
  }, { passive: false });
  applyAxis();
  ed.raf = requestAnimationFrame(tick);
  refreshSaveChip();
  ed.saveTimer = setInterval(refreshSaveChip, 2500);
  ed.autoTimer = setInterval(autoSave, AUTOSAVE_MS);
  magnetLabel();
  snapLabels();
  renderBay(); renderAudio(); renderLanes(); renderProps(); renderExport(); renderCrop(); renderSections(); applyCropView();
  ed.baseMix = mixSig();
}

// ---------- auto captions ----------
// Captions are ordinary text items flagged `cap`, on their own lane (-1), so trimming, splitting,
// editing, deleting, preview and export all work on them like any text. A "speaker" is just a
// style shared by the lines of one voice (User 1, User 2...). Generating runs in a separate
// low-priority process (see src/captions.rs) and never while a game is being recorded.
const CAP_MODELS = [
  ["parakeet110", "Fast", "NVIDIA Parakeet 110M: small and quick, a big step up from Whisper tiny", 104],
  ["parakeet", "Best", "NVIDIA Parakeet 0.6B: the most accurate option here", 482],
  ["tiny", "Lightest", "Whisper tiny: smallest and simplest, misses more words", 118],
  ["base", "Light", "Whisper base: a bit better than tiny, still misses words", 209],
];
const CAP_SPEED = { tiny: 0.3, base: 0.7, small: 2, parakeet: 0.4, parakeet110: 0.15 }; // rough seconds of work per second of clip on a PC without a dedicated GPU
const CAP_COLORS = ["#FFFFFF", "#FFE14D", "#4DD8FF", "#FF8A5C", "#7CFF8F", "#C78CFF"];
const mmss = (s) => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

/// One-click caption looks: what each changes on a speaker (anything not listed goes back to plain).
const CAP_PLAIN = { bold: true, italic: false, shadow: false, outline: true, outlineColor: "#000000", outlineW: 0.14, bg: "", spacing: 0, upper: false, align: "center" };
const CAP_LOOKS = [
  ["Classic", {}],
  ["Bold pop", { upper: true, outlineW: 0.2, shadow: true, spacing: 0.02 }],
  ["Boxed", { outline: false, bg: "#000000B3" }],
  ["Clean", { bold: false, outline: false, shadow: true }],
  ["Neon", { upper: true, outlineColor: "#7A3CFF", outlineW: 0.22, shadow: true, spacing: 0.04 }],
  ["Comic", { upper: true, italic: true, outlineW: 0.26, outlineColor: "#000000" }],
  ["Subtitle", { bold: false, outline: false, bg: "#000000CC", spacing: 0.01 }],
  ["Retro", { upper: true, outline: false, shadow: true, bg: "#FFE14DE6", color: "#1A1A1A", spacing: 0.06 }],
];
/// A new speaker's starting style: the look picked before generating (Classic = plain).
function newSpeaker(i, lookName) {
  const c = ed.cap, look = CAP_LOOKS.find(([label]) => label === (lookName || c.look))?.[1] || {};
  return Object.assign({ name: c.youFirst ? (i === 0 ? "You" : `User ${i}`) : `User ${i + 1}`, color: CAP_COLORS[i % CAP_COLORS.length], font: "Segoe UI", size: 0.06, y: 0.88 }, CAP_PLAIN, look);
}
function capSpeaker(n) {
  const c = ed.cap;
  while (c.spk.length <= n) c.spk.push(newSpeaker(c.spk.length));
  return c.spk[n];
}
function styleCaption(it, speaker) {
  if (it.own) return;                              // "Keep its own look": this line ignores its speaker's style
  const sp = speaker || capSpeaker(it.speaker);
  // Lines that overlap in time (people talking over each other) stack upward instead of printing on top of each other.
  Object.assign(it, {
    font: sp.font, size: sp.size, color: sp.color, outline: sp.outline !== false,
    bold: sp.bold !== false, italic: !!sp.italic, shadow: !!sp.shadow, upper: !!sp.upper,
    outlineColor: sp.outlineColor || undefined, outlineW: sp.outlineW ?? undefined, bg: sp.bg || null, spacing: sp.spacing || 0, align: sp.align || "center",
    hl: sp.hl || undefined,
  });
  // A caption dragged by hand stays where it was put until its speaker's position is changed.
  if (!it.moved) Object.assign(it, { y: clamp(sp.y - (it.rank || 0) * sp.size * 1.3, 0.04, 0.96), x: sp.x ?? 0.5 });
}
const capItems = () => ed.items.filter((i) => i.cap);
/// Tidy-up for all caption lines: shorter lines (limits per line) and a script to use as their words. Nothing changes until a button is pressed.
function captionTidy() {
  const c = ed.cap;
  const caps = () => capItems().slice().sort((a, b) => a.start - b.start);
  const num = (label, key, max) => {
    const inp = el("input", { type: "number", class: "input", min: "0", max: String(max), step: "1", value: String(c[key] || 0), "aria-label": label });
    inp.addEventListener("change", () => { c[key] = clamp(Math.round(Number(inp.value)) || 0, 0, max); inp.value = String(c[key]); });
    return el("label", { class: "ed-row" }, el("span", { text: label }), inp);
  };
  const script = el("textarea", { class: "input ed-words", rows: "4", placeholder: "Paste what is said. Its words replace the caption words, in order; the timing stays.", "aria-label": "Script to use as the caption words" });
  return el("details", { class: "ed-fx" }, el("summary", { text: "Line length and script" }),
    el("p", { class: "ed-note", text: "Line limits break long captions into shorter lines. 0 means no limit." }),
    num("Most letters per line", "maxChars", 80), num("Most words per line", "maxWords", 20),
    el("button", { class: "btn", text: "Apply to all captions", onclick: () => {
      if (!(c.maxChars > 0 || c.maxWords > 0)) { toast("Set a limit first"); return; }
      snap(); for (const it of caps()) it.text = Clips.wrapLines(it.text, c.maxChars, c.maxWords);
      ed.dirty = true; renderCaptions(); renderLanes(); renderProps(); toast("Caption lines shortened");
    } }),
    el("div", { class: "t2", text: "Use a script" }), script,
    el("button", { class: "btn", text: "Use this script as the words", onclick: () => {
      if (!script.value.trim()) { toast("Paste a script first"); return; }
      const list = caps();
      snap();
      const out = Clips.alignScript(list.map((i) => i.text), script.value);
      list.forEach((it, i) => { it.text = out[i]; });
      ed.dirty = true; renderCaptions(); renderLanes(); renderProps(); toast("Script applied. Timing is kept: fix any line that drifts");
    } }));
}
/// Chips that redraw the Captions panel (chipGroup redraws the Properties panel).
function chipGroup2(label, options, current, pick) {
  return el("div", { class: "chips ed-chips", role: "group", "aria-label": label },
    options.map(([value, text]) => el("button", { class: "chip", "aria-pressed": String(value === current), onclick: () => pick(value) }, text)));
}
/// Gives speaker `n` a one-click look (colour changes only when the look names one).
function applyCapLook(n, look) {
  const sp = capSpeaker(n);
  Object.assign(sp, CAP_PLAIN, look);
  applySpeaker(n);
}
/// Caption looks you saved (kept on this PC, shared by every project): the style fields of a speaker, not its name or position.
const SAVED_LOOKS_KEY = "archy.capLooks";
const LOOK_FIELDS = ["font", "size", "color", "bold", "italic", "shadow", "outline", "outlineColor", "outlineW", "bg", "spacing", "upper", "align", "hl"];
function savedLooks() {
  try { const v = JSON.parse(localStorage.getItem(SAVED_LOOKS_KEY) || "[]"); return Array.isArray(v) ? v.filter((x) => x && typeof x.name === "string" && x.look) : []; } catch { return []; }
}
function storeLooks(list) {
  try { localStorage.setItem(SAVED_LOOKS_KEY, JSON.stringify(list)); } catch { toast("Couldn't save the look on this PC"); }
}
function saveLook(name, sp) {
  const look = {};
  for (const k of LOOK_FIELDS) if (sp[k] !== undefined) look[k] = sp[k];
  storeLooks([...savedLooks().filter((x) => x.name !== name), { name, look }]);
}
/// A saved look on speaker `n` (position and name stay). `all` gives it to every speaker.
function applySavedLook(n, look, all) {
  const targets = all ? [...new Set(capItems().map((i) => i.speaker))] : [n];
  for (const k of targets) { const sp = capSpeaker(k); Object.assign(sp, CAP_PLAIN, { hl: "" }, look); applySpeaker(k); }
}
const SAMPLE_CAPTION = "This is how your captions look";
/// A caption-shaped item that is on no track, styled by `speaker`, for the try-on preview.
function sampleCaption(speaker) {
  const it = { id: -1, kind: "text", cap: true, lane: -1, speaker: 0, start: ed.t, end: ed.t + 3, text: SAMPLE_CAPTION };
  styleCaption(it, speaker);
  return it;
}
/// Chip that previews a caption look on the frame while hovered; `pick` applies it.
function lookChip(label, look, speakerFor, pick, title) {
  const b = el("button", { class: "chip", title, "aria-pressed": String(ed.cap.look === label && !speakerFor) }, label);
  return tryOn(b, () => sampleCaption(Object.assign({}, speakerFor ? { ...speakerFor() } : newSpeaker(0, label), CAP_PLAIN, look)), pick);
}
function applySpeaker(n, resetPos) { for (const it of capItems()) if (it.speaker === n) { if (resetPos) it.moved = false; styleCaption(it); } ed.dirty = true; }

function addCaption() {
  snap();
  const start = clamp(ed.t, 0, Math.max(0.5, ed.total) - 0.5);
  const it = { id: nextId++, kind: "text", cap: true, lane: -1, speaker: 0, start, end: Math.min(ed.total, start + 2), text: "Caption" };
  styleCaption(it);
  ed.items.push(it);
  select(it.id);
  renderCaptions(); renderExport();
}

async function loadCaptionStatus() {
  const mine = ed;
  try { mine.cap.status = await invoke("captions_status"); } catch { mine.cap.status = { engine: false }; }
  if (ed === mine) renderCaptions();
}

/// Downloads the chosen model (plus the speaker models the first time), only after the user pressed the button.
async function downloadCaptionModels() {
  const c = ed.cap, mine = ed;
  if (c.dl) return;
  const want = [];
  if (!c.status[c.model]) want.push(c.model);
  if (c.detect && !c.status.speakers) want.push("speakers");
  c.dl = { frac: 0 };
  renderCaptions();
  try {
    for (let k = 0; k < want.length; k++) {
      const ch = new tauri.core.Channel();
      ch.onmessage = (m) => { if (m.step === "progress") { c.dl.frac = (k + m.frac) / want.length; updateCapBars(); } };
      await invoke("captions_download", { id: want[k], progress: ch });
    }
    toast("Caption models ready");
  } catch (e) { toast(String(e)); }
  c.dl = null;
  if (ed === mine) loadCaptionStatus();
}

function updateCapBars() {
  const c = ed?.cap, d = ed?.dom;
  if (!c || !d.capBar) return;
  if (c.dl) { d.capBar.style.width = `${Math.round(c.dl.frac * 100)}%`; d.capNote.textContent = `Downloading… ${Math.round(c.dl.frac * 100)}%`; }
  else if (c.run) {
    const r = c.run, spent = (performance.now() - r.t0) / 1000;
    const left = r.frac > 0.06 ? spent / r.frac - spent : Math.max(0, r.est - spent);
    d.capBar.style.width = `${Math.round(r.frac * 100)}%`;
    d.capNote.textContent = `${r.stage} · about ${mmss(left)} left (${mmss(spent)} so far)`;
  }
}

/// Captions come from the recording's sound. "part" = the selected recording clip, "all" = every recording clip.
/// Lines arrive in the recording's own time and are mapped onto the timeline through each clip.
async function generateCaptions(scope) {
  const c = ed.cap, mine = ed;
  if (c.run || c.dl) return;
  if (!mine.info.tracks.length) { toast("This clip has no sound to caption"); return; }
  const recs = (scope === "part" ? [selectedClip()] : mine.clips).filter((x) => x?.media.isRec && !x.freeze);
  if (!recs.length) { toast(scope === "part" ? "Select a clip of the recording first" : "There is no recording clip to caption"); return; }
  const len = recs.reduce((a, x) => a + (x.out - x.in), 0);
  if (len < 0.5) { toast("That part is too short to caption"); return; }
  c.run = { t0: performance.now(), frac: 0, stage: "Starting", est: len * CAP_SPEED[c.model] };
  renderCaptions();
  const timer = setInterval(updateCapBars, 500);
  c.err = null;
  c.force = false;
  const tr = mine.info.tracks, mic = tr.indexOf("Microphone"), dis = tr.indexOf("Discord"), all = mine.ev >= 0 ? mine.ev : 0;
  const detect = c.detect && !!c.status.speakers;
  // With separate tracks the answer to "who is talking" is partly known: your mic is you, Discord is everyone else.
  // Listening to each alone also keeps game sound out. Tracks that turn out silent are skipped; if nothing is left, use the full mix.
  const jobs = [];
  if (c.voices && mic >= 0) jobs.push({ track: String(mic), who: "you", speakers: false, people: null });
  if (c.voices && dis >= 0) jobs.push({ track: String(dis), who: "others", speakers: detect, people: c.people ? (mic >= 0 ? Math.max(1, c.people - 1) : c.people) : null });
  const mix = { track: String(all), who: "mix", speakers: detect, people: c.people || null };
  let done = 0, stopped = false;
  const perClip = [];
  for (const rc of recs) {
    const from = rc.in, span = rc.out - rc.in, share = (rc.out - rc.in) / len, base = done;
    const runJob = async (job, k, n) => {
      let lines = null, err = null;
      // A fresh channel per call: the first call is refused while a game records, which closes its channel for good.
      const call = () => {
        const ch = new tauri.core.Channel();
        ch.onmessage = (m) => {
          if (m.step === "progress") { c.run.frac = base + share * (k + m.frac) / n; c.run.stage = m.stage || c.run.stage; updateCapBars(); }
          else if (m.step === "done") lines = m.lines;
          else if (m.step === "error") err = m.message;
        };
        return invoke("captions_generate", { clip: rc.media.path, track: job.track, start: from, len: span, model: c.model, speakers: job.speakers, people: job.people, progress: ch, force: !!c.force });
      };
      try {
        try { await call(); }
        catch (e) {
          if (String(e) !== "recording" || c.force) throw e;
          // A game is being recorded: captions run at the lowest priority but can still cost some FPS, so ask first.
          const ok = await new Promise((res) => askConfirm("A game is being recorded", "Captions run at the lowest priority but can still lower your FPS while you play. Run them now anyway?", "Run anyway", () => res(true), () => res(false)));
          if (!ok) throw "stopped";
          c.force = true;
          await call();
        }
      } catch (e) { err = String(e); }
      return { lines, err };
    };
    const results = [];
    for (let k = 0; k < jobs.length; k++) {
      const r = await runJob(jobs[k], k, jobs.length + 0.001);
      if (r.err === "stopped") { stopped = true; break; }
      if (r.lines?.length) results.push({ job: jobs[k], lines: r.lines });
      else if (r.err && !/no sound/i.test(r.err)) { c.err = r.err; toast(r.err); }
    }
    if (!stopped && !results.length) {
      const r = await runJob(mix, 0, 1);
      if (r.err && r.err !== "stopped") { c.err = r.err; toast(r.err); }
      if (r.lines) results.push({ job: mix, lines: r.lines });
    }
    perClip.push({ rc, results });
    done += share;
    if (stopped) break;
  }
  clearInterval(timer);
  c.run = null;
  if (ed !== mine) return;
  if (perClip.some((p) => p.results.length)) {
    snap();
    const hasYou = perClip.some((p) => p.results.some((r) => r.job.who === "you"));
    // Fresh start (no captions left): numbering and names follow this run.
    if (!capItems().some((i) => i.end > 0)) c.spk = [];
    c.youFirst = hasYou;
    let n = 0;
    for (const { rc, results } of perClip) {
      const t0 = rc.start, t1 = Clips.clipEnd(rc);
      const merged = [];
      for (const r of results) for (const l of r.lines) {
        const s = Clips.toTimeline(rc, l.start), e = Clips.toTimeline(rc, l.end);
        if (e <= t0 || s >= t1) continue;
        merged.push({ ...l, start: Math.max(s, t0), end: Math.min(e, t1), speaker: r.job.who === "you" ? 0 : l.speaker + (hasYou ? 1 : 0) });
      }
      // New captions replace old ones in the stretch they cover.
      mine.items = mine.items.filter((i) => !(i.cap && i.end > t0 && i.start < t1));
      const ends = []; // end time of the last line on each stack level
      for (const l of merged.sort((p, q) => p.start - q.start)) {
        let rank = ends.findIndex((e) => e <= l.start + 0.05);
        if (rank < 0) rank = ends.length;
        ends[rank] = Math.max(l.end, l.start + 0.3);
        const it = { id: nextId++, kind: "text", cap: true, lane: -1, rank, speaker: l.speaker, start: l.start, end: Math.max(l.end, l.start + 0.3), text: l.text };
        styleCaption(it);
        mine.items.push(it); n++;
      }
    }
    mine.dirty = true;
    if (!n) c.err = `No speech was found in that part with the ${c.model} model. Try another model, or check the clip's sound.`;
    toast(n ? `Added ${n} captions. Click one on the Captions track to fix a word.` : "No speech was found in that part");
    renderLanes(); renderProps(); renderExport();
  }
  renderCaptions();
}

function renderCaptions() {
  const d = ed.dom, box = d.capBox, c = ed.cap, st = c.status;
  if (!box) return;
  const kids = [el("p", { class: "ed-note", text: "Writes captions from this clip's sound, on this PC. Nothing is uploaded. PCs without a dedicated graphics card are slow at this and can take a few minutes, but your clip is safe and you can keep editing while it works." })];
  d.capBar = d.capNote = null;
  if (c.err && !c.run && !c.dl) kids.push(el("p", { class: "ed-note", role: "alert", text: c.err }));
  if (!st) kids.push(el("p", { class: "ed-note", text: "Checking…" }));
  else if (!st.engine) kids.push(el("p", { class: "ed-note", text: "The speech engine files are missing. Update or reinstall Archy to get them." }));
  else {
    const have = !!st[c.model] && (!c.detect || st.speakers);
    // Always shown (before and after generating): captions with or without "User 1:" in front.
    kids.push(el("label", { class: "ed-check" },
      (() => { const b = el("input", { type: "checkbox" }); b.checked = !!c.label; b.addEventListener("change", () => { c.label = b.checked; ed.dirty = true; renderLanes(); renderProps(); renderCaptions(); }); return b; })(),
      "Show speaker names (User 1, User 2…) on the video and in the subtitle file"),
      el("p", { class: "ed-note", text: c.label ? "Each caption starts with the speaker's name, like \"User 1: hello\". Rename a speaker after generating to change it. Turn this off to show only the words." : "Only the words show, no names. Turn this on to put each speaker's name before their captions." }));
    if (c.dl || c.run) {
      d.capBar = el("i");
      d.capNote = el("span", { class: "sm" });
      kids.push(el("div", { class: "ed-progress-box" },
        el("div", { class: "ed-progress" }, d.capBar), d.capNote,
        el("button", { class: "btn danger", text: c.dl ? "Cancel download" : "Cancel", onclick: () => invoke("captions_cancel").catch(() => {}) })));
    } else {
      const model = CAP_MODELS.find((m) => m[0] === c.model);
      kids.push(el("label", { class: "ed-check" },
        (() => { const b = el("input", { type: "checkbox" }); b.checked = c.detect; b.addEventListener("change", () => { c.detect = b.checked; renderCaptions(); }); return b; })(),
        "Tell different speakers apart (User 1, User 2…)"));
      if (ed.info.tracks.includes("Discord") || ed.info.tracks.includes("Microphone")) kids.push(el("label", { class: "ed-check" },
        (() => { const b = el("input", { type: "checkbox" }); b.checked = c.voices; b.addEventListener("change", () => { c.voices = b.checked; }); return b; })(),
        "Listen to voices only (Discord and mic), so game sound doesn't drown the speech"));
      if (c.detect) kids.push(el("div", { class: "chips ed-chips", role: "group", "aria-label": "How many people talk" },
        [[0, "Auto"], [1, "1"], [2, "2"], [3, "3"], [4, "4"], [5, "5"], [6, "6"]].map(([n, label]) => el("button", { class: "chip", "aria-pressed": String(c.people === n),
          title: n ? `Exactly ${n} ${n === 1 ? "person talks" : "people talk"}` : "Let Archy work it out",
          onclick: () => { c.people = n; renderCaptions(); } }, label))),
        el("p", { class: "ed-note", text: "People talking: if one person keeps getting split into two, set the real number. Auto can split a quiet or crackly mic into a second person." }));
      kids.push(el("div", { class: "t2", text: "Caption look" }),
        el("div", { class: "chips ed-chips", role: "group", "aria-label": "Caption look before generating" },
          CAP_LOOKS.map(([label, look]) => lookChip(label, look, null, () => { c.look = label; for (let i = 0; i < c.spk.length; i++) if (!capItems().some((x) => x.speaker === i)) c.spk[i] = newSpeaker(i); renderCaptions(); }, `Start your captions with the ${label} look. Hover to see it on this frame.`))),
        el("p", { class: "ed-note", text: "Hover a look to see it on the picture before you pick it. Every look can be changed per speaker after generating." }),
        previewToggle());
      if (c.more) kids.push(el("div", { class: "chips ed-chips", role: "group", "aria-label": "Caption model" },
        CAP_MODELS.map(([id, name, hint, mb]) => el("button", { class: "chip", "aria-pressed": String(c.model === id), title: hint,
          onclick: () => { c.model = id; renderCaptions(); } }, `${name}${st[id] ? "" : ` · ${mb} MB`}`))),
        el("p", { class: "ed-note", text: model[2] + ". Stronger models read more words correctly but take longer on this PC." }));
      else kids.push(el("button", { class: "btn", text: "Try a stronger model", onclick: () => { c.more = true; renderCaptions(); } }));
      if (!have) {
        const mb = (st[c.model] ? 0 : model[3]) + (c.detect && !st.speakers ? 34 : 0);
        kids.push(el("button", { class: "btn primary full", text: `Get captions ready (about ${mb} MB, once)`, onclick: downloadCaptionModels }),
          el("p", { class: "ed-note", text: "Downloaded once from GitHub and kept on this PC. Nothing from your clips is sent." }));
      } else {
        const sel = selectedClip(), part = !!sel?.media.isRec;
        kids.push(el("div", { class: "ed-row" },
          el("button", { class: "btn primary", text: "Generate whole clip", onclick: () => generateCaptions("all") }),
          el("button", { class: "btn", text: part ? `Generate selected clip (${mmss(sel.in)}-${mmss(sel.out)})` : "Generate selected clip", disabled: part ? null : "", title: "The clip you selected on the Clip track", onclick: () => generateCaptions("part") })),
          el("p", { class: "ed-note", text: `Estimated about ${mmss(ed.info.duration * CAP_SPEED[c.model])} for the whole clip on a PC without a dedicated graphics card; a faster PC takes less.` }));
      }
    }
    // Speakers found: name, colour, font, size and where their captions sit.
    const used = [...new Set(capItems().map((i) => i.speaker))].sort();
    if (used.length) {
      kids.push(el("div", { class: "t2", text: `${capItems().length} captions · ${used.length} ${used.length === 1 ? "speaker" : "speakers"}` }));
      for (const n of used) {
        const sp = capSpeaker(n);
        const name = el("input", { class: "input cap-name", value: sp.name, "aria-label": "Speaker name", placeholder: `User ${n + 1}`, maxlength: "24", title: "Type a new name for this speaker" });
        // Renames as you type (timeline, on-video label, subtitle file); an empty box falls back to "User N" when you leave it.
        name.addEventListener("input", () => { sp.name = name.value.trim() || `User ${n + 1}`; ed.dirty = true; renderLanes(); });
        name.addEventListener("change", () => { name.value = sp.name; renderCaptions(); renderProps(); });
        const flag = (label, key, dflt) => el("label", { class: "ed-check" },
          (() => { const b = el("input", { type: "checkbox" }); b.checked = dflt ? sp[key] !== false : !!sp[key]; b.addEventListener("change", () => { sp[key] = b.checked; applySpeaker(n); renderCaptions(); }); return b; })(), label);
        const tint = (label, key, none, fallback) => {
          const cur = sp[key] || "";
          const pk = el("input", { type: "color", class: "ed-colorpick", "aria-label": `${sp.name}: ${label}`, value: /^#[0-9a-f]{6}/i.test(cur) ? cur.slice(0, 7) : fallback });
          pk.addEventListener("input", () => { sp[key] = pk.value; applySpeaker(n); }); pk.addEventListener("change", () => renderCaptions());
          return el("div", { class: "ed-colorrow" }, el("span", { class: "ed-note", text: label }), el("div", { class: "ed-row" },
            ...(none ? [el("button", { class: "ed-swatch none", title: "None", "aria-label": `${label}: none`, "aria-pressed": String(!cur), onclick: () => { sp[key] = ""; applySpeaker(n); renderCaptions(); } })] : []),
            ["#000000", "#FFFFFF", "#000000B3", "#FFE14D", "#7A3CFF", "#E5484D"].map((col) => el("button", { class: "ed-swatch", style: `background:${col}`, "aria-label": `${label} ${col}`, "aria-pressed": String(cur === col),
              onclick: () => { sp[key] = col; applySpeaker(n); renderCaptions(); } })), pk));
        };
        kids.push(el("div", { class: "cap-spk" },
          el("label", { class: "ed-note", text: "Name (click to rename)" }),
          name,
          used.length > 1 ? (() => {
            const sel = el("select", { class: "ed-select", "aria-label": `Merge ${sp.name} into another speaker` }, el("option", { value: "", text: "Same person as…" }),
              ...used.filter((o) => o !== n).map((o) => el("option", { value: String(o), text: capSpeaker(o).name })));
            sel.addEventListener("change", () => {
              if (sel.value === "") return;
              snap();
              const to = Number(sel.value);
              for (const it of capItems()) if (it.speaker === n) { it.speaker = to; it.moved = false; styleCaption(it); }
              ed.dirty = true; renderLanes(); renderCaptions(); renderProps();
            });
            return sel;
          })() : null,
          el("div", { class: "ed-row", role: "group", "aria-label": `${sp.name} colour` }, CAP_COLORS.map((col) => el("button", {
            class: "ed-swatch", style: `background:${col}`, "aria-label": col, "aria-pressed": String(sp.color === col),
            onclick: () => { sp.color = col; applySpeaker(n); renderCaptions(); } })).concat(
            (() => { const pk = el("input", { type: "color", class: "ed-colorpick", "aria-label": `${sp.name}: pick any colour`, value: /^#[0-9a-f]{6}$/i.test(sp.color) ? sp.color : "#ffffff" });
              pk.addEventListener("input", () => { sp.color = pk.value; applySpeaker(n); }); pk.addEventListener("change", () => renderCaptions()); return pk; })())),
          fontPicker(sp.font, (v) => { sp.font = v; applySpeaker(n); }),
          sizeSlider("Size", sp.size * 100, 2, 20, (v) => { sp.size = v / 100; applySpeaker(n); }),
          el("div", { class: "t2", text: "Look" }),
          el("div", { class: "chips ed-chips", role: "group", "aria-label": "Caption look" },
            CAP_LOOKS.map(([label, look]) => lookChip(label, look, () => sp, () => { snap(); applyCapLook(n, look); renderCaptions(); renderLanes(); }, `Give ${sp.name}'s captions the ${label} look. Hover to see it on this frame.`))),
          el("div", { class: "chips ed-chips", role: "group", "aria-label": "Your saved looks" },
            savedLooks().map(({ name: nm, look }) => el("span", { class: "ed-savedlook" },
              lookChip(nm, look, () => sp, () => { snap(); applySavedLook(n, look, false); renderCaptions(); renderLanes(); }, `Give ${sp.name}'s captions your saved look "${nm}". Hover to see it on this frame.`),
              el("button", { class: "chip", title: `Forget "${nm}"`, "aria-label": `Delete saved look ${nm}`, text: "×", onclick: () => { storeLooks(savedLooks().filter((x) => x.name !== nm)); renderCaptions(); } })))),
          (() => {
            const nm = el("input", { class: "input", placeholder: "Name this look", maxlength: "24", "aria-label": "Name for the look you save" });
            const save = () => { const v = nm.value.trim(); if (!v) { nm.focus(); return; } saveLook(v, sp); toast(`Saved "${v}"`); renderCaptions(); };
            nm.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
            return el("div", { class: "ed-row" }, nm,
              el("button", { class: "btn", text: "Save look", title: "Keep this speaker's style to reuse on any speaker or clip", onclick: save }),
              used.length > 1 ? el("button", { class: "btn", text: "Use on all speakers", title: "Give every speaker this speaker's style (names and positions stay)",
                onclick: () => { snap(); const look = {}; for (const k of LOOK_FIELDS) if (sp[k] !== undefined) look[k] = sp[k]; applySavedLook(n, look, true); renderCaptions(); renderLanes(); } }) : null);
          })(),
          el("label", { class: "ed-check" },
            (() => { const b = el("input", { type: "checkbox" }); b.checked = !!sp.hl; b.addEventListener("change", () => { sp.hl = b.checked ? (sp.hl || "#FFE14D") : ""; applySpeaker(n); renderCaptions(); }); return b; })(),
            "Highlight the word being said"),
          ...(sp.hl ? [tint("Highlight colour", "hl", false, "#FFE14D"), el("p", { class: "ed-note", text: "Word timing is an estimate (spread by word length), so the light can drift a little on long lines." })] : []),
          el("div", { class: "ed-row" }, flag("Bold", "bold", true), flag("Italic", "italic"), flag("Shadow", "shadow"), flag("ALL CAPS", "upper")),
          flag("Outline", "outline", true),
          ...(sp.outline !== false ? [tint("Outline colour", "outlineColor", false, "#000000"),
            numSlider("Outline width", (sp.outlineW ?? 0.14) * 100, 2, 30, 1, (v) => `${Math.round(v)}%`, (v) => { sp.outlineW = v / 100; applySpeaker(n); })] : []),
          tint("Background box", "bg", true, "#000000"),
          numSlider("Letter spacing", (sp.spacing || 0) * 100, 0, 40, 1, (v) => `${Math.round(v)}%`, (v) => { sp.spacing = v / 100; applySpeaker(n); }),
          chipGroup2("Align", [["left", "Left"], ["center", "Centre"], ["right", "Right"]], sp.align || "center", (v) => { sp.align = v; applySpeaker(n); renderCaptions(); }),
          el("div", { class: "chips ed-chips", role: "group", "aria-label": "Position" },
            [["Top", 0.12], ["Middle", 0.5], ["Bottom", 0.88]].map(([label, y]) => el("button", { class: "chip", "aria-pressed": String(Math.abs(sp.y - y) < 0.02),
              onclick: () => { sp.y = y; applySpeaker(n, true); renderCaptions(); } }, label))),
          sizeSlider("Height", sp.y * 100, 5, 95, (v) => { sp.y = v / 100; applySpeaker(n, true); }),
          sizeSlider("Left / right", (sp.x ?? 0.5) * 100, 5, 95, (v) => { sp.x = v / 100; applySpeaker(n, true); })));
      }
      // Every line: click the time to jump there, rewrite the words, nudge the times, or remove it.
      const num = (it, key) => {
        const i = el("input", { class: "input cap-t", type: "number", step: "0.1", min: "0", max: ed.total.toFixed(1), value: it[key].toFixed(1), "aria-label": key === "start" ? "Starts at (seconds)" : "Ends at (seconds)" });
        i.addEventListener("change", () => {
          const v = clamp(Number(i.value) || 0, 0, ed.total);
          if (key === "start") it.start = Math.min(v, it.end - 0.1); else it.end = Math.max(v, it.start + 0.1);
          i.value = it[key].toFixed(1); ed.dirty = true; renderLanes();
        });
        return i;
      };
      const rows = capItems().sort((a, b) => a.start - b.start).map((it) => {
        const t = el("textarea", { class: "cap-text", rows: "1", "aria-label": "Caption words" });
        t.value = it.text;
        const grow = () => { t.style.height = "auto"; t.style.height = t.scrollHeight + "px"; };
        t.addEventListener("input", () => { it.text = t.value; ed.dirty = true; grow(); });
        t.addEventListener("change", renderLanes);
        t.addEventListener("focus", () => { select(it.id); });
        queueMicrotask(grow);
        return el("div", { class: "cap-row" + (it.id === ed.selected ? " on" : ""), "data-id": String(it.id) },
          el("button", { class: "cap-go", title: "Jump to this line", "aria-label": `Jump to ${fmt(it.start)}`, onclick: () => seek(it.start) },
            capSpeaker(it.speaker).name),
          t,
          el("div", { class: "cap-times" }, num(it, "start"), el("span", { text: "to" }), num(it, "end"),
            el("button", { class: "cap-del", title: "Delete this line", "aria-label": "Delete this caption line",
              onclick: () => { snap(); ed.items = ed.items.filter((x) => x.id !== it.id); if (ed.selected === it.id) ed.selected = null; ed.dirty = true; renderLanes(); renderProps(); renderCaptions(); renderExport(); } }, svgEl(ICON_D.trash))));
      });
      kids.push(captionTidy());
      kids.push(el("div", { class: "t2", text: "Caption lines" }), el("div", { class: "cap-list" }, ...rows),
        el("button", { class: "btn", text: "Add a line at the playhead", onclick: addCaption }));
      kids.push(el("p", { class: "ed-note", text: "To put a caption anywhere, drag it on the video. The sliders move all of one speaker's captions at once." }));
      kids.push(el("p", { class: "ed-note", text: "Click a caption on the Captions track to fix its words, change its font or colour, split it (S), or delete it." }),
        el("button", { class: "btn danger", text: "Delete all captions", onclick: () => {
          snap(); ed.items = ed.items.filter((i) => !i.cap); ed.selected = null; ed.dirty = true;
          renderLanes(); renderProps(); renderCaptions(); renderExport();
        } }));
    }
  }
  box.replaceChildren(...kids);
  updateCapBars();
}

const srtTime = (t) => {
  const ms = Math.round(Math.max(0, t) * 1000), p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

/// Writes the captions next to an export as .srt (times follow the trim; the name shows when several people speak).
async function saveSrt(mine, saveTo) {
  const caps = mine.items.filter((i) => i.cap && i.text.trim() && i.end > 0 && i.start < mine.total).sort((a, b) => a.start - b.start);
  if (!caps.length) return;
  const many = !!mine.cap.label;
  const text = caps.map((i, k) => `${k + 1}\n${srtTime(Math.max(i.start, 0))} --> ${srtTime(Math.min(i.end, mine.total))}\n${many ? `${mine.cap.spk[i.speaker]?.name || `User ${i.speaker + 1}`}: ` : ""}${i.text.trim()}\n`).join("\n");
  try { await invoke("save_srt", { path: saveTo.replace(/\.[^.\\/]+$/, "") + ".srt", text }); toast("Subtitle file saved next to the video"); }
  catch (e) { toast(String(e)); }
}

function section(title, body) {
  return el("div", { class: "ed-section" }, el("h3", { text: title }), body);
}

/// Preview full screen: the stage (video + drawn overlays) goes fullscreen; CSS keeps its shape.
function toggleFull() {
  if (document.fullscreenElement) document.exitFullscreen();
  else ed.dom.stage.requestFullscreen().catch(() => toast("Full screen isn't available here"));
}

// ---------- clips and the single clock ----------
// One clock (ed.t, timeline seconds) drives everything. A clip's picture comes from its own <video>
// (the recording keeps ed.dom.video; imported files get one each in ed.pool), a gap plays black.
const curClip = () => (ed ? Clips.clipAt(ed.clips, ed.t, ed.selClip) : null);
const shownClip = () => curClip() || (ed && ed.t >= ed.total - 0.001 ? Clips.clipAt(ed.clips, ed.total - 0.001, ed.selClip) : null);
const clipById = (id) => ed.clips.find((c) => c.id === id) || null;
const selectedClip = () => (ed.selClip == null ? null : clipById(ed.selClip));
const allEls = () => [ed.dom.video, ...ed.pool.values()];

function mediaEl(c) {
  if (c.media.isRec) return ed.dom.video;
  let v = ed.pool.get(c.media.path);
  if (!v) {
    v = el("video", { playsinline: true, preload: "auto" });
    v.style.cssText = "position:absolute;inset:0;width:100%;height:100%;background:#000;visibility:hidden";
    v.src = fileSrc(c.media.path);
    ed.dom.world.insertBefore(v, ed.dom.vig);
    ed.pool.set(c.media.path, v);
  }
  return v;
}

/// Show the picture of clip `c` only (null = black).
function showClip(c) {
  const mine = c ? mediaEl(c) : null;
  for (const v of allEls()) v.style.visibility = v === mine ? "visible" : "hidden";
  if (mine && !c.media.isRec) mine.style.objectFit = c.fit === "fill" ? "cover" : "contain";
}

/// Clips with no video clock to follow in the preview: a held frame, or one playing backwards (stepped by seeking, silent).
const wallClock = (c) => !!c && (c.freeze || c.rev || !!ed?.shuttle);

/// Put the right element on the right frame and (if playing) running at the clip's speed, with its sound.
function engage() {
  const c = curClip();
  const cur = c ? mediaEl(c) : null;
  for (const v of allEls()) if (v !== cur && !v.paused) v.pause();
  showClip(shownClip());
  applyVolumes();
  if (!c) { stopAudio(); return; }
  if (wallClock(c)) {                                   // a held frame, or a clip playing backwards: no sound, the picture is placed by time
    stopAudio();
    if (!cur.paused) cur.pause();
    const at = Clips.srcTime(c, ed.t);
    if (Math.abs(cur.currentTime - at) > 0.001) cur.currentTime = at;
    return;
  }
  const sp = Clips.speedAt(c, cur.currentTime);
  cur.playbackRate = clamp(sp, 0.0625, 16);
  if (!c.media.isRec) { cur.muted = !!c.mute; cur.volume = clamp((c.vol ?? 100) / 100, 0, 1); }
  if (ed.playing) {
    if (cur.paused) cur.play().catch(() => {});
    if (!c.media.isRec) stopAudio();
    else if (!audioInSync(cur.currentTime, sp, 0.1)) startAudio(cur.currentTime, sp); // cutting to the next bit of the same footage keeps playing
  }
}

/// Move the playhead. Safe while playing.
function seek(t) {
  ed.t = clamp(t, 0, Math.max(0, ed.total));
  const c = curClip();
  if (c) {
    const v = mediaEl(c), s = Clips.srcTime(c, ed.t);
    if (Math.abs(v.currentTime - s) > 0.001) v.currentTime = s;
  }
  ed.gapAt = performance.now();
  stopAudio();
  engage();
  ed.dirty = true; ed.lastT = -1;
}

function setPlaying(on) {
  if (!ed || on === ed.playing) return;
  if (!on) { ed.shuttle = 0; ed.lastT = -1; }
  if (on && !ed.clips.length) return;
  if (on && ed.t >= ed.total - 0.02) seek(0);
  ed.playing = on;
  ed.gapAt = performance.now();
  setPlayIcon(on);
  if (on) engage();
  else { for (const v of allEls()) v.pause(); stopAudio(); }
}
function togglePlay() { setPlaying(!ed.playing); }

/// J / K / L shuttle. `ed.shuttle` is the signed speed while it is not plain forward play (0 = normal play or stopped): 2, 4, 8 forward and -1 .. -8 backwards.
/// Shuttling has no sound and moves the picture by seeking, the same way a backwards clip does.
const SHUTTLE_MAX = 8;
function setShuttle(n) {
  if (!ed || !ed.clips.length) return;
  n = clamp(n, -SHUTTLE_MAX, SHUTTLE_MAX);
  if (!n) { setPlaying(false); return; }
  if (n < 0 && ed.t <= 0.02) return;
  const was = ed.playing;
  ed.shuttle = n === 1 ? 0 : n;
  ed.shutClip = undefined;
  if (was) { ed.gapAt = performance.now(); setPlayIcon(true); engage(); return; }
  if (n > 0) { setPlaying(true); return; }
  ed.playing = true; ed.gapAt = performance.now(); setPlayIcon(true); engage();
}
/// L (dir 1) / J (dir -1): faster in that direction; the other key slows the other way down first.
function shuttleKey(dir) {
  const now = ed.playing ? (ed.shuttle || 1) : 0;
  const next = !now ? dir : Math.sign(now) === dir ? now * 2 : now / 2;
  setShuttle(Math.abs(next) < 1 ? 0 : next);
}

/// The clip ended: carry on into the next one (no re-seek when it is the next bit of the same footage), cross a gap, or stop at the end.
function handoff(prev) {
  if (ed.t >= ed.total - 0.001) { ed.t = ed.total; setPlaying(false); return; }
  const n = curClip();
  if (n) {
    const v = mediaEl(n), s = Clips.srcTime(n, ed.t);
    const same = prev && !wallClock(n) && !wallClock(prev) && mediaEl(prev) === v && Math.abs(v.currentTime - s) < 0.15 && prev.speed === n.speed;
    if (!same) v.currentTime = s;
    if (!same) stopAudio();
  }
  engage();
}

/// One frame of J / L shuttling: the clock runs on wall time at the shuttle speed and the picture is moved by seeking.
function shuttleStep(dt) {
  ed.t = clamp(ed.t + dt * ed.shuttle, 0, ed.total);
  if (ed.t <= 0 || ed.t >= ed.total) { setPlaying(false); return; }
  const c = curClip();
  if (c !== ed.shutClip) { ed.shutClip = c; engage(); }
  if (!c) return;
  const v = mediaEl(c), at = Clips.srcTime(c, ed.t);
  if (!v.seeking && Math.abs(v.currentTime - at) > 0.03) v.currentTime = at;
}

/// Called every frame while playing: the clock follows the clip's own video, or runs on its own through a gap.
function advance(ts) {
  const dt = Math.min(0.25, (ts - ed.gapAt) / 1000);
  ed.gapAt = ts;
  if (ed.shuttle) { shuttleStep(dt); return; }
  const c = curClip();
  if (!c) {
    ed.t += dt;
    if (ed.t >= ed.total - 0.001) { handoff(null); return; }
    if (curClip()) handoff(null);
    return;
  }
  if (wallClock(c)) {                                   // no video clock to follow: a held frame or a backwards clip runs on wall time, like a gap
    ed.t += dt;
    if (ed.t >= Clips.clipEnd(c) - 0.02) { ed.t = Clips.clipEnd(c); handoff(c); return; }
    if (c.rev) {                                        // step the picture back through the source, one seek at a time
      const v = mediaEl(c), at = Clips.srcTime(c, ed.t);
      if (!v.seeking && Math.abs(v.currentTime - at) > 0.02) v.currentTime = at;
    }
    return;
  }
  const v = mediaEl(c);
  if (!v.seeking && v.readyState >= 2) {
    const tt = Clips.toTimeline(c, v.currentTime);
    if (Math.abs(tt - ed.t) < 1 || v.paused === false) ed.t = Math.max(ed.t, tt);
  }
  if (v.paused && !v.seeking) v.play().catch(() => {});
  if (ed.t >= Clips.clipEnd(c) - 0.02) { ed.t = Clips.clipEnd(c); handoff(c); }
}

function tick(ts) {
  if (!ed) return;
  try { tickBody(ts); } catch (e) { tickFailed(e); }
  if (ed) ed.raf = requestAnimationFrame(tick);   // one bad frame must never stop the editor
}
/// A frame failed: log it, tell the user once, and stop the one part most likely to repeat the error.
function tickFailed(e) {
  const key = String(e?.message || e);
  if (key !== ed?.lastTickError) { console.error(e); reportError(e); }   // the same error every frame is logged once, not 60 times a second
  if (ed) ed.lastTickError = key;
  if (ed?.bleepOn) { ed.bleepPreview = false; try { restoreBleep(); } catch { /* the sound graph is gone: nothing left to restore */ } }
}
/// Puts the sound back the way it was before a bleep: the recording's gain, the clip's own mute, no tone.
function restoreBleep() {
  ed.bleepOn = false;
  const a = ed.audio, c = curClip();
  if (a.out) a.out.gain.setTargetAtTime(1, a.ctx.currentTime, 0.004);
  if (a.tone) a.tone.gain.setTargetAtTime(0, a.ctx.currentTime, 0.004);
  if (c && !c.media.isRec) mediaEl(c).muted = !!c.mute;
  if (ed.bleepPreview === false && ed.dom.bleepBox && !ed.dom.bleepBox.closest(".ed-pane")?.hidden) renderBleep();
}
function tickBody(ts) {
  if (!ed) return;
  const d = ed.dom;
  if (ed.playing && ed.loop) {
    const [lo, hi] = loopSpan();
    if (ed.t >= hi - 0.06 || ed.t < lo - 0.05) seek(lo);
  }
  if (ed.playing) advance(ts);
  const t = ed.t;
  const c = shownClip();
  followClip(c, t);
  syncCamera(t);
  syncBleep(t);
  syncAimOver();   // the crosshair and path travel with the playhead
  syncTrkOver();
  syncAutomate();
  syncReframe(t);
  updateMeters();
  if (t !== ed.lastT) {
    ed.lastT = t;
    const p = pct(t);
    d.head.style.left = p;
    if (d.laneHead) d.laneHead.style.left = p;
    if (d.rknob) d.rknob.style.left = p;
    syncOverviewHead();
    if (ed.center && !ed.headGrab) {                     // Center playhead: the timeline slides, the playhead stays mid-view
      const sc = d.tls;
      sc.scrollLeft = Math.max(0, t * ed.pps - (sc.clientWidth - TL_LABEL) / 2);
    } else if (ed.playing) {                             // the view follows the playhead during playback
      const x = t * ed.pps, sc = d.tls;
      if (x > sc.scrollLeft + sc.clientWidth - TL_LABEL - 24 || x < sc.scrollLeft) sc.scrollLeft = Math.max(0, x - 40);
    }
    const frameNo = ed.headGrab ? `  ·  frame ${Math.round(t * frameRate())}` : "";   // while scrubbing: the exact frame
    const label = `${fmt(t, ed.pps >= 200 ? 2 : 1)} / ${fmt(ed.total, ed.pps >= 200 ? 2 : 1)}${frameNo}${ed.shuttle ? `  ${ed.shuttle < 0 ? "◀◀" : "▶▶"} ${Math.abs(ed.shuttle)}x` : ""}`;
    if (label !== ed.lastLabel) { ed.lastLabel = label; d.time.textContent = label; }
  }
  // Overlay videos follow the clock: right spot in their loop, playing when it plays.
  let moving = false;
  for (const it of ed.items) {
    if (it.kind !== "video" && it.kind !== "audio") continue;
    const e = it.el;
    const sound = it.kind === "audio";
    if (!shownAt(it, t) && (sound || it.id !== ed.selected)) { if (!e.paused) e.pause(); continue; }
    const len = it.media.info.duration || 1;
    const into = Math.max(0, t - it.start) + (it.offset || 0);
    const local = sound ? Math.min(into, len) : into % len;
    const playing = ed.playing && !ed.shuttle && shownAt(it, t) && (!sound || into < len);
    if (Math.abs(e.currentTime - local) > (playing ? 0.25 : 0.04) && !e.seeking) e.currentTime = local;
    if (playing && e.paused) e.play().catch(() => {});
    if (!playing && !e.paused) e.pause();
    const vol = effectiveVolume(it) * (it.vk?.length ? Clips.volAt(it.vk, into) : 1);
    e.muted = !playing || !vol || !!ed.bleepOn;
    e.volume = Math.min(1, vol / 100);
    if (!sound) moving = true;
  }
  if (moving) ed.dirty = true;
  // Redraw only when what's on screen changes.
  let sig = "", live = false;
  for (const it of ed.items) {
    if (!shownAt(it, t)) continue;
    sig += it.id + ",";
    if (hasAnim(it) || it.hl || it.trk != null) live = true;
  }
  // While playing, anything that moves with time (an animation, a word highlight, a keyframed move) needs a fresh frame each tick, not only after an edit or a seek.
  if (ed.playing && live) ed.dirty = true;
  if (ed.dirty || sig !== ed.sig) { ed.sig = sig; ed.dirty = false; drawPreview(t); }
  // The recording's sound: load the next window in time, and re-align if it has drifted (twice a second).
  const a = ed.audio, cur = curClip();
  if (ed.playing && cur?.media.isRec && a.buffers) {
    const s = d.video.currentTime;
    if (!a.loading && isFinite(a.winEnd) && s > a.winEnd - 12) moveAudioWindow(s);
    if (a.sources.length && ts - ed.driftAt > 500) {
      ed.driftAt = ts;
      // Re-aligning cuts the sound for a moment, so only do it for a real drift and not while the picture is stalled.
      const v = d.video;
      if (!v.seeking && v.readyState >= 3 && !audioInSync(s, Clips.speedAt(cur, s), 0.12)) startAudio(s, Clips.speedAt(cur, s));
    }
  }
  // A speed line: the picture and the sound change speed smoothly as the playhead moves along it.
  if (ed.playing && cur && Clips.hasAuto(cur, "speed")) {
    const v = mediaEl(cur), r = Clips.speedAt(cur, v.currentTime);
    const pr = clamp(r, 0.0625, 16);   // the browser refuses rates outside this; the saved video still uses the real one
    if (Math.abs(v.playbackRate - pr) > 0.01) v.playbackRate = pr;
    if (cur.media.isRec) retuneAudio(v.currentTime, r);
  }
}

// ---------- try-on: see a thing on the current frame before adding it ----------
/// Draws the try-on item (not on any track) over the frame, with a dashed outline so it reads as a preview.
function drawGhost(ctx, W, H, k) {
  const g = ed.ghost?.it;
  if (!g || (g.img && !g.img.complete)) return;
  ctx.save();
  drawItem(ctx, g, W, H, null);
  const [w, h] = itemSize(g, W, H);
  ctx.setLineDash([6 / k, 4 / k]);
  ctx.lineWidth = 1.5 / k;
  ctx.strokeStyle = "rgba(255,255,255,.85)";
  ctx.strokeRect(g.x * W - w / 2, g.y * H - h / 2, w, h);
  ctx.restore();
}

/// Show `it` on the frame (null = take it away). `add` is what Add to track does for it.
function setGhost(it, add) {
  if (!ed) return;
  ed.ghost = it ? { it, add } : null;
  if (!it) ed.ghostPin = false;
  renderGhostBar();
  ed.dirty = true; ed.lastT = -1;
}

/// The bar over the picture while a try-on is pinned: add it for real, or drop it.
function renderGhostBar() {
  const bar = ed.dom.ghostBar;
  if (!bar) return;
  bar.hidden = !(ed.ghostPin && ed.ghost);
  if (bar.hidden) return;
  const name = ed.ghost.it.name || ed.ghost.it.text || "this";
  bar.replaceChildren(
    el("span", { class: "ed-ghostname", text: `Preview: ${name}` }),
    el("button", { class: "btn primary", text: "Add to track", onclick: () => { const g = ed.ghost; setGhost(null); g.add(); } }),
    el("button", { class: "btn", text: "Cancel", onclick: () => setGhost(null) }));
}

/// Makes `btn` preview `make()` while hovered or focused; a click adds it, or (with Preview first on) pins the preview and asks.
function tryOn(btn, make, add) {
  const show = () => { if (ed && !ed.ghostPin) setGhost(make(), add); };
  const hide = () => { if (ed && !ed.ghostPin) setGhost(null); };
  btn.addEventListener("pointerenter", show);
  btn.addEventListener("focus", show);
  btn.addEventListener("pointerleave", hide);
  btn.addEventListener("blur", hide);
  btn.addEventListener("click", () => {
    if (ed.previewFirst) { ed.ghostPin = true; setGhost(make(), add); ed.ghostPin = true; renderGhostBar(); return; }
    setGhost(null);
    add();
  });
  return btn;
}

/// The "Preview first" switch shared by the Text, Images and Captions panels.
function previewToggle() {
  const b = el("input", { type: "checkbox" });
  b.checked = ed.previewFirst;
  b.addEventListener("change", () => { ed.previewFirst = b.checked; setGhost(null); renderTools(); renderCaptions(); });
  return el("label", { class: "ed-check", title: "Clicking a style, image or sticker shows it on this frame first. Then choose Add to track or Cancel." }, b, "Preview first, then add");
}

/// Cover-ups on the preview: one box per cover showing now, laid over the picture (so it follows the zoom) and under the text.
/// Blur and Spotlight look as they will save. Mosaic shows as a coarse blur with a grid; the saved video has real square pixels.
function syncCovers(t) {
  const host = ed.dom.covers, W = host.clientWidth || 1280;
  const live = ed.items.filter((it) => it.kind === "cover" && shownAt(it, t));
  while (host.children.length > live.length) host.lastChild.remove();
  live.forEach((it, i) => {
    const box = host.children[i] || host.appendChild(el("div", { class: "ed-cover" }));
    const f = atFollow(it, t);
    const a = it.amount ?? 0.6, k = W / 1280;
    const sig = `${it.mode}|${f.x}|${f.y}|${it.w}|${it.h}|${a}|${k}`;
    if (box.dataset.sig === sig) return;                 // nothing changed: leave the (costly) blur layer alone
    box.dataset.sig = sig;
    box.className = `ed-cover ${it.mode}`;
    box.style.cssText = `left:${(f.x - it.w / 2) * 100}%;top:${(f.y - it.h / 2) * 100}%;width:${it.w * 100}%;height:${it.h * 100}%;`;
    if (it.mode === "blur") box.style.backdropFilter = `blur(${((4 + a * 36) * k).toFixed(1)}px)`;
    else if (it.mode === "mosaic") { box.style.backdropFilter = `blur(${((3 + a * 10) * k).toFixed(1)}px)`; box.style.setProperty("--cell", `${((6 + a * 42) * k).toFixed(1)}px`); }
    else box.style.boxShadow = `0 0 0 100vmax rgba(0,0,0,${(0.15 + a * 0.6).toFixed(2)})`;
  });
}

function drawPreview(t) {
  const c = ed.dom.canvas;
  const ctx = c.getContext("2d");
  const { width: W, height: H } = ed.info;
  const k = c.width / W;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.setTransform(k, 0, 0, k, 0, 0);
  syncCovers(t);
  for (const it of drawOrder()) {
    if (it.kind === "cover") continue;               // covers are page elements under the canvas (they blur the picture itself)
    const shown = shownAt(it, t);
    if (!shown && it.id !== ed.selected) continue;
    // The selected item shows faintly outside its time, so it can still be placed.
    ctx.globalAlpha = shown ? 1 : 0.35;
    drawItem(ctx, atFollow(it, t), W, H, t);
  }
  ctx.globalAlpha = 1;
  drawGhost(ctx, W, H, k);
  const sel0 = selectedItem(), sel = sel0 && sel0.kind !== "audio" ? atFollow(sel0, t) : sel0;
  if (sel && sel.kind !== "audio") {
    const [w, h] = itemSize(sel, W, H);
    const x = sel.x * W - w / 2, y = sel.y * H - h / 2;
    ctx.setLineDash([6 / k, 4 / k]);
    ctx.lineWidth = 2 / k;
    ctx.strokeStyle = "#4D8DFF";
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);
    ctx.fillStyle = "#4D8DFF";
    const hs = 12 / k;
    ctx.fillRect(x + w - hs / 2, y + h - hs / 2, hs, hs);
  }
  syncAimOver();
  syncTrkOver();
}

// ---------- moving and resizing on the video ----------
function stagePointer(canvas) {
  let drag = null;
  const toClip = (e) => {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width * ed.info.width, (e.clientY - r.top) / r.height * ed.info.height];
  };
  canvas.addEventListener("pointerdown", (e) => {
    const { width: W, height: H } = ed.info;
    const [px, py] = toClip(e);
    const k = canvas.getBoundingClientRect().width / W; // screen px per clip px
    const t = ed.t;
    const sel = selectedItem()?.kind === "audio" ? null : selectedItem();
    const box = (it0) => { const it = atFollow(it0, t), [w, h] = itemSize(it, W, H); return [it.x * W - w / 2, it.y * H - h / 2, w, h]; };
    if (sel) {
      const [x, y, w, h] = box(sel);
      if (Math.abs(px - (x + w)) < 14 / k && Math.abs(py - (y + h)) < 14 / k) {
        const f0 = atFollow(sel, t);
        drag = { mode: "resize", it: sel, cx: f0.x * W, cy: f0.y * H, d0: Math.hypot(px - f0.x * W, py - f0.y * H), w0: sel.w, h0: sel.h, s0: sel.size };
      }
    }
    if (!drag) {
      const hit = drawOrder().reverse().find((it) => {
        if (!shownAt(it, t) && it.id !== ed.selected) return false;
        const [x, y, w, h] = box(it);
        return px >= x && px <= x + w && py >= y && py <= y + h;
      });
      if (hit) {
        if (ed.selected !== hit.id) select(hit.id);
        const hf = atFollow(hit, t);
        drag = { mode: "move", it: hit, dx: px - hf.x * W, dy: py - hf.y * H, mates: groupOf(hit).filter((m) => m !== hit && typeof m.x === "number").map((m) => [m, m.x, m.y]), hx: hit.x, hy: hit.y };
      } else drag = { mode: "click", x: e.clientX, y: e.clientY };
    }
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag || drag.mode === "click") return;
    const { width: W, height: H } = ed.info;
    const [px, py] = toClip(e);
    const it = drag.it;
    const kt = drag.mode === "move" ? keyTarget(it) : null;
    if (kt) {                                                // an item on keyframes: dragging it here keys it here
      if (!drag.keyed) { snap(); drag.keyed = true; }
      const [wx, wy] = [(px - drag.dx) / W, (py - drag.dy) / H];
      Clips.keyItemAt(kt.c, kt.tr, kt.s, it.x, it.y, clamp(wx, 0, 1), clamp(wy, 0, 1));
    } else if (drag.mode === "move" && itemTrack(it)?.tr.manual && itemTrack(it).tr.on !== false) {
      if (!drag.warned) { drag.warned = true; toast("This item moves on keyframes: put the playhead inside its length (Start to End) to key it"); }
    } else if (drag.mode === "move") {
      const fo = followOff(it, ed.t);   // a glued item is dragged where it shows; what is saved is its place before the follow moves it
      it.x = clamp((px - drag.dx) / W - fo.dx, 0, 1);
      it.y = clamp((py - drag.dy) / H - fo.dy, 0, 1);
      if (it.cap) it.moved = true;
      for (const [m, mx, my] of drag.mates || []) {         // the rest of its group moves by the same amount
        m.x = clamp(mx + it.x - drag.hx, 0, 1); m.y = clamp(my + it.y - drag.hy, 0, 1);
        if (m.cap) m.moved = true;
      }
    } else {
      const f = Math.hypot(px - drag.cx, py - drag.cy) / Math.max(1, drag.d0);
      if (it.kind === "cover") { it.w = clamp(drag.w0 * f, 0.02, 1); it.h = clamp(drag.h0 * f, 0.02, 1); }
      else if (it.kind !== "text") it.w = clamp(drag.w0 * f, 0.03, 1.5);
      else it.size = clamp(drag.s0 * f, 0.02, 0.3);
    }
    ed.dirty = true;
  });
  canvas.addEventListener("pointerup", (e) => {
    if (drag?.mode === "click" && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) togglePlay();
    else if (drag?.mode === "resize" || drag?.keyed) renderProps();
    drag = null;
  });
}

// ---------- timeline: playhead ----------
// The timeline is drawn in pixels (ed.pps per second) inside a scroller, so it grows with the content
// like CapCut's: the track is always the content plus empty room. Only the clips are ever exported.
const TL_LABEL = 158;               // label column + gap, px (matches the CSS grid)
const PPS_MIN = 5, PPS_MAX = 2400;   // 2400 px per second: one frame of 60 fps video is 40 px wide, so even a 1 second clip can be cut to the frame
const FRAME_LABEL_BELOW = 0.25;   // ruler steps finer than this are whole frames and are labelled in frames
const RULER_STEPS = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
const ZOOM_SLIDER = 1000;
/// The zoom slider is logarithmic so the first notches still move the view a lot and the last ones reach single frames.
const zoomToSlider = (pps) => Math.round((Math.log(pps / PPS_MIN) / Math.log(PPS_MAX / PPS_MIN)) * ZOOM_SLIDER);
const zoomFromSlider = (v) => PPS_MIN * Math.pow(PPS_MAX / PPS_MIN, v / ZOOM_SLIDER);
/// Ruler label for a tick at `s` seconds: whole seconds as 12s / 1:05, finer steps with their fraction, frame-level steps as "12s 14f".
function tickLabel(s, step) {
  const m = Math.floor(s / 60), r = s - m * 60;
  if (step < FRAME_LABEL_BELOW) {                        // zoomed to frames: seconds plus the frame inside that second
    const fps = frameRate(), whole = Math.floor(r + 1e-6), f = Math.round((r - whole) * fps);
    return `${m ? `${m}:${String(whole).padStart(2, "0")}` : whole}s ${f}f`;
  }
  const dec = step >= 1 ? 0 : Math.min(2, Math.ceil(-Math.log10(step) - 1e-9));
  return m ? `${m}:${r.toFixed(dec).padStart(dec ? 3 + dec : 2, "0")}` : `${r.toFixed(dec)}s`;
}
/// Ruler steps for the current zoom: whole frames when zoomed in far (1, 2, 5, 10 frames), then the usual seconds ladder.
function rulerSteps() {
  const f = 1 / frameRate();
  return [1, 2, 5, 10].map((n) => n * f).filter((x) => x < FRAME_LABEL_BELOW).concat(RULER_STEPS.filter((x) => x >= FRAME_LABEL_BELOW));
}
function pct(s) { return s * ed.pps + "px"; }

// ---------- magnet: edges click to other edges, the playhead, 0 and the end (no time grid) ----------
const SNAP_PX = 6;                                       // how close (screen px) an edge has to get before it clicks
const HEAD_SNAP_PX = 14;                                 // the playhead pulls to an edge from this far away
const SNAP_STEP = 0;                                     // no time grid: a grid rounds a 1 px drag back to where it started, so trims and moves felt stuck. Edges only
/// Magnet (main clips close their gaps) is on by default; holding Alt while dragging flips it for that drag.
const magnetOn = (alt) => !ed.noSnap && ed.snapOff === !!alt;
/// Clip snap: items and clip edges click to each other's edges, the playhead, 0 and the end. Alt flips it for that drag.
const clipSnapOn = (alt) => !ed.noSnap && ed.snapClips === !alt;
/// Playhead snap: scrubbing clicks to an edge. Alt flips it for that drag.
const headSnapOn = (alt) => !ed.noSnap && ed.snapHead === !alt;
/// Snap `t` (seconds) to the nearest edge within a few pixels, else leave it alone.
/// Clips.magnet with hysteresis: remembers the pin it snapped to and holds it until the edge is 1.5x the range away.
function hmag(pins, edges, d, tol, step, gridTol) {
  const m = Clips.magnet(pins, edges, d, tol, step, gridTol, ed.held ?? null);
  ed.held = m.at;
  return m;
}
window.addEventListener("pointerup", () => { if (ed) ed.held = null; }, true);   // runs on every page, editor open or not
const snapTime = (t, pins) => hmag(pins, [t], 0, HEAD_SNAP_PX / ed.pps, SNAP_STEP, SNAP_STEP / 2);
/// Everything an edge can click to: 0, the end, the playhead, and every clip and item edge on any track except the ones being dragged.
function snapPins(skipItems, skipClip, withHead = true) {
  return [0, ed.total, ...(withHead ? [ed.t] : []),
    ...ed.clips.filter((k) => k !== skipClip).flatMap((k) => [k.start, Clips.clipEnd(k)]),
    ...ed.items.filter((x) => !skipItems.includes(x)).flatMap((x) => [x.start, x.end])];
}
/// The thin blue guide that shows the time an edge clicked to (null hides it).
function showSnap(t) {
  for (const g of [ed.dom.snapMain, ed.dom.snapLanes]) {
    if (!g) continue;
    g.classList.toggle("on", t != null);
    if (t != null) g.style.left = pct(t);
  }
}

/// Seconds the track spans: the content + a few empty seconds, never less than the visible width.
function axisLen() {
  const view = ((ed.dom.tls?.clientWidth || 900) - TL_LABEL - 8) / ed.pps;
  return Math.max(0.5, view, Math.ceil(ed.total / 4) * 4 + 8 + (ed.pad || 0), ed.axisMin || 0);
}

/// Size the track to the axis and redraw the ruler (cheap; run after anything that changes length, zoom or width).
function applyAxis() {
  const d = ed.dom;
  if (!d.tlin) return;
  const w = Math.round(axisLen() * ed.pps);
  const key = `${w}|${ed.pps}`;
  if (key === ed.axisKey) return;
  ed.axisKey = key;
  ed.tickKey = "";
  d.tlin.style.setProperty("--tw", `${w}px`);
  d.tlin.style.setProperty("--hs", headScale(ed.pps).toFixed(2));   // the playhead grows with the zoom so it stays easy to see and grab
  d.rknob ||= el("div", { class: "ed-rknob" });
  d.rknob.style.left = pct(ed.t);
  drawTicks();
  if (d.trimEnd) d.trimEnd.disabled = !(ed.pad > 0);
}

/// Playhead size factor: 1 at the default zoom, up to 1.9 at frame level, a touch thinner when zoomed far out.
const headScale = (pps) => clamp(1 + Math.log2(pps / 20) * 0.22, 0.85, 1.9);

/// Ruler ticks. Zoomed in far the track is millions of px wide, so only the part on screen (plus a screen either side) gets ticks.
function drawTicks() {
  const d = ed.dom;
  if (!d.ruler) return;
  const step = rulerSteps().find((s) => s * ed.pps >= 44) || 600;
  const view = Math.max(1, d.tls.clientWidth);
  const lo = Math.max(0, Math.floor((d.tls.scrollLeft - view) / ed.pps / step) * step);
  const hi = Math.min(axisLen(), Math.ceil((d.tls.scrollLeft + view * 2) / ed.pps / step) * step);
  const key = `${step}|${lo}|${hi}|${axisLen()}`;
  if (key === ed.tickKey) return;
  ed.tickKey = key;
  const ticks = [];
  for (let n = Math.round(lo / step); n * step <= hi + 1e-9; n++) {
    const s = n * step;
    ticks.push(el("div", { class: "ed-tick", style: `left:${pct(s)}`, text: tickLabel(s, step) }));
  }
  d.ruler.style.setProperty("--ms", `${step * ed.pps / 5}px`);   // five small marks between labelled ticks
  d.ruler.replaceChildren(...ticks, d.rknob);
}

/// Zoom to `pps`, keeping the moment under screen x `clientX` where it is.
function zoomAround(clientX, pps) {
  const d = ed.dom, off = clientX - d.tls.getBoundingClientRect().left - TL_LABEL;
  const at = (d.tls.scrollLeft + off) / ed.pps;
  setZoom(pps);
  d.tls.scrollLeft = Math.max(0, at * ed.pps - off);
}

/// Zoom out or in until the whole project fits the visible timeline.
function zoomFit() {
  const view = (ed.dom.tls.clientWidth - TL_LABEL - 24) / Math.max(1, ed.total);
  setZoom(view);
  ed.dom.tls.scrollLeft = 0;
}

/// Fit the range (or the picked clip) to the visible timeline; with neither, the whole project.
function zoomSelection() {
  const c = ed.clips.find((x) => x.id === ed.selClip);
  const [a, b] = ed.range ? [ed.range.a, ed.range.b] : c ? [c.start, Clips.clipEnd(c)] : [0, ed.total];
  const view = (ed.dom.tls.clientWidth - TL_LABEL - 24) / Math.max(0.2, b - a);
  setZoom(view);
  ed.dom.tls.scrollLeft = Math.max(0, a * ed.pps);
  toast(ed.range ? "Range fits the timeline" : c ? "Clip fits the timeline" : "Whole project fits the timeline");
}

/// Previous / next edge of anything on any track (clips, items, 0 and the end): the playhead lands exactly on it.
function edgeJump(dir) {
  const edges = [0, ed.total, ...ed.clips.flatMap((c) => [c.start, Clips.clipEnd(c)]), ...ed.items.flatMap((x) => [x.start, x.end])];
  const pts = dir < 0 ? edges.filter((x) => x < ed.t - 0.01) : edges.filter((x) => x > ed.t + 0.01);
  if (pts.length) seek(dir < 0 ? Math.max(...pts) : Math.min(...pts));
}

// ---------- overview strip: the whole project in one thin bar ----------
const overviewOn = () => localStorage.getItem("archy.editorOverview") !== "0";
const ovwSpan = () => Math.max(1, ed.total);
const ovwPct = (t) => `${(clamp(t / ovwSpan(), 0, 1) * 100).toFixed(3)}%`;
/// Sound-wave strip under each clip: off, or one of three heights. Saved on this PC.
const WAVES = [["off", "Waveform off"], ["s", "Waveform: small"], ["m", "Waveform: medium"], ["l", "Waveform: tall"]];
const waveMode = () => { const v = localStorage.getItem("archy.editor.wave"); return WAVES.some((w) => w[0] === v) ? v : "m"; };
function setWave(mode, quiet = false) {
  localStorage.setItem("archy.editor.wave", mode);
  const d = ed.dom, label = WAVES.find((w) => w[0] === mode)[1];
  d.waveLayer.className = `ed-waves w-${mode}`;
  d.waveBtn?.setAttribute("aria-pressed", String(mode !== "off"));
  d.waveBtn?.setAttribute("title", `${label}. Click to change the sound strip under clips: off, small, medium or tall.`);
  d.waveBtn?.setAttribute("aria-label", label);
  if (!quiet) toast(label);
}

/// Picture strip behind each clip of the recording. Off by default; saved on this PC.
const thumbsOn = () => localStorage.getItem("archy.editor.thumbs") !== "0";   // on unless the user turned it off
const STRIP_FRAMES = 40;
function setThumbs(on, quiet = false) {
  localStorage.setItem("archy.editor.thumbs", on ? "1" : "0");
  ed.dom.thumbBtn?.setAttribute("aria-pressed", String(on));
  ed.dom.thumbBtn?.setAttribute("title", on ? "Clip pictures on: a strip of frames shows inside each clip. Click to turn off." : "Clip pictures off. Click to show a strip of frames inside each clip.");
  if (on) loadStrip(); else renderSections();
  if (!quiet) toast(on ? "Clip pictures on" : "Clip pictures off");
}
/// Makes the strip once per recording (in the background), then redraws the clips with it.
function loadStrip() {
  if (!thumbsOn() || ed.strip !== undefined) return renderSections();
  ed.strip = null;
  invoke("clip_strip", { path: ed.clip.path, duration: ed.info.duration, frames: STRIP_FRAMES })
    .then((p) => { ed.strip = fileSrc(p); renderSections(); })
    .catch(() => { ed.strip = false; });
}
/// Inline style that shows the part of the strip a clip covers (its own in-to-out), or "" when there is none.
function stripStyle(c) {
  if (!thumbsOn() || !ed.strip || !c.media.isRec || c.freeze) return "";
  const dur = ed.info.duration, len = Math.max(0.05, c.out - c.in);
  return `;background-image:linear-gradient(rgba(10,12,17,.12),rgba(10,12,17,.12)),url("${ed.strip}");background-repeat:no-repeat;background-size:100% 100%,${(dur / len * 100).toFixed(2)}% 100%;background-position:0 0,${(c.in / Math.max(0.001, dur - len) * 100).toFixed(2)}% 0`;
}

function setOverview(on) {
  localStorage.setItem("archy.editorOverview", on ? "1" : "0");
  const d = ed.dom;
  d.ovw.hidden = !on;
  d.ovwBtn?.setAttribute("aria-pressed", String(on));
  d.ovwBtn?.classList.toggle("on", on);
  if (on) renderOverview();
  toast(on ? "Overview on" : "Overview off");
}
/// Rebuilds the blocks (clips, items, range, markers). Called when the project changes, never per frame.
function renderOverview() {
  const d = ed?.dom;
  if (!d?.ovw || d.ovw.hidden) return;
  const kids = [];
  for (const c of ed.clips) kids.push(el("div", { class: "ed-ovw-clip" + (c.id === ed.selClip ? " on" : ""), style: `left:${ovwPct(c.start)};width:${ovwPct(Clips.clipLen(c))}` }));
  for (const it of ed.items) kids.push(el("div", { class: `ed-ovw-item ${it.kind}`, style: `left:${ovwPct(it.start)};width:${ovwPct(it.end - it.start)}` }));
  if (ed.range) kids.push(el("div", { class: "ed-ovw-range", style: `left:${ovwPct(ed.range.a)};width:${ovwPct(ed.range.b - ed.range.a)}` }));
  for (const t of ed.userMarks) kids.push(el("div", { class: "ed-ovw-mark", style: `left:${ovwPct(t)}` }));
  d.ovwHead = el("div", { class: "ed-ovw-head", style: `left:${ovwPct(ed.t)}` });
  d.ovwView = el("div", { class: "ed-ovw-view" }, el("span", { class: "ed-ovw-h l", "data-edge": "l" }), el("span", { class: "ed-ovw-h r", "data-edge": "r" }));
  d.ovw.replaceChildren(...kids, d.ovwHead, d.ovwView);
  syncOverviewView();
}
function syncOverviewHead() {
  const d = ed?.dom;
  if (d?.ovwHead && !d.ovw.hidden) d.ovwHead.style.left = ovwPct(ed.t);
}
/// Where the blue box sits: the part of the project the timeline shows right now.
function syncOverviewView() {
  const d = ed?.dom;
  if (!d?.ovwView || d.ovw.hidden) return;
  const a = d.tls.scrollLeft / ed.pps, w = (d.tls.clientWidth - TL_LABEL) / ed.pps, S = ovwSpan();
  const lo = clamp(a / S, 0, 1), hi = clamp((a + w) / S, 0, 1);
  d.ovwView.style.left = `${(lo * 100).toFixed(3)}%`;
  d.ovwView.style.width = `${(Math.max(hi - lo, 0.01) * 100).toFixed(3)}%`;
}
function overviewDown(e) {
  if (e.button !== 0 || !ed.dom.ovwView) return;
  e.preventDefault();
  const d = ed.dom, bar = d.ovw, r = bar.getBoundingClientRect(), S = ovwSpan();
  const toT = (x) => clamp((x - r.left) / r.width, 0, 1) * S;
  const viewSec = () => (d.tls.clientWidth - TL_LABEL) / ed.pps;
  const edge = e.target.dataset?.edge;
  bar.setPointerCapture(e.pointerId);
  let move;
  if (edge) {                                          // an edge: zoom so the box ends where the pointer is
    const left = d.tls.scrollLeft / ed.pps, right = left + viewSec();
    move = (m) => {
      const t = toT(m.clientX);
      const [a, b] = edge === "l" ? [Math.min(t, right - 0.05), right] : [left, Math.max(t, left + 0.05)];
      ed.pps = clamp((d.tls.clientWidth - TL_LABEL) / (b - a), PPS_MIN, PPS_MAX);
      if (d.zoom) { d.zoom.value = String(zoomToSlider(ed.pps)); syncRange(d.zoom); }
      applyAxis(); renderSections(); renderLanes();
      d.tls.scrollLeft = a * ed.pps;
      ed.lastT = -1;
      syncOverviewView();
    };
  } else {
    const inBox = e.target === d.ovwView;
    const grab = inBox ? toT(e.clientX) - d.tls.scrollLeft / ed.pps : viewSec() / 2;   // click outside: center the box there
    move = (m) => { d.tls.scrollLeft = Math.max(0, (toT(m.clientX) - grab) * ed.pps); };
    move(e);
  }
  const up = () => { bar.removeEventListener("pointermove", move); bar.removeEventListener("pointerup", up); bar.removeEventListener("pointercancel", up); };
  bar.addEventListener("pointermove", move); bar.addEventListener("pointerup", up); bar.addEventListener("pointercancel", up);
}

function setZoom(pps) {
  const d = ed.dom, keep = ed.t * ed.pps - d.tls.scrollLeft;   // keep the playhead where it is on screen
  ed.pps = clamp(pps, PPS_MIN, PPS_MAX);
  if (d.zoom) { d.zoom.value = String(zoomToSlider(ed.pps)); syncRange(d.zoom); }   // setting .value fires no input event, so redraw the blue fill by hand
  applyAxis();
  renderSections(); renderLanes();
  d.tls.scrollLeft = Math.max(0, ed.t * ed.pps - keep);
  ed.lastT = -1;
}

const EDGE = 48;                    // px from the timeline's left/right edge where a held drag starts scrolling it

/// While a drag is held near the left or right edge of the timeline, scroll it that way (faster the nearer the edge)
/// and call `follow(clientX)` so the drag keeps up with the moving view. `move(clientX)` on every pointer move, `stop()` on release.
function edgeScroller(follow) {
  let x = null, raf = 0;
  const step = () => {
    raf = 0;
    const sc = ed?.dom.tls;
    if (!sc || x == null) return;
    const r = sc.getBoundingClientRect();
    const lo = r.left + TL_LABEL + EDGE, hi = r.right - EDGE;
    const over = x < lo ? x - lo : x > hi ? x - hi : 0;
    if (!over) return;
    const before = sc.scrollLeft;
    sc.scrollLeft = Math.max(0, before + clamp(over / EDGE, -2, 2) * 18);
    if (sc.scrollLeft !== before) follow(x);
    raf = requestAnimationFrame(step);
  };
  return {
    move(cx) { x = cx; if (!raf) raf = requestAnimationFrame(step); },
    stop() { x = null; cancelAnimationFrame(raf); raf = 0; },
  };
}

/// Drag on the ruler/empty track/playhead line to move the playhead; `origin` is the element whose left edge is time 0.
function timelineDrag(line, origin = line) {
  const at = (cx, alt) => {
    const t = clamp((cx - origin.getBoundingClientRect().left) / ed.pps, 0, axisLen());
    if (!headSnapOn(alt)) { showSnap(null); return t; }
    const m = snapTime(t, snapPins([], null, false));          // Playhead snap: an edge, with a guide line
    showSnap(m.at);
    return clamp(t + m.d, 0, axisLen());
  };
  let grab = false;
  const edge = edgeScroller((cx) => seek(at(cx)));
  line.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    grab = ed.headGrab = true;
    line.setPointerCapture(e.pointerId);
    seek(at(e.clientX, e.altKey));
  });
  line.addEventListener("pointermove", (e) => { if (grab) { seek(at(e.clientX, e.altKey)); edge.move(e.clientX); } });
  const end = () => { grab = ed.headGrab = false; edge.stop(); showSnap(null); ed.lastT = -1; };
  line.addEventListener("pointerup", end);
  line.addEventListener("pointercancel", end);
}

// ---------- bookmarks (from session recordings) ----------
/// A bookmark is a moment of the recording, so it shows once on every recording clip that still contains it.
function renderMarks() {
  renderOverview();
  const d = ed.dom;
  d.marks?.remove();
  const dots = [];
  if (ed.range) dots.push(el("div", { class: "ed-rangebar", style: `left:${pct(ed.range.a)};width:${pct(ed.range.b - ed.range.a)}`, title: `Range ${fmt(ed.range.a)} to ${fmt(ed.range.b)}` }));
  for (const c of ed.marks?.length ? ed.clips : []) {
    if (!c.media.isRec || c.freeze) continue;
    for (const m of ed.marks) {
      if (m < c.in || m > c.out) continue;
      const t = Clips.toTimeline(c, m);
      dots.push(el("button", {
        class: "ed-mark", style: `left:${pct(t)}`, title: `Bookmark at ${fmt(m)}`, "aria-label": `Jump to bookmark at ${fmt(m)}`,
        onclick: (e) => { e.stopPropagation(); seek(t); },
      }));
    }
  }
  for (const t of ed.userMarks) {
    dots.push(el("button", {
      class: "ed-mark user", style: `left:${pct(t)}`, title: `Marker at ${fmt(t)} (right-click removes it)`, "aria-label": `Jump to marker at ${fmt(t)}`,
      onclick: (e) => { e.stopPropagation(); seek(t); },
      oncontextmenu: (e) => { e.preventDefault(); e.stopPropagation(); markDirty(); ed.userMarks = ed.userMarks.filter((x) => x !== t); renderMarks(); },
    }));
  }
  if (!dots.length) return;
  d.marks = el("div", { class: "ed-marks" }, dots);
  d.timeline.append(d.marks);
}
async function loadBookmarks() {
  let marks = [];
  try { marks = await invoke("clip_bookmarks", { path: ed.clip.path }); } catch {}
  if (!ed || !marks.length) return;
  ed.marks = marks;
  renderMarks();
  toast(`${marks.length} bookmark${marks.length === 1 ? "" : "s"} on the Clip track: click one to jump there`);
}

// ---------- in/out range, markers, loop, shuttle ----------
const MIN_RANGE = 0.1;
/// Where "Loop" repeats: the in/out range, else the picked clip, else the whole project.
function loopSpan() {
  if (ed.range) return [ed.range.a, ed.range.b];
  const c = selectedClip();
  return c ? [c.start, Clips.clipEnd(c)] : [0, ed.total];
}
function markDirty() { if (!ed.dirtySent) { ed.dirtySent = true; invoke("set_editor_dirty", { dirty: true }).catch(() => {}); } }
function setRange(a, b) {
  markDirty();
  ed.range = a == null ? null : { a: +a.toFixed(3), b: +b.toFixed(3) };
  renderMarks(); renderExport();
}
/// I / O: the start and end of the part to export or loop. Setting one never leaves an empty range.
function markEdge(which) {
  const t = ed.t, r = ed.range;
  if (which === "in") setRange(t, r && r.b > t + MIN_RANGE ? r.b : ed.total);
  else setRange(r && r.a < t - MIN_RANGE ? r.a : 0, t);
  if (ed.range.b - ed.range.a < MIN_RANGE) { setRange(null); toast("Range too short: move the playhead further along"); return; }
  toast(`Range ${fmt(ed.range.a)} to ${fmt(ed.range.b)}: only this part exports (Alt+X clears it)`);
}
function clearRange() { if (ed.range) { setRange(null); toast("Range cleared: the whole project exports"); } }
/// Take the range out of the timeline and close the gap.
function cutOutRange() {
  if (!ed.range) return toast("Set a range first (I and O)");
  const { a, b } = ed.range;
  snap();
  ed.nextClipId = Clips.cutRange(ed.clips, a, b, ed.nextClipId);
  ed.selClip = null;
  ed.range = null;
  clipsChanged();
  seek(Math.min(a, ed.total));
  toast(`Cut out ${fmt(b - a)}`);
}
/// Shift+M: a marker at the playhead; again on the same spot removes it.
function toggleMarker() {
  markDirty();
  const hit = ed.userMarks.find((m) => Math.abs(m - ed.t) < 0.15);
  ed.userMarks = hit != null ? ed.userMarks.filter((m) => m !== hit) : [...ed.userMarks, +ed.t.toFixed(3)].sort((x, y) => x - y);
  renderMarks();
  toast(hit != null ? "Marker removed" : "Marker added: { and } jump between markers");
}
/// Every marker on the timeline: yours and the recorder's bookmarks.
function markerTimes() {
  const rec = (ed.marks || []).flatMap((m) => ed.clips.filter((c) => c.media.isRec && !c.freeze && m >= c.in && m <= c.out).map((c) => Clips.toTimeline(c, m)));
  return [...ed.userMarks, ...rec];
}
function markerJump(dir) {
  const t = Clips.markerStep(markerTimes(), ed.t, dir);
  if (t == null) return toast(dir < 0 ? "No marker before here" : "No marker after here");
  seek(t);
}

// ---------- audio scans: silence and loud moments ----------
/// The recording's audio as one channel for scanning, or a reason it can't be scanned.
function scanData() {
  const a = ed.audio;
  if (ed.info.duration > WINDOW_MIN_CLIP) return { why: "This recording is too long to scan in the editor" };
  if (!a.buffers) return { why: "The sound is still loading: try again in a moment" };
  const buf = a.buffers[ed.ev >= 0 ? ed.ev : 0] || a.buffers[0];
  if (!buf || buf.length < 2) return { why: "This clip has no sound to scan" };
  return { data: buf.getChannelData(0), rate: buf.sampleRate };
}
/// Quiet stretches of clip `c` as timeline ranges, latest first (so cutting one never moves the next).
function silentRanges(c, sc) {
  const lo = Math.floor(c.in * sc.rate), hi = Math.min(sc.data.length, Math.ceil(c.out * sc.rate));
  return Clips.silences(sc.data.subarray(lo, hi), sc.rate).map((r) => [Clips.toTimeline(c, c.in + r.from), Clips.toTimeline(c, c.in + r.to)])
    .filter(([x, y]) => y - x > 0.2).sort((p, q) => q[0] - p[0]);
}
function removeSilence(id) {
  const c = clipById(id);
  if (!c || !c.media.isRec || c.freeze || c.rev) return toast("Pick a clip of your recording first");
  const sc = scanData();
  if (sc.why) return toast(sc.why);
  const ranges = silentRanges(c, sc);
  if (!ranges.length) return toast("No quiet stretches found in this clip");
  snap();
  let gone = 0;
  for (const [a, b] of ranges) { ed.nextClipId = Clips.cutRange(ed.clips, a, b, ed.nextClipId); gone += b - a; }
  ed.selClip = null;
  clipsChanged();
  toast(`Removed ${ranges.length} quiet stretch${ranges.length === 1 ? "" : "es"} (${fmt(gone)}). Ctrl+Z puts them back`);
}
/// Timeline times of the loudest moments of the recording.
function loudMoments() {
  const sc = scanData();
  if (sc.why) { toast(sc.why); return []; }
  if (ed.loud?.buf !== sc.data) ed.loud = { buf: sc.data, times: Clips.loudTimes(sc.data, sc.rate) };
  return ed.loud.times.flatMap((m) => ed.clips.filter((c) => c.media.isRec && !c.freeze && !c.rev && m >= c.in && m <= c.out).map((c) => Clips.toTimeline(c, m)));
}
/// Drops a marker on every loud moment (kill sounds, shouts) that doesn't already have one.
function markLoud() {
  const times = loudMoments();
  if (!times.length) return toast("No loud moments found");
  const before = ed.userMarks.length;
  markDirty();
  ed.userMarks = Clips.mergeMarks(ed.userMarks, times);
  renderMarks();
  const n = ed.userMarks.length - before;
  toast(n ? `Added ${n} marker${n === 1 ? "" : "s"} on loud moments. { and } jump between them; right-click one to remove it` : "Every loud moment already has a marker");
}
function loudJump(dir) {
  const times = loudMoments();
  if (!times.length) return;
  const t = Clips.markerStep(times, ed.t, dir);
  if (t == null) return toast(dir < 0 ? "No louder moment before here" : "No louder moment after here");
  seek(t);
  toast("Loud moment: P / Shift+P jump between them");
}

/// Slip: slide the footage inside the picked clip while the clip stays where it is.
function slipClip(dir, big) {
  const c = selectedClip();
  if (!c || c.freeze || c.rev || !c.media.isRec && !c.mediaLen) return toast("Pick a clip first");
  if (c.auto && (c.auto.speed || c.auto.zoom)) return toast("This clip has a speed or zoom line: slipping would move it");
  const len = c.mediaLen ?? c.media.info?.duration ?? Infinity;
  const d = clamp(dir * (big ? 1 : 0.1), -c.in, len - c.out);
  if (Math.abs(d) < 1e-6) return toast("Can't slip further: the clip is at the end of its footage");
  const now = performance.now();
  if (now - (ed.slipAt || -1e9) > NUDGE_BURST_MS) snap();
  ed.slipAt = now;
  c.in = +(c.in + d).toFixed(3); c.out = +(c.out + d).toFixed(3);
  clipsChanged();
  seek(ed.t);
  toast(`Slipped ${d > 0 ? "+" : ""}${d.toFixed(1)} s: same clip, later footage ${d > 0 ? "" : "earlier"}`.trim());
}

// ---------- right-click a clip ----------
const TAG_HUES = [[null, "Auto"], [0, "Red"], [35, "Orange"], [130, "Green"], [190, "Teal"], [280, "Purple"], [330, "Pink"]];
/// Linked sound: an item tied to a clip moves with it (a clip pushed along by an edit takes its sound with it) until it is unlinked.
function linkItem(it, c) { it.lkClip = c.id; it.lkStart = c.start; }
const linkedTo = (c) => ed.items.filter((i) => i.lkClip === c.id);
/// Shifts every linked item by how far its clip has moved since the last look; drops the link when the clip is gone.
function syncLinks() { Clips.syncLinks(ed.items, ed.clips); }
function linkSound(c) {
  const hit = ed.items.filter((i) => i.kind === "audio" && i.lkClip == null && i.end > c.start && i.start < Clips.clipEnd(c));
  if (!hit.length) { toast("No loose sound under this clip to link"); return; }
  snap(); for (const i of hit) linkItem(i, c); ed.dirty = true; renderLanes();
  toast(`Linked ${hit.length} sound${hit.length === 1 ? "" : "s"} to this clip: they move together`);
}
function unlinkSound(c) {
  const hit = linkedTo(c);
  snap(); for (const i of hit) { delete i.lkClip; delete i.lkStart; } ed.dirty = true; renderLanes();
  toast("Unlinked: the sound now moves on its own");
}

/// "Detach audio": the clip's sound becomes a sound of its own on an audio track, and the clip itself goes quiet.
/// Works on clips at normal speed (a speed line, reverse or a freeze frame would make the sound drift from the picture).
async function detachAudio(c) {
  if (c.freeze || c.rev || c.speed !== 1 || c.auto?.speed?.length) { toast("Detach audio needs the clip at normal speed (no speed change, reverse or freeze)"); return; }
  const rec = c.media.isRec;
  const path = rec ? ed.clip.path : c.media.path;
  if (rec && ed.ev < 0 && (ed.info.tracks?.length || 0) > 1) { toast("This recording has no Everything mix, so one sound source can't stand in for all of them"); return; }
  const track = rec ? Math.max(0, ed.ev) : 0;
  const len = c.out - c.in, id = c.id, name = c.name;
  toast("Detaching the sound…");
  try {
    const info = await invoke("detach_audio", { path, track, from: c.in, len });
    if (!ed) return;
    const live = clipById(id);
    if (!live) { toast("The clip was removed while the sound was being detached"); return; }
    const m = { id: nextId++, kind: "audio", name: `${name || "Clip"} (sound)`, info, staged: null };
    ed.media.push(m);
    renderBay();
    const end = Math.min(ed.total, live.start + info.duration);
    let lane = 0;
    while (ed.items.some((x) => x.kind === "audio" && x.lane === lane && x.start < end && x.end > live.start)) lane++;
    addAudio(m, lane, live.start);   // one undo step: Undo takes the sound off the track again
    linkItem(ed.items[ed.items.length - 1], live);
    const after = clipById(id) || live;
    after.mute = true;
    ed.dirty = true;
    clipsChanged();
    toast("Sound detached. The clip is muted; the sound is on its own audio track");
  } catch (e) { toast(String(e)); }
}

function clipMenu(e, c) {
  e.preventDefault();
  e.stopPropagation();
  closeCtx();
  selectClip(c.id);
  const item = (label, fn, cls = "") => el("button", { class: "ctx-item " + cls, role: "menuitem", onclick: () => { closeCtx(); fn(); } }, el("span", { text: label }));
  const swatches = el("div", { class: "ctx-tags", role: "group", "aria-label": "Clip colour" }, TAG_HUES.map(([h, name]) =>
    el("button", {
      class: "ctx-tag" + ((c.tag ?? null) === h ? " on" : ""), title: name, "aria-label": name,
      style: h == null ? "" : `background:hsl(${h} 70% 55%)`,
      onclick: () => { closeCtx(); snap(); c.tag = h; clipsChanged(); },
    })));
  const inside = ed.t > c.start && ed.t < Clips.clipEnd(c);
  const scan = c.media.isRec && !c.freeze && !c.rev;
  ctxMenu = el("div", { class: "ctx-menu", role: "menu" },
    item("Split at playhead  (S)", () => { seek(clamp(ed.t, c.start, Clips.clipEnd(c))); splitHere(); }),
    item("Delete left of playhead  (Q)", () => deleteSide(-1)),
    item("Delete right of playhead  (W)", () => deleteSide(1)),
    item("Duplicate  (Ctrl+D)", () => duplicateClip(c.id)),
    item("Rename  (F2)", () => renameClip(c)),
    ...(c.media.isRec ? [
      item("Mirror left-right", () => orientClip(c, { flipH: !c.flipH })),
      item("Rotate 90° right", () => rotateClip(c, 90)),
    ] : []),
    item("Set range to this clip  (I / O)", () => { setRange(c.start, Clips.clipEnd(c)); toast("Range set: only this clip exports"); }),
    ...(scan ? [item("Remove quiet parts", () => removeSilence(c.id)), item("Next loud moment  (P)", () => loudJump(1)), item("Mark every loud moment", markLoud)] : []),
    ...(linkedTo(c).length ? [item("Unlink sound (move it on its own)", () => unlinkSound(c))] : [item("Link sound under this clip", () => linkSound(c))]),
    ...(c.media.isRec ? (ed.info.tracks.length ? [item("Detach audio", () => detachAudio(c))] : []) : (c.media.info?.has_audio ? [item("Detach audio", () => detachAudio(c))] : [])),
    swatches,
    item("Delete  (Delete)", () => deleteClip(c.id), "danger"),
    item("Delete and close the gap  (Shift+Delete)", () => deleteClip(c.id, true), "danger"));
  if (!inside) for (const b of ctxMenu.querySelectorAll(".ctx-item")) if (/playhead/.test(b.textContent)) b.disabled = true;
  document.body.append(ctxMenu);
  const r = ctxMenu.getBoundingClientRect();
  ctxMenu.style.left = Math.max(4, Math.min(e.clientX, innerWidth - r.width - 4)) + "px";
  ctxMenu.style.top = Math.max(4, Math.min(e.clientY, innerHeight - r.height - 4)) + "px";
  ctxMenu.querySelector(".ctx-item:not(:disabled)")?.focus();
}

// ---------- clips: split, speed, zoom, move, trim ----------
/// One-click speed shapes: [position in the clip 0-1, speed]. "normal" clears the line.
const SPEED_RAMPS = [
  { id: "normal", name: "Normal", pts: [] },
  { id: "dip", name: "Slow dip", pts: [[0, 1], [0.35, 1], [0.5, 0.25], [0.65, 1], [1, 1]] },
  { id: "burst", name: "Speed burst", pts: [[0, 1], [0.35, 1], [0.5, 3], [0.65, 1], [1, 1]] },
  { id: "up", name: "Ramp up", pts: [[0, 0.5], [1, 3]] },
  { id: "down", name: "Ramp down", pts: [[0, 3], [1, 0.5]] },
  { id: "montage", name: "Montage", pts: [[0, 1], [0.2, 0.3], [0.5, 6], [0.8, 0.3], [1, 1]] },
  { id: "hero", name: "Hero", pts: [[0, 1], [0.3, 1], [0.45, 0.2], [0.7, 0.2], [0.85, 1], [1, 1]] },
  { id: "bullet", name: "Bullet", pts: [[0, 3], [0.4, 3], [0.5, 0.1], [0.6, 3], [1, 3]] },
  { id: "jump", name: "Jump", pts: [[0, 0.5], [0.45, 0.5], [0.55, 10], [1, 10]] },
];
/// Which preset the clip's speed line is (a line you edited by hand matches none).
function speedRampOf(c) {
  const pts = c.auto?.speed || [];
  if (!pts.length) return "normal";
  const span = c.out - c.in || 1;
  const hit = SPEED_RAMPS.find((r) => r.pts.length === pts.length && r.pts.every(([f, v], i) => Math.abs(pts[i].s - (c.in + f * span)) < 1e-6 && Math.abs(pts[i].v - v) < 1e-6));
  return hit ? hit.id : "";
}
function applySpeedRamp(c, id) {
  const r = SPEED_RAMPS.find((x) => x.id === id);
  if (!r) return;
  snap();
  c.auto ??= { speed: [], zoom: [] };
  const span = c.out - c.in;
  c.auto.speed = r.pts.map(([f, v]) => ({ s: c.in + f * span, v: clamp(v, Clips.RATE_MIN, Clips.RATE_MAX) }));
  settle(c); clipsChanged();
}
const SPEEDS = [[0.25, "0.25×"], [0.5, "0.5×"], [1, "1×"], [2, "2×"]];
const ZOOMS = [[1, "None"], [1.5, "1.5×"], [2, "2×"]];
const ZOOM_PICKS = [150, 200, 300, 400];

/// Everything after a change to the clips: lengths, selection, bars, panels.
function clipsChanged() {
  syncLinks();
  ed.total = Clips.totalOf(ed.clips);
  if (ed.selClip != null && !clipById(ed.selClip)) ed.selClip = null;
  if (ed.t > ed.total) ed.t = ed.total;
  ed.dirty = true;
  applyAxis();
  renderSections(); renderProps(); renderExport(); renderLanes();
  engage();
}

/// Magnet on: close the gaps in order. Off: keep the clip where it was dropped, nudged off any it overlaps.
function settle(c, free = ed.snapOff) { if (free) Clips.fixOverlap(ed.clips, c?.id); else Clips.pack(ed.clips); }

function selectClip(id, seekTo) {
  if (ed.aiming?.id !== id) ed.aiming = null;                 // picking a spot belongs to one clip: leave it behind with the selection
  if (ed.selClip !== id) ed.aimAsk = false;
  ed.selClip = id; ed.selected = null;
  if (seekTo != null) seek(seekTo);
  renderSections(); renderProps(); renderLanes();
}

/// Split the clip under the playhead into two real clips.
function splitHere() {
  snap();
  const parts = Clips.split(ed.clips, ed.t, ed.nextClipId);
  if (!parts) {
    ed.undo.pop();
    toast(Clips.clipAt(ed.clips, ed.t, ed.selClip) ? `Too close to the clip's edge: move the playhead at least ${Clips.MIN_SPLIT} s in from either end` : "Move the playhead inside a clip first");
    return false;
  }
  ed.nextClipId++;
  ed.selClip = parts[1].id;
  settle(parts[1]);
  clipsChanged();
  return true;
}

/// Cuts at the playhead and drops one side in a single undo step (CapCut's Q / W): `side` -1 removes everything before it, +1 everything after it.
function deleteSide(side) {
  const c = Clips.clipAt(ed.clips, ed.t, ed.selClip);
  if (!c) return toast("Move the playhead inside a clip first");
  const was = state();
  const parts = Clips.split(ed.clips, ed.t, ed.nextClipId);
  if (!parts) return toast(`Too close to the clip's edge: move the playhead at least ${Clips.MIN_SPLIT} s in from either end`);
  ed.nextClipId++;
  const [left, right] = parts, gone = side < 0 ? left : right, kept = side < 0 ? right : left;
  ed.undo.push(was); if (ed.undo.length > 80) ed.undo.shift(); ed.redo = [];
  ed.clips = ed.clips.filter((x) => x.id !== gone.id);
  if (side < 0 && ed.snapOff) kept.start = gone.start;   // free placement: the rest slides back to where the cut part began
  if (!ed.snapOff) Clips.pack(ed.clips);
  ed.selClip = kept.id;
  settle(kept);
  clipsChanged();
  toast(side < 0 ? "Removed everything before the playhead" : "Removed everything after the playhead");
}

/// A name box in place of `host`'s text: Enter keeps it, Esc leaves it. `done(name)` gets the trimmed text (empty = back to the default).
function inlineRename(host, current, done) {
  if (host.querySelector("input")) return;
  const input = el("input", { class: "ed-rename", type: "text", value: current, "aria-label": "Name", maxlength: "60" });
  const old = host.textContent;
  let closed = false;
  const finish = (keep) => {
    if (closed) return; closed = true;
    input.remove();
    host.textContent = old;
    if (keep) done(input.value.trim());
  };
  input.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") finish(true); else if (e.key === "Escape") finish(false); });
  input.addEventListener("blur", () => finish(true));
  input.addEventListener("pointerdown", (e) => e.stopPropagation());
  host.textContent = "";
  host.append(input);
  input.focus(); input.select();
}

/// Renames a timeline clip (right-click, F2 or double-click its name).
function renameClip(c) {
  const host = ed.dom.secLayer.querySelector(`.ed-sec[data-id="${c.id}"] .ed-sec-name`);
  if (!host) return;
  inlineRename(host, c.name || "", (n) => { snap(); c.name = n || undefined; clipsChanged(); });
}

/// Renames an item bar; the label only changes what the timeline shows, never the file or the text itself.
function renameItem(it) {
  const host = ed.dom.lanes.querySelector(`.ed-item[data-id="${it.id}"] span`);
  if (!host) return;
  inlineRename(host, it.label ?? (it.kind === "text" ? "" : it.name || ""), (n) => { snap(); if (n) it.label = n; else delete it.label; renderLanes(); ed.dirty = true; });
}
const itemBarText = (it) => it.label || (it.kind === "text" ? it.text.split("\n")[0] || "(empty)" : it.name);

/// Hold the picture under the playhead as a 5 s clip (edges trim or stretch it); the clip is split there and what follows moves later.
function freezeHere() {
  snap();
  const f = Clips.freezeAt(ed.clips, ed.t, ed.nextClipId);
  if (!f) { ed.undo.pop(); toast("Move the playhead onto a clip of your recording first"); return false; }
  ed.nextClipId += 2;                                          // the freeze and, when the clip was split, its right half
  ed.selClip = f.id;
  settle(f);
  clipsChanged();
  seek(f.start);
  toast(`Froze the frame for ${Clips.FREEZE_DEFAULT} s: drag its edges to change the length`);
  return true;
}

/// `ripple` closes the hole even with Magnet off (Shift+Delete, like Premiere's ripple delete).
function deleteClip(id, ripple = false) {
  const c = clipById(id);
  if (!c) return;
  snap();
  ed.clips = ed.clips.filter((x) => x.id !== id);
  if (ripple || !ed.snapOff) Clips.pack(ed.clips);
  clipsChanged();
  toast(`Removed ${c.name || "clip"}${!ripple && ed.snapOff ? ". Magnet is off, so the gap stays: Shift+Delete closes it" : ""}`);
}

/// Copy of a clip right after the original (same footage, same settings), or at `at` seconds when given.
function duplicateClip(id, at, source = clipById(id)) {
  const c = source;
  if (!c) return;
  snap();
  const copy = { ...c, id: ed.nextClipId++, name: (c.name || "Clip").replace(/ \(\w+\)$/, "") + " (copy)", tr: null, auto: Clips.cloneAuto(c.auto), regions: Clips.cloneRegions(c.regions), tracks: Clips.cloneTracks(c.tracks) };
  copy.start = at ?? Clips.clipEnd(c);
  ed.clips.push(copy);
  ed.selClip = copy.id;
  settle(copy);
  clipsChanged();
}

// ---------- transitions between neighbouring clips ----------
const TR = [["none", "None"], ["fade", "Crossfade"], ["dip", "Dip to black"], ["dipW", "Dip to white"], ["slideL", "Slide left"], ["slideR", "Slide right"], ["slideU", "Slide up"], ["slideD", "Slide down"],
  ["zoom", "Zoom in"], ["zoomOut", "Zoom out"], ["wipe", "Wipe"], ["wipeR", "Wipe right"], ["wipeU", "Wipe up"], ["wipeD", "Wipe down"], ["circle", "Circle"], ["diamond", "Diamond"], ["bars", "Blinds"],
  ["spin", "Spin"], ["flipX", "Flip"], ["blur", "Blur"], ["whip", "Whip pan"], ["flash", "Flash"], ["glitch", "Glitch"], ["shake", "Shake"], ["squeeze", "Squeeze"], ["swirl", "Swirl"], ["pixel", "Pixelate"], ["film", "Film burn"]];
const trOf = (c) => c.tr || { type: "none", dur: 1, ease: "smooth" };
/// The clip before `c` when it ends where `c` starts (a transition needs touching clips).
function touching(c) {
  const by = Clips.byStart(ed.clips), p = by[by.indexOf(c) - 1];
  return p && Math.abs(Clips.clipEnd(p) - c.start) < 0.05 ? p : null;
}

/// Look of the picture around a cut: the old clip leaves, the new one arrives.
function transitionFx(t, c) {
  const none = { tf: "", op: "", cp: "", fl: "" };
  if (!c) return none;
  const by = Clips.byStart(ed.clips), next = by[by.indexOf(c) + 1];
  const live = (x) => x && x.tr && x.tr.type !== "none";
  let tr = null, q = 0;
  if (live(c) && touching(c) && t - c.start < c.tr.dur / 2) { tr = c.tr; q = 0.5 + (t - c.start) / tr.dur; }
  else if (live(next) && touching(next) === c && next.start - t < next.tr.dur / 2) { tr = next.tr; q = 0.5 - (next.start - t) / tr.dur; }
  if (!tr) return none;
  return trLook(tr.type, (EASE[tr.ease] || EASE.smooth)(clamp(q, 0, 1)), t);
}

/// The picture's look at eased progress `e` (0 = start of the cut, 0.5 = middle, 1 = end) of a transition kind.
/// Shared by the preview, the transition tiles and (as numbers) the saved video.
/// The newer transitions as one description: x / y shift (share of width / height), scale, turn (radians), flips about
/// the Y (`fy`) or X (`fx`) axis, blur (px), brightness, opacity, box cut [left, top, right, bottom]. Preview and saved video both read it.
function TR_EXTRA(T, e, t, m, mid, side, n) {
  const sn = Math.sin, cs = Math.cos, PI = Math.PI, q = Math.floor(t * 12) % 2;
  switch (T) {
    case "slideBlurL": return { tx: side * mid * 0.6, bl: mid * 18 };
    case "slideBlurU": return { ty: side * mid * 0.6, bl: mid * 18 };
    case "zoomBlur": return { sc: 1 + 0.8 * mid, bl: mid * 20, op: 0.3 + 0.7 * m };
    case "zoomSpin": return { rt: side * mid * PI, sc: 1 + 1.5 * mid, op: m };
    case "zoomThrough": return { sc: 1 + 3 * mid, bl: mid * 14, op: m };
    case "flipY": return { fx: side * mid * PI / 2, op: 0.2 + 0.8 * m };
    case "cubeL": return { fy: side * mid * PI / 2, tx: side * mid * 0.5, op: 0.3 + 0.7 * m };
    case "cubeU": return { fx: side * mid * PI / 2, ty: side * mid * 0.5, op: 0.3 + 0.7 * m };
    case "rollL": return { tx: side * mid, rt: side * mid * 2 * PI };
    case "fall": return { ty: side * mid, rt: side * mid * 0.45 };
    case "tilt": return { rt: side * mid * 0.7, tx: side * mid * 0.6, op: 0.3 + 0.7 * m };
    case "wobble": return { rt: sn(e * 24) * mid * 0.15, sc: 1 + mid * 0.1, op: 0.4 + 0.6 * m };
    case "jelly": return { sx: 1 + mid * 0.3 * sn(e * 30), sy: 1 - mid * 0.3 * sn(e * 30), op: 0.5 + 0.5 * m };
    case "squeezeY": return { sy: Math.max(0.02, m), op: 0.4 + 0.6 * m };
    case "bounce": return { ty: -Math.abs(sn(e * PI * 3)) * mid * 0.3, sc: 1 + mid * 0.1 };
    case "strobe": return { op: mid > 0.12 ? (q ? 1 : 0.1) : 1 };
    case "burn": return { br: 1 + mid * 5, bl: mid * 6, op: 0.4 + 0.6 * m };
    case "bloom": return { br: 1 + mid * 2.5, bl: mid * 12, op: 0.4 + 0.6 * m };
    case "vhs": return { tx: (n - 0.5) * mid * 0.2, br: 1 + mid * 0.6 * n, op: n > 0.15 ? 1 : 0.5 };
    case "static": return { tx: (n - 0.5) * mid * 0.05, br: 1 + mid * 1.2 * n, op: n < mid * 0.8 ? 0.15 : 1 };
    case "pop": return { sc: 0.5 + 0.5 * m, op: m };
    case "pulse": return { sc: 1 + mid * 0.25 * sn(e * PI), br: 1 + mid * 0.6 };
    case "lens": return { sc: 1 + mid * 0.5, bl: mid * 10, br: 1 + mid * 0.4 };
    case "dipBlur": return { bl: mid * 24, op: m };
    case "drift": return { tx: side * mid * 0.12, ty: -side * mid * 0.05, bl: mid * 6, op: 0.3 + 0.7 * m };
    case "slinky": return { ty: side * mid * 0.5, sy: 1 + mid * 0.4 * sn(e * 24), op: 0.3 + 0.7 * m };
    case "zigzag": return { tx: side * mid * 0.6, ty: sn(e * 20) * mid * 0.2, op: 0.3 + 0.7 * m };
    case "box": return { cut: [mid / 2, mid / 2, mid / 2, mid / 2] };
    case "barn": return { cut: [mid / 2, 0, mid / 2, 0] };
    case "letterbox": return { cut: [0, mid / 2, 0, mid / 2] };
    case "cornerTL": return { cut: e < 0.5 ? [mid, mid, 0, 0] : [0, 0, mid, mid] };
    case "cornerTR": return { cut: e < 0.5 ? [0, mid, mid, 0] : [mid, 0, 0, mid] };
    default: return null;
  }
}
const TR_EXTRA_LIST = [["slideBlurL", "Slide blur"], ["slideBlurU", "Rise blur"], ["zoomBlur", "Zoom blur"], ["zoomSpin", "Zoom spin"], ["zoomThrough", "Zoom through"],
  ["flipY", "Flip down"], ["cubeL", "Cube"], ["cubeU", "Cube up"], ["rollL", "Roll"], ["fall", "Fall"], ["tilt", "Tilt away"], ["wobble", "Wobble"], ["jelly", "Jelly"],
  ["squeezeY", "Squash"], ["bounce", "Bounce"], ["strobe", "Strobe"], ["burn", "Burn"], ["bloom", "Bloom"], ["vhs", "VHS"], ["static", "Static"], ["pop", "Pop"],
  ["pulse", "Pulse"], ["lens", "Lens"], ["dipBlur", "Dip blur"], ["drift", "Drift"], ["slinky", "Slinky"], ["zigzag", "Zigzag"], ["box", "Box"], ["barn", "Barn doors"],
  ["letterbox", "Letterbox"], ["cornerTL", "Corner"], ["cornerTR", "Corner back"]];
TR.push(...TR_EXTRA_LIST);
/// Preview CSS for a `TR_EXTRA` description.
function trCss(g) {
  const tf = ` translate(${((g.tx || 0) * 100).toFixed(2)}%, ${((g.ty || 0) * 100).toFixed(2)}%)` + (g.fy ? ` perspective(900px) rotateY(${g.fy}rad)` : "") + (g.fx ? ` perspective(900px) rotateX(${g.fx}rad)` : "")
    + (g.rt ? ` rotate(${g.rt}rad)` : "") + ` scale(${(g.sc ?? 1) * (g.sx ?? 1)}, ${(g.sc ?? 1) * (g.sy ?? 1)})`;
  const fl = `${g.bl > 0.2 ? `blur(${g.bl}px) ` : ""}${g.br != null && g.br !== 1 ? `brightness(${g.br})` : ""}`.trim();
  const cp = g.cut ? `inset(${g.cut[1] * 100}% ${g.cut[2] * 100}% ${g.cut[3] * 100}% ${g.cut[0] * 100}%)` : "";
  return { tf, fl, cp, op: g.op != null ? String(g.op) : "" };
}
function trLook(T, e, t) {
  const none = { tf: "", op: "", cp: "", fl: "" };
  const m = Math.abs(2 * e - 1), mid = 1 - m, side = e < 0.5 ? -1 : 1; // m: 1 = clear picture, 0 = middle of the cut
  const n = noise(Math.floor(t * 30));
  const out = (o) => ({ ...none, ...o });
  if (T === "fade") return out({ op: String(0.25 + 0.75 * m) });
  if (T === "dip") return out({ op: String(m) });
  if (T === "dipW") return out({ fl: `brightness(${1 + mid * 9})`, op: String(0.3 + 0.7 * m) });
  if (T === "slideL") return out({ tf: ` translateX(${side * mid * 100}%)` });
  if (T === "slideR") return out({ tf: ` translateX(${-side * mid * 100}%)` });
  if (T === "slideU") return out({ tf: ` translateY(${side * mid * 100}%)` });
  if (T === "slideD") return out({ tf: ` translateY(${-side * mid * 100}%)` });
  if (T === "zoom") return out({ tf: ` scale(${1 + 0.6 * mid})`, op: String(m) });
  if (T === "zoomOut") return out({ tf: ` scale(${1 - 0.6 * mid})`, op: String(m) });
  if (T === "wipe") return out({ cp: e < 0.5 ? `inset(0 0 0 ${mid * 100}%)` : `inset(0 ${mid * 100}% 0 0)` });
  if (T === "wipeR") return out({ cp: e < 0.5 ? `inset(0 ${mid * 100}% 0 0)` : `inset(0 0 0 ${mid * 100}%)` });
  if (T === "wipeU") return out({ cp: e < 0.5 ? `inset(${mid * 100}% 0 0 0)` : `inset(0 0 ${mid * 100}% 0)` });
  if (T === "wipeD") return out({ cp: e < 0.5 ? `inset(0 0 ${mid * 100}% 0)` : `inset(${mid * 100}% 0 0 0)` });
  if (T === "circle") return out({ cp: `circle(${m * 75}% at 50% 50%)` });
  if (T === "diamond") return out({ cp: `polygon(50% ${50 - m * 75}%, ${50 + m * 75}% 50%, 50% ${50 + m * 75}%, ${50 - m * 75}% 50%)` });
  if (T === "bars") { const w = mid * 100; return out({ cp: `polygon(${[0, 1, 2, 3].map((i) => `${i * 25}% 0, ${i * 25 + 25 - w / 4}% 0, ${i * 25 + 25 - w / 4}% 100%, ${i * 25}% 100%`).join(", ")})` }); }
  if (T === "spin") return out({ tf: ` rotate(${side * mid * 120}deg) scale(${1 + 0.4 * mid})`, op: String(m) });
  if (T === "flipX") return out({ tf: ` perspective(900px) rotateY(${side * mid * 90}deg)`, op: String(0.2 + 0.8 * m) });
  if (T === "blur") return out({ fl: `blur(${mid * 22}px)`, op: String(0.3 + 0.7 * m) });
  if (T === "whip") return out({ tf: ` translateX(${side * mid * 60}%) scaleX(${1 + mid * 0.8})`, fl: `blur(${mid * 26}px)` });
  if (T === "flash") return out({ fl: `brightness(${1 + mid * 7})` });
  if (T === "glitch") return out({ tf: ` translate(${(n - 0.5) * mid * 24}%, ${(noise(n * 99) - 0.5) * mid * 6}%)`, fl: `hue-rotate(${mid * 180 * n}deg) saturate(${1 + mid * 3})`, op: String(n > 0.2 ? 1 : 0.4) });
  if (T === "shake") return out({ tf: ` translate(${(n - 0.5) * mid * 14}%, ${(noise(n * 7) - 0.5) * mid * 14}%) rotate(${(n - 0.5) * mid * 10}deg)`, fl: `blur(${mid * 4}px)` });
  if (T === "squeeze") return out({ tf: ` scaleX(${Math.max(0.02, m)})`, op: String(0.4 + 0.6 * m) });
  if (T === "swirl") return out({ tf: ` rotate(${side * mid * 360}deg) scale(${1 - 0.7 * mid})`, op: String(m) });
  if (T === "pixel") return out({ fl: `blur(${mid * 6}px) contrast(${1 + mid * 2}) saturate(${1 + mid * 2})`, op: String(0.4 + 0.6 * m) });
  if (T === "film") return out({ fl: `sepia(${mid}) brightness(${1 + mid * 3}) contrast(${1 + mid})`, op: String(0.5 + 0.5 * m) });
  const g = TR_EXTRA(T, e, t, m, mid, side, n);
  if (g) return out(trCss(g));
  return none;
}

/// The look a clip's own start / end / while-showing animation gives the picture at timeline time `t`.
function clipAnimFx(c, t) {
  const none = { tf: "", op: "", fl: "" };
  if (!c || (!hasAnim(c) && !c.kf?.length)) return none;
  const W = ed.dom.stage?.clientWidth || 1280;
  const s = hasAnim(c) ? animState(anOf(c), t - c.start, Clips.clipLen(c), W) : { ...NO_STATE };
  if (c.kf?.length) applyKeyLook(s, c, t - c.start);
  const tf = ` translate(${s.tx.toFixed(1)}px, ${s.ty.toFixed(1)}px) rotate(${s.rt.toFixed(4)}rad)${s.sk ? ` skewX(${s.sk.toFixed(3)}rad)` : ""} scale(${(s.sc * s.sx).toFixed(3)}, ${(s.sc * s.sy).toFixed(3)})`;
  const fl = `${s.bl > 0.2 ? `blur(${s.bl.toFixed(1)}px)` : ""} ${s.br !== 1 ? `brightness(${s.br.toFixed(2)})` : ""}`.trim();
  return { tf, op: s.op < 1 ? String(Math.max(0, s.op).toFixed(3)) : "", fl };
}

/// Every frame: the clip's zoom and transition look on the picture, and its volume on a clip change.
function followClip(c, t) {
  const fx = transitionFx(t, c);
  const zoom = c && !ed.aiming && ed.trk?.mode !== "draw" ? Clips.zoomAt(c, Clips.toSource(c, t)) : 1;   // follows the zoom line when the clip has one; whole picture while picking a spot
  const an = clipAnimFx(c, t);
  const aim = zoom === 1 ? null : Clips.aimAt(c, Clips.toSource(c, t));   // the point the zoom closes in on
  const shift = aim ? `translate(${((1 - zoom) * (aim.x - 0.5) * 100).toFixed(2)}%, ${((1 - zoom) * (aim.y - 0.5) * 100).toFixed(2)}%) ` : "";
  const z = (zoom === 1 ? "" : `${shift}scale(${zoom.toFixed(3)})`) + an.tf + fx.tf + orientCss(c);
  const fl = (Clips.lookCss(c || {}) + " " + fx.fl + " " + an.fl).trim();
  const op = an.op && fx.op ? String(+an.op * +fx.op) : an.op || fx.op;
  const d = ed.dom;
  const vig = Clips.lookOf(c || {}).vig;
  d.vig.style.opacity = vig ? String(Math.min(1, Math.max(0, vig)).toFixed(2)) : "0";   // dark corners: no overlay at all when off
  const key = z + "|" + op + "|" + fx.cp + "|" + fl;
  if (ed.fxKey !== key) {
    ed.fxKey = key;
    for (const v of allEls()) { v.style.transform = z; v.style.opacity = op; v.style.clipPath = fx.cp; v.style.filter = fl; }
    // Overlays (text, stickers, pictures) hold their place however far the clip is zoomed: only the picture underneath moves.
    d.canvas.style.transform = "";
    d.canvas.style.opacity = "";
    d.canvas.style.clipPath = "";
  }
  const fm = c ? Clips.fadeMul(c, t) : 1;   // sound fades: the level follows the playhead
  if (c?.id !== ed.volFor) { ed.volFor = c?.id; ed.fadeMul = fm; applyVolumes(); renderAudio(); }
  else if (Math.abs(fm - (ed.fadeMul ?? 1)) > 0.02 || (fm >= 1 && ed.fadeMul !== 1)) { ed.fadeMul = fm; applyVolumes(); }
}

/// Mirror / rotate of the clip's picture as a CSS transform (applied before the zoom, like the saved video).
/// A quarter turn is shrunk to fit the frame, with the empty sides left black.
function orientCss(c) {
  if (!c || !Clips.hasOrient(c)) return "";
  const rot = (((c.rot || 0) % 360) + 360) % 360;
  const st = ed.dom.stage, k = (rot === 90 || rot === 270) && st?.clientWidth ? st.clientHeight / st.clientWidth : 1;   // a quarter turn swaps width and height: shrink to fit
  return (rot ? ` rotate(${rot}deg)` : "") + (k !== 1 ? ` scale(${k.toFixed(4)})` : "") + (c.flipH || c.flipV ? ` scale(${c.flipH ? -1 : 1}, ${c.flipV ? -1 : 1})` : "");
}

/// Mirror / rotate one clip in one undo step (null = every picked clip is not supported: only recording clips).
function orientClip(c, patch) {
  snap();
  Object.assign(c, patch);
  for (const k of ["flipH", "flipV"]) if (!c[k]) delete c[k];
  if (!c.rot) delete c.rot;
  ed.dirty = true; ed.lastT = -1; ed.fxKey = "";
  clipsChanged();
  renderProps();
  if (ed.dom.cropBox?.isConnected) renderCrop();   // the Crop tab shows the same buttons
}
/// The crop frame is one for the whole project, so "turn the picture inside it" has to mean every clip.
function orientAll(from) {
  snap();
  for (const c of ed.clips) {
    for (const k of ["flipH", "flipV", "rot"]) { if (from[k]) c[k] = from[k]; else delete c[k]; }
  }
  ed.dirty = true; ed.lastT = -1; ed.fxKey = "";
  clipsChanged(); renderProps();
  if (ed.dom.cropBox?.isConnected) renderCrop();
  toast("Mirror and turn used on every clip");
}
const rotateClip = (c, by) => orientClip(c, { rot: (((c.rot || 0) + by) % 360 + 360) % 360 });

/// Drag the dot at the top corner of a clip to set its sound fade (seconds, straight ramp).
function fadeDrag(e, c, which) {
  e.preventDefault(); e.stopPropagation();
  const bar = e.currentTarget.closest(".ed-sec"), box = bar.getBoundingClientRect();
  const key = which === "in" ? "fadeIn" : "fadeOut", other = which === "in" ? c.fadeOut : c.fadeIn;
  let snapped = false;
  const move = (ev) => {
    if (!snapped) { snap(); snapped = true; }
    const frac = which === "in" ? (ev.clientX - box.left) / box.width : (box.right - ev.clientX) / box.width;
    const v = Math.round(clamp(frac * Clips.clipLen(c), 0, Clips.maxFade(c, other)) * 10) / 10;
    if (v) c[key] = v; else delete c[key];
    ed.dirty = true; ed.fadeMul = undefined; ed.volFor = undefined;
    renderSections();
  };
  const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); renderProps(); };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// ---------- clip animation + transition in the saved video ----------
/// Transition look as plain numbers (the saved video can't use CSS): same shapes as `transitionFx`.
/// Wipes, circle, diamond and blinds are a box / radius / blind share (`cut`, `circ`, `dia`, `blinds`); blur is `bl` in preview pixels.
function transitionState(c, lt) {
  const s = { ...NO_STATE, cut: [0, 0, 0, 0], circ: 9, dia: 9, blinds: 0 };
  const by = Clips.byStart(ed.clips), next = by[by.indexOf(c) + 1], t = c.start + lt;
  const live = (x) => x && x.tr && x.tr.type !== "none";
  let tr = null, q = 0;
  if (live(c) && touching(c) && lt < c.tr.dur / 2) { tr = c.tr; q = 0.5 + lt / tr.dur; }
  else if (live(next) && touching(next) === c && next.start - t < next.tr.dur / 2) { tr = next.tr; q = 0.5 - (next.start - t) / tr.dur; }
  if (!tr) return s;
  const e = (EASE[tr.ease] || EASE.smooth)(clamp(q, 0, 1));
  const m = Math.abs(2 * e - 1), mid = 1 - m, side = e < 0.5 ? -1 : 1;
  const stg = ed.dom && ed.dom.stage, hw = stg && stg.clientWidth ? stg.clientHeight / stg.clientWidth : 0.5625; // height as a share of width
  const n = noise(Math.floor(t * 30)), deg = Math.PI / 180;
  switch (tr.type) {
    case "fade": s.op = 0.25 + 0.75 * m; break;
    case "dip": s.op = m; break;
    case "wipe": s.cut = e < 0.5 ? [mid, 0, 0, 0] : [0, 0, mid, 0]; break;
    case "wipeR": s.cut = e < 0.5 ? [0, 0, mid, 0] : [mid, 0, 0, 0]; break;
    case "wipeU": s.cut = e < 0.5 ? [0, mid, 0, 0] : [0, 0, 0, mid]; break;
    case "wipeD": s.cut = e < 0.5 ? [0, 0, 0, mid] : [0, mid, 0, 0]; break;
    case "circle": s.circ = m * 0.75; break;
    case "diamond": s.dia = m * 0.75; break;
    case "bars": s.blinds = mid; break;
    case "dipW": s.br = 1 + mid * 9; s.op = 0.3 + 0.7 * m; break;
    case "slideL": s.tx = side * mid; break;
    case "slideR": s.tx = -side * mid; break;
    case "slideU": s.ty = side * mid * hw; break;
    case "slideD": s.ty = -side * mid * hw; break;
    case "zoom": s.sc = 1 + 0.6 * mid; s.op = m; break;
    case "zoomOut": s.sc = 1 - 0.6 * mid; s.op = m; break;
    case "spin": s.rt = side * mid * 120 * deg; s.sc = 1 + 0.4 * mid; s.op = m; break;
    case "flipX": s.sx = Math.abs(Math.cos(side * mid * 90 * deg)); s.op = 0.2 + 0.8 * m; break;
    case "blur": s.op = 0.3 + 0.7 * m; s.bl = mid * 22; break;
    case "whip": s.tx = side * mid * 0.6; s.sx = 1 + mid * 0.8; s.bl = mid * 26; break;
    case "flash": s.br = 1 + mid * 7; break;
    case "glitch": s.tx = (n - 0.5) * mid * 0.24; s.ty = (noise(n * 99) - 0.5) * mid * 0.06 * hw; s.op = n > 0.2 ? 1 : 0.4; break;
    case "shake": s.tx = (n - 0.5) * mid * 0.14; s.ty = (noise(n * 7) - 0.5) * mid * 0.14 * hw; s.rt = (n - 0.5) * mid * 10 * deg; s.bl = mid * 4; break;
    case "squeeze": s.sx = Math.max(0.02, m); s.op = 0.4 + 0.6 * m; break;
    case "swirl": s.rt = side * mid * 360 * deg; s.sc = 1 - 0.7 * mid; s.op = m; break;
    case "pixel": s.op = 0.4 + 0.6 * m; s.bl = mid * 6; break;
    case "film": s.br = 1 + mid * 3; s.op = 0.5 + 0.5 * m; break;
    default: {
      const x = TR_EXTRA(tr.type, e, t, m, mid, side, n);
      if (!x) break;
      // Same move as the preview, as plain numbers (x shift as a share of the width, y shift of the height).
      s.op = x.op ?? 1; s.tx = x.tx || 0; s.ty = (x.ty || 0) * hw; s.sc = x.sc ?? 1;
      s.sx = (x.sx ?? 1) * Math.abs(Math.cos(x.fy || 0)); s.sy = (x.sy ?? 1) * Math.abs(Math.cos(x.fx || 0));
      s.rt = x.rt || 0; s.bl = x.bl || 0; s.br = x.br ?? 1;
      if (x.cut) s.cut = x.cut;
    }
  }
  return s;
}

/// One saved-video sample: [seconds, opacity, x shift, y shift (shares of the width), x scale, y scale, skew, turn,
/// brightness, blur (share of the width), box left / top / right / bottom inset, circle radius, diamond radius, blind share closed].
function fxRow(u, a, x) {
  const stg = ed.dom && ed.dom.stage, sw = stg && stg.clientWidth ? stg.clientWidth : 1280;
  const cut = x.cut || [0, 0, 0, 0];
  return [u, clamp(a.op * x.op, 0, 1), a.tx + x.tx, a.ty + x.ty, a.sc * a.sx * x.sc * x.sx, a.sc * a.sy * x.sc * x.sy, a.sk + x.sk, a.rt + x.rt,
    a.br * x.br, (a.bl + x.bl) / sw, cut[0], cut[1], cut[2], cut[3], x.circ ?? 9, x.dia ?? 9, x.blinds || 0];
}

/// One sample of a clip's animation and transition `lt` seconds into the clip.
function fxKey(c, u, lt) {
  const a = hasAnim(c) ? animState(anOf(c), lt, Clips.clipLen(c), 1) : { ...NO_STATE };
  if (c.kf?.length) applyKeyLook(a, c, lt);
  return fxRow(u, a, transitionState(c, lt));
}

/// Windows (seconds after it appears) in which an animation of an item shown for `len` seconds moves.
function animWindows(an, len) {
  const w = [];
  if (an.in !== "none") w.push([0, an.inDelay + an.inDur]);
  if (an.out !== "none") w.push([len - an.outDelay - an.outDur, len]);
  return w;
}

/// Samples per second and the most keys one part may carry (keeps the export plan short).
const FX_RATE = 24, FX_MAX_KEYS = 240;
/// Looks that jump from frame to frame (not glide): sampled faster so the saved video keeps the jumps instead of smoothing them.
const FX_STEPPED = new Set(["glitch", "vhs", "flicker", "static", "scatter", "strobe", "shake"]);
const FX_RATE_STEP = 60;
const fxRate = (...types) => (types.some((t) => FX_STEPPED.has(t)) ? FX_RATE_STEP : FX_RATE);

/// The animation / transition keys for `dur` seconds of clip `c` starting `tl0` seconds into it (the export's part).
function clipFxKeys(c, tl0, dur) {
  if (c.whole) {   // cut by the export range: sampled from the uncut clip on the real timeline, so nothing restarts or goes missing at the edge
    const cut = ed.clips;
    ed.clips = ed.wholeClips;
    try { return clipFxKeys(c.whole, tl0 + c.wholeAt, dur); } finally { ed.clips = cut; }
  }
  const len = Clips.clipLen(c), an = anOf(c), by = Clips.byStart(ed.clips), next = by[by.indexOf(c) + 1];
  const wins = []; // [from, to] in seconds into the clip where something moves
  if (hasAnim(c)) {
    if (an.in !== "none") wins.push([0, an.inDelay + an.inDur]);
    if (an.out !== "none") wins.push([len - an.outDelay - an.outDur, len]);
  }
  if (c.kf?.length) wins.push([0, len]);
  if (c.tr && c.tr.type !== "none" && touching(c)) wins.push([0, c.tr.dur / 2]);
  if (next && next.tr && next.tr.type !== "none" && touching(next) === c) wins.push([len - next.tr.dur / 2, len]);
  const lo = tl0, hi = tl0 + dur, times = new Set();
  const rate = fxRate(hasAnim(c) ? an.in : "none", hasAnim(c) ? an.out : "none", c.tr && c.tr.type, next && next.tr && next.tr.type);
  for (const [a0, a1] of wins) {
    const from = Math.max(lo, a0), to = Math.min(hi, a1);
    if (to - from < 1e-3) continue;
    const step = Math.max(1 / rate, (to - from) / FX_MAX_KEYS);
    for (let t = from; t < to; t += step) times.add(+t.toFixed(4));
    times.add(+to.toFixed(4)); times.add(+Math.max(lo, from - 1e-3).toFixed(4)); // sharp edges stay sharp
  }
  if (!times.size) return [];
  for (const k of c.kf || []) if (k.t > lo && k.t < hi) times.add(+k.t.toFixed(4));   // every key is a sample, so a hold or a sharp turn stays exact
  times.add(+lo.toFixed(4)); times.add(+hi.toFixed(4));
  return [...times].sort((p, q) => p - q).map((lt) => fxKey(c, +(lt - tl0).toFixed(4), lt));
}

// ---------- the clip bars on the main track ----------
const clipMeta = (c) => `${fmt(Clips.clipLen(c))}${Clips.hasAuto(c, "speed") ? " · speed line" : c.speed !== 1 ? ` · ${c.speed}×` : ""}${Clips.hasAuto(c, "zoom") ? " · zoom line" : c.zoom !== 1 ? ` · ${c.zoom}× zoom` : ""}${c.mute ? " · muted" : ""}`;

/// The fade wedges and drag dots on a clip's bar.
function fadeMarks(c) {
  const len = Clips.clipLen(c) || 1, w = (v) => `${Math.min(100, (v / len) * 100).toFixed(3)}%`;
  const dot = (which) => el("i", { class: `ed-fadeh ${which}`, title: `Drag to fade the sound ${which === "in" ? "in" : "out"}`, onpointerdown: (e) => fadeDrag(e, c, which),
    style: which === "in" ? `left:${w(c.fadeIn || 0)}` : `right:${w(c.fadeOut || 0)}` });
  return [
    c.fadeIn ? el("i", { class: "ed-fadew in", style: `width:${w(c.fadeIn)}`, title: `Fade in ${c.fadeIn.toFixed(1)} s` }) : null,
    c.fadeOut ? el("i", { class: "ed-fadew out", style: `width:${w(c.fadeOut)}`, title: `Fade out ${c.fadeOut.toFixed(1)} s` }) : null,
    dot("in"), dot("out"),
  ].filter(Boolean);
}

function renderSections() {
  const d = ed.dom;
  renderOverview();
  const by = Clips.byStart(ed.clips);
  const kids = by.map((c, k) => el("div", {
    class: "ed-sec" + (c.id === ed.selClip ? " on" : "") + (c.media.isRec ? "" : " ed-extra"),
    "data-id": String(c.id), tabindex: "0",
    style: `left:${pct(c.start)};width:${pct(Clips.clipLen(c))};--h:${c.tag ?? (210 + (c.media.isRec ? 0 : 140) + k * 47) % 360}${stripStyle(c)}`,
    title: `${c.name || "Clip"}: click to select, drag to move, drag the edges to trim, S to split`,
    onpointerdown: (e) => (e.ctrlKey && e.altKey ? slipDrag(e, c) : clipDrag(e, c, "move")),
    oncontextmenu: (e) => clipMenu(e, c),
    onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectClip(c.id, c.start); } },
  },
    el("div", { class: "ed-trimh l", title: "Drag to trim the start", onpointerdown: (e) => clipDrag(e, c, "trimL") }),
    ...(c.freeze ? [] : fadeMarks(c)),
    el("b", { class: "ed-sec-name", text: c.name || "Clip", ondblclick: (ev) => { ev.stopPropagation(); renameClip(c); } }),
    el("span", { class: "ed-sec-meta", text: clipMeta(c) }),
    el("div", { class: "ed-trimh r", title: "Drag to trim the end", onpointerdown: (e) => clipDrag(e, c, "trimR") })));
  // Transition badges sit on every cut between touching clips.
  for (const c of by) {
    if (!touching(c)) continue;
    const on = trOf(c).type !== "none";
    kids.push(el("button", {
      class: "ed-cut" + (on ? " on" : ""), style: `left:${pct(c.start)}`,
      title: on ? `Transition: ${trOf(c).type}` : "Add a transition here", "aria-label": "Transition at this cut",
      onpointerdown: (e) => e.stopPropagation(),
      onclick: (e) => { e.stopPropagation(); ed.clipTab = "tr"; selectClip(c.id); },
    }, edIcon("swap")));
  }
  d.secLayer.replaceChildren(...kids);
  d.waveLayer.replaceChildren(...by.map((c) => el("div", {
    class: "ed-wave" + (c.mute ? " off" : ""), style: `left:${pct(c.start)};width:${pct(Clips.clipLen(c))}`,
    text: c.mute ? "muted" : `${c.vol ?? 100}%`,
  })));
  renderMarks();
  if (!ed.clips.length) d.secLayer.append(el("p", { class: "ed-note ed-empty", text: "No clips. Use Media to add a video." }));
  renderSecPanel();
}

/// Left "Trim & split" tab: split, magnet, and the selected clip's speed and zoom.
function renderSecPanel() {
  const d = ed.dom, c = selectedClip();
  const set = (patch) => { snap(); Object.assign(c, patch); clipsChanged(); };
  d.secPanel.replaceChildren(...[
    el("div", { class: "ed-row" },
      el("button", { class: "btn primary", text: "Split at playhead", title: "Cut the clip under the playhead into two clips (S)", onclick: splitHere }),
      el("label", { class: "ed-snap", title: "Magnet: clips click together. Off: place them anywhere. Hold Alt while dragging to flip it." },
        el("input", { type: "checkbox", checked: !ed.snapOff, onchange: (e) => setMagnet(!e.target.checked) }), " Magnet")),
    el("p", { class: "ed-note", text: ed.clips.length > 1
      ? "Click a clip to select it, drag it to move it, drag its edges to trim. Press S to split at the playhead."
      : "Play to a moment and press Split at playhead to cut the clip into separate clips." }),
    c?.freeze ? el("p", { class: "ed-note", text: "Frozen frame: drag its edges on the timeline to make it shorter or longer. Speed and zoom do not apply." }) : null,
    c && !c.freeze ? el("b", { text: "Speed of this clip" }) : null,
    c && !c.freeze ? chipGroup(`Speed (${c.name || "clip"})`, SPEEDS, c.speed, (v) => { snap(); Clips.setSpeed(c, v); settle(c); clipsChanged(); }) : null,
    c && !c.freeze ? el("b", { text: "Speed ramp", title: "Shape the speed over this clip: the clip eases between the speeds, like a speed line you can still drag in the chart" }) : null,
    c && !c.freeze ? chipGroup(`Speed ramp (${c.name || "clip"})`, SPEED_RAMPS.map((r) => [r.id, r.name]), speedRampOf(c), (id) => applySpeedRamp(c, id)) : null,
    c && !c.freeze ? el("b", { text: "Direction" }) : null,
    c && !c.freeze ? chipGroup(`Direction (${c.name || "clip"})`, [[false, "Forward"], [true, "Reverse"]], !!c.rev, (v) => { snap(); c.rev = v; if (!v) delete c.rev; clipsChanged(); }) : null,
    c?.rev ? el("p", { class: "ed-note", text: "Plays backwards in the saved video, picture and sound. The preview steps back without sound. It is reversed in 8 s pieces to keep memory low." }) : null,
    c && !c.freeze ? el("b", { text: "Zoom of this clip" }) : null,
    c && !c.freeze ? chipGroup(`Zoom (${c.name || "clip"})`, ZOOMS, c.zoom, (v) => { if (c.auto) c.auto.zoom = []; set({ zoom: v }); }) : null,
  ].filter(Boolean));
}

/// Clip snap and Playhead snap buttons: pressed look and "on / off" in the name.
function snapLabels() {
  for (const [b, name, on] of [[ed.dom.snapClipBtn, "Clip snap", ed.snapClips], [ed.dom.carryBtn, "Move together", ed.carry], [ed.dom.snapHeadBtn, "Playhead snap", ed.snapHead], [ed.dom.centerBtn, "Center playhead", ed.center]]) {
    if (!b) continue;
    b.setAttribute("aria-pressed", String(on));
    b.classList.toggle("on", on);
    const t = b.querySelector("span:not(.ed-ic)"); if (t) t.textContent = `${name} ${on ? "on" : "off"}`;
  }
}

function magnetLabel() {
  const b = ed.dom.magnet; if (!b) return;
  b.setAttribute("aria-pressed", String(!ed.snapOff));
  b.classList.toggle("on", !ed.snapOff);
  const t = b.querySelector("span:not(.ed-ic)"); if (t) t.textContent = ed.snapOff ? "Magnet off" : "Magnet on";
}

function setMagnet(off) {
  if (!off) snap();
  ed.snapOff = off;
  magnetLabel();
  snapLabels();
  if (!off) { Clips.pack(ed.clips); clipsChanged(); } else { renderSecPanel(); renderProps(); }
}

/// Pointer on a clip bar: a click selects, a drag moves it or (on an edge) trims it.
/// Ctrl+Alt+drag on a clip: slip. The clip keeps its place and length; the footage inside it slides under it
/// (drag right = earlier footage). Same limits as Alt+Left/Right.
function slipDrag(e, c) {
  if (e.button !== 0) return;
  e.stopPropagation();
  e.preventDefault();
  if (c.freeze || c.rev || (!c.media.isRec && !c.mediaLen)) return toast("This clip can't slip (freeze frame or reverse)");
  if (c.auto && (c.auto.speed || c.auto.zoom)) return toast("This clip has a speed or zoom line: slipping would move it");
  const len = c.mediaLen ?? c.media.info?.duration ?? Infinity;
  const orig = { in: c.in, out: c.out }, x0 = e.clientX, sc0 = ed.dom.tls.scrollLeft;
  const id = c.id;
  selectClip(id);
  snap();
  const move = (ev) => {
    const dx = ev.clientX - x0 + (ed.dom.tls.scrollLeft - sc0);
    const d = clamp((-dx / ed.pps) * (c.speed || 1), -orig.in, len - orig.out);
    c.in = +(orig.in + d).toFixed(3); c.out = +(orig.out + d).toFixed(3);
    ed.dirty = true;
    ed.lastT = -1;
    seek(clamp(ed.t, c.start, Clips.clipEnd(c)));
    toast(`Slip ${(c.in - orig.in) >= 0 ? "+" : ""}${(c.in - orig.in).toFixed(2)} s`);
  };
  const up = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", up);
    if (c.in === orig.in) ed.undo.pop(); else clipsChanged();
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", up);
}

function clipDrag(e, c, mode) {
  if (e.button !== 0) return;
  e.stopPropagation();
  const d = ed.dom;
  const rect = d.timeline.getBoundingClientRect();
  const spp = 1 / ed.pps;                                // timeline seconds per pixel
  const room = (endT) => { ed.axisMin = endT + 8; applyAxis(); };  // the track keeps growing ahead of a clip dragged to the right
  const x0 = e.clientX, sc0 = d.tls.scrollLeft, orig = { start: c.start, in: c.in, out: c.out };
  const shift = (cx) => cx - x0 + (d.tls.scrollLeft - sc0);   // pointer travel plus how far the view scrolled meanwhile
  let lastX = x0, lastAlt = e.altKey;
  const bar = e.currentTarget.closest(".ed-sec");
  const was = state();
  let moved = false;
  const carried = mode === "move" ? carriedItems(c) : [];
  const carryOrig = carried.map((x) => [x, x.start, x.end]);
  const carryBy = (dt) => {                              // the items on the clip follow it, live
    if (!carryOrig.length) return;
    const dd = Math.max(dt, -Math.min(...carryOrig.map((o) => o[1])));
    for (const [x, s0, e0] of carryOrig) {
      x.start = s0 + dd; x.end = e0 + dd;
      const b = d.lanes.querySelector(`[data-id="${x.id}"]`);
      if (b) { b.style.left = pct(x.start); b.style.width = pct(x.end - x.start); }
      syncClipVol(x);
    }
  };
  const place = (starts) => {
    for (const b of d.secLayer.querySelectorAll(".ed-sec")) {
      const x = clipById(Number(b.dataset.id));
      if (!x) continue;
      b.style.left = pct(starts?.get(x.id) ?? x.start);
      b.style.width = pct(Clips.clipLen(x));
    }
  };
  const stick = (t) => {                                 // magnet on: edges stick to 0, the playhead and other edges
    if (!clipSnapOn(lastAlt)) { showSnap(null); return t; }
    const m = hmag(snapPins([], c), [t], 0, SNAP_PX * spp, SNAP_STEP, SNAP_STEP / 2);
    showSnap(m.at);
    return m.d;
  };
  const onMove = (ev) => {
    lastX = ev.clientX;
    lastAlt = ev.altKey ?? lastAlt;                      // the edge-scroll timer sends no key state: keep the last one
    const dx = shift(ev.clientX);
    if (!moved && Math.abs(dx) < 4) return;
    if (moved) edge.move(ev.clientX);
    if (!moved) { moved = true; bar?.classList.add("drag"); ed.selClip = c.id; ed.selected = null; }
    const dt = dx * spp;
    if (mode === "move") {
      const want = Math.max(0, orig.start + dt);
      room(want + Clips.clipLen(c));
      if (!magnetOn(lastAlt)) {                          // free placement; Clip snap still clicks its edges to other edges
        const len = Clips.clipLen(c);
        const m = clipSnapOn(lastAlt) ? hmag(snapPins([], c), [want, want + len], 0, SNAP_PX * spp, SNAP_STEP, SNAP_STEP / 2) : { d: 0, at: null };
        showSnap(m.at);
        c.start = Math.max(0, want + m.d);
        carryBy(c.start - orig.start);
        place(null);
        return;
      }
      const sim = ed.clips.map((k) => ({ ...k }));
      Clips.reorder(sim, c.id, want);
      place(new Map(sim.map((k) => [k.id, k.start])));
      if (bar) bar.style.left = pct(want);               // the dragged one follows the pointer
      carryBy(want - orig.start);
    } else if (mode === "trimL") {
      Object.assign(c, orig);
      Clips.trimLeft(c, stick(orig.start + dt));
      place(null);
    } else {
      Object.assign(c, orig);
      Clips.trimRight(c, stick(orig.start + Clips.clipLen(orig2(c, orig)) + dt));
      room(Clips.clipEnd(c));
      place(null);
    }
  };
  const edge = edgeScroller(() => onMove({ clientX: lastX }));
  const onUp = (ev) => {
    edge.stop();
    removeEventListener("pointermove", onMove);
    removeEventListener("pointerup", onUp);
    removeEventListener("pointercancel", onUp);
    document.querySelector(".ed-sec.drag")?.classList.remove("drag");
    showSnap(null);
    lastAlt = ev.altKey ?? lastAlt;
    const free = !magnetOn(lastAlt);
    if (!moved) {                                        // a click: select, playhead to the click
      Object.assign(c, orig);
      carryBy(0);
      const t = clamp((ev.clientX - rect.left) * spp, c.start, Clips.clipEnd(c) - 0.001);
      selectClip(c.id, t);
      return;
    }
    if (mode === "move") {
      const want = Math.max(0, orig.start + shift(ev.clientX) * spp);
      if (free) c.start = Math.max(0, want + (clipSnapOn(lastAlt) ? hmag(snapPins([], c), [want, want + Clips.clipLen(c)], 0, SNAP_PX * spp, SNAP_STEP, SNAP_STEP / 2).d : 0));
      else Clips.reorder(ed.clips, c.id, want);
      carryBy(c.start - orig.start);
      if (carried.length) ed.dirty = true;
    }
    ed.axisMin = 0;
    ed.undo.push(was); if (ed.undo.length > 80) ed.undo.shift(); ed.redo = [];
    settle(c, mode === "move" ? free : ed.snapOff);
    clipsChanged();
  };
  // On window, not on the bar: the bar can be redrawn mid-drag and would lose the pointer.
  addEventListener("pointermove", onMove);
  addEventListener("pointerup", onUp);
  addEventListener("pointercancel", onUp);
}
/// What moves with a clip being dragged: the items you picked, plus (Move together on) every item sitting inside the clip.
function carriedItems(c) {
  const set = new Set(pickedItems().map((i) => i.id));
  if (ed.carry) for (const i of ed.items) if (i.start >= c.start - 0.001 && i.end <= Clips.clipEnd(c) + 0.001) set.add(i.id);
  return ed.items.filter((i) => set.has(i.id));
}
/// The clip as it was at drag start (for its original length on the timeline).
const orig2 = (c, o) => ({ ...c, in: o.in, out: o.out });


// ---------- left tool tabs (Text, Images, Animations, Transitions) and the Project tab ----------
const TEXT_PRESETS = [
  ["Outline", { font: "Impact", color: "#FFFFFF", outline: true }],
  ["Plain", { font: "Arial", color: "#FFFFFF", outline: false }],
  ["Yellow", { font: "Impact", color: "#FFE14D", outline: true }],
  ["Blue", { font: "Impact", color: "#4D8DFF", outline: true }],
  ["Red", { font: "Impact", color: "#FF5C5C", outline: true }],
  ["Green", { font: "Impact", color: "#5CFF8F", outline: true }],
  ["Gamer", { font: "Bahnschrift", color: "#5CFF8F", outline: true, outlineColor: "#0B3D1E", shadow: true, spacing: 0.06 }],
  ["Subtitle", { font: "Segoe UI", color: "#FFFFFF", outline: false, bg: "#000000B3", size: 0.05 }],
  ["Neon", { font: "Segoe UI Black", color: "#4D8DFF", outline: true, outlineColor: "#FFFFFF", outlineW: 0.06, shadow: true }],
  ["Typewriter", { font: "Courier New", color: "#FFFFFF", outline: false, bg: "#000000", size: 0.05, bold: true }],
  ["Handwritten", { font: "Segoe Script", color: "#FFE14D", outline: true, size: 0.08, italic: true }],
  ["Retro", { font: "Georgia", color: "#FF5C5C", outline: true, outlineColor: "#FFE14D", italic: true, shadow: true }],
  ["Clean", { font: "Segoe UI", color: "#FFFFFF", outline: false, shadow: true, bold: false, size: 0.06 }],
  ["Label", { font: "Arial Black", color: "#000000", outline: false, bg: "#FFE14D", size: 0.05 }],
  ["Warning", { font: "Impact", color: "#FFFFFF", outline: false, bg: "#FF5C5C", size: 0.06, spacing: 0.04 }],
  ["Spaced", { font: "Trebuchet MS", color: "#FFFFFF", outline: true, spacing: 0.25, size: 0.05 }],
  ["Big", { font: "Impact", color: "#FFFFFF", outline: true, size: 0.14, lineGap: 0.9 }],
];
// Stickers: one drawing style (dark outline, glossy gradient fill, white die-cut edge) in groups, drawn on a 100 x 100 sheet.
const STK = { yellow: "#FFD93B", red: "#FF4D4D", blue: "#4D8DFF", green: "#35D07F", orange: "#FF8A3D", ink: "#14161C" };
const stkGrad = (id, a, b) => `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;
/// Shared fills for every sticker: top-light gradients so the shapes read as solid, glossy badges instead of flat blobs.
const STICKER_FILLS = stkGrad("gy", "#FFEB7A", "#FFA91A") + stkGrad("gr", "#FF8A8A", "#DC2323") + stkGrad("gb", "#8DBBFF", "#2358DB") + stkGrad("gg", "#7BF5B0", "#10A653")
  + stkGrad("go", "#FFBE7A", "#F2630C") + stkGrad("gp", "#CFA6FF", "#7436DC") + stkGrad("gw", "#FFFFFF", "#BFC8D8") + stkGrad("gk", "#667086", "#171B26") + stkGrad("gc", "#8AF3FF", "#139FD6");
/// A thick outlined stroke (ink under, colour on top) for arrows, scribbles and brackets.
const stkLine = (d, color, w = 11) => `<path d="${d}" fill="none" stroke="${STK.ink}" stroke-width="${w + 7}" stroke-linecap="round" stroke-linejoin="round"/><path d="${d}" fill="none" stroke="${color}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
const stkFill = (d, g, w = 5) => `<path d="${d}" fill="url(#${g})" stroke="${STK.ink}" stroke-width="${w}" stroke-linejoin="round" stroke-linecap="round"/>`;
const stkDisc = (cx, cy, r, g, w = 5) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#${g})" stroke="${STK.ink}" stroke-width="${w}"/>`;
const stkShine = (d, o = 0.34) => `<path d="${d}" fill="#fff" opacity="${o}"/>`;
const stkText = (t, x, y, size, fill = "#fff") => `<text x="${x}" y="${y}" font-family="Impact, 'Arial Black', sans-serif" font-size="${size}" text-anchor="middle" fill="${fill}" stroke="${STK.ink}" stroke-width="4" stroke-linejoin="round" paint-order="stroke">${t}</text>`;
const stkTag = (text, g, color, size) => `<rect x="4" y="28" width="92" height="44" rx="12" fill="url(#${g})" stroke="${STK.ink}" stroke-width="5"/><rect x="10" y="32" width="80" height="12" rx="6" fill="#fff" opacity=".3"/>${stkText(text, 50, 50 + size * 0.36, size, color)}`;
const stkFace = (g = "gy") => stkDisc(50, 50, 42, g) + stkShine("M22 30C28 14 48 8 62 12 46 16 34 26 30 40z", 0.4);
/// A starburst with `n` points between radii r1 (valleys) and r2 (tips).
const stkBurst = (cx, cy, r1, r2, n) => {
  const pts = Array.from({ length: n * 2 }, (_, i) => { const a = (Math.PI * i) / n - Math.PI / 2, r = i % 2 ? r1 : r2; return `${(cx + r * Math.cos(a)).toFixed(1)} ${(cy + r * Math.sin(a)).toFixed(1)}`; });
  return `M${pts.join("L")}z`;
};
/// Short lines pointing away from the middle: speed / focus lines.
const stkRays = (n, r1, r2) => Array.from({ length: n }, (_, i) => { const a = (Math.PI * 2 * i) / n; return `M${(50 + r1 * Math.cos(a)).toFixed(1)} ${(50 + r1 * Math.sin(a)).toFixed(1)}L${(50 + r2 * Math.cos(a)).toFixed(1)} ${(50 + r2 * Math.sin(a)).toFixed(1)}`; }).join("");
const stkStar4 = (cx, cy, r) => `M${cx} ${cy - r}C${cx + r * 0.12} ${cy - r * 0.3} ${cx + r * 0.3} ${cy - r * 0.12} ${cx + r} ${cy}C${cx + r * 0.3} ${cy + r * 0.12} ${cx + r * 0.12} ${cy + r * 0.3} ${cx} ${cy + r}C${cx - r * 0.12} ${cy + r * 0.3} ${cx - r * 0.3} ${cy + r * 0.12} ${cx - r} ${cy}C${cx - r * 0.3} ${cy - r * 0.12} ${cx - r * 0.12} ${cy - r * 0.3} ${cx} ${cy - r}z`;

const STICKER_GROUPS = [
  ["Point at it", [
    ["Arrow", stkFill("M6 38H52V14L94 50 52 86V62H6z", "gy") + stkShine("M10 41H54V22L76 42H10z")],
    ["Arrow down", stkFill("M38 6H62V52H86L50 94 14 52H38z", "gy") + stkShine("M41 10H59V52H41z")],
    ["Curved arrow", stkLine("M14 80C14 42 44 24 72 30", STK.yellow, 11) + stkFill("M58 8L96 30 64 56z", "gy")],
    ["Ring", `<circle cx="50" cy="50" r="34" fill="none" stroke="${STK.ink}" stroke-width="19"/><circle cx="50" cy="50" r="34" fill="none" stroke="url(#gr)" stroke-width="12"/>`],
    ["Crosshair", stkLine("M50 8V32M50 68V92M8 50H32M68 50H92", STK.red, 8) + `<circle cx="50" cy="50" r="24" fill="none" stroke="${STK.ink}" stroke-width="14"/><circle cx="50" cy="50" r="24" fill="none" stroke="url(#gr)" stroke-width="7"/>` + stkDisc(50, 50, 4, "gw", 2)],
    ["Corners", stkLine("M16 36V16H36M64 16H84V36M84 64V84H64M36 84H16V64", "#FFFFFF", 8)],
    ["Scribble", stkLine("M8 58C22 40 32 74 46 54S68 40 80 56 90 62 94 52", STK.red, 9)],
    ["Cursor", stkFill("M24 6l52 44-26 4 14 30-13 6-14-30-17 18z", "gw")],
    ["Bullseye", stkDisc(50, 50, 40, "gr") + stkDisc(50, 50, 27, "gw", 4) + stkDisc(50, 50, 14, "gr", 4) + stkDisc(50, 50, 4, "gk", 2)],
  ]],
  ["Words", [
    ["LIVE", stkTag("LIVE", "gr", "#fff", 30)], ["NEW", stkTag("NEW", "gb", "#fff", 32)], ["CLUTCH", stkTag("CLUTCH", "gy", "#FFFFFF", 23)],
    ["GG", stkTag("GG", "gg", "#fff", 34)], ["EZ", stkTag("EZ", "gg", "#fff", 34)], ["WOW", stkTag("WOW", "go", "#fff", 30)],
    ["OMG", stkTag("OMG", "gp", "#fff", 30)], ["MVP", stkTag("MVP", "gy", "#fff", 30)], ["ACE", stkTag("ACE", "gr", "#fff", 32)],
    ["1v5", stkTag("1v5", "gb", "#fff", 34)], ["HEADSHOT", stkTag("HEADSHOT", "gr", "#fff", 15)], ["LOL", stkTag("LOL", "gy", "#fff", 32)],
    ["SUBSCRIBE", stkTag("SUBSCRIBE", "gr", "#fff", 15)], ["FOLLOW", stkTag("FOLLOW", "gb", "#fff", 18)],
  ]],
  ["Gaming", [
    ["Trophy", stkLine("M26 20H12C12 38 18 46 28 48M74 20H88C88 38 82 46 72 48", STK.yellow, 7) + stkFill("M24 10H76V40C76 58 64 66 50 66S24 58 24 40z", "gy") + stkShine("M30 14H46V50C36 46 30 40 30 30z") + stkFill("M44 66H56V80H44zM28 80H72V92H28z", "gy")],
    ["Medal", stkFill("M24 4H44L58 38 40 46z", "gb") + stkFill("M76 4H56L42 38 60 46z", "gr") + stkDisc(50, 66, 28, "gy") + stkDisc(50, 66, 19, "go", 3) + stkFill("M50 54l4 9 10 1-8 7 2 10-8-5-8 5 2-10-8-7 10-1z", "gw", 2)],
    ["Shield", stkFill("M50 6L88 18V48C88 70 70 86 50 94 30 86 12 70 12 48V18z", "gb") + stkShine("M50 14L20 24V48C20 66 34 78 50 86z", 0.3)],
    ["Gem", stkFill("M24 14H76L94 38 50 90 6 38z", "gc") + `<path d="M6 38H94M36 14L28 38 50 90M64 14L72 38 50 90" fill="none" stroke="#fff" stroke-opacity=".7" stroke-width="3"/>`],
    ["Coin", stkDisc(50, 50, 40, "gy") + stkDisc(50, 50, 30, "go", 3) + stkText("$", 50, 66, 44, "#FFE27A")],
    ["Controller", stkFill("M22 28H78C92 28 98 52 94 68 90 82 78 78 72 66H28C22 78 10 82 6 68 2 52 8 28 22 28z", "gk") + stkLine("M26 44H40M33 37V51", "#fff", 5) + stkDisc(68, 41, 5, "gr", 2) + stkDisc(77, 49, 5, "gb", 2) + stkDisc(59, 49, 5, "gg", 2) + stkDisc(68, 57, 5, "gy", 2)],
    ["Crown", stkFill("M8 80V26l26 22 16-30 16 30 26-22v54z", "gy") + stkShine("M14 34L34 52 40 62 14 62z") + stkDisc(50, 14, 6, "gr", 3) + stkDisc(8, 24, 5, "gb", 3) + stkDisc(92, 24, 5, "gb", 3)],
    ["Skull", stkFill("M50 6C28 6 12 22 12 44c0 12 6 20 14 24v16h12v-8h4v8h12v-8h4v8h12V68c8-4 14-12 14-24C88 22 72 6 50 6z", "gw") + `<circle cx="34" cy="46" r="10" fill="${STK.ink}"/><circle cx="66" cy="46" r="10" fill="${STK.ink}"/><path d="M50 56l-5 10h10z" fill="${STK.ink}"/>`],
    ["Fire", stkFill("M50 4c6 20 28 30 28 54a28 28 0 0 1-56 0c0-14 8-22 12-32 6 6 8 12 10 16 4-10 2-24 6-38z", "go") + stkFill("M50 46c4 10 14 14 14 26a14 14 0 0 1-28 0c0-8 4-10 6-16 4 4 4 6 6 8 2-6 0-12 2-18z", "gy", 3)],
    ["Bolt", stkFill("M60 2L18 56h26l-8 42 46-60H54z", "gy") + stkShine("M58 10L30 50h14z", 0.5)],
    ["Star", stkFill("M50 6l13 27 30 4-22 21 5 30-26-14-26 14 5-30L7 37l30-4z", "gy") + stkShine("M50 14l8 18-14 4z", 0.5)],
    ["Heart", stkFill("M50 90C20 66 6 50 6 32a22 22 0 0 1 44-6 22 22 0 0 1 44 6c0 18-14 34-44 58z", "gr") + stkShine("M20 26C22 18 30 14 38 16 30 20 26 26 26 34z", 0.5)],
  ]],
  ["Reactions", [
    ["Laugh", stkFace() + stkLine("M24 40Q32 30 42 40M58 40Q68 30 76 40", STK.ink, 4) + `<path d="M24 54H76C76 76 64 88 50 88S24 76 24 54z" fill="#7A1F1F" stroke="${STK.ink}" stroke-width="4" stroke-linejoin="round"/><path d="M28 56H72V64H28z" fill="#fff"/><path d="M36 82C40 72 60 72 64 82 58 88 42 88 36 82z" fill="#FF7A7A"/>` + stkFill("M10 44q-6 10 0 14 6-4 0-14z", "gc", 2) + stkFill("M90 44q6 10 0 14-6-4 0-14z", "gc", 2)],
    ["Cool", stkFace() + stkFill("M12 36H88V50C88 60 80 64 72 64S58 60 58 50H42C42 60 34 64 28 64S12 60 12 50z", "gk", 4) + stkLine("M20 42L30 42M64 42L74 42", "#fff", 3) + stkLine("M30 74Q50 88 70 74", STK.ink, 5)],
    ["Shock", stkFace() + stkDisc(35, 42, 11, "gw", 4) + stkDisc(65, 42, 11, "gw", 4) + `<circle cx="35" cy="44" r="4.5" fill="${STK.ink}"/><circle cx="65" cy="44" r="4.5" fill="${STK.ink}"/><ellipse cx="50" cy="72" rx="10" ry="13" fill="${STK.ink}"/>` + stkLine("M24 24L42 28M76 24L58 28", STK.ink, 4)],
    ["Rage", stkFace("gr") + stkLine("M22 30L42 42M78 30L58 42", STK.ink, 6) + `<circle cx="36" cy="50" r="5" fill="${STK.ink}"/><circle cx="64" cy="50" r="5" fill="${STK.ink}"/>` + stkLine("M32 76Q50 60 68 76", STK.ink, 5)],
    ["Cry", stkFace() + stkLine("M26 44Q34 38 42 44M58 44Q66 38 74 44", STK.ink, 4) + stkFill("M30 52V82a4 4 0 0 0 8 0V52zM62 52V82a4 4 0 0 0 8 0V52z", "gc", 2) + stkLine("M36 74Q50 62 64 74", STK.ink, 5)],
  ]],
  ["Social", [
    ["Like", stkFill("M10 46H28V90H10z", "gb") + stkFill("M32 46L46 8C58 6 64 18 58 32L56 42H86C94 42 96 50 94 58L88 82C86 88 82 90 76 90H32z", "gb") + stkShine("M38 52H80V58H38z", 0.35)],
    ["Bell", stkFill("M50 6C34 6 28 20 28 36V52L14 72H86L72 52V36C72 20 66 6 50 6z", "gy") + stkDisc(50, 82, 8, "go", 3) + stkShine("M34 20C36 14 42 10 50 10 42 16 40 26 40 40L34 50z", 0.45)],
    ["Speech", stkFill("M12 12H88a6 6 0 0 1 6 6v46a6 6 0 0 1-6 6H46L26 92V70H12a6 6 0 0 1-6-6V18a6 6 0 0 1 6-6z", "gw")],
    ["Speech !", stkFill("M12 12H88a6 6 0 0 1 6 6v46a6 6 0 0 1-6 6H46L26 92V70H12a6 6 0 0 1-6-6V18a6 6 0 0 1 6-6z", "gy") + stkText("!", 50, 58, 50, "#fff")],
    ["Speech ?", stkFill("M12 12H88a6 6 0 0 1 6 6v46a6 6 0 0 1-6 6H46L26 92V70H12a6 6 0 0 1-6-6V18a6 6 0 0 1 6-6z", "gb") + stkText("?", 50, 58, 50, "#fff")],
  ]],
  ["Callouts", [
    ["Burst", stkFill(stkBurst(50, 50, 30, 46, 10), "gy") + stkShine("M30 24L46 14 40 34z", 0.45)],
    ["POW", stkFill(stkBurst(50, 50, 32, 48, 9), "gr") + stkText("POW", 50, 60, 28, "#FFE95E")],
    ["BOOM", stkFill(stkBurst(50, 50, 32, 48, 12), "go") + stkText("BOOM", 50, 58, 22, "#fff")],
    ["Focus lines", stkLine(stkRays(14, 26, 46), "#FFFFFF", 5)],
    ["Sparkles", stkFill(stkStar4(42, 56, 36), "gw", 4) + stkFill(stkStar4(76, 22, 16), "gy", 3) + stkFill(stkStar4(80, 76, 12), "gy", 3)],
    ["Question", stkDisc(50, 50, 42, "gb") + stkText("?", 50, 72, 62)],
    ["Exclaim", stkDisc(50, 50, 42, "go") + stkText("!", 50, 72, 62)],
  ]],
  ["Frames", [
    ["REC", `<rect x="4" y="30" width="92" height="40" rx="20" fill="url(#gk)" stroke="${STK.ink}" stroke-width="5"/>` + stkDisc(27, 50, 9, "gr", 3) + stkText("REC", 62, 61, 28)],
    ["Viewfinder", stkLine("M12 34V12H34M66 12H88V34M88 66V88H66M34 88H12V66", "#FFFFFF", 7) + stkLine("M42 50H58M50 42V58", "#FFFFFF", 4)],
    ["Play", stkDisc(50, 50, 42, "gb") + stkFill("M40 28l32 22-32 22z", "gw", 3)],
  ]],
];

const STICKER_EDGE = '<defs><filter id="stk-edge" x="-15%" y="-15%" width="130%" height="130%"><feMorphology in="SourceAlpha" operator="dilate" radius="2.5" result="g"/><feFlood flood-color="#fff"/><feComposite in2="g" operator="in" result="edge"/><feMerge><feMergeNode in="edge"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>';
const STICKER_DEFS = STICKER_EDGE.replace("<defs>", "<defs>" + STICKER_FILLS);
const stickerSvg = (body, size) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 108 108" width="${size}" height="${size}">${STICKER_DEFS}<g filter="url(#stk-edge)">${body}</g></svg>`;

function addSticker(name, body) {
  const img = new Image();
  img.onload = () => { if (ed) addImage({ img, name, src: img.src }, 0, ed.t); };
  img.src = "data:image/svg+xml;utf8," + encodeURIComponent(stickerSvg(body, 400));
}

const stickerCache = new Map();
/// The picture of a sticker, drawn once and kept, so hovering over it again is instant.
function stickerImage(name, body) {
  let img = stickerCache.get(name);
  if (!img) {
    img = new Image();
    img.onload = () => { if (ed?.dirty === false) ed.dirty = true; };
    img.src = "data:image/svg+xml;utf8," + encodeURIComponent(stickerSvg(body, 400));
    stickerCache.set(name, img);
  }
  return img;
}

/// An image-shaped try-on item (a sticker or one of your images) at the picture's centre.
function ghostImage(img, name) {
  return { id: -1, kind: "image", lane: 0, start: ed.t, end: ed.t + 3, img, name, aspect: (img.naturalWidth || 1) / Math.max(1, img.naturalHeight || 1), w: 0.3, x: 0.5, y: 0.5 };
}

function pickCut(id) { ed.clipTab = "tr"; selectClip(id); }

/// The Animations tab: start / end animations, and for a clip its keyframes too.
function renderAnimBox(it = selectedItem()) {
  const d = ed.dom;
  const aClip = !it ? selectedClip() : null;
  d.animBox.replaceChildren(it && it.kind !== "audio" ? el("div", {}, el("p", { class: "ed-note", text: `Animating: ${it.kind === "text" ? it.text : it.name}` }), animatePanel(it))
    : aClip ? el("div", {}, el("p", { class: "ed-note", text: `Animating clip: ${aClip.name || "Clip"}` }), animatePanel(aClip), section("Keyframes", keyframePanel(aClip)))
    : el("p", { class: "ed-note", text: "Click a video clip on the main track, or a text, image or overlay on its track, then pick how it comes in, goes out and moves while it shows." }));
}
// ---------- "Find a tool": one list of the features that are easy to miss, each jumping to where it lives ----------
/// The clip to open: the one under the playhead (or selected), else the first recording clip.
function toolClip() { return curClip() || Clips.byStart(ed.clips).find((c) => c.media?.isRec) || null; }
function openClipTab(tab) {
  const c = toolClip();
  if (!c) return toast("Put a clip of your recording on the timeline first");
  ed.clipTab = tab;
  selectClip(c.id);
  ed.dom.showTab("right", "sel");
}
function openSoundCleanup() {
  const d = ed.dom;
  ed.fxOpen = true;
  renderExport();
  d.exportPop.hidden = false;
  d.exportPop.querySelector(".ed-fx")?.scrollIntoView({ block: "center" });
}
function open3dItem() {
  const it = selectedItem();
  if (!it || it.kind === "cover" || it.kind === "audio") return toast("Click a text, image or sticker on the timeline first, then open this again");
  ed.rsubFor = it; ed.rsub = "kf";
  ed.dom.showTab("right", "sel");
  renderProps();
}

// ---------- 3D camera: one camera for the whole finished picture ----------
const CAM_ROWS = [
  ["x", "Slide left-right", -100, 100, 1, (v) => `${Math.round(v)}%`, (v) => v / 100, (v) => v * 100],
  ["y", "Slide up-down", -100, 100, 1, (v) => `${Math.round(v)}%`, (v) => v / 100, (v) => v * 100],
  ["zoom", "Zoom", 20, 400, 1, (v) => `${Math.round(v)}%`, (v) => v / 100, (v) => v * 100],
  ["roll", "Turn (like a wheel)", -180, 180, 1, (v) => `${Math.round(v)}°`, (v) => v, (v) => v],
  ["pitch", "Tilt up-down", -75, 75, 1, (v) => `${Math.round(v)}°`, (v) => v, (v) => v],
  ["yaw", "Tilt left-right", -75, 75, 1, (v) => `${Math.round(v)}°`, (v) => v, (v) => v],
  ["fov", "Perspective (left = strong)", 4, 60, 1, (v) => (v < 15 ? "strong" : v < 30 ? "medium" : "gentle"), (v) => v / 10, (v) => v * 10],
];
const camSig = () => [ed.cam.on, ed.camView, Math.round(ed.t * 20), ed.cam.kf.map((k) => `${k.t}${k.e}${Clips.CAM_FIELDS.map((f) => (k[f] ?? 0).toFixed(2))}`).join()].join("|");
/// Height / width of the picture the camera moves (the stage already has the crop's shape).
const camAspect = () => (ed.dom.canvas.offsetWidth ? ed.dom.canvas.offsetHeight / ed.dom.canvas.offsetWidth : 9 / 16);
/// Where the camera key goes: the playhead on the timeline.
const camNow = () => +clamp(ed.t, 0, ed.total).toFixed(2);
/// The preview: the camera moves the whole picture (video, text, stickers) the way the export will. Nothing at all happens while it is off.
function syncCamera(t) {
  const d = ed.dom, live = ed.cam.on && ed.camView && ed.cam.kf.length > 0;
  if (live && !ed.camSize) ed.camSize = [d.canvas.offsetWidth, d.canvas.offsetHeight];   // measured once per layout, not every frame
  const css = live ? Clips.camCss(Clips.camAt(ed.cam.kf, t), ed.camSize[0], ed.camSize[1]) : "";
  if (css === ed.camCss) return;
  ed.camCss = css;
  d.world.style.transform = css;
  d.world.style.willChange = css ? "transform" : "";   // a layer of its own: the picture is moved by the graphics card, not repainted
  d.stage.classList.toggle("cam-live", !!css);   // while the picture moves, clicks on the picture itself are paused (pick things on the timeline)
}
function openCamera() {
  ed.dom.showTab("left", "cam");
  return spot("#ed-cam");
}
function camPreset(name) {
  const total = Math.max(1, ed.total), at = (t, o) => ({ t: +t.toFixed(2), e: "smooth", ...Clips.CAM_REST, ...o });
  const kf = { push: [at(0, {}), at(total, { zoom: 1.3 })], pull: [at(0, { zoom: 1.3 }), at(total, {})], sway: [at(0, { yaw: -14 }), at(total / 2, { yaw: 14 }), at(total, { yaw: -14 })],
    drift: [at(0, { x: -0.04, zoom: 1.12 }), at(total, { x: 0.04, zoom: 1.12 })] }[name];
  snap();
  ed.cam = { on: true, kf };
  renderCamBox(); ed.dirty = true;
}
function renderCamBox() {
  const box = ed.dom.camBox; if (!box) return;
  ed.camSig = camSig();
  const cam = ed.cam, t = camNow(), cur = Clips.camAt(cam.kf, t), keys = Clips.kfSorted(cam.kf);
  const slider = ([f, label, min, max, step, show, toVal, toUi]) => {
    const out = el("span", { class: "ed-vol", text: show(toUi(cur[f])) });
    const range = el("input", { type: "range", min: String(min), max: String(max), step: String(step), value: String(Math.round(toUi(cur[f]))), "aria-label": label, disabled: !cam.on });
    let snapped = false;
    range.addEventListener("pointerdown", () => { snapped = true; snap(); });
    range.addEventListener("keydown", () => { if (!snapped) { snapped = true; snap(); } });   // arrow keys can be undone too
    range.addEventListener("input", () => { const v = Number(range.value); out.textContent = show(v); cam.kf = Clips.camSet(cam.kf, camNow(), { [f]: toVal(v) }); ed.camSig = camSig(); ed.dirty = true; });
    range.addEventListener("change", () => { snapped = false; renderCamBox(); });
    return el("div", { class: "ed-slider ed-row" }, el("span", { text: label }), range, out);
  };
  const group = (name, fields) => [el("b", { class: "ed-sub", text: name }), ...CAM_ROWS.filter((r) => fields.includes(r[0])).map(slider)];
  const total = Math.max(0.1, ed.total);
  const strip = el("div", { class: "ed-camtrack", role: "group", "aria-label": "Camera keys along the video", title: "Each diamond is a camera key. Click one to jump to it." },
    ...keys.map((k) => el("button", { class: "ed-camkey", style: `left:${(k.t / total) * 100}%`, "aria-label": `Camera key at ${fmt(k.t)}`, onclick: () => seek(Math.min(ed.total, k.t)) })),
    el("i", { class: "ed-camhead", style: `left:${(clamp(t, 0, total) / total) * 100}%` }));
  box.replaceChildren(
    el("div", { class: "ed-autohead" }, el("b", { text: "3D camera" }),
      el("button", { class: "btn ed-aimbtn", "aria-pressed": String(cam.on), title: "Off: the video is saved exactly as it is, with no camera in the preview or the export",
        onclick: () => { snap(); cam.on = !cam.on; renderCamBox(); ed.dirty = true; } }, edIcon(cam.on ? "eye" : "eyeoff"), el("span", { text: cam.on ? "On" : "Off" }))),
    ...(cam.on ? [
      el("b", { class: "ed-sub", text: "1  Pick a move" }),
      el("div", { class: "chips ed-chips", role: "group", "aria-label": "Camera starting points" }, [["push", "Slow push-in"], ["pull", "Pull back"], ["drift", "Drift"], ["sway", "Sway"]].map(([k, text]) =>
        el("button", { class: "chip", text, title: "Start from this move, then change it below", onclick: () => camPreset(k) }))),
      el("b", { class: "ed-sub", text: "2  Or make your own" }),
      strip,
      el("small", { class: "ed-hint", text: `Move the playhead, then change a slider: that adds a key. The camera glides between keys. Now at ${fmt(t)}.` }),
      ...group("Move", ["x", "y", "zoom"]),
      ...group("Tilt and turn", ["roll", "pitch", "yaw", "fov"]),
      el("div", { class: "ed-row" },
        el("button", { class: "btn", text: "Key here", title: "Keep the values above as a key at the playhead", onclick: () => { snap(); cam.kf = Clips.camSet(cam.kf, t, { ...cur }); renderCamBox(); ed.dirty = true; } }),
        el("button", { class: "btn", text: "Reset", disabled: !keys.length, title: "Remove every key: back to the plain picture", onclick: () => { snap(); cam.kf = []; renderCamBox(); ed.dirty = true; } }),
        el("button", { class: "btn", "aria-pressed": String(ed.camView), text: `Preview ${ed.camView ? "on" : "off"}`,
          title: "Off: the preview shows the plain picture so you can drag things on it. The saved video still has the camera.", onclick: () => { ed.camView = !ed.camView; renderCamBox(); } })),
      ...(keys.length ? [el("details", { class: "ed-fx" }, el("summary", { text: `Keys (${keys.length})` }),
        ...keys.map((k, i) => el("div", { class: "ed-kfrow" },
          el("button", { class: "ed-kftime", text: fmt(k.t), title: "Jump to this key", onclick: () => seek(Math.min(ed.total, k.t)) }),
          el("div", { class: "chips ed-chips", role: "group", "aria-label": `Easing into camera key ${i + 1}` }, KF_EASES.map(([v, text]) => el("button", {
            class: "chip", "aria-pressed": String((k.e || "smooth") === v), text, disabled: i === 0, title: i === 0 ? "The first key has nothing before it" : "How the move into this key eases",
            onclick: () => { snap(); cam.kf = keys.map((x, j) => (j === i ? { ...x, e: v } : x)); renderCamBox(); ed.dirty = true; } }))),
          el("button", { class: "btn", text: "×", "aria-label": `Delete camera key at ${fmt(k.t)}`, onclick: () => { snap(); cam.kf = Clips.kfDel(keys, i); renderCamBox(); ed.dirty = true; } }))))] : []),
    ] : [el("p", { class: "ed-note", text: "Slide, zoom or tilt the whole picture, text and stickers too, and keep it moving. Off until you turn it on." })]));
}
/// Scrolls a control into view and pulses it, like a finder pointing at it. `sel` is looked up inside the editor, a moment later so a tab that was just opened has drawn.
function spot(sel) {
  const go = () => {
    const n = document.querySelector(`.ed-box ${sel}`);
    if (!n) return;
    n.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    n.classList.remove("ed-spot"); void n.offsetWidth; n.classList.add("ed-spot");
    setTimeout(() => n.classList.remove("ed-spot"), 2600);
  };
  requestAnimationFrame(() => requestAnimationFrame(go));
}
const tabTo = (side, id, sel) => () => { ed.dom.showTab(side, id); if (sel) spot(sel); };
const FINDER = [
  ["Bleep bad words", "Beeps swearing found in your captions", "censor swear foul profanity mute bleep", () => { ed.dom.showTab("left", "bleep"); spot("#ed-bleep"); }],
  ["3D camera", "Slide, zoom and tilt the whole picture", "camera zoom tilt pan push perspective 3d z-axis depth", openCamera],
  ["Noise suppression (mic)", "The NR button on the Microphone strip", "noise nr hiss fan microphone mic clean", () => { ed.dom.showTab("right", "audio"); spot(".mx-btn.nr"); }],
  ["Clean up the whole mix", "Noise, loudness, music ducking", "loudness normalize duck noise mix volume sound", openSoundCleanup],
  ["Audio fade in / out", "In the clip's Audio tab", "fade audio in out volume", () => { openClipTab("audio"); spot(".ed-rpanel"); }],
  ["Mirror and rotate", "In the clip's Video tab", "flip mirror rotate turn orientation", () => { openClipTab("video"); spot(".ed-rpanel"); }],
  ["3D depth and tilt (one item)", "Select a text, image or sticker first", "depth tilt keyframe item 3d z", () => { open3dItem(); spot(".ed-rpanel"); }],
  ["Markers", "Flags on the timeline (Shift+M)", "marker flag bookmark loud", () => { toggleMarker(); spot(".ed-ruler"); }],
  ["Crop the picture", "Change the shape of the video", "crop shape vertical square aspect tiktok shorts", tabTo("left", "crop", ".ed-lpanel")],
  ["Captions", "Make and edit captions", "captions subtitles speech words", tabTo("left", "captions", ".cap-opt")],
  ["Hide things", "Make items appear or disappear", "hide show visibility automate", tabTo("left", "automate", ".ed-lpanel")],
  ["Transitions", "Between two touching clips", "transition cut fade dissolve wipe", tabTo("left", "trans", ".ed-lpanel")],
  ["Remove the background", "Cut a person out", "background remove cutout matte bg", tabTo("left", "bgless", ".ed-lpanel")],
  ["Speed and zoom", "In Trim & split", "speed slow motion fast zoom split trim", tabTo("left", "clip", ".ed-lpanel")],
];
function renderFinder() {
  const pop = ed.dom.toolsPop;
  const list = el("div", { class: "ed-findlist", role: "listbox", "aria-label": "Tools" });
  const search = el("input", { type: "search", class: "ed-findsearch", placeholder: "What do you want to do? (try: bleep, zoom, noise)", "aria-label": "Search tools", spellcheck: "false" });
  let shown = FINDER;
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    shown = q ? FINDER.filter(([n, about, words]) => `${n} ${about} ${words}`.toLowerCase().includes(q)) : FINDER;
    list.replaceChildren(...(shown.length ? shown.map(([name, about, , fn]) => el("button", { class: "ed-findrow", role: "option", onclick: () => { pop.hidden = true; fn(); } },
      el("b", { text: name }), el("small", { text: about }))) : [el("p", { class: "ed-note", text: "Nothing like that. Try another word." })]));
  };
  search.addEventListener("input", draw);
  search.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter" && shown.length) { pop.hidden = true; shown[0][3](); } });
  pop.replaceChildren(search, list);
  draw();
  requestAnimationFrame(() => search.focus());
}

function renderTools() {
  const d = ed.dom;
  if (!d.txtBox) return;
  const it = selectedItem();
  const saved = myStyles();
  const styleGrid = (list, mine) => el("div", { class: "ed-grid" }, list.map(([label, st]) => tryOn(el("button", {
      class: "ed-pre", style: styleCss(st), text: mine ? label : "Aa Text",
      title: `Add ${label} text at the playhead. Hover to see it on this frame.`, "aria-label": `Add ${label} text`,
    }), () => ({ id: -1, kind: "text", lane: 0, start: ed.t, end: ed.t + 3, text: "Your text", font: "Impact", size: 0.075, color: "#FFFFFF", outline: true, x: 0.5, y: 0.85, ...st, name: label }),
    () => { addText(0); const t = selectedItem(); if (t) Object.assign(t, st); ed.dirty = true; renderProps(); })));
  d.txtBox.replaceChildren(
    ...(saved.length ? [el("b", { text: "My styles" }), styleGrid(saved.map((s) => [s.name, s.st]), true), el("b", { text: "Ready-made" })] : []),
    styleGrid(TEXT_PRESETS, false),
    el("p", { class: "ed-note", text: "Hover a style to see it on the picture. Click to put it on the video at the playhead. Change the words, size and rotation in Selected." }),
    previewToggle());
  const pick = el("input", { type: "file", accept: "image/*", multiple: true, hidden: true });
  pick.addEventListener("change", () => { importFiles(pick.files); pick.value = ""; });
  d.imgBox.replaceChildren(
    el("div", { class: "ed-row" }, el("button", { class: "btn primary", text: "Add image or GIF", onclick: () => pick.click() }), pick),
    el("b", { text: "Your images" }),
    (d.imgList = el("div", { class: "ed-media ed-imglist" })),
    el("b", { text: "Stickers" }),
    ...STICKER_GROUPS.flatMap(([group, list]) => [
      el("p", { class: "ed-note", text: group }),
      el("div", { class: "ed-grid ed-stks" }, list.map(([name, body]) => tryOn(el("button", {
        class: "ed-pre", title: `Add ${name}. Hover to see it on this frame.`, "aria-label": `Add ${name} sticker`,
      }, (() => { const w = el("span", { class: "ed-stk" }); w.innerHTML = stickerSvg(body, 48); return w; })(), el("small", { text: name })),
      () => ghostImage(stickerImage(name, body), name), () => addSticker(name, body)))),
    ]));
  renderImgList();
  renderAnimBox(it);
  const by = Clips.byStart(ed.clips);
  const cuts = by.filter((c) => touching(c));
  const sc = selectedClip();
  d.trBox.replaceChildren(
    el("b", { text: "Cuts in this project" }),
    cuts.length ? el("div", { class: "ed-seclist" }, cuts.map((c) => el("div", { class: "ed-secrow" + (c === sc ? " on" : ""), onclick: () => pickCut(c.id) },
      el("b", { text: `${touching(c).name || "Clip"} → ${c.name || "Clip"}` }), el("span", { text: trOf(c).type === "none" ? "cut" : TR.find(([v]) => v === trOf(c).type)[1] }))))
      : el("p", { class: "ed-note", text: "Split the clip first. Every cut between two touching clips can have a transition." }),
    ...(sc && touching(sc) ? [clipPanelTrans(sc)] : []));
  d.projBox.replaceChildren(
    el("div", { class: "ed-row" },
      el("button", { class: "btn", "aria-pressed": String(!ed.snapOff), text: ed.snapOff ? "Magnet: off" : "Magnet: on", title: "On: no gaps. Off: free placement.",
        onclick: () => setMagnet(!ed.snapOff) })),
    el("div", { class: "ed-row" }, el("button", { class: "btn", text: ed.projectPath ? "Update project" : "Save project", onclick: () => saveProject() })),
    el("div", { class: "ed-row" }, el("button", { class: "btn", text: "Version history",
      title: "Every save is a version you can go back to, or branch into a new project, like commits on GitHub", onclick: () => historyDialog() })),
    el("div", { class: "ed-row" },
      (() => {
        const input = el("input", { type: "text", class: "rename-input", value: ed.projectName || `${ed.clip.name} project`, "aria-label": "Project name", maxlength: "80", spellcheck: "false" });
        const go = () => renameProject(input.value);
        input.addEventListener("keydown", (k) => { k.stopPropagation(); if (k.key === "Enter") go(); });
        return el("span", { class: "ed-inline" }, input, el("button", { class: "btn", text: "Rename", title: "Changes the project's name and file name", onclick: go }));
      })()),
    ...(ed.projectPath ? [el("div", { class: "ed-row" },
      el("button", { class: "btn", text: "Show project file", title: "Opens Explorer with this project's .archyproj file selected",
        onclick: () => invoke("reveal_project", { path: ed.projectPath }).catch((x) => toast(String(x))) }))] : []),
    ...(ed.clip?.path ? [el("div", { class: "ed-row" },
      el("button", { class: "btn", text: "Show source clip", title: "Opens Explorer with the clip you are editing selected",
        onclick: () => invoke("reveal_clip", { path: ed.clip.path }).catch((x) => toast(String(x))) }))] : []),
    el("div", { class: "ed-row" }, el("button", { class: "btn", "aria-pressed": String(autoSaveOn()), text: autoSaveOn() ? "Auto-save: on" : "Auto-save: off",
      title: "On: the edit saves itself every 5 minutes and whenever you leave the editor or close Archy. Off: only the Save button saves.",
      onclick: () => { setAutoSave(!autoSaveOn()); renderProps(); } })),
    el("p", { class: "ed-note", text: ed.projectPath ? `Project: ${ed.projectName}. Saving updates this same project, it never makes a copy.` : "Not saved yet. Saving creates the project once; after that it updates the same one." }),
    el("p", { class: "ed-note", text: `Length ${fmt(ed.total)} · ${ed.clips.length} clip${ed.clips.length === 1 ? "" : "s"} · ${ed.items.length} item${ed.items.length === 1 ? "" : "s"}.` }),
    el("p", { class: "ed-note", text: "Keys: Space play · S split · M magnet (hold Alt while dragging to flip it) · Del delete · arrows nudge a picked item · Ctrl+D copy · C zoom crosshair · Ctrl+Z undo · ? all shortcuts." }));
}

// ---------- preview tiles (name + a small live picture of what it does) ----------
/// Moves that change where the picture is rest on their settled frame, so a play never jumps out and back.
const POSITIONAL = /^(slide|drop|rise|whip|roll|skew|swing|fall|dolly|stomp|twist|swirl|pendulum|shake|wobble|rubber|slam|punch|land|spring|diag|cornerSpin|drift|lightspeed|cannon|scatter|hinge|vortex|peek|gravity|zigzag|trampoline|slinky|fan|vhs|dizzy|rotateIn)/;
const TILE_STILL = 0.34;       // the frame a tile rests on: far enough in to show the look
const TILE_MS = 1300;          // one play, from the corner button or a pick
const reducedMotion = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/// A square button: a small picture and the name under it. `make(box)` builds the picture and returns what `paint(p)` needs,
/// `paint(layers, p)` draws it at progress p (0..1). Resting on a still frame (`rest`, p) it does not move on hover:
/// the little play button in the corner, or picking the tile, plays it once.
let tilePlayNext = "";
function previewTile({ key, label, selected, onpick, make, paint, rest = TILE_STILL }) {
  const box = el("span", { class: "ed-tile-box" });
  const layers = make(box);
  paint(layers, rest);
  let raf = 0;
  const play = () => {
    if (reducedMotion()) { paint(layers, rest); return; }
    cancelAnimationFrame(raf);
    const t0 = performance.now();
    const step = (now) => {
      const p = (now - t0) / TILE_MS;
      if (p >= 1) { raf = 0; paint(layers, rest); return; }
      paint(layers, p);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  };
  const b = el("button", { class: "ed-tile" + (selected ? " on" : ""), "aria-pressed": String(!!selected), title: label, onclick: () => {
    onpick();
    if (b.isConnected) play(); else tilePlayNext = key;   // the panel redraws on a pick: the new tile plays itself
  } }, box, el("small", { text: label }));
  const eye = el("button", { class: "ed-tplay", title: `Preview ${label}`, "aria-label": `Preview ${label}`, onclick: (e) => { e.stopPropagation(); play(); } });
  eye.innerHTML = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 1.2 8.6 5 2 8.8z" fill="currentColor"/></svg>';
  const wrap = el("div", { class: "ed-tilew" }, b, eye);
  if (tilePlayNext && tilePlayNext === key) { tilePlayNext = ""; requestAnimationFrame(play); }
  return wrap;
}

/// A grid of tiles for a transition kind.
function transitionTiles(current, pick) {
  const grid = el("div", { class: "ed-tiles", role: "group", "aria-label": "Transition" });
  for (const [type, label] of TR) {
    grid.append(previewTile({
      key: `tr:${type}`, label, selected: type === current, onpick: () => pick(type),
      make: (box) => {
        const a = el("i", { class: "a", text: "A" }), b = el("i", { class: "b", text: "B" });
        box.append(a, b);
        return { a, b, type };
      },
      paint: (L, p) => {
        const e = (EASE.smooth)(p), first = e < 0.5, look = L.type === "none" ? { tf: "", op: "", cp: "", fl: "" } : trLook(L.type, e, p * 9);
        const on = first ? L.a : L.b, off = first ? L.b : L.a;
        off.style.display = "none";
        on.style.display = "";
        on.style.transform = look.tf.trim();
        on.style.opacity = look.op;
        on.style.clipPath = look.cp;
        on.style.filter = look.fl.replace(/(\d+(\.\d+)?)px/g, (_, n) => `${(+n * 0.3).toFixed(1)}px`);
      },
    }));
  }
  return grid;
}

/// A grid of tiles for a start (`side` "in") or end ("out") animation kind.
function animationTiles(kinds, current, side, pick) {
  const grid = el("div", { class: "ed-tiles", role: "group", "aria-label": side === "in" ? "Start animation" : "End animation" });
  for (const [kind, label] of kinds) {
    grid.append(previewTile({
      key: `an:${side}:${kind}`, rest: POSITIONAL.test(kind) ? (side === "in" ? 1 : 0) : TILE_STILL, label, selected: kind === current, onpick: () => pick(kind),
      make: (box) => { const chip = el("i", { class: "chip", text: "Aa" }); box.append(chip); return { chip, kind }; },
      paint: (L, p) => {
        const W = 54;
        const o = { ...AN_DEFAULT, in: side === "in" ? L.kind : "none", out: side === "out" ? L.kind : "none", inDur: 1, outDur: 1, ease: "smooth", dist: 30 };
        const s = animState(o, p, 1, W);
        const st = L.chip.style;
        st.transform = `translate(${s.tx}px, ${s.ty}px) rotate(${s.rt}rad)${s.sk ? ` skewX(${s.sk}rad)` : ""} scale(${s.sc * s.sx}, ${s.sc * s.sy})`;
        st.opacity = String(Math.max(0, Math.min(1, s.op)));
        st.filter = `${s.bl > 0.2 ? `blur(${(s.bl * 0.3).toFixed(1)}px)` : ""} ${s.br !== 1 ? `brightness(${s.br})` : ""}`.trim();
        st.clipPath = s.type < 1 ? `inset(0 ${((1 - s.type) * 100).toFixed(0)}% 0 0)` : "";
      },
    }));
  }
  return grid;
}

function clipPanelTrans(s) {
  const tr = trOf(s);
  const put = (patch) => { snap(); s.tr = { ...trOf(s), ...patch }; ed.dirty = true; renderSections(); renderProps(); };
  const on = tr.type !== "none";
  return el("div", {},
    numSlider("Length", tr.dur, 0.2, 3, 0.1, (v) => `${(+v).toFixed(1)} s`, (v) => { s.tr = { ...trOf(s), dur: v }; }),
    el("p", { class: "ed-note", text: on ? "How long the cut takes, half before it and half after. Press a tile’s ▶ (or pick it) to see it move." : "Pick a transition. Press a tile’s ▶ (or pick it) to see it move." }),
    transitionTiles(tr.type, (v) => put({ type: v })),
    on ? chipGroup("Easing", AN_EASE, tr.ease, (v) => put({ ease: v })) : null,
    on ? el("div", { class: "ed-row" },
      el("button", { class: "btn", text: "Replay", onclick: () => { seek(Math.max(0, s.start - 1)); setPlaying(true); } }),
      el("button", { class: "btn", text: "Use on every cut", onclick: () => { snap(); ed.clips.forEach((x) => { if (touching(x)) x.tr = { ...trOf(s) }; }); renderSections(); toast("Transition set on every cut"); } })) : null,
    el("p", { class: "ed-note", text: "Saved in the video too, including wipes, circle, diamond, blinds and blur." }));
}

// ---------- audio panel ----------
function trackLabel(i) {
  const name = ed.info.tracks[i];
  if (i === ed.ev) return ["Main volume", TRACK_INFO.Everything];
  if (TRACK_INFO[name]) return [name, TRACK_INFO[name]];
  return [name, "The game, Discord or your mic (from an older clip). Press Listen to hear which."];
}

const STRIP_ICONS = {
  Game: "M6 11h4M8 9v4M15 12h.01M18 10h.01M7 6h10a4 4 0 0 1 4 4v4a3 3 0 0 1-5 2l-1-1H9l-1 1a3 3 0 0 1-5-2v-4a4 4 0 0 1 4-4z",
  Discord: "M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 4z",
  Microphone: "M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5 11a7 7 0 0 0 14 0M12 18v3",
  Master: "M4 6v12M12 4v16M20 8v8",
};
function stripIcon(name) {
  const d = STRIP_ICONS[name];
  const box = el("span", { class: "mx-icon", "aria-hidden": "true" });
  if (d) {
    box.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
    // The Discord track shows the icon of the app actually recorded (Discord, Canary, Vesktop...).
    if (name === "Discord") invoke("app_icon", { name }).then((u) => {
      if (u) { box.replaceChildren(el("img", { src: u, alt: "" })); box.classList.add("img"); }
    }).catch(() => {});
  } else {
    // An app's own icon if Archy saved one; else a generic app glyph.
    box.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18"/></svg>`;
    invoke("app_icon", { name }).then((u) => {
      if (u) { box.replaceChildren(el("img", { src: u, alt: "" })); box.classList.add("img"); }
    }).catch(() => {});
  }
  return box;
}

function renderAudio() {
  const { tracks } = ed.info;
  const dom = ed.dom;
  dom.meters = {};
  if (!tracks.length) { dom.audio.replaceChildren(el("p", { class: "ed-note", text: "This clip has no sound." })); return; }
  const mc = curClip();
  const strip = ({ key, name, value, muted, solo, set, setMute, setSolo, about, clean }) => {
    const out = el("span", { class: "mx-val", text: `${value}%` });
    const fader = el("input", { type: "range", class: "mx-fader", min: "0", max: "200", step: "5", value: String(value), "aria-label": `${name} volume` });
    fader.addEventListener("input", () => { if (key !== "master") touchSource(ownSrc(mc)); set(Number(fader.value)); out.textContent = `${fader.value}%`; applyVolumes(); });
    fader.addEventListener("dblclick", () => { fader.value = "100"; fader.dispatchEvent(new Event("input")); });
    const bar = el("i");
    const meter = el("div", { class: "mx-meter" }, bar);
    dom.meters[key] = bar;
    const m = el("button", { class: "mx-btn mute", text: "M", title: "Mute", "aria-pressed": String(muted), onclick: () => { if (key !== "master") touchSource(ownSrc(mc)); setMute(); applyVolumes(); renderAudio(); } });
    const buttons = [m];
    if (clean) buttons.push(clean);
    if (setSolo) buttons.push(el("button", { class: "mx-btn solo", text: "S", title: "Listen to only this", "aria-pressed": String(solo), onclick: () => { setSolo(); applyVolumes(); if (ed.solo >= 0 && dom.video.paused) togglePlay(); renderAudio(); } }));
    return el("div", { class: "mx-strip" + (muted ? " off" : ""), title: about || "" },
      stripIcon(name), el("b", { class: "mx-name", text: name }),
      el("div", { class: "mx-fade" }, fader, meter), out, el("div", { class: "mx-btns" }, ...buttons));
  };
  // With a clip under the playhead the Master fader is that clip's own volume and mute (the same as its Audio tab), so
  // split clips are turned up, down or off one by one. With none there, it is the whole edit's master.
  const strips = [strip(mc ? {
    key: "master", name: "Master", value: mc.vol ?? 100, muted: !!mc.mute, solo: false, about: "Turns this clip's sound up or down (other clips keep theirs)",
    set: (v) => { mc.vol = v; ed.dirty = true; }, setMute: () => { snap(); mc.mute = !mc.mute; },
  } : {
    key: "master", name: "Master", value: ed.main, muted: ed.mmute, solo: false, about: "Turns all the sources below up or down together",
    set: (v) => (ed.main = v), setMute: () => (ed.mmute = !ed.mmute),
  })];
  const sv = srcOf(mc);
  tracks.forEach((_, i) => {
    if (i === ed.ev) return;
    const [name, about] = trackLabel(i);
    strips.push(strip({
      key: i, name, value: sv.sep[i], muted: sv.mute[i], solo: ed.solo === i, about,
      set: (v) => { ownSrc(mc).sep[i] = v; const h = dom.audio.querySelector(".mx-hint"); if (h) h.textContent = hintText(); },
      setMute: () => { const o = ownSrc(mc); o.mute[i] = !o.mute[i]; ed.dirty = true; },
      setSolo: () => (ed.solo = ed.solo === i ? -1 : i),
      clean: name === "Microphone" ? micCleanBtn(mc, i) : null,
    }));
  });
  const hint = ed.ev >= 0 && strips.length > 1
    ? el("p", { class: "ed-note mx-hint", text: hintText() })
    : strips.length === 1
      ? el("p", { class: "ed-note mx-hint", text: `This clip has one mixed sound track ("${tracks[0]}"), so there are no separate Game / Discord / Mic strips to show. Clips recorded by Archy with Separate tracks on get one strip per source.` })
      : null;
  const offOut = el("span", { class: "mx-val", text: `${previewOffset()} ms` });
  const off = el("input", { type: "range", class: "mx-fader", min: "-800", max: "800", step: "5", value: String(previewOffset()), "aria-label": "Preview sound sync" });
  off.addEventListener("input", () => {
    try { localStorage.setItem(OFFSET_KEY, off.value); } catch {}
    offOut.textContent = `${off.value} ms`;
    if (!dom.video.paused) startAudio(dom.video.currentTime);
  });
  off.addEventListener("dblclick", () => { off.value = "0"; off.dispatchEvent(new Event("input")); });
  const sync = el("div", { class: "mx-strip", title: "Only changes what you hear in this preview on this computer; the clip and exports are untouched." },
    el("b", { class: "mx-name", text: "Sync" }), el("div", { class: "mx-fade" }, off), offOut);
  const syncNote = el("p", { class: "ed-note", text: "Sound late in this preview? Slide right to play it earlier, left for later. Double-click resets. Your clip and exports aren't changed." });
  const pick = (on) => { ownSrc(mc).mixSources = on; applyVolumes(); renderAudio(); ed.dirty = true; };
  const noEverything = ed.ev < 0 && strips.length > 1 && window.repairAudioOffer
    ? el("div", { class: "ed-row" },
        el("p", { class: "ed-note", text: "This clip has no Everything track, so there is no Everything / Separate sources switch: the strips below are the only sound it holds." }),
        el("button", { class: "btn", text: "Build Everything track", title: "Make a copy of this clip with one track that holds all the sound", onclick: () => window.repairAudioOffer({ path: ed.clip.path, name: ed.clip.name }) }))
    : null;
  const modeRow = ed.ev >= 0 && strips.length > 1 ? el("div", { class: "ed-row mx-mode", role: "group", "aria-label": "Sound source" },
    el("button", { class: "btn", "aria-pressed": String(!sv.mixSources), text: "Everything track", title: "Play the one track that holds all the sound, as recorded", onclick: () => pick(false) }),
    el("button", { class: "btn", "aria-pressed": String(sv.mixSources), text: "Separate sources", title: "Mix Game, Discord and the others with the faders below", onclick: () => pick(true) })) : null;
  dom.audio.replaceChildren(...(modeRow ? [modeRow] : []), ...(noEverything ? [noEverything] : []), el("div", { class: "mx" + (modeRow && !sv.mixSources ? " mx-idle" : "") }, ...strips, sync), syncNote, ...(hint ? [hint] : []));
}

/// "NR" on the Microphone strip: take steady hiss, fans and room noise out of the mic only, in the saved video. Off by default.
function micCleanBtn(mc, i) {
  const o = srcOf(mc), on = !!o.clean?.[i];
  return el("button", {
    class: "mx-btn nr", text: "NR", "aria-pressed": String(on),
    title: on ? "Noise suppression is on for your microphone in this clip. Click to turn off." : "Noise suppression: take hiss, fan and room noise out of your microphone only (the game and Discord are left alone). Heard in the saved video, not in this preview.",
    onclick: () => {
      snap();
      const s = ownSrc(mc);
      s.clean = s.clean || [];
      s.clean[i] = !s.clean[i];
      if (s.clean[i]) touchSource(s);
      ed.dirty = true; applyVolumes(); renderAudio();
      toast(s.clean[i] ? "Microphone noise suppression on for this clip (applies when you export)" : "Microphone noise suppression off");
    },
  });
}

function hintText() {
  return "Each strip is one app or source, set for the clip under the playhead (split clips keep their own). Master turns them all up or down together. Sounds with no strip of their own are left out.";
}

function updateMeters() {
  const a = ed.audio;
  if (!a.taps || !ed.dom.meters || ed.dom.video.paused) return;
  const buf = a.buf || (a.buf = new Uint8Array(512));
  const level = (an) => { an.getByteTimeDomainData(buf); let p = 0; for (let k = 0; k < buf.length; k++) p = Math.max(p, Math.abs(buf[k] - 128)); return Math.min(1, p / 110); };
  a.taps.forEach((an, i) => { const b = ed.dom.meters[i]; if (b) b.style.width = `${Math.round(level(an) * 100)}%`; });
  const m = ed.dom.meters.master;
  if (m) m.style.width = `${Math.round(level(a.master) * 100)}%`;
}

// ---------- text and image tracks ----------
function selectedItem() { return ed.items.find((it) => it.id === ed.selected) || null; }

/// What the next action (delete, duplicate, nudge) applies to: the box-selected items, else the picked one.
function pickedItems() {
  if (ed.multi.size) return ed.items.filter((i) => ed.multi.has(i.id));
  const it = selectedItem();
  return it ? [it] : [];
}

/// Items in the same outermost group as `it` (just `it` when it isn't grouped). A group is `it.grp`, a path of ids, outermost first.
function groupOf(it) {
  const g = it.grp?.[0];
  return g == null ? [it] : ed.items.filter((x) => x.grp?.[0] === g);
}
/// Picks `it` and every item grouped with it, so they move, copy and delete together.
function pickGroup(it) {
  const m = groupOf(it);
  ed.selected = it.id;
  ed.multi = m.length > 1 ? new Set(m.map((x) => x.id)) : new Set();
}
/// Ctrl+G: ties the picked items into one group (a group of groups nests).
function groupPicked() {
  const its = pickedItems();
  if (its.length < 2) { toast("Pick two or more items first (drag a box, or Ctrl+click), then group them"); return false; }
  snap();
  const id = nextId++;
  for (const it of its) it.grp = [id, ...(it.grp || [])];
  pickGroup(its[0]);
  renderLanes(); renderProps();
  toast(`Grouped ${its.length} items. They move, copy and delete together; Ctrl+Shift+G undoes the grouping`);
  return true;
}
/// Ctrl+Shift+G: opens the outermost group of the picked items (one level, so nested groups stay together inside).
function ungroupPicked() {
  const gs = new Set(pickedItems().map((i) => i.grp?.[0]).filter((g) => g != null));
  if (!gs.size) { toast("Nothing grouped is picked"); return false; }
  snap();
  const keep = selectedItem();
  for (const it of ed.items) if (gs.has(it.grp?.[0])) { it.grp = it.grp.slice(1); if (!it.grp.length) delete it.grp; }
  keep ? pickGroup(keep) : (ed.multi.clear());
  ed.dirty = true;
  renderLanes(); renderProps();
  toast("Ungrouped");
  return true;
}
const MATCH_FIELDS = ["font", "size", "color", "outline", "outlineColor", "outlineW", "shadow", "bold", "italic", "bg", "spacing", "upper", "align", "hl", "opacity", "rot", "an"];
/// "Match group to this": gives every other item of the same kind in the group this item's look (colour, font, opacity, rotation, animation).
function matchGroup(it) {
  const mates = groupOf(it).filter((x) => x !== it && x.kind === it.kind);
  if (!mates.length) { toast("Nothing else of this kind in the group"); return; }
  snap();
  for (const m of mates) for (const k of MATCH_FIELDS) {
    if (k in it) m[k] = k === "an" && it.an ? { ...it.an } : it[k];
    else delete m[k];
  }
  ed.dirty = true; renderLanes(); renderProps();
  toast(`Matched ${mates.length} ${mates.length === 1 ? "item" : "items"} to this one`);
}
/// Copies of grouped items get groups of their own (never join the originals).
function regroup(copies) {
  const fresh = new Map();
  for (const c of copies) if (c.grp) c.grp = c.grp.map((g) => { if (!fresh.has(g)) fresh.set(g, nextId++); return fresh.get(g); });
}

function select(id) {
  ed.selected = id;
  ed.multi.clear();
  const picked = id != null ? ed.items.find((i) => i.id === id) : null;
  if (picked?.grp) pickGroup(picked);
  if (id != null) { ed.selClip = null; renderSections(); }
  ed.dirty = true;
  renderLanes();
  renderProps();
}

function addText(lane) {
  snap();
  const start = clamp(ed.t, 0, Math.max(0.5, ed.total) - 0.5);
  const it = { id: nextId++, kind: "text", lane, start, end: Math.min(ed.total, start + 3),
    text: "Your text", font: "Impact", size: 0.075, color: "#FFFFFF", outline: true, x: 0.5, y: 0.85 };
  ed.items.push(it);
  select(it.id);
}

const COVER_MODES = [["blur", "Blur", "Hides what is under it behind a soft blur"], ["mosaic", "Mosaic", "Hides it behind big square pixels"], ["box", "Black box", "Covers it with a solid black box"], ["spotlight", "Spotlight", "Dims everything except the box"]];

/// A cover-up: blurs, pixelates or spotlights a box on the picture. Glue it to a track (Automate tab) and it follows what it hides.
function addCover(mode) {
  snap();
  const start = clamp(ed.t, 0, Math.max(0.5, ed.total) - 0.5), end = Math.min(ed.total, start + 3);
  // Each cover-up gets a track of its own: the first one with room, else a new one (there is no limit).
  const lanes = ed.lanes.cover ?? 1;
  let lane = Array.from({ length: lanes }, (_, n) => n).find((n) => !ed.items.some((x) => own(x, "cover", n) && x.start < end - 0.001 && x.end > start + 0.001));
  if (lane == null) { lane = lanes; ed.lanes.cover = lanes + 1; }
  const it = { id: nextId++, kind: "cover", mode, lane, start, end,
    name: COVER_MODES.find((m) => m[0] === mode)[1], w: 0.2, h: 0.2, x: 0.5, y: 0.5, amount: 0.6 };
  ed.items.push(it);
  select(it.id);
  renderLanes();
  return it;
}

function addImage(m, lane, t, pos = [0.5, 0.5]) {
  snap();
  const start = clamp(t, 0, Math.max(0.5, ed.total) - 0.5);
  const it = { id: nextId++, kind: "image", lane, start, end: Math.min(ed.total, start + 3),
    img: m.img, name: m.name, src: m.src, aspect: m.img.naturalWidth / Math.max(1, m.img.naturalHeight),
    w: 0.3, x: clamp(pos[0], 0, 1), y: clamp(pos[1], 0, 1) };
  ed.items.push(it);
  select(it.id);
}

/// A playing element for a video/GIF (preview copy) or a sound, one per item.
function mediaElement(m, tag) {
  const el = document.createElement(tag);
  el.src = fileSrc(m.info.proxy);
  el.preload = "auto";
  if (tag === "video") { el.playsInline = true; el.addEventListener("loadeddata", () => { if (ed) ed.dirty = true; }); }
  el.muted = true;
  return el;
}

function addVideo(m, lane, t, pos = [0.5, 0.5]) {
  snap();
  const start = clamp(t, 0, Math.max(0.5, ed.total) - 0.5);
  const it = { id: nextId++, kind: "video", lane, start, end: Math.min(ed.total, start + m.info.duration), offset: 0,
    media: m, el: mediaElement(m, "video"), name: m.name, aspect: m.info.width / Math.max(1, m.info.height),
    w: 0.4, x: clamp(pos[0], 0, 1), y: clamp(pos[1], 0, 1), volume: m.info.has_audio ? 100 : 0 };
  ed.items.push(it);
  select(it.id);
}

function addAudio(m, lane, t) {
  snap();
  const start = clamp(t, 0, ed.total - 0.5);
  const it = { id: nextId++, kind: "audio", lane, start, end: Math.min(ed.total, start + m.info.duration), offset: 0,
    media: m, el: mediaElement(m, "audio"), name: m.name, volume: 100 };
  ed.items.push(it);
  select(it.id);
}

/// Where a bay item goes when added without a drop point: the playhead, moved earlier if the item would otherwise be cut off at the clip's end.
function fitStart(m, t) {
  return Clips.fitStartAt(m.info?.duration, t, ed.total);
}

/// Puts a bay item on the clip, on a track of its own kind.
function place(m, lane, t, pos) {
  if (m.kind === "video") addVideo(m, lane, t, pos);
  else if (m.kind === "audio") addAudio(m, lane, t);
  else addImage(m, lane, t, pos);
}

/// Right-click an item on a track: Delete (the Delete key and the panel button still work too).
function itemMenu(e, it) {
  e.preventDefault();
  e.stopPropagation();
  closeCtx();
  if (ed.selected !== it.id && !ed.multi.has(it.id)) select(it.id);
  const many = ed.multi.size > 1;
  const del = el("button", { class: "ctx-item danger", role: "menuitem", onclick: () => { closeCtx(); deleteSelected(); } },
    svgEl(ICON_D.trash), el("span", { text: many ? `Delete ${ed.multi.size} items` : it.cap ? "Delete this caption" : "Delete" }));
  const entries = [];
  if (!many) entries.push(el("button", { class: "ctx-item", role: "menuitem", onclick: () => { closeCtx(); renameItem(it); } }, el("span", { text: "Rename  (F2)" })));
  if (many && new Set(pickedItems().map((i) => i.grp?.[0] ?? null)).size !== 1) entries.push(el("button", { class: "ctx-item", role: "menuitem", onclick: () => { closeCtx(); groupPicked(); } }, el("span", { text: `Group ${ed.multi.size} items (Ctrl+G)` })));
  if (it.grp) entries.push(el("button", { class: "ctx-item", role: "menuitem", onclick: () => { closeCtx(); ungroupPicked(); } }, el("span", { text: "Ungroup (Ctrl+Shift+G)" })));
  if (!many && it.kind !== "audio") {
    for (const [how, label] of [["front", "Bring to front  (Ctrl+Shift+])"], ["up", "Bring forward  (Ctrl+])"], ["down", "Send backward  (Ctrl+[)"], ["back", "Send to back  (Ctrl+Shift+[)"]]) {
      entries.push(el("button", { class: "ctx-item", role: "menuitem", onclick: () => { closeCtx(); layerMove(it, how); } }, el("span", { text: label })));
    }
  }
  ctxMenu = el("div", { class: "ctx-menu", role: "menu" }, ...entries, del);
  document.body.append(ctxMenu);
  const r = ctxMenu.getBoundingClientRect();
  ctxMenu.style.left = Math.max(4, Math.min(e.clientX, innerWidth - r.width - 4)) + "px";
  ctxMenu.style.top = Math.max(4, Math.min(e.clientY, innerHeight - r.height - 4)) + "px";
  del.focus();
}

function deleteSelected() {
  const ids = new Set(pickedItems().map((i) => i.id));
  if (!ids.size) return;
  snap(); // the item's media element stays alive so Undo can bring it back
  ed.items = ed.items.filter((it) => !ids.has(it.id));
  select(null);
}

const NUDGE_BURST_MS = 600;   // arrow presses closer together than this are one undo step
const NUDGE_BIG = 0.01;       // Shift+arrow moves 1% of the picture

/// Moves the picked items on the picture by one pixel (a big step with Shift). Returns false when nothing can move.
function nudgeSelected(dx, dy, big) {
  const its = pickedItems().filter((i) => i.kind !== "audio" && typeof i.x === "number");
  if (!its.length) return false;
  const { width: W, height: H } = ed.info;
  const now = performance.now();
  if (now - (ed.nudgeAt || -1e9) > NUDGE_BURST_MS) snap();
  ed.nudgeAt = now;
  for (const it of its) {
    it.x = clamp(it.x + dx * (big ? NUDGE_BIG : 1 / W), 0, 1);
    it.y = clamp(it.y + dy * (big ? NUDGE_BIG : 1 / H), 0, 1);
    if (it.cap) it.moved = true;
  }
  ed.dirty = true;
  ed.lastT = -1;
  return true;
}

/// Ctrl+C / Ctrl+X: remembers the picked items, or the picked clip. Returns whether anything was picked.
function copyPicked() {
  const src = pickedItems().filter((i) => !i.cap);
  if (src.length) { ed.board = { items: src.map((i) => ({ ...i })) }; toast(src.length > 1 ? `Copied ${src.length} items` : "Copied. Move the playhead and press Ctrl+V"); return true; }
  const c = ed.selClip != null ? clipById(ed.selClip) : null;
  if (c) { ed.board = { clip: { ...c } }; toast("Copied the clip. Move the playhead and press Ctrl+V"); return true; }
  toast("Pick a clip or item first, then Ctrl+C");
  return false;
}

/// Ctrl+V: the copied clip or items land at the playhead (items keep their spacing and prefer their own track).
function pasteAtPlayhead() {
  const b = ed.board;
  if (!b) { toast("Nothing copied yet: pick a clip or item and press Ctrl+C"); return; }
  if (b.clip) { duplicateClip(b.clip.id, ed.t, b.clip); return; }
  const base = Math.min(...b.items.map((i) => i.start)), made = [];
  snap();
  for (const it of b.items) {
    const len = it.end - it.start, at = ed.t + (it.start - base);
    const lanes = it.kind === "audio" ? ed.lanes.audio : ed.lanes[it.kind] ?? 1;
    const free = (lane) => at + len <= ed.total + 0.001 &&
      !ed.items.some((x) => own(x, it.kind, lane) && x.start < at + len - 0.001 && x.end > at + 0.001);
    const lane = [it.lane, ...Array.from({ length: lanes }, (_, n) => n)].find((n) => n < lanes && free(n));
    if (lane == null) { toast("No room at the playhead for a copy. Move it, or free some space on the track"); continue; }
    const copy = { ...it, id: nextId++, lane, start: at, end: at + len, stuck: false };
    if (it.media) copy.el = mediaElement(it.media, it.kind === "audio" ? "audio" : "video");
    ed.items.push(copy);
    made.push(copy.id);
  }
  if (!made.length) { ed.undo.pop(); return; }
  regroup(ed.items.filter((x) => made.includes(x.id)));
  select(made[made.length - 1]);
  if (made.length > 1) { ed.multi = new Set(made); ed.selected = null; }
  renderLanes(); renderProps();
  toast(made.length > 1 ? `Pasted ${made.length} items` : "Pasted at the playhead");
}

/// Puts a copy of each picked item right after it (or on the first track with room) and picks the copies.
function duplicateItems() {
  const src = pickedItems().filter((i) => !i.cap);
  if (!src.length) return false;
  const made = [];
  snap();
  for (const it of src) {
    const len = it.end - it.start;
    const free = (lane, at) => at + len <= ed.total + 0.001 &&
      !ed.items.some((x) => own(x, it.kind, lane) && x.start < at + len - 0.001 && x.end > at + 0.001);
    const lanes = it.kind === "audio" ? ed.lanes.audio : ed.lanes[it.kind] ?? 1;
    let spot = null;
    for (let n = it.lane; n < lanes && !spot; n++) for (const at of [it.end, it.start]) if (!spot && free(n, at)) spot = [n, at];
    for (let n = 0; n < it.lane && !spot; n++) if (free(n, it.start)) spot = [n, it.start];
    if (!spot) { toast("No room next to it for a copy. Free some space on the track first"); continue; }
    const copy = { ...it, id: nextId++, lane: spot[0], start: spot[1], end: spot[1] + len, stuck: false };
    if (it.media) copy.el = mediaElement(it.media, it.kind === "audio" ? "audio" : "video");
    ed.items.push(copy);
    made.push(copy.id);
  }
  if (!made.length) { ed.undo.pop(); return true; }
  regroup(ed.items.filter((x) => made.includes(x.id)));
  select(made[made.length - 1]);
  if (made.length > 1) { ed.multi = new Set(made); ed.selected = null; renderLanes(); }
  toast(made.length > 1 ? `Copied ${made.length} items` : "Copied. Drag it where you want it");
  return true;
}

// ---------- undo / redo, split, join, stick ----------
const copyClip = (c) => ({ ...c, tr: c.tr ? { ...c.tr } : null, auto: Clips.cloneAuto(c.auto), regions: Clips.cloneRegions(c.regions), tracks: Clips.cloneTracks(c.tracks) });
const copyItem = (i) => ({ ...i, ...(i.mask ? { mask: { ...i.mask } } : {}), ...(i.vk ? { vk: i.vk.map((k) => ({ ...k })) } : {}), ...(i.kf ? { kf: i.kf.map((k) => ({ ...k })) } : {}) });
const state = () => ({ items: ed.items.map(copyItem), clips: ed.clips.map(copyClip), snapOff: ed.snapOff, nextClipId: ed.nextClipId, reframe: { ...ed.reframe, path: ed.reframe.path.map((p) => [...p]) }, cam: Clips.camClone(ed.cam) });

/// Call just before a change: remembers how things were.
function snap() {
  if (!ed.dirtySent) { ed.dirtySent = true; invoke("set_editor_dirty", { dirty: true }).catch(() => {}); }   // closing the window right after an edit still saves it
  ed.undo.push(state());
  if (ed.undo.length > 80) ed.undo.shift();
  ed.redo = [];
}

function restore(s) {
  ed.items = s.items.map(copyItem);
  ed.clips = s.clips.map(copyClip);
  ed.snapOff = s.snapOff;
  ed.nextClipId = Math.max(ed.nextClipId, s.nextClipId);
  if (s.cam) ed.cam = Clips.camClone(s.cam);
  if (s.reframe) { ed.reframe = { ...s.reframe, path: s.reframe.path.map((p) => [...p]) }; ed.reframeKey = ""; }
  magnetLabel();
  snapLabels();
  if (!ed.items.some((i) => i.id === ed.selected)) ed.selected = null;
  ed.multi.clear();
  clipsChanged();
}

function undo() {
  const s = ed.undo.pop();
  if (!s) { toast("Nothing to undo"); return; }
  ed.redo.push(state());
  ed.aiming = null; ed.aimAsk = false; ed.aimSig = ""; if (ed.trk?.mode !== "run") ed.trk = null;
  restore(s);
}

function redo() {
  const s = ed.redo.pop();
  if (!s) { toast("Nothing to redo"); return; }
  ed.undo.push(state());
  ed.aiming = null; ed.aimAsk = false; ed.aimSig = ""; if (ed.trk?.mode !== "run") ed.trk = null;
  restore(s);
}

/// The items stuck together with `it` on its track, in time order.
function chainOf(it) {
  const lane = ed.items.filter((x) => x.kind === it.kind && x.lane === it.lane).sort((a, b) => a.start - b.start);
  let i = lane.indexOf(it), a = i, b = i;
  while (a > 0 && lane[a].stuck) a--;
  while (b < lane.length - 1 && lane[b + 1].stuck) b++;
  return lane.slice(a, b + 1);
}

/// Cuts the selected item (or, with none selected, the one under the playhead
/// on the top track) into two at the playhead. The halves stay stuck together.
function splitItem() {
  const t = ed.t;
  const it = selectedItem() || ed.items.find((x) => x.start < t && x.end > t);
  if (!it) { toast("Select an item on a track first, then press Split"); return; }
  if (t - it.start < 0.2 || it.end - t < 0.2) { toast("Move the playhead further inside the item to split it"); return; }
  snap();
  const b = { ...it, id: nextId++, start: t, stuck: true };
  if (it.media) { b.offset = (it.offset || 0) + (t - it.start); b.el = mediaElement(it.media, it.kind === "audio" ? "audio" : "video"); }
  it.end = t;
  ed.items.push(b);
  select(b.id);
}

/// Puts the next item on the track right after this one and sticks them.
/// Two pieces of the same sound that were cut apart become one again.
function joinNext(it) {
  const next = ed.items.filter((x) => x.kind === it.kind && x.lane === it.lane && x !== it && x.start >= it.start).sort((a, b) => a.start - b.start)[0];
  if (!next) { toast("There is nothing after this on its track to join"); return; }
  snap();
  const shift = it.end - next.start;
  for (const x of chainOf(next).filter((x) => x.start >= next.start)) { x.start += shift; x.end += shift; }
  if (next.media === it.media && Math.abs((it.offset || 0) + (it.end - it.start) - (next.offset || 0)) < 0.05) {
    it.end = next.end;
    ed.items = ed.items.filter((x) => x !== next);
  } else next.stuck = true;
  select(it.id);
}

function toggleStick(it) {
  snap();
  if (it.stuck) { it.stuck = false; toast("Unstuck: it moves on its own again"); }
  else {
    const prev = ed.items.filter((x) => x !== it && x.kind === it.kind && x.lane === it.lane && x.start <= it.start).sort((a, b) => b.start - a.start)[0];
    if (!prev) { toast("Nothing before it on this track to stick to"); ed.undo.pop(); return; }
    const d = prev.end - it.start;
    for (const x of chainOf(it).filter((x) => x.start >= it.start)) { x.start += d; x.end += d; }
    it.stuck = true;
    toast("Stuck: they move together now");
  }
  renderLanes(); renderProps(); ed.dirty = true;
}

/// An audio track's own settings (like a mixer channel).
function audioLane(n) {
  ed.audioLanes[n] ??= { name: `Audio ${n + 1}`, vol: 100, mute: false };
  return ed.audioLanes[n];
}

/// What an item's sound plays at: its own volume times its track's (0 when muted).
function effectiveVolume(it) {
  if (it.kind !== "audio") return it.muted ? 0 : it.volume;
  const l = audioLane(it.lane);
  return l.mute ? 0 : Math.round(it.volume * l.vol / 100);
}

const KIND_NAME = { text: "Text", image: "Image", video: "Overlay", audio: "Audio", cover: "Cover-up" };
const KIND_HINT = { image: "an image", video: "a video or GIF", audio: "a sound" };

/// Captions live on their own lane (-1); ordinary text lanes never show them.
const own = (x, kind, n) => x.kind === kind && x.lane === n && (n === -1) === !!x.cap;

// ---- Automation chart: draw the selected clip's zoom or speed over time, like an Ableton envelope ----
const AUTO_H = 96, AUTO_PAD = 10, SVG_NS = "http://www.w3.org/2000/svg";
const autoSpan = (key) => (key === "speed" ? [Math.log2(Clips.RATE_MIN), Math.log2(Clips.RATE_MAX)] : [Clips.ZOOM_MIN, Clips.ZOOM_MAX]);
const autoY = (key, v) => {
  const [lo, hi] = autoSpan(key), f = ((key === "speed" ? Math.log2(v) : v) - lo) / (hi - lo);
  return AUTO_PAD + (1 - clamp(f, 0, 1)) * (AUTO_H - 2 * AUTO_PAD);
};
const autoVal = (key, y) => {
  const [lo, hi] = autoSpan(key), f = clamp(1 - (y - AUTO_PAD) / (AUTO_H - 2 * AUTO_PAD), 0, 1), raw = lo + f * (hi - lo);
  return Math.round((key === "speed" ? 2 ** raw : raw) * 20) / 20;
};
const svgNode = (tag, attrs = {}) => { const n = document.createElementNS(SVG_NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); return n; };
const autoText = (key, v) => (key === "speed" ? `${(+v).toFixed(2)}×` : `${(+v).toFixed(2)}× zoom`);

/// The zoom changed: redraw the preview even when the playhead stands still.
function zoomTouched() { ed.dirty = true; ed.lastT = -1; ed.fxKey = ""; ed.aimSig = ""; }

/// A new 2 s zoom block at the playhead; `redo` redraws the caller's view.
function addZoomBlock(c, redo) {
  if (ed.t < c.start || ed.t > Clips.clipEnd(c)) { toast("Move the playhead onto this clip first"); return; }
  snap();
  const i = Clips.addRegion(c, Clips.toSource(c, ed.t), 2);
  if (i < 0) { ed.undo.pop(); toast("No room here. Move the playhead to a gap between regions"); return; }
  ed.regSel = i; zoomTouched(); redo();
}

function autoHead(key, c) {
  const tab = (k, label) => el("button", { class: "ed-auto-tab" + (k === key ? " on" : ""), text: label, "aria-pressed": String(k === key), title: `Chart the clip's ${label.toLowerCase()} over time`, onclick: () => { ed.autoKey = k; renderLanes(); } });
  // A clip whose zoom was drawn with points keeps its points; every other clip can get blocks.
  const canBlock = key === "zoom" && c && (Clips.hasRegions(c) || !(c.auto?.zoom?.length || c.auto?.aim?.length));
  const addBlock = canBlock ? el("button", { class: "ed-auto-tab ed-auto-add", text: "+ Zoom block", title: "Zoom in for 2 seconds at the playhead. Drag the block to change when, and its In and Out tails to change how fast", onclick: () => addZoomBlock(c, clipsChanged) }) : null;
  return el("div", { class: "ed-lane-name ed-auto-head", title: "Click the line to add a point, drag a point to move it, double-click it to remove it" },
    el("span", { text: "Chart" }), tab("zoom", "Zoom"), tab("speed", "Speed"), addBlock);
}

/// The Aim X·Y chart: two lines over the clip, X (left to right) and Y (top to bottom) of the zoom target, from 0% to 100%.
/// Click a line to add a stop there, drag a dot up or down to change that coordinate and sideways to move it in time, double-click to remove.
function aimRow(c, shown = "aim") {
  const svg = svgNode("svg", { class: "ed-auto-svg", width: Math.max(1, Math.round(axisLen() * ed.pps)), height: AUTO_H });
  const at = (s) => Clips.toTimeline(c, s) * ed.pps;
  const yOf = (v) => AUTO_PAD + (1 - clamp(v, 0, 1)) * (AUTO_H - 2 * AUTO_PAD);
  const vOf = (y) => Math.round(clamp(1 - (y - AUTO_PAD) / (AUTO_H - 2 * AUTO_PAD), 0, 1) * 100) / 100;
  const draw = () => {
    const pts = c.auto?.aim || [], x0 = at(c.in), x1 = at(c.out);
    const kids = [svgNode("rect", { class: "ed-auto-clip", x: x0, y: 0, width: Math.max(1, x1 - x0), height: AUTO_H })];
    for (const t of [0, 0.5, 1]) {
      kids.push(svgNode("line", { class: "ed-auto-grid", x1: x0, x2: x1, y1: yOf(t), y2: yOf(t) }));
      if (t === 0.5) continue;                                  // the stops' own labels sit around the middle line
      const lab = svgNode("text", { class: "ed-auto-lab", x: x0 + 3, y: yOf(t) - 2 }); lab.textContent = `${t * 100}%`; kids.push(lab);
    }
    for (const ax of ["x", "y"]) {
      const line = [];
      for (const s of Clips.chartTimes(c, "aim")) line.push(`${at(s).toFixed(1)},${yOf(Clips.aimAt(c, s)[ax]).toFixed(1)}`);
      kids.push(svgNode("polyline", { class: `ed-auto-line ${ax}` + (pts.length ? "" : " plain"), points: line.join(" ") }));
    }
    pts.forEach((p, i) => {
      if (p.s < c.in - 1e-6 || p.s > c.out + 1e-6) return;   // a trimmed-off stop is not drawn
      for (const ax of ["x", "y"]) {
        kids.push(svgNode("circle", { class: `ed-auto-pt ${ax}`, "data-i": i, "data-ax": ax, cx: at(p.s), cy: yOf(p[ax]), r: 5 }));
        const last = i === pts.length - 1, high = p[ax] > p[ax === "x" ? "y" : "x"] || (p.x === p.y && ax === "x");   // the higher line's label goes above its dot, the other's below, so they never collide
        const lab = svgNode("text", { class: "ed-auto-val", x: at(p.s) + (last ? -8 : 8), y: yOf(p[ax]) + (high ? -7 : 14), "text-anchor": last ? "end" : "start" }); lab.textContent = `${ax.toUpperCase()} ${Math.round(p[ax] * 100)}%`; kids.push(lab);
      }
    });
    svg.replaceChildren(...kids);
  };
  const place = (e, base) => { const r = svg.getBoundingClientRect(); return { s: Clips.toSource(base, (e.clientX - r.left) / ed.pps), y: e.clientY - r.top }; };
  svg.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const tapped = e.target.getAttribute?.("data-i");
    if (tapped != null && dotDoubleTap(`${c.id}:aim:${tapped}`)) return dropAt(tapped);
    snap();
    const base = { ...c, auto: Clips.cloneAuto(c.auto) };       // x -> time stays steady while a stop moves
    const q = place(e, base);
    let i = e.target.getAttribute?.("data-i"), ax = e.target.getAttribute?.("data-ax");
    if (i == null) {
      const cur = Clips.aimAt(c, q.s);                          // a click adds a stop on whichever line it is nearer to
      ax = Math.abs(q.y - yOf(cur.x)) <= Math.abs(q.y - yOf(cur.y)) ? "x" : "y";
      i = Clips.addAimPoint(c, q.s, { [ax]: vOf(q.y) });
    } else i = Number(i);
    svg.setPointerCapture(e.pointerId);
    ed.aimSig = ""; draw(); ed.dirty = true;
    let moved = false;
    const move = (ev) => { moved = true; const m = place(ev, base); Clips.moveAimPoint(c, i, { s: m.s, [ax]: vOf(m.y) }); ed.dirty = true; ed.lastT = -1; draw(); };
    const up = () => { svg.removeEventListener("pointermove", move); svg.removeEventListener("pointerup", up); if (!moved && tapped != null) ed.undo.pop(); ed.aimSig = ""; clipsChanged(); };   // a tap on a dot changed nothing: no undo step
    svg.addEventListener("pointermove", move); svg.addEventListener("pointerup", up);
  });
  const dropAt = (hit) => {
    snap();
    if (!Clips.removeAim(c, Number(hit))) { ed.undo.pop(); toast("The start and end stay. Drag them up or down instead"); return; }
    ed.aimSig = ""; clipsChanged();
  };
  const drop = (e) => { const hit = chartDotAt(e); if (hit != null) { e.preventDefault(); dropAt(hit); } };
  svg.addEventListener("dblclick", drop); svg.addEventListener("contextmenu", drop);
  draw();
  const note = el("div", { class: "ed-auto-note" }, el("i", { class: "kx", text: "X" }), " left↔right  ", el("i", { class: "ky", text: "Y" }), " up↕down · click = add stop · drag · double-click = remove");
  return el("div", { class: "ed-tl ed-auto" }, el("div", { class: "ed-lane-name ed-auto-head", title: "Part of the Zoom chart: where the zoom is aimed" }, el("span", { text: "Zoom aim X·Y" })), el("div", { class: "ed-lane-track ed-auto-track" }, svg, note));
}

/// The dot under a double-click or right-click. The pointer is captured while pressing, so the event target is the chart, not the dot.
let lastDotTap = { at: 0, id: "" };
/// A chart row is rebuilt the moment a press ends, so the browser never sees a double-click on a dot: spot the second quick press ourselves.
function dotDoubleTap(id) {
  const now = performance.now(), twice = lastDotTap.id === id && now - lastDotTap.at < 400;
  lastDotTap = twice ? { at: 0, id: "" } : { at: now, id };
  return twice;
}

function chartDotAt(e) {
  const dot = document.elementsFromPoint(e.clientX, e.clientY).find((n) => n.classList?.contains("ed-auto-pt"));
  return dot ? dot.getAttribute("data-i") : null;
}

/// The Zoom row of a clip that has zoom regions: one block per stay, like clips. Drag a block to move it, drag its ends to make the stay
/// shorter or longer. The tail on each side is the move in or out: drag its outer end to make that move slower or faster (nothing = a hard cut).
/// The faint line behind shows the zoom that results.
const RAMP_SNAP = 0.05, RAMP_GRIP = 10, RAMP_LABEL_MIN = 46;   // seconds under which a move becomes a cut; px of the drag grip; px a label needs
const rampText = (v) => (v > 0 ? `${v.toFixed(2).replace(/0$/, "")}s` : "cut");
function regionsRow(c) {
  const lane = el("div", { class: "ed-reg-lane", style: `width:${Math.max(1, Math.round(axisLen() * ed.pps))}px` });
  const at = (s) => Clips.toTimeline(c, s) * ed.pps;
  const svg = svgNode("svg", { class: "ed-auto-svg", width: Math.max(1, Math.round(axisLen() * ed.pps)), height: AUTO_H });
  const back = !!c.rev;                       // a reversed clip plays the block from its end: left and right swap, and so do In and Out
  const blocks = c.regions.map((g, i) => el("div", { class: "ed-reg", tabindex: "0", role: "group", "data-i": String(i), title: "Drag to move · drag the ends to make it shorter or longer · arrow keys nudge · double-click or Delete to remove" },
    el("i", { class: "l", "data-edge": back ? "e" : "s" }), el("b"), el("small"), el("i", { class: "r", "data-edge": back ? "s" : "e" })));
  // [move in, move out] of each region in media order
  const ramps = c.regions.map((g, i) => ["in", "out"].map((k) => {
    const said = (k === "in") !== back ? "In" : "Out";
    return el("div", { class: `ed-ramp ${said.toLowerCase()}`, "data-i": String(i), "data-ramp": k, "data-said": said }, el("span"), el("i", { "data-ramp": k }));
  }));
  const layout = () => {
    const x0 = at(c.in), x1 = at(c.out), kids = [svgNode("rect", { class: "ed-auto-clip", x: Math.min(x0, x1), y: 0, width: Math.max(1, Math.abs(x1 - x0)), height: AUTO_H })];
    const line = [];
    for (const s of Clips.chartTimes(c, "zoom")) line.push(`${at(s).toFixed(1)},${autoY("zoom", Clips.zoomAt(c, s)).toFixed(1)}`);
    kids.push(svgNode("polyline", { class: "ed-auto-line", points: line.join(" ") }));
    svg.replaceChildren(...kids);
    blocks.forEach((b, i) => {
      const g = c.regions[i], xs = at(g.s), xe = at(g.e), r = Clips.regionRamps(c, i);
      b.style.left = `${Math.min(xs, xe)}px`; b.style.width = `${Math.max(10, Math.abs(xe - xs))}px`;
      b.classList.toggle("on", i === Math.min(ed.regSel ?? 0, c.regions.length - 1));
      b.querySelector("b").textContent = `Zoom ${Math.round(g.zoom * 100)}%`;
      b.querySelector("small").textContent = `${fmt(g.s - c.in)} · stays ${(g.e - g.s).toFixed(1)}s`;
      ramps[i].forEach((n, k) => {
        const len = k ? r.out : r.in, edge = k ? xe : xs, far = at(k ? g.e + len : g.s - len), w = Math.abs(far - edge);
        const joined = k ? r.joinOut : r.joinIn, said = n.getAttribute("data-said");
        n.hidden = k ? r.joinOut || r.maxOut < RAMP_SNAP : r.maxIn < RAMP_SNAP;      // a shared move belongs to the later block
        n.classList.toggle("right", far > edge || (far === edge && (k === 1) !== back));
        n.classList.toggle("joined", joined);
        n.style.left = `${Math.min(far, edge)}px`; n.style.width = `${w}px`;
        n.classList.toggle("thin", w < RAMP_GRIP * 2);
        n.classList.toggle("nolabel", w < RAMP_LABEL_MIN);
        n.querySelector("span").textContent = `${joined ? "Move" : said} ${rampText(len)}`;
        n.title = joined ? `Moves straight from one zoom to the next in ${rampText(len)}. Drag the end to change how long that takes` : `Zoom ${said.toLowerCase()}: ${len > 0 ? `takes ${rampText(len)}` : "a hard cut"}. Drag the end to make it slower or faster`;
      });
    });
  };
  lane.append(svg, ...ramps.flat(), ...blocks);
  const place = (e, base) => Clips.toSource(base, (e.clientX - lane.getBoundingClientRect().left) / ed.pps);
  lane.addEventListener("pointerdown", (e) => {
    const blk = e.target.closest?.(".ed-reg"), grip = e.target.getAttribute?.("data-ramp") && e.target.closest(".ed-ramp");
    if (e.button !== 0 || !(blk || grip)) return;
    e.preventDefault(); e.stopPropagation();
    const i = Number((blk || grip).getAttribute("data-i")), edge = blk && e.target.getAttribute?.("data-edge"), side = grip && grip.getAttribute("data-ramp");
    if (blk && dotDoubleTap(`${c.id}:reg:${i}`)) return dropRegion(i);
    snap();
    const base = { ...c, auto: Clips.cloneAuto(c.auto) }, from = place(e, base), g = c.regions[i], orig = { s: g.s, e: g.e, ...Clips.regionRamps(c, i) };
    ed.regSel = i;
    lane.setPointerCapture(e.pointerId);
    grip?.classList.add("drag");
    let moved = false;
    const move = (ev) => {
      const dt = place(ev, base) - from;
      if (!moved && Math.abs(dt) * ed.pps < 3) return;
      moved = true;
      if (side) {
        const to = clamp(side === "in" ? orig.in - dt : orig.out + dt, 0, side === "in" ? orig.maxIn : orig.maxOut), v = to < RAMP_SNAP ? 0 : Math.round(to * 100) / 100;
        Clips.setRegion(c, i, side === "in" ? { tin: v } : { tout: v });
      } else Clips.setRegion(c, i, edge ? { [edge]: orig[edge] + dt } : { s: orig.s + dt, e: orig.e + dt });
      zoomTouched();
      layout();
    };
    const up = () => {
      lane.removeEventListener("pointermove", move); lane.removeEventListener("pointerup", up); lane.removeEventListener("pointercancel", up);
      if (!moved) ed.undo.pop();                                 // a plain click only selects: no undo step
      ed.aimSig = ""; clipsChanged();
    };
    lane.addEventListener("pointermove", move); lane.addEventListener("pointerup", up); lane.addEventListener("pointercancel", up);
  });
  // Keyboard on a focused block: arrows nudge it (Shift = a second), Delete removes it.
  let nudged = false;
  lane.addEventListener("keydown", (e) => {
    const blk = e.target.closest?.(".ed-reg");
    if (!blk || e.ctrlKey || e.altKey || e.metaKey) return;
    const i = Number(blk.getAttribute("data-i")), g = c.regions[i], dir = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!dir && e.key !== "Delete" && e.key !== "Backspace") return;
    e.preventDefault(); e.stopPropagation();
    if (!dir) return dropRegion(i);
    if (!nudged) { snap(); nudged = true; }
    const by = dir * (back ? -1 : 1) * (e.shiftKey ? 1 : 0.1);
    ed.regSel = i;
    Clips.setRegion(c, i, { s: g.s + by, e: g.e + by });
    zoomTouched(); layout();
  });
  lane.addEventListener("keyup", (e) => {
    if (!nudged || !e.key.startsWith("Arrow")) return;
    nudged = false;
    const i = ed.regSel;
    clipsChanged();
    document.querySelector(`.ed-reg[data-i="${i}"]`)?.focus();
  });
  const dropRegion = (i) => { snap(); Clips.removeRegion(c, i); ed.regSel = 0; zoomTouched(); clipsChanged(); };
  layout();
  const track = el("div", { class: "ed-lane-track ed-auto-track" }, lane,
    el("div", { class: "ed-auto-note", text: "Drag a block to change when it zooms · drag its ends to change how long it stays · drag the In and Out tails to change how fast it gets there" }));
  return el("div", { class: "ed-tl ed-auto" }, autoHead("zoom", c), track);
}

/// The chart row for one clip: a line you click to add points to, drag to change, double-click to remove.
function autoRow(c, forced) {
  const key = forced || (ed.autoKey === "speed" ? "speed" : "zoom"), shown = key;
  if (key === "zoom" && Clips.hasRegions(c)) return regionsRow(c);
  if (key === "aim") return aimRow(c, shown);
  const ticks = key === "speed" ? [0.1, 0.5, 1, 4, 10, 100] : [1, 2, 3, 4];
  const svg = svgNode("svg", { class: "ed-auto-svg", width: Math.max(1, Math.round(axisLen() * ed.pps)), height: AUTO_H });
  const at = (s) => Clips.toTimeline(c, s) * ed.pps;
  const valueAt = (s) => (key === "speed" ? Clips.speedAt(c, s) : Clips.zoomAt(c, s));
  const draw = () => {
    const pts = c.auto?.[key] || [], line = [];
    for (const s of Clips.chartTimes(c, key)) line.push(`${at(s).toFixed(1)},${autoY(key, valueAt(s)).toFixed(1)}`);
    const x0 = at(c.in), x1 = at(c.out);
    const kids = [svgNode("rect", { class: "ed-auto-clip", x: x0, y: 0, width: Math.max(1, x1 - x0), height: AUTO_H })];
    for (const t of ticks) {
      const y = autoY(key, t);
      kids.push(svgNode("line", { class: "ed-auto-grid", x1: x0, x2: x1, y1: y, y2: y }));
      const lab = svgNode("text", { class: "ed-auto-lab", x: x0 + 3, y: y - 2 }); lab.textContent = key === "speed" ? `${t}×` : `${t}×`; kids.push(lab);
    }
    kids.push(svgNode("polyline", { class: "ed-auto-line" + (pts.length ? "" : " plain"), points: line.join(" ") }));
    pts.forEach((p, i) => {
      if (p.s < c.in - 1e-6 || p.s > c.out + 1e-6) return;   // a trimmed-off stop is not drawn
      kids.push(svgNode("circle", { class: "ed-auto-pt", "data-i": i, cx: at(p.s), cy: autoY(key, p.v), r: 5 }));
      const lab = svgNode("text", { class: "ed-auto-val", x: at(p.s) + 8, y: autoY(key, p.v) - 7 }); lab.textContent = autoText(key, p.v); kids.push(lab);
    });
    svg.replaceChildren(...kids);
  };
  const place = (e, base) => { const r = svg.getBoundingClientRect(); return { s: Clips.toSource(base, (e.clientX - r.left) / ed.pps), v: autoVal(key, e.clientY - r.top) }; };
  svg.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const hit = e.target.getAttribute?.("data-i");
    if (hit != null && dotDoubleTap(`${c.id}:${key}:${hit}`)) return dropAt(hit);
    snap();
    const base = { ...c, auto: Clips.cloneAuto(c.auto) };       // x -> time stays steady while a point moves
    const q = place(e, base);
    let i = hit != null ? Number(hit) : Clips.setPoint(c, key, q.s, q.v);
    svg.setPointerCapture(e.pointerId);
    draw();
    const move = (ev) => { const m = place(ev, base); i = Clips.setPoint(c, key, m.s, m.v, i); zoomTouched(); draw(); };
    const up = () => { svg.removeEventListener("pointermove", move); svg.removeEventListener("pointerup", up); clipsChanged(); };
    svg.addEventListener("pointermove", move); svg.addEventListener("pointerup", up);
  });
  const dropAt = (hit) => { snap(); Clips.removePoint(c, key, Number(hit)); clipsChanged(); };
  const drop = (e) => { const hit = chartDotAt(e); if (hit != null) { e.preventDefault(); dropAt(hit); } };
  svg.addEventListener("dblclick", drop); svg.addEventListener("contextmenu", drop);
  draw();
  const head = autoHead(shown, c);
  const note = el("div", { class: "ed-auto-note", text: "Click the line to add a point · drag to move · double-click a point to remove. The saved video follows the line smoothly." });
  return el("div", { class: "ed-tl ed-auto" }, head, el("div", { class: "ed-lane-track ed-auto-track" }, svg, note));
}


function renderLanes() {
  const d = ed.dom;
  renderOverview();
  const rows = [];
  const lane = (kind, n) => {
    const track = el("div", { class: "ed-lane-track" + (kind === "audio" ? " audio" : ""), "data-lane-kind": kind, "data-lane-n": String(n) });
    for (const it of ed.items.filter((x) => own(x, kind, n))) {
      const bar = el("div", {
        class: `ed-item ${kind}` + (it.cap ? " cap" : "") + (it.id === ed.selected || ed.multi.has(it.id) ? " on" : "") + (it.stuck ? " stuck" : ""),
        "data-id": String(it.id),
        style: `left:${pct(it.start)};width:${pct(it.end - it.start)}`,
        title: (it.label || (kind === "text" ? it.text : it.name)) + (kind === "text" ? "" : " · drag the ends to trim") + " · double-click the name to rename",
      }, el("span", { text: itemBarText(it), ondblclick: (ev) => { ev.stopPropagation(); renameItem(it); } }));
      if (kind === "video" && it.end - it.start > it.media.info.duration - it.offset + 0.05) bar.classList.add("loops");
      barDrag(bar, it, track);
      barKeys(bar, it);
      track.append(bar);
    }
    if (kind !== "text" && kind !== "cover") dropTarget(track, (m, e) => {
      if ((m.kind || "image") !== kind) { toast(`${KIND_NAME[m.kind || "image"]}s go on ${KIND_NAME[m.kind || "image"].startsWith("A") ? "an" : "a"} ${KIND_NAME[m.kind || "image"]} track`); return; }
      const r = track.getBoundingClientRect();
      place(m, n, (e.clientX - r.left) / ed.pps);
    }, kind === "video" ? "video" : kind, `${KIND_NAME[kind]} track`);
    const newest = () => [...ed.media].reverse().find((m) => (m.kind || "image") === kind);
    const add = el("button", { class: "ed-lane-plus", text: "+", title: n === -1 ? "Add a caption line here" : kind === "text" ? "Add text here" : kind === "cover" ? "Add a blur here" : `Add the newest ${KIND_HINT[kind]} here`,
      onclick: () => {
        if (kind === "cover") return addCover("blur");
        if (kind === "text") return n === -1 ? addCaption() : addText(n);
        const m = newest();
        if (m) place(m, n, ed.t);
        else toast(`Add ${KIND_HINT[kind]} on the left first`);
      } });
    // Clear the whole track in one click (Ctrl+Z brings it back).
    const have = ed.items.filter((x) => own(x, kind, n)).length;
    const clear = have ? el("button", { class: "ed-lane-clear", title: `Clear this track (${have})`, "aria-label": `Clear all ${have} on this track`,
      onclick: () => {
        snap();
        ed.items = ed.items.filter((x) => !own(x, kind, n));
        if (!selectedItem()) ed.selected = null;
        ed.dirty = true;
        renderLanes(); renderProps(); renderCaptions(); renderExport();
        toast(`Cleared ${have} from the track. Ctrl+Z undoes it`);
      } }, svgEl(ICON_D.trash)) : null;
    let head;
    if (kind === "audio") {
      // Like a mixer channel: name, volume and mute for everything on this track.
      const l = audioLane(n);
      const name = el("input", { class: "ed-lane-title", value: l.name, "aria-label": "Track name", maxlength: "24" });
      name.addEventListener("change", () => { l.name = name.value.trim() || `Audio ${n + 1}`; });
      const vol = el("input", { type: "range", min: "0", max: "200", step: "5", value: String(l.vol), "aria-label": `${l.name} volume`, title: `${l.vol}%` });
      vol.addEventListener("input", () => { l.vol = Number(vol.value); vol.title = `${l.vol}%`; out.textContent = `${l.vol}%`; });
      const out = el("span", { class: "ed-vol", text: `${l.vol}%` });
      const mute = el("button", { class: "ed-mute", text: "M", title: "Mute this track", "aria-pressed": String(l.mute),
        onclick: () => { l.mute = !l.mute; mute.setAttribute("aria-pressed", String(l.mute)); track.classList.toggle("muted", l.mute); } });
      track.classList.toggle("muted", l.mute);
      head = el("div", { class: "ed-lane-head-audio" },
        el("div", { class: "ed-lane-top" }, name, mute, clear, add),
        el("div", { class: "ed-lane-vol" }, vol, out));
    } else {
      const laneIcon = n === -1 ? "captions" : kind === "text" ? "type" : kind === "image" ? "image" : kind === "cover" ? "eyeoff" : "video";
      head = el("span", { class: "ed-lane-name" }, edIcon(laneIcon), n === -1 ? "Captions" : `${KIND_NAME[kind]} ${n + 1}`, clear, add);
    }
    // Each clip with sound gets its own volume slider right under its bar (same left/width as the bar).
    const withSound = kind === "audio" || kind === "video";
    const vols = withSound ? el("div", { class: "ed-clipvols" }) : null;
    if (vols) for (const it of ed.items.filter((x) => own(x, kind, n))) {
      const out = el("span", { class: "ed-vol", text: `${it.volume}%` });
      const r = el("input", { type: "range", min: "0", max: "200", step: "5", value: String(it.volume), "aria-label": `${it.name} volume`, title: `${it.name}: ${it.volume}%` });
      r.addEventListener("pointerdown", (e) => e.stopPropagation());
      r.addEventListener("input", () => { it.volume = Number(r.value); out.textContent = `${it.volume}%`; r.title = `${it.name}: ${it.volume}%`; ed.dirty = true; });
      vols.append(el("div", { class: "ed-clipvol", "data-vid": String(it.id), style: `left:${pct(it.start)};width:${pct(it.end - it.start)}` }, r, out));
    }
    rows.push(el("div", { class: "ed-tl" + (kind === "audio" ? " tall" : "") }, head, track, ...(vols && vols.children.length ? [vols] : [])));
  };
  lane("text", -1); // the captions get their own timeline
  for (let n = 0; n < ed.lanes.text; n++) lane("text", n);
  for (let n = 0; n < ed.lanes.image; n++) lane("image", n);
  for (let n = 0; n < (ed.lanes.cover ?? 1); n++) lane("cover", n);
  for (let n = ed.lanes.video - 1; n >= 0; n--) lane("video", n);
  rows.push(d.mainRow); // the main video sits under the overlays, above the sounds (as in the lab)
  // The chart rows (zoom, and the aim X/Y lines under it) belong to the clip you last picked: they stay while you click an overlay,
  // press Esc or drag a box, instead of vanishing and taking the zoom path with them. Only a clip with lines of its own is kept this way.
  const picked = clipById(ed.selClip);
  if (picked) ed.chartId = picked.id;
  const kept = clipById(ed.chartId);
  const hasLines = (x) => x && (Clips.hasRegions(x) || x.auto?.zoom?.length || x.auto?.aim?.length || x.auto?.speed?.length);
  const chartClip = picked || (hasLines(kept) ? kept : null);
  if (chartClip) {
    // Two charts: Zoom (with the aim X·Y lines of a moving zoom right under it) and Speed.
    if (ed.autoKey === "speed") rows.push(autoRow(chartClip, "speed"));
    else rows.push(autoRow(chartClip, "zoom"), ...(!Clips.hasRegions(chartClip) && chartClip.auto?.aim?.length ? [autoRow(chartClip, "aim")] : []));
  }
  for (let n = 0; n < ed.lanes.audio; n++) lane("audio", n);
  // One playhead line across all the tracks.
  d.laneHead = el("div", { class: "ed-head ed-lane-head" });
  d.snapLanes = el("div", { class: "ed-snapline" });
  const headBox = el("div", { class: "ed-lane-headbox" }, d.laneHead, d.snapLanes);
  timelineDrag(d.laneHead, headBox);
  const lanesIn = el("div", { class: "ed-lanes-in" }, ...rows, headBox);
  marquee(lanesIn);
  d.lanes.replaceChildren(lanesIn);
  ed.lastT = -1;
  const more = (kind, label) => el("button", { class: "btn", text: `+ ${label} track`,
    onclick: () => { ed.lanes[kind] = (ed.lanes[kind] ?? 1) + 1; renderLanes(); } });
  d.laneButtons.replaceChildren(more("text", "Text"), more("image", "Image"), more("video", "Video"), more("cover", "Cover-up"), more("audio", "Audio"));
}

/// Drag on empty track space to draw a box; every item it touches is picked (Shift keeps the ones already picked).
function marquee(host) {
  host.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !e.target.closest(".ed-lane-track") || e.target.closest(".ed-item, .ed-clipvol, svg, button, input")) return;
    const x0 = e.clientX, y0 = e.clientY;
    const keep = e.shiftKey ? new Set(pickedItems().map((i) => i.id)) : new Set();
    let box = null, hits = new Set();
    host.setPointerCapture(e.pointerId);
    const move = (ev) => {
      if (!box && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
      if (!box) { box = el("div", { class: "ed-marquee" }); document.body.append(box); }
      const l = Math.min(x0, ev.clientX), t = Math.min(y0, ev.clientY), r = Math.max(x0, ev.clientX), b = Math.max(y0, ev.clientY);
      Object.assign(box.style, { left: `${l}px`, top: `${t}px`, width: `${r - l}px`, height: `${b - t}px` });
      hits = new Set(keep);
      for (const bar of host.querySelectorAll(".ed-item")) {
        const q = bar.getBoundingClientRect();
        const on = q.left < r && q.right > l && q.top < b && q.bottom > t;
        if (on) hits.add(Number(bar.dataset.id));
        bar.classList.toggle("on", on || keep.has(Number(bar.dataset.id)));
      }
    };
    const up = () => {
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerup", up);
      host.removeEventListener("pointercancel", up);
      box?.remove();
      if (!box) { if (!e.shiftKey && (ed.multi.size || ed.selected != null)) select(null); return; }   // a plain click on empty space puts everything down
      ed.multi = hits; ed.selected = hits.size === 1 ? [...hits][0] : null; ed.selClip = hits.size ? null : ed.selClip;
      ed.dirty = true;
      renderLanes(); renderProps();
      if (hits.size > 1) toast(`${hits.size} items picked: drag to move them, Delete removes them, Ctrl+D copies them`);
    };
    host.addEventListener("pointermove", move);
    host.addEventListener("pointerup", up);
    host.addEventListener("pointercancel", up);
  });
}

function syncClipVol(it) {
  const v = ed.dom.lanes.querySelector(`[data-vid="${it.id}"]`);
  if (v) { v.style.left = pct(it.start); v.style.width = pct(it.end - it.start); }
}

/// Drag a bar to move it in time. Its ends trim it: for a video or sound the
/// left end cuts off its beginning (like trimming a clip in a music app), the
/// right end its ending. A video dragged past its end loops; a sound stops.
/// Keyframes right on the item's bar: a diamond per key (drag to slide, right-click to delete); double-click the bar to key that moment.
/// A key at the very start/end of a bar would sit half outside it (the bar clips) and on the trim zone: keep its diamond fully inside.
const BAR_KEY_INSET = 7;
const barKeyLeft = (f) => `calc(${BAR_KEY_INSET}px + (100% - ${BAR_KEY_INSET * 2}px) * ${clamp(f, 0, 1).toFixed(4)})`;
function barKeys(bar, it) {
  const f = itemTrack(it);
  if (!f || !f.tr.manual || f.tr.on === false) return;
  bar.classList.add("keyed");
  const len = Math.max(0.1, it.end - it.start);
  keyTimes(f).forEach((t, i) => {
    if (t < it.start - 1e-6 || t > it.end + 1e-6) return;
    const b = el("i", { class: "ed-bar-key", role: "button", style: `left:${barKeyLeft((t - it.start) / len)}`, title: `Key ${i + 1} at ${t.toFixed(1)} s. Drag to slide, right-click to delete` });
    keyDrag(b, it, f, i, () => bar, (nt) => { b.style.left = barKeyLeft((nt - it.start) / len); });
    bar.append(b);
  });
  bar.addEventListener("dblclick", (e) => {
    const r = bar.getBoundingClientRect(), t = it.start + clamp((e.clientX - r.left) / (r.width || 1), 0, 1) * len;
    ed.selected = it.id; seek(t); addKeyHere(it);
    renderLanes();
  });
}
function barDrag(bar, it, track) {
  bar.addEventListener("contextmenu", (e) => itemMenu(e, it));
  bar.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    if (e.button !== 0) return; // right-click opens the menu instead
    if (e.shiftKey || e.ctrlKey || e.metaKey) {   // Shift/Ctrl+click adds or removes this one from the picked set
      const set = new Set(pickedItems().map((i) => i.id));
      if (!set.delete(it.id)) set.add(it.id);
      ed.multi = set; ed.selected = null; ed.dirty = true;
      renderLanes(); renderProps();
      return;
    }
    if (it.grp && !(ed.multi.size > 1 && ed.multi.has(it.id))) {   // a grouped item picks its whole group
      pickGroup(it); ed.dirty = true; renderProps();
      for (const b of document.querySelectorAll(".ed-item")) b.classList.toggle("on", ed.multi.has(Number(b.dataset.id)) || ed.selected === Number(b.dataset.id));
    }
    const inMulti = ed.multi.size > 1 && ed.multi.has(it.id);
    const wasSelected = !inMulti && ed.selected === it.id;
    const r = track.getBoundingClientRect();
    const secPerPx = 1 / ed.pps;
    const br = bar.getBoundingClientRect();
    const mode = e.clientX - br.left < 10 ? "start" : br.right - e.clientX < 10 ? "end" : "move";
    const x0 = e.clientX, s0 = it.start, e0 = it.end, o0 = it.offset || 0;
    const len = it.media?.info.duration;
    if (!inMulti && ed.selected !== it.id) { ed.multi.clear(); ed.selected = it.id; ed.dirty = true; renderProps(); bar.classList.add("on"); }
    bar.setPointerCapture(e.pointerId);
    // Moving drags everything stuck to it (and every box-selected item); edges magnet to neighbours and the playhead.
    const group = mode !== "move" ? [it] : inMulti ? [...new Set(pickedItems().flatMap(chainOf))] : chainOf(it);
    const orig = group.map((x) => [x, x.start, x.end]);
    const others = ed.items.filter((x) => x.kind === it.kind && x.lane === it.lane && !group.includes(x));
    const pins = snapPins(group);                         // cross-track: any item or clip edge, the playhead, 0 and the end
    const tol = SNAP_PX * secPerPx;
    const gs = Math.min(...orig.map((o) => o[1])), ge = Math.max(...orig.map((o) => o[2]));
    let snapped = false;
    // Dragging up or down onto another track of the same kind moves the whole group there.
    const y0 = e.clientY;
    let dropLane = null, dropEl = null;
    const laneUnder = (ev) => {
      for (const x of document.elementsFromPoint(ev.clientX, ev.clientY)) {
        const n = x.dataset?.laneN;
        if (n !== undefined && x.dataset.laneKind === it.kind && (Number(n) === -1) === !!it.cap) return x;
      }
      return null;
    };
    const move = (ev) => {
      if (!snapped) { snapped = true; snap(); }
      if (mode === "move" && !inMulti && Math.abs(ev.clientY - y0) > 4) {
        // The bar stays locked in its own track (it never floats over the picture or other tracks); the track under the pointer lights up as the drop target.
        const t = laneUnder(ev);
        if (t !== dropEl) {
          dropEl?.classList.remove("ed-lane-drop");
          dropEl = t && Number(t.dataset.laneN) !== it.lane ? t : null;
          dropEl?.classList.add("ed-lane-drop");
          dropLane = dropEl ? Number(dropEl.dataset.laneN) : null;
        }
      }
      const dt = (ev.clientX - x0) * secPerPx;
      if (mode === "move") {
        let d = clamp(dt, -gs, ed.total - ge);
        const m = clipSnapOn(ev.altKey) ? hmag(pins, [gs, ge], d, tol, SNAP_STEP, SNAP_STEP / 2) : { d, at: null };
        d = clamp(m.d, -gs, ed.total - ge);
        showSnap(m.at);
        for (const [x, s, en] of orig) { x.start = s + d; x.end = en + d; }
        for (const x of group) {
          const b = ed.dom.lanes.querySelector(`[data-id="${x.id}"]`);
          if (b) { b.style.left = pct(x.start); b.style.width = pct(x.end - x.start); }
          syncClipVol(x);
        }
      } else if (mode === "start") {
        // Media: moving the start trims the front, so it can't go before the file's start.
        const lo = it.media ? Math.max(0, s0 - o0) : 0;
        const m = clipSnapOn(ev.altKey) ? hmag(pins, [s0 + dt], 0, tol, SNAP_STEP, SNAP_STEP / 2) : { d: s0 + dt, at: null };
        showSnap(m.at);
        it.start = clamp(m.d, lo, it.end - 0.2);
        if (it.media) it.offset = o0 + (it.start - s0);
      } else {
        const hi = it.kind === "audio" ? Math.min(ed.total, it.start + len - (it.offset || 0)) : ed.total;
        const m = clipSnapOn(ev.altKey) ? hmag(pins, [e0 + dt], 0, tol, SNAP_STEP, SNAP_STEP / 2) : { d: e0 + dt, at: null };
        showSnap(m.at);
        it.end = clamp(m.d, it.start + 0.2, hi);
      }
      bar.style.left = pct(it.start);
      bar.style.width = pct(it.end - it.start);
      syncClipVol(it);
      ed.dirty = true;
    };
    const up = () => {
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("pointerup", up);
      showSnap(null);
      dropEl?.classList.remove("ed-lane-drop");
      if (dropLane != null) {
        const taken = ed.items.some((x) => !group.includes(x) && own(x, it.kind, dropLane) && group.some((g) => x.start < g.end - 0.001 && x.end > g.start + 0.001));
        if (taken) toast("That spot on the other track is taken. Drop it where the track is free");
        else { for (const x of group) x.lane = dropLane; toast(`Moved to ${it.kind === "audio" ? audioLane(dropLane).name : `${KIND_NAME[it.kind]} track ${dropLane + 1}`}`); }
      }
      // Dropped touching another item: they stick together (Unstick in the panel undoes it).
      if (mode === "move" && snapped && !inMulti) {
        const first = group[0];
        const hit = others.find((x) => Math.abs(x.end - first.start) < 0.02);
        if (hit && !first.stuck) {
          const d = hit.end - first.start;
          for (const x of group) { x.start += d; x.end += d; }
          first.stuck = true;
        }
      }
      // A plain click on the item that is already picked puts it down again.
      if (wasSelected && !snapped && mode === "move") { ed.selected = null; ed.dirty = true; }
      if (inMulti && !snapped) { select(it.id); return; }   // a plain click inside a box selection picks just that one
      renderLanes();
      renderProps();
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", up);
  });
}

// ---------- the bay: images, videos, GIFs and sounds ----------
function renderBay() {
  const input = el("input", { type: "file", accept: "image/*,video/*,audio/*,.mp3,.wav,.m4a,.aac,.ogg,.opus,.flac,.wma,.mkv", multiple: true, hidden: true });
  input.addEventListener("change", () => { importFiles(input.files); input.value = ""; });
  const zone = el("div", { class: "ed-drop" },
    el("div", { class: "ed-drop-icon", text: "⇩" }),
    el("b", { text: "Drop files here" }),
    el("p", { class: "ed-note", text: "Images, videos, GIFs and sounds (MP3, WAV and more). Long videos and songs open a trimmer." }),
    el("div", { class: "ed-row" },
      el("button", { class: "btn", text: "Browse…", onclick: () => input.click() }),
      el("button", { class: "btn", text: "Editing Assets…", title: "Your saved memes, GIFs, images and sounds", onclick: openAssetsPopup })), input);
  zone.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); zone.classList.add("over"); } });
  zone.addEventListener("dragleave", () => zone.classList.remove("over"));
  zone.addEventListener("drop", (e) => { e.preventDefault(); zone.classList.remove("over"); importFiles(e.dataTransfer.files); });
  const list = el("div", { class: "ed-media" }, ed.media.filter((m) => !m.drawn).map((m) => {
    const kind = m.kind || "image";
    const tip = `${m.name}${m.info ? ` (${m.info.duration.toFixed(1)} s)` : ""}: drag onto the clip or ${KIND_NAME[kind].startsWith("A") ? "an" : "a"} ${KIND_NAME[kind]} track, or click to add it now`;
    const thumb = kind === "video"
      ? el("video", { src: fileSrc(m.info.proxy) + "#t=0.1", muted: true, preload: "metadata", draggable: "true", title: tip })
      : kind === "audio"
        ? el("div", { class: "ed-sound", draggable: "true", title: tip }, el("span", { text: "♪" }), el("small", { text: m.name }))
        : el("img", { src: m.src, alt: m.name, draggable: "true", title: tip });
    thumb.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/archy-media", String(m.id)); startDrag(m); });
    thumb.addEventListener("dragend", endDrag);
    thumb.addEventListener("click", () => place(m, 0, fitStart(m, ed.t)));
    return el("div", { class: `ed-thumb ${kind}` }, thumb,
      kind === "video" ? el("button", { class: "ed-thumb-trim ed-thumb-add", text: "+ Timeline", title: "Add as its own clip at the end of the timeline", onclick: () => addMediaClip(m) }) : null,
      el("button", { class: "ed-thumb-trim ed-thumb-save", text: "Save to assets", title: "Keep this in Editing Assets for other edits", onclick: () => saveToAssets(m) }),
      m.staged ? el("button", { class: "ed-thumb-trim", text: "Trim…", title: "Pick a different part", onclick: () => openTrimmer(m.staged, m.name) }) : null,
      el("button", { class: "ed-thumb-x", text: "×", "aria-label": `Remove ${m.name}`, onclick: () => { ed.media = ed.media.filter((x) => x !== m); renderBay(); } }));
  }));
  ed.dom.bay.replaceChildren(zone, list);
  renderImgList();
  renderDrawList();
  renderBgTab();
}

// ---------- BG-less: take the background off an image, video or GIF from the media bay ----------
/// What can lose its background: bay images, videos and GIFs (not sounds, not drawings).
const bgEligible = () => ed.media.filter((m) => !m.drawn && (m.kind === "video" || (m.kind || "image") === "image"));

function renderBgTab() {
  const box = ed.dom.bgBox;
  if (!box) return;
  const have = bgEligible();
  box.replaceChildren(
    el("div", { class: "ed-autohead col" }, el("b", { text: "Remove a background" }),
      el("p", { class: "ed-note", text: "Pick a picture, video or GIF from Media. Archy clears the colour around it (a green screen, a plain wall, a white page) and puts a see-through copy back in Media. The original stays." })),
    el("button", { class: "btn primary", text: "Choose from Media…", disabled: have.length ? null : "", onclick: () => openBgDialog() }),
    ...(have.length ? [] : [el("p", { class: "ed-note", text: "Nothing to clear yet. Add an image, video or GIF in the Media tab first." })]),
    el("p", { class: "ed-note", text: "Works best when the background is one flat colour. Everything runs on this computer." }));
}

function openBgDialog(first) {
  const items = bgEligible();
  if (!items.length) return toast("Add an image, video or GIF in Media first");
  let sel = first && items.includes(first) ? first : items[0];
  let color = null, tol = 0.3, soft = 0.3, shrink = 1, smooth = 2, holes = false, busy = false;
  let smart = true, modelOk = false, matte = null;   // smart = the cut-out net; off = the colour keyer
  const view = el("canvas", { class: "bg-view", title: "Click the picture to choose the colour to clear" });
  const note = el("p", { class: "ed-note", text: "" });
  const status = el("p", { class: "ed-note" });
  let pristine = null;                               // the chosen item's pixels, before clearing
  let fix = null, autoOut = null, undo = [], tool = null, brush = 18;   // hand touch-ups: the mask, the cleared picture under it, stroke history, "restore" | "erase" | null, brush size in preview px
  const swatch = el("span", { class: "bg-sw", title: "The colour that will be cleared" });
  const colorIn = el("input", { type: "color", class: "bg-color", "aria-label": "Colour to clear" });
  const hex = (c) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");

  /// Draws the cleared picture with the hand touch-ups on top.
  function show(cleared) {
    const { w, h, data } = pristine;
    autoOut = cleared;
    let out = cleared;
    if (fix && !Clips.fixEmpty(fix)) { out = new Uint8ClampedArray(cleared); Clips.applyFix(out, data, fix, w, h); }
    view.width = w; view.height = h;
    view.getContext("2d").putImageData(new ImageData(out, w, h), 0, 0);
  }
  function paint() {
    if (!pristine) return;
    const { w, h, data } = pristine;
    const work = new Uint8ClampedArray(data);
    if (smart) {
      view.width = w; view.height = h;
      if (matte) {
        const share = Clips.applyMatte(work, matte, w, h, { edge: 1 - soft, shrink, smooth }) / (w * h);
        note.textContent = share < 0.01 ? "Nothing was cleared: the AI sees no clear subject. Try the Colour method."
          : share > 0.97 ? "Almost everything went. Try the Colour method." : `${Math.round(share * 100)} % of the picture is cleared.`;
      } else note.textContent = modelOk ? "Finding the subject…" : "";
      show(work);
      return;
    }
    const r = Clips.removeBackground(work, w, h, { color, tol, soft, shrink, smooth, global: holes });
    swatch.style.background = colorIn.value = hex(r.color);
    view.width = w; view.height = h;
    show(work);
    const share = r.cleared / (w * h);
    note.textContent = share < 0.01 ? "Nothing matched. Click the picture on the colour you want gone, or raise “How much counts as background”."
      : share > 0.97 ? "Almost everything went. Lower “How much counts as background”." : `${Math.round(share * 100)} % of the picture is cleared.`;
  }
  async function load() {
    pristine = null; autoOut = null; fix = null; undo = []; status.textContent = "";
    const src = sel.kind === "video" ? sel.info.proxy : null;
    let source;
    if (src) {
      const v = el("video", { muted: true, preload: "auto", crossorigin: "anonymous" });
      v.src = fileSrc(src);
      await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = () => no(new Error("couldn't open that video")); });
      v.currentTime = Math.min(0.1, (v.duration || 1) / 2);
      await new Promise((ok) => { v.onseeked = ok; setTimeout(ok, 800); });
      source = [v, v.videoWidth, v.videoHeight];
    } else source = [sel.img, sel.img.naturalWidth, sel.img.naturalHeight];
    const k = Math.min(1, 560 / Math.max(source[1], source[2]));
    const w = Math.max(2, Math.round(source[1] * k)), h = Math.max(2, Math.round(source[2] * k));
    const c = el("canvas", { width: w, height: h }), g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(source[0], 0, 0, w, h);
    pristine = { w, h, data: g.getImageData(0, 0, w, h).data };
    fix = Clips.newFix(w, h); syncTouch(); setBrushNote();
    matte = null;
    paint();
    if (smart && modelOk) await getMatte();
  }
  /// Asks the cut-out net (in the app) which pixels of the preview are the subject.
  async function getMatte() {
    const mine = pristine;
    if (!mine) return;
    status.textContent = "Finding the subject…";
    try {
      const body = new Uint8Array(8 + mine.data.length);
      const dv = new DataView(body.buffer);
      dv.setUint32(0, mine.w, true); dv.setUint32(4, mine.h, true);
      body.set(mine.data, 8);
      const out = new Uint8Array(await invoke("bg_matte", body));
      if (pristine !== mine) return;
      matte = out; status.textContent = ""; paint();
    } catch (e) { if (pristine === mine) status.textContent = String(e.message || e); }
  }
  /// Makes sure the cut-out model is on this PC; downloads it (and says so) when it is not.
  async function ensureModel() {
    try { modelOk = !!(await invoke("captions_status")).bgcut; } catch { modelOk = false; }
    if (!modelOk) {
      const say = (f) => { status.textContent = `Downloading the cut-out model (about 4 MB, once)… ${Math.round(f * 100)} %`; };
      say(window.modelDl?.bgcut ?? 0);
      try {
        if (window.modelDl?.bgcut != null) {
          // Archy is already fetching it in the background: wait for that one
          await new Promise((ok, no) => {
            const f = (e) => {
              if (e.detail.id !== "bgcut") return;
              if (e.detail.step === "progress" || e.detail.step === "start") return say(e.detail.frac ?? 0);
              document.removeEventListener("model-dl", f);
              e.detail.step === "done" ? ok() : no(new Error(e.detail.error || "download failed"));
            };
            document.addEventListener("model-dl", f);
          });
        } else {
          const ch = new tauri.core.Channel();
          ch.onmessage = (m) => { if (m.step === "progress") say(m.frac); };
          await invoke("captions_download", { id: "bgcut", progress: ch });
        }
        modelOk = true; status.textContent = "";
        toast("The cut-out model is ready");
      } catch (e) {
        status.textContent = `Couldn't download the cut-out model (${String(e.message || e)}). Using the Colour method. Press Smart (AI) to try again.`;
        setMode(false);
        return;
      }
    }
    if (smart && pristine && !matte) getMatte();
  }
  const modeBtn = (label, hint, on) => el("button", { class: "btn", text: label, title: hint, onclick: () => { if (!busy) setMode(on); } });
  const smartBtn = modeBtn("Smart (AI)", "Finds the person or object itself, so it works on any background. The model downloads once (about 4 MB)", true);
  const colourBtn = modeBtn("Colour", "Clears one background colour. Fast, best on a flat colour or a green screen", false);
  const colourOnly = [];
  function setMode(on) {
    smart = on;
    smartBtn.setAttribute("aria-pressed", String(on)); colourBtn.setAttribute("aria-pressed", String(!on));
    smartBtn.classList.toggle("primary", on); colourBtn.classList.toggle("primary", !on);
    colourOnly.forEach((n) => { n.style.display = on ? "none" : ""; });
    if (on && !modelOk) ensureModel();
    else if (on && !matte && pristine) getMatte();
    else paint();
  }
  const reload = () => load().catch((e) => { status.textContent = String(e.message || e); });

  view.addEventListener("click", (e) => {
    if (!pristine || tool) return;
    const r = view.getBoundingClientRect();
    const x = clamp(Math.floor((e.clientX - r.left) / r.width * pristine.w), 0, pristine.w - 1);
    const y = clamp(Math.floor((e.clientY - r.top) / r.height * pristine.h), 0, pristine.h - 1);
    const i = (y * pristine.w + x) * 4;
    color = [pristine.data[i], pristine.data[i + 1], pristine.data[i + 2]];
    paint();
  });
  colorIn.addEventListener("input", () => { const v = colorIn.value; color = [1, 3, 5].map((o) => parseInt(v.slice(o, o + 2), 16)); paint(); });

  const grid = el("div", { class: "bg-pick" });
  const fillGrid = () => grid.replaceChildren(...items.map((m) => {
    const thumb = m.kind === "video"
      ? el("video", { src: fileSrc(m.info.proxy) + "#t=0.1", muted: true, preload: "metadata" })
      : el("img", { src: m.src, alt: m.name });
    return el("button", { class: "bg-item" + (m === sel ? " on" : ""), title: m.name, "aria-pressed": String(m === sel),
      onclick: () => { if (busy) return; sel = m; color = null; fillGrid(); reload(); } }, thumb, el("span", { text: m.name }));
  }));
  const sliders = [];
  const syncSliders = () => sliders.forEach((f) => f());
  const slider = (label, hint, get, set, max = 100, unit = "%") => {
    const out = el("span", { class: "ed-note ed-inline" });
    const r = el("input", { type: "range", min: "0", max: String(max), step: "1", value: String(Math.round(get() * (max === 100 ? 100 : 1))), "aria-label": label });
    const val = () => (max === 100 ? Math.round(get() * 100) : get());
    const show = () => { out.textContent = `${val()}${unit === "%" ? " %" : ""}`; };
    r.addEventListener("input", () => { set(max === 100 ? Number(r.value) / 100 : Number(r.value)); show(); paint(); });
    r.addEventListener("dblclick", () => { r.value = r.defaultValue; r.dispatchEvent(new Event("input")); });
    show();
    sliders.push(() => { r.value = String(val()); show(); });
    return el("label", { class: "bg-row", title: hint }, el("span", { text: label }), r, out);
  };
  const autoBtn = el("button", { class: "btn primary", text: "Auto find", title: "Archy picks the background colour and how much to clear", onclick: () => {
    if (!pristine) return;
    const k = Clips.autoKey(pristine.data, pristine.w, pristine.h, { global: holes });
    color = k.color; tol = k.tol; soft = k.soft;
    syncSliders(); paint();
    note.textContent += " Auto find picked these. Nudge the sliders if the edge isn't right.";
  } });
  const holesBox = el("input", { type: "checkbox" });
  holesBox.addEventListener("change", () => { holes = holesBox.checked; paint(); });
  const holesRow = el("label", { class: "ed-check", title: "Also clear the same colour inside the subject, like the gap between an arm and the body" }, holesBox, "Also clear gaps inside the picture");

  const touched = () => !!fix && !Clips.fixEmpty(fix);
  // ---- the brush: bring parts back or wipe parts out by hand ----
  const ring = el("i", { class: "bg-brush", hidden: "" });
  const stage = el("div", { class: "bg-stage" }, el("div", { class: "bg-wrap" }, view, ring));
  const toolBtn = (id, label, hint) => el("button", { class: "btn", text: label, title: hint, "aria-pressed": "false", onclick: () => setTool(tool === id ? null : id) });
  const restoreBtn = toolBtn("restore", "✎ Bring back", "Paint over a part the cut-out lost to bring it back. Works on pictures and videos");
  const eraseBtn = toolBtn("erase", "⌫ Erase", "Paint over a part that should not be there to wipe it out. Works on pictures and videos");
  const undoBtn = el("button", { class: "btn", text: "Undo stroke", title: "Take back the last brush stroke (Ctrl+Z)", disabled: "", onclick: () => undoStroke() });
  const clearFixBtn = el("button", { class: "btn", text: "Clear touch-ups", title: "Remove every brush stroke", disabled: "", onclick: () => { if (!touched()) return; undo.push(fix.data.slice()); fix.data.fill(0); syncTouch(); if (autoOut) show(autoOut); } });
  function syncTouch() { undoBtn.disabled = !undo.length; clearFixBtn.disabled = !touched(); }
  function setTool(t) {
    tool = t;
    restoreBtn.setAttribute("aria-pressed", String(t === "restore")); eraseBtn.setAttribute("aria-pressed", String(t === "erase"));
    restoreBtn.classList.toggle("primary", t === "restore"); eraseBtn.classList.toggle("primary", t === "erase");
    view.classList.toggle("brushing", !!t);
    ring.hidden = true;
    view.title = t ? "Drag to paint" : "Click the picture to choose the colour to clear";
  }
  function undoStroke() {
    if (!undo.length || !fix) return;
    fix.data.set(undo.pop()); syncTouch(); if (autoOut) show(autoOut);
  }
  const spot = (ev) => {
    const r = view.getBoundingClientRect();
    return { x: ((ev.clientX - r.left) / (r.width || 1)) * pristine.w, y: ((ev.clientY - r.top) / (r.height || 1)) * pristine.h, k: r.width / pristine.w };
  };
  const moveRing = (ev) => {
    if (!tool || !pristine) return;
    const p = spot(ev), d = brush * 2 * p.k, wr = view.parentElement.getBoundingClientRect();
    ring.hidden = false;
    ring.style.width = ring.style.height = `${d}px`;
    ring.style.left = `${ev.clientX - wr.left - d / 2}px`;
    ring.style.top = `${ev.clientY - wr.top - d / 2}px`;
  };
  let stroke = null, strokeFrame = 0;
  view.addEventListener("pointerdown", (e) => {
    if (!tool || !pristine || !autoOut || e.button !== 0) return;
    e.preventDefault();
    view.setPointerCapture(e.pointerId);
    undo.push(fix.data.slice()); if (undo.length > 30) undo.shift();
    const p = spot(e);
    stroke = { x: p.x, y: p.y };
    Clips.stampFix(fix, p.x, p.y, brush, tool, 0.35);
    show(autoOut); syncTouch();
  });
  view.addEventListener("pointermove", (e) => {
    moveRing(e);
    if (!stroke) return;
    const p = spot(e);
    Clips.strokeFix(fix, stroke.x, stroke.y, p.x, p.y, brush, tool, 0.35);
    stroke = { x: p.x, y: p.y };
    if (!strokeFrame) strokeFrame = requestAnimationFrame(() => { strokeFrame = 0; if (autoOut) show(autoOut); });
  });
  const endStroke = () => { if (!stroke) return; stroke = null; if (autoOut) show(autoOut); syncTouch(); };
  view.addEventListener("pointerup", endStroke); view.addEventListener("pointercancel", endStroke);
  view.addEventListener("pointerleave", () => { ring.hidden = true; });
  const brushOut = el("span", { class: "ed-note ed-inline", text: String(brush) });
  const brushIn = el("input", { type: "range", min: "2", max: "60", step: "1", value: String(brush), "aria-label": "Brush size" });
  brushIn.addEventListener("input", () => { brush = Number(brushIn.value); brushOut.textContent = String(brush); });
  const brushRow = el("label", { class: "bg-row", title: "How wide the brush is" }, el("span", { text: "Brush size" }), brushIn, brushOut);
  const brushNote = el("p", { class: "ed-note" });
  const setBrushNote = () => { brushNote.textContent = sel.kind === "video" ? "Brush: paint a part back that the cut-out lost, or wipe out a leftover. For a video the touch-up is one fixed area, kept on every frame of the clip, so it suits a subject that stays about where it is." : "Brush: paint a part back that the cut-out lost, or wipe out a leftover. Strokes stay when you change the sliders."; };
  const touchRow = el("div", { class: "ed-row" }, el("span", { text: "Touch up" }), restoreBtn, eraseBtn, undoBtn, clearFixBtn);

  const cOnly = (n) => { colourOnly.push(n); return n; };
  const close = () => back.remove();
  const go = el("button", { class: "btn primary", text: "Remove background", onclick: async () => {
    if (busy || !pristine) return;
    if (smart && !matte) { status.textContent = modelOk ? "Still finding the subject…" : "The cut-out model isn't ready yet"; return; }
    busy = true; go.disabled = true;
    status.textContent = sel.kind === "video" ? "Clearing the background (a video takes a little while)…" : "Clearing the background…";
    try {
      const base = sel.name.replace(/\.[a-z0-9]{1,5}$/i, "");
      if (sel.kind === "video") {
        let off = null;
        if (smart) off = await tauri.event.listen("bg-progress", (e) => { status.textContent = `Clearing the background… ${Math.round(e.payload * 100)} %`; });
        let info;
        try { info = await invoke("remove_video_bg", { path: sel.info.path, color, tol, soft, shrink, smooth, holes, smart, ...(touched() ? { fix: Clips.fixToBase64(fix), fixW: fix.w, fixH: fix.h } : {}) }); } finally { off?.(); }
        if (!ed) return;
        ed.media.push({ id: nextId++, kind: "video", name: `${base} (no background)`, info });
      } else {
        const out = await bgImage(sel.img, { color, tol, soft, shrink: shrink * 4, smooth: smooth * 4, global: holes, smart, edge: 1 - soft, fix: touched() ? fix : null });
        if (!ed) return;
        ed.media.push({ id: nextId++, kind: "image", name: `${base} (no background).png`, src: out.src, img: out.img });
      }
      renderBay(); ed.dom.showTab("left", "media");
      toast(`${sel.name} now has no background: it's in Media`);
      close();
    } catch (e) { status.textContent = String(e.message || e); busy = false; go.disabled = false; }
  } });

  const box = el("div", { class: "trim-box bg-box", role: "dialog", "aria-modal": "true", "aria-label": "Remove a background" },
    el("h3", { text: "Remove a background" }),
    el("p", { class: "ed-note", text: "1. Pick the item from Media.  2. Click the picture on the colour to clear (or leave it on automatic).  3. Press Remove background." }),
    grid,
    stage,
    el("div", { class: "bg-ctl" },
      el("div", { class: "ed-row" }, el("span", { text: "Method" }), smartBtn, colourBtn),
      cOnly(el("div", { class: "ed-row" }, el("span", { text: "Colour to clear" }), swatch, colorIn, autoBtn,
        el("button", { class: "btn", text: "From the edges", title: "Use the colour along the picture's border", onclick: () => { color = null; paint(); } }))),
      cOnly(slider("How much counts as background", "Higher clears colours that are further from the background colour", () => tol, (v) => { tol = v; })),
      slider("Edge softness", "Higher fades the edge instead of cutting it hard", () => soft, (v) => { soft = v; }),
      slider("Trim the edge", "Eats this many pixels off the subject's outline to lose a coloured fringe", () => shrink, (v) => { shrink = v; }, 6, "px"),
      slider("Smooth the edge", "Blurs the outline so it isn't jagged", () => smooth, (v) => { smooth = v; }, 6, "px"),
      cOnly(holesRow), touchRow, brushRow,
      brushNote,
      note,
      ...(sel.kind === "video" ? [el("p", { class: "ed-note", text: "Smart (AI) finds the subject in every frame, so it needs no flat background; it takes longer than Colour. Colour: a video is cleared frame by frame the way the picture above is: it follows a wall that shades from dark to light and stops at the subject's edge. It is saved at up to 1280 px and 30 frames a second. Turn on “Also clear gaps” only if the colour shows through the subject." })] : []),
      status),
    el("div", { class: "ed-row trim-actions" }, el("button", { class: "btn", text: "Cancel", onclick: close }), go));
  const back = el("div", { class: "trim-back" }, box);
  back.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !busy) { e.stopPropagation(); close(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !busy) { e.preventDefault(); e.stopPropagation(); undoStroke(); }
  });
  $("#editor").append(back);
  fillGrid();
  setMode(true);
  reload();
}

/// The cut-out net's matte for the picture on canvas `c`, one byte per pixel at the canvas's full size.
async function fullMatte(c, w, h) {
  const k = Math.min(1, 1024 / Math.max(w, h));
  const sw = Math.max(2, Math.round(w * k)), sh = Math.max(2, Math.round(h * k));
  const small = el("canvas", { width: sw, height: sh }), sg = small.getContext("2d", { willReadFrequently: true });
  sg.drawImage(c, 0, 0, sw, sh);
  const rgba = sg.getImageData(0, 0, sw, sh).data;
  const body = new Uint8Array(8 + rgba.length);
  const dv = new DataView(body.buffer);
  dv.setUint32(0, sw, true); dv.setUint32(4, sh, true);
  body.set(rgba, 8);
  const m = new Uint8Array(await invoke("bg_matte", body));
  const gray = new Uint8ClampedArray(sw * sh * 4);
  for (let i = 0; i < m.length; i++) gray.set([m[i], m[i], m[i], 255], i * 4);
  sg.putImageData(new ImageData(gray, sw, sh), 0, 0);
  const big = el("canvas", { width: w, height: h }), bg = big.getContext("2d", { willReadFrequently: true });
  bg.imageSmoothingQuality = "high";
  bg.drawImage(small, 0, 0, w, h);
  const up = bg.getImageData(0, 0, w, h).data, out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = up[i * 4];
  return out;
}

/// A full-size PNG of `img` with its background cleared.
async function bgImage(img, opt) {
  const k = Math.min(1, 4096 / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(2, Math.round(img.naturalWidth * k)), h = Math.max(2, Math.round(img.naturalHeight * k));
  const c = el("canvas", { width: w, height: h }), g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(img, 0, 0, w, h);
  const px = g.getImageData(0, 0, w, h);
  const orig = opt.fix ? new Uint8ClampedArray(px.data) : null;
  if (opt.smart) Clips.applyMatte(px.data, await fullMatte(c, w, h), w, h, opt);
  else Clips.removeBackground(px.data, w, h, opt);
  if (opt.fix) Clips.applyFix(px.data, orig, opt.fix, w, h);
  g.putImageData(px, 0, 0);
  const src = c.toDataURL("image/png");
  const out = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error("couldn't make the picture")); i.src = src; });
  return { src, img: out };
}

// ---------- Editing Assets: pick from the library / keep bay items in it ----------
function openAssetsPopup() {
  if (!window.Assets) return toast("Editing Assets isn't available");
  window.Assets.openPopup({ onUse: useAsset });
}

/// Brings a library asset into the edit. mode: "add" (bay + timeline), "trim" (video: trimmer if long), "bay" (bay only).
async function useAsset(a, mode) {
  const onTimeline = mode !== "bay";
  try {
    if (a.kind === "image") {
      const blob = await (await fetch(fileSrc(a.path))).blob();
      const src = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(new Error("can't read the image")); r.readAsDataURL(blob); });
      const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error(`${a.name} can't be opened`)); i.src = src; });
      if (!ed) return;
      const m = { id: nextId++, kind: "image", name: a.name, src, img };
      ed.media.push(m); renderBay();
      if (onTimeline) place(m, 0, ed.t);
      return;
    }
    toast(`Adding ${a.name}…`);
    const staged = await invoke("assets_stage", { path: a.path });
    if (!ed) return;
    if (staged.kind !== "audio") staged.limit = Math.min(staged.limit, ed.total);
    if (staged.duration > staged.limit + 0.5 && mode !== "bay") { openTrimmer(staged, a.name); return; }
    await finishMedia(staged, a.name, 0, Math.min(staged.duration, staged.kind === "audio" ? staged.duration : staged.limit));
    const m = ed?.media[ed.media.length - 1];
    if (!m || !onTimeline) return;
    if (m.kind === "video" && a.kind === "video") addMediaClip(m); else place(m, 0, fitStart(m, ed.t));
  } catch (e) { toast(String(e)); }
}

/// Copies a bay item into Editing Assets (images are sent from the page, videos and sounds from their stored file).
async function saveToAssets(m) {
  try {
    const kind = m.kind || "image";
    if (kind === "image") {
      const blob = await (await fetch(m.src)).blob();
      const ext = (blob.type.split("/")[1] || "png").replace("jpeg", "jpg");
      const name = /\.(png|jpe?g|webp|bmp|gif)$/i.test(m.name) ? m.name : `${m.name || "image"}.${ext}`;
      await window.Assets.sendFile(new File([blob], name, { type: blob.type }), "");
    } else {
      const base = m.name.replace(/[\\/:*?"<>|]/g, "_");
      const ext = (m.info.path.match(/\.[^.\/]+$/) || [""])[0];
      await invoke("assets_save_from", { path: m.info.path, name: /\.[a-z0-9]+$/i.test(base) ? base : base + ext, category: null });
    }
    toast(`${m.name} saved to Editing Assets`);
  } catch (e) { toast(String(e)); }
}

/// The Images tab shows only the bay's images (videos and sounds stay in Media).
function renderImgList() {
  const box = ed.dom.imgList;
  if (!box) return;
  const imgs = ed.media.filter((m) => (m.kind || "image") === "image" && !m.drawn);
  box.replaceChildren(...(imgs.length ? imgs.map((m) => {
    const img = el("img", { src: m.src, alt: m.name, draggable: "true", title: `${m.name}: hover to see it on this frame, drag it onto the picture or an Image track, or click to add it now`, tabindex: "0" });
    img.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/archy-media", String(m.id)); setGhost(null); startDrag(m); });
    img.addEventListener("dragend", endDrag);
    tryOn(img, () => ghostImage(m.img, m.name), () => place(m, 0, ed.t));
    return el("div", { class: "ed-thumb image" }, img);
  }) : [el("p", { class: "ed-note", text: "No images yet. Add one above, or drop files on the editor." })]));
}

/// The Draw tab: open the board, and keep every drawing apart from Media.
function renderDrawList() {
  const box = ed.dom.drawBox;
  if (!box) return;
  const list = ed.media.filter((m) => m.drawn);
  box.replaceChildren(
    el("div", { class: "ed-row" }, el("button", { class: "btn primary", text: "Draw on this frame", title: "Draw arrows, circles, boxes, lines or freehand on the paused frame", onclick: openDraw })),
    el("p", { class: "ed-note", text: "Pause on a frame, draw over it, then add it to the clip. Your drawings are kept here, apart from Media. Click one to add it again." }),
    el("b", { text: "Your drawings" }),
    el("div", { class: "ed-media ed-imglist" }, list.length ? list.map((m) => {
      const img = el("img", { src: m.src, alt: m.name, draggable: "true", title: `${m.name}: drag it onto the picture, or click to add it now` });
      img.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/archy-media", String(m.id)); startDrag(m); });
      img.addEventListener("dragend", endDrag);
      img.addEventListener("click", () => { place(m, 0, ed.t); const it = selectedItem(); if (it) it.w = 1; });
      return el("div", { class: "ed-thumb image" }, img,
        el("button", { class: "ed-thumb-x", text: "×", "aria-label": `Remove ${m.name}`, onclick: () => { ed.media = ed.media.filter((x) => x !== m); renderBay(); } }));
    }) : [el("p", { class: "ed-note", text: "No drawings yet." })]));
}

/// What a clip needs to know about a bay video.
function clipMedia(m) {
  return m && m.kind === "video" ? { id: m.id, path: m.info.path, info: m.info, name: m.name } : null;
}

/// Puts a bay video on the main track as its own clip, after everything already there.
function addMediaClip(m, at) {
  const media = clipMedia(m);
  if (!media) return;
  snap();
  const len = m.info.duration;
  const id = ed.nextClipId++;
  ed.clips.push({ id, media, name: m.name, in: 0, out: len, mediaLen: len, start: at ?? ed.total, speed: 1, zoom: 1, fit: "fit", vol: 100, mute: false, tr: null });
  if (at != null) Clips.fixOverlap(ed.clips, id);
  ed.dirty = true;
  clipsChanged();
  selectClip(ed.clips[ed.clips.length - 1].id);
  toast(`${m.name} added to the timeline`);
}

const SOUND_EXT = /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|wma|aiff?)$/i;

/// Videos, GIFs and sounds: stored by Archy; long ones open the trimmer first.
async function importMedia(f) {
  toast(`Adding ${f.name}…`);
  try {
    const bytes = await f.arrayBuffer();
    const staged = await invoke("stage_media", bytes, { headers: { "x-name": encodeURIComponent(f.name) } });
    if (!ed) return;
    // An added video or GIF can't be longer than the clip itself.
    if (staged.kind !== "audio") staged.limit = Math.min(staged.limit, ed.total);
    if (staged.duration > staged.limit + 0.5) openTrimmer(staged, f.name);
    else await finishMedia(staged, f.name, 0, staged.duration);
  } catch (e) { toast(String(e)); }
}

async function finishMedia(staged, name, start, end) {
  const info = await invoke("finish_media", { path: staged.path, start, end });
  if (!ed) return;
  const cut = start > 0.05 || end < staged.duration - 0.05;
  ed.media.push({ id: nextId++, kind: info.kind === "audio" ? "audio" : "video", name: cut ? `${name} (${fmt(start)}–${fmt(end)})` : name, info, staged });
  renderBay();
  toast(`${name} added: drag it onto the clip or a track`);
}

function importFiles(files) {
  for (const f of files) {
    if (f.type.startsWith("video/") || f.type.startsWith("audio/") || f.type === "image/gif" || SOUND_EXT.test(f.name) || /\.mkv$/i.test(f.name)) { importMedia(f); continue; }
    if (!f.type.startsWith("image/")) { toast(`${f.name} isn't an image, video, GIF or sound`); continue; }
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        if (!ed) return;
        ed.media.push({ id: nextId++, kind: "image", name: f.name, src: reader.result, img });
        renderBay();
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(f);
  }
}

/// Lets something from the bay (or files from Explorer) be dropped on `target`.
/// `accepts` (optional) is the bay kind this target takes; a marker line + label shows where it lands.
function dropTarget(target, place, accepts, label) {
  const mark = el("div", { class: "ed-dropmark" }, el("span"));
  target.append(mark);
  const clearMark = () => { target.classList.remove("drop-over", "drop-bad"); mark.style.display = "none"; };
  clearMark();
  target.addEventListener("dragover", (e) => {
    if (!(e.dataTransfer.types.includes("text/archy-media") || e.dataTransfer.types.includes("Files"))) return;
    e.preventDefault();
    const bad = accepts && dragKind && dragKind !== accepts;
    target.classList.add("drop-over");
    target.classList.toggle("drop-bad", !!bad);
    const r = target.getBoundingClientRect();
    mark.style.display = "block";
    mark.style.left = Math.max(0, Math.min(r.width, e.clientX - r.left)) + "px";
    mark.firstChild.textContent = bad ? `${label || "This"} can't take ${KIND_HINT[dragKind] || "that"}` : `Drop here: ${label || "add"}` + (accepts ? ` · ${fmt(Math.max(0, (e.clientX - r.left) / ed.pps))}` : "");
  });
  target.addEventListener("dragleave", (e) => { if (!target.contains(e.relatedTarget)) clearMark(); });
  target.addEventListener("drop", (e) => {
    clearMark();
    e.preventDefault();
    e.stopPropagation();
    endDrag();
    hideDropAll();
    const id = Number(e.dataTransfer.getData("text/archy-media"));
    const m = ed.media.find((x) => x.id === id);
    if (m) place(m, e);
    else if (e.dataTransfer.files.length) importFiles(e.dataTransfer.files);
  });
}

/// Kind of the bay item being dragged ("image" | "video" | "audio"), so every drop zone can light up or refuse it.
let dragKind = null;
function startDrag(m) {
  dragKind = m.kind || "image";
  const root = document.getElementById("editor");
  root?.classList.add("dragging", `dragging-${dragKind}`);
}
function endDrag() {
  dragKind = null;
  const root = document.getElementById("editor");
  root?.classList.remove("dragging", "dragging-image", "dragging-video", "dragging-audio");
  root?.querySelectorAll(".drop-over,.drop-bad").forEach((n) => n.classList.remove("drop-over", "drop-bad"));
  root?.querySelectorAll(".ed-dropmark").forEach((n) => { n.style.display = "none"; });
}

// Dragging files from Explorer anywhere over the editor shows one big drop target.
let dragDepth = 0;
function hideDropAll() { dragDepth = 0; ed?.dom.dropAll?.classList.remove("show"); }
function dropAllSetup(box) {
  const overlay = el("div", { class: "ed-dropall" }, el("div", {}, el("div", { class: "ed-drop-icon", text: "⇩" }), el("b", { text: "Drop to add to your media" }),
    el("p", { class: "ed-note", text: "Images, videos, GIFs and sounds" })));
  ed.dom.dropAll = overlay;
  box.append(overlay);
  const files = (e) => e.dataTransfer?.types.includes("Files");
  box.addEventListener("dragenter", (e) => { if (files(e)) { dragDepth++; overlay.classList.add("show"); } });
  box.addEventListener("dragleave", (e) => { if (files(e) && --dragDepth <= 0) hideDropAll(); });
  overlay.addEventListener("dragover", (e) => e.preventDefault());
  overlay.addEventListener("drop", (e) => { e.preventDefault(); hideDropAll(); importFiles(e.dataTransfer.files); });
}

// ---------- the trimmer: pick the part of a long video or song ----------
function openTrimmer(staged, name) {
  const limit = staged.limit;
  const dur = staged.duration;
  let start = 0, end = Math.min(dur, limit);
  const isAudio = staged.kind === "audio";
  const player = el(isAudio ? "audio" : "video", { preload: "auto", playsinline: true });
  const useSrc = (p) => { player.src = fileSrc(p); };
  let fellBack = false;
  player.addEventListener("error", async () => {
    if (fellBack) return;
    fellBack = true;
    status.textContent = "Getting it ready…";
    try { useSrc(await invoke("trim_preview", { path: staged.path })); status.textContent = ""; }
    catch (e) { status.textContent = String(e); }
  });
  // GIFs can't play in a video element: go straight to the preview copy.
  if (staged.kind === "gif") player.dispatchEvent(new Event("error")); else useSrc(staged.path);

  const range = el("div", { class: "ed-range" });
  const hs = el("div", { class: "ed-handle", "aria-label": "Start", role: "slider", tabindex: "0" });
  const he = el("div", { class: "ed-handle", "aria-label": "End", role: "slider", tabindex: "0" });
  const head = el("div", { class: "ed-head" });
  const line = el("div", { class: "ed-timeline trim-line" }, range, hs, he, head);
  const info = el("span", { class: "ed-note ed-inline" });
  const status = el("p", { class: "ed-note" });
  const num = (get, set) => {
    const i = el("input", { class: "input ed-num", type: "number", step: "0.1", min: "0", max: dur.toFixed(1) });
    i.addEventListener("change", () => { set(Number(i.value) || 0); draw(); });
    i.sync = () => { i.value = get().toFixed(1); };
    return i;
  };
  // Keep the pick inside the file and no longer than the limit, moving the other end if needed.
  const setStart = (s) => { start = clamp(s, 0, dur - 0.2); if (end - start > limit) end = start + limit; if (end <= start) end = Math.min(dur, start + 0.2); };
  const setEnd = (s) => { end = clamp(s, 0.2, dur); if (end - start > limit) start = end - limit; if (start >= end) start = Math.max(0, end - 0.2); };
  const fromIn = num(() => start, setStart);
  const toIn = num(() => end, setEnd);
  const P = (s) => `${(s / dur) * 100}%`;
  function draw() {
    hs.style.left = P(start); he.style.left = P(end);
    range.style.left = P(start); range.style.width = P(end - start);
    info.textContent = `${(end - start).toFixed(1)} s of ${fmt(dur)} (up to ${limit.toFixed(1)} s)`;
    fromIn.sync(); toIn.sync();
  }
  let grab = null;
  line.addEventListener("pointerdown", (e) => {
    grab = e.target === hs ? "s" : e.target === he ? "e" : "seek";
    line.setPointerCapture(e.pointerId);
    drag(e);
  });
  const drag = (e) => {
    if (!grab) return;
    const r = line.getBoundingClientRect();
    const t = clamp((e.clientX - r.left) / r.width, 0, 1) * dur;
    if (grab === "s") { setStart(t); player.currentTime = start; }
    else if (grab === "e") { setEnd(t); player.currentTime = Math.max(start, end - 1); }
    else player.currentTime = t;
    draw();
  };
  line.addEventListener("pointermove", drag);
  line.addEventListener("pointerup", () => { grab = null; });
  let raf = 0;
  const follow = () => {
    head.style.left = P(player.currentTime || 0);
    if (playingSel && player.currentTime >= end) { player.pause(); playingSel = false; }
    raf = requestAnimationFrame(follow);
  };
  let playingSel = false;
  const playSel = el("button", { class: "btn", text: "Play selection", onclick: () => { player.currentTime = start; playingSel = true; player.play().catch(() => {}); } });
  const close = () => { cancelAnimationFrame(raf); player.pause(); player.removeAttribute("src"); player.load(); back.remove(); };
  const add = el("button", { class: "btn primary", text: "Add to media", onclick: async () => {
    add.disabled = true;
    status.textContent = "Cutting it out…";
    try { await finishMedia(staged, name, start, end); close(); }
    catch (e) { status.textContent = String(e); add.disabled = false; }
  } });
  const box = el("div", { class: "trim-box", role: "dialog", "aria-modal": "true", "aria-label": `Trim ${name}` },
    el("h3", { text: `Pick the part of ${name} to use` }),
    el("p", { class: "ed-note", text: dur > limit
      ? `It's ${fmt(dur)} long; ${isAudio ? "sounds" : "videos and GIFs"} can be up to ${limit.toFixed(1)} s (the length of the clip you're editing). Drag the blue handles (or type the times), then press Add.`
      : "Drag the blue handles (or type the times) to keep just the part you want." }),
    isAudio ? el("div", { class: "trim-sound" }, el("span", { text: "♪" }), player) : el("div", { class: "trim-video" }, player),
    line,
    el("div", { class: "ed-row" }, el("span", { text: "From" }), fromIn, el("span", { text: "to" }), toIn, el("span", { text: "s" }), info),
    status,
    el("div", { class: "ed-row trim-actions" }, playSel, el("button", { class: "btn", text: "Cancel", onclick: close }), add));
  if (isAudio) player.controls = true;
  const back = el("div", { class: "trim-back" }, box);
  back.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } });
  $("#editor").append(back);
  draw();
  raf = requestAnimationFrame(follow);
}

// ---------- B6: drawing tools (arrow, circle, box, line, freehand) -> an image ----------
function openDraw() {
  const W = 960, H = Math.round(W * ed.info.height / Math.max(1, ed.info.width));
  const cv = el("canvas", { class: "draw-canvas", width: W, height: H });
  const g = cv.getContext("2d");
  // The paused frame is the drawing board; only the strokes are saved, lined up with the frame exactly.
  if (!ed.dom.video.paused) ed.dom.video.pause();
  const bg = el("canvas", { class: "draw-bg", width: W, height: H });
  try { bg.getContext("2d").drawImage(ed.dom.video, 0, 0, W, H); } catch {}
  let tool = "arrow", color = "#FF3B30", thick = 8, shapes = [], cur = null, filled = false;
  const TOOLS = [["free", "Pen"], ["marker", "Highlighter"], ["arrow", "Arrow"], ["line", "Line"], ["circle", "Circle"], ["rect", "Box"]];
  const COLORS = ["#FF3B30", "#FFD60A", "#34C759", "#4D8DFF", "#FFFFFF", "#000000"];
  const paint = () => { g.clearRect(0, 0, W, H); [...shapes, cur].filter(Boolean).forEach(drawShape); };
  const drawShape = (s) => {
    g.strokeStyle = g.fillStyle = s.color; g.lineWidth = s.thick; g.lineCap = g.lineJoin = "round";
    const [a, b] = [s.pts[0], s.pts[s.pts.length - 1]];
    g.globalAlpha = s.tool === "marker" ? 0.4 : 1;
    if (s.tool === "marker") g.lineWidth = s.thick * 3;
    g.beginPath();
    if (s.tool === "free" || s.tool === "marker") { s.pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); g.stroke(); g.globalAlpha = 1; return; }
    if (s.tool === "rect") { g.rect(a[0], a[1], b[0] - a[0], b[1] - a[1]); s.filled ? g.fill() : g.stroke(); }
    else if (s.tool === "circle") { g.ellipse((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, Math.abs(b[0] - a[0]) / 2, Math.abs(b[1] - a[1]) / 2, 0, 0, Math.PI * 2); s.filled ? g.fill() : g.stroke(); }
    else {
      g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
      if (s.tool === "arrow") {
        const ang = Math.atan2(b[1] - a[1], b[0] - a[0]), len = s.thick * 3.5;
        g.beginPath(); g.moveTo(b[0], b[1]);
        g.lineTo(b[0] - len * Math.cos(ang - 0.45), b[1] - len * Math.sin(ang - 0.45));
        g.lineTo(b[0] - len * Math.cos(ang + 0.45), b[1] - len * Math.sin(ang + 0.45));
        g.closePath(); g.fill();
      }
    }
    g.globalAlpha = 1;
  };
  const at = (e) => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) * W / r.width, (e.clientY - r.top) * H / r.height]; };
  cv.addEventListener("pointerdown", (e) => { cv.setPointerCapture(e.pointerId); cur = { tool, color, thick, filled, pts: [at(e), at(e)] }; paint(); });
  cv.addEventListener("pointermove", (e) => {
    if (!cur) return;
    if (tool === "free" || tool === "marker") cur.pts.push(at(e)); else cur.pts[1] = at(e);
    paint();
  });
  cv.addEventListener("pointerup", () => { if (cur) { shapes.push(cur); cur = null; paint(); } });
  const close = () => back.remove();
  const row = (items) => el("div", { class: "ed-row" }, items);
  const toolChips = el("div", { class: "chips ed-chips", role: "group", "aria-label": "Drawing tool" });
  const showTools = () => toolChips.replaceChildren(...TOOLS.map(([v, t]) => el("button", { class: "chip", "aria-pressed": String(v === tool), onclick: () => { tool = v; showTools(); } }, t)));
  showTools();
  const colorChips = el("div", { class: "chips ed-chips", role: "group", "aria-label": "Colour" });
  const showColors = () => colorChips.replaceChildren(...COLORS.map((c) => el("button", { class: "chip", "aria-pressed": String(c === color), "aria-label": c, style: `background:${c};min-width:28px;min-height:28px`, onclick: () => { color = c; showColors(); } })),
    (() => { const pk = el("input", { type: "color", class: "ed-colorpick", "aria-label": "Pick any colour", value: /^#[0-9a-f]{6}$/i.test(color) ? color : "#ff3b30" });
      pk.addEventListener("input", () => { color = pk.value; }); return pk; })());
  showColors();
  const fill = el("input", { type: "checkbox", "aria-label": "Fill circles and boxes" });
  fill.addEventListener("change", () => { filled = fill.checked; });
  const slider = el("input", { type: "range", min: "2", max: "30", value: String(thick), "aria-label": "Thickness" });
  slider.addEventListener("input", () => { thick = Number(slider.value); });
  const add = el("button", { class: "btn primary", text: "Add to clip", onclick: () => {
    if (!shapes.length) { toast("Draw something first"); return; }
    const url = cv.toDataURL("image/png"), img = new Image();
    img.onload = () => {
      if (!ed) return;
      const n = ed.media.filter((m) => m.drawn).length + 1;
      const m = { id: nextId++, kind: "image", drawn: true, name: `Drawing ${n}`, src: url, img };
      ed.media.push(m);
      addImage(m, 0, ed.t, [0.5, 0.5]);
      const it = selectedItem(); if (it) it.w = 1;
      renderBay();
      close();
    };
    img.src = url;
  } });
  const box = el("div", { class: "trim-box", role: "dialog", "aria-modal": "true", "aria-label": "Draw" },
    el("h3", { text: "Draw on the clip" }),
    el("div", { class: "draw-wrap" }, bg, cv),
    row([toolChips]), row([colorChips, el("label", { class: "ed-note" }, fill, " Filled")]), row([el("span", { text: "Thickness" }), slider]),
    el("div", { class: "ed-row trim-actions" },
      el("button", { class: "btn", text: "Undo", onclick: () => { shapes.pop(); paint(); } }),
      el("button", { class: "btn", text: "Clear", onclick: () => { shapes = []; paint(); } }),
      el("button", { class: "btn", text: "Cancel", onclick: close }), add));
  const back = el("div", { class: "trim-back" }, box);
  back.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } });
  $("#editor").append(back);
}

// ---------- properties of the selected item ----------
function chipGroup(label, options, current, pick) {
  return el("div", { class: "chips ed-chips", role: "group", "aria-label": label },
    options.map(([value, text, style]) => el("button", {
      class: "chip", "aria-pressed": String(value === current), style: style || null,
      onclick: () => { pick(value); ed.dirty = true; renderProps(); },
    }, text)));
}

// ---------- your own fonts and text styles ----------
/// Fonts the user added: [{ file, name, weight, variable }], copies kept by the app (src/fonts.rs). `file` is also the family name they are drawn with.
let userFonts = [];
let userFontsReady = null;
const BOLD_FROM = 600;                                           // a font this heavy is not thickened again by "Bold"
const isUserFont = (family) => /^font .+\.(ttf|otf)$/i.test(family);
async function loadUserFont(f) {
  const face = new FontFace(f.file, await invoke("fonts_read", { file: f.file }), { weight: f.variable || f.weight >= BOLD_FROM ? "1 1000" : "400" });
  await face.load();
  document.fonts.add(face);
  f.face = face;
}
/// Loads the added fonts, once per run. One that will not load is left out of the list.
function loadUserFonts() {
  return (userFontsReady ??= (async () => {
    const all = await invoke("fonts_list");
    const got = await Promise.allSettled(all.map(loadUserFont));
    userFonts = all.filter((_, i) => got[i].status === "fulfilled");
    if (ed) { ed.dirty = true; ed.lastT = -1; if (userFonts.length) renderProps(); }
  })().catch((e) => { userFontsReady = null; toast(`Couldn't load your fonts: ${e?.message || e}`); }));
}
/// Waits until every font the texts use can be drawn, so nothing is saved in a stand-in font.
async function fontsReady(items) {
  await loadUserFonts();
  const texts = items.filter((it) => it.kind === "text");
  await Promise.all(texts.map((it) => document.fonts.load(textFont(it, 100), it.text || "A").catch(() => {})));
}
document.fonts.addEventListener("loadingdone", () => { if (ed) { ed.dirty = true; ed.lastT = -1; } });

async function addFonts(files) {
  const added = [], failed = [];
  for (const file of files) {
    let f = null;
    try {
      f = await invoke("fonts_add", await file.arrayBuffer(), { headers: { "x-name": encodeURIComponent(file.name) } });
      if (!userFonts.some((x) => x.file === f.file)) {
        await loadUserFont(f);
        userFonts = [...userFonts, f].sort((a, b) => a.name.localeCompare(b.name));
      }
      added.push(f);
    } catch (e) {
      // Saved but the window cannot draw it: do not keep it.
      if (f) await invoke("fonts_remove", { file: f.file }).catch(() => {});
      failed.push(f ? `${file.name}: this font is damaged and can't be used` : `${file.name}: ${e?.message || e}`);
    }
  }
  const done = !added.length ? [] : [added.length === 1 ? `Added ${added[0].name}` : `Added ${added.length} fonts`];
  if (added.length || failed.length) toast([...done, ...failed].join(". "));   // one message: a second would cover the first
  return added;
}
async function removeFont(f) {
  if (ed && (ed.items.some((it) => it.font === f.file) || ed.cap.spk.some((sp) => sp.font === f.file))) { toast(`${f.name} is used in this edit. Give those texts another font first`); return false; }
  try { await invoke("fonts_remove", { file: f.file }); } catch (e) { toast(String(e)); return false; }
  document.fonts.delete(f.face);
  userFonts = userFonts.filter((x) => x !== f);
  return true;
}

const STYLES_KEY = "archy.editor.textStyles";
const myStyles = () => { try { return Clips.readStyles(JSON.parse(localStorage.getItem(STYLES_KEY))); } catch { return []; } };
const keepStyles = (list) => localStorage.setItem(STYLES_KEY, JSON.stringify(list));
/// How a text style looks on a button.
const styleCss = (st) => `font-family:"${st.font}";color:${st.color}${st.outline ? `;-webkit-text-stroke:1px ${st.outlineColor || "#000"}` : ""}${st.bg ? `;background:${st.bg}` : ""}${st.italic ? ";font-style:italic" : ""}${st.bold === false ? ";font-weight:400" : ""}${st.shadow ? ";text-shadow:1px 1px 3px #000" : ""}${st.spacing ? `;letter-spacing:${Math.min(3, st.spacing * 10)}px` : ""}`;
/// "My styles" for the selected text: put a saved look on it, save its look, remove one.
function stylesRow(it) {
  const list = myStyles();
  const name = el("input", { class: "ed-num ed-stname", maxlength: "24", placeholder: "Name this style", "aria-label": "Name for the new style" });
  const save = () => {
    const next = Clips.putStyle(myStyles(), name.value, Clips.textStyleOf(it));
    if (!next) { toast(`You have ${Clips.MAX_STYLES} styles already. Remove one first`); return; }
    keepStyles(next); toast("Style saved. It is also in the Text tab"); renderTools(); renderProps();
  };
  name.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") save(); });
  return el("div", { class: "ed-styles" },
    el("div", { class: "t2", text: "My styles" }),
    list.length ? el("div", { class: "chips ed-chips", role: "group", "aria-label": "My styles" }, list.map((s) => el("span", { class: "ed-fontrow" },
      el("button", { class: "chip ed-stchip", style: styleCss(s.st), title: `Give this text the look "${s.name}"`, text: s.name,
        onclick: () => { snap(); Object.assign(it, s.st); if (it.cap) it.own = true; ed.dirty = true; renderProps(); } }),
      el("button", { class: "ed-star", "aria-label": `Remove style ${s.name}`, title: "Remove this style", text: "×",
        onclick: () => { keepStyles(myStyles().filter((x) => x.name !== s.name)); renderTools(); renderProps(); } }))))
      : el("p", { class: "ed-note", text: "Save this text's font, size, colours and outline, then use them again on any clip." }),
    el("div", { class: "ed-row" }, name, el("button", { class: "btn", text: "Save style", onclick: save })));
}

/// Fonts you starred (kept on this PC): they sit first in every font list.
const FAV_FONTS_KEY = "archy.editor.favFonts";
const favFonts = () => { try { const v = JSON.parse(localStorage.getItem(FAV_FONTS_KEY)); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
const RECENT_FONTS_KEY = "archy.editor.recentFonts";
const recentFonts = () => { try { const v = JSON.parse(localStorage.getItem(RECENT_FONTS_KEY)); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
let fontQuery = "", fontScroll = 0;
/// Every font by name, drawn in itself: search, stars, the recent ones, and your own font files.
function fontPicker(current, pick) {
  const list = el("div", { class: "chips ed-chips ed-fonts", role: "group", "aria-label": "Font" });
  list.addEventListener("scroll", () => { fontScroll = list.scrollTop; });
  const fill = (now = current) => {
    current = now;
    const favs = favFonts(), groups = Clips.fontGroups([["Your fonts", userFonts.map((u) => [u.file, u.name])], ["Gaming and captions", GAME_FONTS], ["Windows", FONTS]], favs, recentFonts(), fontQuery);
    const row = ([f, label]) => {
      const starred = favs.includes(f), mine = userFonts.find((u) => u.file === f), shown = mine ? mine.name : f;
      return el("span", { class: "ed-fontrow" },
        el("button", { class: "chip", "aria-pressed": String(f === current), style: `font-family:"${f}"`, title: mine ? "Your font" : label,
          onclick: () => { snap(); localStorage.setItem(RECENT_FONTS_KEY, JSON.stringify(Clips.recentWith(recentFonts(), f))); pick(f); ed.dirty = true; fill(f); renderProps(); } }, shown),
        el("button", { class: "ed-star" + (starred ? " on" : ""), "aria-pressed": String(starred), "aria-label": `${starred ? "Unstar" : "Star"} ${shown}`, title: starred ? "Remove from favourites" : "Keep near the top",
          onclick: () => { const now = favFonts(); localStorage.setItem(FAV_FONTS_KEY, JSON.stringify(starred ? now.filter((x) => x !== f) : [...now, f])); fill(); } }, starred ? "★" : "☆"),
        ...(mine ? [el("button", { class: "ed-star", "aria-label": `Remove ${shown}`, title: "Remove this font from Archy", text: "×", onclick: (e) => {
          const b = e.currentTarget;
          if (b.textContent === "×") { b.textContent = "Remove?"; b.addEventListener("blur", () => { b.textContent = "×"; }, { once: true }); return; }
          removeFont(mine).then((gone) => { if (gone) fill(); });
        } })] : []));
    };
    list.replaceChildren(...(groups.length ? groups.flatMap((g) => [el("div", { class: "ed-fontset", text: g.title }), ...g.rows.map(row)]) : [el("p", { class: "ed-note", text: "No font matches that." })]));
  };
  const q = el("input", { class: "ed-num ed-fontq", type: "search", placeholder: "Search fonts", "aria-label": "Search fonts", value: fontQuery });
  q.addEventListener("keydown", (e) => e.stopPropagation());
  q.addEventListener("input", () => { fontQuery = q.value; fill(); });
  fill();
  const at = fontScroll;
  requestAnimationFrame(() => { list.scrollTop = at; });          // stays where it was when the panel is drawn again
  const file = el("input", { type: "file", accept: ".ttf,.otf", multiple: true, hidden: true });
  file.addEventListener("change", async () => { const picked = [...file.files]; file.value = ""; if ((await addFonts(picked)).length && ed) { fontScroll = 0; list.scrollTop = 0; fill(); } });
  const lost = isUserFont(current) && !userFonts.some((u) => u.file === current);
  return el("div", { class: "ed-fontpick" },
    el("div", { class: "ed-row ed-fonthead" }, q, el("button", { class: "btn", text: "Add font", title: "Use your own .ttf or .otf font. Archy keeps a copy on this PC.", onclick: () => file.click() }), file),
    lost ? el("p", { class: "ed-note", text: "This text's font isn't on this PC, so a plain one is shown. Pick another or add the font again." }) : null, list);
}

/// A checkbox that writes through `set`.
function checkBox(label, value, set) {
  const b = el("input", { type: "checkbox" });
  b.checked = value;
  b.addEventListener("change", () => { set(b.checked); ed.dirty = true; });
  return el("label", { class: "ed-check" }, b, label);
}

/// "Bold" for a text; greyed out for a font that has only one weight.
function boldBox(it) {
  const box = checkBox("Bold", it.bold !== false, (v) => { it.bold = v; });
  const mine = userFonts.find((u) => u.file === it.font);
  if (ONE_WEIGHT.has(it.font) || (mine && !mine.variable && mine.weight >= BOLD_FROM)) { box.querySelector("input").disabled = true; box.title = "This font only comes in one thickness"; }
  return box;
}

/// Swatches plus a free colour picker. `none` adds a "no colour" swatch (for the background box).
function colorRow(label, value, set, none) {
  const hex = /^#[0-9a-f]{6}/i.test(value || "") ? value.slice(0, 7) : "#000000";
  const picker = el("input", { type: "color", class: "ed-colorpick", "aria-label": `${label}: pick any colour`, value: hex });
  picker.addEventListener("input", () => { set(picker.value); ed.dirty = true; });
  picker.addEventListener("change", () => renderProps());
  const swatch = (col) => el("button", {
    class: "ed-swatch", style: `background:${col}`, "aria-label": `${label} ${col}`, "aria-pressed": String(value === col),
    onclick: () => { set(col); ed.dirty = true; renderProps(); },
  });
  return el("div", { class: "ed-colorrow" }, el("span", { class: "ed-note", text: label }),
    el("div", { class: "ed-row", role: "group", "aria-label": label },
      ...(none ? [el("button", { class: "ed-swatch none", title: "No box", "aria-label": `${label}: none`, "aria-pressed": String(!value), onclick: () => { set(""); ed.dirty = true; renderProps(); } })] : []),
      COLORS.map(swatch), picker));
}

function timeInputs(it) {
  const changed = () => { ed.dirty = true; renderLanes(); renderProps(); };
  const num = (value, set) => {
    const input = el("input", { class: "input ed-num", type: "number", step: "0.1", min: "0", max: ed.total.toFixed(1), value: value.toFixed(1) });
    input.addEventListener("change", () => { set(Number(input.value) || 0); changed(); });
    return input;
  };
  const here = () => ed.t;
  return el("div", {},
    el("div", { class: "ed-row" },
      el("span", { text: "Show from" }), num(it.start, (v) => (it.start = clamp(v, 0, it.end - 0.2))),
      el("span", { text: "to" }), num(it.end, (v) => (it.end = clamp(v, it.start + 0.2, ed.total))),
      el("span", { class: "ed-note ed-inline", text: "seconds" })),
    el("div", { class: "ed-row" },
      el("button", { class: "btn", text: "Start at playhead", onclick: () => { it.start = Math.min(here(), it.end - 0.2); changed(); } }),
      el("button", { class: "btn", text: "End at playhead", onclick: () => { it.end = Math.max(here(), it.start + 0.2); changed(); } }),
      el("button", { class: "btn", text: "Whole clip", onclick: () => { it.start = 0; it.end = ed.total; changed(); } })));
}

/// A slider with a box to type the exact number in. `most` = the largest number the box takes when that is more than the slider reaches.
function sizeSlider(label, value, min, max, set, most = max) {
  const tidy = (v) => String(Math.round(v * 10) / 10);
  const range = el("input", { type: "range", min: String(min), max: String(max), step: "0.5", value: String(value), "aria-label": label });
  const box = el("input", { type: "number", class: "ed-num ed-exact", min: String(min), max: String(most), step: "0.5", value: tidy(value), "aria-label": `${label}: exact number`, title: `Type an exact number (${min} to ${most})` });
  let last = value;
  range.addEventListener("pointerdown", () => snap());   // one undo step per drag
  range.addEventListener("input", () => { last = Number(range.value); box.value = tidy(last); set(last); ed.dirty = true; });
  box.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") box.blur(); });
  box.addEventListener("change", () => {
    const v = box.value.trim() === "" ? NaN : Number(box.value);
    if (!Number.isFinite(v)) { box.value = tidy(last); return; }   // not a number: back to what it was
    snap();
    last = clamp(v, min, most); box.value = tidy(last); range.value = String(last); set(last); ed.dirty = true;
  });
  return el("div", { class: "ed-slider ed-row" }, el("span", { text: label }), range, box);
}

/// Slider with a number readout; `set` gets the value.
function numSlider(label, value, min, max, step, show, set, undo = false) {
  const out = el("span", { class: "ed-vol", text: show(value) });
  const range = el("input", { type: "range", min: String(min), max: String(max), step: String(step), value: String(value), "aria-label": label });
  if (undo) range.addEventListener("pointerdown", () => snap());   // one undo step per drag, for sliders whose setter does not snap itself
  range.addEventListener("input", () => { const v = Number(range.value); out.textContent = show(v); set(v); ed.dirty = true; });
  return el("div", { class: "ed-slider ed-row" }, el("span", { text: label }), range, out);
}

// ---------- picture look (brightness, contrast, colour, hue) ----------
const LOOK_PRESETS = [
  ["Original", {}], ["Vivid", { sat: 1.4, con: 1.1 }], ["Punchy", { con: 1.25, sat: 1.2 }], ["Bright", { bri: 1.2, con: 1.05 }],
  ["Muted", { sat: 0.6 }], ["Night", { bri: 0.75, con: 1.15, sat: 0.85 }], ["Mono", { sat: 0 }], ["Faded", { con: 0.85, bri: 1.1, sat: 0.8 }],
  ["Cinema", { con: 1.2, sat: 0.9, bri: 0.95, hue: -8 }], ["Warm", { hue: -14, sat: 1.15, bri: 1.05 }], ["Cool", { hue: 16, sat: 1.1, con: 1.05 }], ["Noir", { sat: 0, con: 1.4, bri: 0.9 }],
  ["Dream", { bri: 1.15, con: 0.9, sat: 1.3, hue: 6 }], ["Sunset", { hue: -22, sat: 1.4, con: 1.1 }], ["Neon", { sat: 1.9, con: 1.2, hue: 24 }], ["Retro", { sat: 0.7, con: 1.1, hue: -10, bri: 1.05 }],
  ["Crisp", { con: 1.3, sat: 1.1 }], ["Moody", { bri: 0.8, con: 1.25, sat: 0.7, hue: 10 }], ["Pop", { sat: 1.6, bri: 1.1 }], ["Ice", { hue: 30, sat: 0.8, bri: 1.1 }],
  ["Vignette", { vig: 0.6 }], ["Film", { con: 1.15, sat: 0.85, hue: -6, vig: 0.45 }], ["Teal & orange", { hue: 12, sat: 1.35, con: 1.15, vig: 0.3 }], ["Spotlit", { bri: 0.85, con: 1.2, vig: 0.85 }],
];

/// Set the clip's look (a whole new object, so copies of the clip never share it); a neutral look is dropped.
function setLook(c, patch) {
  const l = { ...Clips.lookOf(c), ...patch };
  if (Object.keys(Clips.LOOK_NEUTRAL).every((k) => Math.abs(l[k] - Clips.LOOK_NEUTRAL[k]) < 1e-6)) delete c.look; else c.look = l;
  ed.dirty = true; ed.lastT = -1; ed.fxKey = "";
}

/// A small still from the clip itself (the frame under the playhead), so each preset tile shows what it does to this footage.
/// Drawn onto a canvas per tile: the video is cross-origin, so its pixels can be shown but never exported as an image.
function lookStill() {
  const v = ed.dom.video;
  if (!v.videoWidth) return null;
  const W = 400; // wide enough to stay sharp on a high-density screen
  const cv = el("canvas", { width: W, height: Math.max(1, Math.round(W * v.videoHeight / v.videoWidth)), class: "ed-tile-still" });
  const cx = cv.getContext("2d");
  cx.imageSmoothingQuality = "high";
  cx.drawImage(v, 0, 0, cv.width, cv.height);
  return cv;
}

function lookPanel(c) {
  const l = Clips.lookOf(c);
  const frame = lookStill();
  const tileStill = () => { if (!frame) return null; const t = el("canvas", { width: frame.width, height: frame.height, class: "ed-tile-still" }); const x = t.getContext("2d"); x.imageSmoothingQuality = "high"; x.drawImage(frame, 0, 0); return t; };
  const slide = (label, key, min, max, step, show) => numSlider(label, l[key], min, max, step, show, (v) => setLook(c, { [key]: v }));
  const pct = (v) => `${Math.round(v * 100)}%`;
  const same = (p) => Object.entries({ ...Clips.LOOK_NEUTRAL, ...p }).every(([k, v]) => Math.abs(l[k] - v) < 1e-6);
  return el("div", {},
    el("p", { class: "ed-note", text: "Preview: pick a look (shown on a frame from this clip) or fine-tune it. Changes only this clip. Saved in the video too." }),
    el("div", { class: "ed-tiles" }, LOOK_PRESETS.map(([name, p]) => el("button", {
      class: "ed-tile" + (same(p) ? " on" : ""), "aria-pressed": String(same(p)), title: `${name} look`,
      onclick: () => { snap(); setLook(c, { ...Clips.LOOK_NEUTRAL, ...p }); renderProps(); },
    }, el("span", { class: "ed-tile-box", style: `filter:${Clips.lookCss({ look: { ...Clips.LOOK_NEUTRAL, ...p } }) || "none"};background:linear-gradient(135deg,#e8744f,#f2c14e 45%,#4d8dff)` }, tileStill()), el("small", { text: name })))),
    slide("Brightness", "bri", 0.2, 1.8, 0.02, pct),
    slide("Contrast", "con", 0.2, 1.8, 0.02, pct),
    slide("Saturation", "sat", 0, 2.5, 0.02, pct),
    slide("Hue", "hue", -180, 180, 1, (v) => `${Math.round(v)}°`),
    slide("Vignette", "vig", 0, 1, 0.02, (v) => (v ? pct(v) : "Off")),
    el("p", { class: "ed-note", text: "100% = as recorded. Saturation 0% is black and white." }),
    el("div", { class: "ed-row" },
      el("button", { class: "btn", text: "Reset", onclick: () => { snap(); delete c.look; ed.dirty = true; ed.lastT = -1; ed.fxKey = ""; renderProps(); } }),
      el("button", { class: "btn", text: "Use on every clip", title: "Copy this clip's look to every clip (a global look)", onclick: () => {
        snap();
        ed.clips.forEach((x) => { if (x !== c) { if (c.look) x.look = { ...c.look }; else delete x.look; } });
        ed.dirty = true; ed.lastT = -1; ed.fxKey = ""; toast("Look set on every clip");
      } })),
    el("p", { class: "ed-note", text: "Imported videos placed on top keep their own picture." }));
}

// ---------- automate: things that follow something on the video ----------
// A track (c.tracks, see clips.js) follows a box drawn on one frame. Items glued to it (it.trk = the track's id) move by how far the
// thing has moved since that frame, zoom included. Each track has an on/off switch; off, or no track, leaves items exactly where they are.
const ZERO_OFF = Object.freeze({ dx: 0, dy: 0 });
const BOX_MIN = 0.02;                                    // smallest box (share of the picture) the tracker gets
const TRK_EASE_LABEL = { linear: "Straight", in: "Ease in", out: "Ease out", inout: "Smooth", hold: "Jump" };
/// How far (fractions of the picture) a glued item has moved at timeline time t.
function followOff(it, t) {
  if (!it.trk) return ZERO_OFF;
  const c = Clips.clipAt(ed.clips, t, ed.selClip);
  if (!c || c.freeze) return ZERO_OFF;
  const s = Clips.toSource(c, clamp(t, c.start, Clips.clipEnd(c)));
  return Clips.followFor(c, it.trk, s);
}
/// Timeline times in [from, to] where the clips' zoom turns, so a glued item is sampled there and keeps up with a quick zoom.
function zoomTurns(from, to) {
  return ed.clips.filter((c) => !c.freeze && (Clips.hasAuto(c, "zoom") || Clips.hasAuto(c, "aim")))
    .flatMap((c) => Clips.zoomTimes(c, c.in, c.out).map((s) => Clips.toTimeline(c, s))).filter((t) => t > from && t < to);
}
/// Share of the picture height to the width, as the saved video has it (a y move in the keys is a share of the width).
const exportAspect = () => { const g = ed.dom && ed.dom.stage; return g && g.clientWidth ? g.clientHeight / g.clientWidth : 0.5625; };
/// A glued video's path for the export: [seconds, x shift, y shift] sampled while it shows (empty when it stays put).
function glideOf(it) {
  if (!it.trk || !followMoves(it)) return [];
  const len = it.end - it.start, step = Math.max(1 / FX_RATE, len / FX_MAX_KEYS), times = new Set(zoomTurns(it.start, it.end));
  for (let u = 0; u < len + step; u += step) times.add(it.start + Math.min(u, len));
  return [...times].sort((a, b) => a - b).map((t) => { const o = followOff(it, t); return [+t.toFixed(4), o.dx, o.dy]; });
}
/// Does the track of this item move it at all while it shows?
function followMoves(it) {
  const n = Math.max(2, Math.ceil((it.end - it.start) * 4));
  for (let k = 0; k <= n; k++) {
    const o = followOff(it, it.start + ((it.end - it.start) * k) / n);
    if (Math.abs(o.dx) > 1e-4 || Math.abs(o.dy) > 1e-4) return true;
  }
  return false;
}
/// The item as it is drawn at t: moved with its track.
function atFollow(it, t) {
  const o = followOff(it, t);
  return o.dx || o.dy ? { ...it, x: it.x + o.dx, y: it.y + o.dy } : it;
}
const trackClip = () => selectedClip() || curClip();
const newTrackId = () => 1 + Math.max(0, ...ed.clips.flatMap((c) => (c.tracks || []).map((x) => x.id)));
/// Every track of the project once (a split clip's halves share an id), with the clip that holds it.
function allTracks() {
  const seen = new Map();
  for (const c of ed.clips) for (const tr of c.tracks || []) if (!seen.has(tr.id)) seen.set(tr.id, { tr, c });
  return [...seen.values()];
}
const trackItems = (id) => ed.items.filter((it) => it.trk === id);
const itemLabel = (it) => (it.kind === "text" ? it.text : it.name || it.kind || "item").toString().slice(0, 22);
/// Picture point under a screen point at media time s (the inverse of Clips.screenOf).
function sourceOf(c, p, s) {
  const z = Clips.zoomAt(c, s), a = Clips.aimAt(c, s);
  return { x: a.x + (p.x - a.x) / z, y: a.y + (p.y - a.y) / z };
}
const trkClip = () => (ed.trk ? ed.clips.find((c) => c.id === ed.trk.cid) : null);
const trkTrack = (c) => c?.tracks?.find((x) => x.id === ed.trk?.tid);

/// Things that can be glued to a followed spot: captions, images, videos, cover-ups (not sound).
const attachable = (it) => it.kind !== "audio";
const attachChoices = () => ed.items.filter(attachable);
function startTrack(forItem) {
  const c = trackClip() || curClip();
  if (!c || c.freeze || !c.media?.path) { toast("Pick a video clip first"); return; }
  if (ed.t < c.start || ed.t >= Clips.clipEnd(c)) { toast("Move the playhead onto the clip, to the frame where the thing is"); return; }
  setPlaying(false);
  ed.aiming = null; ed.aimAsk = false;
  ed.trk = { mode: "draw", cid: c.id, t0: ed.t, box: null, pick: new Set((forItem ? [forItem] : pickedItems()).filter(attachable).map((i) => i.id)) };
  ed.fxKey = ""; ed.dirty = true;
  syncTrkOver(); renderAutomate();
}
function cancelTrk() {
  if (!ed.trk) return;
  if (ed.trk.mode === "run") { invoke("cancel_track").catch(() => {}); ed.trk.cancelled = true; return; }
  ed.trk = null; ed.fxKey = ""; ed.dirty = true;
  syncTrkOver(); renderAutomate();
}
/// Follow the box through the clip (or, with `tr`, re-follow from a frame on) and keep the result.
async function runTrack(c, tr, { box, anchor, from, to, link }) {
  const prev = { ...ed.trk };
  ed.trk = { mode: "run", cid: c.id, tid: tr?.id, stage: "reading" };
  syncTrkOver(); renderAutomate();
  try {
    const ch = new tauri.core.Channel();
    ch.onmessage = (m) => { if (ed.trk?.mode === "run") { ed.trk.stage = m.stage || ed.trk.stage; } };
    const res = await invoke("track_object", { path: c.media.path, from, to, anchor, rect: box, progress: ch });
    if (!ed.clips.includes(c)) { ed.trk = null; return; }
    snap();
    let made = tr;
    if (!made) {
      made = { id: newTrackId(), name: `Track ${allTracks().length + 1}`, on: true, ref: anchor, box, pts: res.pts, fix: [], lost: null, manual: false };
      (c.tracks ||= []).push(made);
      for (const it of link || []) it.trk = made.id;
    } else {
      Clips.mergePath(made, res.pts, from, to);
    }
    made.lost = res.lost_after != null || res.lost_before != null ? { after: res.lost_after ?? null, before: res.lost_before ?? null } : null;
    ed.trk = { mode: "edit", cid: c.id, tid: made.id };   // stay on the square: attach things to it, or drag the dot to fix the spot
    toast(made.lost ? "Followed it, but lost the thing part-way. Drag the dot to fix the spot" : "Followed it. Tick what should stick to the square, then press play");
  } catch (err) {
    const stopped = ed.trk?.cancelled;
    ed.trk = prev.mode === "draw" ? { ...prev } : null;
    if (!stopped) toast(`Couldn't follow it: ${err}`);
  }
  ed.fxKey = ""; ed.dirty = true; ed.lastT = -1;
  syncTrkOver(); renderAutomate(); renderLanes();
}
/// Draw mode, "Follow it": from the clip's start to its end around the drawn frame.
function goTrack() {
  const a = ed.trk, c = trkClip();
  if (!a?.box || !c) return;
  const s = Clips.toSource(c, a.t0);
  runTrack(c, null, { box: a.box, anchor: s, from: c.in, to: c.out, link: attachChoices().filter((i) => a.pick?.has(i.id)) });
}
/// Who gets glued to the box being drawn: the picked items (not sound), named for the on-screen prompt.
function followWho() {
  const sel = attachChoices().filter((i) => ed.trk?.pick?.has(i.id));
  return !sel.length ? "Nothing yet (tick items below, or attach after)" : sel.length === 1 ? `“${itemLabel(sel[0])}”` : `${sel.length} items`;
}
function editTrack(id) {
  let c = Clips.clipAt(ed.clips, ed.t, ed.selClip);
  if (!c?.tracks?.some((x) => x.id === id)) {
    c = ed.clips.find((k) => k.tracks?.some((x) => x.id === id));
    if (!c) return;
    seek(c.start);
  }
  setPlaying(false);
  ed.aiming = null; ed.aimAsk = false;
  ed.trk = { mode: "edit", cid: c.id, tid: id };
  ed.fxKey = ""; ed.dirty = true;
  syncTrkOver(); renderAutomate();
}
function retrackHere(c, tr) {
  const s = Clips.toSource(c, clamp(ed.t, c.start, Clips.clipEnd(c))), p = Clips.trackPos(tr, s), b = tr.box;
  const box = { x: clamp(p.x - b.w / 2, 0, 1 - b.w), y: clamp(p.y - b.h / 2, 0, 1 - b.h), w: b.w, h: b.h };
  Clips.cutPath(tr, s);
  runTrack(c, tr, { box, anchor: s, from: s, to: c.out });
}
function deleteTrack(id) {
  snap();
  for (const c of ed.clips) if (c.tracks) { c.tracks = c.tracks.filter((x) => x.id !== id); if (!c.tracks.length) delete c.tracks; }
  for (const it of ed.items) if (it.trk === id) delete it.trk;
  if (ed.trk?.tid === id) ed.trk = null;
  ed.fxKey = ""; ed.dirty = true; ed.lastT = -1;
  syncTrkOver(); renderAutomate(); renderLanes(); renderProps();
}
function eachTrack(id, fn) { for (const c of ed.clips) for (const tr of c.tracks || []) if (tr.id === id) fn(tr, c); }
function setLink(id, items, on) {
  snap();
  for (const it of items) { if (on) it.trk = id; else delete it.trk; }
  ed.dirty = true; ed.lastT = -1;
  renderAutomate(); renderProps();
}

/// The layer on the preview for tracking: draw the box, wait while it follows, or fix the path by hand.
function syncTrkOver() {
  const over = ed.dom.trkOver, a = ed.trk;
  const c = a ? trkClip() : null;
  if (a && !c) ed.trk = null;
  if (!ed.trk) { over.hidden = true; over.replaceChildren(); ed.trkSig = ""; return; }
  const m = ed.trk.mode;
  if (m === "draw" && Math.abs(ed.t - ed.trk.t0) > 1e-3) { ed.trk.t0 = ed.t; ed.trk.box = null; }   // a different frame: draw again
  const tr = trkTrack(c);
  const sig = [m, ed.trk.tid, !!ed.trk.box, ed.trk.stage, tr?.fix?.length, m === "draw" ? [...ed.trk.pick].join() : "", m !== "run" ? ed.items.map((i) => `${i.id}${i.trk === ed.trk.tid ? 1 : 0}`).join() : ""].join("|");
  over.hidden = false;
  over.className = "ed-trkover " + m;
  if (sig !== ed.trkSig) {
    ed.trkSig = sig;
    over.replaceChildren();
    const msg = (title, note, ...btns) => over.append(el("div", { class: "msg" }, el("b", { text: title }), el("small", { text: note }), ...btns));
    const btn = (text, fn, cls = "btn") => { const b = el("button", { class: cls, text }); b.addEventListener("pointerdown", (e) => e.stopPropagation()); b.addEventListener("click", (e) => { e.stopPropagation(); fn(); }); return b; };
    const chips = (on, toggle) => {
      const all = attachChoices();
      if (!all.length) return el("small", { text: "Add a caption, image or video first, then attach it here" });
      const box = el("div", { class: "chips" });
      for (const it of all) {
        const b = el("button", { class: "chip" + (on(it) ? " on" : ""), text: (on(it) ? "✓ " : "") + itemLabel(it), title: on(it) ? "Click to unstick" : "Click to stick to the square" });
        b.addEventListener("pointerdown", (e) => e.stopPropagation());
        b.addEventListener("click", (e) => { e.stopPropagation(); toggle(it); });
        box.append(b);
      }
      return el("div", { class: "attach" }, el("small", { text: "Stick to the square:" }), box);
    };
    if (m === "draw") {
      over.append(ed.trk.box ? el("div", { class: "trk-box" }) : "");
      const who = followWho();
      const pickChip = chips((it) => ed.trk.pick.has(it.id), (it) => { const p = ed.trk.pick; if (p.has(it.id)) p.delete(it.id); else p.add(it.id); syncTrkOver(); });
      if (ed.trk.box) msg("Follow this?", `${who} will follow this · Drag again to redraw · Esc to cancel`, pickChip, el("div", { class: "row" }, btn("Follow it", goTrack, "btn primary")));
      else msg("Click the thing to follow", `${who} will stick to it · Or drag a box round something big · Esc to cancel`, pickChip);
    } else if (m === "run") {
      msg("Following it…", ed.trk.stage === "reading" ? "Reading the video" : "Matching frame by frame", btn("Stop", cancelTrk));
    } else {
      over.append(el("div", { class: "trk-box live" }), el("i", { class: "trk-dot", title: "Drag to where the thing really is here" }));
      const tid = ed.trk.tid;
      msg("The square follows the thing", "Tick what sticks to it · drag the dot if it slipped · Esc when done",
        chips((it) => it.trk === tid, (it) => { setLink(tid, [it], it.trk !== tid); syncTrkOver(); }),
        el("div", { class: "row" }, btn("Done", cancelTrk, "btn primary")));
    }
  }
  if (m === "draw" && ed.trk.box) placeBox(over.querySelector(".trk-box"), ed.trk.box);
  if (m === "edit" && tr) {
    const inside = ed.t >= c.start && ed.t <= Clips.clipEnd(c);
    const s = Clips.toSource(c, clamp(ed.t, c.start, Clips.clipEnd(c))), p = Clips.screenOf(c, Clips.trackPos(tr, s), s), z = Clips.zoomAt(c, s);
    const bx = over.querySelector(".trk-box"), dot = over.querySelector(".trk-dot");
    if (bx) { bx.hidden = !inside; placeBox(bx, { x: p.x - tr.box.w * z / 2, y: p.y - tr.box.h * z / 2, w: tr.box.w * z, h: tr.box.h * z }); }
    if (dot) { dot.hidden = !inside; dot.style.left = `${(p.x * 100).toFixed(2)}%`; dot.style.top = `${(p.y * 100).toFixed(2)}%`; }
  }
}
/// A click (not a drag) follows a square this wide (share of the picture) around the spot, tall enough to look square on screen.
const CLICK_BOX = 0.09;
function clickBox(p) {
  const { width: W, height: H } = ed.info, w = CLICK_BOX, h = Math.min(1, (w * W) / Math.max(1, H));
  return { x: clamp(p.x - w / 2, 0, 1 - w), y: clamp(p.y - h / 2, 0, 1 - h), w, h };
}
function placeBox(node, b) {
  if (!node) return;
  node.style.cssText = `left:${(b.x * 100).toFixed(2)}%;top:${(b.y * 100).toFixed(2)}%;width:${(b.w * 100).toFixed(2)}%;height:${(b.h * 100).toFixed(2)}%`;
}
/// Wire the overlay once: dragging a box (draw mode) or the dot (edit mode).
function trkOverPointer(over) {
  let drag = null;
  const frac = (e) => {
    const r = ed.dom.canvas.getBoundingClientRect();
    return { x: clamp((e.clientX - r.left) / (r.width || 1), 0, 1), y: clamp((e.clientY - r.top) / (r.height || 1), 0, 1) };
  };
  over.addEventListener("pointerdown", (e) => {
    const a = ed.trk;
    if (!a || e.target.closest(".msg")) return;
    if (a.mode === "draw") { e.preventDefault(); drag = { mode: "draw", p0: frac(e) }; a.box = null; ed.trkSig = ""; over.setPointerCapture(e.pointerId); syncTrkOver(); }
    else if (a.mode === "edit" && e.target.closest(".trk-dot")) { e.preventDefault(); snap(); drag = { mode: "dot" }; over.setPointerCapture(e.pointerId); }
  });
  over.addEventListener("pointermove", (e) => {
    const a = ed.trk;
    if (!drag || !a) return;
    const p = frac(e);
    if (drag.mode === "draw") {
      const x = Math.min(p.x, drag.p0.x), y = Math.min(p.y, drag.p0.y), w = Math.abs(p.x - drag.p0.x), h = Math.abs(p.y - drag.p0.y);
      drag.box = { x, y, w, h };
      let node = over.querySelector(".trk-box");
      if (!node) { node = el("div", { class: "trk-box" }); over.append(node); }
      placeBox(node, drag.box);
    } else {
      const c = trkClip(), tr = trkTrack(c);
      if (!c || !tr) return;
      const s = Clips.toSource(c, clamp(ed.t, c.start, Clips.clipEnd(c))), q = sourceOf(c, p, s);
      Clips.setFix(tr, s, q.x, q.y);
      ed.dirty = true; ed.lastT = -1;
      syncTrkOver();
    }
  });
  const end = () => {
    const a = ed.trk;
    if (drag?.mode === "draw" && a) {
      a.box = drag.box && drag.box.w >= BOX_MIN && drag.box.h >= BOX_MIN ? drag.box : clickBox(drag.p0);
      ed.trkSig = ""; syncTrkOver();
      goTrack();                                           // no extra "Follow it" step: let go and it starts
    } else if (drag?.mode === "dot") { renderAutomate(); renderLanes(); }
    drag = null;
  };
  over.addEventListener("pointerup", end);
  over.addEventListener("pointercancel", end);
}

// ---- the Automate tab of one item: pick "follow something" or "keyframes", then see only what that needs ----
const KEY_NEAR = 0.05;                                   // media seconds: a key this close to the playhead counts as "on" it
const itemTrack = (it) => (it.trk ? allTracks().find(({ tr }) => tr.id === it.trk) || null : null);
/// The playhead's place on the track's own clock, and the clip showing there; null when the item can't be keyed here.
function keyTarget(it) {
  const f = itemTrack(it);
  if (!f || !f.tr.manual || f.tr.on === false) return null;
  const c = Clips.clipAt(ed.clips, ed.t, ed.selClip), tr = c?.tracks?.find((x) => x.id === it.trk);
  if (!tr || c.freeze) return null;
  if (ed.t < it.start - 0.02 || ed.t > it.end + 0.02) return null;   // keys only live inside the item's own length
  const s = Clips.toSource(c, clamp(ed.t, c.start, Clips.clipEnd(c)));
  const near = (tr.fix || []).find((k) => Math.abs(k.s - s) < KEY_NEAR);   // close to a key: it is that key you are moving
  return { tr, c, s: near ? near.s : s };
}
const keyOnPlayhead = (f) => {
  const c = Clips.clipAt(ed.clips, ed.t, ed.selClip);
  if (!c) return -1;
  const s = Clips.toSource(c, clamp(ed.t, c.start, Clips.clipEnd(c)));
  return (f.tr.fix || []).findIndex((k) => Math.abs(k.s - s) < KEY_NEAR);
};
const autoPanelSig = (it) => {
  const f = itemTrack(it);
  return f ? [it.id, f.tr.id, f.tr.on, f.tr.lost ? 1 : 0, (f.tr.pts || []).length, (f.tr.fix || []).map((k) => `${k.s.toFixed(2)}${k.e}`).join(), keyOnPlayhead(f), ed.trk?.mode].join("|") : `${it.id}|none`;
};
/// Make this item follow a key-framed path: a hand-made track whose first key is where it sits now.
function startKeys(it) {
  const c = Clips.clipAt(ed.clips, ed.t, ed.selClip) || Clips.clipAt(ed.clips, it.start, ed.selClip);
  if (!c || c.freeze) { toast("Move the playhead onto the video, where this item shows"); return; }
  snap();
  const t0 = clamp(it.start, c.start, Clips.clipEnd(c));
  const bw = 0.05, box = { x: clamp(it.x - bw / 2, 0, 1 - bw), y: clamp(it.y - bw / 2, 0, 1 - bw), w: bw, h: bw };
  const tr = { id: newTrackId(), name: `${itemLabel(it)} keys`, on: true, ref: Clips.toSource(c, t0), box, pts: [], fix: [], lost: null, manual: true };
  (c.tracks ||= []).push(tr);
  it.trk = tr.id;
  // No keys yet: the user adds each one (drag the item, or "Add key here").
  seek(t0);
  ed.dirty = true; ed.lastT = -1; ed.fxKey = "";
  renderProps(); renderAutomate(); renderLanes();
}
/// "Follow something": draw a box on this frame; the item is glued to what it finds.
function beginFollow(it) {
  if (it.trk) stopAutomation(it);
  if (!Clips.clipAt(ed.clips, ed.t, ed.selClip) && Clips.clipAt(ed.clips, it.start, ed.selClip)) seek(it.start);
  startTrack(it);
}
function stopAutomation(it) {
  const id = it.trk;
  if (id == null) return;
  if (trackItems(id).length > 1) setLink(id, [it], false); else deleteTrack(id);
  renderProps();
}
function addKeyHere(it) {
  const kt = keyTarget(it);
  if (!kt) { toast("Move the playhead inside this item's length (between its Start and End) to add a key"); return; }
  snap();
  const at = atFollow(it, ed.t);
  Clips.keyItemAt(kt.c, kt.tr, kt.s, it.x, it.y, at.x, at.y);
  ed.dirty = true; ed.lastT = -1;
  renderProps();
}
/// Timeline seconds of each key of an item's hand-made track, in order.
const keyTimes = (f) => (f.tr.fix || []).map((k) => Clips.toTimeline(f.c, k.s));
/// Slide a key by dragging its diamond along `host` (a strip or an item bar that spans the item's length). A plain click jumps there.
function keyDrag(node, it, f, i, host, live) {
  node.addEventListener("click", (e) => e.stopPropagation());
  node.addEventListener("dblclick", (e) => e.stopPropagation());
  node.addEventListener("contextmenu", (e) => {
    e.preventDefault(); e.stopPropagation();
    if ((f.tr.fix || []).length <= 1) { toast("A path needs at least one key"); return; }
    snap(); Clips.removeFix(f.tr, i); ed.dirty = true; ed.lastT = -1; renderProps(); renderLanes();
  });
  node.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    node.setPointerCapture(e.pointerId);
    const len = Math.max(0.1, it.end - it.start), x0 = e.clientX, k = f.tr.fix[i], s0 = k.s;
    let moved = false;
    const at = (ev) => {
      const r = host().getBoundingClientRect();
      return clamp(it.start + clamp((ev.clientX - r.left) / (r.width || 1), 0, 1) * len, Math.max(f.c.start, it.start), Math.min(Clips.clipEnd(f.c), it.end));
    };
    const move = (ev) => {
      if (!moved && Math.abs(ev.clientX - x0) < 2) return;
      if (!moved) { moved = true; snap(); }
      Clips.moveFix(f.tr, i, Clips.toSource(f.c, at(ev)));
      live(Clips.toTimeline(f.c, k.s));
      ed.dirty = true; ed.lastT = -1; ed.fxKey = "";
    };
    const up = (ev) => {
      node.removeEventListener("pointermove", move); node.removeEventListener("pointerup", up);
      if (!moved) { seek(Clips.toTimeline(f.c, s0)); return; }
      seek(Clips.toTimeline(f.c, k.s));
      renderProps(); renderLanes();
    };
    node.addEventListener("pointermove", move); node.addEventListener("pointerup", up);
  });
}
/// A thin strip over the item's own length: a diamond per key (click to jump), a line for the playhead, click anywhere to jump.
function keyStrip(it, f) {
  const len = Math.max(0.1, it.end - it.start), pct = (t) => `${clamp(((t - it.start) / len) * 100, 0, 100).toFixed(2)}%`;
  const head = el("i", { class: "ed-strip-head" });
  ed.dom.stripHead = { node: head, it };
  const strip = el("div", { class: "ed-strip", title: "Click to jump to a moment. Each diamond is a key." }, head,
    ...keyTimes(f).map((t, i) => {
      const b = el("button", { class: "ed-strip-key" + (i === keyOnPlayhead(f) ? " on" : ""), style: `left:${pct(t)}`, title: `Key at ${t.toFixed(1)} s. Drag to slide it, click to jump`, "aria-label": `Key at ${t.toFixed(1)} seconds` });
      keyDrag(b, it, f, i, () => strip, (nt) => { b.style.left = pct(nt); });
      return b;
    }));
  strip.addEventListener("click", (e) => { const r = strip.getBoundingClientRect(); seek(it.start + clamp((e.clientX - r.left) / (r.width || 1), 0, 1) * len); });
  return el("div", { class: "ed-strip-wrap" }, strip, el("div", { class: "ed-strip-ends" }, el("small", { text: `Start ${it.start.toFixed(1)}s` }), el("small", { text: `End ${it.end.toFixed(1)}s` })));
}
/// The little per-frame move of the playhead line in the strip.
function syncStripHead() {
  const h = ed.dom.stripHead;
  if (!h || !h.node.isConnected) return;
  const len = Math.max(0.1, h.it.end - h.it.start);
  h.node.style.left = `${clamp(((ed.t - h.it.start) / len) * 100, 0, 100).toFixed(2)}%`;
}
/// The path on the video: a line through where the item is at each key, with a numbered dot per key (click to jump).
function syncPathOver() {
  const host = ed.dom.pathOver;
  const it = ed.rsub === "auto" && !ed.trk ? selectedItem() : null, f = it ? itemTrack(it) : null;
  if (!f || !f.tr.manual || f.tr.on === false || !(f.tr.fix || []).length) { if (!host.hidden) { host.hidden = true; host.replaceChildren(); ed.pathSig = ""; } return; }
  const times = keyTimes(f), here = keyOnPlayhead(f);
  const sig = [it.id, it.x, it.y, it.start, it.end, here, (f.tr.fix || []).map((k) => `${k.s.toFixed(2)}${k.x.toFixed(3)}${k.y.toFixed(3)}${k.e}`).join()].join("|");
  host.hidden = false;
  if (sig === ed.pathSig) return;
  ed.pathSig = sig;
  const at = (t) => atFollow(it, t), pts = [];
  const a = Math.min(...times, it.start), b = Math.max(...times, it.end);
  for (let i = 0; i <= 40; i++) { const p = at(a + ((b - a) * i) / 40); pts.push(`${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`); }
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 100 100"); svg.setAttribute("preserveAspectRatio", "none");
  const line = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
  line.setAttribute("points", pts.join(" ")); line.setAttribute("class", "ed-path-line");
  svg.append(line);
  host.replaceChildren(svg, ...times.map((t, i) => {
    const p = at(t);
    return el("button", { class: "ed-path-dot" + (i === here ? " on" : ""), style: `left:${(p.x * 100).toFixed(2)}%;top:${(p.y * 100).toFixed(2)}%`, text: String(i + 1), title: `Key ${i + 1} · ${t.toFixed(1)} s. Click to jump there`, onclick: () => seek(t) });
  }));
}
/// Volume points: the sound rises and falls through points along it (a swell, a dip under speech). Off by default: the volume stays steady.
function volumePointsPanel(it) {
  const at = (it.offset || 0) + clamp(ed.t - it.start, 0, it.end - it.start);   // points sit on the file's own time, so trimming the front never moves them
  const pts = Clips.kfSorted(it.vk);
  const set = (list) => { it.vk = list.length ? list : undefined; if (!list.length) delete it.vk; ed.dirty = true; };
  const kids = [el("p", { class: "ed-note", text: pts.length ? "The volume glides through these points (percent of the sound's volume)." : "Steady volume. Add a point at the playhead, then more at other moments to make it rise or fall." })];
  pts.forEach((k, i) => kids.push(el("div", { class: "ed-kfrow" },
    el("button", { class: "ed-kftime", text: fmt(Math.max(0, k.t - (it.offset || 0))), title: "Jump to this point", onclick: () => seek(Math.min(ed.total, it.start + k.t - (it.offset || 0))) }),
    numSlider("Level", k.v, 0, 200, 5, (v) => `${Math.round(v)}%`, (v) => { k.v = v; it.vk = pts; ed.dirty = true; }, true),
    el("button", { class: "btn", text: "×", "aria-label": `Delete the point at ${fmt(k.t)}`, onclick: () => { snap(); set(pts.filter((_, j) => j !== i)); renderProps(); } }))));
  kids.push(el("div", { class: "ed-row" },
    el("button", { class: "btn", text: "Add a point here", onclick: () => { snap(); set(Clips.kfSorted([...pts, { t: +at.toFixed(2), v: Math.round(100 * Clips.volAt(pts, at) / 5) * 5 }])); renderProps(); } }),
    el("button", { class: "btn", text: "Clear points", disabled: !pts.length, onclick: () => { snap(); set([]); renderProps(); } })));
  return section("Volume points", el("div", { class: "ed-fx-body" }, kids));
}

/// Mask: show only part of a picture or video (box, rounded box, circle). Off by default; the picture itself is never cut.
function maskPanel(it) {
  const on = !!it.mask, m = it.mask;
  const kids = [el("label", { class: "ed-row" },
    el("input", { type: "checkbox", checked: on, "aria-label": "Mask", onchange: (e) => { snap(); it.mask = e.target.checked ? { ...MASK_DEFAULT } : null; ed.dirty = true; renderProps(); } }),
    el("span", { text: "Mask: show only part of it" }))];
  if (on) {
    kids.push(chipGroup("Mask shape", MASK_SHAPES, m.shape, (v) => { snap(); m.shape = v; }));
    for (const [k, label] of [["l", "Cut left"], ["t", "Cut top"], ["r", "Cut right"], ["b", "Cut bottom"]])
      kids.push(numSlider(label, Math.round(m[k] * 100), 0, 90, 1, (v) => `${Math.round(v)}%`, (v) => { m[k] = v / 100; }, true));
    if (m.shape === "round") kids.push(numSlider("Corner", Math.round(m.round * 100), 0, 100, 5, (v) => `${Math.round(v)}%`, (v) => { m.round = v / 100; }, true));
    kids.push(el("label", { class: "ed-row" },
      el("input", { type: "checkbox", checked: m.invert, "aria-label": "Invert mask", onchange: (e) => { snap(); m.invert = e.target.checked; ed.dirty = true; renderProps(); } }),
      el("span", { text: "Invert: hide the inside instead" })));
  }
  return section("Mask", el("div", { class: "ed-fx-body" }, kids));
}

// ---- the Keyframes tab of one item: opacity, size, turn, depth (z) and tilt, each easing between keys ----
const KF_ROWS = [
  ["op", "Opacity", 0, 100, 1, (v) => `${Math.round(v)}%`, (v) => v / 100, (v) => v * 100],
  ["sc", "Size", 10, 400, 1, (v) => `${Math.round(v)}%`, (v) => v / 100, (v) => v * 100],
  ["rt", "Turn", -360, 360, 1, (v) => `${Math.round(v)}°`, (v) => (v * Math.PI) / 180, (v) => (v * 180) / Math.PI],
  ["z", "Depth (z)", -100, 100, 1, (v) => (v > 0 ? `${Math.round(v)} far` : v < 0 ? `${-Math.round(v)} near` : "0"), (v) => v / 100, (v) => v * 100],
  ["ry", "Tilt left-right", -80, 80, 1, (v) => `${Math.round(v)}°`, (v) => (v * Math.PI) / 180, (v) => (v * 180) / Math.PI],
  ["rx", "Tilt up-down", -80, 80, 1, (v) => `${Math.round(v)}°`, (v) => (v * Math.PI) / 180, (v) => (v * 180) / Math.PI],
];
const KF_EASES = [["smooth", "Smooth"], ["inout", "In-out"], ["in", "Ease in"], ["linear", "Linear"]];
const kfEnd = (it) => it.end ?? Clips.clipEnd(it);
const kfNow = (it) => clamp(+(ed.t - it.start).toFixed(2), 0, Math.max(0, kfEnd(it) - it.start));
const KF_FIELDS_SIG = (k) => ["op", "sc", "rt", "z", "rx", "ry"].map((f) => (k[f] ?? 0).toFixed(2)).join(",");
const kfSig = (it) => [it.id, kfNow(it), (it.kf || []).map((k) => `${k.t}${k.e}${KF_FIELDS_SIG(k)}`).join()].join("|");
function keyframePanel(it) {
  ed.kfSig = kfSig(it);
  const lt = kfNow(it), len = kfEnd(it) - it.start, wrap = el("div", { class: "ed-autopanel ed-kf" });
  const keys = Clips.kfSorted(it.kf), cur = Clips.kfAt(keys, lt);
  const repaint = () => { ed.dirty = true; ed.lastT = -1; ed.fxKey = ""; };
  wrap.append(el("p", { class: "ed-note", text: keys.length
    ? `Move the playhead and change a value: that adds a key there. ${keys.length} key${keys.length === 1 ? "" : "s"}, the look eases between them. At ${fmt(lt)} of ${fmt(len)}.`
    : "No keys yet. Move the playhead, change a value below and a key is made there. Add more at other moments and the item eases between them." }));
  for (const [f, label, min, max, step, show, toVal, toUi] of KF_ROWS) {
    const out = el("span", { class: "ed-vol", text: show(toUi(cur[f])) });
    const range = el("input", { type: "range", min: String(min), max: String(max), step: String(step), value: String(Math.round(toUi(cur[f]))), "aria-label": label });
    range.addEventListener("pointerdown", () => snap());
    range.addEventListener("input", () => { const v = Number(range.value); out.textContent = show(v); it.kf = Clips.kfSet(it.kf, kfNow(it), { [f]: toVal(v) }); repaint(); });
    range.addEventListener("change", () => renderProps());
    wrap.append(el("div", { class: "ed-slider ed-row" }, el("span", { text: label }), range, out));
  }
  wrap.append(el("div", { class: "ed-row" },
    el("button", { class: "btn", text: "Key here", title: "Keep the values above as a key at the playhead", onclick: () => { snap(); it.kf = Clips.kfSet(it.kf, lt, { ...cur }); repaint(); renderProps(); } }),
    el("button", { class: "btn", text: "Clear all keys", disabled: !keys.length, onclick: () => { snap(); delete it.kf; repaint(); renderProps(); } })));
  keys.forEach((k, i) => {
    wrap.append(el("div", { class: "ed-kfrow" },
      el("button", { class: "ed-kftime", text: fmt(k.t), title: "Jump to this key", onclick: () => seek(Math.min(ed.total, it.start + k.t)) }),
      el("div", { class: "chips ed-chips", role: "group", "aria-label": `Easing into key ${i + 1}` }, KF_EASES.map(([v, text]) => el("button", {
        class: "chip", "aria-pressed": String((k.e || "smooth") === v), text, disabled: i === 0, title: i === 0 ? "The first key has nothing before it" : "How the move into this key eases",
        onclick: () => { snap(); it.kf = keys.map((x, j) => (j === i ? { ...x, e: v } : x)); repaint(); renderProps(); } }))),
      el("button", { class: "btn", text: "×", "aria-label": `Delete key at ${fmt(k.t)}`, onclick: () => { snap(); it.kf = Clips.kfDel(keys, i); if (!it.kf.length) delete it.kf; repaint(); renderProps(); } })));
  });
  wrap.append(el("p", { class: "ed-note", text: "3D look: Depth pushes the item farther (smaller) or nearer (bigger). Tilt turns it like a card, left-right or up-down. Move the playhead and change a value to add a key; the item eases between keys. Drawn the same in the saved video. This is per item. For the whole picture use the 3D camera in the Project tab (Find a tool has a shortcut). Position keys are in the Automate tab." }));
  return wrap;
}

function automatePanel(it) {
  const f = itemTrack(it), wrap = el("div", { class: "ed-autopanel" });
  const btn = (text, fn, cls = "btn", title) => el("button", { class: cls, text, title, onclick: fn });
  ed.apSig = autoPanelSig(it);
  if (!f) {
    const card = (n, title, text, ...b) => el("div", { class: "ed-autocard" }, el("b", { text: `${n}  ${title}` }), el("small", { text }), ...b);
    const known = allTracks();
    wrap.append(el("p", { class: "ed-note", text: `Make “${itemLabel(it)}” move by itself:` }),
      card("1", "Move it with keyframes", "Pick a moment, drag the item to where it should be: that makes a key. Add a key at every moment it should be somewhere else.", btn("Start keyframes", () => startKeys(it), "btn primary")));
    if (known.length) wrap.append(card("2", "Move it with another item", "Glue this item to an item that already has keyframes, so they move together.",
      el("div", { class: "row" }, ...known.map(({ tr }) => btn(`${tr.name}${trackItems(tr.id).length ? ` · ${trackItems(tr.id).length} stuck` : ""}`, () => { setLink(tr.id, [it], true); }, "btn", "Glue this item to that track")))));
    return wrap;
  }
  const { tr, c } = f, keyed = !!tr.manual && !(tr.pts || []).length, on = tr.on !== false, fix = tr.fix || [], here = keyOnPlayhead(f);
  const sw = el("button", { class: "btn ed-aimbtn", "aria-pressed": String(on), title: "Off, this item stays where you put it", onclick: () => { snap(); eachTrack(tr.id, (x) => { x.on = x.on === false; }); ed.dirty = true; ed.lastT = -1; renderProps(); renderAutomate(); } },
    edIcon(on ? "eye" : "eyeoff"), el("span", { text: on ? "On" : "Off" }));
  wrap.append(el("div", { class: "ed-autohead" }, el("b", { text: keyed ? "Moves with keyframes" : tr.lost ? "Following (lost it part-way)" : `Following something · ${(tr.pts || []).length} points` }), sw));
  if (keyed) {
    const ts = keyTimes(f);
    wrap.append(keyStrip(it, f),
      el("ol", { class: "ed-steps" },
        el("li", { text: "Move the playhead to a moment (click the strip), then drag the item on the video to where it should be. That makes a key." }),
        el("li", { text: "Do it again at another moment. Between keys the item glides by itself (the numbered dots show the path)." }),
        el("li", { text: "Drag a diamond on the strip to change when a key happens." })),
      el("div", { class: "row" },
        btn("⏮ Start", () => seek(ts.length ? Math.min(...ts) : it.start), "btn", "Jump to the first key"),
        btn("◀", () => { const t0 = ed.t - 0.02, ks = ts.filter((t) => t < t0); if (ks.length) seek(ks[ks.length - 1]); }, "btn", "Previous key"),
        btn(here >= 0 ? "◆ Key is here" : "◆ Add key here", () => addKeyHere(it), "btn primary", "Pin where it shows now at the playhead"),
        btn("▶", () => { const t0 = ed.t + 0.02, ks = ts.filter((t) => t > t0); if (ks.length) seek(ks[0]); }, "btn", "Next key"),
        btn("End ⏭", () => seek(ts.length ? Math.max(...ts) : it.end), "btn", "Jump to the last key")));
  } else {
    wrap.append(el("small", { class: "ed-note", text: tr.lost ? `It lost the thing at ${(tr.lost.after ?? tr.lost.before).toFixed(1)} s. Fix that spot, or follow again from a frame where you can see it.` : "Press play to watch it stick. If it drifts, fix a spot or follow again." }),
      el("div", { class: "row" },
        btn("Fix the spot by hand", () => editTrack(tr.id), "btn", "Drag a dot on the video to where the thing really is at the playhead"),
        btn("Follow again from here", () => retrackHere(c, tr), "btn", "Run the tracker again from this frame on"),
        btn("Pick something else", () => beginFollow(it))));
  }
  if (fix.length) {
    wrap.append(el("div", { class: "t2", text: keyed ? "Keys" : "Fixed spots" }), el("div", { class: "ed-trkkeys" }, ...fix.map((k, i) => {
      const sel = el("select", { class: "ed-sel", "aria-label": "How it moves into this key" }, ...Clips.EASES.map((e) => el("option", { value: e, text: TRK_EASE_LABEL[e], selected: e === k.e })));
      sel.addEventListener("change", () => { snap(); k.e = sel.value; ed.dirty = true; ed.lastT = -1; });
      return el("div", { class: "ed-trkkey" + (i === here ? " on" : "") },
        el("button", { class: "ed-aimname", text: `◆ ${i + 1} · ${Clips.toTimeline(c, k.s).toFixed(1)}s`, title: "Go to this key", onclick: () => seek(Clips.toTimeline(c, k.s)) }), sel,
        el("button", { class: "btn", text: "✕", "aria-label": "Delete key", onclick: () => { snap(); Clips.removeFix(tr, i); ed.dirty = true; ed.lastT = -1; renderProps(); renderAutomate(); } }));
    })));
  }
  wrap.append(el("div", { class: "row" }, btn("Stop automating", () => stopAutomation(it), "btn danger", "The item goes back to where you first put it")));
  return wrap;
}

/// The left "Hide things" tab: add a blur, mosaic, black box or spotlight, and see every cover-up (each on its own track).
function renderAutomate() {
  const box = ed.dom.autoBox;
  if (!box) return;
  const covers = ed.items.filter((it) => it.kind === "cover").sort((a, b) => a.start - b.start);
  const head = el("div", { class: "ed-hide-head" }, el("small", { text: "Add a cover-up at the playhead:" }));
  const adders = el("div", { class: "ed-hide-head" }, ...COVER_MODES.map(([mode, label, tip]) => el("button", { class: "btn primary", text: `+ ${label}`, title: tip, onclick: () => addCover(mode) })));
  const cards = covers.map((it) => {
    const f = itemTrack(it), on = ed.selected === it.id;
    const how = !f ? "Stays where you put it" : f.tr.manual && !(f.tr.pts || []).length ? `Moves with keyframes (${(f.tr.fix || []).length})` : `Follows ${f.tr.name}`;
    return el("div", { class: "ed-trkcard" + (on ? " on" : "") },
      el("div", { class: "ed-aimrow" },
        el("button", { class: "ed-aimname", text: `${it.name || it.mode} · ${it.start.toFixed(1)}–${it.end.toFixed(1)}s`, title: "Select it (its length is on the Cover-ups track below)", onclick: () => { select(it.id); seek(it.start); } }),
        el("small", { text: `Track ${it.lane + 1}` })),
      el("small", { text: how }),
      el("div", { class: "row" },
        el("button", { class: "btn", text: "Make it follow or move", title: "Opens its Automate tab on the right", onclick: () => { select(it.id); ed.rsub = "auto"; renderProps(); } }),
        el("button", { class: "btn danger", text: "Delete", onclick: () => { select(it.id); deleteSelected(); } })));
  });
  box.replaceChildren(head, adders,
    el("p", { class: "ed-note", text: "Each cover-up gets its own track on the timeline: drag its ends to change how long it lasts. Add as many as you like." }),
    cards.length ? el("div", { class: "ed-aimlist" }, ...cards) : el("p", { class: "ed-empty", text: "Nothing hidden yet. Add one above, then drag its box over what you want to hide." }),
    el("p", { class: "ed-note", text: "To make a cover-up, caption or picture follow something or move: click it, then open the Automate tab on the right." }));
  ed.autoSig = autoSig();
}
const autoSig = () => JSON.stringify([ed.selected, ed.items.filter((i) => i.kind === "cover").map((i) => [i.id, i.mode, i.name, i.lane, +i.start.toFixed(2), +i.end.toFixed(2), i.trk]), allTracks().map(({ tr }) => [tr.id, tr.name, tr.on, (tr.fix || []).length, (tr.pts || []).length])]);
const here0 = () => Clips.clipAt(ed.clips, ed.t, ed.selClip)?.id;
/// Cheap per-frame check: rebuild the cards only when something they show changed, never while a field in them is being typed in.
const SYNC_EVERY = 120;                                    // ms between the Automate panel's "did anything change" checks: they build big signatures
function syncAutomate() {
  syncStripHead();
  syncPathOver();
  const now = performance.now();
  if (now - (ed.syncAt || 0) < SYNC_EVERY && !ed.dirty) return;
  ed.syncAt = now;
  if (ed.dom.animBox?.querySelector(".ed-kf")) {            // a clip's keyframes (Animations tab) follow the playhead too
    const c = selectedClip(), typing = ed.dom.animBox.contains(document.activeElement) && document.activeElement.tagName === "INPUT";
    if (c && !selectedItem() && kfSig(c) !== ed.kfSig && !typing) renderAnimBox();
  }
  if (ed.dom.camBox && !ed.dom.camBox.closest(".ed-pane")?.hidden) {   // the camera panel shows the values at the playhead
    const typing = ed.dom.camBox.contains(document.activeElement) && document.activeElement.tagName === "INPUT";
    if (camSig() !== ed.camSig && !typing && !ed.playing) renderCamBox();   // not while playing: a rebuild would eat a click
  }
  if (ed.rsub === "kf") {                                  // the Keyframes tab shows the values at the playhead
    const it = selectedItem(), typing = ed.dom.props.contains(document.activeElement) && document.activeElement.tagName === "INPUT";
    if (it && kfSig(it) !== ed.kfSig && !typing) renderProps();
  }
  if (ed.rsub === "auto") {                                // the item's Automate tab follows the playhead (which key it is on) and drags that add keys
    const it = selectedItem(), sig = it ? autoPanelSig(it) : "";
    const typing = ed.dom.props.contains(document.activeElement) && ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName);
    if (it && sig !== ed.apSig && !typing) renderProps();
  }
  const box = ed.dom.autoBox;
  if (!box || box.closest(".ed-pane")?.hidden) return;
  if (box.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return;
  if (autoSig() !== ed.autoSig) renderAutomate();
}

// ---------- zoom target ----------
/// Aim mode: the big preview shows a crosshair prompt and the next click on it sets the spot.
/// mode: "spot" (fixed target), "pt" (re-pick stop `idx` of the path), "add" (new stop at the playhead). `next` = stops still to pick after this one.
function startAim(c, mode, idx = 0, next = []) {
  if (mode === "add" && (ed.t < c.start || ed.t > Clips.clipEnd(c))) { toast("Move the playhead onto this clip first"); return; }
  ed.aiming = { id: c.id, mode, idx, next };
  ed.aimAsk = false;
  setPlaying(false);
  ed.aimSig = ""; ed.dirty = true;
  syncAimOver();
  renderProps();
}
/// Several spots: pick how much to zoom, click the picture to drop dots in order (the first is the start), then confirm.
function startDraw(c) {
  ed.aiming = { id: c.id, mode: "draw", idx: 0, next: [], pts: [], zoom: c.zoom > 1 ? c.zoom : 2 };
  ed.aimAsk = false; ed.showAim = true;
  setPlaying(false);
  ed.aimSig = ""; ed.dirty = true;
  syncAimOver(); renderProps();
}
function confirmDraw(c) {
  const a = ed.aiming;
  if (!a?.pts.length) { toast("Click the picture to place at least one dot first"); return; }
  snap();
  Clips.regionsFromDots(c, a.pts, a.zoom);
  ed.autoKey = "zoom";
  ed.regSel = 0; ed.stopSel = 0; ed.aiming = null; ed.aimSig = ""; ed.dirty = true; ed.lastT = -1; ed.fxKey = "";
  syncAimOver(); renderProps(); renderLanes(); renderSections();
}
/// The panel while dots are being drawn: zoom amount, dot count, undo last dot, Confirm zoom regions.
function drawPanel(c) {
  const a = ed.aiming, n = a.pts.length;
  const out = el("span", { class: "ed-vol", text: `${Math.round(a.zoom * 100)}%` });
  const range = el("input", { type: "range", min: "100", max: String(Clips.ZOOM_MAX * 100), step: "5", value: String(Math.round(a.zoom * 100)), "aria-label": "How much to zoom" });
  const set = (pct) => { a.zoom = pct / 100; out.textContent = `${pct}%`; range.value = String(pct); chips.forEach((b, i) => b.classList.toggle("on", ZOOM_PICKS[i] === pct)); };
  const chips = ZOOM_PICKS.map((v) => el("button", { class: "chip" + (Math.round(a.zoom * 100) === v ? " on" : ""), text: `${v}%`, onclick: () => set(v) }));
  range.addEventListener("input", () => set(Number(range.value)));
  return el("div", { class: "ed-aimwrap" },
    el("p", { class: "ed-note" }, el("b", { text: "Zoom regions" })),
    el("p", { class: "ed-note", text: "1. Choose how much to zoom. 2. Click the picture to drop a dot for each place, in order: the first dot is where the zoom starts. 3. Press Confirm zoom regions." }),
    el("div", { class: "ed-stopzoom" }, el("span", { text: "Zoom amount" }), range, out, el("div", { class: "chips ed-chips" }, chips)),
    el("p", { class: "ed-note", text: n ? `${n} dot${n === 1 ? "" : "s"} placed. ${n === 1 ? "One dot aims the whole clip there; add more to make the zoom travel." : "Keep clicking to add more."}` : "No dots yet. Click the picture." }),
    el("div", { class: "ed-row" },
      el("button", { class: "btn primary", text: "Confirm zoom regions", disabled: !n, onclick: () => confirmDraw(c) }),
      el("button", { class: "btn", text: "Undo last dot", disabled: !n, onclick: () => { a.pts.pop(); ed.aimSig = ""; syncAimOver(); renderProps(); } }),
      el("button", { class: "btn", text: "Cancel", onclick: cancelAim })));
}
function cancelAim() { if (!ed.aiming && !ed.aimAsk) return; ed.aiming = null; ed.aimAsk = false; ed.aimSig = ""; ed.dirty = true; syncAimOver(); renderProps(); }

/// The layer on the preview: while picking, a dimmed click-catcher; otherwise (crosshair switched on) a look-only crosshair
/// that follows the zoom target at the playhead, with the path drawn when the zoom moves around.
/// The spots of a moving zoom: its regions, or (older clips) the stops of the aim path.
const aimStops = (c) => (Clips.hasRegions(c) ? c.regions.map((g) => ({ s: g.s, x: g.x, y: g.y })) : c.auto?.aim || []);
function syncAimOver() {
  const over = ed.dom.aimOver, a = ed.aiming;
  const sel = ed.clipTab === "video" ? selectedClip() : null;
  if (a && (!sel || sel.id !== a.id)) ed.aiming = null;
  const picking = ed.aiming, c = picking ? sel : ed.showAim ? sel : null;
  const at = c ? Clips.aimAt(c, Clips.toSource(c, Math.min(Math.max(ed.t, c.start), Clips.clipEnd(c)))) : null;
  const zk = c && !picking ? Clips.zoomAt(c, Clips.toSource(c, Math.min(Math.max(ed.t, c.start), Clips.clipEnd(c)))) : 1;
  const sig = c ? [c.id, !!picking, picking?.mode, picking?.idx, JSON.stringify(picking?.pts), JSON.stringify(aimStops(c)), c.aim?.x, c.aim?.y, at.x.toFixed(3), at.y.toFixed(3), zk.toFixed(3), aimStops(c).filter((p) => p.s <= Clips.toSource(c, Math.min(Math.max(ed.t, c.start), Clips.clipEnd(c)))).length].join("|") : "";
  if (c && sig === ed.aimSig) return;   // hidden (no clip / switched off) must always be applied
  ed.aimSig = sig;
  over.hidden = !c;
  over.classList.toggle("view", !!c && !picking);
  over.replaceChildren();
  if (!c) return;
  const path = picking?.mode === "draw" ? picking.pts.map((p, i) => ({ s: i, ...p })) : aimStops(c);
  // While picking the picture is shown whole, so a spot sits where it is on the picture. In the zoomed view a spot sits where the zoom puts it.
  const scr = (p) => (picking || zk === 1 ? p : { x: 0.5 + zk * (p.x - 0.5) + (1 - zk) * (at.x - 0.5), y: 0.5 + zk * (p.y - 0.5) + (1 - zk) * (at.y - 0.5) });
  const pos = (p) => { const q = scr(p); return `left:${(q.x * 100).toFixed(1)}%;top:${(q.y * 100).toFixed(1)}%`; };
  const cur = Clips.toSource(c, Math.min(Math.max(ed.t, c.start), Clips.clipEnd(c)));
  const xy = (p) => { const q = scr(p); return `${(q.x * 100).toFixed(1)},${(q.y * 100).toFixed(1)}`; };
  if (path.length > 1) {
    // Dashed = still to come, solid glowing = already travelled, so the path visibly plays along with the video.
    const done = path.filter((p) => p.s <= cur);
    const trail = picking || !done.length ? "" : `<polyline class="trail" points="${[...done.map(xy), xy(at)].join(" ")}" />`;
    over.insertAdjacentHTML("beforeend", `<svg viewBox="0 0 100 100" preserveAspectRatio="none"><polyline points="${path.map(xy).join(" ")}" />${trail}</svg>`);
  }
  const nextIdx = path.findIndex((p) => p.s > cur);
  path.forEach((p, i) => over.append(el("i", { class: "pt" + (!picking && p.s <= cur ? " done" : "") + (!picking && i === nextIdx ? " next" : ""), style: pos(p), text: String(i + 1) })));
  if (!picking || (!path.length && picking.mode !== "draw")) {
    over.append(el("u", { class: "xl", style: `left:${(at.x * 100).toFixed(1)}%` }), el("u", { class: "yl", style: `top:${(at.y * 100).toFixed(1)}%` }), el("b", { class: "aim", style: pos(at) }));
  }
  if (picking?.mode === "draw") {
    const n = picking.pts.length, go = el("button", { class: "btn primary", text: "Confirm zoom regions", disabled: !n });
    go.addEventListener("pointerdown", (e) => e.stopPropagation());
    go.addEventListener("click", (e) => { e.stopPropagation(); confirmDraw(c); });
    over.append(el("div", { class: "msg" }, el("b", { text: n ? `Click for dot ${n + 1}, or confirm` : "Click the picture to place the start" }), el("small", { text: "First dot = start · Esc to cancel" }), go));
  } else if (picking) {
    const what = picking.mode === "add" ? "to add a stop at the playhead" : picking.mode === "pt" ? Clips.hasRegions(c) ? `for zoom region ${picking.idx + 1}` : `for ${picking.idx === 0 ? "the start" : picking.idx === path.length - 1 ? "the end" : `stop ${picking.idx}`}` : "to aim the zoom";
    over.append(el("div", { class: "msg" }, el("b", { text: `Click the picture ${what}` }), el("small", { text: "Showing the whole picture · Esc to cancel" })));
  }
}

function aimOverClick(ev) {
  const a = ed.aiming, c = a && ed.clips.find((x) => x.id === a.id);
  if (!c) return;
  const r = ed.dom.canvas.getBoundingClientRect();
  const x = (ev.clientX - r.left) / (r.width || 1), y = (ev.clientY - r.top) / (r.height || 1);
  if (a.mode === "draw") { a.pts.push({ x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) }); ed.aimSig = ""; syncAimOver(); renderProps(); return; }
  snap();
  if (a.mode === "spot") Clips.setAim(c, x, y, c.in, false);
  else if (a.mode === "add") Clips.setAim(c, x, y, Clips.toSource(c, ed.t), true);
  else if (Clips.hasRegions(c) && c.regions[a.idx]) Clips.setRegion(c, a.idx, { x, y });
  else if (c.auto?.aim?.[a.idx]) Clips.moveAimPoint(c, a.idx, { x, y });
  ed.dirty = true; ed.lastT = -1; ed.fxKey = "";
  ed.aimSig = "";
  const [more, ...rest] = a.next || [];
  if (more != null && aimStops(c)[more]) { ed.aiming = { id: c.id, mode: "pt", idx: more, next: rest }; syncAimOver(); renderProps(); renderLanes(); return; }
  ed.aiming = null; ed.dirty = true;
  syncAimOver(); renderProps(); renderLanes();
}

/// The Zoom target block: crosshair on/off, a "pick on the preview" button that asks one spot or several, quick corners, and the stops of a moving zoom.
/// Adds a stop at the playhead, on the path where it is now (as many stops as you like); Pick or the chart then moves it.
function addStopHere(c, redo) {
  if (ed.t < c.start || ed.t > Clips.clipEnd(c)) { toast("Move the playhead onto this clip first"); return; }
  const s = Clips.toSource(c, ed.t), near = (c.auto?.aim || []).some((p) => Math.abs(p.s - s) < 0.05);
  if (near) { toast("There is already a stop here. Move the playhead first"); return; }
  snap();
  const cur = Clips.aimAt(c, s);
  Clips.addAimPoint(c, s, { x: cur.x, y: cur.y });
  ed.autoKey = "zoom";
  redo();
}

const MOVE_PICKS = [["Snappy", 0.2], ["Quick", 0.5], ["Smooth", 1], ["Slow", 2], ["Whole gap", 0]];
const REGION_PICKS = MOVE_PICKS.filter(([, v]) => v > 0);
/// How fast the zoom moves between stops: seconds per move, independent of how far apart the stops sit. Applies to the zoom amount and the aim.
function zoomMoveSpeed(c, redo) {
  const secs = Clips.rampOf(c), now = () => (Clips.rampOf(c) > 0 ? `${Clips.rampOf(c).toFixed(2)}s` : "whole gap");
  const out = el("span", { class: "ed-vol", text: now() });
  let snapped = false;
  const apply = (v, ease) => { if (!snapped) { snap(); snapped = true; } Clips.setZoomMove(c, v, ease); if (Clips.hasRegions(c)) Clips.applyRegions(c); ed.dirty = true; ed.lastT = -1; ed.fxKey = ""; ed.aimSig = ""; };
  const range = el("input", { type: "range", min: String(Clips.RAMP_MIN * 100), max: String(Clips.RAMP_MAX * 100), step: "5", value: String(Math.round((secs || Clips.RAMP_MAX) * 100)), "aria-label": "How long each zoom move takes" });
  range.addEventListener("input", () => { apply(Number(range.value) / 100); out.textContent = now(); });
  range.addEventListener("change", () => { snapped = false; redo(); });
  const chips = (Clips.hasRegions(c) ? REGION_PICKS : MOVE_PICKS).map(([label, v]) => el("button", { class: "chip" + (Math.abs((secs || (Clips.hasRegions(c) ? 0.5 : 0)) - v) < 0.01 ? " on" : ""), text: label, title: v ? `Each zoom move takes ${v} s` : "Each move takes all the time between two stops (slowest)", onclick: () => { snapped = false; apply(v); snapped = false; redo(); } }));
  return el("div", { class: "ed-aimwrap" },
    el("div", { class: "ed-stopzoom" }, el("span", { text: Clips.hasRegions(c) ? "All moves" : "Zoom speed" }), range, out, el("div", { class: "chips ed-chips" }, chips)),
    checkBox("Ease in and out (starts and stops gently)", !!c.zoomEase, (v) => { snap(); Clips.setZoomMove(c, null, v); if (Clips.hasRegions(c)) Clips.applyRegions(c); ed.dirty = true; ed.lastT = -1; ed.fxKey = ""; ed.aimSig = ""; redo(); }),
    el("p", { class: "ed-note", text: Clips.hasRegions(c) ? "All moves sets every zoom in and out of this clip to one length at once. Shorter = snappier." : "How long each zoom takes to get to the next stop, however far apart they are. A stop is where the zoom has arrived, so the move happens just before it and then holds. Shorter = snappier; Whole gap = slow glide the entire way." }));
}

/// How close the picture is at one stop: a slider and quick sizes, saved as a point on the Zoom line.
function stopZoom(c, p, redo, i) {
  const now = () => Clips.zoomAt(c, p.s);
  const out = el("span", { class: "ed-vol", text: `${Math.round(now() * 100)}%` });
  const range = el("input", { type: "range", min: "100", max: String(Clips.ZOOM_MAX * 100), step: "5", value: String(Math.round(now() * 100)), "aria-label": "Zoom at this stop" });
  let snapped = false;
  const apply = (pct) => { if (!snapped) { snap(); snapped = true; } Clips.setZoomAt(c, p.s, pct / 100); ed.dirty = true; ed.lastT = -1; ed.fxKey = ""; };
  range.addEventListener("input", () => { apply(Number(range.value)); out.textContent = `${Math.round(Clips.zoomAt(c, p.s) * 100)}%`; });
  range.addEventListener("change", () => { snapped = false; redo(); });
  const chips = [100, 150, 200, 300].map((v) => el("button", { class: "chip", text: `${v}%`, title: `Zoom ${v}% at this stop`, onclick: () => { snapped = false; apply(v); snapped = false; redo(); } }));
  return el("div", { class: "ed-stopzoom" }, el("span", { text: `Zoom at stop ${i + 1}` }), range, out, el("div", { class: "chips ed-chips" }, chips));
}

/// The panel for zoom regions: the list, the selected region's zoom and length, add / redraw / clear.
function regionsPanel(c) {
  const rs = c.regions, sel = Math.min(ed.regSel ?? 0, rs.length - 1), g = rs[sel];
  const pct = (v) => `${Math.round(v * 100)}%`;
  const redo = () => { ed.dirty = true; ed.lastT = -1; ed.fxKey = ""; ed.aimSig = ""; renderProps(); renderLanes(); };
  const live = () => { ed.dirty = true; ed.lastT = -1; ed.fxKey = ""; ed.aimSig = ""; renderLanes(); };
  const eye = el("button", { class: "btn ed-aimbtn", "aria-pressed": String(ed.showAim), title: "Show or hide the crosshair on the preview", onclick: () => { ed.showAim = !ed.showAim; ed.aimSig = ""; syncAimOver(); renderProps(); } },
    edIcon(ed.showAim ? "eye" : "eyeoff"), ed.showAim ? "Crosshair shown" : "Crosshair hidden");
  const list = el("div", { class: "ed-aimlist" }, rs.map((r, i) => {
    const pick = () => { ed.regSel = i; seek(Clips.toTimeline(c, r.s)); renderProps(); renderLanes(); };
    return el("div", { class: "ed-aimrow" + (i === sel ? " on" : ""), title: "Select this region", onclick: (ev) => { if (!ev.target.closest("button")) pick(); } },
      el("button", { class: "ed-aimname", title: "Jump to this region", text: `${i + 1} · Zoom ${pct(r.zoom)}`, onclick: pick }),
      el("small", { text: `${fmt(r.s - c.in)} · stays ${(r.e - r.s).toFixed(1)}s · X ${pct(r.x)} · Y ${pct(r.y)}` }),
      el("button", { class: "btn", text: "Pick", title: "Pick this region's spot on the preview", onclick: () => { ed.regSel = i; startAim(c, "pt", i); } }),
      el("button", { class: "btn danger", text: "×", title: "Remove this region", "aria-label": `Remove region ${i + 1}`, onclick: () => { snap(); Clips.removeRegion(c, i); ed.regSel = 0; redo(); } }));
  }));
  // How long the selected region stays, and how much it zooms.
  const room = (rs[sel + 1] ? rs[sel + 1].s - 0.02 : c.out) - g.s;
  let snapped = false;
  const edit = (patch) => { if (!snapped) { snap(); snapped = true; } Clips.setRegion(c, sel, patch); live(); };
  const done = () => { snapped = false; redo(); };
  const stayOut = el("span", { class: "ed-vol", text: `${(g.e - g.s).toFixed(1)}s` });
  const stay = el("input", { type: "range", min: String(Clips.REGION_MIN * 10), max: String(Math.max(Clips.REGION_MIN * 10 + 1, Math.floor(room * 10))), step: "1", value: String(Math.round((g.e - g.s) * 10)), "aria-label": "How long this zoom stays" });
  stay.addEventListener("input", () => { edit({ e: g.s + Number(stay.value) / 10 }); stayOut.textContent = `${(g.e - g.s).toFixed(1)}s`; });
  stay.addEventListener("change", done);
  // How long this one region takes to zoom in and out. 0 is a hard cut.
  const rampRow = (k) => {
    const len = Clips.regionRamps(c, sel), back = !!c.rev, said = (k === "in") !== back ? "in" : "out", joined = k === "in" ? len.joinIn : len.joinOut, max = k === "in" ? len.maxIn : len.maxOut;
    const key = k === "in" ? "tin" : "tout", read = () => Clips.regionRamps(c, sel)[k];
    const out = el("span", { class: "ed-vol", text: rampText(read()) });
    const range = el("input", { type: "range", min: "0", max: String(Math.max(5, Math.floor(max * 100))), step: "5", value: String(Math.round(read() * 100)), "aria-label": `How long zoom ${said} takes`, title: joined ? "This region joins its neighbour, so the picture moves straight across" : `0 = a hard cut` });
    range.disabled = max < RAMP_SNAP;
    range.addEventListener("input", () => { edit({ [key]: Number(range.value) / 100 }); out.textContent = rampText(read()); });
    range.addEventListener("change", done);
    const chips = [["Cut", 0], ...REGION_PICKS].map(([label, v]) => el("button", { class: "chip" + (!joined && Math.abs(read() - v) < 0.01 ? " on" : ""), text: label, disabled: v > max + 1e-6 ? "" : undefined, title: v ? `Zoom ${said} takes ${v} s` : `Zoom ${said} at once`, onclick: () => { snapped = false; edit({ [key]: v }); done(); } }));
    return el("div", { class: "ed-stopzoom" }, el("span", { text: `Zoom ${said} takes` }), range, out, el("div", { class: "chips ed-chips" }, chips));
  };
  const zOut = el("span", { class: "ed-vol", text: pct(g.zoom) });
  const zr = el("input", { type: "range", min: "100", max: String(Clips.ZOOM_MAX * 100), step: "5", value: String(Math.round(g.zoom * 100)), "aria-label": "Zoom of this region" });
  zr.addEventListener("input", () => { edit({ zoom: Number(zr.value) / 100 }); zOut.textContent = pct(g.zoom); });
  zr.addEventListener("change", done);
  const zChips = [150, 200, 300].map((v) => el("button", { class: "chip", text: `${v}%`, onclick: () => { snapped = false; edit({ zoom: v / 100 }); done(); } }));
  return el("div", { class: "ed-aimwrap" },
    el("p", { class: "ed-note" }, el("b", { text: "Zoom regions" })),
    el("p", { class: "ed-note", text: "Each block on the Zoom row is how long the zoom stays. Drag a block to move it, drag its ends to make it shorter or longer, like a clip. The tails on each side are the zoom in and the zoom out: drag their ends to make them slower or faster." }),
    el("div", { class: "ed-row" }, eye),
    list,
    el("div", { class: "ed-stopzoom" }, el("span", { text: `Region ${sel + 1} stays` }), stay, stayOut),
    el("div", { class: "ed-stopzoom" }, el("span", { text: `Region ${sel + 1} zoom` }), zr, zOut, el("div", { class: "chips ed-chips" }, zChips)),
    ...(c.rev ? ["out", "in"] : ["in", "out"]).map(rampRow),
    zoomMoveSpeed(c, redo),
    el("div", { class: "ed-row" },
      el("button", { class: "btn", text: "+ Add region at playhead", title: "A new 2 s region where the playhead is, if there is room", onclick: () => addZoomBlock(c, redo) }),
      el("button", { class: "btn", text: "Redraw zoom regions", title: "Pick the zoom amount and click new dots in order, replacing these regions", onclick: () => startDraw(c) }),
      el("button", { class: "btn danger", text: "Remove all", title: "Back to no zoom regions", onclick: () => { snap(); Clips.clearRegions(c); ed.regSel = 0; redo(); } })));
}

function zoomTargetPanel(c) {
  if (ed.aiming?.mode !== "draw" && Clips.hasRegions(c)) return regionsPanel(c);
  const path = c.auto?.aim || [];
  const moving = path.length > 0;
  const base = Clips.aimAt(c, c.in);
  const pct = (v) => `${Math.round(v * 100)}%`;
  const redo = () => { ed.dirty = true; ed.lastT = -1; ed.fxKey = ""; ed.aimSig = ""; renderProps(); renderLanes(); };
  const corner = (label, x, y) => el("button", { class: "btn", text: label, onclick: () => { snap(); Clips.setAim(c, x, y, c.in, false); redo(); } });
  const eye = el("button", { class: "btn ed-aimbtn", "aria-pressed": String(ed.showAim), title: "Show or hide the crosshair on the preview, to see where the zoom is aimed", onclick: () => { ed.showAim = !ed.showAim; ed.aimSig = ""; syncAimOver(); renderProps(); } },
    edIcon(ed.showAim ? "eye" : "eyeoff"), ed.showAim ? "Crosshair shown" : "Crosshair hidden");
  if (ed.aiming?.mode === "draw" && ed.aiming.id === c.id) return drawPanel(c);
  const kids = [
    el("p", { class: "ed-note" }, el("b", { text: "Zoom target" })),
    el("p", { class: "ed-note", text: "Where the zoom closes in. Pick any spot on the picture, such as a corner. It only shows once Zoom is above 100%." }),
    el("div", { class: "ed-row" }, eye, el("span", { class: "ed-vol", text: `${pct(base.x)}, ${pct(base.y)}` })),
  ];
  if (!moving) {
    kids.push(ed.aimAsk
      ? el("div", { class: "ed-aimask" },
        el("b", { text: "One spot or several?" }),
        el("div", { class: "ed-row" },
          el("button", { class: "btn primary", text: "One spot", title: "The zoom aims at one place the whole clip", onclick: () => startAim(c, "spot") }),
          el("button", { class: "btn primary", text: "Several spots", title: "The zoom moves between places along the clip; X and Y get a line each on the timeline", onclick: () => startDraw(c) }),
          el("button", { class: "btn", text: "Cancel", onclick: cancelAim })))
      : el("div", { class: "ed-row" }, el("button", { class: "btn primary ed-aimbtn", onclick: () => { ed.aimAsk = true; renderProps(); } }, edIcon("target"), "Pick spot on preview")),
    el("div", { class: "ed-row" }, corner("Centre", 0.5, 0.5), corner("Top left", 0.1, 0.1), corner("Top right", 0.9, 0.1), corner("Bottom left", 0.1, 0.9), corner("Bottom right", 0.9, 0.9)));
  }
  kids.push(checkBox("Move around (zoom travels between spots)", moving, (v) => {
    snap();
    if (v) { Clips.setAim(c, base.x, base.y, c.in, true); ed.autoKey = "zoom"; }
    else { c.aim = { ...base }; Clips.clearAim(c); }
    ed.aimAsk = false;
    redo();
  }));
  if (moving) {
    kids.push(
      el("p", { class: "ed-note", text: "The zoom starts at Start, glides through each stop and ends at End. Pick each spot on the preview, or shape the X and Y lines on the timeline." }),
      el("div", { class: "ed-aimlist" }, path.map((p, i) => {
        const name = i === 0 ? "Start" : i === path.length - 1 ? "End" : `Stop ${i}`;
        const pick = () => { ed.stopSel = i; seek(Clips.toTimeline(c, p.s)); renderProps(); };
        const row = el("div", { class: "ed-aimrow" + (i === Math.min(ed.stopSel ?? 0, path.length - 1) ? " on" : ""), title: "Select this stop", onclick: (ev) => { if (!ev.target.closest("button")) pick(); } },
          el("button", { class: "ed-aimname", title: "Jump to this moment", text: `${i + 1} · ${name}`, onclick: pick }),
          el("small", { text: `${fmt(p.s - c.in)} · X ${pct(p.x)} · Y ${pct(p.y)}` }),
          el("button", { class: "btn", text: "Pick", title: "Pick this spot on the preview", onclick: () => startAim(c, "pt", i) }),
          i > 0 && i < path.length - 1 ? el("button", { class: "btn danger", text: "×", title: "Remove this stop", "aria-label": `Remove stop ${i}`, onclick: () => { snap(); Clips.removeAim(c, i); redo(); } }) : el("span"));
        return row;
      })),
      stopZoom(c, path[Math.min(ed.stopSel ?? 0, path.length - 1)], redo, Math.min(ed.stopSel ?? 0, path.length - 1)),
      zoomMoveSpeed(c, redo),
      el("div", { class: "ed-row" },
        el("button", { class: "btn", text: "+ Add stop at playhead", title: "Adds a stop here as many times as you like, then Pick its spot or drag it on the chart", onclick: () => addStopHere(c, redo) }),
        el("button", { class: "btn", text: "Redraw zoom regions", title: "Pick the zoom amount and click new dots in order, replacing these stops", onclick: () => startDraw(c) })));
  }
  if (!moving && Clips.hasAuto(c, "zoom")) kids.push(zoomMoveSpeed(c, redo));
  return el("div", { class: "ed-aimwrap" }, ...kids);
}

/// Mirror and rotate buttons of the Video tab.
function orientPanel(s) {
  const tog = (label, key, title) => el("button", { class: "btn", "aria-pressed": String(!!s[key]), title, onclick: () => orientClip(s, { [key]: !s[key] }) }, label);
  return el("div", {},
    el("h4", { class: "ed-sub", text: "Mirror and rotate" }),
    el("div", { class: "ed-row" },
      tog("Mirror left-right", "flipH", "Flip the picture sideways"),
      tog("Mirror up-down", "flipV", "Flip the picture upside down")),
    el("div", { class: "ed-row" },
      el("button", { class: "btn", title: "Turn the picture a quarter turn to the left", onclick: () => rotateClip(s, -90) }, "Rotate ⟲ 90°"),
      el("button", { class: "btn", title: "Turn the picture a quarter turn to the right", onclick: () => rotateClip(s, 90) }, "Rotate ⟳ 90°"),
      el("span", { class: "ed-note", text: s.rot ? `${s.rot}°` : "Not rotated" }),
      Clips.hasOrient(s) ? el("button", { class: "btn", text: "Reset", onclick: () => orientClip(s, { flipH: false, flipV: false, rot: 0 }) }) : null),
    ed.clips.length > 1 ? el("div", { class: "ed-row" },
      el("button", { class: "btn", title: "Give every clip this same mirror and turn, so the crop frame fits them all", onclick: () => orientAll(s) }, "Use on every clip")) : null,
    el("p", { class: "ed-note", text: "Text and pictures you add stay as they are. A sideways turn is fitted inside the frame with black sides." }));
}

function clipPanel(s) {
  const edit = (patch, redraw = false) => { Object.assign(s, patch); ed.lastT = -1; ed.fxKey = ""; ed.dirty = true; applyVolumes(); if (patch.speed != null) clipsChanged(); else renderSections(); if (redraw) renderProps(); };
  const tabs = [["video", "Video"], ["audio", "Audio"], ["speed", "Speed"], ["look", "Preview"], ["tr", "Transition"]];
  const bar = el("div", { class: "ed-rtabs", role: "tablist" }, tabs.map(([id, label]) => el("button", {
    class: "ed-rtab", role: "tab", text: label, "aria-selected": String(ed.clipTab === id), onclick: () => { ed.clipTab = id; renderProps(); },
  })));
  const kids = [el("p", { class: "ed-note", text: `${s.name || "Clip"} · ${fmt(s.in)} – ${fmt(s.out)} · plays ${fmt(Clips.clipLen(s))}` })];
  if (ed.clipTab === "video") {
    kids.push(chipGroup("Zoom", ZOOMS, s.zoom, (v) => { snap(); if (Clips.hasRegions(s)) { s.regions.forEach((g) => { g.zoom = v; }); Clips.applyRegions(s); } edit({ zoom: v }, true); }),
      numSlider("Zoom", s.zoom * 100, 100, 300, 5, (v) => `${Math.round(v)}%`, (v) => { s.zoom = v / 100; if (Clips.hasRegions(s)) { s.regions.forEach((g) => { g.zoom = s.zoom; }); Clips.applyRegions(s); } ed.lastT = -1; ed.fxKey = ""; renderSections(); }),
      zoomTargetPanel(s),
      chipGroup("Picture", [["fit", "Fit"], ["fill", "Fill"]], s.fit || "fit", (v) => { snap(); edit({ fit: v }, true); }),
      el("p", { class: "ed-note", text: "Fit keeps the whole picture; Fill crops the edges to cover the frame." }),
      el("div", { class: "ed-row" }, el("button", { class: "btn", onclick: gotoCrop }, edIcon("crop"), `Crop: ${ASPECTS.find(([v]) => v === ed.aspect)[1]}`)),
      s.freeze ? null : orientPanel(s),
      el("div", { class: "ed-row" },
        el("button", { class: "btn", text: "Split at playhead", onclick: () => splitHere() }),
        el("button", { class: "btn", text: "Duplicate", onclick: () => duplicateClip(s.id) }),
        el("button", { class: "btn danger", text: "Delete clip", onclick: () => deleteClip(s.id) })));
  } else if (ed.clipTab === "audio") {
    const m = el("button", { class: "mx-btn mute", text: "M", title: "Mute this clip", "aria-pressed": String(!!s.mute), onclick: () => { snap(); edit({ mute: !s.mute }, true); } });
    const vol = numSlider("Volume", s.vol ?? 100, 0, 200, 5, (v) => `${Math.round(v)}%`, (v) => { s.vol = v; applyVolumes(); renderSections(); });
    vol.append(m);
    kids.push(vol, el("p", { class: "ed-note", text: "Only this clip. The track volumes (Audio tab with nothing picked) still apply on top." }));
    if (!s.freeze) {
      const fade = (label, key, other) => numSlider(label, s[key] || 0, 0, Math.max(0.1, Clips.maxFade(s, other)), 0.1, (v) => (v ? `${(+v).toFixed(1)} s` : "Off"),
        (v) => { if (v) s[key] = v; else delete s[key]; ed.fadeMul = undefined; ed.volFor = undefined; ed.lastT = -1; renderSections(); });
      const sl = [fade("Fade in", "fadeIn", s.fadeOut), fade("Fade out", "fadeOut", s.fadeIn)];
      sl.forEach((x) => x.querySelector("input").addEventListener("pointerdown", () => snap()));
      kids.push(el("h4", { class: "ed-sub", text: "Fades" }), ...sl,
        el("p", { class: "ed-note", text: "A straight ramp at the clip's start and end. You can also drag the dots at the top corners of the clip on the timeline. Saved in the video too." }));
      if (s.fadeIn || s.fadeOut) kids.push(el("div", { class: "ed-row" }, el("button", { class: "btn", text: "Remove fades", onclick: () => { snap(); delete s.fadeIn; delete s.fadeOut; ed.fadeMul = undefined; ed.volFor = undefined; ed.dirty = true; renderSections(); renderProps(); } })));
    }
  } else if (ed.clipTab === "speed") {
    kids.push(chipGroup("Speed", [[0.1, "0.1×"], [0.25, "0.25×"], [0.5, "0.5×"], [1, "1×"], [1.5, "1.5×"], [2, "2×"], [4, "4×"], [10, "10×"], [100, "100×"]], s.speed, (v) => { snap(); edit({ speed: v }, true); }),
      numSlider("Speed", clamp(s.speed, 0.1, 4), 0.1, 4, 0.05, (v) => `${(+v).toFixed(2)}×`, (v) => { s.speed = v; ed.lastT = -1; clipsChanged(); }),
      el("p", { class: "ed-note", text: "Sound keeps its pitch in the saved video. The preview shifts pitch at other speeds." + (s.speed > 4 ? " The slider covers 0.1× to 4×; use the buttons for faster." : "") }),
      s.freeze ? null : curvePanel(s));
  } else if (ed.clipTab === "look") {
    kids.push(lookPanel(s));
  } else if (!touching(s)) {
    kids.push(el("p", { class: "ed-note", text: "A transition sits on the cut before a clip, and the two clips must touch. Pick a clip that starts where another ends." }));
  } else kids.push(clipPanelTrans(s));
  return el("div", {}, bar, ...kids.filter(Boolean));
}

const BZ_SHAPES = [["straight", "Straight"], ["in", "Ease in"], ["out", "Ease out"], ["smooth", "Smooth"], ["sharp", "Sharp"]];
const bzName = (bz) => {
  const k = Object.keys(Clips.BEZIERS).find((n) => { const v = Clips.BEZIERS[n]; return v ? bz && v.every((x, i) => Math.abs(x - bz[i]) < 1e-6) : !bz; });
  return k || "custom";
};
/// Shape the move between two speed points: presets, or drag the two handles of a bezier curve. The chart and the saved video follow it.
function curvePanel(s) {
  const pts = s.auto?.speed || [];
  if (pts.length < 2) return el("p", { class: "ed-note", text: "Add speed points on the chart (or pick a ramp) to shape the move between them with a curve." });
  const seg = clamp(ed.bzSeg ?? 1, 1, pts.length - 1);
  const set = (list, bz) => { for (const i of list) { if (bz) pts[i].bz = [...bz]; else delete pts[i].bz; } ed.dirty = true; ed.lastT = -1; clipsChanged(); };
  const W = 168, H = 168, PAD = 14, X = (v) => PAD + v * (W - 2 * PAD), Y = (v) => H - PAD - v * (H - 2 * PAD);
  const bz = Clips.cleanBz(pts[seg].bz) || [0.33, 0.33, 0.67, 0.67];
  const svg = svgNode("svg", { class: "ed-bz-svg", width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Speed curve between two points" });
  const draw = () => {
    const kids = [svgNode("rect", { class: "ed-bz-box", x: X(0), y: Y(1), width: X(1) - X(0), height: Y(0) - Y(1) })];
    kids.push(svgNode("line", { class: "ed-bz-diag", x1: X(0), y1: Y(0), x2: X(1), y2: Y(1) }));
    kids.push(svgNode("line", { class: "ed-bz-arm", x1: X(0), y1: Y(0), x2: X(bz[0]), y2: Y(bz[1]) }), svgNode("line", { class: "ed-bz-arm", x1: X(1), y1: Y(1), x2: X(bz[2]), y2: Y(bz[3]) }));
    const d = [`M${X(0)},${Y(0)}`];
    for (let i = 1; i <= 40; i++) d.push(`L${X(i / 40).toFixed(1)},${Y(Clips.bezier(bz[0], bz[1], bz[2], bz[3], i / 40)).toFixed(1)}`);
    kids.push(svgNode("path", { class: "ed-bz-curve", d: d.join(" ") }));
    kids.push(svgNode("circle", { class: "ed-bz-h", "data-h": 0, cx: X(bz[0]), cy: Y(bz[1]), r: 6 }), svgNode("circle", { class: "ed-bz-h", "data-h": 1, cx: X(bz[2]), cy: Y(bz[3]), r: 6 }));
    svg.replaceChildren(...kids);
  };
  svg.addEventListener("pointerdown", (e) => {
    const h = e.target.getAttribute?.("data-h");
    if (e.button !== 0 || h == null) return;
    e.preventDefault(); e.stopPropagation();
    snap(); svg.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const r = svg.getBoundingClientRect(), x = clamp((ev.clientX - r.left - PAD) / (W - 2 * PAD), 0, 1), y = clamp(1 - (ev.clientY - r.top - PAD) / (H - 2 * PAD), -0.5, 1.5);
      bz[h * 2] = Math.round(x * 100) / 100; bz[h * 2 + 1] = Math.round(y * 100) / 100;
      pts[seg].bz = [...bz]; ed.dirty = true; ed.lastT = -1; draw();
    };
    const up = () => { svg.removeEventListener("pointermove", move); svg.removeEventListener("pointerup", up); clipsChanged(); };
    svg.addEventListener("pointermove", move); svg.addEventListener("pointerup", up);
  });
  draw();
  const segs = pts.slice(1).map((_, i) => [i + 1, `${i + 1}→${i + 2}`]);
  return el("div", {},
    el("h4", { class: "ed-sub", text: "Speed curve" }),
    el("p", { class: "ed-note", text: "Pick the move between two speed points, then its shape. Drag the two round handles for a custom curve. A steep start means the change happens early." }),
    segs.length > 1 ? chipGroup("Move", segs, seg, (v) => { ed.bzSeg = v; }) : null,
    chipGroup("Shape", [...BZ_SHAPES, ...(bzName(pts[seg].bz) === "custom" ? [["custom", "Custom"]] : [])], bzName(pts[seg].bz), (v) => {
      if (v === "custom") return;
      snap(); set([seg], Clips.BEZIERS[v]);
    }),
    el("div", { class: "ed-bz" }, svg),
    segs.length > 1 ? el("div", { class: "ed-row" }, el("button", { class: "btn", text: "Use this shape on every move", onclick: () => { snap(); set(pts.map((_, i) => i).slice(1), pts[seg].bz ? Clips.cleanBz(pts[seg].bz) : null); } })) : null);
}

function rotatePanel(it) {
  const set = (v) => { let r = ((v % 360) + 360) % 360; if (r > 180) r -= 360; it.rot = r; ed.dirty = true; };
  return el("div", {},
    numSlider("Angle", it.rot || 0, -180, 180, 1, (v) => `${Math.round(v)}°`, set),
    el("div", { class: "ed-row" },
      el("button", { class: "btn", text: "−90°", onclick: () => { snap(); set((it.rot || 0) - 90); renderProps(); } }),
      el("button", { class: "btn", text: "+90°", onclick: () => { snap(); set((it.rot || 0) + 90); renderProps(); } }),
      el("button", { class: "btn", text: "Reset", onclick: () => { snap(); it.rot = 0; ed.dirty = true; renderProps(); } })));
}

/// Animation controls: Start / End switch, a bar showing where each plays on the item's time, tiles, timing.
const FAV_AN_KEY = "archy.editor.favAnims";
function favAnims() { try { const v = JSON.parse(localStorage.getItem(FAV_AN_KEY) || "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; } }
function toggleFavAnim(id) {
  const f = favAnims(), i = f.indexOf(id);
  if (i >= 0) f.splice(i, 1); else f.push(id);
  try { localStorage.setItem(FAV_AN_KEY, JSON.stringify(f)); } catch { toast("Couldn't save favourites on this PC"); }
}
let anQuery = "";
function animatePanel(it) {
  const a = anOf(it);
  const put = (patch, redraw = false) => { it.an = { ...anOf(it), ...patch }; ed.dirty = true; ed.lastT = -1; ed.fxKey = ""; if (redraw) renderProps(); };
  const isClip = !it.kind;
  const side = ed.anTab === "out" ? "out" : "in";
  const kinds = side === "in" && it.kind === "text" ? AN_IN : AN_IN.filter(([v]) => v !== "type");
  const shown = isClip ? Clips.clipLen(it) : it.end - it.start;
  const top = Math.max(0.2, Math.min(3, +(shown * 0.9).toFixed(1)));
  const s1 = (v) => `${(+v).toFixed(2)} s`;
  const durKey = side === "in" ? "inDur" : "outDur", delayKey = side === "in" ? "inDelay" : "outDelay";
  const cur = a[side];

  const bar = animBar(it, shown, top, put);
  const seg = el("div", { class: "seg ed-anseg", role: "tablist" }, [["in", "Start"], ["out", "End"]].map(([id, label]) => el("button", {
    class: id === side ? "on" : "", role: "tab", "aria-selected": String(id === side), text: label + (a[id] !== "none" ? " ●" : ""),
    onclick: () => { ed.anTab = id; renderProps(); },
  })));
  const kids = [
    seg, bar,
    el("p", { class: "ed-note", text: `Shows for ${shown.toFixed(1)} s. ${side === "in" ? "How it appears when its time begins." : "How it leaves just before its time is over."} Press a tile’s ▶ (or pick it) to see it move.` }),
    (() => {
      const q = el("input", { class: "input ed-fontq", type: "search", placeholder: "Search animations", value: anQuery, "aria-label": "Search animations" });
      q.addEventListener("input", () => { anQuery = q.value; const at = q.selectionStart; renderProps(); const nq = document.querySelector('.ed-fontq[aria-label="Search animations"]'); if (nq) { nq.focus(); nq.setSelectionRange(at, at); } });
      const faved = cur !== "none" && favAnims().includes(cur);
      return el("div", { class: "ed-row" }, q, cur !== "none" ? el("button", { class: "btn", text: faved ? "★ Favourite" : "☆ Favourite", "aria-pressed": String(faved),
        title: "Pin this animation to the top of the list", onclick: () => { toggleFavAnim(cur); renderProps(); } }) : null);
    })(),
    ...(Clips.animFilter(kinds, favAnims(), anQuery).length ? [] : [el("p", { class: "ed-note", text: `No animation matches "${anQuery}". Clear the search to see them all.` })]),
    animationTiles(Clips.animFilter(kinds, favAnims(), anQuery), cur, side, (v) => { snap(); put({ [side]: v }, true); replay(it); }),
    ...(side === "in" && cur !== "none" && Clips.animOutFor(cur) && anOf(it).out === "none" ? [el("button", { class: "btn", text: `Match the end: ${(AN_IN.find(([id]) => id === Clips.animOutFor(cur)) || [])[1] || Clips.animOutFor(cur)}`,
      title: "Give it the end animation that goes with this start", onclick: () => { snap(); put({ out: Clips.animOutFor(cur) }); ed.anTab = "out"; renderProps(); } })] : []),
  ];
  if (cur !== "none") {
    kids.push(
      numSlider("Length", Math.min(a[durKey], top), 0.1, top, 0.05, s1, (v) => { put({ [durKey]: v }); refreshAnimBar(); }),
      numSlider(side === "in" ? "Wait before" : "Finish early", Math.min(a[delayKey], top), 0, top, 0.05, s1, (v) => { put({ [delayKey]: v }); refreshAnimBar(); }),
      el("p", { class: "ed-note", text: side === "in" ? "Length: how long the move takes. Wait before: how long it stays hidden before starting." : "Length: how long the move takes. Finish early: how long before the very end it is already gone." }));
    if (/^slide/.test(cur)) kids.push(numSlider("Slide distance", a.dist, 5, 100, 1, (v) => `${Math.round(v)}%`, (v) => put({ dist: v })));
    kids.push(chipGroup("Easing", AN_EASE, a.ease, (v) => put({ ease: v }, true)));
  }
  kids.push(el("div", { class: "ed-row" },
    el("button", { class: "btn", text: "Replay", onclick: () => replay(it) }),
    el("button", { class: "btn", text: "Copy to all", onclick: () => {
      snap();
      if (isClip) ed.clips.forEach((x) => { if (x !== it) x.an = { ...a }; });
      else ed.items.forEach((x) => { if (x !== it && x.kind !== "audio") x.an = { ...a, in: x.kind !== "text" && a.in === "type" ? "none" : a.in }; });
      ed.dirty = true; toast(isClip ? "Animation copied to every clip" : "Animation copied to every item");
    } }),
    el("button", { class: "btn", text: "Reset", onclick: () => { snap(); delete it.an; ed.dirty = true; renderProps(); } })),
    el("p", { class: "ed-note", text: "Saved in the video too, for clips, text and stickers." }));
  return el("div", {}, ...kids);
}

let animBarRedraw = null;
const refreshAnimBar = () => { if (animBarRedraw) animBarRedraw(); };

/// The item's time as a bar: the Start move at the left, the End move at the right, the item sitting still between.
/// Drag the inner edge of a coloured part (or press the arrow keys on it) to change its length.
function animBar(it, shown, top, put) {
  const track = el("div", { class: "ed-antl", role: "group", "aria-label": "Where the start and end animations play" });
  const inZone = el("span", { class: "z in", title: "Start animation" }), outZone = el("span", { class: "z out", title: "End animation" });
  const inH = el("span", { class: "h", role: "slider", tabindex: "0", "aria-label": "Start length", "aria-valuemin": "0.1", "aria-valuemax": String(top) });
  const outH = el("span", { class: "h", role: "slider", tabindex: "0", "aria-label": "End length", "aria-valuemin": "0.1", "aria-valuemax": String(top) });
  inZone.append(inH); outZone.append(outH);
  const hint = el("small", { class: "ed-antl-t" });
  track.append(inZone, outZone);
  const pct = (v) => `${Math.max(0, Math.min(100, (v / shown) * 100)).toFixed(2)}%`;
  const draw = () => {
    const a = anOf(it);
    const inOn = a.in !== "none", outOn = a.out !== "none";
    inZone.style.display = inOn ? "" : "none"; outZone.style.display = outOn ? "" : "none";
    inZone.style.left = pct(a.inDelay); inZone.style.width = pct(Math.min(a.inDur, shown - a.inDelay));
    outZone.style.right = pct(a.outDelay); outZone.style.width = pct(Math.min(a.outDur, shown - a.outDelay));
    inH.setAttribute("aria-valuenow", a.inDur.toFixed(2)); outH.setAttribute("aria-valuenow", a.outDur.toFixed(2));
    hint.textContent = `${inOn ? `Start ${a.inDur.toFixed(1)} s` : "No start"} · ${outOn ? `End ${a.outDur.toFixed(1)} s` : "No end"}`;
  };
  animBarRedraw = draw;
  const setDur = (key, v) => { put({ [key]: Math.round(Math.max(0.1, Math.min(top, v)) * 20) / 20 }); draw(); };
  const drag = (h, key, dir) => {
    h.addEventListener("pointerdown", (e) => {
      e.preventDefault(); e.stopPropagation();
      h.setPointerCapture(e.pointerId);
      snap();
      const w = track.getBoundingClientRect().width || 1, x0 = e.clientX, v0 = anOf(it)[key];
      const move = (ev) => setDur(key, v0 + dir * ((ev.clientX - x0) / w) * shown);
      const up = () => { h.removeEventListener("pointermove", move); h.removeEventListener("pointerup", up); renderProps(); };
      h.addEventListener("pointermove", move); h.addEventListener("pointerup", up);
    });
    h.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault(); e.stopPropagation();
      setDur(key, anOf(it)[key] + (e.key === "ArrowRight" ? dir : -dir) * 0.05);
    });
  };
  drag(inH, "inDur", 1); drag(outH, "outDur", -1);
  draw();
  return el("div", { class: "ed-antl-wrap" }, track, hint);
}

/// Jump the playhead just before the item so its animation plays from the beginning.
function replay(it) {
  if (!it.kind) { seek(Math.max(0, it.start)); setPlaying(true); return; }
  const v = ed.dom.video;
  v.currentTime = Math.max(0, it.start - 0.01);
  if (v.paused) v.play?.();
  ed.dirty = true;
}

function renderProps() {
  renderTools();
  const it = selectedItem();
  const box = ed.dom.props;
  const clip = !it ? selectedClip() : null;
  ed.dom.showTab("right", it || clip ? "sel" : "audio");
  const kind = it ? (it.cap ? "Caption" : it.kind[0].toUpperCase() + it.kind.slice(1)) : clip ? "Clip" : null;
  ed.dom.rhead.replaceChildren(...(kind ? [`${kind} · `, el("b", { text: it ? (it.text || it.name || kind) : clip.name })] : ["Nothing selected · ", el("b", { text: "whole project" })]));
  if (clip) { box.replaceChildren(clipPanel(clip)); return; }
  if (!it) {
    box.replaceChildren(el("p", { class: "ed-note", text: "Press + on a Text track to add text, or drag an image, video, GIF or sound from the left onto the clip. Click anything on the video or the tracks to change it; drag it on the video to move it, and drag its corner to resize." }));
    return;
  }
  const kids = [];
  if (ed.rsubFor !== it) { ed.rsubFor = it; ed.rsub = "basic"; }
  if (it.kind !== "audio") {
    const tabs = it.kind === "cover" ? [["basic", "Basic"], ["auto", "Automate"]] : [["basic", "Basic"], ["anim", "Animate"], ["kf", "Keyframes & 3D"], ["auto", "Automate"]];
    kids.push(el("div", { class: "seg ed-anseg", role: "tablist" }, tabs.map(([id, label]) => el("button", {
      class: id === ed.rsub ? "on" : "", role: "tab", "aria-selected": String(id === ed.rsub), text: label,
      onclick: () => { ed.rsub = id; renderProps(); },
    }))));
    if (ed.rsub === "anim" && it.kind !== "cover") { box.replaceChildren(...kids, animatePanel(it)); return; }
    if (ed.rsub === "kf" && it.kind !== "cover") { box.replaceChildren(...kids, keyframePanel(it)); return; }
    if (ed.rsub === "auto") { box.replaceChildren(...kids, automatePanel(it)); return; }
  }
  if (it.kind === "text") {
    const input = el("textarea", { rows: "2", "aria-label": "Text" });
    input.value = it.text;
    input.addEventListener("input", () => { it.text = input.value; ed.dirty = true; });
    input.addEventListener("change", renderLanes);
    const spkName = it.cap ? (() => {
      const sp = capSpeaker(it.speaker), n = it.speaker;
      const nm = el("input", { class: "input cap-name", value: sp.name, "aria-label": "Rename this speaker", maxlength: "24", placeholder: `User ${n + 1}` });
      nm.addEventListener("input", () => { sp.name = nm.value.trim() || `User ${n + 1}`; ed.dirty = true; renderLanes(); });
      nm.addEventListener("change", () => { nm.value = sp.name; renderCaptions(); renderProps(); });
      return el("div", { class: "ed-colorrow" }, el("span", { class: "ed-note", text: "Speaker name (renames all their captions)" }), nm);
    })() : null;
    kids.push(input,
      ...(spkName ? [spkName] : []),
      ...(it.cap ? [chipGroup("Who says this", [...ed.cap.spk.map((sp, i) => [i, sp.name, ""]), [ed.cap.spk.length, "New person", ""]], it.speaker, (v) => {
        snap(); it.speaker = v; it.moved = false; styleCaption(it); ed.dirty = true; renderLanes(); renderCaptions(); renderProps();
      })] : []),
      stylesRow(it),
      fontPicker(it.font, (v) => (it.font = v)),
      sizeSlider("Size", it.size * 100, 2, 30, (v) => (it.size = v / 100), 100),
      colorRow("Text colour", it.color, (v) => { it.color = v; }, false),
      el("div", { class: "ed-row" },
        boldBox(it),
        checkBox("Italic", !!it.italic, (v) => { it.italic = v; }),
        checkBox("Shadow", !!it.shadow, (v) => { it.shadow = v; }),
        ...(it.cap ? [checkBox("Keep this line's own look", !!it.own, (v) => { it.own = v; if (!v) styleCaption(it); })] : []),
        checkBox("ALL CAPS", !!it.upper, (v) => { it.upper = v; })),
      chipGroup("Align", [["left", "Left", ""], ["center", "Centre", ""], ["right", "Right", ""]], it.align || "center", (v) => { it.align = v; }),
      el("div", { class: "ed-row" }, checkBox("Outline", !!it.outline, (v) => { it.outline = v; renderProps(); })),
      ...(it.outline ? [
        colorRow("Outline colour", it.outlineColor || "#000000", (v) => { it.outlineColor = v; }, false),
        numSlider("Outline width", (it.outlineW ?? 0.14) * 100, 2, 30, 1, (v) => `${Math.round(v)}%`, (v) => { it.outlineW = v / 100; })] : []),
      colorRow("Background box", it.bg || "", (v) => { it.bg = v || null; }, true),
      numSlider("Letter spacing", (it.spacing || 0) * 100, 0, 40, 1, (v) => `${Math.round(v)}%`, (v) => { it.spacing = v / 100; }),
      numSlider("Line height", (it.lineGap || 1) * 100, 60, 200, 5, (v) => `${Math.round(v)}%`, (v) => { it.lineGap = v / 100; }),
      numSlider("Opacity", (it.opacity ?? 1) * 100, 10, 100, 5, (v) => `${Math.round(v)}%`, (v) => { it.opacity = v / 100; }));
  } else if (it.kind === "audio") {
    const len = it.media.info.duration;
    const out = el("span", { class: "ed-vol", text: `${it.volume}%` });
    const range = el("input", { type: "range", min: "0", max: "200", step: "5", value: String(it.volume), "aria-label": "Volume" });
    range.addEventListener("input", () => { it.volume = Number(range.value); out.textContent = `${it.volume}%`; });
    kids.push(el("p", { class: "ed-note", text: `${it.name} · ${len.toFixed(1)} s · on ${audioLane(it.lane).name}${it.offset > 0.05 ? ` · starts ${it.offset.toFixed(1)} s in` : ""}` }),
      el("div", { class: "ed-slider ed-row" }, el("span", { text: "Volume" }), range, out),
      el("p", { class: "ed-note", text: "Drag the ends of its bar to trim it. The track's own volume and M (mute) are on the left of the track." }));
  } else if (it.kind === "video") {
    const len = it.media.info.duration;
    kids.push(el("p", { class: "ed-note", text: `${it.name} · ${len.toFixed(1)} s${it.end - it.start > len - (it.offset || 0) + 0.05 ? " · loops to fill its time" : ""}` }),
      sizeSlider("Size", it.w * 100, 5, 150, (v) => (it.w = v / 100)));
    if (it.media.info.has_audio) {
      const out = el("span", { class: "ed-vol", text: `${it.volume}%` });
      const range = el("input", { type: "range", min: "0", max: "200", step: "5", value: String(it.volume), "aria-label": "Its sound" });
      range.addEventListener("input", () => { it.volume = Number(range.value); out.textContent = `${it.volume}%`; });
      const mute = el("button", { class: "mx-btn mute", text: "M", title: "Mute this video's sound", "aria-pressed": String(!!it.muted),
        onclick: () => { it.muted = !it.muted; mute.setAttribute("aria-pressed", String(it.muted)); } });
      kids.push(el("div", { class: "ed-slider ed-row" }, el("span", { text: "Sound" }), range, out, mute));
    } else kids.push(el("p", { class: "ed-note", text: "No sound." }));
  } else if (it.kind === "cover") {
    const modes = el("div", { class: "seg", role: "tablist" }, COVER_MODES.map(([id, label, tip]) => el("button", {
      class: id === it.mode ? "on" : "", role: "tab", "aria-selected": String(id === it.mode), text: label, title: tip,
      onclick: () => { snap(); it.mode = id; it.name = label; ed.dirty = true; renderProps(); renderLanes(); },
    })));
    const trk = it.trk ? allTracks().find(({ tr }) => tr.id === it.trk) : null;
    kids.push(modes,
      el("p", { class: "ed-note", text: it.mode === "spotlight" ? "Everything outside the box goes dark." : it.mode === "box" ? "A solid black box over what is under it." : it.mode === "mosaic" ? "The preview shows a coarse blur; the saved video has real square pixels." : "Blurs what is under the box." }),
      numSlider("Width", it.w * 100, 2, 100, 1, (v) => `${Math.round(v)}%`, (v) => { it.w = v / 100; }),
      numSlider("Height", it.h * 100, 2, 100, 1, (v) => `${Math.round(v)}%`, (v) => { it.h = v / 100; }),
      ...(it.mode === "box" ? [] : [numSlider(it.mode === "spotlight" ? "Darkness" : "Strength", (it.amount ?? 0.6) * 100, 0, 100, 5, (v) => `${Math.round(v)}%`, (v) => { it.amount = v / 100; })]),
      el("p", { class: "ed-note", text: trk ? `Following ${trk.tr.name}. Change it in its Automate tab.` : "To make it follow something or move, open its Automate tab above." }));
  } else {
    kids.push(el("p", { class: "ed-note", text: it.name }),
      sizeSlider("Size", it.w * 100, 3, 150, (v) => (it.w = v / 100)));
  }
  if (it.kind === "image" || it.kind === "video") kids.push(numSlider("Opacity", (it.opacity ?? 1) * 100, 10, 100, 5, (v) => `${Math.round(v)}%`, (v) => { it.opacity = v / 100; }));
  if (it.kind === "image" || it.kind === "video") kids.push(maskPanel(it));
  if ((it.kind === "audio" || it.kind === "video") && it.media?.info?.has_audio) kids.push(volumePointsPanel(it));
  if (it.kind !== "audio") kids.push(layerPanel(it));
  if (it.kind !== "audio" && it.kind !== "cover") kids.push(section("Rotate", rotatePanel(it)), el("p", { class: "ed-note", text: "Animations: open the Animate tab above, or the Animations tab on the left." }));
  kids.push(timeInputs(it),
    el("div", { class: "ed-row" },
      it.kind === "audio" ? null : el("button", { class: "btn", text: "Center", onclick: () => { snap(); it.x = 0.5; it.y = 0.5; ed.dirty = true; } }),
      el("button", { class: "btn danger", text: "Delete", onclick: deleteSelected })),
    el("div", { class: "ed-row" },
      el("button", { class: "btn", text: "Split at playhead (S)", onclick: splitItem }),
      el("button", { class: "btn", text: it.kind === "audio" ? "Join audio with next" : "Join with next", onclick: () => joinNext(it) }),
      el("button", { class: "btn", text: it.stuck ? "Unstick" : "Stick to previous", onclick: () => toggleStick(it) })),
    el("p", { class: "ed-note", text: "Stuck items move together and snap with no gap. Undo Ctrl+Z, redo Ctrl+Y." }),
    ...(it.grp ? [el("div", { class: "t2", text: `Group · ${groupOf(it).length} items` }),
      el("div", { class: "ed-row" },
        el("button", { class: "btn", text: "Match group to this", title: "Give the other items of this kind in the group this one's colour, font, opacity, rotation and animation", onclick: () => matchGroup(it) }),
        el("button", { class: "btn", text: "Ungroup", onclick: ungroupPicked }))]
      : ed.multi.size > 1 ? [el("button", { class: "btn", text: `Group ${ed.multi.size} items`, onclick: groupPicked })] : []));
  box.replaceChildren(...kids);
}

// ---------- export ----------
// ---------- crop (9:16, 1:1, ...) ----------
const ASPECTS = [["free", "Free"], ["original", "Original"], ["16:9", "16:9"], ["9:16", "9:16"], ["1:1", "1:1"], ["4:5", "4:5"], ["5:4", "5:4"], ["4:3", "4:3"], ["3:4", "3:4"]];

/// The crop frame as fractions of the clip: the biggest box of the chosen shape,
/// centred on (cropX, cropY) and kept inside the picture. `null` = no crop.
function cropRect(t) {
  if (ed.aspect === "original") return null;
  const moved = t != null && reframeLive() ? Clips.pathAt(ed.reframe.path, t) : null;   // auto-reframe: where the frame is at time t
  if (ed.aspect === "free") return moved ? { ...ed.free, x: moved[0], y: moved[1] } : ed.free;
  const [a, b] = ed.aspect.split(":").map(Number);
  const want = a / b;
  const clip = ed.info.width / ed.info.height;
  const w = want < clip ? want / clip : 1;
  const h = want < clip ? 1 : clip / want;
  const clampTo = (v, size) => Math.min(Math.max(v - size / 2, 0), 1 - size);
  if (moved) return { x: Math.min(Math.max(moved[0], 0), 1 - w), y: Math.min(Math.max(moved[1], 0), 1 - h), w, h };
  return { x: clampTo(ed.cropX, w), y: clampTo(ed.cropY, h), w, h };
}

/// The confirmed crop: the preview shows only this part of the picture (null while still choosing the frame).
function cropView() { return ed.cropView ? cropRect(ed.t) : null; }

/// Show or leave the cropped preview: the stage takes the crop's shape and the picture is moved so only the frame shows.
function applyCropView() {
  const d = ed.dom, v = cropView();
  d.stage.classList.toggle("cropped", !!v);
  if (v) {
    d.stage.style.setProperty("--cl", `${-v.x / v.w * 100}%`);
    d.stage.style.setProperty("--ct", `${-v.y / v.h * 100}%`);
    d.stage.style.setProperty("--cw", `${100 / v.w}%`);
    d.stage.style.setProperty("--ch", `${100 / v.h}%`);
  }
  d.fitStage?.();
  ed.lastT = -1;
  ed.camCss = null; ed.camSize = null;
}

function confirmCrop() {
  if (!cropRect()) return;
  ed.cropView = true;
  renderCrop(); applyCropView();
  toast("Crop applied. This is how the video will be saved. Edit crop to change it");
}

function editCrop() { ed.cropView = false; renderCrop(); applyCropView(); }

function showCrop() {
  const r = cropRect(ed.t);
  const box = ed.dom.crop;
  box.hidden = !r || !!ed.cropView;
  box.classList.toggle("free", ed.aspect === "free");
  if (!r) return;
  Object.assign(box.style, { left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` });
}

/// Dragging the grip moves the frame; the arrow keys nudge it.
function cropDrag(grip) {
  grip.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const stage = ed.dom.stage.getBoundingClientRect();
    const start = { x: e.clientX, y: e.clientY, cx: ed.cropX, cy: ed.cropY };
    const r0 = cropRect();
    if (ed.aspect === "free") {
      const f0 = { ...ed.free };
      const moveFree = (ev) => {
        const x = f0.x + (ev.clientX - start.x) / stage.width, y = f0.y + (ev.clientY - start.y) / stage.height;
        ed.free = { ...f0, x: Math.min(Math.max(x, 0), 1 - f0.w), y: Math.min(Math.max(y, 0), 1 - f0.h) };
        showCrop();
      };
      const upFree = () => { grip.removeEventListener("pointermove", moveFree); grip.removeEventListener("pointerup", upFree); grip.removeEventListener("lostpointercapture", upFree); };
      grip.addEventListener("pointermove", moveFree);
      grip.addEventListener("pointerup", upFree);
      grip.addEventListener("lostpointercapture", upFree);
      return;
    }
    // Start from where the frame really is (it may sit against an edge).
    start.cx = r0.x + r0.w / 2;
    start.cy = r0.y + r0.h / 2;
    const move = (ev) => {
      ed.cropX = start.cx + (ev.clientX - start.x) / stage.width;
      ed.cropY = start.cy + (ev.clientY - start.y) / stage.height;
      const r = cropRect();
      ed.cropX = r.x + r.w / 2;
      ed.cropY = r.y + r.h / 2;
      showCrop();
    };
    const up = () => { grip.removeEventListener("pointermove", move); grip.removeEventListener("pointerup", up); grip.removeEventListener("lostpointercapture", up); };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("lostpointercapture", up);
  });
  grip.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    const dx = { ArrowLeft: -step, ArrowRight: step }[e.key] || 0;
    const dy = { ArrowUp: -step, ArrowDown: step }[e.key] || 0;
    if (!dx && !dy) return;
    e.preventDefault();
    const r = cropRect();
    if (ed.aspect === "free") {
      ed.free = { ...r, x: Math.min(Math.max(r.x + dx, 0), 1 - r.w), y: Math.min(Math.max(r.y + dy, 0), 1 - r.h) };
      showCrop();
      return;
    }
    ed.cropX = r.x + r.w / 2 + dx;
    ed.cropY = r.y + r.h / 2 + dy;
    showCrop();
  });
}

/// Free crop: eight handles (edges and corners) resize the frame to any shape.
const CROP_MIN = 0.002;   // no practical minimum: down to a few pixels
function cropHandles(box) {
  for (const dir of ["n", "s", "e", "w", "ne", "nw", "se", "sw"]) {
    const h = el("div", { class: `ed-crop-h ed-crop-${dir}` });
    h.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      h.setPointerCapture(e.pointerId);
      const st = ed.dom.stage.getBoundingClientRect();
      const r0 = { ...ed.free }, sx = e.clientX, sy = e.clientY;
      const move = (ev) => {
        const dx = (ev.clientX - sx) / st.width, dy = (ev.clientY - sy) / st.height;
        let l = r0.x, t = r0.y, r = r0.x + r0.w, b = r0.y + r0.h;
        if (dir.includes("w")) l = Math.min(Math.max(l + dx, 0), r - CROP_MIN);
        if (dir.includes("e")) r = Math.max(Math.min(r + dx, 1), l + CROP_MIN);
        if (dir.includes("n")) t = Math.min(Math.max(t + dy, 0), b - CROP_MIN);
        if (dir.includes("s")) b = Math.max(Math.min(b + dy, 1), t + CROP_MIN);
        ed.free = { x: l, y: t, w: r - l, h: b - t };
        showCrop();
      };
      const up = () => { h.removeEventListener("pointermove", move); h.removeEventListener("pointerup", up); h.removeEventListener("lostpointercapture", up); };
      h.addEventListener("pointermove", move);
      h.addEventListener("pointerup", up);
      h.addEventListener("lostpointercapture", up);
    });
    box.append(h);
  }
}

/// Crop mode: while the Crop tab is open and the frame is being chosen, the stage hides the guides and boxes.
function cropMode() { return ed?.dom?.leftTab === "crop" && ed.aspect !== "original" && !ed.cropView; }
function syncCropMode() {
  const d = ed?.dom;
  if (!d?.stage) return;
  d.stage.classList.toggle("cropping", cropMode());
}

/// Numeric frame: values are percent of the clip. Typing a size switches to Free so any box fits.
function cropSetNum(key, pct) {
  const r = { ...cropRect() };
  const v = Math.min(Math.max(pct / 100, 0), 1);
  if (key === "w") r.w = Math.max(v, CROP_MIN); else if (key === "h") r.h = Math.max(v, CROP_MIN); else r[key] = v;
  r.x = Math.min(r.x, 1 - r.w); r.y = Math.min(r.y, 1 - r.h);
  ed.aspect = "free"; ed.free = r; ed.cropView = false;
  renderCrop(); renderExport(); applyCropView();
}

/// Rotate-free tools: reset the frame to the whole picture, keeping the shape.
function cropResetFrame() {
  if (ed.aspect === "free") ed.free = { x: 0, y: 0, w: 1, h: 1 }; else { ed.cropX = 0.5; ed.cropY = 0.5; }
  renderCrop();
}

/// Esc in the Crop tab: leave without a crop; Enter: apply it.
function cropKey(e) {
  if (ed.dom.leftTab !== "crop" || ed.cropView || ed.aspect === "original") return false;
  if (e.key === "Enter") { confirmCrop(); return true; }
  if (e.key === "Escape") { setShape("original"); return true; }
  return false;
}

function setShape(v) {
  ed.cropView = false;
  ed.reframe = { on: false, path: [] };   // a path belongs to one frame shape
  ed.aspect = v; ed.cropX = 0.5; ed.cropY = 0.5; ed.free = { x: 0.1, y: 0.1, w: 0.8, h: 0.8 };
  renderCrop(); renderExport(); applyCropView();
}

/// Turn the crop frame a quarter turn: a tall shape becomes wide and the other way round, around the same centre.
function turnFrame() {
  if (ed.aspect === "original") return;
  if (ed.aspect === "free") {
    const f = ed.free, W = ed.info.width, H = ed.info.height, cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    let w = (f.h * H) / W, h = (f.w * W) / H;                       // swap the real (pixel) width and height
    const k = Math.min(1, 1 / w, 1 / h);
    w *= k; h *= k;
    ed.free = { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h), w, h };
  } else ed.aspect = ed.aspect.split(":").reverse().join(":");
  ed.cropView = false; renderCrop(); renderExport(); applyCropView();
}
/// Mirror the crop frame across the middle of the picture (left-right or up-down): it moves to the opposite side, the picture stays.
function flipFrame(axis) {
  if (ed.aspect === "original") return;
  if (ed.aspect === "free") ed.free = axis === "x" ? { ...ed.free, x: 1 - ed.free.x - ed.free.w } : { ...ed.free, y: 1 - ed.free.y - ed.free.h };
  else if (axis === "x") ed.cropX = 1 - ed.cropX; else ed.cropY = 1 - ed.cropY;
  ed.cropView = false; renderCrop(); renderExport(); applyCropView();
}
/// The three crop-frame buttons: turn, and mirror to the other side.
function framePanel(on) {
  const b = (label, title, fn) => el("button", { class: "btn", disabled: !on, title, onclick: fn }, label);
  return el("div", {},
    el("h4", { class: "ed-sub", text: "Turn and mirror the frame" }),
    el("div", { class: "ed-row" },
      b("Turn frame 90°", "Tall becomes wide and wide becomes tall, around the same spot", turnFrame),
      b("Mirror left-right", "Move the frame to the opposite side of the picture", () => flipFrame("x")),
      b("Mirror up-down", "Move the frame to the opposite top or bottom", () => flipFrame("y"))),
    el("p", { class: "ed-note", text: "This moves the crop frame only. To turn or mirror the picture itself use the Video tab of the clip." }));
}

// ---------- auto-reframe: the crop frame follows the action ----------
const REFRAME_SIZE = [96, 54], REFRAME_MAX_SAMPLES = 240, REFRAME_GAP = 0.08;

/// The clips as they are laid out: a path made for one layout is wrong for another (after a cut, move or speed change).
const clipSig = () => ed.clips.map((c) => [c.id, c.start, c.in, c.out, c.speed, c.rev, c.freeze, c.fz].join()).join("|");
/// True while the frame follows a path that still fits the timeline.
const reframeLive = () => !!ed.reframe?.on && ed.reframe.path?.length > 1 && ed.reframe.sig === clipSig();

/// While the frame follows the action, the preview moves it with the playhead (only when it actually changed).
function syncReframe(t) {
  const rf = ed.reframe;
  if (!reframeLive() || ed.aspect === "original") { if (ed.reframeKey) { ed.reframeKey = ""; if (ed.cropView) applyCropView(); else showCrop(); } return; }
  const p = Clips.pathAt(rf.path, t), key = p ? `${p[0].toFixed(4)},${p[1].toFixed(4)}` : "";
  if (key === ed.reframeKey) return;
  ed.reframeKey = key;
  if (ed.cropView) applyCropView(); else showCrop();
}

/// The path for the saved video: times counted from where the saved part starts. Empty when following is off.
function reframeForExport() {
  const rf = ed.reframe;
  if (!reframeLive() || rf.path.length < 2) return [];
  const from = ed.range ? ed.range.a : 0;
  return rf.path.map(([t, x, y]) => [t - from, x, y]);
}

/// One grey 96x54 picture of `video` at `at` seconds, or null if the picture never arrived.
async function grabGrey(video, at, ctx) {
  const [w, h] = REFRAME_SIZE;
  await new Promise((res) => {
    const done = () => { video.removeEventListener("seeked", done); clearTimeout(timer); res(); };
    const timer = setTimeout(done, 3000);
    video.addEventListener("seeked", done);
    video.currentTime = Math.min(Math.max(at, 0), Math.max(0, (video.duration || at) - 0.05));
  });
  ctx.drawImage(video, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data, g = new Uint8Array(w * h);
  for (let i = 0; i < g.length; i++) g[i] = (px[i * 4] * 77 + px[i * 4 + 1] * 150 + px[i * 4 + 2] * 29) >> 8;
  return g;
}

/// Watch the clip (a few pictures a second, small and silent) and work out where the action is, then lay the frame's path.
async function analyseReframe() {
  const base = cropRect(), mine = ed;
  if (!base || ed.reframeBusy) return;
  const job = ed.reframeBusy = { done: 0, cancel: false };
  renderCrop();
  const [w, h] = REFRAME_SIZE, canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true }), vids = new Map();
  try {
    const dt = Math.max(0.25, ed.total / REFRAME_MAX_SAMPLES), samples = [];
    for (let t = 0; t < ed.total; t += dt) {
      if (ed !== mine || job.cancel) throw new Error("cancelled");
      const c = Clips.clipAt(ed.clips, t);
      let pos = null;
      if (c && c.media?.isRec && !c.freeze) {
        let v = vids.get(c.media.path);
        if (!v) {
          v = el("video", { muted: true, preload: "auto", crossorigin: "anonymous" });
          v.muted = true; v.src = fileSrc(c.media.path);
          await new Promise((res) => { v.onloadeddata = res; v.onerror = res; setTimeout(res, 5000); });
          vids.set(c.media.path, v);
        }
        if (ed !== mine) return;
        const ok = !v.error && v.readyState >= 2 && !((c.rot || 0) % 360);   // a rotated clip's picture doesn't line up with the source
        const s = Clips.toSource(c, t), a = ok && await grabGrey(v, s, ctx), b = ok && await grabGrey(v, s + REFRAME_GAP, ctx);
        pos = ok ? Clips.motionCentroid(a, b, w, h) : null;
        if (pos) pos = { x: c.flipH ? 1 - pos.x : pos.x, y: c.flipV ? 1 - pos.y : pos.y };
      }
      samples.push({ t, x: pos ? pos.x : null, y: pos ? pos.y : null });
      job.done = t / ed.total;
      if (samples.length % 6 === 0) renderCrop();
    }
    if (ed !== mine) return;
    if (!samples.some((s) => s.x != null)) { toast("Nothing moved enough to follow. The frame stays where it is"); return; }
    snap();
    ed.reframe = { on: true, path: Clips.reframePath(samples, base.w, base.h), sig: clipSig() };
    ed.reframeKey = "";
    toast("Done. The frame now follows the action. Scrub to check it, or turn it off any time");
  } catch (e) {
    if (e.message !== "cancelled") toast(`Couldn't follow the action: ${e.message || e}`);
  } finally {
    for (const v of vids.values()) { v.removeAttribute("src"); v.load(); }
    if (ed === mine) { ed.reframeBusy = null; renderCrop(); applyCropView(); ed.dirty = true; }
  }
}

/// The Crop tab's "follow the action" box. Off until you run it; the frame you placed by hand is used again when it is off.
function reframePanel() {
  const rf = ed.reframe, busy = ed.reframeBusy, has = rf.path.length > 1, stale = has && rf.sig !== clipSig();
  return el("div", { class: "ed-reframe" },
    el("h4", { class: "ed-sub", text: "Follow the action (auto-reframe)" }),
    busy
      ? el("div", { class: "ed-row" },
        el("span", { class: "ed-note", text: `Watching the clip… ${Math.round(busy.done * 100)}%` }),
        el("button", { class: "btn", onclick: () => { busy.cancel = true; } }, "Stop"))
      : el("div", { class: "ed-row" },
        el("button", { class: "btn", title: "Watch the clip once and move the frame to where things happen", onclick: analyseReframe }, has ? "Analyse again" : "Analyse clip"),
        has ? el("label", { class: "ed-check" }, el("input", { type: "checkbox", checked: rf.on, onchange: (e) => { snap(); ed.reframe = { ...rf, on: e.target.checked }; ed.reframeKey = ""; renderCrop(); applyCropView(); ed.dirty = true; } }), "Frame follows the action") : null,
        has ? el("button", { class: "btn", onclick: () => { snap(); ed.reframe = { on: false, path: [] }; renderCrop(); applyCropView(); } }, "Clear") : null),
    el("p", { class: "ed-note", text: busy ? "Nothing is changed until it finishes." : stale ? "The timeline changed since this was analysed, so the frame is back where you placed it. Analyse again to follow the action." : "Finds movement and keeps it in shot, holding still while the action stays near the middle. Works on your recording only, and best for one subject; check it by scrubbing. Off by default." }));
}

/// Opens the Crop tab (clip panel button, monitor bar).
function gotoCrop() {
  ed.dom.showTab("left", "crop");
  if (ed.aspect === "original") setShape("free");
}

/// The Crop panel: a grid of shapes (Original = no crop), Reset, and a short how-to.
function renderCrop() {
  const d = ed.dom, on = ed.aspect !== "original";
  d.cropBtn.setAttribute("aria-pressed", String(on));
  if (d.cropSel) d.cropSel.value = ed.aspect;
  const cur = ASPECTS.find(([v]) => v === ed.aspect)[1];
  d.cropBox.replaceChildren(
    section("Crop shape", el("div", { class: "ed-cropgrid", role: "group", "aria-label": "Shape" },
      ASPECTS.map(([v, label]) => el("button", { class: "ed-cropcell", "aria-pressed": String(ed.aspect === v), onclick: () => setShape(v) },
        el("span", { class: `ed-cropshape s${v.replace(":", "x")}` }), el("span", { text: label }))))),
    on && !ed.cropView ? cropNumbers() : el("span"),
    framePanel(on),
    on ? reframePanel() : el("span"),
    el("div", { class: "ed-row" },
      ed.cropView ? el("button", { class: "btn primary", onclick: editCrop }, "Edit crop")
        : el("button", { class: "btn primary", disabled: !on, title: "Apply the frame and show the cropped video", onclick: confirmCrop }, "Confirm crop"),
      el("button", { class: "btn", disabled: !on, title: "Frame back to the whole picture", onclick: cropResetFrame }, "Reset frame"),
      el("button", { class: "btn", disabled: !on, onclick: () => setShape("original") }, "Remove crop"),
      el("span", { class: "ed-note", text: on ? `Cropping to ${cur}` : "Not cropped" })),
    el("p", { class: "ed-note", text: !on ? "Pick a shape, or Free to crop to anything you like. The original clip is never changed."
      : ed.cropView ? "Showing the cropped video: this is what is saved. Edit crop to move the frame again."
      : (ed.aspect === "free" ? "Drag the corners or edges to crop to any size, and the top tab to move it. " : "Drag the frame on the video to choose what's in shot. ") + "Put text inside the frame; anything outside is cut off." }));
  showCrop();
  syncCropMode();
}

/// X / Y / W / H boxes (percent of the clip).
function cropNumbers() {
  const r = cropRect();
  const field = (key, label) => {
    const inp = el("input", { class: "ed-num", type: "number", min: "0", max: "100", step: "0.1", "aria-label": label, value: (r[key] * 100).toFixed(1) });
    inp.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") inp.blur(); });
    inp.addEventListener("change", () => { const n = parseFloat(inp.value); if (Number.isFinite(n)) cropSetNum(key, n); else renderCrop(); });
    return el("label", { class: "ed-numf" }, el("span", { text: label }), inp);
  };
  return el("div", { class: "ed-numrow", role: "group", "aria-label": "Frame position and size in percent" },
    field("x", "X"), field("y", "Y"), field("w", "W"), field("h", "H"));
}

const FORMATS = [["mp4", "MP4 video"], ["gif", "GIF"], ["mp3", "MP3 sound"]];

/// One format per export: picking MP4, GIF or MP3 replaces the previous pick.
function toggleFormat(v) {
  if (ed.formats.length === 1 && ed.formats[0] === v) return;
  ed.format = v; ed.formats = [v];
  renderExport();
}

/// One-click shapes for where the clip is going (label, crop aspect). MP4 in every case.
const EXPORT_PRESETS = [["short", "TikTok / Shorts", "9:16"], ["square", "Instagram square", "1:1"], ["feed", "Discord / YouTube", "16:9"]];
const EXPORT_PRESET_TIPS = {
  short: "TikTok / YouTube Shorts: tall 9:16. Drag the frame to pick what stays in shot.",
  square: "Square 1:1 for Instagram and chat apps.",
  feed: "Wide 16:9 for Discord and YouTube. Discord free servers take up to about 10 MB, so keep it short.",
};

function renderExport() {
  const gif = ed.formats.includes("gif");
  const len = ed.total;
  const fmtSeg = el("div", { class: "seg", role: "group", "aria-label": "Format: pick one" },
    FORMATS.map(([v, label]) => el("button", {
      "aria-pressed": String(ed.formats.includes(v)), title: "Export as this format only.", onclick: () => toggleFormat(v),
    }, label)));
  const gifOpts = gif ? el("div", {},
    el("div", { class: "chips ed-chips", role: "group", "aria-label": "GIF size" },
      GIF_SIZES.map(([w, label]) => el("button", { class: "chip", "aria-pressed": String(ed.gifWidth === w), onclick: () => { ed.gifWidth = w; renderExport(); } }, `${label} (${w}px)`))),
    el("div", { class: "chips ed-chips", role: "group", "aria-label": "GIF frame rate" },
      [10, 15, 24].map((f) => el("button", { class: "chip", "aria-pressed": String(ed.gifFps === f), onclick: () => { ed.gifFps = f; renderExport(); } }, `${f} fps`))),
    el("p", { class: "ed-note", text: "GIFs have no sound. " + (len > 15 ? "This one is long: GIFs over ~15 s get very big, so trim it shorter if you can." : "Short GIFs (under 10 s) share best.") }))
    : el("p", { class: "ed-note", text: ed.format === "mp3" ? "Only the sound, with your trim and mix. The original clip is never changed." : "One video with your trim, sound, text and images. The original clip is never changed." });
  ed.dom.bar = el("i");
  ed.dom.percent = el("span", { text: "Exporting… 0%" });
  ed.dom.progress = el("div", { class: "ed-progress-box", hidden: true },
    el("div", { class: "ed-progress-top" }, ed.dom.percent,
      el("button", { class: "btn danger", text: "Cancel export", onclick: () => invoke("cancel_export").catch(() => {}) })),
    el("div", { class: "ed-progress" }, ed.dom.bar),
    el("p", { class: "ed-note", text: "Keep the editor open until it's done. Your original clip is never changed." }));
  ed.dom.save = el("button", { class: "btn primary full", text: "Export clip", onclick: () => runExport(false) });
  ed.dom.copy = el("button", { class: "btn", text: "Copy to clipboard", onclick: () => runExport(true) });
  const capCount = ed.items.filter((i) => i.cap).length;
  const srtOpt = capCount && ed.formats.some((f) => f !== "mp3") ? el("label", { class: "ed-check" },
    (() => { const b = el("input", { type: "checkbox" }); b.checked = ed.cap.srt; b.addEventListener("change", () => { ed.cap.srt = b.checked; }); return b; })(),
    "Also save the captions as a .srt subtitle file") : null;
  const rangeNote = ed.range ? el("div", { class: "ed-range-note" },
    el("span", { text: `Exporting only ${fmt(ed.range.a)} to ${fmt(ed.range.b)}` }),
    el("button", { class: "btn", text: "Cut it out", title: "Remove this part from the timeline and close the gap", onclick: cutOutRange }),
    el("button", { class: "btn", text: "Clear", title: "Export the whole project again (Alt+X)", onclick: clearRange })) : null;
  const presets = el("div", { class: "ed-presets" },
    el("div", { class: "chips ed-chips", role: "group", "aria-label": "Quick presets" },
      EXPORT_PRESETS.map(([id, label, aspect]) => el("button", { class: "chip", title: EXPORT_PRESET_TIPS[id],
        "aria-pressed": String(ed.format === "mp4" && ed.aspect === aspect && !gif),
        onclick: () => { ed.format = "mp4"; ed.formats = ["mp4"]; setShape(aspect); ed.dirty = true; renderExport(); toast(EXPORT_PRESET_TIPS[id]); } }, label))),
    el("p", { class: "ed-note", text: "Presets pick the video shape and MP4. Adjust the frame on the video, then Export." }));
  ed.dom.export.replaceChildren(...[rangeNote, presets, fmtSeg, gifOpts, srtOpt, gif ? null : audioFxPanel()].filter(Boolean), el("div", { class: "ed-row" }, ed.dom.save, ed.dom.copy), ed.dom.progress);
}

/// Words to bleep: the user's list (saved on this PC) or the starter list.
const CENSOR_KEY = "archy.editor.badWords";
const censorWords = () => { try { const v = JSON.parse(localStorage.getItem(CENSOR_KEY)); if (Array.isArray(v)) return v.map(String); } catch { /* use the starter list */ } return [...Clips.FOUL_DEFAULT]; };
/// Caption words on the list, as stretches of the saved video (the range shifts them like everything else). Off: none.
function censorHits(shifted = false) {
  if (!ed.censor.on) return [];
  return shifted ? withRange(() => Clips.foulHits(ed.items, censorWords())) : Clips.foulHits(ed.items, censorWords());
}
const hitKey = (h) => `${h.id}:${h.word}`;
function censorSpec() {
  const hits = censorHits(true).filter((h) => !ed.censor.skip.has(hitKey(h)));
  return { bleeps: hits.map((h) => [h.start, h.end]), beep: ed.censor.beep };
}
const audioFxOn = () => ed.audioFx.denoise || ed.audioFx.normalize || ed.audioFx.duck || !!ed.audioFx.fill;

/// The Bleep tab: swearing found in the captions is beeped (or silenced) in the saved video, and in the preview if you ask. Off by default; every hit can be left in.
function renderBleep() {
  const box = ed.dom.bleepBox; if (!box) return;
  const c = ed.censor, caps = ed.items.some((i) => i.cap), hits = c.on ? censorHits() : [];
  const area = el("textarea", { class: "ed-words", rows: "3", "aria-label": "Words to bleep, separated by commas", spellcheck: "false" });
  area.value = censorWords().join(", ");
  area.addEventListener("keydown", (e) => e.stopPropagation());
  area.addEventListener("change", () => { localStorage.setItem(CENSOR_KEY, JSON.stringify(area.value.split(/[,\n]/).map((w) => w.trim()).filter(Boolean))); ed.bleepHits = null; renderBleep(); });
  const status = !caps
    ? el("div", { class: "ed-callout" }, el("span", { text: "No captions yet. The bleeps are found in your captions." }), el("button", { class: "btn primary", text: "Make captions", onclick: () => { ed.dom.showTab("left", "captions"); spot(".cap-opt"); } }))
    : el("p", { class: "ed-note", text: hits.length ? `${hits.length} bad word${hits.length === 1 ? "" : "s"} found in your captions.` : "No bad words found in your captions." });
  box.replaceChildren(
    el("div", { class: "ed-autohead" }, el("b", { text: "Bleep bad words" }),
      el("button", { class: "btn ed-aimbtn", "aria-pressed": String(c.on), title: "Off: nothing is bleeped, in the preview or the saved video.",
        onclick: () => { c.on = !c.on; ed.bleepHits = null; ed.dirty = true; renderBleep(); renderExport(); } }, edIcon(c.on ? "eye" : "eyeoff"), el("span", { text: c.on ? "On" : "Off" }))),
    ...(c.on ? [
      status,
      chipGroup2("Replace with", [[true, "Beep"], [false, "Silence"]], c.beep, (v) => { c.beep = v; ed.dirty = true; renderBleep(); }),
      el("button", { class: "btn", "aria-pressed": String(ed.bleepPreview), text: `Hear it in the preview: ${ed.bleepPreview ? "on" : "off"}`,
        title: "On: while you play the video here, the bad words are beeped or silenced, like the saved video.", onclick: () => { ed.bleepPreview = !ed.bleepPreview; renderBleep(); } }),
      ...hits.map((h) => {
        const tick = el("input", { type: "checkbox" });
        tick.checked = !c.skip.has(hitKey(h));
        tick.addEventListener("change", () => { tick.checked ? c.skip.delete(hitKey(h)) : c.skip.add(hitKey(h)); ed.bleepHits = null; ed.dirty = true; });
        return el("div", { class: "ed-hit" },
          el("label", { class: "ed-check", title: "Untick to leave this one in" }, tick, `"${h.word}"`, el("small", { text: ` ${fmt(h.start)}` })),
          el("button", { class: "btn", text: "Hear", title: "Play from just before it", onclick: () => { ed.bleepPreview = true; seek(Math.max(0, h.start - 1.2)); if (!ed.playing) setPlaying(true); renderBleep(); } }));
      }),
      el("details", { class: "ed-fx" }, el("summary", { text: "Words on the list" }), area,
        el("small", { class: "ed-hint", text: "Separate with commas. Short words must match exactly; longer ones also catch endings like -ing." }),
        el("div", { class: "ed-row" }, el("button", { class: "btn", text: "Reset the list", onclick: () => { localStorage.removeItem(CENSOR_KEY); ed.bleepHits = null; renderBleep(); } }))),
    ] : [el("p", { class: "ed-note", text: "Beeps out swearing found in your captions. Off until you turn it on." })]));
}
/// Preview only: while a bleep is due, close the sound and play the tone (or nothing). The saved video does the same in FFmpeg.
function syncBleep(t) {
  const want = ed.censor.on && ed.bleepPreview && ed.playing;
  let hit = false;
  if (want) {
    const now = performance.now();
    if (!ed.bleepHits || now - ed.bleepAt > 400) { ed.bleepHits = censorHits().filter((h) => !ed.censor.skip.has(hitKey(h))); ed.bleepAt = now; }
    hit = ed.bleepHits.some((h) => t >= h.start && t < h.end);
  }
  if (hit && ed.bleepOn) { const c = curClip(); if (c && !c.media.isRec) mediaEl(c).muted = true; return; }   // a seek or clip change unmutes: keep it shut
  if (hit === !!ed.bleepOn) return;
  ed.bleepOn = hit;
  const a = ed.audio, c = curClip();
  if (a.out) a.out.gain.setTargetAtTime(hit ? 0 : 1, a.ctx.currentTime, 0.004);
  if (c && !c.media.isRec) mediaEl(c).muted = hit;
  if (hit && !ed.censor.beep) return;
  a.ctx ??= new AudioContext();
  a.ctx.resume?.();
  if (!a.tone) {
    const osc = a.ctx.createOscillator(), g = a.ctx.createGain();
    osc.frequency.value = 1000; g.gain.value = 0; osc.connect(g); g.connect(a.ctx.destination); osc.start();
    a.tone = g;
  }
  a.tone.gain.setTargetAtTime(hit ? 0.2 : 0, a.ctx.currentTime, 0.004);
}

/// Sound clean-up for the saved video. Everything starts off; it only changes the export, never the original clip.
function audioFxPanel() {
  const fx = ed.audioFx;
  const check = (key, label, tip) => {
    const b = el("input", { type: "checkbox" }); b.checked = !!fx[key];
    b.addEventListener("change", () => { fx[key] = b.checked; ed.dirty = true; renderExport(); });
    return el("label", { class: "ed-check", title: tip }, b, label);
  };
  const box = el("details", { class: "ed-fx", open: !!ed.fxOpen || audioFxOn() || ed.censor.on });
  box.addEventListener("toggle", () => { ed.fxOpen = box.open; });
  box.append(
    el("summary", { text: "Sound clean-up" }),
    check("denoise", "Reduce background noise", "Takes out steady hiss and fan noise. Voices can sound a little thinner."),
    check("normalize", "Even out the loudness", "Brings the whole video to the loudness YouTube and Shorts expect, so it isn't too quiet or too loud."),
    check("duck", "Lower added music under the clip's sound", "Sounds you added on the timeline get quieter while the game or your voice is loud, and come back after."),
    chipGroup("Mic and game on separate sides", [["", "Leave as is"], ["left", "Use left side"], ["right", "Use right side"]], fx.fill, (v) => { fx.fill = v; }),
    el("p", { class: "ed-note", text: "If your voice is on one side and the game on the other, pick the side you want to hear on both. These only change the saved video." }),
    el("p", { class: "ed-note", text: "Bleeping bad words has its own tab: Bleep." }));
  return box;
}

function untouched() {
  const sound = ed.main === 100 && !ed.mmute && !sourcesTouched() && !ed.clips.some((c) => c.src) && (ed.ev >= 0 || ed.sep.every((v, i) => v === 100 && !ed.mute[i]));
  const c = ed.clips[0];
  const plain = ed.clips.length === 1 && !c.rev && !c.freeze && !Clips.hasOrient(c) && !Clips.hasFade(c) && c.media.isRec && c.in < 0.05 && c.out > ed.info.duration - 0.05 && c.speed === 1 && c.zoom === 1 && !c.auto?.speed && !c.auto?.zoom && !c.mute && (c.vol ?? 100) === 100 && !hasAnim(c) && !c.kf?.length && !Clips.hasLook(c);
  return !ed.range && !Clips.camSamples(ed.cam, 0, ed.total, camAspect()).length && !audioFxOn() && !ed.censor.on && ed.formats.length === 1 && ed.format === "mp4" && ed.aspect === "original" && plain && !ed.items.length && sound;
}

/// One item alone on a transparent clip-sized picture, for FFmpeg to lay over the video.
function overlayImage(it) {
  const cv = document.createElement("canvas");
  cv.width = ed.info.width; cv.height = ed.info.height;
  drawItem(cv.getContext("2d"), it, cv.width, cv.height);
  return cv.toDataURL("image/png").split(",")[1];
}

/// Most pictures one typed-out text may split into (one per letter shown).
const TYPE_MAX_PARTS = 90;

/// The part of item `it` that lands inside the exported video, as seconds into the item.
const visibleSpan = (it) => ({ lo: Math.max(0, -it.start), hi: Math.min(it.end, ed.total) - it.start });

/// The export overlay(s) for one text / picture: one still, moved by its animation keys; a typed-out text is
/// a still per run of letters shown, each moved the same way.
/// Animation keys for item `it` between `from` and `to` seconds into its time: its start / end animation and any keyframed move.
function itemFxKeys(it, from, to) {
  const len = it.end - it.start, an = hasAnim(it) ? anOf(it) : null;
  const moves = !!it.trk && followMoves(it), keyed = !!it.kf?.length;
  if (!an && !moves && !keyed) return [];
  const times = new Set();
  const wins = an ? animWindows(an, len) : [];
  const rate = fxRate(an && an.in, an && an.out);
  if (moves || keyed) wins.push([0, len]);
  for (const [a0, a1] of wins) {
    const lo = Math.max(from, a0), hi = Math.min(to, a1);
    if (hi - lo < 1e-3) continue;
    const step = Math.max(1 / rate, (hi - lo) / FX_MAX_KEYS);
    for (let t = lo; t < hi; t += step) times.add(+t.toFixed(4));
    times.add(+hi.toFixed(4)); times.add(+Math.max(from, lo - 1e-3).toFixed(4));
  }
  if (!times.size) return [];
  if (moves) for (const t of zoomTurns(it.start + from, it.start + to)) times.add(+(t - it.start).toFixed(4));
  if (keyed) for (const k of it.kf) if (k.t > from && k.t < to) times.add(+k.t.toFixed(4));   // sample exactly on every key so a sharp one is not rounded off
  times.add(+from.toFixed(4)); times.add(+to.toFixed(4));
  const hw = exportAspect();
  return [...times].sort((p, q) => p - q).map((lt) => {
    const a = an ? animState(an, lt, len, 1) : { ...NO_STATE };
    if (moves) { const o = followOff(it, it.start + lt); a.tx += o.dx; a.ty += o.dy * hw; }
    if (keyed) applyKeyLook(a, it, lt);
    return fxRow(+(it.start + lt - Math.max(0, it.start + from)).toFixed(4), a, { ...NO_STATE, cut: [0, 0, 0, 0], circ: 9, dia: 9, blinds: 0 });
  });
}

function overlayParts(it) {
  const len = it.end - it.start, an = hasAnim(it) ? anOf(it) : null;
  const { lo, hi } = visibleSpan(it);
  const part = (a, b, frac, hlw) => {
    const from = Math.max(a, lo), to = Math.min(b, hi);
    if (to - from < 1e-3) return null;   // outside the exported range
    const keys = itemFxKeys(it, from, to), shown = { ...it, ...(frac == null ? {} : { _frac: frac }), ...(hlw == null ? {} : { _hlw: hlw }) };
    return { png: overlayImage(shown), start: it.start + from, end: it.start + to, ...(keys.length ? { fx: { keys, pivot: [it.x, it.y] } } : {}) };
  };
  const typed = it.kind === "text" && an && (an.in === "type" || an.out === "type");
  if (it.hl && it.kind === "text" && !typed) {
    // Word highlight: one still per word said, each with that word lit.
    const spans = Clips.wordSpans(it.text, len);
    if (spans.length) return spans.map(([a, b], i) => part(a, i === spans.length - 1 ? len : b, null, i));
  }
  if (!typed) return [part(0, len)];
  // Typed out: cut the time wherever the number of letters shown changes.
  const step = 1 / (FX_RATE * 2), parts = [];
  let from = 0, count = -1, frac = 1;
  for (let t = 0; t <= len + 1e-6; t += step) {
    const f = Math.min(1, animState(an, Math.min(t, len), len, 1).type);
    const n = shownText({ ...it, _frac: f }).length;
    if (count >= 0 && n !== count && t > from) { parts.push(part(from, t, frac)); from = t; }
    count = n; frac = f;
  }
  parts.push(part(from, len, frac));
  while (parts.length > TYPE_MAX_PARTS) parts.splice(1, 1); // too many letters: merge the middle (keeps both ends)
  return parts;
}

/// Runs `fn` as if the timeline were only the in/out range, moved to start at 0 (for exporting just that part). The real timeline is put back straight after.
function withRange(fn) {
  const r = ed.range;
  if (!r) return fn();
  const keep = { clips: ed.clips, items: ed.items, total: ed.total };
  try {
    ed.wholeClips = keep.clips;
    ed.clips = Clips.rangeClips(ed.clips, r.a, r.b);
    // An item the range cuts keeps its own times (so it can start before 0 or end after the total): its animations and keyframes stay
    // where they were, and visibleSpan() picks the part that shows.
    ed.items = ed.items.filter((it) => it.end > r.a && it.start < r.b).map((it) => ({ ...it, start: it.start - r.a, end: it.end - r.a }));
    ed.total = r.b - r.a;
    return fn();
  } finally { Object.assign(ed, keep); }
}

/// The overlays, extra picture-in-picture / sound files and cover-ups for the export, from the items on the timeline.
function buildTracks(mine) {
  const used = drawOrder().filter((it) => it.end > 0 && it.start < mine.total);
  const stack = drawOrder();
  const rankOf = (it) => stack.indexOf(it);
  const overlays = used.filter((it) => it.kind === "image" || (it.kind === "text" && it.text.trim())).flatMap((it) => overlayParts(it).filter(Boolean).map((p) => ({ ...p, rank: rankOf(it) })));
  const sounds = ed.items.filter((it) => it.kind === "audio" && it.end > 0 && it.start < mine.total);
  const media = [...used.filter((it) => it.kind === "video"), ...sounds].map((it) => ({ it, ...visibleSpan(it) })).map(({ it, lo, hi }) => ({
    kind: it.kind, path: it.media.info.path, start: it.start + lo, end: it.start + hi, offset: (it.offset || 0) + lo,
    x: it.x ?? 0.5, y: it.y ?? 0.5, w: it.w ?? 0.1, aspect: it.aspect ?? 1,
    volume: effectiveVolume(it), has_audio: it.media.info.has_audio, rank: it.kind === "video" ? rankOf(it) : 0, opacity: it.opacity ?? null,
    glide: it.kind === "video" ? glideOf(it) : [],
    vol_keys: (it.vk || []).map((k) => [k.t, k.v / 100]),
    mask: it.kind === "video" && it.mask ? it.mask : null,
    fx: it.kind === "video" ? { keys: itemFxKeys(it, lo, hi) } : { keys: [] } }));
  const censors = used.filter((it) => it.kind === "cover").map((it) => ({
    mode: it.mode, start: Math.max(0, it.start), end: Math.min(mine.total, it.end), x: it.x, y: it.y, w: it.w, h: it.h, amount: it.amount ?? 0.6, glide: glideOf(it) }));
  return { overlays, media, censors };
}

async function runExport(toClipboard) {
  if (ed.busy) return;
  if (untouched()) {
    if (toClipboard) {
      try { await invoke("copy_clip", { path: ed.clip.path }); toast("Copied. Paste it into Discord or any chat"); }
      catch (e) { toast(String(e)); }
    } else toast("Nothing changed yet: the original clip is already saved");
    return;
  }
  const mine = ed;
  const d = mine.dom;
  const plan = withRange(() => Clips.exportPlan(mine.clips, clipFxKeys, volumes, cleanTracks));
  if (!plan.ok) { toast(plan.error); return; }
  let saveTo = null;
  if (!toClipboard) {
    try { saveTo = await invoke("choose_export_path", { path: mine.clip.path, format: mine.format }); } catch (e) { toast(String(e)); return; }
    if (!saveTo) return; // cancelled
  }
  ed.busy = true;
  setPlaying(false);
  d.progress.hidden = false;
  d.bar.style.width = "0%";
  d.percent.textContent = "Exporting… 0%";
  d.save.disabled = d.copy.disabled = d.close.disabled = true;
  d.close.title = "Exporting: wait for it to finish, or press Cancel export";
  let unlisten = null, unlistenNotice = null;
  const formats = toClipboard ? [mine.format] : [...mine.formats];
  let doneCount = 0;
  try {
    unlisten = await tauri.event.listen("export-progress", (e) => {
      const p = Math.round(((doneCount + e.payload) / formats.length) * 100);
      d.bar.style.width = `${p}%`;
      d.percent.textContent = p >= 100 ? "Finishing…" : `Exporting… ${p}%`;
      d.exportBtn.replaceChildren(edIcon("exp"), el("span", { text: p >= 100 ? "Finishing…" : `Exporting ${p}%` }));
    });
  } catch {}
  try { unlistenNotice = await tauri.event.listen("export-notice", (e) => toast(String(e.payload))); } catch {}
  try {
    await fontsReady(mine.items);
    const built = withRange(() => buildTracks(mine));
    const { overlays, media, censors } = built;
    const names = { gif: "GIF", mp3: "MP3", mp4: "Video" };
    const saved = [];
    for (const format of formats) {
      await invoke("export_clip", { request: {
        path: mine.clip.path, start: plan.start, end: plan.end, volumes: volumes(null), overlays, media, censors, audio_fx: { ...ed.audioFx, ...censorSpec() },
        format, gif_width: mine.gifWidth, gif_fps: mine.gifFps, to_clipboard: toClipboard, save_to: saveTo,
        crop: cropRect() && { ...cropRect(), path: reframeForExport() },
        camera: { on: mine.cam.on, keys: Clips.camSamples(mine.cam, ...(mine.range ? [mine.range.a, mine.range.b] : [0, mine.total]), camAspect()) },
        sections: plan.sections,
        extras: plan.extras,
      } });
      saved.push(names[format]);
      doneCount++;
    }
    if (toClipboard) toast(`${saved[0]} copied. Paste it into Discord or any chat`);
    else {
      toast(`${saved.join(" + ")} saved`); loadClips();
      if (mine.cap.srt && saveTo && formats.some((f) => f !== "mp3")) withRange(() => saveSrt(mine, saveTo));
    }
  } catch (e) {
    toast(String(e) === "cancelled" ? (doneCount ? `Export cancelled. ${doneCount} file(s) were already saved` : "Export cancelled. Nothing was saved") : String(e));
  } finally {
    if (unlisten) unlisten();
    if (unlistenNotice) unlistenNotice();
    mine.busy = false;
    d.progress.hidden = true;
    d.exportBtn.replaceChildren(edIcon("exp"), el("span", { text: "Export" }));
    d.save.disabled = d.copy.disabled = d.close.disabled = false;
    d.close.title = "";
  }
}

document.addEventListener("keydown", (e) => {
  if (!ed) return;
  const a = document.activeElement;
  const typing = a && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && !["range", "checkbox"].includes(a.type)));
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === "Escape" && (document.fullscreenElement || performance.now() - (ed.fsChangedAt || -1e9) < 400)) {
    if (document.fullscreenElement) document.exitFullscreen();   // Esc leaves full screen first; it must not close the editor too
    return;
  }
  if ((e.key === "f" || e.key === "F") && !mod && !typing && !e.repeat) { e.preventDefault(); toggleFull(); return; }
  const key = e.key.toLowerCase();
  if ((e.key === "Escape" || e.key === "Enter") && !typing && cropKey(e)) { e.preventDefault(); return; }
  if (e.key === "Escape" && !typing) {
    if (document.querySelector(".ed-keys")) closeKeys();
    else if (ed.ghost) setGhost(null);
    else if (ed.trk) cancelTrk();
    else if (ed.aiming || ed.aimAsk) cancelAim();
    else if (ed.multi.size || ed.selected != null || ed.selClip != null) { ed.selClip = null; select(null); renderSections(); }
    else leaveEditor();
  }
  else if (typing) return;
  else if (e.key === "?" || (e.key === "/" && e.shiftKey)) { e.preventDefault(); toggleKeys(); }
  else if (key === "c" && !mod && !e.repeat) { e.preventDefault(); ed.showAim = !ed.showAim; ed.aimSig = ""; syncAimOver(); renderProps(); toast(ed.showAim ? "Crosshair shown" : "Crosshair hidden"); }
  else if (mod && key === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if (mod && key === "y") { e.preventDefault(); redo(); }
  else if (mod && key === "a") { e.preventDefault(); ed.multi = new Set(ed.items.map((i) => i.id)); ed.selected = null; ed.selClip = null; renderLanes(); renderProps(); toast(`Picked all ${ed.multi.size} items`); }
  else if (mod && key === "c") { e.preventDefault(); copyPicked(); }
  else if (mod && key === "x") { e.preventDefault(); if (copyPicked()) (ed.selClip != null && ed.selected == null && !ed.multi.size ? deleteClip(ed.selClip) : deleteSelected()); }
  else if (mod && key === "v") { e.preventDefault(); pasteAtPlayhead(); }
  else if (mod && (e.code === "BracketRight" || e.code === "BracketLeft")) {
    e.preventDefault();
    const it = selectedItem();
    if (it && it.kind !== "audio") layerMove(it, (e.shiftKey ? (e.code === "BracketRight" ? "front" : "back") : (e.code === "BracketRight" ? "up" : "down")));
    else toast("Pick a picture, text or cover-up first, then Ctrl+] / Ctrl+[ move it in front of or behind the others");
  }
  else if (mod && key === "g") { e.preventDefault(); e.shiftKey ? ungroupPicked() : groupPicked(); }
  else if (mod && key === "d") { e.preventDefault(); if (!duplicateItems() && ed.selClip != null) duplicateClip(ed.selClip); }
  else if (mod && key === "s") { e.preventDefault(); if (!ed.dom.save.disabled) ed.dom.save.click(); }
  else if (mod && key === "b") { e.preventDefault(); selectedItem() ? splitItem() : splitHere(); }   // CapCut's split key
  else if (mod && key === "e") { e.preventDefault(); ed.dom.exportBtn.click(); }
  else if (mod && (e.key === "=" || e.key === "+")) { e.preventDefault(); setZoom(ed.pps * 1.25); }
  else if (mod && e.key === "-") { e.preventDefault(); setZoom(ed.pps / 1.25); }
  else if (mod) return;
  else if (e.altKey && key === "x") { e.preventDefault(); clearRange(); }
  else if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { e.preventDefault(); slipClip(e.key === "ArrowLeft" ? -1 : 1, e.shiftKey); }
  else if (key === "i" && !e.repeat) { e.preventDefault(); markEdge("in"); }
  else if (key === "o" && !e.repeat) { e.preventDefault(); markEdge("out"); }
  else if (key === "m" && e.shiftKey) { e.preventDefault(); toggleMarker(); }
  else if (e.key === "{" || e.key === "}") { e.preventDefault(); markerJump(e.key === "{" ? -1 : 1); }
  else if (key === "p") { e.preventDefault(); loudJump(e.shiftKey ? -1 : 1); }
  else if (key === "q" && !e.repeat) { e.preventDefault(); deleteSide(-1); }
  else if (key === "w" && !e.repeat) { e.preventDefault(); deleteSide(1); }
  else if (key === "k") { e.preventDefault(); setPlaying(false); }
  else if (key === "j") { e.preventDefault(); shuttleKey(-1); }
  else if (key === "l" && e.shiftKey) { e.preventDefault(); ed.loop = !ed.loop; toast(ed.loop ? "Loop on: playback repeats the range, the picked clip, or the project" : "Loop off"); }
  else if (key === "l") { e.preventDefault(); shuttleKey(1); }
  else if (key === "n" && !e.repeat) { ed.noSnap = true; }
  else if (key === "s") { e.preventDefault(); selectedItem() ? splitItem() : splitHere(); }
  else if (e.key.startsWith("Arrow") && a?.type !== "range") {
    const [dx, dy] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    e.preventDefault();
    // With something picked on the picture the arrows nudge it; otherwise they move the playhead.
    if (nudgeSelected(dx, dy, e.shiftKey)) return;
    if (dx) seek(clamp(ed.t + dx * (e.shiftKey ? 1 : 0.1), 0, ed.total));
    else cutJump(dy);
  }
  else if (e.key === "[" || e.key === "]") { e.preventDefault(); edgeJump(e.key === "[" ? -1 : 1); }
  else if (e.key === "\\") { e.preventDefault(); zoomFit(); toast("Whole project fits the timeline"); }
  else if (e.key === "|") { e.preventDefault(); zoomSelection(); }
  else if (e.key === "Home") { e.preventDefault(); seek(0); }
  else if (e.key === "End") { e.preventDefault(); seek(ed.total); }
  else if (e.key === "," || e.key === ".") { e.preventDefault(); seek(clamp(ed.t + (e.key === "," ? -1 : 1) / frameRate(), 0, ed.total)); }
  else if (e.key === "+" || e.key === "=") { e.preventDefault(); setZoom(ed.pps * 1.25); }
  else if (e.key === "-") { e.preventDefault(); setZoom(ed.pps / 1.25); }
  else if (key === "m") { e.preventDefault(); setMagnet(!ed.snapOff); }
  else if (e.key === " ") { e.preventDefault(); togglePlay(); }
  else if ((e.key === "Delete" || e.key === "Backspace") && a?.type !== "range" && (ed.selected != null || ed.multi.size)) { e.preventDefault(); deleteSelected(); }
  else if ((e.key === "Delete" || e.key === "Backspace") && a?.type !== "range" && ed.selClip != null) { e.preventDefault(); deleteClip(ed.selClip, e.shiftKey); }
});

document.addEventListener("keyup", (e) => { if (ed && e.key.toLowerCase() === "n") ed.noSnap = false; });
window.addEventListener("blur", () => { if (ed) ed.noSnap = false; });

const FRAME_FPS = 30;   // when the clip's real frame rate is unknown
const frameRate = () => (ed.info.fps >= 5 && ed.info.fps <= 240 ? ed.info.fps : FRAME_FPS);   // "," and "." step one real frame

const KEYS = [
  ["Playback", [["Space", "Play / pause"], ["← →", "Step 0.1 s (Shift: 1 s)"], [", .", "Back / forward one frame"], ["↑ ↓", "Jump to the previous / next cut"], ["Home End", "Go to start / end"], ["J K L", "Shuttle: J backwards, K pause, L forwards; tap again for 2x, 4x, 8x"], ["{ }", "Jump to the previous / next marker or bookmark"], ["P / Shift P", "Jump to the next / previous loud moment"], ["Shift L", "Loop the range, the picked clip or the project"], ["[ ]", "Jump to the previous / next edge on any track"]]],
  ["Editing", [["S", "Split at the playhead"], ["Delete", "Remove the picked item or clip"], ["Shift Delete", "Remove a clip and close the gap (even with Magnet off)"], ["Ctrl B", "Split at the playhead (same as S)"], ["Q / W", "Delete everything left / right of the playhead in the picked clip"], ["F2 / double-click a name", "Rename the picked clip or item"], ["Ctrl C / X / V", "Copy / cut / paste the picked clip or items at the playhead"], ["Ctrl D", "Duplicate right after the original"], ["Ctrl A", "Pick every item"], ["Ctrl G / Ctrl Shift G", "Group / ungroup the picked items"], ["Esc", "Put everything down"], ["C", "Show / hide the zoom crosshair on the preview"], ["Ctrl Z / Ctrl Shift Z", "Undo / redo"], ["M", "Magnet on / off"], ["Hold N", "Snapping off while held"], ["Ctrl+Alt+drag a clip", "Slip: slide the footage inside the clip, the clip stays put"], ["Ctrl ] / Ctrl [", "Move the picked picture, text or cover-up one layer in front / behind (add Shift: all the way)"], ["Alt ← →", "Slip: slide the footage inside the picked clip (Shift: 1 s)"], ["Right-click a clip", "Split, duplicate, remove quiet parts, colour, delete"]]],
  ["Range and markers", [["I / O", "Set the start / end of the part to export or loop"], ["Alt X", "Clear the range"], ["Shift M", "Add or remove a marker at the playhead"]]],
  ["On the picture", [["← → ↑ ↓", "Nudge the picked item 1 px (Shift: 1%)"], ["Drag", "Move it · drag the corner to resize"]]],
  ["Timeline", [["Drag on empty space", "Pick every item the box touches"], ["Shift / Ctrl click", "Add or remove one from the picked set"], ["+ −", "Zoom the timeline"], ["Ctrl + wheel", "Zoom around the pointer"], ["\\", "Fit the whole project in view"], ["Shift + \\", "Fit the range or picked clip in view"], ["Alt + drag", "Flip Clip snap, Playhead snap or Magnet for that one drag"]]],
  ["Project", [["Ctrl S", "Save the project"], ["Ctrl E", "Open the export menu"], ["F", "Full screen"], ["?", "This list"]]],
];

function closeKeys() { document.querySelector(".ed-keys")?.remove(); }

function toggleKeys() {
  if (document.querySelector(".ed-keys")) return closeKeys();
  const body = KEYS.map(([title, rows]) => el("section", {}, el("h4", { text: title }),
    ...rows.map(([k, what]) => el("div", { class: "ed-keys-row" }, el("kbd", { text: k }), el("span", { text: what })))));
  const box = el("div", { class: "ed-keys", role: "dialog", "aria-label": "Keyboard shortcuts", onclick: (e) => { if (e.target === box) closeKeys(); } },
    el("div", { class: "ed-keys-card" }, el("div", { class: "ed-keys-head" }, el("b", { text: "Keyboard shortcuts" }),
      el("button", { class: "btn", text: "Close", onclick: closeKeys })), el("div", { class: "ed-keys-grid" }, ...body)));
  document.body.append(box);
}

/// Renames the open project: a saved one on disk (name and file), an unsaved one just for its first save.
async function renameProject(raw) {
  const name = raw.trim();
  if (!name) return toast("Type a name for the project");
  if (!ed.projectPath) { ed.projectName = name; renderProps(); toast("Named. Saving creates it with this name"); return; }
  try {
    const entry = await invoke("rename_project", { path: ed.projectPath, name });
    ed.projectPath = entry.path; ed.projectName = entry.name;
    renderProps(); toast("Renamed");
  } catch (x) { toast(String(x)); }
}
/// The Projects page renamed a project: follow it if it is the one open here.
window.projectRenamed = (oldPath, entry) => { if (ed && ed.projectPath === oldPath) { ed.projectPath = entry.path; ed.projectName = entry.name; } };

// ---------- projects (a .archyproj bundle: the edit plus every file it uses) ----------
const PROJECT_KEYS = ["main", "mmute", "sep", "mute", "solo", "mixSources", "aspect", "cropX", "cropY", "free", "cropView", "reframe",
  "format", "formats", "gifWidth", "gifFps", "quietSpeed", "lanes", "audioLanes", "snapOff", "range", "userMarks", "cam"];

/// Saved clips refer to their media by id: "rec" is the recording itself, anything else is a bay entry.
function clipToData(c) {
  const { media, ...rest } = c;
  return { ...rest, mediaId: media.isRec ? "rec" : media.id };
}

/// Version 1 saved sections (keep/from/to) bounded by start/end; turn the kept ones into packed clips.
function v1Clips(s, rec, dur) {
  const lo = s.start ?? 0, hi = s.end ?? dur;
  const secs = s.secs?.length ? s.secs : [{ from: 0, to: dur, keep: true }];
  const out = [];
  let t = 0, id = 1;
  for (const x of secs) {
    if (x.keep === false) continue;
    const a = Math.max(x.from, lo), b = Math.min(x.to, hi);
    if (b - a < 0.05) continue;
    const c = { id: id++, mediaId: "rec", name: rec.name, in: a, out: b, mediaLen: dur, start: t, speed: x.speed || 1,
      zoom: x.zoom || 1, fit: x.fit || "fit", vol: x.vol ?? 100, mute: !!x.mute, tr: x.tr || null };
    t += (b - a) / c.speed;
    out.push(c);
  }
  if (!out.length) out.push({ id: 1, mediaId: "rec", name: rec.name, in: lo, out: hi, mediaLen: dur, start: 0, speed: 1, zoom: 1, fit: "fit", vol: 100, mute: false, tr: null });
  return out;
}

/// The edit as plain data. Files are listed apart (index 0 = the main clip) so the bundle can carry them.
function projectData() {
  const files = [ed.clip.path];
  const media = ed.media.map((m) => {
    if (m.kind === "image") return { id: m.id, kind: "image", name: m.name, src: m.src, drawn: !!m.drawn };
    files.push(m.info.path);
    return { id: m.id, kind: m.kind, name: m.name, file: files.length - 1, duration: m.info.duration };
  });
  const items = ed.items.map((it) => {
    const { el: _el, img, media: mm, ...rest } = it;
    const mediaId = mm?.id ?? ed.media.find((m) => img && m.img === img)?.id ?? null;
    if (mediaId != null) delete rest.src;               // the bay entry already carries the picture
    return { ...rest, mediaId };
  });
  const state = { v: 2, name: ed.projectName || `${ed.clip.name} project`, clipName: ed.clip.name,
    saved: Date.now(), duration: ed.total, media, items, nextId,
    clips: ed.clips.map(clipToData), nextClipId: ed.nextClipId };
  for (const k of PROJECT_KEYS) state[k] = ed[k];
  return { state, files };
}

/// What "the same project" means: the saved data without its timestamp.
function projectSig() { return JSON.stringify({ ...projectData().state, saved: 0 }); }

/// The mixer settings alone: lets a fader-only edit count as a change (it pushes no undo step).
function mixSig() { return JSON.stringify([ed.main, ed.mmute, ed.sep, ed.mute, ed.solo, ed.mixSources, ed.clips.map((c) => c.src || 0)]); }

/// True when the edit differs from the last save (or, never saved, from an untouched editor).
function projectUnsaved() {
  if (!ed) return false;
  if (ed.savedSig !== undefined) return projectSig() !== ed.savedSig;
  return ed.undo.length > 0 || ed.items.length > 0 || ed.clips.length > 1 || ed.media.length > 0
    || (ed.baseMix !== undefined && mixSig() !== ed.baseMix);
}
window.editorUnsaved = projectUnsaved;

/// The little status next to the Save button: Saved 14:32 / Unsaved changes / Not saved yet.
function refreshSaveChip() {
  const chip = ed?.dom.saveChip;
  if (!chip) return;
  const unsaved = projectUnsaved();
  ed.dirtySent = unsaved;
  invoke("set_editor_dirty", { dirty: unsaved }).catch(() => {});
  const clean = ed.projectPath && !projectUnsaved();
  const text = clean ? `Saved ${ed.savedAt || ""}`.trim() : ed.projectPath ? "Unsaved changes" : "Not saved yet";
  chip.className = "ed-savechip " + (clean ? "ok" : "dirty");
  chip.textContent = (clean ? "✓ " : "● ") + text;
  chip.title = clean ? `Saved as "${ed.projectName}". Saving again updates this same project.` : "Press Save project to keep this edit";
}
const clockNow = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const AUTOSAVE_MS = 5 * 60 * 1000;
const AUTOSAVE_KEY = "archy.editor.autosave";
/// Auto-save is on unless the user switched it off.
function autoSaveOn() { try { return localStorage.getItem(AUTOSAVE_KEY) !== "off"; } catch { return true; } }
function setAutoSave(on) { try { localStorage.setItem(AUTOSAVE_KEY, on ? "on" : "off"); } catch {} toast(on ? "Auto-save on: every 5 minutes and when you leave" : "Auto-save off: only the Save button saves"); }

/// Saves quietly when there is something unsaved. Never throws.
async function autoSave() {
  if (!ed || ed.busy || ed.saving || !autoSaveOn() || !projectUnsaved()) return;
  await saveProject({ silent: true });
}
/// Before leaving: save the edit if auto-save is on and it changed.
async function flushSave() {
  if (!ed || ed.busy || !autoSaveOn() || !projectUnsaved()) return;
  await saveProject({ silent: true });
}
/// Close button / Esc: saves first (when auto-save is on), then closes. A failed save keeps the editor open.
async function leaveEditor() {
  if (!ed) return;
  if (ed.busy) { closeEditor(); return; }
  while (ed?.saving) await new Promise((r) => setTimeout(r, 100));   // a save already running finishes first
  if (ed && projectUnsaved()) {
    if (!autoSaveOn()) { toast("You have unsaved changes: press Save project, or turn Auto-save on"); return; }
    await flushSave();
    if (ed && projectUnsaved()) { toast("Could not save, so the editor stays open. Press Save project to see why"); return; }
  }
  closeEditor();
}
window.editorAutoSave = autoSaveOn;
window.editorFlush = async () => { await flushSave(); return !projectUnsaved?.() || !ed; };

/// A small summary stored with each version, so the history list can show what changed without opening it.
function metaOf(state) { return { clips: state.clips?.length ?? 0, items: state.items?.length ?? 0, media: state.media?.length ?? 0, dur: state.duration ?? 0 }; }

async function saveProject(opts = {}) {
  if (ed.busy || ed.saving || (ed.restoring && !opts.restoring)) return null;
  const silent = !!opts.silent;
  const mine = ed;
  mine.saving = true;
  const btn = mine.dom.saveProject;
  btn.disabled = true;
  const wasSaved = !!mine.projectPath;
  try {
    const { state, files } = projectData();
    const sigNow = JSON.stringify({ ...state, saved: 0 });   // what was written, so an edit made while saving still counts as unsaved
    const entry = await invoke("save_project", { name: state.name, state: JSON.stringify(state), files, replace: mine.projectPath || null,
      note: opts.note || null, auto: silent, meta: metaOf(state) });
    mine.projectPath = entry.path; mine.projectName = entry.name;
    mine.savedSig = sigNow;
    mine.savedAt = clockNow();
    if (ed === mine) refreshSaveChip();
    if (entry.missing?.length) setTimeout(() => toast(`Saved, but ${entry.missing.join(", ")} could not be found and is not in the project`), 2500);
    btn.classList.add("saved-flash"); setTimeout(() => btn.classList.remove("saved-flash"), 1200);
    if (entry.history_error) setTimeout(() => toast(`Saved, but the version history could not be updated: ${entry.history_error}`), 2500);
    if (opts.quiet) { /* the caller says what happened */ }
    else if (silent) toast(`Auto-saved ${entry.name}`);
    else toast(wasSaved ? `Updated ${entry.name} (same project, no copy)` : `Saved to Projects: ${entry.name}. It holds the clips too, so you can send it to someone`);
    window.loadProjects?.();
    return entry;
  } catch (e) { toast(silent ? `Auto-save failed: ${e}` : String(e)); return null; }
  finally { btn.disabled = false; mine.saving = false; }
}

// ---------- version history ----------
const agoText = (ts) => Clips.relTime(Date.now(), ts);
const versionLabel = (v) => v.note || (v.auto ? "Auto-save" : "Saved");
/// "+2 clips · −1 item · 0:42": what this version changed compared with the one before it.
function versionDelta(v, prev) {
  const m = v.meta || {};
  if (!prev) return `${m.clips ?? 0} clip${m.clips === 1 ? "" : "s"} · ${m.items ?? 0} item${m.items === 1 ? "" : "s"} · ${fmt(m.dur ?? 0)}`;
  const p = prev.meta || {};
  const parts = [];
  for (const [k, one, many] of [["clips", "clip", "clips"], ["items", "item", "items"], ["media", "file", "files"]]) {
    const d = (m[k] ?? 0) - (p[k] ?? 0);
    if (d) parts.push(`${d > 0 ? "+" : "−"}${Math.abs(d)} ${Math.abs(d) === 1 ? one : many}`);
  }
  if (Math.abs((m.dur ?? 0) - (p.dur ?? 0)) >= 0.05) parts.push(`length ${fmt(p.dur ?? 0)} → ${fmt(m.dur ?? 0)}`);
  return parts.length ? parts.join(" · ") : "edited";
}

/// Brings a version back (or, with `asCopy`, branches it into a new project) and opens the result.
/// What you had is saved as a version first, so going back never loses anything.
async function useVersion(v, asCopy) {
  const mine = ed;
  if (!mine || mine.busy || mine.saving || mine.restoring || !mine.projectPath) return false;
  mine.restoring = true; // keeps auto-save out of the way until the project is reopened
  try { return await useVersionInner(mine, v, asCopy); } finally { mine.restoring = false; }
}
async function useVersionInner(mine, v, asCopy) {
  const path = mine.projectPath;
  if (!asCopy) {
    // Going back replaces the project file, so what is there now must be safe in the history first.
    let on = true;
    try { on = (await invoke("get_settings"))?.project_history !== false; } catch {}
    if (!on) { toast("Turn on \"Version history for projects\" in Settings first: going back would otherwise lose your current work"); return false; }
    const e = await saveProject({ note: `Before going back to "${versionLabel(v)}"`, quiet: true, restoring: true });
    if (!e || e.history_error || projectUnsaved()) { toast("Could not keep your current work in the history first, so nothing was changed"); return false; }
  }
  let co;
  try { co = await invoke("history_checkout", { path, id: v.id }); } catch (e) { toast(String(e)); return false; }
  const state = JSON.parse(co.state);
  state.name = asCopy ? `${mine.projectName} (from ${new Date(v.ts).toLocaleDateString([], { month: "short", day: "numeric" })} ${new Date(v.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})` : mine.projectName;
  state.saved = Date.now();
  if (ed !== mine || mine.busy || (!asCopy && projectUnsaved())) { toast("The edit changed while going back, so nothing was changed. Try again"); return false; }
  let saved;
  try {
    saved = await invoke("save_project", { name: state.name, state: JSON.stringify(state), files: [mine.clip.path, ...co.files],
      replace: asCopy ? null : path, note: asCopy ? `Branched from "${versionLabel(v)}"` : `Went back to "${versionLabel(v)}"`, auto: false, meta: metaOf(state) });
  } catch (e) { toast(String(e)); return false; }
  window.loadProjects?.();
  closeEditor();
  if (ed) { toast("Saved, but the editor could not be closed. Open the project again to see it"); return false; }
  try { await openProject(saved.path); } catch (e) { toast(String(e)); return false; }
  toast(asCopy ? `New project ${saved.name}, branched from that version` : `Went back to "${versionLabel(v)}". Your earlier work is still in the history`);
  return true;
}

async function historyDialog() {
  if (!ed) return;
  document.getElementById("ver-back")?.remove();
  if (!ed.projectPath) { toast("Save the project first: its history starts with the first save"); return; }
  const mine = ed;
  const path = mine.projectPath;
  const list = el("div", { class: "ver-list" });
  const close = () => back.remove();
  const note = el("input", { type: "text", class: "rename-input", placeholder: "What changed? (optional)", maxlength: "120", "aria-label": "Version note", spellcheck: "false" });
  const saveBtn = el("button", { class: "btn primary", text: "Save version" });
  const offNote = el("p", { class: "ed-note", hidden: true, text: "Version history is off in Settings, so saving no longer adds versions. Existing ones stay." });
  const box = el("div", { class: "upd-box ver-box", role: "dialog", "aria-modal": "true", "aria-label": "Version history" },
    el("div", { class: "upd-top" }, el("h3", { text: "Version history" }), el("span", { class: "sub", text: mine.projectName })),
    el("div", { class: "upd-body" },
      el("p", { class: "ed-note", text: "Every save leaves a version. Go back to any of them, or branch one into a new project and carry on from there. Going back saves your current work as a version first." }),
      el("div", { class: "ver-new" }, note, saveBtn), offNote, list),
    el("div", { class: "upd-actions" }, el("button", { class: "btn", text: "Close", onclick: close })));
  const back = el("div", { class: "upd-back", id: "ver-back" }, box);
  back.addEventListener("click", (e) => { if (e.target === back) close(); });
  back.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") close(); });
  note.addEventListener("keydown", (k) => { if (k.key === "Enter") saveBtn.click(); });
  document.body.append(back);
  note.focus();
  invoke("get_settings").then((s) => { offNote.hidden = s?.project_history !== false; }).catch(() => {});

  const render = async () => {
    let versions;
    try { versions = await invoke("history_list", { path }); } catch (e) { list.replaceChildren(el("p", { class: "ed-note", text: String(e) })); return; }
    if (!back.isConnected) return;
    if (!versions.length) { list.replaceChildren(el("p", { class: "ver-empty", text: "No versions yet. Press Save version, or just save the project." })); return; }
    const current = ed === mine && !projectUnsaved() ? versions[0].id : null;
    list.replaceChildren(...versions.map((v, i) => {
      const prev = versions[i + 1];
      const row = el("div", { class: "ver-row" + (v.id === current ? " cur" : "") });
      const title = el("b", { text: versionLabel(v) });
      const busy = (b, on) => { for (const x of row.querySelectorAll("button")) x.disabled = on; if (b) b.textContent = on ? "…" : b.dataset.t; };
      const act = (text, tip, fn, cls = "btn") => { const b = el("button", { class: cls, text, title: tip }); b.dataset.t = text; b.onclick = async () => { busy(b, true); try { await fn(); } finally { if (b.isConnected) busy(b, false); } }; return b; };
      const edit = () => {
        const input = el("input", { type: "text", class: "rename-input", value: v.note, maxlength: "120", "aria-label": "Version note", placeholder: "Name this version" });
        const done = async (ok) => {
          if (ok) { try { await invoke("history_note", { path, id: v.id, note: input.value }); } catch (e) { toast(String(e)); } }
          render();
        };
        input.addEventListener("keydown", (k) => { k.stopPropagation(); if (k.key === "Enter") done(true); else if (k.key === "Escape") done(false); });
        input.addEventListener("blur", () => done(true));
        title.replaceWith(input); input.focus(); input.select();
      };
      let sure = false;
      const del = act("Delete", "Removes this version from the history (the project itself is not touched)", async () => {
        if (!sure) { sure = true; del.dataset.t = "Sure?"; del.textContent = "Sure?"; setTimeout(() => { sure = false; del.dataset.t = "Delete"; if (del.isConnected) del.textContent = "Delete"; }, 3000); return; }
        try { await invoke("history_delete", { path, id: v.id }); } catch (e) { toast(String(e)); }
        render();
      });
      row.append(
        el("div", { class: "ver-dot" }),
        el("div", { class: "ver-main" },
          el("div", { class: "ver-head" }, title,
            ...(v.id === current ? [el("span", { class: "ver-badge", text: "current" })] : []),
            ...(v.auto ? [el("span", { class: "ver-badge dim", text: "auto" })] : [])),
          el("div", { class: "sub", title: Clips.exactTime(v.ts), text: `${agoText(v.ts)} · ${versionDelta(v, prev)}` })),
        el("div", { class: "ver-acts" },
          ...(v.id === current ? [] : [act("Go back", "Make the project exactly like this version. What you have now is saved as a version first.", async () => { if (await useVersion(v, false)) close(); }, "btn primary")]),
          act("Branch", "Make a new project from this version and open it; this project stays as it is", async () => { if (await useVersion(v, true)) close(); }),
          el("button", { class: "btn", text: "Note", title: "Name this version", onclick: edit }),
          del));
      return row;
    }));
  };
  saveBtn.onclick = async () => {
    if (ed !== mine) { close(); return; }
    saveBtn.disabled = true;
    try {
      const e = await saveProject({ note: note.value.trim(), quiet: true });
      if (e) { toast(e.version ? "Version saved" : "Nothing changed since the last version"); note.value = ""; }
    } finally { saveBtn.disabled = false; }
    render();
  };
  render();
}

/// Opens a saved bundle: unpacks it, then rebuilds the edit exactly as it was.
async function openProject(path) {
  const veil = el("div", { class: "ed-loading", role: "status", "aria-live": "polite" },
    el("div", { class: "ed-spin" }), el("p", { text: "Opening project…" }));
  document.body.append(veil);
  try { await openProjectInner(path); } finally { veil.remove(); }
}

async function openProjectInner(path) {
  let packed;
  try { packed = await invoke("open_project", { path }); } catch (e) { toast(String(e)); return; }
  const s = JSON.parse(packed.state);
  if (!packed.files?.[0]) { toast("This project has no recording inside, so it cannot be opened"); return; }
  await openEditor({ path: packed.files[0], name: s.clipName || "Project" });
  if (!ed) return;
  const mine = ed;
  try {
    const byId = new Map();
    const lost = [];
    for (const m of s.media) {
      if (m.kind === "image") {
        const img = new Image();
        await new Promise((ok, no) => { img.onload = ok; img.onerror = () => no(new Error(`${m.name} is damaged`)); img.src = m.src; });
        byId.set(m.id, { id: m.id, kind: "image", name: m.name, src: m.src, img, drawn: !!m.drawn });
      } else {
        try {
          const info = await invoke("finish_media", { path: packed.files[m.file], start: 0, end: m.duration });
          byId.set(m.id, { id: m.id, kind: m.kind, name: m.name, info, staged: null });
        } catch { lost.push(m.name); }   // a file that was missing when saved: open the rest anyway
      }
    }
    if (ed !== mine) return;
    nextId = Math.max(nextId, s.nextId || 0, ...s.media.map((m) => m.id + 1));
    for (const k of PROJECT_KEYS) if (s[k] !== undefined) mine[k] = s[k];
    mine.cam = Clips.camClone(mine.cam);
    if (s.mixSources === undefined) mine.mixSources = legacyMix(s);
    mine.format = ["mp4", "gif", "mp3"].includes(mine.format) ? mine.format : "mp4"; mine.formats = [mine.format];
    mine.media = [...byId.values()];
    const recMedia = mine.clips[0].media;
    const dur = recMedia.info.duration;
    const saved = s.v >= 2 ? s.clips : v1Clips(s, recMedia, dur);
    const clips = saved.map(({ mediaId, ...c }) => ({ ...c, media: mediaId === "rec" ? recMedia : clipMedia(byId.get(mediaId)) })).filter((c) => c.media);
    if (clips.length) { mine.clips = clips; mine.nextClipId = Math.max(s.nextClipId || 0, ...clips.map((c) => c.id + 1)); }
    // Stickers and other pictures not in the bay carry their own data URL.
    const loose = new Map();
    for (const it of s.items) {
      if (it.kind !== "image" || byId.has(it.mediaId) || !it.src) continue;
      const img = new Image();
      await new Promise((ok) => { img.onload = ok; img.onerror = ok; img.src = it.src; });
      loose.set(it.id, img);
    }
    if (ed !== mine) return;
    mine.items = s.items.map(({ mediaId, ...it }) => {
      const m = byId.get(mediaId);
      if (it.kind === "image") return { ...it, img: m?.img ?? loose.get(it.id) };
      if (it.kind === "video" || it.kind === "audio") return { ...it, media: m, el: m && mediaElement(m, it.kind) };
      return it;
    }).filter((it) => it.kind === "text" || it.kind === "cover" || it.img || it.media);
    mine.selected = null; mine.selClip = null; mine.undo = []; mine.redo = [];
    mine.projectPath = path; mine.projectName = s.name;
    mine.dom.title.textContent = `Edit · ${s.name}`;
    mine.dirty = true;
    clipsChanged(); renderCrop(); applyCropView(); renderBay(); renderAudio();
    mine.savedSig = projectSig();
    mine.savedAt = clockNow();
    refreshSaveChip();
    toast(lost.length ? `Opened ${s.name}, but ${lost.join(", ")} was missing from the file` : `Opened ${s.name}. Save updates this same project`);
  } catch (e) { toast(String(e)); }
}
window.openProject = openProject;

// Archy refused to close because an export is running (see main.rs).
// Window closing with unsaved edits: save, then let it close (main.rs force-closes after 20 s anyway).
tauri?.event.listen("save-before-close", async () => {
  let saved = true;
  try {
    while (ed?.saving) await new Promise((r) => setTimeout(r, 100));   // let a save already running finish first
    if (ed && projectUnsaved()) {
      if (autoSaveOn()) await flushSave();
      saved = !ed || !projectUnsaved();
      if (!saved) toast(autoSaveOn() ? "Could not save, so Archy stays open. Press Save project to see why" : "You have unsaved changes: press Save project, or turn Auto-save on");
    }
  } catch { saved = false; }
  invoke("close_after_save", { saved }).catch(() => {});
}).catch(() => {});
tauri?.event.listen("clips-recovered", (e) => { toast(`Recovered ${e.payload} clip${e.payload === 1 ? "" : "s"} that a crash had left half-written. They are in your Clips as "(repaired)"`); window.loadClips?.(); }).catch(() => {});
tauri?.event.listen("export-busy", () => toast("Archy is still exporting. Wait for it to finish, or press Cancel export first")).catch(() => {});
})();
