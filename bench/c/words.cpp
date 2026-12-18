#include <cstdio>
#include <cstdint>
#include <string>
#include <unordered_map>
int main() {
  const char *words[] = {"alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"};
  std::unordered_map<std::string, int64_t> counts;
  int64_t x = 12345;
  for (int i = 0; i < 2000000; i++) {
    x = (x * 1103515245 + 12345) % 2147483648LL;
    std::string w = std::string(words[x % 8]) + std::to_string(x % 100);
    counts[w] += 1;
  }
  printf("%zu %lld\n", counts.size(), (long long)counts["alpha8"]);
  return 0;
}
