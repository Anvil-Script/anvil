# Changes

## 0.3.0

The first release with downloads.

- **Downloads and updates.** Anvil IDE for Linux comes as a download on the website and on GitHub Releases. `install.sh` installs it with a launcher entry. Anvil IDE checks for new releases, and `anvil upgrade` installs them, verified against their SHA-256 checksums.
- **Faster safety checks.** Default builds use `-O3`. Overflow checks with a constant operand are now a range check, so the arithmetic itself stays fast. With every check on, the benchmarks are at most 1.3x slower than `--unchecked`.
- **`--unchecked` builds.** These remove the bounds, overflow, `none` and division checks.
- **Floats follow IEEE 754.** `1.0 / 0.0` is `inf`, and `sqrt(-1.0)` is `nan`. Whole-number division by zero is still an error.
- **Anvil IDE.**
  - Optional AI agents (Ctrl+I).
  - Full screen (F11).
  - The editor is now named Anvil IDE.
- **Benchmarks.** New everyday benchmarks: log analysis, a sales report and a physics simulation.
