//! Does ending a recording give everything back? Starts and stops the recorder
//! over and over on the primary screen and watches this process's memory,
//! threads and handles. Every game session, new-app restart and encoder restart
//! goes through the same start/stop, so a leak here grows while Archy sits idle.
//! cargo run --release -p archy-core --example leak_test [-- rounds]
//! (ARCHY_ENCODER=mf for the NVIDIA/AMD code path, ARCHY_ENCODER=vpl for Intel's.)

use std::time::Duration;

use archy_core::{Codec, ConvertMode, Recorder, RecorderConfig, Target};
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows::Win32::System::Threading::{GetCurrentProcess, GetCurrentProcessId, GetProcessHandleCount};

/// Rounds before measuring: the first recordings load drivers and fill caches once.
const WARM_UP: usize = 3;
/// More growth than this per recording is a leak, not noise.
const LIMIT_MB_PER_ROUND: f64 = 3.0;

fn config() -> RecorderConfig {
    RecorderConfig {
        target: Target::Monitor(archy_capture::primary_monitor()),
        fps: 60,
        max_height: 720,
        codecs: vec![Codec::H264],
        max_bitrate: 10_000_000,
        target_bitrate: Some(5_000_000),
        quality: 70,
        buffer_seconds: 30,
        convert: ConvertMode::VideoEngine,
        gpu: String::new(),
        audio: Vec::new(),
        audio_kbps: 160,
        avoid: Vec::new(),
        constant_rate: true,
        gpu_priority: 0,
        smooth_capture: true,
    }
}

struct Usage {
    private_mb: f64,
    threads: usize,
    handles: u32,
}

fn usage() -> windows::core::Result<Usage> {
    let mut memory = PROCESS_MEMORY_COUNTERS::default();
    let mut handles = 0;
    let mut threads = 0;
    unsafe {
        GetProcessMemoryInfo(GetCurrentProcess(), &mut memory, std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32)?;
        GetProcessHandleCount(GetCurrentProcess(), &mut handles)?;
        let me = GetCurrentProcessId();
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0)?;
        let mut entry = THREADENTRY32 { dwSize: std::mem::size_of::<THREADENTRY32>() as u32, ..Default::default() };
        let mut more = Thread32First(snapshot, &mut entry).is_ok();
        while more {
            threads += usize::from(entry.th32OwnerProcessID == me);
            more = Thread32Next(snapshot, &mut entry).is_ok();
        }
        CloseHandle(snapshot)?;
    }
    Ok(Usage { private_mb: memory.PagefileUsage as f64 / 1048576.0, threads, handles })
}

fn main() {
    archy_core::init_thread().expect("start COM and Media Foundation");
    let rounds: usize = std::env::args().nth(1).and_then(|v| v.parse().ok()).unwrap_or(10);
    let mut base = None;
    let mut last = None;
    for round in 1..=WARM_UP + rounds {
        let recorder = Recorder::start(config()).expect("start recording");
        std::thread::sleep(Duration::from_secs(2));
        let encoder = recorder.info.encoder.clone();
        drop(recorder);
        std::thread::sleep(Duration::from_millis(700)); // drivers let go a moment later
        let now = usage().expect("read memory use");
        println!("{round:>2}: {:>7.1} MB  {:>3} threads  {:>4} handles  {encoder}", now.private_mb, now.threads, now.handles);
        if round == WARM_UP {
            base = Some(now);
        } else {
            last = Some(now);
        }
    }
    let (Some(base), Some(last)) = (base, last) else {
        println!("FAIL no rounds measured");
        std::process::exit(1);
    };
    let grew = (last.private_mb - base.private_mb) / rounds as f64;
    let ok = grew < LIMIT_MB_PER_ROUND;
    println!("{} {grew:.1} MB kept per recording", if ok { "PASS" } else { "FAIL" });
    std::process::exit(i32::from(!ok));
}
