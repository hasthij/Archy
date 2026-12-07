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
  // How fast a zoom move happens. c.zoomRamp = seconds one move takes (0 / unset = the whole gap between two points, the old behaviour);
  // a move finishes exactly on its point and holds until the next move starts. c.zoomEase = start and end gently instead of in a straight line.
  const RAMP_MIN = 0.1, RAMP_MAX = 5;
  const rampOf = (c) => (c && c.zoomRamp > 0 ? c.zoomRamp : 0);
  const smooth = (f) => f * f * (3 - 2 * f);
  /// How far (0..1) a move from point `a` to point `b` has got at media time s.
  function progress(c, a, b, s) {
    const gap = b.s - a.s;
    if (gap <= 0) return 1;
    const r = hasRegions(c) ? 0 : rampOf(c), len = r > 0 && r < gap ? r : gap;
    const f = clamp((s - (b.s - len)) / len, 0, 1);
    return c && c.zoomEase ? smooth(f) : f;
  }
  /// `c` is given for the zoom line (its move speed applies); left out for speed, which is always a straight line.
  function ramp(pts, s, c) {
    if (s <= pts[0].s) return pts[0].v;
    const last = pts[pts.length - 1];
    if (s >= last.s) return last.v;
    let i = 1;
    while (pts[i].s < s) i++;
    const a = pts[i - 1], b = pts[i];
    return b.s === a.s ? b.v : a.v + progress(c, a, b, s) * (b.v - a.v);
  }
  const sortPts = (pts) => [...pts].sort((a, b) => a.s - b.s);
  const speedAt = (c, s) => { const p = autoPts(c, "speed"); return p ? clamp(ramp(p, s), RATE_MIN, RATE_MAX) : c.speed || 1; };
  const zoomAt = (c, s) => { const p = autoPts(c, "zoom"); return p ? clamp(ramp(p, s, c), ZOOM_MIN, ZOOM_MAX) : c.zoom || 1; };

  // Zoom target: where the zoom aims, as fractions (0..1) of the picture. c.aim = {x, y} is the fixed target; c.auto.aim = [{s, x, y}]
  // is a path the target follows (straight between points, flat before the first and after the last). Centre when nothing is set.
  const CENTRE = { x: 0.5, y: 0.5 };
  const DRAW_RAMP = 0.6;               // how long each move of a freshly drawn path takes (s)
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
    const a = p[i - 1], b = p[i], f = progress(c, a, b, s);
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
    if (!(c.zoomRamp > 0)) { c.zoomRamp = DRAW_RAMP; c.zoomEase = true; }   // a fresh path moves quickly, not across the whole clip
    c.auto ??= { speed: [], zoom: [] };
    c.auto.zoom = [];
    if (q.length === 1) { c.aim = q[0]; c.auto.aim = []; return true; }
    c.auto.aim = q.map((d, i) => ({ s: c.in + (c.out - c.in) * i / (q.length - 1), ...d }));
    return true;
  }
  /// Media times worth sampling to draw a chart line of the clip: an even spread plus the corners of every quick move, so a short move on a long clip still shows its shape.
  function chartTimes(c, key, n = 96) {
    const set = new Set();
    for (let i = 0; i <= n; i++) set.add(c.in + ((c.out - c.in) * i) / n);
    const r = hasRegions(c) ? 0 : rampOf(c);
    if (key !== "speed") for (const p of autoPts(c, key) || []) { set.add(clamp(p.s, c.in, c.out)); if (r > 0) set.add(clamp(p.s - r, c.in, c.out)); }
    return [...set].sort((x, y) => x - y);
  }
  /// Set how long a zoom move takes (seconds; 0 = the whole gap between points) and whether it eases.
  function setZoomMove(c, seconds, ease) {
    if (seconds != null) c.zoomRamp = seconds > 0 ? clamp(seconds, RAMP_MIN, RAMP_MAX) : 0;
    if (ease != null) c.zoomEase = !!ease;
  }
  // Zoom regions: c.regions = [{ s, e, zoom, x, y }] (media seconds). Inside [s, e] the picture is fully zoomed on (x, y); the move in takes
  // c.zoomRamp seconds before s and the move out the same after e. Regions are the source of truth: the zoom and aim lines are derived from them.
  const REGION_MIN = 0.3, REGION_GAP = 0.02, MOVE_DEFAULT = 0.5;
  const regionMove = (c) => (c.zoomRamp > 0 ? c.zoomRamp : MOVE_DEFAULT);
  const hasRegions = (c) => !!(c && c.regions && c.regions.length);
  const cloneRegions = (r) => (r ? r.map((x) => ({ ...x })) : undefined);
  /// Rebuild c.auto.zoom and c.auto.aim from the regions. Close regions travel straight into each other; far apart ones zoom out between.
  function applyRegions(c) {
    c.auto ??= { speed: [], zoom: [] };
    if (!hasRegions(c)) { c.auto.zoom = []; c.auto.aim = []; return; }
    c.regions.sort((a, b) => a.s - b.s);
    const rs = c.regions, r = regionMove(c), z = [], a = [];
    const zp = (s, v) => z.push({ s, v: clamp(v, ZOOM_MIN, ZOOM_MAX) });
    const ap = (s, x, y) => a.push({ s, x, y });
    rs.forEach((g, i) => {
      const prev = rs[i - 1], next = rs[i + 1];
      const direct = prev && g.s - prev.e < 3 * r;           // too close to zoom out and in again: travel straight across
      if (!prev) { const t0 = Math.max(c.in, g.s - r); zp(t0, 1); ap(t0, g.x, g.y); }
      else if (!direct) { zp(g.s - r, 1); ap(g.s - r, g.x, g.y); }
      zp(g.s, g.zoom); ap(g.s, g.x, g.y);
      zp(g.e, g.zoom); ap(g.e, g.x, g.y);
      if (!next) { const t1 = Math.min(c.out, g.e + r); if (t1 > g.e) { zp(t1, 1); ap(t1, g.x, g.y); } }
      else if (next.s - g.e >= 3 * r) { zp(g.e + r, 1); ap(g.e + r, g.x, g.y); ap(g.e + r + REGION_GAP, next.x, next.y); }
    });
    const keep = (pts) => { const out = []; for (const p of sortPts(pts)) { const q = out[out.length - 1]; if (q && p.s - q.s < 1e-4) out[out.length - 1] = p; else out.push(p); } return out; };
    c.auto.zoom = keep(z);
    c.auto.aim = keep(a);
  }
  /// Turn dots drawn on the picture into zoom regions: one per dot, evenly spread, each a short stay (not the whole slot) the user can then trim.
  function regionsFromDots(c, dots, zoom) {
    if (!dots.length) return false;
    const z = clamp(zoom, ZOOM_MIN, ZOOM_MAX), span = c.out - c.in, slot = span / dots.length;
    const len = clamp(slot * 0.6, Math.min(REGION_MIN, slot), 3);
    c.zoom = z;
    c.zoomEase = true;
    if (!(c.zoomRamp > 0)) c.zoomRamp = MOVE_DEFAULT;
    c.regions = dots.map((d, i) => { const mid = c.in + slot * (i + 0.5); return { s: clamp(mid - len / 2, c.in, c.out - len), e: clamp(mid + len / 2, c.in + len, c.out), zoom: z, x: clamp(d.x, 0, 1), y: clamp(d.y, 0, 1) }; });
    applyRegions(c);
    return true;
  }
  /// Resize / move region `i`: `patch` may hold s, e, zoom, x, y. Times stay inside the clip, apart from the neighbours and at least REGION_MIN long.
  function setRegion(c, i, patch) {
    const g = c.regions && c.regions[i];
    if (!g) return false;
    const prev = c.regions[i - 1], next = c.regions[i + 1];
    const lo = prev ? prev.e + REGION_GAP : c.in, hi = next ? next.s - REGION_GAP : c.out;
    let s = patch.s ?? g.s, e = patch.e ?? g.e;
    if (patch.s != null && patch.e != null) { const len = e - s; s = clamp(s, lo, hi - len); e = s + len; }
    else if (patch.s != null) s = clamp(s, lo, g.e - REGION_MIN);
    else if (patch.e != null) e = clamp(e, g.s + REGION_MIN, hi);
    Object.assign(g, { s, e });
    if (patch.zoom != null) g.zoom = clamp(patch.zoom, ZOOM_MIN, ZOOM_MAX);
    if (patch.x != null) g.x = clamp(patch.x, 0, 1);
    if (patch.y != null) g.y = clamp(patch.y, 0, 1);
    applyRegions(c);
    return true;
  }
  /// Add a region of `len` seconds starting at media time `s` where the line has room; returns its index or -1.
  function addRegion(c, s, len = 2) {
    c.regions ??= [];
    const at = clamp(s, c.in, c.out - REGION_MIN), cur = aimAt(c, at), z = clamp(c.zoom > 1 ? c.zoom : 2, ZOOM_MIN, ZOOM_MAX);
    const clash = c.regions.find((g) => at < g.e + REGION_GAP && at + REGION_MIN > g.s - REGION_GAP);
    if (clash) return -1;
    const next = c.regions.filter((g) => g.s > at).sort((x, y) => x.s - y.s)[0];
    const end = Math.min(at + len, next ? next.s - REGION_GAP : c.out);
    if (end - at < REGION_MIN - 1e-6) return -1;
    const g = { s: at, e: end, zoom: z, x: cur.x, y: cur.y };
    c.regions.push(g);
    applyRegions(c);
    if (!c.zoomRamp) c.zoomRamp = MOVE_DEFAULT;
    return c.regions.indexOf(g);
  }
  function removeRegion(c, i) {
    if (!c.regions || !c.regions[i]) return false;
    c.regions.splice(i, 1);
    applyRegions(c);
    if (!c.regions.length) c.regions = undefined;
    return true;
  }
  /// Cut regions to [from, to] for a split / trim: those outside go, a half-inside one is shortened.
  function trimRegions(c, from, to) {
    if (!hasRegions(c)) return;
    c.regions = c.regions.filter((g) => g.e > from + 1e-6 && g.s < to - 1e-6).map((g) => ({ ...g, s: Math.max(g.s, from), e: Math.min(g.e, to) })).filter((g) => g.e - g.s >= 0.05);
    if (!c.regions.length) c.regions = undefined;
    applyRegions(c);
  }
  /// Switch regions off, keeping the zoom as a plain one (the lines are cleared).
  function clearRegions(c) { c.regions = undefined; if (c.auto) { c.auto.zoom = []; c.auto.aim = []; } }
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

  /// Magnet: shift `d` so one of the dragged `edges` (each moved by `d`) lands on a pin within `tol` seconds.
  /// Pins (other edges, playhead, 0) win; with none close, an edge lands on the nearest multiple of `step` (the ruler's time grid).
  /// `gridTol` is how close the grid pulls (half a step makes it a plain quantiser).
  /// Returns the new shift and the time snapped to (`at`, null when nothing was close).
  function magnet(pins, edges, d, tol, step, gridTol = tol) {
    let best = null;
    const tryAt = (t, p, within = tol) => { const gap = Math.abs(p - t); if (gap < within && (!best || gap < best.gap)) best = { gap, shift: p - t, at: p }; };
    for (const e of edges) for (const p of pins) tryAt(e + d, p);
    if (!best && step > 0) for (const e of edges) tryAt(e + d, Math.round((e + d) / step) * step, gridTol);
    return best ? { d: d + best.shift, at: best.at } : { d, at: null };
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
    if (hasRegions(c)) { trimRegions(c, from, to); return; }
    const cut = (k, val) => {
      const pts = autoPts(c, k);
      if (!pts) return;
      const lo = val(from), hi = val(to), inner = pts.filter((p) => p.s > from + 1e-6 && p.s < to - 1e-6);
      a[k] = [{ s: from, ...lo }, ...inner, { s: to, ...hi }];
    };
    cut("speed", (s) => ({ v: ramp(autoPts(c, "speed"), s) }));
    cut("zoom", (s) => ({ v: ramp(autoPts(c, "zoom"), s, c) }));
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
    const right = { ...c, id: newId, in: s, start: t, vols: [...(c.vols || [])], mute: Array.isArray(c.mute) ? [...c.mute] : c.mute, tr: null, auto: cloneAuto(c.auto), regions: cloneRegions(c.regions) };
    if (c.name) right.name = c.name.replace(/ \(\d+\)$/, "") + " (2)";
    // The start animation stays on the left half, the end animation moves to the right half.
    if (c.an) { right.an = { ...c.an, in: "none" }; c.an = { ...c.an, out: "none" }; }
    trimAuto(right, s, right.out);
    trimAuto(c, c.in, s);
    c.out = s;
    clips.push(right);
    return [c, right];
  }

  // Freeze frame: c.freeze = true, c.fz = the picture's time in c.media. The clip's own in/out count seconds of the hold (0..MAX_FREEZE),
  // so trimming, splitting and moving work like any clip; mediaLen caps how far it can be stretched.
  const MAX_FREEZE = 60, FREEZE_DEFAULT = 5;
  /// The media time to show at timeline time t: a freeze clip always shows its one frame.
  const srcTime = (c, t) => (c.freeze ? c.fz : toSource(c, t));
  /// Hold the picture at timeline time t as a `dur`-second clip, splitting the clip under t and pushing everything after it later.
  /// Only recording clips (not freezes) can be held. Returns the new clip, or null.
  function freezeAt(clips, t, newId, dur = FREEZE_DEFAULT) {
    const c = clipAt(clips, t);
    if (!c || c.freeze || !c.media?.isRec) return null;
    const len = clamp(dur, MIN_CLIP, MAX_FREEZE), d = t - c.start, fz = clamp(toSource(c, t), c.in, Math.max(c.in, c.out - 0.05));
    let at = t;
    if (d <= MIN_SPLIT) at = c.start;
    else if (clipLen(c) - d <= MIN_SPLIT) at = clipEnd(c);
    else split(clips, t, newId + 1);
    for (const o of clips) if (o.start >= at - 1e-6) o.start += len;
    const f = { id: newId, media: c.media, in: 0, out: len, mediaLen: MAX_FREEZE, start: at, speed: 1, zoom: 1, fit: c.fit, vols: [...(c.vols || [])], mute: Array.isArray(c.mute) ? [...c.mute] : c.mute, tr: null, freeze: true, fz, name: "Freeze frame" };
    clips.push(f);
    return f;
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
    const r = hasRegions(c) ? 0 : rampOf(c), fine = r > 0 || hasRegions(c);
    for (const k of ["speed", "zoom", "aim"]) for (const p of autoPts(c, k) || []) {
      if (p.s > c.in && p.s < c.out) cuts.add(p.s);
      if (r > 0 && k !== "speed" && p.s - r > c.in && p.s - r < c.out) cuts.add(p.s - r);   // where a quick move starts
    }
    const edges = [...cuts].sort((a, b) => a - b), out = [];
    for (let i = 1; i < edges.length; i++) {
      const a = edges[i - 1], b = edges[i];
      const moving = (k) => { const p = autoPts(c, k); return !!p && Math.abs(ramp(p, a, k === "zoom" ? c : undefined) - ramp(p, b, k === "zoom" ? c : undefined)) > 1e-6; };
      const aimMoves = hasAuto(c, "aim") && (zoomAt(c, a) > 1 || zoomAt(c, b) > 1) && !aimAtIs(c, a, aimAt(c, b));
      const n = moving("speed") || moving("zoom") || aimMoves ? clamp(Math.ceil((b - a) / (fine ? 0.1 : 0.5)), 2, 12) : 1;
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
      if (c.freeze) return [{ start: c.fz, end: c.fz + (c.out - c.in), speed: 1, zoom: 1, zx: 0.5, zy: 0.5, volume: 0, freeze: true, gap: gap > GAP ? gap : 0 }];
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
    return { ok: true, start: Math.min(...recs.map((c) => (c.freeze ? c.fz : c.in))), end: Math.max(...recs.map((c) => (c.freeze ? c.fz : c.out))), sections, extras };
  }

  /// Where an item of `len` seconds starts when added at `t` on a clip `total` long: earlier if it would be cut off at the end.
  function fitStartAt(len, t, total) {
    if (!len) return t;
    return clamp(Math.min(t, total - len), 0, Math.max(0, total - 0.5));
  }

  const SILENT_PEAK = 0.003;
  /// True when the Everything track (`ev`) is silent while another track has sound: the clip would seem muted.
  function everythingSilent(peaks, ev) {
    if (ev < 0 || ev >= peaks.length) return false;
    return peaks[ev] < SILENT_PEAK && peaks.some((p, i) => i !== ev && p >= SILENT_PEAK);
  }

  const api = { fitStartAt, everythingSilent, SILENT_PEAK, MAX_FREEZE, FREEZE_DEFAULT, srcTime, freezeAt, hasRegions, cloneRegions, applyRegions, regionsFromDots, setRegion, addRegion, removeRegion, trimRegions, clearRegions, REGION_MIN, chartTimes, setZoomMove, rampOf, RAMP_MIN, RAMP_MAX, trimAuto, aimAt, setAim, pathFromDots, clearAim, removeAim, addAimPoint, moveAimPoint, lookOf, hasLook, lookCss, LOOK_NEUTRAL, CENTRE, exportPlan, speedAt, zoomAt, hasAuto, setPoint, setZoomAt, removePoint, autoPieces, cloneAuto, RATE_MIN, RATE_MAX, ZOOM_MIN, ZOOM_MAX, MIN_SPLIT, MIN_CLIP, clipLen, clipEnd, byStart, totalOf, clipAt, toSource, toTimeline, nextClip, pack, fixOverlap, reorder, magnet, split, trimLeft, trimRight, setSpeed, gaps };
  if (typeof module !== "undefined") module.exports = api; else root.Clips = api;
})(typeof window !== "undefined" ? window : globalThis);
