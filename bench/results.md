# Anvil benchmarks

Best of 3 runs on this machine (Intel(R) Core(TM) i5-8265U CPU @ 1.60GHz). Every language printed the same answer.

| Program | Anvil | Anvil --release | C (gcc -O2) | Rust (-O) | Python 3 | Anvil vs Python |
|---|---:|---:|---:|---:|---:|---:|
| collatz | 74 ms | 54 ms | 44 ms | 36 ms | 5200 ms | 70× faster |
| fib | 10 ms | 4 ms | 5 ms | 8 ms | 309 ms | 31× faster |
| mandelbrot | 42 ms | 40 ms | 41 ms | 42 ms | 4626 ms | 110× faster |
| sieve | 17 ms | 13 ms | 12 ms | 13 ms | 1038 ms | 62× faster |
| words | 183 ms | 181 ms | 96 ms | 155 ms | 1231 ms | 7× faster |

`Anvil` keeps every safety check on (list bounds, whole-number overflow, division by zero). `Anvil --release` drops the overflow checks and tunes for this CPU; bounds checks stay.
