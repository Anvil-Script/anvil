#include <cstdio>
#include <cstdint>
#include <vector>
#include <algorithm>
#include <unordered_map>
struct Order { int64_t customer, product, qty, cents; };
int main() {
  std::vector<Order> orders;
  int64_t x = 7;
  for (int i = 0; i < 1000000; i++) {
    x = (x * 1103515245 + 12345) % 2147483648LL;
    orders.push_back({x % 5000, (x / 5000) % 200, 1 + x % 5, 99 + (x / 13) % 9900});
  }
  std::unordered_map<int64_t, int64_t> by_customer, by_product;
  int64_t revenue = 0;
  for (const Order &o : orders) {
    int64_t total = o.qty * o.cents;
    by_customer[o.customer] += total;
    by_product[o.product] += total;
    revenue += total;
  }
  std::vector<int64_t> ranked;
  int64_t big = 0;
  for (auto &[c, v] : by_customer) { ranked.push_back(c); if (v > 1000000) big++; }
  std::sort(ranked.begin(), ranked.end(), [&](int64_t a, int64_t b) { return -by_customer[a] * 5000 + a < -by_customer[b] * 5000 + b; });
  std::vector<int64_t> products;
  for (auto &[p, v] : by_product) products.push_back(p);
  std::sort(products.begin(), products.end(), [&](int64_t a, int64_t b) { return -by_product[a] * 200 + a < -by_product[b] * 200 + b; });
  printf("%lld %lld %lld %lld %lld %lld %lld %lld\n", (long long)revenue, (long long)(revenue / (int64_t)orders.size()), (long long)ranked[0],
         (long long)by_customer[ranked[0]], (long long)ranked[1], (long long)ranked[2], (long long)big, (long long)products[0]);
}
