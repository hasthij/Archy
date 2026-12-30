//! Archy: a local-first game clipper that lives in the tray.
//!
//! While a game is in the foreground it keeps the last N seconds in RAM; the
//! hotkey (or, later, a voice phrase) saves them as an MP4 instantly. Nothing
//! is recorded when no game is running, and nothing ever leaves the PC.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod toast;
mod clip;
mod ptt;
mod hotkey;
mod presence;
mod startup;
mod voice;
mod watch;

use std::cell::RefCell;
use std::io::Write as _;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use archy_audio::Source;
use archy_core::recorder::AudioSource;
use archy_core::settings::{self, Settings};
use archy_core::status::Status;
use archy_core::{presets, Codec, ConvertMode, Recorder, RecorderConfig, RecorderStatus, Target};
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{
    GetLastError, ERROR_ALREADY_EXISTS, HWND, LPARAM, LRESULT, POINT, WPARAM,
};
use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONEAREST};
use windows::Win32::Media::Audio::{PlaySoundW, SND_ASYNC, SND_MEMORY, SND_NODEFAULT};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::CreateMutexW;
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{RegisterHotKey, UnregisterHotKey};
use windows::Win32::UI::Shell::{
    ShellExecuteW, Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_TIP, NIIF_INFO,
    NIIF_NOSOUND, NIIF_WARNING, NIM_ADD, NIM_DELETE, NIM_MODIFY, NOTIFYICONDATAW,
};
use windows::Win32::UI::WindowsAndMessaging::*;

const WM_TRAY: u32 = WM_APP + 1;
/// A voice phrase was heard; WPARAM = phrase index.
const WM_VOICE: u32 = WM_APP + 2;
/// The worker thread finished starting a recording (see `App::start`).
const WM_STARTED: u32 = WM_APP + 3;
/// Archy was launched again while running: put the tray icon back (it may be missing).
const WM_SHOW_TRAY: u32 = WM_APP + 4;
/// Whether the tray icon is in the taskbar. At sign-in Archy can start before
/// the taskbar exists, so adding it fails; it is retried until it works.
/// "Pan sounds slightly" (Settings > Sounds); read by `play_bytes`.
static SOUND_PAN: AtomicBool = AtomicBool::new(false);
static TRAY_SHOWN: AtomicBool = AtomicBool::new(false);
/// Explorer's "TaskbarCreated" message: sent when the taskbar (re)starts, which
/// drops every tray icon.
static TASKBAR_CREATED: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
const TIMER_WATCH: usize = 1;
const HK_SAVE: i32 = 1;
const HK_SAVE_LONG: i32 = 2;
const HK_SCREENSHOT: i32 = 4;
const HK_SESSION: i32 = 5;
const HK_SESSION_PAUSE: i32 = 6;
/// Extra clip hotkeys use ids HK_EXTRA.. (one per entry in `extra_hotkeys`).
const HK_EXTRA: i32 = 100;
const HK_PAUSE: i32 = 3;
const MENU_SAVE: usize = 10;
const MENU_PAUSE: usize = 11;
const MENU_FOLDER: usize = 12;
const MENU_SETTINGS: usize = 13;
const MENU_OPEN: usize = 14;
const MENU_QUIT: usize = 15;

struct Session {
    recorder: Arc<Recorder>,
    hwnd: HWND,
    game: String,
    /// Its program file, to tell whether it's the game the user picked.
    exe: String,
    /// Recording the game's window (not a whole screen).
    window_target: bool,
    /// Certainly a game; any other program gives way when a game comes to the front.
    surely_game: std::cell::Cell<bool>,
}

/// A recording being started on a worker thread.
struct Starting {
    rx: std::sync::mpsc::Receiver<Started>,
    hwnd: isize,
    game: String,
    exe: String,
    window_target: bool,
    surely_game: bool,
}

/// What the start worker sends back.
struct Started {
    result: Result<Recorder, String>,
    /// Fallbacks that were needed, for the log.
    notes: Vec<String>,
    /// The frame rate it runs at (lower than the setting after a fallback).
    fps: u32,
}

/// A recording that was replaced (settings changed, the encoder failed, the game
/// was minimized). Stopped, but its buffer is kept for a while so a clip saved
/// right after a restart still has everything from before it.
struct Previous {
    recorder: Arc<Recorder>,
    game: String,
    ended: std::time::Instant,
}

struct App {
    window: HWND,
    settings: Settings,
    session: Option<Session>,
    presence: presence::Presence,
    /// A game whose GPU couldn't keep up with the chosen frame rate, and the
    /// rate it's recorded at instead (until the settings change).
    fps_cap: Option<(String, u32)>,
    /// Frames sent / skipped at the last check, and how many checks in a row
    /// the encoder fell behind.
    keep_up: (u64, u64, u32),
    paused: bool,
    saving: Arc<AtomicBool>,
    settings_modified: Option<std::time::SystemTime>,
    voice: Option<voice::VoiceListener>,
    /// What the running listener was started with (restart when it changes).
    voice_config: Option<voice::VoiceConfig>,
    /// Whether the tray currently shows the recording-dot icon.
    dot_shown: bool,
    /// A window that couldn't be recorded even as a screen capture; skipped
    /// until it closes, so one bad window doesn't stop recording other games.
    failed_window: Option<isize>,
    /// The exclusive-fullscreen game we already warned about (once per game window).
    warned_exclusive: Option<isize>,
    /// (fresh frames at the last tick, ticks in a row with almost none).
    stall: (u64, u32),
    warned_stall: Option<isize>,
    volumes: TrackVolumes,
    /// When the voice helper was last (re)started, to space out restarts.
    voice_started: Option<std::time::Instant>,
    /// Seconds of a clip requested while another was saving (0 = none).
    queued: Arc<std::sync::atomic::AtomicU32>,
    /// When "Voice clipping is off" was last shown, so a broken mic doesn't spam.
    voice_warned: std::cell::Cell<Option<std::time::Instant>>,
    /// A recording being started on the worker thread.
    starting: Option<Starting>,
    /// Stop the recording being started as soon as it's up (settings changed or
    /// paused meanwhile).
    stop_after_start: bool,
    previous: Option<Previous>,
    /// Encoders that failed twice (`RecorderInfo::encoder_key`); skipped until restart.
    avoid: Vec<String>,
    /// When the last encoder was banned; bans are forgotten 15 minutes later.
    avoid_since: Option<std::time::Instant>,
    /// Each encoder failure (avoided from the second one).
    encoder_strikes: Vec<String>,
    /// Recent failures: (exe, when).
    failures: Vec<(String, std::time::Instant)>,
    /// A game that kept failing, and when to try it again.
    blocked: Option<(String, std::time::Instant)>,
    apps_tried: Vec<String>,
    /// Last time a session was re-hooked to its game after capture dropped (alt-tab).
    rehooked: Option<std::time::Instant>,
    ticks: u32,
    /// Per audio track: (deaths already reported, was down).
    audio_prev: Vec<(u32, bool)>,
    hdr_warned: bool,
    /// "hotkey" session mode: the user has turned session recording on.
    session_wanted: bool,
    /// The session file is paused (not writing); the buffer keeps recording.
    session_paused: bool,
    /// Push-to-talk, while it's on.
    ptt: Option<ptt::PushToTalk>,
}

thread_local! {
    static APP: RefCell<Option<App>> = const { RefCell::new(None) };
}

/// One dated line in archy.log; past 1 MB the log moves to archy.old.log (it
/// used to grow forever, with times but no dates).
/// True while this recorder is recording (or its status can't be read): never update mid-game.
fn recording_now() -> bool {
    match Status::read() {
        Some(s) => s.state == "recording",
        None => archy_core::status::path().exists(),
    }
}

fn log(msg: &str) {
    let dir = settings::app_dir();
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("archy.log");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > 1_000_000) {
        let _ = std::fs::rename(&path, dir.join("archy.old.log"));
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
        let _ = writeln!(
            f,
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02} {msg}",
            t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond
        );
    }
}

/// Finishes a recorder's session file on another thread (never the tray's) and
/// logs it; a problem (full drive, write error) is shown once.
fn end_session_file(recorder: &Arc<Recorder>, window: isize) {
    if !recorder.session_active() {
        return;
    }
    let recorder = recorder.clone();
    std::thread::spawn(move || {
        if let Some(sum) = recorder.end_session() {
            log(&format!(
                "session: saved {} ({:.1} min, {:.0} MB, {} bookmarks; video {} in, {} written, last at {:.1}s){}",
                sum.path.display(),
                sum.seconds / 60.0,
                sum.bytes as f64 / 1e6,
                sum.bookmarks,
                sum.video.0,
                sum.video.1,
                sum.video.2,
                sum.problem.as_ref().map(|p| format!("; stopped early: {p}")).unwrap_or_default()
            ));
            if let Some(p) = &sum.problem {
                notify(window, "Session recording stopped", &format!("{p}. Everything recorded so far is saved."), true);
            }
        }
    });
}

/// Keeps the clips folder under the user's limit (GB, 0 = none) by moving the
/// oldest clips to the Recycle Bin; the newest clip is always kept.
fn trim_clips_folder(folder: &std::path::Path, limit_gb: u32) {
    if limit_gb == 0 {
        return;
    }
    let clips = archy_core::files::clips_oldest_first(folder);
    for p in archy_core::files::over_limit(&clips, limit_gb as u64 * 1_000_000_000, 1) {
        match archy_core::files::recycle(&p) {
            Ok(()) => log(&format!("clips folder over {limit_gb} GB: moved {} to the Recycle Bin", p.display())),
            Err(e) => log(&format!("couldn't trim {}: {e}", p.display())),
        }
    }
}

/// Warns (at most hourly) when the clips drive is nearly full.
fn warn_low_disk(window: isize, folder: &std::path::Path) {
    use std::sync::atomic::AtomicU64;
    static LAST: AtomicU64 = AtomicU64::new(0);
    let Some(free) = archy_core::files::free_bytes(folder) else { return };
    if free >= 2_000_000_000 {
        return;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if now.saturating_sub(LAST.load(Ordering::Relaxed)) < 3600 {
        return;
    }
    LAST.store(now, Ordering::Relaxed);
    notify(
        window,
        "Your clips drive is almost full",
        &format!("{:.1} GB left. Delete old clips, or set a size limit in Archy > Recording.", free as f64 / 1e9),
        true,
    );
}

fn wide_into<const N: usize>(dst: &mut [u16; N], text: &str) {
    let mut i = 0;
    for c in text.encode_utf16().take(N - 1) {
        dst[i] = c;
        i += 1;
    }
    dst[i] = 0;
}

fn tray_data(window: HWND) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW {
        cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: window,
        uID: 1,
        ..Default::default()
    }
}

/// Adds the tray icon (or puts it back). False while the taskbar isn't ready.
fn add_tray(window: HWND) -> bool {
    let mut nid = tray_data(window);
    nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    nid.uCallbackMessage = WM_TRAY;
    nid.hIcon = app_icon(false);
    wide_into(&mut nid.szTip, "Archy");
    let ok = unsafe {
        // Clears a stale copy first, or NIM_ADD fails when the icon is still there.
        let _ = Shell_NotifyIconW(NIM_DELETE, &tray_data(window));
        Shell_NotifyIconW(NIM_ADD, &nid).as_bool()
    };
    if ok != TRAY_SHOWN.swap(ok, Ordering::Relaxed) {
        log(if ok { "tray icon added" } else { "tray icon not added yet (taskbar not ready)" });
    }
    ok
}

fn set_tooltip(window: HWND, text: &str) {
    let mut nid = tray_data(window);
    nid.uFlags = NIF_TIP;
    wide_into(&mut nid.szTip, text);
    unsafe {
        let _ = Shell_NotifyIconW(NIM_MODIFY, &nid);
    }
}

/// A Windows notification from the tray icon. Safe to call from any thread.
fn notify(_window: isize, title: &str, text: &str, warning: bool) {
    toast::show(title, text, warning);
}

/// The voice engine can't load because Windows' Visual C++ runtime is missing or
/// old: ask the user, and if they agree download and start Microsoft's installer.
/// Runs on its own thread so the dialog doesn't freeze the tray.
fn offer_cpp_runtime() {
    std::thread::spawn(|| {
        let answer = unsafe {
            MessageBoxW(
                None,
                w!("Saying your clip phrase (and calibrating it) needs a newer Microsoft Visual C++ runtime than this PC has.\n\nInstall it now? Archy downloads it from Microsoft (about 25 MB) and Windows asks you to approve it."),
                w!("Archy: voice clipping"),
                MB_YESNO | MB_ICONQUESTION,
            )
        };
        if answer == IDYES {
            archy_core::permissions::open_cpp_runtime_download();
        }
    });
}

/// The old Windows balloon, kept for reference and as a fallback.
#[allow(dead_code)]
fn notify_balloon(window: isize, title: &str, text: &str, warning: bool) {
    let mut nid = tray_data(HWND(window as *mut _));
    nid.uFlags = NIF_INFO;
    nid.dwInfoFlags = (if warning { NIIF_WARNING } else { NIIF_INFO }) | NIIF_NOSOUND;
    wide_into(&mut nid.szInfoTitle, title);
    wide_into(&mut nid.szInfo, text);
    unsafe {
        let _ = Shell_NotifyIconW(NIM_MODIFY, &nid);
    }
}

fn open_path(path: &std::path::Path) {
    let wide: Vec<u16> = path
        .as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain([0])
        .collect();
    unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            PCWSTR(wide.as_ptr()),
            None,
            None,
            SW_SHOWNORMAL,
        );
    }
}

/// Discord's free upload limit, with a margin for the MP4 container.

/// Live track volumes; the recorder reads them for every audio block.
#[derive(Default)]
struct TrackVolumes {
    everything: archy_audio::Volume,
    game: archy_audio::Volume,
    discord: archy_audio::Volume,
    mic: archy_audio::Volume,
    mic_filter: archy_audio::MicFilter,
}

impl TrackVolumes {
    fn update(&self, s: &Settings) {
        use std::sync::atomic::Ordering::Relaxed;
        let (everything, game, discord, mic) = s.audio_volumes();
        self.everything.store(everything, Relaxed);
        self.game.store(game, Relaxed);
        self.discord.store(discord, Relaxed);
        self.mic.store(mic, Relaxed);
        self.mic_filter.set(s.noise_suppression, s.mic_gate_db);
        self.mic_filter.set_mono(s.mic_mono);
    }

    fn of(&self, main: &archy_audio::Volume) -> archy_audio::Volumes {
        archy_audio::Volumes {
            main: main.clone(),
            mic: self.mic.clone(),
            mic_filter: self.mic_filter.clone(),
        }
    }
}

/// Other apps playing sound right now (Spotify, a browser...) that get their own
/// track: not the game, Discord or Archy, and not ones the user unticked.
fn extra_apps(s: &Settings, game_pid: u32) -> Vec<(u32, String)> {
    if !s.audio_per_app || s.audio_capture == "game_only" {
        return Vec::new();
    }
    let me = std::process::id();
    let icons = archy_core::settings::app_dir().join("icons");
    archy_audio::playing_apps(false)
        .into_iter()
        .map(|(pid, exe)| (pid, exe.trim_end_matches(".exe").trim_end_matches(".EXE").to_string()))
        .inspect(|(pid, stem)| {
            archy_audio::cache_icon(&icons, stem, *pid); // for the editor's sliders
        })
        .filter(|(pid, stem)| {
            *pid != game_pid
                && *pid != me
                && !archy_audio::is_chat_app(stem)
                && !stem.eq_ignore_ascii_case("archy")
                && !s.app_blocked(stem)
        })
        .take(6)
        .collect()
}

fn recorder_config(s: &Settings, target: Target, window_pid: u32, vols: &TrackVolumes, avoid: &[String]) -> RecorderConfig {
    // The window's process may only be a child of the one that plays the sound.
    let game_pid = if window_pid == 0 { 0 } else { archy_audio::game_audio_root(window_pid) };
    let mut audio = Vec::new();
    let (with_game, with_discord, with_mic) = s.audio_sources();
    {
        // Track 1 (always): everything you heard, and your mic, because it's what
        // single-track players (Discord, phones) play.
        // Game only (separate mode, game on, Discord and mic off): track 1 is just the
        // game's process, so WhatsApp, Spotify and notifications never get in.
        let game_only = (s.audio_capture == "game_only" || (s.audio_mode == "separate" && with_game && !with_discord && !s.mic_wanted())) && game_pid != 0;
        let source = if game_only {
            Source::Process { pid: game_pid }
        } else if s.mic_wanted() {
            Source::Mix {
                output: Some(s.output_device.clone()),
                mic: Some(s.mic_device.clone()),
            }
        } else {
            Source::System {
                device: Some(s.output_device.clone()),
            }
        };
        audio.push(AudioSource {
            name: "Everything".into(),
            source,
            volumes: vols.of(&vols.everything),
        });
    }
    if with_game && game_pid != 0 {
        audio.push(AudioSource {
            name: "Game".into(),
            source: Source::Process { pid: game_pid },
            volumes: vols.of(&vols.game),
        });
    }
    if with_discord {
        if let Some((pid, _)) = archy_audio::find_chat_app() {
            archy_audio::save_icon(&archy_core::settings::app_dir().join("icons"), "Discord", pid);
            audio.push(AudioSource {
                name: "Discord".into(),
                source: Source::Process { pid },
                volumes: vols.of(&vols.discord),
            });
        }
    }
    for (pid, stem) in extra_apps(s, game_pid) {
        audio.push(AudioSource {
            name: stem,
            source: Source::Process { pid },
            volumes: vols.of(&std::sync::Arc::new(std::sync::atomic::AtomicU32::new(100))),
        });
    }
    if with_mic {
        audio.push(AudioSource {
            name: "Microphone".into(),
            source: Source::Microphone {
                device: Some(s.mic_device.clone()),
            },
            volumes: vols.of(&vols.mic),
        });
    }

    let audio_kbps = s.audio_kbps;
    let (height, target_bps) = {
        let p = presets::find(&s.quality).unwrap_or(&presets::PRESETS[2]);
        // Presets are sized for 60 fps. Above that the same bitrate is split over
        // more frames and fast motion goes soft (at 144, each frame got 2.4x less),
        // so it grows with the frame rate: less than linearly, as neighbouring
        // frames are more alike the faster they come. 144 fps: x1.69.
        let more_frames = (s.fps.max(60) as f64 / 60.0).powf(0.6);
        (p.height, (p.mbps as f64 * more_frames * 1_000_000.0) as u32)
    };
    let codecs = match s.codec.to_ascii_lowercase().as_str() {
        "hevc" | "h265" => vec![Codec::Hevc, Codec::H264],
        "av1" => vec![Codec::Av1, Codec::Hevc, Codec::H264],
        "auto" => vec![Codec::Av1, Codec::Hevc, Codec::H264],
        _ => vec![Codec::H264],
    };
    RecorderConfig {
        target,
        fps: s.fps,
        max_height: height,
        codecs,
        // Short spikes up to 2x keep fast motion clean; the average sets the size.
        max_bitrate: target_bps * 2,
        target_bitrate: Some(target_bps),
        quality: 70,
        buffer_seconds: s.buffer_seconds(),
        convert: ConvertMode::VideoEngine,
        gpu: s.encoder_gpu.clone(),
        audio,
        audio_kbps,
        avoid: avoid.to_vec(),
        constant_rate: s.frame_timing == "constant",
        smooth_capture: s.capture_smooth,
        gpu_priority: s.gpu_priority,
    }
}

impl App {
    fn register_hotkeys(&self) {
        let mut keys = vec![
            (HK_SAVE, &self.settings.hotkey_save),
            (HK_SAVE_LONG, &self.settings.hotkey_save_long),
            (HK_PAUSE, &self.settings.hotkey_pause),
            (HK_SCREENSHOT, &self.settings.hotkey_screenshot),
            (HK_SESSION, &self.settings.hotkey_session),
            (HK_SESSION_PAUSE, &self.settings.hotkey_session_pause),
        ];
        // Every possible extra id is released first, so a removed one stops working.
        for i in 0..archy_core::settings::MAX_EXTRA_HOTKEYS as i32 {
            unsafe {
                let _ = UnregisterHotKey(Some(self.window), HK_EXTRA + i);
            }
        }
        for (i, h) in self.settings.extra_hotkeys.iter().enumerate() {
            keys.push((HK_EXTRA + i as i32, &h.key));
        }
        let mut taken: Vec<String> = Vec::new();
        for (id, text) in keys {
            unsafe {
                let _ = UnregisterHotKey(Some(self.window), id);
            }
            if text.trim().is_empty() {
                continue; // hotkey turned off
            }
            let norm = text.trim().to_lowercase().replace(' ', "");
            if taken.contains(&norm) {
                notify(
                    self.window.0 as isize,
                    "Two actions share one hotkey",
                    &format!("{text} is set for two things, so only the first one works. Change one of them in Settings."),
                    true,
                );
                continue;
            }
            taken.push(norm);
            let Some(hk) = hotkey::parse(text) else {
                notify(
                    self.window.0 as isize,
                    "Hotkey not recognized",
                    &format!("Archy doesn't know the key \"{text}\". Pick another one in Settings."),
                    true,
                );
                continue;
            };
            if unsafe { RegisterHotKey(Some(self.window), id, hk.modifiers, hk.vk) }.is_err() {
                notify(
                    self.window.0 as isize,
                    "Hotkey already taken",
                    &format!("Another app is using {text}. Pick a different key in Settings."),
                    true,
                );
            }
        }
    }

    fn status_text(&self) -> String {
        if self.paused {
            return "Archy: paused".into();
        }
        match &self.session {
            Some(s) => {
                let i = &s.recorder.info;
                format!(
                    "Archy: recording {} ({} {}p{})",
                    s.game, i.codec, i.height, i.fps
                )
            }
            None => "Archy: waiting for a game".into(),
        }
    }

    /// Tray tooltip + status file for the Archy window.
    fn publish(&mut self) {
        set_tooltip(self.window, &self.status_text());
        let dot = self.settings.tray_recording_dot && self.session.is_some() && !self.paused;
        if dot != self.dot_shown {
            self.dot_shown = dot;
            let mut nid = tray_data(self.window);
            nid.uFlags = NIF_ICON;
            nid.hIcon = app_icon(dot);
            unsafe {
                let _ = Shell_NotifyIconW(NIM_MODIFY, &nid);
            }
        }
        let (state, game, detail) = match (&self.session, self.paused) {
            (_, true) => ("paused", String::new(), String::new()),
            (Some(s), _) => {
                let i = &s.recorder.info;
                (
                    "recording",
                    s.game.clone(),
                    format!("{} {}p{} · {}", i.codec, i.height, i.fps, i.encoder),
                )
            }
            (None, _) => ("waiting", String::new(), String::new()),
        };
        Status {
            state: state.into(),
            game,
            detail,
            pid: std::process::id(),
        }
        .write();
    }

    /// Applies settings saved from the Archy window (or by hand) within one tick.
    fn pick_up_settings(&mut self) {
        let modified = Settings::modified();
        if modified == self.settings_modified {
            return;
        }
        self.settings_modified = modified;
        let (s, err) = Settings::load();
        if let Some(err) = err {
            notify(self.window.0 as isize, "Settings not saved", &err, true);
            return;
        }
        let restart = recording_changed(&self.settings, &s);
        let s_fps_changed = s.fps != self.settings.fps;
        if s.start_with_windows != self.settings.start_with_windows {
            startup::set(s.start_with_windows);
        }
        self.settings = s;
        SOUND_PAN.store(self.settings.sound_pan, Ordering::Relaxed);
        self.volumes.update(&self.settings);
        self.register_hotkeys();
        self.sync_session();
        self.sync_ptt();
        self.sync_voice();
        self.publish();
        if restart {
            // A new frame rate gets a fresh try; other changes keep the step-down.
            if s_fps_changed {
                self.fps_cap = None;
            }
            // A failed game gets a fresh try with new settings.
            self.blocked = None;
            self.failed_window = None;
            if self.starting.is_some() {
                self.stop_after_start = true;
            }
            self.stop_session("settings changed"); // restarts with the new settings on this tick
            self.paused = false;
        }
        log("settings applied");
    }

    /// Starts, restarts or stops the voice listener to match settings and pause state.
    fn sync_voice(&mut self) {
        let wanted = match voice::config(&self.settings) {
            Some(c) if self.settings.voice_enabled && !self.paused => c,
            _ => {
                self.voice = None;
                self.voice_config = None;
                return;
            }
        };
        if self.voice.is_some() && self.voice_config.as_ref() == Some(&wanted) {
            return;
        }
        self.voice = None; // stop the old listener before starting a new one
        self.voice_started = Some(std::time::Instant::now());
        match voice::VoiceListener::start(&wanted, self.window.0 as isize, WM_VOICE) {
            Ok(v) => self.voice = Some(v),
            Err(e) => log(&format!("voice: couldn't start the voice helper: {e}")),
        }
        self.voice_config = Some(wanted);
    }

    fn heard(&self, index: usize, code: isize) {
        if index == voice::VOICE_ERROR {
            let why = voice::explain_code(code);
            log(&format!("voice: stopped: {why}"));
            // The helper is restarted automatically (see `revive_voice`); warn at
            // most every 5 minutes so a missing mic doesn't spam notifications.
            let recent = self.voice_warned.get().is_some_and(|t| t.elapsed().as_secs() < 300);
            if !recent {
                self.voice_warned.set(Some(std::time::Instant::now()));
                if code == voice::FAIL_ENGINE && !archy_core::permissions::cpp_runtime_installed() {
                    offer_cpp_runtime();
                    return;
                }
                notify(self.window.0 as isize, "Saying your clip phrase will not work right now", &format!("{why} Archy keeps trying. The hotkey still works."), true);
            }
            return;
        }
        let Some(phrase) = self.settings.voice_phrases.get(index) else {
            return;
        };
        // Practice phrases during calibration aren't requests (a stale marker from
        // a crash is ignored after two minutes).
        let calibrating = std::fs::metadata(archy_core::settings::calibration_marker())
            .and_then(|m| m.modified())
            .is_ok_and(|t| t.elapsed().is_ok_and(|age| age.as_secs() < 120));
        if calibrating {
            log(&format!("voice: heard \"{}\" during calibration (ignored)", phrase.text));
            return;
        }
        log(&format!("voice: heard \"{}\"", phrase.text));
        if self.settings.sound_on_voice {
            play_for(&self.settings, &self.settings.tone_voice, VOICE_WAV, self.settings.voice_sound_volume);
        }
        self.save(phrase.seconds);
    }

    /// Starts or stops recording to follow the game. Runs every 2 s.
    /// Restarts the voice helper if it stopped (mic unplugged/changed, Discord
    /// switching devices, engine crash). It used to stay dead until Archy restarted.
    fn revive_voice(&mut self) {
        let Some(v) = self.voice.as_mut() else { return };
        if !v.exited() {
            return;
        }
        if self.voice_started.is_some_and(|t| t.elapsed().as_secs() < 10) {
            return; // space out restarts while a mic is missing
        }
        log("voice: listener stopped; restarting it");
        self.voice = None;
        self.voice_config = None;
        self.sync_voice();
    }

    /// Whether the encoder has been skipping a real share of frames (over 15%
    /// for three checks in a row, ~6 s) at more than 60 fps: a GPU that can't
    /// keep up makes uneven clips, and 60 fps is smooth everywhere.
    fn falling_behind(&mut self) -> bool {
        let Some(s) = &self.session else { return false };
        let (sent, skipped) = s.recorder.frame_counts();
        let (last_sent, last_skipped, strikes) = self.keep_up;
        let (ds, dk) = (sent.saturating_sub(last_sent), skipped.saturating_sub(last_skipped));
        let behind = s.recorder.info.fps > 60 && ds + dk > 30 && dk * 100 > (ds + dk) * 15;
        let strikes = if behind { strikes + 1 } else { 0 };
        self.keep_up = (sent, skipped, strikes);
        strikes >= 3
    }

    /// Suggests the other capture method when the picture has barely moved for ~10 s
    /// (a frozen capture). Once per game, and only while the user left it on Auto.
    fn check_stalled(&mut self) {
        let Some(s) = &self.session else { return };
        // Alt-tabbed away (window minimized): no new frames is expected, not a fault.
        if s.window_target && unsafe { IsIconic(s.hwnd) }.as_bool() {
            self.stall.1 = 0;
            return;
        }
        let fresh = s.recorder.fresh_frames();
        let (last, strikes) = self.stall;
        let quiet = fresh.saturating_sub(last) < 3;
        self.stall = (fresh, if quiet { strikes + 1 } else { 0 });
        if self.stall.1 < 5 || self.settings.capture_method != "auto" {
            return;
        }
        self.stall.1 = 0;
        let id = s.hwnd.0 as isize;
        if self.warned_stall.is_some() {
            return; // once per run: still windows trip it falsely
        }
        self.warned_stall = Some(id);
        let other = if s.window_target { "Desktop Duplication" } else { "Windows capture" };
        notify(
            self.window.0 as isize,
            "Clips may look frozen",
            &format!("This game is not giving Archy a moving picture. If clips look stuck, open Archy and change Capture (top bar) to {other}."),
            true,
        );
    }

    /// A track that dies mid-recording is announced at once (alert sound + notification); it is
    /// already restarting by itself, and the app says when its sound is back.
    fn check_audio(&mut self) {
        let Some(s) = &self.session else {
            self.audio_prev.clear();
            return;
        };
        let now = s.recorder.audio_health();
        let events = audio_events(&mut self.audio_prev, &now);
        let window = self.window.0 as isize;
        for e in events {
            match e {
                AudioEvent::Died(name) => {
                    log(&format!("audio: {name} track stopped, restarting"));
                    let volume = self.settings.voice_sound_volume.max(60);
                    match tone_bytes("alert", volume) {
                        Some(w) => play_bytes(w, volume),
                        None => play(CLIP_WAV, volume),
                    }
                    notify(window, "Audio stopped", &format!("{name} audio stopped, Archy is restarting it. Check the device if it keeps happening."), true);
                }
                AudioEvent::Back(name) => {
                    log(&format!("audio: {name} track is back"));
                    notify(window, "Audio is back", &format!("{name} is recording again."), false);
                }
            }
        }
    }

    fn watch(&mut self) {
        self.pick_up_settings();
        self.presence.set(if !self.settings.discord_status { presence::Want::Off }
            else if let Some(s) = &self.session { presence::Want::Game(s.game.clone()) }
            else { presence::Want::Off });
        self.revive_voice();
        self.expire_previous();
        // A recording being started on the worker thread: take its result, or wait.
        if let Some(s) = &self.starting {
            match s.rx.try_recv() {
                Ok(done) => {
                    let s = self.starting.take().expect("checked above");
                    self.finish_start(s, done);
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => return,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => self.starting = None,
            }
        }
        // The picked game's window, looked up once per tick.
        let picked = Some(&self.settings.record_target)
            .filter(|t| !t.is_empty())
            .and_then(|t| watch::find(t));
        let behind = self.falling_behind();
        self.check_stalled();
        self.check_audio();
        self.ticks = self.ticks.wrapping_add(1);
        let check_discord = self.ticks % 5 == 0 && self.settings.audio_sources().1;
        let check_apps = self.ticks % 2 == 0; // every ~4 s so Spotify etc. get a track fast
        // After a restart that only adds a track (or lowers fps) the same game window
        // is recorded again even if the user alt-tabbed away: Archy hangs on to the game.
        let mut resume: Option<watch::Foreground> = None;
        if let Some(s) = &self.session {
            let window_gone = !watch::alive(s.hwnd);
            let ended = window_gone || s.recorder.status() != RecorderStatus::Recording;
            // The user picked another game and it's open: switch to it.
            let target = &self.settings.record_target;
            let switch = !ended
                && !target.is_empty()
                && !s.exe.eq_ignore_ascii_case(target)
                && picked.as_ref().is_some_and(|w| !w.minimized);
            // Games first: another fullscreen app is being recorded and a game came to the front.
            let to_game = !ended && !switch && self.game_in_front(s);
            let switch = switch || to_game;
            // Discord opened after recording started: restart once to add its track.
            let discord = !ended
                && check_discord
                && !s.recorder.audio_tracks().iter().any(|t| t == "Discord")
                && archy_audio::find_chat_app().is_some();
            // An allowed app started playing after recording began: restart once to
            // add its track (once per app per recording, so it never loops).
            let mut new_app = None;
            if !ended && check_apps && !discord {
                let have = s.recorder.audio_tracks();
                new_app = extra_apps(&self.settings, archy_audio::game_audio_root(watch::pid_of(s.hwnd)))
                    .into_iter()
                    .map(|(_, n)| n)
                    .find(|n| !have.iter().any(|t| t.eq_ignore_ascii_case(n)) && !self.apps_tried.iter().any(|t| t.eq_ignore_ascii_case(n)));
            }
            let app_added = new_app.is_some();
            let slow = !ended && !switch && behind;
            if !ended && !switch && !slow && !discord && !app_added {
                return; // keep recording even while alt-tabbed
            }
            if slow {
                let fps = s.recorder.info.fps;
                self.fps_cap = Some((s.exe.clone(), 60));
                notify(
                    self.window.0 as isize,
                    "Dropped to 60 fps",
                    &format!("Your graphics chip couldn't keep up with {fps} fps in this game, so Archy switched to 60 to keep clips smooth."),
                    true,
                );
            }
            let failed = s.recorder.status() == RecorderStatus::Failed;
            let reason = if slow {
                "the GPU couldn't keep up; continuing at 60 fps".to_string()
            } else if to_game {
                format!("switching from {} to the game in front", s.game)
            } else if switch {
                format!("switching to the picked game ({target})")
            } else if window_gone {
                "the game window closed".to_string()
            } else if discord {
                "Discord started; adding its track".to_string()
            } else if let Some(n) = &new_app {
                self.apps_tried.push(n.clone());
                format!("{n} started playing sound; adding its track")
            } else {
                s.recorder.stop_reason()
            };
            if (slow || discord || app_added) && !failed && !ended && !switch {
                resume = Some(watch::Foreground {
                    hwnd: s.hwnd,
                    exe: s.exe.clone(),
                    pid: watch::pid_of(s.hwnd),
                    fullscreen: watch::covers_monitor(s.hwnd),
                    minimized: unsafe { IsIconic(s.hwnd) }.as_bool(),
                });
            }
            // Capture dropped (alt-tab, focus loss) but the game is still open: hang on to
            // it. If its window was recreated, follow the same program's new window.
            // At most once per 10 s so a capture that can never work doesn't spin.
            if ended && !switch && s.window_target && self.rehooked.is_none_or(|t| t.elapsed().as_secs() >= 10) {
                let target = if window_gone { watch::find(&s.exe) } else if !failed || s.recorder.status() == RecorderStatus::TargetClosed {
                    Some(watch::Foreground {
                        hwnd: s.hwnd,
                        exe: s.exe.clone(),
                        pid: watch::pid_of(s.hwnd),
                        fullscreen: watch::covers_monitor(s.hwnd),
                        minimized: unsafe { IsIconic(s.hwnd) }.as_bool(),
                    })
                } else {
                    None
                };
                if let Some(t) = target {
                    self.rehooked = Some(std::time::Instant::now());
                    resume = Some(t);
                }
            }
            let (exe, game, key) = (s.exe.clone(), s.game.clone(), s.recorder.info.encoder_key.clone());
            if failed {
                // An encoder that stopped working is skipped from now on (C3/C4):
                // the next start uses the next encoder, GPU or codec.
                if reason.to_ascii_lowercase().contains("encoder") && !self.avoid.contains(&key) {
                    self.encoder_strikes.push(key.clone());
                    if self.encoder_strikes.iter().filter(|k| **k == key).count() >= 2 {
                        log(&format!("won't use {key} again until Archy restarts (failed twice)"));
                        self.avoid.push(key);
                        self.avoid_since = Some(std::time::Instant::now());
                    }
                }
                self.note_failure(&exe, &game, &reason);
            }
            self.stop_session(&reason);
        }
        if self.paused {
            return;
        }
        // A game the user picked is recorded whenever it's open (not minimized),
        // in front or not; otherwise, the game being played.
        let fg = match picked {
            _ if resume.is_some() => resume.take().expect("checked"),
            // Whole-screen mode needs no game: record the screen all the time.
            // The desktop window stands in for the game's, and never goes away.
            _ if self.settings.capture.eq_ignore_ascii_case("screen") => watch::Foreground {
                hwnd: unsafe { GetDesktopWindow() },
                exe: "Screen".into(),
                pid: 0,
                fullscreen: true,
                minimized: false,
            },
            Some(w) if !w.minimized => w,
            Some(_) => return, // the picked game is minimized: wait for it
            None => {
                let Some(fg) = watch::foreground() else {
                    return;
                };
                let any = self.settings.auto_record == "fullscreen";
                if !fg.is_game(&self.settings.games, &self.settings.never_record, any) {
                    return;
                }
                fg
            }
        };
        if self.failed_window == Some(fg.hwnd.0 as isize) {
            if watch::alive(fg.hwnd) {
                return;
            }
            self.failed_window = None;
        }
        if let Some((exe, until)) = &self.blocked {
            if std::time::Instant::now() < *until && exe.eq_ignore_ascii_case(&fg.exe) {
                return;
            }
        }
        self.start(fg);
    }

    /// Automatic mode is recording something that isn't a game, and a game is in front now.
    /// Costs nothing while a game is recorded.
    fn game_in_front(&self, s: &Session) -> bool {
        if s.surely_game.get() || !self.settings.record_target.is_empty() || self.settings.capture.eq_ignore_ascii_case("screen") {
            return false;
        }
        watch::foreground().is_some_and(|fg| {
            if fg.exe.eq_ignore_ascii_case(&s.exe) {
                // Windows can recognise a game, or it can take over the screen, a while after it opened.
                s.surely_game.set(fg.surely_game(&self.settings.games));
                return false;
            }
            self.failed_window != Some(fg.hwnd.0 as isize)
                && !self.blocked.as_ref().is_some_and(|(exe, until)| std::time::Instant::now() < *until && exe.eq_ignore_ascii_case(&fg.exe))
                && fg.is_game(&self.settings.games, &self.settings.never_record, false)
        })
    }

    /// Starts recording `fg` on a worker thread: creating an encoder can take
    /// seconds (and a broken driver can hang), and the tray must keep answering
    /// hotkeys, voice and its menu meanwhile.
    fn start(&mut self, fg: watch::Foreground) {
        // On Windows 11 24H2+, screen capture makes the mouse cursor vanish in games
        // running in exclusive fullscreen (an OS bug that also hits OBS). Say so once.
        let exclusive = fg.fullscreen && watch::exclusive_fullscreen();
        let method = self.settings.capture_method.as_str();
        let duplicate = method == "duplication" || (method == "auto" && exclusive);
        if exclusive && !duplicate && self.warned_exclusive != Some(fg.hwnd.0 as isize) {
            self.warned_exclusive = Some(fg.hwnd.0 as isize);
            notify(
                self.window.0 as isize,
                "Mouse cursor may disappear",
                "This game is in exclusive fullscreen, and Windows can hide the cursor in the recording. \
                 Switch the game to Borderless or Windowed Fullscreen to fix it.",
                true,
            );
        }
        // A ban is a guess about a driver; give the encoder another chance later.
        if self.avoid_since.is_some_and(|t| t.elapsed().as_secs() > 15 * 60) {
            log("encoder bans expired; trying every encoder again");
            self.avoid.clear();
            self.encoder_strikes.clear();
            self.avoid_since = None;
        }
        let screen_mode = self.settings.capture.eq_ignore_ascii_case("screen");
        // The screen picked in settings, else (or if it was unplugged) the game's.
        let chosen = || {
            archy_core::monitors::find(&self.settings.capture_monitor)
                .unwrap_or_else(|| unsafe { MonitorFromWindow(fg.hwnd, MONITOR_DEFAULTTONEAREST) })
        };
        let window_wgc = Target::Window(fg.hwnd);
        let target = if duplicate {
            let m = if screen_mode { chosen() } else { unsafe { MonitorFromWindow(fg.hwnd, MONITOR_DEFAULTTONEAREST) } };
            Target::Duplicate(m, self.settings.capture_cursor, (!screen_mode).then_some(fg.hwnd))
        } else if screen_mode {
            Target::Monitor(chosen())
        } else {
            Target::Window(fg.hwnd)
        };
        let game = watch::game_name(&fg.exe);
        // Save the game's real icon under its clip name, for the clip list in the app.
        archy_audio::cache_icon(&archy_core::settings::app_dir().join("icons"), &game, fg.pid);
        // Fallbacks, in order: some hardware encoders (or their drivers) refuse
        // 120/144 fps, so try 60 on the same window; some refuse sizes above
        // 1080p; some games can't be captured as a window at all (exclusive
        // fullscreen, protected windows), so then record the screen the game is on.
        // A game this GPU couldn't keep up with earlier starts at the lower rate.
        let mut base = self.settings.clone();
        if let Some((exe, fps)) = &self.fps_cap {
            if exe.eq_ignore_ascii_case(&fg.exe) {
                base.fps = base.fps.min(*fps);
            }
        }
        let screen = Target::Monitor(unsafe { MonitorFromWindow(fg.hwnd, MONITOR_DEFAULTTONEAREST) });
        let config = |s: &Settings, t: Target, max_height: Option<u32>| {
            let mut c = recorder_config(s, t, fg.pid, &self.volumes, &self.avoid);
            if let Some(h) = max_height {
                c.max_height = c.max_height.min(h);
            }
            c
        };
        let mut at60 = base.clone();
        at60.fps = 60;
        let mut attempts: Vec<(RecorderConfig, String)> = Vec::new();
        let first = config(&base, target, None);
        let tall = first.max_height > 1080;
        attempts.push((first, format!("{} fps", base.fps)));
        if base.fps > 60 {
            attempts.push((config(&at60, target, None), "60 fps".into()));
        }
        if tall {
            attempts.push((config(&at60, target, Some(1080)), "1080p at 60 fps".into()));
        }
        if let Target::Duplicate(..) = target {
            // Duplication can fail (other GPU, HDR desktop): fall back to Windows capture.
            attempts.push((config(&base, window_wgc, None), format!("Windows capture at {} fps", base.fps)));
        }
        if matches!(target, Target::Window(_) | Target::Duplicate(..)) {
            attempts.push((config(&base, screen, None), format!("its screen at {} fps", base.fps)));
            if base.fps > 60 {
                attempts.push((config(&at60, screen, None), "its screen at 60 fps".into()));
            }
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let window = self.window.0 as isize;
        let label = game.clone();
        let spawned = std::thread::Builder::new().name("archy-start".into()).spawn(move || {
            let _ = archy_core::init_thread();
            let mut notes = Vec::new();
            let mut last = String::from("no way to record it");
            for (cfg, how) in attempts {
                let fps = cfg.fps;
                match Recorder::start(cfg) {
                    Ok(rec) => {
                        let _ = tx.send(Started { result: Ok(rec), notes, fps });
                        unsafe {
                            let _ = PostMessageW(Some(HWND(window as *mut _)), WM_STARTED, WPARAM(0), LPARAM(0));
                        }
                        return;
                    }
                    Err(e) => {
                        last = e.message();
                        notes.push(format!("recording {label} failed ({last}) at {how}"));
                    }
                }
            }
            let _ = tx.send(Started { result: Err(last), notes, fps: 0 });
            unsafe {
                let _ = PostMessageW(Some(HWND(window as *mut _)), WM_STARTED, WPARAM(0), LPARAM(0));
            }
        });
        if spawned.is_err() {
            log("couldn't start the recording thread");
            return;
        }
        let surely_game = fg.surely_game(&self.settings.games);
        self.starting = Some(Starting {
            rx,
            hwnd: fg.hwnd.0 as isize,
            game,
            exe: fg.exe,
            window_target: matches!(target, Target::Window(_)),
            surely_game,
        });
    }

    /// The worker thread finished starting a recording.
    fn finish_start(&mut self, s: Starting, done: Started) {
        for n in &done.notes {
            log(n);
        }
        let hwnd = HWND(s.hwnd as *mut _);
        match done.result {
            Ok(rec) => {
                let i = &rec.info;
                log(&format!(
                    "recording {}: {} {}x{}@{} via {} on {}; audio: {}",
                    s.game,
                    i.codec,
                    i.width,
                    i.height,
                    i.fps,
                    i.encoder,
                    i.gpu,
                    rec.audio_report.join(", ")
                ));
                // A source that could not start is skipped by the recorder; never let that
                // pass silently (a clip with no microphone is the worst surprise).
                let failed: Vec<&str> = rec.audio_report.iter().filter(|r| !r.ends_with(": ok")).map(String::as_str).collect();
                if !failed.is_empty() {
                    let mic_lost = self.settings.mic_wanted() && failed.iter().any(|r| r.starts_with("Microphone"));
                    let main_lost = failed.iter().any(|r| r.starts_with("Everything:") && !r.contains("no microphone in it"));
                    let mic_lost = mic_lost || (self.settings.mic_wanted() && failed.iter().any(|r| r.contains("no microphone in it")));
                    notify(
                        self.window.0 as isize,
                        if mic_lost { "Microphone is not recording" } else if main_lost { "Main audio is not recording" } else { "Some audio is not recording" },
                        &format!("Archy could not start: {}. Check Windows Settings > Privacy > Microphone, and the device chosen in Archy's audio settings.", failed.join("; ")),
                        true,
                    );
                }
                if done.fps < self.settings.fps && !done.notes.is_empty() {
                    notify(
                        self.window.0 as isize,
                        &format!("Dropped to {} fps", done.fps),
                        &format!("Your graphics chip could not keep up with {} fps in this game, so Archy records at {} fps here.", self.settings.fps, done.fps),
                        true,
                    );
                }
                // HDR desktops are tone-mapped for SDR capture: say so once.
                let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
                if !self.hdr_warned && archy_core::monitors::hdr_on(monitor) {
                    self.hdr_warned = true;
                    log("HDR is on for the game's screen: clips are recorded in SDR");
                    notify(
                        self.window.0 as isize,
                        "Clips may look washed out",
                        "HDR is on, and Archy records in standard colour. For exact colours, turn HDR off in Windows display settings while you play.",
                        true,
                    );
                }
                self.keep_up = (0, 0, 0);
                self.stall = (0, 0);
                // Keep apps tried for the same game (a restart), forget them for a new one.
                if self.previous.as_ref().map_or(true, |p| p.game != s.game) {
                    self.apps_tried.clear();
                }
                self.session = Some(Session {
                    recorder: Arc::new(rec),
                    hwnd,
                    game: s.game,
                    exe: s.exe,
                    window_target: s.window_target,
                    surely_game: s.surely_game.into(),
                });
                // A settings change or pause arrived while it was starting.
                if std::mem::take(&mut self.stop_after_start) {
                    self.stop_session("settings changed while starting");
                } else {
                    self.sync_session();
                }
            }
            Err(e) => {
                log(&format!("could not record {}: {e}", s.game));
                notify(self.window.0 as isize, "Archy can't record this game", &e, true);
                // Don't retry this window every 2 s; other games still record.
                self.failed_window = Some(s.hwnd);
                self.stop_after_start = false;
                self.note_failure(&s.exe, &s.game, &e);
            }
        }
        self.publish();
    }

    /// Ends the current recording. The recorder stops at once; its buffer is kept
    /// as `previous` (a clip saved right after still has the full length), and
    /// the older one is dropped on another thread (joining its threads can take
    /// seconds, and the tray must never wait for that).
    fn stop_session(&mut self, reason: &str) {
        let Some(s) = self.session.take() else { return };
        let health = s.recorder.health();
        if health.is_empty() {
            log(&format!("stopped recording {}: {reason}", s.game));
        } else {
            log(&format!("stopped recording {}: {reason} ({health})", s.game));
        }
        end_session_file(&s.recorder, self.window.0 as isize);
        s.recorder.stop();
        let old = self.previous.replace(Previous {
            recorder: s.recorder,
            game: s.game,
            ended: std::time::Instant::now(),
        });
        if let Some(old) = old {
            std::thread::spawn(move || drop(old));
        }
        self.publish();
    }

    /// Lets go of the previous recording's buffer once no clip could need it.
    fn expire_previous(&mut self) {
        let keep = std::time::Duration::from_secs(self.settings.buffer_seconds() as u64 + 15);
        if self.previous.as_ref().is_some_and(|p| p.ended.elapsed() > keep) {
            if let Some(old) = self.previous.take() {
                std::thread::spawn(move || drop(old));
            }
        }
    }

    /// Counts failures per game; three within five minutes pause that game for
    /// five minutes (it was restarted every 2 s forever, silently), with one
    /// notification saying why.
    fn note_failure(&mut self, exe: &str, game: &str, why: &str) {
        let now = std::time::Instant::now();
        self.failures.retain(|(_, t)| now.duration_since(*t).as_secs() < 300);
        self.failures.push((exe.to_string(), now));
        let count = self.failures.iter().filter(|(e, _)| e.eq_ignore_ascii_case(exe)).count();
        if count >= 3 {
            self.failures.retain(|(e, _)| !e.eq_ignore_ascii_case(exe));
            self.blocked = Some((exe.to_string(), now + std::time::Duration::from_secs(300)));
            log(&format!("recording {game} failed 3 times in 5 minutes ({why}); retrying in 5 minutes"));
            notify(
                self.window.0 as isize,
                &format!("Paused recording {game}"),
                &format!("It failed 3 times in a few minutes ({why}). Archy tries again in 5 minutes."),
                true,
            );
        }
    }

    /// A clip hotkey: a ping right away (the save itself takes a moment), then save.
    fn hotkey_save(&self, seconds: u32) {
        if self.settings.sound_on_hotkey && (self.session.is_some() || self.previous.is_some()) {
            play_for(&self.settings, &self.settings.tone_hotkey, VOICE_WAV, self.settings.voice_sound_volume);
        }
        self.save(seconds);
    }

    /// Starts or ends the whole-session file to match the setting (and, in
    /// "hotkey" mode, the hotkey). Applies live: no restart.
    fn sync_session(&mut self) {
        let Some(s) = &self.session else { return };
        let mode = self.settings.session_mode.as_str();
        let want = mode == "always" || (mode == "hotkey" && self.session_wanted);
        let active = s.recorder.session_active();
        if want && !active {
            let clip = clip::new_path(&self.settings.save_folder, &s.game);
            let stem = clip.file_stem().map(|x| x.to_string_lossy().into_owned()).unwrap_or_default();
            let path = clip.with_file_name(format!("{stem} (session).mp4"));
            let _ = std::fs::create_dir_all(&self.settings.save_folder);
            if s.recorder.start_session(&path) {
                self.session_paused = false;
                log(&format!("session: recording to {}", path.display()));
            }
        } else if !want && active {
            end_session_file(&s.recorder, self.window.0 as isize);
        }
    }

    /// Starts, restarts or stops push-to-talk to match the settings.
    fn sync_ptt(&mut self) {
        let level = self.settings.audio_volumes().3;
        let want = self.settings.push_to_talk && !self.settings.push_to_talk_key.trim().is_empty();
        match (&self.ptt, want) {
            (Some(p), true) if p.key == self.settings.push_to_talk_key => p.set_level(level),
            (_, true) => {
                self.ptt = None; // the old key's thread ends first
                match ptt::PushToTalk::start(&self.settings.push_to_talk_key, self.volumes.mic.clone(), level) {
                    Some(p) => {
                        log(&format!("push-to-talk on ({})", self.settings.push_to_talk_key));
                        self.ptt = Some(p);
                    }
                    None => notify(self.window.0 as isize, "Push-to-talk key not recognized", &format!("Archy does not know the key \"{}\". Pick another one in Settings.", self.settings.push_to_talk_key), true),
                }
            }
            (Some(_), false) => {
                self.ptt = None;
                self.volumes.update(&self.settings); // the mic back at its volume
                log("push-to-talk off");
            }
            (None, false) => {}
        }
    }

    /// The session hotkey: starts the session file (hotkey mode), or ends it if running.
    /// The clip engine and replay buffer are never touched. Silent: sounds only.
    fn toggle_session(&mut self) {
        let mode = self.settings.session_mode.as_str();
        if mode == "off" {
            return;
        }
        let active = self.session.as_ref().is_some_and(|s| s.recorder.session_active());
        if !active {
            if mode == "hotkey" {
                self.session_wanted = true;
                self.session_paused = false;
                play_for(&self.settings, &self.settings.tone_start, VOICE_WAV, self.settings.voice_sound_volume.max(30));
                self.sync_session();
            }
        } else if mode == "hotkey" {
            self.session_wanted = false;
            play_for(&self.settings, &self.settings.tone_stop, CLIP_WAV, self.settings.clip_sound_volume.max(30));
            self.sync_session();
        }
    }

    /// The session pause hotkey: pauses / resumes writing the session file.
    fn pause_session(&mut self) {
        if !self.session.as_ref().is_some_and(|s| s.recorder.session_active()) {
            notify(self.window.0 as isize, "No session to pause", "Start a session with the session hotkey first.", true);
            return;
        }
        self.session_paused = !self.session_paused;
        if let Some(s) = &self.session {
            s.recorder.pause_session(self.session_paused);
        }
        log(if self.session_paused { "session: paused" } else { "session: resumed" });
        // Two different sounds so you can tell without looking: voice ping = recording, chime = paused.
        if self.session_paused {
            // Its own sound ("double": two short pips), so it never sounds like stop.
            let v = self.settings.clip_sound_volume.max(30);
            if let Some(w) = tone_bytes("double", v) {
                play_bytes(w, v);
            }
        } else {
            play_for(&self.settings, &self.settings.tone_start, VOICE_WAV, self.settings.voice_sound_volume.max(30));
        }
    }

    /// The screenshot hotkey: a PNG of the game into the clips folder.
    fn screenshot(&self) {
        let window = self.window.0 as isize;
        let Some(s) = &self.session else {
            notify(window, "Nothing to screenshot", "Open a game that Archy is recording, then try again.", true);
            return;
        };
        if self.settings.sound_on_hotkey {
            play_for(&self.settings, &self.settings.tone_hotkey, VOICE_WAV, self.settings.voice_sound_volume);
        }
        let recorder = s.recorder.clone();
        let folder = self.settings.save_folder.clone();
        let path = clip::new_path(&folder, &s.game).with_extension("png");
        let copy = self.settings.copy_after_save;
        let show = self.settings.notify_on_save;
        std::thread::spawn(move || {
            let _ = std::fs::create_dir_all(&folder);
            let t = std::time::Instant::now();
            match recorder.screenshot(&path) {
                Ok(p) => {
                    log(&format!("screenshot {} ({} ms)", p.display(), t.elapsed().as_millis()));
                    let copied = copy && archy_core::clipboard::copy_file(&p);
                    if show {
                        notify(window, "Screenshot saved", if copied { "Copied to your clipboard. Paste it anywhere." } else { "Saved in your clips folder." }, false);
                    }
                }
                Err(e) => {
                    log(&format!("screenshot failed: {e}"));
                    notify(window, "Screenshot not saved", &e, true);
                }
            }
        });
    }

    fn save(&self, seconds: u32) {
        let window = self.window.0 as isize;
        if let Some(s) = &self.session {
            if s.recorder.bookmark() {
                log("session: bookmark added");
            }
        }
        // What to save from: the current recording, plus the previous one when the
        // current started less than `seconds` ago (a restart: settings changed, the
        // encoder failed, the game was minimized). The earlier part is saved as its
        // own clip, so nothing from before the restart is lost.
        let mut parts: Vec<(Arc<Recorder>, String)> = Vec::new();
        if let Some(s) = &self.session {
            parts.push((s.recorder.clone(), s.game.clone()));
        }
        if let Some(p) = &self.previous {
            let recent = p.ended.elapsed().as_secs_f64() < seconds as f64;
            let short = self
                .session
                .as_ref()
                .is_none_or(|s| s.recorder.buffered_seconds() + 2.0 < seconds as f64);
            if recent && short {
                let name = if parts.is_empty() { p.game.clone() } else { format!("{} (before restart)", p.game) };
                parts.push((p.recorder.clone(), name));
            }
        }
        if parts.is_empty() {
            let why = if self.paused {
                "Archy is paused, so nothing is being recorded."
            } else {
                "Archy only records while a game is open. If you're in one, add it in Archy: Settings, Games."
            };
            notify(window, "Nothing to save yet", why, true);
            return;
        }
        let folder = self.settings.save_folder.clone();
        let _ = std::fs::create_dir_all(&folder);
        // A full drive: say so instead of failing halfway through writing.
        if let Some(free) = archy_core::files::free_bytes(&folder) {
            if free < 300_000_000 {
                log(&format!("save refused: only {} MB free", free / 1_000_000));
                notify(window, "Clip not saved: the drive is full", &format!("Only {} MB free on the drive with your clips. Free some space, or pick another folder in Archy.", free / 1_000_000), true);
                return;
            }
        }
        if self.saving.swap(true, Ordering::AcqRel) {
            // A save is running: do this one right after it, instead of dropping
            // it (a second "Archer clip that" or F8 used to do nothing).
            self.queued.fetch_max(seconds, Ordering::AcqRel);
            log("clip request queued: a save is still running");
            return;
        }
        let copy = self.settings.copy_after_save;
        let show = self.settings.notify_on_save;
        let chime = self.settings.sound_on_save;
        let chime_volume = self.settings.clip_sound_volume;
        let chime_tone = self.settings.custom_sounds.then(|| self.settings.tone_clip.clone());
        let limit_gb = self.settings.clips_max_gb;
        let saving = self.saving.clone();
        let queued = self.queued.clone();
        std::thread::spawn(move || {
            // A panic mid-save must not leave "saving" set: quit would wait 15 s on it.
            struct Done(Arc<AtomicBool>);
            impl Drop for Done {
                fn drop(&mut self) {
                    if std::thread::panicking() {
                        self.0.store(false, Ordering::Release);
                    }
                }
            }
            let _done = Done(saving.clone());
            archy_core::eco::boost_current_thread();
            let mut seconds = seconds;
            loop {
                let mut saved: Vec<archy_core::recorder::ClipInfo> = Vec::new();
                let mut error = None;
                for (recorder, game) in &parts {
                    let path = clip::new_path(&folder, game);
                    match recorder.save_clip(seconds, &path) {
                        Ok(c) => {
                            log(&format!(
                                "saved {} ({:.1} s of the {} s asked, {:.1} MB, {} ms)",
                                c.path.display(),
                                c.seconds,
                                seconds,
                                c.bytes as f64 / 1e6,
                                c.save_time.as_millis()
                            ));
                            saved.push(c);
                        }
                        Err(e) => {
                            log(&format!("save failed: {}", e.message()));
                            error = Some(e.message());
                        }
                    }
                }
                if let Some(c) = saved.first() {
                    let copied = copy && archy_core::clipboard::copy_file(&c.path);
                    if chime {
                        match chime_tone.as_deref().and_then(|t| tone_bytes(t, chime_volume)) {
                            Some(w) => play_bytes(w, chime_volume),
                            None => play(CLIP_WAV, chime_volume),
                        }
                    }
                    if show {
                        let mb = c.bytes as f64 / 1e6;
                        let mut extra = if copied {
                            " · copied, paste it anywhere".to_string()
                        } else {
                            String::new()
                        };
                        if saved.len() > 1 {
                            extra.push_str(" · includes the part before Archy restarted");
                        }
                        if mb > 10.0 {
                            extra.push_str(" · too big for Discord (10 MB): open it in Archy and use Compress and copy");
                        }
                        notify(
                            window,
                            "Clip saved",
                            &format!("Last {:.0} seconds · {mb:.1} MB{extra}", c.seconds),
                            false,
                        );
                    }
                    trim_clips_folder(&folder, limit_gb);
                    warn_low_disk(window, &folder);
                } else if let Some(e) = error {
                    notify(window, "Clip not saved", &e, true);
                }
                if let next @ 1.. = queued.swap(0, Ordering::AcqRel) {
                    seconds = next;
                    continue;
                }
                saving.store(false, Ordering::Release);
                // A request that arrived while finishing up.
                match queued.swap(0, Ordering::AcqRel) {
                    0 => break,
                    late if !saving.swap(true, Ordering::AcqRel) => seconds = late,
                    _ => break,
                }
            }
        });
    }

    fn toggle_pause(&mut self) {
        self.paused = !self.paused;
        if self.paused {
            if self.starting.is_some() {
                self.stop_after_start = true;
            }
            self.stop_session("paused"); // zero load while paused
        }
        self.sync_voice();
        notify(
            self.window.0 as isize,
            if self.paused {
                "Archy paused"
            } else {
                "Archy resumed"
            },
            &self.status_text(),
            false,
        );
        self.publish();
    }

    fn show_menu(&mut self) {
        unsafe {
            let Ok(menu) = CreatePopupMenu() else { return };
            let _ = AppendMenuW(
                menu,
                MF_GRAYED,
                0,
                PCWSTR(wide(&self.status_text()).as_ptr()),
            );
            let _ = AppendMenuW(menu, MF_SEPARATOR, 0, None);
            let _ = AppendMenuW(menu, MF_STRING, MENU_OPEN, w!("Open Archy"));
            let save = format!("Save clip ({})", self.settings.hotkey_save);
            let _ = AppendMenuW(menu, MF_STRING, MENU_SAVE, PCWSTR(wide(&save).as_ptr()));
            let pause = if self.paused {
                "Resume recording"
            } else {
                "Pause recording"
            };
            let _ = AppendMenuW(menu, MF_STRING, MENU_PAUSE, PCWSTR(wide(pause).as_ptr()));
            let _ = AppendMenuW(menu, MF_STRING, MENU_FOLDER, w!("Open clips folder"));
            let _ = AppendMenuW(menu, MF_STRING, MENU_SETTINGS, w!("Edit settings file"));
            let _ = AppendMenuW(menu, MF_SEPARATOR, 0, None);
            let _ = AppendMenuW(menu, MF_STRING, MENU_QUIT, w!("Quit Archy"));
            let mut pt = POINT::default();
            let _ = GetCursorPos(&mut pt);
            // Required so the menu closes when clicking elsewhere.
            let _ = SetForegroundWindow(self.window);
            let cmd = TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON,
                pt.x,
                pt.y,
                Some(0),
                self.window,
                None,
            );
            let _ = DestroyMenu(menu);
            match cmd.0 as usize {
                MENU_SAVE => self.save(self.settings.clip_seconds),
                MENU_PAUSE => self.toggle_pause(),
                MENU_FOLDER => {
                    let _ = std::fs::create_dir_all(&self.settings.save_folder);
                    open_path(&self.settings.save_folder);
                }
                MENU_SETTINGS => open_path(&settings::path()),
                MENU_OPEN => open_ui(),
                MENU_QUIT => {
                    // Posted, not called: WM_DESTROY needs the App borrow this menu handler holds.
                    let _ = PostMessageW(Some(self.window), WM_CLOSE, WPARAM(0), LPARAM(0));
                }
                _ => {}
            }
        }
    }
}

static CLIP_WAV: &[u8] = include_bytes!("../../../assets/clip.wav");
static VOICE_WAV: &[u8] = include_bytes!("../../../assets/voice.wav");

/// Plays the event's sound: the tone picked in Settings when "use my chosen
/// sounds" is on, otherwise Archy's built-in `fallback`.
/// What changed about the audio tracks since the last look.
#[derive(Debug, PartialEq)]
enum AudioEvent {
    Died(String),
    Back(String),
}

/// Compares the tracks' health with what was already reported (`prev`, updated) and says what is new.
fn audio_events(prev: &mut Vec<(u32, bool)>, now: &[(String, u32, bool)]) -> Vec<AudioEvent> {
    prev.resize(now.len(), (0, false));
    let mut out = Vec::new();
    for ((name, deaths, down), seen) in now.iter().zip(prev.iter_mut()) {
        if *deaths > seen.0 {
            out.push(AudioEvent::Died(name.clone()));
        } else if seen.1 && !*down {
            out.push(AudioEvent::Back(name.clone()));
        }
        *seen = (*deaths, *down);
    }
    out
}

fn play_for(settings: &Settings, tone: &str, fallback: &'static [u8], volume: u32) {
    if settings.custom_sounds {
        if let Some(w) = tone_bytes(tone, volume) {
            return play_bytes(w, volume);
        }
    }
    play(fallback, volume);
}

/// A synthesised tone at `volume`, built once and kept (PlaySound reads it while playing).
fn tone_bytes(name: &str, volume: u32) -> Option<&'static [u8]> {
    use std::collections::HashMap;
    use std::sync::Mutex;
    static CACHE: Mutex<Option<HashMap<(String, u32), &'static [u8]>>> = Mutex::new(None);
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let map = cache.get_or_insert_with(HashMap::new);
    if let Some(&d) = map.get(&(name.to_string(), volume)) {
        return Some(d);
    }
    let leaked: &'static [u8] = Box::leak(archy_core::tones::wav(name, volume)?.into_boxed_slice());
    map.insert((name.to_string(), volume), leaked);
    Some(leaked)
}

/// Plays one of Archy's short sounds without blocking, at `volume` percent (0-200).
fn play(sound: &'static [u8], volume: u32) {
    if volume == 0 {
        return;
    }
    play_bytes(if volume == 100 { sound } else { scaled(sound, volume) }, volume);
}

/// Plays an already volume-scaled WAV without blocking (silent at 0%).
fn play_bytes(data: &'static [u8], volume: u32) {
    if volume == 0 {
        return;
    }
    let data = if SOUND_PAN.load(Ordering::Relaxed) { panned(data) } else { data };
    unsafe {
        let _ = PlaySoundW(
            PCWSTR(data.as_ptr() as *const u16),
            None,
            SND_MEMORY | SND_ASYNC | SND_NODEFAULT,
        );
    }
}

/// A stereo copy of a mono 16-bit PCM WAV, shifted ~20% to the left or right;
/// each call alternates sides. Anything that isn't plain mono PCM16 is returned as is.
fn panned(sound: &'static [u8]) -> &'static [u8] {
    use std::collections::HashMap;
    use std::sync::Mutex;
    static NEXT: AtomicBool = AtomicBool::new(false);
    static CACHE: Mutex<Option<HashMap<(usize, bool), &'static [u8]>>> = Mutex::new(None);
    let right = !NEXT.fetch_xor(true, Ordering::Relaxed);
    let key = (sound.as_ptr() as usize, right);
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let map = cache.get_or_insert_with(HashMap::new);
    if let Some(&d) = map.get(&key) {
        return d;
    }
    // Plain 44-byte-header mono PCM16 only (what tones::wav and our assets are).
    let Some(at) = sound.windows(4).position(|w| w == b"data") else { return sound };
    let mono = sound.len() > 44 && sound[22] == 1 && sound[34] == 16 && at == 36;
    if !mono {
        return sound;
    }
    let (near, far) = (1.0f32, 0.85f32); // the far ear is ~1.4 dB quieter: a gentle shift
    let (l, r) = if right { (far, near) } else { (near, far) };
    let pcm = &sound[44..];
    let mut out = Vec::with_capacity(44 + pcm.len() * 2);
    out.extend_from_slice(&sound[..44]);
    out[22] = 2; // channels
    let rate = u32::from_le_bytes([sound[24], sound[25], sound[26], sound[27]]);
    out[28..32].copy_from_slice(&(rate * 4).to_le_bytes()); // byte rate
    out[32] = 4; // block align
    out[34] = 16;
    out[40..44].copy_from_slice(&((pcm.len() * 2) as u32).to_le_bytes());
    let riff = (out.len() - 8 + pcm.len() * 2) as u32;
    out[4..8].copy_from_slice(&riff.to_le_bytes());
    for s in pcm.chunks_exact(2) {
        let x = i16::from_le_bytes([s[0], s[1]]) as f32;
        out.extend_from_slice(&((x * l) as i16).to_le_bytes());
        out.extend_from_slice(&((x * r) as i16).to_le_bytes());
    }
    let leaked: &'static [u8] = Box::leak(out.into_boxed_slice());
    map.insert(key, leaked);
    leaked
}

/// A copy of a 16-bit PCM WAV at `volume` percent. Kept for the life of the
/// process (PlaySound reads it while playing; only a few volumes are ever used).
/// Above 100% loud peaks are rounded off instead of clipping into crackle.
fn scaled(sound: &'static [u8], volume: u32) -> &'static [u8] {
    use std::collections::HashMap;
    use std::sync::Mutex;
    static CACHE: Mutex<Option<HashMap<(usize, u32), &'static [u8]>>> = Mutex::new(None);
    let key = (sound.as_ptr() as usize, volume);
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(&d) = cache.get_or_insert_with(HashMap::new).get(&key) {
        return d;
    }
    let mut out = sound.to_vec();
    // Samples start after the "data" chunk header (our WAVs are plain PCM16).
    if let Some(at) = out.windows(4).position(|w| w == b"data") {
        let gain = volume as f32 / 100.0;
        for s in out[at + 8..].chunks_exact_mut(2) {
            let x = i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0 * gain;
            let y = if x.abs() <= 0.8 {
                x
            } else {
                x.signum() * (0.8 + 0.2 * ((x.abs() - 0.8) / 0.2).tanh())
            };
            s.copy_from_slice(&((y * 32767.0) as i16).to_le_bytes());
        }
    }
    let leaked: &'static [u8] = Box::leak(out.into_boxed_slice());
    cache.get_or_insert_with(HashMap::new).insert(key, leaked);
    leaked
}

/// Archy's icon at the size Windows uses for tray icons (scales with DPI);
/// `recording` adds the red dot.
fn app_icon(recording: bool) -> HICON {
    static NORMAL: &[u8] = include_bytes!("../../../assets/archy.ico");
    static REC: &[u8] = include_bytes!("../../../assets/archy-rec.ico");
    let ico = if recording { REC } else { NORMAL };
    unsafe {
        let size = GetSystemMetrics(SM_CXSMICON);
        let offset = LookupIconIdFromDirectoryEx(ico.as_ptr(), true, size, size, LR_DEFAULTCOLOR);
        if offset > 0 {
            if let Ok(icon) = CreateIconFromResourceEx(
                &ico[offset as usize..],
                true,
                0x0003_0000,
                size,
                size,
                LR_DEFAULTCOLOR,
            ) {
                return icon;
            }
        }
        LoadIconW(None, IDI_APPLICATION).unwrap_or_default()
    }
}

/// Settings that need the recorder restarted (the rest apply live).
fn recording_changed(a: &Settings, b: &Settings) -> bool {
    a.quality != b.quality
        || a.clip_seconds != b.clip_seconds
        // Which tracks exist (volumes alone apply live)
        || a.audio_sources() != b.audio_sources()
        || a.mic_wanted() != b.mic_wanted()
        || a.audio_kbps != b.audio_kbps
        || a.mic_device != b.mic_device
        || a.output_device != b.output_device
        || a.fps != b.fps
        || a.codec != b.codec
        || a.capture != b.capture
        || a.capture_monitor != b.capture_monitor
        || a.capture_method != b.capture_method
        || a.capture_cursor != b.capture_cursor
        || a.capture_smooth != b.capture_smooth
        || a.encoder_gpu != b.encoder_gpu
        || a.buffer_seconds() != b.buffer_seconds()
        // So excluding the app being recorded stops it right away.
        || a.frame_timing != b.frame_timing
        || a.gpu_priority != b.gpu_priority
        || a.never_record != b.never_record
        || a.auto_record != b.auto_record
        || a.record_target != b.record_target
}

/// Opens the Archy window, or brings it to the front if it is already open.
fn open_ui() {
    unsafe {
        if let Ok(existing) = FindWindowW(None, w!("Archy")) {
            let _ = ShowWindow(existing, SW_RESTORE);
            let _ = SetForegroundWindow(existing);
            return;
        }
    }
    let Ok(mut exe) = std::env::current_exe() else {
        return;
    };
    exe.set_file_name("archy-ui.exe");
    if let Err(e) = std::process::Command::new(&exe).spawn() {
        log(&format!("could not open {}: {e}", exe.display()));
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

fn with_app(f: impl FnOnce(&mut App)) {
    APP.with(|a| {
        if let Ok(mut guard) = a.try_borrow_mut() {
            if let Some(app) = guard.as_mut() {
                f(app);
            }
        }
    });
}

/// A panic must not cross this `extern "system"` boundary: Rust aborts the whole
/// process there ("non-unwinding panic", exit 0xc0000409), killing the tray and any
/// recording. It's caught, logged by the panic hook, and the message is skipped.
extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| wndproc_inner(hwnd, msg, wp, lp)))
        .unwrap_or_else(|_| unsafe { DefWindowProcW(hwnd, msg, wp, lp) })
}

fn wndproc_inner(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_TIMER if wp.0 == TIMER_WATCH => {
            if !TRAY_SHOWN.load(Ordering::Relaxed) {
                add_tray(hwnd);
            }
            with_app(|a| a.watch())
        }
        WM_SHOW_TRAY => {
            add_tray(hwnd);
        }
        m if m != 0 && m == TASKBAR_CREATED.load(Ordering::Relaxed) => {
            add_tray(hwnd);
        }
        WM_VOICE => with_app(|a| a.heard(wp.0, lp.0)),
        WM_STARTED => with_app(|a| a.watch()),
        WM_HOTKEY => with_app(|a| match wp.0 as i32 {
            HK_SAVE => a.hotkey_save(a.settings.clip_seconds),
            HK_SAVE_LONG => a.hotkey_save(a.settings.long_clip_seconds),
            HK_PAUSE => a.toggle_pause(),
            HK_SCREENSHOT => a.screenshot(),
            HK_SESSION => a.toggle_session(),
            HK_SESSION_PAUSE => a.pause_session(),
            id if id >= HK_EXTRA => {
                if let Some(h) = a.settings.extra_hotkeys.get((id - HK_EXTRA) as usize) {
                    let seconds = h.seconds;
                    a.hotkey_save(seconds);
                }
            }
            _ => {}
        }),
        WM_TRAY => match (lp.0 as u32) & 0xffff {
            WM_RBUTTONUP | WM_CONTEXTMENU => with_app(|a| a.show_menu()),
            // NIN_BALLOONUSERCLICK: a notification was clicked (e.g. "update available").
            WM_LBUTTONUP | 0x405 => open_ui(),
            _ => {}
        },
        WM_DESTROY => {
            APP.with(|a| {
                if let Some(app) = a.borrow_mut().take() {
                    let t = std::time::Instant::now();
                    // The tray icon goes at once, so quitting looks instant.
                    unsafe {
                        let _ = Shell_NotifyIconW(NIM_DELETE, &tray_data(app.window));
                    }
                    // Tells the Archy window the recorder is gone.
                    let _ = std::fs::remove_file(archy_core::status::path());
                    // Every recorder is told to stop now, so their threads wind down
                    // together instead of one after another when dropped.
                    if let Some(s) = &app.session {
                        s.recorder.stop();
                    }
                    if let Some(p) = &app.previous {
                        p.recorder.stop();
                    }
                    // A clip being saved finishes first (an update or quit used to cut it off).
                    while app.saving.load(Ordering::Acquire) && t.elapsed().as_secs() < 15 {
                        std::thread::sleep(std::time::Duration::from_millis(50));
                    }
                    let waited = t.elapsed();
                    drop(app);
                    log(&format!(
                        "quit: waited {} ms for a clip save, {} ms in all",
                        waited.as_millis(),
                        t.elapsed().as_millis()
                    ));
                }
            });
            unsafe { PostQuitMessage(0) };
        }
        _ => return unsafe { DefWindowProcW(hwnd, msg, wp, lp) },
    }
    LRESULT(0)
}

/// `archy.exe --mic-test <device|-> <seconds> <out.wav>`: records the mic to a
/// WAV for the window to play back ("Test your mic"). Prints "ok" or the error.
/// `archy.exe --mic-monitor <mic|-> <output|->`: plays the filtered mic to the
/// output device so the user can set the gate by ear. Reads "<denoise 0|1>
/// <gate dB>" lines on stdin, prints "<level dB> <open 0|1>" about every 50 ms,
/// and stops when stdin closes (the window stopped it or went away).
fn mic_monitor_main(args: &[String]) {
    use std::io::{BufRead, Write};
    let pick = |i: usize| args.get(i).filter(|d| d.as_str() != "-").cloned();
    let (mic, output) = (pick(0), pick(1));
    let filter = archy_audio::MicFilter::default();
    let stop = Arc::new(AtomicBool::new(false));
    {
        let (filter, stop) = (filter.clone(), stop.clone());
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                let mut it = line.split_whitespace();
                let denoise = it.next() == Some("1");
                let gate = it.next().and_then(|g| g.parse().ok()).unwrap_or(archy_audio::GATE_OFF);
                filter.set(denoise, gate);
            }
            stop.store(true, Ordering::Release);
        });
    }
    let mut last = std::time::Instant::now();
    let (mut peak, mut open) = (-100f32, false);
    let flag = stop.clone();
    let result = archy_audio::monitor_microphone(mic.as_deref(), output.as_deref(), filter, &stop, &mut |db, o| {
        peak = peak.max(db);
        open |= o;
        if last.elapsed().as_millis() >= 50 {
            let mut out = std::io::stdout().lock();
            if writeln!(out, "{peak:.1} {}", open as u8).and_then(|_| out.flush()).is_err() {
                flag.store(true, Ordering::Release);
            }
            (peak, open, last) = (-100.0, false, std::time::Instant::now());
        }
    });
    if let Err(e) = result {
        println!("error {}", e.message());
    }
}

fn mic_test_main(args: &[String]) {
    let device = args.first().filter(|d| d.as_str() != "-").cloned();
    let seconds: f32 = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(5.0f32).clamp(1.0, 15.0);
    let Some(out) = args.get(2).map(std::path::PathBuf::from) else {
        println!("no output file");
        return;
    };
    const RATE: u32 = 48_000;
    let stop = Arc::new(AtomicBool::new(false));
    let mut samples: Vec<i16> = Vec::with_capacity((RATE as f32 * seconds) as usize);
    let want = (RATE as f32 * seconds) as usize;
    let flag = stop.clone();
    let result = archy_audio::listen_microphone(device.as_deref(), RATE, &stop, &mut |pcm| {
        samples.extend_from_slice(pcm);
        if samples.len() >= want {
            flag.store(true, Ordering::Release);
        }
    });
    if let Err(e) = result {
        println!("couldn't open the microphone: {}", e.message());
        return;
    }
    // 16-bit mono WAV.
    let data: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
    let mut wav = Vec::with_capacity(44 + data.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&RATE.to_le_bytes());
    wav.extend_from_slice(&(RATE * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&(data.len() as u32).to_le_bytes());
    wav.extend_from_slice(&data);
    match std::fs::write(&out, wav) {
        Ok(()) => println!("ok"),
        Err(e) => println!("couldn't save the recording: {e}"),
    }
}

/// `archy.exe --self-test <fps> <ffmpeg.exe>`: records a test window at `fps`
/// and checks every frame (archy_core::selftest); prints the report as JSON.
fn self_test_main(args: &[String]) {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    // The same low-priority, throttled process the tray records in.
    archy_core::eco::apply();
    let fps = args.first().and_then(|a| a.parse().ok()).unwrap_or(60u32).clamp(24, 144);
    let opts = archy_core::selftest::Options {
        fps,
        seconds: 8,
        mbps: 5,
        ffmpeg: args.get(1).map(std::path::PathBuf::from).unwrap_or_default(),
    };
    let line = match archy_core::selftest::run(&opts) {
        Ok(r) => serde_json::to_string(&r).unwrap_or_default(),
        Err(e) => serde_json::json!({ "fps": fps, "error": e }).to_string(),
    };
    log(&format!("self-test: {line}"));
    println!("{line}");
}

fn main() {
    // Every panic (any thread) is written to archy.log with where it happened.
    std::panic::set_hook(Box::new(|info| {
        let at = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let msg = info.payload().downcast_ref::<&str>().map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_default();
        log(&format!("PANIC at {at}: {msg}"));
    }));
    // The voice helper process (see voice.rs) shares this exe.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--voice-calibrate") {
        voice::calibrate_main(&args[1..]);
        return;
    }
    // `archy --toast "Title" "text" [warn]`: shows one notification card (for checking its look).
    if args.first().map(String::as_str) == Some("--toast") {
        unsafe { let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2); }
        toast::show(args.get(1).map_or("Clip saved", |s| s), args.get(2).map_or("", |s| s), args.get(3).is_some());
        std::thread::sleep(std::time::Duration::from_secs(7));
        return;
    }
    if args.first().map(String::as_str) == Some("--captions") {
        voice::captions_main(&args[1..]);
        return;
    }
    if args.first().map(String::as_str) == Some("--voice-test") {
        voice::test_main();
        return;
    }
    if args.first().map(String::as_str) == Some("--mic-monitor") {
        mic_monitor_main(&args[1..]);
        return;
    }
    if args.first().map(String::as_str) == Some("--mic-test") {
        mic_test_main(&args[1..]);
        return;
    }
    if args.first().map(String::as_str) == Some("--self-test") {
        self_test_main(&args[1..]);
        return;
    }
    if args.first().map(String::as_str) == Some("--voice-host") {
        voice::host_main(&args[1..], log);
        return;
    }
    unsafe {
        // One Archy at a time.
        let _mutex = CreateMutexW(None, true, w!("Local\\ArchyRecorder"));
        if GetLastError() == ERROR_ALREADY_EXISTS {
            // Already running: tell it to show its tray icon, in case it's missing.
            if let Ok(running) = FindWindowW(w!("ArchyTray"), w!("ArchyTray")) {
                let _ = PostMessageW(Some(running), WM_SHOW_TRAY, WPARAM(0), LPARAM(0));
            }
            return;
        }
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    // Right after sign-in Windows can still be starting up; try a few times.
    let mut tries = 0;
    while let Err(e) = archy_core::init_thread() {
        tries += 1;
        log(&format!("start-up failed (try {tries}): {}", e.message()));
        if tries >= 5 {
            return;
        }
        std::thread::sleep(std::time::Duration::from_secs(3));
    }
    let (settings, settings_error) = Settings::load();
    SOUND_PAN.store(settings.sound_pan, Ordering::Relaxed);
    if settings.efficiency_mode {
        archy_core::eco::apply();
    }
    log("Archy started");
    // The installer keeps the replaced program files until this version runs.
    if let Ok(exe) = std::env::current_exe() {
        for old in ["archy.exe.old", "archy-ui.exe.old"] {
            let _ = std::fs::remove_file(exe.with_file_name(old));
        }
    }

    let instance = unsafe { GetModuleHandleW(None) }.expect("module handle");
    let class = WNDCLASSW {
        lpfnWndProc: Some(wndproc),
        hInstance: instance.into(),
        lpszClassName: w!("ArchyTray"),
        ..Default::default()
    };
    unsafe { RegisterClassW(&class) };
    // A hidden top-level window: receives tray, hotkey and timer messages.
    let window = unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            w!("ArchyTray"),
            // Not "Archy": that title belongs to the Archy window (see open_ui).
            w!("ArchyTray"),
            WS_OVERLAPPED,
            0,
            0,
            0,
            0,
            None,
            None,
            Some(instance.into()),
            None,
        )
    }
    .expect("create window");

    TASKBAR_CREATED.store(unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) }, Ordering::Relaxed);
    add_tray(window);

    let app = App {
        window,
        settings,
        session: None,
        presence: presence::Presence::new(),
        fps_cap: None,
        keep_up: (0, 0, 0),
        paused: false,
        saving: Arc::new(AtomicBool::new(false)),
        settings_modified: Settings::modified(),
        voice: None,
        voice_config: None,
        dot_shown: false,
        failed_window: None,
        warned_exclusive: None,
        stall: (0, 0),
        warned_stall: None,
        volumes: TrackVolumes::default(),
        voice_started: None,
        queued: Arc::new(std::sync::atomic::AtomicU32::new(0)),
        voice_warned: std::cell::Cell::new(None),
        starting: None,
        stop_after_start: false,
        previous: None,
        avoid: Vec::new(),
        avoid_since: None,
        encoder_strikes: Vec::new(),
        failures: Vec::new(),
        blocked: None,
        apps_tried: Vec::new(),
        rehooked: None,
        ticks: 0,
        audio_prev: Vec::new(),
        hdr_warned: false,
        session_wanted: false,
        session_paused: false,
        ptt: None,
    };
    app.volumes.update(&app.settings);
    app.register_hotkeys();
    let hint = format!(
        "Recording starts when a game is open. {} saves the last {} s.",
        app.settings.hotkey_save, app.settings.clip_seconds
    );
    if app.settings.notify_on_start {
        notify(window.0 as isize, "Archy is running", &hint, false);
    }
    {
        // Checks shortly after start, then every 6 hours while Archy runs (it can
        // stay open for days). One light notification per new version; clicking
        // it opens Archy, which shows the update dialog. Settings are re-read each
        // time, so "Check for updates" off or "Skip this version" apply at once.
        let hwnd = window.0 as isize;
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(30)); // let start-up (and the game) settle
            let mut told = String::new();
            loop {
                let s = Settings::load().0;
                if s.check_updates {
                    if let Ok(Some(u)) = archy_core::update::check(env!("CARGO_PKG_VERSION")) {
                        // Automatic updates live here, not in the window: the window is usually closed.
                        if s.auto_update && u.version != s.skipped_version {
                            match archy_core::update::install_silently(&u, &recording_now) {
                                Ok(()) => {
                                    log(&format!("automatic update to {} started", u.version));
                                    std::thread::sleep(std::time::Duration::from_secs(6 * 60 * 60));
                                    continue;
                                }
                                Err(e) if e == archy_core::update::RECORDING => {
                                    // Not during a game: look again in 10 minutes instead of 6 hours.
                                    std::thread::sleep(std::time::Duration::from_secs(10 * 60));
                                    continue;
                                }
                                Err(e) if e == archy_core::update::GAVE_UP => {
                                    log(&format!("automatic update to {} gave up after {} tries; it is only offered now", u.version, archy_core::update::MAX_AUTO_TRIES));
                                }
                                Err(e) => {
                                    // A failed try (download or installer): look again in 30 minutes, up to the try limit.
                                    log(&format!("automatic update to {} didn't run: {e}", u.version));
                                    std::thread::sleep(std::time::Duration::from_secs(30 * 60));
                                    continue;
                                }
                            }
                        }
                        // Never pop a banner over a game: it waits for the next look.
                        if u.version != s.skipped_version && u.version != told && !recording_now() {
                            log(&format!("update available: {}", u.version));
                            notify(hwnd, &format!("Archy {} is available", u.version), "Click to see what's new and update (it asks first).", false);
                            told = u.version;
                        } else if u.version != s.skipped_version && u.version != told {
                            std::thread::sleep(std::time::Duration::from_secs(10 * 60)); // in a game: ask again after it
                            continue;
                        }
                    }
                }
                std::thread::sleep(std::time::Duration::from_secs(6 * 60 * 60));
            }
        });
    }
    // Keep the Windows start-up entry in line with the setting (and the exe's location).
    startup::set(app.settings.start_with_windows);
    if let Some(err) = settings_error {
        notify(window.0 as isize, "Archy settings", &err, true);
    }
    APP.with(|a| *a.borrow_mut() = Some(app));
    unsafe {
        SetTimer(Some(window), TIMER_WATCH, 2000, None);
    }
    with_app(|a| {
        a.watch();
        a.sync_ptt();
        a.sync_voice();
        a.publish();
    });

    let mut msg = MSG::default();
    while unsafe { GetMessageW(&mut msg, None, 0, 0) }.as_bool() {
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    log("Archy stopped");
}

#[cfg(test)]
mod sound_tests {
    use super::*;
    use windows::Win32::Media::Audio::SND_SYNC;

    /// Plays `data` to completion; true when Windows accepted and played it.
    fn ping(data: &'static [u8]) -> bool {
        unsafe { PlaySoundW(PCWSTR(data.as_ptr() as *const u16), None, SND_MEMORY | SND_SYNC | SND_NODEFAULT).as_bool() }
    }

    #[test]
    fn every_chosen_tone_is_built_cached_and_silent_at_zero() {
        for name in ["chime", "rise", "fall", "shutter", "blip", "double", "tick", "alert", "sparkle"] {
            let a = tone_bytes(name, 100).expect(name);
            assert!(std::ptr::eq(a, tone_bytes(name, 100).unwrap()), "{name}: cached");
        }
        assert!(tone_bytes("nope", 100).is_none());
    }

    #[test]
    fn built_in_and_chosen_sounds_really_play() {
        // Needs an audio output device; this is the real "did it ping" check.
        assert!(ping(CLIP_WAV), "built-in clip sound");
        assert!(ping(VOICE_WAV), "built-in voice sound");
        for name in ["chime", "double", "tick", "rise", "fall"] {
            assert!(ping(tone_bytes(name, 100).unwrap()), "chosen tone {name}");
        }
    }
}

#[cfg(test)]
mod audio_event_tests {
    use super::{audio_events, AudioEvent};

    fn track(name: &str, deaths: u32, down: bool) -> (String, u32, bool) {
        (name.to_string(), deaths, down)
    }

    #[test]
    fn a_healthy_track_says_nothing() {
        let mut prev = Vec::new();
        assert!(audio_events(&mut prev, &[track("Mic", 0, false)]).is_empty());
        assert!(audio_events(&mut prev, &[track("Mic", 0, false)]).is_empty());
    }

    #[test]
    fn a_death_is_reported_once_then_the_comeback() {
        let mut prev = Vec::new();
        audio_events(&mut prev, &[track("Mic", 0, false)]);
        assert_eq!(audio_events(&mut prev, &[track("Mic", 1, true)]), vec![AudioEvent::Died("Mic".into())]);
        assert!(audio_events(&mut prev, &[track("Mic", 1, true)]).is_empty(), "still down: no repeat alarm");
        assert_eq!(audio_events(&mut prev, &[track("Mic", 1, false)]), vec![AudioEvent::Back("Mic".into())]);
    }

    #[test]
    fn a_second_death_alarms_again_and_tracks_are_independent() {
        let mut prev = Vec::new();
        audio_events(&mut prev, &[track("Everything", 0, false), track("Mic", 1, false)]);
        let e = audio_events(&mut prev, &[track("Everything", 1, true), track("Mic", 1, false)]);
        assert_eq!(e, vec![AudioEvent::Died("Everything".into())]);
    }
}
