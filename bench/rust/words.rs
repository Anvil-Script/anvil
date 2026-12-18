use std::collections::HashMap;
fn main() {
    let words = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"];
    let mut counts: HashMap<String, i64> = HashMap::new();
    let mut x: i64 = 12345;
    for _ in 0..2_000_000 {
        x = (x * 1103515245 + 12345) % 2147483648;
        let w = format!("{}{}", words[(x % 8) as usize], x % 100);
        *counts.entry(w).or_insert(0) += 1;
    }
    println!("{} {}", counts.len(), counts["alpha8"]);
}
