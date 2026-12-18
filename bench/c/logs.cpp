#include <cstdio>
#include <cstdint>
#include <string>
#include <vector>
#include <unordered_map>
static std::vector<std::string> split(const std::string &s, char sep) {
  std::vector<std::string> out;
  size_t start = 0, at;
  while ((at = s.find(sep, start)) != std::string::npos) { out.push_back(s.substr(start, at - start)); start = at + 1; }
  out.push_back(s.substr(start));
  return out;
}
int main() {
  const char *methods[] = {"GET", "GET", "GET", "POST", "PUT", "DELETE"};
  const char *paths[] = {"/api/users", "/api/orders", "/api/products", "/login", "/static/app.js", "/static/style.css", "/health", "/search"};
  const int codes[] = {200, 200, 200, 200, 201, 304, 404, 500};
  std::unordered_map<std::string, int64_t> hits, bytes;
  std::unordered_map<int, int64_t> status;
  int64_t x = 42;
  for (int i = 0; i < 400000; i++) {
    x = (x * 1103515245 + 12345) % 2147483648LL;
    std::string line = "10.0." + std::to_string(x % 256) + "." + std::to_string((x / 256) % 256) + " " + methods[x % 6] + " " +
                       paths[(x / 7) % 8] + "/" + std::to_string(x % 1000) + " " + std::to_string(codes[(x / 11) % 8]) + " " + std::to_string(x % 50000);
    std::vector<std::string> parts = split(line, ' ');
    std::vector<std::string> segments = split(parts[2], '/');
    std::string endpoint;
    for (size_t k = 1; k + 1 < segments.size(); k++) { if (k > 1) endpoint += "/"; endpoint += segments[k]; }
    int code = std::stoi(parts[3]);
    hits[endpoint] += 1;
    bytes[endpoint] += std::stoll(parts[4]);
    status[code] += 1;
  }
  std::string best;
  int64_t most = -1;
  for (auto &[name, b] : bytes)
    if (b > most || (b == most && name < best)) { best = name; most = b; }
  printf("%zu %lld %lld %s %lld %lld\n", hits.size(), (long long)status[404], (long long)status[500], best.c_str(), (long long)most, (long long)hits[best]);
}
