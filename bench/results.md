# Anvil benchmarks

Best of 9 runs (sieve re-run alone after a run disturbed by other load) on this machine (Intel(R) Core(TM) i5-8265U CPU @ 1.60GHz). Every language printed the same answer.

| Program | Anvil | Anvil (checked) | C / C++ (-O2) | Rust (-O) | Python 3 | Anvil vs Python |
|---|---:|---:|---:|---:|---:|---:|
| collatz | 55 ms | 74 ms | 43 ms | 35 ms | 5346 ms | 98× faster |
| fib | 4 ms | 1 ms | 5 ms | 8 ms | 304 ms | 78× faster |
| logs | 188 ms | 206 ms | 225 ms | 271 ms | 1171 ms | 6× faster |
| mandelbrot | 40 ms | 41 ms | 41 ms | 42 ms | 4791 ms | 121× faster |
| nbody | 18 ms | 23 ms | 22 ms | 17 ms | 2153 ms | 117× faster |
| orders | 27 ms | 28 ms | 17 ms | 16 ms | 521 ms | 19× faster |
| sieve | 12 ms | 12 ms | 12 ms | 12 ms | 1079 ms | 87× faster |
| words | 181 ms | 184 ms | 96 ms | 155 ms | 1226 ms | 7× faster |

`Anvil` is built with `--unchecked`: no bounds, overflow, none or division checks, like the C and C++ programs (Rust keeps its bounds checks), and tuned for this CPU with -O3 -march=native. `Anvil (checked)` is the default build (-O3, portable), with every safety check on.
