// Vivaldi tab-group shim for Claude in Chrome.
// Vivaldi 8.3 returns a group id from chrome.tabs.group() but never assigns the tab (groupId stays -1),
// then deletes the group as empty. This shim records tabs this extension grouped, or the user explicitly
// shared via the context menu, and reports that membership through tabs.get/query and
// tabGroups.get/query/update. No other tab gets a group, so the extension's tab-confinement check is unchanged.
// State lives in chrome.storage.session (cleared on browser restart, when tab ids can be reused).
(() => {
  if (!globalThis.chrome?.tabs?.group || globalThis.__vivaldiTabGroupShim) return;
  globalThis.__vivaldiTabGroupShim = true;

  const REG_KEY = "vivaldiShimTabGroups";
  const LAST_GROUP_KEY = "vivaldiShimLastGroup";
  const META_KEY = "vivaldiShimGroupMeta";

  const reg = new Map();  // tabId -> groupId
  const meta = new Map(); // groupId -> {title, color, windowId}
  let lastGid = null;     // most recent Claude group; target for "Let Claude use this tab"

  const T = chrome.tabs;
  const G = chrome.tabGroups;
  const orig = { group: T.group.bind(T), ungroup: T.ungroup.bind(T), get: T.get.bind(T), query: T.query.bind(T) };

  const tabExists = id => orig.get(id).then(() => true, () => false);
  const hasTabs = gid => [...reg.values()].includes(gid);
  const save = () => chrome.storage.session
    .set({ [REG_KEY]: Object.fromEntries(reg), [LAST_GROUP_KEY]: lastGid, [META_KEY]: Object.fromEntries(meta) })
    .catch(e => console.warn("[vivaldi-shim] save failed", e));

  const ready = chrome.storage.session.get([REG_KEY, LAST_GROUP_KEY, META_KEY]).then(async r => {
    for (const [tabId, groupId] of Object.entries(r?.[REG_KEY] || {})) reg.set(Number(tabId), groupId);
    for (const [groupId, m] of Object.entries(r?.[META_KEY] || {})) meta.set(Number(groupId), m);
    if (typeof r?.[LAST_GROUP_KEY] === "number") lastGid = r[LAST_GROUP_KEY];
    // Drop tabs closed while the service worker was asleep.
    let pruned = false;
    for (const tabId of [...reg.keys()]) {
      if (!(await tabExists(tabId))) {
        reg.delete(tabId);
        pruned = true;
      }
    }
    if (pruned) await save();
  }).catch(e => console.warn("[vivaldi-shim] load failed", e));

  const withRegisteredGroup = tab =>
    tab?.groupId === -1 && reg.has(tab.id) ? { ...tab, groupId: reg.get(tab.id) } : tab;

  // tabs.get/query accept an optional callback (the extension uses both styles).
  const withOptionalCallback = (p, fn) => {
    if (typeof fn !== "function") return p;
    p.then(fn, e => { console.warn("[vivaldi-shim]", e); fn(undefined); });
  };

  T.group = async opts => {
    await ready;
    let gid;
    try {
      gid = await orig.group(opts);
    } catch (e) {
      // Vivaldi already discarded the group; keep using it if the shim knows it.
      if (typeof opts?.groupId !== "number" || !hasTabs(opts.groupId)) throw e;
      gid = opts.groupId;
    }
    for (const id of [opts?.tabIds].flat()) if (typeof id === "number") reg.set(id, gid);
    lastGid = gid;
    await save();
    return gid;
  };

  T.ungroup = async tabIds => {
    await ready;
    const ids = [tabIds].flat();
    for (const id of ids) reg.delete(id);
    await save();
    // Only call through for tabs Vivaldi reports as grouped; otherwise it just moves them.
    const grouped = [];
    for (const id of ids) {
      try { if ((await orig.get(id)).groupId !== -1) grouped.push(id); } catch {}
    }
    if (grouped.length) return orig.ungroup(grouped).catch(() => {});
  };

  T.get = (id, fn) => withOptionalCallback(ready.then(() => orig.get(id)).then(withRegisteredGroup), fn);

  T.query = (q = {}, fn) => withOptionalCallback((async () => {
    await ready;
    if (typeof q?.groupId !== "number" || q.groupId === -1) return (await orig.query(q)).map(withRegisteredGroup);
    const { groupId, ...rest } = q;
    return (await orig.query(rest)).map(withRegisteredGroup).filter(t => t.groupId === groupId);
  })(), fn);

  // Vivaldi deletes the (to it, empty) group, so tabGroups lookups fall back to the registry.
  const synthesizeGroup = async gid => {
    const m = meta.get(gid) || {};
    let windowId = m.windowId;
    if (windowId === undefined) {
      const tabId = [...reg.entries()].find(([, g]) => g === gid)?.[0];
      try { windowId = (await orig.get(tabId)).windowId; } catch {}
    }
    return { id: gid, collapsed: false, color: m.color || "grey", title: m.title || "", windowId: windowId ?? -1 };
  };

  if (G) {
    const origGroups = { get: G.get.bind(G), query: G.query.bind(G), update: G.update.bind(G) };
    G.get = async gid => {
      await ready;
      try { return await origGroups.get(gid); } catch (e) { if (hasTabs(gid)) return synthesizeGroup(gid); throw e; }
    };
    G.query = async (q = {}) => {
      await ready;
      const groups = await origGroups.query(q).catch(() => []);
      const known = new Set(groups.map(g => g.id));
      for (const gid of new Set(reg.values())) {
        if (known.has(gid)) continue;
        const group = await synthesizeGroup(gid);
        if (["title", "color", "windowId"].some(k => q[k] !== undefined && q[k] !== group[k])) continue;
        groups.push(group);
      }
      return groups;
    };
    G.update = async (gid, props) => {
      await ready;
      meta.set(gid, { ...meta.get(gid), ...props });
      await save();
      try { return await origGroups.update(gid, props); } catch (e) { if (hasTabs(gid)) return synthesizeGroup(gid); throw e; }
    };
  }

  T.onRemoved.addListener(id => {
    if (!reg.has(id)) return;
    const gid = reg.get(id);
    reg.delete(id);
    if (!hasTabs(gid)) meta.delete(gid);
    save();
  });

  // User-initiated tab sharing: Vivaldi stacks don't map to extension tab groups, so dragging a tab
  // into Claude's group isn't possible. Only an explicit menu click by the user adds a tab.
  const MENU_SHARE = "vivaldi-shim-share-tab";
  const MENU_UNSHARE = "vivaldi-shim-unshare-tab";

  const notify = msg => {
    try { chrome.notifications?.create({ type: "basic", iconUrl: "icon-128.png", title: "Claude", message: msg }); } catch {}
    console.info("[vivaldi-shim]", msg);
  };

  // Most recent group that still has at least one open tab.
  const liveGroup = async () => {
    const candidates = new Set([lastGid, ...[...reg.values()].reverse()].filter(g => typeof g === "number"));
    for (const gid of candidates) {
      for (const [tabId, g] of reg) if (g === gid && (await tabExists(tabId))) return gid;
    }
    return null;
  };

  if (chrome.contextMenus) {
    const setup = () => chrome.contextMenus.removeAll(() => {
      for (const [id, title] of [[MENU_SHARE, "Let Claude use this tab"], [MENU_UNSHARE, "Take this tab back from Claude"]]) {
        chrome.contextMenus.create({ id, title, contexts: ["page", "action"] }, () => void chrome.runtime.lastError);
      }
    });
    chrome.runtime.onInstalled.addListener(setup);
    chrome.runtime.onStartup.addListener(setup);
    setup();

    chrome.contextMenus.onClicked.addListener(async (info, tab) => {
      if (!tab?.id || tab.id < 0) return;
      await ready;
      const label = tab.title || tab.url || tab.id;
      if (info.menuItemId === MENU_SHARE) {
        const gid = await liveGroup();
        if (gid === null) return notify("No active Claude session. Ask Claude to open a tab first, then share this one.");
        // Registry only: calling tabs.group in Vivaldi just moves the tab.
        reg.set(tab.id, gid);
        lastGid = gid;
        await save();
        notify(`Claude can now use this tab: ${label}`);
      } else if (info.menuItemId === MENU_UNSHARE) {
        if (!reg.delete(tab.id)) return notify("Claude doesn't have access to this tab.");
        await save();
        notify(`Took back this tab from Claude: ${label}`);
      }
    });
  }

  console.info("[vivaldi-shim] installed");
})();
