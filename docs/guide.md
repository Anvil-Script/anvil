# The Anvil language

Anvil reads like Python and runs like C. Programs are checked before they
run: types are inferred, mistakes are reported with the line and a
suggested fix, and the program compiles to native code through C.

```anvil
-- hello.anvil
let name = prompt("What's your name? ").trim()
print("Hello, {name}!")
```

```sh
anvil run hello.anvil       # compile and run
anvil build hello.anvil     # make a standalone program
anvil check hello.anvil     # report mistakes only
```

## Basics

- Blocks are made by indentation: 4 spaces, no colons, no tabs.
- Comments start with `--`.
- A statement ends at the end of the line. A line that starts with `|>`
  or `.name` continues the line above.

## Values and variables

```anvil
let width = 80            -- let: can't be reassigned
var count = 0             -- var: can change
count += 1
var total: float = 0      -- an annotation; 0 is widened to 0.0
var names: [str] = []     -- an empty list needs its element type
```

Types: `int` (64-bit, checked for overflow), `float`, `bool` (`true`,
`false`), `str`, lists `[T]`, maps `{K: V}`, sets `{T}`, tuples `(A, B)`,
optionals `T?`, functions `(A, B) -> R`, and your own `type` and `enum`
declarations.

A `var` declared with a type but no value starts empty: `0`, `""`, `[]`,
`{}` or `none`. A `type` or `enum` has no empty value, so such a variable
must be assigned before it is read.

## Numbers

```anvil
print(7 / 2, 7 // 2, 7 % 3, 2 ** 10)    -- 3.5 3 1 1024
print(-7 // 2, -7 % 3)                  -- -4 2 (floor division, like Python)
print(3 as float, 3.9 as int, round(2.5), "42" as int)
```

`/` always gives a `float`. `//` and `%` round toward negative infinity.
Whole-number division by zero is an error. Floats follow IEEE 754, as in C,
Rust and Java: `1.0 / 0.0` is `inf`, and `0.0 / 0.0` and `sqrt(-1.0)` are `nan`.
An `int` that overflows is a runtime error. `anvil build --release`
removes the overflow checks for speed. `--unchecked` also removes the bounds,
`none` and division checks; use it only for code you have tested.

## Strings

```anvil
let s = "Hello, Anvil"
print(s.len, s.upper(), s[0], s[-1], s[7..], s.split(", "))
print("{s} has {s.len} characters, pi is {3.14159:.2}")
let block = """
Several lines,
kept as written.
"""
```

`{expression}` inside a string is replaced by its value. A format after
`:` shapes numbers:

- `{x:.2}`: two decimals
- `{x:8}`: at least 8 wide
- `{x:<8}`: aligned left
- `{x:05}`: padded with zeros
- `{x:,}`: thousands separators

Write `{{` and `}}` for literal braces.

| String method | Does |
|---|---|
| `.len`, `.is_empty` | length in characters, whether it is empty (properties, no parentheses) |
| `.upper()` `.lower()` `.trim()` `.reversed()` | changed copies |
| `.split(sep)`, `.split()`, `.lines()`, `.chars()` | lists of strings |
| `.contains(t)` `.starts_with(t)` `.ends_with(t)` | `bool` |
| `.find(t)`, `.count(t)` | first position (or -1), number of occurrences |
| `.replace(old, new)`, `.repeat(n)` | new strings |
| `.parse_int()`, `.parse_float()` | the number, or `none` (an optional) |
| `.is_number()` | whether it reads as a number |

## Lists, maps, sets, tuples

```anvil
var xs = [3, 1, 2]
xs.push(9)
xs.sort()
print(xs, xs.len, xs[0], xs[-1], xs[1..3], 9 in xs)

var ages = {"ada": 36}
ages["alan"] = 41
print(ages["ada"], ages.get("bob", 0), ages.get("bob"))   -- 36 0 none
for name, age in ages
    print(name, age)

var seen: {int} = {}
seen.add(3)
print(3 in seen, {1, 2}.union({2, 3}))

let point = (3, 4)
let (x, y) = point
print(point[0], x + y)
```

| List method | Does |
|---|---|
| `.len`, `.is_empty`, `.first`, `.last` | properties |
| `.push(x)` `.insert(i, x)` `.extend(list)` | add |
| `.pop()` `.remove_at(i)` `.remove(x)` `.clear()` | remove |
| `.sort()` `.reverse()` `.shuffle()` | in place |
| `.contains(x)` `.index_of(x)` `.copy()` `.pick()` | queries; `.pick()` is a random element |

Maps have `.get(key)` (an optional), `.get(key, default)`, `.has`,
`.remove`, `.keys()`, `.values()`, `.copy()` and `.clear()`. Sets have
`.add`, `.remove`, `.has`, `.union`, `.intersect`, `.minus` and
`.to_list()`.

Slices use ranges: `xs[1..3]`, `xs[..2]`, `xs[2..]`, `s[0..10 by 2]`.

## Control flow

```anvil
if score >= 90
    print("A")
else if score >= 80
    print("B")
else
    print("C")

for i in 0..3          -- 0 1 2
    print(i)
for i in 1..=3         -- 1 2 3
    print(i)
for i in 10..0 by -3   -- 10 7 4 1
    print(i)
for i, item in items   -- position and element
    print(i, item)
for (key, value) in pairs
    print(key, value)

while n > 1
    n //= 2
loop
    if done()
        break
```

`if` can also be used as a value: `let label = if n > 0 then "positive" else "other"`.

### match

```anvil
match command
    "quit" | "exit" => return
    n if n.len > 20 => print("too long")
    _ => print("unknown")

let grade = match score
    90..=100 => "A"
    80..90 => "B"
    _ => "C"

match (n % 3, n % 5)
    (0, 0) => print("FizzBuzz")
    (0, _) => print("Fizz")
    (_, 0) => print("Buzz")
    _ => print(n)
```

Patterns are matched in order:

- literals and ranges
- `_` (anything)
- names, which bind the value
- enum variants with their fields
- tuples
- `none`
- alternatives with `|`
- guards with `if`

A `match` on an enum must cover every variant.

## Functions

```anvil
fn area(w: float, h: float) -> float
    return w * h

fn square(x) = x * x                       -- one line; generic: works on int and float

fn greet(name: str, greeting = "Hello") -> str
    "{greeting}, {name}!"                  -- the last expression is the result

print(greet("Ada"), greet(greeting: "Hi", name: "Alan"))
```

Parameter types are optional. A function without them is compiled
separately for each combination of argument types it is called with.
Return types are inferred unless written. Arguments can be named.

## Lambdas and pipelines

```anvil
let prices = [4.0, 12.5, 3.25]
let total = prices |> filter(p => p > 3.5) |> sum
let names = items |> sort_by(.price) |> map(.name)   -- .field is a lambda: x => x.field
let double: (int) -> int = x => x * 2
fn apply_twice(f: (int) -> int, x: int) -> int = f(f(x))
print(apply_twice(double, 5))
```

`x |> f(a)` means `f(x, a)`.

Lambdas passed to `map`, `filter` and the other collection functions are
compiled into plain loops.

A lambda used as a value can only use variables that never change: `let`,
parameters and loop variables. It keeps a copy of them.

Collection functions:

- `map`, `filter`, `fold(items, start, (acc, x) => ...)`, `each`
- `any`, `all`, `count`, `find` (an optional), `find_index`
- `sort`, `sort_by`, `min_by`, `max_by`
- `sum`, `min`, `max`, `first`, `last`
- `take`, `skip`, `reverse`, `join(strings, sep)`, `zip`, `unique`
- `collect` (a range to a list)

## Types and methods

```anvil
type Item
    name: str
    price: float
    qty: int = 1                                   -- a default

    fn total(self) -> float = self.price * self.qty
    fn restock(self, n: int)
        self.qty += n                              -- methods can change fields
    fn free(name: str) -> Item = Item(name, 0.0)   -- no self: called as Item.free("pen")

var pen = Item("pen", 1.5, qty: 3)
pen.restock(2)
print(pen.total(), pen)
```

Values of a `type` are passed by reference. `==` compares their fields.

## Enums

```anvil
enum Shape
    Circle(r: float)
    Rect(w: float, h: float)
    Dot

    fn area(self) -> float
        match self
            Circle(r) => PI * r * r
            Rect(w, h) => w * h
            Dot => 0.0

if shape is Circle(r) and r > 1.0
    print("big circle")
```

## Optionals

`T?` is a `T` or `none`.

```anvil
fn find_user(id: int) -> str? = if id == 1 then "ada" else none

let name = find_user(2) ?? "nobody"
if find_user(1) is not none
    print("found")
let n: int? = "42".parse_int()
print(n + 1)        -- checked when the program runs: an error if n is none
```

## Errors

Mistakes found before running print the line, the reason and usually a
fix:

```
error: mismatched types: expected `int`, found `str`
  --> shop.anvil:12:14
   |
12 | let n: int = "x"
   |              ^^^
  help: convert with `as int`
```

When a program fails at run time, it stops with a message and the line
that failed:

- an index out of bounds
- whole-number division by zero
- an integer overflow
- a missing map key
- `none` used where a value was needed
- a failed `assert`

`fail(message)` stops the program yourself.

## Tests

```anvil
fn add(a: int, b: int) -> int = a + b

test "adding"
    assert add(2, 2) == 4
    assert add(-1, 1) == 0, "should cancel out"
```

Run them with `anvil test file.anvil`.

## Files, modules and projects

`use "geometry.anvil"` includes another file's declarations: functions,
types, enums, top-level `let`/`var`, `extern` and tests.

A project is a folder with an `anvil.toml`:

```sh
anvil init myapp && cd myapp
anvil add someone/anvil-json --tag v1.0.0   # a git repository (owner/repo means GitHub)
anvil add ../my-library                     # a local folder
anvil run                                   # runs src/main.anvil
anvil build --release                       # writes target/release/myapp
```

Code uses a package by name: `use "json"`. Versions are pinned in
`anvil.lock`. `anvil update` moves them forward.

## C libraries

```anvil
extern "math.h"
    link "m"
    fn cbrt(x: float) -> float
    fn hypot(x: c_double, y: c_double) -> c_double

extern "raylib.h"
    pkg "raylib"                      -- uses pkg-config for flags
    fn InitWindow(width: c_int, height: c_int, title: str)

print(cbrt(27.0))
```

These types cross into C:

- Anvil types: `int` (int64_t), `float` (double), `bool`, `str`
  (`const char *`, copied both ways), `cptr` (an opaque pointer)
- C integer types: `c_int`, `c_uint`, `c_long`, `c_ulong`, `c_longlong`,
  `c_short`, `c_ushort`, `c_char`, `c_uchar`, `c_size`
- fixed-width integers: `c_int8` to `c_int64` and `c_uint8` to `c_uint64`
- C floating-point types: `c_float`, `c_double`
- `c_bool`

## Built-in functions

| Function | Does |
|---|---|
| `print(a, b, ..., end: "\n")` | prints values separated by spaces |
| `prompt(message)` | reads a line of input |
| `input_lines()` | reads all remaining input lines |
| `read_file(path)`, `write_file(path, text)`, `append_file(path, text)`, `file_exists(path)` | files |
| `args()`, `env(name)`, `shell(command)`, `exit(code)` | the process: arguments, environment variables (optional), a shell command's output |
| `clock()`, `now()`, `format_time(t, "%Y-%m-%d")`, `sleep(seconds)` | time |
| `random_int(lo, hi)`, `random_float()`, `seed_random(n)` | random numbers |
| `abs`, `min`, `max`, `clamp`, `round`, `floor`, `ceil`, `sqrt`, `sin`, `cos`, `tan`, `atan2`, `exp`, `log` | math; `PI`, `TAU`, `E`, `INF` |
| `char(code)`, `code(char)`, `hex(n)`, `bin(n)`, `type_of(x)` | conversions |
| `style(text, "red", "bold")`, `clear_screen()`, `move_cursor(row, col)`, `key_pressed()` | terminal output |

## The editor

`anvil edit file.anvil` (or the Anvil IDE app) opens Anvil IDE:

- the program as a graph of nodes and as code, side by side; either can
  be hidden
- an Output panel and a Problems panel
- suggestions while typing
- AI agents that can explain, review and change the program

See [editors.md](editors.md) for VS Code, Neovim and other editors.
