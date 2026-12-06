//! Voice clipping: "Archy, clip that" saves a clip, no key needed.
//!
//! A small on-device keyword spotter (archy-voice) listens to the same
//! microphone Archy records, for only the user's phrases. Nothing leaves the PC.
//! A heard phrase is posted to the tray window as a message.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};

use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::UI::WindowsAndMessaging::{IsWindow, PostMessageW};

/// WPARAM posted when the helper couldn't start listening; LPARAM is one of the
/// `FAIL_*` codes below.
pub const VOICE_ERROR: usize = usize::MAX;
const FAIL_FILES: isize = 1;
pub const FAIL_ENGINE: isize = 2;
const FAIL_MIC: isize = 3;

/// The voice helper process. The keyword engine (onnxruntime) aborts the whole
/// process on an internal error, so it runs apart from the recorder: if it ever
/// dies, recording and hotkeys carry on.
pub struct VoiceListener {
    child: Option<std::process::Child>,
}

/// Folder (under `%APPDATA%\Archy\captions`) of the Parakeet 110m model the
/// Captions page downloads; the voice detector reuses it.
const PARAKEET_DIR: &str = "sherpa-onnx-nemo-parakeet_tdt_ctc_110m-en-36000-int8";
/// After one detector hears the phrase, the other may hear the same words a
/// moment later; that second hit is ignored for this long.
const REFRACTORY_SECS: f64 = 2.5;
/// How often the helper writes its own CPU use to the log.
const CPU_LOG_SECS: u64 = 60;

/// Which listener hears the phrase.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Engine {
    /// The tiny keyword model: always on, very light.
    Spotter,
    /// A real speech model that runs only while you talk, then checks the words.
    Parakeet,
    /// Both: either one hearing the phrase clips.
    Both,
}

impl Engine {
    pub fn parse(s: &str) -> Self {
        match s {
            "parakeet" => Self::Parakeet,
            "both" => Self::Both,
            _ => Self::Spotter,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Spotter => "spotter",
            Self::Parakeet => "parakeet",
            Self::Both => "both",
        }
    }

    fn uses_spotter(self) -> bool {
        self != Self::Parakeet
    }

    fn uses_parakeet(self) -> bool {
        self != Self::Spotter
    }
}

/// Where the Parakeet model lives, if it has been downloaded.
fn parakeet_model() -> Option<std::path::PathBuf> {
    let dir = archy_core::settings::app_dir().join("captions").join(PARAKEET_DIR);
    let has_model = std::fs::read_dir(&dir)
        .map(|d| d.flatten().any(|e| e.path().extension().is_some_and(|x| x == "onnx")))
        .unwrap_or(false);
    has_model.then_some(dir)
}

/// What the helper listens for; a change restarts it.
#[derive(Clone, PartialEq, Debug)]
pub struct VoiceConfig {
    pub phrases: Vec<String>,
    /// Microphone device id; empty = Windows' default.
    pub mic: String,
    pub tuning: archy_voice::Tuning,
    /// Learned ways the user says phrase `i` (from calibration).
    pub learned: Vec<(usize, String)>,
    pub engine: Engine,
    /// Parakeet model folder; set whenever `engine` uses it.
    pub model: Option<std::path::PathBuf>,
}

/// What to listen for, from the settings (`None` when there are no phrases).
/// Shared by the tray's listener and the voice test, so the test hears exactly
/// what the tray would.
pub fn config(s: &archy_core::settings::Settings) -> Option<VoiceConfig> {
    let phrases: Vec<String> = s
        .voice_phrases
        .iter()
        .map(|p| p.text.clone())
        .filter(|t| !t.trim().is_empty())
        .collect();
    if phrases.is_empty() {
        return None;
    }
    let base = match (s.voice_sensitivity, &s.voice_tuning) {
        (0, Some(t)) => archy_voice::Tuning { score: t.score, paths: t.paths, threshold: t.threshold },
        (v, _) => archy_voice::Tuning::preset(v),
    };
    // A Parakeet choice without the downloaded model quietly listens the old way.
    let model = parakeet_model();
    let engine = match Engine::parse(&s.voice_engine) {
        e if e.uses_parakeet() && model.is_none() => Engine::Spotter,
        e => e,
    };
    Some(VoiceConfig {
        engine,
        model: if engine.uses_parakeet() { model } else { None },
        phrases,
        mic: s.mic_device.clone(),
        tuning: base.adjusted(s.voice_fine_tune),
        // Learned takes belong to the phrase that was calibrated, if it's still there.
        learned: match &s.voice_tuning {
            Some(t) => s
                .voice_phrases
                .iter()
                .position(|p| p.text == t.phrase)
                .map(|i| t.learned.iter().map(|l| (i, l.clone())).collect())
                .unwrap_or_default(),
            None => Vec::new(),
        },
    })
}

impl VoiceListener {
    /// Starts the helper; when phrase `i` is heard it posts `message` with
    /// WPARAM = i to `window` (or WPARAM = VOICE_ERROR on failure).
    pub fn start(config: &VoiceConfig, window: isize, message: u32) -> std::io::Result<Self> {
        let exe = std::env::current_exe()?;
        let mic = if config.mic.is_empty() { "-" } else { &config.mic };
        let child = std::process::Command::new(exe)
            .arg("--voice-host")
            .arg(window.to_string())
            .arg(message.to_string())
            .arg(config.tuning.score.to_string())
            .arg(config.tuning.paths.to_string())
            .arg(config.tuning.threshold.to_string())
            .arg(mic)
            .arg(config.phrases.join("|"))
            .arg(
                config
                    .learned
                    .iter()
                    .map(|(i, t)| format!("{i}:{t}"))
                    .collect::<Vec<_>>()
                    .join("|"),
            )
            .arg(config.engine.as_str())
            .arg(config.model.as_deref().map(|m| m.as_os_str()).unwrap_or_default())
            .spawn()?;
        Ok(Self { child: Some(child) })
    }
}

impl VoiceListener {
    /// Whether the helper has stopped (mic unplugged or changed, engine crash).
    pub fn exited(&mut self) -> bool {
        match self.child.as_mut() {
            Some(c) => !matches!(c.try_wait(), Ok(None)),
            None => true,
        }
    }
}

impl Drop for VoiceListener {
    /// Ends the helper at once, without waiting on it.
    fn drop(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            std::thread::spawn(move || {
                let _ = c.wait();
            });
        }
    }
}

fn post(window: isize, message: u32, wparam: usize, lparam: isize) {
    unsafe {
        let _ = PostMessageW(Some(HWND(window as *mut _)), message, WPARAM(wparam), LPARAM(lparam));
    }
}

/// Entry point of the helper process
/// (`archy.exe --voice-host <hwnd> <msg> <score> <paths> <threshold> <mic|-> <a|b|c> [<i:tokens|...> [<engine> [<parakeet dir>]]]`).
pub fn host_main(args: &[String], log: fn(&str)) {
    let (Some(window), Some(message), Some(score), Some(paths), Some(threshold), Some(mic), Some(phrases)) = (
        args.first().and_then(|a| a.parse::<isize>().ok()),
        args.get(1).and_then(|a| a.parse::<u32>().ok()),
        args.get(2).and_then(|a| a.parse::<f32>().ok()),
        args.get(3).and_then(|a| a.parse::<u32>().ok()),
        args.get(4).and_then(|a| a.parse::<f32>().ok()),
        args.get(5),
        args.get(6),
    ) else {
        return;
    };
    let tuning = archy_voice::Tuning { score, paths, threshold };
    let learned: Vec<(usize, String)> = args
        .get(7)
        .map(|a| {
            a.split('|')
                .filter_map(|e| e.split_once(':'))
                .filter_map(|(i, t)| Some((i.parse().ok()?, t.to_string())))
                .collect()
        })
        .unwrap_or_default();
    let engine = Engine::parse(args.get(8).map(String::as_str).unwrap_or(""));
    let model = args.get(9).filter(|m| !m.is_empty()).map(std::path::PathBuf::from);
    normal_priority();
    let phrases: Vec<String> = phrases.split('|').map(str::to_string).collect();
    let mic = (mic != "-").then_some(mic.as_str());

    let Some(dir) = archy_voice::find_dir() else {
        log("voice: the voice files are missing (reinstall Archy to get them)");
        post(window, message, VOICE_ERROR, FAIL_FILES);
        return;
    };
    let config = VoiceConfig {
        phrases: phrases.clone(),
        mic: String::new(),
        tuning,
        learned,
        engine,
        model,
    };
    let mut detector = match Detector::new(&dir, &config) {
        Ok(d) => d,
        Err(e) => {
            log(&format!("voice: {e}"));
            post(window, message, VOICE_ERROR, FAIL_ENGINE);
            return;
        }
    };

    // Stop when the tray window goes away (Archy quit or crashed).
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(500));
        if !unsafe { IsWindow(Some(HWND(window as *mut _))) }.as_bool() {
            flag.store(true, Ordering::Release);
            return;
        }
    });

    log(&format!("voice: listening for {phrases:?} with the {} detector", engine.as_str()));
    let mut samples: Vec<f32> = Vec::new();
    let mut cpu = CpuMeter::new();
    let result = archy_audio::listen_microphone(mic, archy_voice::SAMPLE_RATE, &stop, &mut |pcm| {
        samples.clear();
        samples.extend(pcm.iter().map(|&s| s as f32 / 32768.0));
        if let Some(i) = detector.accept(&samples) {
            post(window, message, i, 0);
        }
        if let Some(percent) = cpu.report() {
            log(&format!("voice: {} detector used {percent:.1}% of one CPU core over the last {CPU_LOG_SECS} s", engine.as_str()));
        }
    });
    if let Err(e) = result {
        log(&format!("voice: microphone: {}", e.message()));
        post(window, message, VOICE_ERROR, FAIL_MIC);
    }
}

/// The helper inherits the recorder's below-normal priority; at that priority a
/// busy game could starve it and phrases would be heard late. It stays on the
/// recorder's efficiency cores.
fn normal_priority() {
    use windows::Win32::System::Threading::{GetCurrentProcess, SetPriorityClass, NORMAL_PRIORITY_CLASS};
    unsafe {
        let _ = SetPriorityClass(GetCurrentProcess(), NORMAL_PRIORITY_CLASS);
    }
}

/// The listeners behind one voice setting: the keyword spotter, a Parakeet
/// speech model, or both. Both get the raw mic audio; the spotter only sees
/// the parts around sound, Parakeet decodes on its own thread so the mic
/// callback never waits on it.
pub struct Detector {
    spotter: Option<archy_voice::Spotter>,
    gate: SpeechGate,
    parakeet: Option<ParakeetWorker>,
    started: std::time::Instant,
    refractory: Refractory,
}

/// Mic blocks the Parakeet thread may have waiting (about 30 s of audio). If it ever falls
/// that far behind, newer blocks are dropped instead of the queue growing without limit.
const WORKER_QUEUE_BLOCKS: usize = 3000;

struct ParakeetWorker {
    audio: mpsc::SyncSender<Vec<f32>>,
    hits: mpsc::Receiver<usize>,
}

impl ParakeetWorker {
    /// Loads the model on a new thread (the engine's handles stay on it) and
    /// waits until it is ready or has failed.
    fn start(dll_dir: &std::path::Path, model: &std::path::Path, phrases: &[String]) -> Result<Self, String> {
        let (audio_tx, audio_rx) = mpsc::sync_channel::<Vec<f32>>(WORKER_QUEUE_BLOCKS);
        let (hit_tx, hit_rx) = mpsc::channel::<usize>();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        let (dll_dir, model, phrases) = (dll_dir.to_path_buf(), model.to_path_buf(), phrases.to_vec());
        std::thread::spawn(move || {
            let asr = match archy_voice::captions::Asr::open(&dll_dir, &model, 1) {
                Ok(a) => a,
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                    return;
                }
            };
            let _ = ready_tx.send(Ok(()));
            let mut recognizer = archy_voice::trigger::Recognizer::new(asr, &phrases);
            // Ends when the detector (and so the sender) is dropped.
            for chunk in audio_rx {
                if let Some(i) = recognizer.accept(&chunk) {
                    if hit_tx.send(i).is_err() {
                        return;
                    }
                }
            }
        });
        ready_rx.recv().map_err(|_| "the Parakeet model stopped while loading".to_string())??;
        Ok(Self { audio: audio_tx, hits: hit_rx })
    }
}

impl Detector {
    pub fn new(dll_dir: &std::path::Path, config: &VoiceConfig) -> Result<Self, String> {
        let spotter = if config.engine.uses_spotter() {
            Some(archy_voice::Spotter::new(dll_dir, &config.phrases, &config.learned, config.tuning)?)
        } else {
            None
        };
        let parakeet = if config.engine.uses_parakeet() {
            let model = config.model.as_deref().ok_or("the Parakeet model isn't downloaded")?;
            Some(ParakeetWorker::start(dll_dir, model, &config.phrases)?)
        } else {
            None
        };
        Ok(Self {
            spotter,
            gate: SpeechGate::new(archy_voice::SAMPLE_RATE as usize, std::env::var_os("ARCHY_VOICE_NOGATE").is_none()),
            parakeet,
            started: std::time::Instant::now(),
            refractory: Refractory::default(),
        })
    }

    /// Feeds mic audio (16 kHz mono); returns the phrase index when one is heard.
    pub fn accept(&mut self, samples: &[f32]) -> Option<usize> {
        let mut hit = None;
        if let Some(spotter) = self.spotter.as_mut() {
            // Speech recognition only runs around sound (it ran on every 10 ms of a
            // silent mic, all game long).
            for chunk in self.gate.feed(samples) {
                if let Some(i) = spotter.accept(&chunk) {
                    hit = Some(i);
                }
            }
        }
        if let Some(worker) = self.parakeet.as_ref() {
            // If the worker is gone nothing more is heard from it; the spotter (if any) carries on.
            queue_audio(&worker.audio, samples);
            while let Ok(i) = worker.hits.try_recv() {
                hit.get_or_insert(i);
            }
        }
        // Only two detectors can hear the same words twice.
        let hit = hit?;
        let both = self.spotter.is_some() && self.parakeet.is_some();
        (!both || self.refractory.pass(self.started.elapsed().as_secs_f64())).then_some(hit)
    }
}

/// Hands a mic block to the worker without ever waiting: when the queue is full (the worker is
/// stuck or far behind) the block is dropped, so memory stays bounded and the mic callback never stalls.
fn queue_audio(tx: &mpsc::SyncSender<Vec<f32>>, samples: &[f32]) -> bool {
    tx.try_send(samples.to_vec()).is_ok()
}

/// Lets the first hit through, then blocks any more for `REFRACTORY_SECS`.
#[derive(Default)]
struct Refractory {
    until: f64,
}

impl Refractory {
    fn pass(&mut self, now: f64) -> bool {
        if now < self.until {
            return false;
        }
        self.until = now + REFRACTORY_SECS;
        true
    }
}

/// Reads this process's CPU time (all threads) and reports the share of one
/// core used since the last report, once per `CPU_LOG_SECS`.
struct CpuMeter {
    at: std::time::Instant,
    cpu_100ns: u64,
}

impl CpuMeter {
    fn new() -> Self {
        Self { at: std::time::Instant::now(), cpu_100ns: process_cpu_100ns() }
    }

    fn report(&mut self) -> Option<f64> {
        let wall = self.at.elapsed();
        if wall.as_secs() < CPU_LOG_SECS {
            return None;
        }
        let cpu = process_cpu_100ns();
        let used = cpu.saturating_sub(self.cpu_100ns) as f64 / 1e7;
        self.at = std::time::Instant::now();
        self.cpu_100ns = cpu;
        Some(used / wall.as_secs_f64() * 100.0)
    }
}

/// Kernel plus user CPU time of this process, in 100 ns units.
fn process_cpu_100ns() -> u64 {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
    let (mut create, mut exit, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    let joined = |f: FILETIME| (u64::from(f.dwHighDateTime) << 32) | u64::from(f.dwLowDateTime);
    unsafe {
        if GetProcessTimes(GetCurrentProcess(), &mut create, &mut exit, &mut kernel, &mut user).is_err() {
            return 0;
        }
    }
    joined(kernel) + joined(user)
}

/// Readable reason for a failure the helper reported.
pub fn explain_code(code: isize) -> String {
    match code {
        FAIL_FILES => "The voice files are missing. Reinstall Archy to download them.".into(),
        FAIL_ENGINE if !archy_core::permissions::cpp_runtime_installed() => {
            "The voice engine needs a newer Microsoft Visual C++ runtime. Archy can install it for you.".into()
        }
        FAIL_ENGINE => "The voice engine couldn't start (see archy.log).".into(),
        FAIL_MIC => "Archy couldn't open your microphone. Check Settings > Privacy & security > Microphone > Let desktop apps access your microphone.".into(),
        _ => "Voice clipping couldn't start.".into(),
    }
}

// ---- Test (`archy.exe --voice-test`) ----
//
// Listens with the saved settings and reports every phrase it hears, so the user
// can read a practice paragraph and see what Archy catches and what sets it off
// by accident. Runs until the Archy window ends it. JSON lines: {"step":"ready"},
// {"step":"heard","phrase":i}, {"step":"retuned"} (settings changed, e.g. the
// sensitivity slider; applies within a second), {"step":"error","message":...}.
// The calibration marker is kept fresh the whole time so the tray doesn't save
// a clip for every practice phrase.

pub fn test_main() {
    let marker = archy_core::settings::calibration_marker();
    if let Err(e) = voice_test(&marker) {
        emit(serde_json::json!({ "step": "error", "message": e }));
    }
    let _ = std::fs::remove_file(&marker);
}

fn voice_test(marker: &std::path::Path) -> Result<(), String> {
    use archy_core::settings::Settings;
    use serde_json::json;
    let dir = archy_voice::find_dir().ok_or("the voice files are missing (reinstall Archy to get them)")?;
    normal_priority();
    let spot = |c: &VoiceConfig| Detector::new(&dir, c);
    let mut current = config(&Settings::load().0).ok_or("add a phrase first")?;
    let mut spotter = spot(&current)?;
    let mic = (!current.mic.is_empty()).then(|| current.mic.clone());
    let _ = std::fs::write(marker, b"");
    let mut modified = Settings::modified();
    let mut checked = std::time::Instant::now();
    // Normally the window ends this process; if the window itself is gone (its
    // end of the output pipe closed), stop, or the marker would keep voice
    // clipping silenced.
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    let mut samples: Vec<f32> = Vec::new();
    emit(json!({ "step": "ready" }));
    archy_audio::listen_microphone(mic.as_deref(), archy_voice::SAMPLE_RATE, &stop, &mut |pcm| {
        if checked.elapsed().as_secs() >= 1 {
            checked = std::time::Instant::now();
            if !emit(json!({ "step": "listening" })) {
                flag.store(true, Ordering::Release);
                return;
            }
            let _ = std::fs::write(marker, b"");
            let now = Settings::modified();
            if now != modified {
                modified = now;
                // Only a change to what's listened for counts (saving a test
                // result also touches the file).
                if let Some(c) = config(&Settings::load().0).filter(|c| *c != current) {
                    if let Ok(s) = spot(&c) {
                        spotter = s;
                        current = c;
                        emit(json!({ "step": "retuned" }));
                    }
                }
            }
        }
        samples.clear();
        samples.extend(pcm.iter().map(|&s| s as f32 / 32768.0));
        if let Some(i) = spotter.accept(&samples) {
            emit(json!({ "step": "heard", "phrase": i }));
        }
    })
    .map_err(|e| format!("couldn't open your microphone: {}", e.message()))
}

// ---- Calibration (`archy.exe --voice-calibrate <mic|-> <phrase>`) ----
//
// The user paces it: the Archy window sends commands on stdin and this process
// records exactly what they say, so nobody races a timer.
//   "take"  start recording the phrase      "talk" start recording a look-alike sentence
//   "stop"  end the current recording       "undo" drop the last take
//   "analyze"  find the best setting (then the process ends)
// Output, as JSON lines: {"step":"ready"}, {"step":"level","v":0..1} (~10 a second,
// for the mic meter), {"step":"take","n":k,"heard":bool} (each take checked at
// once with the Balanced setting), {"step":"talked","secs":s}, {"step":"undone","n":k},
// {"step":"analyzing"}, then {"step":"done",...} or {"step":"error","message":...}.

use archy_voice::{CALIBRATION_LEAD as LEAD, CALIBRATION_TAIL as TAIL};
/// A take longer than this is cut (a held button, not a phrase).
const MAX_TAKE: f32 = 6.0;

/// Writes one progress line; false once nobody is reading any more.
fn emit(v: serde_json::Value) -> bool {
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    writeln!(out, "{v}").and_then(|_| out.flush()).is_ok()
}

pub fn calibrate_main(args: &[String]) {
    let marker = archy_core::settings::calibration_marker();
    let _ = std::fs::write(&marker, b"");
    let result = calibrate(args, &marker);
    let _ = std::fs::remove_file(&marker);
    let _ = match result {
        Ok(c) => emit(serde_json::json!({
            "step": "done",
            "hits": c.hits, "prompts": c.prompts,
            "score": c.tuning.score, "paths": c.tuning.paths, "threshold": c.tuning.threshold,
            "learned": c.learned,
        })),
        Err(e) => emit(serde_json::json!({ "step": "error", "message": e })),
    };
}

enum Recording {
    Take,
    Talk,
}

fn calibrate(args: &[String], marker: &std::path::Path) -> Result<archy_voice::Calibration, String> {
    use serde_json::json;
    let (Some(mic), Some(phrase)) = (args.first(), args.get(1)) else {
        return Err("bad arguments".into());
    };
    let mic = (mic != "-").then(|| mic.clone());
    let dir = archy_voice::find_dir().ok_or("the voice files are missing (reinstall Archy to get them)")?;
    normal_priority();
    let rate = archy_voice::SAMPLE_RATE as f32;

    let stop = Arc::new(AtomicBool::new(false));
    let (tx, rx) = std::sync::mpsc::channel::<Vec<i16>>();
    let flag = stop.clone();
    let recorder = std::thread::spawn(move || {
        archy_audio::listen_microphone(mic.as_deref(), archy_voice::SAMPLE_RATE, &flag, &mut |pcm| {
            let _ = tx.send(pcm.to_vec());
        })
        .map_err(|e| e.message())
    });
    // Commands from the window, one per line.
    let (cmd_tx, commands) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || {
        use std::io::BufRead;
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if cmd_tx.send(line.trim().to_string()).is_err() {
                break;
            }
        }
        let _ = cmd_tx.send("quit".into()); // the window went away
    });
    rx.recv_timeout(std::time::Duration::from_secs(3))
        .map_err(|_| "couldn't hear anything from your microphone")?;
    emit(json!({ "step": "ready" }));

    // Takes are checked one at a time, in order, on one thread.
    let (check_tx, check_rx) = std::sync::mpsc::channel::<(usize, Vec<f32>)>();
    {
        let (dir, phrase) = (dir.clone(), phrase.clone());
        std::thread::spawn(move || {
            for (n, audio) in check_rx {
                let heard = archy_voice::heard_in(&dir, &phrase, &audio, archy_voice::Tuning::preset(50)).unwrap_or(false);
                emit(serde_json::json!({ "step": "checked", "n": n, "heard": heard }));
            }
        });
    }
    let mut takes: Vec<Vec<f32>> = Vec::new();
    let mut talk: Vec<f32> = Vec::new();
    let mut current: Option<(Recording, Vec<f32>)> = None;
    let mut level_at = std::time::Instant::now();
    let mut peak = 0f32;
    let to_f32 = |pcm: &[i16]| pcm.iter().map(|&s| s as f32 / 32768.0).collect::<Vec<f32>>();
    let result = loop {
        let pcm = match rx.recv_timeout(std::time::Duration::from_millis(20)) {
            Ok(pcm) => Some(pcm),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => None,
            // The microphone stopped (unplugged, taken by another app, blocked):
            // say so instead of spinning here at full speed.
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                break Err("the microphone stopped sending sound (unplugged, or another app took it). Check it and try again.".to_string());
            }
        };
        if let Some(pcm) = pcm {
            let samples = to_f32(&pcm);
            peak = samples.iter().fold(peak, |m, s| m.max(s.abs()));
            if let Some((_, buf)) = current.as_mut() {
                if (buf.len() as f32) < MAX_TAKE * rate {
                    buf.extend(samples);
                }
            }
        }
        if level_at.elapsed().as_millis() >= 100 {
            level_at = std::time::Instant::now();
            // Also keeps the marker fresh, so the tray ignores practice phrases.
            let _ = std::fs::write(marker, b"");
            emit(json!({ "step": "level", "v": peak.min(1.0) }));
            peak = 0.0;
        }
        let Ok(cmd) = commands.try_recv() else { continue };
        match cmd.as_str() {
            "take" => current = Some((Recording::Take, Vec::new())),
            "talk" => current = Some((Recording::Talk, Vec::new())),
            "stop" => match current.take() {
                Some((Recording::Take, buf)) => {
                    // Shown at once; whether it was heard follows when checked.
                    let audio = padded(&buf, rate);
                    takes.push(buf);
                    let n = takes.len();
                    emit(json!({ "step": "take", "n": n, "heard": null }));
                    let _ = check_tx.send((n, audio));
                }
                Some((Recording::Talk, buf)) => {
                    talk.extend(std::iter::repeat_n(0.0, (0.3 * rate) as usize));
                    talk.extend(buf);
                    emit(json!({ "step": "talked", "secs": talk.len() as f32 / rate }));
                }
                None => {}
            },
            "undo" => {
                takes.pop();
                emit(json!({ "step": "undone", "n": takes.len() }));
            }
            "analyze" => break Ok(()),
            "quit" => break Err("stopped".to_string()),
            _ => {}
        }
    };
    stop.store(true, Ordering::Release);
    recorder.join().map_err(|_| "the microphone stopped")??;
    result?;
    if takes.is_empty() {
        return Err("record the phrase at least once first".into());
    }
    let loudest = takes.iter().flatten().fold(0f32, |m, s| m.max(s.abs()));
    if loudest < 0.004 {
        return Err("your microphone was almost silent. Check the microphone picked above, or turn up its input level.".into());
    }
    drop(check_tx); // no more takes: the checker finishes what's queued
    emit(json!({ "step": "analyzing" }));
    archy_voice::calibrate_takes(&dir, phrase, &takes, &talk)
}

/// A take with silence around it, so the detector hears it start and finish.
fn padded(take: &[f32], rate: f32) -> Vec<f32> {
    let mut v = vec![0.0; (LEAD * rate) as usize];
    v.extend_from_slice(take);
    v.extend(std::iter::repeat_n(0.0, (TAIL * rate) as usize));
    v
}

/// Passes mic audio on only around sound: while the level is clearly above the
/// room's noise floor, plus a pre-roll (so the start of the phrase is never cut)
/// and a hangover (so its end is heard). Silence costs nothing.
pub struct SpeechGate {
    on: bool,
    preroll: std::collections::VecDeque<f32>,
    preroll_max: usize,
    /// Samples left to pass after the sound stopped.
    hangover: usize,
    hangover_max: usize,
    /// Slowly tracked background level (RMS).
    floor: f32,
}

impl SpeechGate {
    pub fn new(rate: usize, on: bool) -> Self {
        Self {
            on,
            preroll: std::collections::VecDeque::new(),
            preroll_max: rate / 2,
            hangover: 0,
            hangover_max: rate,
            floor: 0.002,
        }
    }

    /// The audio to pass to the recognizer for this block (none in silence).
    pub fn feed(&mut self, block: &[f32]) -> Vec<Vec<f32>> {
        if !self.on {
            return vec![block.to_vec()];
        }
        let rms = (block.iter().map(|s| s * s).sum::<f32>() / block.len().max(1) as f32).sqrt();
        // The floor falls fast and rises slowly, so speech never raises it much.
        self.floor = if rms < self.floor { self.floor * 0.9 + rms * 0.1 } else { self.floor * 0.999 + rms * 0.001 };
        self.floor = self.floor.clamp(0.0003, 0.05);
        let loud = rms > (self.floor * 2.0).max(0.001); // about +6 dB over the room
        let mut out = Vec::new();
        if loud {
            if self.hangover == 0 && !self.preroll.is_empty() {
                out.push(self.preroll.drain(..).collect());
            }
            self.hangover = self.hangover_max;
            out.push(block.to_vec());
        } else if self.hangover > 0 {
            self.hangover = self.hangover.saturating_sub(block.len());
            out.push(block.to_vec());
        } else {
            self.preroll.extend(block.iter().copied());
            while self.preroll.len() > self.preroll_max {
                self.preroll.pop_front();
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::{queue_audio, SpeechGate};

    #[test]
    fn a_stuck_worker_never_blocks_the_mic_or_grows_the_queue() {
        let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<f32>>(3);
        let accepted = (0..10).filter(|_| queue_audio(&tx, &[0.0; 160])).count();
        assert_eq!(accepted, 3);
        assert_eq!(rx.try_iter().count(), 3);
        assert!(queue_audio(&tx, &[0.0; 160]), "room again once the worker catches up");
    }

    #[test]
    fn silence_is_skipped_and_speech_keeps_its_start() {
        let mut g = SpeechGate::new(16_000, true);
        let quiet = vec![0.0005f32; 160];
        for _ in 0..200 {
            assert!(g.feed(&quiet).is_empty(), "silence reaches the recognizer");
        }
        let speech = vec![0.1f32; 160];
        let out = g.feed(&speech);
        // Pre-roll (the half second before) comes first, then the block itself.
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].len(), 8_000);
        // The second after the sound still passes.
        assert!(!g.feed(&quiet).is_empty());
    }

    #[test]
    fn off_passes_everything() {
        let mut g = SpeechGate::new(16_000, false);
        assert_eq!(g.feed(&[0.0; 160]).len(), 1);
    }
}

// ---- Captions (`archy.exe --captions <ffmpeg> <clip> <audio track> <start s> <length s> <whisper dir> <speaker segmentation|-> <speaker embedding|->`) ----
//
// Auto captions for the editor: decodes the clip's audio with ffmpeg, finds who speaks
// when, transcribes each stretch with Whisper, and prints JSON lines:
// {"step":"progress","frac":0..1} then {"step":"done","lines":[{start,end,text,speaker}]}
// or {"step":"error","message":...}. Runs at low priority so a game is never slowed.

pub fn captions_main(args: &[String]) {
    if let Err(e) = captions(args) {
        emit(serde_json::json!({ "step": "error", "message": e }));
    }
}

fn captions(args: &[String]) -> Result<(), String> {
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    use windows::Win32::System::Threading::{GetCurrentProcess, SetPriorityClass, BELOW_NORMAL_PRIORITY_CLASS};
    let [ffmpeg, clip, track, start, len, whisper, seg, emb, rest @ ..] = args else {
        return Err("captions: wrong arguments".into());
    };
    unsafe {
        let _ = SetPriorityClass(GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS);
    }
    let dir = archy_voice::find_dir().ok_or("the speech engine files are missing (reinstall Archy to get them)")?;
    let start: f32 = start.parse().map_err(|_| "captions: bad start")?;
    emit(serde_json::json!({ "step": "progress", "frac": 0.0, "stage": "Reading the audio" }));
    // `track` is a list of choices split by '|', best first. Each choice is audio track numbers joined by ',' (mixed).
    // A choice that turns out silent (a muted mic, an empty Discord track) is skipped for the next one.
    let decode = |spec: &str, norm: bool| -> Result<Vec<f32>, String> {
        let ids: Vec<&str> = spec.split(',').filter(|t| !t.is_empty()).collect();
        let mut cmd = std::process::Command::new(ffmpeg);
        cmd.args(["-v", "error", "-ss", start.to_string().as_str(), "-t", len, "-i", clip]);
        let tail = if norm { ",dynaudnorm=f=150:g=15:p=0.9" } else { "" };
        if ids.len() > 1 {
            let ins: String = ids.iter().map(|t| format!("[0:a:{t}]")).collect();
            cmd.args(["-filter_complex", &format!("{ins}amix=inputs={}:normalize=0{tail}[a]", ids.len()), "-map", "[a]"]);
        } else {
            cmd.args(["-map", &format!("0:a:{}", ids.first().copied().unwrap_or("0"))]);
            if norm { cmd.args(["-af", "dynaudnorm=f=150:g=15:p=0.9"]); }
        }
        let mut child = cmd
            .args(["-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(|e| format!("couldn't run ffmpeg ({}): {e}", ffmpeg))?;
        let mut bytes = Vec::new();
        child.stdout.take().ok_or("no audio from ffmpeg")?.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        let _ = child.wait();
        Ok(bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect())
    };
    let mut samples: Vec<f32> = Vec::new();
    for spec in track.split('|') {
        let raw = decode(spec, false)?;
        let rms = (raw.iter().map(|v| v * v).sum::<f32>() / raw.len().max(1) as f32).sqrt();
        if raw.len() >= 16_000 / 3 && rms > 0.002 {
            samples = decode(spec, true)?;
            break;
        }
    }
    if samples.len() < 16_000 / 3 {
        return Err("this clip has no sound to caption".into());
    }
    let opt = |s: &String| (s != "-").then(|| std::path::PathBuf::from(s));
    let (seg, emb) = (opt(seg), opt(emb));
    let models = archy_voice::captions::Models {
        whisper_dir: std::path::Path::new(whisper),
        segmentation: seg.as_deref().filter(|_| emb.is_some()),
        embedding: emb.as_deref().filter(|_| seg.is_some()),
        people: rest.first().and_then(|v| v.parse().ok()).unwrap_or(0),
    };
    let mut last = -1.0_f32;
    let lines = archy_voice::captions::generate(&dir, &models, &samples, 2, &mut |p| {
        if p - last >= 0.01 {
            last = p;
            emit(serde_json::json!({ "step": "progress", "frac": p, "stage": if p < 0.3 { "Finding who is speaking" } else { "Writing the captions" } }));
        }
    })?;
    let out: Vec<_> = lines
        .iter()
        .map(|l| serde_json::json!({ "start": l.start + start, "end": l.end + start, "text": l.text, "speaker": l.speaker }))
        .collect();
    emit(serde_json::json!({ "step": "done", "lines": out }));
    Ok(())
}

#[cfg(test)]
mod detector_tests {
    use super::*;

    #[test]
    fn engine_round_trips_and_unknown_means_spotter() {
        for e in [Engine::Spotter, Engine::Parakeet, Engine::Both] {
            assert_eq!(Engine::parse(e.as_str()), e);
        }
        assert_eq!(Engine::parse("nonsense"), Engine::Spotter);
        assert!(Engine::Both.uses_spotter() && Engine::Both.uses_parakeet());
        assert!(!Engine::Parakeet.uses_spotter() && !Engine::Spotter.uses_parakeet());
    }

    #[test]
    fn a_second_hit_right_after_the_first_is_ignored() {
        let mut r = Refractory::default();
        assert!(r.pass(10.0));
        assert!(!r.pass(11.0), "the other detector hearing the same words");
        assert!(r.pass(10.0 + REFRACTORY_SECS + 0.1), "a new phrase later counts");
    }

    #[test]
    fn parakeet_choice_without_a_model_is_refused_by_the_detector() {
        let config = VoiceConfig {
            phrases: vec!["Archer clip that".into()],
            mic: String::new(),
            tuning: archy_voice::Tuning::preset(50),
            learned: Vec::new(),
            engine: Engine::Parakeet,
            model: None,
        };
        // No voice files are needed to see the refusal: it comes before any engine loads.
        let err = Detector::new(std::path::Path::new("."), &config).err().unwrap();
        assert!(err.contains("isn't downloaded"));
    }
}
