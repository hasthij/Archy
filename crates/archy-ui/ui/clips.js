// Multi-clip timeline math. Pure functions, no DOM: the editor and the tests share it.
// clip = { id, media, in, out, mediaLen, start, speed, zoom, fit, vols[], mute[], tr }
//   in/out are seconds in the clip's own media; start is seconds on the timeline.
// A clip lasts (out - in) / speed on the timeline. Rules mirror design-lab/editor-capcut-lab.html.
(function (root) {
  const MIN_SPLIT = 0.2; // a split must leave this much (timeline s) on both sides
  const MIN_CLIP = 1;    // dragging an edge can't shrink a clip below this (timeline s)

  const RATE_MIN = 0.1, RATE_MAX = 100; // what the saved video can do (matches the export)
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
  /// CSS-style cubic-bezier easing: the point of progress f (0..1) on the curve through (0,0), (x1,y1), (x2,y2), (1,1).
  function bezier(x1, y1, x2, y2, f) {
    if (f <= 0) return 0;
    if (f >= 1) return 1;
    const ax = clamp(x1, 0, 1), bx = clamp(x2, 0, 1);
    const cx = (t) => 3 * ax * (1 - t) * (1 - t) * t + 3 * bx * (1 - t) * t * t + t * t * t;
    let lo = 0, hi = 1, t = f;
    for (let i = 0; i < 28; i++) {                                   // x grows with t (x1, x2 stay in 0..1), so bisecting finds t for f
      t = (lo + hi) / 2;
      if (cx(t) < f) lo = t; else hi = t;
    }
    return 3 * y1 * (1 - t) * (1 - t) * t + 3 * y2 * (1 - t) * t * t + t * t * t;
  }
  /// Shapes for the move into a speed point: [x1, y1, x2, y2] handles.
  const BEZIERS = { straight: null, in: [0.42, 0, 1, 1], out: [0, 0, 0.58, 1], smooth: [0.42, 0, 0.58, 1], sharp: [0.9, 0, 0.1, 1] };
  const cleanBz = (bz) => (Array.isArray(bz) && bz.length === 4 && bz.every(Number.isFinite) ? [clamp(bz[0], 0, 1), clamp(bz[1], -1, 2), clamp(bz[2], 0, 1), clamp(bz[3], -1, 2)] : null);
  /// `c` is given for the zoom line (its move speed applies); a speed line is straight unless a point carries a `bz` curve for the move into it.
  function ramp(pts, s, c) {
    if (s <= pts[0].s) return pts[0].v;
    const last = pts[pts.length - 1];
    if (s >= last.s) return last.v;
    let i = 1;
    while (pts[i].s < s) i++;
    const a = pts[i - 1], b = pts[i];
    if (b.s === a.s) return b.v;
    const bz = c ? null : cleanBz(b.bz), f = progress(c, a, b, s);
    // speed moves in log space, like the chart: a curve on 0.5× -> 4× feels even, not top-heavy
    if (bz && a.v > 0 && b.v > 0) return Math.exp(Math.log(a.v) + bezier(bz[0], bz[1], bz[2], bz[3], f) * (Math.log(b.v) - Math.log(a.v)));
    return a.v + f * (b.v - a.v);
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
    if (seconds != null && c.regions) for (const g of c.regions) { delete g.tin; delete g.tout; }   // one length for every block again
    if (ease != null) c.zoomEase = !!ease;
  }
  // Zoom regions: c.regions = [{ s, e, zoom, x, y }] (media seconds). Inside [s, e] the picture is fully zoomed on (x, y); the move in takes
  // c.zoomRamp seconds before s and the move out the same after e, unless the region has its own `tin` / `tout` (0 = a hard cut). Regions are the source of truth: the zoom and aim lines are derived from them.
  const REGION_MIN = 0.3, REGION_GAP = 0.02, MOVE_DEFAULT = 0.5;
  const regionMove = (c) => (c.zoomRamp > 0 ? c.zoomRamp : MOVE_DEFAULT);
  const RAMP_CUT = 0.002;              // a 0 s move still needs two points; short enough to land between two frames
  const rampIn = (c, g) => Math.max(RAMP_CUT, g.tin ?? regionMove(c)), rampOut = (c, g) => Math.max(RAMP_CUT, g.tout ?? regionMove(c));
  /// Does the picture travel straight from region `prev` to `g` (no zooming out between)? Only when the space is too short for both moves.
  function regionsMeet(c, prev, g) {
    const gap = g.s - prev.e;
    return prev.tout != null || g.tin != null ? gap < rampOut(c, prev) + rampIn(c, g) + REGION_GAP : gap < 3 * regionMove(c);
  }
  /// How long the travel into `g` from a region it meets takes: the whole space unless a length was chosen.
  const travelIn = (c, prev, g) => (prev.tout != null || g.tin != null ? Math.min(g.s - prev.e, rampIn(c, g)) : g.s - prev.e);
  /// The moves of region `i` as they really play: seconds in and out (cut short by the clip edges), whether it joins its neighbours
  /// (then the move belongs to the later region) and the longest each can be.
  function regionRamps(c, i) {
    const g = c.regions[i], prev = c.regions[i - 1], next = c.regions[i + 1];
    const joinIn = !!prev && regionsMeet(c, prev, g), joinOut = !!next && regionsMeet(c, g, next);
    const shown = (v) => (v <= RAMP_CUT + 1e-6 ? 0 : v);
    return {
      in: shown(joinIn ? travelIn(c, prev, g) : Math.min(rampIn(c, g), g.s - (prev ? prev.e : c.in))),
      out: joinOut ? 0 : shown(Math.min(rampOut(c, g), (next ? next.s : c.out) - g.e)),
      joinIn, joinOut,
      maxIn: clamp(g.s - (prev ? prev.e : c.in), 0, RAMP_MAX),
      maxOut: clamp((next ? next.s - rampIn(c, next) - REGION_GAP : c.out) - g.e, 0, RAMP_MAX),
    };
  }
  const hasRegions = (c) => !!(c && c.regions && c.regions.length);
  const cloneRegions = (r) => (r ? r.map((x) => ({ ...x })) : undefined);
  /// Rebuild c.auto.zoom and c.auto.aim from the regions. Close regions travel straight into each other; far apart ones zoom out between.
  function applyRegions(c) {
    c.auto ??= { speed: [], zoom: [] };
    if (!hasRegions(c)) { c.auto.zoom = []; c.auto.aim = []; return; }
    c.regions.sort((a, b) => a.s - b.s);
    const rs = c.regions, z = [], a = [];
    const zp = (s, v) => z.push({ s, v: clamp(v, ZOOM_MIN, ZOOM_MAX) });
    const ap = (s, x, y) => a.push({ s, x, y });
    rs.forEach((g, i) => {
      const prev = rs[i - 1], next = rs[i + 1], tin = rampIn(c, g), tout = rampOut(c, g);
      if (!prev) { const t0 = Math.max(c.in, g.s - tin); zp(t0, 1); ap(t0, g.x, g.y); }
      else if (regionsMeet(c, prev, g)) { const t0 = g.s - travelIn(c, prev, g); zp(t0, prev.zoom); ap(t0, prev.x, prev.y); }   // no room to zoom out and in again
      else { zp(g.s - tin, 1); ap(g.s - tin, g.x, g.y); }
      zp(g.s, g.zoom); ap(g.s, g.x, g.y);
      zp(g.e, g.zoom); ap(g.e, g.x, g.y);
      if (!next) { const t1 = Math.min(c.out, g.e + tout); if (t1 > g.e) { zp(t1, 1); ap(t1, g.x, g.y); } }
      else if (!regionsMeet(c, g, next)) { zp(g.e + tout, 1); ap(g.e + tout, g.x, g.y); ap(g.e + tout + REGION_GAP / 2, next.x, next.y); }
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
  /// Resize / move region `i`: `patch` may hold s, e, zoom, x, y, and tin / tout (seconds of the move in / out; null = the clip's own length). Times stay inside the clip, apart from the neighbours and at least REGION_MIN long.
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
    for (const k of ["tin", "tout"]) if (k in patch) { if (patch[k] == null) delete g[k]; else g[k] = clamp(patch[k], 0, RAMP_MAX); }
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

  // Tracks (the Automate tab): c.tracks = [{ id, name, on, ref, box:{x,y,w,h}, pts:[{s,x,y}], fix:[{s,x,y,e}], lost, manual }].
  // Everything is in the clip's media seconds and fractions (0..1) of the picture. `box` is the thing's box at `ref`; `pts` is the path the
  // tracker found (the box centre, straight between samples, held before the first and after the last; empty = it stays put).
  // `fix` are the user's keyframes: places the thing really was. Between two of them the path is nudged by the gap between where they say
  // it was and where the tracker said, easing like the later key (`e`); before the first and after the last the nudge holds.
  const EASES = ["linear", "in", "out", "inout", "hold"];
  function ease(kind, f) {
    const x = clamp(f, 0, 1);
    if (kind === "in") return x * x;
    if (kind === "out") return 1 - (1 - x) * (1 - x);
    if (kind === "inout") return smooth(x);
    if (kind === "hold") return x >= 1 ? 1 : 0;
    return x;
  }
  const FIX_JOIN = 0.05;                // a new key this close (media s) to an old one moves that one instead
  function lerpPts(pts, s) {
    if (s <= pts[0].s) return { x: pts[0].x, y: pts[0].y };
    const last = pts[pts.length - 1];
    if (s >= last.s) return { x: last.x, y: last.y };
    let lo = 0, hi = pts.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pts[mid].s <= s) lo = mid; else hi = mid; }
    const a = pts[lo], b = pts[hi], f = b.s === a.s ? 1 : (s - a.s) / (b.s - a.s);
    return { x: a.x + f * (b.x - a.x), y: a.y + f * (b.y - a.y) };
  }
  const boxCentre = (tr) => ({ x: tr.box.x + tr.box.w / 2, y: tr.box.y + tr.box.h / 2 });
  /// Where the tracker alone puts the thing at media time s.
  const trackBase = (tr, s) => (tr.pts && tr.pts.length ? lerpPts(tr.pts, s) : boxCentre(tr));
  /// Where the item "starts": the spot it sits at with no move applied. A hand-keyed track measures from its own box (it never changes), so the
  /// first key can move the item too; a followed thing measures from where it was at its first frame (keys included).
  const trackHome = (tr) => (tr.manual && !(tr.pts && tr.pts.length) ? boxCentre(tr) : trackPos(tr, tr.ref));
  /// Where the thing is at media time s, keyframes included.
  function trackPos(tr, s) {
    const b = trackBase(tr, s), fx = tr.fix;
    if (!fx || !fx.length) return b;
    const d = (k) => { const q = trackBase(tr, k.s); return { x: k.x - q.x, y: k.y - q.y }; };
    let c;
    if (s <= fx[0].s) c = d(fx[0]);
    else if (s >= fx[fx.length - 1].s) c = d(fx[fx.length - 1]);
    else {
      let i = 1;
      while (fx[i].s < s) i++;
      const a = fx[i - 1], k = fx[i], da = d(a), dk = d(k), f = ease(k.e, (s - a.s) / (k.s - a.s));
      c = { x: da.x + f * (dk.x - da.x), y: da.y + f * (dk.y - da.y) };
    }
    return { x: b.x + c.x, y: b.y + c.y };
  }
  /// Set the thing's place at media time s as a keyframe (adds one, or moves one right beside it). Returns its index.
  function setFix(tr, s, x, y, e) {
    tr.fix ??= [];
    const q = { s, x: clamp(x, 0, 1), y: clamp(y, 0, 1), e: e || "inout" };
    const near = tr.fix.findIndex((k) => Math.abs(k.s - s) < FIX_JOIN);
    if (near >= 0) { q.s = tr.fix[near].s; q.e = e || tr.fix[near].e; tr.fix[near] = q; } else tr.fix.push(q);
    tr.fix = sortPts(tr.fix);
    return tr.fix.indexOf(q);
  }
  /// Slide key i to media time s (it stops short of its neighbours, so keys never merge). Returns its new index.
  function moveFix(tr, i, s) {
    const fix = tr.fix || [], k = fix[i];
    if (!k) return -1;
    const lo = i > 0 ? fix[i - 1].s + FIX_JOIN : -Infinity, hi = i < fix.length - 1 ? fix[i + 1].s - FIX_JOIN : Infinity;
    k.s = Math.min(hi, Math.max(lo, s));
    return i;
  }
  /// Key the track so an item whose own place is (ix, iy) SHOWS at (wx, wy) at media time s (what dragging it there means), zoom included.
  function keyItemAt(c, tr, s, ix, iy, wx, wy) {
    const then = screenOf(c, trackHome(tr), tr.ref), z = zoomAt(c, s), a = aimAt(c, s);
    const sx = then.x + (wx - ix), sy = then.y + (wy - iy);
    return setFix(tr, s, a.x + (sx - a.x) / z, a.y + (sy - a.y) / z);
  }
  /// The colour most of the picture's border has (per-channel median of the 1px frame): the background to remove.
  function borderColor(data, w, h) {
    const px = [];
    const take = (x, y) => { const i = (y * w + x) * 4; if (data[i + 3] > 8) px.push([data[i], data[i + 1], data[i + 2]]); };
    for (let x = 0; x < w; x++) { take(x, 0); take(x, h - 1); }
    for (let y = 1; y < h - 1; y++) { take(0, y); take(w - 1, y); }
    if (!px.length) return [0, 0, 0];
    return [0, 1, 2].map((c) => { const v = px.map((p) => p[c]).sort((a, b) => a - b); return v[v.length >> 1]; });
  }

  /// Tidies the see-through edge in place: `shrink` eats that many pixels off the subject's edge (kills the coloured fringe),
  /// `smooth` then blurs the edge by that many pixels so it isn't jagged.
  function refineAlpha(data, w, h, shrink, smooth) {
    const n = w * h;
    let a = new Uint8Array(n);
    for (let p = 0; p < n; p++) a[p] = data[p * 4 + 3];
    const pass = (src, grow) => {
      const out = new Uint8Array(n);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let v = src[y * w + x];
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const q = src[yy * w + xx];
          if (grow ? q > v : q < v) v = q;
        }
        out[y * w + x] = v;
      }
      return out;
    };
    for (let i = 0; i < Math.round(shrink); i++) a = pass(a, false);
    const r = Math.round(smooth);
    if (r > 0) {
      const tmp = new Float32Array(n), out = new Uint8Array(n), win = 2 * r + 1;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let t = 0;
        for (let k = -r; k <= r; k++) t += a[y * w + clamp(x + k, 0, w - 1)];
        tmp[y * w + x] = t / win;
      }
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let t = 0;
        for (let k = -r; k <= r; k++) t += tmp[clamp(y + k, 0, h - 1) * w + x];
        out[y * w + x] = Math.round(t / win);
      }
      a = out;
    }
    for (let p = 0; p < n; p++) data[p * 4 + 3] = Math.min(data[p * 4 + 3], a[p]);
  }

  /// Clears the background of RGBA pixels in place. `tol` 0-1 = how different from the background colour still counts as
  /// background; `soft` 0-1 = width of the half-clear fringe at the edge; `global` also clears matching colour inside the
  /// subject (holes), not only what touches the border; `shrink` / `smooth` (pixels) tidy the edge afterwards.
  /// Returns { color, cleared }.
  function removeBackground(data, w, h, opt = {}) {
    const color = opt.color || borderColor(data, w, h);
    const palette = opt.color ? [opt.color] : borderPalette(data, w, h, color);
    const tol = Math.min(1, Math.max(0, opt.tol ?? 0.3)), soft = Math.min(1, Math.max(0, opt.soft ?? 0.3));
    const limit = tol * 0.6, band = Math.max(0.0001, soft * 0.25);
    // A lit wall shades from one side to the other: a pixel that is a small step from a cleared neighbour is background too,
    // as long as it is not far from the wall colours. A real edge (hair, a shoulder) is a big step, so it stops there.
    const stepLimit = 0.012 + tol * 0.05, reach = limit * 2.2;
    const dist = (i) => { let m = 9; for (const c of palette) m = Math.min(m, Math.hypot(data[i] - c[0], data[i + 1] - c[1], data[i + 2] - c[2]) / 441.673); return m; };
    const step = (i, j) => Math.hypot(data[i] - data[j], data[i + 1] - data[j + 1], data[i + 2] - data[j + 2]) / 441.673;
    const seen = new Uint8Array(w * h);
    const queue = new Int32Array(w * h);
    let head = 0, tail = 0, cleared = 0;
    const visit = (p, from) => {
      if (seen[p]) return;
      const i = p * 4, d = dist(i);
      const slope = from >= 0 && d <= reach && step(i, from * 4) <= stepLimit;
      if (d > limit + band && !slope) return;
      seen[p] = 1;
      if (d <= limit || slope) { data[i + 3] = 0; queue[tail++] = p; }
      else data[i + 3] = Math.min(data[i + 3], Math.round(((d - limit) / band) * 255));   // fringe: stays a seam, not spread
      cleared++;
    };
    if (opt.global) for (let p = 0; p < w * h; p++) visit(p, -1);
    else {
      for (let x = 0; x < w; x++) { visit(x, -1); visit((h - 1) * w + x, -1); }
      for (let y = 0; y < h; y++) { visit(y * w, -1); visit(y * w + w - 1, -1); }
      while (head < tail) {
        const p = queue[head++], x = p % w, y = (p / w) | 0;
        if (x > 0) visit(p - 1, p);
        if (x < w - 1) visit(p + 1, p);
        if (y > 0) visit(p - w, p);
        if (y < h - 1) visit(p + w, p);
      }
    }
    if (opt.shrink || opt.smooth) refineAlpha(data, w, h, opt.shrink || 0, opt.smooth || 0);
    return { color, cleared };
  }
  /// Writes the subject share of the cut-out net (`matte`, 0 = background .. 255 = subject, one byte per pixel) into the alpha of
  /// RGBA `data`. `edge` 0-1 is how hard the edge is (0 keeps the net's soft edge, 1 is nearly a straight cut); `shrink` / `smooth`
  /// tidy it like `removeBackground`. The same maths as `bgml::apply` in the saved video. Returns how many pixels are fully clear.
  function applyMatte(data, matte, w, h, opt = {}) {
    const e = Math.min(1, Math.max(0, opt.edge ?? 0.5)), half = 0.05 + 0.4 * (1 - e), lo = 0.5 - half, hi = 0.5 + half;
    let clear = 0;
    for (let p = 0; p < w * h; p++) {
      const t = Math.min(1, Math.max(0, (matte[p] / 255 - lo) / (hi - lo)));
      const a = Math.round(t * t * (3 - 2 * t) * 255);
      data[p * 4 + 3] = Math.min(data[p * 4 + 3], a);
      if (data[p * 4 + 3] === 0) clear++;
    }
    if (opt.shrink || opt.smooth) refineAlpha(data, w, h, opt.shrink || 0, opt.smooth || 0);
    return clear;
  }
  /// ---- hand touch-ups of a cut-out: a brush brings parts back ("restore") or wipes them out ("erase") ----
  /// A touch-up mask is { w, h, data } with data = [restore, erase] bytes per pixel (0-255), at the preview's size.
  const newFix = (w, h) => ({ w, h, data: new Uint8Array(w * h * 2) });
  const fixEmpty = (fix) => !fix || !fix.data.some((v) => v > 0);
  /// Paints one round dab centred at (cx, cy) in mask pixels: `mode` "restore" or "erase", `soft` 0-1 fades the rim.
  /// A pixel keeps the stronger dab, and one mode cancels the other there.
  function stampFix(fix, cx, cy, radius, mode, soft = 0.4) {
    const [mine, other] = mode === "erase" ? [1, 0] : [0, 1];
    const x0 = Math.max(0, Math.floor(cx - radius)), x1 = Math.min(fix.w - 1, Math.ceil(cx + radius));
    const y0 = Math.max(0, Math.floor(cy - radius)), y1 = Math.min(fix.h - 1, Math.ceil(cy + radius));
    const core = radius * (1 - Math.min(1, Math.max(0, soft)));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (d > radius) continue;
        const k = d <= core ? 255 : Math.round(255 * (1 - (d - core) / (radius - core || 1)));
        const i = (y * fix.w + x) * 2;
        if (k > fix.data[i + mine]) fix.data[i + mine] = k;
        fix.data[i + other] = Math.max(0, fix.data[i + other] - k);
      }
    }
  }
  /// Strokes a line of dabs from (x0, y0) to (x1, y1).
  function strokeFix(fix, x0, y0, x1, y1, radius, mode, soft) {
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / Math.max(1, radius / 3)));
    for (let k = 0; k <= n; k++) stampFix(fix, x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n, radius, mode, soft);
  }
  /// Puts the touch-ups on a cleared picture `data` (RGBA, w x h): restore brings the pixel of `orig` back, erase makes it see-through.
  /// The mask may be a different size from the picture (it is stretched over it). The same maths as `bgkey::apply_fix` in the saved video.
  function applyFix(data, orig, fix, w, h) {
    if (fixEmpty(fix)) return;
    const get = (x, y, c) => fix.data[(y * fix.w + x) * 2 + c];
    for (let y = 0; y < h; y++) {
      const fy = Math.min(fix.h - 1, Math.max(0, ((y + 0.5) / h) * fix.h - 0.5)), y0 = Math.floor(fy), y1 = Math.min(fix.h - 1, y0 + 1), ty = fy - y0;
      for (let x = 0; x < w; x++) {
        const fx = Math.min(fix.w - 1, Math.max(0, ((x + 0.5) / w) * fix.w - 0.5)), x0 = Math.floor(fx), x1 = Math.min(fix.w - 1, x0 + 1), tx = fx - x0;
        const mix = (c) => {
          const top = get(x0, y0, c) + (get(x1, y0, c) - get(x0, y0, c)) * tx, bot = get(x0, y1, c) + (get(x1, y1, c) - get(x0, y1, c)) * tx;
          return (top + (bot - top) * ty) / 255;
        };
        const r = mix(0), e = mix(1);
        if (r <= 0 && e <= 0) continue;
        const i = (y * w + x) * 4;
        let a = data[i + 3];
        if (r > 0) {
          for (let c = 0; c < 3; c++) data[i + c] = Math.round(data[i + c] + (orig[i + c] - data[i + c]) * r);
          a += (orig[i + 3] - a) * r;
        }
        data[i + 3] = Math.round(Math.min(255, Math.max(0, a * (1 - e))));
      }
    }
  }
  /// The mask as base64 (for the saved video).
  function fixToBase64(fix) {
    let bin = "";
    for (let i = 0; i < fix.data.length; i += 0x8000) bin += String.fromCharCode.apply(null, fix.data.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  /// Up to three colours the border has (dark / middle / light thirds of it, a median each): a wall lit unevenly has more than one.
  function borderPalette(data, w, h, main) {
    const px = [];
    const take = (x, y) => { const i = (y * w + x) * 4; if (data[i + 3] > 8) px.push([data[i], data[i + 1], data[i + 2]]); };
    for (let x = 0; x < w; x++) { take(x, 0); take(x, h - 1); }
    for (let y = 1; y < h - 1; y++) { take(0, y); take(w - 1, y); }
    if (px.length < 30) return [main];
    const lum = (p) => p[0] * 0.3 + p[1] * 0.59 + p[2] * 0.11;
    px.sort((a, b) => lum(a) - lum(b));
    const third = Math.floor(px.length / 3), out = [main];
    for (let k = 0; k < 3; k++) {
      const g = px.slice(k * third, k === 2 ? px.length : (k + 1) * third);
      out.push([0, 1, 2].map((c) => { const v = g.map((p) => p[c]).sort((a, b) => a - b); return v[v.length >> 1]; }));
    }
    // A colour far from the main one is the subject touching the edge (a shirt at the bottom), not the wall: leave it out.
    return out.filter((c) => Math.hypot(c[0] - main[0], c[1] - main[1], c[2] - main[2]) / 441.673 < 0.16);
  }
  /// Finds the background colour and a good "how much counts as background" by itself: the biggest amount that still
  /// leaves the subject alone (no sudden jump in what gets cleared, and, when `global`, no holes punched into the subject).
  /// Returns { color, tol, soft }.
  function autoKey(data, w, h, opt = {}) {
    const color = borderColor(data, w, h), total = w * h;
    const share = (tol, global) => removeBackground(new Uint8ClampedArray(data), w, h, { color, tol, soft: 0, global }).cleared / total;
    let best = 0.1, prev = share(0.1, false);
    for (let t = 0.15; t <= 0.6001; t += 0.05) {
      const s = share(t, false);
      const leak = s - prev > 0.08 || s > 0.97;
      const holes = opt.global ? share(t, true) - s > 0.004 : false;
      if (leak || holes) break;
      best = t; prev = s;
    }
    return { color, tol: Math.round(best * 100) / 100, soft: 0.3 };
  }

  const removeFix = (tr, i) => { if (tr.fix && tr.fix[i]) tr.fix.splice(i, 1); };
  /// Throw away the tracker's path from media time s on (keyframes after it stay), e.g. before tracking again from there.
  const cutPath = (tr, s) => { tr.pts = (tr.pts || []).filter((p) => p.s < s - 1e-6); tr.lost = null; };
  /// Join newly tracked samples (from s0 on, or up to s0 going backwards) into the path.
  function mergePath(tr, fresh, from, to) {
    const keep = (tr.pts || []).filter((p) => p.s < from - 1e-6 || p.s > to + 1e-6);
    tr.pts = sortPts([...keep, ...fresh]);
  }
  const cloneTracks = (t) => (t ? t.map((x) => ({ ...x, box: { ...x.box }, pts: (x.pts || []).map((p) => ({ ...p })), fix: (x.fix || []).map((k) => ({ ...k })) })) : undefined);
  /// The picture position (fractions of the frame) a point of the source lands on, given the clip's zoom and its aim at media time s.
  function screenOf(c, p, s) {
    const z = zoomAt(c, s), a = aimAt(c, s);
    return { x: a.x + z * (p.x - a.x), y: a.y + z * (p.y - a.y) };
  }
  /// How far a thing glued to the track has moved on screen since the track's `ref` frame, at media time s (fractions of the picture).
  function followOffset(c, tr, s) {
    const now = screenOf(c, trackPos(tr, s), s), then = screenOf(c, trackHome(tr), tr.ref);
    return { dx: now.x - then.x, dy: now.y - then.y };
  }
  /// followOffset for the track with this id, zero when the track is missing or switched off (its off switch).
  function followFor(c, id, s) {
    const tr = id != null && c && c.tracks ? c.tracks.find((x) => x.id === id && x.on !== false) : null;
    return tr ? followOffset(c, tr, s) : { dx: 0, dy: 0 };
  }

  // Picture look: c.look = { bri, con, sat, hue, vig } (1 = unchanged, hue in degrees, vig = dark corners 0-1, drawn as an overlay in the preview). Same maths as CSS filters and the saved video.
  const LOOK_NEUTRAL = { bri: 1, con: 1, sat: 1, hue: 0, vig: 0 };
  /// When each word of a caption is said, spread over `len` seconds by its letter count (no per-word times exist, so this is an estimate).
  /// Returns one [from, to] per word, back to back.
  const wordSpans = (text, len) => {
    const words = String(text || "").match(/\S+/g) || [];
    const total = words.reduce((a, w) => a + w.length + 1, 0);
    let at = 0;
    return words.map((w) => { const from = at; at += ((w.length + 1) / total) * len; return [from, at]; });
  };
  /// Index of the word being said `lt` seconds in (-1 when there are no words or `lt` is outside 0..len).
  const wordAt = (text, lt, len) => {
    if (!(lt >= 0 && lt < len)) return -1;
    const sp = wordSpans(text, len);
    const i = sp.findIndex(([, b]) => lt < b - 1e-9);
    return i < 0 ? sp.length - 1 : i;
  };
  // Mirror / rotate / sound fades per clip: c.flipH, c.flipV (booleans), c.rot (0, 90, 180, 270 clockwise), c.fadeIn, c.fadeOut (seconds of timeline).
  const ROTS = [0, 90, 180, 270];
  const hasOrient = (c) => !!(c.flipH || c.flipV || (c.rot || 0) % 360);
  const hasFade = (c) => (c.fadeIn || 0) > 0 || (c.fadeOut || 0) > 0;
  /// Sound level (0-1) the fades give timeline time t: a straight ramp up over fadeIn at the clip's start and down over fadeOut at its end.
  const fadeMul = (c, t) => {
    if (!hasFade(c)) return 1;
    const fi = c.fadeIn || 0, fo = c.fadeOut || 0, len = clipEnd(c) - c.start;
    const a = fi > 0 ? Math.min(1, Math.max(0, (t - c.start) / fi)) : 1;
    const b = fo > 0 ? Math.min(1, Math.max(0, (len - (t - c.start)) / fo)) : 1;
    return a * b;
  };
  /// Longest fade: not past the clip's length, shared if both ends are set.
  const maxFade = (c, other) => Math.max(0, Math.round((clipEnd(c) - c.start - (other || 0)) * 10) / 10);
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
  /// When clips overlap (magnet off), the one with id `prefer` wins if it covers t, so a clip you picked is the one the buttons act on.
  function clipAt(clips, t, prefer) {
    const hit = (c) => t >= c.start && t < clipEnd(c);
    return (prefer != null && clips.find((c) => c.id === prefer && hit(c))) || clips.find(hit) || null;
  }

  // ---------- auto-reframe: follow the action with the crop frame ----------
  /// Where the action is between two grey frames (w x h, 0-255): the centre (0-1) of the pixels that changed, or null when almost nothing moved.
  function motionCentroid(a, b, w, h, thr = 24, minFrac = 0.002) {
    let sum = 0, sx = 0, sy = 0, n = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const d = Math.abs(a[y * w + x] - b[y * w + x]);
      if (d < thr) continue;
      sum += d; sx += d * (x + 0.5); sy += d * (y + 0.5); n++;
    }
    if (!sum || n < minFrac * w * h) return null;
    return { x: sx / sum / w, y: sy / sum / h };
  }

  /// Crop frame positions (top-left, as fractions) that follow the action, like a camera operator: the frame holds still while the
  /// action stays near its middle and only glides when it drifts toward an edge. `samples` are {t, x, y} (x null = nobody moved);
  /// `cw`/`ch` the frame size as fractions of the picture. Returns [[t, x, y]], cut down to the points that matter.
  function reframePath(samples, cw, ch, { follow = 0.4, ease = 0.3 } = {}) {
    const lim = (v, size) => Math.min(Math.max(v, size / 2), Math.max(size / 2, 1 - size / 2));
    let cx = 0.5, cy = 0.5, started = false;
    const pts = [];
    for (const s of samples) {
      if (s.x != null && Number.isFinite(s.x) && Number.isFinite(s.y)) {
        if (!started) { cx = lim(s.x, cw); cy = lim(s.y, ch); started = true; }
        else {
          const hx = cw * follow / 2, hy = ch * follow / 2;
          const gx = Math.abs(s.x - cx) > hx ? s.x - Math.sign(s.x - cx) * hx : cx;
          const gy = Math.abs(s.y - cy) > hy ? s.y - Math.sign(s.y - cy) * hy : cy;
          cx = lim(cx + (gx - cx) * ease, cw); cy = lim(cy + (gy - cy) * ease, ch);
        }
      }
      pts.push([s.t, cx - cw / 2, cy - ch / 2]);
    }
    return simplifyPath(pts, 0.004, 100);
  }

  /// Drop points that lie on the straight line between their neighbours (within `tol`), keeping at most `max` points.
  function simplifyPath(pts, tol, max) {
    let t = tol, out = pts;
    for (let i = 0; i < 12; i++) {
      out = [];
      for (const p of pts) {
        while (out.length >= 2) {
          const a = out[out.length - 2], m = out[out.length - 1], k = (m[0] - a[0]) / (p[0] - a[0] || 1);
          if (Math.abs(a[1] + (p[1] - a[1]) * k - m[1]) < t && Math.abs(a[2] + (p[2] - a[2]) * k - m[2]) < t) out.pop(); else break;
        }
        out.push(p);
      }
      if (out.length <= max) break;
      t *= 2;
    }
    return out;
  }

  /// The frame position [x, y] on a reframe path at time t (before the first point and after the last it holds still).
  function pathAt(path, t) {
    if (!path?.length) return null;
    if (t <= path[0][0]) return [path[0][1], path[0][2]];
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      if (t < b[0]) { const k = (t - a[0]) / (b[0] - a[0] || 1); return [a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k]; }
    }
    const l = path[path.length - 1];
    return [l[1], l[2]];
  }

  /// Timeline time -> time inside the clip's media, and back.
  /// A reversed clip plays its source range backwards: the mapping is the forward one mirrored inside [in, out].
  const mirror = (c, s) => c.in + c.out - s;
  /// With a speed line, the export plays the steady pieces last first (each keeps its own speed), so the preview walks them the same way.
  const revWalk = (c) => c.rev && !c.freeze && hasAuto(c, "speed");
  function revSource(c, t) {
    let left = t - c.start;
    if (left <= 0) return c.out;
    const ps = autoPieces(c).reverse();
    for (const p of ps) {
      const d = (p.end - p.start) / p.speed;
      if (left <= d) return p.end - (p.end - p.start) * (left / d);
      left -= d;
    }
    return c.in - left * (ps.length ? ps[ps.length - 1].speed : 1);
  }
  function revTimeline(c, s) {
    let t = c.start;
    const ps = autoPieces(c).reverse();
    for (const p of ps) {
      if (s >= p.start - 1e-9) return t + (p.end - s) / p.speed;
      t += (p.end - p.start) / p.speed;
    }
    return t + (c.in - s) / (ps.length ? ps[ps.length - 1].speed : 1);
  }
  function toSource(c, t) {
    if (revWalk(c)) return revSource(c, t);
    const s = fwdSource(c, t);
    return c.rev && !c.freeze ? mirror(c, s) : s;
  }
  function toTimeline(c, s) {
    if (revWalk(c)) return revTimeline(c, s);
    return fwdTimeline(c, c.rev && !c.freeze ? mirror(c, s) : s);
  }
  function fwdSource(c, t) {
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
  function fwdTimeline(c, s) {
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
  /// `hold` is the pin the last call snapped to: it stays snapped until the edge is 1.5x `tol` away (hysteresis), so a snap never flickers.
  function magnet(pins, edges, d, tol, step, gridTol = tol, hold = null) {
    let best = null;
    const tryAt = (t, p, within = tol) => { const gap = Math.abs(p - t); if (gap < within && (!best || gap < best.gap)) best = { gap, shift: p - t, at: p }; };
    if (hold != null) for (const e of edges) tryAt(e + d, hold, tol * 1.5);
    if (!best) for (const e of edges) for (const p of pins) tryAt(e + d, p);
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
  /// Per-source audio settings are the clip's own: a split half gets a copy, not a shared reference.
  function cloneSrc(c) { return c.src ? { src: { sep: [...c.src.sep], mute: [...c.src.mute], mixSources: c.src.mixSources, clean: [...(c.src.clean || [])] } } : {}; }

  /// Next free "Name (n)" for a cut of `name`: cutting "Run (2)" gives "Run (3)", not another "Run (2)".
  function cutName(clips, name) {
    const base = name.replace(/ \(\d+\)$/, "");
    let n = 1;
    for (const x of clips) {
      if (!x.name || !x.name.startsWith(base)) continue;
      const m = x.name.slice(base.length).match(/^ \((\d+)\)$/);
      if (m) n = Math.max(n, +m[1]);
    }
    return `${base} (${n + 1})`;
  }

  /// Can t be cut inside c, leaving MIN_SPLIT on both sides?
  const cutsAt = (c, t) => t - c.start > MIN_SPLIT && clipLen(c) - (t - c.start) > MIN_SPLIT;

  function split(clips, t, newId) {
    // Clips may overlap (snap off): cut the one that has room, not just the first under the playhead.
    const c = clips.find((x) => t >= x.start && t < clipEnd(x) && cutsAt(x, t)) || null;
    if (!c) return null;
    const d = t - c.start;
    const s = toSource(c, t);
    if (c.rev && !c.freeze) {   // backwards: the left half plays the later source, the right half the earlier
      const right = { ...c, id: newId, out: s, start: t, vols: [...(c.vols || [])], mute: Array.isArray(c.mute) ? [...c.mute] : c.mute, tr: null, auto: cloneAuto(c.auto), regions: cloneRegions(c.regions), tracks: cloneTracks(c.tracks), ...cloneSrc(c) };
      if (c.name) right.name = cutName(clips, c.name);
      if (c.an) { right.an = { ...c.an, in: "none" }; c.an = { ...c.an, out: "none" }; }
      trimAuto(right, right.in, s);
      trimAuto(c, s, c.out);
      c.in = s;
      if (c.kf?.length) { const k = kfSplit(c.kf, d); c.kf = k.left; right.kf = k.right; }
      delete right.fadeIn; delete c.fadeOut; clampFades(c); clampFades(right);   // a fade belongs to the outer ends of the clip, not the cut
      clips.push(right);
      return [c, right];
    }
    const right = { ...c, id: newId, in: s, start: t, vols: [...(c.vols || [])], mute: Array.isArray(c.mute) ? [...c.mute] : c.mute, tr: null, auto: cloneAuto(c.auto), regions: cloneRegions(c.regions), tracks: cloneTracks(c.tracks), ...cloneSrc(c) };
    if (c.name) right.name = cutName(clips, c.name);
    // The start animation stays on the left half, the end animation moves to the right half.
    if (c.an) { right.an = { ...c.an, in: "none" }; c.an = { ...c.an, out: "none" }; }
    trimAuto(right, s, right.out);
    trimAuto(c, c.in, s);
    c.out = s;
    if (c.kf?.length) { const k = kfSplit(c.kf, d); c.kf = k.left; right.kf = k.right; }
    delete right.fadeIn; delete c.fadeOut; clampFades(c); clampFades(right);   // a fade belongs to the outer ends of the clip, not the cut
    clips.push(right);
    return [c, right];
  }

  /// Copy of the timeline holding only [a, b], moved so it starts at 0 (for "export the in/out range only"). The originals are untouched.
  /// A cut clip looks exactly as it did in place: it keeps its whole speed, zoom and aim lines (a move the edge falls in goes on from there), and
  /// `whole` / `wholeAt` (the uncut clip, seconds into it) say where its animations, transitions and fades are.
  function rangeClips(clips, a, b) {
    const copy = clips.map((c) => ({ ...c, vols: [...(c.vols || [])], auto: cloneAuto(c.auto), regions: cloneRegions(c.regions), tracks: cloneTracks(c.tracks), whole: c }));
    let id = copy.reduce((m, c) => Math.max(m, c.id), 0) + 1;
    for (const t of [b, a]) if (split(copy, t, id)) id++;
    return copy.filter((c) => { const mid = c.start + clipLen(c) / 2; return mid > a && mid < b; })
      .map((c) => ({ ...c, auto: cloneAuto(c.whole.auto), regions: cloneRegions(c.whole.regions), wholeAt: Math.max(0, c.start - c.whole.start), start: Math.max(0, c.start - a) })).sort((x, y) => x.start - y.start);
  }

  /// Takes [a, b] out of the timeline and closes the gap; returns the next free clip id. A cut that would leave a sliver under MIN_SPLIT takes the sliver too.
  function cutRange(clips, a, b, firstId) {
    let id = firstId;
    if (split(clips, b, id)) id++;
    if (split(clips, a, id)) id++;
    for (let i = clips.length - 1; i >= 0; i--) {
      const c = clips[i];
      if (c.start >= a - MIN_SPLIT && clipEnd(c) <= b + MIN_SPLIT && clipLen(c) <= b - a + 2 * MIN_SPLIT) clips.splice(i, 1);
    }
    for (const c of clips) if (c.start >= b - 1e-6) c.start = Math.max(0, c.start - (b - a));   // only what follows the cut moves; gaps left on purpose stay
    return id;
  }

  /// Quiet stretches of one audio channel: [{from, to}] seconds, each at least `minLen` long and below `floor` (0-1 peak),
  /// trimmed by `pad` on both ends so speech is never clipped.
  function silences(data, rate, { floor = 0.01, minLen = 0.6, pad = 0.12, win = 0.02 } = {}) {
    const step = Math.max(1, Math.round(rate * win)), out = [];
    let from = -1;
    const close = (end) => {
      if (from >= 0 && end - from >= minLen) {
        const a = from + pad, b = end - pad;
        if (b - a > 0.05) out.push({ from: a, to: b });
      }
      from = -1;
    };
    for (let i = 0; i < data.length; i += step) {
      let peak = 0;
      for (let j = i, e = Math.min(data.length, i + step); j < e; j++) { const v = Math.abs(data[j]); if (v > peak) peak = v; }
      const t = i / rate;
      if (peak < floor) { if (from < 0) from = t; } else close(t);
    }
    close(data.length / rate);
    return out;
  }

  /// The loudest moments of a channel (seconds, ascending): one per `gap` seconds at most, at least `ratio` of the overall peak.
  function loudTimes(data, rate, { gap = 2, ratio = 0.6, win = 0.1 } = {}) {
    const step = Math.max(1, Math.round(rate * win)), wins = [];
    let top = 0;
    for (let i = 0; i < data.length; i += step) {
      let peak = 0;
      for (let j = i, e = Math.min(data.length, i + step); j < e; j++) { const v = Math.abs(data[j]); if (v > peak) peak = v; }
      wins.push([i / rate, peak]);
      if (peak > top) top = peak;
    }
    if (top < 1e-4) return [];
    const picks = [];
    for (const [t, p] of [...wins].sort((x, y) => y[1] - x[1])) {
      if (p < top * ratio) break;
      if (picks.every((q) => Math.abs(q - t) >= gap)) picks.push(t);
    }
    return picks.sort((x, y) => x - y);
  }

  /// The marker after (dir 1) or before (dir -1) time t, or null.
  /// Words that may be bleeped. A short entry must match a whole word; a longer one also matches words that start with it (fuck -> fucking).
  const FOUL_DEFAULT = ["fuck", "shit", "bitch", "asshole", "bastard", "dick", "cunt", "damn", "piss", "slut", "whore", "nigger", "faggot", "retard"];
  const plain = (w) => String(w || "").toLowerCase().replace(/[^a-z']/g, "");
  const isFoul = (word, list) => { const w = plain(word); return !!w && list.some((e) => { const f = plain(e); return f && (w === f || (f.length >= 4 && w.startsWith(f))); }); };
  /// Stretches (timeline seconds) of caption words on `list`, each widened by `pad` and merged when they touch. Each has the words it covers and its caption id.
  function foulHits(items, list, pad = 0.12) {
    const hits = [];
    for (const it of items) {
      if (!it.cap || it.kind !== "text" || !(it.end > it.start)) continue;
      const words = String(it.text || "").match(/\S+/g) || [];
      const sp = wordSpans(it.text, it.end - it.start);
      words.forEach((w, i) => { if (isFoul(w, list)) hits.push({ id: it.id, word: plain(w), start: Math.max(0, it.start + sp[i][0] - pad), end: it.start + sp[i][1] + pad }); });
    }
    hits.sort((x, y) => x.start - y.start);
    const out = [];
    for (const h of hits) {
      const last = out[out.length - 1];
      if (last && h.start <= last.end) { last.end = Math.max(last.end, h.end); last.word += ` ${h.word}`; } else out.push({ ...h });
    }
    return out;
  }
  /// Fonts to list: favourites first, then the rest, each group in the original order (so the list never shuffles itself). `query` keeps names or labels that contain it.
  /// The font list in sections: [{ title, rows }], empty sections left out. Starred fonts sit first and only there; the recent ones are
  /// shown a second time in front (not while searching), so nothing else moves when a font is picked.
  /// `sets` = [[title, fonts]] with fonts = [family, label].
  function fontGroups(sets, favs, recent, query = "") {
    const all = sets.flatMap(([, f]) => f), fav = new Set(favs), byName = new Map(all.map((f) => [f[0], f]));
    const groups = [
      { title: "Recent", rows: String(query).trim() ? [] : recent.map((f) => byName.get(f)).filter(Boolean) },
      { title: "Favourites", rows: fontList(all.filter((f) => fav.has(f[0])), [], query) },
      ...sets.map(([title, f]) => ({ title, rows: fontList(f.filter((x) => !fav.has(x[0])), [], query) })),
    ];
    return groups.filter((g) => g.rows.length);
  }
  const RECENT_FONTS = 5;
  const recentWith = (recent, f) => [f, ...recent.filter((x) => x !== f)].slice(0, RECENT_FONTS);

  // A text's look, as saved in "My styles": every field with what it means when a text does not have it, so putting a style on replaces the whole look.
  const TEXT_STYLE = { font: "Impact", size: 0.075, color: "#FFFFFF", bold: true, italic: false, shadow: false, upper: false, align: "center",
    outline: false, outlineColor: "#000000", outlineW: 0.14, bg: null, spacing: 0, lineGap: 1, opacity: 1 };
  const MAX_STYLES = 40, STYLE_NAME = 24;
  const textStyleOf = (it) => Object.fromEntries(Object.entries(TEXT_STYLE).map(([k, d]) => [k, it[k] ?? d]));
  // Fonts and colours go into a button's CSS, so only a plain font name and a plain colour are taken back.
  const STYLE_FONT = /^[\p{L}\p{M}\p{N} ._&-]{1,80}$/u, STYLE_COLOR = /^(#[0-9a-f]{3,8}|rgba?\([\d.,%\s]+\))$/i;
  const STYLE_OK = { font: (v) => STYLE_FONT.test(v), color: (v) => STYLE_COLOR.test(v), outlineColor: (v) => STYLE_COLOR.test(v), bg: (v) => v === null || (typeof v === "string" && STYLE_COLOR.test(v)) };
  /// Saved styles as read back from disk: anything that is not a style (or a field of the wrong type) is dropped.
  function readStyles(list) {
    if (!Array.isArray(list)) return [];
    const fits = (k, v, d) => (k === "bg" || typeof v === typeof d) && (!STYLE_OK[k] || STYLE_OK[k](v));
    return list.filter((s) => s && typeof s.name === "string" && s.name.trim() && s.st && typeof s.st === "object").slice(0, MAX_STYLES)
      .map((s) => ({ name: s.name.trim().slice(0, STYLE_NAME), st: Object.fromEntries(Object.entries(TEXT_STYLE).map(([k, d]) => [k, fits(k, s.st[k], d) ? s.st[k] : d])) }));
  }
  /// Adds a style, or replaces the one with the same name. Returns the new list, or null when it is full.
  function putStyle(list, name, st) {
    const n = String(name).trim().slice(0, STYLE_NAME) || `Style ${list.length + 1}`, i = list.findIndex((s) => s.name.toLowerCase() === n.toLowerCase());
    if (i >= 0) return list.map((s, j) => (j === i ? { name: n, st } : s));
    return list.length >= MAX_STYLES ? null : [...list, { name: n, st }];
  }

  function fontList(fonts, favs, query = "") {
    const q = String(query).trim().toLowerCase();
    const hit = ([f, label]) => !q || f.toLowerCase().includes(q) || String(label).toLowerCase().includes(q);
    const fav = new Set(favs);
    return [...fonts.filter((x) => fav.has(x[0]) && hit(x)), ...fonts.filter((x) => !fav.has(x[0]) && hit(x))];
  }
  // Keyframes of one item: kf = [{ t, op, sc, rt, z, rx, ry, e }] sorted by t (seconds into the item). op = opacity 0..1, sc = scale,
  // rt = turn (radians), z = depth (-1..1, + is away), rx / ry = tilt (radians) about the horizontal / vertical axis, e = how the move INTO this key eases.
  const KF_EASE = { linear: (x) => x, smooth: (x) => 1 - Math.pow(1 - x, 3), in: (x) => x * x * x, inout: (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2) };
  const KF_REST = { op: 1, sc: 1, rt: 0, z: 0, rx: 0, ry: 0 };
  const KF_FIELDS = ["op", "sc", "rt", "z", "rx", "ry"];
  const kfSorted = (kf) => (Array.isArray(kf) ? kf.filter((k) => k && Number.isFinite(k.t)).sort((a, b) => a.t - b.t) : []);
  /// The values at time `t`: held before the first key and after the last, eased between two. No keys = the item's own look.
  function kfAt(kf, t) {
    const k = kfSorted(kf);
    if (!k.length) return { ...KF_REST };
    const val = (key) => { const o = {}; for (const f of KF_FIELDS) o[f] = Number.isFinite(key[f]) ? key[f] : KF_REST[f]; return o; };
    if (t <= k[0].t) return val(k[0]);
    const last = k[k.length - 1];
    if (t >= last.t) return val(last);
    let i = 1;
    while (k[i].t < t) i++;
    const a = val(k[i - 1]), b = val(k[i]), u = (KF_EASE[k[i].e] || KF_EASE.smooth)((t - k[i - 1].t) / Math.max(1e-6, k[i].t - k[i - 1].t));
    const o = {};
    for (const f of KF_FIELDS) o[f] = f === "sc" ? Math.exp(Math.log(Math.max(1e-3, a[f])) + (Math.log(Math.max(1e-3, b[f])) - Math.log(Math.max(1e-3, a[f]))) * u) : a[f] + (b[f] - a[f]) * u;
    return o;
  }
  /// Sets (or replaces, when one is within `gap` seconds) the key at `t` to `vals`; returns a new list.
  function kfSet(kf, t, vals, gap = 0.05) {
    const k = kfSorted(kf).map((x) => ({ ...x }));
    const near = k.find((x) => Math.abs(x.t - t) < gap);
    if (near) Object.assign(near, vals); else k.push({ t: Math.max(0, t), e: "smooth", ...kfAt(k, t), ...vals });
    return kfSorted(k);
  }
  /// Cuts a key list at `d` seconds: the left part ends on the value at the cut, the right part starts on it (times restart at 0). No keys stay no keys.
  function kfSplit(kf, d) {
    const k = kfSorted(kf);
    if (!k.length) return { left: [], right: [] };
    const mid = kfAt(k, d), after = k.filter((x) => x.t > d + 1e-6);
    return {
      left: [...k.filter((x) => x.t < d - 1e-6), { t: d, e: (after[0] && after[0].e) || "smooth", ...mid }],
      right: [{ t: 0, e: "smooth", ...mid }, ...after.map((x) => ({ ...x, t: +(x.t - d).toFixed(4) }))],
    };
  }
  // ---- the 3D camera: one project-wide camera that moves the whole finished picture ----
  // cam = { on, kf: [{ t, x, y, zoom, roll, pitch, yaw, fov, e }] }, t = timeline seconds. x / y = slide as a fraction of the picture,
  // zoom = 1 none, roll / pitch / yaw = degrees (tilt about the picture's front-back / sideways / up-down axis), fov = camera distance in picture widths (smaller = stronger perspective).
  const CAM_REST = { x: 0, y: 0, zoom: 1, roll: 0, pitch: 0, yaw: 0, fov: 1.5 };
  const CAM_FIELDS = ["x", "y", "zoom", "roll", "pitch", "yaw", "fov"];
  const CAM_LIMIT = { x: [-2, 2], y: [-2, 2], zoom: [0.2, 8], roll: [-180, 180], pitch: [-75, 75], yaw: [-75, 75], fov: [0.4, 6] };
  const camClamp = (f, v) => Math.min(CAM_LIMIT[f][1], Math.max(CAM_LIMIT[f][0], Number.isFinite(v) ? v : CAM_REST[f]));
  const camNew = () => ({ on: false, kf: [] });
  const camClone = (c) => ({ on: !!(c && c.on), kf: kfSorted(c && c.kf).map((k) => ({ ...k })) });
  /// The camera at time `t`: held before / after the keys, eased between two. No keys = the rest view.
  function camAt(kf, t) {
    const k = kfSorted(kf);
    const val = (key) => { const o = {}; for (const f of CAM_FIELDS) o[f] = camClamp(f, key[f] === undefined ? CAM_REST[f] : key[f]); return o; };
    if (!k.length) return { ...CAM_REST };
    if (t <= k[0].t) return val(k[0]);
    const last = k[k.length - 1];
    if (t >= last.t) return val(last);
    let i = 1;
    while (k[i].t < t) i++;
    const a = val(k[i - 1]), b = val(k[i]), u = (KF_EASE[k[i].e] || KF_EASE.smooth)((t - k[i - 1].t) / Math.max(1e-6, k[i].t - k[i - 1].t));
    const o = {};
    for (const f of CAM_FIELDS) o[f] = f === "zoom" ? Math.exp(Math.log(a.zoom) + (Math.log(b.zoom) - Math.log(a.zoom)) * u) : a[f] + (b[f] - a[f]) * u;
    return o;
  }
  /// Sets (or replaces, within `gap` seconds) the key at `t`; a new key starts from what the camera shows there.
  function camSet(kf, t, vals, gap = 0.05) {
    const k = kfSorted(kf).map((x) => ({ ...x }));
    const near = k.find((x) => Math.abs(x.t - t) < gap);
    const clean = {};
    for (const f of CAM_FIELDS) if (vals[f] !== undefined) clean[f] = camClamp(f, vals[f]);
    if (near) Object.assign(near, clean); else k.push({ t: Math.max(0, t), e: "smooth", ...camAt(k, t), ...clean });
    return kfSorted(k);
  }
  const camIsRest = (v) => Math.abs(v.x) < 1e-4 && Math.abs(v.y) < 1e-4 && Math.abs(v.zoom - 1) < 1e-4 && Math.abs(v.roll) < 1e-3 && Math.abs(v.pitch) < 1e-3 && Math.abs(v.yaw) < 1e-3;   // the field of view alone changes nothing
  /// Tilt that would swing a corner past the camera (the picture flips inside out and flickers) is cut back so the nearest corner stays in front of it. `aspect` = height / width.
  function camSafe(v, aspect = 9 / 16) {
    if (!v.pitch && !v.yaw) return v;
    const reach = 0.5 * Math.hypot(1, aspect) * v.zoom, cap = (Math.asin(Math.min(1, (0.8 * v.fov) / reach)) * 180) / Math.PI;
    return Math.abs(v.pitch) <= cap && Math.abs(v.yaw) <= cap ? v : { ...v, pitch: Math.max(-cap, Math.min(cap, v.pitch)), yaw: Math.max(-cap, Math.min(cap, v.yaw)) };
  }
  /// The CSS for the camera view of a W x H picture. The same maths the export uses: slide, then perspective, then tilt (pitch, yaw), roll, zoom.
  function camCss(v0, W, H) {
    if (camIsRest(v0)) return "";
    const v = camSafe(v0, H / W);
    const tilt = v.pitch || v.yaw ? `perspective(${(v.fov * W).toFixed(1)}px) rotateX(${v.pitch.toFixed(3)}deg) rotateY(${v.yaw.toFixed(3)}deg) ` : "";
    return `translate(${(v.x * W).toFixed(2)}px, ${(v.y * H).toFixed(2)}px) ${tilt}rotate(${v.roll.toFixed(3)}deg) scale(${v.zoom.toFixed(4)})`;
  }
  /// Where one corner of a W x H picture lands on screen (px from its top-left): u, v = 0..1 across / down. The reference the CSS and the export are both checked against.
  function camProject(v0, W, H, u, w) {
    const v = camSafe(v0, H / W);
    const r = (v.roll * Math.PI) / 180, p = (v.pitch * Math.PI) / 180, y = (v.yaw * Math.PI) / 180;
    let a = (u - 0.5) * W * v.zoom, b = (w - 0.5) * H * v.zoom;
    const a1 = a * Math.cos(r) - b * Math.sin(r), b1 = a * Math.sin(r) + b * Math.cos(r);
    const a2 = a1 * Math.cos(y), c2 = -a1 * Math.sin(y);
    const b3 = b1 * Math.cos(p) - c2 * Math.sin(p), c3 = b1 * Math.sin(p) + c2 * Math.cos(p);
    const d = v.fov * W, f = d / Math.max(d - c3, 0.05 * d);
    const tilted = v.pitch || v.yaw;
    return [W / 2 + v.x * W + (tilted ? a2 * f : a1), H / 2 + v.y * H + (tilted ? b3 * f : b1)];
  }
  /// Samples for the export, [t, x, y, zoom, roll, pitch, yaw, fov] with times from 0 at `from`, about 20 a second plus every key. [] when the camera is off or never leaves the rest view.
  function camSamples(cam, from, to, aspect = 9 / 16) {
    if (!cam || !cam.on || !kfSorted(cam.kf).length || to - from < 1e-3) return [];
    const keys = kfSorted(cam.kf), times = new Set([from, to]);
    const step = Math.max(0.05, (to - from) / 400);
    for (let t = from; t < to; t += step) times.add(+t.toFixed(4));
    for (const k of keys) if (k.t > from && k.t < to) times.add(+k.t.toFixed(4));
    const rows = [...times].sort((a, b) => a - b).map((t) => { const v = camSafe(camAt(keys, t), aspect); return [+(t - from).toFixed(4), ...CAM_FIELDS.map((f) => +v[f].toFixed(5))]; });
    return rows.every((r) => camIsRest(Object.fromEntries(CAM_FIELDS.map((f, i) => [f, r[i + 1]])))) ? [] : rows;
  }
  /// The volume factor (1 = as set) at file time `t`, gliding between points `[{t, v}]` (v in percent); held before the first and after the last. No points = 1.
  function volAt(vk, t) {
    const k = kfSorted(vk).filter((x) => Number.isFinite(x.v));
    if (!k.length) return 1;
    if (t <= k[0].t) return k[0].v / 100;
    const last = k[k.length - 1];
    if (t >= last.t) return last.v / 100;
    let i = 1;
    while (k[i].t < t) i++;
    const f = (t - k[i - 1].t) / Math.max(1e-6, k[i].t - k[i - 1].t);
    return (k[i - 1].v + (k[i].v - k[i - 1].v) * f) / 100;
  }
  // ---- clip names and "when" text (library, projects, history) ----
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const clock = (d) => `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")} ${d.getHours() < 12 ? "am" : "pm"}`;
  const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  /// Whole calendar days between `ms` and `now` (0 = today, 1 = yesterday).
  const daysAgo = (now, ms) => Math.round((dayStart(new Date(now)) - dayStart(new Date(ms))) / 864e5);
  /// "just now" / "5 min ago" / "3 h ago" (today), "Yesterday 9:41 pm", "Mon 9:41 pm" (this week), "12 Dec, 9:41 pm" (older, with the year when it isn't this one).
  function relTime(now, ms) {
    const d = new Date(ms), sec = (now - ms) / 1000, days = daysAgo(now, ms);
    if (sec < 45) return "just now";
    if (days === 0) return sec < 3600 ? `${Math.max(1, Math.round(sec / 60))} min ago` : `${Math.floor(sec / 3600)} h ago`;
    if (days === 1) return `Yesterday ${clock(d)}`;
    if (days < 7) return `${DAYS[d.getDay()]} ${clock(d)}`;
    return `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === new Date(now).getFullYear() ? "" : " " + d.getFullYear()}, ${clock(d)}`;
  }
  /// The full date for a tooltip: "Fri 12 Dec 2026, 9:41 pm".
  const exactTime = (ms) => { const d = new Date(ms); return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${clock(d)}`; };
  /// Which date section a time belongs in.
  function dayGroup(now, ms) {
    const days = daysAgo(now, ms), a = new Date(now), b = new Date(ms);
    if (days <= 0) return "Today";
    if (days === 1) return "Yesterday";
    if (days < 7) return "This week";
    if (a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth()) return "Earlier this month";
    return `${MONTHS[b.getMonth()]} ${b.getFullYear()}`;
  }
  /// A recorder file name ("Roblox 2026-12-12 21-41-05 (edit)") as "Roblox · 12 Dec, 9:41 pm (edit)". A name the user typed is left alone.
  function niceName(name) {
    const m = /^(.*?)\s+(\d{4})-(\d\d)-(\d\d)[ _](\d\d)-(\d\d)-(\d\d)(.*)$/.exec(name || "");
    if (!m) return name;
    const d = new Date(+m[2], +m[3] - 1, +m[4], +m[5], +m[6]);
    if (!Number.isFinite(d.getTime()) || !m[1].trim()) return name;
    return `${m[1].trim()} · ${d.getDate()} ${MONTHS[d.getMonth()]}, ${clock(d)}${m[8] || ""}`;
  }
  const kfDel = (kf, i) => kfSorted(kf).filter((_, j) => j !== i);
  /// One flat state: how an item looks with its keys applied (scale grows as depth nears the camera; tilt squeezes one axis).
  function kfLook(kf, t, fov = 2) {
    const v = kfAt(kf, t), depth = fov / Math.max(0.2, fov + v.z);
    return { op: v.op, sc: v.sc * depth, rt: v.rt, sx: Math.max(0.02, Math.abs(Math.cos(v.ry))), sy: Math.max(0.02, Math.abs(Math.cos(v.rx))) };
  }
  /// Breaks `text` into lines of at most `maxChars` characters and `maxWords` words (0 = no limit). A word longer than the limit gets a line of its own. Existing line breaks are treated as spaces.
  function wrapLines(text, maxChars = 0, maxWords = 0) {
    const words = String(text ?? "").split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = [];
    for (const w of words) {
      const len = cur.join(" ").length + (cur.length ? 1 : 0) + w.length;
      if (cur.length && ((maxChars > 0 && len > maxChars) || (maxWords > 0 && cur.length >= maxWords))) { lines.push(cur.join(" ")); cur = []; }
      cur.push(w);
    }
    if (cur.length) lines.push(cur.join(" "));
    return lines.join("\n");
  }
  /// Gives captions the words of a script, in order, keeping each caption's own word count (so its timing still fits). The last caption takes any extra words; captions left over once the script runs out keep their text.
  function alignScript(texts, script) {
    const words = String(script ?? "").split(/\s+/).filter(Boolean);
    let at = 0;
    return texts.map((t, i) => {
      if (at >= words.length) return t;
      const n = Math.max(1, String(t ?? "").split(/\s+/).filter(Boolean).length);
      const take = i === texts.length - 1 ? words.length - at : n;
      const out = words.slice(at, at + take).join(" ");
      at += take;
      return out;
    });
  }
  /// Animations that match the search (name or id), favourites first. `list` is [[id, label]].
  function animFilter(list, favs, query) {
    const q = String(query ?? "").trim().toLowerCase();
    const hit = list.filter(([id, label]) => !q || label.toLowerCase().includes(q) || id.toLowerCase().includes(q));
    const fav = new Set(favs || []);
    return [...hit.filter(([id]) => fav.has(id)), ...hit.filter(([id]) => !fav.has(id))];
  }
  const AN_PAIRS = { slideL: "slideR", slideR: "slideL", slideU: "slideD", slideD: "slideU", zoomIn: "zoomOut", zoomOut: "zoomIn", rise: "drop", drop: "rise", grow: "shrink", shrink: "grow",
    diagL: "diagR", diagR: "diagL", flipX: "flipBack", flipY: "flipBack", springL: "springL", springU: "springU", pop: "shrink", fade: "fade", blur: "blur", spin: "spin", whip: "whip", glitch: "glitch" };
  /// The "end" animation that goes with a chosen "start" one (a slide in from the left leaves to the right), or "" when none fits.
  function animOutFor(kind) { return AN_PAIRS[kind] || ""; }

  /// Items tied to a clip (`lkClip` = its id, `lkStart` = where the clip was last seen) follow it when it moves; a link to a clip that is gone is dropped. Never moves an item before 0.
  function syncLinks(items, clips) {
    for (const it of items) {
      if (it.lkClip == null) continue;
      const c = clips.find((x) => x.id === it.lkClip);
      if (!c) { delete it.lkClip; delete it.lkStart; continue; }
      const d = Math.max(c.start - it.lkStart, -it.start);
      if (Math.abs(c.start - it.lkStart) < 1e-6) continue;
      it.start += d; it.end += d; it.lkStart += d;   // only what was really moved is used up: a clamped remainder stays owed
    }
  }
  /// Adds `found` times to the markers `have`, skipping any within `gap` seconds of one already there. Returns the merged, sorted list.
  function mergeMarks(have, found, gap = 0.5) {
    const out = [...have];
    for (const t of [...found].sort((x, y) => x - y)) if (!out.some((m) => Math.abs(m - t) < gap)) out.push(+t.toFixed(3));
    return out.sort((x, y) => x - y);
  }
  function markerStep(marks, t, dir) {
    const pts = dir < 0 ? marks.filter((m) => m < t - 0.01) : marks.filter((m) => m > t + 0.01);
    return pts.length ? (dir < 0 ? Math.max(...pts) : Math.min(...pts)) : null;
  }

  // Freeze frame: c.freeze = true, c.fz = the picture's time in c.media. The clip's own in/out count seconds of the hold (0..MAX_FREEZE),
  // so trimming, splitting and moving work like any clip; mediaLen caps how far it can be stretched.
  const MAX_FREEZE = 60, FREEZE_DEFAULT = 5;
  /// Longest piece of source the backend reverses at once (it holds every frame in memory). Keep in step with MAX_REVERSE in editor.rs.
  const MAX_REVERSE = 8;
  /// `parts` (steady pieces in source order) as a backwards playback: last piece first, long pieces cut so none passes MAX_REVERSE.
  function reversedPieces(parts) {
    const out = [];
    for (const p of parts) {
      const n = Math.max(1, Math.ceil((p.end - p.start) / MAX_REVERSE - 1e-9)), w = (p.end - p.start) / n;
      for (let i = 0; i < n; i++) out.push({ ...p, start: p.start + i * w, end: i === n - 1 ? p.end : p.start + (i + 1) * w });
    }
    return out.reverse();
  }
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
    const zoom = zoomAt(c, fz), aim = aimAt(c, fz);   // the frame is held as it looked: still zoomed in when it was
    const f = { id: newId, media: c.media, in: 0, out: len, mediaLen: MAX_FREEZE, start: at, speed: 1, zoom, ...(zoom > 1 ? { aim } : {}), fit: c.fit, vols: [...(c.vols || [])], mute: Array.isArray(c.mute) ? [...c.mute] : c.mute, tr: null, freeze: true, fz, name: "Freeze frame" };
    clips.push(f);
    return f;
  }

  /// Left edge dragged to timeline time t: the media start moves, the clip start follows.
  function trimLeftRaw(c, t) {
    const sp = c.speed || 1;
    if (c.rev && !c.freeze) {   // backwards: the left edge is the end of the source range
      const end = clipEnd(c), start = Math.max(0, Math.min(t, end - MIN_CLIP));
      c.out = clamp(toSource(c, start), c.in + MIN_CLIP * sp, c.mediaLen ?? Infinity);
      c.start = Math.max(0, end - clipLen(c));   // the right edge stays put even when the source ran out
      return;
    }
    const maxIn = c.out - MIN_CLIP * sp;
    const s = clamp(toSource(c, t), 0, Math.max(0, maxIn));
    // never earlier than the timeline start
    const newStart = c.start + (s - c.in) / sp;
    if (newStart < 0) { c.in = c.in - c.start * sp; c.start = 0; return; }
    c.start = newStart;
    c.in = s;
  }

  /// Right edge dragged to timeline time t.
  function trimRightRaw(c, t) {
    const sp = c.speed || 1;
    if (c.rev && !c.freeze) { c.in = clamp(toSource(c, t), 0, c.out - MIN_CLIP * sp); return; }
    c.out = clamp(toSource(c, t), c.in + MIN_CLIP * sp, c.mediaLen ?? Infinity);
  }

  const trimLeft = (c, t) => { trimLeftRaw(c, t); clampFades(c); };
  const trimRight = (c, t) => { trimRightRaw(c, t); clampFades(c); };

  /// Change speed, keeping the clip's start; the timeline length follows. A fixed speed replaces a speed line.
  /// Keeps sound fades inside the clip (and not overlapping) after it gets shorter.
  function clampFades(c) {
    const len = clipEnd(c) - c.start;
    for (const k of ["fadeIn", "fadeOut"]) if (c[k] > len) c[k] = Math.max(0, Math.floor(len * 10) / 10);
    if ((c.fadeIn || 0) + (c.fadeOut || 0) > len && c.fadeOut) c.fadeOut = Math.max(0, Math.floor((len - (c.fadeIn || 0)) * 10) / 10);
    for (const k of ["fadeIn", "fadeOut"]) if (!c[k]) delete c[k];
  }
  function setSpeed(c, speed) { c.speed = speed; if (c.auto) c.auto.speed = []; clampFades(c); }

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
    if (replaceIndex != null && pts[replaceIndex]?.bz) p.bz = pts[replaceIndex].bz;   // moving a point keeps the curve into it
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

  /// A clip cut into pieces of steady speed for the export: [{ start, end, speed, zoom, zx, zy }] in media seconds.
  /// Only a moving speed cuts the clip; a moving zoom travels smoothly inside a piece (see zoomMove).
  function autoPieces(c) {
    const pts = autoPts(c, "speed");
    const inside = (pts || []).map((p) => p.s).filter((s) => s > c.in && s < c.out);
    const edges = [...new Set([c.in, ...inside, c.out])].sort((a, b) => a - b), out = [];
    for (let i = 1; i < edges.length; i++) {
      const a = edges[i - 1], b = edges[i];
      const moving = !!pts && Math.abs(ramp(pts, a) - ramp(pts, b)) > 1e-6;
      const n = moving ? clamp(Math.ceil((b - a) / 0.5), 2, 12) : 1;
      for (let j = 0; j < n; j++) {
        const s0 = a + ((b - a) * j) / n, s1 = a + ((b - a) * (j + 1)) / n, mid = (s0 + s1) / 2;
        out.push({ start: s0, end: s1, speed: speedAt(c, mid), zoom: zoomAt(c, mid), ...aimXY(c, mid) });
      }
    }
    return out;
  }

  // ---- quick crop: the part of a clip to keep ----
  const CUT_MIN = 0.5;                 // shortest part that can be saved (s); editor.rs MIN_CUT
  /// Seconds as "1:05.4".
  function fmtCut(s) {
    const t = Math.round(Math.max(0, s) * 10);
    return `${Math.floor(t / 600)}:${String(Math.floor(t / 10) % 60).padStart(2, "0")}.${t % 10}`;
  }
  /// "1:05.4", "65.4" or "1:02:03" as seconds; NaN when it is not a time.
  function parseCut(text) {
    const parts = String(text).trim().replace(",", ".").split(":");
    if (parts.length > 3 || !parts.every((p, i) => (i === parts.length - 1 ? /^\d+(\.\d*)?$/ : /^\d+$/).test(p))) return NaN;
    return parts.reduce((sum, p) => sum * 60 + Number(p), 0);
  }
  /// Moves one edge ("start" or "end") of { start, end } to time `to`: inside the clip and never closer than CUT_MIN to the other edge.
  function moveCut(cut, edge, to, duration) {
    return edge === "start"
      ? { start: clamp(to, 0, Math.max(0, cut.end - CUT_MIN)), end: cut.end }
      : { start: cut.start, end: clamp(to, Math.min(duration, cut.start + CUT_MIN), duration) };
  }

  const EASE_STEPS = 24, ZOOM_MAX_KEYS = 900;       // straight bits an eased move is drawn with; most samples sent for one piece
  /// Media times inside [from, to] where the clip's zoom or aim turns, plus enough in between for an eased move to look round.
  function zoomTimes(c, from, to) {
    const r = hasRegions(c) ? 0 : rampOf(c), cuts = new Set([from, to]);
    for (const k of ["zoom", "aim"]) for (const p of autoPts(c, k) || []) for (const s of r > 0 ? [p.s - r, p.s] : [p.s]) if (s > from && s < to) cuts.add(s);
    const edges = [...cuts].sort((a, b) => a - b);
    if (!c.zoomEase) return edges;
    const still = (a, b) => Math.abs(zoomAt(c, a) - zoomAt(c, b)) < 1e-6 && aimAtIs(c, a, aimAt(c, b));
    const moves = edges.filter((s, i) => i && !still(edges[i - 1], s)).length;
    const n = clamp(Math.floor(ZOOM_MAX_KEYS / Math.max(1, moves)), 2, EASE_STEPS), out = [from];
    for (let i = 1; i < edges.length; i++) {
      const a = edges[i - 1], b = edges[i], m = b - a < 0.02 || still(a, b) ? 1 : n;
      for (let j = 1; j <= m; j++) out.push(j === m ? b : a + ((b - a) * j) / m);
    }
    return out;
  }
  /// How the zoom travels over one exported piece: [[seconds into the piece as played, zoom, x, y]], empty when it stays put.
  function zoomMove(c, p) {
    if (!hasAuto(c, "zoom") && !hasAuto(c, "aim")) return [];
    const keys = zoomTimes(c, p.start, p.end).map((s) => {
      const a = aimXY(c, s);
      return [+((c.rev ? p.end - s : s - p.start) / p.speed).toFixed(4), +zoomAt(c, s).toFixed(5), a.zx, a.zy];
    });
    if (c.rev) keys.reverse();
    const zoomed = keys.some((k) => k[1] > 1), moves = keys.some((k) => k.some((v, i) => i && Math.abs(v - keys[0][i]) > 1e-6));
    return zoomed && moves ? keys : [];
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

  /// One clip as the export draws it, in playing order: steady-speed pieces [{ start, end, speed, zoom, zx, zy }] in media seconds,
  /// each with whatever applies to it: `zoom_keys`, `look`, `edit` (mirror, turn, fades), `reverse`, `fx` (animations and transitions).
  /// Recording clips and added videos both go through here, so nothing on a clip can reach one and miss the other.
  function clipParts(c, fxKeys) {
    const rev = !!c.rev && !c.freeze, len = c.out - c.in;
    const whole = { start: c.in, end: c.out, speed: c.freeze ? 1 : c.speed || 1, zoom: c.freeze ? zoomAt(c, c.in) : c.zoom || 1, ...aimXY(c, c.in) };
    const cut = !c.freeze && (hasAuto(c, "speed") || hasAuto(c, "zoom") || hasAuto(c, "aim")) ? autoPieces(c) : [whole];
    // A reversed clip is played last piece first, each piece backwards (and cut into pieces the backend can hold in memory).
    const parts = rev ? reversedPieces(cut) : cut, secs = (p) => (p.end - p.start) / p.speed;
    const total = parts.reduce((sum, p) => sum + secs(p), 0);
    const uncut = c.whole || c, fadeTotal = c.whole ? clipLen(c.whole) : total;   // a clip cut by the export range fades where the uncut one does
    const edit = { flip_h: !!c.flipH, flip_v: !!c.flipV, rot: ((c.rot || 0) % 360 + 360) % 360, fade_in: uncut.fadeIn || 0, fade_out: uncut.fadeOut || 0, fade_total: fadeTotal };
    let off = 0;
    return parts.map((p) => {
      const at = off, tl0 = c.freeze ? 0 : Math.min(toTimeline(c, p.start), toTimeline(c, p.end)) - c.start;
      const keys = fxKeys ? fxKeys(c, tl0, secs(p)) : [], move = zoomMove({ ...c, rev }, p);
      const mid = (p.start + p.end) / 2, still = c.freeze ? {} : { zoom: zoomAt(c, mid), ...aimXY(c, mid) };   // a long backwards piece is cut up after its zoom was read
      off += secs(p);
      return {
        ...p,
        ...still,
        ...(c.freeze ? { start: c.fz, end: c.fz + len, freeze: true } : {}),
        ...(move.length ? { zoom_keys: move } : {}),
        ...(hasLook(c) ? { look: lookOf(c) } : {}),
        ...(hasOrient(c) || hasFade(uncut) ? { edit: { ...edit, fade_off: at + (c.wholeAt || 0) } } : {}),
        ...(rev ? { reverse: true } : {}),
        ...(keys.length ? { fx: { keys } } : {}),
      };
    });
  }

  /// What the saved video can be made of: recording clips (gaps are black + silent), then added videos
  /// (gaps between those are black + silent too). Returns the export request parts, or { ok:false, error }.
  /// `fxKeys(clip, secondsIntoClip, seconds)` (optional) gives the animation/transition samples of a part.
  function exportPlan(clips, fxKeys, trackVols, trackClean) {
    const by = byStart(clips), recs = by.filter((c) => c.media?.isRec), imps = by.filter((c) => !c.media?.isRec);
    const no = (error) => ({ ok: false, error });
    if (!recs.length) return no("Keep at least one clip of your recording on the timeline");
    const recEnd = clipEnd(recs[recs.length - 1]);
    // A gap before a clip (including before the first) becomes black picture and silence.
    const sections = recs.flatMap((c, i) => {
      const gap = c.start - (i ? clipEnd(recs[i - 1]) : 0);
      const volume = c.mute ? 0 : (c.vol ?? 100) / 100;
      const tv = c.src && trackVols ? trackVols(c) : null;   // only a clip with its own source mix carries per-track volumes
      const cl = tv && trackClean ? trackClean(c) : [];
      const own = tv ? { tracks: tv, ...(cl.length ? { clean: cl } : {}) } : {};
      // A clip with a speed line becomes several steady pieces; only the first carries the gap before the clip.
      return clipParts(c, fxKeys).map((p, k) => ({ ...p, ...(c.freeze ? {} : own), volume: c.freeze ? 0 : volume, gap: k === 0 && gap > GAP ? gap : 0 }));
    });
    const extras = [];
    for (const c of imps) {
      if (c.start < recEnd - GAP) return no("Added videos have to come after your recording clips");
      const base = { path: c.media.path, fit: c.fit || "fit", volume: c.mute ? 0 : c.vol ?? 100, has_audio: !!c.media.info?.has_audio };
      let into = 0;   // seconds of the clip already covered by the pieces before
      for (const { start, end, ...p } of clipParts(c, fxKeys)) {
        extras.push({ ...base, ...p, offset: start, dur: end - start, start: Math.max(0, c.start - recEnd + into) });
        into += (end - start) / p.speed;
      }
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

  const api = { motionCentroid, reframePath, simplifyPath, pathAt, relTime, exactTime, dayGroup, niceName, volAt, kfSplit, wrapLines, alignScript, animFilter, animOutFor, syncLinks, kfAt, kfSet, kfDel, CAM_REST, CAM_FIELDS, CAM_LIMIT, camNew, camClone, camAt, camSet, camIsRest, camSafe, camCss, camProject, camSamples, kfLook, kfSorted, KF_EASE, KF_REST, fontList, fontGroups, recentWith, textStyleOf, readStyles, putStyle, MAX_STYLES, foulHits, isFoul, FOUL_DEFAULT, mergeMarks, bezier, BEZIERS, cleanBz, ROTS, hasOrient, hasFade, fadeMul, maxFade, rangeClips, cutRange, silences, loudTimes, markerStep, EASES, ease, trackBase, trackPos, setFix, moveFix, keyItemAt, borderColor, refineAlpha, removeBackground, applyMatte, newFix, fixEmpty, stampFix, strokeFix, applyFix, fixToBase64, autoKey, removeFix, cutPath, mergePath, cloneTracks, screenOf, followOffset, followFor, zoomTimes, zoomMove, CUT_MIN, fmtCut, parseCut, moveCut, boxCentre, fitStartAt, everythingSilent, SILENT_PEAK, MAX_FREEZE, FREEZE_DEFAULT, MAX_REVERSE, reversedPieces, srcTime, freezeAt, hasRegions, cloneRegions, applyRegions, regionsFromDots, setRegion, regionRamps, addRegion, removeRegion, trimRegions, clearRegions, REGION_MIN, chartTimes, setZoomMove, rampOf, RAMP_MIN, RAMP_MAX, trimAuto, aimAt, setAim, pathFromDots, clearAim, removeAim, addAimPoint, moveAimPoint, lookOf, hasLook, lookCss, wordSpans, wordAt, LOOK_NEUTRAL, CENTRE, exportPlan, speedAt, zoomAt, hasAuto, setPoint, setZoomAt, removePoint, autoPieces, cloneAuto, cloneSrc, RATE_MIN, RATE_MAX, ZOOM_MIN, ZOOM_MAX, MIN_SPLIT, MIN_CLIP, clipLen, clipEnd, byStart, totalOf, clipAt, toSource, toTimeline, nextClip, pack, fixOverlap, reorder, magnet, split, trimLeft, trimRight, setSpeed, gaps };
  if (typeof module !== "undefined") module.exports = api; else root.Clips = api;
})(typeof window !== "undefined" ? window : globalThis);
