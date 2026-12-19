/*
 * anvil.c: the Anvil runtime, compiled once, cached, and linked into every
 * program. It provides output buffering, strings, input, files, random
 * numbers, terminal control and runtime error reports.
 */
#define _GNU_SOURCE
#include "anvil.h"

#include <errno.h>
#include <fcntl.h>
#include <float.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <time.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define PSAPI_VERSION 2 /* K32GetProcessMemoryInfo, from kernel32 */
#include <windows.h>
#include <psapi.h>
#include <conio.h>
#include <io.h>
#include <process.h>
#include <shellapi.h>
#define getpid _getpid
/* memmem is a GNU extension; Windows does not have it */
static void *memmem(const void *hay, size_t hn, const void *needle, size_t nn) {
  if (nn == 0) return (void *)hay;
  const unsigned char *h = hay, *n = needle;
  for (size_t i = 0; i + nn <= hn; i++) {
    if (h[i] == n[0] && memcmp(h + i, n, nn) == 0) return (void *)(h + i);
  }
  return NULL;
}
#ifndef ENABLE_VIRTUAL_TERMINAL_PROCESSING
#define ENABLE_VIRTUAL_TERMINAL_PROCESSING 0x0004
#endif
#else
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>
#endif

/* ---- state -------------------------------------------------------------- */

AnvSB anv_out;
int anv_show_depth = 0;
static char anv_out_storage[1 << 16];
static bool anv_line_buffered = false;
static bool anv_color_out = false;  /* colours in what the program prints */
static bool anv_color_err = false;  /* colours in crash reports */
static bool anv_editor = false;     /* running inside the Anvil editor: send it markers */
static bool anv_stats = false;      /* ANVIL_STATS: report time and memory at the end */
static int anv_argc = 0;
static char **anv_argv = NULL;
static double anv_start; /* monotonic seconds when the program started */
static const char *anv_file = "program.anvil";
static const char *const *anv_lines = NULL;
static int anv_line_count = 0;
static const char *const *anv_file_names = NULL;
static const int *anv_file_starts = NULL;
static int anv_file_count = 0;
static bool anv_cursor_hidden = false;
static bool anv_raw_mode = false;
#ifndef _WIN32
static struct termios anv_saved_termios;
#endif
static bool anv_stdin_eof = false;

/* ---- string builder ----------------------------------------------------- */

void anv_sb_init(AnvSB *sb, int64_t cap) {
  if (cap < 16) cap = 16;
  sb->buf = anv_alloc_atomic((size_t)cap);
  sb->len = 0;
  sb->cap = cap;
  sb->ascii = true;
  sb->is_out = false;
}

void anv_sb_grow(AnvSB *sb, int64_t need) {
  if (sb->is_out) {
    anv_out_flush();
    if (sb->len + need <= sb->cap) return;
    /* one value bigger than the whole buffer: hold it in a bigger one for now */
    int64_t cap = sb->len + need + 1024;
    char *bigger = malloc((size_t)cap);
    memcpy(bigger, sb->buf, (size_t)sb->len);
    if (sb->buf != anv_out_storage) free(sb->buf);
    sb->buf = bigger;
    sb->cap = cap;
    return;
  }
  int64_t cap = sb->cap * 2;
  while (cap < sb->len + need) cap *= 2;
  char *bigger = anv_alloc_atomic((size_t)cap);
  memcpy(bigger, sb->buf, (size_t)sb->len);
  sb->buf = bigger;
  sb->cap = cap;
}

AnvText anv_sb_done(AnvSB *sb) {
  return anv_text_make(sb->buf, sb->len, sb->ascii);
}

void anv_sb_lit(AnvSB *sb, const char *s) {
  anv_sb_add(sb, s, (int64_t)strlen(s));
}

void anv_sb_int(AnvSB *sb, int64_t v) {
  char tmp[24];
  int i = 24;
  uint64_t u = v < 0 ? (uint64_t)0 - (uint64_t)v : (uint64_t)v;
  do {
    tmp[--i] = (char)('0' + u % 10);
    u /= 10;
  } while (u);
  if (v < 0) tmp[--i] = '-';
  anv_sb_add(sb, tmp + i, 24 - i);
}

/* floats print like Python's repr: the shortest digits that read back exactly */
static int shortest_digits(double v, char *digits, int *exp10, bool *neg) {
  char buf[40];
  int p;
  /* a normal double needs at least 15 digits only if no shorter number reads back;
     subnormals have fewer significant bits, so their search starts at 1 digit */
  for (p = fabs(v) < DBL_MIN ? 1 : 15; p <= 17; p++) {
    snprintf(buf, sizeof buf, "%.*e", p - 1, v);
    if (strtod(buf, NULL) == v) break;
  }
  if (p > 17) snprintf(buf, sizeof buf, "%.16e", v);
  const char *s = buf;
  *neg = false;
  if (*s == '-') {
    *neg = true;
    s++;
  }
  int n = 0;
  while (*s && *s != 'e') {
    if (*s >= '0' && *s <= '9') digits[n++] = *s;
    s++;
  }
  while (n > 1 && digits[n - 1] == '0') n--;
  digits[n] = 0;
  *exp10 = (*s == 'e') ? atoi(s + 1) : 0;
  return n;
}

void anv_sb_float(AnvSB *sb, double v) {
  if (isnan(v)) {
    anv_sb_add(sb, "nan", 3);
    return;
  }
  if (isinf(v)) {
    if (v > 0) anv_sb_add(sb, "inf", 3);
    else anv_sb_add(sb, "-inf", 4);
    return;
  }
  if (v == 0) {
    if (signbit(v)) anv_sb_add(sb, "-0.0", 4);
    else anv_sb_add(sb, "0.0", 3);
    return;
  }
  char digits[24];
  int e;
  bool neg;
  int n = shortest_digits(v, digits, &e, &neg);
  if (neg) anv_sb_char(sb, '-');
  if (e >= -5 + 1 && e < 16) {
    if (e >= 0) {
      for (int i = 0; i <= e; i++) anv_sb_char(sb, i < n ? digits[i] : '0');
      anv_sb_char(sb, '.');
      if (n > e + 1) anv_sb_add(sb, digits + e + 1, n - e - 1);
      else anv_sb_char(sb, '0');
    } else {
      anv_sb_add(sb, "0.", 2);
      for (int i = 0; i < -e - 1; i++) anv_sb_char(sb, '0');
      anv_sb_add(sb, digits, n);
    }
  } else {
    anv_sb_char(sb, digits[0]);
    if (n > 1) {
      anv_sb_char(sb, '.');
      anv_sb_add(sb, digits + 1, n - 1);
    }
    char tail[12];
    int len = snprintf(tail, sizeof tail, "e%c%02d", e < 0 ? '-' : '+', e < 0 ? -e : e);
    anv_sb_add(sb, tail, len);
  }
}

void anv_sb_quoted(AnvSB *sb, AnvText t) {
  anv_sb_char(sb, '"');
  int64_t n = ANV_LEN(t);
  for (int64_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)t.p[i];
    switch (c) {
      case '"': anv_sb_add(sb, "\\\"", 2); break;
      case '\\': anv_sb_add(sb, "\\\\", 2); break;
      case '\n': anv_sb_add(sb, "\\n", 2); break;
      case '\t': anv_sb_add(sb, "\\t", 2); break;
      case '\r': anv_sb_add(sb, "\\r", 2); break;
      case 0x1b: anv_sb_add(sb, "\\e", 2); break;
      default:
        if (c < 0x20) {
          char tmp[12];
          int len = snprintf(tmp, sizeof tmp, "\\u{%x}", c);
          anv_sb_add(sb, tmp, len);
        } else {
          if (c >= 0x80) sb->ascii = false;
          anv_sb_char(sb, (char)c);
        }
    }
  }
  anv_sb_char(sb, '"');
}

/* ---- format specs ------------------------------------------------------- */

typedef struct {
  char align; /* '<', '>', '^' or 0 */
  int width;
  bool commas;
  int precision; /* -1 = none */
  bool percent;
  bool zero; /* `05`: pad numbers with zeros after the sign */
} Spec;

static Spec parse_spec(const char *s) {
  Spec spec = {0, 0, false, -1, false, false};
  if (*s == '<' || *s == '>' || *s == '^') spec.align = *s++;
  if (*s == '0' && !spec.align) spec.zero = true;
  while (*s >= '0' && *s <= '9') spec.width = spec.width * 10 + (*s++ - '0');
  if (*s == ',') {
    spec.commas = true;
    s++;
  }
  if (*s == '.') {
    s++;
    spec.precision = 0;
    while (*s >= '0' && *s <= '9') spec.precision = spec.precision * 10 + (*s++ - '0');
  }
  if (*s == '%') spec.percent = true;
  return spec;
}

static int64_t utf8_count(const char *p, int64_t n) {
  int64_t count = 0;
  for (int64_t i = 0; i < n; i++)
    if (((unsigned char)p[i] & 0xC0) != 0x80) count++;
  return count;
}

static void pad_out(AnvSB *sb, const char *p, int64_t n, Spec spec, char default_align) {
  int64_t chars = utf8_count(p, n);
  int64_t pad = spec.width > chars ? spec.width - chars : 0;
  if (spec.zero && pad > 0) {
    int64_t sign = n > 0 && (p[0] == '-' || p[0] == '+') ? 1 : 0;
    anv_sb_add(sb, p, sign);
    for (int64_t i = 0; i < pad; i++) anv_sb_char(sb, '0');
    anv_sb_add(sb, p + sign, n - sign);
    return;
  }
  char align = spec.align ? spec.align : default_align;
  int64_t left = align == '>' ? pad : align == '^' ? pad / 2 : 0;
  int64_t right = pad - left;
  for (int64_t i = 0; i < left; i++) anv_sb_char(sb, ' ');
  for (int64_t i = 0; i < n; i++) {
    if ((unsigned char)p[i] >= 0x80) sb->ascii = false;
  }
  anv_sb_add(sb, p, n);
  for (int64_t i = 0; i < right; i++) anv_sb_char(sb, ' ');
}

/* put thousands separators into the integer part of a plain number */
static int add_commas(const char *in, char *out) {
  const char *dot = strchr(in, '.');
  const char *start = in;
  int o = 0;
  if (*start == '-') out[o++] = *start++;
  int int_len = (int)((dot ? dot : in + strlen(in)) - start);
  for (int i = 0; i < int_len; i++) {
    out[o++] = start[i];
    int left = int_len - i - 1;
    if (left > 0 && left % 3 == 0) out[o++] = ',';
  }
  if (dot) {
    strcpy(out + o, dot);
    o += (int)strlen(dot);
  }
  out[o] = 0;
  return o;
}

void anv_sb_fmt_float(AnvSB *sb, double v, const char *spec_text) {
  Spec spec = parse_spec(spec_text);
  char buf[400];
  int n;
  if (spec.percent) {
    v *= 100;
    if (spec.precision < 0) spec.precision = 0;
  }
  if (spec.precision >= 0) {
    n = snprintf(buf, sizeof buf - 2, "%.*f", spec.precision > 60 ? 60 : spec.precision, v);
  } else {
    AnvSB tmp;
    anv_sb_init(&tmp, 32);
    anv_sb_float(&tmp, v);
    n = (int)(tmp.len < 300 ? tmp.len : 300);
    memcpy(buf, tmp.buf, (size_t)n);
    buf[n] = 0;
  }
  if (spec.percent) {
    buf[n++] = '%';
    buf[n] = 0;
  }
  if (spec.commas && isfinite(v)) {
    char with[520];
    n = add_commas(buf, with);
    pad_out(sb, with, n, spec, '>');
    return;
  }
  pad_out(sb, buf, n, spec, '>');
}

void anv_sb_fmt_int(AnvSB *sb, int64_t v, const char *spec_text) {
  Spec spec = parse_spec(spec_text);
  if (spec.precision >= 0 || spec.percent) {
    anv_sb_fmt_float(sb, (double)v, spec_text);
    return;
  }
  char buf[40];
  int n = snprintf(buf, sizeof buf, "%lld", (long long)v);
  if (spec.commas) {
    char with[64];
    n = add_commas(buf, with);
    pad_out(sb, with, n, spec, '>');
    return;
  }
  pad_out(sb, buf, n, spec, '>');
}

void anv_sb_fmt_text(AnvSB *sb, AnvText t, const char *spec_text) {
  Spec spec = parse_spec(spec_text);
  pad_out(sb, t.p, ANV_LEN(t), spec, '<');
}

/* ---- output ------------------------------------------------------------- */

void anv_out_flush(void) {
  int64_t off = 0;
  while (off < anv_out.len) {
    ssize_t w = write(1, anv_out.buf + off, (size_t)(anv_out.len - off));
    if (w < 0) {
      if (errno == EINTR) continue;
      break;
    }
    off += w;
  }
  anv_out.len = 0;
  if (anv_out.buf != anv_out_storage) {
    free(anv_out.buf);
    anv_out.buf = anv_out_storage;
    anv_out.cap = sizeof anv_out_storage;
  }
}

void anv_out_line_end(void) {
  anv_sb_char(&anv_out, '\n');
  if (anv_line_buffered || anv_out.len > (1 << 15)) anv_out_flush();
}

void anv_out_maybe_flush(void) {
  if (anv_line_buffered || anv_out.len > (1 << 15)) anv_out_flush();
}

/* ---- crashes ------------------------------------------------------------ */

void anv_set_source(const char *file, const char *const *lines, int count) {
  anv_file = file;
  anv_lines = lines;
  anv_line_count = count;
}

void anv_set_files(const char *const *names, const int *starts, int count) {
  anv_file_names = names;
  anv_file_starts = starts;
  anv_file_count = count;
}

static void restore_terminal(void) {
  if (anv_raw_mode) {
#ifndef _WIN32
    tcsetattr(0, TCSANOW, &anv_saved_termios);
#endif
    anv_raw_mode = false;
  }
  if (anv_cursor_hidden) {
    const char *show = "\x1b[?25h";
    if (write(1, show, strlen(show)) < 0) {}
    anv_cursor_hidden = false;
  }
}

/* rustc-style report: "runtime error: <message>", then where it happened */
static void report(int line, const char *message) {
  anv_out_flush();
  restore_terminal();
  if (anv_editor) fprintf(stderr, "\x1b]anvil;crash;%d\x07", line);
  const char *red = anv_color_err ? "\x1b[1;31m" : "";
  const char *blue = anv_color_err ? "\x1b[1;34m" : "";
  const char *bold = anv_color_err ? "\x1b[1m" : "";
  const char *reset = anv_color_err ? "\x1b[0m" : "";
  fprintf(stderr, "%sruntime error%s%s: %s%s\n", red, reset, bold, message, reset);
  if (line < 1) return;
  const char *file = anv_file;
  int local = line;
  for (int i = anv_file_count - 1; i >= 0; i--) {
    if (line >= anv_file_starts[i]) {
      file = anv_file_names[i];
      local = line - anv_file_starts[i] + 1;
      break;
    }
  }
  int width = snprintf(NULL, 0, "%d", local);
  fprintf(stderr, "%*s%s-->%s %s:%d\n", width + 1, "", blue, reset, file, local);
  if (anv_lines && line <= anv_line_count) {
    fprintf(stderr, "%*s %s|%s\n", width, "", blue, reset);
    fprintf(stderr, "%s%d |%s %s\n", blue, local, reset, anv_lines[line - 1]);
    fprintf(stderr, "%*s %s|%s\n", width, "", blue, reset);
  }
}

static void report_stats(void);

void anv_crash(int line, const char *fmt, ...) {
  char message[2048];
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(message, sizeof message, fmt, ap);
  va_end(ap);
  if (n >= (int)sizeof message) memcpy(message + sizeof message - 4, "...", 4);
  report(line, message);
  report_stats();
  fflush(stderr);
  _exit(1);
}

void anv_crash_index(int line, int64_t i, int64_t len) {
  anv_crash(line, "index %lld is out of bounds for a list of length %lld", (long long)i, (long long)len);
}

void anv_crash_overflow(int line, const char *what) {
  anv_crash(line, "integer overflow: attempt to %s past the range of `int`", what);
}

void anv_crash_nothing(int line, const char *what) {
  anv_crash(line, "%s", what);
}

void anv_crash_check(int line, const char *cond, AnvText msg, bool has_msg) {
  if (has_msg) anv_crash(line, "assertion failed: %.*s", (int)ANV_LEN(msg), msg.p);
  anv_crash(line, "assertion failed: %s", cond);
}

/* ---- numbers ------------------------------------------------------------ */

int64_t anv_ipow(int64_t base, int64_t exp, int line) {
  if (exp < 0) anv_crash(line, "negative exponent in an `int` power; use a `float` base, like `2.0 ** -1`");
  int64_t result = 1;
  while (exp > 0) {
    if (exp & 1) result = anv_mul(result, base, line);
    exp >>= 1;
    if (exp) base = anv_mul(base, base, line);
  }
  return result;
}

int64_t anv_float_to_int(double v, int line, const char *what) {
  if (isnan(v) || v >= 9223372036854775807.0 || v < -9223372036854775808.0) {
    AnvSB sb;
    anv_sb_init(&sb, 32);
    anv_sb_float(&sb, v);
    anv_sb_char(&sb, 0);
    anv_crash(line, "cannot %s %s to `int`: out of range", what, sb.buf);
  }
  return (int64_t)v;
}

double anv_round_digits(double v, int64_t digits) {
  if (digits > 300) return v;
  double scale = pow(10.0, (double)digits);
  double r = round(v * scale) / scale;
  return isfinite(r) ? r : v;
}

/* ---- text --------------------------------------------------------------- */

static inline int utf8_width(unsigned char c) {
  if (c < 0x80) return 1;
  if ((c >> 5) == 6) return 2;
  if ((c >> 4) == 14) return 3;
  if ((c >> 3) == 30) return 4;
  return 1;
}

static bool all_ascii(const char *p, int64_t n) {
  for (int64_t i = 0; i < n; i++)
    if ((unsigned char)p[i] >= 0x80) return false;
  return true;
}

int cmp_s(AnvText a, AnvText b) {
  int64_t na = ANV_LEN(a), nb = ANV_LEN(b);
  int c = memcmp(a.p, b.p, (size_t)(na < nb ? na : nb));
  if (c) return c < 0 ? -1 : 1;
  return (na > nb) - (na < nb);
}

uint64_t hash_s(AnvText t) {
  int64_t n = ANV_LEN(t);
  const unsigned char *p = (const unsigned char *)t.p;
  uint64_t h = 0x9E3779B97F4A7C15ULL ^ (uint64_t)n;
  while (n >= 8) {
    uint64_t k;
    memcpy(&k, p, 8);
    h = (h ^ anv_mix(k)) * 0x100000001B3ULL;
    p += 8;
    n -= 8;
  }
  uint64_t k = 0;
  memcpy(&k, p, (size_t)n);
  h ^= anv_mix(k ^ ((uint64_t)n << 56));
  return anv_mix(h);
}

AnvText anv_text_concat(AnvText a, AnvText b) {
  int64_t na = ANV_LEN(a), nb = ANV_LEN(b);
  if (nb == 0) return a;
  if (na == 0) return b;
  char *p = anv_alloc_atomic((size_t)(na + nb));
  memcpy(p, a.p, (size_t)na);
  memcpy(p + na, b.p, (size_t)nb);
  return anv_text_make(p, na + nb, ANV_IS_ASCII(a) && ANV_IS_ASCII(b));
}

AnvText anv_text_repeat(AnvText t, int64_t n, int line) {
  int64_t len = ANV_LEN(t);
  if (n <= 0 || len == 0) return ANV_TEXT("", 0, true);
  if (len > ((int64_t)1 << 40) / n) anv_crash(line, "repeated string is too large (%lld copies)", (long long)n);
  char *p = anv_alloc_atomic((size_t)(len * n));
  for (int64_t i = 0; i < n; i++) memcpy(p + i * len, t.p, (size_t)len);
  return anv_text_make(p, len * n, ANV_IS_ASCII(t));
}

int64_t anv_text_len(AnvText t) {
  if (ANV_IS_ASCII(t)) return ANV_LEN(t);
  return utf8_count(t.p, ANV_LEN(t));
}

/* byte offset of character `i` (0 <= i <= length) */
static int64_t char_offset(AnvText t, int64_t i) {
  if (ANV_IS_ASCII(t)) return i;
  int64_t n = ANV_LEN(t), off = 0;
  while (i > 0 && off < n) {
    off += utf8_width((unsigned char)t.p[off]);
    i--;
  }
  return off > n ? n : off;
}

AnvText anv_text_at(AnvText t, int64_t i, int line) {
  int64_t count = anv_text_len(t);
  int64_t j = i < 0 ? i + count : i;
  if (j < 0 || j >= count) {
    anv_crash(line, "index %lld is out of bounds for a string of length %lld", (long long)i, (long long)count);
  }
  if (ANV_IS_ASCII(t)) return anv_text_make(t.p + j, 1, true);
  int64_t off = char_offset(t, j);
  int w = utf8_width((unsigned char)t.p[off]);
  if (off + w > ANV_LEN(t)) w = (int)(ANV_LEN(t) - off);
  return anv_text_make(t.p + off, w, w == 1);
}

AnvText anv_text_slice(AnvText t, int64_t from, int64_t to, bool inclusive, int64_t step) {
  int64_t count = anv_text_len(t);
  if (from < 0) from += count;
  if (to < 0) to += count;
  if (inclusive) to += 1;
  if (from < 0) from = 0;
  if (to > count) to = count;
  if (from >= to) return ANV_TEXT("", 0, true);
  if (step <= 1) {
    int64_t a = char_offset(t, from);
    int64_t b = ANV_IS_ASCII(t) ? to : a + char_offset(anv_text_make(t.p + a, ANV_LEN(t) - a, false), to - from);
    return anv_text_make(t.p + a, b - a, ANV_IS_ASCII(t));
  }
  AnvSB sb;
  anv_sb_init(&sb, (to - from) / step + 4);
  int64_t pos = char_offset(t, from);
  for (int64_t i = from; i < to; i++) {
    int64_t w = utf8_width((unsigned char)t.p[pos]);
    if ((i - from) % step == 0) {
      if (w > 1) sb.ascii = false;
      anv_sb_add(&sb, t.p + pos, w);
    }
    pos += w;
  }
  return anv_sb_done(&sb);
}

static AnvText map_ascii(AnvText t, int (*fn)(int)) {
  int64_t n = ANV_LEN(t);
  char *p = anv_alloc_atomic((size_t)(n ? n : 1));
  for (int64_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)t.p[i];
    p[i] = c < 0x80 ? (char)fn(c) : (char)c;
  }
  return anv_text_make(p, n, ANV_IS_ASCII(t));
}
static int to_upper(int c) { return c >= 'a' && c <= 'z' ? c - 32 : c; }
static int to_lower(int c) { return c >= 'A' && c <= 'Z' ? c + 32 : c; }
AnvText anv_text_upper(AnvText t) { return map_ascii(t, to_upper); }
AnvText anv_text_lower(AnvText t) { return map_ascii(t, to_lower); }

AnvText anv_text_capitalize(AnvText t) {
  AnvText r = map_ascii(t, to_lower);
  if (ANV_LEN(r) > 0) ((char *)r.p)[0] = (char)to_upper((unsigned char)r.p[0]);
  return r;
}

static bool is_space(unsigned char c) { return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f'; }

AnvText anv_text_trim(AnvText t) {
  int64_t a = 0, b = ANV_LEN(t);
  while (a < b && is_space((unsigned char)t.p[a])) a++;
  while (b > a && is_space((unsigned char)t.p[b - 1])) b--;
  return anv_text_make(t.p + a, b - a, ANV_IS_ASCII(t));
}

AnvText anv_text_reversed(AnvText t) {
  int64_t n = ANV_LEN(t);
  char *p = anv_alloc_atomic((size_t)(n ? n : 1));
  int64_t i = 0;
  while (i < n) {
    int w = utf8_width((unsigned char)t.p[i]);
    if (i + w > n) w = (int)(n - i);
    memcpy(p + (n - i - w), t.p + i, (size_t)w);
    i += w;
  }
  return anv_text_make(p, n, ANV_IS_ASCII(t));
}

static int64_t find_bytes(AnvText hay, AnvText needle, int64_t from) {
  int64_t n = ANV_LEN(hay), m = ANV_LEN(needle);
  if (m == 0) return from;
  if (from + m > n) return -1;
  const char *found = memmem(hay.p + from, (size_t)(n - from), needle.p, (size_t)m);
  return found ? (int64_t)(found - hay.p) : -1;
}

bool anv_text_contains(AnvText hay, AnvText needle) { return find_bytes(hay, needle, 0) >= 0; }

bool anv_text_starts_with(AnvText t, AnvText p) {
  return ANV_LEN(p) <= ANV_LEN(t) && memcmp(t.p, p.p, (size_t)ANV_LEN(p)) == 0;
}

bool anv_text_ends_with(AnvText t, AnvText p) {
  return ANV_LEN(p) <= ANV_LEN(t) && memcmp(t.p + ANV_LEN(t) - ANV_LEN(p), p.p, (size_t)ANV_LEN(p)) == 0;
}

int64_t anv_text_find(AnvText t, AnvText sub) {
  int64_t at = find_bytes(t, sub, 0);
  if (at < 0) return -1;
  return ANV_IS_ASCII(t) ? at : utf8_count(t.p, at);
}

int64_t anv_text_count(AnvText t, AnvText sub) {
  if (ANV_LEN(sub) == 0) return anv_text_len(t) + 1;
  int64_t count = 0, at = 0;
  while ((at = find_bytes(t, sub, at)) >= 0) {
    count++;
    at += ANV_LEN(sub);
  }
  return count;
}

AnvText anv_text_replace(AnvText t, AnvText a, AnvText b) {
  if (ANV_LEN(a) == 0) return t;
  int64_t at = find_bytes(t, a, 0);
  if (at < 0) return t;
  AnvSB sb;
  anv_sb_init(&sb, ANV_LEN(t) + 16);
  sb.ascii = ANV_IS_ASCII(t) && ANV_IS_ASCII(b);
  int64_t pos = 0;
  while (at >= 0) {
    anv_sb_add(&sb, t.p + pos, at - pos);
    anv_sb_add(&sb, b.p, ANV_LEN(b));
    pos = at + ANV_LEN(a);
    at = find_bytes(t, a, pos);
  }
  anv_sb_add(&sb, t.p + pos, ANV_LEN(t) - pos);
  return anv_sb_done(&sb);
}

L_s *anv_Ls_new(int64_t cap) {
  L_s *l = anv_alloc(sizeof(L_s));
  l->len = 0;
  l->cap = cap > 0 ? cap : 4;
  l->items = anv_alloc((size_t)l->cap * sizeof(AnvText));
  return l;
}

void anv_Ls_add(L_s *l, AnvText v) {
  if (l->len == l->cap) {
    int64_t cap = l->cap * 2;
    AnvText *items = anv_alloc((size_t)cap * sizeof(AnvText));
    memcpy(items, l->items, (size_t)l->len * sizeof(AnvText));
    l->items = items;
    l->cap = cap;
  }
  l->items[l->len++] = v;
}

L_s *anv_text_split(AnvText t, AnvText sep, int line) {
  if (ANV_LEN(sep) == 0) anv_crash(line, "cannot split on an empty separator; use `.chars()` to get the characters");
  L_s *out = anv_Ls_new(8);
  bool ascii = ANV_IS_ASCII(t);
  int64_t pos = 0, at;
  while ((at = find_bytes(t, sep, pos)) >= 0) {
    anv_Ls_add(out, anv_text_make(t.p + pos, at - pos, ascii));
    pos = at + ANV_LEN(sep);
  }
  anv_Ls_add(out, anv_text_make(t.p + pos, ANV_LEN(t) - pos, ascii));
  return out;
}

L_s *anv_text_words(AnvText t) {
  L_s *out = anv_Ls_new(8);
  bool ascii = ANV_IS_ASCII(t);
  int64_t n = ANV_LEN(t), i = 0;
  while (i < n) {
    while (i < n && is_space((unsigned char)t.p[i])) i++;
    int64_t start = i;
    while (i < n && !is_space((unsigned char)t.p[i])) i++;
    if (i > start) anv_Ls_add(out, anv_text_make(t.p + start, i - start, ascii));
  }
  return out;
}

L_s *anv_text_lines(AnvText t) {
  L_s *out = anv_Ls_new(8);
  bool ascii = ANV_IS_ASCII(t);
  int64_t n = ANV_LEN(t), start = 0;
  for (int64_t i = 0; i < n; i++) {
    if (t.p[i] == '\n') {
      int64_t end = (i > start && t.p[i - 1] == '\r') ? i - 1 : i;
      anv_Ls_add(out, anv_text_make(t.p + start, end - start, ascii));
      start = i + 1;
    }
  }
  if (start < n) anv_Ls_add(out, anv_text_make(t.p + start, n - start, ascii));
  return out;
}

AnvText anv_text_next_char(AnvText t, int64_t *pos) {
  int64_t n = ANV_LEN(t);
  int64_t at = *pos;
  int w = ANV_IS_ASCII(t) ? 1 : utf8_width((unsigned char)t.p[at]);
  if (at + w > n) w = (int)(n - at);
  *pos = at + w;
  return anv_text_make(t.p + at, w, w == 1);
}

L_s *anv_text_chars(AnvText t) {
  L_s *out = anv_Ls_new(ANV_LEN(t) + 1);
  int64_t pos = 0;
  while (pos < ANV_LEN(t)) anv_Ls_add(out, anv_text_next_char(t, &pos));
  return out;
}

AnvText anv_text_join(L_s *items, AnvText sep) {
  int64_t total = 0;
  bool ascii = ANV_IS_ASCII(sep);
  for (int64_t i = 0; i < items->len; i++) {
    total += ANV_LEN(items->items[i]);
    if (!ANV_IS_ASCII(items->items[i])) ascii = false;
  }
  if (items->len > 1) total += ANV_LEN(sep) * (items->len - 1);
  char *p = anv_alloc_atomic((size_t)(total ? total : 1));
  int64_t off = 0;
  for (int64_t i = 0; i < items->len; i++) {
    if (i) {
      memcpy(p + off, sep.p, (size_t)ANV_LEN(sep));
      off += ANV_LEN(sep);
    }
    memcpy(p + off, items->items[i].p, (size_t)ANV_LEN(items->items[i]));
    off += ANV_LEN(items->items[i]);
  }
  return anv_text_make(p, total, ascii);
}

AnvText anv_text_ansi(AnvText t, const char *code, const char *reset) {
  if (!anv_color_out) return t;
  AnvSB sb;
  anv_sb_init(&sb, ANV_LEN(t) + 16);
  anv_sb_lit(&sb, "\x1b[");
  anv_sb_lit(&sb, code);
  anv_sb_char(&sb, 'm');
  anv_sb_text(&sb, t);
  anv_sb_lit(&sb, "\x1b[");
  anv_sb_lit(&sb, reset);
  anv_sb_char(&sb, 'm');
  return anv_sb_done(&sb);
}

/* ---- conversions -------------------------------------------------------- */

static bool parse_int(AnvText t, int64_t *out) {
  AnvText s = anv_text_trim(t);
  int64_t n = ANV_LEN(s), i = 0;
  bool neg = false;
  if (n == 0) return false;
  if (s.p[0] == '-' || s.p[0] == '+') {
    neg = s.p[0] == '-';
    i++;
  }
  if (i >= n) return false;
  uint64_t v = 0;
  bool digit = false;
  for (; i < n; i++) {
    char c = s.p[i];
    if (c == '_' && digit) continue;
    if (c < '0' || c > '9') return false;
    digit = true;
    if (v > (UINT64_MAX - 9) / 10) return false;
    v = v * 10 + (uint64_t)(c - '0');
  }
  if (!digit) return false;
  if (neg) {
    if (v > (uint64_t)INT64_MAX + 1) return false;
    *out = (int64_t)(0 - v);
  } else {
    if (v > (uint64_t)INT64_MAX) return false;
    *out = (int64_t)v;
  }
  return true;
}

static bool parse_float(AnvText t, double *out) {
  AnvText s = anv_text_trim(t);
  int64_t n = ANV_LEN(s);
  if (n == 0 || n > 400) return false;
  char buf[401];
  int o = 0;
  for (int64_t i = 0; i < n; i++)
    if (s.p[i] != '_') buf[o++] = s.p[i];
  buf[o] = 0;
  if (o >= 2 && buf[0] == '0' && (buf[1] == 'x' || buf[1] == 'X')) return false;
  char *end;
  errno = 0;
  double v = strtod(buf, &end);
  if (end == buf || *end) return false;
  *out = v;
  return true;
}

static void show_text_for_error(AnvText t, char *buf, int size) {
  int64_t n = ANV_LEN(t);
  if (n > size - 8) snprintf(buf, (size_t)size, "\"%.*s...\"", size - 12, t.p);
  else snprintf(buf, (size_t)size, "\"%.*s\"", (int)n, t.p);
}

int64_t anv_int_of_text(AnvText t, int line) {
  int64_t v;
  if (parse_int(t, &v)) return v;
  char shown[80];
  show_text_for_error(t, shown, sizeof shown);
  double f;
  if (parse_float(t, &f)) anv_crash(line, "cannot convert %s to `int`: it has a fractional part; convert to `float` first", shown);
  anv_crash(line, "cannot convert %s to `int`", shown);
}

double anv_float_of_text(AnvText t, int line) {
  double v;
  if (parse_float(t, &v)) return v;
  char shown[80];
  show_text_for_error(t, shown, sizeof shown);
  anv_crash(line, "cannot convert %s to `float`", shown);
}

static int parse_bool(AnvText t) {
  AnvText s = anv_text_lower(anv_text_trim(t));
  const char *yes[] = {"true", "yes", "y", "1", "on"};
  const char *no[] = {"false", "no", "n", "0", "off"};
  for (int i = 0; i < 5; i++) {
    if ((int64_t)strlen(yes[i]) == ANV_LEN(s) && memcmp(s.p, yes[i], (size_t)ANV_LEN(s)) == 0) return 1;
    if ((int64_t)strlen(no[i]) == ANV_LEN(s) && memcmp(s.p, no[i], (size_t)ANV_LEN(s)) == 0) return 0;
  }
  return -1;
}

bool anv_bool_of_text(AnvText t, int line) {
  int b = parse_bool(t);
  if (b < 0) {
    char shown[80];
    show_text_for_error(t, shown, sizeof shown);
    anv_crash(line, "cannot convert %s to `bool`: expected \"true\" or \"false\"", shown);
  }
  return b == 1;
}

bool anv_text_is_number(AnvText t) {
  double v;
  return parse_float(t, &v);
}

AnvText anv_char(int64_t code, int line) {
  if (code < 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) anv_crash(line, "%lld is not a valid Unicode code point", (long long)code);
  char *p = anv_alloc_atomic(4);
  int n;
  if (code < 0x80) {
    p[0] = (char)code;
    n = 1;
  } else if (code < 0x800) {
    p[0] = (char)(0xC0 | (code >> 6));
    p[1] = (char)(0x80 | (code & 0x3F));
    n = 2;
  } else if (code < 0x10000) {
    p[0] = (char)(0xE0 | (code >> 12));
    p[1] = (char)(0x80 | ((code >> 6) & 0x3F));
    p[2] = (char)(0x80 | (code & 0x3F));
    n = 3;
  } else {
    p[0] = (char)(0xF0 | (code >> 18));
    p[1] = (char)(0x80 | ((code >> 12) & 0x3F));
    p[2] = (char)(0x80 | ((code >> 6) & 0x3F));
    p[3] = (char)(0x80 | (code & 0x3F));
    n = 4;
  }
  return anv_text_make(p, n, n == 1);
}

int64_t anv_code(AnvText t, int line) {
  if (anv_text_len(t) != 1) anv_crash(line, "code() expects a single character, found a string of length %lld", (long long)anv_text_len(t));
  const unsigned char *p = (const unsigned char *)t.p;
  int w = utf8_width(p[0]);
  if (w == 1) return p[0];
  if (w == 2) return ((p[0] & 0x1F) << 6) | (p[1] & 0x3F);
  if (w == 3) return ((p[0] & 0x0F) << 12) | ((p[1] & 0x3F) << 6) | (p[2] & 0x3F);
  return ((int64_t)(p[0] & 0x07) << 18) | ((p[1] & 0x3F) << 12) | ((p[2] & 0x3F) << 6) | (p[3] & 0x3F);
}

static AnvText in_base(int64_t v, int base, const char *prefix) {
  char tmp[80];
  int i = 80;
  uint64_t u = v < 0 ? (uint64_t)0 - (uint64_t)v : (uint64_t)v;
  do {
    tmp[--i] = "0123456789abcdef"[u % (uint64_t)base];
    u /= (uint64_t)base;
  } while (u);
  int plen = (int)strlen(prefix);
  i -= plen;
  memcpy(tmp + i, prefix, (size_t)plen);
  if (v < 0) tmp[--i] = '-';
  char *p = anv_alloc_atomic((size_t)(80 - i));
  memcpy(p, tmp + i, (size_t)(80 - i));
  return anv_text_make(p, 80 - i, true);
}
AnvText anv_hex(int64_t v) { return in_base(v, 16, "0x"); }
AnvText anv_bin(int64_t v) { return in_base(v, 2, "0b"); }

/* ---- random ------------------------------------------------------------- */

static uint64_t rng_state[4];

static uint64_t splitmix(uint64_t *x) {
  uint64_t z = (*x += 0x9e3779b97f4a7c15ULL);
  z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
  z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
  return z ^ (z >> 31);
}

void anv_seed_random(int64_t seed) {
  uint64_t x = (uint64_t)seed;
  for (int i = 0; i < 4; i++) rng_state[i] = splitmix(&x);
}

static inline uint64_t rotl(uint64_t x, int k) { return (x << k) | (x >> (64 - k)); }

uint64_t anv_rand_u64(void) {
  uint64_t result = rotl(rng_state[1] * 5, 7) * 9;
  uint64_t t = rng_state[1] << 17;
  rng_state[2] ^= rng_state[0];
  rng_state[3] ^= rng_state[1];
  rng_state[1] ^= rng_state[2];
  rng_state[0] ^= rng_state[3];
  rng_state[2] ^= t;
  rng_state[3] = rotl(rng_state[3], 45);
  return result;
}

int64_t anv_rand_int(int64_t lo, int64_t hi, int line) {
  if (lo > hi) anv_crash(line, "random_int() with an empty range: %lld > %lld", (long long)lo, (long long)hi);
  uint64_t range = (uint64_t)hi - (uint64_t)lo + 1;
  if (range == 0) return (int64_t)anv_rand_u64();
  uint64_t x = anv_rand_u64();
  __uint128_t m = (__uint128_t)x * range;
  uint64_t l = (uint64_t)m;
  if (l < range) {
    uint64_t floor_ = (0 - range) % range;
    while (l < floor_) {
      x = anv_rand_u64();
      m = (__uint128_t)x * range;
      l = (uint64_t)m;
    }
  }
  return (int64_t)((uint64_t)lo + (uint64_t)(m >> 64));
}

double anv_rand_float(double lo, double hi) {
  double u = (double)(anv_rand_u64() >> 11) * 0x1.0p-53;
  return lo + (hi - lo) * u;
}

/* ---- input -------------------------------------------------------------- */

static AnvText read_line(void) {
  anv_out_flush();
  AnvSB sb;
  anv_sb_init(&sb, 128);
  char buf[1024];
  bool got = false;
  while (fgets(buf, sizeof buf, stdin)) {
    got = true;
    size_t n = strlen(buf);
    bool end = n > 0 && buf[n - 1] == '\n';
    anv_sb_add(&sb, buf, (int64_t)(end ? n - 1 : n));
    if (end) break;
  }
  if (!got) {
    anv_stdin_eof = true;
    return ANV_TEXT("", 0, true);
  }
  AnvText line = anv_sb_done(&sb);
  int64_t n = ANV_LEN(line);
  while (n > 0 && line.p[n - 1] == '\r') n--;
  return anv_text_make(line.p, n, all_ascii(line.p, n));
}

static void show_prompt(AnvText prompt, bool has_prompt) {
  if (has_prompt) anv_sb_text(&anv_out, prompt);
  anv_out_flush();
  if (anv_editor) {
    /* tells the editor's console to show its input box */
    const char *marker = "\x1b]anvil;ask\x07";
    if (write(2, marker, strlen(marker)) < 0) {}
  }
}

AnvText anv_ask(AnvText prompt, bool has_prompt) {
  show_prompt(prompt, has_prompt);
  return read_line();
}

/* prompt(): a line of input; at the end of input there is no line to return */
AnvText anv_prompt(AnvText prompt, bool has_prompt, int line) {
  show_prompt(prompt, has_prompt);
  AnvText answer = read_line();
  if (anv_stdin_eof && ANV_LEN(answer) == 0) anv_crash(line, "unexpected end of input");
  return answer;
}


/* ---- time --------------------------------------------------------------- */

/* seconds from an arbitrary point; never goes backwards */
static double mono_seconds(void) {
#ifdef _WIN32
  static LARGE_INTEGER freq;
  LARGE_INTEGER now;
  if (!freq.QuadPart) QueryPerformanceFrequency(&freq);
  QueryPerformanceCounter(&now);
  return (double)now.QuadPart / (double)freq.QuadPart;
#else
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (double)now.tv_sec + (double)now.tv_nsec / 1e9;
#endif
}

double anv_time(void) { return mono_seconds() - anv_start; }

void anv_wait(double seconds) {
  anv_out_flush();
  if (!(seconds > 0)) return;
  if (seconds > 1e9) seconds = 1e9;
#ifdef _WIN32
  while (seconds > 0) {
    double part = seconds > 86400 ? 86400 : seconds;
    Sleep((DWORD)(part * 1000.0 + 0.5));
    seconds -= part;
  }
#else
  struct timespec ts;
  ts.tv_sec = (time_t)seconds;
  ts.tv_nsec = (long)((seconds - (double)ts.tv_sec) * 1e9);
  while (nanosleep(&ts, &ts) < 0 && errno == EINTR) {}
#endif
}

/* ---- files and arguments ------------------------------------------------ */

L_s *anv_args(void) {
  L_s *out = anv_Ls_new(anv_argc);
  for (int i = 1; i < anv_argc; i++) {
    int64_t n = (int64_t)strlen(anv_argv[i]);
    anv_Ls_add(out, anv_text_make(anv_argv[i], n, all_ascii(anv_argv[i], n)));
  }
  return out;
}

static char *c_path(AnvText path) {
  char *p = anv_alloc_atomic((size_t)ANV_LEN(path) + 1);
  memcpy(p, path.p, (size_t)ANV_LEN(path));
  p[ANV_LEN(path)] = 0;
  return p;
}

#ifdef _WIN32
/* Windows takes file names as UTF-16; Anvil text is UTF-8 */
static wchar_t *wide(const char *s) {
  int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
  if (n <= 0) return NULL;
  wchar_t *w = anv_alloc_atomic((size_t)n * sizeof(wchar_t));
  MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
  return w;
}
#endif

static FILE *open_file(const char *name, const char *mode) {
#ifdef _WIN32
  wchar_t *wname = wide(name);
  wchar_t *wmode = wide(mode);
  return wname && wmode ? _wfopen(wname, wmode) : NULL;
#else
  return fopen(name, mode);
#endif
}

AnvText anv_read_file(AnvText path, int line) {
  char *name = c_path(path);
  FILE *f = open_file(name, "rb");
  if (!f) anv_crash(line, "cannot open \"%s\": %s", name, strerror(errno));
  AnvSB sb;
  anv_sb_init(&sb, 4096);
  char buf[65536];
  size_t n;
  while ((n = fread(buf, 1, sizeof buf, f)) > 0) anv_sb_add(&sb, buf, (int64_t)n);
  fclose(f);
  sb.ascii = all_ascii(sb.buf, sb.len);
  return anv_sb_done(&sb);
}

void anv_write_file(AnvText path, AnvText content, bool append, int line) {
  char *name = c_path(path);
  FILE *f = open_file(name, append ? "ab" : "wb");
  if (!f) anv_crash(line, "cannot write \"%s\": %s", name, strerror(errno));
  if (fwrite(content.p, 1, (size_t)ANV_LEN(content), f) != (size_t)ANV_LEN(content)) {
    fclose(f);
    anv_crash(line, "cannot write all of \"%s\": %s", name, strerror(errno));
  }
  fclose(f);
}

bool anv_file_exists(AnvText path) {
#ifdef _WIN32
  wchar_t *w = wide(c_path(path));
  return w && GetFileAttributesW(w) != INVALID_FILE_ATTRIBUTES;
#else
  struct stat st;
  return stat(c_path(path), &st) == 0;
#endif
}

/* ---- terminal ----------------------------------------------------------- */

void anv_clear_screen(void) {
  anv_sb_lit(&anv_out, "\x1b[2J\x1b[H");
  anv_out_maybe_flush();
}

void anv_cursor(bool show) {
  anv_cursor_hidden = !show;
  anv_sb_lit(&anv_out, show ? "\x1b[?25h" : "\x1b[?25l");
  anv_out_maybe_flush();
}

void anv_move_cursor(int64_t row, int64_t col) {
  char buf[48];
  int n = snprintf(buf, sizeof buf, "\x1b[%lld;%lldH", (long long)(row < 1 ? 1 : row), (long long)(col < 1 ? 1 : col));
  anv_sb_add(&anv_out, buf, n);
}

int64_t anv_terminal_size(bool width) {
#ifdef _WIN32
  CONSOLE_SCREEN_BUFFER_INFO info;
  if (GetConsoleScreenBufferInfo(GetStdHandle(STD_OUTPUT_HANDLE), &info)) {
    return width ? info.srWindow.Right - info.srWindow.Left + 1 : info.srWindow.Bottom - info.srWindow.Top + 1;
  }
#else
  struct winsize ws;
  if (ioctl(1, TIOCGWINSZ, &ws) == 0 && ws.ws_col > 0) return width ? ws.ws_col : ws.ws_row;
#endif
  const char *env = getenv(width ? "COLUMNS" : "LINES");
  if (env && atoi(env) > 0) return atoi(env);
  return width ? 80 : 24;
}

/* a key from the bytes a terminal sends for it */
static AnvText decode_key(const unsigned char *buf, int n) {
  if (n <= 0) return ANV_TEXT("", 0, true);
  if (buf[0] == 0x1b) {
    if (n >= 3 && (buf[1] == '[' || buf[1] == 'O')) {
      switch (buf[2]) {
        case 'A': return ANV_TEXT("up", 2, true);
        case 'B': return ANV_TEXT("down", 4, true);
        case 'C': return ANV_TEXT("right", 5, true);
        case 'D': return ANV_TEXT("left", 4, true);
      }
    }
    return ANV_TEXT("escape", 6, true);
  }
  if (buf[0] == ' ') return ANV_TEXT("space", 5, true);
  if (buf[0] == '\n' || buf[0] == '\r') return ANV_TEXT("enter", 5, true);
  if (buf[0] == 127 || buf[0] == 8) return ANV_TEXT("backspace", 9, true);
  if (buf[0] == '\t') return ANV_TEXT("tab", 3, true);
  int w = utf8_width(buf[0]);
  if (w > n) w = n;
  char *p = anv_alloc_atomic((size_t)w);
  memcpy(p, buf, (size_t)w);
  return anv_text_make(p, w, w == 1);
}

#ifdef _WIN32
AnvText anv_key_pressed(void) {
  anv_out_flush();
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
  DWORD mode;
  if (GetConsoleMode(in, &mode)) {
    if (!_kbhit()) return ANV_TEXT("", 0, true);
    wint_t c = _getwch();
    if (c == 0 || c == 0xE0) {
      switch (_getwch()) {
        case 72: return ANV_TEXT("up", 2, true);
        case 80: return ANV_TEXT("down", 4, true);
        case 75: return ANV_TEXT("left", 4, true);
        case 77: return ANV_TEXT("right", 5, true);
      }
      return ANV_TEXT("", 0, true);
    }
    if (c == 27) return ANV_TEXT("escape", 6, true);
    wchar_t wc = (wchar_t)c;
    unsigned char buf[8];
    int n = WideCharToMultiByte(CP_UTF8, 0, &wc, 1, (char *)buf, sizeof buf, NULL, NULL);
    return decode_key(buf, n);
  }
  /* a pipe, as in Anvil IDE: read only what is already waiting */
  DWORD waiting = 0;
  if (!PeekNamedPipe(in, NULL, 0, NULL, &waiting, NULL) || waiting == 0) return ANV_TEXT("", 0, true);
  unsigned char buf[16];
  DWORD got = 0;
  if (!ReadFile(in, buf, waiting < sizeof buf ? waiting : (DWORD)sizeof buf, &got, NULL)) return ANV_TEXT("", 0, true);
  return decode_key(buf, (int)got);
}
#else
static void enter_raw_mode(void) {
  if (anv_raw_mode) return;
  if (isatty(0)) {
    if (tcgetattr(0, &anv_saved_termios) == 0) {
      struct termios raw = anv_saved_termios;
      raw.c_lflag &= ~(tcflag_t)(ICANON | ECHO);
      raw.c_cc[VMIN] = 0;
      raw.c_cc[VTIME] = 0;
      tcsetattr(0, TCSANOW, &raw);
      anv_raw_mode = true;
    }
  } else {
    int flags = fcntl(0, F_GETFL, 0);
    if (flags >= 0) fcntl(0, F_SETFL, flags | O_NONBLOCK);
  }
}

AnvText anv_key_pressed(void) {
  anv_out_flush();
  enter_raw_mode();
  unsigned char buf[16];
  ssize_t n = read(0, buf, sizeof buf);
  return decode_key(buf, n > 0 ? (int)n : 0);
}
#endif

/* ---- start and finish --------------------------------------------------- */

static void on_signal(int sig) {
  restore_terminal();
  signal(sig, SIG_DFL);
  raise(sig);
}

/* Deep recursion runs off the end of the stack. That is the program's error,
   not a crash of Anvil's, so it gets a runtime error like any other. Only
   write() and _exit() are used: they are safe inside a signal handler. */
static const char stack_message[] = "stack overflow: the recursion is too deep";

static void report_stack_overflow(void) {
  /* the program's pending output first; written directly, since the overflow
     may have happened inside malloc and free() could then wait forever */
  for (int64_t off = 0; off < anv_out.len;) {
    ssize_t w = write(1, anv_out.buf + off, (size_t)(anv_out.len - off));
    if (w <= 0) break;
    off += w;
  }
  anv_out.len = 0;
  restore_terminal();
  const char *parts[] = {
    anv_editor ? "\x1b]anvil;crash;0\x07" : "",
    anv_color_err ? "\x1b[1;31mruntime error\x1b[0m\x1b[1m: " : "runtime error: ",
    stack_message,
    anv_color_err ? "\x1b[0m\n" : "\n",
  };
  for (int i = 0; i < 4; i++) {
    if (write(2, parts[i], strlen(parts[i])) < 0) {}
  }
  _exit(1);
}

#ifdef _WIN32
static LONG WINAPI on_exception(EXCEPTION_POINTERS *info) {
  if (info->ExceptionRecord->ExceptionCode == EXCEPTION_STACK_OVERFLOW) report_stack_overflow();
  return EXCEPTION_CONTINUE_SEARCH;
}

static void catch_stack_overflow(void) {
  ULONG reserve = 64 * 1024; /* room for the handler once the stack is full */
  SetThreadStackGuarantee(&reserve);
  AddVectoredExceptionHandler(1, on_exception);
}
#else
#include <sys/resource.h>
#ifdef __APPLE__
#include <mach/mach.h>
#endif

static char *stack_top;
static size_t stack_size;

static void on_fault(int sig, siginfo_t *info, void *context) {
  (void)context;
  char *addr = (char *)info->si_addr;
  /* a fault just past the far end of the main stack is a stack overflow */
  if (stack_top && addr < stack_top && (size_t)(stack_top - addr) <= stack_size + (1u << 20)) report_stack_overflow();
  /* anything else is a real crash: the default action happens when the fault repeats */
  signal(sig, SIG_DFL);
}

static void catch_stack_overflow(void) {
  static char alt[64 * 1024];
  char here;
  stack_top = &here;
  struct rlimit rl;
  stack_size = getrlimit(RLIMIT_STACK, &rl) == 0 && rl.rlim_cur != RLIM_INFINITY ? (size_t)rl.rlim_cur : (size_t)1 << 33;
  stack_t ss;
  ss.ss_sp = alt;
  ss.ss_size = sizeof alt;
  ss.ss_flags = 0;
  if (sigaltstack(&ss, NULL) != 0) return;
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_sigaction = on_fault;
  sa.sa_flags = SA_SIGINFO | SA_ONSTACK;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGSEGV, &sa, NULL);
  sigaction(SIGBUS, &sa, NULL);
}
#endif

void anv_init(int argc, char **argv) {
#ifndef ANVIL_NO_GC
  GC_INIT();
#endif
  anv_argc = argc;
  anv_argv = argv;
  anv_start = mono_seconds();
#ifdef _WIN32
  /* the C library's arguments are in the local code page; take them as UTF-8 */
  int wargc = 0;
  LPWSTR *wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
  if (wargv) {
    char **utf8 = anv_alloc((size_t)(wargc + 1) * sizeof(char *));
    for (int i = 0; i < wargc; i++) {
      int n = WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, NULL, 0, NULL, NULL);
      utf8[i] = anv_alloc_atomic((size_t)(n > 0 ? n : 1));
      if (n > 0) WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, utf8[i], n, NULL, NULL);
      else utf8[i][0] = 0;
    }
    utf8[wargc] = NULL;
    anv_argc = wargc;
    anv_argv = utf8;
    LocalFree(wargv);
  }
  /* output as on other systems: UTF-8, \n line ends, and ANSI colours in the console */
  _setmode(_fileno(stdout), _O_BINARY);
  _setmode(_fileno(stderr), _O_BINARY);
  SetConsoleOutputCP(CP_UTF8);
  SetConsoleCP(CP_UTF8);
  for (int k = 0; k < 2; k++) {
    HANDLE h = GetStdHandle(k ? STD_ERROR_HANDLE : STD_OUTPUT_HANDLE);
    DWORD mode;
    if (GetConsoleMode(h, &mode)) SetConsoleMode(h, mode | ENABLE_VIRTUAL_TERMINAL_PROCESSING);
  }
#endif
  anv_out.buf = anv_out_storage;
  anv_out.cap = sizeof anv_out_storage;
  anv_out.len = 0;
  anv_out.ascii = true;
  anv_out.is_out = true;
  const char *editor = getenv("ANVIL_EDITOR");
  anv_editor = editor && *editor && *editor != '0';
  const char *stats = getenv("ANVIL_STATS");
  anv_stats = stats && *stats && *stats != '0';
  anv_line_buffered = isatty(1) || anv_editor || getenv("ANVIL_STREAM");
  bool no_color = getenv("NO_COLOR") != NULL;
  anv_color_out = !no_color && (isatty(1) || anv_editor);
  anv_color_err = !no_color && (isatty(2) || anv_editor);
  uint64_t seed = (uint64_t)(anv_start * 1e9) ^ ((uint64_t)time(NULL) << 20) ^ ((uint64_t)getpid() << 40);
#ifndef _WIN32
  int fd = open("/dev/urandom", O_RDONLY);
  if (fd >= 0) {
    if (read(fd, &seed, sizeof seed) < 0) {}
    close(fd);
  }
#endif
  anv_seed_random((int64_t)seed);
  signal(SIGINT, on_signal);
  signal(SIGTERM, on_signal);
  catch_stack_overflow();
#ifdef SIGPIPE
  signal(SIGPIPE, SIG_DFL);
#endif
}

/* ANVIL_STATS (Anvil IDE's run options): peak memory, the garbage-collected heap
   and CPU time, as a marker on stderr: \033]anvil;stats;PEAK;HEAP;SECONDS\007 */
static void report_stats(void) {
  if (!anv_stats) return;
  long long peak = 0;
  double cpu = 0;
#ifdef _WIN32
  PROCESS_MEMORY_COUNTERS pmc;
  if (K32GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof pmc)) peak = (long long)pmc.PeakWorkingSetSize;
  FILETIME created, ended, kernel, user;
  if (GetProcessTimes(GetCurrentProcess(), &created, &ended, &kernel, &user)) {
    ULARGE_INTEGER k, u;
    k.LowPart = kernel.dwLowDateTime;
    k.HighPart = kernel.dwHighDateTime;
    u.LowPart = user.dwLowDateTime;
    u.HighPart = user.dwHighDateTime;
    cpu = (double)(k.QuadPart + u.QuadPart) / 1e7;
  }
#else
  struct rusage ru;
  if (getrusage(RUSAGE_SELF, &ru) == 0) {
    cpu = (double)ru.ru_utime.tv_sec + ru.ru_utime.tv_usec / 1e6 + (double)ru.ru_stime.tv_sec + ru.ru_stime.tv_usec / 1e6;
#ifdef __APPLE__
    peak = (long long)ru.ru_maxrss; /* bytes */
#else
    peak = (long long)ru.ru_maxrss * 1024; /* kilobytes */
#endif
  }
  /* ru_maxrss also counts the process this one was started from (before exec);
     these counters start at exec */
#if defined(__linux__)
  FILE *status = fopen("/proc/self/status", "r");
  if (status) {
    char row[256];
    while (fgets(row, sizeof row, status)) {
      if (strncmp(row, "VmHWM:", 6) == 0) {
        peak = atoll(row + 6) * 1024;
        break;
      }
    }
    fclose(status);
  }
#elif defined(__APPLE__) && defined(TASK_VM_INFO_REV2_COUNT)
  task_vm_info_data_t vm;
  mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
  if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&vm, &count) == KERN_SUCCESS && count >= TASK_VM_INFO_REV2_COUNT) peak = (long long)vm.ledger_phys_footprint_peak;
#endif
#endif
  long long heap = 0;
#ifndef ANVIL_NO_GC
  heap = (long long)GC_get_heap_size();
#endif
  char buf[160];
  int n = snprintf(buf, sizeof buf, "\033]anvil;stats;%lld;%lld;%.4f\007", peak, heap, cpu);
  if (n > 0 && write(2, buf, (size_t)n) < 0) {}
}

void anv_exit(int code) {
  anv_out_flush();
  restore_terminal();
  report_stats();
  fflush(stderr);
  _exit(code);
}

/* ---- C strings, parsing, processes, time (used by extern calls and the standard library) ---- */

const char *anv_cstr(AnvText t) {
  int64_t n = ANV_LEN(t);
  char *p = anv_alloc_atomic((size_t)n + 1);
  memcpy(p, t.p, (size_t)n);
  p[n] = 0;
  return p;
}

AnvText anv_text_from_cstr(const char *s) {
  if (!s) return ANV_TEXT("", 0, true);
  int64_t n = (int64_t)strlen(s);
  char *p = anv_alloc_atomic((size_t)(n ? n : 1));
  memcpy(p, s, (size_t)n);
  return anv_text_make(p, n, all_ascii(p, n));
}

bool anv_parse_int(AnvText t, int64_t *out) { return parse_int(t, out); }
bool anv_parse_float(AnvText t, double *out) { return parse_float(t, out); }

AnvText anv_shell(AnvText cmd, int line) {
  anv_out_flush();
#ifdef _WIN32
  FILE *f = _popen(anv_cstr(cmd), "rb");
#else
  FILE *f = popen(anv_cstr(cmd), "r");
#endif
  if (!f) anv_crash(line, "cannot run the command: %s", strerror(errno));
  AnvSB sb;
  anv_sb_init(&sb, 256);
  char buf[4096];
  size_t n;
  while ((n = fread(buf, 1, sizeof buf, f)) > 0) anv_sb_add(&sb, buf, (int64_t)n);
#ifdef _WIN32
  _pclose(f);
#else
  pclose(f);
#endif
  AnvText out = anv_sb_done(&sb);
  return anv_text_make(out.p, ANV_LEN(out), all_ascii(out.p, ANV_LEN(out)));
}

double anv_now(void) {
#ifdef _WIN32
  FILETIME ft;
  GetSystemTimePreciseAsFileTime(&ft);
  uint64_t t = ((uint64_t)ft.dwHighDateTime << 32) | ft.dwLowDateTime; /* 100 ns steps since 1601 */
  return (double)(t - 116444736000000000ULL) / 1e7;
#else
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
#endif
}

AnvText anv_format_time(double t, AnvText fmt) {
  time_t secs = (time_t)t;
  struct tm tm;
#ifdef _WIN32
  localtime_s(&tm, &secs);
#else
  localtime_r(&secs, &tm);
#endif
  char buf[512];
  size_t n = strftime(buf, sizeof buf, anv_cstr(fmt), &tm);
  return anv_text_from_cstr(n ? buf : "");
}

L_s *anv_input_lines(void) {
  L_s *out = anv_Ls_new(16);
  for (;;) {
    AnvText line = read_line();
    if (anv_stdin_eof && ANV_LEN(line) == 0) break;
    anv_Ls_add(out, line);
    if (anv_stdin_eof) break;
  }
  return out;
}
