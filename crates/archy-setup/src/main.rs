//! Archy Setup: a per-user installer (no admin needed).
//!
//! Installs into %LOCALAPPDATA%\Programs\Archy, adds a Start menu shortcut,
//! registers with Settings > Apps (with an Uninstall button) and starts Archy.
//! Run with `--uninstall` (what Settings > Apps does) to remove it again.
//! Clips and settings are never deleted.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ffmpeg;
mod voice;
mod wizard;

use std::path::{Path, PathBuf};

use archy_core::permissions;
use archy_core::settings::Settings;
use windows::core::{w, Interface, HSTRING, PCWSTR};
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegGetValueW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
    KEY_ALL_ACCESS, REG_DWORD, REG_OPTION_NON_VOLATILE, REG_SZ, RRF_RT_REG_SZ,
};
use windows::Win32::System::Threading::{
    OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};
use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowW, MessageBoxW, PostMessageW, IDYES, MB_ICONERROR, MB_ICONINFORMATION, MB_ICONQUESTION, MB_OK,
    MB_YESNO, WM_CLOSE,
};

static ARCHY: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/archy.exe"));
static ARCHY_UI: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/archy-ui.exe"));
const VERSION: &str = env!("CARGO_PKG_VERSION");
const UNINSTALL_KEY: PCWSTR = w!(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Archy");

fn ask(text: &str) -> bool {
    unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(text),
            w!("Archy Setup"),
            MB_YESNO | MB_ICONQUESTION,
        ) == IDYES
    }
}

fn tell(text: &str, error: bool) {
    let icon = if error {
        MB_ICONERROR
    } else {
        MB_ICONINFORMATION
    };
    unsafe {
        MessageBoxW(None, &HSTRING::from(text), w!("Archy Setup"), MB_OK | icon);
    }
}

fn env_dir(var: &str) -> PathBuf {
    std::env::var_os(var)
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

pub fn default_dir() -> PathBuf {
    env_dir("LOCALAPPDATA").join("Programs").join("Archy")
}

/// Where Archy is installed now (the registered folder), else the default.
pub fn install_dir() -> PathBuf {
    registered_dir().unwrap_or_else(default_dir)
}

/// The installed folder, only when Archy is registered AND its files are there
/// (a stray folder doesn't count, so a fresh PC never gets an "Update" screen).
pub fn registered_dir() -> Option<PathBuf> {
    unsafe {
        let mut buf = [0u16; 520];
        let mut size = (buf.len() * 2) as u32;
        RegGetValueW(
            HKEY_CURRENT_USER,
            UNINSTALL_KEY,
            w!("InstallLocation"),
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr() as *mut _),
            Some(&mut size),
        )
        .ok()
        .ok()?;
        let n = (size as usize / 2).saturating_sub(1);
        let p = PathBuf::from(String::from_utf16_lossy(&buf[..n]));
        (valid_install_dir(&p) && p.join("archy.exe").exists()).then_some(p)
    }
}

/// The registry value is user-writable and the uninstaller deletes this folder, so only a plain absolute
/// path to a folder named "Archy" is trusted (no `..`, not a drive root, not a relative path).
fn valid_install_dir(p: &std::path::Path) -> bool {
    use std::path::Component;
    p.is_absolute()
        && !p.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir))
        && p.file_name().is_some_and(|n| n.eq_ignore_ascii_case("Archy"))
}

#[cfg(test)]
mod install_dir_tests {
    use super::valid_install_dir;
    use std::path::Path;

    #[test]
    fn accepts_a_normal_archy_folder() {
        assert!(valid_install_dir(Path::new(r"C:\Users\a\AppData\Local\Programs\Archy")));
        assert!(valid_install_dir(Path::new(r"D:\Games\archy")));
    }

    #[test]
    fn rejects_other_names_roots_relative_and_dotdot() {
        assert!(!valid_install_dir(Path::new(r"C:\Users\a\Documents")));
        assert!(!valid_install_dir(Path::new(r"C:\")));
        assert!(!valid_install_dir(Path::new(r"Programs\Archy")));
        assert!(!valid_install_dir(Path::new(r"C:\Users\a\..\Archy")));
        assert!(!valid_install_dir(Path::new("")));
    }
}

fn start_menu_link() -> PathBuf {
    env_dir("APPDATA").join(r"Microsoft\Windows\Start Menu\Programs\Archy.lnk")
}

fn desktop_link() -> PathBuf {
    env_dir("USERPROFILE").join("Desktop").join("Archy.lnk")
}

/// Closes running Archy processes so their files can be replaced or removed.
/// Process ids of every running archy.exe / archy-ui.exe.
fn archy_processes() -> Vec<u32> {
    let mut out = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return out;
        };
        let mut e = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut ok = Process32FirstW(snap, &mut e).is_ok();
        while ok {
            let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(0);
            let name = String::from_utf16_lossy(&e.szExeFile[..len]).to_ascii_lowercase();
            if name == "archy.exe" || name == "archy-ui.exe" {
                out.push(e.th32ProcessID);
            }
            ok = Process32NextW(snap, &mut e).is_ok();
        }
        let _ = CloseHandle(snap);
    }
    out
}

/// Closes Archy before files are replaced. Asked politely first (the recorder
/// finishes a clip it's saving, the tray icon goes away, the window can say it's
/// exporting); only what is still running after 10 s is ended by force. Force
/// alone used to lose a clip mid-save and leave a ghost tray icon.
fn stop_archy() {
    unsafe {
        if let Ok(tray) = FindWindowW(w!("ArchyTray"), None) {
            let _ = PostMessageW(Some(tray), WM_CLOSE, Default::default(), Default::default());
        }
        if let Ok(window) = FindWindowW(None, w!("Archy")) {
            let _ = PostMessageW(Some(window), WM_CLOSE, Default::default(), Default::default());
        }
    }
    let t = std::time::Instant::now();
    while !archy_processes().is_empty() && t.elapsed().as_secs() < 10 {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    for pid in archy_processes() {
        unsafe {
            if let Ok(h) = OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, pid) {
                let _ = TerminateProcess(h, 0);
                WaitForSingleObject(h, 3000);
                let _ = CloseHandle(h);
            }
        }
    }
}

/// Puts the new program files in place all at once: each is written as
/// `name.new`, then the old ones move to `name.old` and the new ones take their
/// place. If anything fails (antivirus or a running copy holding a file), what
/// was replaced is put back, so Archy is never left half old, half new. The
/// `.old` files are removed by Archy itself once it has started.
fn put_files(dir: &Path, files: &[(&str, &[u8])]) -> Result<(), String> {
    let new = |n: &str| dir.join(format!("{n}.new"));
    let old = |n: &str| dir.join(format!("{n}.old"));
    for (name, bytes) in files {
        if let Err(e) = std::fs::write(new(name), bytes) {
            for (n, _) in files {
                let _ = std::fs::remove_file(new(n));
            }
            return Err(format!("couldn't write {name}: {e}"));
        }
    }
    let mut done: Vec<&str> = Vec::new();
    for (name, _) in files {
        let path = dir.join(name);
        let _ = std::fs::remove_file(old(name));
        let step = (|| {
            if path.exists() {
                std::fs::rename(&path, old(name))?;
            }
            std::fs::rename(new(name), &path)
        })();
        if let Err(e) = step {
            // Put back everything replaced so far (and this one, if it moved).
            for n in done.iter().chain([name]) {
                if old(n).exists() {
                    let _ = std::fs::remove_file(dir.join(n));
                    let _ = std::fs::rename(old(n), dir.join(n));
                }
            }
            for (n, _) in files {
                let _ = std::fs::remove_file(new(n));
            }
            return Err(format!("couldn't replace {name}: {e}. Close Archy and run Setup again."));
        }
        done.push(name);
    }
    Ok(())
}

fn make_shortcut(link: &Path, target: &Path, description: &str) -> windows::core::Result<()> {
    unsafe {
        let shell: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        shell.SetPath(&HSTRING::from(target.as_os_str()))?;
        if let Some(dir) = target.parent() {
            shell.SetWorkingDirectory(&HSTRING::from(dir.as_os_str()))?;
        }
        shell.SetDescription(&HSTRING::from(description))?;
        shell.SetIconLocation(&HSTRING::from(target.as_os_str()), 0)?;
        let file: IPersistFile = shell.cast()?;
        file.Save(&HSTRING::from(link.as_os_str()), true)
    }
}

fn reg_string(key: HKEY, name: &str, value: &str) {
    let v: Vec<u16> = value.encode_utf16().chain([0]).collect();
    let bytes = unsafe { std::slice::from_raw_parts(v.as_ptr() as *const u8, v.len() * 2) };
    unsafe {
        let _ = RegSetValueExW(key, &HSTRING::from(name), None, REG_SZ, Some(bytes));
    }
}

fn reg_dword(key: HKEY, name: &str, value: u32) {
    unsafe {
        let _ = RegSetValueExW(
            key,
            &HSTRING::from(name),
            None,
            REG_DWORD,
            Some(&value.to_le_bytes()),
        );
    }
}

/// Settings > Apps entry, with Uninstall pointing back at this installer.
fn register(dir: &Path, uninstaller: &Path) {
    unsafe {
        let mut key = HKEY::default();
        if RegCreateKeyExW(
            HKEY_CURRENT_USER,
            UNINSTALL_KEY,
            None,
            None,
            REG_OPTION_NON_VOLATILE,
            KEY_ALL_ACCESS,
            None,
            &mut key,
            None,
        )
        .is_err()
        {
            return;
        }
        reg_string(key, "DisplayName", "Archy");
        reg_string(key, "DisplayVersion", VERSION);
        reg_string(key, "Publisher", "Archy");
        reg_string(
            key,
            "DisplayIcon",
            &dir.join("archy.exe").display().to_string(),
        );
        reg_string(key, "InstallLocation", &dir.display().to_string());
        reg_string(
            key,
            "UninstallString",
            &format!("\"{}\" --uninstall", uninstaller.display()),
        );
        reg_dword(key, "NoModify", 1);
        reg_dword(key, "NoRepair", 1);
        reg_dword(
            key,
            "EstimatedSize",
            ((ARCHY.len() + ARCHY_UI.len()) / 1024 + (20 + 260) * 1024) as u32, // + voice files and FFmpeg
        );
        let _ = RegCloseKey(key);
    }
}

/// Something to tell the user on the last page, with an optional fix button.
pub struct Note {
    pub text: String,
    pub fix: Option<fn()>,
}

pub struct Opts {
    pub dir: PathBuf,
    pub upgrading: bool,
    pub desktop: bool,
    pub startup: bool,
    /// Open the Archy window when done (false for the silent update).
    pub open_ui: bool,
}

/// Appends to %TEMP%\archy-setup.log (what to ask for when an install fails).
pub fn log(msg: &str) {
    use std::io::Write;
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(std::env::temp_dir().join("archy-setup.log"))
    {
        let _ = writeln!(f, "[{secs}] {msg}");
    }
}

/// A folder shipped next to Setup (the zip's Portable folder), if there is one.
fn bundled(name: &str) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let d = exe.parent()?;
    [d.join("Portable").join(name), d.join(name)].into_iter().find(|p| p.is_dir())
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let target = to.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &target)?;
        } else {
            std::fs::copy(e.path(), target)?;
        }
    }
    Ok(())
}

/// Does the whole install. `step(end, text)` is called as each step starts, with
/// where the bar should be when it ends. Voice and FFmpeg come from the zip's
/// folders when present, else they're downloaded; failing either isn't fatal.
pub fn perform(o: &Opts, step: &dyn Fn(f32, &str)) -> Result<Vec<Note>, String> {
    let dir = &o.dir;
    let mut notes: Vec<Note> = Vec::new();
    log(&format!("install to {} (upgrade={})", dir.display(), o.upgrading));
    step(0.06, "Closing Archy…");
    stop_archy();
    step(0.15, "Copying Archy…");
    std::fs::create_dir_all(dir).map_err(|e| format!("couldn't create {}: {e}", dir.display()))?;
    put_files(dir, &[("archy.exe", ARCHY), ("archy-ui.exe", ARCHY_UI)])?;
    // A copy of this installer does the uninstalling from Settings > Apps.
    let uninstaller = dir.join("uninstall.exe");
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    if me != uninstaller {
        std::fs::copy(&me, &uninstaller).map_err(|e| format!("couldn't write uninstall.exe: {e}"))?;
    }

    step(0.30, "Setting up voice clipping…");
    if !voice::installed(dir) {
        if let Some(b) = bundled("voice") {
            let _ = copy_dir(&b, &dir.join("voice"));
        }
    }
    if !voice::installed(dir) {
        if let Err(e) = voice::install(dir) {
            log(&format!("voice: {e}"));
            notes.push(Note {
                text: format!("Voice clipping couldn't be set up: {e} Hotkeys work. Run Setup again to retry."),
                fix: None,
            });
        }
    }
    step(0.88, "Setting up the clip editor…");
    if !ffmpeg::installed(dir) {
        if let Some(b) = bundled("ffmpeg") {
            let _ = copy_dir(&b, &dir.join("ffmpeg"));
        }
    }
    if !ffmpeg::installed(dir) {
        if let Err(e) = ffmpeg::install(dir) {
            log(&format!("ffmpeg: {e}"));
            notes.push(Note {
                text: format!("The clip editor couldn't be set up: {e} Recording works. Run Setup again to retry."),
                fix: None,
            });
        }
    }

    step(0.94, "Adding shortcuts…");
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    }
    let ui = dir.join("archy-ui.exe");
    make_shortcut(&start_menu_link(), &ui, "Archy: game clips")
        .map_err(|e| format!("Start menu shortcut: {}", e.message()))?;
    if !o.upgrading && o.desktop {
        let _ = make_shortcut(&desktop_link(), &ui, "Archy: game clips");
    }
    register(dir, &uninstaller);
    if !o.upgrading {
        let mut settings = Settings::load().0;
        settings.start_with_windows = o.startup;
        let _ = settings.save();
    }

    // Things Archy needs that only the user can change; Archy never changes them itself.
    if !permissions::cpp_runtime_installed() {
        notes.push(Note {
            text: "Voice clipping needs Microsoft's Visual C++ runtime, which is missing or too old on this PC.".into(),
            fix: Some(permissions::open_cpp_runtime_download),
        });
    }
    if !permissions::microphone_allowed() {
        notes.push(Note {
            text: "Windows blocks microphone access for desktop apps, so voice and mic recording won't work.".into(),
            fix: Some(permissions::open_microphone_settings),
        });
    }
    if !permissions::webview2_installed() {
        notes.push(Note {
            text: "Archy's window needs Microsoft Edge WebView2, which isn't on this PC.".into(),
            fix: Some(permissions::open_webview2_download),
        });
    }

    step(0.99, "Starting Archy…");
    let started = std::process::Command::new(dir.join("archy.exe"))
        .spawn()
        .map_err(|e| e.to_string())
        .and_then(|mut child| {
            std::thread::sleep(std::time::Duration::from_secs(3));
            match child.try_wait() {
                Ok(None) => Ok(()),
                Ok(Some(code)) => Err(format!("it exited right away ({code})")),
                Err(e) => Err(e.to_string()),
            }
        });
    if o.open_ui {
        let _ = std::process::Command::new(&ui).spawn();
    }
    if let Err(e) = started {
        log(&format!("start: {e}"));
        notes.insert(
            0,
            Note {
                text: format!("The recorder didn't start: {e}. If antivirus blocked archy.exe, allow it, then open Archy from the Start menu."),
                fix: None,
            },
        );
    }
    log("install ok");
    Ok(notes)
}

fn uninstall() {
    if !ask("Uninstall Archy?\n\nYour clips and settings are kept.") {
        return;
    }
    stop_archy();
    // Settings has the start-with-Windows switch; turn it off so nothing points at removed files.
    let mut settings = Settings::load().0;
    if settings.start_with_windows {
        settings.start_with_windows = false;
        let _ = settings.save();
    }
    unsafe {
        let mut key = HKEY::default();
        if RegCreateKeyExW(
            HKEY_CURRENT_USER,
            w!(r"Software\Microsoft\Windows\CurrentVersion\Run"),
            None,
            None,
            REG_OPTION_NON_VOLATILE,
            KEY_ALL_ACCESS,
            None,
            &mut key,
            None,
        )
        .is_ok()
        {
            let _ = windows::Win32::System::Registry::RegDeleteValueW(key, w!("Archy"));
            let _ = RegCloseKey(key);
        }
        let _ = RegDeleteTreeW(HKEY_CURRENT_USER, UNINSTALL_KEY);
    }
    let _ = std::fs::remove_file(start_menu_link());
    let _ = std::fs::remove_file(desktop_link());
    let dir = install_dir();
    let _ = std::fs::remove_file(dir.join("archy.exe"));
    let _ = std::fs::remove_file(dir.join("archy-ui.exe"));
    let _ = std::fs::remove_dir_all(dir.join("archy-ui.exe.WebView2"));
    tell(
        "Archy has been uninstalled. Your clips are still in your clips folder.",
        false,
    );
    // This program is uninstall.exe itself: remove it and the folder once it has exited.
    let _ = std::process::Command::new("cmd")
        .args([
            "/C", "timeout", "/T", "2", "/NOBREAK", ">NUL", "&", "rmdir", "/S", "/Q",
        ])
        .arg(&dir)
        .spawn();
}

/// Whether a running recorder must not be closed: it is recording, or its status can't be read.
/// `running` are the live Archy process ids; a leftover status file from a dead recorder doesn't block.
fn recording_blocks_update(status: Option<archy_core::status::Status>, status_file_exists: bool, running: &[u32]) -> bool {
    if running.is_empty() {
        return false;
    }
    match status {
        Some(s) => s.state == "recording" && running.contains(&s.pid),
        None => status_file_exists,
    }
}

#[cfg(test)]
mod silent_guard_tests {
    use super::recording_blocks_update;
    use archy_core::status::Status;

    fn st(state: &str, pid: u32) -> Option<Status> {
        Some(Status { state: state.into(), pid, ..Default::default() })
    }

    #[test]
    fn blocks_while_recording() {
        assert!(recording_blocks_update(st("recording", 7), true, &[7, 9]));
    }

    #[test]
    fn allows_when_idle_or_nothing_runs() {
        assert!(!recording_blocks_update(st("waiting", 7), true, &[7]));
        assert!(!recording_blocks_update(st("recording", 7), true, &[]));
        assert!(!recording_blocks_update(st("recording", 7), true, &[9])); // stale file, other pid
    }

    #[test]
    fn unreadable_status_fails_closed() {
        assert!(recording_blocks_update(None, true, &[7]));
        assert!(!recording_blocks_update(None, false, &[7]));
    }
}

/// `--silent`: the automatic update. No window: upgrades the existing install in
/// place, restarts the tray app and leaves the Archy window closed. The result is logged.
fn silent_update(user_chose: bool) {
    let Some(dir) = registered_dir() else {
        log("silent update: Archy isn't installed, nothing to update");
        return;
    };
    // Closing Archy ends a recording in progress. Unknown state counts as recording.
    // Only the automatic update waits: when the user chose to install (`--now`), they know it restarts Archy.
    if !user_chose && recording_blocks_update(archy_core::status::Status::read(), archy_core::status::path().exists(), &archy_processes()) {
        log("silent update: a game is being recorded (or its state is unknown), update skipped");
        return;
    }
    let o = Opts { dir, upgrading: true, desktop: false, startup: false, open_ui: false };
    match perform(&o, &|_, _| {}) {
        Ok(notes) => log(&format!("silent update done ({} notes)", notes.len())),
        Err(e) => log(&format!("silent update failed: {e}")),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--uninstall") {
        uninstall();
    } else if args.iter().any(|a| a == "--silent") {
        silent_update(args.iter().any(|a| a == "--now"));
    } else {
        // --update: the in-app updater; the wizard starts installing at once.
        wizard::run(args.iter().any(|a| a == "--update"));
    }
}
