/// The first menu explores. Strict improvements reset the stall counter.
/// After each full patience window, try one exploratory menu, then refine again.
#[derive(Default)]
pub struct Progress {
    pub attempts: usize,
    pub stalled: usize,
}

impl Progress {
    pub fn observe(&mut self, improved: bool) {
        self.attempts += 1;
        self.stalled = if improved { 0 } else { self.stalled + 1 };
    }

    pub fn policy(&self, [radius, global, wide, explore, patience]: [u32; 5]) -> [u32; 2] {
        if self.attempts == 0
            || (self.stalled > 0 && self.stalled.is_multiple_of(patience as usize))
        {
            [wide, explore]
        } else {
            [radius, global]
        }
    }
}

#[test]
fn improvement_resets_exploration() {
    let config = [25, 4, 44, 85, 2];
    let mut p = Progress::default();
    assert_eq!(p.policy(config), [44, 85]);
    for (gain, expected) in [
        (true, 4),
        (false, 4),
        (false, 85),
        (false, 4),
        (true, 4),
        (false, 4),
    ] {
        p.observe(gain);
        assert_eq!(p.policy(config)[1], expected);
    }
}
