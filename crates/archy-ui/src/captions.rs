//! Auto-caption models: where they live, whether they're installed, and downloading them
//! on request (never automatically). Everything stays on this PC; the only network use is
//! fetching a model the user chose, with curl.exe and tar.exe that ship with Windows 10/11.

use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

const NO_WINDOW: u32 = 0x0800_0000;
const GH: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download";

pub struct Item {
    pub id: &'static str,
    /// Folder under the captions folder.
    pub dir: &'static str,
    /// Release tag + file, after the GitHub releases host.
    pub url: &'static str,
    /// A plain .onnx download (not a .tar.bz2 archive).
    pub single_file: bool,
    /// Rough download size for the page, in MB.
    pub mb: u32,
}

pub const ITEMS: [Item; 8] = [
    Item { id: "tiny", dir: "sherpa-onnx-whisper-tiny.en", url: "asr-models/sherpa-onnx-whisper-tiny.en.tar.bz2", single_file: false, mb: 118 },
    Item { id: "base", dir: "sherpa-onnx-whisper-base.en", url: "asr-models/sherpa-onnx-whisper-base.en.tar.bz2", single_file: false, mb: 200 },
    Item { id: "small", dir: "sherpa-onnx-whisper-small.en", url: "asr-models/sherpa-onnx-whisper-small.en.tar.bz2", single_file: false, mb: 600 },
    Item { id: "parakeet110", dir: "sherpa-onnx-nemo-parakeet_tdt_ctc_110m-en-36000-int8", url: "asr-models/sherpa-onnx-nemo-parakeet_tdt_ctc_110m-en-36000-int8.tar.bz2", single_file: false, mb: 104 },
    Item { id: "parakeet", dir: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8", url: "asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2", single_file: false, mb: 482 },
    Item { id: "speaker_seg", dir: "sherpa-onnx-pyannote-segmentation-3-0", url: "speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2", single_file: false, mb: 7 },
    Item { id: "speaker_emb", dir: "speakers2", url: "speaker-recongition-models/wespeaker_en_voxceleb_resnet34.onnx", single_file: true, mb: 27 },
    // The picture cut-out net of Remove a background (see bgml.rs); a full address, not a sherpa release file.
    Item { id: "bgcut", dir: "bgcut", url: crate::bgml::MODEL_URL, single_file: true, mb: 5 },
];

pub fn url_of(item: &Item) -> String {
    if item.url.starts_with("https://") {
        return item.url.to_string();
    }
    format!("{GH}/{}", item.url)
}

pub fn root() -> PathBuf {
    archy_core::settings::app_dir().join("captions")
}

fn item(id: &str) -> Option<&'static Item> {
    ITEMS.iter().find(|i| i.id == id)
}

fn has_onnx(dir: &std::path::Path) -> bool {
    std::fs::read_dir(dir).map(|d| d.flatten().any(|e| e.path().extension().is_some_and(|x| x == "onnx"))).unwrap_or(false)
}

pub fn installed(id: &str) -> bool {
    let Some(i) = item(id) else { return false };
    let d = root().join(i.dir);
    // A Whisper model is only usable with encoder, decoder and tokens all unpacked (a half-extracted one isn't).
    if matches!(id, "tiny" | "base" | "small" | "parakeet" | "parakeet110") {
        let has = |part: &str| std::fs::read_dir(&d).map(|r| r.flatten().any(|e| e.file_name().to_string_lossy().contains(part))).unwrap_or(false);
        // Whisper and Parakeet: encoder + decoder (+ tokens); the 110M model is one plain model file (+ tokens).
        return has("tokens") && ((has("encoder") && has("decoder")) || has("model"));
    }
    has_onnx(&d)
}

/// The speech engine (sherpa DLL) is installed with Archy; captions can't run without it.
pub fn engine_present() -> bool {
    let Ok(exe) = std::env::current_exe() else { return false };
    let mut c = vec![exe.parent().map(|p| p.join("voice"))];
    c.extend(exe.ancestors().skip(1).take(7).map(|a| Some(a.join("tools").join("voice"))));
    c.into_iter().flatten().any(|d| d.join("sherpa-onnx-c-api.dll").exists())
}

pub fn whisper_dir(model: &str) -> Option<PathBuf> {
    let i = item(model).filter(|i| matches!(i.id, "tiny" | "base" | "small" | "parakeet" | "parakeet110"))?;
    installed(model).then(|| root().join(i.dir))
}

/// (segmentation model, embedding model) when both are installed.
pub fn speaker_models() -> Option<(PathBuf, PathBuf)> {
    let seg_dir = root().join(item("speaker_seg")?.dir);
    let seg = ["model.onnx", "model.int8.onnx"].iter().map(|n| seg_dir.join(n)).find(|p| p.is_file())?;
    let emb = root().join("speakers2").join("wespeaker_en_voxceleb_resnet34.onnx");
    emb.is_file().then_some((seg, emb))
}

/// The running download, so Cancel can end it.
static DOWNLOAD: Mutex<Option<std::process::Child>> = Mutex::new(None);
/// Set by Cancel so the retry loop stops instead of starting another attempt.
static CANCELLED: AtomicBool = AtomicBool::new(false);

/// Tries per model: a dropped connection resumes the partial file, a corrupt one restarts.
const ATTEMPTS: u32 = 5;
/// Wait before attempt n+1 (seconds): 2, 4, 8, 16.
const BACKOFF_BASE_SECS: u64 = 2;
/// curl exit code for "the range was refused" (the file is already complete).
const CURL_RANGE_ERROR: i32 = 33;

pub fn cancel_download() {
    CANCELLED.store(true, Ordering::SeqCst);
    if let Ok(mut d) = DOWNLOAD.lock() {
        if let Some(c) = d.as_mut() {
            let _ = c.kill();
        }
    }
}

/// Size in bytes the server reports for `url` (follows redirects), or 0.
fn remote_size(url: &str) -> u64 {
    let out = std::process::Command::new("curl.exe").args(["-sIL", url]).creation_flags(NO_WINDOW).output();
    let text = out.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    text.lines()
        .filter_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").and_then(|v| v.trim().parse::<u64>().ok()))
        .last()
        .unwrap_or(0)
}

/// One curl run that resumes `part` where it stopped. Ok when the file is complete.
fn fetch_once(url: &str, part: &std::path::Path, total: f64, progress: &dyn Fn(f64)) -> Result<(), String> {
    let child = std::process::Command::new("curl.exe")
        .args(["-L", "--fail", "-s", "-C", "-", "--connect-timeout", "20", "--speed-limit", "1000", "--speed-time", "30", "-o"])
        .arg(part)
        .arg(url)
        .creation_flags(NO_WINDOW)
        .spawn()
        .map_err(|e| format!("couldn't start the download: {e}"))?;
    if let Ok(mut d) = DOWNLOAD.lock() {
        *d = Some(child);
    }
    let status = loop {
        std::thread::sleep(std::time::Duration::from_millis(250));
        let done = DOWNLOAD.lock().ok().and_then(|mut d| d.as_mut().and_then(|c| c.try_wait().ok().flatten()));
        if let Some(s) = done {
            break s;
        }
        progress((std::fs::metadata(part).map(|m| m.len()).unwrap_or(0) as f64 / total).min(0.98));
    };
    if let Ok(mut d) = DOWNLOAD.lock() {
        *d = None;
    }
    if status.success() || status.code() == Some(CURL_RANGE_ERROR) {
        Ok(())
    } else {
        Err(format!("the connection dropped (curl exit {})", status.code().map_or("?".into(), |c| c.to_string())))
    }
}

/// Unpacks a .tar.bz2 in-process (a GNU tar first on PATH misreads "C:\..." paths).
fn unpack(archive: &std::path::Path, into: &std::path::Path) -> Result<(), String> {
    let file = std::fs::File::open(archive).map_err(|e| format!("couldn't open the download: {e}"))?;
    let reader = bzip2_rs::DecoderReader::new(std::io::BufReader::new(file));
    tar::Archive::new(reader).unpack(into).map_err(|e| format!("the download was damaged: {e}"))
}

/// Downloads and unpacks one item, retrying with a growing pause and resuming partial
/// downloads. `progress` gets 0.0..=1.0.
pub fn download(id: &str, progress: &dyn Fn(f64)) -> Result<(), String> {
    let it = item(id).ok_or("unknown model")?;
    let root = root();
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let part = root.join("download.part");
    let _ = std::fs::remove_file(&part);
    CANCELLED.store(false, Ordering::SeqCst);
    let url = url_of(it);
    let total = remote_size(&url).max(it.mb as u64 * 1_000_000 / 2) as f64;
    let mut last = String::new();
    for attempt in 0..ATTEMPTS {
        if attempt > 0 {
            // Sleep in short steps so Cancel is felt at once.
            for _ in 0..(BACKOFF_BASE_SECS << (attempt - 1)) * 4 {
                if CANCELLED.load(Ordering::SeqCst) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
        }
        if CANCELLED.load(Ordering::SeqCst) {
            let _ = std::fs::remove_file(&part);
            return Err("cancelled".into());
        }
        if let Err(e) = fetch_once(&url, &part, total, progress) {
            last = e;
            continue;
        }
        if CANCELLED.load(Ordering::SeqCst) {
            let _ = std::fs::remove_file(&part);
            return Err("cancelled".into());
        }
        let placed = if it.single_file {
            let dir = root.join(it.dir);
            let name = it.url.rsplit('/').next().unwrap_or("model.onnx");
            std::fs::create_dir_all(&dir)
                .and_then(|_| std::fs::copy(&part, dir.join(name)).map(|_| ()))
                .map_err(|e| e.to_string())
        } else {
            unpack(&part, &root)
        };
        match placed {
            Ok(()) => {
                let _ = std::fs::remove_file(&part);
                progress(1.0);
                return Ok(());
            }
            Err(e) => {
                // A bad file can't be resumed: start it again from zero.
                let _ = std::fs::remove_file(&part);
                last = e;
            }
        }
    }
    let _ = std::fs::remove_file(&part);
    Err(format!("couldn't download this model after {ATTEMPTS} tries ({last}). Check your connection and press Download again."))
}
