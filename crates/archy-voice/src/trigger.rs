//! Smarter voice trigger: a speech recognizer (Parakeet) that only wakes up when you talk.
//!
//! The keyword spotter listens all the time for a fixed sound pattern. This one waits for an
//! utterance to finish (or runs on a long one every 0.7 s), turns the last few seconds into text
//! and checks the text against the user's phrases with a forgiving letter match, so "Archer clip
//! that", "archie clip that" and "clip that" all count. In silence it does no work at all.
//!
//! Measured on one 15-take recording: it caught 10 where the spotter's default caught 2, with no
//! false alarms in 78 s of normal talk, at about 5% of one core while speaking.

use std::collections::VecDeque;

use crate::SAMPLE_RATE;

/// Mic level (RMS over one chunk) that counts as sound.
const SPEECH_RMS: f32 = 0.006;
/// How long the sound must stay quiet before an utterance counts as finished.
const END_SILENCE_S: f32 = 0.2;
/// A long utterance is re-checked this often, so a phrase said mid-sentence is still caught.
const MID_DECODE_S: f32 = 0.7;
/// Audio kept from before the first loud chunk, so the start of the phrase is not cut off.
const LEAD_IN_S: f32 = 0.25;
/// The recognizer never looks further back than this (a phrase is a couple of seconds).
const WINDOW_S: f32 = 3.0;
/// The scheduler works on chunks of this length.
const CHUNK_S: f32 = 0.1;
/// Letter similarity (0..1) a phrase must reach to count as heard.
pub const MATCH_THRESHOLD: f32 = 0.75;
/// After a hit, ignore further hits for this long (one phrase is often decoded twice).
const REFRACTORY_S: f32 = 2.5;
/// Shortest phrase part that may trigger on its own (fewer letters match random words).
const MIN_PART_LETTERS: usize = 6;

/// Anything that turns 16 kHz mono audio into text.
pub trait Transcribe {
    fn transcribe(&self, samples: &[f32]) -> String;
}

impl Transcribe for crate::captions::Asr {
    fn transcribe(&self, samples: &[f32]) -> String {
        crate::captions::Asr::transcribe(self, samples)
    }
}

/// Lowercase letters only: what is compared, so punctuation and spacing never matter.
pub fn letters(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphabetic()).map(|c| c.to_ascii_lowercase()).collect()
}

/// How well `pat` appears anywhere inside `text` (best approximate substring), 0..1.
pub fn similarity(text: &str, pat: &str) -> f32 {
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

/// What counts as hearing one phrase: the whole phrase, or its last two words, or its first two
/// (a recognizer often garbles the name but gets "clip that" right, or the other way round).
struct PhraseMatcher {
    parts: Vec<String>,
}

impl PhraseMatcher {
    fn new(phrase: &str) -> Self {
        let words: Vec<String> = phrase.split_whitespace().map(letters).filter(|w| !w.is_empty()).collect();
        let mut parts = vec![words.concat()];
        if words.len() >= 3 {
            for part in [words[words.len() - 2..].concat(), words[..2].concat()] {
                if part.len() >= MIN_PART_LETTERS {
                    parts.push(part);
                }
            }
        }
        parts.retain(|p| !p.is_empty());
        Self { parts }
    }

    fn score(&self, text_letters: &str) -> f32 {
        self.parts.iter().map(|p| similarity(text_letters, p)).fold(0.0, f32::max)
    }
}

/// Decides when to run the recognizer: after an utterance ends, or every `MID_DECODE_S` while one
/// goes on. Silence never triggers anything.
#[derive(Default)]
struct Scheduler {
    pending: bool,
    start: f32,
    last_speech: f32,
    last_decode: f32,
}

impl Scheduler {
    /// `t` = seconds of audio seen so far (end of this chunk). Returns the start (seconds) of
    /// the audio to recognize, when it is time to.
    /// A phrase was just taken from this utterance: later checks only look at what comes after.
    fn consume(&mut self, t: f32) {
        self.start = self.start.max(t);
    }

    fn tick(&mut self, t: f32, chunk_rms: f32) -> Option<f32> {
        if chunk_rms >= SPEECH_RMS {
            if !self.pending {
                self.pending = true;
                self.start = (t - CHUNK_S - LEAD_IN_S).max(0.0);
                self.last_decode = t;
            }
            self.last_speech = t;
        }
        if !self.pending {
            return None;
        }
        let start = self.start.max(t - WINDOW_S);
        if t - self.last_speech >= END_SILENCE_S {
            self.pending = false;
            return Some(start);
        }
        if t - self.last_decode >= MID_DECODE_S {
            self.last_decode = t;
            return Some(start);
        }
        None
    }
}

/// Feed it mic audio; it says when one of the phrases was spoken.
pub struct Recognizer<T: Transcribe> {
    model: T,
    matchers: Vec<PhraseMatcher>,
    scheduler: Scheduler,
    /// The last `WINDOW_S` + lead-in of audio.
    recent: VecDeque<f32>,
    /// Samples ever received (the clock).
    total: u64,
    /// Samples of the chunk being filled.
    chunk: Vec<f32>,
    /// Clock time before which hits are ignored.
    quiet_until: f32,
}

impl<T: Transcribe> Recognizer<T> {
    pub fn new(model: T, phrases: &[String]) -> Self {
        Self {
            model,
            matchers: phrases.iter().map(|p| PhraseMatcher::new(p)).collect(),
            scheduler: Scheduler::default(),
            recent: VecDeque::new(),
            total: 0,
            chunk: Vec::new(),
            quiet_until: 0.0,
        }
    }

    /// Index of the phrase heard in this audio, if any. Mic audio at 16 kHz, any block size.
    pub fn accept(&mut self, samples: &[f32]) -> Option<usize> {
        let chunk_len = (CHUNK_S * SAMPLE_RATE as f32) as usize;
        let keep = ((WINDOW_S + LEAD_IN_S + CHUNK_S) * SAMPLE_RATE as f32) as usize;
        let mut heard = None;
        for &s in samples {
            self.chunk.push(s);
            self.recent.push_back(s);
            self.total += 1;
            if self.recent.len() > keep {
                self.recent.pop_front();
            }
            if self.chunk.len() < chunk_len {
                continue;
            }
            let rms = (self.chunk.iter().map(|v| v * v).sum::<f32>() / self.chunk.len() as f32).sqrt();
            self.chunk.clear();
            let now = self.total as f32 / SAMPLE_RATE as f32;
            if let Some(start) = self.scheduler.tick(now, rms) {
                if let Some(i) = self.check(start, now) {
                    heard = Some(i);
                }
            }
        }
        heard
    }

    /// Recognizes the audio from `start` to `now` (seconds on the clock) and matches it.
    fn check(&mut self, start: f32, now: f32) -> Option<usize> {
        if now < self.quiet_until {
            return None;
        }
        let have = self.recent.len() as f32 / SAMPLE_RATE as f32;
        let from = (now - start).min(have);
        let skip = self.recent.len() - (from * SAMPLE_RATE as f32) as usize;
        let audio: Vec<f32> = self.recent.iter().skip(skip).copied().collect();
        let text = letters(&self.model.transcribe(&audio));
        let (best, score) = self
            .matchers
            .iter()
            .enumerate()
            .map(|(i, m)| (i, m.score(&text)))
            .max_by(|a, b| a.1.total_cmp(&b.1))?;
        (score >= MATCH_THRESHOLD).then(|| {
            self.quiet_until = now + REFRACTORY_S;
            self.scheduler.consume(now);
            best
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Says the scripted texts in order (the last one forever), and counts how often it was asked.
    struct Fake {
        texts: RefCell<VecDeque<String>>,
        calls: RefCell<u32>,
    }

    impl Transcribe for Fake {
        fn transcribe(&self, _: &[f32]) -> String {
            *self.calls.borrow_mut() += 1;
            let mut t = self.texts.borrow_mut();
            if t.len() > 1 { t.pop_front().unwrap_or_default() } else { t.front().cloned().unwrap_or_default() }
        }
    }

    fn fake(text: &str) -> Fake {
        scripted(&[text])
    }

    fn scripted(texts: &[&str]) -> Fake {
        Fake { texts: RefCell::new(texts.iter().map(|t| t.to_string()).collect()), calls: RefCell::new(0) }
    }

    fn phrases() -> Vec<String> {
        vec!["Archer clip that".into(), "Save that".into()]
    }

    /// `secs` of loud sound, then `silence` seconds of quiet, in 10 ms blocks.
    fn speak(r: &mut Recognizer<Fake>, secs: f32, silence: f32) -> Vec<usize> {
        let mut hits = Vec::new();
        let block = |level: f32| vec![level; 160];
        for _ in 0..(secs * 100.0) as usize {
            hits.extend(r.accept(&block(0.1)));
        }
        for _ in 0..(silence * 100.0) as usize {
            hits.extend(r.accept(&block(0.0)));
        }
        hits
    }

    #[test]
    fn similarity_forgives_a_misheard_word() {
        assert!(similarity("archerclipthat", "archerclipthat") > 0.99);
        assert!(similarity("arcaclipthat", "archerclipthat") >= MATCH_THRESHOLD);
        assert!(similarity("whatsforlunchtoday", "archerclipthat") < MATCH_THRESHOLD);
        assert_eq!(similarity("anything", ""), 0.0);
    }

    #[test]
    fn letters_ignores_case_spacing_and_punctuation() {
        assert_eq!(letters("Archer, clip THAT!"), "archerclipthat");
    }

    #[test]
    fn hears_the_phrase_after_the_utterance_ends() {
        let mut r = Recognizer::new(fake("Archer clip that."), &phrases());
        assert_eq!(speak(&mut r, 1.5, 1.0), vec![0]);
    }

    #[test]
    fn the_tail_alone_is_enough_when_the_name_is_garbled() {
        let mut r = Recognizer::new(fake("harcher clip that"), &phrases());
        assert_eq!(speak(&mut r, 1.0, 1.0), vec![0]);
        let mut r = Recognizer::new(fake("hey there clip that"), &phrases());
        assert_eq!(speak(&mut r, 1.0, 1.0), vec![0]);
    }

    #[test]
    fn picks_the_phrase_that_matches() {
        let mut r = Recognizer::new(fake("save that"), &phrases());
        assert_eq!(speak(&mut r, 1.0, 1.0), vec![1]);
    }

    #[test]
    fn ordinary_talk_does_not_trigger() {
        let mut r = Recognizer::new(fake("so then i went to the shop and bought bread"), &phrases());
        assert!(speak(&mut r, 3.0, 1.0).is_empty());
    }

    #[test]
    fn silence_never_runs_the_recognizer() {
        let mut r = Recognizer::new(fake("clip that"), &phrases());
        assert!(speak(&mut r, 0.0, 30.0).is_empty());
        assert_eq!(*r.model.calls.borrow(), 0);
    }

    #[test]
    fn one_phrase_is_one_hit() {
        // A long utterance is checked every 0.7 s and again when it ends; once the phrase has
        // been taken, the same words must not fire again.
        let mut r = Recognizer::new(scripted(&["archer clip that", "so then", "so then"]), &phrases());
        assert_eq!(speak(&mut r, 4.0, 1.0), vec![0]);
    }

    #[test]
    fn a_second_phrase_after_the_pause_counts_again() {
        let mut r = Recognizer::new(fake("archer clip that"), &phrases());
        assert_eq!(speak(&mut r, 1.0, 3.0).len(), 1);
        assert_eq!(speak(&mut r, 1.0, 1.0).len(), 1);
    }

    #[test]
    fn a_long_utterance_is_checked_before_it_ends() {
        let mut r = Recognizer::new(fake("archer clip that"), &phrases());
        // Still talking after 2 s: the 0.7 s check has already fired.
        assert_eq!(speak(&mut r, 2.0, 0.0), vec![0]);
    }

    #[test]
    fn a_phrase_inside_a_running_sentence_is_caught_within_a_second() {
        let mut r = Recognizer::new(fake("so then archer clip that"), &phrases());
        assert_eq!(speak(&mut r, 0.9, 0.0), vec![0]);
    }

    #[test]
    fn a_short_pause_ends_the_utterance_quickly() {
        let mut r = Recognizer::new(fake("archer clip that"), &phrases());
        assert_eq!(speak(&mut r, 0.5, 0.3), vec![0]);
    }

    #[test]
    fn short_phrases_only_match_whole() {
        let m = PhraseMatcher::new("Save that");
        assert_eq!(m.parts, vec!["savethat".to_string()]);
        let m = PhraseMatcher::new("Archer clip that");
        assert_eq!(m.parts.len(), 3);
    }
}
