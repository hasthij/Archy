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
        download,
        sha256,
    }))
}

/// Downloads the update's installer to the temp folder and verifies it.
pub fn download(update: &Update) -> Result<PathBuf, String> {
    // A folder only this user can write (not the shared temp folder), so the verified file can't be
    // swapped before it is launched.
    let dir = crate::settings::app_dir().join("update");
    std::fs::create_dir_all(&dir).map_err(|e| format!("couldn't prepare the update folder: {e}"))?;
    let path = dir.join(format!("Archy-Setup-{}.exe", update.version));
    let _ = std::fs::remove_file(&path);
    let status = curl()
        .args(["-fsSL", "--proto", "=https", "--proto-redir", "=https", "--retry", "2", "--max-time", "300", "-o"])
        .arg(&path)
        .arg(&update.download)
        .status()
        .map_err(|e| format!("couldn't run curl: {e}"))?;
    if !status.success() {
        return Err("the download failed".into());
    }
    {
        let expected = &update.sha256;
        let out = Command::new(system_tool("certutil.exe"))
            .creation_flags(CREATE_NO_WINDOW)
            .arg("-hashfile")
            .arg(&path)
            .arg("SHA256")
            .output()
            .map_err(|e| e.to_string())?;
        let actual = String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(|l| l.trim().replace(' ', "").to_lowercase())
            .find(|l| l.len() == 64 && l.chars().all(|c| c.is_ascii_hexdigit()));
        if expected.is_empty() || actual.as_deref() != Some(expected.as_str()) {
            let _ = std::fs::remove_file(&path);
            return Err("the download didn't match GitHub's fingerprint, so it wasn't run".into());
        }
    }
    Ok(path)
}

/// Where the version of the last silent install attempt is kept (inside the folder only this user can write).
fn attempt_file(dir: &std::path::Path) -> PathBuf {
    dir.join("silent-attempt.txt")
}

/// True when a silent install of `version` was already started. A silent install that leaves the
/// old version in place (a bad installer) must not repeat forever: the second time it is only offered.
fn attempted_in(dir: &std::path::Path, version: &str) -> bool {
    std::fs::read_to_string(attempt_file(dir)).is_ok_and(|v| v.trim() == version)
}

fn mark_attempt_in(dir: &std::path::Path, version: &str) {
    let _ = std::fs::create_dir_all(dir);
    let _ = std::fs::write(attempt_file(dir), version);
}

/// Automatic update: downloads the installer, checks it, and starts it with `--silent` (no window; it
/// closes Archy and starts it again). `recording` is asked after the download too, because a game may
/// have started meanwhile. Each version is tried silently once; after that it is only offered.
pub fn install_silently(update: &Update, recording: &dyn Fn() -> bool) -> Result<(), String> {
    let dir = crate::settings::app_dir().join("update");
    if attempted_in(&dir, &update.version) {
        return Err("this version was already installed silently once; update it from the Updates dialog".into());
    }
    if recording() {
        return Err("recording".into());
    }
    let path = download(update)?;
    if recording() {
        return Err("recording".into());
    }
    Command::new(&path)
        .arg("--silent")
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("couldn't start the installer: {e}"))?;
    mark_attempt_in(&dir, &update.version);
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn versions() {
        assert_eq!(super::parse("v0.2.1"), Some((0, 2, 1)));
        assert_eq!(super::parse("0.10"), Some((0, 10, 0)));
        assert!(super::parse("v0.2.0") > super::parse("v0.1.9"));
        assert_eq!(super::parse("beta"), None);
    }

    #[test]
    fn a_version_is_installed_silently_only_once() {
        let dir = std::env::temp_dir().join(format!("archy-attempt-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!super::attempted_in(&dir, "1.1.0"));
        super::mark_attempt_in(&dir, "1.1.0");
        assert!(super::attempted_in(&dir, "1.1.0"));
        assert!(!super::attempted_in(&dir, "1.2.0"), "the next version gets its own try");
        let _ = std::fs::remove_dir_all(&dir);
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
