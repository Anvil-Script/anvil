N = 20_000_000
is_prime = [True] * (N + 1)
is_prime[0] = False
is_prime[1] = False
i = 2
while i * i <= N:
    if is_prime[i]:
        for j in range(i * i, N + 1, i):
            is_prime[j] = False
    i += 1
count = 0
for p in is_prime:
    if p:
        count += 1
print(count)
