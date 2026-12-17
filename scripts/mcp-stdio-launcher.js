#!/usr/bin/env node
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const readline = require('readline');
const { McpRouter, getDiscoveryFilePath } = require('../src/mcpServer');

function parseArgs(argv) {
  let workspace = process.cwd();
  let standalone = false;
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--workspace' && argv[i + 1]) {
      workspace = path.resolve(argv[++i]);
    } else if (argv[i] === '--standalone') {
      standalone = true;
    }
  }
  return { workspace, standalone };
}

function loadLiveDiscovery(workspace) {
  const file = getDiscoveryFilePath(workspace);
  if (!fs.existsSync(file)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (info && info.pid && info.url) {
      process.kill(info.pid, 0); // Check liveness
      return info;
    }
  } catch (_) {}
  return null;
}

function postJson(urlStr, token, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const data = JSON.stringify(body);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data, 'utf8')
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method: 'POST',
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode === 202) return resolve(null);
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(text)); } catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function main() {
  const { workspace, standalone } = parseArgs(process.argv);
  const live = !standalone ? loadLiveDiscovery(workspace) : null;

  let router = null;
  if (!live) {
    // Standalone headless mode using pure-JS RTL-Studio modules (no vscode import)
    const { HdlProjectIndex } = require('../src/hdlIndex');
    const idx = new HdlProjectIndex();
    idx.scanDirectory(workspace);
    router = new McpRouter({
      workspaceRoots: [workspace],
      handlers: {
        rtl_list_projects: async () => ({
          projects: [{ id: path.basename(workspace), name: path.basename(workspace), rootUri: `file://${workspace}`, fileCount: idx.fileData.size }]
        }),
        rtl_find_definition: async ({ symbol }) => ({
          matches: idx.findDefinitions(symbol).slice(0, 25).map(s => ({
            symbol: s.name, kind: s.kind, moduleName: s.container, file: s.file, line: s.line + 1, column: s.col + 1, endLine: (s.endLine || s.line) + 1
          }))
        }),
        rtl_find_references: async ({ symbol, limit = 50 }) => {
          const all = idx.findReferences(symbol);
          return { total: all.length, truncated: all.length > limit, references: all.slice(0, limit).map(r => ({ file: r.file, line: r.line + 1, column: r.startCol + 1 })) };
        },
        rtl_list_symbols: async ({ file, moduleName, kind = 'all' }) => {
          let syms = file ? idx.getFileSymbols(file) : idx.getAllSymbols();
          if (moduleName) syms = syms.filter(s => s.container === moduleName || s.name === moduleName);
          if (kind !== 'all') syms = syms.filter(s => s.kind === kind);
          return { symbols: syms.slice(0, 200).map(s => ({ name: s.name, kind: s.kind, direction: s.direction, file: s.file, line: s.line + 1 })) };
        },
        rtl_get_diagnostics: async () => ({ total: 0, truncated: false, diagnostics: [] }),
        rtl_list_waveforms: async () => ({ waveforms: [] })
      }
    });
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (_) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    try {
      const reply = live
        ? await postJson(live.url, live.token, msg)
        : await router.handleMessage(msg);
      if (reply !== null) process.stdout.write(JSON.stringify(reply) + '\n');
    } catch (err) {
      if (msg.id !== undefined) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } }) + '\n');
      }
    }
  });
  rl.on('close', () => process.exit(0));
}

if (require.main === module) main();
