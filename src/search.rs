// Shared by the runner and its standalone benchmarks. Points are grid indices.
use std::collections::HashSet;
pub type Point = Vec<u32>;
pub const WIDTH: usize = 6;

pub fn menu(
    maxima: &[u32],
    parent: &[u32],
    seen: &HashSet<Point>,
    policy: [u32; 2],
    seed: u64,
) -> Vec<Point> {
    let mut state = seed;
    let mut draw = |n: u32| {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((state >> 32) as u32) % n
    };
    let mut choices = Vec::new();
    for trial in 0..128 {
        let global = trial >= 48 || draw(100) < policy[1];
        let axis = draw(maxima.len() as u32) as usize;
        let mut point = parent.to_vec();
        for (i, &hi) in maxima.iter().enumerate() {
            if global {
                point[i] = draw(hi + 1);
            } else if i == axis || draw(100) < 20 {
                let width = ((hi as u64 * policy[0] as u64 / 100) as u32).max(1);
                let delta = draw(2 * width + 1) as i64 - width as i64;
                point[i] = (parent[i] as i64 + delta).clamp(0, hi as i64) as u32;
            }
        }
        if !seen.contains(&point) && !choices.contains(&point) {
            choices.push(point);
        }
        if choices.len() == WIDTH {
            break;
        }
    }
    // Enumerating at most seen.len()+WIDTH distinct points also handles tiny, nearly full grids.
    for mut index in 0..seen.len() + WIDTH {
        if choices.len() == WIDTH {
            break;
        }
        let point: Point = maxima
            .iter()
            .map(|&hi| {
                let radix = hi as usize + 1;
                let x = index % radix;
                index /= radix;
                x as u32
            })
            .collect();
        if index > 0 {
            break;
        }
        if !seen.contains(&point) && !choices.contains(&point) {
            choices.push(point);
        }
    }
    choices
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exhaustion_and_unique_replay() {
        let mut seen = HashSet::from([vec![0, 0]]);
        let options = menu(&[1, 1], &[0, 0], &seen, [1, 0], 11);
        assert_eq!(options.len(), 3);
        assert_eq!(options, menu(&[1, 1], &[0, 0], &seen, [1, 0], 11));
        seen.extend(options);
        assert_eq!(seen.len(), 4);
        assert!(menu(&[1, 1], &[0, 0], &seen, [20, 40], 12).is_empty());
    }
}
