# Software included in the Anvil downloads

Anvil is licensed under the Apache License 2.0 (`LICENSE`, `NOTICE`). The macOS and Windows downloads also include the software below. Each component keeps its own license, and that license is included with it in the download.

| Component | Included in | License | Where its license is |
|---|---|---|---|
| [Node.js](https://nodejs.org) 22 | macOS, Windows | MIT, with the licenses of its dependencies | `node/LICENSE` |
| [Boehm-Demers-Weiser garbage collector](https://github.com/ivmai/bdwgc) 8.2 | macOS, Windows | MIT-style | `anvil/vendor/gc/LICENSE` |
| [LLVM-MinGW](https://github.com/mstorsjo/llvm-mingw) (Clang, LLD, mingw-w64) | Windows | Apache 2.0 with LLVM exceptions (LLVM); ZPL and others (mingw-w64) | `toolchain/LICENSE.TXT` and the files under `toolchain/` |
| [Anthropic TypeScript SDK](https://github.com/anthropics/anthropic-sdk-typescript) | Linux, macOS, Windows | MIT | `anvil/node_modules/@anthropic-ai/sdk/LICENSE` |
| [xterm.js](https://xtermjs.org) 6 and its fit addon (the terminal panel) | Linux, macOS, Windows | MIT | `anvil/node_modules/@xterm/xterm/LICENSE` |
| [Inter](https://rsms.me/inter/) and [JetBrains Mono](https://www.jetbrains.com/lp/mono/) fonts | all | SIL Open Font License 1.1 | `anvil/editor/fonts/` |

The macOS download relies on Apple's Command Line Tools for its C compiler; they are not included.
