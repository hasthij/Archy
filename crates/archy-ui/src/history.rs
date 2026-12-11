//! Version history for projects, like commits: every save can leave a version behind, and any version can
//! be brought back or branched into a new project. Versions live beside the bundle in `<name>.history/`:
//!   `<id>.json`   what the list shows (time, note, auto-save or manual, a small summary, which media it used)
//!   `<id>.state`  the project JSON of that version
//!   `pool/`       every distinct added media file, once, named by its length and content hash, so ten versions
//!                 using the same sound effect hold one copy. The main clip is not pooled: the bundle keeps it.

use std::collections::HashSet;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::projects::io_text;

/// Versions kept per project; past this the oldest auto-saves go first, then the oldest of the rest.
pub const MAX_VERSIONS: usize = 60;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Version {
    pub id: String,
    /// Milliseconds since 1970.
    pub ts: u64,
    pub note: String,
    /// Made by auto-save (not by pressing Save).
    pub auto: bool,
    /// Small summary the window drew up (clips, items, media, length), shown in the list.
    pub meta: serde_json::Value,
    /// Pool names of the added media (file 1, 2, …); "" for a file that was already gone.
    pub media: Vec<String>,
}

/// What a restore needs: the project JSON and the pooled media paths (file 1, 2, …; "" = gone).
#[derive(Serialize, Debug)]
pub struct Checkout {
    pub state: String,
    pub files: Vec<String>,
    pub note: String,
    pub ts: u64,
}

/// One history change at a time: a save pooling media must not meet a prune sweeping the pool.
static LOCK: Mutex<()> = Mutex::new(());

pub fn dir_of(bundle: &Path) -> PathBuf {
    bundle.with_extension("history")
}

fn pool(dir: &Path) -> PathBuf {
    dir.join("pool")
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// FNV-1a over the whole file, with its length: a fingerprint for "is this the same file".
fn fingerprint(path: &Path) -> Result<String, std::io::Error> {
    let mut f = File::open(path)?;
    let mut buf = vec![0u8; 1 << 20];
    let (mut h, mut len) = (0xcbf29ce484222325u64, 0u64);
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        for b in &buf[..n] {
            h = (h ^ *b as u64).wrapping_mul(0x100000001b3);
        }
        len += n as u64;
    }
    Ok(format!("{len:x}-{h:016x}"))
}

/// Copies a media file into the pool unless the pool already has it. Returns its pool name ("" = file gone).
fn pool_file(dir: &Path, src: &str) -> Result<String, String> {
    let src = Path::new(src);
    if src.as_os_str().is_empty() || !src.is_file() {
        return Ok(String::new());
    }
    let fp = fingerprint(src).map_err(|e| io_text(&e))?;
    let ext = src.extension().map(|e| e.to_string_lossy().to_ascii_lowercase())
        .filter(|e| e.len() <= 5 && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or_else(|| "bin".into());
    let name = format!("{fp}.{ext}");
    let dest = pool(dir).join(&name);
    if !dest.exists() {
        std::fs::create_dir_all(pool(dir)).map_err(|e| io_text(&e))?;
        let tmp = dest.with_extension("partial");
        if let Err(e) = std::fs::copy(src, &tmp).and_then(|_| std::fs::rename(&tmp, &dest)) {
            let _ = std::fs::remove_file(&tmp);
            return Err(io_text(&e));
        }
    }
    Ok(name)
}

/// The project JSON without its timestamp: what "the same edit" means.
fn essence(state: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(state) {
        Ok(mut v) => {
            if let Some(o) = v.as_object_mut() {
                o.remove("saved");
            }
            v.to_string()
        }
        Err(_) => state.to_string(),
    }
}

fn read_version(dir: &Path, id: &str) -> Option<Version> {
    serde_json::from_slice(&std::fs::read(dir.join(format!("{id}.json"))).ok()?).ok()
}

/// All versions, newest first. A damaged entry is skipped, never fatal.
pub fn list(bundle: &Path) -> Vec<Version> {
    let dir = dir_of(bundle);
    let Ok(rd) = std::fs::read_dir(&dir) else { return Vec::new() };
    let mut out: Vec<Version> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.extension()? != "json" {
                return None;
            }
            read_version(&dir, p.file_stem()?.to_str()?)
        })
        .filter(|v| dir.join(format!("{}.state", v.id)).is_file())
        .collect();
    out.sort_by(|a, b| b.ts.cmp(&a.ts).then(b.id.cmp(&a.id)));
    out
}

/// Records the saved edit as a version. Returns None when it is identical to the newest version (nothing new
/// to remember); a manual save with a note still labels that version.
pub fn snapshot(bundle: &Path, state: &str, files: &[String], note: &str, auto: bool, meta: serde_json::Value) -> Result<Option<Version>, String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = dir_of(bundle);
    std::fs::create_dir_all(&dir).map_err(|e| io_text(&e))?;
    let media: Vec<String> = files.iter().skip(1).map(|f| pool_file(&dir, f)).collect::<Result<_, _>>()?;
    if let Some(last) = list(bundle).first() {
        let same = std::fs::read_to_string(dir.join(format!("{}.state", last.id))).is_ok_and(|s| essence(&s) == essence(state))
            && last.media == media;
        if same {
            // Pressing Save with a note on an unchanged edit labels the version it equals.
            if !note.is_empty() && !auto && last.note != note {
                return set_note(bundle, &last.id, note).map(Some);
            }
            return Ok(None);
        }
    }
    let ts = now_ms();
    let mut id = format!("{ts:013}");
    let mut n = 1;
    while dir.join(format!("{id}.json")).exists() {
        id = format!("{ts:013}-{n}");
        n += 1;
    }
    let v = Version { id: id.clone(), ts, note: note.trim().chars().take(120).collect(), auto, meta, media };
    // State first: an entry only counts once both of its files exist.
    std::fs::write(dir.join(format!("{id}.state")), state).map_err(|e| io_text(&e))?;
    let json = serde_json::to_vec(&v).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(format!("{id}.json")), json).map_err(|e| io_text(&e))?;
    prune(bundle);
    Ok(Some(v))
}

/// Keeps the newest `MAX_VERSIONS`, dropping auto-saves before manual ones, then frees unused pool files.
pub fn prune(bundle: &Path) {
    let dir = dir_of(bundle);
    let all = list(bundle); // newest first
    if all.len() > MAX_VERSIONS {
        let mut excess = all.len() - MAX_VERSIONS;
        let victims: Vec<&Version> = all.iter().rev().filter(|v| v.auto).chain(all.iter().rev().filter(|v| !v.auto)).collect();
        for v in victims {
            if excess == 0 {
                break;
            }
            remove_files(&dir, &v.id);
            excess -= 1;
        }
    }
    sweep_pool(bundle);
}

fn remove_files(dir: &Path, id: &str) {
    let _ = std::fs::remove_file(dir.join(format!("{id}.json")));
    let _ = std::fs::remove_file(dir.join(format!("{id}.state")));
}

/// Deletes pooled media no remaining version refers to.
fn sweep_pool(bundle: &Path) {
    let dir = dir_of(bundle);
    let used: HashSet<String> = list(bundle).into_iter().flat_map(|v| v.media).collect();
    let Ok(rd) = std::fs::read_dir(pool(&dir)) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !used.contains(&name) && !name.ends_with(".partial") {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

fn safe_id(id: &str) -> Result<&str, String> {
    if !id.is_empty() && id.chars().all(|c| c.is_ascii_digit() || c == '-') { Ok(id) } else { Err("that isn't a version of this project".into()) }
}

pub fn checkout(bundle: &Path, id: &str) -> Result<Checkout, String> {
    let id = safe_id(id)?;
    let dir = dir_of(bundle);
    let v = read_version(&dir, id).ok_or("that version is gone")?;
    let state = std::fs::read_to_string(dir.join(format!("{id}.state"))).map_err(|_| "that version is damaged".to_string())?;
    let files = v
        .media
        .iter()
        .map(|m| {
            if m.is_empty() {
                return Ok(String::new());
            }
            let p = pool(&dir).join(m);
            if p.is_file() { Ok(p.to_string_lossy().into_owned()) } else { Err("a file of that version is missing from the history".to_string()) }
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Checkout { state, files, note: v.note, ts: v.ts })
}

pub fn set_note(bundle: &Path, id: &str, note: &str) -> Result<Version, String> {
    let id = safe_id(id)?;
    let dir = dir_of(bundle);
    let mut v = read_version(&dir, id).ok_or("that version is gone")?;
    v.note = note.trim().chars().take(120).collect();
    // A note you wrote is one you want to keep: it stops counting as an auto-save.
    if !v.note.is_empty() {
        v.auto = false;
    }
    std::fs::write(dir.join(format!("{id}.json")), serde_json::to_vec(&v).map_err(|e| e.to_string())?).map_err(|e| io_text(&e))?;
    Ok(v)
}

pub fn delete(bundle: &Path, id: &str) -> Result<(), String> {
    let id = safe_id(id)?;
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    remove_files(&dir_of(bundle), id);
    sweep_pool(bundle);
    Ok(())
}

/// A project renamed: its history follows the new file name.
pub fn follow_rename(old_bundle: &Path, new_bundle: &Path) {
    let (from, to) = (dir_of(old_bundle), dir_of(new_bundle));
    if from != to && from.is_dir() && !to.exists() {
        let _ = std::fs::rename(from, to);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("archy-hist-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    fn files(root: &Path, media: &[(&str, &[u8])]) -> Vec<String> {
        let main = root.join("main.mp4");
        std::fs::write(&main, b"MAIN").unwrap();
        let mut v = vec![main.to_string_lossy().into_owned()];
        for (n, b) in media {
            let p = root.join(n);
            std::fs::write(&p, b).unwrap();
            v.push(p.to_string_lossy().into_owned());
        }
        v
    }

    #[test]
    fn versions_list_newest_first_and_skip_identical_saves() {
        let root = scratch("list");
        let bundle = root.join("P.archyproj");
        let f = files(&root, &[]);
        let a = snapshot(&bundle, r#"{"saved":1,"n":1}"#, &f, "", true, serde_json::json!({})).unwrap();
        assert!(a.is_some());
        // Same edit, different timestamp: nothing new.
        assert!(snapshot(&bundle, r#"{"saved":2,"n":1}"#, &f, "", true, serde_json::json!({})).unwrap().is_none());
        std::thread::sleep(std::time::Duration::from_millis(3));
        let b = snapshot(&bundle, r#"{"saved":3,"n":2}"#, &f, "second", false, serde_json::json!({"clips":2})).unwrap().unwrap();
        let all = list(&bundle);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].id, b.id);
        assert_eq!((all[0].note.as_str(), all[0].auto), ("second", false));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn media_is_pooled_once_and_checkout_returns_it() {
        let root = scratch("pool");
        let bundle = root.join("P.archyproj");
        let f = files(&root, &[("sfx.mp3", b"SOUND")]);
        let v1 = snapshot(&bundle, r#"{"n":1}"#, &f, "one", false, serde_json::json!({})).unwrap().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(3));
        let v2 = snapshot(&bundle, r#"{"n":2}"#, &f, "two", false, serde_json::json!({})).unwrap().unwrap();
        assert_eq!(v1.media, v2.media);
        assert_eq!(std::fs::read_dir(pool(&dir_of(&bundle))).unwrap().count(), 1, "one copy for both versions");
        // The original can go; the version still brings it back.
        std::fs::remove_file(&f[1]).unwrap();
        let c = checkout(&bundle, &v1.id).unwrap();
        assert_eq!(c.state, r#"{"n":1}"#);
        assert_eq!(std::fs::read(&c.files[0]).unwrap(), b"SOUND");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_missing_file_is_recorded_as_gone() {
        let root = scratch("gone");
        let bundle = root.join("P.archyproj");
        let mut f = files(&root, &[]);
        f.push(root.join("lost.mp3").to_string_lossy().into_owned());
        let v = snapshot(&bundle, "{}", &f, "", false, serde_json::json!({})).unwrap().unwrap();
        assert_eq!(checkout(&bundle, &v.id).unwrap().files, vec![String::new()]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn delete_frees_pooled_files_and_prune_drops_auto_saves_first() {
        let root = scratch("prune");
        let bundle = root.join("P.archyproj");
        let f = files(&root, &[("a.mp3", b"AAA")]);
        let keep = snapshot(&bundle, r#"{"n":0}"#, &f, "keep me", false, serde_json::json!({})).unwrap().unwrap();
        for i in 1..=MAX_VERSIONS + 5 {
            std::thread::sleep(std::time::Duration::from_millis(2));
            snapshot(&bundle, &format!(r#"{{"n":{i}}}"#), &files(&root, &[]), "", true, serde_json::json!({})).unwrap();
        }
        let all = list(&bundle);
        assert_eq!(all.len(), MAX_VERSIONS);
        assert!(all.iter().any(|v| v.id == keep.id), "a manual version outlives auto-saves");
        delete(&bundle, &keep.id).unwrap();
        assert!(!pool(&dir_of(&bundle)).join(&keep.media[0]).exists(), "its media is freed once nothing uses it");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn notes_and_ids_are_checked() {
        let root = scratch("note");
        let bundle = root.join("P.archyproj");
        let f = files(&root, &[]);
        let v = snapshot(&bundle, "{}", &f, "", true, serde_json::json!({})).unwrap().unwrap();
        let n = set_note(&bundle, &v.id, "  before the intro  ").unwrap();
        assert_eq!((n.note.as_str(), n.auto), ("before the intro", false));
        assert!(checkout(&bundle, "../../etc").is_err());
        assert!(delete(&bundle, "").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }
}
