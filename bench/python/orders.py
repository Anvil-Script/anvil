class Order:
    __slots__ = ("customer", "product", "qty", "cents")
    def __init__(self, customer, product, qty, cents):
        self.customer, self.product, self.qty, self.cents = customer, product, qty, cents

orders = []
x = 7
for _ in range(1_000_000):
    x = (x * 1103515245 + 12345) % 2147483648
    orders.append(Order(x % 5000, (x // 5000) % 200, 1 + x % 5, 99 + (x // 13) % 9900))

by_customer, by_product = {}, {}
revenue = 0
for o in orders:
    total = o.qty * o.cents
    by_customer[o.customer] = by_customer.get(o.customer, 0) + total
    by_product[o.product] = by_product.get(o.product, 0) + total
    revenue += total

ranked = sorted(by_customer, key=lambda c: -by_customer[c] * 5000 + c)
big = sum(1 for v in by_customer.values() if v > 1_000_000)
top_product = sorted(by_product, key=lambda p: -by_product[p] * 200 + p)[0]
print(revenue, revenue // len(orders), ranked[0], by_customer[ranked[0]], ranked[1], ranked[2], big, top_product)
