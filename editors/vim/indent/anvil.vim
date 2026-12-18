" Indentation for Anvil: one level after a line that opens a block
if exists('b:did_indent')
  finish
endif
let b:did_indent = 1
setlocal indentexpr=AnvilIndent() indentkeys+=0=else
let b:undo_indent = 'setlocal indentexpr< indentkeys<'

function! AnvilIndent() abort
  let prev = prevnonblank(v:lnum - 1)
  if prev == 0
    return 0
  endif
  let code = substitute(getline(prev), '--.*$', '', '')
  let ind = indent(prev)
  let opens = code =~# '^\s*\(fn\|if\|else\|for\|while\|loop\|match\|type\|enum\|test\|extern\)\>' && code !~# '=\s*\S' && code !~# '\<then\>'
  if opens || code =~# '=>\s*$' || (code =~# '\<match\s\+\S' && code !~# '=>')
    let ind += shiftwidth()
  elseif code =~# '^\s*\(return\|break\|continue\)\>'
    let ind -= shiftwidth()
  endif
  if getline(v:lnum) =~# '^\s*else\>'
    let ind -= shiftwidth()
  endif
  return max([0, ind])
endfunction
