#[path = "../../src/progress.rs"]
mod progress;
#[path = "../../src/search.rs"]
mod search;
use progress::Progress;
use search::menu;
use std::collections::HashSet;

fn loss(x: &[u32], target: &[u32], plateau: bool) -> u32 {
    let d: u32 = x
        .iter()
        .zip(target)
        .map(|(a, b)| a.abs_diff(*b).pow(2))
        .sum();
    if plateau && d > 1600 { 1600 } else { d }
}

fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let policy: [u32; 5] = std::array::from_fn(|i| args[i].parse().unwrap());
    let offset: u64 = args[5].parse().unwrap();
    let mut sums = [0_u64; 2];
    for case in 1..=128 {
        let mut rng = offset + case * 7919;
        let target: Vec<_> = (0..4)
            .map(|_| {
                rng = rng
                    .wrapping_mul(2862933555777941757)
                    .wrapping_add(3037000493);
                ((rng >> 32) % 101) as u32
            })
            .collect();
        for (kind, total) in sums.iter_mut().enumerate() {
            let mut parent = vec![50; 4];
            let mut seen = HashSet::from([parent.clone()]);
            let mut progress = Progress::default();
            let score = |p: &Vec<u32>| loss(p, &target, kind == 1);
            for step in 1..=12 {
                let choices = menu(
                    &[100; 4],
                    &parent,
                    &seen,
                    progress.policy(policy),
                    offset + case * 827 + step,
                );
                assert_eq!(choices.len(), search::WIDTH);
                let chosen = choices.into_iter().min_by_key(score).unwrap();
                assert!(seen.insert(chosen.clone()));
                let gain = score(&chosen) < score(&parent);
                progress.observe(gain);
                if gain {
                    parent = chosen;
                }
            }
            *total += score(&parent) as u64;
        }
    }
    println!("{} {}", sums[0] as f64 / 128., sums[1] as f64 / 128.);
}
