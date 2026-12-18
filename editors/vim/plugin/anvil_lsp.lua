-- Neovim: start `anvil lsp` for Anvil files (Vim ignores this file).
vim.api.nvim_create_autocmd('FileType', {
  pattern = 'anvil',
  callback = function(args)
    local root
    if vim.fs.root then
      root = vim.fs.root(args.buf, { 'anvil.toml', '.git' })
    end
    vim.lsp.start({
      name = 'anvil',
      cmd = { vim.g.anvil_command or 'anvil', 'lsp' },
      root_dir = root or vim.fn.getcwd(),
    })
  end,
})
