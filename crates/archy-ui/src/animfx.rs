//! Clip animations and transitions in the saved video.
//!
//! The editor samples how each clip's (or text / image's) picture is moved, scaled,
//! turned, faded, blurred, brightened and masked over time and sends those samples as
//! `Fx`. Here they become FFmpeg filters: `perspective` for the geometry (corners
//! computed per frame), `eq` for fade/brightness, `gblur` driven by `sendcmd` for blur,
//! and a small generated mask for wipes / circle / diamond / blinds.
//! Pure string building, so it is unit-tested without running FFmpeg.

use serde::Deserialize;
use std::sync::atomic::{AtomicUsize, Ordering};

/// One sample: seconds into the part, then opacity, x / y shift (fractions of the
/// picture width), x / y scale, skew (radians), turn (radians), brightness, blur
/// (sigma as a fraction of the picture width), the picture's visible box (left, top,
/// right, bottom insets as fractions), circle radius, diamond radius (fractions of the
/// picture; big = no shape) and the share of each blind that is closed.
pub type Key = [f64; 17];

const T: usize = 0;
const OP: usize = 1;
const TX: usize = 2;
const TY: usize = 3;
const SX: usize = 4;
const SY: usize = 5;
const SK: usize = 6;
const RT: usize = 7;
const BR: usize = 8;
const BL: usize = 9;
const INSET: usize = 10; // 10..14: left, top, right, bottom
const CIRCLE: usize = 14;
const DIAMOND: usize = 15;
const BLINDS: usize = 16;
const IDENTITY: Key = [0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 9.0, 9.0, 0.0];
/// Blur below this (fraction of the picture width) is not worth a filter pass.
const MIN_BLUR: f64 = 0.0004;
/// Width of the generated wipe mask (it is stretched to the picture, so edges are soft).
const MASK_WIDTH: u32 = 320;

#[derive(Deserialize, Debug, Clone, Default)]
pub struct Fx {
    #[serde(default)]
    pub keys: Vec<Key>,
    /// Where the thing turns and scales from, as fractions of the picture (None: the middle).
    #[serde(default)]
    pub pivot: Option<[f64; 2]>,
}

static TAG: AtomicUsize = AtomicUsize::new(0);
fn next_tag() -> usize {
    TAG.fetch_add(1, Ordering::Relaxed)
}

/// Straight line between samples `lo` and `hi` (and below them, a balanced
/// `if(lt(..))` search), so FFmpeg walks only log2(samples) branches per frame and the
/// expression nests only that deep (long chains of terms are slow and past ~100 samples
/// FFmpeg's parser rejects them).
fn search(points: &[(f64, f64)], lo: usize, hi: usize, var: &str) -> String {
    if hi - lo == 1 {
        let ((t0, v0), (t1, v1)) = (points[lo], points[hi]);
        let dt = (t1 - t0).max(1e-3);
        return format!("({v0:.5}+({:.5})*({var}-{t0:.4})/{dt:.4})", v1 - v0);
    }
    let mid = (lo + hi) / 2;
    format!("if(lt({var},{:.4}),{},{})", points[mid].0, search(points, lo, mid, var), search(points, mid, hi, var))
}

/// One channel as a straight-line-between-samples expression of `var`, held at the
/// first / last sample outside the sampled range.
fn channel(keys: &[Key], ch: usize, var: &str) -> String {
    let points: Vec<(f64, f64)> = keys.iter().map(|k| (k[T], k[ch])).collect();
    let (first, last) = (points[0], points[points.len() - 1]);
    if points.iter().all(|p| (p.1 - first.1).abs() < 1e-6) {
        return format!("({:.5})", first.1);
    }
    format!(
        "if(lt({var},{:.4}),{:.5},if(gte({var},{:.4}),{:.5},{}))",
        first.0, first.1, last.0, last.1, search(&points, 0, points.len() - 1, var)
    )
}

/// A moving value as a straight-line-between-samples expression of `var` (held at the ends).
/// Samples are (seconds, value); bad numbers are dropped and the rest sorted. A constant gives a plain number.
pub fn line_expr(samples: &[(f64, f64)], var: &str) -> String {
    let mut points: Vec<(f64, f64)> = samples.iter().copied().filter(|p| p.0.is_finite() && p.1.is_finite()).collect();
    points.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    points.dedup_by(|a, b| (a.0 - b.0).abs() < 1e-4);
    let Some(&first) = points.first() else { return "(0)".into() };
    let last = points[points.len() - 1];
    if points.len() == 1 || points.iter().all(|p| (p.1 - first.1).abs() < 1e-6) {
        return format!("({:.5})", first.1);
    }
    format!(
        "if(lt({var},{:.4}),{:.5},if(gte({var},{:.4}),{:.5},{}))",
        first.0, first.1, last.0, last.1, search(&points, 0, points.len() - 1, var)
    )
}

/// True when every sample is the untouched picture.
fn is_identity(keys: &[Key]) -> bool {
    keys.iter().all(|k| (1..17).all(|c| (k[c] - IDENTITY[c]).abs() < 1e-4))
}

/// The samples, sorted, with bad numbers dropped and scales kept sane; empty when nothing moves.
fn prepared(fx: &Fx) -> Vec<Key> {
    let mut keys: Vec<Key> = fx.keys.iter().copied().filter(|k| k.iter().all(|v| v.is_finite())).collect();
    keys.sort_by(|a, b| a[T].partial_cmp(&b[T]).unwrap_or(std::cmp::Ordering::Equal));
    if keys.is_empty() || is_identity(&keys) {
        return Vec::new();
    }
    for k in &mut keys {
        k[SX] = k[SX].clamp(0.02, 8.0);
        k[SY] = k[SY].clamp(0.02, 8.0);
    }
    keys
}

/// Filters (comma first) for a zoom that travels: `[seconds, zoom, x, y]` keys, scaling about (x, y) worked out for every frame,
/// the same as the preview. The picture is brought to `cw` x `ch` first.
pub fn zoom_filter(keys: &[[f64; 4]], cw: u32, ch: u32, fps: u32) -> String {
    let at = format!("((on-1)/{fps})"); // perspective counts its first frame as 1
    let line = |i: usize| line_expr(&keys.iter().map(|k| (k[0], k[i])).collect::<Vec<_>>(), &at);
    let (zoom, x, y) = (line(1), line(2), line(3));
    // A corner at `end` (0 or 1) of a side: aim * side * (1 - zoom) + end * side * zoom.
    let corner = |aim: &str, side: u32, end: u32| format!("st(0,{zoom});{side}*({aim}*(1-ld(0))+{end}*ld(0))");
    let sides: Vec<String> = [(0, 0), (1, 0), (0, 1), (1, 1)]
        .iter()
        .enumerate()
        .map(|(i, &(h, v))| format!("x{i}='{}':y{i}='{}'", corner(&x, cw, h), corner(&y, ch, v)))
        .collect();
    format!(",fps={fps},scale={cw}:{ch},format=yuv420p,perspective={}:sense=destination:eval=frame:interpolation=linear", sides.join(":"))
}

/// The `perspective=...` filter that moves, scales, skews and turns the picture about `pivot`.
fn geometry(keys: &[Key], cw: u32, ch: u32, fps: u32, pivot: [f64; 2]) -> String {
    let pt = format!("(on/{fps})");
    // Registers: 0 tx, 1 ty, 2 sx, 3 sy, 4 skew, 5 turn, 6 cos, 7 sin.
    let pre = format!(
        "st(0,{});st(1,{});st(2,{});st(3,{});st(4,{});st(5,{});st(6,cos(ld(5)));st(7,sin(ld(5)));",
        channel(keys, TX, &pt), channel(keys, TY, &pt), channel(keys, SX, &pt),
        channel(keys, SY, &pt), channel(keys, SK, &pt), channel(keys, RT, &pt)
    );
    let (w, h) = (cw as f64, ch as f64);
    let (px, py) = (pivot[0] * w, pivot[1] * h);
    let corner = |at_x: f64, at_y: f64, horizontal: bool| {
        let (a, b) = (at_x * w - px, at_y * h - py);
        let x1 = format!("({a:.1}*ld(2)+tan(ld(4))*({b:.1})*ld(3))");
        let y1 = format!("(({b:.1})*ld(3))");
        if horizontal {
            format!("{pre}{px:.1}+{x1}*ld(6)-{y1}*ld(7)+ld(0)*{w:.1}")
        } else {
            format!("{pre}{py:.1}+{x1}*ld(7)+{y1}*ld(6)+ld(1)*{w:.1}")
        }
    };
    let persp: Vec<String> = [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0)]
        .iter()
        .enumerate()
        .flat_map(|(i, &(x, y))| [format!("x{i}='{}'", corner(x, y, true)), format!("y{i}='{}'", corner(x, y, false))])
        .collect();
    format!("perspective={}:sense=destination:eval=frame:interpolation=linear", persp.join(":"))
}

/// The 3D camera: one move for the whole finished picture. Rows are
/// `[t, x, y, zoom, roll, pitch, yaw, fov]` (seconds from the start of the export, slide as a
/// fraction of the picture, zoom, degrees, camera distance in picture widths).
#[derive(Deserialize, Debug, Clone, Default)]
pub struct Camera {
    #[serde(default)]
    pub on: bool,
    #[serde(default)]
    pub keys: Vec<[f64; 8]>,
}

const CAMERA_MAX_KEYS: usize = 1500;
/// Pixels of black added around the picture while the camera moves it.
const CAMERA_PAD: f64 = 2.0;
/// Per column after the time: the least and most it may be.
const CAMERA_LIMITS: [(f64, f64); 7] = [(-2.0, 2.0), (-2.0, 2.0), (0.2, 8.0), (-180.0, 180.0), (-75.0, 75.0), (-75.0, 75.0), (0.4, 6.0)];

/// The sorted, clamped rows; empty when the camera is off or never leaves the rest view.
fn camera_rows(cam: &Camera) -> Vec<[f64; 8]> {
    if !cam.on {
        return Vec::new();
    }
    let mut rows: Vec<[f64; 8]> = cam.keys.iter().copied().filter(|r| r.iter().all(|v| v.is_finite())).take(CAMERA_MAX_KEYS).collect();
    for r in &mut rows {
        r[0] = r[0].max(0.0);
        for (i, (lo, hi)) in CAMERA_LIMITS.iter().enumerate() {
            r[i + 1] = r[i + 1].clamp(*lo, *hi);
        }
    }
    rows.sort_by(|a, b| a[0].total_cmp(&b[0]));
    rows.dedup_by(|b, a| (b[0] - a[0]).abs() < 1e-4);
    let at_rest = |r: &[f64; 8]| r[1].abs() < 1e-4 && r[2].abs() < 1e-4 && (r[3] - 1.0).abs() < 1e-4 && r[4].abs() < 1e-3 && r[5].abs() < 1e-3 && r[6].abs() < 1e-3;
    if rows.iter().all(at_rest) {
        return Vec::new();
    }
    rows
}

/// `,format=yuv420p,perspective=...` that moves the finished `cw` x `ch` picture like a camera:
/// slide, then perspective, tilt (pitch, yaw), roll, zoom (the same maths as the editor preview).
/// Empty (nothing is added at all) when the camera is off or never moves.
pub fn camera_filter(cam: &Camera, cw: u32, ch: u32, fps: u32) -> String {
    let rows = camera_rows(cam);
    if rows.is_empty() {
        return String::new();
    }
    let (w, h) = (cw as f64, ch as f64);
    let pt = format!("(on/{})", fps.max(1));
    let col = |i: usize, scale: f64| -> String {
        let samples: Vec<(f64, f64)> = rows.iter().map(|r| (r[0], r[i] * scale)).collect();
        line_expr(&samples, &pt)
    };
    let rad = std::f64::consts::PI / 180.0;
    // Registers: 0 slide x px, 1 slide y px, 2 zoom, 3 roll, 4 pitch, 5 yaw, 6 camera distance px; 7, 8, 9 are working space.
    let pre = format!(
        "st(0,{});st(1,{});st(2,{});st(3,{});st(4,{});st(5,{});st(6,{});",
        col(1, w), col(2, h), col(3, 1.0), col(4, rad), col(5, rad), col(6, rad), col(7, w)
    );
    let corner = |u: f64, v: f64, horizontal: bool| -> String {
        // The padded picture's corner, measured from the picture's middle.
        let (a, b) = (u * (w + 2.0 * CAMERA_PAD) - CAMERA_PAD - w / 2.0, v * (h + 2.0 * CAMERA_PAD) - CAMERA_PAD - h / 2.0);
        let turn = format!("st(7,({a:.1})*ld(2)*cos(ld(3))-({b:.1})*ld(2)*sin(ld(3)));st(8,({a:.1})*ld(2)*sin(ld(3))+({b:.1})*ld(2)*cos(ld(3)));");
        let into_depth = "st(9,-ld(7)*sin(ld(5)));st(7,ld(7)*cos(ld(5)));";
        if horizontal {
            let c3 = "st(9,ld(8)*sin(ld(4))+ld(9)*cos(ld(4)));";
            format!("{pre}{turn}{into_depth}{c3}{:.1}+ld(0)+ld(7)*ld(6)/max(ld(6)-ld(9),0.05*ld(6))", w / 2.0 + CAMERA_PAD)
        } else {
            let b3 = "st(7,ld(8)*cos(ld(4))-ld(9)*sin(ld(4)));st(9,ld(8)*sin(ld(4))+ld(9)*cos(ld(4)));";
            format!("{pre}{turn}{into_depth}{b3}{:.1}+ld(1)+ld(7)*ld(6)/max(ld(6)-ld(9),0.05*ld(6))", h / 2.0 + CAMERA_PAD)
        }
    };
    let persp: Vec<String> = [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0)]
        .iter()
        .enumerate()
        .flat_map(|(i, &(u, v))| [format!("x{i}='{}'", corner(u, v, true)), format!("y{i}='{}'", corner(u, v, false))])
        .collect();
    // The picture gets a thin black rim first: the filter repeats the edge pixels past the picture, so the rim is what shows outside it.
    let (pw, ph) = (cw + 2 * CAMERA_PAD as u32, ch + 2 * CAMERA_PAD as u32);
    format!(
        ",format=yuv420p,pad={pw}:{ph}:{pad}:{pad}:black,perspective={persp}:sense=destination:eval=frame:interpolation=linear,crop={cw}:{ch}:{pad}:{pad}",
        pad = CAMERA_PAD as u32,
        persp = persp.join(":")
    )
}

/// `a * b` as an expression of time `var`: the fade level times the brightness.
fn level(keys: &[Key], var: &str) -> String {
    format!("({}*{})", channel(keys, OP, var), channel(keys, BR, var))
}

/// True when some sample shows only part of the picture.
fn has_mask(keys: &[Key]) -> bool {
    keys.iter().any(|k| (INSET..INSET + 4).any(|c| k[c].abs() > 1e-4) || k[CIRCLE] < 8.0 || k[DIAMOND] < 8.0 || k[BLINDS] > 1e-4)
}

/// Where the picture stays visible, black elsewhere. The mask is made small from a copy of
/// the stream (so its times line up), stretched back up, and merged over black.
/// A fragment to append after a filter: it ends on a filter, so more can follow.
fn mask_block(keys: &[Key], cw: u32, ch: u32) -> String {
    let n = next_tag();
    let var = "T";
    let regs: Vec<String> = [INSET, INSET + 1, INSET + 2, INSET + 3, CIRCLE, DIAMOND, BLINDS]
        .iter()
        .enumerate()
        .map(|(i, &c)| format!("st({i},{})", channel(keys, c, var)))
        .collect();
    let (w, h) = (cw as f64, ch as f64);
    // u, v: 0..1 across / down this plane (chroma planes are smaller: SW / SH scale them).
    let (u, v) = ("(X*SW/W)", "(Y*SH/H)");
    let inside = format!(
        "gte({u},ld(0))*lte({u},1-ld(2))*gte({v},ld(1))*lte({v},1-ld(3))\
         *lte(pow(({u}-0.5)*{w:.0},2)+pow(({v}-0.5)*{h:.0},2),pow(ld(4),2)*{:.1})\
         *lte(abs({u}-0.5)+abs({v}-0.5),ld(5))\
         *if(gt(ld(6),0.001),lt(mod({u}*4,1),1-ld(6)),1)",
        (w * w + h * h) / 2.0
    );
    let expr = format!("{};255*{inside}", regs.join(";"));
    let mh = (((MASK_WIDTH as f64) * h / w).round() as u32).max(2) & !1;
    format!(
        ",split=3[xa{n}][xb{n}][xc{n}];\
         [xb{n}]lutyuv=y=16:u=128:v=128[xk{n}];\
         [xc{n}]scale={MASK_WIDTH}:{mh}:flags=bilinear,format=yuv420p,geq=lum='{expr}':cb='{expr}':cr='{expr}',scale={cw}:{ch}:flags=bilinear,format=yuv420p[xm{n}];\
         [xk{n}][xa{n}][xm{n}]maskedmerge"
    )
}

/// Blur that follows the samples: a `gblur` that `sendcmd` retunes on every sample.
/// A fragment to append after a filter.
fn blur_block(keys: &[Key], cw: u32) -> String {
    if keys.iter().all(|k| k[BL] < MIN_BLUR) {
        return String::new();
    }
    let n = next_tag();
    let cmds: Vec<String> = keys
        .iter()
        .map(|k| {
            let sigma = (k[BL] * cw as f64).max(0.01);
            format!("{:.4} gblur@b{n} sigma {sigma:.3}, gblur@b{n} enable {}", k[T], u8::from(k[BL] >= MIN_BLUR))
        })
        .collect();
    format!(",sendcmd=c='{}',gblur@b{n}=sigma=0.01:enable=0", cmds.join(";"))
}

/// Filters to append after a part's picture is canvas sized (`cw` x `ch`): empty
/// when there is nothing to animate. Starts with `fps=` so frame numbers are time.
pub fn fx_filter(fx: &Fx, cw: u32, ch: u32, fps: u32) -> String {
    let keys = prepared(fx);
    if keys.is_empty() {
        return String::new();
    }
    let fps = fps.max(1);
    let lv = level(&keys, "t");
    let mask = if has_mask(&keys) { mask_block(&keys, cw, ch) } else { String::new() };
    format!(
        ",fps={fps},format=yuv420p{mask},{},\
         eq=contrast='{lv}':brightness='min(1,max(-1,0.5*{lv}-0.5))':saturation='min(1,{lv})':eval=frame,format=yuv420p{}",
        geometry(&keys, cw, ch, fps, fx.pivot.unwrap_or([0.5, 0.5])),
        blur_block(&keys, cw)
    )
}

/// The whole chain for a transparent text / image picture (`cw` x `ch`) that animates:
/// geometry about its own centre, fade through its alpha, blur. `None` when it stays put.
/// Starts the picture's time at 0 (the caller shifts it to where the item appears).
pub fn overlay_filter(fx: &Fx, cw: u32, ch: u32, fps: u32) -> Option<String> {
    let keys = prepared(fx);
    if keys.is_empty() {
        return None;
    }
    let fps = fps.max(1);
    let n = next_tag();
    let fade = channel(&keys, OP, "t");
    // `eq` is not a plain multiply on this format, so brightness is a per-pixel multiply (colour only, alpha kept).
    let bright = if keys.iter().any(|k| (k[BR] - 1.0).abs() > 1e-4) {
        let b = channel(&keys, BR, "T");
        let m = |c: &str| format!("{c}='min(255,{c}(X,Y)*{b})'");
        format!(",geq={}:{}:{}:a='alpha(X,Y)'", m("r"), m("g"), m("b"))
    } else {
        String::new()
    };
    Some(format!(
        "fps={fps},format=gbrap,{}{bright},split[oc{n}][oa{n}];\
         [oa{n}]alphaextract,eq=contrast='{fade}':brightness='0.5*{fade}-0.5':eval=frame[om{n}];\
         [oc{n}][om{n}]alphamerge{}",
        geometry(&keys, cw, ch, fps, fx.pivot.unwrap_or([0.5, 0.5])),
        blur_block(&keys, cw)
    ))
}

#[cfg(test)]
mod tests {
    #[test]
    fn line_expr_is_flat_for_constants_and_empty_and_ramps_otherwise() {
        assert_eq!(super::line_expr(&[], "t"), "(0)");
        assert_eq!(super::line_expr(&[(0.0, 5.0), (2.0, 5.0)], "t"), "(5.00000)");
        let e = super::line_expr(&[(2.0, 7.0), (0.0, 1.0), (f64::NAN, 3.0)], "t");
        assert!(e.starts_with("if(lt(t,0.0000),1.00000,if(gte(t,2.0000),7.00000,"), "{e}");
    }

    use super::*;

    fn fx(keys: &[Key]) -> Fx {
        Fx { keys: keys.to_vec(), pivot: None }
    }

    fn key(t: f64, edit: impl Fn(&mut Key)) -> Key {
        let mut k = IDENTITY;
        k[T] = t;
        edit(&mut k);
        k
    }

    fn depth(s: &str) -> usize {
        s.chars()
            .fold((0usize, 0usize), |(d, m), c| match c {
                '(' => (d + 1, m.max(d + 1)),
                ')' => (d.saturating_sub(1), m),
                _ => (d, m),
            })
            .1
    }

    #[test]
    fn untouched_picture_adds_no_filter() {
        assert_eq!(fx_filter(&Fx::default(), 640, 360, 30), "");
        assert_eq!(fx_filter(&fx(&[key(0.0, |_| {}), key(1.0, |_| {})]), 640, 360, 30), "");
        assert!(overlay_filter(&fx(&[key(0.0, |_| {})]), 640, 360, 30).is_none());
    }

    #[test]
    fn fade_in_ramps_opacity_and_uses_perspective_and_eq() {
        let f = fx_filter(&fx(&[key(0.0, |k| k[OP] = 0.0), key(1.0, |_| {})]), 640, 360, 30);
        assert!(f.starts_with(",fps=30,"));
        assert!(f.contains("perspective=x0='") && f.contains("sense=destination"));
        assert!(f.contains("eq=contrast='(if(lt(t,0.0000),0.00000,if(gte(t,1.0000),1.00000,(0.00000+(1.00000)*(t-0.0000)/1.0000)))*(1.00000))'"));
        assert!(!f.contains("gblur") && !f.contains("maskedmerge"), "no blur or mask without them");
    }

    #[test]
    fn slide_moves_the_corners_with_time() {
        let f = fx_filter(&fx(&[key(0.0, |k| k[TX] = -0.5), key(0.5, |_| {})]), 1280, 720, 60);
        assert!(f.contains("(on/60)"));
        assert!(f.contains("st(0,if(lt((on/60),0.0000),-0.50000,if(gte((on/60),0.5000),0.00000,(-0.50000+(0.50000)*((on/60)-0.0000)/0.5000))))"));
        assert!(f.contains("ld(0)*1280.0"));
    }

    #[test]
    fn many_samples_nest_only_log_deep() {
        let keys: Vec<Key> = (0..200).map(|i| key(i as f64 / 20.0, |k| k[TX] = (i as f64 * 0.7).sin() * 0.05)).collect();
        let f = fx_filter(&fx(&keys), 640, 360, 30);
        assert!(depth(&f) < 60, "nesting depth {}", depth(&f));
        assert!(f.matches("if(lt(").count() > 190);
    }

    #[test]
    fn flat_scale_is_clamped_so_flips_never_collapse_the_picture() {
        let f = fx_filter(&fx(&[key(0.0, |k| k[SX] = 0.0), key(1.0, |_| {})]), 640, 360, 30);
        assert!(f.contains("st(2,if(lt((on/30),0.0000),0.02000,"));
    }

    #[test]
    fn bad_numbers_are_ignored() {
        assert_eq!(fx_filter(&fx(&[key(0.0, |k| k[OP] = f64::NAN)]), 640, 360, 30), "");
    }

    #[test]
    fn blur_is_retuned_per_sample_and_switched_off_when_sharp() {
        let f = fx_filter(&fx(&[key(0.0, |k| k[BL] = 0.02), key(0.5, |_| {})]), 1000, 500, 30);
        assert!(f.contains("sendcmd=c='0.0000 gblur@b"), "{f}");
        assert!(f.contains("sigma 20.000"), "20 px on a 1000 px picture: {f}");
        assert!(f.contains(" enable 1;0.5000 gblur@") && f.contains("enable 0'"), "{f}");
        assert!(f.contains("gblur@b") && f.contains("=sigma=0.01:enable=0"));
    }

    #[test]
    fn wipes_and_shapes_make_a_mask_over_black() {
        // A left-to-right wipe: the left edge of the visible box moves in.
        let f = fx_filter(&fx(&[key(0.0, |k| k[INSET] = 0.8), key(0.5, |_| {})]), 1280, 720, 30);
        assert!(f.contains("maskedmerge") && f.contains("lutyuv=y=16:u=128:v=128"), "{f}");
        assert!(f.contains("geq=lum='st(0,") && f.contains("scale=320:180"), "{f}");
        assert!(f.contains("(0.80000+"), "inset moves over time: {f}");
        // Circle, diamond and blinds each switch the mask on.
        for edit in [
            (|k: &mut Key| k[CIRCLE] = 0.3) as fn(&mut Key),
            |k: &mut Key| k[DIAMOND] = 0.3,
            |k: &mut Key| k[BLINDS] = 0.5,
        ] {
            let g = fx_filter(&fx(&[key(0.0, edit), key(0.5, |_| {})]), 640, 360, 30);
            assert!(g.contains("maskedmerge"), "{g}");
        }
        assert!(depth(&f) < 60);
    }

    #[test]
    fn masks_in_two_parts_do_not_share_labels() {
        let keys = [key(0.0, |k| k[INSET] = 0.5), key(0.5, |_| {})];
        let (a, b) = (fx_filter(&fx(&keys), 640, 360, 30), fx_filter(&fx(&keys), 640, 360, 30));
        let tag = |s: &str| s.split("[xa").nth(1).and_then(|t| t.split(']').next()).map(str::to_string);
        assert_ne!(tag(&a), tag(&b));
    }

    #[test]
    fn overlay_brightness_uses_geq_only_when_it_changes() {
        let flat = overlay_filter(&fx(&[key(0.0, |k| k[OP] = 0.0), key(1.0, |_| {})]), 100, 100, 25).unwrap();
        assert!(!flat.contains("geq"), "{flat}");
        let lit = overlay_filter(&fx(&[key(0.0, |k| k[BR] = 2.0), key(1.0, |_| {})]), 100, 100, 25).unwrap();
        assert!(lit.contains("geq=r='min(255,r(X,Y)*") && lit.contains("a='alpha(X,Y)'"), "{lit}");
    }

    #[test]
    fn overlay_animation_fades_through_alpha_and_turns_about_its_pivot() {
        let f = Fx { keys: vec![key(0.0, |k| k[OP] = 0.0), key(1.0, |k| k[RT] = 0.5)], pivot: Some([0.25, 0.75]) };
        let c = overlay_filter(&f, 800, 400, 25).expect("animated");
        assert!(c.starts_with("fps=25,format=gbrap,perspective="), "{c}");
        assert!(c.contains("alphaextract,eq=contrast=") && c.contains("alphamerge"), "{c}");
        assert!(c.contains("200.0+") && c.contains("300.0+"), "pivot in pixels: {c}");
    }

    #[test]
    fn camera_off_or_resting_adds_nothing() {
        let rest = [[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.5], [2.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 3.0]];
        assert_eq!(camera_filter(&Camera { on: false, keys: vec![[0.0, 0.0, 0.0, 2.0, 0.0, 0.0, 0.0, 1.5]] }, 1280, 720, 60), "", "off switch");
        assert_eq!(camera_filter(&Camera { on: true, keys: vec![] }, 1280, 720, 60), "", "no keys");
        assert_eq!(camera_filter(&Camera { on: true, keys: rest.to_vec() }, 1280, 720, 60), "", "never leaves the rest view");
        assert_eq!(camera_filter(&Camera { on: true, keys: vec![[0.0, f64::NAN, 0.0, 1.0, 0.0, 0.0, 0.0, 1.5]] }, 1280, 720, 60), "", "bad numbers are dropped");
    }

    #[test]
    fn camera_moves_all_four_corners_over_time() {
        let cam = Camera { on: true, keys: vec![[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.5], [2.0, 0.1, 0.0, 1.5, 5.0, 0.0, 30.0, 1.5]] };
        let f = camera_filter(&cam, 1280, 720, 60);
        assert!(f.starts_with(",format=yuv420p,pad=1284:724:2:2:black,perspective=") && f.ends_with(",crop=1280:720:2:2"), "{f}");
        for c in ["x0=", "y0=", "x1=", "y1=", "x2=", "y2=", "x3=", "y3="] {
            assert!(f.contains(c), "missing {c}");
        }
        assert!(f.contains("sense=destination:eval=frame"), "{f}");
        assert!(f.contains("(on/60)"), "time comes from the frame number");
        assert!(!f.contains("NaN") && !f.contains("inf"), "{f}");
    }

    #[test]
    fn camera_limits_wild_values_and_sorts_keys() {
        let cam = Camera { on: true, keys: vec![[3.0, 0.0, 0.0, 99.0, 0.0, 500.0, 0.0, 0.0], [-1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.5]] };
        let rows = camera_rows(&cam);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0][0], 0.0, "negative time becomes 0 and sorts first");
        assert_eq!(rows[1][3], 8.0, "zoom limited");
        assert_eq!(rows[1][5], 75.0, "tilt limited");
        assert_eq!(rows[1][7], 0.4, "field of view limited");
        let many = Camera { on: true, keys: (0..2000).map(|i| [i as f64, 0.1, 0.0, 1.0, 0.0, 0.0, 0.0, 1.5]).collect() };
        assert_eq!(camera_rows(&many).len(), CAMERA_MAX_KEYS);
    }

    /// Renders one frame through real FFmpeg (needs `ffmpeg` on the PATH): `cargo test -- --ignored camera_render`.
    fn render_pixels(cam: &Camera, w: u32, h: u32) -> Vec<u8> {
        let f = camera_filter(cam, w, h, 30);
        let graph = format!("color=c=white:s={w}x{h}:r=30:d=1[v];[v]format=yuv420p{f},format=gray[o]");
        let out = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-filter_complex", &graph, "-map", "[o]", "-frames:v", "1", "-f", "rawvideo", "-"])
            .output()
            .expect("ffmpeg runs");
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        out.stdout
    }

    #[test]
    #[ignore = "needs ffmpeg"]
    fn camera_render_zoom_out_shrinks_the_picture_about_the_middle() {
        let (w, h) = (320usize, 180usize);
        let cam = Camera { on: true, keys: vec![[0.0, 0.0, 0.0, 0.5, 0.0, 0.0, 0.0, 1.5]] };
        let px = render_pixels(&cam, w as u32, h as u32);
        let at = |x: usize, y: usize| px[y * w + x];
        assert!(at(w / 2, h / 2) > 200, "middle stays picture");
        assert!(at(w / 5, h / 2) < 40, "left of the shrunk picture is empty");
        assert!(at(w * 3 / 10, h / 2) > 200, "inside the shrunk picture");
        assert!(at(w / 2, h / 10) < 40, "above the shrunk picture is empty");
    }

    #[test]
    #[ignore = "needs ffmpeg"]
    fn camera_render_yaw_makes_one_side_shorter() {
        let (w, h) = (320usize, 180usize);
        let cam = Camera { on: true, keys: vec![[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 40.0, 1.5]] };
        let px = render_pixels(&cam, w as u32, h as u32);
        let height_at = |x: usize| (0..h).filter(|&y| px[y * w + x] > 128).count();
        let (left, right) = (height_at(w / 10), height_at(w * 9 / 10));
        assert!(left != right && left.abs_diff(right) > 20, "one edge is nearer than the other: {left} vs {right}");
    }
}
