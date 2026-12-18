/*
 * anvil.h: the runtime every compiled Anvil program includes.
 * Values map straight onto C: int is int64_t, float is double, text is a
 * pointer and a length, lists and maps are pointers to typed structs that the
 * compiler generates per element type. Memory is managed by the Boehm GC.
 */
#ifndef ANVIL_H
#define ANVIL_H

/* MinGW: use its C99 printf family, so numbers print as on other systems */
#if defined(_WIN32) && !defined(__USE_MINGW_ANSI_STDIO)
#define __USE_MINGW_ANSI_STDIO 1
#endif
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

#ifndef ANVIL_NO_GC
#include <gc.h>
#define anv_alloc(n) GC_MALLOC(n)
#define anv_alloc_atomic(n) GC_MALLOC_ATOMIC(n)
#define anv_realloc(p, n) GC_REALLOC((p), (n))
#else
#include <stdlib.h>
#define anv_alloc(n) calloc(1, (n))
#define anv_alloc_atomic(n) malloc(n)
#define anv_realloc(p, n) realloc((p), (n))
#endif

#define ANV_LIKELY(x) __builtin_expect(!!(x), 1)
#define ANV_UNLIKELY(x) __builtin_expect(!!(x), 0)

/* ---- text ------------------------------------------------------------- */

/* immutable UTF-8; bit 62 of n says "every byte is ASCII", so position
 * lookups can skip decoding */
typedef struct {
  const char *p;
  int64_t n;
} AnvText;

#define ANV_ASCII_BIT ((int64_t)1 << 62)
#define ANV_LEN(t) ((t).n & ~ANV_ASCII_BIT)
#define ANV_IS_ASCII(t) (((t).n & ANV_ASCII_BIT) != 0)
#define ANV_TEXT(lit, len, ascii) ((AnvText){(lit), (int64_t)(len) | ((ascii) ? ANV_ASCII_BIT : 0)})

static inline AnvText anv_text_make(const char *p, int64_t len, bool ascii) {
  AnvText t = {p, len | (ascii ? ANV_ASCII_BIT : 0)};
  return t;
}

/* list of text is used by the runtime itself (split, args, keys...) */
typedef struct L_s {
  int64_t len, cap;
  AnvText *items;
} L_s;

/* ---- string builder (also the stdout buffer) ---------------------------- */

typedef struct {
  char *buf;
  int64_t len, cap;
  bool ascii;
  bool is_out; /* the stdout buffer: flushes instead of growing forever */
} AnvSB;

extern AnvSB anv_out;
extern int anv_show_depth;

void anv_sb_init(AnvSB *sb, int64_t cap);
void anv_sb_grow(AnvSB *sb, int64_t need);
AnvText anv_sb_done(AnvSB *sb);

static inline void anv_sb_add(AnvSB *sb, const char *p, int64_t n) {
  if (ANV_UNLIKELY(sb->len + n > sb->cap)) anv_sb_grow(sb, n);
  memcpy(sb->buf + sb->len, p, (size_t)n);
  sb->len += n;
}
static inline void anv_sb_char(AnvSB *sb, char c) {
  if (ANV_UNLIKELY(sb->len + 1 > sb->cap)) anv_sb_grow(sb, 1);
  sb->buf[sb->len++] = c;
}
static inline void anv_sb_text(AnvSB *sb, AnvText t) {
  if (!ANV_IS_ASCII(t)) sb->ascii = false;
  anv_sb_add(sb, t.p, ANV_LEN(t));
}
void anv_sb_lit(AnvSB *sb, const char *s);
void anv_sb_int(AnvSB *sb, int64_t v);
void anv_sb_float(AnvSB *sb, double v);
static inline void anv_sb_bool(AnvSB *sb, bool v) {
  if (v) anv_sb_add(sb, "true", 4);
  else anv_sb_add(sb, "false", 5);
}
void anv_sb_quoted(AnvSB *sb, AnvText t);
/* `{x:.2}`, `{x:8}`, `{x:,}`, `{x:.1%}` */
void anv_sb_fmt_int(AnvSB *sb, int64_t v, const char *spec);
void anv_sb_fmt_float(AnvSB *sb, double v, const char *spec);
void anv_sb_fmt_text(AnvSB *sb, AnvText t, const char *spec);

/* show functions used inside lists, maps, records and enums */
static inline void show_i(AnvSB *sb, int64_t v) { anv_sb_int(sb, v); }
static inline void show_f(AnvSB *sb, double v) { anv_sb_float(sb, v); }
static inline void show_b(AnvSB *sb, bool v) { anv_sb_bool(sb, v); }
static inline void show_s(AnvSB *sb, AnvText v) { anv_sb_quoted(sb, v); }

/* ---- output ------------------------------------------------------------- */

void anv_out_flush(void);
void anv_out_line_end(void); /* after print(): flushes when line-buffered */
void anv_out_maybe_flush(void);

/* ---- crashes ------------------------------------------------------------ */

void anv_set_source(const char *file, const char *const *lines, int count);
void anv_set_files(const char *const *names, const int *starts, int count);
__attribute__((noreturn, cold, format(printf, 2, 3))) void anv_crash(int line, const char *fmt, ...);
__attribute__((noreturn, cold)) void anv_crash_index(int line, int64_t i, int64_t len);
__attribute__((noreturn, cold)) void anv_crash_overflow(int line, const char *what);
__attribute__((noreturn, cold)) void anv_crash_nothing(int line, const char *what);
__attribute__((noreturn, cold)) void anv_crash_check(int line, const char *cond, AnvText msg, bool has_msg);

/* ---- numbers ------------------------------------------------------------ */

/* `--unchecked` builds (ANV_UNCHECKED) skip the checks below that guard
   division by zero, none values and math domains; list bounds are skipped
   in the generated code. A failing check then behaves as it would in C. */
#ifdef ANV_UNCHECKED
#define ANV_CHECK(cond) 0
#else
#define ANV_CHECK(cond) ANV_UNLIKELY(cond)
#endif

#ifndef ANV_FAST
/* When one operand is a constant, the check becomes a range check on the
   other operand and the arithmetic stays plain, so the optimizer can still
   fold it (3 * x + 1 becomes one lea instruction). */
static inline int64_t anv_add(int64_t a, int64_t b, int line) {
  if (__builtin_constant_p(b)) {
    if (ANV_UNLIKELY(b > 0 ? a > INT64_MAX - b : a < INT64_MIN - b)) anv_crash_overflow(line, "add");
    return a + b;
  }
  if (__builtin_constant_p(a)) {
    if (ANV_UNLIKELY(a > 0 ? b > INT64_MAX - a : b < INT64_MIN - a)) anv_crash_overflow(line, "add");
    return a + b;
  }
  int64_t r;
  if (ANV_UNLIKELY(__builtin_add_overflow(a, b, &r))) anv_crash_overflow(line, "add");
  return r;
}
static inline int64_t anv_sub(int64_t a, int64_t b, int line) {
  if (__builtin_constant_p(b) && b != INT64_MIN) {
    if (ANV_UNLIKELY(b > 0 ? a < INT64_MIN + b : a > INT64_MAX + b)) anv_crash_overflow(line, "subtract");
    return a - b;
  }
  int64_t r;
  if (ANV_UNLIKELY(__builtin_sub_overflow(a, b, &r))) anv_crash_overflow(line, "subtract");
  return r;
}
static inline int64_t anv_mul(int64_t a, int64_t b, int line) {
  if (__builtin_constant_p(a) && a > 0) {
    if (ANV_UNLIKELY(b > INT64_MAX / a || b < INT64_MIN / a)) anv_crash_overflow(line, "multiply");
    return a * b;
  }
  if (__builtin_constant_p(b) && b > 0) {
    if (ANV_UNLIKELY(a > INT64_MAX / b || a < INT64_MIN / b)) anv_crash_overflow(line, "multiply");
    return a * b;
  }
  int64_t r;
  if (ANV_UNLIKELY(__builtin_mul_overflow(a, b, &r))) anv_crash_overflow(line, "multiply");
  return r;
}
static inline int64_t anv_neg(int64_t a, int line) {
  if (ANV_UNLIKELY(a == INT64_MIN)) anv_crash_overflow(line, "negate");
  return -a;
}
#else
static inline int64_t anv_add(int64_t a, int64_t b, int line) { (void)line; return (int64_t)((uint64_t)a + (uint64_t)b); }
static inline int64_t anv_sub(int64_t a, int64_t b, int line) { (void)line; return (int64_t)((uint64_t)a - (uint64_t)b); }
static inline int64_t anv_mul(int64_t a, int64_t b, int line) { (void)line; return (int64_t)((uint64_t)a * (uint64_t)b); }
static inline int64_t anv_neg(int64_t a, int line) { (void)line; return (int64_t)(0 - (uint64_t)a); }
#endif

/* floor division and remainder, the way Python does them (-7 // 2 == -4, -7 % 3 == 2) */
static inline int64_t anv_idiv(int64_t a, int64_t b, int line) {
  if (ANV_CHECK(b == 0)) anv_crash(line, "division by zero");
  if (ANV_UNLIKELY(b == -1)) return anv_neg(a, line);
  int64_t q = a / b;
  if ((a % b != 0) && ((a < 0) != (b < 0))) q--;
  return q;
}
static inline int64_t anv_mod(int64_t a, int64_t b, int line) {
  if (ANV_CHECK(b == 0)) anv_crash(line, "modulo by zero");
  if (ANV_UNLIKELY(b == -1)) return 0;
  int64_t r = a % b;
  if (r != 0 && ((r < 0) != (b < 0))) r += b;
  return r;
}
int64_t anv_ipow(int64_t base, int64_t exp, int line);

/* floats follow IEEE 754, as in C, Rust, Go and Java: 1.0 / 0.0 is inf,
   0.0 / 0.0 and sqrt(-1.0) are nan. Only whole-number division is checked. */
static inline double anv_fdiv(double a, double b, int line) {
  (void)line;
  return a / b;
}
static inline double anv_ffloordiv(double a, double b, int line) {
  (void)line;
  return floor(a / b);
}
static inline double anv_fmod(double a, double b, int line) {
  (void)line;
  double r = fmod(a, b);
  if (r != 0 && ((r < 0) != (b < 0))) r += b;
  return r;
}
int64_t anv_float_to_int(double v, int line, const char *what);
double anv_round_digits(double v, int64_t digits);

/* a value that may be none: report an error instead of crashing */
#define ANV_NN(e, line, what) ({ __typeof__(e) _anv_nn = (e); if (ANV_CHECK(!_anv_nn)) anv_crash_nothing((line), (what)); _anv_nn; })

static inline int64_t anv_min_i(int64_t a, int64_t b) { return b < a ? b : a; }
static inline int64_t anv_max_i(int64_t a, int64_t b) { return b > a ? b : a; }
static inline double anv_min_f(double a, double b) { return b < a ? b : a; }
static inline double anv_max_f(double a, double b) { return b > a ? b : a; }
static inline int64_t anv_abs_i(int64_t a, int line) { return a < 0 ? anv_neg(a, line) : a; }
static inline double anv_sqrt(double x, int line) {
  (void)line;
  return sqrt(x);
}
static inline double anv_log(double x, double (*fn)(double), int line) {
  (void)line;
  return fn(x);
}

/* ---- equality, order and hashing of the basics -------------------------- */

static inline bool eq_i(int64_t a, int64_t b) { return a == b; }
static inline bool eq_f(double a, double b) { return a == b; }
static inline bool eq_b(bool a, bool b) { return a == b; }
static inline bool eq_s(AnvText a, AnvText b) {
  int64_t n = ANV_LEN(a);
  return n == ANV_LEN(b) && (a.p == b.p || memcmp(a.p, b.p, (size_t)n) == 0);
}
static inline int cmp_i(int64_t a, int64_t b) { return (a > b) - (a < b); }
static inline int cmp_f(double a, double b) { return (a > b) - (a < b); }
static inline int cmp_b(bool a, bool b) { return (int)a - (int)b; }
int cmp_s(AnvText a, AnvText b);

static inline uint64_t anv_mix(uint64_t x) {
  x ^= x >> 30;
  x *= 0xbf58476d1ce4e5b9ULL;
  x ^= x >> 27;
  x *= 0x94d049bb133111ebULL;
  x ^= x >> 31;
  return x;
}
static inline uint64_t hash_i(int64_t v) { return anv_mix((uint64_t)v); }
static inline uint64_t hash_b(bool v) { return anv_mix((uint64_t)v + 1); }
static inline uint64_t hash_f(double v) {
  if (v == 0.0) v = 0.0; /* -0.0 and 0.0 are equal, so hash the same */
  if (v == (double)(int64_t)v && fabs(v) < 9.2e18) return hash_i((int64_t)v);
  uint64_t bits;
  memcpy(&bits, &v, sizeof bits);
  return anv_mix(bits);
}
uint64_t hash_s(AnvText t);

/* ---- text operations ---------------------------------------------------- */

AnvText anv_text_concat(AnvText a, AnvText b);
AnvText anv_text_repeat(AnvText t, int64_t n, int line);
int64_t anv_text_len(AnvText t);
AnvText anv_text_at(AnvText t, int64_t i, int line);
AnvText anv_text_slice(AnvText t, int64_t from, int64_t to, bool inclusive, int64_t step);
AnvText anv_text_upper(AnvText t);
AnvText anv_text_lower(AnvText t);
AnvText anv_text_capitalize(AnvText t);
AnvText anv_text_trim(AnvText t);
AnvText anv_text_reversed(AnvText t);
AnvText anv_text_replace(AnvText t, AnvText a, AnvText b);
bool anv_text_contains(AnvText hay, AnvText needle);
bool anv_text_starts_with(AnvText t, AnvText p);
bool anv_text_ends_with(AnvText t, AnvText p);
int64_t anv_text_find(AnvText t, AnvText sub);
int64_t anv_text_count(AnvText t, AnvText sub);
bool anv_text_is_number(AnvText t);
L_s *anv_text_split(AnvText t, AnvText sep, int line);
L_s *anv_text_words(AnvText t);
L_s *anv_text_lines(AnvText t);
L_s *anv_text_chars(AnvText t);
AnvText anv_text_join(L_s *items, AnvText sep);
/* the next character starting at byte *pos (for `for ch in text`) */
AnvText anv_text_next_char(AnvText t, int64_t *pos);
AnvText anv_text_ansi(AnvText t, const char *code, const char *reset);

int64_t anv_int_of_text(AnvText t, int line);
double anv_float_of_text(AnvText t, int line);
bool anv_bool_of_text(AnvText t, int line);
AnvText anv_char(int64_t code, int line);
int64_t anv_code(AnvText t, int line);
AnvText anv_hex(int64_t v);
AnvText anv_bin(int64_t v);

L_s *anv_Ls_new(int64_t cap);
void anv_Ls_add(L_s *l, AnvText v);

/* ---- the world outside -------------------------------------------------- */

void anv_init(int argc, char **argv);
void anv_exit(int code);
AnvText anv_ask(AnvText prompt, bool has_prompt);
AnvText anv_prompt(AnvText prompt, bool has_prompt, int line);
void anv_wait(double seconds);
double anv_time(void);
const char *anv_cstr(AnvText t);
AnvText anv_text_from_cstr(const char *s);
bool anv_parse_int(AnvText t, int64_t *out);
bool anv_parse_float(AnvText t, double *out);
AnvText anv_shell(AnvText cmd, int line);
double anv_now(void);
AnvText anv_format_time(double t, AnvText fmt);
L_s *anv_input_lines(void);

/* a function value: code and the variables it captured */
typedef struct { void *fn; void *env; } AnvFn;
static inline bool anv_fn_eq(AnvFn a, AnvFn b) { return a.fn == b.fn && a.env == b.env; }
L_s *anv_args(void);
AnvText anv_read_file(AnvText path, int line);
void anv_write_file(AnvText path, AnvText content, bool append, int line);
bool anv_file_exists(AnvText path);
void anv_clear_screen(void);
void anv_cursor(bool show);
void anv_move_cursor(int64_t row, int64_t col);
int64_t anv_terminal_size(bool width);
AnvText anv_key_pressed(void);

/* random numbers: xoshiro256** */
void anv_seed_random(int64_t seed);
uint64_t anv_rand_u64(void);
int64_t anv_rand_int(int64_t lo, int64_t hi, int line);
double anv_rand_float(double lo, double hi);

#endif
