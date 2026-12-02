//! Project bundles: one `.archyproj` file (a zip) holding the edit (`project.json`)
//! and every file it uses (`media/<n>_<name>`), so it can be handed to someone else
//! and opened with all the same clips. Stored without compression: video doesn't shrink.

use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub const EXT: &str = "archyproj";
const STATE: &str = "project.json";

#[derive(Serialize, Debug)]
pub struct ProjectEntry {
    pub path: String,
    pub name: String,
    pub bytes: u64,
    pub modified: u64,
    /// Seconds of the main clip (0 when unknown).
    pub duration: f64,
    pub files: usize,
}

#[derive(Serialize, Debug)]
pub struct OpenedProject {
    pub state: String,
    /// The bundled files in the order the project saved them; the first is the main clip.
    pub files: Vec<String>,
}

pub fn dir(save_folder: &Path) -> PathBuf {
    save_folder.join("Projects")
}

/// A file name that is safe on Windows.
fn clean(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| if c.is_control() || "\\/:*?\"<>|".contains(c) { '_' } else { c })
        .collect();
    let s = s.trim().trim_matches('.').to_string();
    if s.is_empty() { "Project".into() } else { s.chars().take(80).collect() }
}

fn unique(dir: &Path, stem: &str) -> PathBuf {
    let mut p = dir.join(format!("{stem}.{EXT}"));
    let mut n = 2;
    while p.exists() {
        p = dir.join(format!("{stem} ({n}).{EXT}"));
        n += 1;
    }
    p
}

/// Writes the bundle. `state` is the project JSON; `files` are copied in (index = position).
/// With `replace` set, that bundle is overwritten instead of making a new one.
pub fn save(save_folder: &Path, name: &str, state: &str, files: &[String], replace: Option<&str>) -> Result<ProjectEntry, String> {
    let root = dir(save_folder);
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let target = match replace {
        Some(p) if is_bundle(Path::new(p), &root) => PathBuf::from(p),
        _ => unique(&root, &clean(name)),
    };
    let tmp = target.with_extension("partial");
    let result = (|| -> Result<(), String> {
        let mut zip = ZipWriter::new(File::create(&tmp).map_err(|e| e.to_string())?);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored).large_file(true);
        zip.start_file(STATE, opts).map_err(|e| e.to_string())?;
        zip.write_all(state.as_bytes()).map_err(|e| e.to_string())?;
        for (i, f) in files.iter().enumerate() {
            let src = Path::new(f);
            let leaf = src.file_name().map(|n| clean(&n.to_string_lossy())).unwrap_or_else(|| "file".into());
            let mut input = File::open(src).map_err(|_| format!("{leaf} is missing, so the project can't include it"))?;
            zip.start_file(format!("media/{i}_{leaf}"), opts).map_err(|e| e.to_string())?;
            std::io::copy(&mut input, &mut zip).map_err(|e| e.to_string())?;
        }
        zip.finish().map_err(|e| e.to_string())?;
        Ok(())
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, &target).map_err(|e| e.to_string())?;
    entry(&target).ok_or_else(|| "saved, but couldn't read it back".into())
}

/// Only files inside the Projects folder with the project extension.
pub fn is_bundle(path: &Path, root: &Path) -> bool {
    let ok_ext = path.extension().is_some_and(|e| e.eq_ignore_ascii_case(EXT));
    match (path.canonicalize(), root.canonicalize()) {
        (Ok(p), Ok(r)) => ok_ext && p.starts_with(r),
        _ => false,
    }
}

fn entry(path: &Path) -> Option<ProjectEntry> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64;
    let mut zip = ZipArchive::new(File::open(path).ok()?).ok()?;
    let files = zip.file_names().filter(|n| n.starts_with("media/")).count();
    let mut json = String::new();
    zip.by_name(STATE).ok()?.read_to_string(&mut json).ok()?;
    let v: serde_json::Value = serde_json::from_str(&json).ok()?;
    let name = v["name"].as_str().map(str::to_string).unwrap_or_else(|| {
        path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
    });
    Some(ProjectEntry {
        path: path.to_string_lossy().into_owned(),
        name,
        bytes: meta.len(),
        modified,
        duration: v["duration"].as_f64().unwrap_or(0.0),
        files,
    })
}

pub fn list(save_folder: &Path) -> Vec<ProjectEntry> {
    let Ok(rd) = std::fs::read_dir(dir(save_folder)) else { return Vec::new() };
    let mut out: Vec<ProjectEntry> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case(EXT)))
        .filter_map(|p| entry(&p))
        .collect();
    out.sort_by(|a, b| b.modified.cmp(&a.modified));
    out
}

/// Unpacks a bundle. File 0 (the main clip) goes beside the bundle in a folder of its own;
/// the rest go to `media_dir`, where the editor expects added media to live.
pub fn open(path: &Path, save_folder: &Path, media_dir: &Path, stamp: u128) -> Result<OpenedProject, String> {
    let root = dir(save_folder);
    if !is_bundle(path, &root) {
        return Err("that isn't one of your Archy projects".into());
    }
    let mut zip = ZipArchive::new(File::open(path).map_err(|e| e.to_string())?).map_err(|_| "that project file is damaged".to_string())?;
    let mut state = String::new();
    zip.by_name(STATE).map_err(|_| "that project file is damaged".to_string())?.read_to_string(&mut state).map_err(|e| e.to_string())?;
    let stem = path.file_stem().map(|s| clean(&s.to_string_lossy())).unwrap_or_else(|| "project".into());
    let main_dir = root.join(format!("{stem} files"));
    std::fs::create_dir_all(&main_dir).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(media_dir).map_err(|e| e.to_string())?;

    // Entry "media/<i>_<leaf>": the index decides the order; the leaf is cleaned again, never trusted.
    let mut found: Vec<(usize, usize, String)> = Vec::new();
    for idx in 0..zip.len() {
        let name = zip.by_index(idx).map_err(|e| e.to_string())?.name().to_string();
        let Some(rest) = name.strip_prefix("media/") else { continue };
        let Some((n, leaf)) = rest.split_once('_') else { continue };
        let Ok(n) = n.parse::<usize>() else { continue };
        found.push((n, idx, clean(leaf)));
    }
    found.sort();
    let mut files = Vec::with_capacity(found.len());
    for (k, (_, idx, leaf)) in found.iter().enumerate() {
        let dest = if k == 0 {
            main_dir.join(leaf)
        } else {
            let ext = Path::new(leaf).extension().map(|e| e.to_string_lossy().to_ascii_lowercase())
                .filter(|e| e.len() <= 5 && e.chars().all(|c| c.is_ascii_alphanumeric()))
                .unwrap_or_else(|| "bin".into());
            media_dir.join(format!("{}.{ext}", stamp + k as u128))
        };
        let mut f = zip.by_index(*idx).map_err(|e| e.to_string())?;
        let mut out = File::create(&dest).map_err(|e| e.to_string())?;
        std::io::copy(&mut f, &mut out).map_err(|e| e.to_string())?;
        files.push(dest.to_string_lossy().into_owned());
    }
    if files.is_empty() {
        return Err("that project has no clip inside".into());
    }
    Ok(OpenedProject { state, files })
}

/// Stores a bundle someone sent you (raw bytes) in the Projects folder, after checking it reads.
pub fn import(save_folder: &Path, name: &str, bytes: &[u8]) -> Result<ProjectEntry, String> {
    let root = dir(save_folder);
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let stem = Path::new(name).file_stem().map(|s| clean(&s.to_string_lossy())).unwrap_or_else(|| "Project".into());
    let target = unique(&root, &stem);
    std::fs::write(&target, bytes).map_err(|e| e.to_string())?;
    match entry(&target) {
        Some(e) => Ok(e),
        None => {
            let _ = std::fs::remove_file(&target);
            Err(format!("{name} isn't an Archy project"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("archy-proj-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn save_list_open_round_trip() {
        let root = scratch("rt");
        let (a, b) = (root.join("clip.mp4"), root.join("sfx.mp3"));
        std::fs::write(&a, b"MAIN").unwrap();
        std::fs::write(&b, b"SOUND").unwrap();
        let state = r#"{"name":"My edit","duration":12.5}"#;
        let e = save(&root, "My edit", state, &[a.to_string_lossy().into(), b.to_string_lossy().into()], None).unwrap();
        assert_eq!((e.name.as_str(), e.files, e.duration), ("My edit", 2, 12.5));
        assert_eq!(list(&root).len(), 1);
        let media = root.join("media");
        let o = open(Path::new(&e.path), &root, &media, 100).unwrap();
        assert_eq!(o.state, state);
        assert_eq!(std::fs::read(&o.files[0]).unwrap(), b"MAIN");
        assert_eq!(std::fs::read(&o.files[1]).unwrap(), b"SOUND");
        // Saving the same name again keeps both; replacing overwrites.
        let e2 = save(&root, "My edit", state, &[a.to_string_lossy().into()], None).unwrap();
        assert_ne!(e2.path, e.path);
        let e3 = save(&root, "My edit", state, &[a.to_string_lossy().into()], Some(&e.path)).unwrap();
        assert_eq!((e3.path, e3.files), (e.path.clone(), 1));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_foreign_and_damaged_files() {
        let root = scratch("bad");
        let outside = root.join("x.archyproj");
        std::fs::write(&outside, b"nope").unwrap();
        assert!(open(&outside, &root, &root.join("m"), 1).is_err());
        assert!(import(&root, "junk.archyproj", b"not a zip").is_err());
        assert!(list(&root).is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_source_aborts_without_leaving_a_file() {
        let root = scratch("miss");
        assert!(save(&root, "Gone", "{}", &[root.join("nope.mp4").to_string_lossy().into()], None).is_err());
        assert!(list(&root).is_empty());
        assert!(std::fs::read_dir(dir(&root)).unwrap().next().is_none());
        let _ = std::fs::remove_dir_all(&root);
    }
}
