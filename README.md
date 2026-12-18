# Anvil

Anvil is a statically typed programming language that reads like Python and
compiles to native code through C. Types are inferred and checked before the
program runs, so mistakes are reported with the line and a suggested fix.

```anvil
type Item
    name: str
    price: float
    qty: int = 1

    fn total(self) -> float = self.price * self.qty

let cart = [Item("pen", 1.5, qty: 4), Item("notebook", 3.25)]
let total = cart |> map(.total()) |> sum
print("{cart.len} items, total {total:.2}")
```

The full language is described in [docs/guide.md](docs/guide.md). Website: https://anvil-script.github.io/anvil/

To try Anvil without installing it, use the [playground](https://anvil-script.github.io/anvil/play/): it compiles programs to JavaScript and runs them in the browser.

## Speed

These benchmarks were run on an Intel i5-8265U; [bench/results.md](bench/results.md) has all of them.

| Program | Anvil | Anvil (checked) | C / C++ | Rust | Python 3 |
|---|---:|---:|---:|---:|---:|
| log analysis | 188 ms | 206 ms | 225 ms | 271 ms | 1171 ms |
| physics simulation | 18 ms | 23 ms | 22 ms | 17 ms | 2153 ms |
| mandelbrot | 40 ms | 41 ms | 41 ms | 42 ms | 4791 ms |

- `Anvil` is built with `--unchecked`, without safety checks, like the C programs.
- `Anvil (checked)` is the default build, which keeps the bounds, overflow, `none` and division checks.

## Install

Downloads for Linux, macOS and Windows are on the
[website](https://anvil-script.github.io/anvil/#download) and on the
[latest release](https://github.com/Anvil-Script/anvil/releases/latest).

| System | Download | Install | Needs |
|---|---|---|---|
| Linux, x86-64 | `anvil-linux-x86_64.tar.gz` | `tar -xzf anvil-linux-x86_64.tar.gz && cd anvil-*/ && ./install.sh` | Node.js 20 or newer, gcc or clang; GTK 4 and WebKitGTK 6.0 for the desktop window |
| macOS 11 or later, Apple silicon and Intel | `anvil-macos-universal.dmg` | open it and drag Anvil IDE into Applications | Apple's Command Line Tools (`xcode-select --install`) |
| Windows 10 or 11, x86-64 | `anvil-windows-x86_64-setup.exe` | run it; no administrator rights needed | Microsoft Edge; Node.js and a C compiler are included |

Anvil IDE tells you when a new release is out and installs it when you click
Update. From a terminal, run `anvil upgrade`. Every download is checked against
the release's SHA-256 checksums before it is installed.

`anvil-lang.tar.gz` is the language alone, without Anvil IDE, for Linux and
macOS. It needs Node.js and a C compiler.

On Linux the Boehm garbage collector is optional (`gc` on Arch, `libgc-dev` on
Debian and Ubuntu); the macOS and Windows downloads include their own copy.

**From source.**

```sh
git clone https://github.com/Anvil-Script/anvil.git
cd anvil
npm install           # only needed for the agents in Anvil IDE
./install.sh          # links this folder's bin/anvil into ~/.local/bin
```

A git checkout updates with `git pull`. The tests run with `node tests/run.js`.

## Releases

Pushing a version tag builds the downloads for all three systems and
publishes them. [docs/releasing.md](docs/releasing.md) has the steps, and
explains how to sign and notarize the macOS app.

## Use

| Command | What it does |
|---|---|
| `anvil run file.anvil` | compile and run |
| `anvil build file.anvil [--release \| --unchecked]` | write a standalone program; `--unchecked` also removes the safety checks |
| `anvil check file.anvil` | report mistakes without running |
| `anvil test file.anvil` | run the `test` blocks |
| `anvil fmt file.anvil` | format the code |
| `anvil edit [file.anvil]` | open the editor |
| `anvil init name` | start a project with an `anvil.toml` |
| `anvil add owner/repo` | add a package from a git repository |
| `anvil lsp` | the language server, for other editors |
| `anvil upgrade` | update Anvil to the newest release |

Programs can call C libraries directly: see the C libraries section of the
guide.

## Anvil IDE

`anvil edit` opens Anvil IDE, the editor for the language. `desktop/build.sh` builds it as a
native desktop app (GTK 4 and WebKitGTK).

- The program is shown as a node graph and as code, side by side, and an
  edit in either view updates the other.
- Every panel can be hidden, and the layout is remembered.

The editor has AI agents (Ctrl+I) that can explain, review and change the
open program.

- They run on Claude Opus 5.5 through your own Claude API account.
- To sign in, run `ant auth login` (the Claude command line) or set
  `ANTHROPIC_API_KEY`, then start the editor.
- **Manage agents** edits each agent's instructions and effort level.

VS Code, Neovim, Vim, Helix, Emacs and other editors are covered in
[docs/editors.md](docs/editors.md).

## License

Anvil is open source under the [Apache License 2.0](LICENSE). It was created
by Ionescu Teofil-Mihai. Anyone who distributes Anvil or a work based on it
must keep the [NOTICE](NOTICE) file, which credits the author.
