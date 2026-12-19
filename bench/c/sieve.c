#include <stdio.h>
#include <stdlib.h>
#include <stdbool.h>
#include <stdint.h>
int main(void) {
  const int64_t N = 20000000;
  bool *is_prime = malloc(N + 1);
  for (int64_t i = 0; i <= N; i++) is_prime[i] = true;
  is_prime[0] = is_prime[1] = false;
  for (int64_t i = 2; i * i <= N; i++)
    if (is_prime[i])
      for (int64_t j = i * i; j <= N; j += i) is_prime[j] = false;
  int64_t count = 0;
  for (int64_t i = 0; i <= N; i++) count += is_prime[i];
  printf("%lld\n", (long long)count);
  return 0;
}
