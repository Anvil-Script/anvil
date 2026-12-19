use std::collections::HashMap;
struct Order { customer: i64, product: i64, qty: i64, cents: i64 }
fn main() {
    let mut orders: Vec<Order> = Vec::new();
    let mut x: i64 = 7;
    for _ in 0..1_000_000 {
        x = (x * 1103515245 + 12345) % 2147483648;
        orders.push(Order { customer: x % 5000, product: (x / 5000) % 200, qty: 1 + x % 5, cents: 99 + (x / 13) % 9900 });
    }
    let mut by_customer: HashMap<i64, i64> = HashMap::new();
    let mut by_product: HashMap<i64, i64> = HashMap::new();
    let mut revenue = 0i64;
    for o in &orders {
        let total = o.qty * o.cents;
        *by_customer.entry(o.customer).or_insert(0) += total;
        *by_product.entry(o.product).or_insert(0) += total;
        revenue += total;
    }
    let mut ranked: Vec<i64> = by_customer.keys().copied().collect();
    ranked.sort_by_key(|c| -by_customer[c] * 5000 + c);
    let big = by_customer.values().filter(|&&v| v > 1_000_000).count();
    let mut products: Vec<i64> = by_product.keys().copied().collect();
    products.sort_by_key(|p| -by_product[p] * 200 + p);
    println!("{} {} {} {} {} {} {} {}", revenue, revenue / orders.len() as i64, ranked[0], by_customer[&ranked[0]], ranked[1], ranked[2], big, products[0]);
}
