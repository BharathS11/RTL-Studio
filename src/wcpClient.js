'use strict';

const net = require('net');

const DEFAULT_WCP_COMMANDS = [
  'get_item_list',
  'get_item_info',
  'add_variables',
  'add_scope',
  'remove_items',
  'focus_item',
  'clear',
  'set_item_color',
  'add_markers',
  'set_viewport_to',
  'set_viewport_range',
  'zoom_to_fit',
  'load',
  'reload',
  'shutdown'
];

/**
 * Zero-dependency TCP client for the Waveform Control Protocol (WCP) used by
 * Surfer / VaporView (`127.0.0.1`, newline-delimited JSON messages).
 */
class WcpClient {
  constructor(options = {}) {
    this.host = options.host || '127.0.0.1';
    this.port = options.port;
    this.onEvent = options.onEvent || (() => {});
    this.socket = null;
    this._buf = '';
    this._queue = [];
    this._connected = false;
  }

  isConnected() {
    return this._connected && Boolean(this.socket && !this.socket.destroyed);
  }

  async connect(timeoutMs = 3000) {
    if (this.isConnected()) return true;
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`WCP connection timed out (${this.host}:${this.port})`));
      }, timeoutMs);
      sock.once('connect', () => {
        clearTimeout(timer);
        this.socket = sock;
        this._connected = true;
        sock.on('data', (chunk) => this._onData(chunk));
        sock.on('close', () => {
          this._connected = false;
          this._flushQueue(new Error('WCP socket closed'));
        });
        sock.on('error', () => {
          this._connected = false;
        });
        resolve();
      });
      sock.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    await this.sendRaw({
      type: 'greeting',
      version: '0',
      commands: DEFAULT_WCP_COMMANDS
    });
    return true;
  }

  _onData(chunk) {
    this._buf += chunk.toString('utf8');
    let nlIdx;
    while ((nlIdx = this._buf.indexOf('\n')) !== -1) {
      const line = this._buf.slice(0, nlIdx).trim();
      this._buf = this._buf.slice(nlIdx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (msg && msg.type === 'event') {
        this.onEvent(msg);
      } else if (this._queue.length > 0) {
        const next = this._queue.shift();
        clearTimeout(next.timer);
        if (msg && msg.type === 'error') {
          next.reject(new Error(msg.message || msg.error || 'WCP error'));
        } else {
          next.resolve(msg);
        }
      }
    }
  }

  _flushQueue(err) {
    while (this._queue.length > 0) {
      const next = this._queue.shift();
      clearTimeout(next.timer);
      next.reject(err);
    }
  }

  sendRaw(msg, timeoutMs = 5000) {
    if (!this.isConnected()) {
      return Promise.reject(new Error('WCP client is not connected'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this._queue.findIndex(q => q.reject === reject);
        if (idx >= 0) this._queue.splice(idx, 1);
        reject(new Error(`WCP command '${msg.command || msg.type}' timed out`));
      }, timeoutMs);
      this._queue.push({ resolve, reject, timer });
      this.socket.write(JSON.stringify(msg) + '\n', 'utf8');
    });
  }

  command(commandName, payload = {}) {
    return this.sendRaw({ type: 'command', command: commandName, ...payload });
  }

  loadWaveform(source) { return this.command('load', { source }); }
  reload() { return this.command('reload'); }
  getItemList() { return this.command('get_item_list'); }
  addVariables(names) { return this.command('add_variables', { names: Array.isArray(names) ? names : [names] }); }
  addScope(name, recursive = false) { return this.command('add_scope', { name, recursive }); }
  focusItem(id) { return this.command('focus_item', { id }); }
  setViewportTo(timestamp) { return this.command('set_viewport_to', { timestamp }); }
  zoomToFit() { return this.command('zoom_to_fit'); }

  close() {
    if (this.socket && !this.socket.destroyed) {
      try { this.command('shutdown').catch(() => {}); } catch (_) {}
      this.socket.end();
      this.socket.destroy();
    }
    this.socket = null;
    this._connected = false;
  }
}

/**
 * Generate likely hierarchical waveform variable paths for an RTL signal name,
 * covering Verilator (`TOP.<tb>.<dut>.<sig>`) and GHDL/Icarus (`<tb>.<dut>.<sig>`).
 */
function buildWaveSignalCandidates({ signalName, moduleName = '', topModule = '', knownScopes = [] } = {}) {
  if (!signalName) return [];
  const candidates = [];
  const seen = new Set();
  const push = (s) => {
    if (s && !seen.has(s)) {
      seen.add(s);
      candidates.push(s);
    }
  };
  for (const scope of knownScopes) {
    push(`${scope}.${signalName}`);
  }
  if (topModule && moduleName && topModule !== moduleName) {
    push(`TOP.${topModule}.${moduleName}.${signalName}`);
    push(`${topModule}.${moduleName}.${signalName}`);
  }
  if (topModule) {
    push(`TOP.${topModule}.${signalName}`);
    push(`${topModule}.${signalName}`);
  }
  if (moduleName) {
    push(`TOP.${moduleName}.${signalName}`);
    push(`${moduleName}.${signalName}`);
  }
  push(signalName);
  return candidates;
}

/**
 * Strip simulator root prefixes (e.g. `TOP.`) from a waveform hierarchy path
 * and return `{ scopePrefix, moduleHint, signalName }` for RTL symbol lookup.
 */
function parseWaveSignalPath(wavePath) {
  const clean = String(wavePath || '').trim().replace(/^\/+/, '').replace(/\//g, '.');
  if (!clean) return { scopePrefix: '', moduleHint: '', signalName: '' };
  const parts = clean.split('.').filter(Boolean);
  if (parts.length === 1) {
    return { scopePrefix: '', moduleHint: '', signalName: parts[0] };
  }
  const stripped = parts[0] === 'TOP' && parts.length > 2 ? parts.slice(1) : parts;
  const signalName = stripped[stripped.length - 1];
  const scopeParts = stripped.slice(0, -1);
  return {
    scopePrefix: scopeParts.join('.'),
    moduleHint: scopeParts[scopeParts.length - 1] || '',
    signalName
  };
}

module.exports = {
  DEFAULT_WCP_COMMANDS,
  WcpClient,
  buildWaveSignalCandidates,
  parseWaveSignalPath
};
