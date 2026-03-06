/**
 * Inline Embed Editor — Obsidian Plugin
 *
 * Syntax:
 *   ```editembed
 *   path/to/note.md
 *   ```
 *
 * @version 1.0.0
 * @license MIT
 * @author Roman-Samoilenko (https://github.com/Roman-Samoilenko)
 */

'use strict';

const {
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  Notice,
  MarkdownRenderer,
  MarkdownRenderChild,
} = require('obsidian');

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const PLUGIN_ID        = 'inline-embed-editor';
const CODEBLOCK_LANG   = 'editembed';
const DATA_PATH_ATTR   = 'ieePath';       // used via el.dataset[DATA_PATH_ATTR]
const SAVE_CLEAR_MS    = 2500;            // how long "✓ saved" stays visible
const BLUR_GRACE_MS    = 150;             // debounce for textarea blur → exit edit
const MAX_DEPTH_CAP    = 5;              // hard upper limit for nesting slider

const DEFAULT_SETTINGS = Object.freeze({
  debounceDelay:  1500,
  maxHeight:      400,
  autoCreate:     true,
  newFilesFolder: '',
  showBorder:     true,
  showFilename:   true,
  maxEmbedDepth:  2,
});

// ─────────────────────────────────────────────────────────────────────────────
// Registry  — filepath → Set<EmbedBlock>
// ─────────────────────────────────────────────────────────────────────────────

/** @type {Map<string, Set<EmbedBlock>>} */
const registry = new Map();

function registryAdd(path, block) {
  if (!registry.has(path)) registry.set(path, new Set());
  registry.get(path).add(block);
}

function registryRemove(path, block) {
  const set = registry.get(path);
  if (!set) return;
  set.delete(block);
  if (set.size === 0) registry.delete(path);
}

function registryGet(path) {
  return registry.get(path) ?? new Set();
}

// ─────────────────────────────────────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────────────────────────────────────

function debounce(fn, delay) {
  let timer = null;
  return function (...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), delay);
  };
}

/** @param {'saving'|'saved'|'error'|'creating'|''} state */
function setIndicator(el, state) {
  const labels = { saving: '⏳', saved: '✓ saved', error: '✗ error', creating: '✨ creating' };
  el.className   = state ? `iee-indicator iee-indicator--${state}` : 'iee-indicator';
  el.textContent = labels[state] ?? '';
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clamp(val, min, max) {
  return Math.min(Math.max(val, min), max);
}

/**
 * Builds a vault-relative path from folder + filename.
 * Ensures .md extension; strips leading/trailing slashes from folder.
 */
function buildPath(folder, name) {
  const filename = name.trim().endsWith('.md') ? name.trim() : `${name.trim()}.md`;
  const dir      = (folder ?? '').replace(/^\/|\/$/g, '');
  return dir ? `${dir}/${filename}` : filename;
}

/**
 * Walk DOM ancestors collecting every dataset[DATA_PATH_ATTR] value.
 * Returns the set of ancestor file paths and the nesting depth count.
 * @returns {{ depth: number, ancestors: Set<string> }}
 */
function getEmbedAncestors(el) {
  const ancestors = new Set();
  let cur = el.parentElement;
  while (cur) {
    const p = cur.dataset?.[DATA_PATH_ATTR];
    if (p) ancestors.add(p);
    cur = cur.parentElement;
  }
  return { depth: ancestors.size, ancestors };
}

// ─────────────────────────────────────────────────────────────────────────────
// EmbedBlock
// ─────────────────────────────────────────────────────────────────────────────

class EmbedBlock extends MarkdownRenderChild {
  /**
   * @param {Plugin}      plugin
   * @param {string}      rawPath     Exact text from the code block. Supports plain paths
   *                                  ("folder/note.md"), short names ("note"), and wikilink
   *                                  syntax ("[[note]]" or "[[folder/note.md]]").
   * @param {HTMLElement} container   Element provided by the code block processor
   * @param {string}      sourcePath  Vault path of the note that contains this block
   */
  constructor(plugin, rawPath, container, sourcePath) {
    super(container);
    this.plugin     = plugin;
    // rawSource = what is literally written in the code block (used for patching the parent note)
    // rawPath   = resolved name passed to metadataCache (brackets stripped)
    this.rawSource  = rawPath;
    this.rawPath    = rawPath.replace(/^\[\[|\]\]$/g, '').trim();
    this.sourcePath = sourcePath;

    /** @type {TFile|null} */
    this.file    = null;
    this.content = '';
    this.editing = false;

    // DOM refs (set in _buildUI)
    this.wrapper    = null;
    this._nameInput = null;
    this._indicator = null;
    this._body      = null;
    this._preview   = null;
    this._textarea  = null;

    this._debouncedSave = debounce(() => this._persist(), this.plugin.settings.debounceDelay);
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  async onload() { await this._mount(); }

  onunload() {
    if (this.file) registryRemove(this.file.path, this);
  }

  // ── Mount ───────────────────────────────────────────────────────────────────

  async _mount() {
    const { app, settings } = this.plugin;

    this.containerEl.empty();
    this.wrapper = this.containerEl.createEl('div', { cls: 'iee-wrapper' });
    if (!settings.showBorder) this.wrapper.addClass('iee-no-border');

    // Resolve file
    this.file = app.metadataCache.getFirstLinkpathDest(this.rawPath, this.sourcePath);

    if (!this.file) {
      if (settings.autoCreate) { this._renderCreatePrompt(); return; }
      this._renderError(`File not found: "${this.rawPath}"`);
      return;
    }

    if (!(this.file instanceof TFile)) {
      this._renderError(`Not a file: "${this.rawPath}"`);
      return;
    }

    if (this.file.extension !== 'md') {
      this._renderError(`Only .md files are supported (got ".${this.file.extension}")`);
      return;
    }

    // Recursion / cycle guard via DOM
    const { depth, ancestors } = getEmbedAncestors(this.containerEl);

    if (ancestors.has(this.file.path)) {
      this._renderError(
        `Circular embed blocked — "${this.file.path}" is already an ancestor of this block.`,
        'circular',
      );
      return;
    }

    if (depth >= settings.maxEmbedDepth) {
      this._renderError(
        `Maximum embed depth (${settings.maxEmbedDepth}) reached. Adjust in plugin settings.`,
        'depth',
      );
      return;
    }

    // Tag wrapper so descendants can detect this path
    this.wrapper.dataset[DATA_PATH_ATTR] = this.file.path;

    this.content = await app.vault.read(this.file);
    this._buildUI();
  }

  // ── UI ──────────────────────────────────────────────────────────────────────

  _buildUI() {
    const { settings } = this.plugin;

    // Clear children without nuking dataset attributes
    while (this.wrapper.firstChild) this.wrapper.firstChild.remove();

    registryAdd(this.file.path, this);

    // Header
    const header = this.wrapper.createEl('div', { cls: 'iee-header' });
    if (!settings.showFilename) header.style.display = 'none';

    header.createEl('span', { cls: 'iee-icon', text: '✏', attr: { 'aria-hidden': 'true' } });

    this._nameInput = header.createEl('input', {
      cls:  'iee-name-input',
      type: 'text',
      attr: {
        value:        this.file.path,
        title:        'File path — edit and press Enter to rename',
        spellcheck:   'false',
        autocomplete: 'off',
      },
    });
    this._setupRename();

    this._indicator = header.createEl('span', { cls: 'iee-indicator' });

    const toggleBtn = this._makeBtn(header, '✎', 'Toggle edit / preview', () => this._toggleMode());
    const openBtn   = this._makeBtn(header, '⬀', 'Open source file in new tab', () => this._openSource());

    // Body
    this._body = this.wrapper.createEl('div', { cls: 'iee-body' });
    this._body.style.maxHeight = `${settings.maxHeight}px`;

    this._preview = this._body.createEl('div', { cls: 'iee-preview markdown-rendered' });
    this._renderPreview();

    this._textarea = this._body.createEl('textarea', { cls: 'iee-textarea' });
    this._textarea.value         = this.content;
    this._textarea.style.display = 'none';

    this._preview.addEventListener('click', e => {
      if (e.target.closest('a, input[type="checkbox"]')) return;
      this._enterEdit();
    });

    this._textarea.addEventListener('input', () => {
      this.content = this._textarea.value;
      this._syncHeight();
      setIndicator(this._indicator, 'saving');
      this._debouncedSave();
    });

    this._textarea.addEventListener('blur', () => {
      setTimeout(() => {
        if (document.activeElement !== this._textarea) this._exitEdit();
      }, BLUR_GRACE_MS);
    });

    this.wrapper.addEventListener('contextmenu', e => {
      e.preventDefault();
      this._showContextMenu(e.clientX, e.clientY);
    });
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  /** Creates a focusable header icon-button. */
  _makeBtn(parent, text, title, onClick) {
    const btn = parent.createEl('span', { text, cls: 'iee-header-btn', attr: { title, role: 'button', tabindex: '0' } });
    btn.addEventListener('click', onClick);
    btn.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') onClick(); });
    return btn;
  }

  _openSource() {
    this.plugin.app.workspace.openLinkText(this.file.path, this.sourcePath, true);
  }

  async _renderPreview() {
    if (!this._preview) return;
    this._preview.empty();
    // Use this.file.path as sourcePath so relative links inside the embedded
    // file resolve correctly relative to the embedded file's own location.
    await MarkdownRenderer.render(
      this.plugin.app,
      this.content,
      this._preview,
      this.file.path,
      this,
    );
  }

  _syncHeight() {
    if (!this._textarea) return;
    this._textarea.style.height = 'auto';
    this._textarea.style.height = `${this._textarea.scrollHeight}px`;
  }

  // ── Edit / Preview ──────────────────────────────────────────────────────────

  _enterEdit() {
    if (this.editing) return;
    this.editing = true;
    this._preview.style.display  = 'none';
    this._textarea.style.display = 'block';
    this._textarea.value         = this.content;
    this._syncHeight();
    this._textarea.focus();
    this.wrapper.addClass('iee-editing');
  }

  _exitEdit() {
    if (!this.editing) return;
    this.editing = false;
    this._textarea.style.display = 'none';
    this._preview.style.display  = '';
    this._renderPreview();
    this.wrapper.removeClass('iee-editing');
  }

  _toggleMode() { if (this.editing) this._exitEdit(); else this._enterEdit(); }

  // ── Save ────────────────────────────────────────────────────────────────────

  async _persist() {
    if (!this.file) return;
    try {
      await this.plugin.app.vault.modify(this.file, this.content);
      setIndicator(this._indicator, 'saved');
      setTimeout(() => setIndicator(this._indicator, ''), SAVE_CLEAR_MS);
    } catch (err) {
      setIndicator(this._indicator, 'error');
      new Notice(`Inline Embed Editor: failed to save "${this.file.path}"\n${err?.message ?? err}`);
    }
  }

  // ── External sync ───────────────────────────────────────────────────────────

  externalUpdate(newContent) {
    // Skip if the user is currently typing in this block
    if (this.editing && document.activeElement === this._textarea) return;
    this.content = newContent;
    if (this._textarea) {
      this._textarea.value = newContent;
      if (this.editing) this._syncHeight();
    }
    if (this._preview && !this.editing) this._renderPreview();
  }

  // ── Rename ──────────────────────────────────────────────────────────────────

  _setupRename() {
    // The confirmed-good displayed value (full path after resolution)
    let lastConfirmed = this.file.path;

    const commit = async () => {
      const input = this._nameInput.value.trim();
      if (!input || input === lastConfirmed) {
        this._nameInput.value = lastConfirmed;
        return;
      }

      // Build target path: if no slashes, keep same folder as current file
      let targetPath = input.endsWith('.md') ? input : `${input}.md`;
      if (!targetPath.includes('/')) {
        const folder = lastConfirmed.includes('/')
          ? lastConfirmed.substring(0, lastConfirmed.lastIndexOf('/'))
          : '';
        if (folder) targetPath = `${folder}/${targetPath}`;
      }

      const oldRegistryPath = this.file.path;
      // rawSource is what literally sits inside the ```editembed block right now
      // (may be "[[My Note]]", "[[folder/note.md]]", or a plain path)
      const oldRawSource    = this.rawSource;

      try {
        // Unregister before Obsidian mutates TFile.path
        registryRemove(oldRegistryPath, this);

        await this.plugin.app.fileManager.renameFile(this.file, targetPath);
        // After renameFile() resolves, this.file.path is the new path
        const newPath = this.file.path;

        // Update all live state
        lastConfirmed                   = newPath;
        this._nameInput.value           = newPath;
        this.wrapper.dataset[DATA_PATH_ATTR] = newPath;
        registryAdd(newPath, this);

        // ── Critical fix ──────────────────────────────────────────────────
        // Patch the ```editembed block in the parent note by searching for
        // `oldRawSource` (what was literally written in the block, including
        // any [[brackets]]) — NOT the resolved file path.
        await this._patchParentNote(oldRawSource, newPath);

        // Keep rawSource and rawPath in sync with what is now in the parent note
        this.rawSource = newPath;
        this.rawPath   = newPath;

        setIndicator(this._indicator, 'saved');
        setTimeout(() => setIndicator(this._indicator, ''), SAVE_CLEAR_MS);
        new Notice(`Inline Embed Editor: renamed → ${newPath}`);
      } catch (err) {
        // Roll back UI
        this._nameInput.value = lastConfirmed;
        registryAdd(oldRegistryPath, this);
        new Notice(`Inline Embed Editor: rename failed — ${err?.message ?? err}`);
      }
    };

    this._nameInput.addEventListener('keydown', e => {
      if (e.key === 'Enter')  { e.preventDefault(); this._nameInput.blur(); }
      if (e.key === 'Escape') { this._nameInput.value = lastConfirmed; this._nameInput.blur(); }
    });
    this._nameInput.addEventListener('blur', commit);
  }

  /**
   * Rewrites the editembed code block in the parent note file so the old
   * literal source text is replaced with the new resolved path.
   *
   * IMPORTANT: we search for `oldRawSource` — what was literally written in
   * the code block, including any [[brackets]] — not the resolved vault path.
   * After patching, the block will contain a plain path (no brackets).
   *
   * @param {string} oldRawSource  Literal text that was inside the code block (e.g. "[[My Note]]")
   * @param {string} newPath       Full resolved path to write in its place
   */
  async _patchParentNote(oldRawSource, newPath) {
    const { app } = this.plugin;
    const parentFile = app.vault.getAbstractFileByPath(this.sourcePath);
    if (!(parentFile instanceof TFile)) return;

    try {
      const raw     = await app.vault.read(parentFile);
      const escaped = escapeRegExp(oldRawSource);

      // Match the fenced block regardless of \r\n vs \n and optional trailing spaces
      const re      = new RegExp(
        `(\`\`\`${CODEBLOCK_LANG}[ \\t]*[\\r\\n]+)[ \\t]*${escaped}[ \\t]*([\\r\\n]+[ \\t]*\`\`\`)`,
        'g',
      );
      const patched = raw.replace(re, `$1${newPath}$2`);

      if (patched !== raw) {
        await app.vault.modify(parentFile, patched);
      }
    } catch (err) {
      // Non-fatal — the live block still works correctly via the registry.
      console.warn(`[${PLUGIN_ID}] could not patch parent note after rename`, err);
    }
  }

  // ── Create prompt ───────────────────────────────────────────────────────────

  _renderCreatePrompt() {
    const { settings, app } = this.plugin;
    const w = this.wrapper;
    w.empty();
    w.addClass('iee-create-prompt');

    const msg = w.createEl('div', { cls: 'iee-create-msg' });
    msg.createEl('span', { text: '📄 ' });
    msg.createEl('strong', { text: this.rawPath });
    msg.createEl('span', { text: ' doesn\'t exist yet.' });

    const row      = w.createEl('div', { cls: 'iee-create-row' });
    const baseName = this.rawPath.replace(/\.md$/i, '');

    const nameInput = row.createEl('input', {
      cls:  'iee-input',
      type: 'text',
      attr: { value: baseName, placeholder: 'Note name' },
    });
    const createBtn = row.createEl('button', { cls: 'iee-btn iee-btn--primary', text: 'Create' });
    const cancelBtn = row.createEl('button', { cls: 'iee-btn', text: 'Cancel' });

    if (settings.newFilesFolder) {
      w.createEl('div', { cls: 'iee-hint', text: `Folder: ${settings.newFilesFolder}/` });
    }

    const doCreate = async () => {
      const finalPath  = buildPath(settings.newFilesFolder, nameInput.value.trim() || baseName);
      const folderPath = finalPath.includes('/')
        ? finalPath.substring(0, finalPath.lastIndexOf('/'))
        : '';
      try {
        if (folderPath && !app.vault.getAbstractFileByPath(folderPath)) {
          await app.vault.createFolder(folderPath);
        }
        this.file    = await app.vault.create(finalPath, '');
        this.rawPath = finalPath;
        this.content = '';

        w.empty();
        w.removeClass('iee-create-prompt');
        w.dataset[DATA_PATH_ATTR] = this.file.path;
        this._buildUI();
        setTimeout(() => this._enterEdit(), 50);
      } catch (err) {
        new Notice(`Inline Embed Editor: could not create file — ${err?.message ?? err}`);
      }
    };

    createBtn.addEventListener('click', doCreate);
    cancelBtn.addEventListener('click', () => w.remove());
    nameInput.addEventListener('keydown', e => { if (e.key === 'Enter') doCreate(); });
  }

  // ── Context menu ─────────────────────────────────────────────────────────────

  _showContextMenu(x, y) {
    document.querySelector('.iee-context-menu')?.remove();

    const menu = document.createElement('div');
    menu.className = 'iee-context-menu';

    const addItem = (label, fn) => {
      const item = menu.createEl('div', { cls: 'iee-menu-item', text: label });
      item.addEventListener('click', () => { fn(); menu.remove(); });
    };

    addItem(this.editing ? '👁  Switch to preview' : '✎  Switch to edit', () => this._toggleMode());
    menu.createEl('div', { cls: 'iee-menu-sep' });
    addItem('⬀  Open source file', () => this._openSource());
    addItem('↺  Reload from disk',  async () => {
      try {
        this.content = await this.plugin.app.vault.read(this.file);
        if (this._textarea) this._textarea.value = this.content;
        if (!this.editing) this._renderPreview();
      } catch (err) {
        new Notice(`Inline Embed Editor: reload failed — ${err?.message ?? err}`);
      }
    });

    document.body.appendChild(menu);
    // Clamp so the menu never escapes the viewport
    menu.style.left = `${clamp(x, 4, window.innerWidth  - menu.offsetWidth  - 4)}px`;
    menu.style.top  = `${clamp(y, 4, window.innerHeight - menu.offsetHeight - 4)}px`;

    const dismiss = e => {
      if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('mousedown', dismiss); }
    };
    setTimeout(() => document.addEventListener('mousedown', dismiss), 0);
  }

  // ── Error display ────────────────────────────────────────────────────────────

  _renderError(message, kind = '') {
    const el = this.wrapper.createEl('div', {
      cls:  `iee-error${kind ? ` iee-error--${kind}` : ''}`,
      text: `⚠  ${message}`,
      attr: { role: 'alert' },
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Plugin
// ─────────────────────────────────────────────────────────────────────────────

class InlineEmbedPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.registerMarkdownCodeBlockProcessor(CODEBLOCK_LANG, (source, el, ctx) => {
      const block = new EmbedBlock(this, source.trim(), el, ctx.sourcePath);
      ctx.addChild(block);
    });

    // When the embedded file changes on disk, sync all open blocks
    this.registerEvent(
      this.app.vault.on('modify', async file => {
        const blocks = registryGet(file.path);
        if (!blocks.size) return;
        const content = await this.app.vault.read(file);
        for (const block of blocks) block.externalUpdate(content);
      }),
    );

    // When Obsidian renames a file (e.g. via its own UI), keep registry in sync
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        const blocks = registryGet(oldPath);
        if (!blocks.size) return;
        registry.delete(oldPath);
        for (const block of blocks) {
          block.rawSource = file.path;
          block.rawPath   = file.path;
          block.file    = /** @type {TFile} */ (file);
          registryAdd(file.path, block);
          if (block._nameInput)             block._nameInput.value            = file.path;
          if (block.wrapper?.dataset)       block.wrapper.dataset[DATA_PATH_ATTR] = file.path;
        }
      }),
    );

    this.addSettingTab(new InlineEmbedSettingTab(this.app, this));
    console.info(`[${PLUGIN_ID}] v${this.manifest.version} loaded`);
  }

  onunload() {
    registry.clear();
    console.info(`[${PLUGIN_ID}] unloaded`);
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Settings tab
// ─────────────────────────────────────────────────────────────────────────────

class InlineEmbedSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl: c } = this;
    c.empty();
    c.createEl('h2', { text: 'Inline Embed Editor' });

    // Quick-start
    this._hint(c);

    // File creation
    c.createEl('h3', { text: 'File creation' });

    new Setting(c)
      .setName('Auto-create missing files')
      .setDesc("Show an inline creation prompt when the referenced file doesn't exist.")
      .addToggle(t => t
        .setValue(this.plugin.settings.autoCreate)
        .onChange(async v => { this.plugin.settings.autoCreate = v; await this.plugin.saveSettings(); }),
      );

    new Setting(c)
      .setName('Default folder for new files')
      .setDesc('Vault-relative path. Leave empty to create at the vault root.')
      .addText(t => t
        .setPlaceholder('e.g. Inbox  or  Notes/Embeds')
        .setValue(this.plugin.settings.newFilesFolder)
        .onChange(async v => {
          this.plugin.settings.newFilesFolder = v.trim().replace(/^\/|\/$/g, '');
          await this.plugin.saveSettings();
        }),
      );

    // Editor
    c.createEl('h3', { text: 'Editor' });

    new Setting(c)
      .setName('Auto-save delay (ms)')
      .setDesc('Wait time after last keystroke before writing to disk. Min: 200 ms.')
      .addSlider(s => s
        .setLimits(200, 5000, 100)
        .setValue(this.plugin.settings.debounceDelay)
        .setDynamicTooltip()
        .onChange(async v => { this.plugin.settings.debounceDelay = v; await this.plugin.saveSettings(); }),
      )
      .addExtraButton(b => b.setIcon('reset').setTooltip('Reset to 1500 ms').onClick(async () => {
        this.plugin.settings.debounceDelay = DEFAULT_SETTINGS.debounceDelay;
        await this.plugin.saveSettings(); this.display();
      }));

    new Setting(c)
      .setName('Maximum block height (px)')
      .setDesc('The embed block scrolls when content exceeds this height.')
      .addSlider(s => s
        .setLimits(100, 1200, 50)
        .setValue(this.plugin.settings.maxHeight)
        .setDynamicTooltip()
        .onChange(async v => { this.plugin.settings.maxHeight = v; await this.plugin.saveSettings(); }),
      )
      .addExtraButton(b => b.setIcon('reset').setTooltip('Reset to 400 px').onClick(async () => {
        this.plugin.settings.maxHeight = DEFAULT_SETTINGS.maxHeight;
        await this.plugin.saveSettings(); this.display();
      }));

    // Nesting
    c.createEl('h3', { text: 'Embed nesting' });

    const depthDesc = c.createEl('div', { cls: 'iee-depth-desc' });
    depthDesc.createEl('span', { text: 'Limits how many levels of nested ' });
    depthDesc.createEl('code', { text: CODEBLOCK_LANG });
    depthDesc.createEl('span', { text: ' blocks are rendered (A embeds B embeds C = depth 2). ' });
    depthDesc.createEl('strong', { text: 'Circular embeds are always blocked regardless of this value.' });

    const warnEl = c.createEl('div', { cls: 'iee-depth-warn' });
    const refreshWarn = v => {
      warnEl.style.display = v >= 3 ? '' : 'none';
      warnEl.textContent   = v >= 4
        ? `⚠  Depth ${v} is extremely risky — memory and CPU grow exponentially. Testing only.`
        : '⚠  Depth 3+ can significantly increase memory usage. Use with caution.';
    };
    refreshWarn(this.plugin.settings.maxEmbedDepth);

    new Setting(c)
      .setName('Maximum embed depth')
      .setDesc(`Default: ${DEFAULT_SETTINGS.maxEmbedDepth}. Hard cap: ${MAX_DEPTH_CAP}.`)
      .addSlider(s => s
        .setLimits(1, MAX_DEPTH_CAP, 1)
        .setValue(this.plugin.settings.maxEmbedDepth)
        .setDynamicTooltip()
        .onChange(async v => {
          this.plugin.settings.maxEmbedDepth = v;
          await this.plugin.saveSettings();
          refreshWarn(v);
        }),
      )
      .addExtraButton(b => b.setIcon('reset').setTooltip(`Reset to ${DEFAULT_SETTINGS.maxEmbedDepth}`).onClick(async () => {
        this.plugin.settings.maxEmbedDepth = DEFAULT_SETTINGS.maxEmbedDepth;
        await this.plugin.saveSettings(); this.display();
      }));

    // Appearance
    c.createEl('h3', { text: 'Appearance' });

    new Setting(c)
      .setName('Show border')
      .setDesc('Draw a border around each embed block.')
      .addToggle(t => t
        .setValue(this.plugin.settings.showBorder)
        .onChange(async v => { this.plugin.settings.showBorder = v; await this.plugin.saveSettings(); }),
      );

    new Setting(c)
      .setName('Show filename header')
      .setDesc('Show the file path bar at the top of each embed block.')
      .addToggle(t => t
        .setValue(this.plugin.settings.showFilename)
        .onChange(async v => { this.plugin.settings.showFilename = v; await this.plugin.saveSettings(); }),
      );
  }

  _hint(container) {
    const box = container.createEl('div', { cls: 'iee-settings-help' });
    box.createEl('strong', { text: 'Usage' });
    box.createEl('span', { text: ': Insert this anywhere in a note. All three forms work:' });
    const pre = box.createEl('pre');
    pre.createEl('code', {
      text: '```editembed\n[[My Note]]\n```\n\n```editembed\n[[folder/note.md]]\n```\n\n```editembed\nfolder/note.md\n```',
    });
    box.createEl('br');
    box.createEl('span', { text: 'Click the rendered block to edit. ' });
    box.createEl('strong', { text: '✎' });
    box.createEl('span', { text: ' toggles between edit and preview. Changes auto-save.' });
  }
}

module.exports = InlineEmbedPlugin;
