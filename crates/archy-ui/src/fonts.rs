//! Fonts the user added: .ttf / .otf files copied into the app's own `fonts` folder, so they keep working when the
//! original is moved or deleted. The window loads them from here; nothing is installed into Windows.
//!
//! The files come from anywhere, so each one is checked here before it is kept, and again by the browser engine's own
//! font sanitiser when it loads. Names from the window are only ever looked up in the folder's listing, never joined to a path.

use std::path::{Path, PathBuf};

use serde::Serialize;

/// Largest font file kept (big CJK fonts are around 20 MB).
pub const MAX_BYTES: usize = 32 * 1024 * 1024;
/// Most fonts kept: every one is loaded when the editor opens.
const MAX_FONTS: usize = 60;
/// Most room all added fonts may take together (they are all held in memory while the editor is open).
const MAX_TOTAL: u64 = 256 * 1024 * 1024;
/// Most tables a real font has (about 30 at most); a file claiming thousands would only waste time.
const MAX_TABLES: u16 = 64;
const MAX_NAME: usize = 48;
const REGULAR: u16 = 400;

/// One added font.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct UserFont {
    /// File name in the fonts folder; what `read` and `remove` take.
    pub file: String,
    /// The font's own name, for lists.
    pub name: String,
    /// How heavy it is drawn (400 = regular, 700 = bold).
    pub weight: u16,
    /// Holds a whole range of weights.
    pub variable: bool,
}

pub fn dir() -> PathBuf {
    archy_core::settings::app_dir().join("fonts")
}

fn u16_at(b: &[u8], at: usize) -> Option<u16> {
    b.get(at..at.checked_add(2)?).map(|s| u16::from_be_bytes([s[0], s[1]]))
}

fn u32_at(b: &[u8], at: usize) -> Option<usize> {
    b.get(at..at.checked_add(4)?).map(|s| u32::from_be_bytes([s[0], s[1], s[2], s[3]]) as usize)
}

/// A table of the font, by its four-letter tag.
fn table<'a>(b: &'a [u8], tag: &[u8; 4]) -> Option<&'a [u8]> {
    let count = u16_at(b, 4)? as usize;
    (0..count).map(|i| 12 + i * 16).find(|&at| b.get(at..at + 4) == Some(&tag[..])).and_then(|at| {
        let (from, len) = (u32_at(b, at + 8)?, u32_at(b, at + 12)?);
        b.get(from..from.checked_add(len)?)
    })
}

/// The font's full name ("Bebas Neue Bold"), or its family name.
fn full_name(b: &[u8]) -> Option<String> {
    const FULL: u16 = 4;
    const FAMILY: u16 = 1;
    const WINDOWS: u16 = 3;
    let t = table(b, b"name")?;
    let (count, strings) = (u16_at(t, 2)? as usize, u16_at(t, 4)? as usize);
    let read = |want: u16| {
        (0..count).map(|i| 6 + i * 12).filter(|&r| u16_at(t, r + 6) == Some(want)).find_map(|r| {
            let (len, from) = (u16_at(t, r + 8)? as usize, strings + u16_at(t, r + 10)? as usize);
            let raw = t.get(from..from + len)?;
            let text = if u16_at(t, r)? == WINDOWS {
                String::from_utf16_lossy(&raw.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect::<Vec<_>>())
            } else {
                raw.iter().filter(|c| c.is_ascii()).map(|&c| c as char).collect()
            };
            let text = clean_name(&text);
            (!text.is_empty()).then_some(text)
        })
    };
    read(FULL).or_else(|| read(FAMILY))
}

/// Letters, digits, spaces, `-` and `_` only: safe in a file name and inside a quoted CSS font name.
fn clean_name(s: &str) -> String {
    let kept: String = s.chars().map(|c| if c.is_alphanumeric() || matches!(c, '-' | '_') { c } else { ' ' }).collect();
    let words = kept.split_whitespace().collect::<Vec<_>>().join(" ");
    words.chars().take(MAX_NAME).collect::<String>().trim().to_string()
}

/// Checks that `b` is a font Archy can draw with and reads what the list shows. `stem` names a font that has no name inside.
fn describe(b: &[u8], stem: &str) -> Result<(String, u16, bool), String> {
    let kind = b.get(..4).unwrap_or_default();
    if kind == b"ttcf" {
        return Err("This file holds several fonts in one (.ttc). Add a single .ttf or .otf font instead.".into());
    }
    if kind != [0, 1, 0, 0] && kind != b"OTTO" && kind != b"true" {
        return Err("This isn't a font Archy can use. Pick a .ttf or .otf file.".into());
    }
    // Every table the file promises has to be inside it (a half-finished download is not).
    let promised = u16_at(b, 4).unwrap_or(0);
    let whole = promised <= MAX_TABLES && (0..promised as usize).map(|i| b.get(12 + i * 16..16 + i * 16)).all(|t| t.and_then(|t| t.try_into().ok()).is_some_and(|t: &[u8; 4]| table(b, t).is_some()));
    if !whole || [b"cmap", b"head", b"hhea", b"hmtx", b"maxp"].iter().any(|t| table(b, t).is_none()) {
        return Err("This font file is damaged or incomplete. Try downloading it again.".into());
    }
    let weight = table(b, b"OS/2").and_then(|t| u16_at(t, 4)).filter(|w| (1..=1000).contains(w)).unwrap_or(REGULAR);
    let name = full_name(b).or_else(|| Some(clean_name(stem)).filter(|n| !n.is_empty())).unwrap_or_else(|| "My font".into());
    Ok((name, weight, table(b, b"fvar").is_some()))
}

fn io(e: &std::io::Error) -> String {
    crate::projects::io_text(e)
}

/// The font files in the folder.
fn files(dir: &Path) -> Vec<PathBuf> {
    let is_font = |p: &Path| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("ttf") || e.eq_ignore_ascii_case("otf"));
    let mut out: Vec<PathBuf> = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_file() && is_font(p)).collect();
    out.sort();
    out
}

fn user_font(path: &Path, b: &[u8]) -> Result<UserFont, String> {
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let (name, weight, variable) = describe(b, &stem)?;
    Ok(UserFont { file: path.file_name().unwrap_or_default().to_string_lossy().into_owned(), name, weight, variable })
}

/// Every added font that still reads as one, A to Z.
pub fn list(dir: &Path) -> Vec<UserFont> {
    let small = |p: &PathBuf| p.metadata().is_ok_and(|m| m.len() <= MAX_BYTES as u64);
    let mut out: Vec<UserFont> = files(dir).into_iter().filter(small).filter_map(|p| user_font(&p, &std::fs::read(&p).ok()?).ok()).collect();
    out.sort_by_key(|f| f.name.to_lowercase());
    out
}

/// Keeps a copy of a font. Adding the same file twice gives back the one already there.
pub fn add(dir: &Path, given: &str, bytes: &[u8]) -> Result<UserFont, String> {
    if bytes.len() > MAX_BYTES {
        return Err(format!("That font is too big (the limit is {} MB).", MAX_BYTES / (1024 * 1024)));
    }
    let stem = Path::new(given).file_stem().unwrap_or_default().to_string_lossy();
    let (name, ..) = describe(bytes, &stem)?;
    std::fs::create_dir_all(dir).map_err(|e| format!("Couldn't open the fonts folder: {}", io(&e)))?;
    let have = files(dir);
    let same = |p: &&PathBuf| p.metadata().is_ok_and(|m| m.len() == bytes.len() as u64) && std::fs::read(p).is_ok_and(|b| b == bytes);
    if let Some(p) = have.iter().find(same) {
        return user_font(p, bytes);
    }
    if have.len() >= MAX_FONTS {
        return Err(format!("You have {MAX_FONTS} fonts already. Remove one you don't use first."));
    }
    let used: u64 = have.iter().filter_map(|p| p.metadata().ok()).map(|m| m.len()).sum();
    if used + bytes.len() as u64 > MAX_TOTAL {
        return Err(format!("Your added fonts already take up nearly {} MB. Remove one you don't use first.", MAX_TOTAL / (1024 * 1024)));
    }
    let ext = if bytes.starts_with(b"OTTO") { "otf" } else { "ttf" };
    // One at a time: two adds of the same name must not pick the same free number.
    static ADDING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ADDING.lock().unwrap_or_else(|e| e.into_inner());
    // The leading word keeps names Windows reserves ("con", "nul") from being a whole file name.
    let path = (1..).map(|n| dir.join(if n == 1 { format!("font {name}.{ext}") } else { format!("font {name} {n}.{ext}") })).find(|p| !p.exists()).expect("a free number");
    let part = path.with_extension("partial");
    std::fs::write(&part, bytes).and_then(|()| std::fs::rename(&part, &path)).map_err(|e| {
        let _ = std::fs::remove_file(&part);
        format!("Couldn't save the font: {}", io(&e))
    })?;
    user_font(&path, bytes)
}

/// The added font called `file`, only if it really is in the folder.
fn find(dir: &Path, file: &str) -> Result<PathBuf, String> {
    files(dir).into_iter().find(|p| p.file_name().is_some_and(|n| n.to_string_lossy() == file)).ok_or_else(|| "That font isn't there any more.".into())
}

pub fn read(dir: &Path, file: &str) -> Result<Vec<u8>, String> {
    std::fs::read(find(dir, file)?).map_err(|e| format!("Couldn't open the font: {}", io(&e)))
}

pub fn remove(dir: &Path, file: &str) -> Result<(), String> {
    std::fs::remove_file(find(dir, file)?).map_err(|e| format!("Couldn't remove the font: {}", io(&e)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ANTON: &[u8] = include_bytes!("../ui/fonts/Anton.ttf");
    const MONTSERRAT: &[u8] = include_bytes!("../ui/fonts/Montserrat.ttf");

    fn temp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("archy-fonts-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn adds_lists_reads_and_removes_a_font() {
        let d = temp("round");
        assert!(list(&d).is_empty(), "no folder yet: no fonts");
        let a = add(&d, "whatever.ttf", ANTON).unwrap();
        assert!(a.name.starts_with("Anton"), "{}", a.name);
        assert!(!a.variable);
        assert_eq!(add(&d, "copy.ttf", ANTON).unwrap(), a, "the same file is kept once");
        assert!(add(&d, "m.ttf", MONTSERRAT).unwrap().variable);
        assert_eq!(list(&d).len(), 2);
        assert_eq!(read(&d, &a.file).unwrap(), ANTON);
        remove(&d, &a.file).unwrap();
        assert!(read(&d, &a.file).is_err());
        assert_eq!(list(&d).len(), 1);
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn refuses_what_is_not_a_font() {
        let d = temp("bad");
        assert!(add(&d, "x.ttf", b"").is_err());
        assert!(add(&d, "x.ttf", b"MZ\x90\x00 not a font").is_err());
        assert!(add(&d, "x.ttc", b"ttcf\0\x01\0\0").unwrap_err().contains("several fonts"));
        assert!(add(&d, "x.ttf", &ANTON[..ANTON.len() / 3]).is_err(), "cut short");
        assert!(add(&d, "x.ttf", &vec![0; MAX_BYTES + 1]).unwrap_err().contains("too big"));
        let mut many = ANTON.to_vec();
        many[4..6].copy_from_slice(&u16::MAX.to_be_bytes());
        assert!(add(&d, "x.ttf", &many).is_err(), "thousands of tables");
        assert!(!d.exists(), "nothing is written for a refused file");
    }

    #[test]
    fn added_fonts_have_a_total_limit() {
        let d = temp("total");
        std::fs::create_dir_all(&d).unwrap();
        std::fs::File::create(d.join("font big.ttf")).unwrap().set_len(MAX_TOTAL).unwrap();
        assert!(add(&d, "a.ttf", ANTON).unwrap_err().contains("already take up"));
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn broken_tables_never_panic() {
        for at in (0..ANTON.len().min(4096)).step_by(3) {
            let mut b = ANTON.to_vec();
            b[at] = 0xFF;
            b[at + 1] = 0xFF;
            let _ = describe(&b, "x");
        }
        for len in 0..600 {
            let _ = describe(&ANTON[..len], "x");
        }
    }

    #[test]
    fn only_files_in_the_folder_can_be_read_or_removed() {
        let d = temp("escape");
        add(&d, "a.ttf", ANTON).unwrap();
        let outside = d.with_extension("ttf");
        std::fs::write(&outside, ANTON).unwrap();
        let up = format!("../{}", outside.file_name().unwrap().to_string_lossy());
        assert!(read(&d, &up).is_err());
        assert!(remove(&d, &up).is_err());
        assert!(remove(&d, &outside.to_string_lossy()).is_err());
        assert!(outside.exists());
        std::fs::remove_file(&outside).unwrap();
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn names_are_safe_for_files_and_css() {
        assert_eq!(clean_name("../..\\ev\"il;}<b>"), "ev il b");
        assert_eq!(clean_name("  Noto  Sans-JP_2 "), "Noto Sans-JP_2");
        assert_eq!(clean_name(&"a".repeat(200)).len(), MAX_NAME);
    }
}
