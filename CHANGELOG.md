# Changes

## 0.1.0010

Versions are now numbered 0.1.NNNN. The last part goes up with every small or medium update; the middle number goes up for large ones. 0.1.0010 comes after 0.4.0.

- **Playground.** Programs can be written and run on the website, with no install: https://anvil-script.github.io/anvil/play/. Mistakes are shown while typing, `prompt()` asks for input below the output, and Share puts the program in a link.
- **JavaScript backend.** The playground compiles programs to JavaScript (`src/jsgen.js`, `src/jsruntime.js`). Programs print the same text and stop with the same errors as native builds; `node tests/js.js` runs the test suite this way.
- **Stack overflow.** Deep recursion stops with `runtime error: stack overflow: the recursion is too deep` instead of a crash report that blamed Anvil.
- **Floats.** A `-0.0` literal keeps its sign, and the smallest floats (subnormals such as `5e-324`) print in their shortest form.

## 0.4.0

Anvil runs on macOS and Windows.

- **macOS.** `anvil-macos-universal.dmg` holds Anvil IDE for Apple silicon and Intel Macs on macOS 11 or later. Node.js is included; the C compiler is Apple's Command Line Tools.
- **Windows.** `anvil-windows-x86_64-setup.exe` installs Anvil and Anvil IDE for the current user, with Node.js and a C compiler (LLVM-MinGW) included. It adds `anvil` to PATH and opens `.anvil` files in Anvil IDE.
- **Updates.** The updater replaces the macOS app after checking its signature, and runs the Windows installer silently.
- **Garbage collector.** The macOS and Windows downloads include their own build of the Boehm garbage collector.
- **Line endings.** Source files with Windows line ends (`\r\n`) work like any other.
- **Tests.** The test suite runs on Linux, macOS and Windows for every change.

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
