static mut CALLS: i64 = 0;
fn fib(n: i64) -> i64 {
    unsafe { CALLS += 1; }
    if n < 2 { n } else { fib(n - 1) + fib(n - 2) }
}
fn main() { let r = fib(37); println!("{} {}", r, unsafe { CALLS }); }
