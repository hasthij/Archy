//! The Archy window: clip library and every setting, with plain explanations.
//!
//! It only runs while open; recording lives in the tray app (archy.exe), which
//! picks up saved settings within two seconds. The two talk through files in
//! %APPDATA%\Archy (settings.json, status.json), so there is no server or socket.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod animfx;
mod assets;
mod bgkey;
mod bgml;
mod captions;
mod editor;
mod fonts;
mod history;
mod projects;
mod timeline;
mod tracker;

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use archy_core::presets::PRESETS;
use archy_core::settings::Settings;
use archy_core::status::Status;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use windows::core::{w, PCWSTR};
use windows::core::BOOL;
use windows::Win32::Foundation::LPARAM;
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HWND, STILL_ACTIVE,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Threading::{
    CreateMutexW, GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Shell::{
    FileOpenDialog, FileSaveDialog, IFileOpenDialog, IFileSaveDialog, IShellItem, SHCreateItemFromParsingName,
    FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, SIGDN_FILESYSPATH, ShellExecuteW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowW, GetWindow, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, IsWindowVisible, SetForegroundWindow, ShowWindow, GW_OWNER,
    SW_RESTORE, SW_SHOWNORMAL,
};

#[derive(Serialize)]
struct Clip {
    path: String,
    name: String,
    bytes: u64,
    /// Milliseconds since 1970, for sorting and "Today 21:14" labels.
    modified: u64,
    /// "clip" (MP4) or "shot" (a PNG screenshot).
    kind: &'static str,
}

#[derive(Serialize)]
struct StatusView {
    /// Whether the tray recorder is running at all.
    running: bool,
    state: String,
    game: String,
    detail: String,
}

#[derive(Serialize)]
struct AppView {
    /// Window title, e.g. "Roblox".
    title: String,
    /// Program file name, e.g. "RobloxPlayerBeta.exe".
    exe: String,
}

#[derive(Serialize)]
struct DeviceView {
    id: String,
    name: String,
}

#[derive(Serialize)]
struct PresetView {
    name: &'static str,
    height: u32,
    mbps: f32,
}

fn process_alive(pid: u32) -> bool {
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut code = 0u32;
        let mut ok = GetExitCodeProcess(h, &mut code).is_ok() && code == STILL_ACTIVE.0 as u32;
        if ok {
            // A recycled pid belongs to some other program: it must still be archy.exe.
            let mut buf = [0u16; 520];
            let mut len = buf.len() as u32;
            if QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, windows::core::PWSTR(buf.as_mut_ptr()), &mut len).is_ok() {
                let name = String::from_utf16_lossy(&buf[..len as usize]).to_ascii_lowercase();
                ok = name.ends_with("\\archy.exe");
            }
        }
        let _ = CloseHandle(h);
        ok
    }
}

/// Lets the page play videos from the clips folder (and nothing else on disk).
fn allow_folder(app: &AppHandle, folder: &Path) {
    let _ = app.asset_protocol_scope().allow_directory(folder, true);
}

#[tauri::command]
fn get_settings() -> Settings {
    Settings::load().0
}

#[tauri::command]
fn save_settings(app: AppHandle, settings: Settings) -> Result<Settings, String> {
    settings.save().map_err(|e| e.to_string())?;
    let saved = Settings::load().0;
    allow_folder(&app, &saved.save_folder);
    Ok(saved)
}

#[tauri::command]
fn presets() -> Vec<PresetView> {
    PRESETS
        .iter()
        .map(|p| PresetView {
            name: p.name,
            height: p.height,
            mbps: p.mbps,
        })
        .collect()
}

#[tauri::command]
fn get_status() -> StatusView {
    match Status::read() {
        Some(s) if process_alive(s.pid) => StatusView {
            running: true,
            state: s.state,
            game: s.game,
            detail: s.detail,
        },
        _ => StatusView {
            running: false,
            state: "stopped".into(),
            game: String::new(),
            detail: String::new(),
        },
    }
}

#[tauri::command]
async fn list_clips() -> Vec<Clip> {
    // Off the UI thread: a big library must never freeze the window.
    tauri::async_runtime::spawn_blocking(list_clips_sync).await.unwrap_or_default()
}

fn list_clips_sync() -> Vec<Clip> {
    let folder = Settings::load().0.save_folder;
    let Ok(entries) = std::fs::read_dir(&folder) else {
        return Vec::new();
    };
    let mut clips: Vec<Clip> = entries
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            let name = path.file_name()?.to_string_lossy().into_owned();
            // Clips and screenshots; skip files still being written.
            let lower = name.to_ascii_lowercase();
            let kind = if lower.ends_with(".mp4") {
                "clip"
            } else if lower.ends_with(".png") {
                "shot"
            } else {
                return None;
            };
            if name.contains(".partial.") {
                return None;
            }
            let meta = e.metadata().ok()?;
            let modified = meta
                .modified()
                .ok()?
                .duration_since(UNIX_EPOCH)
                .ok()?
                .as_millis() as u64;
            Some(Clip {
                path: path.to_string_lossy().into_owned(),
                name: name.trim_end_matches(".mp4").trim_end_matches(".png").to_string(),
                bytes: meta.len(),
                modified,
                kind,
            })
        })
        .collect();
    clips.sort_by(|a, b| b.modified.cmp(&a.modified));
    clips
}

/// Records 5 s from the chosen mic (`archy.exe --mic-test`) and returns the WAV
/// for the page to play back.
#[tauri::command]
async fn mic_test(mic: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::os::windows::process::CommandExt;
        let dir = editor::media_dir();
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let out = dir.join("mic-test.wav");
        let _ = std::fs::remove_file(&out);
        let mut exe = std::env::current_exe().map_err(|e| e.to_string())?;
        exe.set_file_name("archy.exe");
        let r = std::process::Command::new(&exe)
            .arg("--mic-test")
            .arg(if mic.is_empty() { "-".to_string() } else { mic })
            .arg("5")
            .arg(&out)
            .creation_flags(0x0800_0000)
            .output()
            .map_err(|e| e.to_string())?;
        let said = String::from_utf8_lossy(&r.stdout).trim().to_string();
        if said == "ok" && out.exists() {
            Ok(out.to_string_lossy().into_owned())
        } else {
            Err(if said.is_empty() { "the mic test stopped unexpectedly".into() } else { said })
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The running "listen to yourself" monitor (`archy.exe --mic-monitor`) and its
/// input, where filter changes go as "<denoise 0|1> <gate dB>" lines.
static MIC_MONITOR: std::sync::Mutex<Option<(std::process::Child, std::process::ChildStdin)>> =
    std::sync::Mutex::new(None);

/// Plays the mic through `output` with the noise filter applied, emitting
/// "mic-level" events ({db, open} or {error}) to the page until stopped.
#[tauri::command]
fn start_mic_monitor(app: AppHandle, mic: String, output: String, denoise: bool, gate: i32) -> Result<(), String> {
    use std::io::{BufRead, Write};
    use std::os::windows::process::CommandExt;
    stop_mic_monitor();
    let mut exe = std::env::current_exe().map_err(|e| e.to_string())?;
    exe.set_file_name("archy.exe");
    let dash = |s: String| if s.is_empty() { "-".to_string() } else { s };
    let mut child = std::process::Command::new(&exe)
        .args(["--mic-monitor".to_string(), dash(mic), dash(output)])
        .stdout(std::process::Stdio::piped())
        .stdin(std::process::Stdio::piped())
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .spawn()
        .map_err(|e| format!("{}: {e}", exe.display()))?;
    let stdout = child.stdout.take().ok_or("no output from the mic monitor")?;
    let mut input = child.stdin.take().ok_or("no input to the mic monitor")?;
    if let Err(e) = writeln!(input, "{} {gate}", denoise as u8) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(e.to_string());
    }
    *MIC_MONITOR.lock().map_err(|e| e.to_string())? = Some((child, input));
    std::thread::spawn(move || {
        for line in std::io::BufReader::new(stdout).lines().map_while(Result::ok) {
            let event = match line.strip_prefix("error ") {
                Some(e) => serde_json::json!({ "error": e }),
                None => {
                    let mut it = line.split_whitespace();
                    let db: f32 = it.next().and_then(|v| v.parse().ok()).unwrap_or(-100.0);
                    serde_json::json!({ "db": db, "open": it.next() == Some("1") })
                }
            };
            let _ = app.emit("mic-level", event);
        }
    });
    Ok(())
}

/// Changes the running monitor's filter at once.
#[tauri::command]
fn set_mic_monitor(denoise: bool, gate: i32) {
    use std::io::Write;
    if let Ok(mut m) = MIC_MONITOR.lock() {
        if let Some((_, input)) = m.as_mut() {
            let _ = writeln!(input, "{} {gate}", denoise as u8);
        }
    }
}

#[tauri::command]
fn stop_mic_monitor() {
    if let Some((mut child, input)) = MIC_MONITOR.lock().ok().and_then(|mut m| m.take()) {
        drop(input);
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Bookmark times (seconds) saved with a session recording (empty for clips).
#[tauri::command]
fn clip_bookmarks(path: String) -> Vec<f64> {
    edit_path(&path).map(|p| archy_core::session::read_bookmarks(&p)).unwrap_or_default()
}

/// Only paths inside the clips folder are accepted from the page.
fn clip_path(path: &str) -> Result<PathBuf, String> {
    let folder = Settings::load().0.save_folder;
    let p = PathBuf::from(path);
    let inside = p
        .canonicalize()
        .ok()
        .zip(folder.canonicalize().ok())
        .is_some_and(|(p, f)| p.starts_with(f));
    if inside {
        Ok(p)
    } else {
        Err("not a clip in the clips folder".into())
    }
}

/// Files the user picked with "Browse files" to edit from outside the clips folder.
/// Only the editor commands accept these; delete/rename/compress still need a real clip.
static EXTERNAL: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

fn edit_path(path: &str) -> Result<PathBuf, String> {
    clip_path(path).or_else(|e| {
        let p = PathBuf::from(path);
        let ok = EXTERNAL.lock().map(|l| l.contains(&p)).unwrap_or(false);
        if ok { Ok(p) } else { Err(e) }
    })
}

/// Windows' file picker for an .mp4 to edit. `None` if cancelled.
#[tauri::command]
async fn pick_video(window: tauri::WebviewWindow) -> Option<String> {
    let owner = window.hwnd().ok().map(|h| h.0 as isize);
    let chosen = tauri::async_runtime::spawn_blocking(move || unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).ok()?;
        let options = dialog.GetOptions().ok()?;
        let _ = dialog.SetOptions(options | FOS_FORCEFILESYSTEM);
        let wide = |t: &str| t.encode_utf16().chain([0]).collect::<Vec<u16>>();
        let (label, pattern) = (wide("MP4 video"), wide("*.mp4"));
        let types = [windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC {
            pszName: PCWSTR(label.as_ptr()),
            pszSpec: PCWSTR(pattern.as_ptr()),
        }];
        let _ = dialog.SetFileTypes(&types);
        let _ = dialog.SetTitle(w!("Choose a video to edit"));
        dialog.Show(owner.map(|h| HWND(h as *mut _))).ok()?;
        let item = dialog.GetResult().ok()?;
        let name = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
        let path = name.to_string().ok();
        CoTaskMemFree(Some(name.0 as *const _));
        path
    })
    .await
    .ok()
    .flatten()?;
    if !chosen.to_lowercase().ends_with(".mp4") { return None; }
    if let Ok(mut l) = EXTERNAL.lock() { l.push(PathBuf::from(&chosen)); }
    Some(chosen)
}

#[tauri::command]
fn copy_clip(path: String) -> Result<(), String> {
    let p = clip_path(&path)?;
    if archy_core::clipboard::copy_file(&p) {
        Ok(())
    } else {
        Err("could not use the clipboard".into())
    }
}

/// Opens Explorer with `args` through the shell (ShellExecute), which works when a bare spawn doesn't.
fn explorer(args: &str) -> Result<(), String> {
    let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let (verb, file, params) = (wide("open"), wide("explorer.exe"), wide(args));
    let r = unsafe {
        ShellExecuteW(None, PCWSTR(verb.as_ptr()), PCWSTR(file.as_ptr()), PCWSTR(params.as_ptr()), PCWSTR::null(), SW_SHOWNORMAL)
    };
    if r.0 as usize > 32 { Ok(()) } else { Err(format!("Windows could not open Explorer (code {})", r.0 as usize)) }
}

#[tauri::command]
fn reveal_clip(path: String) -> Result<(), String> {
    let p = clip_path(&path)?;
    explorer(&format!("/select,\"{}\"", p.display()))
}

/// Moves a clip to the Recycle Bin (recoverable), never deletes it outright.
#[tauri::command]
async fn recycle_clip(path: String) -> Result<(), String> {
    let p = clip_path(&path)?;
    // Off the UI thread; retry briefly in case WebView2/ffmpeg still holds the file.
    tauri::async_runtime::spawn_blocking(move || {
        let mut r = archy_core::files::recycle(&p);
        for _ in 0..4 {
            if r.is_ok() || !p.exists() {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
            r = archy_core::files::recycle(&p);
        }
        r
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Renames a clip (and its bookmarks sidecar) inside the clips folder. Returns the new path.
#[tauri::command]
fn rename_clip(path: String, name: String) -> Result<String, String> {
    let p = clip_path(&path)?;
    let name = name.trim().trim_end_matches('.').trim();
    if name.is_empty() {
        return Err("The name can't be empty".into());
    }
    if name.chars().any(|c| matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control()) {
        return Err("A name can't contain < > : \" / \\ | ? *".into());
    }
    let upper = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    if matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4 && (upper.starts_with("COM") || upper.starts_with("LPT")) && upper.ends_with(|c: char| c.is_ascii_digit()))
    {
        return Err("Windows doesn't allow that name".into());
    }
    if name.len() > 150 {
        return Err("That name is too long".into());
    }
    let ext = p.extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_default();
    let target = p.with_file_name(format!("{name}.{ext}"));
    if target == p {
        return Ok(path);
    }
    // Same name in other letter case is the same file on Windows: allow it.
    if target.exists() && !target.to_string_lossy().eq_ignore_ascii_case(&p.to_string_lossy()) {
        return Err("A clip with that name already exists".into());
    }
    std::fs::rename(&p, &target).map_err(|e| format!("Could not rename: {e}"))?;
    let side = |f: &Path| {
        let mut s = f.as_os_str().to_owned();
        s.push(".bookmarks.json");
        PathBuf::from(s)
    };
    if side(&p).exists() {
        let _ = std::fs::rename(side(&p), side(&target));
    }
    Ok(target.to_string_lossy().into_owned())
}

#[tauri::command]
fn open_clips_folder() -> Result<(), String> {
    let folder = Settings::load().0.save_folder;
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    explorer(&format!("\"{}\"", folder.display()))
}

const HOME_LINES_FILE: &str = "home-lines.md";

/// Starter pack written when the lines file is missing or has no usable line.
const HOME_LINES_SAMPLE: &str = "# Archy home lines\n\
One line per bullet. Archy shows these at random at the top of the home page.\n\
Add or change lines here; delete this file to get the starter pack back.\n\n\
- Archy, clip that.\n\
- Holy clip!\n\
- That was INSANE. Clip it.\n\
- Clip that. Clip that NOW.\n\
- No way that just happened!\n\
- Your best plays, saved locally.\n\
- Press the hotkey, thank yourself later.\n\
- Zero lag, all clips.\n\
- Ctrl+Shift+C, and chill.\n\
- Was that a world record? Clipped.\n\
- The replay buffer never blinks.\n\
- GG. Clipped.\n\
- Everything stays on this PC.\n\
- One more clip…\n";

/// Bullet lines (`- text` or `* text`) of a home-lines markdown file; headings, prose and blanks are skipped.
fn parse_home_lines(md: &str) -> Vec<String> {
    md.lines()
        .filter_map(|l| {
            let l = l.trim();
            l.strip_prefix("- ").or_else(|| l.strip_prefix("* ")).map(str::trim)
        })
        .filter(|l| !l.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Home-page lines from %APPDATA%\Archy\home-lines.md only. A missing or empty file is regenerated from the starter pack.
#[tauri::command]
fn home_lines() -> Result<Vec<String>, String> {
    let path = archy_core::settings::app_dir().join(HOME_LINES_FILE);
    let existing = match std::fs::read_to_string(&path) {
        Ok(text) => parse_home_lines(&text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(format!("Couldn't read {}: {e}", path.display())),
    };
    if !existing.is_empty() {
        return Ok(existing);
    }
    std::fs::create_dir_all(path.parent().unwrap_or(&path)).map_err(|e| e.to_string())?;
    std::fs::write(&path, HOME_LINES_SAMPLE).map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
    Ok(parse_home_lines(HOME_LINES_SAMPLE))
}

/// The last `lines` lines of Archy's log (%APPDATA%\Archy\archy.log), newest last.
#[tauri::command]
fn read_log(lines: usize) -> String {
    let path = archy_core::settings::app_dir().join("archy.log");
    let text = std::fs::read_to_string(&path).unwrap_or_default();
    let all: Vec<&str> = text.lines().collect();
    all[all.len().saturating_sub(lines.clamp(1, 2000))..].join("\n")
}

#[derive(Serialize)]
struct GpuView {
    id: String,
    name: String,
    /// Codecs its hardware encoder can make, best first; empty = can't record.
    encoders: Vec<String>,
    integrated: bool,
}

/// GPUs and their video encoders, for the GPU picker.
#[tauri::command]
async fn gpus() -> Vec<GpuView> {
    archy_gpu::probe::probe()
        .unwrap_or_default()
        .into_iter()
        .map(|a| {
            let mut encoders: Vec<String> = Vec::new();
            for e in &a.encoders {
                let c = e.codec.to_string();
                if !encoders.contains(&c) {
                    encoders.push(c);
                }
            }
            GpuView { id: a.id, name: a.name, encoders, integrated: a.integrated }
        })
        .collect()
}

/// The update the banner offered, for "Update".
static OFFERED: std::sync::Mutex<Option<archy_core::update::Update>> = std::sync::Mutex::new(None);

/// A newer Archy on GitHub. Automatic checks (`manual` false) stay quiet when
/// checking is off or that version was skipped; "Check for updates" always asks
/// GitHub and reports failures.
#[tauri::command]
async fn check_update(manual: Option<bool>) -> Result<Option<archy_core::update::Update>, String> {
    let manual = manual.unwrap_or(false);
    let s = Settings::load().0;
    if !manual && !s.check_updates {
        return Ok(None);
    }
    let found = tauri::async_runtime::spawn_blocking(|| archy_core::update::check(env!("CARGO_PKG_VERSION")))
        .await
        .map_err(|e| e.to_string())?;
    let update = match found {
        Ok(Some(u)) => u,
        Ok(None) => return Ok(None),
        Err(e) if manual => return Err(e),
        Err(_) => return Ok(None),
    };
    if !manual && update.version == s.skipped_version {
        return Ok(None);
    }
    if let Ok(mut o) = OFFERED.lock() {
        *o = Some(update.clone());
    }
    Ok(Some(update))
}

/// True when the recorder is recording or its state can't be told: an unreadable status file must
/// not let a silent update close the recorder mid-game (fail closed).
fn recorder_may_be_recording() -> bool {
    match Status::read() {
        Some(s) => s.state == "recording" && process_alive(s.pid),
        None => archy_core::status::path().exists(),
    }
}

/// Downloads and verifies the offered installer, then runs it. The installer
/// asks before changing anything and closes Archy itself.
#[tauri::command]
async fn install_update(silent: Option<bool>) -> Result<(), String> {
    let silent = silent.unwrap_or(false);
    let update = OFFERED.lock().ok().and_then(|o| o.clone()).ok_or("no update offered")?;
    // The user chose this, so a recording in progress doesn't stop it (only the automatic update waits).
    tauri::async_runtime::spawn_blocking(move || {
        if silent {
            return archy_core::update::install_now(&update);
        }
        let path = archy_core::update::download(&update)?;
        std::process::Command::new(&path).arg("--update").spawn().map_err(|e| format!("couldn't start the installer: {e}"))?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Whether a game is being recorded (or can't be told): the update banner and dialog wait.
#[tauri::command]
fn is_recording() -> bool {
    recorder_may_be_recording()
}

/// How far the installer download is, for the progress bar.
#[tauri::command]
fn update_progress() -> archy_core::update::Progress {
    archy_core::update::progress()
}

/// Automatic update: installs the offered update quietly, but never while a game is
/// being recorded (the installer closes the recorder). Errors "recording" then, so the
/// next check tries again.
#[tauri::command]
async fn auto_update_now() -> Result<(), String> {
    static RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if RUNNING.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return Err("an update is already in progress".into());
    }
    let result = auto_update_inner().await;
    // After a successful spawn the installer closes this app; on failure allow the next check to retry.
    if result.is_err() {
        RUNNING.store(false, std::sync::atomic::Ordering::Release);
    }
    result
}

async fn auto_update_inner() -> Result<(), String> {
    if !Settings::load().0.auto_update {
        return Err("automatic updates are off".into());
    }
    let update = OFFERED.lock().ok().and_then(|o| o.clone()).ok_or("no update offered")?;
    tauri::async_runtime::spawn_blocking(move || archy_core::update::install_silently(&update, &recorder_may_be_recording))
        .await
        .map_err(|e| e.to_string())?
}

/// Pages the app may open in the browser: this project's GitHub pages and the credited projects (About section).
const OPENABLE: &[&str] = &[
    "https://github.com/hasthij/Archy",
    "https://github.com/k2-fsa/sherpa-onnx",
    "https://ffmpeg.org/",
    "https://onnxruntime.ai/",
    "https://tauri.app/",
    "https://fonts.google.com/",
    // Tester profiles shown on the About page (credits.js).
    "https://www.tiktok.com/@enviety6",
    "https://www.instagram.com/zxy.nehan",
    "https://www.instagram.com/kd7_baller",
    "https://www.instagram.com/tamseel.ducky",
    "https://www.instagram.com/dmx_shiv",
    "https://www.instagram.com/zxy.shem",
];

/// True for an allow-listed page (or a page under one): no `..`, backslash, space or control characters.
fn openable(url: &str) -> bool {
    if url.chars().any(|c| c.is_control() || c == ' ' || c == '\\') || url.contains("..") || url.to_ascii_lowercase().contains("%2e") {
        return false;
    }
    OPENABLE.iter().any(|p| {
        let p = p.trim_end_matches('/');
        url == p || url.strip_prefix(p).is_some_and(|r| r.starts_with('/'))
    })
}

/// Opens a release or credits page in the browser (only the allow-listed pages above).
#[tauri::command]
fn open_release_page(url: String) -> Result<(), String> {
    if !openable(&url) {
        return Err("not an Archy page".into());
    }
    let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| r"C:\Windows".into());
    let explorer = root.join("explorer.exe");
    let tool = if explorer.exists() { explorer } else { "explorer".into() };
    std::process::Command::new(tool).arg(&url).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Connected screens, for the screen picker.
#[tauri::command]
fn monitors() -> Vec<archy_core::monitors::Monitor> {
    archy_core::monitors::list()
}

/// Opens the folder with archy.log and settings.json, with the log selected.
#[tauri::command]
fn open_log_folder() -> Result<(), String> {
    let dir = archy_core::settings::app_dir();
    let log = dir.join("archy.log");
    if log.exists() {
        explorer(&format!("/select,\"{}\"", log.display()))
    } else {
        explorer(&format!("\"{}\"", dir.display()))
    }
}

/// Windows' own folder picker, owned by the Archy window. `None` if cancelled.
#[tauri::command]
async fn pick_folder(window: tauri::WebviewWindow, title: Option<String>) -> Option<String> {
    let owner = window.hwnd().ok().map(|h| h.0 as isize);
    let title: Vec<u16> = title.unwrap_or_else(|| "Choose where Archy saves clips".into()).encode_utf16().chain([0]).collect();
    // The dialog needs a single-threaded COM apartment of its own.
    std::thread::spawn(move || unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).ok()?;
        let options = dialog.GetOptions().ok()?;
        dialog
            .SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM)
            .ok()?;
        let _ = dialog.SetTitle(PCWSTR(title.as_ptr()));
        let current = Settings::load().0.save_folder;
        let start: Vec<u16> = current
            .as_os_str()
            .to_string_lossy()
            .encode_utf16()
            .chain([0])
            .collect();
        if let Ok(item) =
            SHCreateItemFromParsingName::<_, _, IShellItem>(PCWSTR(start.as_ptr()), None)
        {
            let _ = dialog.SetFolder(&item);
        }
        dialog.Show(owner.map(|h| HWND(h as *mut _))).ok()?;
        let item = dialog.GetResult().ok()?;
        let name = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
        let path = name.to_string().ok();
        CoTaskMemFree(Some(name.0 as *const _));
        path
    })
    .join()
    .ok()
    .flatten()
}

/// Re-encodes a clip to fit Discord's free 10 MB upload limit and copies the
/// result to the clipboard. Returns the new file's path.

/// Quick crop: saves `start..end` seconds of a clip as a new file (the original stays) and copies it to the clipboard.
/// Progress comes as `export-progress`; `cancel_export` stops it. Returns the new file's path.
#[tauri::command]
async fn quick_crop_clip(app: AppHandle, path: String, start: f64, end: f64) -> Result<String, String> {
    let src = clip_path(&path)?;
    let out = tauri::async_runtime::spawn_blocking(move || editor::quick_crop(&src, start, end, &|p| { let _ = app.emit("export-progress", p); }))
        .await
        .map_err(|_| "the cropper crashed".to_string())??;
    archy_core::clipboard::copy_file(&out);
    Ok(out.to_string_lossy().into_owned())
}

/// The one compressor: shrinks a clip to about `target_mb` MB keeping every
/// audio track. Progress comes as `export-progress`; `cancel_export` stops it.
/// Returns the new file's path (also copied to the clipboard when asked).
#[tauri::command]
async fn compress_clip(app: AppHandle, path: String, target_mb: f64, copy: bool) -> Result<String, String> {
    let src = clip_path(&path)?;
    let target = (target_mb * 1e6) as u64;
    let out = tauri::async_runtime::spawn_blocking(move || editor::compress(&src, target, &|p| { let _ = app.emit("export-progress", p); }))
        .await
        .map_err(|_| "the compressor crashed".to_string())??;
    if copy {
        archy_core::clipboard::copy_file(&out);
    }
    Ok(out.to_string_lossy().into_owned())
}

/// Length, size and audio track names of a clip, for the editor.
#[tauri::command]
async fn clip_info(path: String) -> Result<editor::ClipInfo, String> {
    let src = edit_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || editor::info(&src)).await.map_err(|_| "couldn't read the clip".to_string())?
}

/// Rebuilds a damaged clip into a new "(repaired)" copy beside it; the original is never changed.
#[tauri::command]
async fn repair_clip(path: String) -> Result<editor::Repaired, String> {
    let src = edit_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || editor::repair(&src)).await.map_err(|_| "the repair stopped unexpectedly".to_string())?
}

/// Each audio track as its own file, for the editor's live volume preview.
#[tauri::command]
async fn editor_tracks(app: AppHandle, path: String, count: usize, from: f64, len: f64) -> Result<Vec<(String, f64)>, String> {
    let src = edit_path(&path)?;
    let tracks = tauri::async_runtime::spawn_blocking(move || editor::preview_tracks(&src, count, from, len))
        .await
        .map_err(|_| "couldn't prepare the audio tracks".to_string())??;
    if let Some(dir) = tracks.first().and_then(|t| Path::new(&t.0).parent()) {
        allow_folder(&app, dir);
    }
    Ok(tracks)
}

/// Whether the editor's video tools (FFmpeg) are installed.
#[tauri::command]
fn editor_ready() -> bool {
    editor::tools_dir().is_some()
}

/// Where the user chose to save the next export ("Save as" dialog). Exports are
/// only ever written there or to temp, never to a path the page makes up.
static EXPORT_TARGET: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);

/// Asks where to save an export ("Save as", starting in the clips folder with a
/// suggested name). `None` if the user cancels.
#[tauri::command]
async fn choose_export_path(window: tauri::WebviewWindow, path: String, format: String) -> Option<String> {
    let src = edit_path(&path).ok()?;
    let owner = window.hwnd().ok().map(|h| h.0 as isize);
    let gif = format == "gif";
    let mp3 = format == "mp3";
    let stem = src.file_stem()?.to_string_lossy().into_owned();
    let folder = src.parent()?.to_path_buf();
    let chosen = tauri::async_runtime::spawn_blocking(move || unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let dialog: IFileSaveDialog = CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER).ok()?;
        let wide = |t: &str| t.encode_utf16().chain([0]).collect::<Vec<u16>>();
        let (label, pattern, ext) = if gif { ("GIF", "*.gif", "gif") } else if mp3 { ("MP3 audio", "*.mp3", "mp3") } else { ("MP4 video", "*.mp4", "mp4") };
        let (label, pattern, ext) = (wide(label), wide(pattern), wide(ext));
        let types = [windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC {
            pszName: PCWSTR(label.as_ptr()),
            pszSpec: PCWSTR(pattern.as_ptr()),
        }];
        let _ = dialog.SetFileTypes(&types);
        let _ = dialog.SetDefaultExtension(PCWSTR(ext.as_ptr()));
        let name = wide(&format!("{stem} ({}).{}", if gif { "GIF" } else { "edit" }, if gif { "gif" } else if mp3 { "mp3" } else { "mp4" }));
        let _ = dialog.SetFileName(PCWSTR(name.as_ptr()));
        let _ = dialog.SetTitle(w!("Save the export as"));
        let start = wide(&folder.to_string_lossy());
        if let Ok(item) = SHCreateItemFromParsingName::<_, _, IShellItem>(PCWSTR(start.as_ptr()), None) {
            let _ = dialog.SetFolder(&item);
        }
        dialog.Show(owner.map(|h| HWND(h as *mut _))).ok()?;
        let item = dialog.GetResult().ok()?;
        let name = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
        let path = name.to_string().ok();
        CoTaskMemFree(Some(name.0 as *const _));
        path
    })
    .await
    .ok()
    .flatten()?;
    if let Ok(mut t) = EXPORT_TARGET.lock() {
        *t = Some(PathBuf::from(&chosen));
    }
    Some(chosen)
}

/// Exports an edit as MP4 or GIF: to the path picked with `choose_export_path`,
/// or copied to the clipboard. Returns the new file's path.
#[tauri::command]
async fn export_clip(app: AppHandle, mut request: editor::ExportRequest) -> Result<String, String> {
    let src = edit_path(&request.path)?;
    if !request.to_clipboard {
        let picked = EXPORT_TARGET.lock().ok().and_then(|mut t| t.take());
        match (&request.save_to, picked) {
            (Some(want), Some(picked)) if Path::new(want) == picked => {}
            _ => return Err("pick where to save it first".into()),
        }
    } else {
        request.save_to = None;
    }
    let to_clipboard = request.to_clipboard;
    let out = tauri::async_runtime::spawn_blocking(move || editor::export_with_notice(&src, &request, &|p| { let _ = app.emit("export-progress", p); }, &|t| { let _ = app.emit("export-notice", t); }))
        .await
        .map_err(|_| "the export crashed".to_string())??;
    if to_clipboard && !archy_core::clipboard::copy_file(&out) {
        return Err("exported, but the clipboard couldn't be used".into());
    }
    Ok(out.to_string_lossy().into_owned())
}

/// Takes a video, GIF or sound dropped into the editor (raw bytes; its name in
/// the `x-name` header) and says what it is and how long. Long ones are then
/// trimmed in a popup before `finish_media`.
#[tauri::command]
async fn stage_media(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<editor::StagedMedia, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("no file was sent".into());
    };
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
        .unwrap_or_else(|| "file".into());
    let bytes = bytes.clone();
    let staged = tauri::async_runtime::spawn_blocking(move || editor::stage_media(&name, &bytes))
        .await
        .map_err(|_| "couldn't add it".to_string())??;
    allow_folder(&app, &editor::media_dir());
    Ok(staged)
}

// ---------- projects (shareable .archyproj bundles) ----------

fn save_folder() -> PathBuf {
    Settings::load().0.save_folder
}

/// Saves the edit and every file it uses into one bundle in the Projects folder.
#[tauri::command]
async fn save_project(
    name: String,
    state: String,
    files: Vec<String>,
    replace: Option<String>,
    note: Option<String>,
    auto: Option<bool>,
    meta: Option<serde_json::Value>,
) -> Result<SavedProject, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let entry = projects::save(&save_folder(), &name, &state, &files, replace.as_deref())?;
        // The project is saved either way; a history problem is reported beside it, not instead of it.
        let (mut version, mut history_error) = (None, None);
        if Settings::load().0.project_history {
            let snap = history::snapshot(Path::new(&entry.path), &state, &files, note.as_deref().unwrap_or(""), auto.unwrap_or(false), meta.unwrap_or_default());
            match snap {
                Ok(v) => version = v,
                Err(e) => history_error = Some(e),
            }
        }
        Ok(SavedProject { entry, version, history_error })
    })
    .await
    .map_err(|_| "couldn't save the project".to_string())?
}

/// A saved project plus the version it left in the history (None: nothing changed, or history is off).
#[derive(serde::Serialize)]
struct SavedProject {
    #[serde(flatten)]
    entry: projects::ProjectEntry,
    version: Option<history::Version>,
    history_error: Option<String>,
}

#[tauri::command]
fn history_list(path: String) -> Result<Vec<history::Version>, String> {
    Ok(history::list(&project_path(&path)?))
}

/// The files of a version, ready for `save_project` (a restore) or a copy.
#[tauri::command]
async fn history_checkout(path: String, id: String) -> Result<history::Checkout, String> {
    let p = project_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || history::checkout(&p, &id)).await.map_err(|_| "couldn't read that version".to_string())?
}

#[tauri::command]
fn history_note(path: String, id: String, note: String) -> Result<history::Version, String> {
    history::set_note(&project_path(&path)?, &id, &note)
}

#[tauri::command]
fn history_delete(path: String, id: String) -> Result<(), String> {
    history::delete(&project_path(&path)?, &id)
}

#[tauri::command]
async fn list_projects() -> Vec<projects::ProjectEntry> {
    tauri::async_runtime::spawn_blocking(|| projects::list(&save_folder())).await.unwrap_or_default()
}

/// Unpacks a project; the window then rebuilds the edit from `state` and the unpacked files.
#[tauri::command]
async fn open_project(app: AppHandle, path: String) -> Result<projects::OpenedProject, String> {
    let root = save_folder();
    let opened = tauri::async_runtime::spawn_blocking(move || {
        projects::open(Path::new(&path), &root, &editor::media_dir(), editor::stamp_now())
    })
    .await
    .map_err(|_| "couldn't open the project".to_string())??;
    allow_folder(&app, &projects::dir(&save_folder()));
    allow_folder(&app, &editor::media_dir());
    Ok(opened)
}

/// A project someone sent you: raw bytes, name in the `x-name` header.
#[tauri::command]
async fn import_project(request: tauri::ipc::Request<'_>) -> Result<projects::ProjectEntry, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("no file was sent".into());
    };
    let name = request.headers().get("x-name").and_then(|v| v.to_str().ok()).map(percent_decode).unwrap_or_else(|| "Project".into());
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || projects::import(&save_folder(), &name, &bytes))
        .await
        .map_err(|_| "couldn't add the project".to_string())?
}

// ---------- adding a video by drag and drop ----------

/// A file name that is safe on Windows, without the extension.
fn clip_stem(name: &str) -> String {
    let stem = Path::new(name).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let s: String = stem.chars().map(|c| if c.is_control() || r#"\/:*?"<>|"#.contains(c) { '_' } else { c }).collect();
    let s = s.trim().trim_matches('.').to_string();
    if s.is_empty() { "Imported clip".into() } else { s.chars().take(100).collect() }
}

/// Where a dropped video is written while it arrives. ".partial." keeps it out of the library until it is whole.
fn import_staging(folder: &Path, name: &str) -> PathBuf {
    folder.join(format!("{}.import.partial.mp4", clip_stem(name)))
}

/// One piece of a dropped video (raw bytes; `x-name` = file name, `x-offset` = where this piece starts).
/// Pieces keep a multi-gigabyte file out of memory. Piece 0 starts the file over.
#[tauri::command]
async fn import_clip_chunk(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("no file was sent".into());
    };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let name = header("x-name").map(|n| percent_decode(&n)).unwrap_or_else(|| "clip.mp4".into());
    let offset: u64 = header("x-offset").and_then(|o| o.parse().ok()).ok_or("the file piece had no position")?;
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        use std::io::Write;
        let folder = save_folder();
        std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
        let path = import_staging(&folder, &name);
        let mut f = if offset == 0 {
            std::fs::File::create(&path)
        } else {
            std::fs::OpenOptions::new().append(true).open(&path)
        }
        .map_err(|e| e.to_string())?;
        if f.metadata().map_err(|e| e.to_string())?.len() != offset {
            return Err("the file pieces arrived out of order, try dropping it again".into());
        }
        f.write_all(&bytes).map_err(|e| if e.raw_os_error() == Some(112) { "the disk is full, free some space and try again".to_string() } else { e.to_string() })
    })
    .await
    .map_err(|_| "couldn't add the video".to_string())?
}

/// Finishes a dropped video: checks it plays, then puts it in the library under a free name.
#[tauri::command]
async fn import_clip_done(name: String) -> Result<Clip, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Clip, String> {
        let folder = save_folder();
        let staged = import_staging(&folder, &name);
        let ok = editor::info(&staged).is_ok_and(|i| i.duration > 0.0);
        if !ok {
            let _ = std::fs::remove_file(&staged);
            return Err(format!("{name} isn't a video Archy can read"));
        }
        let stem = clip_stem(&name);
        let mut target = folder.join(format!("{stem}.mp4"));
        let mut n = 2;
        while target.exists() {
            target = folder.join(format!("{stem} ({n}).mp4"));
            n += 1;
        }
        std::fs::rename(&staged, &target).map_err(|e| e.to_string())?;
        let meta = std::fs::metadata(&target).map_err(|e| e.to_string())?;
        let modified = meta.modified().ok().and_then(|m| m.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
        Ok(Clip {
            path: target.to_string_lossy().into_owned(),
            name: target.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
            bytes: meta.len(),
            modified,
            kind: "clip",
        })
    })
    .await
    .map_err(|_| "couldn't add the video".to_string())?
}

/// Drops a half-arrived video (the drop was cancelled or failed).
#[tauri::command]
fn import_clip_cancel(name: String) {
    let _ = std::fs::remove_file(import_staging(&save_folder(), &name));
}

// ---------- Editing Assets (memes, GIFs, sounds, clips to reuse in edits) ----------

/// Runs file work off the UI thread.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|_| "that didn't finish, try again".to_string())?
}

fn assets_dir() -> Result<PathBuf, String> {
    assets::root(&save_folder())
}

#[derive(serde::Serialize)]
struct AssetsState {
    info: assets::AssetsInfo,
    categories: Vec<String>,
    assets: Vec<assets::Asset>,
}

/// Everything the Editing Assets window shows, in one go. Also lets the window play the files.
#[tauri::command]
async fn assets_state(app: AppHandle) -> Result<AssetsState, String> {
    let state = blocking(|| {
        let dir = assets_dir()?;
        Ok(AssetsState { info: assets::info(&save_folder())?, categories: assets::categories(&dir), assets: assets::list(&dir) })
    })
    .await?;
    allow_folder(&app, Path::new(&state.info.path));
    Ok(state)
}

/// One piece of a file added to the library (`x-name` = file name, `x-offset` = where it starts).
#[tauri::command]
async fn assets_chunk(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("no file was sent".into());
    };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let name = header("x-name").map(|n| percent_decode(&n)).unwrap_or_else(|| "file".into());
    let offset: u64 = header("x-offset").and_then(|o| o.parse().ok()).ok_or("the file piece had no position")?;
    let bytes = bytes.clone();
    blocking(move || {
        use std::io::Write;
        let path = assets::incoming(&name);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut f = if offset == 0 { std::fs::File::create(&path) } else { std::fs::OpenOptions::new().append(true).open(&path) }.map_err(|e| e.to_string())?;
        if f.metadata().map_err(|e| e.to_string())?.len() != offset {
            return Err("the file pieces arrived out of order, try adding it again".into());
        }
        f.write_all(&bytes).map_err(|e| if e.raw_os_error() == Some(112) { "the disk is full, free some space and try again".to_string() } else { e.to_string() })
    })
    .await
}

/// Finishes an added file: it joins the library (in `category`, if given) under a free name.
#[tauri::command]
async fn assets_done(name: String, category: Option<String>) -> Result<assets::Asset, String> {
    blocking(move || {
        let staged = assets::incoming(&name);
        let added = assets::adopt(&assets_dir()?, &staged, &name, category.as_deref().unwrap_or(""), false);
        if added.is_err() {
            let _ = std::fs::remove_file(&staged);
        }
        added
    })
    .await
}

/// The fonts the user added.
#[tauri::command]
async fn fonts_list() -> Result<Vec<fonts::UserFont>, String> {
    blocking(|| Ok(fonts::list(&fonts::dir()))).await
}

/// Keeps a copy of a font file (the body; `x-name` = its file name).
#[tauri::command]
async fn fonts_add(request: tauri::ipc::Request<'_>) -> Result<fonts::UserFont, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("no file was sent".into());
    };
    let name = request.headers().get("x-name").and_then(|v| v.to_str().ok()).map(percent_decode).unwrap_or_default();
    let bytes = bytes.clone();
    blocking(move || fonts::add(&fonts::dir(), &name, &bytes)).await
}

/// An added font's bytes, for the window to draw with.
#[tauri::command]
async fn fonts_read(file: String) -> Result<tauri::ipc::Response, String> {
    blocking(move || fonts::read(&fonts::dir(), &file).map(tauri::ipc::Response::new)).await
}

#[tauri::command]
async fn fonts_remove(file: String) -> Result<(), String> {
    blocking(move || fonts::remove(&fonts::dir(), &file)).await
}

#[tauri::command]
fn assets_cancel(name: String) {
    let _ = std::fs::remove_file(assets::incoming(&name));
}

#[tauri::command]
async fn assets_rename(path: String, name: String) -> Result<assets::Asset, String> {
    blocking(move || assets::rename(&assets_dir()?, &path, &name)).await
}

/// Moves files to the Recycle Bin (recoverable). Returns how many went.
#[tauri::command]
async fn assets_delete(paths: Vec<String>) -> Result<usize, String> {
    blocking(move || {
        let dir = assets_dir()?;
        let mut gone = 0;
        let mut last_error = None;
        for p in &paths {
            match assets::remove(&dir, p) {
                Ok(()) => gone += 1,
                Err(e) => last_error = Some(e),
            }
        }
        match (gone, last_error) {
            (0, Some(e)) => Err(e),
            _ => Ok(gone),
        }
    })
    .await
}

#[tauri::command]
async fn assets_move(paths: Vec<String>, category: String) -> Result<usize, String> {
    blocking(move || {
        let dir = assets_dir()?;
        paths.iter().map(|p| assets::move_asset(&dir, p, &category)).collect::<Result<Vec<_>, _>>().map(|v| v.len())
    })
    .await
}

#[tauri::command]
async fn assets_tags(path: String, tags: Vec<String>) -> Result<Vec<String>, String> {
    blocking(move || assets::set_tags(&assets_dir()?, &path, &tags)).await
}

#[tauri::command]
async fn assets_category_make(name: String) -> Result<String, String> {
    blocking(move || assets::make_category(&assets_dir()?, &name)).await
}

#[tauri::command]
async fn assets_category_rename(from: String, to: String) -> Result<String, String> {
    blocking(move || assets::rename_category(&assets_dir()?, &from, &to)).await
}

#[tauri::command]
async fn assets_category_delete(name: String) -> Result<(), String> {
    blocking(move || assets::delete_category(&assets_dir()?, &name)).await
}

/// Opens the library in Explorer, or shows one file in it.
#[tauri::command]
async fn assets_reveal(path: Option<String>) -> Result<(), String> {
    let dir = assets_dir()?;
    match path {
        Some(p) => {
            let file = assets::inside_root(&dir, &p)?;
            explorer(&format!("/select,\"{}\"", file.display()))
        }
        None => explorer(&format!("\"{}\"", dir.display())),
    }
}

/// Moves the library to a folder the user picked (it is called Editing Assets inside it).
#[tauri::command]
async fn assets_set_folder(app: AppHandle, parent: String) -> Result<assets::AssetsInfo, String> {
    let info = blocking(move || {
        assets::move_to(Path::new(&parent), &save_folder())?;
        assets::info(&save_folder())
    })
    .await?;
    allow_folder(&app, Path::new(&info.path));
    Ok(info)
}

/// Keeps a file from the editor's media folder in the library.
#[tauri::command]
async fn assets_save_from(path: String, name: String, category: Option<String>) -> Result<assets::Asset, String> {
    blocking(move || {
        let from = editor::in_media_dir(&path)?;
        assets::adopt(&assets_dir()?, &from, &name, category.as_deref().unwrap_or(""), true)
    })
    .await
}

/// Copies a library file into the editor's media folder and says what it is, ready for the trimmer.
#[tauri::command]
async fn assets_stage(app: AppHandle, path: String) -> Result<editor::StagedMedia, String> {
    let staged = blocking(move || {
        let file = assets::inside_root(&assets_dir()?, &path)?;
        editor::stage_media_from(&file)
    })
    .await?;
    allow_folder(&app, &editor::media_dir());
    Ok(staged)
}

fn project_path(path: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(path);
    if projects::is_bundle(&p, &projects::dir(&save_folder())) { Ok(p) } else { Err("that isn't one of your Archy projects".into()) }
}

#[tauri::command]
fn reveal_project(path: String) -> Result<(), String> {
    let p = project_path(&path)?;
    explorer(&format!("/select,\"{}\"", p.display()))
}

/// Opens the folder that holds the .archyproj files in Explorer.
#[tauri::command]
fn open_projects_folder() -> Result<(), String> {
    let folder = projects::dir(&save_folder());
    std::fs::create_dir_all(&folder).map_err(|e| format!("couldn't create the projects folder: {e}"))?;
    explorer(&format!("\"{}\"", folder.display()))
}

/// Renames a project (its name and its file).
#[tauri::command]
async fn rename_project(path: String, name: String) -> Result<projects::ProjectEntry, String> {
    let p = project_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let entry = projects::rename(&save_folder(), &p, &name)?;
        history::follow_rename(&p, Path::new(&entry.path));
        Ok(entry)
    })
    .await
    .map_err(|_| "couldn't rename the project".to_string())?
}

/// Duplicates a project ("<name> copy").
#[tauri::command]
async fn copy_project(path: String) -> Result<projects::ProjectEntry, String> {
    let p = project_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || projects::copy(&save_folder(), &p))
        .await
        .map_err(|_| "couldn't copy the project".to_string())?
}

/// Moves a project to the Recycle Bin (recoverable).
#[tauri::command]
async fn recycle_project(path: String) -> Result<(), String> {
    let p = project_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        archy_core::files::recycle(&p).map_err(|e| e.to_string())?;
        // Its history goes to the Recycle Bin too, so restoring the project can bring it back whole.
        let h = history::dir_of(&p);
        if h.is_dir() {
            archy_core::files::recycle(&h)?;
        }
        Ok(())
    })
    .await
    .map_err(|_| "couldn't delete it".to_string())?
}

/// A copy of a staged file the trim popup can play (for formats the window can't).
#[tauri::command]
async fn trim_preview(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || editor::trim_preview(&path))
        .await
        .map_err(|_| "couldn't open it".to_string())?
}

/// Cuts the chosen part out of a staged file and readies it for the editor.
#[tauri::command]
async fn finish_media(path: String, start: f64, end: f64) -> Result<editor::MediaInfo, String> {
    tauri::async_runtime::spawn_blocking(move || editor::finish_media(&path, start, end))
        .await
        .map_err(|_| "couldn't add it".to_string())?
}

/// "Detach audio": one sound track of a clip, for the chosen stretch, as a sound of its own for the timeline.
#[tauri::command]
async fn detach_audio(app: AppHandle, path: String, track: usize, from: f64, len: f64) -> Result<editor::MediaInfo, String> {
    let src = match edit_path(&path) {
        Ok(p) => p,
        Err(_) => editor::in_media_dir(&path)?,
    };
    let info = tauri::async_runtime::spawn_blocking(move || editor::detach_audio(&src, track, from, len))
        .await
        .map_err(|_| "couldn't detach the sound".to_string())??;
    allow_folder(&app, &editor::media_dir());
    Ok(info)
}

/// Makes the background of a video or GIF from the media bay see-through; the result is a new bay video.
#[tauri::command]
async fn remove_video_bg(app: AppHandle, path: String, color: Option<[u8; 3]>, tol: f64, soft: f64, shrink: u32, smooth: u32, holes: bool, smart: Option<bool>, fix: Option<String>, fix_w: Option<usize>, fix_h: Option<usize>) -> Result<editor::MediaInfo, String> {
    let fix = match (fix, fix_w, fix_h) {
        (Some(b64), Some(w), Some(h)) if w > 0 && h > 0 => {
            let data = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64).map_err(|_| "the touch-ups were damaged".to_string())?;
            if data.len() != w * h * 2 {
                return Err("the touch-ups were damaged".into());
            }
            Some(bgkey::Fix { w, h, data })
        }
        _ => None,
    };
    tauri::async_runtime::spawn_blocking(move || editor::remove_video_bg(&path, color, tol, soft, shrink, smooth, holes, smart.unwrap_or(false), fix.as_ref(), &|p| { let _ = app.emit("bg-progress", p); }))
        .await
        .map_err(|_| "couldn't clear the background".to_string())?
}

/// Undoes the page's encodeURIComponent (file names can have any characters).
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok();
            if let Some(v) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The version of this Archy (shown in the sidebar and General).
#[tauri::command]
fn app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// A clip's cached thumbnail (made the first time it's asked for).
#[tauri::command]
async fn clip_thumb(app: AppHandle, path: String) -> Result<String, String> {
    let src = edit_path(&path)?;
    let thumb = tauri::async_runtime::spawn_blocking(move || editor::thumbnail(&src))
        .await
        .map_err(|_| "no thumbnail".to_string())??;
    allow_folder(&app, &editor::thumbs_dir());
    Ok(thumb.to_string_lossy().into_owned())
}

/// The timeline's thumbnail strip for a clip: `frames` pictures across its whole length in one image.
#[tauri::command]
async fn clip_strip(app: AppHandle, path: String, duration: f64, frames: u32) -> Result<String, String> {
    let src = edit_path(&path)?;
    let strip = tauri::async_runtime::spawn_blocking(move || editor::filmstrip(&src, duration, frames))
        .await
        .map_err(|_| "no thumbnails".to_string())??;
    allow_folder(&app, &editor::thumbs_dir());
    Ok(strip.to_string_lossy().into_owned())
}

/// Stops the running export; nothing is left behind.
#[tauri::command]
fn cancel_export() {
    editor::CANCEL.store(true, std::sync::atomic::Ordering::Release);
}

/// Follows the box drawn at media time `anchor` through `[from, to]` of the
/// clip and returns the path (see tracker.rs). `cancel_track` stops it.
#[tauri::command]
async fn track_object(
    path: String,
    from: f64,
    to: f64,
    anchor: f64,
    rect: tracker::BoxFrac,
    progress: tauri::ipc::Channel<serde_json::Value>,
) -> Result<tracker::Tracked, String> {
    let src = edit_path(&path)?;
    let unit = |v: f64| v.is_finite() && (0.0..=1.0).contains(&v);
    if !(unit(rect.x) && unit(rect.y) && unit(rect.w) && unit(rect.h)) {
        return Err("the box is outside the picture".into());
    }
    tracker::CANCEL.store(false, std::sync::atomic::Ordering::Release);
    let _ = progress.send(serde_json::json!({ "stage": "reading" }));
    tauri::async_runtime::spawn_blocking(move || {
        let info = editor::info(&src)?;
        tracker::track(&src, info.width, info.height, from, to, anchor, rect, &tracker::cancelled)
    })
    .await
    .map_err(|_| "the tracker stopped".to_string())?
}

/// Stops the running tracker.
#[tauri::command]
fn cancel_track() {
    tracker::CANCEL.store(true, std::sync::atomic::Ordering::Release);
}

/// Programs with a visible window right now, for "add from running apps".
#[tauri::command]
fn running_apps() -> Vec<AppView> {
    unsafe extern "system" fn visit(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let apps = &mut *(lparam.0 as *mut Vec<AppView>);
        if !IsWindowVisible(hwnd).as_bool()
            || !GetWindow(hwnd, GW_OWNER).unwrap_or_default().0.is_null()
        {
            return true.into();
        }
        let len = GetWindowTextLengthW(hwnd);
        if len == 0 {
            return true.into();
        }
        let mut buf = vec![0u16; len as usize + 1];
        let n = GetWindowTextW(hwnd, &mut buf);
        let title = String::from_utf16_lossy(&buf[..n as usize]);
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        // Also works for games whose anti-cheat blocks opening their process.
        if let Some(exe) = archy_core::process::exe_name(pid) {
            const SKIP: &[&str] = &[
                "explorer.exe",
                "archy.exe",
                "archy-ui.exe",
                "ApplicationFrameHost.exe",
                "TextInputHost.exe",
                "SystemSettings.exe",
            ];
            if !SKIP.iter().any(|s| s.eq_ignore_ascii_case(&exe))
                && !apps.iter().any(|a| a.exe.eq_ignore_ascii_case(&exe))
            {
                apps.push(AppView { title, exe });
            }
        }
        true.into()
    }
    let mut apps: Vec<AppView> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(visit), LPARAM(&mut apps as *mut _ as isize));
    }
    apps.sort_by_key(|a| a.title.to_lowercase());
    // Tray and overlay apps (screenshot tools, launchers) often have no normal window,
    // so they're added after the windowed ones, marked as background.
    const NOISE: &[&str] = &[
        "svchost.exe", "system", "registry", "smss.exe", "csrss.exe", "wininit.exe", "winlogon.exe", "services.exe",
        "lsass.exe", "fontdrvhost.exe", "dwm.exe", "conhost.exe", "dllhost.exe", "taskhostw.exe", "sihost.exe",
        "ctfmon.exe", "runtimebroker.exe", "searchhost.exe", "audiodg.exe", "spoolsv.exe", "wudfhost.exe",
        "backgroundtaskhost.exe", "securityhealthservice.exe", "msmpeng.exe", "searchindexer.exe", "cmd.exe",
    ];
    let mut bg: Vec<AppView> = archy_core::process::all_names()
        .into_iter()
        .filter(|n| !NOISE.iter().any(|x| x.eq_ignore_ascii_case(n)) && !apps.iter().any(|a| a.exe.eq_ignore_ascii_case(n)))
        .filter(|n| !["explorer.exe", "archy.exe", "archy-ui.exe"].iter().any(|x| x.eq_ignore_ascii_case(n)))
        .map(|exe| AppView { title: format!("{} (background)", exe.trim_end_matches(".exe")), exe })
        .collect();
    bg.sort_by_key(|a| a.exe.to_lowercase());
    bg.dedup_by(|a, b| a.exe.eq_ignore_ascii_case(&b.exe));
    apps.extend(bg);
    apps
}

/// Microphones (`input`) or output devices for the device pickers.
#[tauri::command]
async fn audio_devices(input: bool) -> Vec<DeviceView> {
    tauri::async_runtime::spawn_blocking(move || archy_audio::list_devices(input))
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|d| DeviceView {
            id: d.id,
            name: d.name,
        })
        .collect()
}

fn icon_url(png: Option<Vec<u8>>) -> Option<String> {
    use base64::Engine;
    png.map(|b| format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(b)))
}

/// Apps playing sound right now (one cheap query): name and icon (None = use the fallback).
#[tauri::command]
async fn playing_apps() -> Vec<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(|| {
        let dir = archy_core::settings::app_dir().join("icons");
        archy_audio::playing_apps(true)
            .into_iter()
            .filter(|(_, exe)| !archy_audio::is_chat_app(exe)) // chat apps have their own Discord slider
            .map(|(pid, exe)| {
                let name = exe.trim_end_matches(".exe").to_string();
                let icon = icon_url(archy_audio::cache_icon(&dir, &name, pid));
                serde_json::json!({ "name": name, "icon": icon })
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

/// The saved icon of an app (by name), for the settings list and the editor mixer.
#[tauri::command]
fn app_icon(name: String) -> Option<String> {
    icon_url(archy_audio::cached_icon(&archy_core::settings::app_dir().join("icons"), &name))
}

/// A game's icon by its clip name: the one saved when it was recorded, else from the game if it is open now.
#[tauri::command]
async fn game_icon(name: String) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = archy_core::settings::app_dir().join("icons");
        if let Some(b) = archy_audio::cached_icon(&dir, &name) {
            return icon_url(Some(b));
        }
        let key: String = name.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect();
        if key.len() < 3 {
            return None;
        }
        let pid = archy_audio::find_process_matching(&key)?;
        icon_url(archy_audio::cache_icon(&dir, &name, pid))
    })
    .await
    .ok()
    .flatten()
}

/// Starts the tray recorder if it isn't running.
#[tauri::command]
fn start_recorder() -> Result<(), String> {
    let mut exe = std::env::current_exe().map_err(|e| e.to_string())?;
    exe.set_file_name("archy.exe");
    std::process::Command::new(&exe)
        .spawn()
        .map_err(|e| format!("{}: {e}", exe.display()))?;
    Ok(())
}

/// The calibration process while it runs, so Stop can end it.
static CALIBRATION: std::sync::Mutex<Option<std::process::Child>> = std::sync::Mutex::new(None);

/// The page tells us whether the editor holds unsaved changes.
#[tauri::command]
fn set_editor_dirty(dirty: bool) {
    editor::DIRTY.store(dirty, std::sync::atomic::Ordering::Release);
}

/// The page finished saving (or gave up): close the window for real.
#[tauri::command]
fn close_after_save(window: tauri::Window, saved: bool) {
    use std::sync::atomic::Ordering;
    CLOSE_TRY.fetch_add(1, Ordering::AcqRel); // cancels the pending force-close timer
    if !saved {
        return; // the save failed: the window stays open and the edit stays tracked as unsaved
    }
    editor::DIRTY.store(false, Ordering::Release);
    let _ = window.close();
}

/// Bumped on every close attempt and every answer from the page, so only the newest force-close timer acts.
static CLOSE_TRY: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Stops a running voice calibration (nothing is saved).
#[tauri::command]
fn stop_calibration() {
    if let Ok(mut c) = CALIBRATION.lock() {
        if let Some(child) = c.as_mut() {
            let _ = child.kill();
        }
    }
    // The tray ignores phrases while this marker exists; a killed run can't remove it.
    let _ = std::fs::remove_file(archy_core::settings::calibration_marker());
}

/// Runs the voice calibration (`archy.exe --voice-calibrate`, see the tray's
/// voice.rs), passing each progress line to the page as it happens. The voice
/// engine runs in that process, never in this window.
#[tauri::command]
async fn calibrate_voice(
    phrase: String,
    mic: String,
    progress: tauri::ipc::Channel<serde_json::Value>,
) -> Result<(), String> {
    let mic = if mic.is_empty() { "-".to_string() } else { mic };
    voice_child(vec!["--voice-calibrate".into(), mic, phrase], progress, "the calibration").await
}

/// Where commands for the running calibration go ("take", "stop", "analyze"...).
static VOICE_INPUT: std::sync::Mutex<Option<std::process::ChildStdin>> = std::sync::Mutex::new(None);

/// Sends one command to the running calibration (see the tray's voice.rs).
#[tauri::command]
fn calibration_input(command: String) -> Result<(), String> {
    use std::io::Write;
    let mut input = VOICE_INPUT.lock().map_err(|e| e.to_string())?;
    let pipe = input.as_mut().ok_or("the calibration isn't running")?;
    writeln!(pipe, "{}", command.trim()).and_then(|_| pipe.flush()).map_err(|_| "the calibration stopped".to_string())
}

/// Runs the voice test (`archy.exe --voice-test`): every phrase the tray's
/// settings would hear is passed to the page until `stop_calibration` ends it.
#[tauri::command]
async fn test_voice(progress: tauri::ipc::Channel<serde_json::Value>) -> Result<(), String> {
    voice_child(vec!["--voice-test".into()], progress, "the voice test").await
}

/// Checks whether this PC records cleanly at `fps` (`archy.exe --self-test`,
/// about 15 s: a test window is recorded and every frame of the clip checked).
#[tauri::command]
async fn self_test(fps: u32) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::os::windows::process::CommandExt;
        let ffmpeg = editor::tools_dir()
            .ok_or("The video tools aren't installed. Update or reinstall Archy.")?
            .join("ffmpeg.exe");
        let mut exe = std::env::current_exe().map_err(|e| e.to_string())?;
        exe.set_file_name("archy.exe");
        let out = std::process::Command::new(&exe)
            .arg("--self-test")
            .arg(fps.to_string())
            .arg(ffmpeg)
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .output()
            .map_err(|e| format!("{}: {e}", exe.display()))?;
        let line = String::from_utf8_lossy(&out.stdout);
        serde_json::from_str(line.trim()).map_err(|_| "the test stopped unexpectedly (see archy.log)".to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Runs archy.exe with `args` in the CALIBRATION slot (so Stop can end it) and
/// forwards its JSON lines to the page.
async fn voice_child(
    args: Vec<String>,
    progress: tauri::ipc::Channel<serde_json::Value>,
    what: &'static str,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::BufRead;
        use std::os::windows::process::CommandExt;
        let mut exe = std::env::current_exe().map_err(|e| e.to_string())?;
        exe.set_file_name("archy.exe");
        let mut child = std::process::Command::new(&exe)
            .args(&args)
            .stdout(std::process::Stdio::piped())
            .stdin(std::process::Stdio::piped())
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .spawn()
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::NotFound => format!("{what} can't start: archy.exe isn't next to the editor ({}). Reinstall or update Archy.", exe.display()),
                _ => format!("{what} can't start: {e} ({})", exe.display()),
            })?;
        let stdout = child.stdout.take().ok_or(format!("no output from {what}"))?;
        if let Ok(mut input) = VOICE_INPUT.lock() {
            *input = child.stdin.take();
        }
        let id = child.id();
        if let Ok(mut c) = CALIBRATION.lock() {
            if let Some(mut old) = c.replace(child) {
                let _ = old.kill();
            }
        }
        let mut finished = false;
        for line in std::io::BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                finished |= matches!(v["step"].as_str(), Some("done" | "error"));
                let _ = progress.send(v);
            }
        }
        // Only reap our own child: a newer run may have replaced (and killed) it.
        let mine = CALIBRATION.lock().ok().and_then(|mut c| {
            if c.as_ref().is_some_and(|ch| ch.id() == id) { c.take() } else { None }
        });
        let stopped = match mine {
            Some(mut child) => !matches!(child.wait(), Ok(s) if s.success()),
            None => true,
        };
        if !finished {
            return Err(if stopped { "stopped".into() } else { format!("{what} stopped unexpectedly (see archy.log)") });
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}


// ---------- auto captions ----------

/// Which caption models are installed, and whether the speech engine is here.
#[tauri::command]
fn captions_status() -> serde_json::Value {
    serde_json::json!({
        "engine": captions::engine_present(),
        "tiny": captions::installed("tiny"), "base": captions::installed("base"), "small": captions::installed("small"), "parakeet": captions::installed("parakeet"), "parakeet110": captions::installed("parakeet110"),
        "speakers": captions::installed("speaker_seg") && captions::installed("speaker_emb"),
        "bgcut": captions::installed("bgcut"),
        "mb": { "tiny": 100, "base": 200, "small": 600, "speakers": 45 },
    })
}

/// Downloads one model set (`tiny`, `base`, `small` or `speakers`) after the user asked for it.
#[tauri::command]
async fn captions_download(id: String, progress: tauri::ipc::Channel<serde_json::Value>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ids: Vec<&str> = if id == "speakers" { vec!["speaker_seg", "speaker_emb"] } else { vec![id.as_str()] };
        let n = ids.len() as f64;
        for (k, one) in ids.iter().enumerate() {
            if captions::installed(one) {
                continue;
            }
            captions::download(one, &|p| {
                let _ = progress.send(serde_json::json!({ "step": "progress", "frac": (k as f64 + p) / n }));
            })?;
        }
        let _ = progress.send(serde_json::json!({ "step": "done" }));
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The subject of a picture by the cut-out net. Body: width (u32 LE), height (u32 LE), then w*h*4 RGBA bytes.
/// Answers w*h bytes, 0 = background, 255 = subject.
#[tauri::command]
async fn bg_matte(request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("no picture was sent".into()) };
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (head, rgba) = bytes.split_at_checked(8).ok_or("the picture is too short")?;
        let w = u32::from_le_bytes([head[0], head[1], head[2], head[3]]) as usize;
        let h = u32::from_le_bytes([head[4], head[5], head[6], head[7]]) as usize;
        if w == 0 || h == 0 || rgba.len() != w * h * 4 {
            return Err("the picture doesn't match its size".to_string());
        }
        if !bgml::installed() {
            return Err("the cut-out model isn't downloaded yet".to_string());
        }
        let matte = bgml::Matter::load(&bgml::model_path())?.matte(rgba, w, h)?;
        Ok(tauri::ipc::Response::new(matte))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Models Archy needs for what the user has switched on, fetched in the background after an update or first start:
/// the picture cut-out net (a few MB) and, when the voice detector is set to use it, the Parakeet model. Each step is
/// announced with a "model-download" event so the app can say what is happening. Only with automatic updates on.
fn ensure_models(app: AppHandle) {
    let settings = Settings::load().0;
    if !settings.auto_update {
        return;
    }
    let mut wanted: Vec<(&str, &str)> = vec![("bgcut", "the background cut-out model")];
    if settings.voice_engine != "spotter" {
        wanted.push(("parakeet110", "the Parakeet voice model"));
    }
    for (id, label) in wanted {
        if captions::installed(id) {
            continue;
        }
        let say = |step: &str, frac: f64, error: Option<String>| {
            let _ = app.emit("model-download", serde_json::json!({ "id": id, "label": label, "step": step, "frac": frac, "error": error }));
        };
        say("start", 0.0, None);
        let last = std::cell::Cell::new(-1.0);
        let result = captions::download(id, &|p| {
            if p - last.get() >= 0.05 {
                last.set(p);
                say("progress", p, None);
            }
        });
        match result {
            Ok(()) => say("done", 1.0, None),
            Err(e) => say("error", 0.0, Some(e)),
        }
    }
}

/// Stops a model download or a running caption job.
#[tauri::command]
fn captions_cancel() {
    captions::cancel_download();
    stop_calibration();
}

/// Writes captions for part of a clip (`archy.exe --captions`, low priority, its own process).
/// While a game is being recorded it answers "recording" unless `force` is set, so a recording is only slowed when the user agrees.
#[tauri::command]
async fn captions_generate(
    clip: String,
    track: String,
    start: f64,
    len: f64,
    model: String,
    speakers: bool,
    people: Option<u32>,
    progress: tauri::ipc::Channel<serde_json::Value>,
    force: Option<bool>,
) -> Result<(), String> {
    // "recording" is a code the editor answers with a confirm box; with `force` the job runs anyway (still low priority).
    if recorder_may_be_recording() && !force.unwrap_or(false) {
        return Err("recording".into());
    }
    let whisper = captions::whisper_dir(&model).ok_or("that caption model isn't downloaded yet")?;
    let (seg, emb) = if speakers { captions::speaker_models().map(|(a, b)| (a.to_string_lossy().into_owned(), b.to_string_lossy().into_owned())).unwrap_or(("-".into(), "-".into())) } else { ("-".into(), "-".into()) };
    let ffmpeg = editor::tools_dir().ok_or("The video tools aren't installed. Update or reinstall Archy.")?.join("ffmpeg.exe");
    let args = vec![
        "--captions".to_string(), ffmpeg.to_string_lossy().into_owned(), clip, track,
        format!("{start:.3}"), format!("{len:.3}"), whisper.to_string_lossy().into_owned(), seg, emb, people.unwrap_or(0).to_string(),
    ];
    voice_child(args, progress, "the caption job").await
}

/// Saves captions as a subtitle file next to an export (only .srt paths).
#[tauri::command]
fn save_srt(path: String, text: String) -> Result<(), String> {
    if !path.to_ascii_lowercase().ends_with(".srt") {
        return Err("not a subtitle file path".into());
    }
    std::fs::write(&path, text).map_err(|e| e.to_string())
}

/// One line for archy.log: no line breaks, at most 600 characters, with the time as seconds since 1970.
fn log_line(kind: &str, msg: &str) -> String {
    let secs = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let flat: String = msg.chars().map(|c| if c.is_control() { ' ' } else { c }).take(600).collect();
    format!("{secs} {kind}: {flat}")
}

fn append_log(kind: &str, msg: &str) {
    use std::io::Write;
    let dir = archy_core::settings::app_dir();
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("archy.log");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > 1_000_000) {
        let _ = std::fs::rename(&path, dir.join("archy.old.log"));
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{}", log_line(kind, msg));
    }
}

/// The editor page reports a script error here so it lands in archy.log next to the Rust ones.
#[tauri::command]
fn log_ui_error(message: String) {
    append_log("UI ERROR", &message);
}

fn main() {
    // Every panic (any thread) is written to archy.log with where it happened, instead of vanishing.
    std::panic::set_hook(Box::new(|info| {
        let at = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let msg = info.payload().downcast_ref::<&str>().map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_default();
        append_log("UI PANIC", &format!("at {at}: {msg}"));
    }));
    unsafe {
        // One window at a time: a second launch just brings the first one forward.
        let _mutex = CreateMutexW(None, true, w!("Local\\ArchyWindow"));
        if GetLastError() == ERROR_ALREADY_EXISTS {
            if let Ok(existing) = FindWindowW(None, w!("Archy")) {
                let _ = ShowWindow(existing, SW_RESTORE);
                let _ = SetForegroundWindow(existing);
            }
            return;
        }
    }
    tauri::Builder::default()
        // Closing Archy mid-export would throw the export away: ask the page to
        // explain instead (it offers Cancel export).
        .on_window_event(|window, event| {
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if editor::BUSY.load(std::sync::atomic::Ordering::Acquire) {
                        api.prevent_close();
                        let _ = window.emit("export-busy", ());
                    } else if editor::DIRTY.load(std::sync::atomic::Ordering::Acquire) {
                        // Unsaved edit: the page saves it, then calls `close_after_save`.
                        // If the page never answers, close anyway after 60 s (a big project can take a while to write).
                        api.prevent_close();
                        let _ = window.emit("save-before-close", ());
                        let w = window.clone();
                        let me = CLOSE_TRY.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_secs(60));
                            if CLOSE_TRY.load(std::sync::atomic::Ordering::Acquire) == me {
                                editor::DIRTY.store(false, std::sync::atomic::Ordering::Release);
                                let _ = w.close();
                            }
                        });
                    }
                }
                // Don't leave the mic monitor or a calibration running unseen.
                tauri::WindowEvent::Destroyed => {
                    stop_mic_monitor();
                    stop_calibration();
                }
                _ => {}
            }
        })
        .setup(|app| {
            allow_folder(app.handle(), &Settings::load().0.save_folder);
            // Editor scratch files and thumbnails of deleted clips (they used to pile up).
            std::thread::spawn(|| {
                editor::clean_temp();
                editor::prune_thumbs(&Settings::load().0.save_folder);
            });
            // A crash mid-save leaves an invisible .partial.mp4: rebuild it into a normal clip.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let folder = Settings::load().0.save_folder;
                let back = editor::recover_orphans(std::path::Path::new(&folder), std::time::Duration::from_secs(120));
                if !back.is_empty() {
                    let _ = handle.emit("clips-recovered", back.len());
                }
            });
            // New or missing models come down quietly (and announce themselves), never while a game is being recorded.
            let models = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(20));
                if !recorder_may_be_recording() {
                    ensure_models(models);
                }
            });
            // Opening Archy from the Start menu also makes sure the recorder is running.
            if !get_status().running {
                let _ = start_recorder();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            log_ui_error,
            set_editor_dirty,
            close_after_save,
            get_settings,
            home_lines,
            save_settings,
            presets,
            get_status,
            list_clips,
            import_clip_chunk,
            import_clip_done,
            import_clip_cancel,
            assets_state,
            assets_chunk,
            assets_done,
            fonts_list,
            fonts_add,
            fonts_read,
            fonts_remove,
            assets_cancel,
            assets_rename,
            assets_delete,
            assets_move,
            assets_tags,
            assets_category_make,
            assets_category_rename,
            assets_category_delete,
            assets_reveal,
            assets_set_folder,
            assets_save_from,
            assets_stage,
            copy_clip,
            reveal_clip,
            recycle_clip,
            rename_clip,
            open_clips_folder,
            pick_folder,
            pick_video,
            clip_info,
            repair_clip,
            editor_tracks,
            editor_ready,
            export_clip,
            compress_clip,
            quick_crop_clip,
            choose_export_path,
            cancel_export,
            track_object,
            cancel_track,
            app_version,
            clip_thumb,
            clip_strip,
            stage_media,
            trim_preview,
            finish_media,
            detach_audio,
            remove_video_bg,
            save_project,
            list_projects,
            open_project,
            import_project,
            reveal_project,
            rename_project,
            copy_project,
            open_projects_folder,
            recycle_project,
            audio_devices,
            playing_apps,
            app_icon,
            game_icon,
            running_apps,
            start_recorder,
            calibrate_voice,
            test_voice,
            captions_status,
            captions_download,
            bg_matte,
            captions_cancel,
            captions_generate,
            save_srt,
            self_test,
            clip_bookmarks,
            mic_test,
            start_mic_monitor,
            set_mic_monitor,
            stop_mic_monitor,
            calibration_input,
            stop_calibration,
            read_log,
            open_log_folder,
            monitors,
            gpus,
            check_update,
            install_update,
            open_release_page,
            auto_update_now,
            update_progress,
            history_list,
            history_checkout,
            history_note,
            history_delete,
            is_recording
        ])
        .run(tauri::generate_context!())
        .expect("Archy window failed to start");
}

#[cfg(test)]
mod home_lines_tests {
    use super::{parse_home_lines, HOME_LINES_SAMPLE};

    #[test]
    fn takes_only_bullets() {
        let md = "# Title\nsome prose\n\n- one\n* two\n-   \n  - three  \n-nospace\n";
        assert_eq!(parse_home_lines(md), ["one", "two", "three"]);
    }

    #[test]
    fn empty_or_prose_gives_nothing() {
        assert!(parse_home_lines("").is_empty());
        assert!(parse_home_lines("# only a heading\nand text").is_empty());
    }

    #[test]
    fn sample_pack_has_lines_and_no_prose() {
        let lines = parse_home_lines(HOME_LINES_SAMPLE);
        assert_eq!(lines.len(), 14);
        assert_eq!(lines[0], "Archy, clip that.");
    }
}

#[cfg(test)]
mod openable_tests {
    use super::openable;

    #[test]
    fn allows_listed_pages_and_subpages() {
        assert!(openable("https://github.com/hasthij/Archy"));
        assert!(openable("https://github.com/hasthij/Archy/releases/tag/v1.0.0"));
        assert!(openable("https://ffmpeg.org/"));
        assert!(openable("https://tauri.app/docs"));
        assert!(openable("https://www.instagram.com/kd7_baller"));
        assert!(openable("https://www.tiktok.com/@enviety6"));
        assert!(!openable("https://www.instagram.com/kd7_baller_fake"));
        assert!(!openable("https://www.instagram.com/"));
    }

    #[test]
    fn rejects_lookalikes_and_tricks() {
        assert!(!openable("https://github.com/hasthij/Archy-evil"));
        assert!(!openable("https://github.com/hasthij/Archy.evil.com"));
        assert!(!openable("https://github.com/hasthij/Archy/../../other/repo"));
        assert!(!openable("https://github.com/hasthij/Archy/%2e%2e/x"));
        assert!(!openable("https://github.com/hasthij/Archy/a b"));
        assert!(!openable("https://github.com/hasthij/Archy\\x"));
        assert!(!openable("https://github.com/hasthij/Archy/\n"));
        assert!(!openable("https://evil.com/https://ffmpeg.org/"));
        assert!(!openable("file:///C:/Windows/System32/cmd.exe"));
    }
}

#[cfg(test)]
mod log_tests {
    use super::log_line;

    #[test]
    fn a_log_line_is_one_short_line() {
        let l = log_line("UI ERROR", &format!("bad\nthing\t{}", "x".repeat(2000)));
        assert!(!l.contains('\n') && !l.contains('\t'), "no line breaks, so one error is one line");
        assert!(l.chars().count() < 640, "a runaway message cannot flood the log");
        assert!(l.contains("UI ERROR: bad thing"));
    }
}
