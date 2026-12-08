//! Follows a thing the user boxed on one frame, through the rest of the clip.
//!
//! FFmpeg hands over small grey frames (240 px wide, 12 a second); the box
//! from the chosen frame is matched against each next frame with normalised
//! cross-correlation (coarse search first, then a fine one around the best
//! spot), forward and backward from that frame. When the match gets too weak
//! the track stops there ("lost") and the user can fix it by hand.
//! Nothing here runs unless the user presses Track.

use std::io::Read;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};

/// Set by `cancel_track`; checked between frames.
pub static CANCEL: AtomicBool = AtomicBool::new(false);

/// Narrowest and widest grey frames the matching runs on (a small box gets a wider picture).
const WIDTH_MIN: usize = 240;
const WIDTH_MAX: usize = 720;
/// The longest side the box should have, in pixels, for the matching to have something to hold on to.
const BOX_PX: f64 = 48.0;
/// Memory the decoded frames may take (bytes); the reach each side of the anchor shrinks to fit.
const FRAME_BUDGET: usize = 400_000_000;
/// Frames a second that the matching sees (the page fills in between).
const FPS: f64 = 12.0;
/// Seconds each side of the chosen frame (bounds the memory used).
const REACH: f64 = 120.0;
/// Below this correlation the thing counts as lost.
const LOST_BELOW: f32 = 0.45;
/// How far it may move between two matched frames, as a share of the width.
const MAX_STEP: f64 = 0.12;
/// A match this good ends the search early (no need to try the first template).
const REFRESH_ABOVE: f32 = 0.85;
/// A match at least this good refreshes the template to the current look.
const REFRESH_FROM: f32 = 0.6;
/// Frames the thing may be hidden before it counts as lost (about a second).
const GRACE: usize = 12;
/// A box with less brightness change than this has nothing to lock onto.
const MIN_DETAIL: f32 = 4.0;

#[derive(Clone)]
pub struct Gray {
    pub w: usize,
    pub h: usize,
    pub px: Vec<u8>,
}

/// The box, in fractions of the picture (top-left corner plus size).
#[derive(Clone, Copy, serde::Deserialize)]
pub struct BoxFrac {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// A point of the path: media time and the box centre in picture fractions.
#[derive(Clone, Copy, serde::Serialize, PartialEq, Debug)]
pub struct Pt {
    pub s: f64,
    pub x: f64,
    pub y: f64,
}

#[derive(serde::Serialize, Default)]
pub struct Tracked {
    pub pts: Vec<Pt>,
    /// Media time where the match was lost going forward / backward, if it was.
    pub lost_after: Option<f64>,
    pub lost_before: Option<f64>,
}

struct Template {
    w: usize,
    h: usize,
    /// Brightness minus its mean.
    v: Vec<f32>,
    norm: f32,
}

fn template(g: &Gray, x: usize, y: usize, w: usize, h: usize) -> Option<Template> {
    if w < 2 || h < 2 || x + w > g.w || y + h > g.h {
        return None;
    }
    let mut v = Vec::with_capacity(w * h);
    for r in 0..h {
        let row = (y + r) * g.w + x;
        v.extend(g.px[row..row + w].iter().map(|&p| p as f32));
    }
    let mean = v.iter().sum::<f32>() / v.len() as f32;
    v.iter_mut().for_each(|p| *p -= mean);
    let norm = v.iter().map(|p| p * p).sum::<f32>().sqrt();
    Some(Template { w, h, v, norm })
}

/// Correlation (-1..1) of the template placed with its corner at (x, y).
fn zncc(g: &Gray, t: &Template, x: usize, y: usize) -> f32 {
    let n = (t.w * t.h) as f32;
    let (mut sum, mut sq, mut dot) = (0f32, 0f32, 0f32);
    for r in 0..t.h {
        let row = &g.px[(y + r) * g.w + x..(y + r) * g.w + x + t.w];
        let tv = &t.v[r * t.w..(r + 1) * t.w];
        for (p, q) in row.iter().zip(tv) {
            let p = *p as f32;
            sum += p;
            sq += p * p;
            dot += p * q;
        }
    }
    let var = sq - sum * sum / n;
    if var <= 1e-3 || t.norm <= 1e-3 {
        return -1.0;
    }
    dot / (var.sqrt() * t.norm)
}

/// The picture shrunk by `f` (averaging each f x f block).
fn shrink(g: &Gray, f: usize) -> Gray {
    if f <= 1 {
        return g.clone();
    }
    let (w, h) = (g.w / f, g.h / f);
    let mut px = Vec::with_capacity(w * h);
    for r in 0..h {
        for c in 0..w {
            let mut s = 0u32;
            for dy in 0..f {
                for dx in 0..f {
                    s += g.px[(r * f + dy) * g.w + c * f + dx] as u32;
                }
            }
            px.push((s / (f * f) as u32) as u8);
        }
    }
    Gray { w, h, px }
}

/// Best corner for the template in `g`, looking within `reach` px of `(cx, cy)`.
fn best(g: &Gray, t: &Template, cx: isize, cy: isize, reach: isize) -> Option<(usize, usize, f32)> {
    let mut top: Option<(usize, usize, f32)> = None;
    let max_x = g.w as isize - t.w as isize;
    let max_y = g.h as isize - t.h as isize;
    for y in (cy - reach).max(0)..=(cy + reach).min(max_y) {
        for x in (cx - reach).max(0)..=(cx + reach).min(max_x) {
            let s = zncc(g, t, x as usize, y as usize);
            if top.map_or(true, |b| s > b.2) {
                top = Some((x as usize, y as usize, s));
            }
        }
    }
    top
}

/// Follows the box from `anchor` through `frames` (in order). Each entry is the
/// box centre in pixels, or `None` once the match was lost (and for the rest).
pub fn follow(anchor: &Gray, b: (usize, usize, usize, usize), frames: &[Gray], cancelled: &dyn Fn() -> bool) -> Result<Vec<Option<(f64, f64)>>, String> {
    let (bx, by, bw, bh) = b;
    let full = template(anchor, bx, by, bw, bh).ok_or("The box is outside the picture.")?;
    if full.norm / ((bw * bh) as f32).sqrt() < MIN_DETAIL {
        return Err("That spot is too plain to follow. Draw the box around something with more detail.".into());
    }
    let f = ((bw.max(bh) + 23) / 24).clamp(1, 8);
    let small_anchor = shrink(anchor, f);
    let coarse0 = template(&small_anchor, bx / f, by / f, (bw / f).max(2), (bh / f).max(2)).ok_or("The box is too small.")?;
    let base_reach = ((anchor.w as f64 * MAX_STEP) as isize).max(f as isize * 2);
    let (mut px, mut py) = (bx, by);
    // The template follows the thing as it turns or changes light; the first
    // one stays as the fallback so it can't drift away for good.
    let mut cur_full = template(anchor, bx, by, bw, bh).ok_or("The box is outside the picture.")?;
    let mut cur_coarse = template(&small_anchor, bx / f, by / f, (bw / f).max(2), (bh / f).max(2)).ok_or("The box is too small.")?;
    let mut out: Vec<Option<(f64, f64)>> = Vec::with_capacity(frames.len());
    let mut misses = 0usize;
    let mut lost = false;
    let centre = |x: usize, y: usize| (x as f64 + bw as f64 / 2.0, y as f64 + bh as f64 / 2.0);
    for g in frames {
        if cancelled() {
            return Err("cancelled".into());
        }
        if lost {
            out.push(None);
            continue;
        }
        let small = shrink(g, f);
        // After a miss the search widens, so a thing that ducked behind
        // something and came out elsewhere is picked up again.
        let reach = base_reach * (1 + misses.min(3) as isize);
        let mut found: Option<(usize, usize, f32)> = None;
        for (fine, coarse) in [(&cur_full, &cur_coarse), (&full, &coarse0)] {
            let rough = best(&small, coarse, (px / f) as isize, (py / f) as isize, (reach / f as isize).max(1));
            let hit = rough.and_then(|(cx, cy, _)| best(g, fine, (cx * f) as isize, (cy * f) as isize, f as isize + 1));
            if let Some(h) = hit {
                if found.map_or(true, |b| h.2 > b.2) {
                    found = Some(h);
                }
            }
            if found.map_or(false, |b| b.2 >= REFRESH_ABOVE) {
                break;
            }
        }
        match found {
            Some((x, y, score)) if score >= LOST_BELOW => {
                px = x;
                py = y;
                misses = 0;
                if score >= REFRESH_FROM {
                    if let (Some(t), Some(c)) = (template(g, x, y, bw, bh), template(&small, x / f, y / f, (bw / f).max(2), (bh / f).max(2))) {
                        cur_full = t;
                        cur_coarse = c;
                    }
                }
                out.push(Some(centre(x, y)));
            }
            _ => {
                misses += 1;
                if misses > GRACE {
                    // Lost for good: the stretch since the first miss is not trusted.
                    let n = out.len();
                    for e in &mut out[n - (misses - 1).min(n)..] {
                        *e = None;
                    }
                    lost = true;
                    out.push(None);
                } else {
                    out.push(Some(centre(px, py)));
                }
            }
        }
    }
    Ok(out)
}

/// Reads grey frames of `[from, from + len)` from the video.
fn decode(path: &std::path::Path, from: f64, len: f64, w: usize, h: usize, cancelled: &dyn Fn() -> bool) -> Result<Vec<Gray>, String> {
    let mut cmd = crate::editor::tool("ffmpeg.exe")?;
    cmd.args(["-v", "error", "-ss", &format!("{from:.3}"), "-t", &format!("{len:.3}"), "-i"])
        .arg(path)
        .args(["-an", "-vf", &format!("fps={FPS},scale={w}:{h},format=gray"), "-f", "rawvideo", "-"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
    crate::editor::tie_to_archy(&child);
    let mut pipe = child.stdout.take().ok_or("no video data")?;
    let mut frames = Vec::new();
    let mut buf = vec![0u8; w * h];
    loop {
        if cancelled() {
            let _ = child.kill();
            let _ = child.wait();
            return Err("cancelled".into());
        }
        match pipe.read_exact(&mut buf) {
            Ok(()) => frames.push(Gray { w, h, px: buf.clone() }),
            Err(_) => break,
        }
    }
    let _ = child.wait();
    Ok(frames)
}

/// The size of the grey frames: wide enough that the box is about BOX_PX across, never narrower than WIDTH_MIN.
fn frame_size(vw: u32, vh: u32, bx: BoxFrac) -> (usize, usize) {
    let side = bx.w.max(bx.h * vh as f64 / vw as f64).max(0.005);
    let width = ((BOX_PX / side).round() as usize).clamp(WIDTH_MIN, WIDTH_MAX) & !1;
    let h = ((width as f64 * vh as f64 / vw as f64).round() as usize).max(8) & !1;
    (width, h)
}

/// Tracks the box drawn at media time `anchor` through `[from, to]` of the video.
pub fn track(path: &std::path::Path, vw: u32, vh: u32, from: f64, to: f64, anchor: f64, bx: BoxFrac, cancelled: &dyn Fn() -> bool) -> Result<Tracked, String> {
    if vw == 0 || vh == 0 {
        return Err("the video has no size".into());
    }
    let (width, h) = frame_size(vw, vh, bx);
    let reach = REACH.min(FRAME_BUDGET as f64 / (width * h) as f64 / FPS / 2.0).max(10.0);
    let lo = from.max(anchor - reach).max(0.0);
    let hi = to.min(anchor + reach).max(anchor);
    let frames = decode(path, lo, hi - lo, width, h, cancelled)?;
    let at = (((anchor - lo) * FPS).round() as usize).min(frames.len().saturating_sub(1));
    if frames.is_empty() {
        return Err("couldn't read that part of the video".into());
    }
    track_frames(&frames, at, lo, bx, cancelled)
}

/// The matching on already-decoded frames; `at` is the anchor frame, `lo` the
/// media time of frame 0.
pub fn track_frames(frames: &[Gray], at: usize, lo: f64, bx: BoxFrac, cancelled: &dyn Fn() -> bool) -> Result<Tracked, String> {
    let (w, h) = (frames[0].w, frames[0].h);
    let px = |v: f64, n: usize| (v * n as f64).round().max(0.0) as usize;
    let b = (px(bx.x, w), px(bx.y, h), px(bx.w, w).max(2), px(bx.h, h).max(2));
    let anchor = &frames[at];
    let after = follow(anchor, b, &frames[at + 1..], cancelled)?;
    let back: Vec<Gray> = frames[..at].iter().rev().cloned().collect();
    let before = follow(anchor, b, &back, cancelled)?;
    let time = |i: usize| lo + i as f64 / FPS;
    let pt = |i: usize, c: (f64, f64)| Pt { s: time(i), x: c.0 / w as f64, y: c.1 / h as f64 };
    let mut out = Tracked::default();
    for (k, c) in before.iter().enumerate().rev() {
        match c {
            Some(c) => out.pts.push(pt(at - 1 - k, *c)),
            None => {}
        }
    }
    out.pts.push(pt(at, (b.0 as f64 + b.2 as f64 / 2.0, b.1 as f64 + b.3 as f64 / 2.0)));
    for (k, c) in after.iter().enumerate() {
        if let Some(c) = c {
            out.pts.push(pt(at + 1 + k, *c));
        }
    }
    out.lost_after = after.iter().position(Option::is_none).map(|k| time(at + 1 + k));
    out.lost_before = before.iter().position(Option::is_none).map(|k| time(at - 1 - k));
    Ok(out)
}

pub fn cancelled() -> bool {
    CANCEL.load(Ordering::Acquire)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic texture.
    fn noise(seed: u32, n: usize) -> Vec<u8> {
        let mut s = seed;
        (0..n)
            .map(|_| {
                s = s.wrapping_mul(1664525).wrapping_add(1013904223);
                (s >> 24) as u8
            })
            .collect()
    }

    const W: usize = 120;
    const H: usize = 68;
    const SQ: usize = 16;

    fn frame(bg: &[u8], sprite: &[u8], pos: Option<(usize, usize)>) -> Gray {
        let mut px = bg.to_vec();
        if let Some((x, y)) = pos {
            for r in 0..SQ {
                for c in 0..SQ {
                    px[(y + r) * W + x + c] = sprite[r * SQ + c];
                }
            }
        }
        Gray { w: W, h: H, px }
    }

    fn never() -> bool {
        false
    }

    fn scene(path: &[Option<(usize, usize)>]) -> Vec<Gray> {
        let bg: Vec<u8> = noise(7, W * H).iter().map(|v| v / 3 + 40).collect();
        let sprite = noise(99, SQ * SQ);
        path.iter().map(|p| frame(&bg, &sprite, *p)).collect()
    }

    #[test]
    fn follows_a_moving_square_both_ways() {
        // moves right 3 px and down 1 px a frame; anchor in the middle
        let path: Vec<_> = (0..20).map(|i| Some((10 + i * 3, 10 + i))).collect();
        let frames = scene(&path);
        let at = 10;
        let (sx, sy) = path[at].unwrap();
        let bx = BoxFrac { x: sx as f64 / W as f64, y: sy as f64 / H as f64, w: SQ as f64 / W as f64, h: SQ as f64 / H as f64 };
        let t = track_frames(&frames, at, 5.0, bx, &never).unwrap();
        assert_eq!(t.pts.len(), 20);
        assert!(t.lost_after.is_none() && t.lost_before.is_none());
        for (i, p) in t.pts.iter().enumerate() {
            let (x, y) = path[i].unwrap();
            let (cx, cy) = (x as f64 + SQ as f64 / 2.0, y as f64 + SQ as f64 / 2.0);
            assert!((p.x * W as f64 - cx).abs() < 1.5, "frame {i}: x {} vs {cx}", p.x * W as f64);
            assert!((p.y * H as f64 - cy).abs() < 1.5, "frame {i}: y {} vs {cy}", p.y * H as f64);
            assert!((p.s - (5.0 + i as f64 / FPS)).abs() < 1e-9);
        }
    }

    #[test]
    fn says_where_it_was_lost() {
        let mut path: Vec<_> = (0..30).map(|i| Some((10 + i * 2, 20))).collect();
        for p in path.iter_mut().skip(8) {
            *p = None; // the thing leaves
        }
        let frames = scene(&path);
        let (sx, sy) = path[0].unwrap();
        let bx = BoxFrac { x: sx as f64 / W as f64, y: sy as f64 / H as f64, w: SQ as f64 / W as f64, h: SQ as f64 / H as f64 };
        let t = track_frames(&frames, 0, 0.0, bx, &never).unwrap();
        assert_eq!(t.pts.len(), 8);
        let lost = t.lost_after.unwrap();
        assert!((lost - 8.0 / FPS).abs() < 1e-9, "{lost}");
        assert!(t.lost_before.is_none());
    }

    #[test]
    fn a_short_hiding_is_bridged_and_the_thing_is_found_again() {
        let mut path: Vec<_> = (0..20).map(|i| Some((10 + i * 2, 20))).collect();
        for p in path.iter_mut().skip(8).take(4) {
            *p = None; // hidden for four frames
        }
        let frames = scene(&path);
        let (sx, sy) = path[0].unwrap();
        let bx = BoxFrac { x: sx as f64 / W as f64, y: sy as f64 / H as f64, w: SQ as f64 / W as f64, h: SQ as f64 / H as f64 };
        let t = track_frames(&frames, 0, 0.0, bx, &never).unwrap();
        assert_eq!(t.pts.len(), 20);
        assert!(t.lost_after.is_none());
        let last = t.pts.last().unwrap();
        assert!((last.x * W as f64 - (10.0 + 19.0 * 2.0 + SQ as f64 / 2.0)).abs() < 1.5);
    }

    #[test]
    fn plain_box_is_refused() {
        let flat = vec![Gray { w: W, h: H, px: vec![128; W * H] }; 3];
        let bx = BoxFrac { x: 0.2, y: 0.2, w: 0.2, h: 0.2 };
        let e = track_frames(&flat, 1, 0.0, bx, &never).err().unwrap();
        assert!(e.contains("too plain"), "{e}");
    }

    #[test]
    fn cancel_stops_it() {
        let frames = scene(&vec![Some((10, 10)); 5]);
        let bx = BoxFrac { x: 10.0 / W as f64, y: 10.0 / H as f64, w: 0.13, h: 0.23 };
        let e = track_frames(&frames, 0, 0.0, bx, &|| true).err().unwrap();
        assert_eq!(e, "cancelled");
    }

    /// Real FFmpeg decode: a textured square slides right at 60 px/s over a busy background; the track must follow it.
    /// Run: cargo test -p archy-ui tracks_a_real_video -- --ignored --nocapture
    #[test]
    #[ignore]
    fn tracks_a_real_video() {
        let work = std::env::temp_dir().join("archy-track-test");
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).unwrap();
        let src = work.join("src.mp4");
        let ok = crate::editor::tool("ffmpeg.exe").unwrap()
            .args(["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=duration=6:size=640x360:rate=30", "-f", "lavfi", "-i", "nullsrc=size=80x80:rate=30,geq=lum='mod(X*X*3+Y*Y*7+X*Y*13,255)':cb=128:cr=128",
                "-filter_complex", "[0:v][1:v]overlay=x='40+60*t':y=140", "-t", "6", "-pix_fmt", "yuv420p"])
            .arg(&src)
            .status()
            .unwrap();
        assert!(ok.success());
        // Box on the square at t = 1 s: x = 100..180 of 640, y = 140..220 of 360.
        let bx = BoxFrac { x: 100.0 / 640.0, y: 140.0 / 360.0, w: 80.0 / 640.0, h: 80.0 / 360.0 };
        let began = std::time::Instant::now();
        let t = track(&src, 640, 360, 0.0, 6.0, 1.0, bx, &never).unwrap();
        println!("tracked {} points in {:?}, lost_after {:?}, lost_before {:?}", t.pts.len(), began.elapsed(), t.lost_after, t.lost_before);
        let at = |s: f64| t.pts.iter().min_by(|a, b| (a.s - s).abs().partial_cmp(&(b.s - s).abs()).unwrap()).unwrap();
        for s in [0.5, 2.0, 4.0] {
            let want = (40.0 + 60.0 * s + 40.0) / 640.0;
            let got = at(s);
            assert!((got.x - want).abs() < 0.04, "at {s}s wanted x {want:.3}, got {:.3}", got.x);
        }
    }
}
