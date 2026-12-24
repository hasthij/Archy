//! FFmpeg filter graph for a multi-clip timeline: every clip trimmed, sped,
//! zoomed and fitted to the canvas, gaps as black + silence, all concatenated.
//! Pure string building so it is unit-tested without running FFmpeg.

use serde::Deserialize;

/// One clip on the timeline. `input` is its FFmpeg input index.
#[derive(Deserialize, Debug, Clone)]
pub struct TlClip {
    pub input: usize,
    /// Seconds inside its own file.
    pub from: f64,
    pub to: f64,
    /// Seconds on the timeline.
    pub start: f64,
    pub speed: f64,
    pub zoom: f64,
    /// "fit" = letterbox, "fill" = crop to cover.
    pub fit: String,
    /// 0-100+ percent; ignored when `mute`.
    pub volume: f64,
    pub mute: bool,
    pub has_audio: bool,
    /// Animation / transition samples for the picture (see `animfx`).
    #[serde(default)]
    pub fx: crate::animfx::Fx,
    /// Mirror, turn and sound fade.
    #[serde(default)]
    pub edit: crate::editor::ClipEdit,
    /// Where a steady zoom aims (fractions of the picture), or the keys of one that travels.
    #[serde(default = "crate::editor::half")]
    pub zx: f64,
    #[serde(default = "crate::editor::half")]
    pub zy: f64,
    #[serde(default)]
    pub zoom_keys: Vec<[f64; 4]>,
    #[serde(default)]
    pub look: Option<crate::editor::Look>,
    #[serde(default)]
    pub reverse: bool,
}

/// Slowest and fastest playback, as for the parts of the recording.
const SPEED: std::ops::RangeInclusive<f64> = 0.1..=100.0;

impl TlClip {
    fn len(&self) -> f64 {
        (self.to - self.from) / self.speed.clamp(*SPEED.start(), *SPEED.end())
    }
    fn end(&self) -> f64 {
        self.start + self.len()
    }
}

/// Scale one clip to the canvas: fit pads with black, fill crops the overflow.
fn fit_filter(fit: &str, cw: u32, ch: u32) -> String {
    if fit == "fill" {
        format!("scale={cw}:{ch}:force_original_aspect_ratio=increase,crop={cw}:{ch}")
    } else {
        format!("scale={cw}:{ch}:force_original_aspect_ratio=decrease,pad={cw}:{ch}:(ow-iw)/2:(oh-ih)/2:black")
    }
}

/// Filters producing `[vtl]` and `[atl]` (the whole timeline), and its length.
pub fn timeline_filters(clips: &[TlClip], cw: u32, ch: u32, fps: u32) -> (Vec<String>, f64) {
    let mut order: Vec<&TlClip> = clips.iter().collect();
    order.sort_by(|a, b| a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal));
    let mut f = Vec::new();
    let mut segs = String::new();
    let mut at = 0.0;
    let mut n = 0;
    let gap = |f: &mut Vec<String>, segs: &mut String, n: &mut usize, secs: f64| {
        f.push(format!("color=c=black:s={cw}x{ch}:r={fps}:d={secs:.3},setsar=1[gv{n}]", n = *n));
        f.push(format!("anullsrc=r=48000:cl=stereo,atrim=duration={secs:.3},asetpts=PTS-STARTPTS[ga{n}]", n = *n));
        segs.push_str(&format!("[gv{n}][ga{n}]", n = *n));
        *n += 1;
    };
    for c in order {
        if c.start - at > 0.01 { gap(&mut f, &mut segs, &mut n, c.start - at); }
        let sp = c.speed.clamp(*SPEED.start(), *SPEED.end());
        // The zoom comes after the fit: it covers the whole picture, bars included, like the preview.
        let zoom = crate::editor::zoom_part(&c.zoom_keys, (c.zoom, c.zx, c.zy), cw, ch, fps);
        let look = c.look.map(|l| l.filter()).unwrap_or_default();
        f.push(format!(
            "[{i}:v]trim=start={a:.3}:end={b:.3},setpts=PTS-STARTPTS{orient},{fit}{rev},setpts=(PTS-STARTPTS)/{sp:.4},fps={fps}{zoom},setsar=1{look}{fx}[cv{n}]",
            rev = if c.reverse { ",reverse" } else { "" },   // after the fit, so it holds canvas-sized frames
            i = c.input, a = c.from, b = c.to, orient = crate::editor::orient_basic(&c.edit), fit = fit_filter(&c.fit, cw, ch), fx = crate::animfx::fx_filter(&c.fx, cw, ch, fps)
        ));
        let vol = if c.mute { 0.0 } else { c.volume / 100.0 };
        if c.has_audio {
            let t = crate::editor::tempo_chain(sp);
            let t = if t.is_empty() { String::new() } else { format!(",{t}") };
            let t = if c.reverse { format!(",areverse{t}") } else { t };
            f.push(format!(
                "[{i}:a]atrim=start={a:.3}:end={b:.3},asetpts=PTS-STARTPTS{t},aresample=48000,aformat=channel_layouts=stereo,volume={vol:.3}{fade}[ca{n}]",
                i = c.input, a = c.from, b = c.to, fade = crate::editor::fade_filter(&c.edit)
            ));
        } else {
            f.push(format!("anullsrc=r=48000:cl=stereo,atrim=duration={d:.3},asetpts=PTS-STARTPTS[ca{n}]", d = c.len()));
        }
        segs.push_str(&format!("[cv{n}][ca{n}]"));
        n += 1;
        at = c.end();
    }
    f.push(format!("{segs}concat=n={n}:v=1:a=1[vtl][atl]"));
    (f, at)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clip(input: usize, from: f64, to: f64, start: f64) -> TlClip {
        TlClip { input, from, to, start, speed: 1.0, zoom: 1.0, fit: "fit".into(), volume: 100.0, mute: false, has_audio: true, fx: Default::default(), edit: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: Vec::new(), look: None, reverse: false }
    }

    #[test]
    fn two_back_to_back_clips_concat_without_gap() {
        let (f, total) = timeline_filters(&[clip(0, 0.0, 5.0, 0.0), clip(1, 2.0, 6.0, 5.0)], 1920, 1080, 60);
        assert!((total - 9.0).abs() < 1e-9);
        assert!(f.last().unwrap().contains("concat=n=2:v=1:a=1[vtl][atl]"));
        assert!(!f.iter().any(|s| s.contains("color=c=black")));
    }

    #[test]
    fn mirror_turn_and_fade_reach_an_added_video() {
        let mut c = clip(1, 0.0, 4.0, 0.0);
        c.edit = crate::editor::ClipEdit { flip_h: true, rot: 90, fade_out: 1.0, fade_total: 4.0, ..Default::default() };
        let (f, _) = timeline_filters(&[c], 1920, 1080, 60);
        let v = f.iter().find(|s| s.contains("[cv0]")).unwrap();
        assert!(v.contains(",hflip,transpose=1,"), "{v}");
        let a = f.iter().find(|s| s.contains("[ca0]")).unwrap();
        assert!(a.contains("eval=frame"), "{a}");
        let (plain, _) = timeline_filters(&[clip(1, 0.0, 4.0, 0.0)], 1920, 1080, 60);
        assert!(!plain.iter().any(|s| s.contains("hflip") || s.contains("eval=frame")));
    }

    #[test]
    fn gap_becomes_black_and_silence() {
        let (f, total) = timeline_filters(&[clip(0, 0.0, 2.0, 0.0), clip(0, 0.0, 2.0, 5.0)], 1280, 720, 30);
        assert!((total - 7.0).abs() < 1e-9);
        assert!(f.iter().any(|s| s.starts_with("color=c=black:s=1280x720:r=30:d=3.000")));
        assert!(f.iter().any(|s| s.starts_with("anullsrc") && s.contains("duration=3.000")));
        assert!(f.last().unwrap().contains("concat=n=3"));
    }

    #[test]
    fn leading_gap_when_first_clip_starts_late() {
        let (f, _) = timeline_filters(&[clip(0, 0.0, 2.0, 1.5)], 640, 360, 30);
        assert!(f.last().unwrap().contains("concat=n=2"));
    }

    #[test]
    fn fill_crops_and_fit_pads() {
        let mut c = clip(0, 0.0, 1.0, 0.0);
        c.fit = "fill".into();
        assert!(timeline_filters(&[c.clone()], 100, 100, 30).0[0].contains("crop=100:100"));
        c.fit = "fit".into();
        assert!(timeline_filters(&[c], 100, 100, 30).0[0].contains("pad=100:100"));
    }

    #[test]
    fn speed_and_mute_and_missing_audio() {
        let mut c = clip(0, 0.0, 4.0, 0.0);
        c.speed = 2.0;
        c.mute = true;
        let (f, total) = timeline_filters(&[c], 100, 100, 30);
        assert!((total - 2.0).abs() < 1e-9);
        assert!(f[0].contains("/2.0000"));
        assert!(f[1].contains("atempo=2") && f[1].contains("volume=0.000"));
        let mut d = clip(0, 0.0, 1.0, 0.0);
        d.has_audio = false;
        assert!(timeline_filters(&[d], 100, 100, 30).0[1].starts_with("anullsrc"));
    }

    #[test]
    fn clips_are_ordered_by_timeline_start() {
        let (f, _) = timeline_filters(&[clip(1, 0.0, 1.0, 3.0), clip(0, 0.0, 1.0, 0.0)], 100, 100, 30);
        assert!(f[0].starts_with("[0:v]"));
    }
}
