//! Streaming stereo resampler (windowed sinc, low-passed when going down), so a
//! device is captured at the rate it already runs at (no Windows rate conversion,
//! which added hiss on some USB mics) and brought to the encoder's rate here.
//! A plain linear one aliased a 96 kHz interface into harsh, "cooked" highs.

use windows::Win32::Media::Audio::IAudioClient;
use windows::Win32::System::Com::CoTaskMemFree;

use crate::{CHANNELS, SAMPLE_RATE};

/// The rate the device's shared-mode mix runs at (what Windows uses for it).
pub(crate) fn device_rate(client: &IAudioClient) -> u32 {
    unsafe {
        let Ok(fmt) = client.GetMixFormat() else { return SAMPLE_RATE };
        let rate = std::ptr::addr_of!((*fmt).nSamplesPerSec).read_unaligned();
        CoTaskMemFree(Some(fmt as *const _));
        if (8_000..=384_000).contains(&rate) { rate } else { SAMPLE_RATE }
    }
}

/// Zero crossings of the low-pass on each side of the output sample: sharper = cleaner, dearer.
const LOBES: f64 = 10.0;
/// Where the low-pass starts, as a share of the lower of the two Nyquist rates (leaves a transition band).
const CUTOFF: f64 = 0.95;
/// Kernel table resolution over one half-width.
const TABLE: usize = 2048;

pub(crate) struct Resampler {
    step: f64,
    /// Kernel half-width in input frames.
    half: f64,
    /// Blackman-windowed sinc over 0..=1 of the half-width, already scaled by the cutoff.
    kernel: Vec<f32>,
    /// Input frames kept (stereo), the first being absolute frame `base`.
    hist: Vec<[f32; 2]>,
    base: i64,
    /// Next output position, in absolute input frames.
    pos: f64,
}

impl Resampler {
    /// `None` when the device already runs at the encoder's rate.
    pub fn new(from: u32) -> Option<Self> {
        if from == SAMPLE_RATE {
            return None;
        }
        let step = from as f64 / SAMPLE_RATE as f64;
        // Going down, the input must be low-passed below the OUTPUT's Nyquist; going up, below the input's.
        let cut = CUTOFF * (1.0 / step).min(1.0);
        let half = LOBES / cut;
        let kernel = (0..=TABLE)
            .map(|i| {
                let u = i as f64 / TABLE as f64;
                let x = std::f64::consts::PI * LOBES * u;
                let sinc = if x == 0.0 { 1.0 } else { x.sin() / x };
                let w = 0.42 + 0.5 * (std::f64::consts::PI * u).cos() + 0.08 * (2.0 * std::f64::consts::PI * u).cos();
                (cut * sinc * w) as f32
            })
            .collect();
        // Start with silence before the first frame so the first outputs have a full kernel.
        let lead = half.ceil() as i64;
        Some(Self { step, half, kernel, hist: vec![[0.0; 2]; lead as usize], base: -lead, pos: 0.0 })
    }

    fn weight(&self, d: f64) -> f32 {
        let u = d.abs() / self.half * TABLE as f64;
        let i = u as usize;
        if i >= TABLE {
            return 0.0;
        }
        let f = (u - i as f64) as f32;
        self.kernel[i] * (1.0 - f) + self.kernel[i + 1] * f
    }

    /// Appends the resampled `input` (interleaved stereo) to `out`.
    pub fn process(&mut self, input: &[i16], out: &mut Vec<i16>) {
        let ch = CHANNELS as usize;
        self.hist.extend(input.chunks_exact(ch).map(|f| [f[0] as f32, f[1] as f32]));
        let end = self.base + self.hist.len() as i64;
        // An output needs every input frame up to `half` ahead of it.
        while self.pos + self.half < end as f64 {
            let lo = (self.pos - self.half).ceil() as i64;
            let hi = (self.pos + self.half).floor() as i64;
            let (mut acc, mut norm) = ([0.0f32; 2], 0.0f32);
            for k in lo..=hi {
                let w = self.weight(k as f64 - self.pos);
                let f = self.hist[(k - self.base) as usize];
                acc[0] += w * f[0];
                acc[1] += w * f[1];
                norm += w;
            }
            // Dividing by the weights' sum keeps a steady level exactly steady.
            let g = if norm.abs() > 1e-6 { 1.0 / norm } else { 0.0 };
            out.push((acc[0] * g).round().clamp(-32768.0, 32767.0) as i16);
            out.push((acc[1] * g).round().clamp(-32768.0, 32767.0) as i16);
            self.pos += self.step;
        }
        let keep_from = ((self.pos - self.half).ceil() as i64).max(self.base);
        let drop = (keep_from - self.base) as usize;
        self.hist.drain(..drop);
        self.base = keep_from;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(rate: u32, hz: f64, secs: f64, amp: f64) -> Vec<i16> {
        (0..(rate as f64 * secs) as usize)
            .flat_map(|n| {
                let v = (amp * (2.0 * std::f64::consts::PI * hz * n as f64 / rate as f64).sin()) as i16;
                [v, v]
            })
            .collect()
    }

    fn run(from: u32, input: &[i16], chunk: usize) -> Vec<i16> {
        let mut r = Resampler::new(from).unwrap();
        let mut out = Vec::new();
        for c in input.chunks(chunk * 2) {
            r.process(c, &mut out);
        }
        out
    }

    /// RMS of the left channel, ignoring the first and last 2000 frames (filter ramp).
    fn rms(pcm: &[i16]) -> f64 {
        let l: Vec<f64> = pcm.chunks_exact(2).map(|f| f[0] as f64).collect();
        let body = &l[2000..l.len() - 2000];
        (body.iter().map(|v| v * v).sum::<f64>() / body.len() as f64).sqrt()
    }

    #[test]
    fn length_follows_the_rate_ratio() {
        let out = run(44_100, &vec![1000i16; 441 * 2 * 100], 441);
        let frames = out.len() / 2;
        assert!((frames as i64 - 48_000).abs() <= 40, "{frames}");
        assert!(out[200..out.len() - 200].iter().all(|&s| (s as i32 - 1000).abs() <= 1));
        assert!(Resampler::new(SAMPLE_RATE).is_none());
    }

    #[test]
    fn a_tone_keeps_its_level_in_both_directions() {
        for from in [44_100u32, 96_000, 192_000] {
            let out = run(from, &tone(from, 1000.0, 1.0, 10_000.0), 480);
            let want = 10_000.0 / 2f64.sqrt();
            assert!((rms(&out) / want - 1.0).abs() < 0.02, "{from}: {}", rms(&out));
        }
    }

    #[test]
    fn going_down_removes_what_would_alias() {
        // 30 kHz at 96 kHz is above the output's 24 kHz Nyquist: linear folds it to an audible 18 kHz.
        let out = run(96_000, &tone(96_000, 30_000.0, 1.0, 10_000.0), 480);
        assert!(rms(&out) < 100.0, "aliased energy {}", rms(&out));
    }

    #[test]
    fn chunk_size_does_not_change_the_result() {
        let input = tone(96_000, 3000.0, 0.5, 8000.0);
        let (a, b) = (run(96_000, &input, 480), run(96_000, &input, 1000));
        let n = a.len().min(b.len());
        assert!(n > 40_000 && a[..n] == b[..n]);
    }
}
