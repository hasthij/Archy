const assert = require("assert");
const C = require("./clips.js");
const mk = (id, a, b, start, speed = 1) => ({ id, in: a, out: b, start, speed, vols: [100, 50], mute: [false, true], name: "Run" });

// length, end, total
const a = mk(1, 0, 10, 0), b = mk(2, 0, 4, 12, 2);
assert.strictEqual(C.clipLen(b), 2);
assert.strictEqual(C.totalOf([a, b]), 14);
assert.deepStrictEqual(C.gaps([a, b]), [{ start: 10, end: 12 }]);

// clipAt / mapping
assert.strictEqual(C.clipAt([a, b], 11), null);
assert.strictEqual(C.clipAt([a, b], 13).id, 2);
assert.strictEqual(C.toSource(b, 13), 2);
assert.strictEqual(C.toTimeline(b, 2), 13);
assert.strictEqual(C.nextClip([a, b], 10).id, 2);

// pack closes gaps in order
C.pack([a, b]);
assert.strictEqual(b.start, 10);

// split makes two real, independent clips
const cs = [mk(1, 0, 10, 0)];
const [l, r] = C.split(cs, 4, 9);
assert.strictEqual(cs.length, 2);
assert.strictEqual(l.out, 4); assert.strictEqual(r.in, 4); assert.strictEqual(r.start, 4);
assert.strictEqual(r.name, "Run (2)");
r.vols[0] = 10; r.mute[0] = true;
assert.strictEqual(l.vols[0], 100); assert.strictEqual(l.mute[0], false);
assert.strictEqual(C.split(cs, 0.1, 10), null); // too close to the edge
{ // repeated cuts count up instead of repeating "(2)"
  const q = [{ id: 1, name: "Run", in: 0, out: 20, start: 0, speed: 1 }];
  const [, r2] = C.split(q, 5, 2); const [, r3] = C.split(q, 10, 3); const [, r4] = C.split(q, 12, 4);
  assert.deepStrictEqual([r2.name, r3.name, r4.name], ["Run (2)", "Run (3)", "Run (4)"]);
}
assert.strictEqual(C.split(cs, 50, 10), null);  // nothing there

// a clip's start animation stays left, its end animation goes right
const an1 = [{ ...mk(1, 0, 10, 0), an: { in: "pop", out: "fade", loop: "pulse" } }];
const [anl, anr] = C.split(an1, 5, 9);
assert.deepStrictEqual([anl.an.in, anl.an.out, anl.an.loop], ["pop", "none", "pulse"]);
assert.deepStrictEqual([anr.an.in, anr.an.out, anr.an.loop], ["none", "fade", "pulse"]);

// a split keeps the plain on/off mute: a sound clip must not come out muted
const um = [{ id: 1, in: 0, out: 10, start: 0, speed: 1, mute: false, vol: 80 }];
const [, umr] = C.split(um, 5, 2);
assert.strictEqual(umr.mute, false); assert.strictEqual(umr.vol, 80);
const mm = [{ id: 1, in: 0, out: 10, start: 0, speed: 1, mute: true }];
assert.strictEqual(C.split(mm, 5, 2)[1].mute, true);

// split inside a sped-up clip maps through speed
const f = [mk(1, 0, 10, 0, 2)]; // lasts 5 s
C.split(f, 1, 5);
assert.strictEqual(f[0].out, 2); assert.strictEqual(f[1].in, 2);

// trims keep a 1 s floor and respect the media
const t = mk(1, 0, 10, 5);
C.trimLeft(t, 7);
assert.strictEqual(t.in, 2); assert.strictEqual(t.start, 7);
C.trimLeft(t, 100);
assert.strictEqual(C.clipLen(t), 1);
const t2 = mk(1, 0, 10, 0); t2.mediaLen = 10;
C.trimRight(t2, 4); assert.strictEqual(t2.out, 4);
C.trimRight(t2, 99); assert.strictEqual(t2.out, 10);
C.trimRight(t2, 0); assert.strictEqual(t2.out, 1);
const t3 = mk(1, 3, 10, 0); C.trimLeft(t3, -5); // can't go before timeline 0
assert.strictEqual(t3.start, 0);

// free placement: the dropped clip snaps to the nearer side of what it overlaps
const o = [mk(1, 0, 5, 0), mk(2, 0, 5, 3)];
C.fixOverlap(o, 2);
assert.strictEqual(o[1].start, 5); // nearer the end of clip 1
const o2 = [mk(1, 0, 5, 10), mk(2, 0, 5, 8)];
C.fixOverlap(o2, 2);
assert.strictEqual(o2[1].start, 5); // nearer the start of clip 1
// dropping onto the tail of an earlier clip
const o3 = [mk(1, 0, 10, 0), mk(2, 0, 4, 12)];
o3[1].start = 8; C.fixOverlap(o3, 2);
assert.strictEqual(o3[1].start, 10);
const o4 = [mk(1, 0, 4, 0)]; o4[0].start = -3; C.fixOverlap(o4, 1);
assert.strictEqual(o4[0].start, 0);

// magnet drag reorders by midpoint and repacks
const m = [mk(1, 0, 4, 0), mk(2, 0, 4, 4), mk(3, 0, 4, 8)];
C.reorder(m, 3, 0);
assert.deepStrictEqual(C.byStart(m).map((c) => c.id), [3, 1, 2]);
assert.deepStrictEqual(C.byStart(m).map((c) => c.start), [0, 4, 8]);
C.reorder(m, 3, 100);
assert.deepStrictEqual(C.byStart(m).map((c) => c.id), [1, 2, 3]);

// magnet: pins beat the time grid, the nearest edge wins, nothing close leaves the shift alone
const near = (r, d, at) => { assert.ok(Math.abs(r.d - d) < 1e-9, `shift ${r.d} != ${d}`); assert.strictEqual(r.at, at); };
near(C.magnet([5, 9], [4.9], 0, 0.3, 1), 0.1, 5);          // a pin 0.1 s away
near(C.magnet([], [7.2], 0, 0.3, 1), -0.2, 7);              // no pins: whole-second grid
near(C.magnet([7.3], [7.1], 0, 0.3, 1), 0.2, 7.3);          // a pin wins over the nearer grid tick
near(C.magnet([], [7.5], 0, 0.3, 1), 0, null);              // too far from everything
near(C.magnet([10], [2, 6.8], 3, 0.3, 0), 3.2, 10);         // the end edge (6.8+3) lands on 10, the group shifts with it
near(C.magnet([], [3.04], 0, 0.3, 0.1, 0.05), -0.04, 3);       // quantiser: lands on the nearest 0.1 s
near(C.magnet([], [3.06], 0, 0.3, 0.1, 0.05), 0.04, 3.1);
near(C.magnet([3.5], [3.04], 0, 0.3, 0.1, 0.05), -0.04, 3);     // far from the pin: still quantised
near(C.magnet([3.12], [3.04], 0, 0.3, 0.1, 0.05), 0.08, 3.12);  // an edge pin beats the 0.1 s grid
near(C.magnet([], [3], 0.2, 0.3, 0), 0.2, null);            // no grid step: free
// editor setting (SNAP_STEP = 0): a 1 px trim (0.01 s) far from any edge must come through unchanged, never rounded back
near(C.magnet([20], [3.01], 0, 0.15, 0, 0), 0, null);
near(C.magnet([3.2], [3.01], 0, 0.15, 0, 0), 0, null);       // an edge just out of range: no pull, no grid
near(C.magnet([4, 6], [5.1], 0, 2, 0), 0.9, 6);             // equal-ish: nearest pin wins (6 is 0.9, 4 is 1.1)
// speed changes timeline length, not media range
const s = mk(1, 0, 8, 0); C.setSpeed(s, 2);
assert.strictEqual(C.clipLen(s), 4);

// export plan
const rec = (id, a, b, start, extra = {}) => ({ id, in: a, out: b, start, speed: 1, zoom: 1, vol: 100, mute: false, media: { isRec: true, path: "r.mp4" }, ...extra });
const imp = (id, a, b, start, extra = {}) => ({ id, in: a, out: b, start, speed: 1, vol: 100, fit: "fill", media: { path: "x.mp4", info: { has_audio: true } }, ...extra });
const p1 = C.exportPlan([rec(2, 5, 8, 4, { speed: 2, mute: true }), rec(1, 0, 4, 0)]);
assert.ok(p1.ok); assert.strictEqual(p1.start, 0); assert.strictEqual(p1.end, 8);
assert.deepStrictEqual(p1.sections.map((s) => [s.start, s.end, s.speed, s.volume]), [[0, 4, 1, 1], [5, 8, 2, 0]]);
const p2 = C.exportPlan([rec(1, 0, 4, 0), imp(2, 1, 3, 6), imp(3, 0, 2, 8)]);
assert.ok(p2.ok); assert.strictEqual(p2.extras[0].start, 2); assert.strictEqual(p2.extras[1].start, 4);   // both counted from the end of the recording
assert.strictEqual(p2.extras[0].offset, 1); assert.strictEqual(p2.extras[0].dur, 2);
assert.ok(!C.exportPlan([imp(1, 0, 2, 0)]).ok);                                 // no recording
const pg = C.exportPlan([rec(1, 0, 4, 2), rec(2, 4, 8, 7)]);                    // gaps allowed: before first and between
assert.ok(pg.ok); assert.deepStrictEqual(pg.sections.map((s) => s.gap), [2, 1]);
assert.deepStrictEqual(p1.sections.map((s) => s.gap), [0, 0]);                  // touching clips: no gap
assert.ok(!C.exportPlan([imp(1, 0, 2, 0), rec(2, 0, 4, 2)]).ok);                // import first
assert.deepStrictEqual(C.exportPlan([rec(1, 0, 4, 0), imp(2, 0, 2, 4, { speed: 2 })]).extras.map((e) => [e.offset, e.dur, e.speed, e.start]), [[0, 2, 2, 0]]);  // sped import

// automation chart: speed line changes the clip's length and maps time both ways
const au = mk(1, 0, 10, 0);
assert.strictEqual(C.hasAuto(au, "speed"), false);
C.setPoint(au, "speed", 5, 2);                                      // first point seeds a flat line at the clip's speed (1x), then adds 2x at 5 s
assert.deepStrictEqual(au.auto.speed.map((p) => [p.s, p.v]), [[0, 1], [5, 2], [10, 1]]);
assert.ok(C.clipLen(au) < 10 && C.clipLen(au) > 5);                 // faster in the middle: shorter than 10 s
assert.ok(Math.abs(C.toSource(au, C.toTimeline(au, 7.3)) - 7.3) < 1e-6); // the two mappings agree
assert.ok(Math.abs(C.toTimeline(au, au.out) - C.clipEnd(au)) < 1e-9);
assert.strictEqual(C.speedAt(au, 5), 2);
assert.strictEqual(C.speedAt(au, 2.5), 1.5);                        // straight line between points
C.setPoint(au, "speed", 5, 999, 1);                                  // clamped to what the export can do
assert.strictEqual(au.auto.speed[1].v, C.RATE_MAX);
C.setPoint(au, "zoom", 3, 0.2);
assert.ok(C.zoomAt(au, 3) >= C.ZOOM_MIN);
C.removePoint(au, "speed", 1);
assert.strictEqual(C.hasAuto(au, "speed"), true);                   // flat 1x line of two points remains
C.removePoint(au, "speed", 0);
assert.strictEqual(C.hasAuto(au, "speed"), false);                  // a lone point is no line: back to plain speed
assert.strictEqual(C.clipLen(au), 10);
// a fixed speed replaces the line
const au2 = mk(1, 0, 8, 0); C.setPoint(au2, "speed", 4, 2); C.setSpeed(au2, 2);
assert.strictEqual(C.hasAuto(au2, "speed"), false); assert.strictEqual(C.clipLen(au2), 4);
// splitting keeps each half's own copy of the chart
const au3 = mk(1, 0, 10, 0); C.setPoint(au3, "zoom", 5, 2);
const sp = [au3]; const [al, ar] = C.split(sp, 4, 9);
const keep = al.auto.zoom[1].v; ar.auto.zoom[1].v = 3.5; assert.strictEqual(al.auto.zoom[1].v, keep);
// export: a moving zoom stays one piece that carries the zoom's keys
const rz = rec(1, 0, 6, 1); C.setPoint(rz, "zoom", 3, 2);
const pz = C.exportPlan([rz]).sections;
assert.strictEqual(pz.length, 1); assert.strictEqual(pz[0].gap, 1);
assert.deepStrictEqual(pz[0].zoom_keys.map((k) => k.slice(0, 2)), [[0, 1], [3, 2], [6, C.zoomAt(rz, 6)]]);
assert.ok(!("zoom_keys" in C.exportPlan([rec(1, 0, 6, 0)]).sections[0]), "a still zoom sends no keys");
// the keys drawn straight between each other match the preview at every moment, eased moves, speed and reverse included
for (const rev of [false, true]) for (const zoomEase of [false, true]) {
  const c = { ...rec(1, 2, 12, 0), rev, zoomEase, zoomRamp: 0.7 };
  C.setPoint(c, "zoom", 5, 3); C.setPoint(c, "speed", 8, 2); C.setAim(c, 0.2, 0.9, 6, true);
  for (const q of C.exportPlan([c]).sections) {
    const keys = q.zoom_keys || [[0, q.zoom, q.zx, q.zy]], len = (q.end - q.start) / q.speed;
    assert.ok(keys.every((k, i) => !i || k[0] >= keys[i - 1][0]), "keys run forwards");
    for (let t = 0; t <= len; t += len / 57) {
      const at = keys.findIndex((k) => k[0] >= t), j = at < 0 ? keys.length - 1 : Math.max(1, at), a = keys[Math.max(0, j - 1)], b = keys[j] || a, f = b[0] > a[0] ? Math.min(1, (t - a[0]) / (b[0] - a[0])) : 0;
      const s = rev ? q.end - t * q.speed : q.start + t * q.speed, aim = C.aimAt(c, s);
      [C.zoomAt(c, s), aim.x, aim.y].forEach((want, i) => assert.ok(Math.abs(a[i + 1] + f * (b[i + 1] - a[i + 1]) - want) < 0.01, `rev ${rev} ease ${zoomEase} s ${s}`));
    }
  }
}
// export: a speed chart becomes steady pieces that cover the clip once, the gap only on the first
const ra = rec(1, 0, 6, 1); C.setPoint(ra, "speed", 3, 2);
const pa = C.exportPlan([ra]);
assert.ok(pa.ok && pa.sections.length > 1);
assert.strictEqual(pa.sections[0].start, 0); assert.strictEqual(pa.sections[pa.sections.length - 1].end, 6);
assert.ok(pa.sections.every((s, i) => i === 0 || Math.abs(s.start - pa.sections[i - 1].end) < 1e-9));
assert.strictEqual(pa.sections[0].gap, 1); assert.ok(pa.sections.slice(1).every((s) => s.gap === 0));
assert.ok(pa.sections.every((s) => s.zoom >= 1 && s.zoom <= 4));
const rb = rec(1, 0, 4, 0); C.setPoint(rb, "speed", 2, 2);
const pb = C.exportPlan([rb]);
const outLen = pb.sections.reduce((a, s) => a + (s.end - s.start) / s.speed, 0);
assert.ok(Math.abs(outLen - C.clipLen(rb)) < 0.2);                  // the saved length matches the timeline length

// animation / transition keys ride along with the part they belong to
const calls = [];
const stub = (c, tl0, dur) => { calls.push([c.id, +tl0.toFixed(3), +dur.toFixed(3)]); return c.id === 1 ? [[0, 0, 0, 0, 1, 1, 0, 0, 1], [dur, 1, 0, 0, 1, 1, 0, 0, 1]] : []; };
const pf = C.exportPlan([rec(1, 0, 4, 0), rec(2, 0, 4, 4)], stub);
assert.deepStrictEqual(pf.sections[0].fx.keys[1], [4, 1, 0, 0, 1, 1, 0, 0, 1]);
assert.strictEqual(pf.sections[1].fx, undefined);
assert.deepStrictEqual(calls.slice(0, 2), [[1, 0, 4], [2, 0, 4]]);
const calls2 = [];
C.exportPlan([rec(1, 0, 4, 0, { speed: 2 })], (c, a, d) => { calls2.push([a, d]); return []; });
assert.deepStrictEqual(calls2, [[0, 2]]);
const rc = rec(1, 0, 6, 0); C.setPoint(rc, "speed", 3, 2);
const calls3 = [];
C.exportPlan([rc], (c, a, d) => { calls3.push([a, d]); return []; });
assert.ok(calls3.length > 1 && calls3[0][0] === 0 && calls3.every(([a], i) => i === 0 || a > calls3[i - 1][0]));
assert.strictEqual(C.exportPlan([rec(1, 0, 4, 0)]).sections[0].fx, undefined);
const pe = C.exportPlan([rec(1, 0, 4, 0), imp(2, 0, 2, 4)], (c) => (c.id === 2 ? [[0, 0, 0, 0, 1, 1, 0, 0, 1], [1, 1, 0, 0, 1, 1, 0, 0, 1]] : []));
assert.strictEqual(pe.extras[0].fx.keys.length, 2);

// zoom target: centre by default, a fixed target, then a path that moves it
const ta = rec(1, 0, 8, 0); ta.zoom = 2;
assert.deepStrictEqual(C.aimAt(ta, 4), { x: 0.5, y: 0.5 });
C.setAim(ta, 0.9, 0.1, 4, false);
assert.deepStrictEqual(C.aimAt(ta, 4), { x: 0.9, y: 0.1 });
assert.deepStrictEqual(C.exportPlan([ta]).sections.map((q) => [q.zx, q.zy]), [[0.9, 0.1]]);
C.setAim(ta, 2, -1, 4, false);                                       // clamped into the picture
assert.deepStrictEqual(C.aimAt(ta, 4), { x: 1, y: 0 });
C.setAim(ta, 0.1, 0.9, 6, true);                                     // first path point seeds start and end at the fixed target
assert.deepStrictEqual(ta.auto.aim.map((q) => q.s), [0, 6, 8]);
assert.deepStrictEqual(C.aimAt(ta, 0), { x: 1, y: 0 });
assert.deepStrictEqual(C.aimAt(ta, 6), { x: 0.1, y: 0.9 });
assert.ok(Math.abs(C.aimAt(ta, 3).x - 0.55) < 1e-9);                 // straight between points
C.setAim(ta, 0.3, 0.3, 6.05, true);                                  // beside an old point: moves it, no new one
assert.strictEqual(ta.auto.aim.length, 3);
const tp = C.exportPlan([ta]);
assert.ok(tp.sections.length === 1 && tp.sections[0].zoom_keys.every((k) => k[1] === 2 && k[2] >= 0 && k[2] <= 1));
assert.deepStrictEqual(tp.sections[0].zoom_keys[0].slice(2), [1, 0]);
const tz = rec(1, 0, 8, 0); C.setAim(tz, 0.1, 0.1, 0, true); C.setAim(tz, 0.9, 0.9, 8, true);
assert.strictEqual(C.exportPlan([tz]).sections.length, 1);           // no zoom: a moving target changes nothing
const tm = rec(1, 0, 8, 0); C.setAim(tm, 0.1, 0.1, 0, true); C.setAim(tm, 0.5, 0.5, 4, true); C.setAim(tm, 0.9, 0.9, 8, true);
assert.strictEqual(C.removeAim(tm, 0), false);                       // start and end stay
assert.strictEqual(C.removeAim(tm, 2), false);
assert.strictEqual(C.removeAim(tm, 1), true);
assert.deepStrictEqual(tm.auto.aim.map((q) => q.s), [0, 8]);
assert.strictEqual(C.removeAim(rec(1, 0, 8, 0), 1), false);          // no path at all
C.clearAim(ta); assert.strictEqual(C.hasAuto(ta, "aim"), false);
const ts = [rec(1, 0, 8, 0)]; C.setAim(ts[0], 0.2, 0.2, 2, true);
const [, tr2] = C.split(ts, 4, 9); tr2.auto.aim[1].x = 0.7; assert.strictEqual(ts[0].auto.aim[1].x, 0.2);

// picture look: neutral sends nothing; CSS text and the export carry what is changed
const lk = rec(1, 0, 4, 0);
assert.strictEqual(C.hasLook(lk), false); assert.strictEqual(C.lookCss(lk), "");
assert.strictEqual(C.exportPlan([lk]).sections[0].look, undefined);
lk.look = { sat: 0, hue: 30 };
assert.strictEqual(C.hasLook(lk), true);
assert.strictEqual(C.lookCss(lk), "saturate(0.00) hue-rotate(30deg)");
assert.deepStrictEqual(C.exportPlan([lk]).sections[0].look, { bri: 1, con: 1, sat: 0, hue: 30, vig: 0 });
lk.look = { vig: 0.5 }; assert.strictEqual(C.hasLook(lk), true); assert.strictEqual(C.lookCss(lk), ""); assert.strictEqual(C.exportPlan([lk]).sections[0].look.vig, 0.5);
lk.look = { bri: 1, con: 1, sat: 1, hue: 0 }; assert.strictEqual(C.hasLook(lk), false);

// X and Y lines of the aim chart: one coordinate at a time, inner stops slide in time but never past a neighbour
const xy = rec(1, 0, 10, 0);
const ix = C.addAimPoint(xy, 5, { x: 0.9 });                            // only X set; Y stays where the path was (centre)
assert.deepStrictEqual(C.aimAt(xy, 5), { x: 0.9, y: 0.5 });
assert.strictEqual(ix, 1);
C.moveAimPoint(xy, ix, { y: 0.2, s: 7 });
assert.deepStrictEqual([xy.auto.aim[1].s, xy.auto.aim[1].x, xy.auto.aim[1].y], [7, 0.9, 0.2]);
C.moveAimPoint(xy, ix, { s: 99 });                                      // stays before the end stop
assert.ok(xy.auto.aim[1].s < 10);
C.moveAimPoint(xy, 0, { s: 3, x: 0.1 });                                // the start keeps its time, takes a new X
assert.deepStrictEqual([xy.auto.aim[0].s, xy.auto.aim[0].x], [0, 0.1]);
C.moveAimPoint(xy, 1, { s: 7 });
assert.strictEqual(C.addAimPoint(xy, 7.05, { y: 0.8 }), 1);            // beside an old stop: that one moves
assert.strictEqual(xy.auto.aim.length, 3);

console.log("clips ok");

// splitting a clip with chart lines gives each half a clean line that ends at the cut
{
  const c0 = { id: 1, in: 0, out: 10, start: 0, speed: 1, zoom: 1, media: { isRec: true }, mediaLen: 10, auto: { speed: [], zoom: [{ s: 0, v: 1 }, { s: 4, v: 4 }, { s: 10, v: 2 }], aim: [{ s: 0, x: 0, y: 0 }, { s: 10, x: 1, y: 1 }] } };
  const cs2 = [c0];
  const [L, R] = C.split(cs2, 5, 2);
  assert.ok(L.auto.zoom.every((p) => p.s >= 0 && p.s <= 5), "left stops stay inside the left half");
  assert.ok(R.auto.zoom.every((p) => p.s >= 5 && p.s <= 10), "right stops stay inside the right half");
  assert.ok(Math.abs(L.auto.zoom.at(-1).v - 3.5 / 6 * 0 - C.zoomAt({ auto: { zoom: [{ s: 0, v: 1 }, { s: 4, v: 4 }, { s: 10, v: 2 }] } }, 5)) < 1e-9, "the cut holds the old line's value");
  assert.ok(Math.abs(R.auto.aim[0].x - 0.5) < 1e-9 && Math.abs(L.auto.aim.at(-1).x - 0.5) < 1e-9, "aim is continuous across the cut");
  assert.strictEqual(L.auto.speed.length, 0, "an empty line stays empty");
}
console.log("split auto ok");

// setZoomAt: one zoom stop per spot, changed in place, never duplicated
{
  const c = { in: 0, out: 10, zoom: 1, speed: 1, auto: { zoom: [], speed: [], aim: [] } };
  assert.strictEqual(C.setZoomAt(c, 4, 2), 2, "first set adds a stop");
  C.setZoomAt(c, 4.01, 3);
  assert.strictEqual(c.auto.zoom.filter((p) => Math.abs(p.s - 4) < 0.1).length, 1, "same spot is changed, not doubled");
  assert.strictEqual(C.zoomAt(c, 4), 3);
  assert.strictEqual(C.setZoomAt(c, 4, 9), 4, "clamped to the max zoom");
  C.setZoomAt(c, 8, 1);
  assert.strictEqual(C.zoomAt(c, 8), 1);
}
console.log("stop zoom ok");

// pathFromDots: the first dot drawn is the start, the last is the end
{
  const c = { in: 2, out: 10, zoom: 1, speed: 1, auto: { zoom: [{ s: 2, v: 1 }, { s: 10, v: 3 }], speed: [], aim: [] } };
  assert.strictEqual(C.pathFromDots(c, [], 2), false, "no dots changes nothing");
  assert.ok(C.pathFromDots(c, [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.5 }, { x: 0.9, y: 0.8 }], 2.5));
  assert.deepStrictEqual(c.auto.aim.map((p) => p.s), [2, 6, 10], "dots spread evenly from clip start to end");
  assert.strictEqual(c.auto.aim[0].x, 0.1, "first dot is the start");
  assert.strictEqual(c.auto.aim[2].x, 0.9, "last dot is the end");
  assert.strictEqual(C.zoomAt(c, 6), 2.5, "chosen zoom applies everywhere");
  C.pathFromDots(c, [{ x: 2, y: -1 }], 9);
  assert.deepStrictEqual(c.aim, { x: 1, y: 0 }, "one dot is a fixed target, clamped");
  assert.strictEqual(c.auto.aim.length, 0);
  assert.strictEqual(C.zoomAt(c, 3), 4, "zoom clamped");
}
console.log("dots path ok");

// zoom speed: a move takes `zoomRamp` seconds however far apart the stops are
{
  const mk = () => ({ in: 0, out: 60, zoom: 1, speed: 1, auto: { zoom: [{ s: 0, v: 1 }, { s: 30, v: 3 }, { s: 60, v: 3 }], speed: [], aim: [{ s: 0, x: 0.1, y: 0.1 }, { s: 30, x: 0.9, y: 0.9 }, { s: 60, x: 0.9, y: 0.9 }] } });
  const slow = mk();
  assert.ok(Math.abs(C.zoomAt(slow, 15) - 2) < 1e-9, "no speed set: straight across the whole gap");
  const c = mk();
  C.setZoomMove(c, 0.5, false);
  assert.strictEqual(C.zoomAt(c, 20), 1, "holds before the move starts");
  assert.ok(Math.abs(C.zoomAt(c, 29.75) - 2) < 1e-9, "halfway through the 0.5s move");
  assert.strictEqual(C.zoomAt(c, 30), 3, "arrives exactly on the stop");
  assert.strictEqual(C.zoomAt(c, 45), 3, "holds after");
  assert.deepStrictEqual(C.aimAt(c, 10), { x: 0.1, y: 0.1 }, "aim holds too");
  assert.ok(Math.abs(C.aimAt(c, 29.75).x - 0.5) < 1e-9, "aim moves in the same window");
  C.setZoomMove(c, 0.5, true);
  assert.ok(C.zoomAt(c, 29.6) < 1 + 2 * 0.2, "ease starts gently (smoothstep at 20% is 0.104)");
  assert.ok(Math.abs(C.zoomAt(c, 29.75) - 2) < 1e-9, "ease keeps the midpoint");
  C.setZoomMove(c, 99, null);
  assert.strictEqual(c.zoomRamp, C.RAMP_MAX, "clamped to the longest move");
  C.setZoomMove(c, 0, null);
  assert.ok(Math.abs(C.zoomAt(c, 15) - 1.75) < 0.3 && C.zoomAt(c, 15) > 1.3, "0 = whole gap again (eased)");
  const q = mk(); C.setZoomMove(q, 0.4, false);
  assert.ok(C.zoomTimes(q, q.in, q.out).includes(29.6), "export has a zoom key where the quick move starts");
  const times = C.chartTimes(q, "zoom");
  assert.ok(times.includes(29.6) && times.includes(30), "chart samples the corners of a quick move");
  const d = { in: 0, out: 60, zoom: 1, speed: 1, auto: { zoom: [], speed: [], aim: [] } };
  C.pathFromDots(d, [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }], 2);
  assert.ok(d.zoomRamp > 0 && d.zoomEase, "a freshly drawn path moves quickly and eased");
  d.zoomRamp = 2; C.pathFromDots(d, [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }], 2);
  assert.strictEqual(d.zoomRamp, 2, "redraw keeps the user's chosen speed");
}
console.log("zoom speed ok");

// zoom regions: blocks on the timeline, each a stay at a zoom and spot that can be trimmed like a clip
{
  const c = { id: 1, in: 0, out: 60, start: 0, speed: 1, zoom: 1 };
  assert.ok(C.regionsFromDots(c, [{ x: 0.2, y: 0.3 }, { x: 0.8, y: 0.7 }], 2));
  assert.strictEqual(c.regions.length, 2);
  const [g0, g1] = c.regions;
  assert.ok(g0.e - g0.s >= 0.3 && g0.e - g0.s <= 3, "a fresh region is a short stay, not the whole slot");
  assert.ok(g1.s > g0.e, "regions do not overlap");
  // fully zoomed inside a region, back to 1x well outside
  assert.strictEqual(C.zoomAt(c, (g0.s + g0.e) / 2), 2);
  assert.strictEqual(C.zoomAt(c, (g0.e + g1.s) / 2), 1, "far-apart regions zoom out between");
  assert.strictEqual(C.zoomAt(c, 0), 1);
  const mid = (g1.s + g1.e) / 2;
  assert.ok(Math.abs(C.aimAt(c, mid).x - 0.8) < 1e-9 && Math.abs(C.aimAt(c, mid).y - 0.7) < 1e-9);
  // trim the right edge: the stay ends sooner, the line follows
  const was = g0.e;
  assert.ok(C.setRegion(c, 0, { e: g0.s + 0.5 }));
  assert.ok(Math.abs(g0.e - (g0.s + 0.5)) < 1e-9 && g0.e < was);
  assert.strictEqual(C.zoomAt(c, g0.s + 0.4), 2);
  assert.ok(C.zoomAt(c, g0.e + 0.25) < 2 && C.zoomAt(c, g0.e + 0.25) > 1, "the move out takes the move time");
  // cannot shrink below the minimum or cross a neighbour
  C.setRegion(c, 0, { e: g0.s });
  assert.ok(g0.e - g0.s >= C.REGION_MIN - 1e-9);
  C.setRegion(c, 0, { e: 59 });
  assert.ok(g0.e < g1.s);
  // moving a whole region keeps its length
  const len = g1.e - g1.s;
  C.setRegion(c, 1, { s: g1.s + 1, e: g1.e + 1 });
  assert.ok(Math.abs(g1.e - g1.s - len) < 1e-9);
  // add at a free spot, refuse on top of another
  assert.ok(C.addRegion(c, 5, 2) >= 0 || C.addRegion(c, 50, 2) >= 0);
  assert.strictEqual(C.addRegion(c, (g1.s + g1.e) / 2, 2), -1);
  // export follows: the zoom's keys hold the stay's zoom from its start to its end
  const move = C.zoomMove(c, { start: c.in, end: c.out, speed: 1 });
  for (const s of [g1.s, g1.e]) assert.ok(move.some((k) => Math.abs(k[0] - (s - c.in)) < 1e-3 && k[1] === 2), "the stay is held at full zoom");
  // close regions travel straight, no dip to 1x
  const d = { id: 2, in: 0, out: 20, start: 0, speed: 1, zoom: 1, zoomRamp: 0.5 };
  d.regions = [{ s: 2, e: 4, zoom: 2, x: 0.1, y: 0.1 }, { s: 4.5, e: 6, zoom: 3, x: 0.9, y: 0.9 }];
  C.applyRegions(d);
  assert.ok(C.zoomAt(d, 4.25) >= 2, "close regions do not dip back to 1x");
  // remove, split keeps both halves' regions
  const sp = [{ id: 3, in: 0, out: 20, start: 0, speed: 1, zoom: 1, regions: [{ s: 2, e: 6, zoom: 2, x: 0.5, y: 0.5 }, { s: 12, e: 15, zoom: 2, x: 0.5, y: 0.5 }] }];
  C.applyRegions(sp[0]);
  const [L, R] = C.split(sp, 10, 9);
  assert.strictEqual(L.regions.length, 1); assert.strictEqual(R.regions.length, 1);
  assert.ok(R.regions[0].s >= 10);
  assert.ok(C.removeRegion(R, 0)); assert.ok(!C.hasRegions(R)); assert.strictEqual(C.zoomAt(R, 13), 1);
  console.log("zoom regions ok");
}

// freeze frame: split + 5 s hold, later clips pushed, plan section carries the held frame
{
  const rec = { isRec: true };
  const mkr = (id, a, b, start) => ({ ...mk(id, a, b, start), media: rec, mediaLen: 60, zoom: 1 });
  const cs = [mkr(1, 0, 10, 0), mkr(2, 0, 4, 10)];
  const f = C.freezeAt(cs, 4, 10);
  assert.ok(f && f.freeze && f.fz === 4 && f.start === 4 && C.clipLen(f) === 5);
  const right = cs.find((c) => c.id === 11), tail = cs.find((c) => c.id === 2);
  assert.strictEqual(right.start, 9); assert.strictEqual(right.in, 4); assert.strictEqual(tail.start, 15);
  assert.strictEqual(C.srcTime(f, 6), 4);
  // stretch is capped, shrink keeps at least MIN_CLIP
  C.trimRight(f, 500); assert.strictEqual(f.out, C.MAX_FREEZE);
  C.trimRight(f, 0); assert.strictEqual(f.out, C.MIN_CLIP);
  f.out = 5;
  const plan = C.exportPlan(cs);
  const sec = plan.sections.find((s) => s.freeze);
  assert.deepStrictEqual([sec.start, sec.end, sec.speed, sec.volume], [4, 9, 1, 0]);
  // a freeze never starts at a frame it can't hold: only recording clips, never a freeze
  assert.strictEqual(C.freezeAt(cs, 6, 20), null);
  assert.strictEqual(C.freezeAt([{ ...mk(5, 0, 5, 0), media: { isRec: false } }], 2, 21), null);
  // at a clip's very start no split is made
  const one = [mkr(1, 0, 10, 0)];
  const g = C.freezeAt(one, 0.1, 30);
  assert.strictEqual(one.length, 2); assert.strictEqual(g.start, 0); assert.strictEqual(one.find((c) => c.id === 1).start, 5);
  console.log("freeze frame ok");
}

// exporting a range: every kept moment shows the zoom, target, speed and fades it has in the whole project, wherever the edges fall
{
  const mkz = (extra) => ({ ...mk(1, 0, 20, 0), media: { isRec: true }, mediaLen: 20, zoom: 1, zoomEase: true, zoomRamp: 0.5, fadeIn: 3, fadeOut: 2, ...extra });
  const block = mkz({ regions: [{ s: 10, e: 12, zoom: 2, x: 0.2, y: 0.8 }] });
  C.applyRegions(block);
  const line = mkz({ auto: { speed: [], zoom: [{ s: 0, v: 1 }, { s: 10, v: 3 }, { s: 20, v: 1 }], aim: [] } });
  const fast = mkz({ auto: { speed: [{ s: 0, v: 1 }, { s: 20, v: 3 }], zoom: [{ s: 0, v: 1 }, { s: 10, v: 3 }, { s: 20, v: 1 }], aim: [] } });
  for (const [name, base] of Object.entries({ block, line, fast, blockBack: { ...block, rev: true }, lineBack: { ...line, rev: true }, fastBack: { ...fast, rev: true } })) {
    const len = C.clipLen(base);
    for (const [a, b] of [[9.8, 12.2], [12.2, 15], [5, 9.8], [7.7, 8.2], [1, len - 1], [2, 6]]) {
      if (b > len) continue;
      const got = C.rangeClips([base], a, b);
      assert.strictEqual(got.length, 1, name);
      const c = got[0];
      assert.ok(Math.abs(C.clipLen(c) - (b - a)) < 0.02, `${name} ${a}-${b}: length ${C.clipLen(c)}`);
      for (let t = 0.05; t < b - a; t += 0.1) {
        const s0 = C.toSource(base, a + t), s1 = C.toSource(c, t);
        assert.ok(Math.abs(s0 - s1) < 0.03, `${name} ${a}-${b} @${t}: ${s0} vs ${s1}`);
        assert.ok(Math.abs(C.zoomAt(base, s0) - C.zoomAt(c, s1)) < 0.08, `${name} zoom`);
        assert.ok(Math.abs(C.aimAt(base, s0).x - C.aimAt(c, s1).x) < 0.03, `${name} aim`);
      }
      const secs = C.exportPlan(got).sections, first = secs[0], last = secs[secs.length - 1];
      assert.ok(Math.abs(first.edit.fade_off - a) < 1e-6 && Math.abs(first.edit.fade_total - len) < 1e-6 && first.edit.fade_in === 3 && first.edit.fade_out === 2, `${name} fades`);
      const z = (sec, at) => { const k = sec.zoom_keys; return k ? (at ? k[k.length - 1] : k[0])[1] : sec.zoom; };
      assert.ok(Math.abs(z(first, 0) - C.zoomAt(base, C.toSource(base, a))) < 0.05, `${name} ${a}-${b} export starts at ${z(first, 0)}`);
      assert.ok(Math.abs(z(last, 1) - C.zoomAt(base, C.toSource(base, b))) < 0.05, `${name} ${a}-${b} export ends at ${z(last, 1)}`);
    }
  }
  assert.strictEqual(block.regions.length, 1, "the original keeps its blocks");
  // a frame held while zoomed in stays zoomed in, on the same spot
  const held = C.freezeAt([block], 11, 50);
  assert.strictEqual(held.zoom, 2);
  assert.deepStrictEqual(held.aim, { x: 0.2, y: 0.8 });
  assert.strictEqual(C.exportPlan([held]).sections[0].zoom, 2);
  console.log("range keeps moves ok");
}

// fitStartAt: items added near the end move earlier so they are not cut off
assert.strictEqual(C.fitStartAt(5, 8, 10), 5);
assert.strictEqual(C.fitStartAt(5, 2, 10), 2);
assert.strictEqual(C.fitStartAt(20, 3, 10), 0);
assert.strictEqual(C.fitStartAt(undefined, 7, 10), 7);
assert.strictEqual(C.fitStartAt(5, 10, 10), 5);

// everythingSilent: silent Everything + audible source = fail-safe applies
assert.strictEqual(C.everythingSilent([0, 0.4, 0.2], 0), true);
assert.strictEqual(C.everythingSilent([0.4, 0.4], 0), false);
assert.strictEqual(C.everythingSilent([0, 0, 0], 0), false);
assert.strictEqual(C.everythingSilent([0.4, 0], -1), false);
assert.strictEqual(C.everythingSilent([0, 0.5], 5), false);
console.log("fitStartAt / everythingSilent ok");

// tracks: path, keyframe fixes with easing, zoom-aware follow offset
{
  const tr = { id: 1, ref: 0, box: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 }, pts: [{ s: 0, x: 0.5, y: 0.5 }, { s: 2, x: 0.7, y: 0.5 }, { s: 4, x: 0.7, y: 0.9 }] };
  const near = (p, x, y) => assert.ok(Math.abs(p.x - x) < 1e-9 && Math.abs(p.y - y) < 1e-9, JSON.stringify(p));
  near(C.trackPos(tr, 1), 0.6, 0.5);
  near(C.trackPos(tr, -5), 0.5, 0.5);
  near(C.trackPos(tr, 9), 0.7, 0.9);
  near(C.trackPos({ box: tr.box }, 3), 0.5, 0.5);                       // no path: it stays put
  // one key says it really was at 0.9,0.5 at s=2 (the tracker said 0.7): the nudge holds after it and fades in before the first key's pair
  C.setFix(tr, 2, 0.9, 0.5, "linear");
  near(C.trackPos(tr, 2), 0.9, 0.5);
  near(C.trackPos(tr, 0), 0.7, 0.5);                                     // before the first key the same nudge holds
  assert.strictEqual(C.setFix(tr, 2.02, 0.8, 0.5), 0);                    // right beside an old key: moved, not added
  assert.strictEqual(tr.fix.length, 1);
  C.setFix(tr, 4, 0.7, 0.9, "linear");                                   // agrees with the tracker: no nudge there
  near(C.trackPos(tr, 4), 0.7, 0.9);
  near(C.trackPos(tr, 3), 0.7 + (0.7 - 0.7) + (0.8 - 0.7) * 0.5 * 0 + 0.05, 0.7);   // halfway between nudge 0.1 and 0: 0.05 on top of the tracker's 0.7
  C.removeFix(tr, 0);
  near(C.trackPos(tr, 3), 0.7, 0.7);
  // easing shapes
  assert.strictEqual(C.ease("linear", 0.5), 0.5);
  assert.strictEqual(C.ease("in", 0.5), 0.25);
  assert.strictEqual(C.ease("out", 0.5), 0.75);
  assert.strictEqual(C.ease("inout", 0.5), 0.5);
  assert.strictEqual(C.ease("hold", 0.99), 0);
  // follow offset: unzoomed it is the plain move; zoomed in 2x around the middle it is doubled
  const clip = { id: 1, in: 0, out: 4, start: 0, speed: 1, zoom: 1, tracks: [tr] };
  const o1 = C.followOffset(clip, tr, 2);
  assert.ok(Math.abs(o1.dx - 0.2) < 1e-9 && Math.abs(o1.dy) < 1e-9);
  clip.zoom = 2;
  const o2 = C.followOffset(clip, tr, 2);
  assert.ok(Math.abs(o2.dx - 0.4) < 1e-9);
  // splitting gives each half its own copy
  const clips = [{ ...clip, tracks: C.cloneTracks([tr]) }];
  const [l, r] = C.split(clips, 2, 9);
  l.tracks[0].box.x = 0;
  assert.notStrictEqual(r.tracks[0].box.x, 0);
  // merge fresh samples over a stretch of the path
  C.mergePath(tr, [{ s: 2.5, x: 0.1, y: 0.1 }], 2.4, 2.6);
  assert.ok(tr.pts.some((p) => p.s === 2.5));
  C.cutPath(tr, 2.5);
  assert.ok(tr.pts.every((p) => p.s < 2.5));
  // off switch: a switched-off or missing track moves nothing; on, it follows
  const mv = { id: 7, name: "t", on: true, ref: 0, box: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 }, pts: [{ s: 0, x: 0.5, y: 0.5 }, { s: 4, x: 0.9, y: 0.5 }], fix: [] };
  const fc = { id: 2, in: 0, out: 4, start: 0, speed: 1, zoom: 1, tracks: [mv] };
  assert.ok(Math.abs(C.followFor(fc, 7, 2).dx - 0.2) < 1e-9);
  mv.on = false;
  assert.deepStrictEqual(C.followFor(fc, 7, 2), { dx: 0, dy: 0 });
  assert.deepStrictEqual(C.followFor(fc, 99, 2), { dx: 0, dy: 0 });
  assert.deepStrictEqual(C.followFor(fc, null, 2), { dx: 0, dy: 0 });
  console.log("tracks ok");
}

{
  const sp = C.wordSpans("hi there you", 6);
  assert.strictEqual(sp.length, 3);
  assert.strictEqual(sp[0][0], 0);
  assert(Math.abs(sp[2][1] - 6) < 1e-9);
  assert(sp[1][1] - sp[1][0] > sp[0][1] - sp[0][0]);      // longer word gets longer
  assert.strictEqual(C.wordAt("hi there you", 0, 6), 0);
  assert.strictEqual(C.wordAt("hi there you", 5.99, 6), 2);
  assert.strictEqual(C.wordAt("hi there you", 6, 6), -1);
  assert.strictEqual(C.wordAt("hi there you", -1, 6), -1);
  assert.strictEqual(C.wordAt("   ", 1, 6), -1);
  assert.deepStrictEqual(C.wordSpans("", 3), []);
  console.log("words ok");
}
{
  // Reverse: source runs backwards over the clip, split halves swap, export is last piece first.
  const mk = () => ({ id: 1, media: { isRec: true }, in: 2, out: 6, start: 10, speed: 2, rev: true });
  const c = mk();
  assert.strictEqual(C.toSource(c, 10), 6);
  assert.strictEqual(C.toSource(c, 12), 2);
  assert.strictEqual(C.toSource(c, 11), 4);
  assert.strictEqual(C.toTimeline(c, 6), 10);
  assert.strictEqual(C.toTimeline(c, 4), 11);
  const fwd = { ...mk(), rev: false };
  assert.strictEqual(C.toSource(fwd, 10), 2, "off state unchanged");
  const parts = C.split([c], 11, 2);
  assert.ok(parts);
  const [l, r] = parts;
  assert.deepStrictEqual([l.in, l.out, r.in, r.out], [4, 6, 2, 4]);
  assert.strictEqual(C.toSource(l, 10), 6); assert.strictEqual(C.toSource(r, 11), 4);
  const t = mk(); C.trimLeft(t, 10.5); assert.deepStrictEqual([t.in, t.out, t.start], [2, 5, 10.5]);
  const u = mk(); C.trimRight(u, 11.5); assert.deepStrictEqual([u.in, u.out, u.start], [3, 6, 10]);
  const pcs = C.reversedPieces([{ start: 0, end: 50, speed: 1 }, { start: 50, end: 55, speed: 2 }]);
  assert.ok(pcs.every((p) => p.end - p.start <= C.MAX_REVERSE + 1e-9));
  assert.strictEqual(pcs[0].start, 50); assert.strictEqual(pcs[pcs.length - 1].start, 0);
  const plan = C.exportPlan([{ ...mk(), start: 0, media: { isRec: true, path: "x" } }]);
  assert.ok(plan.ok && plan.sections.every((p) => p.reverse));
  const off = C.exportPlan([{ ...fwd, start: 0, media: { isRec: true, path: "x" } }]);
  assert.ok(off.sections.every((p) => !p.reverse));
  {
  // reversed clip with a speed line: preview mapping follows the export (last piece first, each at its own speed)
  const c = { id: 1, media: { isRec: true }, in: 0, out: 10, start: 0, speed: 1, rev: true, auto: { speed: [{ s: 0, v: 1 }, { s: 5, v: 1 }, { s: 5.0001, v: 2 }, { s: 10, v: 2 }], zoom: [] } };
  const first = C.autoPieces(c).reverse()[0];
  assert.ok(first.speed > 1.5, "fast part is played first");
  assert.ok(Math.abs(C.toSource(c, 0) - 10) < 1e-6);
  const mid = C.toSource(c, 1);
  assert.ok(Math.abs(C.toTimeline(c, mid) - 1) < 1e-6, "round trip");
  const l = { id: 2, media: { isRec: true }, in: 0, out: 6, start: 0, speed: 1, rev: true, mediaLen: 6 };
  const end0 = C.clipEnd(l); C.trimLeft(l, -3); assert.ok(Math.abs(C.clipEnd(l) - end0) < 1e-9, "right edge stays when source runs out");
}
console.log("reverse ok");
}

// keyItemAt: dragging a glued item to a spot keys the track so it shows there (zoomed or not)
{
  const c = { id: 1, in: 0, out: 10, start: 0, speed: 1, media: { isRec: true } };
  for (const z of [null, [{ t: 0, v: 2 }, { t: 10, v: 2 }]]) {
    const k = { ...c }; if (z) k.auto = { zoom: z };
    const tr = { id: 1, ref: 1, box: { x: 0.475, y: 0.475, w: 0.05, h: 0.05 }, pts: [], fix: [], manual: true };
    k.tracks = [tr];
    C.keyItemAt(k, tr, 1, 0.5, 0.5, 0.5, 0.5);                       // first key: item stays put
    C.keyItemAt(k, tr, 5, 0.5, 0.5, 0.6, 0.3);                       // later: it shows at 0.6, 0.3
    const at = (s) => { const o = C.followOffset(k, tr, s); return [0.5 + o.dx, 0.5 + o.dy]; };
    assert.ok(Math.abs(at(1)[0] - 0.5) < 1e-6 && Math.abs(at(1)[1] - 0.5) < 1e-6, "start unmoved");
    assert.ok(Math.abs(at(5)[0] - 0.6) < 1e-6 && Math.abs(at(5)[1] - 0.3) < 1e-6, `key shows there ${at(5)}`);
    assert.ok(at(3)[0] > 0.5 && at(3)[0] < 0.6, "glides between keys");
    assert.strictEqual(tr.fix.length, 2);
  }
}
{
  const tr = { fix: [] };
  C.setFix(tr, 1, 0.1, 0.1); C.setFix(tr, 3, 0.5, 0.5); C.setFix(tr, 6, 0.9, 0.9);
  assert.strictEqual(C.moveFix(tr, 1, 4.5), 1);
  assert.strictEqual(tr.fix[1].s, 4.5, "slides freely between neighbours");
  C.moveFix(tr, 1, 99);
  assert.ok(tr.fix[1].s < 6 && tr.fix[1].s > 5.9, "stops short of the next key");
  C.moveFix(tr, 1, -99);
  assert.ok(tr.fix[1].s > 1 && tr.fix[1].s < 1.1, "stops short of the previous key");
  assert.deepStrictEqual(tr.fix.map((k) => k.x), [0.1, 0.5, 0.9], "order and positions unchanged");
  assert.strictEqual(C.moveFix(tr, 9, 1), -1);
}
console.log("moveFix ok");
console.log("keyItemAt ok");

// removeBackground: border-connected background goes, the subject (and a same-colour hole) stays
{
  const w = 20, h = 20, d = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p++) { d.set([0, 255, 0, 255], p * 4); }
  const set = (x, y, c) => d.set([...c, 255], (y * w + x) * 4);
  for (let y = 4; y < 16; y++) for (let x = 4; x < 16; x++) set(x, y, [200, 30, 30]);
  for (let y = 8; y < 11; y++) for (let x = 8; x < 11; x++) set(x, y, [0, 255, 0]);    // a green hole inside the subject
  const a = Uint8ClampedArray.from(d), b = Uint8ClampedArray.from(d);
  const r = C.removeBackground(a, w, h, { tol: 0.3, soft: 0 });
  assert.deepStrictEqual(r.color, [0, 255, 0], "auto colour");
  assert.strictEqual(a[3], 0, "corner cleared");
  assert.strictEqual(a[(10 * w + 10) * 4 + 3], 255, "subject kept");
  assert.strictEqual(a[(9 * w + 9) * 4 + 3], 255, "enclosed hole kept by default");
  C.removeBackground(b, w, h, { tol: 0.3, soft: 0, global: true });
  assert.strictEqual(b[(9 * w + 9) * 4 + 3], 0, "global clears the hole too");
  const all = new Uint8ClampedArray(w * h * 4).fill(255);
  assert.strictEqual(C.removeBackground(all, w, h, {}).cleared, w * h, "plain picture is all background");
}
// a wall that shades from dark to light is cleared whole, while a subject with a sharp edge stays
{
  const w = 40, h = 20, d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = 90 + x * 3; d.set([v, v - 10, v - 20, 255], (y * w + x) * 4); }
  for (let y = 5; y < 20; y++) for (let x = 15; x < 25; x++) d.set([30, 60, 200, 255], (y * w + x) * 4);
  C.removeBackground(d, w, h, { tol: 0.3, soft: 0 });
  assert.strictEqual(d[(10 * w + 2) * 4 + 3], 0, "dark side of the wall cleared");
  assert.strictEqual(d[(10 * w + 37) * 4 + 3], 0, "light side of the wall cleared");
  assert.strictEqual(d[(10 * w + 20) * 4 + 3], 255, "subject kept");
}
// shrink eats the subject's edge, smooth softens it, autoKey picks a colour and a tolerance that keeps the subject
{
  const w = 24, h = 24, d = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p++) d.set([0, 255, 0, 255], p * 4);
  for (let y = 6; y < 18; y++) for (let x = 6; x < 18; x++) d.set([200, 30, 30, 255], (y * w + x) * 4);
  const plain = Uint8ClampedArray.from(d), eaten = Uint8ClampedArray.from(d), soft = Uint8ClampedArray.from(d);
  C.removeBackground(plain, w, h, { tol: 0.3, soft: 0 });
  C.removeBackground(eaten, w, h, { tol: 0.3, soft: 0, shrink: 2 });
  C.removeBackground(soft, w, h, { tol: 0.3, soft: 0, smooth: 2 });
  const at = (a, x, y) => a[(y * w + x) * 4 + 3];
  assert.strictEqual(at(plain, 6, 6), 255, "edge pixel kept without shrink");
  assert.strictEqual(at(eaten, 6, 6), 0, "edge pixel eaten with shrink 2");
  assert.strictEqual(at(eaten, 7, 12), 0, "second ring eaten");
  assert.strictEqual(at(eaten, 12, 12), 255, "middle kept");
  assert.ok(at(soft, 6, 12) > 0 && at(soft, 6, 12) < 255, "smooth leaves a half-clear edge");
  const k = C.autoKey(Uint8ClampedArray.from(d), w, h, { global: true });
  assert.deepStrictEqual(k.color, [0, 255, 0]);
  assert.ok(k.tol >= 0.1 && k.tol <= 0.6, "tolerance in range");
  const r = C.removeBackground(Uint8ClampedArray.from(d), w, h, { color: k.color, tol: k.tol, soft: 0, global: true });
  assert.strictEqual(r.cleared, w * h - 144, "auto tolerance clears the background and leaves the subject");
}
console.log("removeBackground ok");
// applyMatte: the net's subject share becomes the alpha; a harder edge cuts a half matte more
{
  const px = () => Uint8ClampedArray.from([9, 9, 9, 255, 9, 9, 9, 255, 9, 9, 9, 255, 9, 9, 9, 255]);
  const d = px();
  const clear = C.applyMatte(d, Uint8Array.from([0, 255, 20, 240]), 4, 1, { edge: 0.5 });
  assert.deepStrictEqual([d[3], d[7], d[11], d[15]], [0, 255, 0, 255]);
  assert.strictEqual(clear, 2);
  const soft = px(), hard = px();
  C.applyMatte(soft, Uint8Array.from([150, 150, 150, 150]), 4, 1, { edge: 0 });
  C.applyMatte(hard, Uint8Array.from([150, 150, 150, 150]), 4, 1, { edge: 1 });
  assert.ok(hard[3] > soft[3], "harder edge keeps more of a 0.59 matte");
}
console.log("applyMatte ok");
// split halves keep their own volume / mute
{
  const cs = [{ id: 1, start: 0, in: 0, out: 10, vol: 80, mute: false }];
  const [a, b] = C.split(cs, 4, 2);
  assert.strictEqual(b.vol, 80);
  b.vol = 150; b.mute = true;
  assert.strictEqual(a.vol, 80); assert.strictEqual(a.mute, false);
}
console.log("split audio independent ok");

// Per-source audio (Game/Discord/Mic strips) is per clip: a split gives each half its own copy.
{
  const a = rec(1, 0, 10, 0, { src: { sep: [100, 80, 100], mute: [false, false, false], mixSources: true } });
  const cs = [a];
  const [l, r] = C.split(cs, 5, 2);
  r.src.sep[1] = 20; r.src.mute[2] = true; r.src.mixSources = false;
  assert.deepStrictEqual(l.src, { sep: [100, 80, 100], mute: [false, false, false], mixSources: true });
  assert.notStrictEqual(l.src, r.src);
  const plan = C.exportPlan(cs, null, (c) => c.src.sep.map((v, i) => (c.src.mute[i] ? 0 : v)));
  assert.deepStrictEqual(plan.sections.map((s) => s.tracks), [[100, 80, 100], [100, 20, 0]]);
  const plain = C.exportPlan([rec(1, 0, 4, 0)], null, () => [1]);
  assert.strictEqual(plain.sections[0].tracks, undefined);   // no own mix: export-wide volumes
}
console.log("per-clip source audio ok");

{
  const w = 8, h = 8;
  const orig = new Uint8ClampedArray(w * h * 4).fill(200);
  const cut = new Uint8ClampedArray(w * h * 4);          // everything cleared
  const fix = C.newFix(w, h);
  assert.ok(C.fixEmpty(fix));
  C.stampFix(fix, 2, 2, 2, "restore", 0);
  assert.ok(!C.fixEmpty(fix));
  const out = new Uint8ClampedArray(cut);
  C.applyFix(out, orig, fix, w, h);
  assert.equal(out[(2 * w + 2) * 4 + 3], 200, "restored pixel comes back");
  assert.equal(out[(7 * w + 7) * 4 + 3], 0, "far pixel stays cleared");
  // erase cancels the restore where it paints, and wipes a kept pixel
  C.strokeFix(fix, 0, 2, 7, 2, 2, "erase", 0);
  const again = new Uint8ClampedArray(orig);
  C.applyFix(again, orig, fix, w, h);
  assert.equal(again[(2 * w + 2) * 4 + 3], 0, "erased");
  assert.equal(again[(7 * w + 7) * 4 + 3], 200, "untouched pixel kept");
  // a mask of another size stretches over the picture; base64 round-trips its length
  const small = C.newFix(2, 2);
  C.stampFix(small, 1, 1, 3, "erase", 0);
  const big = new Uint8ClampedArray(orig);
  C.applyFix(big, orig, small, w, h);
  assert.equal(big[3], 0);
  assert.equal(atob(C.fixToBase64(fix)).length, w * h * 2);
}
console.log("brush touch-ups ok");

// ---- range export, dead-air cut, loud moments, markers ----
{
  const base = [mk(1, 0, 10, 0), mk(2, 0, 10, 10)];
  const part = C.rangeClips(base, 4, 14);
  assert.equal(part.length, 2, "two pieces inside 4..14");
  assert.equal(part[0].start, 0); assert.equal(part[0].in, 4); assert.equal(part[0].out, 10);
  assert.equal(part[1].start, 6); assert.equal(part[1].out, 4);
  assert.equal(base.length, 2, "originals not split");
  assert.equal(base[0].out, 10, "originals not trimmed");
  const whole = C.rangeClips(base, 0, 20);
  assert.equal(whole.length, 2);
  assert.equal(C.totalOf(whole), 20);

  // cut 3..5 out of one clip and close the gap
  const one = [mk(1, 0, 10, 0)];
  const next = C.cutRange(one, 3, 5, 2);
  assert.equal(next, 4, "two new ids used");
  assert.equal(one.length, 2);
  assert.equal(C.totalOf(one), 8);
  assert.equal(one[1].start, 3);
  assert.equal(one[1].in, 5);
  // a cut on the very edge of the clip still removes it
  const edge = [mk(1, 0, 10, 0)];
  C.cutRange(edge, 0, 4, 2);
  assert.equal(C.totalOf(edge), 6);
  assert.equal(edge[0].in, 4);
}
{
  const rate = 1000, d = new Float32Array(6 * rate);
  for (let i = 0; i < d.length; i++) d[i] = (i / rate < 1 || i / rate > 4.5) ? 0.5 : 0.001;   // loud, 3.5 s hush, loud
  const s = C.silences(d, rate, { minLen: 0.6, pad: 0.1 });
  assert.equal(s.length, 1);
  assert.ok(Math.abs(s[0].from - 1.1) < 0.05 && Math.abs(s[0].to - 4.4) < 0.05, JSON.stringify(s));
  assert.equal(C.silences(d, rate, { minLen: 5 }).length, 0, "too short for minLen");
  assert.equal(C.silences(new Float32Array(rate), rate).length, 1, "all silent is one stretch");
  assert.equal(C.silences(new Float32Array(0), rate).length, 0, "empty input");
  const spikes = new Float32Array(10 * rate);
  spikes[2 * rate] = 0.9; spikes[2.5 * rate] = 0.9; spikes[7 * rate] = 0.8;
  const loud = C.loudTimes(spikes, rate, { gap: 2 });
  assert.equal(loud.length, 2, "the two spikes 0.5 s apart count once");
  assert.deepEqual(C.loudTimes(new Float32Array(rate), rate), [], "silence has no loud moments");
}
{
  const m = [2, 5, 9];
  assert.equal(C.markerStep(m, 5, 1), 9);
  assert.equal(C.markerStep(m, 5, -1), 2);
  assert.equal(C.markerStep(m, 9, 1), null);
  assert.equal(C.markerStep([], 0, 1), null);
}
console.log("range, dead air, markers ok");

// overlapping clips (magnet off): the picked clip wins where they overlap
{
  const A = { id: 1, media: { isRec: true }, in: 0, out: 4, start: 0, speed: 1 }, B = { id: 2, media: { isRec: true }, in: 0, out: 4, start: 2, speed: 1 };
  assert.strictEqual(C.clipAt([A, B], 3).id, 1);
  assert.strictEqual(C.clipAt([A, B], 3, 2).id, 2);
  assert.strictEqual(C.clipAt([A, B], 1, 2).id, 1, "a preferred clip that does not cover t is ignored");
  assert.strictEqual(C.clipAt([A, B], 9, 2), null);
  console.log("overlap pick ok");
}

// mirror / rotate / fades
{
  const rc = (id, a, b, start, extra = {}) => ({ id, in: a, out: b, start, speed: 1, zoom: 1, vol: 100, mute: false, media: { isRec: true, path: "r.mp4" }, ...extra });
  const c = rc(1, 0, 10, 0, { fadeIn: 2, fadeOut: 4 });
  const near2 = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
  near2(C.fadeMul(c, 0), 0); near2(C.fadeMul(c, 1), 0.5); near2(C.fadeMul(c, 5), 1); near2(C.fadeMul(c, 8), 0.5); near2(C.fadeMul(c, 10), 0);
  near2(C.fadeMul(rc(2, 0, 10, 0), 0), 1);                                    // no fades: untouched
  const sp = rc(3, 0, 10, 0, { speed: 2, fadeOut: 2 });                       // 5 s on the timeline
  near2(C.fadeMul(sp, 4), 0.5);
  // export plan carries the settings, with the part's offset inside the clip
  const plan = C.exportPlan([rc(4, 0, 6, 0, { flipH: true, rot: 90, fadeIn: 1, fadeOut: 1 })]);
  assert.deepStrictEqual(plan.sections[0].edit, { flip_h: true, flip_v: false, rot: 90, fade_in: 1, fade_out: 1, fade_total: 6, fade_off: 0 });
  assert.ok(!C.exportPlan([rc(5, 0, 6, 0)]).sections[0].edit, "plain clip: no edit block");
  // added videos carry their own mirror, turn and fades
  const imp2 = { id: 6, in: 0, out: 2, start: 6, speed: 1, vol: 100, fit: "fill", flipH: true, fadeOut: 1, media: { path: "x.mp4", info: { has_audio: true } } };
  const ip = C.exportPlan([rc(7, 0, 6, 0), imp2]);
  assert.ok(ip.ok);
  assert.deepStrictEqual(ip.extras[0].edit, { flip_h: true, flip_v: false, rot: 0, fade_in: 0, fade_out: 1, fade_off: 0, fade_total: 2 });
  assert.ok(!C.exportPlan([rc(7, 0, 6, 0), { ...imp2, flipH: false, fadeOut: 0 }]).extras[0].edit, "plain added video: no edit block");
  // a cut keeps the fade-in on the left piece and the fade-out on the right one
  const cs2 = [rc(8, 0, 10, 0, { fadeIn: 1, fadeOut: 1 })];
  const [lft, rgt] = C.split(cs2, 5, 9);
  assert.ok(lft.fadeIn === 1 && !lft.fadeOut && rgt.fadeOut === 1 && !rgt.fadeIn);
  console.log("orient/fade ok");
}

// fades stay inside a shortened clip
{
  const c = { id: 1, in: 0, out: 10, start: 0, speed: 1, media: { isRec: true }, fadeIn: 5, fadeOut: 4 };
  C.trimRight(c, 3);
  assert.ok((c.fadeIn || 0) + (c.fadeOut || 0) <= 3 + 1e-9, JSON.stringify(c));
  const d = { id: 2, in: 0, out: 10, start: 0, speed: 1, media: { isRec: true }, fadeIn: 5 };
  const [l] = C.split([d], 2, 9);
  assert.ok(l.fadeIn <= 2);
  const fz = C.exportPlan([{ id: 3, in: 0, out: 2, start: 0, speed: 1, freeze: true, fz: 1, flipV: true, media: { isRec: true, path: "r.mp4" } }]);
  assert.ok(fz.ok && fz.sections[0].edit.flip_v, "freeze clip keeps its mirror");
  console.log("fade clamp ok");
}

// snap hysteresis: holds the pin until 1.5x the range away
{
  const m1 = C.magnet([10], [10.2], 0, 0.3, 0);               // in range: snaps
  assert.strictEqual(m1.at, 10);
  const m2 = C.magnet([10], [10.4], 0, 0.3, 0, 0.3, 10);      // out of range 0.3 but inside 0.45 while held: stays
  assert.strictEqual(m2.at, 10);
  const m3 = C.magnet([10], [10.5], 0, 0.3, 0, 0.3, 10);      // past 1.5x: released, no pull
  assert.strictEqual(m3.at, null); assert.strictEqual(m3.d, 0);
  const m4 = C.magnet([10], [10.4], 0, 0.3, 0);               // not held: not snapped
  assert.strictEqual(m4.at, null);
  console.log("hysteresis ok");
}

// bezier speed curve
{
  const near = (a, b, m = "") => assert.ok(Math.abs(a - b) < 1e-3, `${m} ${a} != ${b}`);
  near(C.bezier(0.42, 0, 0.58, 1, 0), 0); near(C.bezier(0.42, 0, 0.58, 1, 1), 1); near(C.bezier(0.42, 0, 0.58, 1, 0.5), 0.5, "symmetric");
  assert.ok(C.bezier(...C.BEZIERS.in, 0.25) < 0.25, "ease in starts slow");
  assert.ok(C.bezier(...C.BEZIERS.out, 0.25) > 0.25, "ease out starts fast");
  const c = { id: 1, in: 0, out: 10, start: 0, speed: 1, zoom: 1, media: { isRec: true }, auto: { speed: [{ s: 0, v: 1 }, { s: 10, v: 4, bz: [0.9, 0, 0.1, 1] }], zoom: [] } };
  const plainMid = C.speedAt({ ...c, auto: { speed: [{ s: 0, v: 1 }, { s: 10, v: 4 }], zoom: [] } }, 2);
  assert.ok(C.speedAt(c, 2) < plainMid, "a sharp curve lingers near the start value");
  near(C.speedAt(c, 0), 1); near(C.speedAt(c, 10), 4); near(C.speedAt(c, 5), 2, "log-space midpoint of a symmetric curve");
  // moving a point keeps its curve; the export pieces follow the curve
  const i = C.setPoint(c, "speed", 9, 4, 1);
  assert.deepStrictEqual(c.auto.speed[i].bz, [0.9, 0, 0.1, 1]);
  const pieces = C.autoPieces(c);
  assert.ok(pieces.length > 2 && pieces[0].speed < pieces[pieces.length - 1].speed);
  assert.strictEqual(C.cleanBz([2, 0, 0, NaN]), null);
  console.log("bezier ok");
}

// auto markers
{
  assert.deepStrictEqual(C.mergeMarks([], []), []);
  assert.deepStrictEqual(C.mergeMarks([5], [1, 5.2, 9]), [1, 5, 9], "near an existing mark is skipped");
  assert.deepStrictEqual(C.mergeMarks([2], [2]), [2], "running it twice adds nothing");
  console.log("auto marks ok");
}

// auto-censor word finder
{
  const cap = (id, start, end, text) => ({ id, kind: "text", cap: true, start, end, text });
  assert.deepStrictEqual(C.foulHits([], C.FOUL_DEFAULT), [], "no captions, no hits");
  assert.deepStrictEqual(C.foulHits([cap(1, 0, 4, "hello there friend")], C.FOUL_DEFAULT), [], "clean text has no hits");
  const h = C.foulHits([cap(1, 10, 14, "oh shit, that was close")], C.FOUL_DEFAULT, 0);
  assert.strictEqual(h.length, 1); assert.strictEqual(h[0].word, "shit"); assert.ok(h[0].start >= 10 && h[0].end <= 14 && h[0].end > h[0].start);
  assert.strictEqual(C.foulHits([cap(1, 0, 3, "fucking hell")], ["fuck"]).length, 1, "a stem matches longer forms");
  assert.strictEqual(C.foulHits([cap(1, 0, 3, "classic assist")], ["ass"]).length, 0, "a short entry needs a whole word");
  assert.strictEqual(C.foulHits([cap(1, 0, 3, "ass hat")], ["ass"]).length, 1);
  assert.strictEqual(C.foulHits([{ ...cap(1, 0, 3, "shit"), cap: false }], C.FOUL_DEFAULT).length, 0, "only captions are scanned");
  assert.strictEqual(C.foulHits([cap(1, 0, 2, "shit shit")], ["shit"], 0.2).length, 1, "touching hits merge");
  console.log("foul hits ok");
}

// font picker order and search
{
  const F = [["Segoe UI", "Clean"], ["Impact", "Meme"], ["Georgia", "Classy"]];
  assert.deepStrictEqual(C.fontList(F, [], "").map((x) => x[0]), ["Segoe UI", "Impact", "Georgia"], "no favourites keeps the order");
  assert.deepStrictEqual(C.fontList(F, ["Georgia"], "").map((x) => x[0]), ["Georgia", "Segoe UI", "Impact"], "favourites first");
  assert.deepStrictEqual(C.fontList(F, ["Georgia"], "me").map((x) => x[0]), ["Impact"], "search matches the label (Meme)");
  assert.deepStrictEqual(C.fontList(F, [], "zzz"), [], "nothing matches");
  assert.deepStrictEqual(C.fontList(F, ["Gone"], "GEO").map((x) => x[0]), ["Georgia"], "a stale favourite is harmless; search ignores case");
  console.log("font list ok");
}

// keyframes
{
  assert.deepStrictEqual(C.kfAt([], 1), C.KF_REST, "no keys = the item's own look");
  assert.deepStrictEqual(C.kfAt(undefined, 1), C.KF_REST);
  let kf = C.kfSet([], 1, { op: 0 });
  assert.strictEqual(kf.length, 1);
  kf = C.kfSet(kf, 3, { op: 1, sc: 2, e: "linear" });
  assert.strictEqual(C.kfAt(kf, 0).op, 0, "held before the first key");
  assert.strictEqual(C.kfAt(kf, 9).sc, 2, "held after the last key");
  assert.ok(Math.abs(C.kfAt(kf, 2).op - 0.5) < 1e-9, "linear middle");
  assert.ok(Math.abs(C.kfAt(kf, 2).sc - Math.SQRT2) < 1e-9, "scale grows evenly (log space)");
  assert.strictEqual(C.kfSet(kf, 3.02, { op: 0.3 }).length, 2, "a key within the gap is replaced");
  assert.strictEqual(C.kfSet(kf, 3.02, { op: 0.3 })[1].op, 0.3);
  assert.strictEqual(C.kfDel(kf, 0).length, 1);
  assert.strictEqual(C.kfDel(kf, 7).length, 2, "deleting a missing key changes nothing");
  assert.ok(Number.isFinite(C.kfAt([{ t: 1, op: 0.2 }, { t: 1, op: 0.9 }, { t: 2, op: 0 }], 1.5).op), "two keys at the same time do not divide by zero");
  const far = C.kfLook([{ t: 0, z: 1 }], 0), near = C.kfLook([{ t: 0, z: -1 }], 0);
  assert.ok(far.sc < 1 && near.sc > 1, "further away is smaller, closer is bigger");
  assert.ok(C.kfLook([{ t: 0, ry: Math.PI / 3 }], 0).sx < 0.6, "tilt squeezes the width");
  assert.ok(C.kfLook([{ t: 0, ry: Math.PI / 2 }], 0).sx > 0, "a full side-on tilt never reaches zero");
  console.log("keyframes ok");
}

// linked sound follows its clip
{
  const clips = [{ id: 7, start: 5 }];
  const items = [{ id: 1, start: 5, end: 9, lkClip: 7, lkStart: 5 }, { id: 2, start: 5, end: 9 }];
  C.syncLinks(items, clips);
  assert.deepStrictEqual([items[0].start, items[0].end], [5, 9], "clip did not move: nothing moves");
  clips[0].start = 8;
  C.syncLinks(items, clips);
  assert.deepStrictEqual([items[0].start, items[0].end, items[0].lkStart], [8, 12, 8], "linked sound moves with its clip");
  assert.deepStrictEqual([items[1].start, items[1].end], [5, 9], "unlinked sound stays");
  clips[0].start = 0; items[0].start = 1; items[0].end = 5; items[0].lkStart = 8;
  C.syncLinks(items, clips);
  assert.strictEqual(items[0].start, 0, "never before the start");
  C.syncLinks(items, []);
  assert.strictEqual(items[0].lkClip, undefined, "clip gone: link dropped");
  console.log("links ok");
}

// caption tidy, script import, animation search
{
  assert.strictEqual(C.wrapLines("one two three four five", 9), "one two\nthree\nfour five");
  assert.strictEqual(C.wrapLines("a b c d e", 0, 2), "a b\nc d\ne");
  assert.strictEqual(C.wrapLines("short", 0, 0), "short", "no limits: one line");
  assert.strictEqual(C.wrapLines("supercalifragilistic hi", 5), "supercalifragilistic\nhi", "long word keeps its own line");
  assert.strictEqual(C.wrapLines("a\nb  c", 0, 0), "a b c", "breaks are re-flowed");
  assert.strictEqual(C.wrapLines("", 5, 2), "", "empty");
  assert.deepStrictEqual(C.alignScript(["x y", "z"], "hello big wide world"), ["hello big", "wide world"], "last caption takes the rest");
  assert.deepStrictEqual(C.alignScript(["a b", "c d", "e"], "one two"), ["one two", "c d", "e"], "script runs out: keep old text");
  assert.deepStrictEqual(C.alignScript(["a"], ""), ["a"], "empty script changes nothing");
  const L = [["fade", "Fade"], ["slideL", "Slide from left"], ["pop", "Pop"]];
  assert.deepStrictEqual(C.animFilter(L, ["pop"], "").map((x) => x[0]), ["pop", "fade", "slideL"], "favourites first");
  assert.deepStrictEqual(C.animFilter(L, [], "SLIDE").map((x) => x[0]), ["slideL"], "search is case-blind");
  assert.deepStrictEqual(C.animFilter(L, [], "zzz"), [], "no match");
  assert.strictEqual(C.animOutFor("slideL"), "slideR");
  assert.strictEqual(C.animOutFor("none"), "");
  console.log("captions tidy ok");
}

// keyframes follow a clip split
{
  const kf = [{ t: 0, op: 1 }, { t: 4, op: 0, e: "linear" }];
  const k = C.kfSplit(kf, 1);
  assert.strictEqual(k.left.length, 2); assert.strictEqual(k.left[1].t, 1); assert.ok(Math.abs(k.left[1].op - 0.75) < 1e-9, "left ends on the cut value");
  assert.strictEqual(k.right[0].t, 0); assert.ok(Math.abs(k.right[0].op - 0.75) < 1e-9, "right starts on it");
  assert.strictEqual(k.right[1].t, 3, "later keys shift left");
  assert.deepStrictEqual(C.kfSplit(undefined, 1), { left: [], right: [] }, "no keys: nothing");
  const cl = [{ id: 1, start: 0, in: 0, out: 4, speed: 1, vols: [], kf: [{ t: 0, op: 1 }, { t: 4, op: 0, e: "linear" }] }];
  const parts = C.split(cl, 1, 2);
  assert.ok(parts && parts[0].kf.length === 2 && parts[1].kf.length === 2, "split carries the keys to both halves");
  console.log("kf split ok");
}

// volume points
{
  assert.strictEqual(C.volAt(undefined, 3), 1, "off state: steady");
  assert.strictEqual(C.volAt([], 3), 1);
  const vk = [{ t: 2, v: 100 }, { t: 4, v: 0 }];
  assert.strictEqual(C.volAt(vk, 0), 1, "held before");
  assert.strictEqual(C.volAt(vk, 3), 0.5, "glides");
  assert.strictEqual(C.volAt(vk, 9), 0, "held after");
  assert.strictEqual(C.volAt([{ t: 1, v: 150 }], 5), 1.5, "one point holds everywhere");
  console.log("vol points ok");
}

// a link keeps its owed offset when the move was clamped at 0
{
  const items = [{ start: 1, end: 3, lkClip: 1, lkStart: 5 }], clips = [{ id: 1, start: 0 }];
  C.syncLinks(items, clips);
  assert.strictEqual(items[0].start, 0); assert.strictEqual(items[0].lkStart, 4, "4 s still owed");
  clips[0].start = 5; C.syncLinks(items, clips);
  assert.strictEqual(items[0].start, 1, "back where it was");
  console.log("link clamp ok");
}

// names and "when" text
{
  const now = new Date(2026, 11, 12, 22, 0, 0).getTime(), at = (d, h, m) => new Date(2026, 11, d, h, m).getTime();
  assert.strictEqual(C.relTime(now, now - 10e3), "just now");
  assert.strictEqual(C.relTime(now, now - 5 * 60e3), "5 min ago");
  assert.strictEqual(C.relTime(now, at(12, 19, 0)), "3 h ago");
  assert.strictEqual(C.relTime(now, at(11, 21, 41)), "Yesterday 9:41 pm");
  assert.strictEqual(C.relTime(now, at(9, 0, 5)), "Wed 12:05 am");
  assert.strictEqual(C.relTime(now, at(1, 9, 5)), "1 Dec, 9:05 am");
  assert.strictEqual(C.relTime(now, new Date(2025, 2, 3, 14, 30).getTime()), "3 Mar 2025, 2:30 pm");
  assert.strictEqual(C.relTime(new Date(2026, 11, 12, 0, 10).getTime(), new Date(2026, 11, 11, 23, 50).getTime()), "Yesterday 11:50 pm", "20 min ago across midnight is yesterday by date");
  assert.strictEqual(C.exactTime(at(12, 21, 41)), "Sat 12 Dec 2026, 9:41 pm");
  assert.deepStrictEqual([now, at(11, 8, 0), at(8, 8, 0), at(2, 8, 0), new Date(2026, 9, 5).getTime()].map((t) => C.dayGroup(now, t)), ["Today", "Yesterday", "This week", "Earlier this month", "Oct 2026"]);
  assert.strictEqual(C.niceName("Roblox 2026-12-12 21-41-05"), "Roblox · 12 Dec, 9:41 pm");
  assert.strictEqual(C.niceName("Roblox 2026-12-12 21-41-05 (edit)"), "Roblox · 12 Dec, 9:41 pm (edit)");
  assert.strictEqual(C.niceName("my best clutch"), "my best clutch", "typed names untouched");
  assert.strictEqual(C.niceName("2026-12-12 21-41-05"), "2026-12-12 21-41-05", "no game: untouched");
  assert.strictEqual(C.niceName(""), "");
  console.log("names ok");
}

{ // auto-reframe: motion centre, camera-operator path, lookup
  const w = 8, h = 4, a = new Uint8Array(w * h), b = new Uint8Array(w * h);
  assert.strictEqual(C.motionCentroid(a, b, w, h), null, "still picture: no action");
  b[1 * w + 6] = 200; b[2 * w + 6] = 200;
  const m = C.motionCentroid(a, b, w, h);
  assert.ok(Math.abs(m.x - 6.5 / 8) < 1e-9 && Math.abs(m.y - 0.5) < 1e-9, "centre of the changed pixels");
  const still = Array.from({ length: 20 }, (_, i) => ({ t: i * 0.25, x: 0.5, y: 0.5 }));
  const flat = C.reframePath(still, 0.3, 1);
  assert.ok(flat.every((p) => Math.abs(p[1] - 0.35) < 1e-9), "action stays centred: frame never moves");
  const run = Array.from({ length: 40 }, (_, i) => ({ t: i * 0.25, x: 0.2 + i * 0.015, y: 0.5 }));
  const pth = C.reframePath(run, 0.3, 1);
  assert.ok(pth[pth.length - 1][1] > pth[0][1] + 0.2, "frame follows the action to the right");
  assert.ok(pth.every((p) => p[1] >= 0 && p[1] <= 0.7 + 1e-9), "frame stays inside the picture");
  assert.ok(pth.length < run.length, "straight runs are simplified");
  const lost = C.reframePath([{ t: 0, x: 0.8, y: 0.5 }, { t: 1, x: null }, { t: 2, x: null }], 0.3, 1);
  assert.ok(lost.every((p) => Math.abs(p[1] - 0.65) < 1e-9), "action lost: frame holds its place");
  assert.deepStrictEqual(C.pathAt([], 1), null, "off state: no path");
  assert.deepStrictEqual(C.pathAt([[0, 0, 0], [2, 0.4, 0.2]], 1), [0.2, 0.1], "halfway");
  assert.deepStrictEqual(C.pathAt([[1, 0.1, 0], [2, 0.4, 0]], 5), [0.4, 0], "holds after the last point");
  console.log("reframe ok");
}

{
  const C = require("./clips.js");
  const rest = C.camAt([], 3);
  assert.deepStrictEqual(rest, C.CAM_REST, "no keys: rest view");
  assert.strictEqual(C.camCss(rest, 1280, 720), "", "off state: no transform at all");
  assert.deepStrictEqual(C.camSamples({ on: false, kf: [{ t: 0, zoom: 2 }] }, 0, 5), [], "camera off: nothing sent to the export");
  assert.deepStrictEqual(C.camSamples({ on: true, kf: [] }, 0, 5), [], "no keys: nothing sent");
  assert.deepStrictEqual(C.camSamples({ on: true, kf: [{ t: 1, fov: 3 }] }, 0, 5), [], "only the field of view set: rest view, nothing sent");
  const kf = C.camSet(C.camSet([], 0, { zoom: 1 }), 4, { zoom: 2, yaw: 20, x: 0.1 });
  assert.strictEqual(kf.length, 2, "two keys");
  assert.ok(Math.abs(C.camAt(kf, 2).zoom - Math.SQRT2) < 0.08 || C.camAt(kf, 2).zoom > 1.3, "zoom glides between keys");
  assert.strictEqual(C.camAt(kf, 9).yaw, 20, "held after the last key");
  assert.strictEqual(C.camAt(C.camSet([], 0, { zoom: 99, pitch: 500 }), 0).zoom, 8, "zoom is clamped");
  assert.strictEqual(C.camAt(C.camSet([], 0, { pitch: 500 }), 0).pitch, 75, "tilt is clamped");
  const rows = C.camSamples({ on: true, kf }, 1, 4);
  assert.strictEqual(rows[0][0], 0, "export times start at the range start");
  assert.ok(rows[rows.length - 1][0] === 3 && rows.length > 10, "sampled across the range");
  const mid = C.camProject({ ...C.CAM_REST }, 1280, 720, 0.5, 0.5);
  assert.deepStrictEqual(mid.map(Math.round), [640, 360], "rest: centre stays put");
  const z = C.camProject({ ...C.CAM_REST, zoom: 2 }, 1280, 720, 1, 1);
  assert.deepStrictEqual(z.map(Math.round), [1920, 1080], "2x zoom pushes the corner out");
  const roll = C.camProject({ ...C.CAM_REST, roll: 90 }, 1000, 1000, 1, 0.5);
  assert.deepStrictEqual(roll.map(Math.round), [500, 1000], "a quarter turn takes the right edge to the bottom");
  const yaw = C.camProject({ ...C.CAM_REST, yaw: 40 }, 1000, 1000, 0, 0.5), yawR = C.camProject({ ...C.CAM_REST, yaw: 40 }, 1000, 1000, 1, 0.5);
  assert.ok(Math.abs(yaw[1] - 500) < 1e-6 && yaw[0] !== 0 && yawR[0] - yaw[0] < 1000, "yaw narrows the picture and keeps the middle row");
  const wild = { ...C.CAM_REST, zoom: 4, yaw: 75, fov: 0.4 }, safe = C.camSafe(wild, 9 / 16);
  assert.ok(safe.yaw < 75 && safe.yaw > 0, "a tilt that would pass the camera is cut back");
  assert.strictEqual(C.camSafe({ ...C.CAM_REST, yaw: 14 }, 9 / 16).yaw, 14, "a normal tilt is untouched");
  assert.ok(C.camProject(wild, 1000, 562, 1, 0.5).every(Number.isFinite), "no corner lands at infinity");
  console.log("camera ok");
}

// quick crop: times typed and shown, edges held apart and inside the clip
{
  assert.deepStrictEqual([0, 9.96, 65.42, 3600].map(C.fmtCut), ["0:00.0", "0:10.0", "1:05.4", "60:00.0"]);
  assert.deepStrictEqual(["1:05.4", " 65.4 ", "0:30", "1:02:03", "7,5"].map(C.parseCut), [65.4, 65.4, 30, 3723, 7.5]);
  for (const bad of ["", "abc", "1:", "-3", "1:2:3:4", "1.5:00"]) assert.ok(Number.isNaN(C.parseCut(bad)), bad);
  const cut = { start: 2, end: 8 };
  assert.deepStrictEqual(C.moveCut(cut, "start", 5, 10), { start: 5, end: 8 });
  assert.deepStrictEqual(C.moveCut(cut, "start", 9, 10), { start: 7.5, end: 8 });
  assert.deepStrictEqual(C.moveCut(cut, "start", -4, 10), { start: 0, end: 8 });
  assert.deepStrictEqual(C.moveCut(cut, "end", 1, 10), { start: 2, end: 2.5 });
  assert.deepStrictEqual(C.moveCut(cut, "end", 99, 10), { start: 2, end: 10 });
  console.log("quick crop ok");
}

{ // zoom blocks: each has its own way in and out, and moving one moves when the zoom happens
  const clip = (regions, extra = {}) => { const c = { id: 1, in: 0, out: 10, start: 0, speed: 1, zoom: 1, vol: 100, media: { isRec: true, path: "r.mp4" }, regions, ...extra }; C.applyRegions(c); return c; };
  const block = (s, e, zoom, more = {}) => ({ s, e, zoom, x: 0.5, y: 0.5, ...more });
  const zooms = (c, ts) => ts.map((t) => +C.zoomAt(c, t).toFixed(2));
  const c = clip([block(3, 6, 2, { tin: 1, tout: 0 })]);
  assert.strictEqual(C.regionRamps(c, 0).in, 1); assert.strictEqual(C.regionRamps(c, 0).out, 0);
  assert.ok(C.zoomAt(c, 2.5) > 1 && C.zoomAt(c, 2.5) < 2, "halfway there half a second before the block");
  assert.deepStrictEqual(zooms(c, [1.9, 3.1, 5.9, 6.1]), [1, 2, 2, 1], "out 0 is a cut");
  C.setRegion(c, 0, { s: 5, e: 8 });
  assert.deepStrictEqual(zooms(c, [3.9, 5.1, 7.9, 8.1]), [1, 2, 2, 1], "moved block: the zoom moved with it");
  const keys = C.exportPlan([c]).sections[0].zoom_keys;
  assert.ok(keys.every((k) => k[0] >= 0 && k[0] <= 10));
  assert.ok(keys.filter((k) => k[1] > 1.01).every((k) => k[0] > 4 && k[0] <= 8.01), "the saved video zooms at the moved time");
  C.setRegion(c, 0, { tin: null, tout: null });
  assert.ok(C.regionRamps(c, 0).out > 0, "back to the clip's own move");
  C.setRegion(c, 0, { tin: 0 }); C.setZoomMove(c, 0.4);
  assert.ok(c.regions[0].tin == null, "one speed for all clears the block's own");
  console.log("zoom block transitions ok");
}

{ // everything on a clip reaches the saved video: freezes and added videos too
  const rec = { id: 1, in: 0, out: 4, start: 0, speed: 1, zoom: 1, vol: 100, media: { isRec: true, path: "r.mp4" } };
  const line = { zoom: [{ s: 0, v: 1 }, { s: 2, v: 2 }] };
  const fx = (c, at, dur) => [[at, 1], [at + dur, 0]];
  const added = { id: 2, in: 0, out: 4, start: 5, speed: 1, zoom: 1, vol: 100, fit: "fit", auto: line, look: undefined, media: { path: "x.mp4", info: { has_audio: true } } };
  const p = C.exportPlan([rec, added], fx);
  assert.strictEqual(p.extras.length, 1);
  assert.strictEqual(p.extras[0].start, 1);
  assert.ok(p.extras[0].zoom_keys.length >= 2 && p.extras[0].zoom_keys.at(-1)[1] === 2, "added video keeps its zoom line");
  assert.ok(p.extras[0].fx.keys.length, "and its animations");
  const sped = C.exportPlan([rec, { ...added, auto: { speed: [{ s: 0, v: 1 }, { s: 4, v: 2 }] } }]).extras;
  assert.ok(sped.length > 1, "a speed line cuts it into steady pieces");
  for (let i = 1; i < sped.length; i++) assert.ok(Math.abs(sped[i].start - sped[i - 1].start - sped[i - 1].dur / sped[i - 1].speed) < 1e-6, "pieces follow each other");
  const back = C.exportPlan([rec, { ...added, auto: null, rev: true, out: 10 }]).extras;
  assert.ok(back.every((e) => e.reverse) && back[0].offset > back.at(-1).offset, "backwards: last part first");
  const still = { ...rec, id: 3, in: 0, out: 3, start: 4, fz: 2, freeze: true, zoom: 1.5, flipH: true };
  const f = C.exportPlan([rec, still], fx).sections[1];
  assert.deepStrictEqual([f.start, f.end, f.freeze, f.zoom, f.volume, f.edit.flip_h], [2, 5, true, 1.5, 0, true]);
  assert.ok(f.fx.keys.length, "a freeze keeps its animations");
  assert.ok(C.exportPlan([rec, { ...still, auto: line }]).sections[1].zoom_keys.length >= 2, "and a moving zoom");
  console.log("nothing missed in export ok");
}

{ // fonts in sections, and saved text styles
  const sets = [["Yours", [["font Mine.ttf", "Mine"]]], ["Gaming", [["Anton", "Big caption"], ["Bangers", "Comic"]]], ["Windows", [["Impact", "Meme"]]]];
  const show = (...a) => C.fontGroups(sets, ...a).map((g) => [g.title, ...g.rows.map((r) => r[0])]);
  assert.deepStrictEqual(show([], []), [["Yours", "font Mine.ttf"], ["Gaming", "Anton", "Bangers"], ["Windows", "Impact"]]);
  assert.deepStrictEqual(show(["Impact"], ["Bangers", "gone"]), [["Recent", "Bangers"], ["Favourites", "Impact"], ["Yours", "font Mine.ttf"], ["Gaming", "Anton", "Bangers"]]);
  assert.deepStrictEqual(show([], ["Anton"], " COMIC "), [["Gaming", "Bangers"]], "search also looks at what a font is for");
  assert.deepStrictEqual(show([], [], "zzz"), []);
  assert.deepStrictEqual(C.recentWith(["a", "b", "c", "d", "e"], "c"), ["c", "a", "b", "d", "e"]);
  assert.deepStrictEqual(C.recentWith(["a", "b", "c", "d", "e"], "f"), ["f", "a", "b", "c", "d"]);

  const st = C.textStyleOf({ font: "Anton", color: "#FFE14D", text: "hi", start: 3, x: 0.1 });
  assert.strictEqual(st.font, "Anton"); assert.strictEqual(st.outline, false); assert.strictEqual(st.size, 0.075);
  assert.ok(!("text" in st) && !("x" in st) && !("start" in st), "a style is only the look");
  let list = C.putStyle([], " Mine ", st);
  assert.deepStrictEqual(list.map((s) => s.name), ["Mine"]);
  list = C.putStyle(C.putStyle(list, "", st), "mine", { ...st, font: "VT323" });
  assert.deepStrictEqual(list.map((s) => [s.name, s.st.font]), [["mine", "VT323"], ["Style 2", "Anton"]], "same name replaces");
  assert.strictEqual(C.putStyle(Array.from({ length: C.MAX_STYLES }, (_, i) => ({ name: "s" + i, st })), "one more", st), null);
  assert.deepStrictEqual(C.readStyles(JSON.parse(JSON.stringify(list))), list, "survives being saved");
  assert.deepStrictEqual(C.readStyles("junk"), []);
  assert.deepStrictEqual(C.readStyles([null, { name: "x" }, { name: "ok", st: { size: "big", bg: "#112233" } }]).map((s) => [s.name, s.st.size, s.st.bg]), [["ok", 0.075, "#112233"]]);
  const evil = 'a";position:fixed;x:"';
  assert.deepStrictEqual(C.readStyles([{ name: "x", st: { font: evil, color: evil, outlineColor: "red;top:0", bg: "url(x)" } }])[0].st, C.textStyleOf({}), "nothing but plain names and colours gets into a button's CSS");
  assert.strictEqual(C.readStyles([{ name: "x", st: { font: "font Bebas Neue 2.ttf", bg: "rgba(0, 0, 0, 0.6)" } }])[0].st.font, "font Bebas Neue 2.ttf");
  console.log("fonts and text styles ok");
}
