# Editor support

Anvil ships a language server, `anvil lsp`. Any editor that speaks the
Language Server Protocol gets:

- errors and warnings as you type,
- types on hover,
- go to definition,
- completion (fields and methods after `.`),
- formatting,
- an outline of the file.

The `anvil` command must be on your `PATH`. Check with `anvil version`.

## VS Code, VSCodium, Code - OSS

The extension is in `editors/vscode`. It adds colours, indentation and
comment rules, connects to the language server, and has a **Run** button
in the editor title bar.

```sh
python3 editors/vscode/build-vsix.py
code --install-extension editors/vscode/dist/anvil-lang-0.2.0.vsix
```

Use `codium` or `code-oss` in place of `code` for those editors. If `anvil`
is not on the editor's `PATH`, set **Anvil: Path** in the settings.

## Neovim and Vim

`editors/vim` is a plugin folder. It contains file detection, syntax,
indentation and comment settings. In Neovim it also starts the language
server.

```sh
# Neovim
mkdir -p ~/.config/nvim/pack/anvil/start
ln -s "$PWD/editors/vim" ~/.config/nvim/pack/anvil/start/anvil
# Vim
mkdir -p ~/.vim/pack/anvil/start
ln -s "$PWD/editors/vim" ~/.vim/pack/anvil/start/anvil
```

In Neovim, set `vim.g.anvil_command` if `anvil` is not on your `PATH`.

## Helix

Add this to `~/.config/helix/languages.toml`:

```toml
[language-server.anvil]
command = "anvil"
args = ["lsp"]

[[language]]
name = "anvil"
scope = "source.anvil"
file-types = ["anvil"]
comment-token = "--"
indent = { tab-width = 4, unit = "    " }
language-servers = ["anvil"]
```

Helix colours code with tree-sitter grammars, and Anvil does not have one
yet. The language server works without it.

## Emacs

```elisp
(define-derived-mode anvil-mode prog-mode "Anvil"
  (setq-local comment-start "-- ")
  (setq-local indent-tabs-mode nil)
  (setq-local tab-width 4))
(add-to-list 'auto-mode-alist '("\\.anvil\\'" . anvil-mode))
(with-eval-after-load 'eglot
  (add-to-list 'eglot-server-programs '(anvil-mode "anvil" "lsp")))
```

Then run `M-x eglot` in an Anvil file.

## JetBrains IDEs (IntelliJ, PyCharm, CLion, ...)

1. **Colours.** Go to *Settings → Editor → TextMate Bundles → +* and select
   the `editors/vscode` folder. JetBrains IDEs read VS Code grammars.
2. **Language server.** Install the free *LSP4IJ* plugin. Add a server with
   command `anvil lsp`, then map `*.anvil` files to it.

## Sublime Text

Install the *LSP* package. Under *Preferences → Package Settings → LSP →
Settings*, add:

```json
{
  "clients": {
    "anvil": {
      "enabled": true,
      "command": ["anvil", "lsp"],
      "selector": "source.anvil"
    }
  }
}
```

## Kate

Under *Settings → Configure Kate → LSP Client → User Server Settings*, add:

```json
{
  "servers": {
    "anvil": {
      "command": ["anvil", "lsp"],
      "highlightingModeRegex": "^Anvil$"
    }
  }
}
```

## Zed

Zed extensions need a tree-sitter grammar for the language, and Anvil
does not have one yet. Until then, open `.anvil` files as plain text.
