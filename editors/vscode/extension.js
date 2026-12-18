// Anvil for VS Code (and VSCodium, Code - OSS): a small Language Server
// Protocol client for `anvil lsp`, written without dependencies so the
// extension installs by copying this folder.

const vscode = require('vscode');
const { spawn } = require('child_process');

let server = null;
let diagnostics = null;
let nextId = 0;
const pending = new Map();
let buffer = Buffer.alloc(0);

function anvilCommand() {
  const configured = vscode.workspace.getConfiguration('anvil').get('path') || 'anvil';
  if (configured !== 'anvil') return configured;
  // desktop launchers often start VS Code without ~/.local/bin on PATH
  const local = require('path').join(require('os').homedir(), '.local', 'bin', 'anvil');
  const onPath = (process.env.PATH || '').split(require('path').delimiter).some((d) => require('fs').existsSync(require('path').join(d, 'anvil')));
  return !onPath && require('fs').existsSync(local) ? local : 'anvil';
}

function write(msg) {
  if (!server) return;
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }), 'utf8');
  server.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  server.stdin.write(body);
}

function request(method, params) {
  if (!server) return Promise.resolve(null);
  const id = ++nextId;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    write({ id, method, params });
  });
}

const notify = (method, params) => write({ method, params });

const toRange = (r) => new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character);
const docParams = (doc) => ({ textDocument: { uri: doc.uri.toString() } });
const posParams = (doc, pos) => ({ ...docParams(doc), position: { line: pos.line, character: pos.character } });

function onMessage(msg) {
  if (msg.id !== undefined && pending.has(msg.id)) {
    pending.get(msg.id)(msg.error ? null : msg.result);
    pending.delete(msg.id);
    return;
  }
  if (msg.method === 'textDocument/publishDiagnostics') {
    const uri = vscode.Uri.parse(msg.params.uri);
    diagnostics.set(uri, msg.params.diagnostics.map((d) => {
      const item = new vscode.Diagnostic(toRange(d.range), d.message, d.severity === 2 ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error);
      item.source = 'anvil';
      return item;
    }));
  }
}

function start(context) {
  stop();
  buffer = Buffer.alloc(0);
  const cwd = vscode.workspace.workspaceFolders ? vscode.workspace.workspaceFolders[0].uri.fsPath : undefined;
  server = spawn(anvilCommand(), ['lsp'], { cwd });
  server.on('error', (error) => {
    vscode.window.showErrorMessage(`Anvil: cannot start \`${anvilCommand()} lsp\` (${error.message}). Set "anvil.path" to the anvil command.`);
    server = null;
  });
  server.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const m = /Content-Length: *(\d+)/i.exec(buffer.slice(0, end).toString('ascii'));
      const len = m ? Number(m[1]) : 0;
      if (buffer.length < end + 4 + len) return;
      const body = buffer.slice(end + 4, end + 4 + len).toString('utf8');
      buffer = buffer.slice(end + 4 + len);
      try {
        onMessage(JSON.parse(body));
      } catch {
        // a malformed message is skipped
      }
    }
  });
  request('initialize', { processId: process.pid, rootUri: cwd ? vscode.Uri.file(cwd).toString() : null, capabilities: {} }).then(() => {
    notify('initialized', {});
    for (const doc of vscode.workspace.textDocuments) open(doc);
  });
}

function stop() {
  if (server) {
    try {
      write({ id: ++nextId, method: 'shutdown' });
      notify('exit');
    } catch {
      // already gone
    }
    server.kill();
    server = null;
  }
  for (const resolve of pending.values()) resolve(null);
  pending.clear();
}

function open(doc) {
  if (doc.languageId !== 'anvil') return;
  notify('textDocument/didOpen', { textDocument: { uri: doc.uri.toString(), languageId: 'anvil', version: doc.version, text: doc.getText() } });
}

function runFile() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.languageId !== 'anvil') return;
  editor.document.save().then(() => {
    const terminal = vscode.window.terminals.find((t) => t.name === 'Anvil') || vscode.window.createTerminal('Anvil');
    terminal.show(true);
    terminal.sendText(`${anvilCommand()} run "${editor.document.uri.fsPath}"`);
  });
}

function activate(context) {
  diagnostics = vscode.languages.createDiagnosticCollection('anvil');
  const selector = { language: 'anvil' };
  context.subscriptions.push(
    diagnostics,
    vscode.workspace.onDidOpenTextDocument(open),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.languageId !== 'anvil') return;
      notify('textDocument/didChange', { textDocument: { uri: e.document.uri.toString(), version: e.document.version }, contentChanges: [{ text: e.document.getText() }] });
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => doc.languageId === 'anvil' && notify('textDocument/didSave', docParams(doc))),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.languageId !== 'anvil') return;
      notify('textDocument/didClose', docParams(doc));
      diagnostics.delete(doc.uri);
    }),
    vscode.languages.registerHoverProvider(selector, {
      provideHover: async (doc, pos) => {
        const r = await request('textDocument/hover', posParams(doc, pos));
        return r && r.contents ? new vscode.Hover(new vscode.MarkdownString(r.contents.value)) : null;
      },
    }),
    vscode.languages.registerDefinitionProvider(selector, {
      provideDefinition: async (doc, pos) => {
        const r = await request('textDocument/definition', posParams(doc, pos));
        return r ? new vscode.Location(vscode.Uri.parse(r.uri), toRange(r.range)) : null;
      },
    }),
    vscode.languages.registerCompletionItemProvider(selector, {
      provideCompletionItems: async (doc, pos) => {
        const items = (await request('textDocument/completion', posParams(doc, pos))) || [];
        return items.map((c) => {
          const item = new vscode.CompletionItem(c.label, Math.max(0, (c.kind || 1) - 1));
          item.detail = c.detail;
          return item;
        });
      },
    }, '.'),
    vscode.languages.registerDocumentFormattingEditProvider(selector, {
      provideDocumentFormattingEdits: async (doc) => {
        const edits = (await request('textDocument/formatting', docParams(doc))) || [];
        return edits.map((e) => vscode.TextEdit.replace(toRange(e.range), e.newText));
      },
    }),
    vscode.languages.registerDocumentSymbolProvider(selector, {
      provideDocumentSymbols: async (doc) => {
        const convert = (s) => {
          const sym = new vscode.DocumentSymbol(s.name, '', Math.max(0, s.kind - 1), toRange(s.range), toRange(s.selectionRange));
          sym.children = (s.children || []).map(convert);
          return sym;
        };
        return ((await request('textDocument/documentSymbol', docParams(doc))) || []).map(convert);
      },
    }),
    vscode.commands.registerCommand('anvil.run', runFile),
    vscode.commands.registerCommand('anvil.openEditor', () => {
      const editor = vscode.window.activeTextEditor;
      const file = editor && editor.document.languageId === 'anvil' ? ` "${editor.document.uri.fsPath}"` : '';
      const terminal = vscode.window.createTerminal('Anvil editor');
      terminal.sendText(`${anvilCommand()} edit${file}`);
    }),
    vscode.commands.registerCommand('anvil.restartServer', () => start(context)),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('anvil.path') && start(context)),
  );
  start(context);
}

function deactivate() {
  stop();
}

module.exports = { activate, deactivate };
