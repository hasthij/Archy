//! Clip editor: trim, per-track volume, text and images, and export as MP4 or GIF
//! (saved next to the clip, or put on the clipboard).
//!
//! FFmpeg does the work. The installer downloads it into `<install>\ffmpeg`
//! (`tools\ffmpeg` when running from the project). Only the Archy window uses it;
//! the recorder never does. Text and images are drawn by the window on a canvas and
//! arrive here as transparent PNGs, so what you see is exactly what's exported.

use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

/// An export is running (the window refuses to close meanwhile).
pub static BUSY: AtomicBool = AtomicBool::new(false);
/// The editor holds changes that are not saved yet (the page keeps this current).
/// Closing the window then asks the page to save first.
pub static DIRTY: AtomicBool = AtomicBool::new(false);
/// Set by "Cancel export"; the running export stops and leaves nothing behind.
pub static CANCEL: AtomicBool = AtomicBool::new(false);

/// Clears BUSY however the export ends.
struct BusyGuard;
impl Drop for BusyGuard {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::Release);
    }
}

use crate::{bgkey, bgml};
use serde::{Deserialize, Serialize};


const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const MISSING: &str =
    "The editor's video tools aren't installed yet. Update or reinstall Archy to get them.";

/// Folder holding ffmpeg.exe and ffprobe.exe, if they're installed.
pub fn tools_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let mut candidates = vec![exe.parent()?.join("ffmpeg")];
    // Running from the project (target\debug\archy-ui.exe): tools\ffmpeg.
    candidates.extend(exe.ancestors().skip(1).map(|a| a.join("tools").join("ffmpeg")));
    candidates
        .into_iter()
        .find(|d| d.join("ffmpeg.exe").is_file() && d.join("ffprobe.exe").is_file())
}

/// FFmpeg runs below normal priority: an export or GIF made while a game runs
/// must not take CPU from the game (it just takes a little longer).
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;

pub(crate) fn tool(name: &str) -> Result<Command, String> {
    let dir = tools_dir().ok_or(MISSING)?;
    let mut c = Command::new(dir.join(name));
    c.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS).stdin(Stdio::null());
    Ok(c)
}

/// Ties a long-running FFmpeg to this window's lifetime: if Archy crashes or is
/// ended from Task Manager mid-export, Windows ends FFmpeg too (it used to keep
/// running in the background). A job object closed with the process kills it.
pub fn tie_to_archy(child: &std::process::Child) {
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    // The handle stays open for the life of the process (closing it ends the job).
    static JOB: OnceLock<Option<isize>> = OnceLock::new();
    let job = JOB.get_or_init(|| unsafe {
        let job = CreateJobObjectW(None, None).ok()?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
        .ok()?;
        Some(job.0 as isize)
    });
    if let Some(job) = job {
        unsafe {
            let _ = AssignProcessToJobObject(HANDLE(*job as *mut _), HANDLE(child.as_raw_handle()));
        }
    }
}

/// Clears the editor's scratch files (imported media, previews, half-finished
/// exports: 115 MB had piled up). Run when the window starts, when no edit can be
/// in progress. Finished exports are kept a day (one may still be on the clipboard).
pub fn clean_temp() {
    for sub in ["media", "preview", "export-work"] {
        let _ = std::fs::remove_dir_all(temp_dir(sub));
    }
    let day = std::time::Duration::from_secs(24 * 60 * 60);
    for e in std::fs::read_dir(temp_dir("exports")).into_iter().flatten().flatten() {
        let old = e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|a| a > day));
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Removes thumbnails of clips that no longer exist (deleted or edited).
pub fn prune_thumbs(folder: &Path) {
    let keep: std::collections::HashSet<PathBuf> = std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| thumb_path(&e.path()))
        .collect();
    for e in std::fs::read_dir(thumbs_dir()).into_iter().flatten().flatten() {
        // A thumbnail being made right now (.part.jpg) is left alone.
        let writing = e.file_name().to_string_lossy().ends_with(".part.jpg");
        if !writing && !keep.contains(&e.path()) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Where a clip's thumbnail is cached (named by the clip's path, size and date).
fn thumb_path(clip: &Path) -> Option<PathBuf> {
    use std::hash::{Hash, Hasher};
    let meta = std::fs::metadata(clip).ok()?;
    let mut h = std::collections::hash_map::DefaultHasher::new();
    clip.hash(&mut h);
    meta.len().hash(&mut h);
    meta.modified().ok().hash(&mut h);
    960u32.hash(&mut h); // thumbnail width: bump to regenerate old small ones
    Some(thumbs_dir().join(format!("{:016x}.jpg", h.finish())))
}

/// Scratch space for track previews and clipboard exports.
fn temp_dir(sub: &str) -> PathBuf {
    std::env::temp_dir().join("Archy").join(sub)
}

#[derive(Serialize)]
pub struct ClipInfo {
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    /// One name per audio track, in file order.
    pub tracks: Vec<String>,
}

pub fn info(path: &Path) -> Result<ClipInfo, String> {
    let out = tool("ffprobe.exe")?
        .args(["-v", "error", "-show_entries", "stream=codec_type,width,height,avg_frame_rate:format=duration", "-of", "json"])
        .arg(path)
        .output()
        .map_err(|e| format!("couldn't run ffprobe: {e}"))?;
    if !out.status.success() {
        return Err(format!("couldn't read the clip: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    let streams = v["streams"].as_array().cloned().unwrap_or_default();
    let video = streams.iter().find(|s| s["codec_type"] == "video").ok_or("the clip has no video")?;
    let audio = streams.iter().filter(|s| s["codec_type"] == "audio").count();
    let fps = video["avg_frame_rate"]
        .as_str()
        .and_then(|r| r.split_once('/'))
        .and_then(|(n, d)| Some(n.parse::<f64>().ok()? / d.parse::<f64>().ok().filter(|d| *d > 0.0)?))
        .unwrap_or(60.0);
    Ok(ClipInfo {
        duration: v["format"]["duration"].as_str().and_then(|d| d.parse().ok()).unwrap_or(0.0),
        width: video["width"].as_u64().unwrap_or(0) as u32,
        height: video["height"].as_u64().unwrap_or(0) as u32,
        fps,
        tracks: track_names(path, audio),
    })
}

/// Track names the recorder stored at the end of the file (see
/// `archy_core::recorder::append_track_names`); "Track N" for older clips.
pub fn track_names(path: &Path, count: usize) -> Vec<String> {
    let fallback = || (1..=count).map(|i| format!("Track {i}")).collect();
    let Ok(mut f) = std::fs::File::open(path) else { return fallback() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut tail = Vec::new();
    if f.seek(SeekFrom::Start(len.saturating_sub(1024))).is_err() || f.read_to_end(&mut tail).is_err() {
        return fallback();
    }
    let marker = archy_core::recorder::TRACK_NAMES_MARKER;
    let Some(at) = tail.windows(marker.len()).rposition(|w| w == marker) else { return fallback() };
    let names: Vec<String> = String::from_utf8_lossy(&tail[at + marker.len()..])
        .split('|')
        .map(|s| s.trim_matches(char::from(0)).to_string())
        .collect();
    if names.len() == count { names } else { fallback() }
}

/// Each audio track as its own file, so the editor can play them together
/// with live volumes (the video element only plays track 1). Returns (file, start):
/// a stream copy (seconds, even for a long session; a re-encode took minutes) keeps a
/// late-starting track's offset only in the MP4 header, which the browser ignores, so
/// that offset comes back separately and the editor applies it when it plays the track.
/// `len` > 0 makes only that many seconds from `from` (long sessions: decoding every
/// track whole would take gigabytes); the returned start is then where the file begins in the clip.
pub fn preview_tracks(path: &Path, count: usize, from: f64, len: f64) -> Result<Vec<(String, f64)>, String> {
    // A fresh folder each time: the window may still hold the last ones open
    // for a moment, and a locked file can't be overwritten. Old ones are cleared.
    let root = preview_dir();
    if let Ok(old) = std::fs::read_dir(&root) {
        for e in old.flatten() {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default();
    let dir = root.join(stamp.to_string());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if count == 0 {
        return Ok(Vec::new());
    }
    // Where each audio track starts (header only, instant).
    let probe = tool("ffprobe.exe")?
        .args(["-v", "error", "-select_streams", "a", "-show_entries", "stream=start_time", "-of", "csv=p=0"])
        .arg(path)
        .output()
        .map_err(|e| format!("couldn't run ffprobe: {e}"))?;
    let starts: Vec<f64> = String::from_utf8_lossy(&probe.stdout)
        .lines()
        .map(|l| l.trim().parse().unwrap_or(0.0))
        .collect();
    let mut cmd = tool("ffmpeg.exe")?;
    cmd.args(["-y", "-v", "error"]);
    if len > 0.0 {
        cmd.args(["-ss", &format!("{from:.3}")]);
    }
    cmd.arg("-i").arg(path);
    let mut outs = Vec::new();
    for i in 0..count {
        let out = dir.join(format!("track{i}.m4a"));
        cmd.args(["-map", &format!("0:a:{i}"), "-c:a", "copy"]);
        if len > 0.0 {
            cmd.args(["-t", &format!("{len:.3}")]);
        }
        cmd.arg("-vn").arg(&out);
        let start = starts.get(i).copied().unwrap_or(0.0);
        outs.push((out.to_string_lossy().into_owned(), if len > 0.0 { start.max(from) } else { start }));
    }
    let r = cmd.output().map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
    if !r.status.success() {
        return Err(format!("couldn't prepare the audio tracks: {}", String::from_utf8_lossy(&r.stderr).trim()));
    }
    Ok(outs)
}

fn preview_dir() -> PathBuf {
    temp_dir("preview")
}

/// Where clip thumbnails are cached (made once, then shown instantly).
pub fn thumbs_dir() -> PathBuf {
    temp_dir("thumbs")
}

/// A small JPEG of a clip for the library: one frame half a second in, 960 px
/// wide. Cached by the clip's name, size and date, so it's only made once (an
/// edited or replaced clip gets a new one).
pub fn thumbnail(clip: &Path) -> Result<PathBuf, String> {
    let out = thumb_path(clip).ok_or("no such clip")?;
    let dir = thumbs_dir();
    if out.exists() {
        return Ok(out);
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let tmp = out.with_extension("part.jpg");
    let r = tool("ffmpeg.exe")?
        .args(["-y", "-v", "error", "-ss", "0.5", "-i"])
        .arg(clip)
        .args(["-frames:v", "1", "-an", "-vf", "scale='min(960,iw)':-2", "-q:v", "4"])
        .arg(&tmp)
        .output()
        .map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
    if !r.status.success() || std::fs::rename(&tmp, &out).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err("no thumbnail".into());
    }
    Ok(out)
}

/// ffmpeg arguments that lay `frames` evenly spaced pictures of a `duration`-second clip side by side in one strip.
pub(crate) fn strip_filter(duration: f64, frames: u32) -> String {
    let frames = frames.clamp(2, 60);
    format!("fps={frames}/{:.3},scale=-2:96,tpad=stop_mode=clone:stop={frames},tile={frames}x1", duration.max(0.1))
}

/// One JPEG holding `frames` pictures across the whole clip (the timeline's thumbnails), cached by the clip's
/// name, size and date. Made on a background thread the first time the timeline asks, never while recording.
pub fn filmstrip(clip: &Path, duration: f64, frames: u32) -> Result<PathBuf, String> {
    let frames = frames.clamp(2, 60);
    let base = thumb_path(clip).ok_or("no such clip")?;
    let out = base.with_file_name(format!("{}-strip2-{frames}.jpg", base.file_stem().and_then(|s| s.to_str()).unwrap_or("t")));
    if out.exists() {
        return Ok(out);
    }
    std::fs::create_dir_all(thumbs_dir()).map_err(|e| e.to_string())?;
    let tmp = out.with_extension("part.jpg");
    let r = tool("ffmpeg.exe")?
        .args(["-y", "-v", "error", "-skip_frame", "nokey", "-i"])
        .arg(clip)
        .args(["-an", "-vf", &strip_filter(duration, frames), "-frames:v", "1", "-q:v", "4"])
        .arg(&tmp)
        .output()
        .map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
    if !r.status.success() || std::fs::rename(&tmp, &out).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err("no thumbnails".into());
    }
    Ok(out)
}

/// Safety bound for a video or GIF; the window limits it to the length of the clip being edited.
pub const MAX_MEDIA_SECONDS: f64 = 600.0;
/// Safety bound for one sound (music, an effect): four hours, far past any clip.
pub const MAX_AUDIO_SECONDS: f64 = 14_400.0;

/// Where imported media (and its preview copies) is kept.
pub fn media_dir() -> PathBuf {
    temp_dir("media")
}

/// A file just added to the editor, before it's trimmed (if it needs to be).
#[derive(Serialize, Debug)]
pub struct StagedMedia {
    pub path: String,
    /// "video", "gif" or "audio".
    pub kind: String,
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub has_audio: bool,
    /// The most that can be used (10 minutes for any added video, GIF or sound).
    pub limit: f64,
}

#[derive(Serialize, Debug)]
pub struct MediaInfo {
    /// The (trimmed) file the export uses.
    pub path: String,
    /// What the window plays: a small WebM for video/GIF (keeps GIF transparency),
    /// the file itself for sound.
    pub proxy: String,
    pub kind: String,
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub has_audio: bool,
}

pub fn stamp_now() -> u128 {
    stamp()
}

fn stamp() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default()
}

/// Only files Archy put in the media folder are ever used.
pub(crate) fn in_media_dir(path: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(path);
    let root = media_dir().canonicalize().map_err(|e| e.to_string())?;
    match p.canonicalize() {
        Ok(c) if c.starts_with(&root) => Ok(p),
        _ => Err("that file is gone; add it again".into()),
    }
}

/// Stores a video, GIF or sound the user added and says what it is. Nothing is
/// refused for length here: long files are trimmed with `finish_media`.
pub fn stage_media(name: &str, bytes: &[u8]) -> Result<StagedMedia, String> {
    let path = staging_path(name)?;
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    probe_or_remove(&path, name)
}

/// Like `stage_media`, for a file already on disk (the Editing Assets library): it is copied, never moved.
pub fn stage_media_from(source: &Path) -> Result<StagedMedia, String> {
    let name = source.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
    let path = staging_path(&name)?;
    std::fs::copy(source, &path).map_err(|e| format!("Couldn't open {name}: {}", crate::projects::io_text(&e)))?;
    probe_or_remove(&path, &name)
}

/// A fresh file in the editor's media folder, keeping `name`'s extension.
fn staging_path(name: &str) -> Result<PathBuf, String> {
    let dir = media_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let ext: String = Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .filter(|e| e.len() <= 5 && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or_else(|| "bin".into());
    Ok(dir.join(format!("{}.{ext}", stamp())))
}

fn probe_or_remove(path: &Path, name: &str) -> Result<StagedMedia, String> {
    match probe_staged(path) {
        Ok(m) if m.duration > 0.0 => Ok(m),
        _ => {
            let _ = std::fs::remove_file(&path);
            Err(format!("{name} isn't a video, GIF or sound file Archy can read"))
        }
    }
}

/// A copy of a staged file the window can surely play, for the trim popup
/// (when the original's format isn't one the window plays itself).
pub fn trim_preview(path: &str) -> Result<String, String> {
    let src = in_media_dir(path)?;
    let audio_only = probe_staged(&src)?.kind == "audio";
    let out = src.with_extension(if audio_only { "trimview.m4a" } else { "trimview.webm" });
    let mut cmd = tool("ffmpeg.exe")?;
    cmd.args(["-y", "-v", "error", "-i"]).arg(&src);
    if audio_only {
        cmd.args(["-vn", "-c:a", "aac", "-b:a", "128k"]);
    } else {
        cmd.args(["-vf", "scale='min(480,iw)':-2", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "600k", "-c:a", "libopus", "-b:a", "96k"]);
    }
    let r = cmd.arg(&out).output().map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
    if !r.status.success() {
        return Err("couldn't open it for trimming".into());
    }
    Ok(out.to_string_lossy().into_owned())
}

/// Cuts `start..end` (seconds) out of a staged file (no cut when it's already
/// short enough and the whole thing is picked), then makes the preview copy.
pub fn finish_media(path: &str, start: f64, end: f64) -> Result<MediaInfo, String> {
    let src = in_media_dir(path)?;
    let staged = probe_staged(&src)?;
    let limit = staged.limit + 0.5;
    let (start, end) = (start.max(0.0), end.min(staged.duration));
    if end - start <= 0.05 {
        return Err("pick a longer part".into());
    }
    if end - start > limit {
        return Err(format!("pick at most {:.0} seconds", staged.limit));
    }
    let whole = start < 0.05 && end > staged.duration - 0.05;
    let kind = staged.kind.as_str();
    let file = if whole {
        src.clone()
    } else {
        // Re-encoded so the cut is exact (a copy can only cut on keyframes).
        let out = src.with_file_name(format!("{}.{}", stamp(), match kind { "audio" => "m4a", "gif" => "gif", _ => "mp4" }));
        let mut cmd = tool("ffmpeg.exe")?;
        cmd.args(["-y", "-v", "error", "-ss", &format!("{start:.3}"), "-t", &format!("{:.3}", end - start), "-i"]).arg(&src);
        match kind {
            "audio" => cmd.args(["-vn", "-c:a", "aac", "-b:a", "192k"]),
            "gif" => cmd.args(["-an"]),
            _ => cmd.args(["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k"]),
        };
        let r = cmd.arg(&out).output().map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
        if !r.status.success() {
            return Err(format!("couldn't cut it: {}", String::from_utf8_lossy(&r.stderr).lines().last().unwrap_or("")));
        }
        out
    };
    let duration = if whole { staged.duration } else { end - start };
    let proxy = if kind == "audio" {
        // The window plays common sound files itself; anything else gets an M4A copy.
        let common = file.extension().is_some_and(|e| ["mp3", "wav", "m4a", "aac", "ogg", "opus"].contains(&e.to_string_lossy().to_ascii_lowercase().as_str()));
        if common {
            file.clone()
        } else {
            let p = file.with_extension("preview.m4a");
            let r = tool("ffmpeg.exe")?.args(["-y", "-v", "error", "-i"]).arg(&file).args(["-vn", "-c:a", "aac", "-b:a", "160k"]).arg(&p).output().map_err(|e| e.to_string())?;
            if !r.status.success() {
                return Err("couldn't prepare the sound".into());
            }
            p
        }
    } else {
        let p = file.with_extension("preview.webm");
        let mut cmd = tool("ffmpeg.exe")?;
        cmd.args(["-y", "-v", "error"]).args(decode_opts(&file)).arg("-i").arg(&file);
        cmd.args(["-vf", "scale='min(640,iw)':-2,format=yuva420p", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "1M"]);
        if staged.has_audio && kind != "gif" {
            cmd.args(["-c:a", "libopus", "-b:a", "96k"]);
        } else {
            cmd.arg("-an");
        }
        let r = cmd.arg(&p).output().map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
        if !r.status.success() {
            return Err(format!("couldn't prepare it: {}", String::from_utf8_lossy(&r.stderr).lines().last().unwrap_or("")));
        }
        p
    };
    Ok(MediaInfo {
        path: file.to_string_lossy().into_owned(),
        proxy: proxy.to_string_lossy().into_owned(),
        kind: kind.into(),
        duration,
        width: staged.width,
        height: staged.height,
        has_audio: staged.has_audio && kind != "gif",
    })
}

/// Copies one sound track of `src` (`from`, `len` seconds) into the media folder as a sound of its own, ready for the timeline.
/// This is "Detach audio": the clip itself stays as it is.
pub fn detach_audio(src: &Path, track: usize, from: f64, len: f64) -> Result<MediaInfo, String> {
    if len <= 0.05 {
        return Err("that part is too short to detach".into());
    }
    if audio_count(src) <= track {
        return Err("this video has no sound to detach".into());
    }
    let dir = media_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let out = dir.join(format!("{}.m4a", stamp()));
    let map = format!("0:a:{track}");
    let r = tool("ffmpeg.exe")?
        .args(["-y", "-v", "error", "-ss", &format!("{from:.3}"), "-t", &format!("{len:.3}"), "-i"])
        .arg(src)
        .args(["-map", &map, "-vn", "-c:a", "aac", "-b:a", "192k"])
        .arg(&out)
        .output()
        .map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
    if !r.status.success() {
        let _ = std::fs::remove_file(&out);
        return Err(format!("couldn't detach the sound: {}", String::from_utf8_lossy(&r.stderr).lines().last().unwrap_or("")));
    }
    let staged = probe_or_remove(&out, "the detached sound")?;
    finish_media(&out.to_string_lossy(), 0.0, staged.duration)
}

/// Input options that keep a WebM's see-through background: FFmpeg's own VP9 decoder drops it, libvpx's keeps it.
fn decode_opts(path: &Path) -> Vec<&'static str> {
    if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("webm")) {
        return Vec::new();
    }
    let codec = tool("ffprobe.exe").ok().and_then(|mut c| {
        c.args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0"]).arg(path).output().ok()
    });
    match codec {
        Some(o) if String::from_utf8_lossy(&o.stdout).trim() == "vp9" => vec!["-c:v", "libvpx-vp9"],
        _ => Vec::new(),
    }
}

/// The longest side a see-through video is made at, and its top frame rate: the clearing runs on every frame, so a
/// bigger or faster picture would take far longer for little gain on a cut-out laid over another video.
const BG_MAX_SIDE: f64 = 1280.0;
const BG_MAX_FPS: f64 = 30.0;
/// The window's preview is at most this wide; "trim" and "smooth" pixels are in preview pixels and scale up to the video.
const BG_PREVIEW_SIDE: f64 = 560.0;
const BG_EDGE_MAX: f64 = 12.0;

/// Makes the background of a video or GIF in the media folder see-through and stores it as a new file the editor can
/// use like any other added video. Every frame is cleared like the picture in the window (a wall shading from dark to light
/// goes whole, a real edge stays). `color` None = the colours along the first frame's border.
///
/// With `smart` the cut-out net (`bgml`) finds the subject frame by frame instead (`soft` then sets how hard the edge is);
/// it fails with a plain message when the model is not downloaded yet. `progress` gets 0-1.
pub fn remove_video_bg(path: &str, color: Option<[u8; 3]>, tol: f64, soft: f64, shrink: u32, smooth: u32, holes: bool, smart: bool, fix: Option<&bgkey::Fix>, progress: &dyn Fn(f64)) -> Result<MediaInfo, String> {
    let src = in_media_dir(path)?;
    let staged = probe_staged(&src)?;
    if staged.kind == "audio" {
        return Err("a sound has no picture to clear".into());
    }
    let ci = info(&src)?;
    let (sw, sh) = (staged.width.max(2) as f64, staged.height.max(2) as f64);
    let k = (BG_MAX_SIDE / sw.max(sh)).min(1.0);
    let even = |v: f64| ((v * k / 2.0).round() as usize * 2).max(2);
    let (w, h) = (even(sw), even(sh));
    let fps = if ci.fps.is_finite() && ci.fps > 0.5 { ci.fps.min(BG_MAX_FPS) } else { BG_MAX_FPS };
    let edge = (w.max(h) as f64 / BG_PREVIEW_SIDE).max(1.0);
    let scaled = |px: u32| (f64::from(px) * edge).round().min(BG_EDGE_MAX) as u32;
    let key = bgkey::Key { tol: tol as f32, soft: soft as f32, global: holes, shrink: scaled(shrink), smooth: scaled(smooth) };
    let matter = if smart {
        if !bgml::installed() {
            return Err("the cut-out model isn't downloaded yet".into());
        }
        Some(bgml::Matter::load(&bgml::model_path())?)
    } else {
        None
    };
    let expected = (staged.duration * fps).max(1.0);
    let mut last_matte: Option<Vec<u8>> = None;

    let file = src.with_file_name(format!("{}.bgless.webm", stamp()));
    let with_audio = staged.has_audio && staged.kind != "gif";
    let mut dec = tool("ffmpeg.exe")?;
    dec.args(["-v", "error"]).args(decode_opts(&src)).arg("-i").arg(&src);
    dec.args(["-vf", &format!("fps={fps:.3},scale={w}:{h}"), "-f", "rawvideo", "-pix_fmt", "rgba", "-"]);
    let mut dec = dec.stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
    let mut enc = tool("ffmpeg.exe")?;
    enc.args(["-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", &format!("{w}x{h}"), "-framerate", &format!("{fps:.3}"), "-i", "-"]);
    if with_audio {
        enc.arg("-i").arg(&src);
    }
    enc.args(["-map", "0:v"]);
    if with_audio {
        enc.args(["-map", "1:a:0", "-c:a", "libopus", "-b:a", "128k", "-shortest"]);
    } else {
        enc.arg("-an");
    }
    enc.args(["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "30", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-auto-alt-ref", "0"]);
    let mut enc = enc.arg(&file).stdin(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
    let fail = |dec: &mut std::process::Child, enc: &mut std::process::Child, why: String| {
        let _ = dec.kill();
        let _ = enc.kill();
        let _ = dec.wait();
        let _ = enc.wait();
        let _ = std::fs::remove_file(&file);
        Err(why)
    };

    let mut input = dec.stdout.take().ok_or("couldn't read the video")?;
    let mut output = enc.stdin.take().ok_or("couldn't save the video")?;
    let mut frame = vec![0u8; w * h * 4];
    let mut original: Vec<u8> = Vec::new();
    let mut palette: Option<Vec<[u8; 3]>> = None;
    let mut frames = 0usize;
    loop {
        match read_frame(&mut input, &mut frame) {
            Ok(true) => {}
            Ok(false) => break,
            Err(e) => return fail(&mut dec, &mut enc, format!("couldn't read the video: {e}")),
        }
        if let Some(f) = fix {
            if f.data.iter().any(|v| *v > 0) {
                original.clear();
                original.extend_from_slice(&frame);
            }
        }
        if let Some(m) = &matter {
            let mut matte = match m.matte(&frame, w, h) {
                Ok(v) => v,
                Err(e) => return fail(&mut dec, &mut enc, e),
            };
            // Blend with the last frame's matte so the edge doesn't shimmer from one frame to the next.
            if let Some(prev) = &last_matte {
                for (a, b) in matte.iter_mut().zip(prev) {
                    *a = ((u16::from(*a) * 3 + u16::from(*b) * 2) / 5) as u8;
                }
            }
            bgml::apply(&mut frame, &matte, 1.0 - key.soft);
            if key.shrink > 0 || key.smooth > 0 {
                bgkey::refine_alpha(&mut frame, w, h, key.shrink, key.smooth);
            }
            last_matte = Some(matte);
        } else {
            let pal = palette.get_or_insert_with(|| color.map(|c| vec![c]).unwrap_or_else(|| bgkey::border_palette(&frame, w, h)));
            bgkey::key_frame(&mut frame, w, h, pal, &key);
        }
        if let (Some(f), false) = (fix, original.is_empty()) {
            bgkey::apply_fix(&mut frame, &original, w, h, f);
        }
        if let Err(e) = std::io::Write::write_all(&mut output, &frame) {
            let said = enc.stderr.take().map(|mut s| { let mut t = String::new(); let _ = s.read_to_string(&mut t); t }).unwrap_or_default();
            return fail(&mut dec, &mut enc, format!("couldn't save the video: {e} {}", said.lines().last().unwrap_or("")));
        }
        frames += 1;
        progress((frames as f64 / expected).min(0.99));
    }
    drop(output);
    let _ = dec.wait();
    let said = enc.stderr.take().map(|mut s| { let mut t = String::new(); let _ = s.read_to_string(&mut t); t }).unwrap_or_default();
    let ok = enc.wait().map(|s| s.success()).unwrap_or(false);
    if !ok || frames == 0 {
        let _ = std::fs::remove_file(&file);
        return Err(format!("couldn't clear the background: {}", said.lines().last().unwrap_or("no picture found")));
    }
    let name = file.to_string_lossy().into_owned();
    Ok(MediaInfo {
        path: name.clone(),
        proxy: name,
        kind: "video".into(),
        duration: staged.duration,
        width: w as u32,
        height: h as u32,
        has_audio: with_audio,
    })
}

/// Fills `buf` with the next picture; false when the video has ended.
fn read_frame(input: &mut impl Read, buf: &mut [u8]) -> std::io::Result<bool> {
    let mut got = 0;
    while got < buf.len() {
        let n = input.read(&mut buf[got..])?;
        if n == 0 {
            return Ok(false);
        }
        got += n;
    }
    Ok(true)
}

/// What a file in the media folder is: video, GIF or sound, how long, how big.
fn probe_staged(path: &Path) -> Result<StagedMedia, String> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let out = tool("ffprobe.exe")?
        .args(["-v", "error", "-show_entries", "stream=codec_type,width,height:stream_disposition=attached_pic:format=duration,format_name", "-of", "json"])
        .arg(path)
        .output()
        .map_err(|e| format!("couldn't run ffprobe: {e}"))?;
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap_or_default();
    let streams = v["streams"].as_array().cloned().unwrap_or_default();
    let video = streams.iter().find(|s| s["codec_type"] == "video" && s["disposition"]["attached_pic"] != 1);
    let has_audio = streams.iter().any(|s| s["codec_type"] == "audio");
    let duration: f64 = v["format"]["duration"].as_str().and_then(|d| d.parse().ok()).unwrap_or(0.0);
    let kind = match video {
        Some(_) if v["format"]["format_name"].as_str().unwrap_or("").contains("gif") => "gif",
        Some(_) => "video",
        None if has_audio => "audio",
        None => return Err(format!("{name} can't be read")),
    };
    Ok(StagedMedia {
        path: path.to_string_lossy().into_owned(),
        kind: kind.into(),
        duration,
        width: video.and_then(|s| s["width"].as_u64()).unwrap_or(0) as u32,
        height: video.and_then(|s| s["height"].as_u64()).unwrap_or(0) as u32,
        has_audio,
        limit: if kind == "audio" { MAX_AUDIO_SECONDS } else { MAX_MEDIA_SECONDS },
    })
}

/// A video, GIF or sound put on the clip.
#[derive(Deserialize)]
pub struct MediaOverlay {
    /// "video", "gif" or "audio" (sound only: nothing is drawn).
    #[serde(default)]
    pub kind: String,
    /// From `import_media` (only files in the media folder are used).
    pub path: String,
    /// Seconds into the original clip; a video loops if it's shorter than this span.
    pub start: f64,
    pub end: f64,
    /// Centre, as a fraction of the clip's width/height.
    pub x: f64,
    pub y: f64,
    /// Width as a fraction of the clip's width.
    pub w: f64,
    /// Width / height of the video.
    pub aspect: f64,
    /// Its sound, 0-200 % (0 = silent; already includes its track's volume).
    pub volume: u32,
    /// Where in the file it starts (trimmed off the front on the timeline), seconds.
    #[serde(default)]
    pub offset: f64,
    pub has_audio: bool,
    /// Place in the stack of pictures (higher = in front). Ties keep videos under text and images.
    #[serde(default)]
    pub rank: f64,
    /// Picture opacity 0-1 (`None` = solid).
    #[serde(default)]
    pub opacity: Option<f64>,
    /// Where it glides while it shows (glued to a tracked spot): [seconds, x shift, y shift] with shifts as
    /// fractions of the picture size, seconds in the clip like `start`. Empty = stays put.
    #[serde(default)]
    pub glide: Vec<[f64; 3]>,
    /// Its start / end animation as keys (same as a picture's); the glide is then folded into the keys.
    #[serde(default)]
    pub fx: crate::animfx::Fx,
    /// Shows only a part of the picture (a mask): the pixels stay, the rest turns see-through.
    #[serde(default)]
    pub mask: Option<Mask>,
    /// Volume points [seconds into the file, gain] (1 = the sound's own volume). Empty = steady.
    #[serde(default)]
    pub vol_keys: Vec<[f64; 2]>,
}

/// An ffmpeg `volume` expression that glides through `keys` ([file seconds, gain]); `offset` is how far into the file the input starts.
/// `None` when there is nothing usable. Gains are limited to 0-4 and at most 64 points are used.
pub(crate) fn volume_expr(keys: &[[f64; 2]], offset: f64) -> Option<String> {
    let mut k: Vec<[f64; 2]> = keys.iter().filter(|p| p[0].is_finite() && p[1].is_finite()).map(|p| [p[0], p[1].clamp(0.0, 4.0)]).collect();
    k.sort_by(|a, b| a[0].total_cmp(&b[0]));
    k.dedup_by(|b, a| (b[0] - a[0]).abs() < 1e-3);
    k.truncate(64);
    let last = *k.last()?;
    let tt = format!("(t+{offset:.3})");
    let mut e = format!("{:.3}", last[1]);
    for w in k.windows(2).rev() {
        let (a, b) = (w[0], w[1]);
        e = format!("if(lt({tt},{:.3}),{:.3}+({:.3})*({tt}-{:.3})/{:.3},{e})", b[0], a[1], b[1] - a[1], a[0], b[0] - a[0]);
    }
    Some(format!("if(lt({tt},{:.3}),{:.3},{e})", k[0][0], k[0][1]))
}

/// A shape that hides part of a picture. `l/t/r/b` are the sides cut off (fractions of the picture), `round` how round a "round" corner is (0-1).
#[derive(Deserialize, Debug, Clone, Default)]
pub struct Mask {
    #[serde(default)]
    pub shape: String,
    #[serde(default)]
    pub l: f64,
    #[serde(default)]
    pub t: f64,
    #[serde(default)]
    pub r: f64,
    #[serde(default)]
    pub b: f64,
    #[serde(default)]
    pub round: f64,
    /// Show the outside of the shape instead of the inside.
    #[serde(default)]
    pub invert: bool,
}

/// FFmpeg filters (starting with a comma) that make everything outside the mask see-through on a `w` x `h` picture. Empty when there is no usable mask.
pub(crate) fn mask_filter(m: &Mask, w: u32, h: u32) -> String {
    let cut = |v: f64| v.clamp(0.0, 0.9);
    let (l, t) = (cut(m.l) * w as f64, cut(m.t) * h as f64);
    let (r, b) = (w as f64 - cut(m.r) * w as f64, h as f64 - cut(m.b) * h as f64);
    let (bw, bh) = (r - l, b - t);
    if !matches!(m.shape.as_str(), "rect" | "round" | "circle") {
        return String::new();
    }
    if bw < 2.0 || bh < 2.0 {
        // The cuts met in the middle: nothing is left to show (inverted: everything is).
        return if m.invert { String::new() } else { ",format=rgba,colorchannelmixer=aa=0".into() };
    }
    let (cx, cy) = ((l + r) / 2.0, (t + b) / 2.0);
    // 1 inside the shape, 0 outside, with a one pixel soft edge.
    let inside = match m.shape.as_str() {
        "rect" => format!("between(X,{l:.2},{r:.2})*between(Y,{t:.2},{b:.2})"),
        "circle" => {
            let (rx, ry) = (bw / 2.0, bh / 2.0);
            format!("clip((1-sqrt(pow((X-{cx:.2})/{rx:.2},2)+pow((Y-{cy:.2})/{ry:.2},2)))*{:.2}+0.5,0,1)", rx.min(ry))
        }
        _ => {
            let rad = (m.round.clamp(0.0, 1.0) * bw.min(bh) / 2.0).max(1.0);
            let (hx, hy) = (bw / 2.0 - rad, bh / 2.0 - rad);
            format!(
                "clip({rad:.2}-hypot(max(abs(X-{cx:.2})-{hx:.2},0),max(abs(Y-{cy:.2})-{hy:.2},0))+0.5,0,1)"
            )
        }
    };
    let alpha = if m.invert { format!("(1-{inside})") } else { inside };
    format!(",format=gbrap,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*{alpha}',format=rgba")
}

/// The overlay's x / y: fixed numbers, or time expressions when the item follows a tracked spot.
fn follow_exprs(path: &[[f64; 3]], x: i64, y: i64, cw: u32, ch: u32) -> (String, String) {
    if path.is_empty() {
        return (x.to_string(), y.to_string());
    }
    let ex: Vec<(f64, f64)> = path.iter().map(|p| (p[0], x as f64 + p[1] * cw as f64)).collect();
    let ey: Vec<(f64, f64)> = path.iter().map(|p| (p[0], y as f64 + p[2] * ch as f64)).collect();
    (
        format!("'{}'", crate::animfx::line_expr(&ex, "t")),
        format!("'{}'", crate::animfx::line_expr(&ey, "t")),
    )
}

#[derive(Deserialize)]
pub struct Overlay {
    /// Transparent PNG at the clip's size, base64 (no `data:` prefix).
    pub png: String,
    /// Seconds into the original clip.
    pub start: f64,
    pub end: f64,
    /// How the picture moves, fades, blurs while shown (times from `start`).
    #[serde(default)]
    pub fx: crate::animfx::Fx,
    /// Place in the stack of pictures (higher = in front).
    #[serde(default)]
    pub rank: f64,
}

#[derive(Deserialize)]
pub struct ExportRequest {
    pub path: String,
    /// Seconds into the clip.
    pub start: f64,
    pub end: f64,
    /// Percent (0-200) per audio track, in file order. The export has one mixed track.
    pub volumes: Vec<i32>,
    /// Text and images, bottom layer first (drawn over `media`).
    pub overlays: Vec<Overlay>,
    /// Videos and GIFs, bottom layer first (under the text and images).
    #[serde(default)]
    pub media: Vec<MediaOverlay>,
    /// "mp4", "gif" or "mp3" (sound only).
    pub format: String,
    pub gif_width: u32,
    pub gif_fps: u32,
    /// Put the result on the clipboard instead of saving it.
    pub to_clipboard: bool,
    /// Where to save it (chosen in the "Save as" dialog). `None`: next to the clip.
    #[serde(default)]
    pub save_to: Option<String>,
    /// Part of the picture to keep (9:16 for TikTok/Shorts, 1:1, ...), as fractions
    /// of the clip. `None`: the whole picture.
    #[serde(default)]
    pub crop: Option<Crop>,
    /// The 3D camera over the finished picture. Off (or never moving): the export is unchanged.
    #[serde(default)]
    pub camera: crate::animfx::Camera,
    /// The parts of the trimmed clip to keep, in order, each with its own speed
    /// and zoom (clip seconds). Empty: the whole trimmed clip, as recorded.
    #[serde(default)]
    pub sections: Vec<Section>,
    /// Videos added as extra length: played after the edited clip (a gap before
    /// one is black + silence). Empty: the export ends with the clip.
    #[serde(default)]
    pub extras: Vec<Extra>,
    /// Blur / mosaic / spotlight patches over the picture (under text, images and videos), each for a while.
    #[serde(default)]
    pub censors: Vec<Censor>,
    /// Sound clean-up on the final mix. All off by default.
    #[serde(default)]
    pub audio_fx: AudioFx,
}

/// Steady hiss and fan noise reduction (the same filter for the whole mix and for a single track).
const NOISE_FILTER: &str = "afftdn=nr=12:nf=-30";

/// Optional sound clean-up for the saved video. Every switch is off by default.
#[derive(Deserialize, Debug, Clone, Default, PartialEq)]
pub struct AudioFx {
    /// Hiss and fan noise reduction.
    #[serde(default)]
    pub denoise: bool,
    /// Even out the loudness (about -16 LUFS, what YouTube and Shorts expect).
    #[serde(default)]
    pub normalize: bool,
    /// Lower sounds laid on the timeline (music) while the clip itself is loud (game, voice).
    #[serde(default)]
    pub duck: bool,
    /// "left" or "right": copy that channel to both sides (mic and game recorded on separate sides). Empty: leave as is.
    #[serde(default)]
    pub fill: String,
    /// Stretches of the saved video (seconds) whose sound is silenced: bleeped-out words.
    #[serde(default)]
    pub bleeps: Vec<[f64; 2]>,
    /// Put a beep over each silenced stretch instead of silence.
    #[serde(default)]
    pub beep: bool,
}

impl AudioFx {
    /// The filter chain for the final mix, or `None` when everything is off.
    pub(crate) fn chain(&self) -> Option<String> {
        let mut f: Vec<&str> = Vec::new();
        match self.fill.as_str() {
            "left" => f.push("pan=stereo|c0=c0|c1=c0"),
            "right" => f.push("pan=stereo|c0=c1|c1=c1"),
            _ => {}
        }
        if self.denoise {
            f.push(NOISE_FILTER);
        }
        if self.normalize {
            f.push("loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000");
        }
        (!f.is_empty()).then(|| f.join(","))
    }
}

/// Silences each of `ranges` on sound `from` (and lays a 1 kHz beep over it when `beep`), ending at label `to`. `None` when there is nothing to silence.
pub(crate) fn bleep_graph(from: &str, ranges: &[[f64; 2]], beep: bool, to: &str) -> Option<String> {
    let when: Vec<String> = ranges
        .iter()
        .filter(|r| r[0].is_finite() && r[1].is_finite() && r[1] > r[0])
        .take(400)
        .map(|r| format!("between(t,{:.3},{:.3})", r[0].max(0.0), r[1]))
        .collect();
    if when.is_empty() {
        return None;
    }
    let when = when.join("+");
    Some(if beep {
        format!(
            "[{from}]volume=0:enable='{when}'[bq];sine=f=1000:r=48000:amplitude=0.5,volume=0:enable='not({when})'[bb];[bq][bb]amix=inputs=2:normalize=0:duration=first[{to}]"
        )
    } else {
        format!("[{from}]volume=0:enable='{when}'[{to}]")
    })
}

/// Mix the clip's own sound with the timeline sounds, lowering those while the clip is loud.
pub(crate) fn duck_mix(clip: &str, others: &str, n_others: usize) -> String {
    let beds = if n_others > 1 { format!("{others}amix=inputs={n_others}:normalize=0:duration=longest") } else { format!("{others}anull") };
    format!(
        "[{clip}]asplit=2[dkey][dsrc];{beds}[dbed];[dbed][dkey]sidechaincompress=threshold=0.05:ratio=8:attack=20:release=400[dduck];\
         [dsrc][dduck]amix=inputs=2:normalize=0:duration=longest,alimiter=limit=0.97:level=false"
    )
}

/// A patch of the picture that is blurred, pixelated, or lit while the rest is dimmed.
#[derive(Deserialize, Debug, Clone)]
pub struct Censor {
    /// "blur", "mosaic" or "spotlight".
    pub mode: String,
    /// Seconds into the (edited) clip, like overlays.
    pub start: f64,
    pub end: f64,
    /// Centre and size as fractions of the picture's width / height.
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// 0-1, how strong (blur radius, mosaic block size, how dark the rest gets).
    #[serde(default = "Censor::default_amount")]
    pub amount: f64,
    /// Where the patch glides while it shows, like `MediaOverlay::glide`.
    #[serde(default)]
    pub glide: Vec<[f64; 3]>,
}

impl Censor {
    fn default_amount() -> f64 {
        0.6
    }
}

/// The graph pieces that put one censor patch on `last` (label without brackets) as `next`.
fn censor_filters(c: &Censor, k: usize, last: &str, next: &str, cw: u32, ch: u32) -> Result<Vec<String>, String> {
    if !matches!(c.mode.as_str(), "blur" | "mosaic" | "spotlight" | "box") {
        return Err(format!("unknown cover-up type '{}'", c.mode));
    }
    let amount = c.amount.clamp(0.0, 1.0);
    let w = ((c.w.clamp(0.01, 1.0) * cw as f64).round() as u32).clamp(2, cw) & !1;
    let h = ((c.h.clamp(0.01, 1.0) * ch as f64).round() as u32).clamp(2, ch) & !1;
    let max_x = (cw - w) as f64;
    let max_y = (ch - h) as f64;
    // Top-left corner, kept inside the picture even when the glide takes it near an edge.
    let corner = |centre: f64, size: u32, span: f64, total: u32, pick: usize| -> Vec<(f64, f64)> {
        let at = |shift: f64| (((centre + shift) * total as f64 - size as f64 / 2.0).clamp(0.0, span)).round();
        if c.glide.is_empty() { vec![(0.0, at(0.0))] } else { c.glide.iter().map(|g| (g[0], at(g[pick]))).collect() }
    };
    let xe = crate::animfx::line_expr(&corner(c.x, w, max_x, cw, 1), "t");
    let ye = crate::animfx::line_expr(&corner(c.y, h, max_y, ch, 2), "t");
    let on = format!("between(t,{:.3},{:.3})", c.start.max(0.0), c.end.max(0.0));
    let (a, b, p) = (format!("cb{k}a"), format!("cb{k}b"), format!("cp{k}"));
    let patch = match c.mode.as_str() {
        "blur" => {
            let r = (4.0 + amount * 36.0) as u32;
            format!("[{b}]crop={w}:{h}:x='{xe}':y='{ye}',gblur=sigma={r}:steps=2,format=yuv420p[{p}]")
        }
        "mosaic" => {
            let cell = (6.0 + amount * 42.0) as u32;
            format!("[{b}]crop={w}:{h}:x='{xe}':y='{ye}',scale={}:{},scale={w}:{h}:flags=neighbor,format=yuv420p[{p}]", (w / cell).max(2), (h / cell).max(2))
        }
        "box" => format!("[{b}]crop={w}:{h}:x='{xe}':y='{ye}',drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill,format=yuv420p[{p}]"),
        _ => format!("[{b}]crop={w}:{h}:x='{xe}':y='{ye}',format=yuv420p[{p}]"),
    };
    let base = if c.mode == "spotlight" {
        format!("[{a}]eq=brightness={:.3}:enable='{on}'[{a}d]", -0.15 - amount * 0.6)
    } else {
        format!("[{a}]null[{a}d]")
    };
    Ok(vec![
        format!("[{last}]split[{a}][{b}]"),
        base,
        patch,
        format!("[{a}d][{p}]overlay=x='{xe}':y='{ye}':enable='{on}'[{next}]"),
    ])
}

/// A video added after the clip (from `import_media`, so inside the media folder).
#[derive(Deserialize, Debug, Clone)]
pub struct Extra {
    pub path: String,
    /// Where in its file it starts, and how much of it is used, seconds.
    #[serde(default)]
    pub offset: f64,
    pub dur: f64,
    /// Seconds after the end of the edited recording (gaps in between are black + silence).
    pub start: f64,
    /// "fit" (black bars) or "fill" (crop to cover).
    #[serde(default)]
    pub fit: String,
    /// 0-200 %.
    pub volume: f64,
    pub has_audio: bool,
    /// How the picture is animated over the part (start/end animation, loop, transition).
    #[serde(default)]
    pub fx: crate::animfx::Fx,
    /// Mirror, turn and sound fades (no `fade_total`: the fade covers this part alone).
    #[serde(default)]
    pub edit: ClipEdit,
    #[serde(default = "one")]
    pub speed: f64,
    /// Steady zoom and its aim; `zoom_keys` instead when it travels (same shape as a section's).
    #[serde(default = "one")]
    pub zoom: f64,
    #[serde(default = "half")]
    pub zx: f64,
    #[serde(default = "half")]
    pub zy: f64,
    #[serde(default)]
    pub zoom_keys: Vec<[f64; 4]>,
    #[serde(default)]
    pub look: Option<Look>,
    /// Play this part backwards (at most `MAX_REVERSE` seconds of source).
    #[serde(default)]
    pub reverse: bool,
}

/// Shortest piece of an added video (a fast speed line can cut very short ones).
const MIN_EXTRA: f64 = 0.04;

/// How an extra's file is opened: already at the part used, so a video cut into many pieces is not decoded from its start for each.
fn extra_input_args(e: &Extra) -> Vec<String> {
    let secs = e.dur.max(MIN_EXTRA) + 0.5; // a little more than the part, `trim` cuts it exactly
    vec!["-ss".into(), format!("{:.3}", e.offset.max(0.0)), "-t".into(), format!("{secs:.3}")]
}

/// The extras as timeline clips (their ffmpeg inputs, opened with `extra_input_args`, start at `first_input`, in order).
fn extras_as_clips(extras: &[Extra], first_input: usize) -> Vec<crate::timeline::TlClip> {
    extras
        .iter()
        .enumerate()
        .map(|(i, e)| {
            let dur = e.dur.max(MIN_EXTRA);
            let dur = if e.reverse { dur.min(MAX_REVERSE) } else { dur };
            let speed = e.speed.clamp(0.1, 100.0);
            let whole = e.edit.fade_total <= 0.0;
            crate::timeline::TlClip {
            input: first_input + i,
            from: 0.0,
            to: dur,
            start: e.start.max(0.0),
            speed,
            zoom: e.zoom.clamp(1.0, 4.0),
            zx: e.zx.clamp(0.0, 1.0),
            zy: e.zy.clamp(0.0, 1.0),
            zoom_keys: shifted_zoom(&e.zoom_keys, 0.0),
            look: e.look,
            reverse: e.reverse,
            fit: e.fit.clone(),
            volume: e.volume.clamp(0.0, 200.0),
            mute: e.volume <= 0.0,
            has_audio: e.has_audio,
            fx: e.fx.clone(),
            edit: if whole { ClipEdit { fade_off: 0.0, fade_total: dur / speed, ..e.edit.clone() } } else { e.edit.clone() },
            }
        })
        .collect()
}

/// Filters that join the finished clip (`video`, `audio`, `body` seconds long) and
/// the extras into `[vx]` / `[ax]`. Returns them and the new total length.
fn extras_filters(extras: &[Extra], first_input: usize, video: &str, audio: Option<&str>, body: f64, cw: u32, ch: u32, fps: u32) -> (Vec<String>, f64) {
    let (mut f, tail) = crate::timeline::timeline_filters(&extras_as_clips(extras, first_input), cw, ch, fps);
    f.push(format!("[{video}]fps={fps},setsar=1[mv]"));
    f.push(match audio {
        Some(a) => format!("[{a}]aresample=48000,aformat=channel_layouts=stereo[ma]"),
        None => format!("anullsrc=r=48000:cl=stereo,atrim=duration={body:.3},asetpts=PTS-STARTPTS[ma]"),
    });
    f.push("[mv][ma][vtl][atl]concat=n=2:v=1:a=1[vx][ax]".to_string());
    (f, body + tail)
}

/// A short name for an import inside `work` (a hard link, so nothing is copied), so
/// hundreds of inputs stay under the Windows command-line limit. Falls back to the full path.
fn short_name(work: &Path, n: usize, path: &Path) -> PathBuf {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("bin");
    let name = format!("m{n}.{ext}");
    let link = work.join(&name);
    if std::fs::hard_link(path, &link).is_ok() {
        PathBuf::from(name)
    } else {
        path.to_path_buf()
    }
}

/// Longest filter graph passed on the command line (Windows allows ~32 000 characters in all).
const MAX_INLINE_GRAPH: usize = 16_000;

/// The filter graph as an FFmpeg argument: inline when short, else a temporary
/// file (animated clips make long graphs). The file is removed when this drops.
struct GraphArg {
    inline: Option<String>,
    file: Option<PathBuf>,
}

impl GraphArg {
    fn new(graph: &str) -> Result<Self, String> {
        if graph.len() <= MAX_INLINE_GRAPH {
            return Ok(Self { inline: Some(graph.to_string()), file: None });
        }
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("archy-graph-{}-{n}-{}.txt", std::process::id(), graph.len()));
        std::fs::write(&path, graph).map_err(|e| format!("Could not write the export plan: {e}"))?;
        Ok(Self { inline: None, file: Some(path) })
    }

    fn add_to(&self, cmd: &mut Command) {
        match (&self.inline, &self.file) {
            (Some(g), _) => cmd.args(["-filter_complex", g]),
            (None, Some(f)) => cmd.arg("-/filter_complex").arg(f),
            (None, None) => &mut *cmd,
        };
    }
}

impl Drop for GraphArg {
    fn drop(&mut self) {
        if let Some(f) = &self.file {
            let _ = std::fs::remove_file(f);
        }
    }
}

/// One kept part of the clip.
#[derive(Deserialize, Debug, Clone)]
pub struct Section {
    pub start: f64,
    pub end: f64,
    /// 0.25-4 (0.5 = half speed slow motion).
    pub speed: f64,
    /// 1 = whole picture, 2 = twice as close (centred).
    pub zoom: f64,
    /// This part's sound level, 0 (muted) to 2.
    #[serde(default = "unit_volume")]
    pub volume: f64,
    /// Seconds of black picture and silence placed before this part (a gap on the timeline).
    #[serde(default)]
    pub gap: f64,
    /// How the picture is animated over this part (times start at 0 at the part's start).
    #[serde(default)]
    pub fx: crate::animfx::Fx,
    /// Where the zoom aims, as fractions of the picture (0.5, 0.5 = the middle).
    #[serde(default = "half")]
    pub zx: f64,
    #[serde(default = "half")]
    pub zy: f64,
    /// A zoom that travels over this part: `[output seconds from the part's start, zoom, x, y]`, straight between keys.
    /// Empty: the steady `zoom`, `zx`, `zy` above.
    #[serde(default)]
    pub zoom_keys: Vec<[f64; 4]>,
    /// Brightness, contrast, saturation and hue of the picture (None: unchanged).
    #[serde(default)]
    pub look: Option<Look>,
    /// A freeze frame: the picture at `start` held for `end - start` seconds, in silence.
    #[serde(default)]
    pub freeze: bool,
    /// Play this part backwards (picture and sound). Needs the whole part in memory, so it is capped at `MAX_REVERSE`.
    #[serde(default)]
    pub reverse: bool,
    /// This part's own per-track volumes (percent, one per sound track) when its clip has its own source mix;
    /// None: the export-wide `volumes`.
    #[serde(default)]
    pub tracks: Option<Vec<i32>>,
    /// Sound tracks (by index) whose noise is reduced before mixing (the microphone's noise suppression).
    #[serde(default)]
    pub clean: Vec<usize>,
    /// Mirror / rotate and sound fades for this part.
    #[serde(default)]
    pub edit: ClipEdit,
}

/// Mirror, rotate and fade settings of a clip, as carried by each of its parts.
/// Fades are linear and measured on the whole clip: `fade_off` is where this part starts inside the clip and
/// `fade_total` the clip's length (both output seconds), so a clip cut into several parts still fades once.
#[derive(Deserialize, Debug, Clone, Default)]
pub struct ClipEdit {
    #[serde(default)]
    pub flip_h: bool,
    #[serde(default)]
    pub flip_v: bool,
    /// Clockwise turn in degrees: 0, 90, 180 or 270.
    #[serde(default)]
    pub rot: u32,
    #[serde(default)]
    pub fade_in: f64,
    #[serde(default)]
    pub fade_out: f64,
    #[serde(default)]
    pub fade_off: f64,
    #[serde(default)]
    pub fade_total: f64,
}

/// Flip and rotate filters (applied before the zoom). A quarter turn is fitted back into the frame with black bars.
fn orient_filter(e: &ClipEdit, cw: u32, ch: u32) -> String {
    let mut f = orient_basic(e);
    if matches!(e.rot % 360, 90 | 270) {
        f.push_str(&format!(",scale={cw}:{ch}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad={cw}:{ch}:(ow-iw)/2:(oh-ih)/2:black"));
    }
    f
}

/// Just the flips and turns, for callers that fit the picture to the frame themselves afterwards.
pub(crate) fn orient_basic(e: &ClipEdit) -> String {
    let mut f = String::new();
    if e.flip_h { f.push_str(",hflip"); }
    if e.flip_v { f.push_str(",vflip"); }
    match e.rot % 360 {
        90 => f.push_str(",transpose=1"),
        180 => f.push_str(",hflip,vflip"),
        270 => f.push_str(",transpose=2"),
        _ => {}
    }
    f
}

/// Sound fade in / out as one volume curve over the clip (empty when the clip has none).
pub(crate) fn fade_filter(e: &ClipEdit) -> String {
    if e.fade_total <= 0.0 || (e.fade_in <= 0.0 && e.fade_out <= 0.0) { return String::new(); }
    let mut terms = Vec::new();
    if e.fade_in > 0.0 { terms.push(format!("min(1,max(0,(t+{:.3})/{:.3}))", e.fade_off, e.fade_in)); }
    if e.fade_out > 0.0 { terms.push(format!("min(1,max(0,({:.3}-{:.3}-t)/{:.3}))", e.fade_total, e.fade_off, e.fade_out)); }
    format!(",volume='{}':eval=frame", terms.join("*"))
}

/// Longest freeze frame, seconds.
const MAX_FREEZE: f64 = 60.0;
/// Longest part that can be reversed, seconds: ffmpeg's `reverse` holds every frame of the part in memory.
const MAX_REVERSE: f64 = 8.0;

fn unit_volume() -> f64 { 1.0 }
pub(crate) fn half() -> f64 { 0.5 }
fn one() -> f64 { 1.0 }

/// Picture look in the same terms as CSS filters: 1 = unchanged, hue in degrees.
#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
pub struct Look {
    #[serde(default = "one")]
    pub bri: f64,
    #[serde(default = "one")]
    pub con: f64,
    #[serde(default = "one")]
    pub sat: f64,
    #[serde(default)]
    pub hue: f64,
    /// Dark corners, 0 (none) to 1 (strong).
    #[serde(default)]
    pub vig: f64,
}

impl Look {
    /// FFmpeg filters for this look (empty when nothing changes), each meant to follow a `,`.
    /// Brightness multiplies and contrast pivots on mid-grey, like the CSS `brightness()` / `contrast()` the preview uses.
    pub(crate) fn filter(&self) -> String {
        let (b, c, s, h) = (self.bri.clamp(0.0, 2.0), self.con.clamp(0.0, 2.0), self.sat.clamp(0.0, 3.0), self.hue.clamp(-180.0, 180.0));
        let mut f = String::new();
        if (b - 1.0).abs() > 1e-3 {
            f.push_str(&format!(",format=gbrp,colorchannelmixer=rr={b:.3}:gg={b:.3}:bb={b:.3}"));
        }
        if (c - 1.0).abs() > 1e-3 || (s - 1.0).abs() > 1e-3 {
            f.push_str(&format!(",format=yuv420p,eq=contrast={c:.3}:saturation={s:.3}"));
        }
        if h.abs() > 0.5 {
            f.push_str(&format!(",hue=h={h:.1}"));
        }
        let v = self.vig.clamp(0.0, 1.0);
        if v > 1e-3 {
            // ffmpeg's lens angle: smaller = darker corners. 1.0 -> PI/8, tiny -> near PI/2.
            let angle = std::f64::consts::FRAC_PI_2 - v * (std::f64::consts::FRAC_PI_2 - std::f64::consts::FRAC_PI_8);
            f.push_str(&format!(",vignette=a={angle:.4}:eval=init"));
        }
        if !f.is_empty() {
            f.push_str(",format=yuv420p");
        }
        f
    }
}

/// The zoom of one part, to follow a `,`-less filter: travelling when it has `keys`, else the steady `(zoom, x, y)`; empty when there is none.
pub(crate) fn zoom_part(keys: &[[f64; 4]], (zoom, zx, zy): (f64, f64, f64), cw: u32, ch: u32, fps: u32) -> String {
    if !keys.is_empty() {
        crate::animfx::zoom_filter(keys, cw, ch, fps)
    } else if zoom > 1.001 {
        // Scaling about (zx, zy) keeps that point where it is: the window slides toward it as the zoom grows.
        format!(",crop=iw/{zoom:.3}:ih/{zoom:.3}:(iw-ow)*{zx:.4}:(ih-oh)*{zy:.4},scale={cw}:{ch}")
    } else {
        String::new()
    }
}

/// `atempo` steps for `speed` (each step must be 0.5-2): 0.25 = two halvings.
pub(crate) fn tempo_chain(speed: f64) -> String {
    let mut s = speed.clamp(0.1, 100.0);
    let mut steps = Vec::new();
    while s < 0.5 {
        steps.push("atempo=0.5".to_string());
        s /= 0.5;
    }
    while s > 2.0 {
        steps.push("atempo=2".to_string());
        s /= 2.0;
    }
    if (s - 1.0).abs() > 1e-6 {
        steps.push(format!("atempo={s:.4}"));
    }
    steps.join(",")
}

/// Zoom keys moved `by` seconds earlier, with bad numbers dropped and the values kept in range.
fn shifted_zoom(keys: &[[f64; 4]], by: f64) -> Vec<[f64; 4]> {
    keys.iter()
        .filter(|k| k.iter().all(|v| v.is_finite()))
        .map(|k| [k[0] - by, k[1].clamp(1.0, 4.0), k[2].clamp(0.0, 1.0), k[3].clamp(0.0, 1.0)])
        .collect()
}

/// Sections relative to the trimmed start, inside it, non-empty. `None` when
/// they change nothing (one section, the whole range, normal speed and zoom).
fn kept_sections(req: &ExportRequest, length: f64) -> Option<Vec<Section>> {
    let v: Vec<Section> = req
        .sections
        .iter()
        .map(|c| {
            let start = (c.start - req.start).clamp(0.0, length);
            // A freeze frame keeps its own length; it is not cut off at the end of the clip.
            let end = if c.freeze { start + (c.end - c.start).clamp(0.0, MAX_FREEZE) } else { (c.end - req.start).clamp(0.0, length) };
            let reverse = c.reverse && !c.freeze;
            let end = if reverse { end.min(start + MAX_REVERSE) } else { end };
            let speed = if c.freeze { 1.0 } else { c.speed.clamp(0.1, 100.0) };
            // Cutting off the side that plays first moves the zoom's keys earlier by as much.
            let cut = if reverse { c.end - req.start - end } else { start - (c.start - req.start) };
            Section {
            start,
            end,
            speed,
            zoom: c.zoom.clamp(1.0, 4.0),
            volume: c.volume.clamp(0.0, 2.0),
            gap: c.gap.clamp(0.0, 3600.0),
            fx: c.fx.clone(),
            zx: c.zx.clamp(0.0, 1.0),
            zy: c.zy.clamp(0.0, 1.0),
            zoom_keys: shifted_zoom(&c.zoom_keys, if c.freeze { 0.0 } else { cut / speed }),
            look: c.look,
            freeze: c.freeze,
            reverse,
            tracks: c.tracks.as_ref().map(|t| t.iter().map(|v| (*v).clamp(-200, 200)).collect()),
            clean: c.clean.iter().copied().filter(|i| *i < 64).collect(),
            edit: ClipEdit {
                rot: (c.edit.rot / 90 * 90) % 360,
                fade_in: c.edit.fade_in.clamp(0.0, 600.0),
                fade_out: c.edit.fade_out.clamp(0.0, 600.0),
                fade_off: c.edit.fade_off.clamp(0.0, 36000.0),
                fade_total: c.edit.fade_total.clamp(0.0, 36000.0),
                ..c.edit.clone()
            },
            }
        })
        .filter(|c| c.end - c.start > 0.05)
        .collect();
    let plain = v.len() == 1
        && v[0].start < 0.05
        && v[0].end > length - 0.05
        && (v[0].speed - 1.0).abs() < 1e-6
        && (v[0].zoom - 1.0).abs() < 1e-6
        && v[0].zoom_keys.is_empty()
        && (v[0].volume - 1.0).abs() < 1e-6
        && v[0].gap < 0.05
        && v[0].fx.keys.is_empty()
        && v[0].look.is_none()
        && !v[0].freeze
        && !v[0].reverse
        && v[0].tracks.is_none()
        && !edit_changes_picture_or_sound(&v[0].edit);
    if v.is_empty() || plain { None } else { Some(v) }
}

/// True when the clip is mirrored, rotated or faded, so the plain export path would lose it.
fn edit_changes_picture_or_sound(e: &ClipEdit) -> bool {
    e.flip_h || e.flip_v || e.rot % 360 != 0 || e.fade_in > 0.0 || e.fade_out > 0.0
}

/// Filters that cut `video` (and `audio`) into the sections, apply speed and
/// zoom, and join them. Returns the filters and the new video/audio labels.
fn section_filters(sections: &[Section], video: &str, audio: Option<&str>, cw: u32, ch: u32, fps: u32) -> (Vec<String>, String, Option<String>) {
    section_filters_with(sections, video, audio, None, cw, ch, fps)
}

/// Per-section sound mixes from the raw tracks, for parts whose clips each have their own source volumes.
/// Returns the graph lines and one output label per section (`sa0`, `sa1`, ...). A part with every track off
/// still gets a (silent) stream so its picture keeps its length.
fn section_mixes(sections: &[Section], global: &[i32], track_count: usize) -> (Vec<String>, Vec<String>) {
    let active: Vec<Vec<(usize, i32)>> = sections
        .iter()
        .map(|c| {
            let vols = c.tracks.as_deref().unwrap_or(global);
            let on: Vec<(usize, i32)> = vols.iter().enumerate().filter(|(i, v)| **v != 0 && *i < track_count).map(|(i, v)| (i, *v)).collect();
            if on.is_empty() { vec![(0, 0)] } else { on }
        })
        .collect();
    let mut f = Vec::new();
    let mut taken = vec![0usize; track_count];
    for i in 0..track_count {
        let users = active.iter().filter(|a| a.iter().any(|(t, _)| *t == i)).count();
        if users > 1 {
            f.push(format!("[0:a:{i}]asplit={users}{}", (0..users).map(|k| format!("[t{i}_{k}]")).collect::<String>()));
        }
    }
    let mut outs = Vec::new();
    for (s, on) in active.iter().enumerate() {
        let mut labels = String::new();
        for (i, v) in on {
            let users = active.iter().filter(|a| a.iter().any(|(t, _)| t == i)).count();
            let src = if users > 1 { let k = taken[*i]; taken[*i] += 1; format!("t{i}_{k}") } else { format!("0:a:{i}") };
            let nr = if sections[s].clean.contains(i) { format!(",{NOISE_FILTER}") } else { String::new() };
            f.push(format!("[{src}]volume={:.2}{nr}[s{s}t{i}]", *v as f32 / 100.0));
            labels.push_str(&format!("[s{s}t{i}]"));
        }
        let loud = on.len() > 1 || on.iter().any(|(_, v)| v.abs() > 100);
        let mix = if on.len() > 1 { format!("{labels}amix=inputs={}:normalize=0:duration=longest", on.len()) } else { format!("{labels}anull") };
        f.push(format!("{mix}{}[sa{s}]", if loud { ",alimiter=limit=0.97:level=false" } else { "" }));
        outs.push(format!("sa{s}"));
    }
    (f, outs)
}

fn section_filters_with(sections: &[Section], video: &str, audio: Option<&str>, per: Option<&[String]>, cw: u32, ch: u32, fps: u32) -> (Vec<String>, String, Option<String>) {
    let n = sections.len();
    let mut f = Vec::new();
    let vin: Vec<String> = if n == 1 {
        vec![video.to_string()]
    } else {
        f.push(format!("[{video}]split={n}{}", (0..n).map(|i| format!("[sv{i}]")).collect::<String>()));
        (0..n).map(|i| format!("sv{i}")).collect()
    };
    let ain: Option<Vec<String>> = if let Some(p) = per { Some(p.to_vec()) } else { audio.map(|a| {
        if n == 1 {
            vec![a.to_string()]
        } else {
            f.push(format!("[{a}]asplit={n}{}", (0..n).map(|i| format!("[sa{i}]")).collect::<String>()));
            (0..n).map(|i| format!("sa{i}")).collect()
        }
    }) };
    let mut joined = String::new();
    let any_gap = sections.iter().any(|c| c.gap >= 0.05 || c.freeze);
    let segs = n + sections.iter().filter(|c| c.gap >= 0.05).count();
    for (i, c) in sections.iter().enumerate() {
        if c.gap >= 0.05 {
            // A gap on the timeline: black picture and silence of that length.
            f.push(format!("color=c=black:s={cw}x{ch}:r=30:d={:.3},setsar=1[gv{i}]", c.gap));
            joined.push_str(&format!("[gv{i}]"));
            if ain.is_some() {
                f.push(format!("anullsrc=r=48000:cl=stereo,atrim=duration={:.3},asetpts=PTS-STARTPTS[ga{i}]", c.gap));
                joined.push_str(&format!("[ga{i}]"));
            }
        }
        let zoom = zoom_part(&c.zoom_keys, (c.zoom, c.zx, c.zy), cw, ch, fps);
        let look = c.look.map(|l| l.filter()).unwrap_or_default();
        let orient = orient_filter(&c.edit, cw, ch);
        if c.freeze {
            // One frame, held: take a sliver at the frame time and clone its last frame out to the wanted length.
            let dur = c.end - c.start;
            f.push(format!(
                "[{}]trim=start={:.3}:end={:.3},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration={dur:.3},trim=duration={dur:.3},setpts=PTS-STARTPTS{orient}{zoom},setsar=1{look}{}[pv{i}]",
                vin[i], c.start, c.start + 0.1, crate::animfx::fx_filter(&c.fx, cw, ch, fps)
            ));
        } else {
            f.push(format!(
                "[{}]trim=start={:.3}:end={:.3}{rev},setpts=(PTS-STARTPTS)/{:.4}{orient}{zoom},setsar=1{look}{}[pv{i}]",
                vin[i], c.start, c.end, c.speed, crate::animfx::fx_filter(&c.fx, cw, ch, fps),
                rev = if c.reverse { ",reverse" } else { "" }
            ));
        }
        joined.push_str(&format!("[pv{i}]"));
        if c.freeze {
            if ain.is_some() {
                // A freeze is silent: the source audio branch for this part goes nowhere.
                if let Some(ain) = &ain { f.push(format!("[{}]anullsink", ain[i])); }
                f.push(format!("anullsrc=r=48000:cl=stereo,atrim=duration={:.3},asetpts=PTS-STARTPTS[pa{i}]", c.end - c.start));
                joined.push_str(&format!("[pa{i}]"));
            }
        } else if let Some(ain) = &ain {
            let tempo = tempo_chain(c.speed);
            let tempo = if tempo.is_empty() { String::new() } else { format!(",{tempo}") };
            let tempo = if c.reverse { format!(",areverse{tempo}") } else { tempo };
            let tempo = if (c.volume - 1.0).abs() > 1e-6 { format!("{tempo},volume={:.3}", c.volume) } else { tempo };
            let tempo = format!("{tempo}{}", fade_filter(&c.edit));
            let tempo = if any_gap { format!("{tempo},aresample=48000,aformat=channel_layouts=stereo") } else { tempo };
            f.push(format!("[{}]atrim=start={:.3}:end={:.3},asetpts=PTS-STARTPTS{tempo}[pa{i}]", ain[i], c.start, c.end));
            joined.push_str(&format!("[pa{i}]"));
        }
    }
    let a = if ain.is_some() { 1 } else { 0 };
    let out_a = ain.as_ref().map(|_| "asec".to_string());
    f.push(format!("{joined}concat=n={segs}:v=1:a={a}[vsec]{}", if a == 1 { "[asec]" } else { "" }));
    (f, "vsec".to_string(), out_a)
}

/// A rectangle as fractions (0-1) of the clip's width and height.
#[derive(Deserialize, Debug, Clone)]
pub struct Crop {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// Auto-reframe: `[seconds, x, y]` points the frame glides through (x, y = its top-left corner). Empty = the frame stays at `x`, `y`.
    #[serde(default)]
    pub path: Vec<[f64; 3]>,
}

/// Longest auto-reframe path sent to ffmpeg (each point adds a level to the expression).
const MAX_REFRAME_POINTS: usize = 120;

/// Position (in pixels, clamped to `0..=room`) of a moving crop corner at time `t`, from `[seconds, fraction]` points.
fn glide_expr(points: &[(f64, f64)], dim: u32, room: u32) -> String {
    let px = |v: f64| (v.clamp(0.0, 1.0) * dim as f64).min(room as f64);
    let Some(&(_, last)) = points.last() else { return "0".into() };
    let mut e = format!("{:.1}", px(last));
    for w in points.windows(2).rev() {
        let ((t0, a), (t1, b)) = (w[0], w[1]);
        e = format!("if(lt(t,{t1:.3}),{:.1}+({:.1})*(t-{t0:.3})/{:.3},{e})", px(a), px(b) - px(a), (t1 - t0).max(1e-3));
    }
    format!("if(lt(t,{:.3}),{:.1},{e})", points[0].0, px(points[0].1))
}

/// FFmpeg crop for `c` on a `cw` x `ch` clip: even sizes (H.264 needs them),
/// always inside the picture.
fn crop_size(c: &Crop, cw: u32, ch: u32) -> (u32, u32) {
    let w = ((c.w.clamp(0.002, 1.0) * cw as f64).round() as u32).clamp(2, cw) & !1;
    let h = ((c.h.clamp(0.002, 1.0) * ch as f64).round() as u32).clamp(2, ch) & !1;
    (w, h)
}

fn crop_filter(c: &Crop, cw: u32, ch: u32) -> String {
    let (w, h) = crop_size(c, cw, ch);
    let x = ((c.x.max(0.0) * cw as f64).round() as u32).min(cw - w);
    let y = ((c.y.max(0.0) * ch as f64).round() as u32).min(ch - h);
    let mut path: Vec<[f64; 3]> = c.path.iter().copied().filter(|p| p.iter().all(|v| v.is_finite())).collect();
    path.sort_by(|a, b| a[0].total_cmp(&b[0]));
    path.dedup_by(|b, a| (b[0] - a[0]).abs() < 1e-3);
    path.truncate(MAX_REFRAME_POINTS);
    if path.len() < 2 {
        return format!("crop={w}:{h}:{x}:{y}");
    }
    let xs: Vec<(f64, f64)> = path.iter().map(|p| (p[0], p[1])).collect();
    let ys: Vec<(f64, f64)> = path.iter().map(|p| (p[0], p[2])).collect();
    format!("crop={w}:{h}:'{}':'{}'", glide_expr(&xs, cw, cw - w), glide_expr(&ys, ch, ch - h))
}

/// First file name that's free: "<stem> (edit).mp4", "<stem> (edit 2).mp4", ...
fn free_name(dir: &Path, stem: &str, label: &str, ext: &str) -> PathBuf {
    (1..)
        .map(|n| {
            let tag = if n == 1 { label.to_string() } else { format!("{label} {n}") };
            dir.join(format!("{stem} ({tag}).{ext}"))
        })
        .find(|p| !p.exists())
        .expect("endless names")
}

/// Video encoder that worked last time (hardware first, x264 always works).
static ENCODER: Mutex<Option<&'static str>> = Mutex::new(None);
const ENCODERS: &[&str] = &["h264_nvenc", "h264_amf", "h264_qsv", "libx264"];

fn encoder_args(name: &str) -> &'static [&'static str] {
    match name {
        "h264_nvenc" => &["-preset", "p5", "-rc", "vbr", "-cq", "21", "-b:v", "0"],
        "h264_amf" => &["-quality", "quality", "-rc", "cqp", "-qp_i", "20", "-qp_p", "22"],
        "h264_qsv" => &["-preset", "medium", "-global_quality", "21"],
        SAFE_ENCODER => &["-preset", "ultrafast", "-crf", "23", "-threads", "2"],
        _ => &["-preset", "veryfast", "-crf", "20"],
    }
}

/// The ffmpeg encoder behind one of the names in the retry chain (the last
/// resort is plain x264 with gentler settings).
fn codec_of(name: &str) -> &str {
    if name == SAFE_ENCODER { "libx264" } else { name }
}

/// Last attempt for an export that kept coming out damaged: software x264, fewer threads, simplest preset.
const SAFE_ENCODER: &str = "x264-safe";

/// True when both paths point at the same file (either may not exist yet).
fn same_file(a: &Path, b: &Path) -> bool {
    let resolve = |p: &Path| -> PathBuf {
        let name = p.file_name().map(|n| n.to_os_string());
        let dir = p.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
        match (dir.canonicalize(), name) {
            (Ok(d), Some(n)) => d.join(n),
            _ => p.to_path_buf(),
        }
    };
    resolve(a).to_string_lossy().to_lowercase() == resolve(b).to_string_lossy().to_lowercase()
}

/// What FFmpeg said went wrong, in words a player understands.
fn friendly_error(err: &str) -> String {
    let low = err.to_lowercase();
    if low.contains("no space left") || low.contains("disk full") {
        "The disk is full. Free some space and export again.".into()
    } else if low.contains("permission denied") || low.contains("being used by another process") {
        "Couldn't write the file; it may be open in another program, or the folder is protected.".into()
    } else if is_graph_error(err) {
        "The editor built a video setting FFmpeg couldn't use. Turn off 3D camera or Bleep and export again; if it then works, tell us which one failed (see archy.log).".into()
    } else {
        let last = err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("unknown error");
        format!("FFmpeg said: {}", last.trim())
    }
}

/// An error about the edit itself (not the encoder): trying another encoder cannot help.
fn is_graph_error(err: &str) -> bool {
    let low = err.to_lowercase();
    ["error initializing complex filters", "error parsing filterchain", "error parsing a filter", "no such filter", "matches no streams", "invalid stream specifier", "cannot find a matching stream", "no space left", "permission denied", "being used by another process"]
        .iter()
        .any(|m| low.contains(m))
}

/// The result of checking a finished export.
#[derive(Debug, PartialEq)]
enum Check {
    Good,
    Damaged(String),
    Cancelled,
}

/// What an export check needs from ffprobe: the length and how many sound tracks.
struct Probe {
    duration: f64,
    tracks: usize,
}

fn info_any(path: &Path) -> Result<Probe, String> {
    let out = tool("ffprobe.exe")?
        .args(["-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json"])
        .arg(path)
        .output()
        .map_err(|e| format!("couldn't run ffprobe: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).lines().next().unwrap_or("unreadable").trim().to_string());
    }
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    let tracks = v["streams"].as_array().map(|a| a.iter().filter(|s| s["codec_type"] == "audio").count()).unwrap_or(0);
    let duration = v["format"]["duration"].as_str().and_then(|d| d.parse().ok()).unwrap_or(0.0);
    Ok(Probe { duration, tracks })
}

/// Opens the finished file the way a player would: the header must read, the
/// length must be about right, and (for video) every frame must decode.
/// A check that can't finish in time counts as good (a slow disk is not damage).
fn verify_output(path: &Path, expect: f64, audio: bool, kind: &str) -> Check {
    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if size < 1024 {
        return Check::Damaged("the file came out empty".into());
    }
    let probe = match info_any(path) {
        Ok(p) => p,
        Err(e) => return Check::Damaged(format!("the file can't be opened ({e})")),
    };
    if kind != "gif" && probe.duration < (expect * 0.9 - 0.5).max(0.05) {
        return Check::Damaged(format!("it is {:.1}s long instead of {:.1}s", probe.duration, expect));
    }
    if kind == "mp4" && audio && probe.tracks == 0 {
        return Check::Damaged("the sound is missing".into());
    }
    if kind == "gif" {
        return Check::Good;
    }
    decode_check(path, expect)
}

/// Decodes the whole file to nothing; the first error means damage.
fn decode_check(path: &Path, expect: f64) -> Check {
    let Ok(mut cmd) = tool("ffmpeg.exe") else { return Check::Good };
    cmd.args(["-v", "error", "-xerror", "-nostdin", "-i"]).arg(path).args(["-f", "null", "-"]);
    cmd.stdout(Stdio::null()).stderr(Stdio::piped());
    let Ok(mut child) = cmd.spawn() else { return Check::Good };
    tie_to_archy(&child);
    let stderr = child.stderr.take();
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(e) = stderr {
            let _ = e.take(65_536).read_to_string(&mut s);
        }
        s
    });
    let limit = std::time::Duration::from_secs_f64((expect * 2.0).clamp(90.0, 1800.0));
    let started = std::time::Instant::now();
    let status = loop {
        if CANCEL.swap(false, Ordering::AcqRel) {
            let _ = child.kill();
            let _ = child.wait();
            return Check::Cancelled;
        }
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if started.elapsed() > limit => {
                let _ = child.kill();
                let _ = child.wait();
                return Check::Good;
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(100)),
            Err(_) => return Check::Good,
        }
    };
    let err = reader.join().unwrap_or_default();
    if status.success() {
        Check::Good
    } else {
        Check::Damaged(err.lines().next().unwrap_or("it doesn't play through").trim().to_string())
    }
}

/// The clip's video size (overlays are placed in its pixels).
fn clip_size(src: &Path) -> Result<(u32, u32), String> {
    let i = info(src)?;
    Ok((i.width.max(2), i.height.max(2)))
}

/// Exports the edit; returns the new file's path. `progress` gets 0..1 as it goes
/// (the window shows it as `export-progress` events).
#[cfg(test)]
pub fn export(src: &Path, req: &ExportRequest, progress: &dyn Fn(f64)) -> Result<PathBuf, String> {
    export_with_notice(src, req, progress, &|_| {})
}

/// `export`, also telling `notice` what is happening when a file has to be redone.
pub fn export_with_notice(src: &Path, req: &ExportRequest, progress: &dyn Fn(f64), notice: &dyn Fn(&str)) -> Result<PathBuf, String> {
    let gif = req.format == "gif";
    let mp3 = req.format == "mp3";
    let ext = if gif { "gif" } else if mp3 { "mp3" } else { "mp4" };
    let stem = src.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let length = (req.end - req.start).max(0.1);
    let work = temp_dir("export-work");
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).map_err(|e| e.to_string())?;

    let out = if req.to_clipboard {
        // Clipboard exports live in temp; old ones are cleared out here.
        let dir = temp_dir("exports");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        dir.join(format!("{stem}.{ext}"))
    } else if let Some(to) = &req.save_to {
        PathBuf::from(to).with_extension(ext)
    } else {
        free_name(src.parent().unwrap_or(Path::new(".")), &stem, if gif { "GIF" } else { "edit" }, ext)
    };

    if same_file(&out, src) {
        let _ = std::fs::remove_dir_all(&work);
        return Err("That would replace the original clip. Pick a different name.".into());
    }

    // ---- the filter graph ----
    // Inputs after the clip itself: each with the options that go before its -i.
    let mut inputs: Vec<(Vec<String>, PathBuf)> = Vec::new();
    let mut graph = vec!["[0:v]setpts=PTS-STARTPTS[v0]".to_string()];
    let mut last = "v0".to_string();
    let mut layer = 0;
    let ofps = info(src)?.fps.round().clamp(1.0, 120.0) as u32;
    let mut media_audio: Vec<String> = Vec::new();
    let (cw, ch) = clip_size(src)?;
    let media_root = media_dir().canonicalize().ok();
    // One mixed audio track (what every player plays). Track 1 already holds
    // everything you heard, so the others are added on top only when turned up.
    let track_count = info(src)?.tracks.len();
    let active: Vec<(usize, i32)> = req
        .volumes
        .iter()
        .enumerate()
        .filter(|(i, v)| **v != 0 && *i < track_count)
        .map(|(i, v)| (i, (*v).clamp(-200, 200)))
        .collect();
    let mut audio_out: Option<String> = None;
    let kept = kept_sections(req, length);
    // Clips with their own source volumes: each part is mixed from the raw tracks instead of cutting one global mix.
    let own = !gif && track_count > 0 && kept.as_ref().is_some_and(|s| s.iter().any(|c| c.tracks.is_some()));
    if !gif && !active.is_empty() && !own {
        let mut labels = String::new();
        for (i, v) in &active {
            graph.push(format!("[0:a:{i}]volume={:.2}[a{i}]", *v as f32 / 100.0));
            labels.push_str(&format!("[a{i}]"));
        }
        let loud = active.len() > 1 || active.iter().any(|(_, v)| v.abs() > 100);
        let mix = if active.len() > 1 {
            format!("{labels}amix=inputs={}:normalize=0:duration=longest", active.len())
        } else {
            format!("{labels}anull")
        };
        // Round off peaks instead of clipping when tracks add up past full scale.
        let limit = if loud { ",alimiter=limit=0.97:level=false" } else { "" };
        graph.push(format!("{mix}{limit}[aout]"));
        audio_out = Some("aout".into());
    }

    // Sections (split, speed, zoom) come first: everything laid on top after
    // this (videos, text, images, sounds) is placed in the finished timeline,
    // exactly where the editor shows it.
    let mut out_length = length;
    if let Some(secs) = kept {
        out_length = secs.iter().map(|c| (c.end - c.start) / c.speed + c.gap).sum::<f64>().max(0.1);
        let fps = info(src)?.fps.round().clamp(1.0, 120.0) as u32;
        // Clips with their own source volumes: each part is mixed from the raw tracks instead of cutting the one global mix.
        let (filters, v, a) = if own {
            let (mix, outs) = section_mixes(&secs, &req.volumes, track_count);
            graph.extend(mix);
            section_filters_with(&secs, &last, None, Some(&outs), cw, ch, fps)
        } else {
            section_filters(&secs, &last, audio_out.as_deref(), cw, ch, fps)
        };
        graph.extend(filters);
        last = v;
        if a.is_some() {
            audio_out = a;
        }
    }

    // Cover-ups (blur, mosaic, spotlight) sit right on the picture, under everything laid on top.
    for (k, c) in req.censors.iter().enumerate() {
        if c.end <= 0.0 || c.start >= out_length {
            continue;
        }
        layer += 1;
        let next = format!("v{layer}");
        graph.extend(censor_filters(c, k, &last, &next, cw, ch)?);
        last = next;
    }

    // Videos, GIFs, text and images, back to front by their place in the stack (ties: videos under the rest).
    let mut stack: Vec<(f64, Option<usize>, Option<usize>)> = req.media.iter().enumerate().map(|(i, m)| (m.rank, Some(i), None))
        .chain(req.overlays.iter().enumerate().map(|(i, o)| (o.rank, None, Some(i)))).collect();
    stack.sort_by(|a, b| a.0.total_cmp(&b.0));
    for (_, media_i, overlay_i) in stack {
        if let Some(i) = overlay_i {
            let c = &req.overlays[i];
        use base64::Engine as _;
            let png = base64::engine::general_purpose::STANDARD
                .decode(c.png.as_bytes())
                .map_err(|_| "a caption image was damaged")?;
            let name = format!("caption{i}.png");
            let file = work.join(&name);
            std::fs::write(&file, png).map_err(|e| e.to_string())?;
            let (a, b) = (c.start.max(0.0), c.end.max(0.0));
            let moving = crate::animfx::overlay_filter(&c.fx, cw, ch, ofps);
            layer += 1;
            let next = format!("v{layer}");
            let src_label = match moving {
                Some(chain) => {
                    // A moving picture is a looped still that lasts as long as it is shown.
                    let opts = ["-loop", "1", "-framerate", &ofps.to_string(), "-t", &format!("{:.3}", (b - a).max(0.04))].map(String::from).to_vec();
                    inputs.push((opts, PathBuf::from(&name)));
                    let k = inputs.len();
                    graph.push(format!("[{k}:v]{chain},setpts=PTS-STARTPTS+{a:.3}/TB[ov{k}]"));
                    format!("[ov{k}]")
                }
                None => {
                    // Still pictures are read by the graph itself (the file name is relative to `work`),
                    // so any number of them adds nothing to the command line.
                    graph.push(format!("movie={name}[cp{i}]"));
                    format!("[cp{i}]")
                }
            };
            graph.push(format!("[{last}]{src_label}overlay=0:0:enable='between(t,{a:.3},{b:.3})'[{next}]"));
            last = next;
            continue;
        }
        let Some(m) = media_i.map(|i| &req.media[i]) else { continue };
        let path = PathBuf::from(&m.path);
        let inside = path.canonicalize().ok().zip(media_root.clone()).is_some_and(|(p, r)| p.starts_with(r));
        if !inside {
            return Err("a video or sound on the clip couldn't be found; add it again".into());
        }
        let sound_only = m.kind == "audio";
        if sound_only && (gif || m.volume == 0) {
            continue; // nothing to see, nothing to hear
        }
        let (a, b) = (m.start, m.end);
        if b <= 0.0 || a >= out_length {
            continue;
        }
        let span = m.end - m.start;
        let mut opts: Vec<String> = Vec::new();
        if !sound_only {
            opts.extend(["-stream_loop".into(), "-1".into()]);
        }
        if m.offset > 0.0 {
            opts.extend(["-ss".into(), format!("{:.3}", m.offset)]);
        }
        opts.extend(["-t".into(), format!("{span:.3}")]);
        opts.extend(decode_opts(&path).into_iter().map(String::from));
        inputs.push((opts, short_name(&work, inputs.len(), &path)));
        let k = inputs.len();
        let w = ((m.w * cw as f64).round() as u32).max(2) & !1;
        let h = ((w as f64 / m.aspect.max(0.01)).round() as u32).max(2) & !1;
        let x = (m.x * cw as f64 - w as f64 / 2.0).round() as i64;
        let y = (m.y * ch as f64 - h as f64 / 2.0).round() as i64;
        if !sound_only {
            layer += 1;
            let next = format!("v{layer}");
            let mask = m.mask.as_ref().map(|k| mask_filter(k, w, h)).unwrap_or_default();
            let alpha = m.opacity.filter(|o| *o < 0.999).map(|o| format!(",colorchannelmixer=aa={:.3}", o.clamp(0.0, 1.0))).unwrap_or_default();
            // An animated video sits on a see-through canvas the size of the picture, so the same move and fade as a picture's applies.
            let moving = crate::animfx::overlay_filter(&crate::animfx::Fx { keys: m.fx.keys.clone(), pivot: Some([m.x, m.y]) }, cw, ch, ofps);
            let (x, y, glide) = if moving.is_some() { (0, 0, &[][..]) } else { (x, y, &m.glide[..]) };
            match &moving {
                Some(chain) => graph.push(format!("[{k}:v]scale={w}:{h},format=rgba{mask}{alpha},pad={cw}:{ch}:{}:{}:color=black@0,{chain},setpts=PTS-STARTPTS+{a:.3}/TB[m{k}]", (m.x * cw as f64 - w as f64 / 2.0).round() as i64, (m.y * ch as f64 - h as f64 / 2.0).round() as i64)),
                None => graph.push(format!("[{k}:v]scale={w}:{h},format=rgba{mask}{alpha},setpts=PTS-STARTPTS+{a:.3}/TB[m{k}]")),
            }
            let (xe, ye) = follow_exprs(glide, x, y, cw, ch);
            graph.push(format!(
                "[{last}][m{k}]overlay=x={xe}:y={ye}:eof_action=pass:enable='between(t,{:.3},{b:.3})'[{next}]",
                a.max(0.0)
            ));
            last = next;
        }
        if m.has_audio && m.volume > 0 && !gif {
            let shift = if a >= 0.0 {
                format!("adelay={}:all=1", (a * 1000.0).round() as i64)
            } else {
                format!("atrim=start={:.3},asetpts=PTS-STARTPTS", -a)
            };
            let env = volume_expr(&m.vol_keys, m.offset).map(|x| format!(",volume='{x}':eval=frame")).unwrap_or_default();
            graph.push(format!("[{k}:a]aresample=48000,volume={:.2}{env},{shift}[ma{k}]", m.volume.min(200) as f32 / 100.0));
            media_audio.push(format!("[ma{k}]"));
        }
    }
    // Sounds laid on the timeline join the clip's own sound.
    if !media_audio.is_empty() {
        let mut labels = audio_out.as_ref().map(|a| format!("[{a}]")).unwrap_or_default();
        labels.push_str(&media_audio.concat());
        let n = media_audio.len() + audio_out.is_some() as usize;
        let mix = if req.audio_fx.duck && audio_out.is_some() {
            duck_mix(audio_out.as_deref().unwrap_or("aout"), &media_audio.concat(), media_audio.len())
        } else if n > 1 { format!("{labels}amix=inputs={n}:normalize=0:duration=longest,alimiter=limit=0.97:level=false") } else { format!("{labels}anull") };
        graph.push(format!("{mix}[amixed]"));
        audio_out = Some("amixed".into());
    }
    let has_audio = audio_out.is_some();
    let mut audio_out = audio_out.unwrap_or_else(|| "aout".into());
    // Extra videos play after the edited clip; gaps are black and silent.
    let mut audio_on = has_audio;
    if !req.extras.is_empty() {
        for e in &req.extras {
            let path = PathBuf::from(&e.path);
            let inside = path.canonicalize().ok().zip(media_root.clone()).is_some_and(|(p, r)| p.starts_with(r));
            if !inside {
                return Err("a video added to the timeline couldn't be found; add it again".into());
            }
            inputs.push((extra_input_args(e), short_name(&work, inputs.len(), &path)));
        }
        let fps = info(src)?.fps.round().clamp(1.0, 120.0) as u32;
        let first = inputs.len() - req.extras.len() + 1; // +1: the clip itself is input 0
        let (filters, total) = extras_filters(&req.extras, first, &last, has_audio.then_some(audio_out.as_str()), out_length, cw, ch, fps);
        graph.extend(filters);
        last = "vx".into();
        audio_out = "ax".into();
        audio_on = !gif;
        out_length = total;
    }
    if audio_on {
        if let Some(g) = bleep_graph(&audio_out, &req.audio_fx.bleeps, req.audio_fx.beep, "abp") {
            graph.push(g);
            audio_out = "abp".into();
        }
        if let Some(chain) = req.audio_fx.chain() {
            graph.push(format!("[{audio_out}]{chain}[afx]"));
            audio_out = "afx".into();
        }
    }
    // The crop comes last, so text and images placed inside the frame stay put.
    if let Some(c) = &req.crop {
        graph.push(format!("[{last}]{}[vcrop]", crop_filter(c, cw, ch)));
        last = "vcrop".into();
    }
    // The camera moves the finished picture (after the crop, so it shows what the preview shows).
    {
        let (fw, fh) = req.crop.as_ref().map_or((cw, ch), |c| crop_size(c, cw, ch));
        let cam_fps = info(src)?.fps.round().clamp(1.0, 120.0) as u32;
        let cam = crate::animfx::camera_filter(&req.camera, fw, fh, cam_fps);
        if !cam.is_empty() {
            graph.push(format!("[{last}]{}[vcam]", cam.trim_start_matches(',')));
            last = "vcam".into();
        }
    }
    if gif {
        let fps = req.gif_fps.clamp(5, 30);
        let width = req.gif_width.clamp(160, 1280);
        graph.push(format!(
            "[{last}]fps={fps},scale='min({width},iw)':-2:flags=lanczos,split[g1][g2];\
             [g1]palettegen=stats_mode=diff[pal];[g2][pal]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle[vout]"
        ));
    } else {
        graph.push(format!("[{last}]format=yuv420p[vout]"));
    }

    if mp3 && !audio_on {
        return Err("there's no sound to export; turn a track up first".into());
    }
    let encoders: Vec<&'static str> = if gif {
        vec!["gif"]
    } else if mp3 {
        vec!["mp3"]
    } else {
        // The one that worked last time first, then the rest in order.
        let known = *ENCODER.lock().unwrap_or_else(|e| e.into_inner());
        known.into_iter().chain(ENCODERS.iter().copied().filter(|e| Some(*e) != known)).chain([SAFE_ENCODER]).collect()
    };
    // Written under a temporary name and renamed when complete, so a cancelled
    // or failed export never leaves a broken file (or ruins one being replaced).
    let partial = out.with_extension(format!("partial.{ext}"));
    BUSY.store(true, Ordering::Release);
    CANCEL.store(false, Ordering::Release);
    let _busy = BusyGuard;
    let mut last_error = String::new();
    let mut damaged: Vec<String> = Vec::new();
    let graph_arg = GraphArg::new(&graph.join(";"))?;
    let kind = if gif { "gif" } else if mp3 { "mp3" } else { "mp4" };
    for enc in encoders {
        let mut cmd = tool("ffmpeg.exe")?;
        // Short relative input names and `movie=` pictures keep the command line small
        // however many items are on the timeline; they resolve against `work`.
        cmd.current_dir(&work);
        cmd.args(["-y", "-hide_banner", "-v", "error", "-nostats", "-progress", "pipe:1"]);
        cmd.args(["-ss", &format!("{:.3}", req.start), "-t", &format!("{length:.3}"), "-i"]).arg(std::path::absolute(src).unwrap_or_else(|_| src.to_path_buf()));
        for (opts, path) in &inputs {
            cmd.args(opts).arg("-i").arg(path);
        }
        graph_arg.add_to(&mut cmd);
        if !mp3 {
            cmd.args(["-map", "[vout]"]);
        }
        // Never longer than the edit (a looping video or delayed sound can't stretch it).
        cmd.args(["-t", &format!("{out_length:.3}")]);
        if mp3 {
            cmd.args(["-map", &format!("[{audio_out}]"), "-c:a", "libmp3lame", "-b:a", "192k"]);
        } else if gif {
            cmd.args(["-loop", "0"]);
        } else {
            cmd.args(["-c:v", codec_of(enc)]).args(encoder_args(enc));
            if audio_on {
                cmd.args(["-map", &format!("[{audio_out}]"), "-c:a", "aac", "-b:a", "160k"]);
            }
            cmd.args(["-movflags", "+faststart"]);
        }
        cmd.arg(std::path::absolute(&partial).unwrap_or_else(|_| partial.clone()));
        if mp3 {
            // The picture graph still has to end somewhere; nothing is encoded from it.
            cmd.args(["-t", &format!("{out_length:.3}"), "-map", "[vout]", "-f", "null", "-"]);
        }
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
        tie_to_archy(&child);
        let stderr = child.stderr.take();
        let errors = std::thread::spawn(move || {
            let mut s = String::new();
            if let Some(mut e) = stderr {
                let _ = e.read_to_string(&mut s);
            }
            s
        });
        let mut cancelled = false;
        if let Some(stdout) = child.stdout.take() {
            // FFmpeg reports progress about twice a second; a cancel is checked each time.
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if CANCEL.swap(false, Ordering::AcqRel) {
                    cancelled = true;
                    let _ = child.kill();
                }
                if let Some(us) = line.strip_prefix("out_time_us=").and_then(|v| v.parse::<f64>().ok()) {
                    progress((us / 1e6 / out_length).clamp(0.0, 1.0));
                }
            }
        }
        let ok = child.wait().map(|s| s.success()).unwrap_or(false);
        let err = errors.join().unwrap_or_default();
        if cancelled {
            let _ = std::fs::remove_file(&partial);
            let _ = std::fs::remove_dir_all(&work);
            return Err("cancelled".into());
        }
        if ok {
            // Open the result like a player would before calling it done.
            match verify_output(&partial, out_length, audio_on, kind) {
                Check::Cancelled => {
                    let _ = std::fs::remove_file(&partial);
                    let _ = std::fs::remove_dir_all(&work);
                    return Err("cancelled".into());
                }
                Check::Damaged(why) => {
                    let _ = std::fs::remove_file(&partial);
                    notice(&format!("The export came out damaged ({why}). Trying again a different way."));
                    damaged.push(why);
                    continue;
                }
                Check::Good => {}
            }
            if let Err(e) = std::fs::rename(&partial, &out) {
                let _ = std::fs::remove_file(&partial);
                let _ = std::fs::remove_dir_all(&work);
                return Err(format!("Couldn't save the export to {}: {}", out.display(), crate::projects::io_text(&e)));
            }
            if !gif && !mp3 && enc != SAFE_ENCODER {
                *ENCODER.lock().unwrap_or_else(|e| e.into_inner()) = Some(enc);
            }
            let _ = std::fs::remove_dir_all(&work);
            return Ok(out);
        }
        let _ = std::fs::remove_file(&partial);
        last_error = friendly_error(&err);
        if is_graph_error(&err) {
            // The edit itself is the problem; another encoder would fail the same way.
            break;
        }
    }
    let _ = std::fs::remove_dir_all(&work);
    if !damaged.is_empty() {
        return Err(format!("The export kept coming out damaged ({}). Your edit is safe; try exporting a shorter part, or use Repair on the original clip.", damaged[0]));
    }
    Err(format!("Export failed. {last_error}"))
}

/// Smallest target the compressor accepts (below this the picture falls apart).
pub const MIN_TARGET: u64 = 10_000_000;
pub const MAX_TARGET: u64 = 10_000_000_000;

/// Rate-controlled args: aims at `bps`, never far above it.
fn rate_args(enc: &str, bps: u64) -> Vec<String> {
    let mut a: Vec<String> = match enc {
        "h264_nvenc" => vec!["-preset", "p5", "-rc", "vbr"],
        "h264_amf" => vec!["-quality", "balanced", "-rc", "vbr_peak"],
        "h264_qsv" => vec!["-preset", "medium"],
        _ => vec!["-preset", "veryfast"],
    }
    .into_iter()
    .map(String::from)
    .collect();
    a.extend(["-b:v".into(), bps.to_string(), "-maxrate".into(), (bps * 11 / 10).to_string(), "-bufsize".into(), (bps * 2).to_string()]);
    a
}

/// One re-encode of a clip into a new file with every sound track kept (compress and quick crop).
/// `graph` must leave the picture in `[vout]` and the tracks in `[a0]`, `[a1]`...
struct CopyJob<'a> {
    src: &'a Path,
    /// Start and length in seconds, None for the whole clip.
    range: Option<(f64, f64)>,
    graph: &'a str,
    tracks: usize,
    /// Length of the result, for the progress.
    dur: f64,
    /// AAC bitrate of the first track and of each other one.
    audio_rates: [&'a str; 2],
    partial: &'a Path,
}

impl CopyJob<'_> {
    /// Runs ffmpeg, trying the encoder that worked last time first. Leaves no partial file behind when it fails.
    fn run(&self, video_args: &dyn Fn(&str) -> Vec<String>, progress: &dyn Fn(f64)) -> Result<(), String> {
        let known = *ENCODER.lock().unwrap_or_else(|e| e.into_inner());
        let mut last_error = String::new();
        for enc in known.into_iter().chain(ENCODERS.iter().copied().filter(|e| Some(*e) != known)) {
            let mut cmd = tool("ffmpeg.exe")?;
            cmd.args(["-y", "-hide_banner", "-v", "error", "-nostats", "-progress", "pipe:1"]);
            if let Some((start, len)) = self.range {
                cmd.args(["-ss", &format!("{start:.3}"), "-t", &format!("{len:.3}")]);
            }
            cmd.arg("-i").arg(self.src).args(["-filter_complex", self.graph, "-map", "[vout]"]);
            for t in 0..self.tracks {
                cmd.args(["-map", &format!("[a{t}]")]);
            }
            cmd.args(["-c:v", codec_of(enc)]).args(video_args(enc));
            for t in 0..self.tracks {
                cmd.args([format!("-c:a:{t}"), "aac".into(), format!("-b:a:{t}"), self.audio_rates[t.min(1)].into()]);
            }
            cmd.args(["-movflags", "+faststart"]).arg(self.partial).stdout(Stdio::piped()).stderr(Stdio::piped());
            let mut child = cmd.spawn().map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
            tie_to_archy(&child);
            let stderr = child.stderr.take();
            let errors = std::thread::spawn(move || {
                let mut s = String::new();
                if let Some(mut e) = stderr {
                    let _ = e.read_to_string(&mut s);
                }
                s
            });
            let mut cancelled = false;
            if let Some(stdout) = child.stdout.take() {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if CANCEL.swap(false, Ordering::AcqRel) {
                        cancelled = true;
                        let _ = child.kill();
                    }
                    if let Some(us) = line.strip_prefix("out_time_us=").and_then(|v| v.parse::<f64>().ok()) {
                        progress((us / 1e6 / self.dur).clamp(0.0, 1.0));
                    }
                }
            }
            let ok = child.wait().map(|s| s.success()).unwrap_or(false);
            let err = errors.join().unwrap_or_default();
            if ok && !cancelled {
                *ENCODER.lock().unwrap_or_else(|e| e.into_inner()) = Some(enc);
                return Ok(());
            }
            let _ = std::fs::remove_file(self.partial);
            if cancelled {
                return Err("cancelled".into());
            }
            last_error = err.lines().last().unwrap_or("unknown error").to_string();
        }
        Err(last_error)
    }
}

/// Shortest piece quick crop will save, in seconds.
const MIN_CUT: f64 = 0.5;

/// The part to keep, held inside the clip; an error in plain words when it is too short or nonsense.
fn cut_range(start: f64, end: f64, duration: f64) -> Result<(f64, f64), String> {
    if !start.is_finite() || !end.is_finite() {
        return Err("pick where the clip should start and end".into());
    }
    let (start, end) = (start.clamp(0.0, duration), end.clamp(0.0, duration));
    if end - start < MIN_CUT - 1e-6 {
        return Err(format!("keep at least {MIN_CUT} seconds"));
    }
    Ok((start, end))
}

/// Quick crop: saves `start..end` (seconds) of a clip as a new file next to it, same size and all sound tracks.
/// Re-encoded, because a plain copy could only start on a keyframe. The original is never touched.
pub fn quick_crop(src: &Path, start: f64, end: f64, progress: &dyn Fn(f64)) -> Result<PathBuf, String> {
    let i = info(src)?;
    let (start, end) = cut_range(start, end, i.duration)?;
    let (dur, tracks) = (end - start, i.tracks.len());
    let stem = src.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let out = free_name(src.parent().unwrap_or(Path::new(".")), &stem, "cropped", "mp4");
    let partial = out.with_extension("partial.mp4");
    // the encoders refuse odd sizes, so an odd source loses its last row or column
    let mut graph = vec!["[0:v:0]crop=trunc(iw/2)*2:trunc(ih/2)*2:0:0,format=yuv420p[vout]".to_string()];
    graph.extend((0..tracks).map(|t| format!("[0:a:{t}]aresample=48000[a{t}]")));

    BUSY.store(true, Ordering::Release);
    CANCEL.store(false, Ordering::Release);
    let _busy = BusyGuard;
    let job = CopyJob { src, range: Some((start, dur)), graph: &graph.join(";"), tracks, dur, audio_rates: ["192k", "128k"], partial: &partial };
    job.run(&|enc| encoder_args(enc).iter().map(|s| s.to_string()).collect(), progress)
        .map_err(|e| if e == "cancelled" { e } else { format!("couldn't crop the clip: {e}") })?;
    let bad = match verify_output(&partial, dur, tracks > 0, "mp4") {
        Check::Good => None,
        Check::Cancelled => Some("cancelled".to_string()),
        Check::Damaged(why) => Some(format!("the cropped copy came out damaged ({why}); your clip is untouched")),
    };
    if let Some(why) = bad {
        let _ = std::fs::remove_file(&partial);
        return Err(why);
    }
    std::fs::rename(&partial, &out).map_err(|e| e.to_string())?;
    if tracks > 0 {
        let names: Vec<&str> = i.tracks.iter().map(|s| s.as_str()).collect();
        archy_core::recorder::append_track_names(&out, &names);
    }
    Ok(out)
}

/// Re-encodes a whole clip to about `target` bytes (never more). Every audio
/// track is kept: track 1 (what you heard) plays everywhere, the stems stay
/// as extra tracks so the editor's per-app mix still works on the result.
/// Retries with a smaller budget if the file comes out too big.
pub fn compress(src: &Path, target: u64, progress: &dyn Fn(f64)) -> Result<PathBuf, String> {
    let size = std::fs::metadata(src).map_err(|e| e.to_string())?.len();
    if size < MIN_TARGET {
        return Err("this clip is already under 10 MB".into());
    }
    let target = target.clamp(MIN_TARGET, MAX_TARGET.min(size));
    let i = info(src)?;
    let dur = i.duration.max(0.5);
    let tracks = i.tracks.len();
    let stem = src.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let out = free_name(src.parent().unwrap_or(Path::new(".")), &stem, "compressed", "mp4");
    let partial = out.with_extension("partial.mp4");

    // Audio: track 1 at 96k, each extra stem at 48k.
    let audio_bps: u64 = if tracks == 0 { 0 } else { 96_000 + 48_000 * (tracks as u64 - 1) };
    let fps = i.fps.clamp(1.0, 60.0);
    let (iw, ih) = (i.width.max(2) as f64, i.height.max(2) as f64);

    BUSY.store(true, Ordering::Release);
    CANCEL.store(false, Ordering::Release);
    let _busy = BusyGuard;
    let mut budget = 0.93f64;
    for _attempt in 0..3 {
        let total_bps = (target as f64 * budget * 8.0 / dur) as u64;
        let video_bps = total_bps.saturating_sub(audio_bps).max(100_000);
        // Enough bits per pixel or the picture turns to mush: shrink it instead.
        let mut height = ih;
        while height > 240.0 && video_bps as f64 / (iw * (height / ih) * height * fps) < 0.05 {
            height = (height * 0.75).floor();
        }
        let scale = if height < ih { format!("scale=-2:{}:flags=bicubic,", (height as u32) & !1) } else { String::new() };
        let mut graph = vec![format!("[0:v]{scale}fps={fps:.3},format=yuv420p[vout]")];
        if tracks > 0 {
            // Track 1 from the file; if only stems exist the first is all there is.
            graph.push("[0:a:0]aresample=48000[a0]".into());
            for t in 1..tracks {
                graph.push(format!("[0:a:{t}]aresample=48000[a{t}]"));
            }
        }
        let job = CopyJob { src, range: None, graph: &graph.join(";"), tracks, dur, audio_rates: ["96k", "48k"], partial: &partial };
        job.run(&|enc| rate_args(enc, video_bps), progress).map_err(|e| if e == "cancelled" { e } else { format!("compression failed: {e}") })?;
        let got = std::fs::metadata(&partial).map(|m| m.len()).unwrap_or(u64::MAX);
        if got <= target || _attempt == 2 {
            if got > target && _attempt == 2 {
                let _ = std::fs::remove_file(&partial);
                return Err("couldn't get it that small; try a bigger size".into());
            }
            std::fs::rename(&partial, &out).map_err(|e| e.to_string())?;
            if tracks > 0 {
                let names: Vec<String> = i.tracks.clone();
                let refs: Vec<&str> = names.iter().map(|s| s.as_str()).collect();
                archy_core::recorder::append_track_names(&out, &refs);
            }
            return Ok(out);
        }
        budget *= target as f64 / got as f64 * 0.95;
    }
    unreachable!()
}

// ---------- repair ----------
/// What `repair` made.
#[derive(Serialize)]
pub struct Repaired {
    pub path: String,
    /// True when the picture couldn't be saved: the sound is back, under a black picture.
    pub audio_only: bool,
    pub duration: f64,
    /// True when the clip had no "Everything" track (it was never recorded) and one was built by mixing the tracks that exist.
    pub mixed_everything: bool,
}

/// True when `names` come from a real track trailer and none of them is "Everything".
fn lacks_everything(names: &[String]) -> bool {
    !names.is_empty() && !names.iter().any(|n| n.starts_with("Track ")) && !names.iter().any(|n| n == "Everything")
}

/// Puts a new first "Everything" track into `clip` by mixing every sound track it has, so players
/// that only play track 1 (VLC) and the editor hear the game, Discord and app sound. Returns false when nothing changed.
fn add_everything_mix(clip: &Path, tracks: usize) -> bool {
    if tracks == 0 {
        return false;
    }
    let tmp = clip.with_extension("mix.mp4");
    let inputs: String = (0..tracks).map(|i| format!("[0:a:{i}]")).collect();
    let graph = if tracks == 1 { "[0:a:0]anull[mix]".to_string() } else { format!("{inputs}amix=inputs={tracks}:normalize=0:duration=longest,alimiter=limit=0.95[mix]") };
    let args: Vec<std::ffi::OsString> = ["-i"].map(Into::into).into_iter().chain([clip.as_os_str().to_owned()])
        .chain(["-filter_complex", &graph, "-map", "0:v?", "-map", "[mix]", "-map", "0:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart"].map(Into::into))
        .chain([tmp.clone().into_os_string()]).collect();
    let ok = run_repair(args).is_ok() && audio_count(&tmp) == tracks + 1 && std::fs::rename(&tmp, clip).is_ok();
    let _ = std::fs::remove_file(&tmp);
    ok
}

/// Replaces the sound of `out` with every sound track of `src`, decoded through damage and re-encoded.
/// Keeps `out` untouched unless all `want` tracks come out. Returns whether it did.
fn rescue_audio(out: &Path, src: &Path, want: usize) -> bool {
    let tmp = out.with_extension("rescue.mp4");
    let mut a: Vec<std::ffi::OsString> = ["-i"].map(Into::into).into();
    a.push(out.as_os_str().to_owned());
    a.extend(DEEP_PROBE.iter().map(|x| (*x).into()));
    a.extend(["-fflags", "+genpts+igndts", "-i"].map(Into::into));
    a.push(src.as_os_str().to_owned());
    a.extend(["-map", "0:v?", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-af", "aresample=async=1:first_pts=0", "-movflags", "+faststart"].map(Into::into));
    a.push(tmp.clone().into_os_string());
    let ok = run_repair(a).is_ok() && audio_count(&tmp) == want && std::fs::rename(&tmp, out).is_ok();
    let _ = std::fs::remove_file(&tmp);
    ok
}

/// `<name> (repaired).mp4` beside the original, or `(repaired 2)` and so on: never an existing file.
fn repair_target(src: &Path) -> PathBuf {
    let stem = src.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "clip".into());
    // A half-written "<name>.partial.mp4" becomes "<name> (repaired).mp4".
    let stem = stem.strip_suffix(".partial").map(str::to_string).unwrap_or(stem);
    let dir = src.parent().map(Path::to_path_buf).unwrap_or_default();
    (1u32..)
        .map(|n| dir.join(if n == 1 { format!("{stem} (repaired).mp4") } else { format!("{stem} (repaired {n}).mp4") }))
        .find(|p| !p.exists())
        .expect("an unused name exists")
}

/// One repair attempt may not run longer than this: a stuck ffmpeg must not hang the repair forever.
const REPAIR_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20 * 60);

fn run_repair(args: impl IntoIterator<Item = std::ffi::OsString>) -> Result<(), String> {
    run_repair_within(args, REPAIR_TIMEOUT)
}

fn run_repair_within(args: impl IntoIterator<Item = std::ffi::OsString>, limit: std::time::Duration) -> Result<(), String> {
    let mut child = tool("ffmpeg.exe")?
        .args(["-y", "-v", "error", "-err_detect", "ignore_err"])
        .args(args)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("couldn't run ffmpeg: {e}"))?;
    let mut pipe = child.stderr.take();
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(p) = pipe.as_mut() {
            let _ = std::io::Read::read_to_string(p, &mut text);
        }
        text
    });
    let started = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Ok(s),
            Ok(None) if started.elapsed() > limit => {
                let _ = child.kill();
                let _ = child.wait();
                break Err("ffmpeg took too long and was stopped".to_string());
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(100)),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(format!("couldn't wait for ffmpeg: {e}"));
            }
        }
    };
    let stderr = reader.join().unwrap_or_default();
    // A damaged tail makes ffmpeg exit non-zero even when it wrote everything it could read: the caller checks the file.
    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(_) => Err(stderr.trim().to_string()),
        Err(e) => Err(e),
    }
}

/// The repaired file plays, has a picture, and its first seconds decode.
fn usable(path: &Path) -> Option<ClipInfo> {
    std::fs::metadata(path).ok().filter(|m| m.len() > 0)?;
    let i = info(path).ok().filter(|i| i.duration > 0.0 && i.width > 0)?;
    let head = tool("ffmpeg.exe").ok().and_then(|mut c| {
        c.args(["-v", "error", "-t", "3", "-i"]).arg(path).args(["-f", "null", "-"]).stdin(Stdio::null()).output().ok()
    });
    // If ffmpeg itself can't run here the earlier probe is all the proof there is.
    head.is_none_or(|o| o.status.success()).then_some(i)
}

/// Half-written clips (`*.partial.mp4`) a crash left behind in `folder`: they are hidden from the library
/// and have no index, so the clip looked wiped. Each one old enough to not be in use is rebuilt into
/// "<name> (repaired).mp4" and only then removed. Returns the recovered clips.
pub fn recover_orphans(folder: &Path, min_age: std::time::Duration) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for e in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let p = e.path();
        let name = p.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
        if !name.ends_with(".partial.mp4") || name.ends_with(".import.partial.mp4") {   // an unfinished drag-and-drop import is not a crashed recording
            continue;
        }
        let idle = e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|a| a >= min_age));
        if !idle {
            continue;
        }
        // A finished clip of the same name exists: the partial is only a leftover.
        let finished = p.with_file_name(format!("{}.mp4", p.file_name().unwrap().to_string_lossy().trim_end_matches(".partial.mp4").trim_end_matches(".PARTIAL.mp4")));
        if finished.is_file() {
            let _ = std::fs::remove_file(&p);
            continue;
        }
        if let Ok(r) = repair(&p) {
            let _ = std::fs::remove_file(&p);
            found.push(PathBuf::from(r.path));
        }
    }
    found
}

/// How many audio streams ffprobe can find in `path`.
fn audio_count(path: &Path) -> usize {
    tool("ffprobe.exe")
        .ok()
        .and_then(|mut c| c.args(["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_type", "-of", "csv=p=0"]).arg(path).output().ok())
        .map_or(0, |o| String::from_utf8_lossy(&o.stdout).matches("audio").count())
}

/// Wide probing so a damaged header or a late-starting stream is still found.
const DEEP_PROBE: [&str; 4] = ["-probesize", "200M", "-analyzeduration", "200M"];

/// Candidate quality: a picture first, then the most sound tracks, then the longest.
fn score(i: &ClipInfo) -> (usize, f64) {
    (i.tracks.len(), i.duration)
}

type Candidate = Option<(u32, ClipInfo, bool)>;

/// Keeps `path`'s result in `best` if it beats it: any picture beats sound-only, then more tracks, then longer.
fn consider(best: &mut Candidate, path: &Path, n: u32, audio_only: bool) {
    let Some(i) = usable(path) else { return };
    let better = best.as_ref().is_none_or(|(_, b, bo)| (*bo && !audio_only) || (*bo == audio_only && score(&i) > score(b)));
    if better { *best = Some((n, i, audio_only)); }
}

/// Brings a damaged clip back into a NEW file beside it; the original is only ever read, so a
/// failed repair costs nothing. Several recoveries are tried and the fullest result is kept:
/// 1) every readable picture and sound copied as it is, 2) the same without dropping odd frames
/// or trusting timestamps, 3) picture and sound decoded through the damage and re-encoded,
/// 4) the sound alone under a black picture. Each result lands in a temporary file; only the winner is renamed.
pub fn repair(src: &Path) -> Result<Repaired, String> {
    if !src.is_file() {
        return Err("The clip isn't there any more".into());
    }
    let out = repair_target(src);
    let tmp = |n: u32| out.with_extension(format!("part{n}.mp4"));
    let input = |extra: &[&str]| -> Vec<std::ffi::OsString> {
        let mut a: Vec<std::ffi::OsString> = DEEP_PROBE.iter().map(|x| (*x).into()).collect();
        a.extend(extra.iter().map(|x| (*x).into()));
        a.push("-i".into());
        a.push(src.as_os_str().to_owned());
        a
    };
    let want_tracks = audio_count(src);
    let mut best: Candidate = None;
    let full = |ok: &Candidate| ok.as_ref().is_some_and(|(_, i, ao)| !*ao && i.tracks.len() >= want_tracks);
    let copy = |n: u32, flags: &[&str]| {
        let mut a = input(flags);
        a.extend(["-map", "0:v?", "-map", "0:a?", "-c", "copy", "-movflags", "+faststart"].map(Into::into));
        a.push(tmp(n).into_os_string());
        let _ = run_repair(a);
    };
    copy(1, &["-fflags", "+genpts+discardcorrupt"]);
    consider(&mut best, &tmp(1), 1, false);
    copy(2, &["-fflags", "+genpts+igndts+ignidx", "-ignore_unknown"]);
    consider(&mut best, &tmp(2), 2, false);
    if !full(&best) {
        // Decode through the damage: concealed errors, fresh timestamps, new encode.
        let mut a = input(&["-fflags", "+genpts+igndts", "-ec", "favor_inter"]);
        a.extend(["-map", "0:v?", "-map", "0:a?", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "160k", "-af", "aresample=async=1:first_pts=0", "-movflags", "+faststart"].map(Into::into));
        a.push(tmp(3).into_os_string());
        let _ = run_repair(a);
        consider(&mut best, &tmp(3), 3, false);
    }
    if best.is_none() && want_tracks > 0 {
        // No usable picture: the sounds, kept in sync, under a black picture the editor can open.
        let mut a: Vec<std::ffi::OsString> = ["-f", "lavfi", "-i", "color=c=black:s=1280x720:r=5"].map(Into::into).to_vec();
        a.extend(input(&[]));
        a.extend(["-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "40", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-shortest", "-movflags", "+faststart"].map(Into::into));
        a.push(tmp(4).into_os_string());
        let _ = run_repair(a);
        consider(&mut best, &tmp(4), 4, true);
    }
    let winner = best.as_ref().map(|(n, i, ao)| (*n, i.duration, *ao, i.tracks.len()));
    let kept = winner.and_then(|(n, d, ao, tr)| std::fs::rename(tmp(n), &out).ok().map(|_| (d, ao, tr)));
    for n in 1..=4 {
        let _ = std::fs::remove_file(tmp(n));
    }
    let (duration, audio_only, tracks) = kept.ok_or("Nothing in this clip could be brought back. The original is untouched.")?;
    // A copy that lost sound tracks the original still has: decode every track of the original and
    // lay it under the repaired picture.
    let tracks = if !audio_only && tracks < want_tracks && rescue_audio(&out, src, want_tracks) { want_tracks } else { tracks };
    let mut names = track_names(src, tracks);
    let mixed_everything = lacks_everything(&names) && add_everything_mix(&out, tracks);
    if mixed_everything {
        names.insert(0, "Everything".into());
    }
    let refs: Vec<&str> = names.iter().map(String::as_str).collect();
    archy_core::recorder::append_track_names(&out, &refs);
    Ok(Repaired { path: out.to_string_lossy().into_owned(), audio_only, duration, mixed_everything })
}

#[cfg(test)]
mod tests {
    #[test]
    fn censor_graph_names_each_mode_and_rejects_unknown_ones() {
        use super::{censor_filters, Censor};
        let mk = |mode: &str| Censor { mode: mode.into(), start: 1.0, end: 2.0, x: 0.5, y: 0.5, w: 0.2, h: 0.2, amount: 0.5, glide: vec![] };
        let blur = censor_filters(&mk("blur"), 0, "v0", "v1", 1280, 720).unwrap().join(";");
        assert!(blur.contains("gblur") && blur.contains("[v1]") && blur.contains("between(t,1.000,2.000)"), "{blur}");
        let mosaic = censor_filters(&mk("mosaic"), 1, "v0", "v1", 1280, 720).unwrap().join(";");
        assert!(mosaic.contains("flags=neighbor"), "{mosaic}");
        let spot = censor_filters(&mk("spotlight"), 2, "v0", "v1", 1280, 720).unwrap().join(";");
        assert!(spot.contains("eq=brightness=-"), "{spot}");
        let boxed = censor_filters(&mk("box"), 3, "v0", "v1", 1280, 720).unwrap().join(";");
        assert!(boxed.contains("drawbox=") && boxed.contains("color=black") && boxed.contains("[v1]"), "{boxed}");
        assert!(censor_filters(&mk("zap"), 0, "v0", "v1", 1280, 720).is_err());
        // The patch is 256 x 144 centred: top left at (512, 288), kept inside the picture.
        assert!(blur.contains("crop=256:144:x='(512.00000)':y='(288.00000)'"), "{blur}");
        let mut edge = mk("blur");
        edge.x = 0.99;
        let e = censor_filters(&edge, 0, "v0", "v1", 1280, 720).unwrap().join(";");
        assert!(e.contains("x='(1024.00000)'"), "kept inside the picture: {e}");
    }

    /// Runs each cover-up graph through the real FFmpeg: inside the patch the picture changes, outside it does not
    /// (a spotlight is the other way round), and a gliding patch moves.
    #[test]
    fn censors_change_only_their_patch_in_a_real_render() {
        use super::{censor_filters, tool, Censor};
        let raw = |graph: &str, at: f64| -> Vec<u8> {
            let out = tool("ffmpeg.exe").unwrap()
                .args(["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=10:d=2", "-filter_complex", graph])
                .args(["-map", "[out]", "-ss", &format!("{at}"), "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-"])
                .output().expect("ffmpeg runs");
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            out.stdout
        };
        let plain = raw("[0:v]null[out]", 1.0);
        let diff = |a: &[u8], b: &[u8], x0: usize, x1: usize| -> usize {
            (45..135).flat_map(|y| (x0..x1).map(move |x| y * 320 + x)).filter(|&i| a[i].abs_diff(b[i]) > 12).count()
        };
        for mode in ["blur", "mosaic", "spotlight", "box"] {
            let c = Censor { mode: mode.into(), start: 0.0, end: 2.0, x: 0.25, y: 0.5, w: 0.25, h: 0.5, amount: 0.8, glide: vec![] };
            let mut g = censor_filters(&c, 0, "v0", "v1", 320, 180).unwrap();
            g.insert(0, "[0:v]null[v0]".into());
            let shot = raw(&format!("{};[v1]null[out]", g.join(";")), 1.0);
            let (inside, outside) = (diff(&plain, &shot, 40, 120), diff(&plain, &shot, 200, 320));
            if mode == "spotlight" {
                assert!(outside > 1000 && inside < 200, "{mode}: inside {inside}, outside {outside}");
            } else {
                assert!(inside > 300 && outside == 0, "{mode}: inside {inside}, outside {outside}");
            }
        }
        // Glide: the patch starts left and ends right.
        let c = Censor { mode: "blur".into(), start: 0.0, end: 2.0, x: 0.25, y: 0.5, w: 0.25, h: 0.5, amount: 0.8, glide: vec![[0.0, 0.0, 0.0], [2.0, 0.5, 0.0]] };
        let mut g = censor_filters(&c, 0, "v0", "v1", 320, 180).unwrap();
        g.insert(0, "[0:v]null[v0]".into());
        let g = format!("{};[v1]null[out]", g.join(";"));
        let late = raw(&g, 1.9);
        let plain_late = raw("[0:v]null[out]", 1.9);
        assert!(diff(&plain_late, &late, 200, 280) > 300 && diff(&plain_late, &late, 0, 100) == 0, "the patch should be on the right by 1.9 s");
    }

    #[test]
    fn glide_exprs_move_with_time_and_stay_put_without_a_path() {
        use super::follow_exprs;
        assert_eq!(follow_exprs(&[], 10, 20, 1000, 500), ("10".to_string(), "20".to_string()));
        let (x, y) = follow_exprs(&[[0.0, 0.0, 0.0], [2.0, 0.1, 0.0]], 10, 20, 1000, 500);
        assert!(x.starts_with("'if(lt(t,") && x.contains("110.00000"), "{x}");
        assert_eq!(y, "'(20.00000)'");
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("archy-repair-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn make(args: &[&str], out: &std::path::Path) {
        let r = super::tool("ffmpeg.exe").unwrap().args(["-y", "-v", "error"]).args(args).arg(out).output().unwrap();
        assert!(r.status.success(), "{}", String::from_utf8_lossy(&r.stderr));
    }

    #[test]
    fn repair_rebuilds_a_session_cut_off_mid_write_and_never_touches_the_original() {
        let dir = scratch("cut");
        let src = dir.join("session.mp4");
        make(&["-f", "lavfi", "-i", "testsrc=s=320x180:r=30:d=6", "-f", "lavfi", "-i", "sine=d=6", "-c:v", "libx264", "-g", "30",
            "-c:a", "aac", "-movflags", "frag_keyframe+empty_moov"], &src);
        let bytes = std::fs::read(&src).unwrap();
        std::fs::write(&src, &bytes[..bytes.len() * 7 / 10]).unwrap();   // power cut mid-fragment
        let before = std::fs::read(&src).unwrap();
        let r = super::repair(&src).expect("repairs");
        assert!(!r.audio_only && r.duration > 1.0);
        assert!(r.path.ends_with("session (repaired).mp4"));
        assert_eq!(std::fs::read(&src).unwrap(), before, "original must stay byte for byte");
        let again = super::repair(&src).expect("a second repair makes another copy");
        assert!(again.path.ends_with("session (repaired 2).mp4"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repair_keeps_the_sound_under_a_black_picture_when_there_is_no_picture() {
        let dir = scratch("audio");
        let src = dir.join("sound.mp4");
        make(&["-f", "lavfi", "-i", "sine=d=4", "-c:a", "aac", "-vn", "-f", "ipod"], &src);
        let r = super::repair(&src).expect("audio comes back");
        assert!(r.audio_only && r.duration > 3.0);
        assert!(super::info(std::path::Path::new(&r.path)).unwrap().width > 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repair_builds_an_everything_track_when_the_clip_has_none() {
        let dir = scratch("mix");
        let src = dir.join("nomic.mp4");
        make(&["-f", "lavfi", "-i", "testsrc=s=320x180:r=30:d=4", "-f", "lavfi", "-i", "sine=d=4", "-f", "lavfi", "-i", "sine=f=800:d=4",
            "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-c:a", "aac"], &src);
        archy_core::recorder::append_track_names(&src, &["Game", "Discord"]);
        let r = super::repair(&src).expect("repairs");
        assert!(r.mixed_everything);
        let p = std::path::Path::new(&r.path);
        let i = super::info(p).unwrap();
        assert_eq!(i.tracks.len(), 3);
        assert_eq!(super::track_names(p, 3), ["Everything", "Game", "Discord"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lacks_everything_only_trusts_a_real_trailer() {
        let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(super::lacks_everything(&v(&["Game", "Discord"])));
        assert!(!super::lacks_everything(&v(&["Everything", "Game"])));
        assert!(!super::lacks_everything(&v(&["Track 1", "Track 2"])));
        assert!(!super::lacks_everything(&[]));
    }

    #[test]
    fn repair_keeps_every_sound_track_and_survives_garbage_in_the_middle() {
        let dir = scratch("tracks");
        let src = dir.join("two.mp4");
        make(&["-f", "lavfi", "-i", "testsrc=s=320x180:r=30:d=6", "-f", "lavfi", "-i", "sine=d=6", "-f", "lavfi", "-i", "sine=f=800:d=6",
            "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-g", "30", "-c:a", "aac", "-movflags", "frag_keyframe+empty_moov"], &src);
        let mut bytes = std::fs::read(&src).unwrap();
        let mid = bytes.len() / 2;
        bytes[mid..mid + 600].fill(0xAB);   // a bad sector in the middle
        std::fs::write(&src, &bytes).unwrap();
        let r = super::repair(&src).expect("repairs");
        assert!(!r.audio_only);
        assert_eq!(super::info(std::path::Path::new(&r.path)).unwrap().tracks.len(), 2, "both sound tracks kept");
        assert!(std::fs::read_dir(&dir).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().contains(".part")), "no temp files left");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_half_written_partial_clip_is_recovered_as_a_normal_clip() {
        let dir = scratch("orphan");
        let src = dir.join("Roblox 12-00.partial.mp4");
        make(&["-f", "lavfi", "-i", "testsrc=s=320x180:r=30:d=6", "-f", "lavfi", "-i", "sine=d=6", "-c:v", "libx264", "-g", "30",
            "-c:a", "aac", "-movflags", "frag_keyframe+empty_moov"], &src);
        let bytes = std::fs::read(&src).unwrap();
        std::fs::write(&src, &bytes[..bytes.len() * 7 / 10]).unwrap();
        // Too fresh: a save may still be writing it.
        assert!(super::recover_orphans(&dir, std::time::Duration::from_secs(3600)).is_empty());
        assert!(src.exists());
        let got = super::recover_orphans(&dir, std::time::Duration::ZERO);
        assert_eq!(got.len(), 1);
        assert!(got[0].ends_with("Roblox 12-00 (repaired).mp4"), "{got:?}");
        assert!(super::info(&got[0]).unwrap().duration > 1.0);
        assert!(!src.exists(), "the partial goes only after the copy works");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_partial_beside_its_finished_clip_is_just_removed_and_garbage_is_kept() {
        let dir = scratch("leftover");
        std::fs::write(dir.join("a.mp4"), b"x").unwrap();
        std::fs::write(dir.join("a.partial.mp4"), b"y").unwrap();
        std::fs::write(dir.join("b.partial.mp4"), vec![7u8; 4096]).unwrap();
        assert!(super::recover_orphans(&dir, std::time::Duration::ZERO).is_empty());
        assert!(!dir.join("a.partial.mp4").exists());
        assert!(dir.join("b.partial.mp4").exists(), "an unrecoverable file is never deleted");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_stuck_ffmpeg_is_stopped_at_the_time_limit() {
        let r = super::run_repair_within(["-f", "lavfi", "-i", "testsrc=s=64x64:r=30", "-f", "null", "-"].map(Into::into), std::time::Duration::from_millis(500));
        assert!(r.unwrap_err().contains("too long"));
    }

    #[test]
    fn export_helpers_classify_errors_and_paths() {
        use std::path::Path;
        assert_eq!(super::codec_of(super::SAFE_ENCODER), "libx264");
        assert_eq!(super::codec_of("h264_nvenc"), "h264_nvenc");
        assert!(super::friendly_error("x\nNo space left on device").contains("disk is full"));
        assert!(super::friendly_error("Permission denied").contains("open in another program"));
        assert_eq!(super::friendly_error("a\nlast line\n\n"), "FFmpeg said: last line");
        assert!(super::friendly_error("Error parsing filterchain").contains("3D camera or Bleep"), "a bad filter graph names the likely culprits");
        assert!(super::is_graph_error("Error initializing complex filters"));
        assert!(super::is_graph_error("Permission denied"));
        assert!(!super::is_graph_error("Error while opening encoder"));
        let d = scratch("same");
        let f = d.join("A.mp4");
        assert!(super::same_file(&f, &d.join("a.MP4")), "Windows names ignore case");
        assert!(!super::same_file(&f, &d.join("b.mp4")));
        assert!(super::same_file(Path::new("x.mp4"), Path::new("./x.mp4")));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn verify_output_flags_empty_short_and_garbage_files() {
        let d = scratch("verify");
        let tiny = d.join("t.mp4");
        std::fs::write(&tiny, b"abc").unwrap();
        assert!(matches!(super::verify_output(&tiny, 5.0, true, "mp4"), super::Check::Damaged(m) if m.contains("empty")));
        let junk = d.join("j.mp4");
        std::fs::write(&junk, vec![9u8; 4096]).unwrap();
        assert!(matches!(super::verify_output(&junk, 5.0, true, "mp4"), super::Check::Damaged(_)));
        let good = d.join("g.mp4");
        make(&["-f", "lavfi", "-i", "testsrc=s=160x90:r=30:d=3", "-f", "lavfi", "-i", "sine=d=3", "-c:v", "libx264", "-c:a", "aac"], &good);
        assert_eq!(super::verify_output(&good, 3.0, true, "mp4"), super::Check::Good);
        assert!(matches!(super::verify_output(&good, 30.0, true, "mp4"), super::Check::Damaged(m) if m.contains("long")));
        let silent = d.join("s.mp4");
        make(&["-f", "lavfi", "-i", "testsrc=s=160x90:r=30:d=3", "-c:v", "libx264"], &silent);
        assert!(matches!(super::verify_output(&silent, 3.0, true, "mp4"), super::Check::Damaged(m) if m.contains("sound")));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn repair_of_garbage_fails_cleanly_and_leaves_no_copy() {
        let dir = scratch("junk");
        let src = dir.join("junk.mp4");
        std::fs::write(&src, vec![7u8; 4096]).unwrap();
        assert!(super::repair(&src).is_err());
        assert!(!dir.join("junk (repaired).mp4").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn short_graph_goes_inline_and_long_graph_goes_to_a_temp_file_removed_on_drop() {
        let short = super::GraphArg::new("a;b").unwrap();
        assert!(short.inline.is_some() && short.file.is_none());
        let long = super::GraphArg::new(&"x".repeat(super::MAX_INLINE_GRAPH + 1)).unwrap();
        let path = long.file.clone().expect("long graph uses a file");
        assert!(path.exists() && long.inline.is_none());
        drop(long);
        assert!(!path.exists());
    }

    #[test]
    fn speed_becomes_valid_atempo_steps() {
        assert_eq!(super::tempo_chain(1.0), "");
        assert_eq!(super::tempo_chain(0.5), "atempo=0.5000");
        assert_eq!(super::tempo_chain(0.25), "atempo=0.5,atempo=0.5000");
        assert_eq!(super::tempo_chain(4.0), "atempo=2,atempo=2.0000");
    }

    #[test]
    fn sections_split_slow_and_zoom() {
        let secs = [
            Section { start: 0.0, end: 1.5, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
            Section { start: 3.0, end: 5.0, speed: 0.5, zoom: 2.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
        ];
        let (f, v, a) = super::section_filters(&secs, "v3", Some("aout"), 1920, 1080, 30);
        assert_eq!((v.as_str(), a.as_deref()), ("vsec", Some("asec")));
        assert_eq!(f[0], "[v3]split=2[sv0][sv1]");
        assert_eq!(f[1], "[aout]asplit=2[sa0][sa1]");
        assert!(f[4].contains("trim=start=3.000:end=5.000,setpts=(PTS-STARTPTS)/0.5000,crop=iw/2.000:ih/2.000:(iw-ow)*0.5000:(ih-oh)*0.5000,scale=1920:1080"));
        assert!(f[5].contains("atempo=0.5000"));
        assert_eq!(f.last().unwrap(), "[pv0][pa0][pv1][pa1]concat=n=2:v=1:a=1[vsec][asec]");
        // A GIF has no sound.
        let (f, _, a) = super::section_filters(&secs[..1], "v0", None, 640, 360, 30);
        assert!(a.is_none());
        assert_eq!(f.last().unwrap(), "[pv0]concat=n=1:v=1:a=0[vsec]");
    }

    #[test]
    fn zoom_keys_replace_the_crop_and_move_with_a_trimmed_start() {
        let json = r#"{"start":2.0,"end":8.0,"speed":2.0,"zoom":1.5,"zoom_keys":[[0.0,1.0,0.5,0.5],[3.0,2.0,0.2,0.8]]}"#;
        let part: Section = serde_json::from_str(json).unwrap();
        let (f, _, _) = super::section_filters(&[part.clone()], "v0", None, 1920, 1080, 60);
        assert!(f[0].contains("fps=60,scale=1920:1080,format=yuv420p,perspective=") && !f[0].contains("crop="), "{}", f[0]);
        // two source seconds cut off the front at 2x speed = one output second
        assert_eq!(super::shifted_zoom(&part.zoom_keys, 1.0), vec![[-1.0, 1.0, 0.5, 0.5], [2.0, 2.0, 0.2, 0.8]]);
        assert_eq!(super::shifted_zoom(&[[0.0, f64::NAN, 0.0, 0.0], [0.0, 9.0, -1.0, 2.0]], 0.0), vec![[0.0, 4.0, 0.0, 1.0]]);
    }

    /// Luma of one row, every frame, for a white edge that a zoom pushes sideways.
    #[test]
    fn a_moving_zoom_glides_every_frame_in_a_real_render() {
        // The left half is white; zooming 1x -> 3x about the left edge moves the border from x=160 to x=480 of 640.
        let zoom: Vec<[f64; 4]> = vec![[0.0, 1.0, 0.0, 0.5], [2.0, 3.0, 0.0, 0.5]];
        let part: Section = serde_json::from_value(serde_json::json!({ "start": 0.0, "end": 2.0, "speed": 1.0, "zoom": 1.0, "zoom_keys": zoom })).unwrap();
        let (f, v, _) = super::section_filters(&[part], "in", None, 640, 360, 30);
        let graph = format!("color=c=black:s=640x360:r=30:d=2,drawbox=x=0:y=0:w=160:h=360:c=white:t=fill[in];{};[{v}]crop=640:2:0:180,format=gray[o]", f.join(";"));
        let out = super::tool("ffmpeg.exe").unwrap()
            .args(["-v", "error", "-filter_complex", &graph, "-map", "[o]", "-f", "rawvideo", "-"]).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let edges: Vec<f64> = out.stdout.chunks(1280).map(|p| p[..640].iter().filter(|v| **v > 127).count() as f64).collect();
        assert_eq!(edges.len(), 60);
        assert!((edges[0] - 160.0).abs() <= 3.0, "starts unzoomed: {}", edges[0]);
        assert!((edges[30] - 320.0).abs() <= 3.0, "2x halfway: {}", edges[30]);
        let steps: Vec<f64> = edges.windows(2).map(|w| w[1] - w[0]).collect();
        assert!(steps.iter().all(|s| (3.0..=8.0).contains(s)), "even steps of about 5.3 px, no jumps: {steps:?}");
    }

    #[test]
    fn cut_range_stays_inside_the_clip_and_refuses_nonsense() {
        assert_eq!(super::cut_range(2.0, 7.5, 10.0), Ok((2.0, 7.5)));
        assert_eq!(super::cut_range(-3.0, 99.0, 10.0), Ok((0.0, 10.0)));
        assert!(super::cut_range(5.0, 5.2, 10.0).unwrap_err().contains("at least"));
        assert!(super::cut_range(8.0, 3.0, 10.0).is_err());
        assert!(super::cut_range(f64::NAN, 3.0, 10.0).is_err());
    }

    #[test]
    fn quick_crop_saves_the_exact_part_with_every_track_and_leaves_the_original_alone() {
        let d = scratch("quickcrop");
        let src = d.join("clip.mp4");
        // one keyframe only, so a plain stream copy could not start at 2.4 s
        make(&["-f", "lavfi", "-i", "testsrc=s=320x180:r=30:d=6", "-f", "lavfi", "-i", "sine=d=6", "-f", "lavfi", "-i", "sine=f=900:d=6",
            "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-g", "999", "-c:a", "aac"], &src);
        let before = std::fs::read(&src).unwrap();
        let first = super::quick_crop(&src, 2.4, 4.9, &|_| {}).unwrap();
        assert_eq!(first.file_name().unwrap(), "clip (cropped).mp4");
        let i = super::info(&first).unwrap();
        assert!((i.duration - 2.5).abs() < 0.1, "{}", i.duration);
        assert_eq!((i.width, i.height, i.tracks.len()), (320, 180, 2));
        let second = super::quick_crop(&src, 0.0, 1.0, &|_| {}).unwrap();
        assert_eq!(second.file_name().unwrap(), "clip (cropped 2).mp4");
        assert!(super::quick_crop(&src, 3.0, 3.1, &|_| {}).is_err());
        assert_eq!(std::fs::read(&src).unwrap(), before);
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 3, "no partial files left");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn quick_crop_takes_a_silent_clip_with_an_odd_size() {
        let d = scratch("quickcropodd");
        let src = d.join("odd.mp4");
        make(&["-f", "lavfi", "-i", "testsrc=s=321x181:r=30:d=3", "-c:v", "libx264", "-pix_fmt", "yuv444p"], &src);
        let i = super::info(&super::quick_crop(&src, 1.0, 2.0, &|_| {}).unwrap()).unwrap();
        assert_eq!((i.width, i.height, i.tracks.len()), (320, 180, 0));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_freeze_frame_holds_one_picture_in_silence() {
        let secs = [
            Section { start: 0.0, end: 2.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
            Section { start: 2.0, end: 7.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: true, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
            Section { start: 2.0, end: 4.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
        ];
        let (f, _, _) = super::section_filters(&secs, "v0", Some("a0"), 1920, 1080, 30);
        let hold = f.iter().find(|l| l.contains("tpad=stop_mode=clone")).expect("freeze filter");
        assert!(hold.contains("trim=start=2.000:end=2.100") && hold.contains("stop_duration=5.000") && hold.contains("trim=duration=5.000"));
        assert!(f.iter().any(|l| l.ends_with("[pa1]") && l.starts_with("anullsrc") && l.contains("atrim=duration=5.000")));
        assert!(f.iter().any(|l| l == "[sa1]anullsink"));
        assert_eq!(f.last().unwrap(), "[pv0][pa0][pv1][pa1][pv2][pa2]concat=n=3:v=1:a=1[vsec][asec]");
    }

    #[test]
    fn tempo_chain_reaches_ten_times_slower_and_a_hundred_times_faster() {
        let product = |s: f64| super::tempo_chain(s).split(',').filter(|p| !p.is_empty()).map(|p| p.trim_start_matches("atempo=").parse::<f64>().unwrap()).product::<f64>();
        assert!((product(100.0) - 100.0).abs() < 0.01 && (product(0.1) - 0.1).abs() < 0.001 && (product(500.0) - 100.0).abs() < 0.01);
        assert!(super::tempo_chain(1.0).is_empty());
    }

    #[test]
    fn a_lone_mirrored_or_faded_clip_is_not_exported_as_plain() {
        let sec = |edit: ClipEdit| Section { start: 0.0, end: 10.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit };
        let req = |edit: ClipEdit| ExportRequest {
            sections: vec![sec(edit)],
            path: String::new(), start: 0.0, end: 10.0, volumes: vec![100], overlays: Vec::new(), format: "mp4".into(),
            gif_width: 480, gif_fps: 15, to_clipboard: false, save_to: None, media: Vec::new(), crop: None, camera: Default::default(), extras: Vec::new(), censors: Vec::new(), audio_fx: Default::default(),
        };
        assert!(super::kept_sections(&req(ClipEdit::default()), 10.0).is_none(), "untouched clip stays plain");
        for e in [ClipEdit { flip_h: true, ..Default::default() }, ClipEdit { rot: 90, ..Default::default() }, ClipEdit { fade_out: 1.0, fade_total: 10.0, ..Default::default() }] {
            assert!(super::kept_sections(&req(e), 10.0).is_some());
        }
    }

    #[test]
    fn a_freeze_frame_keeps_its_length_past_the_end_of_the_clip() {
        let req = ExportRequest {
            sections: vec![Section { start: 9.0, end: 14.0, speed: 3.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: true, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() }],
            path: String::new(), start: 0.0, end: 10.0, volumes: vec![100], overlays: Vec::new(), format: "mp4".into(),
            gif_width: 480, gif_fps: 15, to_clipboard: false, save_to: None, media: Vec::new(), crop: None, camera: Default::default(), extras: Vec::new(), censors: Vec::new(), audio_fx: Default::default(),
        };
        let v = super::kept_sections(&req, 10.0).expect("a freeze is never plain");
        assert!((v[0].end - v[0].start - 5.0).abs() < 1e-9 && (v[0].speed - 1.0).abs() < 1e-9);
    }

    #[test]
    fn a_reversed_part_reverses_picture_and_sound_and_is_capped() {
        let sec = |end: f64, reverse: bool| Section { start: 0.0, end, speed: 2.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse, look: None, tracks: None, clean: vec![], edit: Default::default() };
        let (f, _, _) = super::section_filters(&[sec(3.0, true)], "v0", Some("a0"), 1920, 1080, 30);
        let v = f.iter().find(|l| l.ends_with("[pv0]")).unwrap();
        assert!(v.contains("end=3.000,reverse,setpts=(PTS-STARTPTS)/2.0000"));
        assert!(f.iter().any(|l| l.ends_with("[pa0]") && l.contains("areverse,atempo=2.0000") ));
        let (f, _, _) = super::section_filters(&[sec(3.0, false)], "v0", Some("a0"), 1920, 1080, 30);
        assert!(!f.iter().any(|l| l.contains("reverse")), "off state adds nothing");
        let req = ExportRequest {
            sections: vec![sec(60.0, true)],
            path: String::new(), start: 0.0, end: 100.0, volumes: vec![100], overlays: Vec::new(), format: "mp4".into(),
            gif_width: 480, gif_fps: 15, to_clipboard: false, save_to: None, media: Vec::new(), crop: None, camera: Default::default(), extras: Vec::new(), censors: Vec::new(), audio_fx: Default::default(),
        };
        let kept = super::kept_sections(&req, 100.0).unwrap();
        assert!((kept[0].end - 8.0).abs() < 1e-9 && kept[0].reverse);
    }

    #[test]
    fn vignette_only_appears_when_set_and_gets_darker_with_more() {
        let none = super::Look { bri: 1.0, con: 1.0, sat: 1.0, hue: 0.0, vig: 0.0 }.filter();
        assert!(!none.contains("vignette"));
        let soft = super::Look { bri: 1.0, con: 1.0, sat: 1.0, hue: 0.0, vig: 0.2 }.filter();
        let hard = super::Look { bri: 1.0, con: 1.0, sat: 1.0, hue: 0.0, vig: 1.0 }.filter();
        assert!(soft.contains(",vignette=a=") && soft.ends_with(",format=yuv420p"));
        let angle = |s: &str| s.split("vignette=a=").nth(1).unwrap().split(':').next().unwrap().parse::<f64>().unwrap();
        assert!(angle(&hard) < angle(&soft));
    }

    #[test]
    fn a_neutral_look_adds_no_filters_and_a_set_one_does() {
        assert_eq!(super::Look { bri: 1.0, con: 1.0, sat: 1.0, hue: 0.0, vig: 0.0 }.filter(), "");
        let f = super::Look { bri: 1.0, con: 1.0, sat: 1.5, hue: 0.0, vig: 0.0 }.filter();
        assert_eq!(f, ",format=yuv420p,eq=contrast=1.000:saturation=1.500,format=yuv420p");
        let f = super::Look { bri: 0.8, con: 1.0, sat: 1.0, hue: 30.0, vig: 0.0 }.filter();
        assert!(f.contains("colorchannelmixer=rr=0.800:gg=0.800:bb=0.800"));
        assert!(f.contains(",hue=h=30.0") && f.ends_with(",format=yuv420p"));
        // Out-of-range values are clamped.
        assert!(super::Look { bri: 9.0, con: 1.0, sat: 1.0, hue: 0.0, vig: 0.0 }.filter().contains("rr=2.000"));
    }

    #[test]
    fn zoom_target_moves_the_crop_and_a_look_reaches_the_section() {
        let secs = [
            Section { start: 3.0, end: 5.0, speed: 1.0, zoom: 2.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.0, zy: 1.0, zoom_keys: vec![], freeze: false, reverse: false, look: Some(super::Look { bri: 1.0, con: 1.0, sat: 0.0, hue: 0.0, vig: 0.0 }), tracks: None, clean: vec![], edit: Default::default() },
        ];
        let (f, _, _) = super::section_filters(&secs, "v3", None, 1920, 1080, 30);
        let sec = f.iter().find(|l| l.contains("trim=start=3.000")).unwrap();
        assert!(sec.contains("crop=iw/2.000:ih/2.000:(iw-ow)*0.0000:(ih-oh)*1.0000,scale=1920:1080"), "{sec}");
        assert!(sec.contains("eq=contrast=1.000:saturation=0.000"), "{sec}");
    }

    #[test]
    fn a_gap_becomes_black_and_silence_before_its_section() {
        let secs = [
            Section { start: 0.0, end: 2.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 1.5, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
            Section { start: 2.0, end: 4.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
        ];
        let (f, _, _) = super::section_filters(&secs, "v3", Some("aout"), 1280, 720, 30);
        assert!(f.iter().any(|x| x.starts_with("color=c=black:s=1280x720:r=30:d=1.500") && x.ends_with("[gv0]")));
        assert!(f.iter().any(|x| x.starts_with("anullsrc") && x.contains("duration=1.500") && x.ends_with("[ga0]")));
        assert_eq!(f.last().unwrap(), "[gv0][ga0][pv0][pa0][pv1][pa1]concat=n=3:v=1:a=1[vsec][asec]");
        // No sound in the clip: only a black picture.
        let (f, _, _) = super::section_filters(&secs[..1], "v0", None, 640, 360, 30);
        assert_eq!(f.last().unwrap(), "[gv0][pv0]concat=n=2:v=1:a=0[vsec]");
    }

    #[test]
    fn sections_keep_the_given_order_and_allow_repeats() {
        // Rearranged parts: later footage first, and one part used twice.
        let secs = [
            Section { start: 4.0, end: 6.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
            Section { start: 0.0, end: 2.0, speed: 2.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
            Section { start: 4.0, end: 6.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
        ];
        let (f, _, _) = super::section_filters(&secs, "v0", Some("a0"), 1280, 720, 30);
        assert!(f.iter().any(|l| l.contains("trim=start=4.000:end=6.000")));
        assert_eq!(f.last().unwrap(), "[pv0][pa0][pv1][pa1][pv2][pa2]concat=n=3:v=1:a=1[vsec][asec]");
        let first = f.iter().position(|l| l.contains("trim=start=4.000")).unwrap();
        let second = f.iter().position(|l| l.contains("trim=start=0.000")).unwrap();
        assert!(first < second, "parts are processed in arrangement order");
    }

    #[test]
    fn mirror_rotate_and_fades_reach_the_section_filters() {
        let mut sec = Section { start: 0.0, end: 4.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() };
        sec.edit = ClipEdit { flip_h: true, rot: 90, fade_in: 1.0, fade_out: 2.0, fade_off: 0.0, fade_total: 4.0, ..Default::default() };
        let (f, _, _) = super::section_filters(&[sec.clone()], "v0", Some("a0"), 1920, 1080, 30);
        let all = f.join(";");
        assert!(all.contains("hflip,transpose=1,scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:black"), "{all}");
        assert!(all.contains("volume='min(1,max(0,(t+0.000)/1.000))*min(1,max(0,(4.000-0.000-t)/2.000))':eval=frame"), "{all}");
        // No settings: no extra filters.
        sec.edit = ClipEdit::default();
        let (f, _, _) = super::section_filters(&[sec], "v0", Some("a0"), 1920, 1080, 30);
        let all = f.join(";");
        assert!(!all.contains("hflip") && !all.contains("transpose") && !all.contains("eval=frame"), "{all}");
        // A later part of the clip starts partway down the fade.
        let e = ClipEdit { fade_in: 2.0, fade_off: 1.0, fade_total: 6.0, ..Default::default() };
        assert!(super::fade_filter(&e).contains("(t+1.000)/2.000"));
    }

    #[test]
    fn reframe_path_makes_the_crop_glide_and_stays_inside_the_picture() {
        let still = Crop { x: 0.2, y: 0.0, w: 0.3164, h: 1.0, path: vec![] };
        assert_eq!(super::crop_filter(&still, 1920, 1080), "crop=606:1080:384:0", "off state: the plain static crop");
        let one = Crop { path: vec![[0.0, 0.5, 0.0]], ..still.clone() };
        assert_eq!(super::crop_filter(&one, 1920, 1080), "crop=606:1080:384:0", "one point is not a path");
        let moving = Crop { path: vec![[2.0, 0.95, 0.0], [0.0, 0.0, 0.0], [f64::NAN, 0.3, 0.3]], ..still.clone() };
        let f = super::crop_filter(&moving, 1920, 1080);
        assert!(f.starts_with("crop=606:1080:'if(lt(t,0.000),0.0,"), "sorted, bad points dropped: {f}");
        assert!(f.contains("1314.0"), "right edge limited to the room left (1920-606): {f}");
    }

    #[test]
    fn crop_sizes_are_even_and_inside_the_picture() {
        // 9:16 from 1920x1080: full height, 607.5 px wide -> 606 (even), centred.
        let c = Crop { x: (1.0 - 0.3164) / 2.0, y: 0.0, w: 0.3164, h: 1.0, path: vec![] };
        assert_eq!(super::crop_filter(&c, 1920, 1080), "crop=606:1080:656:0");
        // Pushed past the right edge: kept inside.
        let c = Crop { x: 0.95, y: 0.0, w: 0.3164, h: 1.0, path: vec![] };
        assert_eq!(super::crop_filter(&c, 1920, 1080), "crop=606:1080:1314:0");
        // Odd clip size (1920x1019): even height.
        let c = Crop { x: 0.0, y: 0.0, w: 1.0, h: 1.0, path: vec![] };
        assert_eq!(super::crop_filter(&c, 1920, 1019), "crop=1920:1018:0:0");
        // A tiny frame still works (no minimum size beyond 2 px).
        let c = Crop { x: 0.5, y: 0.5, w: 0.001, h: 0.001, path: vec![] };
        assert_eq!(super::crop_filter(&c, 1920, 1080), "crop=4:2:960:540");
    }

    use super::*;

    #[test]
    fn track_names_round_trip() {
        let file = std::env::temp_dir().join("archy-track-names-test.mp4");
        std::fs::write(&file, vec![0u8; 4096]).unwrap();
        assert_eq!(track_names(&file, 2), ["Track 1", "Track 2"]);
        archy_core::recorder::append_track_names(&file, &["Everything", "Game", "Microphone"]);
        assert_eq!(track_names(&file, 3), ["Everything", "Game", "Microphone"]);
        // A count that doesn't match (e.g. a re-muxed file) falls back.
        assert_eq!(track_names(&file, 2), ["Track 1", "Track 2"]);
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn free_names_count_up() {
        let dir = std::env::temp_dir().join("archy-free-name-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let first = free_name(&dir, "Roblox 2026-10-13", "edit", "mp4");
        assert!(first.ends_with("Roblox 2026-10-13 (edit).mp4"));
        std::fs::write(&first, b"").unwrap();
        assert!(free_name(&dir, "Roblox 2026-10-13", "edit", "mp4").ends_with("Roblox 2026-10-13 (edit 2).mp4"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Real exports with the dev FFmpeg (`tools\ffmpeg`) on a real clip:
/// `cargo test -p archy-ui -- --ignored exports` (ARCHY_TEST_CLIP picks the clip;
/// default: the newest one in the clips folder).
#[cfg(test)]
mod export_tests {
    #[test]
    fn mic_noise_suppression_cleans_only_the_chosen_track_before_the_mix() {
        let sec = |clean: Vec<usize>| Section { start: 0.0, end: 2.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: Some(vec![100, 100, 100]), clean, edit: Default::default() };
        let (off, _) = super::section_mixes(&[sec(vec![])], &[100, 100, 100], 3);
        assert!(!off.join(";").contains("afftdn"), "off by default: {off:?}");
        let (on, _) = super::section_mixes(&[sec(vec![2])], &[100, 100, 100], 3);
        let g = on.join(";");
        assert!(g.contains("[0:a:2]volume=1.00,afftdn=nr=12:nf=-30[s0t2]"), "{g}");
        assert!(g.contains("[0:a:0]volume=1.00[s0t0]") && g.contains("[0:a:1]volume=1.00[s0t1]"), "other tracks untouched: {g}");
    }

    #[test]
    fn per_clip_source_volumes_mix_each_part_from_the_raw_tracks() {
        let sec = |tracks: Option<Vec<i32>>| Section { start: 0.0, end: 2.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks, clean: vec![], edit: Default::default() };
        // part 0 hears Game only, part 1 hears Game at half and Mic; track 2 is off in both
        let secs = [sec(Some(vec![100, 0, 0])), sec(Some(vec![50, 100, 0]))];
        let (f, outs) = super::section_mixes(&secs, &[100, 100, 100], 3);
        assert_eq!(outs, vec!["sa0", "sa1"]);
        let g = f.join(";");
        assert!(g.contains("[0:a:0]asplit=2[t0_0][t0_1]"), "{g}");
        assert!(!g.contains("[0:a:2]"), "{g}");
        assert!(g.contains("[t0_0]volume=1.00[s0t0]"), "{g}");
        assert!(g.contains("[t0_1]volume=0.50[s1t0]"), "{g}");
        assert!(g.contains("[0:a:1]volume=1.00[s1t1]"), "{g}");   // used by one part only: no split
        // a part with no sound on still gets a stream so its picture keeps its length
        let (f, outs) = super::section_mixes(&[sec(Some(vec![0, 0, 0]))], &[100, 100, 100], 3);
        assert_eq!(outs, vec!["sa0"]);
        assert!(f.join(";").contains("volume=0.00"));
        // a part without its own tracks follows the export-wide volumes
        let (f, _) = super::section_mixes(&[sec(None)], &[0, 100], 2);
        assert!(f.join(";").contains("[0:a:1]volume=1.00[s0t1]"));
        let per = vec!["sa0".to_string(), "sa1".to_string()];
        let (fl, _, a) = super::section_filters_with(&secs, "v0", None, Some(&per), 640, 360, 30);
        assert!(a.is_some() && fl.join(";").contains("[sa0]") && !fl.join(";").contains("asplit"));
    }

    use super::*;
    use base64::Engine as _;

    fn clip() -> PathBuf {
        if let Some(p) = std::env::var_os("ARCHY_TEST_CLIP") {
            return p.into();
        }
        let folder = archy_core::settings::Settings::load().0.save_folder;
        let mut clips: Vec<_> = std::fs::read_dir(folder)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|e| e == "mp4") && !p.to_string_lossy().contains('('))
            .collect();
        clips.sort_by_key(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok());
        clips.pop().expect("no clip to test with")
    }

    /// Real clip, shrunk to its minimum: every audio stream must survive and not be silent.
    /// ARCHY_TEST_CLIP=<4-audio-track clip over 10 MB> cargo test -p archy-ui compresses -- --ignored --nocapture
    #[test]
    #[ignore]
    fn compresses() {
        let work = std::env::temp_dir().join("archy-compress-test");
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).unwrap();
        let src = work.join("clip.mp4");
        std::fs::copy(clip(), &src).unwrap();
        let before = info(&src).unwrap().tracks.len();
        let out = compress(&src, MIN_TARGET, &|_| {}).unwrap();
        let size = std::fs::metadata(&out).unwrap().len();
        println!("compressed to {} KB", size / 1024);
        assert!(size <= MIN_TARGET);
        let after = info(&out).unwrap().tracks.len();
        assert_eq!(before, after, "audio stream count must match");
        for i in 0..after {
            let o = tool("ffmpeg.exe").unwrap()
                .args(["-v", "info", "-i"]).arg(&out)
                .args(["-map", &format!("0:a:{i}"), "-af", "volumedetect", "-f", "null", "-"])
                .output().unwrap();
            let log = String::from_utf8_lossy(&o.stderr);
            println!("track {i}: {}", log.lines().find(|l| l.contains("mean_volume")).unwrap_or("?"));
        }
    }

    /// Real FFmpeg run: a freeze frame holds one picture for its length, in silence, between normal parts.
    /// Needs FFmpeg next to Archy (or on the tools path); says so and passes without it.
    #[test]
    fn exports_a_freeze_frame() {
        let Ok(mut gen) = tool("ffmpeg.exe") else { println!("skipped: FFmpeg not found"); return };
        let work = std::env::temp_dir().join("archy-freeze-test");
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).unwrap();
        let src = work.join("src.mp4");
        let ok = gen
            .args(["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=duration=6:size=320x180:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:duration=6", "-shortest", "-pix_fmt", "yuv420p"])
            .arg(&src)
            .status();
        if !ok.is_ok_and(|s| s.success()) { println!("skipped: FFmpeg could not make the test clip"); return }
        let part = |start: f64, end: f64, freeze: bool| Section { start, end, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() };
        let req = ExportRequest {
            path: String::new(), start: 0.0, end: 6.0, volumes: vec![100], overlays: Vec::new(), format: "mp4".into(),
            gif_width: 480, gif_fps: 15, to_clipboard: false, save_to: None, media: Vec::new(), crop: None, camera: Default::default(), extras: Vec::new(), censors: Vec::new(), audio_fx: Default::default(),
            // 1 s as is, a 2 s hold of the picture at 1 s, then 1 s more: 4 s in all.
            sections: vec![part(0.0, 1.0, false), part(1.0, 3.0, true), part(1.0, 2.0, false)],
        };
        let out = export(&src, &req, &|_| {}).unwrap();
        let o = info(&out).unwrap();
        assert!((o.duration - 4.0).abs() < 0.3, "{}", o.duration);
        assert_eq!((o.width, o.height), (320, 180));
    }

    /// Real FFmpeg run: a travelling zoom really moves the picture of a freeze frame and of a sped-up, reversed added video.
    #[test]
    #[ignore]
    fn exports_zoom_on_a_freeze_and_an_added_video() {
        let work = std::env::temp_dir().join("archy-zoom-extra-test");
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).unwrap();
        // White top-left quarter on black: zooming fully into it turns the whole picture white.
        let make = |to: &Path, secs: u32| {
            let video = format!("color=c=black:s=320x180:r=30:d={secs},drawbox=x=0:y=0:w=160:h=90:color=white:t=fill");
            let ok = tool("ffmpeg.exe").unwrap().args(["-y", "-v", "error", "-f", "lavfi", "-i", &video, "-pix_fmt", "yuv420p"]).arg(to).status().unwrap();
            assert!(ok.success());
        };
        let src = work.join("src.mp4");
        make(&src, 2);
        let imp = work.join("imp.mp4");
        make(&imp, 4);
        let staged = stage_media("imp.mp4", &std::fs::read(&imp).unwrap()).unwrap();
        let imp = finish_media(&staged.path, 0.0, staged.duration).unwrap().path;
        let zoom_in = vec![[0.0, 1.0, 0.0, 0.0], [1.0, 2.0, 0.0, 0.0], [2.0, 2.0, 0.0, 0.0]];
        let part = |start: f64, end: f64, freeze: bool, zoom_keys: Vec<[f64; 4]>| Section { start, end, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys, freeze, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() };
        let req = ExportRequest {
            path: String::new(), start: 0.0, end: 2.0, volumes: vec![], overlays: Vec::new(), format: "mp4".into(),
            gif_width: 480, gif_fps: 15, to_clipboard: false, save_to: None, media: Vec::new(), crop: None, camera: Default::default(), censors: Vec::new(), audio_fx: Default::default(),
            sections: vec![part(0.0, 1.0, false, vec![]), part(1.0, 3.0, true, zoom_in.clone())],
            extras: vec![Extra { path: imp.clone(), offset: 0.0, dur: 4.0, start: 0.0, fit: "fit".into(), volume: 100.0, has_audio: false, fx: Default::default(), edit: Default::default(), speed: 2.0, zoom: 1.0, zx: 0.5, zy: 0.5, zoom_keys: zoom_in, look: None, reverse: true }],
        };
        let out = export(&src, &req, &|_| {}).unwrap();
        let o = info(&out).unwrap();
        assert!((o.duration - 5.0).abs() < 0.3, "1 s + 2 s freeze + 4 s at 2x: {}", o.duration);
        // Brightness of the bottom-right corner, which only the zoom can fill with white.
        let corner = |at: f64| {
            let r = tool("ffmpeg.exe").unwrap()
                .args(["-v", "error", "-ss", &at.to_string(), "-i"]).arg(&out)
                .args(["-frames:v", "1", "-vf", "crop=20:20:290:150,scale=1:1", "-f", "rawvideo", "-pix_fmt", "gray", "-"])
                .output().unwrap();
            r.stdout[0]
        };
        assert!(corner(0.5) < 60 && corner(1.1) < 60, "before the zoom: {} {}", corner(0.5), corner(1.1));
        assert!(corner(2.5) > 180, "freeze zoomed in: {}", corner(2.5));
        assert!(corner(3.1) < 60, "added video starts unzoomed: {}", corner(3.1));
        assert!(corner(4.6) > 180, "added video zoomed in: {}", corner(4.6));
        let _ = std::fs::remove_file(&imp);
        let _ = std::fs::remove_dir_all(&work);
    }

    /// Real FFmpeg run: animated parts and imports must encode (inline and long-graph file paths).
    #[test]
    #[ignore]
    fn exports_animations() {
        let work = std::env::temp_dir().join("archy-anim-test");
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).unwrap();
        let src = work.join("src.mp4");
        let ok = tool("ffmpeg.exe").unwrap()
            .args(["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=duration=8:size=640x360:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:duration=8", "-shortest", "-pix_fmt", "yuv420p"])
            .arg(&src)
            .status()
            .unwrap();
        assert!(ok.success());
        let imp = work.join("imp.mp4");
        let ok = tool("ffmpeg.exe").unwrap()
            .args(["-y", "-v", "error", "-f", "lavfi", "-i", "smptebars=duration=3:size=320x240:rate=30", "-pix_fmt", "yuv420p"])
            .arg(&imp)
            .status()
            .unwrap();
        assert!(ok.success());
        let staged = stage_media("imp.mp4", &std::fs::read(&imp).unwrap()).unwrap();
        let imp = finish_media(&staged.path, 0.0, staged.duration).unwrap().path;
        // Fade in over 1 s, slide in from the left; then a slow shake with 200 samples (long graph).
        let fade: Vec<[f64; 17]> = vec![[0.0, 0.0, -0.5, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 9.0, 9.0, 0.0], [1.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 9.0, 9.0, 0.0]];
        let n_keys: usize = std::env::var("ARCHY_ANIM_KEYS").ok().and_then(|v| v.parse().ok()).unwrap_or(200);
        let shake: Vec<[f64; 17]> = (0..n_keys).map(|i| [i as f64 * 5.0 / n_keys as f64, 1.0, (i as f64 * 0.9).sin() * 0.04, 0.0, 1.0, 1.0, 0.0, (i as f64 * 0.5).sin() * 0.1, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 9.0, 9.0, 0.0]).collect();
        // Wipe from the left (visible box grows) with blur fading out, 2 s.
        let wipe: Vec<[f64; 17]> = vec![
            [0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.03, 0.9, 0.0, 0.0, 0.0, 9.0, 9.0, 0.0],
            [1.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 9.0, 9.0, 0.0],
        ];
        // A red box overlay that fades in, drifts right and un-blurs, 1 s to 4 s.
        let ov = work.join("ov.png");
        let ok = tool("ffmpeg.exe").unwrap()
            .args(["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=200x100,format=rgba,pad=640:360:220:130:color=black@0", "-frames:v", "1"])
            .arg(&ov)
            .status()
            .unwrap();
        assert!(ok.success());
        let overlay_fx = crate::animfx::Fx {
            keys: vec![
                [0.0, 0.0, -0.2, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.03, 0.0, 0.0, 0.0, 0.0, 9.0, 9.0, 0.0],
                [1.5, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 9.0, 9.0, 0.0],
            ],
            pivot: Some([0.5, 0.5]),
        };
        let only = std::env::var("ARCHY_ANIM_ONLY").unwrap_or_default();
        let mut req = ExportRequest {
            path: String::new(), censors: Vec::new(), audio_fx: Default::default(),
            start: 0.0,
            end: 8.0,
            volumes: vec![100],
            overlays: Vec::new(),
            format: "mp4".into(),
            gif_width: 480,
            gif_fps: 15,
            to_clipboard: false,
            save_to: None,
            media: Vec::new(),
            crop: None, camera: Default::default(),
            sections: vec![
                Section { start: 0.0, end: 3.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: crate::animfx::Fx { keys: fade, pivot: None }, zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
                Section { start: 3.0, end: 8.0, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: crate::animfx::Fx { keys: shake, pivot: None }, zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
            ],
            extras: vec![Extra {
                path: imp,
                offset: 0.0,
                dur: 3.0,
                start: 0.0,
                fit: "fit".into(),
                volume: 100.0,
                has_audio: false,
                fx: crate::animfx::Fx { keys: vec![[0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 9.0, 9.0, 0.0], [1.0, 0.0, 0.0, 0.0, 0.3, 0.3, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 9.0, 9.0, 0.0]], pivot: None },
                edit: Default::default(), speed: 1.0, zoom: 1.0, zx: 0.5, zy: 0.5, zoom_keys: vec![], look: None, reverse: false,
            }],
        };
        match only.as_str() {
            "fade" => { req.sections.truncate(1); req.extras.clear(); }
            "overlay" => {
                use base64::Engine as _;
                req.sections.truncate(1);
                req.sections[0].fx = Default::default();
                req.extras.clear();
                let png = base64::engine::general_purpose::STANDARD.encode(std::fs::read(&ov).unwrap());
                req.overlays.push(Overlay { png, start: 1.0, end: 3.0, fx: overlay_fx.clone(), rank: 0.0 });
            }
            "wipe" => { req.sections.truncate(1); req.sections[0].fx = crate::animfx::Fx { keys: wipe.clone(), pivot: None }; req.extras.clear(); }
            "shake" => { req.sections.remove(0); req.extras.clear(); }
            "extra" => { req.sections.iter_mut().for_each(|s| s.fx = Default::default()); }
            _ => {}
        }
        let t0 = std::time::Instant::now();
        let out = export(&src, &req, &|_| {}).unwrap();
        let took = t0.elapsed();
        let o = info(&out).unwrap();
        println!("animated export: {:.2} s {}x{} in {} ms", o.duration, o.width, o.height, took.as_millis());
        if only.is_empty() {
            assert!((o.duration - 11.0).abs() < 0.4, "{}", o.duration);
        }
        let _ = std::fs::copy(&out, work.join("animated.mp4"));
    }

    #[test]
    #[ignore]
    fn exports() {
        let work = std::env::temp_dir().join("archy-export-test");
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).unwrap();
        let src = work.join("clip.mp4");
        std::fs::copy(clip(), &src).unwrap();
        // What a new recording looks like: track names noted at the end. Every
        // reader (FFmpeg, Media Foundation via Discord copy) must still take it.
        let count = info(&src).unwrap().tracks.len();
        let names = ["Everything", "Game", "Discord", "Microphone"];
        archy_core::recorder::append_track_names(&src, &names[..count.min(4)]);
        let clip_info = info(&src).unwrap();
        if count <= 4 {
            assert_eq!(clip_info.tracks, names[..count]);
        }
        let discord = work.join("discord.mp4");
        let copy = archy_core::discord::make_copy(&src, &discord, 10_000_000).unwrap();
        println!("discord copy of a named clip: {} KB", copy.bytes / 1024);
        println!("clip: {:.1} s {}x{} @{:.0} tracks {:?}", clip_info.duration, clip_info.width, clip_info.height, clip_info.fps, clip_info.tracks);
        assert!(clip_info.duration > 7.5, "the test clip must be over 7.5 s (it cuts 2 s to 7 s)");

        // Library thumbnail: made once, then reused from the cache.
        let t0 = std::time::Instant::now();
        let thumb = thumbnail(&src).unwrap();
        let made = t0.elapsed();
        assert!(std::fs::metadata(&thumb).unwrap().len() > 1000);
        let t1 = std::time::Instant::now();
        assert_eq!(thumbnail(&src).unwrap(), thumb);
        println!("thumbnail: made in {} ms, cached in {} us", made.as_millis(), t1.elapsed().as_micros());
        let previews = preview_tracks(&src, clip_info.tracks.len(), 0.0, 0.0).unwrap();
        assert!(previews.iter().all(|(p, _)| std::fs::metadata(p).unwrap().len() > 0));

        // A half-transparent bar as the caption image, at the clip's size.
        let png = work.join("cap.png");
        let ok = tool("ffmpeg.exe").unwrap()
            .args(["-y", "-v", "error", "-f", "lavfi", "-i", &format!("color=red@0.5:s={}x{},format=rgba", clip_info.width, clip_info.height), "-frames:v", "1"])
            .arg(&png)
            .status()
            .unwrap();
        assert!(ok.success());
        let png = base64::engine::general_purpose::STANDARD.encode(std::fs::read(&png).unwrap());

        let mut req = ExportRequest {
            path: String::new(),
            start: 2.0,
            end: 7.0,
            volumes: clip_info.tracks.iter().enumerate().map(|(i, _)| if i == 0 { 150 } else { 50 }).collect(),
            overlays: vec![Overlay { png, start: 3.0, end: 5.0, fx: Default::default(), rank: 0.0 }],
            format: "mp4".into(),
            gif_width: 480,
            gif_fps: 15,
            to_clipboard: false,
            save_to: None,
            media: Vec::new(),
            crop: None, camera: Default::default(),
            sections: Vec::new(),
            extras: Vec::new(), censors: Vec::new(), audio_fx: Default::default(),
        };
        let last = std::cell::Cell::new(0.0);
        let mp4 = export(&src, &req, &|p| last.set(p)).unwrap();
        let out = info(&mp4).unwrap();
        println!("mp4: {} {:.2} s, {} track(s), progress reached {:.2}, encoder {:?}", mp4.display(), out.duration, out.tracks.len(), last.get(), ENCODER.lock().unwrap());
        assert!((out.duration - 5.0).abs() < 0.3, "{}", out.duration);
        assert_eq!(out.tracks.len(), usize::from(!clip_info.tracks.is_empty()));
        assert!(last.get() > 0.5);

        // 9:16 (TikTok / Shorts): full height, as wide as the shape allows.
        let clip_ratio = clip_info.width as f64 / clip_info.height as f64;
        req.crop = Some(Crop { x: 0.3, y: 0.0, w: (9.0 / 16.0) / clip_ratio, h: 1.0, path: vec![] });
        let tall = export(&src, &req, &|_| {}).unwrap();
        let t = info(&tall).unwrap();
        println!("9:16 export: {}x{}", t.width, t.height);
        assert!(t.height > t.width && t.height + 2 >= clip_info.height, "{}x{}", t.width, t.height);
        assert!(((t.width as f64 / t.height as f64) - 9.0 / 16.0).abs() < 0.01);
        // Split + slow motion + zoom: 1.5 s as is, then 2 s at half speed (4 s): 5.5 s.
        req.crop = None;
        req.sections = vec![
            Section { start: 2.0, end: 3.5, speed: 1.0, zoom: 1.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
            Section { start: 5.0, end: 7.0, speed: 0.5, zoom: 2.0, volume: 1.0, gap: 0.0, fx: Default::default(), zx: 0.5, zy: 0.5, zoom_keys: vec![], freeze: false, reverse: false, look: None, tracks: None, clean: vec![], edit: Default::default() },
        ];
        let cut = export(&src, &req, &|_| {}).unwrap();
        let c = info(&cut).unwrap();
        println!("sections export: {:.2} s, {}x{}", c.duration, c.width, c.height);
        assert!((c.duration - 5.5).abs() < 0.3, "{}", c.duration);
        assert_eq!((c.width, c.height), (clip_info.width, clip_info.height));
        req.sections = Vec::new();
        // Original shape again (crop off): the full picture.
        let full = export(&src, &req, &|_| {}).unwrap();
        let f = info(&full).unwrap();
        assert_eq!((f.width, f.height), (clip_info.width, clip_info.height));

        // A 3 s video with sound and a 2 s GIF, imported the way the editor does,
        // laid over the clip (the video loops to fill 4 s).
        let make = |args: &[&str], out: &Path| {
            let ok = tool("ffmpeg.exe").unwrap().args(["-y", "-v", "error"]).args(args).arg(out).status().unwrap();
            assert!(ok.success());
        };
        let vid = work.join("meme.mp4");
        make(&["-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-shortest"], &vid);
        let gif_in = work.join("meme.gif");
        make(&["-f", "lavfi", "-i", "testsrc=duration=2:size=160x120:rate=10"], &gif_in);
        let too_long = work.join("long.mp4");
        make(&["-f", "lavfi", "-i", "testsrc=duration=25:size=64x64:rate=5"], &too_long);
        let add = |name: &str, file: &Path| {
            let staged = stage_media(name, &std::fs::read(file).unwrap()).unwrap();
            finish_media(&staged.path, 0.0, staged.duration).unwrap()
        };
        // A 25 s video is fine (the window caps it at the clip's length); cuts are exact.
        let long = stage_media("long.mp4", &std::fs::read(&too_long).unwrap()).unwrap();
        assert!(long.kind == "video" && long.duration > 24.0 && long.limit == MAX_MEDIA_SECONDS);
        let cut = finish_media(&long.path, 3.0, 13.0).unwrap();
        assert!((info(Path::new(&cut.path)).unwrap().duration - 10.0).abs() < 0.3);
        // A song: an MP3 with cover art is still a sound, a 650 s song is fine whole (no per-sound cap beyond a 4 h safety bound).
        let song = work.join("song.mp3");
        let raw = work.join("raw.mp3");
        let cover = work.join("cover.jpg");
        make(&["-f", "lavfi", "-i", "sine=frequency=330:duration=650"], &raw);
        make(&["-f", "lavfi", "-i", "color=red:size=64x64", "-frames:v", "1"], &cover);
        make(&["-i", raw.to_str().unwrap(), "-i", cover.to_str().unwrap(), "-map", "0:a", "-map", "1:v", "-c:a", "copy", "-c:v", "mjpeg", "-disposition:v", "attached_pic"], &song);
        let staged_song = stage_media("song.mp3", &std::fs::read(&song).unwrap()).unwrap();
        assert_eq!(staged_song.kind, "audio", "cover art must not make it a video");
        let whole = finish_media(&staged_song.path, 0.0, 650.0);
        assert!(whole.is_ok(), "a 650 s song must be accepted: {:?}", whole.as_ref().err());
        let s = finish_media(&staged_song.path, 10.0, 40.0).unwrap();
        assert!(s.kind == "audio" && Path::new(&s.proxy).exists());
        let wav = work.join("beep.wav");
        make(&["-f", "lavfi", "-i", "sine=frequency=880:duration=2"], &wav);
        let w = add("beep.wav", &wav);
        assert_eq!(w.kind, "audio");
        let v = add("meme.mp4", &vid);
        let g = add("meme.gif", &gif_in);
        assert_eq!(g.kind, "gif");
        assert!(v.has_audio && !g.has_audio && Path::new(&v.proxy).exists() && Path::new(&g.proxy).exists());
        req.media = vec![
            MediaOverlay { kind: "video".into(), path: v.path.clone(), start: 2.5, end: 6.5, x: 0.25, y: 0.3, w: 0.3, aspect: 320.0 / 240.0, volume: 100, has_audio: true, offset: 0.5, rank: 0.0, opacity: None, glide: vec![], fx: Default::default(), mask: None, vol_keys: vec![] },
            MediaOverlay { kind: "gif".into(), path: g.path.clone(), start: 3.0, end: 5.0, x: 0.75, y: 0.7, w: 0.2, aspect: 160.0 / 120.0, volume: 0, has_audio: false, offset: 0.0, rank: 0.0, opacity: None, glide: vec![], fx: Default::default(), mask: None, vol_keys: vec![] },
            MediaOverlay { kind: "audio".into(), path: s.path.clone(), start: 2.0, end: 7.0, x: 0.5, y: 0.5, w: 0.1, aspect: 1.0, volume: 80, has_audio: true, offset: 4.0, rank: 0.0, opacity: None, glide: vec![], fx: Default::default(), mask: None, vol_keys: vec![] },
            MediaOverlay { kind: "audio".into(), path: w.path.clone(), start: 4.0, end: 6.0, x: 0.5, y: 0.5, w: 0.1, aspect: 1.0, volume: 150, has_audio: true, offset: 0.0, rank: 0.0, opacity: None, glide: vec![], fx: Default::default(), mask: None, vol_keys: vec![] },
        ];
        let with_media = export(&src, &req, &|_| {}).unwrap();
        let _ = std::fs::copy(&with_media, work.join("with-media.mp4"));
        let out = info(&with_media).unwrap();
        println!("mp4 with video+gif+2 sounds: {:.2} s, {} track(s)", out.duration, out.tracks.len());
        assert!((out.duration - 5.0).abs() < 0.3, "{}", out.duration);
        assert_eq!(out.tracks.len(), 1);
        req.media.clear();

        // Cancel mid-way: an error, and no file (finished or partial) left behind.
        let target = work.join("cancelled.mp4");
        req.save_to = Some(target.to_string_lossy().into_owned());
        req.start = 0.0;
        req.end = clip_info.duration;
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_millis(1500));
            CANCEL.store(true, Ordering::Release);
        });
        assert_eq!(export(&src, &req, &|_| {}).unwrap_err(), "cancelled");
        assert!(!target.exists() && !target.with_extension("partial.mp4").exists());
        assert!(!BUSY.load(Ordering::Acquire));
        req.save_to = None;
        req.start = 2.0;
        req.end = 7.0;

        req.format = "gif".into();
        req.overlays.clear();
        let gif = export(&src, &req, &|_| {}).unwrap();
        assert!(gif.extension().is_some_and(|e| e == "gif"));
        println!("gif: {} {} KB", gif.display(), std::fs::metadata(&gif).unwrap().len() / 1024);
        if std::env::var_os("ARCHY_KEEP").is_none() {
            let _ = std::fs::remove_dir_all(&work);
        }
    }
}

#[cfg(test)]
mod extras_tests {
    use super::*;

    fn extra(start: f64, has_audio: bool) -> Extra {
        Extra { path: "x.mp4".into(), offset: 0.0, dur: 4.0, start, fit: "fit".into(), volume: 100.0, has_audio, fx: Default::default(), edit: Default::default(), speed: 1.0, zoom: 1.0, zx: 0.5, zy: 0.5, zoom_keys: Vec::new(), look: None, reverse: false }
    }

    #[test]
    fn old_requests_without_the_new_fields_still_load() {
        let e: Extra = serde_json::from_str(r#"{"path":"a.mp4","dur":3,"start":0,"volume":100,"has_audio":true}"#).unwrap();
        assert_eq!((e.speed, e.zoom, e.zx, e.zy, e.reverse), (1.0, 1.0, 0.5, 0.5, false));
    }

    #[test]
    fn added_video_carries_zoom_speed_look_and_reverse() {
        let look = Look { bri: 1.0, con: 1.0, sat: 1.0, hue: 0.0, vig: 0.8 };
        let e = Extra { speed: 2.0, reverse: true, look: Some(look), zoom_keys: vec![[0.0, 1.0, 0.5, 0.5], [1.0, 2.0, 0.2, 0.2]], ..extra(0.0, true) };
        let (f, total) = extras_filters(&[e], 1, "v0", Some("aout"), 5.0, 640, 360, 30);
        assert!((total - 7.0).abs() < 1e-9, "4 s at 2x is 2 s: {total}");
        let v = &f[0];
        for part in ["reverse", "/2.0000", "vignette", "perspective"] { assert!(v.contains(part) || (part == "perspective" && v.matches("scale=").count() > 1), "{part}: {v}"); }
        assert!(f[1].contains("areverse") && f[1].contains("atempo=2"), "{}", f[1]);
        let still = Extra { zoom: 2.0, zx: 0.25, ..extra(0.0, true) };
        let (f, _) = extras_filters(&[still], 1, "v0", None, 5.0, 640, 360, 30);
        let v = &f[0];
        assert!(v.find("pad=").unwrap() < v.find("crop=iw/2.000").unwrap(), "zoom covers the whole picture, bars included: {v}");
        assert!(v.contains("(iw-ow)*0.2500"), "{v}");
    }

    #[test]
    fn fades_span_all_the_pieces_of_an_added_video() {
        let e = Extra { edit: ClipEdit { fade_out: 1.0, fade_off: 2.0, fade_total: 6.0, ..Default::default() }, ..extra(0.0, true) };
        let c = &extras_as_clips(&[e], 1)[0];
        assert_eq!((c.edit.fade_off, c.edit.fade_total), (2.0, 6.0));
    }

    #[test]
    fn extra_after_clip_joins_without_gap() {
        let (f, total) = extras_filters(&[extra(0.0, true)], 1, "v3", Some("aout"), 10.0, 1280, 720, 30);
        assert!((total - 14.0).abs() < 1e-9);
        assert!(f.last().unwrap().contains("[mv][ma][vtl][atl]concat=n=2"));
        assert!(f.iter().any(|s| s.starts_with("[1:v]trim")));
        assert!(!f.iter().any(|s| s.contains("color=c=black")));
    }

    #[test]
    fn gap_before_extra_is_black_and_counted() {
        let (f, total) = extras_filters(&[extra(3.0, true)], 1, "v0", None, 5.0, 640, 360, 30);
        assert!((total - 12.0).abs() < 1e-9);
        assert!(f.iter().any(|s| s.starts_with("color=c=black:s=640x360")));
        // No sound on the clip: silence is made for its length.
        assert!(f.iter().any(|s| s.starts_with("anullsrc") && s.contains("duration=5.000") && s.ends_with("[ma]")));
    }

    #[test]
    fn silent_extra_gets_silence_and_mute_at_zero_volume() {
        let clips = extras_as_clips(&[extra(0.0, false), Extra { volume: 0.0, ..extra(0.0, true) }], 2);
        assert_eq!((clips[0].input, clips[1].input), (2, 3));
        assert!(!clips[0].has_audio && clips[1].mute);
    }

    #[test]
    fn fill_extra_crops_to_cover() {
        let mut e = extra(0.0, true);
        e.fit = "fill".into();
        let (f, _) = extras_filters(&[e], 1, "v0", Some("aout"), 2.0, 100, 100, 30);
        assert!(f[0].contains("crop=100:100"));
    }

    /// Real FFmpeg run: hundreds of captions and dozens of sounds export (no item cap, command line stays short).
    #[test]
    #[ignore]
    fn exports_hundreds_of_items() {
        use base64::Engine as _;
        let work = std::env::temp_dir().join("archy-many-test");
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).unwrap();
        let make = |args: &[&str], to: &Path| {
            let ok = tool("ffmpeg.exe").unwrap().args(["-y", "-v", "error"]).args(args).arg(to).status().unwrap();
            assert!(ok.success());
        };
        let src = work.join("src.mp4");
        make(&["-f", "lavfi", "-i", "testsrc2=duration=6:size=320x180:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:duration=6", "-shortest", "-pix_fmt", "yuv420p"], &src);
        let png_file = work.join("cap.png");
        make(&["-f", "lavfi", "-i", "color=c=red@0.6:s=40x20,format=rgba", "-frames:v", "1"], &png_file);
        let png = base64::engine::general_purpose::STANDARD.encode(std::fs::read(&png_file).unwrap());
        let wav = work.join("beep.wav");
        make(&["-f", "lavfi", "-i", "sine=frequency=880:duration=1"], &wav);
        let staged = stage_media("beep.wav", &std::fs::read(&wav).unwrap()).unwrap();
        let beep = finish_media(&staged.path, 0.0, staged.duration).unwrap();
        let overlays: Vec<Overlay> = (0..800)
            .map(|i| Overlay { png: png.clone(), start: (i % 50) as f64 * 0.1, end: (i % 50) as f64 * 0.1 + 1.0, fx: Default::default(), rank: i as f64 })
            .collect();
        let media: Vec<MediaOverlay> = (0..60)
            .map(|i| MediaOverlay { kind: "audio".into(), path: beep.path.clone(), start: i as f64 * 0.09, end: i as f64 * 0.09 + 1.0, x: 0.5, y: 0.5, w: 0.1, aspect: 1.0, volume: 100, has_audio: true, offset: 0.0, rank: 0.0, opacity: None, glide: vec![], fx: Default::default(), mask: None, vol_keys: vec![] })
            .collect();
        let req = ExportRequest {
            path: String::new(), start: 0.0, end: 6.0, volumes: vec![100], overlays, format: "mp4".into(),
            gif_width: 480, gif_fps: 15, to_clipboard: false, save_to: None, media, crop: None, camera: Default::default(), extras: Vec::new(), censors: Vec::new(), audio_fx: Default::default(), sections: Vec::new(),
        };
        let out = export(&src, &req, &|_| {}).unwrap();
        let o = info(&out).unwrap();
        assert!((o.duration - 6.0).abs() < 0.3, "{}", o.duration);
    }

    #[test]
    fn a_video_loses_its_wall_but_keeps_the_subject_and_its_sound() {
        if tools_dir().is_none() {
            return;
        }
        let work = temp_dir("bgless-test");
        let _ = std::fs::create_dir_all(&work);
        let src = work.join("wall.mp4");
        let ok = tool("ffmpeg.exe")
            .unwrap()
            .args(["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=0x40a040:s=320x180:r=10:d=2,drawbox=x=100:y=50:w=120:h=80:color=red:t=fill", "-f", "lavfi", "-i", "sine=d=2", "-shortest", "-pix_fmt", "yuv420p"])
            .arg(&src)
            .status()
            .unwrap();
        assert!(ok.success());
        let staged = stage_media("wall.mp4", &std::fs::read(&src).unwrap()).unwrap();
        let out = remove_video_bg(&staged.path, None, 0.3, 0.1, 0, 0, false, false, None, &|_| {}).unwrap();
        assert!(out.has_audio && (out.width, out.height) == (320, 180), "{out:?}");
        let raw = tool("ffmpeg.exe")
            .unwrap()
            .args(["-v", "error", "-c:v", "libvpx-vp9", "-i"])
            .arg(&out.path)
            .args(["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"])
            .output()
            .unwrap()
            .stdout;
        let alpha = |x: usize, y: usize| raw[(y * 320 + x) * 4 + 3];
        assert!(alpha(5, 5) < 40, "the wall is clear: {}", alpha(5, 5));
        assert!(alpha(160, 90) > 215, "the subject stays: {}", alpha(160, 90));
        let _ = std::fs::remove_dir_all(&work);
    }
}

#[cfg(test)]
mod audio_fx_tests {
    use super::*;

    #[test]
    fn everything_off_adds_no_filter() {
        assert_eq!(AudioFx::default().chain(), None);
    }

    #[test]
    fn each_switch_adds_its_filter_in_order() {
        let fx = AudioFx { denoise: true, normalize: true, duck: false, fill: "left".into(), ..Default::default() };
        let c = fx.chain().unwrap();
        assert!(c.starts_with("pan=stereo|c0=c0|c1=c0,afftdn"), "{c}");
        assert!(c.ends_with("loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000"), "{c}");
        assert_eq!(AudioFx { fill: "right".into(), ..Default::default() }.chain().unwrap(), "pan=stereo|c0=c1|c1=c1");
        assert_eq!(AudioFx { fill: "bogus".into(), ..Default::default() }.chain(), None);
    }

    #[test]
    fn volume_expr_glides_between_points_and_ignores_bad_ones() {
        assert_eq!(volume_expr(&[], 0.0), None, "off state: steady");
        assert_eq!(volume_expr(&[[f64::NAN, 1.0]], 0.0), None, "bad points dropped");
        let one = volume_expr(&[[2.0, 0.5]], 0.0).unwrap();
        assert!(one.contains("0.500"), "{one}");
        let e = volume_expr(&[[4.0, 0.0], [0.0, 1.0]], 1.0).unwrap();
        assert!(e.starts_with("if(lt((t+1.000),0.000),1.000,"), "sorted, offset used: {e}");
        assert!(e.contains("1.000+(-1.000)*((t+1.000)-0.000)/4.000"), "{e}");
        let loud = volume_expr(&[[0.0, 99.0]], 0.0).unwrap();
        assert!(loud.contains("4.000"), "gain limited: {loud}");
    }

    #[test]
    fn mask_filter_cuts_outside_the_shape_and_ignores_bad_ones() {
        let m = |shape: &str, l, invert| Mask { shape: shape.into(), l, t: 0.0, r: 0.0, b: 0.0, round: 0.5, invert };
        let rect = mask_filter(&m("rect", 0.25, false), 200, 100);
        assert!(rect.contains("between(X,50.00,200.00)"), "{rect}");
        assert!(rect.contains("alpha(X,Y)*"), "{rect}");
        assert!(mask_filter(&m("circle", 0.0, false), 200, 100).contains("sqrt"));
        assert!(mask_filter(&m("round", 0.0, false), 200, 100).contains("hypot"));
        assert!(mask_filter(&m("rect", 0.0, true), 200, 100).contains("(1-"), "inverted");
        assert_eq!(mask_filter(&m("star", 0.0, false), 200, 100), "", "unknown shape: no mask");
        assert_eq!(mask_filter(&Mask::default(), 200, 100), "", "off state: no mask");
        let gone = Mask { shape: "rect".into(), l: 0.9, t: 0.0, r: 0.9, b: 0.0, round: 0.0, invert: false };
        assert!(mask_filter(&gone, 200, 100).contains("aa=0"), "cuts that meet hide it");
        assert_eq!(mask_filter(&Mask { invert: true, ..gone }, 200, 100), "", "inverted: all shows");
        let huge = mask_filter(&m("rect", 5.0, false), 200, 100);
        assert!(huge.contains("between(X,180.00"), "cut is clamped to 90%: {huge}");
    }

    #[test]
    fn bleeps_silence_only_the_given_stretches() {
        assert_eq!(bleep_graph("a", &[], false, "o"), None);
        assert_eq!(bleep_graph("a", &[[2.0, 1.0], [f64::NAN, 3.0]], true, "o"), None, "bad ranges are dropped");
        let g = bleep_graph("a", &[[1.0, 1.5], [4.0, 4.4]], false, "o").unwrap();
        assert_eq!(g, "[a]volume=0:enable='between(t,1.000,1.500)+between(t,4.000,4.400)'[o]");
        let b = bleep_graph("a", &[[1.0, 1.5]], true, "o").unwrap();
        assert!(b.contains("sine=f=1000") && b.ends_with("[o]"), "{b}");
    }

    #[test]
    fn ducking_keys_the_beds_off_the_clip_sound() {
        let g = duck_mix("aout", "[ma1]", 1);
        assert!(g.contains("[aout]asplit=2[dkey][dsrc]") && g.contains("[ma1]anull[dbed]") && g.contains("sidechaincompress"), "{g}");
        assert!(duck_mix("aout", "[ma1][ma2]", 2).contains("amix=inputs=2:normalize=0:duration=longest[dbed]"));
    }
}

#[cfg(test)]
mod strip_tests {
    #[test]
    fn strip_filter_spaces_frames_evenly_and_clamps() {
        assert_eq!(super::strip_filter(30.0, 30), "fps=30/30.000,scale=-2:96,tpad=stop_mode=clone:stop=30,tile=30x1");
        assert_eq!(super::strip_filter(0.0, 1), "fps=2/0.100,scale=-2:96,tpad=stop_mode=clone:stop=2,tile=2x1");
        assert!(super::strip_filter(10.0, 500).ends_with("tile=60x1"));
    }
}
