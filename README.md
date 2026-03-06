<div align="center">
  
### 🌍 Choose language

[![EN](https://img.shields.io/badge/EN-English-30363d?style=for-the-badge&logo=github)](README.md)
[![RU](https://img.shields.io/badge/RU-Русский-30363d?style=for-the-badge&logo=github)](README.ru.md)
[![ZH](https://img.shields.io/badge/ZH-中文-30363d?style=for-the-badge&logo=github)](README.zh.md)

</div>

---

# Inline Embed Editor

Edit any Markdown note from inside another note — without switching tabs.

---

## What it does

Standard Obsidian embeds (`![[file]]`) are read-only. **Inline Embed Editor** adds a new code block that renders the target file as a fully styled, live-editable block right inside the parent note. Changes are automatically saved back to the source file on disk.

## Usage

Insert a fenced code block with the language tag `editembed` and the vault-relative path of the file you want to embed:

````markdown
```editembed
[[My Note]]
```

```editembed
[[folder/note.md]]
```

```editembed
folder/note.md
```
````

- **Click** anywhere in the rendered block to enter edit mode (raw Markdown).
- **Click away** or press the **✎** button in the header to return to the rendered preview.
- Changes are **auto-saved** after the configured delay (default 1.5 s).
- The **⬀** button opens the source file in a new tab.
- **Right-click** for additional options: toggle mode, open source, reload from disk.

### Renaming a file

Click the filename in the header bar and type a new name, then press **Enter**. The file will be renamed via Obsidian's file manager (so all wikilinks are updated automatically), and the `editembed` block in the parent note is updated to reflect the new path.

### Auto-creating files

If the referenced file doesn't exist yet, an inline creation prompt appears. Type a name and press **Create**. New files are placed in the folder configured in settings (default: vault root).

### Nested embeds

You can embed a file that itself contains `editembed` blocks. The default nesting limit is **2 levels**. Circular chains (A → B → A) are **always blocked**, regardless of this setting.

---

## Settings

| Setting | Default | Description |
|---|---|---|
| Auto-create missing files | ✓ | Show a creation prompt for files that don't exist. |
| Default folder for new files | *(vault root)* | Where auto-created notes are placed. |
| Auto-save delay (ms) | 1500 | Milliseconds after last keystroke before saving. |
| Maximum block height (px) | 400 | Block scrolls when content exceeds this height. |
| Maximum embed depth | 2 | Levels of nested embeds allowed (1–5). |
| Show border | ✓ | Border around embed blocks. |
| Show filename header | ✓ | File path bar at the top of each block. |

---

## Installation

### From the Community Plugin Store (recommended)

1. Open **Settings → Community plugins → Browse**.
2. Search for **Inline Embed Editor**.
3. Click **Install**, then **Enable**.

### Manual installation

1. Download the latest release from the [GitHub releases page](https://github.com/Roman-Samoilenko/obsidian-inline-embed-editor/releases).
2. Copy `main.js`, `styles.css`, and `manifest.json` into  
   `<your vault>/.obsidian/plugins/inline-embed-editor/`.
3. Open **Settings → Community plugins** and enable **Inline Embed Editor**.

---

## Compatibility

- Requires Obsidian **1.4.0** or later.
- Works in both **Light** and **Dark** themes — all colours use Obsidian CSS variables.
- Compatible with the **Reading View** and **Live Preview** editor modes.
- Does not modify the behaviour of standard `![[...]]` embeds.

---

## Known limitations

- Only `.md` files are supported. Non-Markdown files (images, PDFs, canvas) are not editable via this plugin.
- Partial embeds (`[[file#heading]]`) are not yet supported.
- On very large files (several thousand lines) the auto-resize textarea may be slow on lower-end hardware.

---

## Contributing

Bug reports and pull requests are welcome on [GitHub](https://github.com/Roman-Samoilenko/obsidian-inline-embed-editor).

---

## License

MIT — see [LICENSE](LICENSE).
