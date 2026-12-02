//! Track 1: everything the PC plays *plus your microphone*, mixed in sync.
//!
//! Most players (Discord, phones, Windows' own) only play a clip's first audio
//! track, and system loopback never contains the mic, so without this your own
//! voice was missing when clips were watched. Both devices are read here,
//! lined up by their QPC timestamps, added together and encoded once.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::Arc;
use std::time::Duration;

use windows::core::Result;
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

use crate::aac::{AacEncoder, AacInfo};
use crate::capture::{device_client, pcm_format, DefaultWatch};
use crate::resample::{device_rate, Resampler};
use crate::{AudioPacket, CHANNELS, SAMPLE_RATE};

const HNS: i64 = 10_000_000;
/// Frames per mixed block (one AAC frame).
const BLOCK: usize = 1024;
/// Gaps longer than this in a device's timeline are filled with silence.
const GAP: i64 = 200_000;
/// Stop waiting for the slower device after this much lag.
const MAX_WAIT: i64 = 1_500_000;

fn frames_to_hns(frames: i64) -> i64 {
    frames * HNS / SAMPLE_RATE as i64
}

fn hns_to_frames(hns: i64) -> i64 {
    hns * SAMPLE_RATE as i64 / HNS
}

/// PCM from one device on the shared QPC clock.
#[derive(Default)]
struct Timeline {
    /// Time of `buf[0]` (100 ns).
    start: Option<i64>,
    /// Interleaved stereo i16.
    buf: VecDeque<i16>,
}

impl Timeline {
    fn end(&self) -> Option<i64> {
        self.start
            .map(|s| s + frames_to_hns((self.buf.len() / CHANNELS as usize) as i64))
    }

    fn push(&mut self, time: i64, pcm: &[i16]) {
        let mut pcm = pcm;
        if let Some(end) = self.end() {
            let gap = time - end;
            if gap > GAP {
                let fill = hns_to_frames(gap.min(20_000_000)) as usize * CHANNELS as usize;
                self.buf.extend(std::iter::repeat_n(0, fill));
            } else if gap < -GAP {
                // A device clock running fast delivers more samples than real time;
                // left alone the surplus queues up and that source drifts ever later.
                let skip = (hns_to_frames(-gap) as usize * CHANNELS as usize).min(pcm.len());
                pcm = &pcm[skip..];
            }
        } else {
            self.start = Some(time);
        }
        self.buf.extend(pcm.iter().copied());
    }

    /// Adds this device's samples for `[from, from + BLOCK)` into `out`, and
    /// drops everything before the block's end.
    fn mix_into(&mut self, from: i64, out: &mut [i32], percent: u32) {
        let percent = percent as i32;
        let Some(start) = self.start else { return };
        let offset = hns_to_frames(from - start);
        for (i, slot) in out.chunks_mut(CHANNELS as usize).enumerate() {
            let frame = offset + i as i64;
            if frame < 0 {
                continue;
            }
            let at = frame as usize * CHANNELS as usize;
            for (c, v) in slot.iter_mut().enumerate() {
                if let Some(&s) = self.buf.get(at + c) {
                    *v += s as i32 * percent / 100;
                }
            }
        }
        let consumed =
            (offset + BLOCK as i64).clamp(0, (self.buf.len() / CHANNELS as usize) as i64);
        self.buf.drain(..consumed as usize * CHANNELS as usize);
        self.start = Some(start + frames_to_hns(consumed));
    }
}

/// Starts capturing at the device's own rate; the resampler (if any) brings it to the encoder's.
fn open(client: &IAudioClient, loopback: bool) -> Result<(IAudioCaptureClient, Option<Resampler>)> {
    let mut flags = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    if loopback {
        flags |= AUDCLNT_STREAMFLAGS_LOOPBACK;
    }
    let rate = device_rate(client);
    unsafe {
        client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 2_000_000, 0, &pcm_format(rate), None)?;
        let capture = client.GetService()?;
        client.Start()?;
        Ok((capture, Resampler::new(rate)))
    }
}

fn drain(
    capture: &IAudioCaptureClient,
    into: &mut Timeline,
    mut filter: Option<&mut crate::denoise::Filter>,
    mut resampler: Option<&mut Resampler>,
) -> Result<()> {
    let mut filtered: Vec<i16> = Vec::new();
    let mut resampled: Vec<i16> = Vec::new();
    loop {
        let pending = unsafe { capture.GetNextPacketSize()? };
        if pending == 0 {
            return Ok(());
        }
        let mut data = std::ptr::null_mut();
        let mut frames = 0u32;
        let mut flags = 0u32;
        let mut qpc = 0u64;
        unsafe { capture.GetBuffer(&mut data, &mut frames, &mut flags, None, Some(&mut qpc))? };
        let samples = frames as usize * CHANNELS as usize;
        let silent = flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0 || data.is_null();
        let zeros = vec![0i16; if silent { samples } else { 0 }];
        let mut pcm: &[i16] = if silent { &zeros } else { unsafe { std::slice::from_raw_parts(data as *const i16, samples) } };
        if let Some(r) = resampler.as_deref_mut() {
            resampled.clear();
            r.process(pcm, &mut resampled);
            pcm = &resampled;
        }
        if silent {
            into.push(qpc as i64, &vec![0i16; pcm.len()]);
        } else {
            match filter.as_deref_mut().filter(|f| f.active()) {
                Some(f) => {
                    filtered.clear();
                    filtered.extend_from_slice(pcm);
                    f.process(&mut filtered, CHANNELS as usize);
                    into.push(qpc as i64, &filtered);
                }
                None => into.push(qpc as i64, pcm),
            }
        }
        unsafe { capture.ReleaseBuffer(frames)? };
    }
}

/// Runs the mix. A failure while following the default devices, after one of them changed, is
/// reported as a switch (`DEFAULT_CHANGED`), not a death.
pub fn run(
    output: Option<String>,
    mic: Option<String>,
    kbps: u32,
    volumes: &crate::Volumes,
    stop: &Arc<AtomicBool>,
    ready: &SyncSender<Result<AacInfo>>,
    on_packet: &mut dyn FnMut(AudioPacket),
) -> Result<()> {
    let mut watches = [
        output.is_none().then(|| DefaultWatch::new(false)),
        mic.is_none().then(|| DefaultWatch::new(true)),
    ];
    let result = run_on(output, mic, kbps, volumes, stop, ready, on_packet, &mut watches);
    match result {
        Err(e) if e.code() != crate::capture::DEFAULT_CHANGED && watches.iter_mut().flatten().any(DefaultWatch::moved_now) => Err(DefaultWatch::error()),
        other => other,
    }
}

#[allow(clippy::too_many_arguments)]
fn run_on(
    output: Option<String>,
    mic: Option<String>,
    kbps: u32,
    volumes: &crate::Volumes,
    stop: &Arc<AtomicBool>,
    ready: &SyncSender<Result<AacInfo>>,
    on_packet: &mut dyn FnMut(AudioPacket),
    watches: &mut [Option<DefaultWatch>; 2],
) -> Result<()> {
    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
    crate::audio_thread();
    let sys_client = device_client(eRender, output.as_deref())?;
    let mic_client = device_client(eCapture, mic.as_deref())?;
    let (sys, mut sys_rs) = open(&sys_client, true)?;
    let (mic_cap, mut mic_rs) = open(&mic_client, false)?;
    let mut encoder = AacEncoder::new(kbps)?;
    let _ = ready.send(Ok(encoder.info.clone()));

    let (mut a, mut b) = (Timeline::default(), Timeline::default());
    let mut mic_filter = crate::denoise::Filter::new(volumes.mic_filter.clone());
    let mut out_start: Option<i64> = None;
    let mut out_frames: i64 = 0;
    let mut mixed = vec![0i32; BLOCK * CHANNELS as usize];
    let mut pcm = vec![0i16; BLOCK * CHANNELS as usize];
    let mut emit = |data: &[u8], time: i64, duration: i64| {
        on_packet(AudioPacket {
            data,
            time,
            duration,
        })
    };

    while !stop.load(Ordering::Acquire) {
        // Two devices without a shared event: a 10 ms poll is cheap and keeps latency low.
        std::thread::sleep(Duration::from_millis(10));
        if watches.iter_mut().flatten().any(DefaultWatch::changed) {
            unsafe {
                let _ = sys_client.Stop();
                let _ = mic_client.Stop();
            }
            return Err(DefaultWatch::error());
        }
        drain(&sys, &mut a, None, sys_rs.as_mut())?;
        drain(&mic_cap, &mut b, Some(&mut mic_filter), mic_rs.as_mut())?;
        let ends = [a.end(), b.end()];
        let Some(latest) = ends.iter().flatten().copied().max() else {
            continue;
        };
        let base = *out_start.get_or_insert_with(|| {
            [a.start, b.start]
                .iter()
                .flatten()
                .copied()
                .min()
                .unwrap_or(latest)
        });
        loop {
            let from = base + frames_to_hns(out_frames);
            let to = from + frames_to_hns(BLOCK as i64);
            // Wait until both devices have covered this block, unless one has gone
            // quiet (an idle output sends nothing) for longer than MAX_WAIT.
            let covered = ends.iter().all(|e| e.is_some_and(|e| e >= to));
            if !(covered || latest - to > MAX_WAIT) || latest < to {
                break;
            }
            mixed.iter_mut().for_each(|v| *v = 0);
            a.mix_into(from, &mut mixed, volumes.main.load(Ordering::Relaxed));
            b.mix_into(from, &mut mixed, volumes.mic.load(Ordering::Relaxed));
            // Two loud sources (or >100% volume) can add up past full scale:
            // round the peaks off rather than clip.
            for (o, m) in pcm.iter_mut().zip(&mixed) {
                *o = crate::soft_limit(*m as f32);
            }
            encoder.encode(&pcm, from, &mut emit)?;
            out_frames += BLOCK as i64;
        }
    }
    unsafe {
        let _ = sys_client.Stop();
        let _ = mic_client.Stop();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fast_device_clock_is_trimmed() {
        let mut t = Timeline::default();
        let block = vec![1i16; BLOCK * CHANNELS as usize];
        t.push(0, &block);
        // Claims to start 0.5 s before where the last block ended: the overlap is dropped.
        let end = t.end().unwrap();
        t.push(end - 5_000_000, &block);
        assert!(t.end().unwrap() - end < frames_to_hns(BLOCK as i64));
    }
}
