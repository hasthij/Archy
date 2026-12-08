//! Voice-trigger test bench. Runs every detector on one recording made with tools/voice-bench/record.html
//! and scores it against that recording's schedule.
//!
//! cargo run --release -p archy-voice --example voice_bench -- <bench.wav> <bench.json> <out.json> [model,model,...]
//!
//! Detectors: `kws:<sens>` (streaming keyword spotter), `asr:<model>` (sliding-window recognizer + fuzzy phrase
//! match), `hybrid:<model>` (loose spotter nominates, recognizer verifies the last seconds).
use archy_voice::captions::Asr;
use archy_voice::{Spotter, Tuning};
use std::path::Path;
use std::time::Instant;

const PATTERNS: [(&str, &str); 3] = [("full", "archerclipthat"), ("tail", "clipthat"), ("head", "archerclip")];
const NAMES: [&str; 4] = ["full", "tail", "head", "either"];
const GATE_CHUNK_RMS: f32 = 0.006;
/// Scheduler timings; override with ARCHY_END_SILENCE / ARCHY_MID_DECODE to compare settings.
fn knob(name: &str, default: f32) -> f32 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}
const LEAD_IN_S: f32 = 0.25;
const FPS_SECONDS: f32 = 45.0;
const FRAME_S: f64 = 1.0 / 60.0;
const GAME_WORK_S: f64 = 0.010;
const DROP_MS: f32 = 20.0;
const WINDOW_S: f32 = 3.0;
const STEP_S: f32 = 0.75;
const GATE_RMS: f32 = 0.008;
const REFRACTORY_S: f32 = 2.5;
const HIT_TAIL_S: f32 = 0.8;
const VERIFY_DELAY_S: f32 = 0.3;
const THRESHOLDS: [f32; 4] = [0.65, 0.75, 0.85, 0.93];
const CAPTIONS: &str = "C:/Users/hasth/AppData/Roaming/Archy/captions";
const BENCH_MODELS: &str = "C:/Main/Archy/tools/voice-bench/models";
const ASR_MODELS: [(&str, &str); 7] = [
    ("moonshine-tiny", "@sherpa-onnx-moonshine-tiny-en-int8"),
    ("conformer-small", "@sherpa-onnx-nemo-ctc-en-conformer-small"),
    ("parakeet-110m", "sherpa-onnx-nemo-parakeet_tdt_ctc_110m-en-36000-int8"),
    ("parakeet-0.6b", "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8"),
    ("whisper-tiny", "sherpa-onnx-whisper-tiny.en"),
    ("whisper-base", "sherpa-onnx-whisper-base.en"),
    ("whisper-small", "sherpa-onnx-whisper-small.en"),
];

struct Slot {
    kind: String,
    style: String,
    start: f32,
    end: f32,
}

/// Letters only, lowercase.
fn model_path(folder: &str) -> std::path::PathBuf {
    match folder.strip_prefix('@') {
        Some(f) => Path::new(BENCH_MODELS).join(f),
        None => Path::new(CAPTIONS).join(folder),
    }
}

fn letters(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphabetic()).map(|c| c.to_ascii_lowercase()).collect()
}

/// Closest approximate substring match of `pat` inside `text` (Sellers); similarity 0..1.
fn similarity(text: &str, pat: &str) -> f32 {
    let (t, p): (Vec<char>, Vec<char>) = (text.chars().collect(), pat.chars().collect());
    if p.is_empty() {
        return 0.0;
    }
    let mut prev: Vec<usize> = (0..=p.len()).collect();
    let mut best = prev[p.len()];
    for &tc in &t {
        let mut cur = vec![0usize; p.len() + 1];
        for j in 1..=p.len() {
            let sub = prev[j - 1] + usize::from(p[j - 1] != tc);
            cur[j] = sub.min(prev[j] + 1).min(cur[j - 1] + 1);
        }
        best = best.min(cur[p.len()]);
        prev = cur;
    }
    1.0 - best as f32 / p.len() as f32
}

/// Scores for full, tail, head and "either" (best of tail and head).
fn all_scores(l: &str) -> Vec<f32> {
    let mut v: Vec<f32> = PATTERNS.iter().map(|(_, p)| similarity(l, p)).collect();
    v.push(v[1].max(v[2]));
    v
}

/// Speech-gated decode scheduler: decodes when an utterance has gone quiet, and every `MID_DECODE_S` while it
/// keeps going. Silence costs nothing. Returns the start of the audio worth decoding.
#[derive(Default)]
struct Gate {
    pending: bool,
    start: f32,
    last_speech: f32,
    last_decode: f32,
}

impl Gate {
    fn tick(&mut self, t: f32, chunk_rms: f32) -> Option<f32> {
        if chunk_rms >= GATE_CHUNK_RMS {
            if !self.pending {
                self.pending = true;
                self.start = (t - 0.1 - LEAD_IN_S).max(0.0);
                self.last_decode = t;
            }
            self.last_speech = t;
        }
        if !self.pending {
            return None;
        }
        let start = self.start.max(t - WINDOW_S);
        if t - self.last_speech >= knob("ARCHY_END_SILENCE", 0.35) {
            self.pending = false;
            return Some(start);
        }
        if t - self.last_decode >= knob("ARCHY_MID_DECODE", 1.5) {
            self.last_decode = t;
            return Some(start);
        }
        None
    }
}

fn rms(x: &[f32]) -> f32 {
    if x.is_empty() { 0.0 } else { (x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32).sqrt() }
}

/// Window of `len_s` seconds ending at `end_s`, clipped to the recording.
fn window(samples: &[f32], end_s: f32, len_s: f32) -> &[f32] {
    let b = ((end_s * 16_000.0) as usize).min(samples.len());
    let a = b.saturating_sub((len_s * 16_000.0) as usize);
    &samples[a..b]
}

#[derive(Clone)]
struct Decode {
    t: f32,
    scores: Vec<f32>,
    text: String,
}

struct Run {
    name: String,
    family: &'static str,
    model: String,
    wall_s: f32,
    decodes: usize,
    ms_per_decode: f32,
    /// Raw detections per threshold: (threshold label, times).
    cases: Vec<(String, Vec<f32>)>,
    /// Best-scoring transcript per phrase slot (asr and hybrid only).
    heard: Vec<String>,
    load_ms: f32,
}

fn score_cases(slots: &[Slot], talk: (f32, f32), total: f32, dets: &[f32]) -> String {
    let phrases: Vec<&Slot> = slots.iter().filter(|s| s.kind == "phrase").collect();
    let mut claimed = vec![false; dets.len()];
    let mut per_slot = Vec::new();
    for s in &phrases {
        let mut first: Option<(usize, f32)> = None;
        for (i, &d) in dets.iter().enumerate() {
            if d >= s.start && d <= s.end + HIT_TAIL_S {
                claimed[i] = true;
                if first.is_none() {
                    first = Some((i, d));
                }
            }
        }
        match first {
            Some((_, d)) => per_slot.push(format!("{{\"style\":\"{}\",\"hit\":true,\"latency\":{:.2}}}", s.style, d - s.start)),
            None => per_slot.push(format!("{{\"style\":\"{}\",\"hit\":false,\"latency\":null}}", s.style)),
        }
    }
    let (mut in_talk, mut elsewhere) = (0, 0);
    for (i, &d) in dets.iter().enumerate() {
        if claimed[i] {
            continue;
        }
        if d >= talk.0 && d <= talk.1 { in_talk += 1 } else { elsewhere += 1 }
    }
    let talk_len = (talk.1 - talk.0).max(1.0);
    let quiet_len = (total - talk_len).max(1.0);
    format!(
        "{{\"slots\":[{}],\"false_talk\":{},\"false_other\":{},\"talk_seconds\":{:.1},\"other_seconds\":{:.1}}}",
        per_slot.join(","),
        in_talk,
        elsewhere,
        talk_len,
        quiet_len
    )
}

fn esc(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', " ")
}

fn dedupe(mut v: Vec<f32>) -> Vec<f32> {
    v.sort_by(|a, b| a.total_cmp(b));
    let mut out: Vec<f32> = Vec::new();
    for t in v {
        if out.last().is_none_or(|l| t - l >= REFRACTORY_S) {
            out.push(t);
        }
    }
    out
}

fn kws_run(dir: &Path, samples: &[f32], label: &str, tuning: Tuning, model_dir_note: &str) -> Run {
    let load = Instant::now();
    let mut sp = Spotter::new(dir, &["ARCHER CLIP THAT".to_string()], &[], tuning).expect("spotter");
    let load_ms = load.elapsed().as_secs_f32() * 1000.0;
    let t0 = Instant::now();
    let mut dets = Vec::new();
    for (n, c) in samples.chunks(1600).enumerate() {
        if sp.accept(c).is_some() {
            dets.push((n + 1) as f32 * 0.1);
        }
    }
    sp.accept(&vec![0.0; 16_000]);
    let wall = t0.elapsed().as_secs_f32();
    Run {
        name: label.to_string(),
        family: "kws",
        model: model_dir_note.to_string(),
        wall_s: wall,
        decodes: 0,
        ms_per_decode: 0.0,
        cases: vec![("native".into(), dets)],
        heard: Vec::new(),
        load_ms,
    }
}

/// Decode a window ending at each `step`, skipping quiet ones. Returns the decodes made.
fn asr_decodes(asr: &Asr, samples: &[f32], total: f32) -> (Vec<Decode>, f32) {
    let mut out = Vec::new();
    let t0 = Instant::now();
    let mut t = STEP_S;
    while t <= total + STEP_S {
        let w = window(samples, t, WINDOW_S);
        if rms(window(samples, t, 1.0)) >= GATE_RMS && !w.is_empty() {
            let text = asr.transcribe(w);
            let l = letters(&text);
            out.push(Decode { t, scores: all_scores(&l), text });
        }
        t += STEP_S;
    }
    (out, t0.elapsed().as_secs_f32())
}

fn heard_per_slot(slots: &[Slot], decs: &[Decode]) -> Vec<String> {
    slots
        .iter()
        .filter(|s| s.kind == "phrase")
        .map(|s| {
            decs.iter()
                .filter(|d| d.t >= s.start && d.t <= s.end + HIT_TAIL_S)
                .max_by(|a, b| a.scores[0].total_cmp(&b.scores[0]))
                .map(|d| d.text.clone())
                .unwrap_or_default()
        })
        .collect()
}

fn asr_run(name: &str, asr: &Asr, load_ms: f32, samples: &[f32], slots: &[Slot], total: f32) -> Run {
    let (decs, wall) = asr_decodes(asr, samples, total);
    let cases = NAMES
        .iter()
        .enumerate()
        .flat_map(|(pi, pn)| THRESHOLDS.iter().map(move |&th| (pi, pn, th)))
        .map(|(pi, pn, th)| (format!("{pn}@{th:.2}"), dedupe(decs.iter().filter(|d| d.scores[pi] >= th).map(|d| d.t).collect())))
        .collect();
    Run {
        name: format!("asr:{name}"),
        family: "asr",
        model: name.to_string(),
        wall_s: wall,
        decodes: decs.len(),
        ms_per_decode: if decs.is_empty() { 0.0 } else { wall * 1000.0 / decs.len() as f32 },
        cases,
        heard: heard_per_slot(slots, &decs),
        load_ms,
    }
}

/// Speech-gated recognizer: one decode per quiet utterance end plus a mid-speech refresh.
fn gate_run(name: &str, tag: &str, asr: &Asr, load_ms: f32, samples: &[f32], slots: &[Slot], total: f32) -> Run {
    let t0 = Instant::now();
    let mut gate = Gate::default();
    let mut decs = Vec::new();
    for (n, c) in samples.chunks(1600).enumerate() {
        let t = (n + 1) as f32 * 0.1;
        if let Some(a) = gate.tick(t, rms(c)) {
            let b = (t * 16_000.0) as usize;
            let text = asr.transcribe(&samples[((a * 16_000.0) as usize).min(b)..b.min(samples.len())]);
            decs.push(Decode { t, scores: all_scores(&letters(&text)), text });
        }
    }
    let wall = t0.elapsed().as_secs_f32();
    let cases = NAMES
        .iter()
        .enumerate()
        .flat_map(|(pi, pn)| THRESHOLDS.iter().map(move |&th| (pi, pn, th)))
        .map(|(pi, pn, th)| (format!("{pn}@{th:.2}"), dedupe(decs.iter().filter(|d| d.scores[pi] >= th).map(|d| d.t).collect())))
        .collect();
    Run {
        name: format!("{tag}:{name}"),
        family: "gate",
        model: name.to_string(),
        wall_s: wall,
        decodes: decs.len(),
        ms_per_decode: if decs.is_empty() { 0.0 } else { wall * 1000.0 / decs.len() as f32 },
        cases,
        heard: heard_per_slot(slots, &decs),
        load_ms,
    }
}

struct Fps {
    name: String,
    frames: usize,
    p50: f32,
    p99: f32,
    p999: f32,
    max: f32,
    drops: usize,
    busy_pct: f32,
}

/// Feed `FPS_SECONDS` of audio at real-time pace (100 ms chunks) through `step`; returns busy seconds.
fn paced(samples: &[f32], mut step: impl FnMut(f32, &[f32])) -> f32 {
    let start = Instant::now();
    let mut busy = 0.0;
    for (n, c) in samples.chunks(1600).take((FPS_SECONDS * 10.0) as usize).enumerate() {
        let t = (n + 1) as f32 * 0.1;
        let b = Instant::now();
        step(t, c);
        busy += b.elapsed().as_secs_f32();
        let due = std::time::Duration::from_secs_f32(t);
        if let Some(wait) = due.checked_sub(start.elapsed()) {
            std::thread::sleep(wait);
        }
    }
    busy
}

/// A game proxy: one thread per core, each doing `GAME_WORK_S` of work per 60 Hz frame. A detector that steals
/// CPU shows up as longer frames. `detector` runs on its own thread while the frames are timed.
fn fps_run(name: &str, detector: impl FnOnce() -> f32 + Send) -> Fps {
    use std::sync::atomic::{AtomicBool, Ordering};
    let stop = AtomicBool::new(false);
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let (mut frames, busy) = std::thread::scope(|sc| {
        let games: Vec<_> = (0..cores)
            .map(|_| {
                sc.spawn(|| {
                    let mut out: Vec<f32> = Vec::new();
                    let mut next = Instant::now();
                    let mut last = Instant::now();
                    let mut acc = 0u64;
                    while !stop.load(Ordering::Relaxed) {
                        let work = Instant::now();
                        while work.elapsed().as_secs_f64() < GAME_WORK_S {
                            acc = acc.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                            std::hint::black_box(acc);
                        }
                        next += std::time::Duration::from_secs_f64(FRAME_S);
                        let left = next.saturating_duration_since(Instant::now());
                        if left.as_secs_f64() > 0.002 {
                            std::thread::sleep(left - std::time::Duration::from_millis(2));
                        }
                        while Instant::now() < next {
                            std::hint::spin_loop();
                        }
                        out.push(last.elapsed().as_secs_f32() * 1000.0);
                        last = Instant::now();
                        if next + std::time::Duration::from_millis(100) < last {
                            next = last;
                        }
                    }
                    out
                })
            })
            .collect();
        let det = sc.spawn(|| {
            let b = detector();
            stop.store(true, Ordering::Relaxed);
            b
        });
        let busy = det.join().expect("detector");
        let frames: Vec<f32> = games.into_iter().flat_map(|g| g.join().expect("game")).skip(cores * 60).collect();
        (frames, busy)
    });
    frames.sort_by(|a, b| a.total_cmp(b));
    let q = |p: f32| frames[((frames.len() as f32 * p) as usize).min(frames.len() - 1)];
    Fps {
        name: name.to_string(),
        frames: frames.len(),
        p50: q(0.5),
        p99: q(0.99),
        p999: q(0.999),
        max: *frames.last().unwrap_or(&0.0),
        drops: frames.iter().filter(|&&f| f > DROP_MS).count(),
        busy_pct: busy / FPS_SECONDS * 100.0,
    }
}

fn hybrid_run(name: &str, asr: &Asr, load_ms: f32, samples: &[f32], slots: &[Slot], cands: &[f32]) -> Run {
    let t0 = Instant::now();
    let decs: Vec<Decode> = cands
        .iter()
        .map(|&c| {
            let t = c + VERIFY_DELAY_S;
            let text = asr.transcribe(window(samples, t, WINDOW_S));
            let l = letters(&text);
            Decode { t: c, scores: all_scores(&l), text }
        })
        .collect();
    let wall = t0.elapsed().as_secs_f32();
    let cases = NAMES
        .iter()
        .enumerate()
        .flat_map(|(pi, pn)| THRESHOLDS.iter().map(move |&th| (pi, pn, th)))
        .map(|(pi, pn, th)| (format!("{pn}@{th:.2}"), decs.iter().filter(|d| d.scores[pi] >= th).map(|d| d.t).collect()))
        .collect();
    Run {
        name: format!("hybrid:{name}"),
        family: "hybrid",
        model: name.to_string(),
        wall_s: wall,
        decodes: decs.len(),
        ms_per_decode: if decs.is_empty() { 0.0 } else { wall * 1000.0 / decs.len() as f32 },
        cases,
        heard: heard_per_slot(slots, &decs),
        load_ms,
    }
}

fn parse_schedule(json: &str) -> Vec<Slot> {
    // Flat, known shape; pull the four fields out of each object.
    let field = |obj: &str, key: &str| -> Option<String> {
        let k = format!("\"{key}\":");
        let i = obj.find(&k)? + k.len();
        let rest = obj[i..].trim_start();
        let end = rest.find([',', '\n', '}']).unwrap_or(rest.len());
        Some(rest[..end].trim().trim_matches('"').to_string())
    };
    let sched = &json[json.find("\"schedule\"").expect("schedule")..];
    sched
        .split('{')
        .skip(1)
        .filter_map(|o| {
            Some(Slot {
                kind: field(o, "kind")?,
                style: field(o, "style").unwrap_or_default(),
                start: field(o, "start")?.parse().ok()?,
                end: field(o, "end")?.parse().ok()?,
            })
        })
        .collect()
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let wav = std::fs::read(&a[0]).expect("wav");
    let slots = parse_schedule(&std::fs::read_to_string(&a[1]).expect("json"));
    let out_path = &a[2];
    let only: Vec<String> = a.get(3).map(|s| s.split(',').map(String::from).collect()).unwrap_or_default();
    let want = |n: &str| only.is_empty() || only.iter().any(|o| o == n);
    let samples: Vec<f32> = wav[44..].chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
    let total = samples.len() as f32 / 16_000.0;
    let talk = slots.iter().find(|s| s.kind == "talk").map(|s| (s.start, s.end)).unwrap_or((total, total));
    let dir = archy_voice::find_dir().expect("voice folder");
    let mut runs: Vec<Run> = Vec::new();

    // Streaming keyword spotter: the current presets plus a very loose nominator.
    for (label, t) in [
        ("kws:30", Tuning::preset(30)),
        ("kws:50", Tuning::preset(50)),
        ("kws:100", Tuning::preset(100)),
        ("kws:loose", Tuning { score: 2.5, paths: 32, threshold: 0.08 }),
    ] {
        if want(label) {
            eprintln!("{label}");
            runs.push(kws_run(&dir, &samples, label, t, "zipformer 3.3M"));
        }
    }
    // The loose spotter's triggers are the hybrid's candidates.
    let cands: Vec<f32> = runs.iter().find(|r| r.name == "kws:loose").map(|r| r.cases[0].1.clone()).unwrap_or_else(|| {
        kws_run(&dir, &samples, "kws:loose", Tuning { score: 2.5, paths: 32, threshold: 0.08 }, "").cases[0].1.clone()
    });
    eprintln!("hybrid candidates: {}", cands.len());

    for (name, folder) in ASR_MODELS {
        if !want(name) {
            continue;
        }
        eprintln!("{name}: loading");
        let t = Instant::now();
        let asr = match Asr::open(&dir, &model_path(folder), 2) {
            Ok(a) => a,
            Err(e) => {
                eprintln!("{name}: {e}");
                continue;
            }
        };
        let load_ms = t.elapsed().as_secs_f32() * 1000.0;
        eprintln!("{name}: sliding window");
        runs.push(asr_run(name, &asr, load_ms, &samples, &slots, total));
        eprintln!("{name}: hybrid");
        runs.push(hybrid_run(name, &asr, load_ms, &samples, &slots, &cands));
    }
    for (name, folder) in ASR_MODELS {
        for (tag, threads) in [("gate", 2), ("gate1", 1)] {
            if !want(&format!("{tag}:{name}")) {
                continue;
            }
            eprintln!("{tag}:{name}");
            let t = Instant::now();
            let Ok(asr) = Asr::open(&dir, &model_path(folder), threads) else { continue };
            let load_ms = t.elapsed().as_secs_f32() * 1000.0;
            runs.push(gate_run(name, tag, &asr, load_ms, &samples, &slots, total));
        }
    }

    let mut fps: Vec<Fps> = Vec::new();
    let fps_only = only.iter().any(|o| o.starts_with("fps:"));
    if want("fps") || fps_only {
        let model = |folder: &str| model_path(folder);
        eprintln!("fps: baseline");
        fps.push(fps_run("no detector", || paced(&samples, |_, _| {})));
        eprintln!("fps: kws");
        fps.push(fps_run("kws 3.3M (today)", || {
            let mut sp = Spotter::new(&dir, &["ARCHER CLIP THAT".to_string()], &[], Tuning::preset(50)).expect("spotter");
            paced(&samples, |_, c| {
                sp.accept(c);
            })
        }));
        for (label, folder, threads, gated) in [
            ("parakeet-110m sliding 2t", ASR_MODELS[2].1, 2, false),
            ("parakeet-110m gated 2t", ASR_MODELS[2].1, 2, true),
            ("parakeet-110m gated 1t", ASR_MODELS[2].1, 1, true),
            ("whisper-base gated 1t", ASR_MODELS[5].1, 1, true),
            ("moonshine-tiny gated 1t", ASR_MODELS[0].1, 1, true),
            ("conformer-small gated 1t", ASR_MODELS[1].1, 1, true),
        ] {
            if fps_only && !want(&format!("fps:{label}")) {
                continue;
            }
            eprintln!("fps: {label}");
            let (dir, samples, mp) = (&dir, &samples, model(folder));
            fps.push(fps_run(label, move || {
                let asr = Asr::open(dir, &mp, threads).expect("asr");
                let mut gate = Gate::default();
                paced(samples, |t, c| {
                    let b = (t * 16_000.0) as usize;
                    let from = if gated {
                        gate.tick(t, rms(c)).map(|a| (a * 16_000.0) as usize)
                    } else if ((t / STEP_S).round() * STEP_S - t).abs() < 0.05 && rms(window(samples, t, 1.0)) >= GATE_RMS {
                        Some(b.saturating_sub((WINDOW_S * 16_000.0) as usize))
                    } else {
                        None
                    };
                    if let Some(a) = from {
                        asr.transcribe(&samples[a.min(b)..b.min(samples.len())]);
                    }
                })
            }));
        }
    }

    let mut json = String::from("{");
    json.push_str(&format!("\"total_seconds\":{total:.2},\"window\":{WINDOW_S},\"step\":{STEP_S},\"gate_rms\":{GATE_RMS},"));
    json.push_str(&format!("\"slots\":[{}],", slots.iter().map(|s| format!("{{\"kind\":\"{}\",\"style\":\"{}\",\"start\":{:.2},\"end\":{:.2}}}", s.kind, s.style, s.start, s.end)).collect::<Vec<_>>().join(",")));
    json.push_str("\"runs\":[");
    let items: Vec<String> = runs
        .iter()
        .map(|r| {
            let cases = r
                .cases
                .iter()
                .map(|(label, dets)| {
                    format!(
                        "{{\"threshold\":\"{label}\",\"detections\":[{}],\"score\":{}}}",
                        dets.iter().map(|d| format!("{d:.2}")).collect::<Vec<_>>().join(","),
                        score_cases(&slots, talk, total, dets)
                    )
                })
                .collect::<Vec<_>>()
                .join(",");
            format!(
                "{{\"name\":\"{}\",\"family\":\"{}\",\"model\":\"{}\",\"wall_s\":{:.2},\"rtf\":{:.4},\"decodes\":{},\"ms_per_decode\":{:.1},\"load_ms\":{:.0},\"heard\":[{}],\"cases\":[{}]}}",
                r.name,
                r.family,
                r.model,
                r.wall_s,
                r.wall_s / total,
                r.decodes,
                r.ms_per_decode,
                r.load_ms,
                r.heard.iter().map(|h| format!("\"{}\"", esc(h))).collect::<Vec<_>>().join(","),
                cases
            )
        })
        .collect();
    json.push_str(&items.join(","));
    json.push_str("],\"fps\":[");
    json.push_str(
        &fps.iter()
            .map(|f| {
                format!(
                    "{{\"name\":\"{}\",\"frames\":{},\"p50\":{:.2},\"p99\":{:.2},\"p999\":{:.2},\"max\":{:.1},\"drops\":{},\"busy_pct\":{:.1}}}",
                    f.name, f.frames, f.p50, f.p99, f.p999, f.max, f.drops, f.busy_pct
                )
            })
            .collect::<Vec<_>>()
            .join(","),
    );
    json.push_str("]}");
    std::fs::write(out_path, json).expect("write out");
    eprintln!("wrote {out_path}");
}
