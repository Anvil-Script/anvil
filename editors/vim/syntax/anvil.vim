" Vim syntax file for Anvil
if exists('b:current_syntax')
  finish
endif

syn keyword anvilKeyword fn let var type enum match if else then for in while loop break continue return test use extern assert
syn keyword anvilOperatorWord and or not is as by
syn keyword anvilConstant true false none PI TAU E INF
syn keyword anvilSelf self
syn keyword anvilPrimitive int float bool str cptr
syn match anvilCType "\<c_[a-z0-9]\+\>"
syn match anvilTypeName "\<[A-Z][A-Za-z0-9_]*\>"
syn match anvilFunction "\<[a-z_][A-Za-z0-9_]*\ze\s*("
syn match anvilNumber "\<\d[0-9_]*\(\.\d[0-9_]*\)\=\([eE][+-]\=\d\+\)\=\>"
syn match anvilNumber "\<0[xX][0-9A-Fa-f_]\+\>"
syn match anvilNumber "\<0[bB][01_]\+\>"
syn match anvilOperator "|>\|=>\|->\|\.\.=\=\|??"
syn match anvilComment "--.*$" contains=@Spell
syn match anvilEscape "\\u{[0-9A-Fa-f]\+}\|\\[nrt0e\\\"{}]\|{{\|}}" contained
syn region anvilInterp matchgroup=anvilInterpDelim start="{" end="}" contained contains=TOP
syn region anvilString start=+"+ skip=+\\"+ end=+"+ oneline contains=anvilEscape,anvilInterp
syn region anvilString start=+"""+ end=+"""+ contains=anvilEscape,anvilInterp

hi def link anvilKeyword Keyword
hi def link anvilOperatorWord Operator
hi def link anvilOperator Operator
hi def link anvilConstant Constant
hi def link anvilSelf Identifier
hi def link anvilPrimitive Type
hi def link anvilCType Type
hi def link anvilTypeName Type
hi def link anvilFunction Function
hi def link anvilNumber Number
hi def link anvilComment Comment
hi def link anvilString String
hi def link anvilEscape SpecialChar
hi def link anvilInterpDelim Delimiter

let b:current_syntax = 'anvil'
