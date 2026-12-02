//! Manual check: records the default mic and system sound for a while and prints packets and health every second.
use archy_audio::{AudioCapture, Source, Volumes};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

fn main() {
    let secs: u64 = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(30);
    let sources = [("mic", Source::Microphone { device: None }), ("system", Source::System { device: None }), ("mix", Source::Mix { output: None, mic: None })];
    let caps: Vec<_> = sources
        .into_iter()
        .map(|(name, src)| {
            let n = Arc::new(AtomicU64::new(0));
            let c = n.clone();
            let cap = AudioCapture::start(src, 128, Volumes::default(), move |_| { c.fetch_add(1, Ordering::Relaxed); });
            println!("{name}: {}", if cap.is_ok() { "started" } else { "FAILED to start" });
            (name, n, cap.ok())
        })
        .collect();
    for t in 0..secs {
        std::thread::sleep(std::time::Duration::from_secs(1));
        let line: Vec<String> = caps
            .iter()
            .filter_map(|(name, n, cap)| cap.as_ref().map(|c| format!("{name}: pkts={} deaths={} down={}", n.load(Ordering::Relaxed), c.health().deaths(), c.health().is_down())))
            .collect();
        println!("t={t:>2}  {}", line.join(" | "));
    }
}
