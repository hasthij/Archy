// Multi-clip timeline math. Pure functions, no DOM: the editor and the tests share it.
// clip = { id, media, in, out, mediaLen, start, speed, zoom, fit, vols[], mute[], tr }
//   in/out are seconds in the clip's own media; start is seconds on the timeline.
// A clip lasts (out - in) / speed on the timeline. Rules mirror design-lab/editor-capcut-lab.html.
(function (root) {
  const MIN_SPLIT = 0.2; // a split must leave this much (timeline s) on both sides
  const MIN_CLIP = 1;    // dragging an edge can't shrink a clip below this (timeline s)

  const RATE_MIN = 0.25, RATE_MAX = 4; // what the saved video can do (matches the export)
  const ZOOM_MIN = 1, ZOOM_MAX = 4;
  const SUB = 16;                      // a ramp is measured in this many steps per segment

  // Automation (the chart under the timeline): c.auto = { speed: [{s, v}], zoom: [{s, v}] }.
  // s is seconds in the clip's own media, v the absolute value there. Between points the line is straight;
  // before the first and after the last it stays flat. With no points the clip's plain speed / zoom apply.
  const autoPts = (c, k) => (c.auto && c.auto[k] && c.auto[k].length ? c.auto[k] : null);
  const hasAuto = (c, k) => !!autoPts(c, k);
  function ramp(pts, s) {
    if (s <= pts[0].s) return pts[0].v;
    const last = pts[pts.length - 1];
    if (s >= last.s) return last.v;
    let i = 1;
    while (pts[i].s < s) i++;
    const a = pts[i - 1], b = pts[i];
    return b.s === a.s ? b.v : a.v + ((s - a.s) / (b.s - a.s)) * (b.v - a.v);
  }
  const sortPts = (pts) => [...pts].sort((a, b) => a.s - b.s);
  const speedAt = (c, s) => { const p = autoPts(c, "speed"); return p ? clamp(ramp(p, s), RATE_MIN, RATE_MAX) : c.speed || 1; };
  const zoomAt = (c, s) => { const p = autoPts(c, "zoom"); return p ? clamp(ramp(p, s), ZOOM_MIN, ZOOM_MAX) : c.zoom || 1; };

  // Zoom target: where the zoom aims, as fractions (0..1) of the picture. c.aim = {x, y} is the fixed target; c.auto.aim = [{s, x, y}]
  // is a path the target follows (straight between points, flat before the first and after the last). Centre when nothing is set.
  const CENTRE = { x: 0.5, y: 0.5 };
  const AIM_JOIN = 0.15;              // a new point this close (media s) to an old one moves that one instead
  const aimBase = (c) => ({ x: clamp(c.aim?.x ?? 0.5, 0, 1), y: clamp(c.aim?.y ?? 0.5, 0, 1) });
  function aimAt(c, s) {
    const p = autoPts(c, "aim");
    if (!p) return aimBase(c);
    if (s <= p[0].s) return { x: p[0].x, y: p[0].y };
    const last = p[p.length - 1];
    if (s >= last.s) return { x: last.x, y: last.y };
    let i = 1;
    while (p[i].s < s) i++;
    const a = p[i - 1], b = p[i], f = b.s === a.s ? 1 : (s - a.s) / (b.s - a.s);
    if (f >= 1) return { x: b.x, y: b.y };
    return { x: a.x + f * (b.x - a.x), y: a.y + f * (b.y - a.y) };
  }
  /// Aim at (x, y). With a path, that sets the point at media time `s` (adding it, or moving one right beside it); without, the fixed target.
  function setAim(c, x, y, s, path) {
    const q = { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
    if (!path && !hasAuto(c, "aim")) { c.aim = q; return; }
    c.auto ??= { speed: [], zoom: [] };
    let pts = c.auto.aim || [];
    if (!pts.length) { const b = aimBase(c); pts = [{ s: c.in, ...b }, { s: c.out, ...b }]; }
    const at = clamp(s, c.in, c.out), near = pts.findIndex((p) => Math.abs(p.s - at) < AIM_JOIN);
    if (near >= 0) pts[near] = { s: pts[near].s, ...q }; else pts.push({ s: at, ...q });
    c.auto.aim = sortPts(pts);
  }
  /// Turn dots drawn on the picture, in order, into the zoom's travel: the first dot is the start, the last the end, the rest spread evenly between.
  /// One dot is a fixed target. `zoom` becomes the clip's zoom (any zoom line is flattened to it). Returns false when there are no dots.
  function pathFromDots(c, dots, zoom) {
    if (!dots.length) return false;
    const q = dots.map((d) => ({ x: clamp(d.x, 0, 1), y: clamp(d.y, 0, 1) }));
    c.zoom = clamp(zoom, ZOOM_MIN, ZOOM_MAX);
    c.auto ??= { speed: [], zoom: [] };
    c.auto.zoom = [];
    if (q.length === 1) { c.aim = q[0]; c.auto.aim = []; return true; }
    c.auto.aim = q.map((d, i) => ({ s: c.in + (c.out - c.in) * i / (q.length - 1), ...d }));
    return true;
  }
  const clearAim = (c) => { if (c.auto) c.auto.aim = []; };
  /// Drop one stop of the path; the first and last stay (a path needs a start and an end). Returns whether it was removed.
  function removeAim(c, i) {
    const pts = c.auto?.aim;
    if (!pts || i <= 0 || i >= pts.length - 1) return false;
    pts.splice(i, 1);
    return true;
  }
  /// Add a stop at media time `s` where only the given coordinates differ from the path there (X or Y alone). Returns its index.
  function addAimPoint(c, s, patch) {
    const at = clamp(s, c.in, c.out), cur = aimAt(c, at);
    setAim(c, patch.x ?? cur.x, patch.y ?? cur.y, at, true);
    return c.auto.aim.findIndex((p) => Math.abs(p.s - at) < AIM_JOIN);
  }
  /// Change stop `i`: its X and/or Y, and (for inner stops only) its time, kept between its neighbours so the order never changes.
  function moveAimPoint(c, i, patch) {
    const pts = c.auto?.aim, p = pts && pts[i];
    if (!p) return i;
    if (patch.x != null) p.x = clamp(patch.x, 0, 1);
    if (patch.y != null) p.y = clamp(patch.y, 0, 1);
    if (patch.s != null && i > 0 && i < pts.length - 1) p.s = clamp(patch.s, pts[i - 1].s + 0.05, pts[i + 1].s - 0.05);
    return i;
  }
  const aimAtIs = (c, s, v) => { const a = aimAt(c, s); return Math.abs(a.x - v.x) < 1e-6 && Math.abs(a.y - v.y) < 1e-6; };

  // Picture look: c.look = { bri, con, sat, hue } (1 = unchanged, hue in degrees). Same maths as CSS filters and the saved video.
  const LOOK_NEUTRAL = { bri: 1, con: 1, sat: 1, hue: 0 };
  const lookOf = (c) => ({ ...LOOK_NEUTRAL, ...(c.look || {}) });
  const hasLook = (c) => { const l = lookOf(c); return Object.keys(LOOK_NEUTRAL).some((k) => Math.abs(l[k] - LOOK_NEUTRAL[k]) > 1e-6); };
  /// CSS filter text for a look ("" when nothing changes).
  const lookCss = (c) => {
    if (!hasLook(c)) return "";
    const l = lookOf(c);
    return [l.bri !== 1 ? `brightness(${l.bri.toFixed(2)})` : "", l.con !== 1 ? `contrast(${l.con.toFixed(2)})` : "", l.sat !== 1 ? `saturate(${l.sat.toFixed(2)})` : "", l.hue ? `hue-rotate(${l.hue.toFixed(0)}deg)` : ""].filter(Boolean).join(" ");
  };

  /// Media time cut into short steps with their timeline length: [{s0, s1, dt}]. One step when the speed is constant.
  function stepsOf(c) {
    if (!hasAuto(c, "speed")) return [{ s0: c.in, s1: c.out, dt: (c.out - c.in) / (c.speed || 1) }];
    const cuts = [c.in, ...autoPts(c, "speed").map((p) => p.s).filter((s) => s > c.in && s < c.out), c.out];
    const out = [];
    for (let i = 1; i < cuts.length; i++) {
      for (let k = 0; k < SUB; k++) {
        const s0 = cuts[i - 1] + ((cuts[i] - cuts[i - 1]) * k) / SUB, s1 = cuts[i - 1] + ((cuts[i] - cuts[i - 1]) * (k + 1)) / SUB;
        out.push({ s0, s1, dt: (s1 - s0) / speedAt(c, (s0 + s1) / 2) });
      }
    }
    return out;
  }

  const clipLen = (c) => (hasAuto(c, "speed") ? stepsOf(c).reduce((a, x) => a + x.dt, 0) : (c.out - c.in) / (c.speed || 1));
  const clipEnd = (c) => c.start + clipLen(c);
  const byStart = (clips) => [...clips].sort((a, b) => a.start - b.start);
  const totalOf = (clips) => clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0);
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

  /// Clip under timeline time t, or null in a gap / past the end.
  function clipAt(clips, t) {
    return clips.find((c) => t >= c.start && t < clipEnd(c)) || null;
  }

  /// Timeline time -> time inside the clip's media, and back.
  function toSource(c, t) {
    if (!hasAuto(c, "speed")) return c.in + (t - c.start) * (c.speed || 1);
    let left = t - c.start;
    if (left <= 0) return c.in + left * speedAt(c, c.in);
    const steps = stepsOf(c);
    for (const x of steps) {
      if (left <= x.dt) return x.s0 + (x.s1 - x.s0) * (left / x.dt);
      left -= x.dt;
    }
    return c.out + left * speedAt(c, c.out);
  }
  function toTimeline(c, s) {
    if (!hasAuto(c, "speed")) return c.start + (s - c.in) / (c.speed || 1);
    if (s <= c.in) return c.start + (s - c.in) / speedAt(c, c.in);
    let t = c.start;
    for (const x of stepsOf(c)) {
      if (s <= x.s1) return t + x.dt * ((s - x.s0) / (x.s1 - x.s0));
      t += x.dt;
    }
    return t + (s - c.out) / speedAt(c, c.out);
  }

  /// First clip starting at or after t (for gap playback), or null.
  function nextClip(clips, t) {
    return byStart(clips).find((c) => c.start >= t - 1e-6) || null;
  }

  /// Magnet on: close every gap, keeping order.
  function pack(clips) {
    let t = 0;
    for (const c of byStart(clips)) { c.start = t; t += clipLen(c); }
    return clips;
  }

  /// Magnet off: put clip `c` where it was dropped; if it overlaps another it snaps to the nearer side.
  function fixOverlap(clips, movedId) {
    const c = clips.find((x) => x.id === movedId);
    if (!c) return clips;
    const len = clipLen(c);
    const others = byStart(clips.filter((x) => x !== c));
    c.start = Math.max(0, c.start);
    const hits = (n) => c.start < clipEnd(n) && c.start + len > n.start;
    for (const n of others) {
      if (!hits(n)) continue;
      const nl = clipLen(n);
      c.start = c.start + len / 2 < n.start + nl / 2 ? Math.max(0, n.start - len) : clipEnd(n);
    }
    for (const n of others) if (hits(n)) c.start = clipEnd(n);
    return clips;
  }

  /// Magnet on, dragging clip `id` to timeline position `dragStart`: it is inserted by midpoint, then all repack.
  function reorder(clips, id, dragStart) {
    const c = clips.find((x) => x.id === id);
    if (!c) return clips;
    const len = clipLen(c);
    const rest = byStart(clips.filter((x) => x !== c));
    const idx = rest.filter((v) => v.start + clipLen(v) / 2 < Math.max(0, dragStart) + len / 2).length;
    rest.splice(idx, 0, c);
    let t = 0;
    for (const v of rest) { v.start = t; t += clipLen(v); }
    return clips;
  }

  /// Cut a clip's chart lines (speed, zoom, aim) to its own range [from, to]: stops outside go, and each edge gets a stop holding the value the line had there.
  /// Run before changing the range, while the lines still cover the old one, so a split leaves each half a clean line instead of stops floating beyond its end.
  function trimAuto(c, from, to) {
    const a = c.auto;
    if (!a) return;
    const cut = (k, val) => {
      const pts = autoPts(c, k);
      if (!pts) return;
      const lo = val(from), hi = val(to), inner = pts.filter((p) => p.s > from + 1e-6 && p.s < to - 1e-6);
      a[k] = [{ s: from, ...lo }, ...inner, { s: to, ...hi }];
    };
    cut("speed", (s) => ({ v: ramp(autoPts(c, "speed"), s) }));
    cut("zoom", (s) => ({ v: ramp(autoPts(c, "zoom"), s) }));
    cut("aim", (s) => aimAt(c, s));
  }

  /// Split the clip under t into two real clips; the new right one gets `newId`, copies of the
  /// volume/mute arrays and no transition. Returns [left, right] or null when t is too close to an edge.
  function split(clips, t, newId) {
    const c = clipAt(clips, t);
    if (!c) return null;
    const d = t - c.start;
    if (d <= MIN_SPLIT || clipLen(c) - d <= MIN_SPLIT) return null;
    const s = toSource(c, t);
    const right = { ...c, id: newId, in: s, start: t, vols: [...(c.vols || [])], mute: Array.isArray(c.mute) ? [...c.mute] : c.mute, tr: null, auto: cloneAuto(c.auto) };
    if (c.name) right.name = c.name.replace(/ \(\d+\)$/, "") + " (2)";
    // The start animation stays on the left half, the end animation moves to the right half.
    if (c.an) { right.an = { ...c.an, in: "none" }; c.an = { ...c.an, out: "none" }; }
    trimAuto(right, s, right.out);
    trimAuto(c, c.in, s);
    c.out = s;
    clips.push(right);
    return [c, right];
  }

  /// Left edge dragged to timeline time t: the media start moves, the clip start follows.
  function trimLeft(c, t) {
    const sp = c.speed || 1;
    const maxIn = c.out - MIN_CLIP * sp;
    const s = clamp(toSource(c, t), 0, Math.max(0, maxIn));
    // never earlier than the timeline start
    const newStart = c.start + (s - c.in) / sp;
    if (newStart < 0) { c.in = c.in - c.start * sp; c.start = 0; return; }
    c.start = newStart;
    c.in = s;
  }

  /// Right edge dragged to timeline time t.
  function trimRight(c, t) {
    const sp = c.speed || 1;
    c.out = clamp(toSource(c, t), c.in + MIN_CLIP * sp, c.mediaLen ?? Infinity);
  }

  /// Change speed, keeping the clip's start; the timeline length follows. A fixed speed replaces a speed line.
  function setSpeed(c, speed) { c.speed = speed; if (c.auto) c.auto.speed = []; }

  const cloneAuto = (a) => (a ? { speed: (a.speed || []).map((p) => ({ ...p })), zoom: (a.zoom || []).map((p) => ({ ...p })), aim: (a.aim || []).map((p) => ({ ...p })) } : undefined);

  /// Add or move a point of a chart line, keeping points ordered. Values are clamped to what the saved video can do.
  function setPoint(c, key, s, v, replaceIndex) {
    c.auto ??= { speed: [], zoom: [] };
    const lo = key === "speed" ? RATE_MIN : ZOOM_MIN, hi = key === "speed" ? RATE_MAX : ZOOM_MAX;
    const pts = c.auto[key] ?? (c.auto[key] = []);
    if (!pts.length && replaceIndex == null) {                       // first point: seed the line with the clip's plain value so nothing jumps
      const base = key === "speed" ? c.speed || 1 : c.zoom || 1;
      pts.push({ s: c.in, v: base }, { s: c.out, v: base });
    }
    const p = { s: clamp(s, c.in, c.out), v: clamp(v, lo, hi) };
    if (replaceIndex != null) pts[replaceIndex] = p; else pts.push(p);
    c.auto[key] = sortPts(pts);
    return c.auto[key].indexOf(p);
  }

  /// Set the zoom wanted at media time `s`: a stop already there is changed, otherwise one is added. Returns the zoom actually kept.
  function setZoomAt(c, s, v) {
    const at = clamp(s, c.in, c.out), pts = c.auto?.zoom || [];
    const i = pts.findIndex((p) => Math.abs(p.s - at) < AIM_JOIN);
    setPoint(c, "zoom", i >= 0 ? pts[i].s : at, v, i >= 0 ? i : undefined);
    return zoomAt(c, at);
  }

  function removePoint(c, key, i) {
    const pts = c.auto?.[key];
    if (!pts) return;
    pts.splice(i, 1);
    if (pts.length === 1) pts.length = 0;                            // one point alone is no line
  }

  const aimXY = (c, s) => { const a = aimAt(c, s); return { zx: +a.x.toFixed(4), zy: +a.y.toFixed(4) }; };

  /// A clip cut into pieces of steady speed and zoom for the export: [{ start, end, speed, zoom }] in media seconds.
  function autoPieces(c) {
    const cuts = new Set([c.in, c.out]);
    for (const k of ["speed", "zoom", "aim"]) for (const p of autoPts(c, k) || []) if (p.s > c.in && p.s < c.out) cuts.add(p.s);
    const edges = [...cuts].sort((a, b) => a - b), out = [];
    for (let i = 1; i < edges.length; i++) {
      const a = edges[i - 1], b = edges[i];
      const moving = (k) => { const p = autoPts(c, k); return !!p && Math.abs(ramp(p, a) - ramp(p, b)) > 1e-6; };
      const aimMoves = hasAuto(c, "aim") && (zoomAt(c, a) > 1 || zoomAt(c, b) > 1) && !aimAtIs(c, a, aimAt(c, b));
      const n = moving("speed") || moving("zoom") || aimMoves ? clamp(Math.ceil((b - a) / 0.5), 2, 12) : 1;
      for (let j = 0; j < n; j++) {
        const s0 = a + ((b - a) * j) / n, s1 = a + ((b - a) * (j + 1)) / n, mid = (s0 + s1) / 2;
        out.push({ start: s0, end: s1, speed: speedAt(c, mid), zoom: zoomAt(c, mid), ...aimXY(c, mid) });
      }
    }
    return out;
  }

  /// Gaps between clips (the first from 0): [{start, end}].
  function gaps(clips) {
    const out = [];
    let t = 0;
    for (const c of byStart(clips)) {
      if (c.start > t + 1e-6) out.push({ start: t, end: c.start });
      t = Math.max(t, clipEnd(c));
    }
    return out;
  }

  const GAP = 0.05; // gaps smaller than this are ignored

  /// What the saved video can be made of: recording clips (gaps are black + silent), then added videos
  /// (gaps between those are black + silent too). Returns the export request parts, or { ok:false, error }.
  /// `fxKeys(clip, secondsIntoClip, seconds)` (optional) gives the animation/transition samples of a part.
  function exportPlan(clips, fxKeys) {
    const by = byStart(clips), recs = by.filter((c) => c.media?.isRec), imps = by.filter((c) => !c.media?.isRec);
    const no = (error) => ({ ok: false, error });
    if (!recs.length) return no("Keep at least one clip of your recording on the timeline");
    const recEnd = clipEnd(recs[recs.length - 1]);
    // A gap before a clip (including before the first) becomes black picture and silence.
    const sections = recs.flatMap((c, i) => {
      const gap = c.start - (i ? clipEnd(recs[i - 1]) : 0);
      const volume = c.mute ? 0 : (c.vol ?? 100) / 100;
      // A clip with a speed or zoom line becomes several steady pieces; only the first carries the gap before the clip.
      const parts = hasAuto(c, "speed") || hasAuto(c, "zoom") || hasAuto(c, "aim") ? autoPieces(c) : [{ start: c.in, end: c.out, speed: c.speed || 1, zoom: c.zoom || 1, ...aimXY(c, c.in) }];
      return parts.map((p, k) => {
        const look = lookOf(c), lk = hasLook(c) ? { look } : {};
        const tl0 = toTimeline(c, p.start) - c.start, keys = fxKeys ? fxKeys(c, tl0, (p.end - p.start) / p.speed) : [];
        return { ...p, ...lk, volume, gap: k === 0 && gap > GAP ? gap : 0, ...(keys.length ? { fx: { keys } } : {}) };
      });
    });
    const extras = [];
    let prev = recEnd;
    for (const c of imps) {
      if (c.start < recEnd - GAP) return no("Added videos have to come after your recording clips");
      if ((c.speed || 1) !== 1) return no("Added videos can't be sped up or slowed down in the saved video yet");
      extras.push({ path: c.media.path, offset: c.in, dur: c.out - c.in, start: Math.max(0, c.start - prev), fit: c.fit || "fit", volume: c.mute ? 0 : c.vol ?? 100, has_audio: !!c.media.info?.has_audio, ...(fxKeys && fxKeys(c, 0, c.out - c.in).length ? { fx: { keys: fxKeys(c, 0, c.out - c.in) } } : {}) });
      prev = clipEnd(c);
    }
    return { ok: true, start: Math.min(...recs.map((c) => c.in)), end: Math.max(...recs.map((c) => c.out)), sections, extras };
  }

  const api = { trimAuto, aimAt, setAim, pathFromDots, clearAim, removeAim, addAimPoint, moveAimPoint, lookOf, hasLook, lookCss, LOOK_NEUTRAL, CENTRE, exportPlan, speedAt, zoomAt, hasAuto, setPoint, setZoomAt, removePoint, autoPieces, cloneAuto, RATE_MIN, RATE_MAX, ZOOM_MIN, ZOOM_MAX, MIN_SPLIT, MIN_CLIP, clipLen, clipEnd, byStart, totalOf, clipAt, toSource, toTimeline, nextClip, pack, fixOverlap, reorder, split, trimLeft, trimRight, setSpeed, gaps };
  if (typeof module !== "undefined") module.exports = api; else root.Clips = api;
})(typeof window !== "undefined" ? window : globalThis);
