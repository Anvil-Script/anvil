# Changes

## Unreleased

Anvil IDE gets the tools of a developer suite.

- **Names.**
  - F12 or Ctrl+click goes to where a name is declared, in any file of the project.
  - Shift+F12 lists every place that names it, and F2 renames it everywhere. A rename is first checked: if it would add errors, it asks.
  - The name under the cursor is marked wherever it appears.
- **Search.**
  - Find and replace in every file of the folder (Ctrl+Shift+F), with case, whole word and regular expressions.
  - Find and replace in the open file (Ctrl+F, Ctrl+H).
  - Go to line (Ctrl+G).
- **Commands and settings.** A command palette (Ctrl+Shift+P) lists every command with its shortcut. Settings (Ctrl+,) has format on save and saving used files before a run.
- **Source control.** Changes and staged changes, diffs, commits, branches, fetch, pull and push, and history. Changed lines are marked in the gutter and in the file tree.
- **Debugger.**
  - Breakpoints (click a line number, or F9) and stepping (F5, F10, F11, Shift+F11).
  - Variables, with lists, records and maps that open up, and the call stack.
  - A runtime error stops the program where it happened.
- **Tests.** A Tests view runs every test block, one file's or a single test. A failing test no longer hides the ones after it.
- **Terminal.** Shells in the project folder (Ctrl+\`), in a real pseudo-terminal on Linux and macOS.
- **Run options.** Arguments, input from a file, release and unchecked builds, and the time and memory a run used.
- **Runtime.** `ANVIL_STATS` makes a program report its CPU time and peak memory, and `ANVIL_TEST_FROM` and `ANVIL_TEST_ONLY` pick the tests that run.
- **Fixes.**
  - Ctrl+Enter in the commit box commits without also running the program.
  - Used files are named with `/` in error reports on Windows.

## 0.1.0010

Versions are now numbered 0.1.NNNN. The last part goes up with every small or medium update; the middle number goes up for large ones. 0.1.0010 comes after 0.4.0.

- **Playground.** Programs can be written and run on the website, with no install: https://anvil-script.github.io/anvil/play/. Mistakes are shown while typing, `prompt()` asks for input below the output, and Share puts the program in a link.
- **JavaScript backend.** The playground compiles programs to JavaScript (`src/jsgen.js`, `src/jsruntime.js`). Programs print the same text and stop with the same errors as native builds; `node tests/js.js` runs the test suite this way.
- **Stack overflow.** Deep recursion stops with `runtime error: stack overflow: the recursion is too deep` instead of a crash report that blamed Anvil.
- **Floats.** A `-0.0` literal keeps its sign, and the smallest floats (subnormals such as `5e-324`) print in their shortest form.
- **Anvil IDE: projects and tabs.**
  - A Files view shows the project folder: create, rename, move and delete files in place.
  - Open files have tabs, remembered for each folder.
  - Quick Open (Ctrl+P) opens any file in the folder; text files such as `anvil.toml` open in the code view.
  - `anvil edit folder` opens a folder.
  - Files changed on disk are reloaded.
- **Anvil IDE: `use`.** Checking while typing reads the files a program uses, so `use` no longer shows false errors; problems in those files are listed with their file name. Programs that use packages now run from the IDE.
- **Anvil IDE: shortcuts.**
  - Format is Shift+Alt+F.
  - Go to a function in the file is Ctrl+Shift+O.
  - Close a tab with Alt+W.
- **Fixes.** Save As in Anvil IDE failed after writing the file.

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
