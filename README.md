# claude-in-chrome-vivaldi

A small local patch that makes the official [Claude in Chrome](https://chromewebstore.google.com/detail/claude/fcoeoabgfenejglbffodgkkbkcdhcgfn) extension work in **Vivaldi**, including browser automation driven from the Claude apps.

> Community patch, not affiliated with Anthropic or Vivaldi. No extension code is redistributed: you patch a copy of the extension already installed in your own browser.

Tested with Vivaldi 8.3.4191.47 (Chromium 156) on macOS and Claude extension 1.0.109.

## The problem

Two Vivaldi incompatibilities break the extension:

1. **Blank side panel.** The extension sets its side-panel page at runtime; Vivaldi only honors a static `side_panel.default_path` in the manifest. (Vivaldi bug VB-120826.)
2. **Every automation call fails with** `Tab … is not in Claude's tab group for this session`. The extension confines Claude to tabs inside its own tab group. In Vivaldi, `chrome.tabs.group()` returns a group id but never actually assigns the tab, so the tab keeps reporting `groupId: -1`, and Vivaldi then deletes the "empty" group:

   ```js
   const t = await chrome.tabs.create({ url: 'about:blank', active: true });
   const g = await chrome.tabs.group({ tabIds: [t.id], createProperties: { windowId: t.windowId } });
   (await chrome.tabs.get(t.id)).groupId; // -1, expected g
   ```

## What the patch does

It touches the extension in **two places only**, so re-applying it to a new upstream version is trivial:

| File | Change |
|---|---|
| `manifest.json` | adds `side_panel.default_path: "sidepanel.html"` and the `contextMenus` permission |
| `service-worker-loader.js` | prepends `import './vivaldi-tabgroup-shim.js';` |

It also moves `_metadata/` out of the folder (Vivaldi refuses to load unpacked extensions that contain it) and copies in [`vivaldi-tabgroup-shim.js`](vivaldi-tabgroup-shim.js). The extension's own bundled code is not modified.

### The shim

Loaded before the extension's service worker, it wraps a few `chrome.tabs` / `chrome.tabGroups` calls:

- When the extension groups a tab, the shim records `tab → group` itself.
- `tabs.get` / `tabs.query` report that recorded group for tabs Vivaldi shows as ungrouped (`-1`); `tabs.query({groupId})` returns those tabs.
- `tabGroups.get/query/update` fall back to the record when Vivaldi has already deleted the group.
- State lives in `chrome.storage.session`, so it survives service-worker restarts and clears on browser restart.

**Tab confinement is preserved.** The extension's own check is unchanged; the shim only reports a group for tabs the extension grouped itself or that you explicitly share. Your other tabs stay off-limits.

### Sharing your own tabs

In Chrome you hand Claude a tab by dragging it into the Claude tab group. Vivaldi's tab stacks aren't exposed to extensions, so the shim adds two right-click items (on the page or the toolbar icon):

- **Let Claude use this tab**: adds it to the most recent active Claude session.
- **Take this tab back from Claude**: removes it.

These only update the shim's record; they don't move the tab.

## Install

1. Install Claude from the Chrome Web Store in Vivaldi, sign in once.
2. Copy the installed extension out of your profile (adjust `Default` if you use another profile):

   ```bash
   mkdir -p ~/code/claude-extension-vivaldi
   cp -R ~/Library/Application\ Support/Vivaldi/Default/Extensions/fcoeoabgfenejglbffodgkkbkcdhcgfn/*/. ~/code/claude-extension-vivaldi/
   ```

   Linux: `~/.config/vivaldi/Default/Extensions/…`. Windows: `%LOCALAPPDATA%\Vivaldi\User Data\Default\Extensions\…`.

3. Patch it:

   ```bash
   python3 patch_vivaldi.py ~/code/claude-extension-vivaldi
   ```

4. In `vivaldi://extensions`: **disable** (don't remove) the Web Store version, enable **Developer mode**, **Load unpacked** → pick the patched folder. Sign in and pair with the Claude desktop app.

The service worker console should show `[vivaldi-shim] installed`.

## Updating

The unpacked copy doesn't auto-update. When the store version updates, repeat steps 2–3 (the script is idempotent and prints `already patched` on a second run), then reload the extension.

## Limitations

- Sharing a tab requires an active Claude session (Claude has opened at least one tab).
- Claude's access to tabs resets when Vivaldi restarts.
- No visual group/stack for Claude's tabs in Vivaldi's tab bar.
- Harmless console noise: `Debugger is not attached to the tab…`, `AudioContext was not allowed to start…`.

Once Vivaldi assigns tabs to extension-created groups properly, the shim becomes a no-op for those tabs and can be dropped; the side-panel manifest fix may still be needed.

## License

[VibeCoded AI-Slop License v1.0](LICENSE)
