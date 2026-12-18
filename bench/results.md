# Anvil benchmarks

Best of 3 runs on this machine (Intel(R) Core(TM) i5-8265U CPU @ 1.60GHz). Every language printed the same answer.

| Program | Anvil | Anvil (checked) | C / C++ (-O2) | Rust (-O) | Python 3 | Anvil vs Python |
|---|---:|---:|---:|---:|---:|---:|
| collatz | 55 ms | 76 ms | 45 ms | 37 ms | 6035 ms | 109× faster |
| fib | 4 ms | 16 ms | 6 ms | 8 ms | 341 ms | 86× faster |
| logs | 205 ms | 202 ms | 241 ms | 263 ms | 1181 ms | 6× faster |
| mandelbrot | 40 ms | 45 ms | 41 ms | 42 ms | 5157 ms | 130× faster |
| nbody | 18 ms | 39 ms | 21 ms | 17 ms | 2408 ms | 131× faster |
| orders | 27 ms | 29 ms | 17 ms | 16 ms | 599 ms | 22× faster |
| sieve | 13 ms | 35 ms | 12 ms | 12 ms | 1280 ms | 96× faster |
| words | 226 ms | 216 ms | 107 ms | 177 ms | 1451 ms | 6× faster |

`Anvil` is built with `--unchecked`: no bounds, overflow, none or division checks, like the C and C++ programs (Rust keeps its bounds checks), and tuned for this CPU with -O3 -march=native. `Anvil (checked)` is the default build, with every safety check on.
