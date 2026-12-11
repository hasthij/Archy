//! Capture cadence probe: shows a bar that moves on every display refresh, captures it with
//! each method for a few seconds, and reports how evenly frames arrive, plus how many
//! slots the recorder's pacer would have to fill with repeats (each one is a visible hitch).
//! cargo run --release -p archy-core --example dup_cadence
//! Env: ARCHY_BROWSER (chrome path), ARCHY_FPS (60), ARCHY_SECS (8), ARCHY_CAPTURE_PCT (90).
use archy_core::cadence::Pacer;
use archy_core::Target;
use archy_gpu::device::Gpu;
use std::process::Command;
use std::time::{Duration, Instant};
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
use windows::Win32::UI::WindowsAndMessaging::{SetForegroundWindow, SetWindowPos, HWND_TOPMOST, SWP_SHOWWINDOW};

fn env(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

fn report(name: &str, times: &[i64], fps: u32) {
    let secs = (times.last().unwrap_or(&0) - times.first().unwrap_or(&0)) as f64 / 1e7;
    let mut gaps: Vec<f64> = times.windows(2).map(|w| (w[1] - w[0]) as f64 / 1e4).collect();
    gaps.sort_by(|a, b| a.total_cmp(b));
    let pick = |p: f64| gaps.get(((gaps.len() as f64 - 1.0) * p) as usize).copied().unwrap_or(0.0);
    let mut pacer = Pacer::new(fps);
    let (mut kept, mut repeats) = (0u32, 0usize);
    // How far each kept frame is from the slot it is stamped on: a steady offset is
    // invisible, a changing one is judder.
    let mut off = Vec::new();
    for &t in times {
        if let Some(s) = pacer.frame(t, t) {
            kept += 1;
            repeats += s.repeat.len();
            off.push((s.at - t) as f64 / 1e4);
        }
    }
    let mean = off.iter().sum::<f64>() / off.len().max(1) as f64;
    let jitter = (off.iter().map(|o| (o - mean).powi(2)).sum::<f64>() / off.len().max(1) as f64).sqrt();
    let lost = pacer.take_lost();
    println!(
        "{name:<22} {:>6.1} fps in | gaps ms p50 {:>5.1} p95 {:>5.1} p99 {:>5.1} max {:>5.1} | clip: {:>5.1} fps real, {:>4} repeats ({:.1}/s), {lost} lost, judder {jitter:.1} ms",
        times.len() as f64 / secs.max(0.001),
        pick(0.5),
        pick(0.95),
        pick(0.99),
        gaps.last().copied().unwrap_or(0.0),
        kept as f64 / secs.max(0.001),
        repeats,
        repeats as f64 / secs.max(0.001),
    );
}

fn main() {
    archy_core::init_thread().unwrap();
    let (fps, secs) = (env("ARCHY_FPS", 60) as u32, env("ARCHY_SECS", 8));
    let pct = env("ARCHY_CAPTURE_PCT", 90) as u32;
    let page = std::fs::canonicalize("tools/sync-test/motion.html").expect("run from the repo root");
    let browser = std::env::var("ARCHY_BROWSER").unwrap_or(r"C:\Program Files\Google\Chrome\Application\chrome.exe".into());
    let mut b = Command::new(browser)
        .args(["--window-size=1280,720", "--disable-features=CalculateNativeWinOcclusion", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"])
        .arg(format!("--user-data-dir={}", std::env::temp_dir().join("archy-motion-profile").display()))
        .arg(format!("--app=file:///{}", page.display().to_string().trim_start_matches(r"\\?\").replace('\\', "/")))
        .spawn()
        .expect("browser");
    let mut hwnd = None;
    for _ in 0..40 {
        std::thread::sleep(Duration::from_millis(250));
        if let Some((h, _)) = archy_capture::find_window("Archy motion test") {
            hwnd = Some(h);
            break;
        }
    }
    let hwnd = hwnd.expect("motion window didn't open");
    let mon = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    unsafe {
        let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 100, 100, 1280, 720, SWP_SHOWWINDOW);
        let _ = SetForegroundWindow(hwnd);
    }
    std::thread::sleep(Duration::from_secs(2));
    let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    unsafe { let _ = GetMonitorInfoW(mon, &mut mi); }
    println!("monitor {}x{} | clip {fps} fps | capture filter {pct}% | {secs} s each", mi.rcMonitor.right - mi.rcMonitor.left, mi.rcMonitor.bottom - mi.rcMonitor.top);

    let gpu = Gpu::new(None, 0).expect("gpu");
    let interval = Duration::from_nanos(1_000_000_000 / fps as u64);
    let targets: [(&str, Target); 4] = [
        ("DXGI whole screen", Target::Duplicate(mon, false, None)),
        ("DXGI cropped window", Target::Duplicate(mon, false, Some(hwnd))),
        ("WGC window", Target::Window(hwnd)),
        ("WGC monitor", Target::Monitor(mon)),
    ];
    for (name, target) in targets {
        let only = std::env::var("ARCHY_ONLY").unwrap_or_default();
        if !only.is_empty() && !name.to_lowercase().contains(&only.to_lowercase()) {
            continue;
        }
        let cap = match archy_capture::Capture::start(&gpu.device, target, interval * pct / 100) {
            Ok(c) => c,
            Err(e) => {
                println!("{name:<22} start failed: {}", e.message());
                continue;
            }
        };
        let mut times = Vec::new();
        // ARCHY_SMOOTH=1: what the recorder does with "Smooth motion" on (grid joins the pacer's).
        let smooth = env("ARCHY_SMOOTH", 0) == 1;
        let mut live = Pacer::new(fps);
        let mut aligned = false;
        let end = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < end {
            if let Ok(Some(f)) = cap.next(Duration::from_millis(100)) {
                times.push(f.time);
                if smooth && !aligned {
                    live.frame(f.time, f.time);
                    if let Some(o) = live.origin() {
                        cap.align_grid(o, live.interval());
                        aligned = true;
                    }
                }
            }
        }
        drop(cap);
        report(name, &times, fps);
        std::thread::sleep(Duration::from_millis(500));
    }
    let _ = b.kill();
}
