# Anvil benchmarks

Whole-process wall time, including starting the program. Every version printed the same answer before timing. Rounds are taken in turn across the languages; 11 rounds for compiled programs, 5 for Python. The table shows the median.

Machine: Intel(R) Core(TM) i5-8265U CPU @ 1.60GHz, 8 threads, 3.7 GB, Linux 7.3.8-zen1-1-zen, 2026-12-19.

Tools: Anvil 0.1.0010; gcc (GCC) 16.2.1 20260810; rustc 1.100.1 (20ddd0171 2026-11-25) (Arch Linux rust 1:1.100.1-1); Python 3.14.10.

| Program | Anvil | Anvil, checked | C / C++ | Rust | Python |
|---|---:|---:|---:|---:|---:|
| collatz | 58.5 ms | 73.5 ms | 47.4 ms | 34 ms | 5802 ms |
| fib | 47.5 ms | 80.1 ms | 50.3 ms | 104.1 ms | 7635.8 ms |
| logs | 223.2 ms | 228 ms | 271.8 ms | 275.3 ms | 1193.5 ms |
| mandelbrot | 93.3 ms | 99 ms | 94.5 ms | 97.2 ms | 11495.7 ms |
| nbody | 63.2 ms | 75.1 ms | 53.5 ms | 57 ms | 7785.9 ms |
| orders | 107.9 ms | 107.7 ms | 52.2 ms | 41.7 ms | 1959.2 ms |
| sieve | 251.3 ms | 256.6 ms | 253.2 ms | 246.4 ms | 5161.1 ms |
| words | 202.8 ms | 213.5 ms | 104.7 ms | 177 ms | 1475.9 ms |

Builds:

- Anvil: `anvil build --unchecked (-O3 -march=native, no checks)`
- Anvil, checked: `anvil build (-O3, every check on, portable)`
- C / C++: `gcc -O3 -march=native`
- Rust: `rustc -C opt-level=3 -C target-cpu=native`
- Python: `python3`

Every time measured is in `results.json`. To measure again on your machine: `node bench/run.js`.
