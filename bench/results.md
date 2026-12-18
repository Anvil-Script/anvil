# Anvil benchmarks

Best of 3 runs on this machine (Intel(R) Core(TM) i5-8265U CPU @ 1.60GHz). Every language printed the same answer.

| Program | Anvil | Anvil --release | C / C++ (-O2) | Rust (-O) | Python 3 | Anvil vs Python |
|---|---:|---:|---:|---:|---:|---:|
| collatz | 87 ms | 60 ms | 48 ms | 39 ms | 6481 ms | 75× faster |
| fib | 11 ms | 4 ms | 5 ms | 11 ms | 348 ms | 32× faster |
| logs | 187 ms | 188 ms | 287 ms | 298 ms | 1535 ms | 8× faster |
| mandelbrot | 45 ms | 43 ms | 46 ms | 49 ms | 5750 ms | 126× faster |
| nbody | 48 ms | 26 ms | 23 ms | 19 ms | 2028 ms | 42× faster |
| orders | 28 ms | 28 ms | 18 ms | 15 ms | 479 ms | 17× faster |
| sieve | 17 ms | 12 ms | 12 ms | 12 ms | 1070 ms | 62× faster |
| words | 185 ms | 182 ms | 109 ms | 174 ms | 1615 ms | 9× faster |

`Anvil` keeps every safety check on (list bounds, whole-number overflow, division by zero). `Anvil --release` drops the overflow checks and tunes for this CPU; bounds checks stay.
