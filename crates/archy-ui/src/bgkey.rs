//! Clears the background of one RGBA picture. The same maths as `removeBackground` in `ui/clips.js`, so the preview in
//! the Remove-a-background window shows what a video comes out like: a flood fill from the border over colours close to
//! the wall's palette, plus a "slope" rule that follows a wall shading from dark to light and stops at a real edge.

const MAX_DIST: f32 = 441.673;

/// What the user asked for (the sliders of the window; `tol` and `soft` are 0-1, `shrink` and `smooth` are pixels).
#[derive(Clone, Copy, Debug)]
pub struct Key {
    pub tol: f32,
    pub soft: f32,
    pub global: bool,
    pub shrink: u32,
    pub smooth: u32,
}

fn median(mut v: Vec<u8>) -> u8 {
    v.sort_unstable();
    v.get(v.len() / 2).copied().unwrap_or(0)
}

fn median_colour(px: &[[u8; 3]]) -> [u8; 3] {
    [0, 1, 2].map(|c| median(px.iter().map(|p| p[c]).collect()))
}

fn border_pixels(rgba: &[u8], w: usize, h: usize) -> Vec<[u8; 3]> {
    let mut px = Vec::with_capacity(2 * (w + h));
    let mut take = |x: usize, y: usize| {
        let i = (y * w + x) * 4;
        if rgba[i + 3] > 8 {
            px.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
        }
    };
    for x in 0..w {
        take(x, 0);
        take(x, h - 1);
    }
    for y in 1..h.saturating_sub(1) {
        take(0, y);
        take(w - 1, y);
    }
    px
}

/// The colours the picture's border has: the middle one first, then (for a wall lit unevenly) the dark, middle and light
/// thirds of it. A colour far from the main one is the subject touching the edge, so it is left out.
pub fn border_palette(rgba: &[u8], w: usize, h: usize) -> Vec<[u8; 3]> {
    let mut px = border_pixels(rgba, w, h);
    if px.is_empty() {
        return vec![[0, 0, 0]];
    }
    let main = median_colour(&px);
    if px.len() < 30 {
        return vec![main];
    }
    let lum = |p: &[u8; 3]| p[0] as f32 * 0.3 + p[1] as f32 * 0.59 + p[2] as f32 * 0.11;
    px.sort_by(|a, b| lum(a).total_cmp(&lum(b)));
    let third = px.len() / 3;
    let mut out = vec![main];
    for k in 0..3 {
        let end = if k == 2 { px.len() } else { (k + 1) * third };
        out.push(median_colour(&px[k * third..end]));
    }
    out.retain(|c| colour_gap(*c, main) < 0.16);
    out
}

fn colour_gap(a: [u8; 3], b: [u8; 3]) -> f32 {
    let d = |i: usize| a[i] as f32 - b[i] as f32;
    (d(0) * d(0) + d(1) * d(1) + d(2) * d(2)).sqrt() / MAX_DIST
}

/// Makes the background of `rgba` (w x h, in place) see-through. `palette` is the wall's colours (see `border_palette`).
/// Returns how many pixels were cleared or faded.
pub fn key_frame(rgba: &mut [u8], w: usize, h: usize, palette: &[[u8; 3]], key: &Key) -> usize {
    let tol = key.tol.clamp(0.0, 1.0);
    let limit = tol * 0.6;
    let band = (key.soft.clamp(0.0, 1.0) * 0.25).max(0.0001);
    let step_limit = 0.012 + tol * 0.05;
    let reach = limit * 2.2;
    let dist = |d: &[u8], i: usize| {
        palette
            .iter()
            .map(|c| {
                let f = |k: usize| d[i + k] as f32 - c[k] as f32;
                (f(0) * f(0) + f(1) * f(1) + f(2) * f(2)).sqrt() / MAX_DIST
            })
            .fold(9.0, f32::min)
    };
    let step = |d: &[u8], i: usize, j: usize| {
        let f = |k: usize| d[i + k] as f32 - d[j + k] as f32;
        (f(0) * f(0) + f(1) * f(1) + f(2) * f(2)).sqrt() / MAX_DIST
    };
    let mut seen = vec![false; w * h];
    let mut queue: Vec<usize> = Vec::new();
    let mut cleared = 0usize;
    let mut visit = |d: &mut [u8], queue: &mut Vec<usize>, p: usize, from: Option<usize>| {
        if seen[p] {
            return;
        }
        let i = p * 4;
        let dd = dist(d, i);
        let slope = from.is_some_and(|f| dd <= reach && step(d, i, f * 4) <= step_limit);
        if dd > limit + band && !slope {
            return;
        }
        seen[p] = true;
        if dd <= limit || slope {
            d[i + 3] = 0;
            queue.push(p);
        } else {
            let fade = (((dd - limit) / band) * 255.0).round().clamp(0.0, 255.0) as u8;
            d[i + 3] = d[i + 3].min(fade);
        }
        cleared += 1;
    };
    if key.global {
        for p in 0..w * h {
            visit(rgba, &mut queue, p, None);
        }
    } else {
        for x in 0..w {
            visit(rgba, &mut queue, x, None);
            visit(rgba, &mut queue, (h - 1) * w + x, None);
        }
        for y in 0..h {
            visit(rgba, &mut queue, y * w, None);
            visit(rgba, &mut queue, y * w + w - 1, None);
        }
        let mut head = 0;
        while head < queue.len() {
            let p = queue[head];
            head += 1;
            let (x, y) = (p % w, p / w);
            if x > 0 {
                visit(rgba, &mut queue, p - 1, Some(p));
            }
            if x + 1 < w {
                visit(rgba, &mut queue, p + 1, Some(p));
            }
            if y > 0 {
                visit(rgba, &mut queue, p - w, Some(p));
            }
            if y + 1 < h {
                visit(rgba, &mut queue, p + w, Some(p));
            }
        }
    }
    if key.shrink > 0 || key.smooth > 0 {
        refine_alpha(rgba, w, h, key.shrink, key.smooth);
    }
    cleared
}

/// Tidies the see-through edge: `shrink` eats that many pixels off the subject's edge, then `smooth` blurs the edge.
pub fn refine_alpha(rgba: &mut [u8], w: usize, h: usize, shrink: u32, smooth: u32) {
    let mut a: Vec<u8> = rgba.chunks_exact(4).map(|p| p[3]).collect();
    for _ in 0..shrink {
        a = erode(&a, w, h);
    }
    if smooth > 0 {
        a = blur(&a, w, h, smooth as usize);
    }
    for (p, v) in rgba.chunks_exact_mut(4).zip(a) {
        p[3] = p[3].min(v);
    }
}

/// Each pixel takes the smallest value among itself and its 8 neighbours.
fn erode(src: &[u8], w: usize, h: usize) -> Vec<u8> {
    let mut out = src.to_vec();
    for y in 0..h {
        for x in 0..w {
            let mut v = src[y * w + x];
            for yy in y.saturating_sub(1)..=(y + 1).min(h - 1) {
                for xx in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                    v = v.min(src[yy * w + xx]);
                }
            }
            out[y * w + x] = v;
        }
    }
    out
}

/// Box blur of radius `r`, rows then columns, the picture's edge repeating.
fn blur(src: &[u8], w: usize, h: usize, r: usize) -> Vec<u8> {
    let win = (2 * r + 1) as f32;
    let at = |v: isize, max: usize| v.clamp(0, max as isize - 1) as usize;
    let mut tmp = vec![0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let t: f32 = (-(r as isize)..=r as isize).map(|k| src[y * w + at(x as isize + k, w)] as f32).sum();
            tmp[y * w + x] = t / win;
        }
    }
    let mut out = vec![0u8; w * h];
    for y in 0..h {
        for x in 0..w {
            let t: f32 = (-(r as isize)..=r as isize).map(|k| tmp[at(y as isize + k, h) * w + x]).sum();
            out[y * w + x] = (t / win).round() as u8;
        }
    }
    out
}

/// The hand touch-ups of the picture: per pixel a "bring back" and a "wipe out" strength (0-255), at the preview's size.
/// A video uses the same area on every frame.
pub struct Fix {
    pub w: usize,
    pub h: usize,
    /// Interleaved [restore, erase] per pixel, `w * h * 2` bytes.
    pub data: Vec<u8>,
}

impl Fix {
    /// The (restore, erase) strengths at the point (fx, fy) in 0..1 of the picture, bilinear.
    fn at(&self, fx: f32, fy: f32) -> (f32, f32) {
        let x = (fx * self.w as f32 - 0.5).clamp(0.0, (self.w - 1) as f32);
        let y = (fy * self.h as f32 - 0.5).clamp(0.0, (self.h - 1) as f32);
        let (x0, y0) = (x.floor() as usize, y.floor() as usize);
        let (x1, y1) = ((x0 + 1).min(self.w - 1), (y0 + 1).min(self.h - 1));
        let (tx, ty) = (x - x0 as f32, y - y0 as f32);
        let get = |xx: usize, yy: usize, c: usize| f32::from(self.data[(yy * self.w + xx) * 2 + c]);
        let mix = |c: usize| {
            let top = get(x0, y0, c) + (get(x1, y0, c) - get(x0, y0, c)) * tx;
            let bot = get(x0, y1, c) + (get(x1, y1, c) - get(x0, y1, c)) * tx;
            (top + (bot - top) * ty) / 255.0
        };
        (mix(0), mix(1))
    }
}

/// Applies the touch-ups on top of a cleared picture: "restore" brings the original pixel back (colour and all), "erase" makes it
/// see-through. `orig` is the picture before clearing, same size as `rgba`.
pub fn apply_fix(rgba: &mut [u8], orig: &[u8], w: usize, h: usize, fix: &Fix) {
    if fix.w == 0 || fix.h == 0 || fix.data.len() < fix.w * fix.h * 2 || rgba.len() < w * h * 4 || orig.len() < w * h * 4 {
        return;
    }
    for y in 0..h {
        for x in 0..w {
            let (r, e) = fix.at((x as f32 + 0.5) / w as f32, (y as f32 + 0.5) / h as f32);
            if r <= 0.0 && e <= 0.0 {
                continue;
            }
            let i = (y * w + x) * 4;
            let mut a = f32::from(rgba[i + 3]);
            if r > 0.0 {
                for c in 0..3 {
                    rgba[i + c] = (f32::from(rgba[i + c]) + (f32::from(orig[i + c]) - f32::from(rgba[i + c])) * r).round() as u8;
                }
                a += (f32::from(orig[i + 3]) - a) * r;
            }
            a *= 1.0 - e;
            rgba[i + 3] = a.round().clamp(0.0, 255.0) as u8;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: Key = Key { tol: 0.3, soft: 0.0, global: false, shrink: 0, smooth: 0 };

    /// A wall shading from dark (left) to light (right) with a red square in the middle.
    fn scene(w: usize, h: usize) -> Vec<u8> {
        let mut d = vec![255u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let g = (60 + x * 120 / w) as u8;
                let inside = x > w / 3 && x < 2 * w / 3 && y > h / 3 && y < 2 * h / 3;
                let c = if inside { [200, 30, 30] } else { [g, g, g] };
                d[i..i + 3].copy_from_slice(&c);
            }
        }
        d
    }

    #[test]
    fn a_shaded_wall_goes_and_the_subject_stays() {
        let (w, h) = (90, 60);
        let mut d = scene(w, h);
        let pal = border_palette(&d, w, h);
        key_frame(&mut d, w, h, &pal, &KEY);
        let alpha = |x: usize, y: usize| d[(y * w + x) * 4 + 3];
        assert_eq!(alpha(2, 2), 0, "dark side of the wall");
        assert_eq!(alpha(w - 3, h - 3), 0, "light side of the wall");
        assert_eq!(alpha(w / 2, h / 2), 255, "the subject");
    }

    #[test]
    fn the_subject_colour_inside_is_kept_unless_global() {
        let (w, h) = (40, 40);
        let mut d = vec![0u8; w * h * 4];
        for p in d.chunks_exact_mut(4) {
            p.copy_from_slice(&[0, 255, 0, 255]);
        }
        // a ring of red with a green hole in the middle
        for y in 10..30 {
            for x in 10..30 {
                let i = (y * w + x) * 4;
                d[i..i + 4].copy_from_slice(&[255, 0, 0, 255]);
            }
        }
        for y in 17..23 {
            for x in 17..23 {
                let i = (y * w + x) * 4;
                d[i..i + 4].copy_from_slice(&[0, 255, 0, 255]);
            }
        }
        let pal = [[0, 255, 0]];
        let mut keep = d.clone();
        key_frame(&mut keep, w, h, &pal, &KEY);
        assert_eq!(keep[(20 * w + 20) * 4 + 3], 255);
        let mut all = d;
        key_frame(&mut all, w, h, &pal, &Key { global: true, ..KEY });
        assert_eq!(all[(20 * w + 20) * 4 + 3], 0);
    }

    #[test]
    fn shrink_eats_the_edge_and_smooth_softens_it() {
        let (w, h) = (40, 40);
        let mut d = vec![0u8; w * h * 4];
        for p in d.chunks_exact_mut(4) {
            p.copy_from_slice(&[0, 255, 0, 255]);
        }
        for y in 10..30 {
            for x in 10..30 {
                let i = (y * w + x) * 4;
                d[i..i + 4].copy_from_slice(&[255, 0, 0, 255]);
            }
        }
        let mut shrunk = d.clone();
        key_frame(&mut shrunk, w, h, &[[0, 255, 0]], &Key { shrink: 2, ..KEY });
        assert_eq!(shrunk[(10 * w + 20) * 4 + 3], 0, "the outer rows are eaten");
        assert_eq!(shrunk[(20 * w + 20) * 4 + 3], 255, "the middle stays");
        let mut soft = d;
        key_frame(&mut soft, w, h, &[[0, 255, 0]], &Key { smooth: 2, ..KEY });
        let edge = soft[(10 * w + 20) * 4 + 3];
        assert!(edge > 0 && edge < 255, "the edge is half-clear: {edge}");
    }

    #[test]
    fn palette_ignores_a_subject_touching_the_border() {
        let (w, h) = (60, 60);
        let mut d = vec![255u8; w * h * 4];
        for p in d.chunks_exact_mut(4) {
            p.copy_from_slice(&[0, 255, 0, 255]);
        }
        for x in 0..w {
            let i = ((h - 1) * w + x) * 4;
            d[i..i + 3].copy_from_slice(&[255, 0, 0]);
        }
        let pal = border_palette(&d, w, h);
        assert!(pal.iter().all(|c| colour_gap(*c, [0, 255, 0]) < 0.2), "{pal:?}");
    }

    #[test]
    fn touch_ups_bring_back_and_wipe_out_pixels() {
        let (w, h) = (4usize, 4usize);
        let orig: Vec<u8> = (0..w * h).flat_map(|_| [200u8, 100, 50, 255]).collect();
        let mut cleared: Vec<u8> = (0..w * h).flat_map(|_| [0u8, 0, 0, 0]).collect();
        // left half: restore fully; the bottom-right pixel stays cleared
        let mut data = vec![0u8; w * h * 2];
        for y in 0..h {
            for x in 0..2 {
                data[(y * w + x) * 2] = 255;
            }
        }
        apply_fix(&mut cleared, &orig, w, h, &Fix { w, h, data });
        assert_eq!(&cleared[0..4], &[200, 100, 50, 255]);
        assert_eq!(cleared[(3 * w + 3) * 4 + 3], 0);
        // erase wipes a kept pixel; a mask of another size is stretched over the picture
        let mut kept = orig.clone();
        apply_fix(&mut kept, &orig, w, h, &Fix { w: 1, h: 1, data: vec![0, 255] });
        assert!(kept.chunks(4).all(|p| p[3] == 0));
        // no mask strength = untouched; a short buffer is ignored instead of panicking
        let mut same = orig.clone();
        apply_fix(&mut same, &orig, w, h, &Fix { w, h, data: vec![0; w * h * 2] });
        assert_eq!(same, orig);
        apply_fix(&mut same, &orig, w, h, &Fix { w, h, data: vec![255; 3] });
        assert_eq!(same, orig);
    }
}
