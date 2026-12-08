//! Real-time load for FPS tests: feeds a recording to the Parakeet trigger at mic pace (100 ms chunks, looped)
//! for N seconds on one thread, like the app's detector worker, and prints hits and decode counts.
//!
//! cargo run --release -p archy-voice --example voice_load -- <bench.wav> <seconds>
use archy_voice::captions::Asr;
use archy_voice::trigger::Recognizer;
use std::time::{Duration, Instant};

const CHUNK: usize = 1600;
const PARAKEET: &str = "sherpa-onnx-nemo-parakeet_tdt_ctc_110m-en-36000-int8";

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let wav = std::fs::read(&a[0]).expect("wav");
    let seconds: f32 = a[1].parse().expect("seconds");
    let samples: Vec<f32> = wav[44..].chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
    let dir = archy_voice::find_dir().expect("voice folder");
    let appdata = std::env::var("APPDATA").expect("APPDATA");
    let model = std::path::Path::new(&appdata).join("Archy").join("captions").join(PARAKEET);
    let asr = Asr::open(&dir, &model, 1).expect("parakeet");
    let mut recognizer = Recognizer::new(asr, &["Archer clip that".to_string()]);
    eprintln!("ready");
    let start = Instant::now();
    let (mut hits, mut chunks) = (0u32, 0u32);
    'run: loop {
        for c in samples.chunks(CHUNK) {
            if start.elapsed().as_secs_f32() >= seconds {
                break 'run;
            }
            chunks += 1;
            if recognizer.accept(c).is_some() {
                hits += 1;
            }
            let due = Duration::from_millis(100) * chunks;
            if let Some(wait) = due.checked_sub(start.elapsed()) {
                std::thread::sleep(wait);
            }
        }
    }
    println!("hits={hits} chunks={chunks}");
}
