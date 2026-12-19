#include <stdio.h>
static long long calls = 0;
static long long fib(long long n) {
  calls++;
  return n < 2 ? n : fib(n - 1) + fib(n - 2);
}
int main(void) { long long r = fib(37); printf("%lld %lld\n", r, calls); return 0; }
