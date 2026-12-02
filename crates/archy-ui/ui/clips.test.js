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
ar.auto.zoom[1].v = 3.5; assert.strictEqual(al.auto.zoom[1].v, 2);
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

console.log("clips ok");
