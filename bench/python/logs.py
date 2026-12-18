methods = ["GET", "GET", "GET", "POST", "PUT", "DELETE"]
paths = ["/api/users", "/api/orders", "/api/products", "/login", "/static/app.js", "/static/style.css", "/health", "/search"]
codes = [200, 200, 200, 200, 201, 304, 404, 500]
hits, nbytes, status = {}, {}, {}
x = 42
for _ in range(400_000):
    x = (x * 1103515245 + 12345) % 2147483648
    line = f"10.0.{x % 256}.{(x // 256) % 256} {methods[x % 6]} {paths[(x // 7) % 8]}/{x % 1000} {codes[(x // 11) % 8]} {x % 50000}"
    parts = line.split(" ")
    segments = parts[2].split("/")
    endpoint = "/".join(segments[1:-1])
    code = int(parts[3])
    hits[endpoint] = hits.get(endpoint, 0) + 1
    nbytes[endpoint] = nbytes.get(endpoint, 0) + int(parts[4])
    status[code] = status.get(code, 0) + 1
best = min(nbytes, key=lambda n: (-nbytes[n], n))
print(len(hits), status[404], status[500], best, nbytes[best], hits[best])
