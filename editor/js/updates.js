// Updates in Anvil IDE: a quiet check on start, a status bar button when a
// newer release exists, and a dialog that installs it.

import { h, richText } from './dom.js';
import { openDialog, toast } from './ui.js';
import { renderMarkdown } from './agents.js';

export class Updates {
  /** host: { token, api(path, body), button, version, prefs, savePrefs } */
  constructor(host) {
    this.host = host;
    this.info = null;
    host.button.addEventListener('click', () => this.open(false));
    this.paint();
  }

  get auto() {
    return this.host.prefs.checkUpdates !== false;
  }

  set auto(on) {
    this.host.prefs.checkUpdates = on;
    this.host.savePrefs();
  }

  /** a check shortly after start, unless turned off */
  start() {
    if (this.auto) setTimeout(() => this.check(false), 4000);
  }

  async check(fresh) {
    try {
      this.info = await this.host.api(`/api/update${fresh ? '?fresh=1' : ''}`);
    } catch (error) {
      this.info = { error: error.message };
    }
    this.paint();
    return this.info;
  }

  paint() {
    const b = this.host.button;
    const newer = this.info && this.info.newer;
    const installed = this.info && !newer && this.info.installed;
    b.classList.toggle('update-ready', !!newer);
    b.textContent = newer ? `Update to ${this.info.latest}` : installed ? `Restart for ${installed}` : `Anvil ${this.host.version}`;
    b.dataset.tip = newer ? 'A new version of Anvil is available' : installed ? `Anvil ${installed} is installed; restart Anvil IDE to use it` : 'Check for updates';
  }

  async open(fresh = true) {
    let body;
    let foot;
    let closeDialog;
    openDialog('Updates', (b, f, close) => {
      body = b;
      foot = f;
      closeDialog = close;
      body.append(h('div.update-body', h('div.update-line', 'Checking for updates…')));
      // the dialog drops an empty button row, so it starts with one button
      foot.append(h('div.grow'), h('button.btn', { onclick: close }, 'Close'));
    }, { width: '520px' });
    const info = !fresh && this.info ? this.info : await this.check(true);
    this.show(info, body, foot, closeDialog);
  }

  show(info, body, foot, close) {
    const box = h('div.update-body');
    foot.replaceChildren();
    if (info.error) {
      box.append(h('div.update-line', info.error));
      foot.append(h('div.grow'), h('button.btn', { onclick: close }, 'Close'), h('button.btn.btn-primary', { onclick: async () => this.show(await this.check(true), body, foot, close) }, 'Try again'));
    } else if (!info.newer && info.installed) {
      // installed by this session; the running copy is still the old one
      box.append(h('div.update-title', `Anvil ${info.installed} is installed.`), h('div.update-line.dim', `Restart Anvil IDE to use it. This window still runs ${info.current}.`));
      foot.append(this.autoToggle(), h('div.grow'), h('button.btn.btn-primary', { onclick: close }, 'Close'));
    } else if (!info.newer) {
      box.append(h('div.update-title', `Anvil ${info.current} is up to date.`), h('div.update-line.dim', `The newest release is ${info.latest}.`));
      foot.append(this.autoToggle(), h('div.grow'), h('button.btn.btn-primary', { onclick: close }, 'Close'));
    } else {
      box.append(h('div.update-title', `Anvil ${info.latest} is available`), h('div.update-line.dim', `You have ${info.current}.`));
      if (info.notes) box.append(h('div.update-notes.agent-body', renderMarkdown(info.notes)));
      if (info.kind === 'git') {
        box.append(h('div.update-line', richText('This copy of Anvil is a git checkout. Update it by running `git pull` in its folder, then restart Anvil IDE.')));
        foot.append(this.autoToggle(), h('div.grow'), h('button.btn.btn-primary', { onclick: close }, 'Close'));
      } else if (info.kind === 'manual') {
        box.append(h('div.update-line', `This copy was not installed from a release, so it cannot update itself. Download ${info.latest} from ${info.url}.`));
        foot.append(this.autoToggle(), h('div.grow'), h('button.btn.btn-primary', { onclick: close }, 'Close'));
      } else {
        const install = h('button.btn.btn-primary', { onclick: () => this.install(box, foot, install, close) }, 'Install update');
        foot.append(this.autoToggle(), h('div.grow'), h('button.btn', { onclick: close }, 'Later'), install);
      }
    }
    body.replaceChildren(box);
  }

  autoToggle() {
    const input = h('input', { type: 'checkbox', checked: this.auto, onchange: (e) => (this.auto = e.target.checked) });
    return h('label.update-auto', input, h('span', 'Check on start'));
  }

  async install(box, foot, button, close) {
    button.disabled = true;
    const bar = h('div.update-bar', h('div.update-fill'));
    const label = h('div.update-line', 'Starting…');
    box.append(h('div.update-progress', label, bar));
    const fill = bar.firstChild;
    const steps = { check: 'Checking the release…', verify: 'Checking the download…', unpack: 'Unpacking…', install: 'Installing…' };
    let finished = null;
    const warnings = [];
    try {
      const res = await fetch('/api/update/install', { method: 'POST', headers: { 'x-anvil-token': this.host.token } });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const ev = JSON.parse(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
          if (ev.step === 'download') {
            const pct = ev.total ? Math.round((ev.got / ev.total) * 100) : null;
            label.textContent = pct === null ? 'Downloading…' : `Downloading… ${pct}%`;
            if (pct !== null) fill.style.width = `${pct * 0.8}%`;
          } else if (steps[ev.step]) {
            label.textContent = steps[ev.step];
            fill.style.width = { check: '2%', verify: '82%', unpack: '88%', install: '94%' }[ev.step];
          } else if (ev.step === 'warning') {
            warnings.push(ev.message);
          } else if (ev.step === 'finished') {
            finished = ev;
          } else if (ev.step === 'error') {
            throw new Error(ev.message);
          }
        }
      }
      if (!finished) throw new Error('the update stopped before it finished');
      fill.style.width = '100%';
      // clean-up that failed after a successful update: worth knowing, not an error
      for (const w of warnings) box.append(h('div.update-line.dim', `Note: ${w}`));
      label.textContent = finished.restarting
        ? `Installing Anvil ${finished.version}. Anvil IDE will close and open again.`
        : finished.updated
          ? `Anvil ${finished.version} is installed. Restart Anvil IDE to use it.`
          : 'Anvil is already up to date.';
      this.info = null;
      this.check(true);
      foot.replaceChildren(h('div.grow'), h('button.btn.btn-primary', { onclick: close }, 'Done'));
    } catch (error) {
      label.textContent = `The update failed: ${error.message}`;
      label.classList.add('error');
      button.disabled = false;
      toast('The update failed', 'error');
    }
  }
}
