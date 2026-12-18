words = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"]
counts = {}
x = 12345
for _ in range(2_000_000):
    x = (x * 1103515245 + 12345) % 2147483648
    w = words[x % 8] + str(x % 100)
    counts[w] = counts.get(w, 0) + 1
print(len(counts), counts["alpha8"])
