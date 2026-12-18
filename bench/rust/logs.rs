use std::collections::HashMap;
fn main() {
    let methods = ["GET", "GET", "GET", "POST", "PUT", "DELETE"];
    let paths = ["/api/users", "/api/orders", "/api/products", "/login", "/static/app.js", "/static/style.css", "/health", "/search"];
    let codes = [200, 200, 200, 200, 201, 304, 404, 500];
    let mut hits: HashMap<String, i64> = HashMap::new();
    let mut bytes: HashMap<String, i64> = HashMap::new();
    let mut status: HashMap<i64, i64> = HashMap::new();
    let mut x: i64 = 42;
    for _ in 0..400_000 {
        x = (x * 1103515245 + 12345) % 2147483648;
        let line = format!("10.0.{}.{} {} {}/{} {} {}", x % 256, (x / 256) % 256, methods[(x % 6) as usize], paths[((x / 7) % 8) as usize], x % 1000, codes[((x / 11) % 8) as usize], x % 50000);
        let parts: Vec<&str> = line.split(' ').collect();
        let segments: Vec<&str> = parts[2].split('/').collect();
        let endpoint = segments[1..segments.len() - 1].join("/");
        let code: i64 = parts[3].parse().unwrap();
        *bytes.entry(endpoint.clone()).or_insert(0) += parts[4].parse::<i64>().unwrap();
        *hits.entry(endpoint).or_insert(0) += 1;
        *status.entry(code).or_insert(0) += 1;
    }
    let (mut best, mut most) = (String::new(), -1i64);
    for (name, &b) in &bytes {
        if b > most || (b == most && *name < best) { best = name.clone(); most = b; }
    }
    println!("{} {} {} {} {} {}", hits.len(), status[&404], status[&500], best, most, hits[&best]);
}
