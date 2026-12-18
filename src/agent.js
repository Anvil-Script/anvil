// AI agents in the editor. Each agent is a role (instructions) over Claude;
// it works on the program open in the editor through tools that read, edit,
// check and run it. The loop runs here, in the local server, so edits land
// in the editor as one undoable change.

import Anthropic from '@anthropic-ai/sdk';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { dirname, resolve, basename } from 'node:path';
import { compile } from './compiler.js';
import { buildC, ROOT } from './build.js';
import { loadProgram } from './modules.js';

export const MODEL = 'claude-opus-5-5';
export const MODEL_NAME = 'Claude Opus 5.5';
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);

export const DEFAULT_AGENTS = [
  { id: 'assistant', name: 'Assistant', effort: 'high', instructions: 'Help with whatever the user asks: write, change, fix or explain the program.' },
  { id: 'reviewer', name: 'Reviewer', effort: 'high', instructions: 'Review the program for bugs, unclear code and edge cases it misses. Explain what you find and why it matters, most important first. Change the program only when the user asks you to.' },
  { id: 'tutor', name: 'Tutor', effort: 'medium', instructions: 'The user is learning Anvil. Explain ideas plainly, with short examples tied to their program. Help them find answers themselves; change the program only when they ask.' },
];

const configFile = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'anvil', 'agents.json');

export function loadAgents() {
  try {
    const list = JSON.parse(readFileSync(configFile(), 'utf8'));
    if (Array.isArray(list) && list.length) return list.map(cleanAgent).filter(Boolean);
  } catch {
    // no saved agents yet
  }
  return DEFAULT_AGENTS.map((a) => ({ ...a }));
}

function cleanAgent(a) {
  if (!a || typeof a.name !== 'string' || !a.name.trim()) return null;
  return {
    id: String(a.id || a.name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 40) || 'agent',
    name: a.name.trim().slice(0, 40),
    instructions: String(a.instructions || '').slice(0, 4000),
    effort: EFFORTS.has(a.effort) ? a.effort : 'high',
  };
}

export function saveAgents(list) {
  const clean = (Array.isArray(list) ? list : []).map(cleanAgent).filter(Boolean).slice(0, 20);
  const ids = new Set();
  for (const a of clean) {
    while (ids.has(a.id)) a.id += '-2';
    ids.add(a.id);
  }
  mkdirSync(join(configFile(), '..'), { recursive: true });
  writeFileSync(configFile(), JSON.stringify(clean, null, 2));
  return clean;
}

let guideText = null;
function guide() {
  if (guideText === null) {
    const p = join(ROOT, 'docs', 'guide.md');
    guideText = existsSync(p) ? readFileSync(p, 'utf8') : '';
  }
  return guideText;
}

function systemPrompt(agent) {
  return `You work inside the Anvil editor, helping a developer with a program written in Anvil.

Your role: ${agent.instructions}

Anvil is a statically typed language that reads like Python and compiles to native code through C. Its full guide follows; rely on it rather than on Python habits (no colons after block headers, \`--\` comments, \`let\`/\`var\`, \`fn\`, \`print(...)\`, string interpolation with \`{...}\`).

<anvil_guide>
${guide()}
</anvil_guide>

Working with the program:
- Each user message includes the current program with line numbers. The user may have edited it between messages.
- Change it only through edit_program (replace an exact piece of text) or write_program (the whole file). Keep the user's style and comments.
- After a change, call check_program and fix any error you introduced before you finish.
- run_program compiles and runs the program, with optional standard input, and returns its output. It refuses programs that use shell(), write_file(), append_file() or extern; ask the user to run those.
- Answer plainly and briefly. Put code in \`\`\`anvil blocks. Don't repeat the whole program unless asked; say what you changed and why.`;
}

const TOOLS = [
  { name: 'get_program', description: 'Return the current program with line numbers.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  {
    name: 'edit_program',
    description: 'Replace one exact piece of the program text. old_text must appear exactly once; include enough surrounding lines to make it unique. new_text may be empty to delete.',
    eager_input_streaming: true,
    input_schema: { type: 'object', properties: { old_text: { type: 'string' }, new_text: { type: 'string' } }, required: ['old_text', 'new_text'], additionalProperties: false },
  },
  {
    name: 'write_program',
    description: 'Replace the whole program with new source text.',
    eager_input_streaming: true,
    input_schema: { type: 'object', properties: { source: { type: 'string' } }, required: ['source'], additionalProperties: false },
  },
  { name: 'check_program', description: 'Type-check the program and return every error and warning with its line.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  {
    name: 'run_program',
    description: 'Compile and run the program. Returns standard output, errors and the exit code. Runs for at most 10 seconds.',
    input_schema: { type: 'object', properties: { input: { type: 'string', description: 'Text given to the program as standard input.' } }, additionalProperties: false },
  },
];

const numbered = (src) => src.split('\n').map((l, i) => `${String(i + 1).padStart(4)}  ${l}`).join('\n');

function lineOf(src, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < src.length; i++) if (src.charCodeAt(i) === 10) line++;
  return line;
}

/** the tool calls, carried out on `work.source` */
function runTool(name, input, work) {
  const str = (v) => typeof v === 'string';
  switch (name) {
    case 'get_program':
      return { text: numbered(work.source) };
    case 'edit_program': {
      if (!str(input.old_text) || !str(input.new_text) || !input.old_text) return { error: 'edit_program needs old_text (not empty) and new_text strings' };
      const at = work.source.indexOf(input.old_text);
      if (at < 0) return { error: 'old_text was not found; call get_program to see the current text' };
      if (work.source.indexOf(input.old_text, at + 1) >= 0) return { error: 'old_text appears more than once; include more surrounding text' };
      work.source = work.source.slice(0, at) + input.new_text + work.source.slice(at + input.old_text.length);
      work.changed = true;
      return { text: `Replaced text at line ${lineOf(work.source, at)}.`, summary: `Edited line ${lineOf(work.source, at)}` };
    }
    case 'write_program':
      if (!str(input.source)) return { error: 'write_program needs a source string' };
      work.source = input.source;
      work.changed = true;
      return { text: 'The program was replaced.', summary: 'Rewrote the program' };
    case 'check_program': {
      const r = compileWork(work, false);
      if (!r.diagnostics.length) return { text: 'No errors or warnings.', summary: 'Checked: no problems' };
      const errors = r.diagnostics.filter((d) => d.severity === 'error').length;
      return { text: r.diagnostics.map(describeDiagnostic).join('\n'), summary: `Checked: ${errors} error${errors === 1 ? '' : 's'}` };
    }
    case 'run_program':
      return runProgram(input, work);
  }
  return { error: `unknown tool ${name}` };
}

/** compile the program the way the Run button does, so `use` works */
function compileWork(work, emitC) {
  const loaded = loadProgram(work.path, work.source);
  if (loaded.error) {
    const e = loaded.error;
    const inMain = !e.file || resolve(e.file) === resolve(work.path);
    return { ok: false, diagnostics: [{ ...e, file: inMain ? undefined : basename(e.file), src: e.src || work.source }], merged: work.source };
  }
  const r = compile(loaded.src, { file: work.name, files: loaded.files, program: loaded.program, emitC });
  const mapped = loaded.mapDiagnostics ? loaded.mapDiagnostics(r.diagnostics) : r.diagnostics;
  // diagnostics in a used file carry that file's name and text; the rest are in the program itself
  const diagnostics = mapped.map((d) => (d.src ? d : { ...d, src: work.source }));
  return { ...r, diagnostics, merged: loaded.src };
}

function describeDiagnostic(d) {
  const where = d.file ? `${d.file}, ` : '';
  return `${where}line ${lineOf(d.src, d.start)}: ${d.severity}: ${d.message}${d.hint ? ` (help: ${d.hint})` : ''}`;
}

const UNSAFE = /\b(shell|write_file|append_file)\s*\(|^\s*extern\b/m;

async function runProgram(input, work) {
  if (input.input !== undefined && typeof input.input !== 'string') return { error: 'input must be a string' };
  const r = compileWork(work, true);
  if (UNSAFE.test(r.merged)) {
    return { error: 'This program uses shell(), writes files or uses extern, so it is not run automatically. Ask the user to run it.' };
  }
  if (!r.ok) {
    return { text: 'It does not compile:\n' + r.diagnostics.filter((d) => d.severity === 'error').map(describeDiagnostic).join('\n'), summary: 'Run: does not compile' };
  }
  let built;
  try {
    built = buildC(r.c, { cdeps: r.ir.cdeps });
  } catch (error) {
    return { error: error.message.slice(0, 2000) };
  }
  const p = await new Promise((done) => {
    const child = spawn(built.path, [], { cwd: dirname(work.path), env: { ...process.env, NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = { stdout: '', stderr: '', timedOut: false };
    const take = (key) => (chunk) => {
      if (out[key].length < 20000) out[key] += chunk.toString('utf8');
    };
    child.stdout.on('data', take('stdout'));
    child.stderr.on('data', take('stderr'));
    child.stdin.on('error', () => {});
    child.stdin.end(input.input || '');
    const timer = setTimeout(() => {
      out.timedOut = true;
      child.kill('SIGKILL');
    }, 10_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      done({ ...out, status: null, stderr: out.stderr + error.message });
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      done({ ...out, status });
    });
  });
  // runtime markers for the editor (input prompts, crash lines) mean nothing here
  const clean = (s) => s.replace(/\x1b\]anvil;[^\x07]*\x07/g, '');
  const cap = (s) => (s.length > 6000 ? s.slice(0, 6000) + '\n[... output cut]' : s);
  const status = p.timedOut ? 'stopped after 10 seconds' : `exit code ${p.status}`;
  return { text: `${status}\n--- output\n${cap(clean(p.stdout))}\n--- errors\n${cap(clean(p.stderr))}`, summary: `Ran the program (${status})` };
}

/** conversations, one per agent, kept while the editor runs */
const conversations = new Map();

/** forget one agent's conversation, or every conversation with '*' */
export function resetConversation(agentId) {
  if (agentId === '*') conversations.clear();
  else conversations.delete(agentId);
}

/**
 * One user message to an agent. `emit` receives {type: 'text'|'tool'|'source'|'done'|'error', ...}.
 */
export async function chat({ agent, text, source, path = null, signal, emit, client = null }) {
  const name = path ? basename(path) : 'untitled.anvil';
  const messages = conversations.get(agent.id) || [];
  conversations.set(agent.id, messages);
  const work = { source, name, path: path || join(process.cwd(), name), changed: false };
  messages.push({
    role: 'user',
    content: [
      { type: 'text', text: `The program ${name}, as it is now:\n\`\`\`anvil\n${numbered(source)}\n\`\`\`` },
      { type: 'text', text },
    ],
  });
  let api;
  try {
    api = client || new Anthropic();
  } catch (error) {
    messages.pop();
    emit({ type: 'error', message: signInHelp(error) });
    return;
  }
  let parseRetries = 0;
  try {
    for (let turn = 0; turn < 25; turn++) {
      const stream = api.beta.messages.stream(
        {
          model: MODEL,
          max_tokens: 64000,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          output_config: { effort: agent.effort || 'high' },
          cache_control: { type: 'ephemeral' },
          system: systemPrompt(agent),
          tools: TOOLS,
          messages,
        },
        { signal },
      );
      stream.on('text', (delta) => emit({ type: 'text', data: delta }));
      let message;
      try {
        message = await stream.finalMessage();
        parseRetries = 0;
      } catch (error) {
        // a tool input that could not be parsed, or a dropped connection: try the turn again
        if (error instanceof Anthropic.APIError || signal?.aborted || parseRetries++ >= 2) throw error;
        continue;
      }
      if (message.stop_reason === 'refusal') {
        emit({ type: 'text', data: '\n\nThe request was declined.' });
        break;
      }
      if (message.stop_reason === 'pause_turn') {
        messages.push({ role: 'assistant', content: message.content });
        continue;
      }
      const uses = message.content.filter((b) => b.type === 'tool_use');
      messages.push({ role: 'assistant', content: message.content });
      if (!uses.length) break;
      if (message.stop_reason === 'max_tokens') {
        // a tool input cut off at the limit is not run
        messages.push({ role: 'user', content: uses.map((u) => ({ type: 'tool_result', tool_use_id: u.id, is_error: true, content: 'The input was cut off; send it again in smaller parts.' })) });
        continue;
      }
      const results = [];
      for (const u of uses) {
        const input = u.input && typeof u.input === 'object' ? u.input : {};
        const r = await runTool(u.name, input, work);
        if (r.summary) emit({ type: 'tool', name: u.name, summary: r.summary });
        if (r.error) emit({ type: 'tool', name: u.name, summary: `${u.name.replace('_', ' ')}: ${r.error}`, error: true });
        results.push({ type: 'tool_result', tool_use_id: u.id, content: r.error || r.text, ...(r.error ? { is_error: true } : {}) });
      }
      messages.push({ role: 'user', content: results });
    }
    if (work.changed && work.source !== source) emit({ type: 'source', source: work.source });
    emit({ type: 'done' });
  } catch (error) {
    if (work.changed && work.source !== source) emit({ type: 'source', source: work.source });
    // a turn that ended in an error leaves no half-finished tool call behind
    while (messages.length && messages[messages.length - 1].role === 'assistant' && messages[messages.length - 1].content.some?.((b) => b.type === 'tool_use')) messages.pop();
    if (signal?.aborted) emit({ type: 'done', stopped: true });
    else emit({ type: 'error', message: describeError(error) });
  }
}

function signInHelp(error) {
  return `Not signed in to the Claude API (${error.message}). Sign in with \`ant auth login\`, or set ANTHROPIC_API_KEY, then restart the editor.`;
}

function describeError(error) {
  if (error instanceof Anthropic.AuthenticationError) return 'The Claude API rejected the sign-in. Run `ant auth login` again (or check ANTHROPIC_API_KEY), then restart the editor.';
  if (error instanceof Anthropic.PermissionDeniedError) return `The Claude API refused the request: ${error.message}`;
  if (error instanceof Anthropic.RateLimitError) return 'Too many requests right now; wait a moment and try again.';
  if (error instanceof Anthropic.BadRequestError) return `The Claude API could not accept the request: ${error.message}`;
  if (error instanceof Anthropic.APIError) return `The Claude API returned an error${error.status ? ` (${error.status})` : ''}: ${error.message}`;
  if (/authentication|api key|credentials/i.test(error.message || '')) return signInHelp(error);
  return `The agent stopped: ${error.message}`;
}
