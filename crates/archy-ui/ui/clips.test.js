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
assert.ok(p2.ok); assert.strictEqual(p2.extras[0].start, 2); assert.strictEqual(p2.extras[1].start, 0);
assert.strictEqual(p2.extras[0].offset, 1); assert.strictEqual(p2.extras[0].dur, 2);
assert.ok(!C.exportPlan([imp(1, 0, 2, 0)]).ok);                                 // no recording
const pg = C.exportPlan([rec(1, 0, 4, 2), rec(2, 4, 8, 7)]);                    // gaps allowed: before first and between
assert.ok(pg.ok); assert.deepStrictEqual(pg.sections.map((s) => s.gap), [2, 1]);
assert.deepStrictEqual(p1.sections.map((s) => s.gap), [0, 0]);                  // touching clips: no gap
assert.ok(!C.exportPlan([imp(1, 0, 2, 0), rec(2, 0, 4, 2)]).ok);                // import first
assert.ok(!C.exportPlan([rec(1, 0, 4, 0), imp(2, 0, 2, 4, { speed: 2 })]).ok);  // sped import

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
C.setPoint(au, "speed", 5, 99, 1);                                  // clamped to what the export can do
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
// export: a chart becomes steady pieces that cover the clip once, the gap only on the first
const ra = rec(1, 0, 6, 1); C.setPoint(ra, "zoom", 3, 2);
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
const rc = rec(1, 0, 6, 0); C.setPoint(rc, "zoom", 3, 2);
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
assert.ok(tp.sections.length > 1 && tp.sections.every((q) => q.zoom === 2 && q.zx >= 0 && q.zx <= 1));
assert.ok(tp.sections[0].zx !== tp.sections[tp.sections.length - 1].zx || tp.sections[0].zy !== tp.sections[tp.sections.length - 1].zy);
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
assert.deepStrictEqual(C.exportPlan([lk]).sections[0].look, { bri: 1, con: 1, sat: 0, hue: 30 });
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
  const cuts = C.autoPieces(q).map((p) => +p.start.toFixed(2));
  assert.ok(cuts.includes(29.6), "export has a piece boundary where the quick move starts");
  const steps = C.autoPieces(q).filter((p) => p.start >= 29.6 && p.end <= 30.0001).length;
  assert.ok(steps >= 4, "the quick move is cut fine enough to look smooth");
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
  // export follows: zoom 2 in the stay, steady piece there
  const pieces = C.autoPieces(c);
  const inStay = pieces.find((p) => p.start <= g1.s + 0.1 && p.end >= g1.s + 0.1 && p.zoom === 2);
  assert.ok(inStay, "an exported piece sits inside the stay at full zoom");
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
