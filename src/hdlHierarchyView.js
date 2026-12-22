'use strict';

const path = require('path');
const vscode = require('vscode');

class HierarchyNode extends vscode.TreeItem {
  constructor(label, moduleType, file, line, hasChildren, isVhdl, isSelectedTop = false, unitMeta = {}) {
    super(
      label,
      hasChildren
        ? (isSelectedTop
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed)
        : vscode.TreeItemCollapsibleState.None
    );
    this.moduleType = moduleType;
    this.file = file;
    this.line = line;
    this.isVhdl = isVhdl;
    this.isPipelinec = Boolean(unitMeta.isPipelinec);
    this.isPypeline = Boolean(unitMeta.isPypeline);
    this.isDslx = Boolean(unitMeta.isDslx);
    this.isDslxProc = Boolean(unitMeta.isDslxProc);
    this.isDslxTest = Boolean(unitMeta.isDslxTest);
    this.clockMhz = unitMeta.clockMhz || null;
    this.isSelectedTop = isSelectedTop;

    const baseDesc = label === moduleType ? '' : `: ${moduleType}`;
    const langBadge = this.isDslx
      ? (this.isDslxTest ? 'DSLX test' : this.isDslxProc ? 'DSLX proc' : 'DSLX')
      : this.isPipelinec
        ? 'PC'
        : this.isPypeline
          ? 'PYP'
          : '';
    const mhzSuffix = this.clockMhz ? ` @${this.clockMhz}MHz` : '';
    const tagSuffix = langBadge ? ` (${langBadge}${mhzSuffix})` : '';
    this.description = isSelectedTop
      ? (baseDesc ? `${baseDesc}${tagSuffix} (Top)` : `${tagSuffix ? tagSuffix.trim() + ' ' : ''}(Top)`)
      : `${baseDesc}${tagSuffix}`;
    this.tooltip = `${label} (${moduleType})${langBadge ? ` [${langBadge}${mhzSuffix}]` : ''}${isSelectedTop ? ' [Selected Project Top]' : ''} — ${file || 'external'}:${(line || 0) + 1}`;
    this.iconPath = isSelectedTop
      ? new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('charts.green'))
      : this.isDslx
        ? new vscode.ThemeIcon(this.isDslxTest ? 'beaker' : this.isDslxProc ? 'circuit-board' : 'symbol-function', new vscode.ThemeColor('charts.blue'))
        : (this.isPipelinec || this.isPypeline)
          ? new vscode.ThemeIcon(hasChildren ? 'symbol-function' : 'symbol-method', new vscode.ThemeColor('charts.orange'))
          : new vscode.ThemeIcon(hasChildren ? 'symbol-module' : 'symbol-class');
    this.contextValue = isSelectedTop
      ? 'selectedTopUnit'
      : this.isDslx
        ? 'dslxUnit'
        : this.isPipelinec
          ? 'pipelinecUnit'
          : this.isPypeline
            ? 'pypelineUnit'
            : (isVhdl ? 'vhdlUnit' : 'svUnit');
    this.unitName = moduleType;

    if (file) {
      this.command = {
        command: 'vscode.open',
        title: 'Open Source',
        arguments: [
          vscode.Uri.file(file),
          { selection: new vscode.Range(line || 0, 0, line || 0, 0) }
        ]
      };
    }
  }
}

/** An instantiated module that has no source in the project. */
function missingModuleNode(inst) {
  const node = new HierarchyNode(inst.instName, inst.childType, inst.parentFile, inst.line, false, false);
  node.description = `: ${inst.childType} (no source)`;
  node.tooltip = `${inst.instName} (${inst.childType}) — black box: no source in the project's RTL Source Folders or Libraries`;
  node.iconPath = new vscode.ThemeIcon('stop-circle', new vscode.ThemeColor('disabledForeground'));
  node.contextValue = 'missingUnit';
  return node;
}

class HdlHierarchyProvider {
  constructor(index, projectManager = null) {
    this.index = index;
    this.projectManager = projectManager;
    this._localTopModule = '';
    this.searchQuery = '';
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
  }

  refresh() {
    this._onDidChangeTreeData.fire();
  }

  getTopModule() {
    if (this.projectManager && typeof this.projectManager.getTopModule === 'function') {
      return this.projectManager.getTopModule() || '';
    }
    return this._localTopModule;
  }

  setTopModule(moduleName, filePath = '') {
    const clean = (moduleName || '').trim();
    this._localTopModule = clean;
    this.searchQuery = '';
    if (this.projectManager && typeof this.projectManager.setTopModule === 'function') {
      this.projectManager.setTopModule(clean, filePath);
    }
    this.refresh();
  }

  clearTopModule() {
    this._localTopModule = '';
    this.searchQuery = '';
    if (this.projectManager && typeof this.projectManager.setTopModule === 'function') {
      this.projectManager.setTopModule('', '');
    }
    this.refresh();
  }

  setSearchQuery(query) {
    this.searchQuery = (query || '').trim();
    this.refresh();
  }

  getSearchQuery() {
    return this.searchQuery;
  }

  /**
   * True if `filePath` belongs to the active project's RTL Source Folders or Libraries.
   * When no projectManager is attached (standalone index tests), all indexed files are allowed.
   */
  _isFileAllowed(filePath) {
    if (!this.projectManager || typeof this.projectManager.isFileInProjectSourceFolders !== 'function') {
      return true;
    }
    if (typeof this.projectManager.getActiveProject === 'function' && !this.projectManager.getActiveProject()) {
      return false;
    }
    if (this.projectManager.isFileInProjectSourceFolders(filePath)) return true;
    if (
      typeof this.projectManager.isFileInProjectLibraries === 'function' &&
      this.projectManager.isFileInProjectLibraries(filePath)
    ) {
      return true;
    }
    return false;
  }

  _hasConfiguredProjectFiles() {
    if (!this.projectManager || typeof this.projectManager.getResolvedSourceFolders !== 'function') {
      return true;
    }
    if (this.projectManager.getResolvedSourceFolders().length > 0) return true;
    if (
      typeof this.projectManager.getResolvedLibraryFiles === 'function' &&
      this.projectManager.getResolvedLibraryFiles().length > 0
    ) {
      return true;
    }
    return false;
  }

  _getProjectDesignUnitsAndInsts() {
    const allSyms = this.index.getAllSymbols();
    const designUnits = allSyms.filter(
      s => (
        s.kind === 'module' ||
        s.kind === 'entity' ||
        ((s.isPipelinec || s.isPypeline) && s.kind === 'function')
      ) && this._isFileAllowed(s.file)
    );
    const insts = this.index.getAllInstantiations().filter(
      inst => this._isFileAllowed(inst.parentFile)
    );
    return { designUnits, insts };
  }

  /**
   * Return all indexed modules/entities in the active project's RTL Source Folders
   * with a flag indicating whether each is a natural root.
   */
  getSearchableUnits() {
    const { designUnits, insts } = this._getProjectDesignUnitsAndInsts();
    const instantiatedTypes = new Set();
    for (const inst of insts) {
      instantiatedTypes.add(inst.childType);
      instantiatedTypes.add(inst.childType.toLowerCase());
    }
    return designUnits.map(u => ({
      name: u.name,
      kind: u.kind,
      file: u.file,
      line: u.line,
      isVhdl: u.isVhdl,
      isRoot: !instantiatedTypes.has(u.name) && !instantiatedTypes.has(u.name.toLowerCase())
    }));
  }

  getTreeItem(element) {
    return element;
  }

  getChildren(element) {
    if (!element && !this._hasConfiguredProjectFiles()) {
      const prompt = new vscode.TreeItem(
        'No RTL Source Folders configured',
        vscode.TreeItemCollapsibleState.None
      );
      prompt.description = 'Add source folder';
      prompt.tooltip = 'Add one or more RTL Source Folders to the active project to populate the Hierarchy view.';
      prompt.iconPath = new vscode.ThemeIcon('new-folder');
      prompt.contextValue = 'emptyHierarchyPrompt';
      prompt.command = {
        command: 'rtlStudio.addSourceFolder',
        title: 'Add RTL Source Folder'
      };
      return [prompt];
    }

    const { designUnits, insts } = this._getProjectDesignUnitsAndInsts();
    const unitByName = new Map();
    for (const u of designUnits) {
      unitByName.set(u.isVhdl ? u.name.toLowerCase() : u.name, u);
    }

    const childrenOf = new Map(); // exact or lowercase parentName -> [inst]
    const instantiatedTypes = new Set();

    for (const inst of insts) {
      const parentKey = inst.parent;
      if (!childrenOf.has(parentKey)) childrenOf.set(parentKey, []);
      childrenOf.get(parentKey).push(inst);
      const lowerParent = parentKey.toLowerCase();
      if (lowerParent !== parentKey) {
        if (!childrenOf.has(lowerParent)) childrenOf.set(lowerParent, []);
        childrenOf.get(lowerParent).push(inst);
      }
      instantiatedTypes.add(inst.childType);
      instantiatedTypes.add(inst.childType.toLowerCase());
    }

    const getKidsFor = (unitName) =>
      childrenOf.get(unitName) || childrenOf.get((unitName || '').toLowerCase()) || [];

    // Interfaces, classes, functions etc. look like instances to the indexer but are not modules.
    const otherSymbols = new Set(this.index.getAllSymbols()
      .filter(s => ['interface', 'program', 'class', 'typedef', 'function', 'task', 'macro'].includes(s.kind))
      .map(s => s.name));
    const isMissing = k => !otherSymbols.has(k.childType) && /\.(v|vh|sv|svh|vl|vhd|vhdl|vho|vht)$/i.test(k.parentFile || '');

    const hasSubmodules = (unitName) => getKidsFor(unitName).some(k =>
      unitByName.has(k.childType) || unitByName.has(k.childType.toLowerCase()) || isMissing(k)
    );

    if (!element) {
      const selectedTop = this.getTopModule();
      if (selectedTop) {
        const matched = designUnits.find(
          u => u.name === selectedTop || u.name.toLowerCase() === selectedTop.toLowerCase()
        );
        if (matched) {
          return [
            new HierarchyNode(
              matched.name,
              matched.name,
              matched.file,
              matched.line,
              hasSubmodules(matched.name),
              matched.isVhdl,
              true,
              matched
            )
          ];
        }
      }

      let roots = designUnits.filter(
        u => (u.kind === 'module' || u.kind === 'entity') &&
          !instantiatedTypes.has(u.name) && !instantiatedTypes.has(u.name.toLowerCase())
      );
      if (roots.length === 0) roots = designUnits;

      if (this.searchQuery) {
        const q = this.searchQuery.toLowerCase();
        const filtered = designUnits.filter(
          u => u.name.toLowerCase().includes(q) || path.basename(u.file || '').toLowerCase().includes(q)
        );
        roots = filtered;
        // A search that matches nothing would leave an empty view.
        if (roots.length === 0) roots = designUnits;
      }

      return roots.map(u => new HierarchyNode(
        u.name,
        u.name,
        u.file,
        u.line,
        hasSubmodules(u.name),
        u.isVhdl,
        false,
        u
      ));
    }

    const rawKids = getKidsFor(element.moduleType);
    const seen = new Set();
    const nodes = [];
    for (const k of rawKids) {
      const key = `${k.instName}:${k.childType.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const def = unitByName.get(k.childType) || unitByName.get(k.childType.toLowerCase());
      if (!def) {
        if (isMissing(k)) nodes.push(missingModuleNode(k));
        continue;
      }
      nodes.push(new HierarchyNode(
        k.instName,
        def.name,
        def.file,
        def.line,
        hasSubmodules(def.name),
        def.isVhdl,
        false,
        def
      ));
    }
    return nodes;
  }
}

module.exports = { HdlHierarchyProvider };
