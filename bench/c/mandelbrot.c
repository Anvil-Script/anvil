#include <stdio.h>
#include <stdint.h>
int main(void) {
  const int64_t W = 600, H = 400, MAX_ITER = 200;
  int64_t total = 0;
  for (int64_t py = 0; py < H; py++)
    for (int64_t px = 0; px < W; px++) {
      double x0 = (double)px / W * 3.5 - 2.5, y0 = (double)py / H * 2.0 - 1.0, x = 0, y = 0;
      int64_t it = 0;
      while (x * x + y * y <= 4.0 && it < MAX_ITER) { double xt = x * x - y * y + x0; y = 2.0 * x * y + y0; x = xt; it++; }
      total += it;
    }
  printf("%lld\n", (long long)total);
  return 0;
}
