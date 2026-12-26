#[path = "../src/search.rs"]
mod search;
use search::{Point, menu};
use std::collections::HashSet;

fn distance(a: &[u32], b: &[u32]) -> u32 {
    a.iter().zip(b).map(|(&x, &y)| x.abs_diff(y).pow(2)).sum()
}
fn main() {
    let args: Vec<_> = std::env::args().collect();
    let coverage = match args[1].as_str() {
        "coverage" => true,
        "refinement" => false,
        _ => panic!(),
    };
    let policy: [u32; 2] = [args[2].parse().unwrap(), args[3].parse().unwrap()];
    assert!((1..=100).contains(&policy[0]) && policy[1] <= 100);
    let split = if args[4] == "confirm" { 1_000_000 } else { 0 };
    let mut total = 0_u64;
    for case in 1..=64 {
        let mut seed = case * 7919_u64 + split;
        let mut draw = || {
            seed = seed
                .wrapping_mul(2862933555777941757)
                .wrapping_add(3037000493);
            ((seed >> 32) % 101) as u32
        };
        let start = vec![50; 4];
        let queries: Vec<Point> = (0..16).map(|_| (0..4).map(|_| draw()).collect()).collect();
        let mut parent = start.clone();
        let mut seen = HashSet::from([start]);
        for step in 1..=8 {
            let choices = menu(&[100; 4], &parent, &seen, policy, split + case * 827 + step);
            assert_eq!(choices.len(), search::WIDTH);
            if coverage {
                for q in &queries {
                    total += choices.iter().map(|x| distance(x, q)).min().unwrap() as u64;
                }
            }
            let next = choices
                .into_iter()
                .min_by_key(|x| distance(x, &queries[0]))
                .unwrap();
            assert!(seen.insert(next.clone()));
            if distance(&next, &queries[0]) < distance(&parent, &queries[0]) {
                parent = next;
            }
        }
        if !coverage {
            total += distance(&parent, &queries[0]) as u64;
        }
    }
    println!("{}", total as f64 / if coverage { 8192.0 } else { 64.0 });
}
