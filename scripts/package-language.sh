#!/bin/sh
# Builds the standalone language download: the compiler, command line,
# runtime, language server, editor plugins, docs, examples and tests,
# without the graph editor, the desktop app or the agents. It needs
# nothing but Node.js and a C compiler.
#
# Usage: scripts/package-language.sh   -> build/anvil-lang-<version>.tar.gz
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
version=$(node -p "require('$root/package.json').version")
name="anvil-lang-$version"
out="$root/build"
stage="$out/$name"

rm -rf "$stage"
mkdir -p "$stage/src" "$stage/tests" "$stage/editors" "$stage/docs"

# every source file except the editor's server and its agents
for f in "$root"/src/*.js; do
  case "$(basename "$f")" in
    server.js|agent.js) ;;
    *) cp "$f" "$stage/src/" ;;
  esac
done
cp -r "$root/bin" "$root/runtime" "$root/examples" "$stage/"
rm -f "$stage/bin/anvil-app" "$stage/bin/anvil-desktop"
cp -r "$root/tests/programs" "$root/tests/errors" "$root/tests/crashes" "$root/tests/run.js" "$stage/tests/"
cp -r "$root/editors/vim" "$stage/editors/"
mkdir -p "$stage/editors/vscode"
for f in package.json extension.js language-configuration.json build-vsix.py; do cp "$root/editors/vscode/$f" "$stage/editors/vscode/"; done
cp -r "$root/editors/vscode/syntaxes" "$stage/editors/vscode/"
cp "$root/docs/guide.md" "$root/docs/editors.md" "$stage/docs/"
cp "$root/LICENSE" "$root/install.sh" "$stage/"
# the fonts named in NOTICE belong to the editor, which is not included
sed '/third-party fonts/,$d' "$root/NOTICE" | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}' > "$stage/NOTICE"

# no dependencies: the language itself needs only Node.js
node -e '
  const fs = require("fs");
  const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  delete p.dependencies;
  p.description = "Anvil: a readable, statically typed language that compiles to native code through C. The language and tools, without the graph editor.";
  fs.writeFileSync(process.argv[2], JSON.stringify(p, null, 2) + "\n");
' "$root/package.json" "$stage/package.json"

cat > "$stage/README.md" <<EOF
# Anvil $version

Anvil is a statically typed programming language that reads like Python and
compiles to native code through C. This download has the language and its
tools: the compiler, the \`anvil\` command, the runtime, the language server
and editor support. The graph editor is part of the full Anvil repository.

## Install

Requirements:

- Node.js 20 or newer;
- a C compiler (gcc or clang);
- optionally, the Boehm garbage collector (\`gc\` on Arch, \`libgc-dev\` on Debian and Ubuntu).

\`\`\`sh
./install.sh          # links bin/anvil into ~/.local/bin
anvil run examples/hello.anvil
node tests/run.js     # checks this installation
\`\`\`

## Learn

- [docs/guide.md](docs/guide.md): the language
- [docs/editors.md](docs/editors.md): VS Code, Neovim, Vim, Helix, Emacs and others

## License

Anvil is open source under the Apache License 2.0 ([LICENSE](LICENSE)). It was
created by Ionescu Teofil-Mihai. Anyone who distributes Anvil or a work based
on it must keep the [NOTICE](NOTICE) file, which credits the author.
EOF

tar -C "$out" -czf "$out/$name.tar.gz" "$name"
rm -rf "$stage"
printf '%s\n' "$out/$name.tar.gz"
