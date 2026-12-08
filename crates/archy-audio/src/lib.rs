//! Audio for clips: WASAPI capture of the whole PC, a single app (game,
//! Discord) or the microphone, encoded live to AAC.
//!
//! Each source runs on its own thread, wakes only when Windows hands it audio,
//! and keeps only compressed AAC (~1.2 MB per minute per track) — never raw PCM.
//! Packet times use the same QPC clock as screen capture, so audio and video
//! line up without any extra syncing.

mod aac;
mod capture;
mod denoise;
mod mix;
mod pcm;
mod process;
mod resample;

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{sync_channel, TrySendError};
use std::sync::Arc;
use std::thread::JoinHandle;

pub use aac::{silence, AacInfo};
pub use denoise::{Filter, MicFilter, GATE_OFF};
pub use pcm::{listen_microphone, monitor_microphone};
pub use process::{app_icon_png, cache_icon, cached_icon, find_chat_app, find_process_matching, game_audio_root, find_root_process, is_chat_app, playing_apps, save_icon};
use windows::core::{Error, Result};
use windows::Win32::Foundation::E_FAIL;

/// 48 kHz stereo 16-bit everywhere: what the AAC encoder takes, and what
/// Windows converts any device or app to for us.
pub const SAMPLE_RATE: u32 = 48_000;
pub const CHANNELS: u32 = 2;

#[derive(Clone, Debug)]
pub enum Source {
    /// Everything an output device plays. `None` = Windows' default output.
    System { device: Option<String> },
    /// One app and the processes it starts (e.g. a game, or Discord).
    Process { pid: u32 },
    /// A microphone. `None` = Windows' default microphone.
    Microphone { device: Option<String> },
    /// An output device's mix plus a microphone, added together (track 1, so
    /// single-track players still hear your voice).
    Mix {
        output: Option<String>,
        mic: Option<String>,
    },
}

pub use capture::{default_device_id, list_devices, AudioDevice};

/// A track volume in percent (0-200), shared with the settings so a change
/// applies to the next audio at once, without restarting the recording.
pub type Volume = Arc<AtomicU32>;

/// Volumes for one track: `main` for the source; `mic` is the microphone's
/// share when the track mixes one in (`Source::Mix`).
#[derive(Clone, Debug)]
pub struct Volumes {
    pub main: Volume,
    pub mic: Volume,
    /// Noise suppression and gate for the microphone (wherever it is recorded).
    pub mic_filter: MicFilter,
}

impl Default for Volumes {
    fn default() -> Self {
        Self {
            main: Arc::new(AtomicU32::new(100)),
            mic: Arc::new(AtomicU32::new(100)),
            mic_filter: MicFilter::default(),
        }
    }
}

/// Audio threads must never be starved: Archy's process runs low-priority and
/// throttled (efficiency mode), and on a busy CPU (a 4-core laptop running a
/// game) a capture thread that wakes late lets Windows' buffer overflow, which
/// is heard as choppy, garbled audio. This puts the calling thread in Windows'
/// "Audio" scheduling class (MMCSS) and exempts it from power throttling.
pub(crate) fn audio_thread() {
    use windows::core::w;
    use windows::Win32::System::Threading::{
        AvSetMmThreadCharacteristicsW, GetCurrentThread, SetThreadInformation,
        ThreadPowerThrottling, THREAD_POWER_THROTTLING_CURRENT_VERSION,
        THREAD_POWER_THROTTLING_EXECUTION_SPEED, THREAD_POWER_THROTTLING_STATE,
    };
    unsafe {
        let mut index = 0u32;
        let _ = AvSetMmThreadCharacteristicsW(w!("Audio"), &mut index);
        let state = THREAD_POWER_THROTTLING_STATE {
            Version: THREAD_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: THREAD_POWER_THROTTLING_EXECUTION_SPEED,
            StateMask: 0,
        };
        let _ = SetThreadInformation(
            GetCurrentThread(),
            ThreadPowerThrottling,
            &state as *const _ as *const _,
            std::mem::size_of::<THREAD_POWER_THROTTLING_STATE>() as u32,
        );
    }
}

/// Rounds off peaks instead of hard clipping (louder than 100% would crackle).
pub(crate) fn soft_limit(x: f32) -> i16 {
    let s = x / 32768.0;
    let y = if s.abs() <= 0.8 {
        s
    } else {
        s.signum() * (0.8 + 0.2 * ((s.abs() - 0.8) / 0.2).tanh())
    };
    (y * 32767.0) as i16
}

/// `pcm` at `percent` volume, into `out` (reused buffer). None at 100%: use as is.
pub(crate) fn with_volume<'a>(pcm: &'a [i16], percent: u32, out: &'a mut Vec<i16>) -> &'a [i16] {
    if percent == 100 {
        return pcm;
    }
    let gain = percent as f32 / 100.0;
    out.clear();
    out.extend(pcm.iter().map(|&s| soft_limit(s as f32 * gain)));
    out
}

/// One encoded AAC frame (1024 samples, ~21 ms).
pub struct AudioPacket<'a> {
    pub data: &'a [u8],
    /// 100 ns QPC units, same clock as captured video frames.
    pub time: i64,
    pub duration: i64,
}

/// A dead track retries every ~250 ms, so one that fell with a device reset is back the moment Windows has the device again.
const RETRY_STEPS: u32 = 5;
const RETRY_STEP: std::time::Duration = std::time::Duration::from_millis(50);
/// An app's track is rebound this many times without delivering a packet before it gives up (~5 s).
const APP_RETRIES: u32 = 20;

/// Waits a moment before a dead device track is restarted on whatever Windows now offers.
/// True when the track should give up instead: it was asked to stop, or it follows one app
/// that keeps failing (an app that closed won't come back under the same process id).
fn retry_gone_device(source: &Source, stop: &AtomicBool, failures_in_a_row: u32) -> bool {
    if matches!(source, Source::Process { .. }) && failures_in_a_row >= APP_RETRIES {
        return true;
    }
    for _ in 0..RETRY_STEPS {
        if stop.load(Ordering::Acquire) {
            return true;
        }
        std::thread::sleep(RETRY_STEP);
    }
    stop.load(Ordering::Acquire)
}

/// How a track is doing, shared with the app so it can warn the moment one dies.
#[derive(Default)]
pub struct Health {
    /// Times the track died on its own (not counting a switch to a new default device).
    deaths: AtomicU32,
    /// Dead and not yet delivering audio again.
    down: AtomicBool,
}

impl Health {
    pub fn deaths(&self) -> u32 {
        self.deaths.load(Ordering::Acquire)
    }

    pub fn is_down(&self) -> bool {
        self.down.load(Ordering::Acquire)
    }

    fn died(&self) {
        self.deaths.fetch_add(1, Ordering::AcqRel);
        self.down.store(true, Ordering::Release);
    }

    fn alive(&self) {
        if self.down.load(Ordering::Relaxed) {
            self.down.store(false, Ordering::Release);
        }
    }
}

pub struct AudioCapture {
    stop: Arc<AtomicBool>,
    health: Arc<Health>,
    thread: Option<JoinHandle<()>>,
    pub info: AacInfo,
}

impl AudioCapture {
    /// Starts capturing `source`; `on_packet` receives every AAC frame in order.
    pub fn start(
        source: Source,
        bitrate_kbps: u32,
        volumes: Volumes,
        mut on_packet: impl FnMut(AudioPacket) + Send + 'static,
    ) -> Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let (ready_tx, ready_rx) = sync_channel::<Result<AacInfo>>(1);
        let thread_stop = stop.clone();
        let health = Arc::new(Health::default());
        let thread_health = health.clone();
        let mut on_packet = move |p: AudioPacket| {
            thread_health.alive();
            on_packet(p);
        };
        let thread_health = health.clone();
        let thread = std::thread::Builder::new()
            .name("archy-audio".into())
            .spawn(move || {
                let mut failures = 0u32;
                loop {
                    let result = match source.clone() {
                        Source::Mix { output, mic } => mix::run(
                            output,
                            mic,
                            bitrate_kbps,
                            &volumes,
                            &thread_stop,
                            &ready_tx,
                            &mut on_packet,
                        ),
                        other => capture::run(
                            matches!(other, Source::Microphone { .. })
                                .then(|| Filter::new(volumes.mic_filter.clone())),
                            other,
                            bitrate_kbps,
                            &volumes.main,
                            &thread_stop,
                            &ready_tx,
                            &mut on_packet,
                        ),
                    };
                    let Err(e) = result else { break };
                    let switched = e.code() == capture::DEFAULT_CHANGED;
                    let e_code = e.code();
                    if e_code == capture::STALLED {
                        eprintln!("audio: {source:?} track stalled, restarting");
                    }
                    // Disconnected = `start` already returned, so this track was running and died
                    // (the default mic or speakers changed, a headset was unplugged...).
                    // Otherwise it is a start-up failure, reported to `start`.
                    let was_running = matches!(ready_tx.try_send(Err(e)), Err(TrySendError::Disconnected(_)));
                    if !was_running {
                        break;
                    }
                    // A switch to a new default device is quiet and instant; anything else is a death.
                    if switched {
                        continue;
                    }
                    // A stall restart is quiet, but does not skip the wait: it must not spin.
                    failures = if thread_health.is_down() { failures + 1 } else { 1 };
                    if e_code != capture::STALLED {
                        thread_health.died();
                    }
                    if retry_gone_device(&source, &thread_stop, failures) {
                        break;
                    }
                }
            })
            .map_err(|e| Error::new(E_FAIL, e.to_string()))?;
        let info = ready_rx
            .recv()
            .map_err(|_| Error::new(E_FAIL, "audio thread exited during start-up"))??;
        Ok(Self {
            stop,
            health,
            thread: Some(thread),
            info,
        })
    }
}

impl AudioCapture {
    /// This track's health: has it died, is it down right now.
    pub fn health(&self) -> &Arc<Health> {
        &self.health
    }

    /// Asks the capture to stop (returns at once; the thread ends on its own).
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Release);
    }
}

impl Drop for AudioCapture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}
