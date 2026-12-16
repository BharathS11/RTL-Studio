'use strict';

const { execFile } = require('child_process');
const path = require('path');
const toolPaths = require('./toolPaths');

const VHDL_EXTS = new Set(['.vhd', '.vhdl', '.vho', '.vht']);
const SV_EXTS = new Set(['.sv', '.svh', '.sva', '.svp']);

function detectLanguage(filePath, explicitLang) {
  if (explicitLang) {
    const l = String(explicitLang).toLowerCase();
    if (l.includes('vhdl')) return 'vhdl';
    if (l.includes('systemverilog') || l === 'sv') return 'systemverilog';
    if (l.includes('verilog')) return 'verilog';
  }
  const ext = path.extname(filePath || '').toLowerCase();
  if (VHDL_EXTS.has(ext)) return 'vhdl';
  if (SV_EXTS.has(ext)) return 'systemverilog';
  return 'verilog';
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip comments and string literals while preserving exact string length and
 * newlines so character indices map 1-to-1 to original 1-based line/column.
 */
function stripCommentsPreserveLines(text, isVhdl) {
  const out = text.split('');
  const n = out.length;
  let i = 0;
  while (i < n) {
    if (isVhdl) {
      if (out[i] === '-' && out[i + 1] === '-') {
        while (i < n && out[i] !== '\n') {
          if (out[i] !== '\r') out[i] = ' ';
          i++;
        }
        continue;
      }
      if (out[i] === '"') {
        out[i] = ' ';
        i++;
        while (i < n && out[i] !== '\n') {
          const ch = out[i];
          out[i] = ' ';
          i++;
          if (ch === '"') {
            if (out[i] === '"') {
              out[i] = ' ';
              i++;
            } else {
              break;
            }
          }
        }
        continue;
      }
    } else {
      if (out[i] === '/' && out[i + 1] === '/') {
        while (i < n && out[i] !== '\n') {
          if (out[i] !== '\r') out[i] = ' ';
          i++;
        }
        continue;
      }
      if (out[i] === '/' && out[i + 1] === '*') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
        while (i < n && !(out[i] === '*' && out[i + 1] === '/')) {
          if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' ';
          i++;
        }
        if (i + 1 < n) {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
        }
        continue;
      }
      if (out[i] === '"') {
        out[i] = ' ';
        i++;
        while (i < n && out[i] !== '\n') {
          const ch = out[i];
          out[i] = ' ';
          i++;
          if (ch === '\\' && i < n) {
            if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' ';
            i++;
          } else if (ch === '"') {
            break;
          }
        }
        continue;
      }
    }
    i++;
  }
  return out.join('');
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, col: offset - lineStarts[lo] + 1 };
}

function makeLoc(filePath, lineStarts, startOffset, endOffset) {
  const s = offsetToLineCol(lineStarts, Math.max(0, startOffset));
  const e = offsetToLineCol(lineStarts, Math.max(startOffset, endOffset ?? startOffset));
  return {
    file: filePath || '',
    startLine: s.line,
    startCol: s.col,
    endLine: e.line,
    endCol: e.col
  };
}

function extractInlineComment(rawLines, line1, isVhdl) {
  const idx = line1 - 1;
  if (idx < 0 || idx >= rawLines.length) return '';
  const re = isVhdl ? /--(.*)$/ : /\/\/(.*)$/;
  const cur = rawLines[idx].match(re);
  if (cur && cur[1].trim()) return cur[1].trim();
  if (idx > 0) {
    const prevLine = rawLines[idx - 1].trim();
    const prevRe = isVhdl ? /^--(.*)$/ : /^\/\/(.*)$/;
    const prev = prevLine.match(prevRe);
    if (prev && prev[1].trim()) return prev[1].trim();
  }
  return '';
}

function cleanExpr(expr) {
  return String(expr || '').replace(/\s+/g, ' ').trim();
}

function negateCond(cond, isVhdl) {
  const c = cleanExpr(cond);
  if (!c) return '';
  if (isVhdl) {
    if (/^not\s*\((.+)\)$/i.test(c)) return c.replace(/^not\s*\((.+)\)$/i, '$1').trim();
    return `not (${c})`;
  }
  if (/^!\s*\((.+)\)$/.test(c)) return c.replace(/^!\s*\((.+)\)$/, '$1').trim();
  if (/^!([A-Za-z_][A-Za-z0-9_.\[\]]*)$/.test(c)) return c.slice(1);
  if (/^[A-Za-z_][A-Za-z0-9_.\[\]]*$/.test(c)) return `!${c}`;
  return `!(${c})`;
}

function combineConditions(conds, isVhdl) {
  const filtered = conds.map(cleanExpr).filter(Boolean);
  if (filtered.length === 0) return '';
  if (filtered.length === 1) return filtered[0];
  return filtered.join(isVhdl ? ' and ' : ' && ');
}

function extractUnitName(clean, isVhdl, filePath) {
  if (isVhdl) {
    const ent = clean.match(/\bentity\s+([A-Za-z_][A-Za-z0-9_]*)\s+is\b/i);
    if (ent) return ent[1];
    const arch = clean.match(/\barchitecture\s+[A-Za-z_][A-Za-z0-9_]*\s+of\s+([A-Za-z_][A-Za-z0-9_]*)\s+is\b/i);
    if (arch) return arch[1];
  } else {
    const m = clean.match(/\bmodule\s+(?:automatic\s+|static\s+)?([A-Za-z_][A-Za-z0-9_$]*)/);
    if (m) return m[1];
  }
  return filePath ? path.parse(filePath).name : 'fsm';
}

// ---------------------------------------------------------------------------
// SystemVerilog / Verilog FSM Extraction
// ---------------------------------------------------------------------------

function tokenizeSv(clean, baseOffset = 0) {
  const tokens = [];
  const re = /(`?[A-Za-z_][A-Za-z0-9_$]*|[0-9]+'[bBhHdDoO][0-9a-fA-FxXzZ_?]+|[0-9]+|<=|>=|==|!=|&&|\|\||[(){}\[\];:,?=@!~&|^+\-*/<>])/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    tokens.push({
      val: m[0],
      start: baseOffset + m.index,
      end: baseOffset + m.index + m[0].length
    });
  }
  return tokens;
}

function parseSvEnumsAndParams(clean, filePath, lineStarts) {
  const enumTypes = new Map(); // typeName -> [{ name, encoding, defLoc }]
  const varToEnum = new Map(); // varName -> typeName
  const constants = new Map(); // constName -> { name, encoding, defLoc }

  const parseEnumBody = (body, bodyStartOffset) => {
    const members = [];
    let partStart = 0;
    const parts = body.split(',');
    for (const rawPart of parts) {
      const m = rawPart.match(/^\s*([A-Za-z_][A-Za-z0-9_$]*)(?:\s*=\s*([^,]+))?/);
      if (m) {
        const nameIdx = rawPart.indexOf(m[1]);
        const absStart = bodyStartOffset + partStart + Math.max(0, nameIdx);
        members.push({
          name: m[1],
          encoding: m[2] ? cleanExpr(m[2]) : null,
          defLoc: makeLoc(filePath, lineStarts, absStart, absStart + m[1].length)
        });
      }
      partStart += rawPart.length + 1;
    }
    return members;
  };

  // typedef enum [logic [..]] { ... } type_name;
  const typedefRe = /\btypedef\s+enum\b[^{;]*\{([\s\S]*?)\}\s*([A-Za-z_][A-Za-z0-9_$]*)\s*;/g;
  let m;
  while ((m = typedefRe.exec(clean)) !== null) {
    const bodyOffset = m.index + m[0].indexOf('{') + 1;
    const members = parseEnumBody(m[1], bodyOffset);
    enumTypes.set(m[2], members);
  }

  // Inline enum [logic [..]] { ... } var1, var2;
  const inlineEnumRe = /(?<!\btypedef\s+)\benum\b[^{;]*\{([\s\S]*?)\}\s*([^;]+);/g;
  let inlineIdx = 0;
  while ((m = inlineEnumRe.exec(clean)) !== null) {
    const bodyOffset = m.index + m[0].indexOf('{') + 1;
    const members = parseEnumBody(m[1], bodyOffset);
    const typeKey = `__inline_enum_${inlineIdx++}`;
    enumTypes.set(typeKey, members);
    for (const decl of m[2].split(',')) {
      const vm = decl.trim().match(/^([A-Za-z_][A-Za-z0-9_$]*)/);
      if (vm) varToEnum.set(vm[1], typeKey);
    }
  }

  // Variables declared with a typedef enum type: state_t state, next_state;
  for (const typeName of enumTypes.keys()) {
    if (typeName.startsWith('__inline_enum_')) continue;
    const varDeclRe = new RegExp(`\\b${escapeRegExp(typeName)}\\s+([^;]+);`, 'g');
    while ((m = varDeclRe.exec(clean)) !== null) {
      for (const decl of m[1].split(',')) {
        const vm = decl.trim().match(/^([A-Za-z_][A-Za-z0-9_$]*)/);
        if (vm) varToEnum.set(vm[1], typeName);
      }
    }
  }

  // localparam / parameter state constants
  const paramRe = /\b(?:localparam|parameter)\b(?:\s+(?:logic|reg|bit|int|integer|signed|unsigned))?(?:\s*\[[^\]]*\])*\s+([^;]+);/g;
  while ((m = paramRe.exec(clean)) !== null) {
    const listOffset = m.index + m[0].indexOf(m[1]);
    let rel = 0;
    for (const part of m[1].split(',')) {
      const pm = part.match(/^\s*([A-Za-z_][A-Za-z0-9_$]*)\s*=\s*(.+)$/);
      if (pm) {
        const namePos = listOffset + rel + part.indexOf(pm[1]);
        constants.set(pm[1], {
          name: pm[1],
          encoding: cleanExpr(pm[2]),
          defLoc: makeLoc(filePath, lineStarts, namePos, namePos + pm[1].length)
        });
      }
      rel += part.length + 1;
    }
  }

  // `define STATE_NAME 2'b00
  const defRe = /^[ \t]*`define\s+([A-Za-z_][A-Za-z0-9_$]*)\s+([^\r\n]+)/gm;
  while ((m = defRe.exec(clean)) !== null) {
    const namePos = m.index + m[0].indexOf(m[1]);
    const enc = cleanExpr(m[2]);
    constants.set('`' + m[1], {
      name: m[1],
      encoding: enc,
      defLoc: makeLoc(filePath, lineStarts, namePos, namePos + m[1].length)
    });
    constants.set(m[1], {
      name: m[1],
      encoding: enc,
      defLoc: makeLoc(filePath, lineStarts, namePos, namePos + m[1].length)
    });
  }

  return { enumTypes, varToEnum, constants };
}

function findSvVarDeclLoc(clean, varName, filePath, lineStarts) {
  const re = new RegExp(`\\b${escapeRegExp(varName)}\\b`);
  const m = re.exec(clean);
  if (!m) return null;
  return makeLoc(filePath, lineStarts, m.index, m.index + varName.length);
}

function splitTernaryTopLevel(expr) {
  let depth = 0;
  let qIdx = -1;
  let colonIdx = -1;
  let qDepth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      if (ch === '?') {
        if (qIdx === -1) qIdx = i;
        qDepth++;
      } else if (ch === ':') {
        qDepth--;
        if (qDepth === 0 && qIdx !== -1) {
          colonIdx = i;
          break;
        }
      }
    }
  }
  if (qIdx !== -1 && colonIdx !== -1) {
    return {
      cond: cleanExpr(expr.slice(0, qIdx)),
      whenTrue: cleanExpr(expr.slice(qIdx + 1, colonIdx)),
      whenFalse: cleanExpr(expr.slice(colonIdx + 1))
    };
  }
  return null;
}

function extractSvFsm(text, filePath, requestedVar, language) {
  const rawLines = text.split(/\r?\n/);
  const clean = stripCommentsPreserveLines(text, false);
  const lineStarts = buildLineStarts(text);
  const moduleName = extractUnitName(clean, false, filePath);
  const { enumTypes, varToEnum, constants } = parseSvEnumsAndParams(clean, filePath, lineStarts);

  // Pair state <-> next_state via sequential `lhs <= rhs;`
  let stateVar = requestedVar;
  let nextStateVar = null;

  const seqAssignRe = new RegExp(`\\b([A-Za-z_][A-Za-z0-9_$]*)\\s*<=\\s*([A-Za-z_][A-Za-z0-9_$]*)\\s*;`, 'g');
  let sm;
  while ((sm = seqAssignRe.exec(clean)) !== null) {
    const lhs = sm[1];
    const rhs = sm[2];
    if (lhs === rhs) continue;
    // Skip assignments where rhs is a known enum/constant value (like reset)
    const rhsIsStateVal = constants.has(rhs) ||
      Array.from(enumTypes.values()).some(list => list.some(e => e.name === rhs));
    if (rhsIsStateVal) continue;
    // A true next_state variable must itself be driven by an assignment in the module
    const rhsIsDriven = new RegExp(`\\b${escapeRegExp(rhs)}\\s*(?:<=|=(?!=))`).test(clean);
    if (!rhsIsDriven) continue;
    if (lhs === requestedVar) {
      nextStateVar = rhs;
      break;
    }
    if (rhs === requestedVar) {
      // User right-clicked on `next_state`; switch primary stateVar to `state`
      stateVar = lhs;
      nextStateVar = rhs;
      break;
    }
  }

  const targetVars = new Set([stateVar]);
  if (nextStateVar) targetVars.add(nextStateVar);

  const knownStates = new Map(); // name -> { name, encoding, defLoc, caseLoc }
  const enumKey = varToEnum.get(stateVar) || (nextStateVar && varToEnum.get(nextStateVar));
  if (enumKey && enumTypes.has(enumKey)) {
    for (const m of enumTypes.get(enumKey)) {
      knownStates.set(m.name, { name: m.name, encoding: m.encoding, defLoc: m.defLoc, caseLoc: null });
    }
  }

  const ensureState = (name, loc = null, isCaseBranch = false) => {
    const cleanName = name.replace(/^`/, '');
    if (!knownStates.has(cleanName)) {
      const c = constants.get(name) || constants.get(cleanName);
      knownStates.set(cleanName, {
        name: cleanName,
        encoding: c ? c.encoding : null,
        defLoc: c ? c.defLoc : loc,
        caseLoc: isCaseBranch ? loc : null
      });
    } else if (isCaseBranch && loc && !knownStates.get(cleanName).caseLoc) {
      knownStates.get(cleanName).caseLoc = loc;
    }
    return cleanName;
  };

  // Detect reset state & condition
  let resetState = null;
  let resetCondition = null;
  let resetLoc = null;
  const rstBlockRe = new RegExp(
    `\\bif\\s*\\(([^)]*(?:rst|reset|arst|srst)[^)]*)\\)\\s*(?:begin\\b([\\s\\S]*?)\\bend\\b|([^;]+;))`,
    'gi'
  );
  let rm;
  while ((rm = rstBlockRe.exec(clean)) !== null) {
    const cond = cleanExpr(rm[1]);
    const body = rm[2] || rm[3] || '';
    const assignRe = new RegExp(`\\b${escapeRegExp(stateVar)}\\s*<=\\s*(\`?[A-Za-z_][A-Za-z0-9_$]*|[0-9]+'[bBhHdDoO][0-9a-fA-FxXzZ_]+)\\s*;`);
    const am = assignRe.exec(body);
    if (am) {
      const absOff = rm.index + rm[0].indexOf(am[0]);
      resetCondition = cond;
      resetState = ensureState(am[1], makeLoc(filePath, lineStarts, absOff, absOff + am[0].length));
      resetLoc = makeLoc(filePath, lineStarts, absOff, absOff + am[0].length);
      break;
    }
  }

  const transitions = [];
  const recordAssignment = (fromState, rhsRaw, condStack, offsetStart, offsetEnd, isDefaultBranch) => {
    const rhs = cleanExpr(rhsRaw);
    if (!rhs) return;
    const ternary = splitTernaryTopLevel(rhs);
    if (ternary) {
      recordAssignment(fromState, ternary.whenTrue, [...condStack, ternary.cond], offsetStart, offsetEnd, isDefaultBranch);
      recordAssignment(fromState, ternary.whenFalse, [...condStack, negateCond(ternary.cond, false)], offsetStart, offsetEnd, isDefaultBranch);
      return;
    }

    const loc = makeLoc(filePath, lineStarts, offsetStart, offsetEnd);
    const comment = extractInlineComment(rawLines, loc.startLine, false);
    const condition = combineConditions(condStack, false);

    if (rhs === stateVar) {
      transitions.push({
        from: fromState,
        to: fromState,
        condition,
        comment,
        isSelfLoop: true,
        isUnresolved: false,
        isDefault: Boolean(isDefaultBranch),
        loc
      });
      return;
    }

    const simpleIdent = rhs.match(/^(`?[A-Za-z_][A-Za-z0-9_$]*|[0-9]+'[bBhHdDoO][0-9a-fA-FxXzZ_]+)$/);
    if (simpleIdent) {
      const token = simpleIdent[1];
      const stripped = token.replace(/^`/, '');
      // Ignore assigning nextStateVar to stateVar in sequential block
      if (targetVars.has(stripped)) return;
      const isKnown = knownStates.has(stripped) || constants.has(token) || constants.has(stripped) || /^[A-Z0-9_]+$/.test(stripped) || /^[0-9]+'/.test(token);
      if (isKnown) {
        const toName = ensureState(token, loc);
        transitions.push({
          from: fromState,
          to: toName,
          condition,
          comment,
          isSelfLoop: fromState === toName,
          isUnresolved: false,
          isDefault: Boolean(isDefaultBranch),
          loc
        });
        return;
      }
    }

    // Dynamic / unresolved next state
    transitions.push({
      from: fromState,
      to: '?',
      condition: condition ? `${condition} [${rhs}]` : `[${rhs}]`,
      comment,
      isSelfLoop: false,
      isUnresolved: true,
      isDefault: Boolean(isDefaultBranch),
      loc
    });
  };

  // Walk statements inside a case branch using tokens
  const tokens = tokenizeSv(clean, 0);

  const skipBalanced = (idx, openTok, closeTok) => {
    let depth = 0;
    let i = idx;
    while (i < tokens.length) {
      if (tokens[i].val === openTok) depth++;
      else if (tokens[i].val === closeTok) {
        depth--;
        if (depth <= 0) return i + 1;
      }
      i++;
    }
    return i;
  };

  const readParenExpr = (idx) => {
    if (idx >= tokens.length || tokens[idx].val !== '(') return { expr: '', nextIdx: idx };
    const startOff = tokens[idx].end;
    const endIdx = skipBalanced(idx, '(', ')');
    const endOff = endIdx > idx + 1 ? tokens[endIdx - 1].start : startOff;
    return { expr: cleanExpr(clean.slice(startOff, endOff)), nextIdx: endIdx };
  };

  const parseStatement = (idx, endBound, fromState, condStack, isDefaultBranch) => {
    if (idx >= endBound) return idx;
    const t = tokens[idx];

    if (t.val === 'begin') {
      let i = idx + 1;
      // Optional block label: `begin : label_name`
      if (i + 1 < endBound && tokens[i].val === ':') i += 2;
      while (i < endBound && tokens[i].val !== 'end') {
        const nextI = parseStatement(i, endBound, fromState, condStack, isDefaultBranch);
        i = nextI > i ? nextI : i + 1;
      }
      return i < endBound && tokens[i].val === 'end' ? i + 1 : i;
    }

    if (t.val === 'if') {
      const { expr: cond, nextIdx } = readParenExpr(idx + 1);
      let i = parseStatement(nextIdx, endBound, fromState, [...condStack, cond], isDefaultBranch);
      const negStack = [...condStack, negateCond(cond, false)];
      while (i < endBound && tokens[i].val === 'else') {
        i++;
        if (i < endBound && tokens[i].val === 'if') {
          const { expr: eCond, nextIdx: eNext } = readParenExpr(i + 1);
          i = parseStatement(eNext, endBound, fromState, [...negStack, eCond], isDefaultBranch);
          negStack.push(negateCond(eCond, false));
        } else {
          i = parseStatement(i, endBound, fromState, negStack, isDefaultBranch);
          break;
        }
      }
      return i;
    }

    if (t.val === 'case' || t.val === 'casez' || t.val === 'casex') {
      // Nested case inside a state branch: skip to matching endcase
      let depth = 0;
      let i = idx;
      while (i < endBound) {
        if (tokens[i].val === 'case' || tokens[i].val === 'casez' || tokens[i].val === 'casex') depth++;
        else if (tokens[i].val === 'endcase') {
          depth--;
          if (depth <= 0) return i + 1;
        }
        i++;
      }
      return i;
    }

    // Assignment statement: target <= expr; or target = expr;
    if (targetVars.has(t.val) && idx + 1 < endBound && (tokens[idx + 1].val === '<=' || tokens[idx + 1].val === '=')) {
      const rhsStart = tokens[idx + 1].end;
      let i = idx + 2;
      while (i < endBound && tokens[i].val !== ';') i++;
      const rhsEnd = i < endBound ? tokens[i].start : tokens[Math.min(i, endBound - 1)].end;
      recordAssignment(fromState, clean.slice(rhsStart, rhsEnd), condStack, t.start, rhsEnd, isDefaultBranch);
      return i < endBound ? i + 1 : i;
    }

    // Skip generic statement until `;`
    let i = idx;
    while (i < endBound && tokens[i].val !== ';' && tokens[i].val !== 'end' && tokens[i].val !== 'endcase') {
      if (tokens[i].val === '(') i = skipBalanced(i, '(', ')');
      else i++;
    }
    return i < endBound && tokens[i].val === ';' ? i + 1 : i;
  };

  // Find all `case (stateVar)` / `casez (stateVar)` / `casex (stateVar)` blocks
  let foundCase = false;
  for (let i = 0; i < tokens.length; i++) {
    const tv = tokens[i].val;
    if (tv !== 'case' && tv !== 'casez' && tv !== 'casex') continue;
    const { expr: caseExpr, nextIdx } = readParenExpr(i + 1);
    const isOneHotCase = caseExpr === "1'b1" || caseExpr === '1';
    const isTargetCase = caseExpr === stateVar;
    if (!isTargetCase && !isOneHotCase) continue;

    // Locate matching endcase
    let depth = 1;
    let endCaseIdx = nextIdx;
    while (endCaseIdx < tokens.length && depth > 0) {
      const w = tokens[endCaseIdx].val;
      if (w === 'case' || w === 'casez' || w === 'casex') depth++;
      else if (w === 'endcase') depth--;
      if (depth > 0) endCaseIdx++;
    }

    // For one-hot `case (1'b1)`, verify branches reference `stateVar[...]`
    if (isOneHotCase) {
      const slice = clean.slice(tokens[nextIdx]?.start || 0, tokens[endCaseIdx]?.start || 0);
      if (!new RegExp(`\\b${escapeRegExp(stateVar)}\\s*\\[`).test(slice)) continue;
    }

    foundCase = true;
    let cur = nextIdx;
    while (cur < endCaseIdx) {
      // Parse case item label(s) up to `:`
      const labelStart = cur;
      let colonIdx = -1;
      let pDepth = 0;
      let scan = cur;
      while (scan < endCaseIdx) {
        const w = tokens[scan].val;
        if (w === '(' || w === '[') pDepth++;
        else if (w === ')' || w === ']') pDepth = Math.max(0, pDepth - 1);
        else if (w === ':' && pDepth === 0) {
          colonIdx = scan;
          break;
        } else if ((w === ';' || w === 'begin' || w === 'endcase') && pDepth === 0) {
          break;
        }
        scan++;
      }
      if (colonIdx === -1) {
        cur++;
        continue;
      }

      const rawLabelStr = clean.slice(tokens[labelStart].start, tokens[colonIdx].start).trim();
      const labelLoc = makeLoc(filePath, lineStarts, tokens[labelStart].start, tokens[colonIdx].start);
      const isDefault = /^default\b/.test(rawLabelStr);
      const branchStates = [];

      if (isDefault) {
        branchStates.push('default');
      } else {
        for (const item of rawLabelStr.split(',')) {
          const trimmed = item.trim();
          if (isOneHotCase) {
            const oh = trimmed.match(new RegExp(`^${escapeRegExp(stateVar)}\\s*\\[\\s*([^\\]]+)\\s*\\]$`));
            if (oh) branchStates.push(ensureState(oh[1].trim(), labelLoc, true));
          } else if (/^(`?[A-Za-z_][A-Za-z0-9_$]*|[0-9]+'[bBhHdDoO][0-9a-fA-FxXzZ_]+)$/.test(trimmed)) {
            branchStates.push(ensureState(trimmed, labelLoc, true));
          }
        }
      }

      // Parse the branch body statement (either `begin ... end` or a single statement)
      const bodyStart = colonIdx + 1;
      if (branchStates.length === 0) {
        cur = parseStatement(bodyStart, endCaseIdx, '__skip__', [], false);
      } else {
        let nextCur = bodyStart;
        for (const st of branchStates) {
          if (st === 'default') {
            // Only record default transitions if they point to a recovery state and user has default branch
            const beforeLen = transitions.length;
            nextCur = parseStatement(bodyStart, endCaseIdx, 'default', [], true);
            // Drop `default -> default` self-loops
            for (let k = transitions.length - 1; k >= beforeLen; k--) {
              if (transitions[k].from === 'default') {
                if (transitions[k].to === 'default' || transitions[k].isSelfLoop) {
                  transitions.splice(k, 1);
                } else {
                  ensureState('default', labelLoc, true);
                }
              }
            }
          } else {
            nextCur = parseStatement(bodyStart, endCaseIdx, st, [], false);
          }
        }
        cur = nextCur;
      }
    }
    i = endCaseIdx;
  }

  // Fallback: if no `case (state)` found, scan `if (state == S)` chains
  if (!foundCase) {
    const eqRe = new RegExp(`\\bif\\s*\\(\\s*${escapeRegExp(stateVar)}\\s*==\\s*(\`?[A-Za-z_][A-Za-z0-9_$]*)\\s*\\)`, 'g');
    let em;
    while ((em = eqRe.exec(clean)) !== null) {
      const fromSt = ensureState(em[1], makeLoc(filePath, lineStarts, em.index, em.index + em[0].length), true);
      const afterOff = em.index + em[0].length;
      const startTokIdx = tokens.findIndex(t => t.start >= afterOff);
      if (startTokIdx >= 0) {
        parseStatement(startTokIdx, tokens.length, fromSt, [], false);
      }
    }
  }

  return finalizeFsmModel({
    stateVar,
    nextStateVar,
    language,
    moduleName,
    filePath,
    stateVarLoc: findSvVarDeclLoc(clean, stateVar, filePath, lineStarts),
    resetState,
    resetCondition,
    resetLoc,
    knownStates,
    transitions
  });
}

// ---------------------------------------------------------------------------
// VHDL FSM Extraction
// ---------------------------------------------------------------------------

function parseVhdlTypesAndConstants(clean, filePath, lineStarts) {
  const enumTypes = new Map(); // lowerTypeName -> [{ name, encoding, defLoc }]
  const varToEnum = new Map(); // lowerVarName -> lowerTypeName
  const constants = new Map(); // lowerConstName -> { name, encoding, defLoc }

  // type state_t is (IDLE, RUN, DONE);
  const typeRe = /\btype\s+([A-Za-z_][A-Za-z0-9_]*)\s+is\s*\(([\s\S]*?)\)\s*;/gi;
  let m;
  while ((m = typeRe.exec(clean)) !== null) {
    const bodyOffset = m.index + m[0].indexOf('(') + 1;
    const members = [];
    let rel = 0;
    for (const part of m[2].split(',')) {
      const mm = part.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*$/);
      if (mm) {
        const pos = bodyOffset + rel + part.indexOf(mm[1]);
        members.push({
          name: mm[1],
          encoding: null,
          defLoc: makeLoc(filePath, lineStarts, pos, pos + mm[1].length)
        });
      }
      rel += part.length + 1;
    }
    if (members.length > 0) {
      enumTypes.set(m[1].toLowerCase(), members);
    }
  }

  // signal/variable s1, s2 : state_t ...;
  const sigRe = /\b(?:signal|variable)\s+([^:;]+?)\s*:\s*([A-Za-z_][A-Za-z0-9_]*)/gi;
  while ((m = sigRe.exec(clean)) !== null) {
    const tLow = m[2].toLowerCase();
    if (!enumTypes.has(tLow)) continue;
    for (const v of m[1].split(',')) {
      const vm = v.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)$/);
      if (vm) varToEnum.set(vm[1].toLowerCase(), tLow);
    }
  }

  // constant ST_IDLE : std_logic_vector(...) := "00";
  const constRe = /\bconstant\s+([A-Za-z_][A-Za-z0-9_]*)\s*:[^:;]*:=\s*([^;]+);/gi;
  while ((m = constRe.exec(clean)) !== null) {
    const pos = m.index + m[0].indexOf(m[1]);
    constants.set(m[1].toLowerCase(), {
      name: m[1],
      encoding: cleanExpr(m[2]),
      defLoc: makeLoc(filePath, lineStarts, pos, pos + m[1].length)
    });
  }

  return { enumTypes, varToEnum, constants };
}

function findVhdlVarDeclLoc(clean, varName, filePath, lineStarts) {
  const re = new RegExp(`\\b(?:signal|variable)\\s+[^:;]*\\b(${escapeRegExp(varName)})\\b`, 'i');
  const m = re.exec(clean);
  if (m) {
    const idx = m.index + m[0].toLowerCase().lastIndexOf(varName.toLowerCase());
    return makeLoc(filePath, lineStarts, idx, idx + varName.length);
  }
  const anyRe = new RegExp(`\\b${escapeRegExp(varName)}\\b`, 'i');
  const am = anyRe.exec(clean);
  return am ? makeLoc(filePath, lineStarts, am.index, am.index + varName.length) : null;
}

function tokenizeVhdl(clean) {
  const tokens = [];
  const re = /([A-Za-z_][A-Za-z0-9_]*|[0-9]+|<=|:=|=>|\/=|[();,|])/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    tokens.push({
      val: m[0],
      low: m[0].toLowerCase(),
      start: m.index,
      end: m.index + m[0].length
    });
  }
  return tokens;
}

function extractVhdlFsm(text, filePath, requestedVar) {
  const rawLines = text.split(/\r?\n/);
  const clean = stripCommentsPreserveLines(text, true);
  const lineStarts = buildLineStarts(text);
  const moduleName = extractUnitName(clean, true, filePath);
  const { enumTypes, varToEnum, constants } = parseVhdlTypesAndConstants(clean, filePath, lineStarts);

  let stateVar = requestedVar;
  let nextStateVar = null;

  // Detect 2-process `state <= next_state;` pairing
  const seqPairRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*<=\s*([A-Za-z_][A-Za-z0-9_]*)\s*;/gi;
  let pm;
  while ((pm = seqPairRe.exec(clean)) !== null) {
    const lhs = pm[1];
    const rhs = pm[2];
    if (lhs.toLowerCase() === rhs.toLowerCase()) continue;
    const rhsLow = rhs.toLowerCase();
    const rhsIsStateVal = constants.has(rhsLow) ||
      Array.from(enumTypes.values()).some(list => list.some(e => e.name.toLowerCase() === rhsLow));
    if (rhsIsStateVal) continue;
    // A true next_state signal/variable must itself be driven by an assignment
    const rhsIsDriven = new RegExp(`\\b${escapeRegExp(rhs)}\\s*(?:<=|:=)`, 'i').test(clean);
    if (!rhsIsDriven) continue;
    if (lhs.toLowerCase() === requestedVar.toLowerCase()) {
      stateVar = lhs;
      nextStateVar = rhs;
      break;
    }
    if (rhs.toLowerCase() === requestedVar.toLowerCase()) {
      stateVar = lhs;
      nextStateVar = rhs;
      break;
    }
  }

  const targetVarsLow = new Set([stateVar.toLowerCase()]);
  if (nextStateVar) targetVarsLow.add(nextStateVar.toLowerCase());

  const knownStates = new Map(); // lowerName -> { name, encoding, defLoc, caseLoc }
  const enumKey = varToEnum.get(stateVar.toLowerCase()) || (nextStateVar && varToEnum.get(nextStateVar.toLowerCase()));
  if (enumKey && enumTypes.has(enumKey)) {
    for (const m of enumTypes.get(enumKey)) {
      knownStates.set(m.name.toLowerCase(), { name: m.name, encoding: m.encoding, defLoc: m.defLoc, caseLoc: null });
    }
  }

  const ensureState = (rawName, loc = null, isCaseBranch = false) => {
    const low = rawName.toLowerCase();
    if (!knownStates.has(low)) {
      const c = constants.get(low);
      knownStates.set(low, {
        name: c ? c.name : rawName,
        encoding: c ? c.encoding : null,
        defLoc: c ? c.defLoc : loc,
        caseLoc: isCaseBranch ? loc : null
      });
    } else if (isCaseBranch && loc && !knownStates.get(low).caseLoc) {
      knownStates.get(low).caseLoc = loc;
    }
    return knownStates.get(low).name;
  };

  // Detect reset state: `if <rst_cond> then ... state <= IDLE;`
  let resetState = null;
  let resetCondition = null;
  let resetLoc = null;
  const rstRe = /\bif\s+([^;]*?(?:rst|reset|arst|srst)[^;]*?)\s+then\b([\s\S]*?)(?:\belsif\b|\belse\b|\bend\s+if\b)/gi;
  let rm;
  while ((rm = rstRe.exec(clean)) !== null) {
    const cond = cleanExpr(rm[1]);
    const body = rm[2] || '';
    const assignRe = new RegExp(`\\b${escapeRegExp(stateVar)}\\s*(?:<=|:=)\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*;`, 'i');
    const am = assignRe.exec(body);
    if (am && !targetVarsLow.has(am[1].toLowerCase())) {
      const absOff = rm.index + rm[0].indexOf(am[0]);
      resetCondition = cond;
      resetState = ensureState(am[1], makeLoc(filePath, lineStarts, absOff, absOff + am[0].length));
      resetLoc = makeLoc(filePath, lineStarts, absOff, absOff + am[0].length);
      break;
    }
  }

  const transitions = [];
  const recordAssignment = (fromState, rhsRaw, condStack, offsetStart, offsetEnd, isDefaultBranch) => {
    const rhs = cleanExpr(rhsRaw);
    if (!rhs) return;
    const loc = makeLoc(filePath, lineStarts, offsetStart, offsetEnd);
    const comment = extractInlineComment(rawLines, loc.startLine, true);
    const condition = combineConditions(condStack, true);

    if (rhs.toLowerCase() === stateVar.toLowerCase()) {
      transitions.push({
        from: fromState,
        to: fromState,
        condition,
        comment,
        isSelfLoop: true,
        isUnresolved: false,
        isDefault: Boolean(isDefaultBranch),
        loc
      });
      return;
    }

    const simple = rhs.match(/^([A-Za-z_][A-Za-z0-9_]*)$/);
    if (simple) {
      const low = simple[1].toLowerCase();
      if (targetVarsLow.has(low)) return;
      const isKnown = knownStates.has(low) || constants.has(low) || /^[A-Z0-9_]+$/.test(simple[1]);
      if (isKnown) {
        const toName = ensureState(simple[1], loc);
        transitions.push({
          from: fromState,
          to: toName,
          condition,
          comment,
          isSelfLoop: fromState.toLowerCase() === toName.toLowerCase(),
          isUnresolved: false,
          isDefault: Boolean(isDefaultBranch),
          loc
        });
        return;
      }
    }

    transitions.push({
      from: fromState,
      to: '?',
      condition: condition ? `${condition} [${rhs}]` : `[${rhs}]`,
      comment,
      isSelfLoop: false,
      isUnresolved: true,
      isDefault: Boolean(isDefaultBranch),
      loc
    });
  };

  const tokens = tokenizeVhdl(clean);

  const parseVhdlBlock = (startIdx, endBound, fromState, condStack, isDefaultBranch) => {
    let i = startIdx;
    while (i < endBound) {
      const t = tokens[i];
      if (t.low === 'elsif' || t.low === 'else' || t.low === 'when') break;
      if (t.low === 'end' && i + 1 < endBound && (tokens[i + 1].low === 'if' || tokens[i + 1].low === 'case' || tokens[i + 1].low === 'process')) {
        break;
      }

      if (t.low === 'if') {
        // Scan until `then`
        let thenIdx = i + 1;
        while (thenIdx < endBound && tokens[thenIdx].low !== 'then') thenIdx++;
        if (thenIdx >= endBound) break;
        const cond = cleanExpr(clean.slice(tokens[i].end, tokens[thenIdx].start));
        i = parseVhdlBlock(thenIdx + 1, endBound, fromState, [...condStack, cond], isDefaultBranch);
        const negStack = [...condStack, negateCond(cond, true)];

        while (i < endBound && tokens[i].low === 'elsif') {
          let eThen = i + 1;
          while (eThen < endBound && tokens[eThen].low !== 'then') eThen++;
          if (eThen >= endBound) break;
          const eCond = cleanExpr(clean.slice(tokens[i].end, tokens[eThen].start));
          i = parseVhdlBlock(eThen + 1, endBound, fromState, [...negStack, eCond], isDefaultBranch);
          negStack.push(negateCond(eCond, true));
        }

        if (i < endBound && tokens[i].low === 'else') {
          i = parseVhdlBlock(i + 1, endBound, fromState, negStack, isDefaultBranch);
        }

        if (i + 1 < endBound && tokens[i].low === 'end' && tokens[i + 1].low === 'if') {
          i += 2;
          if (i < endBound && tokens[i].val === ';') i++;
        }
        continue;
      }

      if (t.low === 'case') {
        // Nested case inside branch: skip to matching `end case;`
        let depth = 0;
        while (i < endBound) {
          if (tokens[i].low === 'case' && (i === 0 || tokens[i - 1].low !== 'end')) depth++;
          else if (tokens[i].low === 'end' && i + 1 < endBound && tokens[i + 1].low === 'case') {
            depth--;
            i += 2;
            if (i < endBound && tokens[i].val === ';') i++;
            if (depth <= 0) break;
            continue;
          }
          i++;
        }
        continue;
      }

      // Assignment: target <= expr; or target := expr;
      if (targetVarsLow.has(t.low) && i + 1 < endBound && (tokens[i + 1].val === '<=' || tokens[i + 1].val === ':=')) {
        const rhsStart = tokens[i + 1].end;
        let semi = i + 2;
        while (semi < endBound && tokens[semi].val !== ';') semi++;
        const rhsEnd = semi < endBound ? tokens[semi].start : tokens[Math.min(semi, endBound - 1)].end;
        recordAssignment(fromState, clean.slice(rhsStart, rhsEnd), condStack, t.start, rhsEnd, isDefaultBranch);
        i = semi < endBound ? semi + 1 : semi;
        continue;
      }

      i++;
    }
    return i;
  };

  // Find `case <stateVar> is ... end case;`
  let foundCase = false;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].low !== 'case' || (i > 0 && tokens[i - 1].low === 'end')) continue;
    let isIdx = i + 1;
    while (isIdx < tokens.length && tokens[isIdx].low !== 'is' && tokens[isIdx].val !== ';') isIdx++;
    if (isIdx >= tokens.length || tokens[isIdx].low !== 'is') continue;

    const caseExpr = cleanExpr(clean.slice(tokens[i].end, tokens[isIdx].start));
    if (caseExpr.toLowerCase() !== stateVar.toLowerCase()) continue;

    // Locate matching `end case`
    let depth = 1;
    let endCaseIdx = isIdx + 1;
    while (endCaseIdx < tokens.length && depth > 0) {
      if (tokens[endCaseIdx].low === 'case' && tokens[endCaseIdx - 1]?.low !== 'end') depth++;
      else if (tokens[endCaseIdx].low === 'end' && tokens[endCaseIdx + 1]?.low === 'case') {
        depth--;
        if (depth === 0) break;
      }
      endCaseIdx++;
    }

    foundCase = true;
    let cur = isIdx + 1;
    while (cur < endCaseIdx) {
      if (tokens[cur].low !== 'when') {
        cur++;
        continue;
      }
      const whenStart = cur + 1;
      let arrowIdx = whenStart;
      while (arrowIdx < endCaseIdx && tokens[arrowIdx].val !== '=>') arrowIdx++;
      if (arrowIdx >= endCaseIdx) break;

      const labelText = clean.slice(tokens[whenStart].start, tokens[arrowIdx].start).trim();
      const labelLoc = makeLoc(filePath, lineStarts, tokens[whenStart].start, tokens[arrowIdx].start);
      const isOthers = /^others$/i.test(labelText);
      const branchStates = [];
      if (isOthers) {
        branchStates.push('others');
      } else {
        for (const item of labelText.split('|')) {
          const trimmed = item.trim();
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
            branchStates.push(ensureState(trimmed, labelLoc, true));
          }
        }
      }

      const bodyStart = arrowIdx + 1;
      let nextCur = bodyStart;
      for (const st of branchStates) {
        if (st === 'others') {
          const beforeLen = transitions.length;
          nextCur = parseVhdlBlock(bodyStart, endCaseIdx, 'others', [], true);
          for (let k = transitions.length - 1; k >= beforeLen; k--) {
            if (transitions[k].from === 'others') {
              if (transitions[k].to === 'others' || transitions[k].isSelfLoop) {
                transitions.splice(k, 1);
              } else {
                ensureState('others', labelLoc, true);
              }
            }
          }
        } else {
          nextCur = parseVhdlBlock(bodyStart, endCaseIdx, st, [], false);
        }
      }
      cur = nextCur > arrowIdx ? nextCur : arrowIdx + 1;
    }

    i = endCaseIdx + 1;
  }

  // Fallback: `if state = S1 then ... elsif state = S2 then ...`
  if (!foundCase) {
    const eqRe = new RegExp(`\\b(?:if|elsif)\\s+${escapeRegExp(stateVar)}\\s*=\\s*([A-Za-z_][A-Za-z0-9_]*)\\s+then\\b`, 'gi');
    let em;
    while ((em = eqRe.exec(clean)) !== null) {
      const fromSt = ensureState(em[1], makeLoc(filePath, lineStarts, em.index, em.index + em[0].length), true);
      const afterOff = em.index + em[0].length;
      const startTok = tokens.findIndex(t => t.start >= afterOff);
      if (startTok >= 0) {
        parseVhdlBlock(startTok, tokens.length, fromSt, [], false);
      }
    }
  }

  // Convert knownStates map keys to canonical names for finalizeFsmModel
  const canonicalStates = new Map();
  for (const st of knownStates.values()) {
    canonicalStates.set(st.name, st);
  }

  return finalizeFsmModel({
    stateVar,
    nextStateVar,
    language: 'vhdl',
    moduleName,
    filePath,
    stateVarLoc: findVhdlVarDeclLoc(clean, stateVar, filePath, lineStarts),
    resetState,
    resetCondition,
    resetLoc,
    knownStates: canonicalStates,
    transitions
  });
}

// ---------------------------------------------------------------------------
// Finalize Graph + Dead / Unused / Unresolved State Analysis
// ---------------------------------------------------------------------------

function finalizeFsmModel({
  stateVar,
  nextStateVar,
  language,
  moduleName,
  filePath,
  stateVarLoc,
  resetState,
  resetCondition,
  resetLoc,
  knownStates,
  transitions
}) {
  // Deduplicate identical (from, to, condition) edges while keeping earliest source line
  const dedup = [];
  const seenEdge = new Set();
  for (const tr of transitions) {
    const key = `${tr.from}|${tr.to}|${tr.condition}`;
    if (seenEdge.has(key)) continue;
    seenEdge.add(key);
    dedup.push({ ...tr, id: `tr:${dedup.length}` });
  }

  const incomingCount = new Map();
  const outgoingCount = new Map();
  const outgoingNonSelf = new Map();
  let hasUnresolved = false;

  for (const tr of dedup) {
    outgoingCount.set(tr.from, (outgoingCount.get(tr.from) || 0) + 1);
    incomingCount.set(tr.to, (incomingCount.get(tr.to) || 0) + 1);
    if (!tr.isSelfLoop) {
      outgoingNonSelf.set(tr.from, (outgoingNonSelf.get(tr.from) || 0) + 1);
    }
    if (tr.isUnresolved) hasUnresolved = true;
  }

  const states = [];
  for (const st of knownStates.values()) {
    const inc = incomingCount.get(st.name) || 0;
    const out = outgoingCount.get(st.name) || 0;
    const isReset = Boolean(resetState && st.name === resetState);
    const isUnused = !isReset && inc === 0 && out === 0;
    const isDead = !isUnused && out === 0;
    states.push({
      id: st.name,
      name: st.name,
      encoding: st.encoding || null,
      isReset,
      isDead,
      isUnused,
      isUnresolved: false,
      incomingCount: inc,
      outgoingCount: out,
      defLoc: st.defLoc || null,
      caseLoc: st.caseLoc || null
    });
  }

  if (hasUnresolved) {
    states.push({
      id: '?',
      name: '?',
      encoding: null,
      isReset: false,
      isDead: false,
      isUnused: false,
      isUnresolved: true,
      incomingCount: incomingCount.get('?') || 0,
      outgoingCount: 0,
      defLoc: null,
      caseLoc: null
    });
  }

  return {
    stateVar,
    nextStateVar,
    language,
    moduleName,
    filePath: filePath || '',
    stateVarLoc,
    resetState: resetState || null,
    resetCondition: resetCondition || null,
    resetLoc: resetLoc || null,
    states,
    transitions: dedup
  };
}

/**
 * Extract an FSM diagram model for `stateVar` from VHDL, Verilog, or SystemVerilog text.
 */
function extractFsm({ text, filePath = '', stateVar, language }) {
  const lang = detectLanguage(filePath, language);
  if (lang === 'vhdl') {
    return extractVhdlFsm(text || '', filePath, stateVar);
  }
  return extractSvFsm(text || '', filePath, stateVar, lang);
}

/**
 * Auto-detect candidate FSM state variables in an HDL file (used when the user
 * invokes Show FSM Diagram without a specific identifier selected).
 */
function detectFsmVariables(text, filePath = '', language) {
  const lang = detectLanguage(filePath, language);
  const isVhdl = lang === 'vhdl';
  const clean = stripCommentsPreserveLines(text || '', isVhdl);
  const candidates = new Set();

  if (isVhdl) {
    const { varToEnum } = parseVhdlTypesAndConstants(clean, filePath, buildLineStarts(text || ''));
    const caseRe = /\bcase\s+([A-Za-z_][A-Za-z0-9_]*)\s+is\b/gi;
    let m;
    while ((m = caseRe.exec(clean)) !== null) {
      candidates.add(m[1]);
    }
    for (const vLow of varToEnum.keys()) {
      const orig = clean.match(new RegExp(`\\b(${escapeRegExp(vLow)})\\b`, 'i'));
      if (orig) candidates.add(orig[1]);
    }
  } else {
    const { varToEnum } = parseSvEnumsAndParams(clean, filePath, buildLineStarts(text || ''));
    const caseRe = /\b(?:unique\s+|priority\s+)?(?:case|casez|casex)\s*\(\s*([A-Za-z_][A-Za-z0-9_$]*)\s*\)/g;
    let m;
    while ((m = caseRe.exec(clean)) !== null) {
      candidates.add(m[1]);
    }
    for (const v of varToEnum.keys()) candidates.add(v);
  }

  // Filter to candidates that actually yield at least 1 state or transition
  const valid = [];
  const seenPrimary = new Set();
  for (const name of candidates) {
    const fsm = extractFsm({ text, filePath, stateVar: name, language: lang });
    const key = isVhdl ? fsm.stateVar.toLowerCase() : fsm.stateVar;
    if (seenPrimary.has(key)) continue;
    if (fsm.states.length > 0 && (fsm.transitions.length > 0 || fsm.states.length >= 2)) {
      seenPrimary.add(key);
      valid.push({
        stateVar: fsm.stateVar,
        nextStateVar: fsm.nextStateVar,
        stateCount: fsm.states.length,
        transitionCount: fsm.transitions.length
      });
    }
  }
  return valid;
}

// ---------------------------------------------------------------------------
// Graphviz `dot` Layout for FSM Diagrams (with circular JS fallback)
// ---------------------------------------------------------------------------

function measureStateNode(st) {
  if (st.isUnresolved) return { w: 46, h: 46 };
  const labelLen = Math.max(st.name.length, st.encoding ? st.encoding.length + 2 : 0);
  const w = Math.max(96, Math.min(220, Math.ceil(labelLen * 7.8 + 36)));
  const h = st.encoding ? 46 : 38;
  return { w, h };
}

function computeFallbackFsmLayout(fsm, rankdir = 'LR') {
  const states = fsm.states || [];
  const trans = fsm.transitions || [];
  const positions = {};
  const pad = 140;
  const n = Math.max(1, states.length);

  if (n === 1) {
    const sz = measureStateNode(states[0]);
    positions[states[0].id] = { x: pad, y: pad, w: sz.w, h: sz.h };
    return { width: sz.w + pad * 2, height: sz.h + pad * 2, positions, edges: {} };
  }

  const maxCondLen = trans.reduce((m, t) => Math.max(m, (t.condition || '').length), 0);
  const densityBoost = maxCondLen > 18 || trans.length > 6 ? 1.55 : 1.15;

  // Place reset state first, then lay out on a spacious ellipse
  const ordered = [...states].sort((a, b) => (a.isReset === b.isReset ? 0 : (a.isReset ? -1 : 1)));
  const rx = Math.round(Math.max(260, n * 76) * densityBoost);
  const ry = Math.round(Math.max(190, n * (rankdir === 'TB' ? 72 : 56)) * densityBoost);
  const cx = rx + pad + 110;
  const cy = ry + pad + 90;

  ordered.forEach((st, idx) => {
    const angle = (rankdir === 'TB' ? -Math.PI / 2 : Math.PI) + (2 * Math.PI * idx) / n;
    const sz = measureStateNode(st);
    positions[st.id] = {
      x: cx + rx * Math.cos(angle) - sz.w / 2,
      y: cy + ry * Math.sin(angle) - sz.h / 2,
      w: sz.w,
      h: sz.h
    };
  });

  return {
    width: cx * 2,
    height: cy * 2,
    positions,
    edges: {}
  };
}

function computeFsmDotLayout(fsm, { yosysPath = '', dotPath = '', rankdir = 'LR' } = {}) {
  return new Promise((resolve) => {
    if (!fsm || !fsm.states || fsm.states.length === 0) {
      return resolve({ width: 400, height: 300, positions: {}, edges: {} });
    }
    const dotBin = toolPaths.resolveToolPath('dot', dotPath || '', yosysPath);
    const dir = rankdir === 'TB' ? 'TB' : 'LR';
    const idToKey = new Map();
    const keyToId = new Map();
    const sizeMap = new Map();

    const trans = fsm.transitions || [];
    const maxCondLen = trans.reduce((m, t) => Math.max(m, (t.condition || '').length), 0);
    const isDense = maxCondLen > 18 || trans.length > 6;
    const ranksep = dir === 'LR' ? (isDense ? 3.8 : 2.5) : (isDense ? 2.8 : 1.9);
    const nodesep = isDense ? 1.65 : 1.15;

    const lines = [
      'digraph FSM {',
      `  rankdir=${dir};`,
      `  ranksep=${ranksep};`,
      `  nodesep=${nodesep};`,
      '  splines=true;',
      '  node [shape=box, fixedsize=true, margin=0];'
    ];

    fsm.states.forEach((st, idx) => {
      const k = `s${idx}`;
      const sz = measureStateNode(st);
      idToKey.set(st.id, k);
      keyToId.set(k, st.id);
      sizeMap.set(st.id, sz);
      lines.push(`  ${k} [width=${(sz.w / 72).toFixed(3)}, height=${(sz.h / 72).toFixed(3)}];`);
    });

    if (fsm.resetState && idToKey.has(fsm.resetState)) {
      lines.push(`  __rst [width=0.22, height=0.22];`);
      lines.push(`  __rst -> ${idToKey.get(fsm.resetState)} [weight=4];`);
    }

    const addedPairs = new Set();
    for (const tr of trans) {
      const fk = idToKey.get(tr.from);
      const tk = idToKey.get(tr.to);
      if (!fk || !tk || fk === tk) continue;
      const pk = `${fk}->${tk}`;
      if (addedPairs.has(pk)) continue;
      addedPairs.add(pk);
      lines.push(`  ${fk} -> ${tk};`);
    }

    lines.push('}');
    const dotInput = lines.join('\n');
    const env = toolPaths.buildToolEnv({ binDir: toolPaths.binDirOf(yosysPath || dotBin) });

    const child = execFile(
      dotBin,
      ['-Tjson0'],
      { maxBuffer: 32 * 1024 * 1024, env },
      (err, stdout) => {
        if (err || !stdout) {
          return resolve(computeFallbackFsmLayout(fsm, dir));
        }
        try {
          const parsed = JSON.parse(stdout);
          const bbParts = (parsed.bb || '0,0,800,500').split(',').map(Number);
          const bbW = Math.max(240, bbParts[2] - bbParts[0]);
          const bbH = Math.max(200, bbParts[3] - bbParts[1]);
          const pad = 140;
          const positions = {};

          for (const obj of parsed.objects || []) {
            if (!obj.pos) continue;
            const [cx, cy] = obj.pos.split(',').map(Number);
            if (obj.name === '__rst') {
              positions.__rst = {
                x: (cx - bbParts[0]) - 8 + pad,
                y: (bbParts[3] - cy) - 8 + pad,
                w: 16,
                h: 16
              };
              continue;
            }
            if (!keyToId.has(obj.name)) continue;
            const id = keyToId.get(obj.name);
            const sz = sizeMap.get(id);
            positions[id] = {
              x: (cx - bbParts[0]) - sz.w / 2 + pad,
              y: (bbParts[3] - cy) - sz.h / 2 + pad,
              w: sz.w,
              h: sz.h
            };
          }

          if (Object.keys(positions).length === 0) {
            return resolve(computeFallbackFsmLayout(fsm, dir));
          }

          resolve({
            width: bbW + pad * 2,
            height: bbH + pad * 2,
            positions,
            edges: {}
          });
        } catch (_) {
          resolve(computeFallbackFsmLayout(fsm, dir));
        }
      }
    );

    child.stdin.write(dotInput);
    child.stdin.end();
  });
}

module.exports = {
  detectLanguage,
  extractFsm,
  detectFsmVariables,
  computeFsmDotLayout,
  computeFallbackFsmLayout
};
