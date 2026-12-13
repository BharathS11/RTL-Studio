'use strict';

const path = require('path');
const vscode = require('vscode');
const { isVhdlFile } = require('./hdlIndex');

const HDL_SELECTOR = [
  { language: 'systemverilog', scheme: 'file' },
  { language: 'verilog', scheme: 'file' },
  { language: 'vhdl', scheme: 'file' },
  { scheme: 'file', pattern: '**/*.{sv,svh,sva,svp,v,vh,vl,vhd,vhdl,vho,vht}' }
];

function toSymbolKind(kind) {
  switch (kind) {
    case 'module':
    case 'entity':
    case 'program':
      return vscode.SymbolKind.Module;
    case 'interface':
    case 'modport':
    case 'view':
      return vscode.SymbolKind.Interface;
    case 'package':
    case 'package body':
    case 'context':
      return vscode.SymbolKind.Package;
    case 'architecture':
    case 'class':
    case 'component':
      return vscode.SymbolKind.Class;
    case 'function':
      return vscode.SymbolKind.Function;
    case 'task':
    case 'procedure':
    case 'process':
      return vscode.SymbolKind.Method;
    case 'typedef':
      return vscode.SymbolKind.Struct;
    case 'parameter':
    case 'localparam':
    case 'constant':
    case 'macro':
      return vscode.SymbolKind.Constant;
    case 'port':
      return vscode.SymbolKind.Field;
    case 'instance':
      return vscode.SymbolKind.Object;
    default:
      return vscode.SymbolKind.Variable;
  }
}

function toCompletionKind(kind) {
  switch (kind) {
    case 'module':
    case 'entity':
      return vscode.CompletionItemKind.Module;
    case 'interface':
    case 'modport':
    case 'view':
      return vscode.CompletionItemKind.Interface;
    case 'package':
      return vscode.CompletionItemKind.Module;
    case 'class':
      return vscode.CompletionItemKind.Class;
    case 'function':
    case 'task':
    case 'procedure':
      return vscode.CompletionItemKind.Function;
    case 'typedef':
      return vscode.CompletionItemKind.Struct;
    case 'parameter':
    case 'localparam':
    case 'constant':
    case 'macro':
      return vscode.CompletionItemKind.Constant;
    case 'port':
      return vscode.CompletionItemKind.Field;
    default:
      return vscode.CompletionItemKind.Variable;
  }
}

function getWordAndScopeAt(doc, position) {
  const wordRange = doc.getWordRangeAtPosition(position, /`?[A-Za-z_][A-Za-z0-9_$]*/);
  if (!wordRange) return null;
  const word = doc.getText(wordRange);
  const lineText = doc.lineAt(position.line).text;
  const prefixText = lineText.slice(0, wordRange.start.character);

  let scopePrefix = null;
  const mScope = prefixText.match(/([A-Za-z_][A-Za-z0-9_$]*)\s*(?:::|\.)\s*$/);
  if (mScope) scopePrefix = mScope[1];

  return { word, wordRange, scopePrefix };
}

function symToLocation(sym) {
  const start = new vscode.Position(sym.line, Math.max(0, sym.col));
  const end = new vscode.Position(sym.line, Math.max(0, sym.col) + sym.name.length);
  return new vscode.Location(vscode.Uri.file(sym.file), new vscode.Range(start, end));
}

function symToLocationLink(sym, originSelectionRange) {
  const start = new vscode.Position(sym.line, Math.max(0, sym.col));
  const end = new vscode.Position(sym.line, Math.max(0, sym.col) + sym.name.length);
  const selRange = new vscode.Range(start, end);
  const fullRange = new vscode.Range(new vscode.Position(sym.line, 0), new vscode.Position(Math.max(sym.line, sym.endLine || sym.line), end.character));
  return {
    originSelectionRange,
    targetUri: vscode.Uri.file(sym.file),
    targetRange: fullRange,
    targetSelectionRange: selRange
  };
}

/**
 * Build an auto-instantiation snippet for a module or entity.
 */
function buildInstantiationSnippet(sym) {
  if (sym.isVhdl) {
    const lines = [`u_${sym.name} : entity work.${sym.name}`];
    if (sym.ports && sym.ports.length > 0) {
      lines.push('  port map (');
      const maxLen = sym.ports.reduce((m, p) => Math.max(m, p.name.length), 0);
      sym.ports.forEach((p, idx) => {
        const pad = ' '.repeat(Math.max(1, maxLen - p.name.length + 1));
        const comma = idx < sym.ports.length - 1 ? ',' : '';
        lines.push(`    ${p.name}${pad}=> \${${idx + 1}:${p.name}}${comma}`);
      });
      lines.push('  );');
    } else {
      lines.push('  port map (\n    $1\n  );');
    }
    return lines.join('\n');
  }

  // SystemVerilog / Verilog instantiation
  const lines = [];
  if (sym.params && sym.params.length > 0) {
    lines.push(`${sym.name} #(`);
    sym.params.forEach((p, idx) => {
      const comma = idx < sym.params.length - 1 ? ',' : '';
      lines.push(`  .${p} (\${${idx + 1}:${p}})${comma}`);
    });
    lines.push(`) u_${sym.name} (`);
  } else {
    lines.push(`${sym.name} u_${sym.name} (`);
  }
  const offset = (sym.params ? sym.params.length : 0) + 1;
  if (sym.ports && sym.ports.length > 0) {
    const maxLen = sym.ports.reduce((m, p) => Math.max(m, p.name.length), 0);
    sym.ports.forEach((p, idx) => {
      const pad = ' '.repeat(Math.max(1, maxLen - p.name.length + 1));
      const comma = idx < sym.ports.length - 1 ? ',' : '';
      lines.push(`  .${p.name}${pad}(\${${offset + idx}:${p.name}})${comma}`);
    });
  } else {
    lines.push(`  $${offset}`);
  }
  lines.push(');');
  return lines.join('\n');
}

function getLanguageTemplates(isVhdl) {
  if (isVhdl) {
    return [
      {
        label: 'entity',
        detail: 'VHDL Entity + Architecture template',
        body: 'entity ${1:my_module} is\n  port (\n    clk   : in  std_logic;\n    rst_n : in  std_logic;\n    $2\n  );\nend entity ${1:my_module};\n\narchitecture rtl of ${1:my_module} is\nbegin\n  $0\nend architecture rtl;\n'
      },
      {
        label: 'process_sync',
        detail: 'VHDL Synchronous Process (rising_edge)',
        body: '${1:p_reg} : process(${2:clk})\nbegin\n  if rising_edge(${2:clk}) then\n    if ${3:rst_n} = \'0\' then\n      $4\n    else\n      $0\n    end if;\n  end if;\nend process ${1:p_reg};'
      },
      {
        label: 'process_comb',
        detail: 'VHDL-2008 Combinational Process (all)',
        body: '${1:p_comb} : process(all)\nbegin\n  $0\nend process ${1:p_comb};'
      },
      {
        label: 'view_2019',
        detail: 'VHDL-2019 Mode View template',
        body: 'view ${1:axis_m_view} of ${2:axis_rec_t} is\n  ${3:tvalid} : out;\n  ${4:tready} : in;\n  ${5:tdata}  : out;\nend view ${1:axis_m_view};'
      }
    ];
  }

  return [
    {
      label: 'always_ff',
      detail: 'SystemVerilog Synchronous Flip-Flop block',
      body: 'always_ff @(posedge ${1:clk} or negedge ${2:rst_n}) begin\n  if (!${2:rst_n}) begin\n    $3\n  end else begin\n    $0\n  end\nend'
    },
    {
      label: 'always_comb',
      detail: 'SystemVerilog Combinational Logic block',
      body: 'always_comb begin\n  $0\nend'
    },
    {
      label: 'module',
      detail: 'SystemVerilog Module template',
      body: 'module ${1:my_module} #(\n  parameter int ${2:WIDTH} = 32\n) (\n  input  logic             clk,\n  input  logic             rst_n,\n  $3\n);\n\n  $0\n\nendmodule : ${1:my_module}'
    },
    {
      label: 'interface',
      detail: 'SystemVerilog Interface with Modports',
      body: 'interface ${1:my_if} #(\n  parameter int DATA_W = 64\n);\n  logic              valid;\n  logic              ready;\n  logic [DATA_W-1:0] data;\n\n  modport src (output valid, data, input ready);\n  modport snk (input valid, data, output ready);\nendinterface : ${1:my_if}'
    },
    {
      label: 'fsm',
      detail: 'SystemVerilog 2-Process Typedef Enum FSM',
      body: 'typedef enum logic [${1:1}:0] {\n  S_IDLE,\n  S_RUN,\n  S_DONE\n} state_t;\n\nstate_t state_q, state_d;\n\nalways_ff @(posedge ${2:clk} or negedge ${3:rst_n}) begin\n  if (!${3:rst_n}) state_q <= S_IDLE;\n  else            state_q <= state_d;\nend\n\nalways_comb begin\n  state_d = state_q;\n  unique case (state_q)\n    S_IDLE: begin\n      $0\n    end\n    default: state_d = S_IDLE;\n  endcase\nend'
    },
    {
      label: 'assert_prop',
      detail: 'SystemVerilog Concurrent Assertion (SVA)',
      body: 'property p_${1:check};\n  @(posedge ${2:clk}) disable iff (!${3:rst_n})\n  ${4:req} |-> ##1 ${5:ack};\nendproperty\na_${1:check}: assert property (p_${1:check});'
    }
  ];
}

/**
 * Simple, deterministic indentation formatter for SV/Verilog and VHDL.
 */
function formatHdlDocument(doc, options) {
  const isVhdl = isVhdlFile(doc.uri.fsPath);
  const tab = options.insertSpaces ? ' '.repeat(options.tabSize) : '\t';
  const lines = doc.getText().split(/\r?\n/);

  let indent = 0;
  const formatted = [];

  const incRe = isVhdl
    ? /^\s*(?:entity|architecture|package|component|configuration|process|function|procedure|record|view|protected|if|elsif|else|case|for|while|loop|generate|block|begin)\b/i
    : /^\s*(?:(?:module|macromodule|interface|package|program|class|function|task|case|casex|casez|unique\s+case|priority\s+case|generate|fork|clocking|covergroup|property|sequence|checker|specify)\b|.*\bbegin\b)/;
  const decRe = isVhdl
    ? /^\s*(?:end|elsif|else|begin)\b/i
    : /^\s*(?:end|endmodule|endinterface|endpackage|endprogram|endclass|endfunction|endtask|endcase|endgenerate|join|join_any|join_none|endclocking|endgroup|endproperty|endsequence|endchecker|endspecify|\})\b/;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      formatted.push('');
      continue;
    }

    const codeOnly = isVhdl
      ? trimmed.replace(/--.*$/, '')
      : trimmed.replace(/\/\/.*$/, '');

    if (decRe.test(codeOnly) || (/^\)/.test(codeOnly) && indent > 0)) {
      indent = Math.max(0, indent - 1);
    }

    formatted.push(tab.repeat(indent) + trimmed);

    const opensParen = (codeOnly.match(/\(/g) || []).length > (codeOnly.match(/\)/g) || []).length;
    const isSingleLineBlock = isVhdl
      ? /\bend\b/i.test(codeOnly)
      : /\bbegin\b.*\bend\b/.test(codeOnly);

    if ((!isSingleLineBlock && incRe.test(codeOnly)) || opensParen) {
      indent++;
    }
  }

  const fullRange = new vscode.Range(
    new vscode.Position(0, 0),
    doc.lineAt(doc.lineCount - 1).range.end
  );
  return [vscode.TextEdit.replace(fullRange, formatted.join('\n'))];
}

/**
 * Register all HDL language providers for VHDL, Verilog, and SystemVerilog.
 */
function registerHdlLanguageFeatures(context, index) {
  const subs = [];

  // 1. Go to Definition & Go to Declaration (F12 / Cmd+Click)
  const resolveDefLinks = (doc, position) => {
    index.ensureProjectIndexed(doc.uri.fsPath);
    const info = getWordAndScopeAt(doc, position);
    if (!info) return null;
    const defs = index.findDefinitions(info.word, {
      currentFile: doc.uri.fsPath,
      scopePrefix: info.scopePrefix,
      isVhdl: isVhdlFile(doc.uri.fsPath)
    });
    if (!defs.length) return null;
    return defs.slice(0, 5).map(d => symToLocationLink(d, info.wordRange));
  };
  subs.push(vscode.languages.registerDefinitionProvider(HDL_SELECTOR, {
    provideDefinition: resolveDefLinks
  }));
  subs.push(vscode.languages.registerDeclarationProvider(HDL_SELECTOR, {
    provideDeclaration: resolveDefLinks
  }));

  // 2. Go to Implementation (VHDL entity -> architecture, SV instance -> module)
  subs.push(vscode.languages.registerImplementationProvider(HDL_SELECTOR, {
    provideImplementation(doc, position) {
      index.ensureProjectIndexed(doc.uri.fsPath);
      const info = getWordAndScopeAt(doc, position);
      if (!info) return null;
      const isVhdl = isVhdlFile(doc.uri.fsPath);
      const word = info.word;
      const all = index.getAllSymbols();

      if (isVhdl) {
        const archs = all.filter(
          s => s.kind === 'architecture' && s.entityName && s.entityName.toLowerCase() === word.toLowerCase()
        );
        if (archs.length) return archs.map(symToLocation);
      }

      // SV/Verilog: if on an instance name, jump to its target module definition
      const localInst = index.getFileSymbols(doc.uri.fsPath).find(
        s => s.kind === 'instance' && s.name === word && s.targetType
      );
      const targetName = localInst ? localInst.targetType : word;
      const mods = all.filter(
        s => (s.kind === 'module' || s.kind === 'interface' || s.kind === 'entity') &&
          (isVhdl ? s.name.toLowerCase() === targetName.toLowerCase() : s.name === targetName)
      );
      return mods.length ? mods.map(symToLocation) : null;
    }
  }));

  // 3. Find All References (Shift+F12)
  subs.push(vscode.languages.registerReferenceProvider(HDL_SELECTOR, {
    provideReferences(doc, position) {
      index.ensureProjectIndexed(doc.uri.fsPath);
      const info = getWordAndScopeAt(doc, position);
      if (!info) return [];
      const refs = index.findReferences(info.word, { isVhdl: isVhdlFile(doc.uri.fsPath) });
      return refs.map(r => new vscode.Location(
        vscode.Uri.file(r.file),
        new vscode.Range(r.line, r.startCol, r.line, r.endCol)
      ));
    }
  }));

  // 4. Hover Information (signature, type, direction, file:line, doc comments)
  subs.push(vscode.languages.registerHoverProvider(HDL_SELECTOR, {
    provideHover(doc, position) {
      index.ensureProjectIndexed(doc.uri.fsPath);
      const info = getWordAndScopeAt(doc, position);
      if (!info) return null;
      const isVhdl = isVhdlFile(doc.uri.fsPath);
      const defs = index.findDefinitions(info.word, {
        currentFile: doc.uri.fsPath,
        scopePrefix: info.scopePrefix,
        isVhdl
      });
      if (!defs.length) return null;

      const d = defs[0];
      const langId = d.isVhdl ? 'vhdl' : 'systemverilog';
      const md = new vscode.MarkdownString();
      md.appendCodeblock(d.detail || `${d.kind} ${d.name}`, langId);
      const rel = vscode.workspace.asRelativePath(d.file);
      const meta = [`**${d.kind}**`];
      if (d.container) meta.push(`in \`${d.container}\``);
      meta.push(`\`${rel}:${d.line + 1}\``);
      md.appendMarkdown(meta.join(' · '));
      if (d.doc) {
        md.appendMarkdown('\n\n' + d.doc);
      }
      return new vscode.Hover(md, info.wordRange);
    }
  }));

  // 5. Document Outline (Cmd+Shift+O)
  subs.push(vscode.languages.registerDocumentSymbolProvider(HDL_SELECTOR, {
    provideDocumentSymbols(doc) {
      index.ensureProjectIndexed(doc.uri.fsPath);
      const syms = index.getFileSymbols(doc.uri.fsPath);
      const topLevel = [];
      const containerMap = new Map();
      const maxLine = Math.max(0, doc.lineCount - 1);

      const makeDocSym = (s) => {
        const startLine = Math.max(0, Math.min(maxLine, s.line));
        const endLine = Math.max(startLine, Math.min(maxLine, s.endLine || startLine));
        const startLineLen = doc.lineAt(startLine).text.length;
        const endLineLen = doc.lineAt(endLine).text.length;
        const selStartCol = Math.max(0, Math.min(startLineLen, s.col || 0));
        const selEndCol = Math.max(selStartCol, Math.min(startLineLen, selStartCol + s.name.length));
        const range = new vscode.Range(
          new vscode.Position(startLine, 0),
          new vscode.Position(endLine, endLineLen)
        );
        const selRange = new vscode.Range(
          new vscode.Position(startLine, selStartCol),
          new vscode.Position(startLine, selEndCol)
        );
        return new vscode.DocumentSymbol(s.name, s.detail || s.kind, toSymbolKind(s.kind), range, selRange);
      };

      for (const s of syms) {
        const ds = makeDocSym(s);
        if (!s.container) {
          topLevel.push(ds);
          containerMap.set(s.name, ds);
        } else if (containerMap.has(s.container)) {
          containerMap.get(s.container).children.push(ds);
        } else {
          topLevel.push(ds);
        }
      }
      return topLevel;
    }
  }));

  // 6. Workspace Symbol Search (Cmd+T / Open Design Unit)
  subs.push(vscode.languages.registerWorkspaceSymbolProvider({
    provideWorkspaceSymbols(query) {
      const q = (query || '').trim().toLowerCase();
      const all = index.getAllSymbols();
      const out = [];
      for (const s of all) {
        if (q && !s.name.toLowerCase().includes(q) && !s.kind.toLowerCase().includes(q)) continue;
        out.push(new vscode.SymbolInformation(
          s.name,
          toSymbolKind(s.kind),
          s.container || path.basename(s.file),
          symToLocation(s)
        ));
        if (out.length >= 200) break;
      }
      return out;
    }
  }));

  // 7. Semantic Occurrence Highlighting (same file)
  subs.push(vscode.languages.registerDocumentHighlightProvider(HDL_SELECTOR, {
    provideDocumentHighlights(doc, position) {
      index.ensureProjectIndexed(doc.uri.fsPath);
      const info = getWordAndScopeAt(doc, position);
      if (!info) return [];
      const refs = index.findReferences(info.word, {
        isVhdl: isVhdlFile(doc.uri.fsPath),
        onlyFile: doc.uri.fsPath
      });
      return refs.map(r => new vscode.DocumentHighlight(
        new vscode.Range(r.line, r.startCol, r.line, r.endCol),
        vscode.DocumentHighlightKind.Text
      ));
    }
  }));

  // 8. Rename Refactoring (F2)
  subs.push(vscode.languages.registerRenameProvider(HDL_SELECTOR, {
    prepareRename(doc, position) {
      const info = getWordAndScopeAt(doc, position);
      if (!info) throw new Error('Place cursor on an HDL identifier to rename.');
      return info.wordRange;
    },
    provideRenameEdits(doc, position, newName) {
      index.ensureProjectIndexed(doc.uri.fsPath);
      const info = getWordAndScopeAt(doc, position);
      if (!info) return null;
      const isVhdl = isVhdlFile(doc.uri.fsPath);
      const defs = index.findDefinitions(info.word, { currentFile: doc.uri.fsPath, isVhdl });
      const isLocalOnly = defs.length > 0 && defs[0].file === path.resolve(doc.uri.fsPath) &&
        (defs[0].kind === 'signal' || defs[0].kind === 'localparam' || defs[0].kind === 'process');

      const refs = index.findReferences(info.word, {
        isVhdl,
        onlyFile: isLocalOnly ? doc.uri.fsPath : undefined
      });

      const edit = new vscode.WorkspaceEdit();
      for (const r of refs) {
        edit.replace(
          vscode.Uri.file(r.file),
          new vscode.Range(r.line, r.startCol, r.line, r.endCol),
          newName
        );
      }
      return edit;
    }
  }));

  // 9. Context-Aware IntelliSense Autocomplete + Auto-Instantiation Snippets + Templates
  subs.push(vscode.languages.registerCompletionItemProvider(HDL_SELECTOR, {
    provideCompletionItems(doc, position) {
      index.ensureProjectIndexed(doc.uri.fsPath);
      const isVhdl = isVhdlFile(doc.uri.fsPath);
      const items = [];
      const seen = new Set();

      // Add language templates
      for (const tpl of getLanguageTemplates(isVhdl)) {
        const ci = new vscode.CompletionItem(tpl.label, vscode.CompletionItemKind.Snippet);
        ci.detail = tpl.detail;
        ci.insertText = new vscode.SnippetString(tpl.body);
        items.push(ci);
      }

      // Add indexed project symbols + auto-instantiation snippets for modules/entities
      for (const s of index.getAllSymbols()) {
        if (s.isVhdl !== isVhdl) continue;
        const key = `${s.kind}:${s.name}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const ci = new vscode.CompletionItem(s.name, toCompletionKind(s.kind));
        ci.detail = `${s.kind}${s.container ? ' in ' + s.container : ''} — ${path.basename(s.file)}`;
        if (s.doc) ci.documentation = new vscode.MarkdownString(s.doc);
        items.push(ci);

        if ((s.kind === 'module' || s.kind === 'entity') && s.ports && s.ports.length > 0) {
          const instItem = new vscode.CompletionItem(`${s.name} (instantiate)`, vscode.CompletionItemKind.Snippet);
          instItem.detail = `Instantiate ${s.name} with ${s.ports.length} ports`;
          instItem.insertText = new vscode.SnippetString(buildInstantiationSnippet(s));
          items.push(instItem);
        }
      }

      return items;
    }
  }, '.', ':', '`'));

  // 10. Signature Help (tasks, functions, procedures)
  subs.push(vscode.languages.registerSignatureHelpProvider(HDL_SELECTOR, {
    provideSignatureHelp(doc, position) {
      const prefix = doc.lineAt(position.line).text.slice(0, position.character);
      const m = prefix.match(/([A-Za-z_][A-Za-z0-9_$]*)\s*\([^()]*$/);
      if (!m) return null;
      const fnName = m[1];
      const defs = index.findDefinitions(fnName, {
        currentFile: doc.uri.fsPath,
        isVhdl: isVhdlFile(doc.uri.fsPath)
      }).filter(d => d.kind === 'function' || d.kind === 'task' || d.kind === 'procedure');
      if (!defs.length) return null;

      const help = new vscode.SignatureHelp();
      const sig = new vscode.SignatureInformation(defs[0].detail || `${defs[0].kind} ${defs[0].name}`);
      if (defs[0].doc) sig.documentation = new vscode.MarkdownString(defs[0].doc);
      help.signatures = [sig];
      help.activeSignature = 0;
      return help;
    }
  }, '(', ','));

  // 11. Code Lenses above every module, entity, and interface
  subs.push(vscode.languages.registerCodeLensProvider(HDL_SELECTOR, {
    provideCodeLenses(doc) {
      const cfg = vscode.workspace.getConfiguration('rtlStudio');
      if (cfg.get('showCodeLenses', true) === false) return [];
      index.ensureProjectIndexed(doc.uri.fsPath);
      const syms = index.getFileSymbols(doc.uri.fsPath);
      const lenses = [];
      for (const s of syms) {
        if (s.kind !== 'module' && s.kind !== 'entity' && s.kind !== 'interface') continue;
        const range = new vscode.Range(s.line, 0, s.line, 0);
        if (s.kind === 'module' || s.kind === 'entity') {
          lenses.push(new vscode.CodeLens(range, {
            title: '$(circuit-board) Open Schematic',
            command: 'rtlSchematic.openDiagram',
            arguments: [doc.uri]
          }));
        }
        const refs = index.findReferences(s.name, { isVhdl: s.isVhdl });
        const refCount = Math.max(0, refs.length - 1);
        lenses.push(new vscode.CodeLens(range, {
          title: `${refCount} reference${refCount === 1 ? '' : 's'}`,
          command: 'editor.action.showReferences',
          arguments: [
            doc.uri,
            new vscode.Position(s.line, Math.max(0, s.col)),
            refs.map(r => new vscode.Location(
              vscode.Uri.file(r.file),
              new vscode.Range(r.line, r.startCol, r.line, r.endCol)
            ))
          ]
        }));
      }
      return lenses;
    }
  }));

  // 12. Structural Code Folding
  subs.push(vscode.languages.registerFoldingRangeProvider(HDL_SELECTOR, {
    provideFoldingRanges(doc) {
      const isVhdl = isVhdlFile(doc.uri.fsPath);
      const ranges = [];
      const stack = [];
      const openRe = isVhdl
        ? /^\s*(?:entity|architecture|package|process|function|procedure|if|case|for|while|generate)\b/i
        : /\b(?:module|interface|package|class|function|task|begin|case|casex|casez|generate|fork|property|sequence|covergroup)\b/;
      const closeRe = isVhdl
        ? /^\s*end\b/i
        : /\b(?:endmodule|endinterface|endpackage|endclass|endfunction|endtask|end|endcase|endgenerate|join|join_any|join_none|endproperty|endsequence|endgroup)\b/;

      for (let i = 0; i < doc.lineCount; i++) {
        const text = doc.lineAt(i).text.replace(isVhdl ? /--.*$/ : /\/\/.*$/, '');
        const hasOpen = openRe.test(text);
        const hasClose = closeRe.test(text);
        if (hasOpen && !hasClose) {
          stack.push(i);
        } else if (hasClose && !hasOpen && stack.length > 0) {
          const start = stack.pop();
          if (i > start) ranges.push(new vscode.FoldingRange(start, i));
        }
      }
      return ranges;
    }
  }));

  // 13. Document Formatting
  subs.push(vscode.languages.registerDocumentFormattingEditProvider(HDL_SELECTOR, {
    provideDocumentFormattingEdits(doc, options) {
      return formatHdlDocument(doc, options);
    }
  }));

  context.subscriptions.push(...subs);
}

module.exports = { registerHdlLanguageFeatures };
