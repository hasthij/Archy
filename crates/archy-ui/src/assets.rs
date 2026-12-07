//! Editing Assets: a library of memes, GIFs, images, sounds and videos kept in
//! one folder called "Editing Assets", wherever the user wants it. The editor
//! (and the Projects page) browse it, preview it, and add from it.
//!
//! Categories are plain sub-folders (one level) so they show up in Explorer too.
//! Tags live in `.tags.json` inside the library, keyed by the file's path
//! relative to the library, so moving the library carries them along.
//!
//! Every path the window sends back is checked to be inside that folder before
//! anything is renamed, moved or deleted.

use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard};

/// Tag changes are read-modify-write on one file; commands run on several threads, so one at a time.
static TAGS_LOCK: Mutex<()> = Mutex::new(());
fn tags_guard() -> MutexGuard<'static, ()> {
    TAGS_LOCK.lock().unwrap_or_else(|p| p.into_inner())
}
use std::path::{Path, PathBuf};

use serde::Serialize;

/// The folder's name, always (the user picks only where it lives).
pub const FOLDER_NAME: &str = "Editing Assets";
const TAGS_FILE: &str = ".tags.json";
const MAX_TAGS: usize = 20;
const MAX_TAG_LEN: usize = 30;
const MAX_CATEGORY_LEN: usize = 40;

/// One file in the library.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Asset {
    pub name: String,
    pub path: String,
    /// "video", "gif", "image" or "audio".
    pub kind: String,
    pub bytes: u64,
    /// Seconds since 1970.
    pub modified: u64,
    /// The category (sub-folder) it is in; empty for none.
    pub category: String,
    pub tags: Vec<String>,
}

/// Where the library lives and whether the user moved it.
#[derive(Serialize, Debug)]
pub struct AssetsInfo {
    pub path: String,
    pub custom: bool,
}

/// What a file is, from its extension (`None`: not something the editor can use).
pub fn kind_of(name: &str) -> Option<&'static str> {
    let ext = Path::new(name).extension()?.to_string_lossy().to_ascii_lowercase();
    Some(match ext.as_str() {
        "mp4" | "mov" | "mkv" | "webm" | "m4v" | "avi" => "video",
        "gif" => "gif",
        "png" | "jpg" | "jpeg" | "webp" | "bmp" => "image",
        "mp3" | "wav" | "m4a" | "aac" | "ogg" | "oga" | "opus" | "flac" | "wma" | "aif" | "aiff" => "audio",
        _ => return None,
    })
}

fn config_file() -> PathBuf {
    archy_core::settings::app_dir().join("assets_folder.txt")
}

/// The folder the user chose (the library itself, already named "Editing Assets").
fn configured() -> Option<PathBuf> {
    let t = std::fs::read_to_string(config_file()).ok()?;
    let t = t.trim();
    (!t.is_empty()).then(|| PathBuf::from(t))
}

fn io(e: &std::io::Error) -> String {
    crate::projects::io_text(e)
}

/// The library folder: the chosen one, else "Editing Assets" inside the clips folder. Created if missing.
pub fn root(save_folder: &Path) -> Result<PathBuf, String> {
    let dir = configured().unwrap_or_else(|| save_folder.join(FOLDER_NAME));
    std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't open the Editing Assets folder ({}): {}", dir.display(), io(&e)))?;
    Ok(dir)
}

pub fn info(save_folder: &Path) -> Result<AssetsInfo, String> {
    let dir = root(save_folder)?;
    Ok(AssetsInfo { path: dir.to_string_lossy().into_owned(), custom: configured().is_some() })
}

/// The library folder that goes inside `parent` ("Editing Assets", unless `parent` already is one).
fn inside(parent: &Path) -> PathBuf {
    if parent.file_name().is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case(FOLDER_NAME)) {
        parent.to_path_buf()
    } else {
        parent.join(FOLDER_NAME)
    }
}

// ---- tags -----------------------------------------------------------------

type TagMap = BTreeMap<String, Vec<String>>;

fn load_tags(dir: &Path) -> TagMap {
    let read = |p: PathBuf| std::fs::read(p).ok().and_then(|b| serde_json::from_slice::<TagMap>(&b).ok());
    read(dir.join(TAGS_FILE)).or_else(|| read(dir.join(format!("{TAGS_FILE}.bak")))).unwrap_or_default()
}

fn save_tags(dir: &Path, map: &TagMap) -> Result<(), String> {
    let file = dir.join(TAGS_FILE);
    let part = dir.join(format!("{TAGS_FILE}.partial"));
    let bytes = serde_json::to_vec_pretty(map).map_err(|e| e.to_string())?;
    std::fs::write(&part, bytes).map_err(|e| format!("Couldn't save tags: {}", io(&e)))?;
    // The .bak is only ever a copy of a file that parsed.
    if std::fs::read(&file).ok().and_then(|b| serde_json::from_slice::<TagMap>(&b).ok()).is_some() {
        let _ = std::fs::copy(&file, dir.join(format!("{TAGS_FILE}.bak")));
    }
    std::fs::rename(&part, &file).map_err(|e| format!("Couldn't save tags: {}", io(&e)))
}

/// A tag as stored: trimmed, lower-case, no commas or hash marks, not too long.
pub fn clean_tag(t: &str) -> String {
    let s: String = t.chars().filter(|c| !c.is_control() && *c != ',' && *c != '#').collect();
    s.trim().to_lowercase().chars().take(MAX_TAG_LEN).collect::<String>().trim().to_string()
}

fn clean_tags(tags: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for t in tags.iter().map(|t| clean_tag(t)) {
        if !t.is_empty() && !out.contains(&t) && out.len() < MAX_TAGS {
            out.push(t);
        }
    }
    out
}

/// The tag key of a library file: its path from the library, with `/`.
fn key_of(dir: &Path, path: &Path) -> String {
    path.strip_prefix(dir).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default()
}

/// Replaces a file's tags.
pub fn set_tags(dir: &Path, path: &str, tags: &[String]) -> Result<Vec<String>, String> {
    let p = inside_root(dir, path)?;
    let tags = clean_tags(tags);
    let _g = tags_guard();
    let mut map = load_tags(dir);
    if tags.is_empty() {
        map.remove(&key_of(dir, &p));
    } else {
        map.insert(key_of(dir, &p), tags.clone());
    }
    save_tags(dir, &map)?;
    Ok(tags)
}

/// Carries a file's tags to its new place (or drops them when `to` is `None`).
fn move_tags(dir: &Path, from: &Path, to: Option<&Path>) {
    let _g = tags_guard();
    let mut map = load_tags(dir);
    if let Some(t) = map.remove(&key_of(dir, from)) {
        if let Some(to) = to {
            map.insert(key_of(dir, to), t);
        }
        let _ = save_tags(dir, &map);
    }
}

// ---- listing --------------------------------------------------------------

/// The category folders (not dot-folders), A to Z.
pub fn categories(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.metadata().is_ok_and(|m| m.is_dir()))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.'))
        .collect();
    out.sort_by_key(|n| n.to_lowercase());
    out
}

fn files_in(dir: &Path, root: &Path, category: &str, tags: &TagMap, out: &mut Vec<Asset>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Some(meta) = e.metadata().ok().filter(|m| m.is_file()) else { continue };
        let name = e.file_name().to_string_lossy().into_owned();
        let Some(kind) = kind_of(&name).filter(|_| !name.contains(".partial.")) else { continue };
        let path = e.path();
        out.push(Asset {
            tags: tags.get(&key_of(root, &path)).cloned().unwrap_or_default(),
            path: path.to_string_lossy().into_owned(),
            kind: kind.into(),
            bytes: meta.len(),
            modified: meta.modified().ok().and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0),
            category: category.into(),
            name,
        });
    }
}

/// Every library file (the folder itself and each category), newest first.
pub fn list(dir: &Path) -> Vec<Asset> {
    let tags = load_tags(dir);
    let mut out = Vec::new();
    files_in(dir, dir, "", &tags, &mut out);
    for c in categories(dir) {
        files_in(&dir.join(&c), dir, &c, &tags, &mut out);
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    out
}

fn find(dir: &Path, path: &Path) -> Result<Asset, String> {
    list(dir).into_iter().find(|a| Path::new(&a.path) == path).ok_or_else(|| "That file is gone.".to_string())
}

// ---- naming and safety ----------------------------------------------------

/// Strips what Windows doesn't allow in a file name.
pub fn clean_name(name: &str) -> String {
    let n: String = name.chars().filter(|c| !r#"\/:*?"<>|"#.contains(*c) && !c.is_control()).collect();
    let n = n.trim().trim_matches('.').trim().to_string();
    let stem = n.split('.').next().unwrap_or("").trim_end().to_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4 && stem.ends_with(|c: char| c.is_ascii_digit() && c != '0'));
    if reserved { format!("_{n}") } else { n }
}

/// A name that is free in `dir`: "meme.gif", then "meme (2).gif", ...
pub fn unique(dir: &Path, name: &str) -> PathBuf {
    let p = Path::new(name);
    let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (1..)
        .map(|n| if n == 1 { dir.join(format!("{stem}{ext}")) } else { dir.join(format!("{stem} ({n}){ext}")) })
        .find(|c| !c.exists())
        .expect("endless names")
}

/// `path` as a file inside the library, or an error.
pub fn inside_root(dir: &Path, path: &str) -> Result<PathBuf, String> {
    let root = dir.canonicalize().map_err(|e| e.to_string())?;
    let p = PathBuf::from(path);
    let gone = || "That file is no longer in Editing Assets.".to_string();
    match p.canonicalize() {
        Ok(c) if c.starts_with(&root) && c.is_file() => {}
        _ => return Err(gone()),
    }
    // Hand back the library's own spelling of the path (never `..`, forward slashes or another case), and only for listed media:
    // the Recycle Bin, tag keys and Explorer all rely on it, and the tag store and hidden files stay out of reach.
    let norm = |s: &str| s.replace('/', "\\").to_lowercase();
    let want = norm(path);
    list(dir).into_iter().find(|a| norm(&a.path) == want).map(|a| PathBuf::from(a.path)).ok_or_else(gone)
}

/// The folder for a category inside the library ("" is the library itself). It must already exist.
fn category_dir(dir: &Path, category: &str) -> Result<PathBuf, String> {
    if category.is_empty() {
        return Ok(dir.to_path_buf());
    }
    let p = dir.join(category);
    let real_dir = std::fs::symlink_metadata(&p).map(|m| m.is_dir() && !m.file_type().is_symlink()).unwrap_or(false);   // a junction or link could lead out of the library
    if clean_name(category) != category || category.starts_with('.') || !real_dir {
        return Err(format!("There is no category called {category}."));
    }
    Ok(p)
}

/// Where a half-uploaded file waits.
pub fn incoming(name: &str) -> PathBuf {
    std::env::temp_dir().join("Archy").join("asset-incoming").join(clean_name(name))
}

/// Puts a finished upload (or any file) into the library under a free name.
pub fn adopt(dir: &Path, from: &Path, name: &str, category: &str, copy: bool) -> Result<Asset, String> {
    let name = clean_name(name);
    if kind_of(&name).is_none() {
        return Err(format!("{name} isn't an image, GIF, sound or video the editor can use."));
    }
    let target = category_dir(dir, category)?;
    let dest = unique(&target, &name);
    if copy || std::fs::rename(from, &dest).is_err() {
        std::fs::copy(from, &dest).map_err(|e| format!("Couldn't add {name}: {}", io(&e)))?;
        if !copy {
            let _ = std::fs::remove_file(from);
        }
    }
    find(dir, &dest)
}

/// Renames a library file. The extension stays (a rename can't turn a sound into an image).
pub fn rename(dir: &Path, path: &str, new_name: &str) -> Result<Asset, String> {
    let src = inside_root(dir, path)?;
    let ext = src.extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_default();
    let mut stem = clean_name(new_name);
    let typed_ext = Path::new(&stem).extension().map(|e| e.to_string_lossy().to_ascii_lowercase());
    if typed_ext.as_deref() == Some(ext.to_ascii_lowercase().as_str()) {
        stem = Path::new(&stem).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    }
    if stem.is_empty() {
        return Err("Type a name first.".into());
    }
    let dest = src.with_file_name(format!("{stem}.{ext}"));
    if dest == src {
        return find(dir, &src);
    }
    if dest.exists() {
        return Err(format!("There is already a file called {stem}.{ext}."));
    }
    std::fs::rename(&src, &dest).map_err(|e| format!("Couldn't rename it: {}", io(&e)))?;
    move_tags(dir, &src, Some(&dest));
    find(dir, &dest)
}

/// Deletes (to the Recycle Bin) a library file and forgets its tags.
pub fn remove(dir: &Path, path: &str) -> Result<(), String> {
    let p = inside_root(dir, path)?;
    archy_core::files::recycle(&p).map_err(|e| format!("Couldn't delete it: {e}"))?;
    move_tags(dir, &p, None);
    Ok(())
}

/// Moves a file into a category ("" = no category).
pub fn move_asset(dir: &Path, path: &str, category: &str) -> Result<Asset, String> {
    let src = inside_root(dir, path)?;
    let target = category_dir(dir, category)?;
    if src.parent().and_then(|p| p.canonicalize().ok()) == target.canonicalize().ok() {
        return find(dir, &src);
    }
    let name = src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let dest = unique(&target, &name);
    move_file(&src, &dest)?;
    move_tags(dir, &src, Some(&dest));
    find(dir, &dest)
}

// ---- categories -----------------------------------------------------------

fn clean_category(name: &str) -> Result<String, String> {
    let c = clean_name(name);
    if c.is_empty() {
        return Err("Type a category name first.".into());
    }
    if c.starts_with('.') || c.chars().count() > MAX_CATEGORY_LEN {
        return Err("Pick a shorter name that doesn't start with a dot.".into());
    }
    Ok(c)
}

pub fn make_category(dir: &Path, name: &str) -> Result<String, String> {
    let c = clean_category(name)?;
    let p = dir.join(&c);
    if p.exists() {
        return Err(format!("There is already a category called {c}."));
    }
    std::fs::create_dir(&p).map_err(|e| format!("Couldn't create {c}: {}", io(&e)))?;
    Ok(c)
}

/// Renames a category; the tags of the files in it follow.
pub fn rename_category(dir: &Path, from: &str, to: &str) -> Result<String, String> {
    if from.is_empty() {
        return Err("That isn't a category.".into());
    }
    let src = category_dir(dir, from)?;
    let c = clean_category(to)?;
    if c == from {
        return Ok(c);
    }
    let dest = dir.join(&c);
    if dest.exists() && !c.eq_ignore_ascii_case(from) {
        return Err(format!("There is already a category called {c}."));
    }
    std::fs::rename(&src, &dest).map_err(|e| format!("Couldn't rename it: {}", io(&e)))?;
    let _g = tags_guard();
    let mut map = load_tags(dir);
    let old = format!("{from}/");
    let moved: Vec<(String, Vec<String>)> = map.iter().filter(|(k, _)| k.starts_with(&old)).map(|(k, v)| (k.clone(), v.clone())).collect();
    for (k, v) in moved {
        map.remove(&k);
        map.insert(format!("{c}/{}", &k[old.len()..]), v);
    }
    save_tags(dir, &map)?;
    Ok(c)
}

/// Removes a category; its files go back to the library's top level (never deleted).
pub fn delete_category(dir: &Path, name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("That isn't a category.".into());
    }
    let src = category_dir(dir, name)?;
    let _g = tags_guard();
    let mut map = load_tags(dir);
    for e in std::fs::read_dir(&src).map_err(|e| io(&e))?.flatten() {
        let from = e.path();
        if !from.is_file() {
            continue;
        }
        let to = unique(dir, &e.file_name().to_string_lossy());
        move_file(&from, &to)?;
        if let Some(t) = map.remove(&key_of(dir, &from)) {
            map.insert(key_of(dir, &to), t);
        }
    }
    save_tags(dir, &map)?;
    // Only an empty folder goes; anything unexpected left inside keeps the folder.
    std::fs::remove_dir(&src).map_err(|_| "The category still has other files in it, so the folder was kept.".to_string())
}

// ---- moving the library ---------------------------------------------------

fn move_file(from: &Path, to: &Path) -> Result<(), String> {
    // A rename is instant on one drive; across drives it is a copy, and the original goes only once the copy is whole.
    if std::fs::rename(from, to).is_err() {
        std::fs::copy(from, to).map_err(|e| format!("Couldn't move {}: {}", from.display(), io(&e)))?;
        let _ = std::fs::remove_file(from);
    }
    Ok(())
}

/// Carries every file, category and tag from library `from` into library `to`.
fn move_library(from: &Path, to: &Path) -> Result<(), String> {
    let _g = tags_guard();
    std::fs::create_dir_all(to).map_err(|e| format!("Couldn't create {}: {}", to.display(), io(&e)))?;
    let mut tags = load_tags(to);
    let old_tags = load_tags(from);
    for cat in categories(from) {
        std::fs::create_dir_all(to.join(&cat)).map_err(|e| io(&e))?;
    }
    for a in list(from) {
        let src = PathBuf::from(&a.path);
        let target = if a.category.is_empty() { to.to_path_buf() } else { to.join(&a.category) };
        let dest = unique(&target, &a.name);
        move_file(&src, &dest)?;
        if let Some(t) = old_tags.get(&key_of(from, &src)) {
            tags.insert(key_of(to, &dest), t.clone());
        }
    }
    save_tags(to, &tags)?;
    for cat in categories(from) {
        let _ = std::fs::remove_dir(from.join(&cat));
    }
    let _ = std::fs::remove_file(from.join(TAGS_FILE));
    let _ = std::fs::remove_file(from.join(format!("{TAGS_FILE}.bak")));
    Ok(())
}

/// Moves the library to a new place (a folder the user picked). Returns the new library folder.
pub fn move_to(parent: &Path, save_folder: &Path) -> Result<PathBuf, String> {
    let from = root(save_folder)?;
    let ps = parent.to_string_lossy();
    if !parent.is_absolute() || ps.starts_with("\\\\") || !parent.is_dir() {
        return Err("Pick a normal folder on this PC (not a network address).".into());
    }
    let to = inside(parent);
    let (fc, pc) = (from.canonicalize().map_err(|e| e.to_string())?, parent.canonicalize().map_err(|e| e.to_string())?);
    if pc != fc && pc.starts_with(&fc) {
        return Err("That folder is inside the library itself. Pick a folder outside Editing Assets.".into());
    }
    std::fs::create_dir_all(&to).map_err(|e| format!("Couldn't create {}: {}", to.display(), io(&e)))?;
    let same = from.canonicalize().ok().zip(to.canonicalize().ok()).is_some_and(|(a, b)| a == b);
    if !same {
        move_library(&from, &to)?;
    }
    std::fs::write(config_file(), to.to_string_lossy().as_bytes()).map_err(|e| e.to_string())?;
    Ok(to)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("archy-assets-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn s(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn paths_are_checked_and_handed_back_in_the_librarys_own_form() {
        let d = scratch("inside");
        std::fs::write(d.join("a.gif"), b"g").unwrap();
        std::fs::write(d.join(TAGS_FILE), b"{}").unwrap();
        let odd = format!("{}/a.gif", d.to_string_lossy());
        assert_eq!(inside_root(&d, &odd).unwrap(), d.join("a.gif"));
        assert!(inside_root(&d, &s(&d.join(TAGS_FILE))).is_err(), "the tag store is not an asset");
        assert!(inside_root(&d, &s(&d.join("..").join("x.gif"))).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn windows_device_names_and_outside_folders_are_refused() {
        assert_eq!(clean_name("nul.png"), "_nul.png");
        assert_eq!(clean_name("COM1"), "_COM1");
        assert_eq!(clean_name("com0.png"), "com0.png");
        assert_eq!(clean_name("console.png"), "console.png");
        let d = scratch("refuse");
        let lib = root(&d).unwrap();
        std::fs::create_dir_all(lib.join("Memes")).unwrap();
        assert!(move_to(&lib.join("Memes"), &d).is_err(), "not into its own category");
        assert!(move_to(Path::new("relative"), &d).is_err());
        assert!(move_to(Path::new(r"\host\share"), &d).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn kinds_come_from_the_extension() {
        assert_eq!(kind_of("Meme.GIF"), Some("gif"));
        assert_eq!(kind_of("a.mp4"), Some("video"));
        assert_eq!(kind_of("a.flac"), Some("audio"));
        assert_eq!(kind_of("a.JPG"), Some("image"));
        assert_eq!(kind_of("notes.txt"), None);
        assert_eq!(kind_of("noext"), None);
    }

    #[test]
    fn the_library_folder_is_always_named_editing_assets() {
        assert_eq!(inside(Path::new("D:\\Stuff")), Path::new("D:\\Stuff").join(FOLDER_NAME));
        assert_eq!(inside(Path::new("D:\\Stuff\\editing assets")), Path::new("D:\\Stuff\\editing assets"));
    }

    #[test]
    fn names_lose_what_windows_forbids_and_stay_unique() {
        assert_eq!(clean_name(" a/b:c*?.gif "), "abc.gif");
        let d = scratch("unique");
        std::fs::write(d.join("meme.gif"), b"x").unwrap();
        assert_eq!(unique(&d, "meme.gif"), d.join("meme (2).gif"));
        assert_eq!(unique(&d, "other.gif"), d.join("other.gif"));
    }

    #[test]
    fn tags_are_cleaned_and_limited() {
        assert_eq!(clean_tag("  #Funny, Meme "), "funny meme");
        let many: Vec<String> = (0..40).map(|n| format!("t{n}")).collect();
        assert_eq!(clean_tags(&many).len(), MAX_TAGS);
        assert_eq!(clean_tags(&["a".into(), "A".into(), " ".into()]), vec!["a".to_string()]);
    }

    #[test]
    fn list_shows_usable_files_in_the_folder_and_its_categories() {
        let d = scratch("list");
        std::fs::write(d.join("a.gif"), b"1").unwrap();
        std::fs::write(d.join("b.txt"), b"1").unwrap();
        std::fs::write(d.join("c.partial.mp4"), b"1").unwrap();
        std::fs::create_dir_all(d.join("Memes")).unwrap();
        std::fs::write(d.join("Memes").join("m.png"), b"1").unwrap();
        std::fs::create_dir_all(d.join(".hidden")).unwrap();
        std::fs::write(d.join(".hidden").join("h.png"), b"1").unwrap();
        let mut got: Vec<(String, String)> = list(&d).into_iter().map(|a| (a.name, a.category)).collect();
        got.sort();
        assert_eq!(got, vec![("a.gif".into(), "".into()), ("m.png".into(), "Memes".into())]);
        assert_eq!(categories(&d), vec!["Memes".to_string()]);
    }

    #[test]
    fn adopt_keeps_the_original_when_asked_and_refuses_other_files() {
        let d = scratch("adopt");
        let lib = d.join("lib");
        std::fs::create_dir_all(lib.join("Sounds")).unwrap();
        let src = d.join("in.mp3");
        std::fs::write(&src, b"sound").unwrap();
        let a = adopt(&lib, &src, "in.mp3", "", true).unwrap();
        assert!(src.exists() && a.bytes == 5 && a.kind == "audio");
        let b = adopt(&lib, &src, "in.mp3", "Sounds", false).unwrap();
        assert!(!src.exists());
        assert_eq!((b.name.as_str(), b.category.as_str()), ("in.mp3", "Sounds"));
        let bad = d.join("x.exe");
        std::fs::write(&bad, b"x").unwrap();
        assert!(adopt(&lib, &bad, "x.exe", "", true).is_err());
        assert!(adopt(&lib, &bad, "x.mp3", "Nope", true).is_err(), "unknown category");
        assert!(adopt(&lib, &bad, "x.mp3", "../x", true).is_err(), "no escaping the library");
    }

    #[test]
    fn rename_keeps_the_extension_refuses_clashes_and_outsiders_and_keeps_tags() {
        let d = scratch("rename");
        std::fs::write(d.join("one.png"), b"1").unwrap();
        std::fs::write(d.join("two.png"), b"2").unwrap();
        let one = s(&d.join("one.png"));
        set_tags(&d, &one, &["doge".into()]).unwrap();
        let a = rename(&d, &one, "doge.png").unwrap();
        assert_eq!((a.name.as_str(), a.tags.clone()), ("doge.png", vec!["doge".to_string()]));
        let doge = s(&d.join("doge.png"));
        assert!(rename(&d, &doge, "two").is_err(), "a clash is refused");
        assert!(rename(&d, &doge, "  ").is_err());
        assert_eq!(rename(&d, &doge, "cat.gif").unwrap().name, "cat.gif.png");
        let outside = scratch("outside").join("x.png");
        std::fs::write(&outside, b"1").unwrap();
        assert!(rename(&d, &s(&outside), "y").is_err());
        assert!(inside_root(&d, &s(&d)).is_err(), "the folder itself is not a file in it");
    }

    #[test]
    fn categories_move_files_and_their_tags() {
        let d = scratch("cats");
        std::fs::write(d.join("a.gif"), b"1").unwrap();
        let a = s(&d.join("a.gif"));
        set_tags(&d, &a, &["lol".into()]).unwrap();
        assert_eq!(make_category(&d, "Memes").unwrap(), "Memes");
        assert!(make_category(&d, "Memes").is_err());
        assert!(make_category(&d, "  ").is_err());
        let m = move_asset(&d, &a, "Memes").unwrap();
        assert_eq!((m.category.as_str(), m.tags.clone()), ("Memes", vec!["lol".to_string()]));
        assert_eq!(rename_category(&d, "Memes", "Funny").unwrap(), "Funny");
        let l = list(&d);
        assert_eq!((l[0].category.as_str(), l[0].tags.clone()), ("Funny", vec!["lol".to_string()]));
        delete_category(&d, "Funny").unwrap();
        let l = list(&d);
        assert_eq!((l[0].category.as_str(), l[0].tags.clone()), ("", vec!["lol".to_string()]), "files survive, tags follow");
        assert!(categories(&d).is_empty());
        assert!(delete_category(&d, "").is_err());
    }

    #[test]
    fn a_damaged_tags_file_falls_back_to_the_backup_or_nothing() {
        let d = scratch("tagsbak");
        std::fs::write(d.join("a.gif"), b"1").unwrap();
        let a = s(&d.join("a.gif"));
        set_tags(&d, &a, &["one".into()]).unwrap();
        set_tags(&d, &a, &["one".into(), "two".into()]).unwrap();
        std::fs::write(d.join(TAGS_FILE), b"{ broken").unwrap();
        assert_eq!(list(&d)[0].tags, vec!["one".to_string()], "the .bak holds the last good copy");
        std::fs::write(d.join(format!("{TAGS_FILE}.bak")), b"junk").unwrap();
        assert!(list(&d)[0].tags.is_empty(), "still lists the file");
    }

    #[test]
    fn moving_the_library_carries_files_categories_and_tags() {
        let d = scratch("moveto");
        let from = d.join("a").join(FOLDER_NAME);
        let to = d.join("b").join(FOLDER_NAME);
        std::fs::create_dir_all(to.parent().unwrap()).unwrap();
        std::fs::create_dir_all(from.join("Memes")).unwrap();
        std::fs::create_dir_all(from.join("Empty")).unwrap();
        std::fs::write(from.join("Memes").join("m.png"), b"1").unwrap();
        std::fs::write(from.join("top.mp3"), b"2").unwrap();
        set_tags(&from, &s(&from.join("Memes").join("m.png")), &["cat".into()]).unwrap();
        move_library(&from, &to).unwrap();
        let mut got: Vec<(String, String, Vec<String>)> = list(&to).into_iter().map(|a| (a.name, a.category, a.tags)).collect();
        got.sort();
        assert_eq!(got, vec![("m.png".into(), "Memes".into(), vec!["cat".to_string()]), ("top.mp3".into(), "".into(), vec![])]);
        assert_eq!(categories(&to), vec!["Empty".to_string(), "Memes".to_string()], "empty categories come along");
        assert!(list(&from).is_empty());
    }
}
