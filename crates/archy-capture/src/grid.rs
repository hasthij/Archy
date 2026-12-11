//! The slot grid that decides which captured frames are worth copying.
//!
//! One slot per clip frame interval, anchored on the first frame. It must be the same
//! grid the recorder's pacer uses: two grids that differ by even a few milliseconds
//! make a 144 Hz game, thinned to a 60 fps clip, hand the pacer two frames for one
//! slot and none for the next, and every such pair is a repeated frame in the clip.

/// Frame times and intervals are in 100 ns units.
pub struct SlotGrid {
    interval: i64,
    /// Time of slot 0; `None` until the first frame (or `align`) sets it.
    origin: Option<i64>,
    next_slot: i64,
    /// Time of the last frame taken.
    last: Option<i64>,
}

impl SlotGrid {
    pub fn new(interval: i64) -> Self {
        Self { interval: interval.max(1), origin: None, next_slot: 0, last: None }
    }

    fn slot(&self, t: i64, origin: i64) -> i64 {
        (t - origin + self.interval / 2).div_euclid(self.interval)
    }

    /// Whether a frame shown at `t` still has an empty slot to take.
    pub fn wants(&self, t: i64) -> bool {
        self.origin.is_none_or(|o| self.slot(t, o) >= self.next_slot)
    }

    /// Takes the slot of a frame shown at `t` (the first one anchors the grid).
    pub fn take(&mut self, t: i64) {
        let origin = *self.origin.get_or_insert(t);
        self.next_slot = self.slot(t, origin) + 1;
        self.last = Some(t);
    }

    /// Joins the grid the recorder's pacer settled on, keeping the slots already taken.
    pub fn align(&mut self, origin: i64, interval: i64) {
        self.interval = interval.max(1);
        self.origin = Some(origin);
        self.next_slot = self.last.map_or(0, |t| self.slot(t, origin) + 1);
    }
}

#[cfg(test)]
mod tests {
    use super::SlotGrid;

    const FPS60: i64 = 166_666;

    /// Source frames at `hz`, starting at `t0`, for `secs` seconds.
    fn source(hz: i64, t0: i64, secs: i64) -> Vec<i64> {
        let step = 10_000_000 / hz;
        (0..hz * secs).map(|n| t0 + n * step).collect()
    }

    fn kept(grid: &mut SlotGrid, frames: &[i64]) -> Vec<i64> {
        frames.iter().copied().filter(|&t| grid.wants(t) && { grid.take(t); true }).collect()
    }

    #[test]
    fn a_144_hz_game_thins_to_one_frame_per_slot() {
        let out = kept(&mut SlotGrid::new(FPS60), &source(144, 1_000, 10));
        assert!((599..=601).contains(&out.len()), "{}", out.len());
    }

    #[test]
    fn a_game_at_the_clip_rate_loses_nothing() {
        let out = kept(&mut SlotGrid::new(FPS60), &source(60, 5_000, 10));
        assert_eq!(out.len(), 600);
    }

    #[test]
    fn a_slower_game_passes_every_frame() {
        let out = kept(&mut SlotGrid::new(FPS60), &source(30, 5_000, 10));
        assert_eq!(out.len(), 300);
    }

    #[test]
    fn aligning_keeps_taken_slots_and_moves_the_grid() {
        let mut g = SlotGrid::new(FPS60);
        g.take(1_000_000);
        g.align(1_020_000, FPS60);
        // The frame already taken owns its slot: one a hair later is refused.
        assert!(!g.wants(1_000_100));
        assert!(g.wants(1_000_000 + FPS60));
    }

    #[test]
    fn aligning_before_any_frame_starts_on_the_given_origin() {
        let mut g = SlotGrid::new(FPS60);
        g.align(2_000_000, FPS60);
        assert!(g.wants(2_000_000));
        g.take(2_000_000);
        assert!(!g.wants(2_000_100));
    }
}
