// The Agents panel: conversations with AI agents that can read, check, run
// and change the open program. The work happens in the local server; this
// file shows the conversation and applies the agent's changes as one edit.

import { h, clamp } from './dom.js';
import { icon } from './icons.js';
import { highlight } from './highlight.js';
import { openDialog, openMenu, toast } from './ui.js';

const EFFORT_LABELS = { low: 'Low: quick answers', medium: 'Medium', high: 'High: careful work', xhigh: 'Highest: hard problems' };

export class AgentsPanel {
  /**
   * host: { token, api(path, body), program() -> {source, path}, apply(source, {basedOn, path}), close() }
   */
  constructor(root, host) {
    this.root = root;
    this.host = host;
    this.agents = [];
    this.model = '';
    this.current = localStorage.getItem('anvil.agent') || 'assistant';
    this.transcripts = new Map(); // agent id -> [{role, parts}]
    this.busy = null; // {agent, controller}
    this.build();
  }

  build() {
    this.picker = h('button.agent-picker', { onclick: () => this.pickMenu(), 'aria-haspopup': 'menu' });
    this.log = h('div.agent-log', { role: 'log', 'aria-live': 'polite' });
    this.input = h('textarea.agent-input', {
      rows: 3,
      placeholder: 'Ask the agent…',
      spellcheck: false,
      onkeydown: (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          this.send();
        } else if (e.key === 'Escape' && this.busy) {
          e.preventDefault();
          this.stop();
        }
      },
      oninput: () => this.fitInput(),
    });
    this.sendBtn = h('button.icon-btn.small.agent-send', { 'data-tip': 'Send', 'data-keys': 'Enter', onclick: () => (this.busy ? this.stop() : this.send()) }, icon('send'));
    this.root.append(
      h('div.side-header.agent-head',
        this.picker,
        h('span.grow'),
        h('button.icon-btn.small', { 'data-tip': 'New conversation', onclick: () => this.reset() }, icon('file-plus')),
        h('button.icon-btn.small', { 'data-tip': 'Manage agents', onclick: () => this.manage() }, icon('sliders')),
        h('button.icon-btn.small', { 'data-tip': 'Hide agents', 'data-keys': 'Ctrl+I', onclick: () => this.host.close() }, icon('x')),
      ),
      this.log,
      h('div.agent-compose', this.input, this.sendBtn),
    );
  }

  /** loads the agents the first time the panel is shown, so the server only loads them when needed */
  show() {
    if (!this.loading) this.loading = this.load();
    return this.loading;
  }

  async load() {
    this.log.replaceChildren(h('div.agent-note', 'Loading agents…'));
    try {
      const data = await this.host.api('/api/agents');
      this.agents = data.agents;
      this.model = data.model;
      // a reload starts fresh on both sides, so the server's history matches what is shown
      await this.host.api('/api/agent/reset', { agent: '*' });
    } catch (error) {
      this.agents = [];
      this.log.replaceChildren(h('div.agent-note.error', `Agents are unavailable: ${error.message}`));
      return;
    }
    if (!this.agents.some((a) => a.id === this.current)) this.current = this.agents[0]?.id;
    this.render();
  }

  agent() {
    return this.agents.find((a) => a.id === this.current) || this.agents[0];
  }

  focus() {
    this.input.focus({ preventScroll: true });
  }

  fitInput() {
    this.input.style.height = 'auto';
    this.input.style.height = `${clamp(this.input.scrollHeight, 56, 220)}px`;
  }

  pickMenu() {
    const r = this.picker.getBoundingClientRect();
    openMenu(r.left, r.bottom + 4, this.agents.map((a) => ({
      label: a.name,
      icon: a.id === this.current ? 'check' : null,
      run: () => {
        this.current = a.id;
        localStorage.setItem('anvil.agent', a.id);
        this.render();
        this.focus();
      },
    })));
  }

  render() {
    const agent = this.agent();
    this.picker.replaceChildren(icon('chat'), h('span', agent ? agent.name : 'No agents'), icon('chevron-down'));
    const items = this.transcripts.get(this.current) || [];
    if (!items.length) {
      this.log.replaceChildren(this.emptyState(agent));
    } else {
      this.log.replaceChildren(...items.map((m) => m.el));
    }
    this.updateBusy();
    this.scroll(true);
  }

  emptyState(agent) {
    if (!agent) return h('div.agent-note', 'No agents. Add one with Manage agents.');
    return h('div.agent-empty',
      h('div.agent-empty-title', agent.name),
      h('div.agent-empty-text', agent.instructions),
      h('div.agent-empty-text.dim', `${this.model}, ${agent.effort === 'xhigh' ? 'highest' : agent.effort} effort. The agent sees the open program and can check, run and change it; Ctrl+Z undoes its changes. Requests use your Claude API account.`),
    );
  }

  updateBusy() {
    const busyHere = this.busy && this.busy.agent === this.current;
    this.sendBtn.replaceChildren(icon(busyHere ? 'stop' : 'send'));
    this.sendBtn.dataset.tip = busyHere ? 'Stop' : 'Send';
    this.sendBtn.dataset.keys = busyHere ? 'Escape' : 'Enter';
    this.sendBtn.classList.toggle('stopping', !!busyHere);
    this.sendBtn.disabled = !!this.busy && !busyHere;
  }

  scroll(force = false) {
    const near = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 80;
    if (force || near) this.log.scrollTop = this.log.scrollHeight;
  }

  push(agentId, entry) {
    if (!this.transcripts.has(agentId)) this.transcripts.set(agentId, []);
    const list = this.transcripts.get(agentId);
    list.push(entry);
    if (agentId === this.current) {
      if (list.length === 1) this.log.replaceChildren();
      this.log.append(entry.el);
      this.scroll(true);
    }
    return entry;
  }

  async reset() {
    if (this.busy && this.busy.agent === this.current) this.stop();
    this.transcripts.delete(this.current);
    try {
      await this.host.api('/api/agent/reset', { agent: this.current });
    } catch (error) {
      toast(error.message, 'error');
    }
    this.render();
    this.focus();
  }

  stop() {
    if (this.busy) this.busy.controller.abort();
  }

  async send() {
    const text = this.input.value.trim();
    const agent = this.agent();
    if (!text || !agent) return;
    if (this.busy) return toast('An agent is still working; stop it first', 'error');
    this.input.value = '';
    this.fitInput();
    const { source, path } = this.host.program();
    const agentId = agent.id;
    this.push(agentId, { el: h('div.agent-msg.user', text) });
    const reply = this.push(agentId, { el: h('div.agent-msg.agent') });
    const working = h('div.agent-working', h('span.dot'), h('span.dot'), h('span.dot'));
    reply.el.append(working);
    const controller = new AbortController();
    this.busy = { agent: agentId, controller };
    this.updateBusy();

    // the reply is text and steps in the order they happened; each step starts a new piece of text
    let segment = null;
    let pending = false;
    let anyText = false;
    const paint = () => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        for (const seg of reply.el.querySelectorAll('.agent-body.dirty')) {
          seg.classList.remove('dirty');
          seg.replaceChildren(...renderMarkdown(seg.$text));
        }
        if (agentId === this.current) this.scroll();
      });
    };
    const addText = (data) => {
      if (!segment) {
        segment = h('div.agent-body');
        segment.$text = '';
        reply.el.insertBefore(segment, working);
      }
      segment.$text += data;
      segment.classList.add('dirty');
      if (data.trim()) anyText = true;
      paint();
    };
    const note = (text, cls = '') => {
      reply.el.insertBefore(h('div.agent-step' + (cls ? '.' + cls : ''), icon(cls === 'error' ? 'error' : 'check'), h('span', text)), working);
      segment = null;
      if (agentId === this.current) this.scroll();
    };
    let changed = null;
    try {
      const res = await fetch('/api/agent/chat', {
        method: 'POST',
        headers: { 'x-anvil-token': this.host.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent: agentId, text, source, path }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `request failed (${res.status})`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (!line.trim()) continue;
          const ev = JSON.parse(line);
          if (ev.type === 'text') {
            addText(ev.data);
          } else if (ev.type === 'tool') {
            note(ev.summary, ev.error ? 'error' : '');
          } else if (ev.type === 'source') {
            changed = ev.source;
          } else if (ev.type === 'error') {
            note(ev.message, 'error');
          } else if (ev.type === 'done' && ev.stopped) {
            note('Stopped', 'error');
          }
        }
      }
    } catch (error) {
      if (error.name === 'AbortError') note('Stopped', 'error');
      else note(`The agent could not be reached: ${error.message}`, 'error');
    } finally {
      working.remove();
      if (!anyText && !reply.el.querySelector('.agent-step')) reply.el.append(h('div.agent-note', 'No answer.'));
      this.busy = null;
      this.updateBusy();
    }
    if (changed !== null) this.host.apply(changed, { basedOn: source, path, agent: agent.name });
  }

  manage() {
    const draft = this.agents.map((a) => ({ ...a }));
    openDialog('Agents', (body, foot, close) => {
      const list = h('div.agent-editor');
      const draw = () => {
        list.replaceChildren(...draft.map((a, i) => {
          const effort = h('select.text-input.agent-effort', {
            onchange: (e) => (a.effort = e.target.value),
          }, ...Object.entries(EFFORT_LABELS).map(([v, label]) => h('option', { value: v, selected: a.effort === v }, label)));
          return h('div.agent-card',
            h('div.agent-card-row',
              h('input.text-input', { value: a.name, placeholder: 'Name', 'aria-label': 'Name', spellcheck: false, oninput: (e) => (a.name = e.target.value) }),
              effort,
              h('button.icon-btn.small', { 'data-tip': 'Remove', 'aria-label': 'Remove', onclick: () => { draft.splice(i, 1); draw(); } }, icon('trash')),
            ),
            h('textarea.text-input.agent-instructions', {
              rows: 3,
              placeholder: 'What this agent does and how it should work',
              'aria-label': 'Instructions',
              value: a.instructions,
              oninput: (e) => (a.instructions = e.target.value),
            }),
          );
        }));
      };
      draw();
      body.append(
        h('div.agent-editor-help', 'Each agent has a name, instructions and an effort level. Higher effort handles harder problems but is slower and uses more of your API account.'),
        list,
        h('div.agent-editor-add', h('button.btn', { onclick: () => { draft.push({ id: `agent-${Date.now().toString(36)}`, name: 'New agent', effort: 'high', instructions: '' }); draw(); list.lastChild?.querySelector('input')?.select(); } }, h('span.btn-icon', icon('plus')), h('span', 'Add agent'))),
      );
      const error = h('span.dialog-error');
      foot.append(error, h('div.grow'),
        h('button.btn', { onclick: close }, 'Cancel'),
        h('button.btn.btn-primary', {
          onclick: async () => {
            if (draft.some((a) => !a.name.trim())) return (error.textContent = 'Every agent needs a name');
            try {
              const before = new Map(this.agents.map((a) => [a.id, JSON.stringify(a)]));
              const data = await this.host.api('/api/agents', { agents: draft });
              this.agents = data.agents;
              // a changed agent starts a new conversation
              for (const a of this.agents) {
                if (before.get(a.id) !== JSON.stringify(a)) {
                  this.transcripts.delete(a.id);
                  await this.host.api('/api/agent/reset', { agent: a.id });
                }
              }
              if (!this.agents.some((a) => a.id === this.current)) this.current = this.agents[0]?.id;
              close();
              this.render();
            } catch (e) {
              error.textContent = e.message;
            }
          },
        }, 'Save'),
      );
    }, { width: '560px' });
  }
}

// ---- a small, safe Markdown subset: paragraphs, lists, headings, **bold**, `code`, ```code blocks``` ----

function inline(text) {
  const out = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(document.createTextNode(text.slice(last, m.index)));
    out.push(m[1] !== undefined ? h('code', m[1]) : h('strong', m[2]));
    last = re.lastIndex;
  }
  if (last < text.length) out.push(document.createTextNode(text.slice(last)));
  return out;
}

export function renderMarkdown(text) {
  const out = [];
  const lines = text.split('\n');
  let i = 0;
  let para = [];
  let list = null;
  const flush = () => {
    if (para.length) out.push(h('p', inline(para.join(' '))));
    para = [];
    if (list) out.push(list);
    list = null;
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*```\s*([\w-]*)/);
    if (fence) {
      flush();
      const lang = fence[1];
      const body = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
      i++; // the closing fence (missing while the reply is still arriving)
      const src = body.join('\n');
      const pre = h('pre.agent-code');
      if (!lang || lang === 'anvil') pre.innerHTML = highlight(src); // highlight() escapes the text
      else pre.textContent = src;
      const copy = h('button.icon-btn.small.agent-copy', {
        'data-tip': 'Copy',
        onclick: () => navigator.clipboard.writeText(src).then(() => toast('Copied'), () => toast('Could not copy', 'error')),
      }, icon('copy'));
      out.push(h('div.agent-code-wrap', pre, copy));
      continue;
    }
    const item = line.match(/^\s*(?:[-*]|\d+[.)])\s+(.*)$/);
    const heading = line.match(/^#{1,4}\s+(.*)$/);
    if (heading) {
      flush();
      out.push(h('div.agent-heading', inline(heading[1])));
    } else if (item) {
      if (para.length) {
        out.push(h('p', inline(para.join(' '))));
        para = [];
      }
      if (!list) list = h(/^\s*\d/.test(line) ? 'ol' : 'ul');
      list.append(h('li', inline(item[1])));
    } else if (!line.trim()) {
      flush();
    } else if (list && /^\s{2,}\S/.test(line)) {
      list.lastChild.append(document.createTextNode(' '), ...inline(line.trim()));
    } else {
      if (list) flush();
      para.push(line.trim());
    }
    i++;
  }
  flush();
  return out;
}
