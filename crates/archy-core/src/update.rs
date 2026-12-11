//! Checking GitHub for a newer Archy, and fetching its installer.
//!
//! The only time Archy goes online after installing, and only while "Check for
//! updates" is on. It asks GitHub's public release list for this project (no
//! account, nothing about the PC is sent beyond a normal web request).
//! Installers are only ever downloaded from github.com and must match the
//! SHA-256 fingerprint GitHub lists for the file; one without a fingerprint is
//! never offered. Pre-releases (betas) are never offered.

use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

const RELEASES: &str = "https://api.github.com/repos/hasthij/Archy/releases?per_page=10";
const RELEASE_PAGE_PREFIX: &str = "https://github.com/hasthij/Archy/";
const LATEST: &str = "https://api.github.com/repos/hasthij/Archy/releases/latest";
const ASSET: &str = "Archy-Setup.exe";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Debug, serde::Serialize)]
pub struct Update {
    /// e.g. "0.2.1"
    pub version: String,
    /// The release page, for "what's new".
    pub page: String,
    /// What's new (the release notes, Markdown, shortened).
    pub notes: String,
    /// Installer size in bytes (0 = unknown), for the progress bar.
    pub size: u64,
    #[serde(skip)]
    download: String,
    #[serde(skip)]
    sha256: String,
}

/// (major, minor, patch) from "v0.2.1" / "0.2.1".
fn parse(v: &str) -> Option<(u32, u32, u32)> {
    let mut it = v.trim().trim_start_matches(['v', 'V']).split('.').map(|p| {
        p.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse::<u32>().ok()
    });
    Some((it.next()??, it.next().flatten().unwrap_or(0), it.next().flatten().unwrap_or(0)))
}

/// The version a release really holds. Its title ("Archy 1.0.0") wins over its tag: the
/// tag of the renumbering release (v10.0.1) is only high so that installs from before
/// "newest release wins" still see it as an update.
fn release_version(r: &serde_json::Value) -> Option<(u32, u32, u32)> {
    r["name"]
        .as_str()
        .and_then(|n| n.trim().strip_prefix("Archy "))
        .and_then(parse)
        .or_else(|| parse(r["tag_name"].as_str()?))
}

/// Windows' own curl (System32), not whatever is first on PATH.
fn system_tool(name: &str) -> std::path::PathBuf {
    let path = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| r"C:\Windows".into())
        .join("System32")
        .join(name);
    if path.exists() { path } else { name.into() }
}

fn curl() -> Command {
    let mut c = Command::new(system_tool("curl.exe"));
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

/// GET one GitHub API address as JSON.
fn fetch(url: &str) -> Result<serde_json::Value, String> {
    let out = curl()
        .args(["-fsSL", "--proto", "=https", "--proto-redir", "=https", "--max-time", "15", "-H", "Accept: application/vnd.github+json", "-H", "User-Agent: Archy", url])
        .output()
        .map_err(|e| format!("couldn't run curl: {e}"))?;
    if !out.status.success() {
        return Err("couldn't reach GitHub".into());
    }
    serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())
}

/// The release list plus GitHub's "latest" release. The list can lag behind a
/// fresh release for a long time; "latest" does not, so both are asked and
/// either one alone is enough.
fn merged(list: Result<serde_json::Value, String>, latest: Result<serde_json::Value, String>) -> Result<serde_json::Value, String> {
    let mut all = match list {
        Ok(serde_json::Value::Array(a)) => a,
        Ok(_) => Vec::new(),
        Err(e) if latest.is_err() => return Err(e),
        Err(_) => Vec::new(),
    };
    if let Ok(l) = latest {
        if l.is_object() {
            all.push(l);
        }
    }
    Ok(serde_json::Value::Array(all))
}

/// The newest release if it is newer than `current`. `Ok(None)`: up to date.
pub fn check(current: &str) -> Result<Option<Update>, String> {
    newest(&merged(fetch(RELEASES), fetch(LATEST))?, current)
}

/// The update to offer from GitHub's release list, if any: the newest release
/// most recently published release that differs from `current` (published, not a
/// draft, not a pre-release), with the installer, from github.com, and a SHA-256
/// fingerprint. "Newest" is by publish date, not by version number, so a release
/// that restarts the numbering (10.0.0 -> 1.0.0) still reaches everyone.
fn newest(releases: &serde_json::Value, current: &str) -> Result<Option<Update>, String> {
    let current = parse(current).ok_or("bad version")?;
    let newest = releases
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| !r["draft"].as_bool().unwrap_or(true))
        // A beta must never reach everyone as an update.
        .filter(|r| !r["prerelease"].as_bool().unwrap_or(true))
        .filter_map(|r| Some((release_version(r)?, r)))
        .max_by_key(|(v, r)| (r["published_at"].as_str().unwrap_or_default().to_string(), *v));
    let Some((version, release)) = newest else { return Ok(None) };
    // Only the renumbering (10.x -> 1.x) may go "down"; an ordinary older release is never an update.
    let renumbering = current.0 >= 10 && version.0 == 1;
    if version == current || (version < current && !renumbering) {
        return Ok(None);
    }
    let Some(asset) = release["assets"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|a| a["name"].as_str() == Some(ASSET))
    else {
        return Ok(None); // a release without an installer: nothing to offer
    };
    let download = asset["browser_download_url"].as_str().unwrap_or_default().to_string();
    if !download.starts_with("https://github.com/") {
        return Err("unexpected download address".into());
    }
    // No fingerprint, no update: the installer would run unchecked.
    let Some(sha256) = asset["digest"]
        .as_str()
        .and_then(|d| d.strip_prefix("sha256:"))
        .map(str::to_lowercase)
        .filter(|h| h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit()))
    else {
        return Err("the new version has no fingerprint to check it against; download it from the Archy website instead".into());
    };
    // The page is shown as a link: it must be this project's own release page, nothing else.
    let page = release["html_url"].as_str().unwrap_or_default();
    if !page.starts_with(RELEASE_PAGE_PREFIX) {
        return Err("unexpected release page address".into());
    }
    Ok(Some(Update {
        version: format!("{}.{}.{}", version.0, version.1, version.2),
        page: page.to_string(),
        notes: release["body"].as_str().unwrap_or_default().chars().take(3000).collect(),
        size: asset["size"].as_u64().unwrap_or(0),
        download,
        sha256,
    }))
}

/// What the installer download is doing right now, for the progress bar.
#[derive(Clone, Debug, serde::Serialize)]
pub struct Progress {
    /// "idle" | "downloading" | "verifying"
    pub phase: &'static str,
    pub done: u64,
    pub total: u64,
}

static PHASE: AtomicU64 = AtomicU64::new(0);
static DONE: AtomicU64 = AtomicU64::new(0);
static TOTAL: AtomicU64 = AtomicU64::new(0);

pub fn progress() -> Progress {
    let phase = match PHASE.load(Ordering::Relaxed) {
        1 => "downloading",
        2 => "verifying",
        _ => "idle",
    };
    Progress { phase, done: DONE.load(Ordering::Relaxed), total: TOTAL.load(Ordering::Relaxed) }
}

fn set_progress(phase: u64, done: u64, total: u64) {
    PHASE.store(phase, Ordering::Relaxed);
    DONE.store(done, Ordering::Relaxed);
    TOTAL.store(total, Ordering::Relaxed);
}

/// A download that gets less than 1 KB/s for this many seconds is given up on (and resumed).
const STALL_SECONDS: &str = "60";
/// Tries per download; each one carries on from the bytes already saved.
const DOWNLOAD_TRIES: u32 = 5;
/// The whole download, however slow the connection: a 36 MB file at 50 KB/s takes about 12 minutes.
const DOWNLOAD_CAP: Duration = Duration::from_secs(45 * 60);

fn file_len(path: &std::path::Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

/// One curl run that carries on from what is already in `path`. Reports the saved bytes as it goes.
fn run_curl(path: &std::path::Path, url: &str, total: u64, deadline: Instant) -> Result<(), String> {
    let mut child = curl()
        .args([
            "-fsSL", "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "20",
            "--speed-limit", "1024", "--speed-time", STALL_SECONDS, "-C", "-", "-o",
        ])
        .arg(path)
        .arg(url)
        .spawn()
        .map_err(|e| format!("couldn't run curl: {e}"))?;
    loop {
        set_progress(1, file_len(path), total);
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) => return Err("the download was interrupted".into()),
            Ok(None) if Instant::now() > deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("the download took too long".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(250)),
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// Downloads the update's installer and verifies it. A slow or dropped connection is carried on from
/// where it stopped (a few tries), and `progress()` says how far along it is.
pub fn download(update: &Update) -> Result<PathBuf, String> {
    // A folder only this user can write (not the shared temp folder), so the verified file can't be
    // swapped before it is launched.
    let dir = crate::settings::app_dir().join("update");
    std::fs::create_dir_all(&dir).map_err(|e| format!("couldn't prepare the update folder: {e}"))?;
    let path = dir.join(format!("Archy-Setup-{}.exe", update.version));
    let mut result = fetch_and_verify(update, &path);
    // The installer can be re-published under the same version, which changes its fingerprint. Then the
    // offer this app holds is stale and every retry would fail the same way: look it up again, once.
    if result.as_ref().is_err_and(|e| e == MISMATCH) {
        if let Some(fresh) = refreshed(update) {
            result = fetch_and_verify(&fresh, &path);
        }
    }
    set_progress(0, 0, 0);
    result.map(|()| path)
}

const MISMATCH: &str = "the download didn't match GitHub's fingerprint, so it wasn't run";

/// GitHub's current offer for the same version, when its installer differs from the one held (None: it
/// is the same, or GitHub can't be reached).
fn refreshed(old: &Update) -> Option<Update> {
    let fresh = check("0.0.1").ok().flatten()?;
    republished(old, &fresh).then_some(fresh)
}

fn republished(old: &Update, fresh: &Update) -> bool {
    fresh.version == old.version && (fresh.sha256 != old.sha256 || fresh.size != old.size || fresh.download != old.download)
}

fn fetch_and_verify(update: &Update, path: &std::path::Path) -> Result<(), String> {
    let deadline = Instant::now() + DOWNLOAD_CAP;
    // A leftover bigger than the installer is not a partial download of it.
    if update.size > 0 && file_len(path) > update.size {
        let _ = std::fs::remove_file(path);
    }
    let mut last = String::from("the download failed");
    let mut complete = update.size > 0 && file_len(path) == update.size;
    for _ in 0..DOWNLOAD_TRIES {
        if complete || Instant::now() > deadline {
            break;
        }
        match run_curl(path, &update.download, update.size, deadline) {
            Ok(()) => complete = true,
            Err(e) => last = e,
        }
    }
    if !complete {
        return Err(format!("{last}; the part already saved is kept, so trying again carries on from it"));
    }
    set_progress(2, file_len(path), update.size);
    let out = Command::new(system_tool("certutil.exe"))
        .creation_flags(CREATE_NO_WINDOW)
        .arg("-hashfile")
        .arg(path)
        .arg("SHA256")
        .output()
        .map_err(|e| e.to_string())?;
    let actual = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| l.trim().replace(' ', "").to_lowercase())
        .find(|l| l.len() == 64 && l.chars().all(|c| c.is_ascii_hexdigit()));
    if update.sha256.is_empty() || actual.as_deref() != Some(update.sha256.as_str()) {
        let _ = std::fs::remove_file(path);
        return Err(MISMATCH.into());
    }
    Ok(())
}

/// Where the count of silent install tries is kept (inside the folder only this user can write):
/// "<version> <tries>".
fn attempt_file(dir: &std::path::Path) -> PathBuf {
    dir.join("silent-attempt.txt")
}

/// Silent tries so far for `version` (a try that failed to download, or whose installer left the old
/// version in place, counts). The next version starts again at 0.
fn attempts_in(dir: &std::path::Path, version: &str) -> u32 {
    let text = std::fs::read_to_string(attempt_file(dir)).unwrap_or_default();
    let mut it = text.split_whitespace();
    match (it.next(), it.next().and_then(|n| n.parse().ok())) {
        (Some(v), Some(n)) if v == version => n,
        // The file of 1.1.1 held just the version: one try.
        (Some(v), None) if v == version => 1,
        _ => 0,
    }
}

fn set_attempts_in(dir: &std::path::Path, version: &str, tries: u32) {
    let _ = std::fs::create_dir_all(dir);
    let _ = std::fs::write(attempt_file(dir), format!("{version} {tries}"));
}

/// Silent tries per version before it is only offered.
pub const MAX_AUTO_TRIES: u32 = 4;
/// `install_silently` error: a game is being recorded; look again soon.
pub const RECORDING: &str = "recording";
/// `install_silently` error: the tries are used up; the update is only offered now.
pub const GAVE_UP: &str = "gave up";

/// Automatic update: downloads the installer, checks it, and starts it with `--silent` (no window; it
/// closes Archy and starts it again). `recording` is asked before and after the download, because a game
/// may have started meanwhile. A version gets `MAX_AUTO_TRIES` tries (the caller waits between them), then
/// it is only offered. Waiting for a game to end doesn't use up a try.
pub fn install_silently(update: &Update, recording: &dyn Fn() -> bool) -> Result<(), String> {
    let dir = crate::settings::app_dir().join("update");
    let tries = attempts_in(&dir, &update.version);
    if tries >= MAX_AUTO_TRIES {
        return Err(GAVE_UP.into());
    }
    if recording() {
        return Err(RECORDING.into());
    }
    set_attempts_in(&dir, &update.version, tries + 1);
    let path = download(update)?;
    if recording() {
        set_attempts_in(&dir, &update.version, tries);
        return Err(RECORDING.into());
    }
    Command::new(&path)
        .arg("--silent")
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("couldn't start the installer: {e}"))?;
    Ok(())
}

/// The update the user chose to install: no recording check, they know the recorder will restart.
pub fn install_now(update: &Update) -> Result<(), String> {
    let path = download(update)?;
    Command::new(&path)
        .args(["--silent", "--now"])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("couldn't start the installer: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_republished_installer_is_noticed_only_for_the_same_version() {
        let mk = |v: &str, sha: &str, size: u64| super::Update { version: v.into(), page: String::new(), notes: String::new(), size, download: "u".into(), sha256: sha.into() };
        let held = mk("1.1.3", "aa", 10);
        assert!(super::republished(&held, &mk("1.1.3", "bb", 10)), "new fingerprint");
        assert!(super::republished(&held, &mk("1.1.3", "aa", 11)), "new size");
        assert!(!super::republished(&held, &mk("1.1.3", "aa", 10)), "same installer");
        assert!(!super::republished(&held, &mk("1.1.4", "bb", 10)), "another version is a new offer");
    }

    #[test]
    fn versions() {
        assert_eq!(super::parse("v0.2.1"), Some((0, 2, 1)));
        assert_eq!(super::parse("0.10"), Some((0, 10, 0)));
        assert!(super::parse("v0.2.0") > super::parse("v0.1.9"));
        assert_eq!(super::parse("beta"), None);
    }

    #[test]
    fn silent_tries_are_counted_per_version() {
        let dir = std::env::temp_dir().join(format!("archy-attempt-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(super::attempts_in(&dir, "1.1.0"), 0);
        super::set_attempts_in(&dir, "1.1.0", 3);
        assert_eq!(super::attempts_in(&dir, "1.1.0"), 3);
        assert_eq!(super::attempts_in(&dir, "1.2.0"), 0, "the next version gets its own tries");
        std::fs::write(super::attempt_file(&dir), "1.1.0").unwrap();
        assert_eq!(super::attempts_in(&dir, "1.1.0"), 1, "the old one-line file counts as one try");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn silent_update_gives_up_after_its_tries_and_never_downloads() {
        let dir = crate::settings::app_dir().join("update");
        let backup = std::fs::read_to_string(super::attempt_file(&dir)).ok();
        super::set_attempts_in(&dir, "9.9.9", super::MAX_AUTO_TRIES);
        let u = super::Update {
            version: "9.9.9".into(), page: String::new(), notes: String::new(), size: 0,
            download: "https://github.com/x".into(), sha256: String::new(),
        };
        assert_eq!(super::install_silently(&u, &|| false), Err(super::GAVE_UP.to_string()));
        // A game in progress waits, and the wait is not a try.
        super::set_attempts_in(&dir, "9.9.9", 1);
        assert_eq!(super::install_silently(&u, &|| true), Err(super::RECORDING.to_string()));
        assert_eq!(super::attempts_in(&dir, "9.9.9"), 1);
        match backup {
            Some(b) => { let _ = std::fs::write(super::attempt_file(&dir), b); }
            None => { let _ = std::fs::remove_file(super::attempt_file(&dir)); }
        }
    }

    fn release_at(tag: &str, published: &str) -> serde_json::Value {
        let mut r = release(tag, false, Some(HASH));
        r["published_at"] = serde_json::json!(published);
        r
    }

    fn release(tag: &str, prerelease: bool, digest: Option<&str>) -> serde_json::Value {
        let mut asset = serde_json::json!({
            "name": "Archy-Setup.exe",
            "browser_download_url": format!("https://github.com/hasthij/Archy/releases/download/{tag}/Archy-Setup.exe"),
        });
        if let Some(d) = digest {
            asset["digest"] = serde_json::json!(d);
        }
        serde_json::json!({ "tag_name": tag, "html_url": format!("https://github.com/hasthij/Archy/releases/tag/{tag}"), "draft": false, "prerelease": prerelease, "assets": [asset] })
    }

    const HASH: &str = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn an_older_release_is_never_offered_except_the_renumbering() {
        let list = serde_json::json!([release_at("v0.9.9", "2026-12-07T00:00:00Z")]);
        assert!(super::newest(&list, "1.0.0").unwrap().is_none(), "1.0.0 must not be 'updated' to 0.9.9");
        assert!(super::newest(&list, "10.0.0").unwrap().is_none(), "nor 10.0.0 until 1.0.0 is out");
        assert_eq!(super::newest(&list, "0.9.8").unwrap().unwrap().version, "0.9.9");
    }

    #[test]
    fn offers_the_newest_stable_release() {
        let list = serde_json::json!([release("v0.5.0", false, Some(HASH)), release("v0.4.0", false, Some(HASH))]);
        assert_eq!(super::newest(&list, "0.4.0").unwrap().unwrap().version, "0.5.0");
        assert!(super::newest(&list, "0.5.0").unwrap().is_none());
    }

    #[test]
    fn a_release_missing_from_the_list_is_found_through_latest() {
        let list = Ok(serde_json::json!([release("v0.9.0", false, Some(HASH))]));
        let latest = Ok(release("v0.9.1", false, Some(HASH)));
        let all = super::merged(list, latest).unwrap();
        assert_eq!(super::newest(&all, "0.9.0").unwrap().unwrap().version, "0.9.1");
    }

    #[test]
    fn either_source_alone_is_enough_and_both_failing_is_an_error() {
        let only_list = super::merged(Ok(serde_json::json!([release("v0.5.0", false, Some(HASH))])), Err("x".into())).unwrap();
        assert_eq!(super::newest(&only_list, "0.4.0").unwrap().unwrap().version, "0.5.0");
        let only_latest = super::merged(Err("x".into()), Ok(release("v0.5.0", false, Some(HASH)))).unwrap();
        assert_eq!(super::newest(&only_latest, "0.4.0").unwrap().unwrap().version, "0.5.0");
        assert!(super::merged(Err("a".into()), Err("b".into())).is_err());
    }

    #[test]
    fn never_offers_a_release_page_outside_this_project() {
        let mut r = release("v0.5.0", false, Some(HASH));
        r["html_url"] = serde_json::json!("https://evil.example/releases/tag/v0.5.0");
        assert!(super::newest(&serde_json::json!([r]), "0.4.0").is_err());
    }

    #[test]
    fn the_most_recent_release_wins_even_with_a_lower_number() {
        let list = serde_json::json!([release_at("v10.0.0", "2026-12-01T00:00:00Z"), release_at("v1.0.0", "2026-12-08T00:00:00Z")]);
        assert_eq!(super::newest(&list, "10.0.0").unwrap().unwrap().version, "1.0.0");
        assert_eq!(super::newest(&list, "10.0.1").unwrap().unwrap().version, "1.0.0");
    }

    #[test]
    fn the_title_decides_the_version_not_the_tag() {
        let mut r = release_at("v10.0.1", "2026-12-08T00:00:00Z");
        r["name"] = "Archy 1.0.0".into();
        let list = serde_json::json!([r]);
        // Old installs (10.0.0) are offered it; 1.0.0 itself is up to date.
        assert_eq!(super::newest(&list, "10.0.0").unwrap().unwrap().version, "1.0.0");
        assert!(super::newest(&list, "1.0.0").unwrap().is_none());
        assert!(super::newest(&list, "1.0.0").unwrap().is_none());
    }

    #[test]
    fn never_offers_a_beta() {
        let list = serde_json::json!([release("v0.6.0", true, Some(HASH)), release("v0.5.0", false, Some(HASH))]);
        assert_eq!(super::newest(&list, "0.4.0").unwrap().unwrap().version, "0.5.0");
    }

    #[test]
    fn never_offers_an_installer_without_a_fingerprint() {
        let list = serde_json::json!([release("v0.5.0", false, None)]);
        assert!(super::newest(&list, "0.4.0").is_err());
    }
}

#[cfg(test)]
mod live {
    /// Real GitHub check + download: `cargo test -p archy-core live -- --ignored`.
    #[test]
    #[ignore]
    fn offers_newer_and_verifies_download() {
        assert!(super::check("99.0.0").unwrap().is_none());
        let u = super::check("0.1.0").unwrap().expect("a newer release");
        println!("offered {} from {}", u.version, u.download);
        assert_eq!(u.sha256.len(), 64);
        let path = super::download(&u).unwrap();
        assert!(std::fs::metadata(&path).unwrap().len() > 1_000_000);
        let _ = std::fs::remove_file(path);
    }
}
