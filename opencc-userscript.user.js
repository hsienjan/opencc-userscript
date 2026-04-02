// ==UserScript==
// @name         OpenCC Userscript MVP
// @namespace    https://github.com/hsienjan/opencc-userscript
// @version      0.2.0
// @description  以 OpenCC 為基礎轉換網頁中文變體，支援自訂詞組、不轉換規則與站點設定。
// @match        *://*/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @require      https://cdn.jsdelivr.net/npm/opencc-js@1.0.5/dist/umd/full.js
// ==/UserScript==

(function () {
  "use strict";

  const STORAGE_KEYS = {
    settings: "opencc_userscript_settings",
    rules: "opencc_userscript_rules",
  };

  const DEFAULT_SETTINGS = {
    enabled: true,
    origin: "cn",
    target: "tw",
    mode: "manual",
    siteMode: "standard",
    panelVisible: true,
    panelExpanded: false,
    siteWhitelist: [],
    siteBlacklist: [],
    excludeSelectors: [
      "script",
      "style",
      "textarea",
      "input",
      "select",
      "[contenteditable='true']",
    ],
    defaultRuleSiteScope: "host",
    rulesVersion: 1,
  };

  const SITE_PRESETS = [
    {
      match: (host) => host === "x.com" || host.endsWith(".x.com"),
      profile: "mixed",
      selectors: [
        "[contenteditable='true']",
        "[role='textbox']",
        "[data-testid='tweetTextarea_0']",
        "[data-testid='dmComposerTextInput']",
      ],
    },
    {
      match: (host) => host === "twitter.com" || host.endsWith(".twitter.com"),
      profile: "mixed",
      selectors: [
        "[contenteditable='true']",
        "[role='textbox']",
        "[data-testid='tweetTextarea_0']",
      ],
    },
    {
      match: (host) => host === "www.youtube.com" || host.endsWith(".youtube.com"),
      profile: "mixed",
      selectors: ["#contenteditable-root", "yt-formatted-string[role='text']"],
    },
    {
      match: (host) => host === "www.reddit.com" || host.endsWith(".reddit.com"),
      profile: "mixed",
      selectors: ["[contenteditable='true']", "shreddit-composer", "faceplate-form-helper-text"],
    },
  ];

  const DEFAULT_RULES = [];
  const PANEL_ID = "opencc-userscript-panel";
  const PANEL_HIDDEN_CLASS = "opencc-userscript-hidden";
  const TOKEN_PREFIX = "\uE000OPENCC";
  const CACHE = new WeakMap();

  let settings = null;
  let rules = [];
  let compiledRules = null;
  let observer = null;
  let panel = null;
  let panelStatus = null;
  let queue = new Set();
  let flushTimer = 0;
  let converterCache = new Map();
  let pendingFullScan = false;
  let panelElements = {};
  let lifecycleTimer = 0;
  let currentUrl = "";
  let observedBody = null;
  let observedRoots = new WeakSet();
  let ruleFilter = {
    text: "",
    type: "all",
    scope: "all",
  };
  let panelDocumentHandlersInstalled = false;

  function gmGetValue(key, fallback) {
    try {
      if (typeof GM_getValue === "function") return GM_getValue(key, fallback);
    } catch (_) {}
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function gmSetValue(key, value) {
    try {
      if (typeof GM_setValue === "function") {
        GM_setValue(key, value);
        return;
      }
    } catch (_) {}
    localStorage.setItem(key, JSON.stringify(value));
  }

  function normalizeSettings(rawSettings) {
    const next = { ...DEFAULT_SETTINGS, ...(rawSettings || {}) };
    next.excludeSelectors = (next.excludeSelectors || []).filter((selector) => selector !== "code" && selector !== "pre");
    return next;
  }

  function escapeRegExp(input) {
    return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function wildcardToRegExp(pattern) {
    return new RegExp(`^${escapeRegExp(pattern).replace(/\\\*/g, ".*")}$`);
  }

  function matchPattern(patterns, value) {
    return patterns.some((pattern) => {
      try {
        return wildcardToRegExp(pattern).test(value);
      } catch (_) {
        return false;
      }
    });
  }

  function getSiteProfile() {
    const host = location.hostname;
    const preset = SITE_PRESETS.find((item) => item.match(host));
    if (preset) return preset.profile;
    return settings.siteMode;
  }

  function getEffectiveExcludeSelectors() {
    const selectors = new Set(settings.excludeSelectors || []);
    const host = location.hostname;
    const preset = SITE_PRESETS.find((item) => item.match(host));
    if (preset) {
      for (const selector of preset.selectors) selectors.add(selector);
    }
    return Array.from(selectors);
  }

  function isSiteAllowed() {
    const url = location.href;
    const whitelist = settings.siteWhitelist || [];
    const blacklist = settings.siteBlacklist || [];
    if (whitelist.length > 0 && !matchPattern(whitelist, url)) return false;
    if (blacklist.length > 0 && matchPattern(blacklist, url)) return false;
    return true;
  }

  function getDirection() {
    return `${settings.origin}->${settings.target}`;
  }

  function getPairConverter(from, to) {
    const direction = `${from}->${to}`;
    if (!converterCache.has(direction)) {
      converterCache.set(direction, OpenCC.Converter({ from, to }));
    }
    return converterCache.get(direction);
  }

  function getConverter() {
    return getPairConverter(settings.origin, settings.target);
  }

  function siteMatches(sitePattern) {
    if (!sitePattern || sitePattern === "*") return true;
    return wildcardToRegExp(sitePattern).test(location.href) || wildcardToRegExp(sitePattern).test(location.hostname);
  }

  function compileRules() {
    const direction = getDirection();
    const activeRules = rules
      .filter((rule) => rule && rule.enabled !== false)
      .filter((rule) => !rule.direction || rule.direction === "*" || rule.direction === direction)
      .filter((rule) => siteMatches(rule.site || "*"))
      .filter((rule) => typeof rule.match === "string" && rule.match.length > 0)
      .sort((a, b) => {
        const priorityDelta = (b.priority || 0) - (a.priority || 0);
        if (priorityDelta !== 0) return priorityDelta;
        return b.match.length - a.match.length;
      });

    compiledRules = {
      exclude: activeRules.filter((rule) => rule.type === "exclude"),
      custom: activeRules.filter((rule) => rule.type === "custom"),
      postfix: activeRules.filter((rule) => rule.type === "postfix"),
    };
  }

  function containsHan(text) {
    return /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/.test(text);
  }

  function containsKana(text) {
    return /[\u3040-\u30FF]/.test(text);
  }

  function hanRatio(text) {
    const chars = Array.from(text).filter((ch) => !/\s/.test(ch));
    if (chars.length === 0) return 0;
    const hanCount = chars.filter((ch) => /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/.test(ch)).length;
    return hanCount / chars.length;
  }

  function shouldProcessText(text, force = false) {
    if (!text || !text.trim()) return false;
    if (!containsHan(text)) return false;
    const profile = getSiteProfile();
    if (!force && profile === "manual") return false;
    if (profile === "mixed") {
      if (containsKana(text)) return false;
      return hanRatio(text) >= 0.25;
    }
    return true;
  }

  function isIgnoredNode(textNode) {
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return true;
    const parent = textNode.parentElement;
    if (!parent) return true;
    if (parent.closest(`#${PANEL_ID}`)) return true;
    for (const selector of getEffectiveExcludeSelectors()) {
      try {
        if (parent.closest(selector)) return true;
      } catch (_) {}
    }
    return false;
  }

  function replaceAllLiteral(text, ruleset, useReplaceValue) {
    let next = text;
    for (const rule of ruleset) {
      const replacement = useReplaceValue ? rule.replace || rule.match : rule.match;
      next = next.split(rule.match).join(replacement);
    }
    return next;
  }

  function protectExcludes(text) {
    let next = text;
    const tokens = [];
    compiledRules.exclude.forEach((rule, index) => {
      if (!next.includes(rule.match)) return;
      const token = `${TOKEN_PREFIX}_${index}_${tokens.length}\uE001`;
      next = next.split(rule.match).join(token);
      tokens.push({ token, value: rule.match });
    });
    return { text: next, tokens };
  }

  function restoreTokens(text, tokens) {
    let next = text;
    for (const entry of tokens) next = next.split(entry.token).join(entry.value);
    return next;
  }

  function transformText(text, force = false) {
    if (!shouldProcessText(text, force)) return text;
    const protectedText = protectExcludes(text);
    const preConverted = replaceAllLiteral(protectedText.text, compiledRules.custom, true);
    const converted = getConverter()(getPairConverter(settings.target, settings.origin)(preConverted));
    const postConverted = replaceAllLiteral(converted, compiledRules.postfix, true);
    return restoreTokens(postConverted, protectedText.tokens);
  }

  function updateTitle(force = false) {
    if (!document.title || !shouldProcessText(document.title, force)) return;
    document.title = transformText(document.title, force);
  }

  function processTextNode(textNode, force = false) {
    if (isIgnoredNode(textNode)) return false;
    const original = textNode.nodeValue;
    if (!original || !shouldProcessText(original, force)) return false;

    const entry = CACHE.get(textNode);
    if (
      entry &&
      entry.raw === original &&
      entry.direction === getDirection() &&
      entry.rulesVersion === settings.rulesVersion
    ) {
      return false;
    }

    const converted = transformText(original, force);
    CACHE.set(textNode, {
      raw: original,
      converted,
      direction: getDirection(),
      rulesVersion: settings.rulesVersion,
    });

    if (converted !== original) {
      textNode.nodeValue = converted;
      CACHE.set(textNode, {
        raw: converted,
        converted,
        direction: getDirection(),
        rulesVersion: settings.rulesVersion,
      });
      return true;
    }
    return false;
  }

  function collectTextNodes(root) {
    const textNodes = [];
    if (!root) return textNodes;
    if (root.nodeType === Node.TEXT_NODE) {
      textNodes.push(root);
      return textNodes;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let current; (current = walker.nextNode()); ) textNodes.push(current);
    return textNodes;
  }

  function collectOpenShadowRoots(root, seen = new Set()) {
    const roots = [];
    if (!root) return roots;

    if (root instanceof Element && root.shadowRoot && root.shadowRoot.mode === "open" && !seen.has(root.shadowRoot)) {
      seen.add(root.shadowRoot);
      roots.push(root.shadowRoot);
    }

    if (root.querySelectorAll) {
      root.querySelectorAll("*").forEach((element) => {
        if (element.shadowRoot && element.shadowRoot.mode === "open" && !seen.has(element.shadowRoot)) {
          seen.add(element.shadowRoot);
          roots.push(element.shadowRoot);
        }
      });
    }

    return roots;
  }

  function observeRoot(root) {
    if (!root || observedRoots.has(root)) return;
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    observedRoots.add(root);
  }

  function observeShadowRootsWithin(root) {
    if (!observer) return;
    collectOpenShadowRoots(root).forEach((shadowRoot) => observeRoot(shadowRoot));
  }

  function processNodes(nodes, force = false) {
    let changed = 0;
    for (const node of nodes) {
      if (processTextNode(node, force)) changed += 1;
    }
    return changed;
  }

  function flushQueue() {
    flushTimer = 0;
    if (!settings.enabled || !isSiteAllowed()) return;
    const nodes = Array.from(queue);
    queue.clear();
    const BATCH_SIZE = getSiteProfile() === "mixed" ? 80 : 200;
    let index = 0;

    function runBatch() {
      const slice = nodes.slice(index, index + BATCH_SIZE);
      processNodes(slice, false);
      index += BATCH_SIZE;
      if (index < nodes.length) {
        setTimeout(runBatch, 0);
      } else {
        updateStatus(`已掃描佇列中的 ${nodes.length} 個節點`);
      }
    }

    runBatch();
  }

  function scheduleNodes(nodes) {
    for (const node of nodes) queue.add(node);
    if (flushTimer) return;
    flushTimer = window.setTimeout(flushQueue, 60);
  }

  function runFullScan(force = true) {
    if (!settings.enabled || !isSiteAllowed()) {
      updateStatus("這個網站目前未啟用轉換");
      return;
    }
    const start = performance.now();
    updateTitle(force);
    const nodes = collectTextNodes(document.body);
    collectOpenShadowRoots(document.body).forEach((shadowRoot) => {
      nodes.push(...collectTextNodes(shadowRoot));
    });
    const changed = processNodes(nodes, force);
    const duration = Math.round(performance.now() - start);
    updateStatus(`已轉換 ${changed} 個節點，耗時 ${duration}ms`);
  }

  function requestFullScan() {
    if (pendingFullScan) return;
    pendingFullScan = true;
    setTimeout(() => {
      pendingFullScan = false;
      runFullScan();
    }, 0);
  }

  function connectObserver() {
    if (!document.body) return;
    observedRoots = new WeakSet();
    if (observer) observer.disconnect();
    observer = new MutationObserver((mutations) => {
      if (!settings.enabled || settings.mode !== "auto" || !isSiteAllowed()) return;
      const additions = [];
      for (const mutation of mutations) {
        if (mutation.type === "characterData" && mutation.target.nodeType === Node.TEXT_NODE) {
          additions.push(mutation.target);
        }
        if (mutation.type === "childList") {
          mutation.addedNodes.forEach((node) => {
            additions.push(...collectTextNodes(node));
            observeShadowRootsWithin(node);
          });
        }
      }
      if (additions.length > 0) scheduleNodes(additions);
    });
    observeRoot(document.body);
    observeShadowRootsWithin(document.body);
    observedBody = document.body;
  }

  function installObserver() {
    connectObserver();
  }

  function saveSettings(nextSettings) {
    settings = { ...settings, ...nextSettings };
    gmSetValue(STORAGE_KEYS.settings, settings);
    if (panel) syncPanel();
  }

  function saveRules(nextRules) {
    rules = nextRules;
    settings.rulesVersion += 1;
    gmSetValue(STORAGE_KEYS.rules, rules);
    gmSetValue(STORAGE_KEYS.settings, settings);
    compileRules();
    requestFullScan();
    if (panel) syncPanel();
  }

  function updateStatus(message) {
    if (panelStatus) panelStatus.textContent = message;
  }

  function setPanelExpanded(expanded, persist = true) {
    settings.panelExpanded = expanded;
    if (persist) gmSetValue(STORAGE_KEYS.settings, settings);
    if (panel) syncPanel();
  }

  function getTypeLabel(type) {
    if (type === "custom") return "自訂詞組";
    if (type === "exclude") return "不轉換";
    if (type === "postfix") return "後置修正";
    return type;
  }

  function getSiteModeLabel(mode) {
    if (mode === "standard") return "標準";
    if (mode === "mixed") return "混合";
    if (mode === "manual") return "手動";
    return mode;
  }

  function createLabeledSelect(labelText, options, value, onChange) {
    const wrapper = document.createElement("label");
    wrapper.className = "opencc-userscript-field";
    const text = document.createElement("span");
    text.textContent = labelText;
    const select = document.createElement("select");
    for (const option of options) {
      const element = document.createElement("option");
      element.value = option.value;
      element.textContent = option.label;
      if (option.value === value) element.selected = true;
      select.appendChild(element);
    }
    select.addEventListener("change", onChange);
    wrapper.append(text, select);
    return { wrapper, select };
  }

  function createButton(text, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = text;
    button.addEventListener("click", onClick);
    return button;
  }

  function createRuleDraft(type) {
    const defaultSite =
      settings.defaultRuleSiteScope === "origin"
        ? `${location.origin}/*`
        : settings.defaultRuleSiteScope === "global"
          ? "*"
          : `*://${location.hostname}/*`;
    return {
      id: `rule_${Date.now()}`,
      enabled: true,
      priority: 100,
      type,
      direction: type === "exclude" ? "*" : getDirection(),
      site: defaultSite,
      match: "",
      replace: "",
    };
  }

  function normalizeRule(rawRule) {
    const next = {
      id: rawRule.id || `rule_${Date.now()}`,
      enabled: rawRule.enabled !== false,
      priority: Number(rawRule.priority || 100),
      type: rawRule.type || "custom",
      direction: rawRule.direction || "*",
      site: rawRule.site || "*",
      match: `${rawRule.match || ""}`.trim(),
      replace: `${rawRule.replace || ""}`.trim(),
    };
    if (next.type === "exclude") next.replace = "";
    return next;
  }

  function upsertRule(rawRule) {
    const rule = normalizeRule(rawRule);
    if (!rule.match) {
      window.alert("請填寫比對文字。");
      return;
    }
    if (rule.type !== "exclude" && !rule.replace) {
      window.alert("自訂詞組與後置修正需要填寫替換文字。");
      return;
    }
    const existingIndex = rules.findIndex((item) => item.id === rule.id);
    const nextRules = [...rules];
    if (existingIndex >= 0) nextRules.splice(existingIndex, 1, rule);
    else nextRules.push(rule);
    saveRules(nextRules);
  }

  function deleteRule(id) {
    saveRules(rules.filter((rule) => rule.id !== id));
  }

  function parseMultilinePatterns(input) {
    return input
      .split("\n")
      .map((item) => item.trim())
      .filter(Boolean);
  }

  function saveSiteSettings() {
    const whitelist = parseMultilinePatterns(panelElements.whitelist.value);
    const blacklist = parseMultilinePatterns(panelElements.blacklist.value);
    const selectors = parseMultilinePatterns(panelElements.selectors.value);
    saveSettings({
      siteWhitelist: whitelist,
      siteBlacklist: blacklist,
      excludeSelectors: selectors,
      defaultRuleSiteScope: panelElements.defaultRuleScope.value,
    });
    updateStatus("網站設定已儲存");
  }

  function fillRuleEditor(rule) {
    panelElements.ruleId.value = rule.id;
    panelElements.ruleType.value = rule.type;
    panelElements.ruleDirection.value = rule.direction;
    panelElements.ruleSite.value = rule.site;
    panelElements.rulePriority.value = `${rule.priority}`;
    panelElements.ruleMatch.value = rule.match;
    panelElements.ruleReplace.value = rule.replace || "";
    panelElements.ruleEnabled.checked = rule.enabled !== false;
    panelElements.ruleReplace.disabled = rule.type === "exclude";
  }

  function resetRuleEditor(type = "custom") {
    fillRuleEditor(createRuleDraft(type));
  }

  function saveRuleFromEditor() {
    upsertRule({
      id: panelElements.ruleId.value,
      enabled: panelElements.ruleEnabled.checked,
      priority: Number(panelElements.rulePriority.value || 100),
      type: panelElements.ruleType.value,
      direction: panelElements.ruleDirection.value,
      site: panelElements.ruleSite.value.trim() || "*",
      match: panelElements.ruleMatch.value,
      replace: panelElements.ruleReplace.value,
    });
    renderRules();
  }

  function getFilteredRules() {
    const needle = ruleFilter.text.trim().toLowerCase();
    return rules.filter((rule) => {
      if (ruleFilter.type !== "all" && rule.type !== ruleFilter.type) return false;
      if (ruleFilter.scope === "site" && (!rule.site || rule.site === "*")) return false;
      if (ruleFilter.scope === "global" && rule.site && rule.site !== "*") return false;
      if (!needle) return true;
      const haystack = [
        rule.type,
        rule.direction,
        rule.site,
        rule.match,
        rule.replace,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle);
    });
  }

  function getSelectedText() {
    const selection = window.getSelection();
    if (!selection) return "";
    return `${selection.toString()}`.trim();
  }

  function useSelectionForMatch() {
    const selected = getSelectedText();
    if (!selected) {
      updateStatus("目前沒有選取文字");
      return;
    }
    panelElements.ruleMatch.value = selected;
    updateStatus("已把選取文字帶入比對欄位");
  }

  function createExcludeFromSelection() {
    const selected = getSelectedText();
    if (!selected) {
      updateStatus("目前沒有選取文字");
      return;
    }
    upsertRule({
      ...createRuleDraft("exclude"),
      match: selected,
      site: "*",
      direction: "*",
    });
    renderRules();
    updateStatus(`已新增不轉換規則：「${selected}」`);
  }

  function createCustomFromSelection() {
    const selected = getSelectedText();
    if (!selected) {
      updateStatus("目前沒有選取文字");
      return;
    }
    const replace = window.prompt(`Replacement for "${selected}"`, selected);
    if (replace === null || replace.trim() === "") return;
    upsertRule({
      ...createRuleDraft("custom"),
      match: selected,
      replace: replace.trim(),
      site: "*",
      direction: getDirection(),
    });
    renderRules();
    updateStatus(`已新增自訂詞組規則：「${selected}」`);
  }

  function applyCurrentSitePattern() {
    panelElements.ruleSite.value = `${location.origin}/*`;
    updateStatus("已套用目前來源網站樣式");
  }

  function applyCurrentHostPattern() {
    panelElements.ruleSite.value = `*://${location.hostname}/*`;
    updateStatus("已套用目前主機網站樣式");
  }

  function renderRules() {
    if (!panelElements.ruleList) return;
    panelElements.ruleList.innerHTML = "";
    const fragment = document.createDocumentFragment();
    const filteredRules = getFilteredRules();
    filteredRules.forEach((rule) => {
      const item = document.createElement("div");
      item.className = "opencc-userscript-rule-item";

      const summary = document.createElement("div");
      summary.className = "opencc-userscript-rule-summary";
      const replaceText = rule.type === "exclude" ? "保留原文" : rule.replace;
      summary.textContent = `[${getTypeLabel(rule.type)}] ${rule.match} -> ${replaceText}`;

      const meta = document.createElement("div");
      meta.className = "opencc-userscript-rule-meta";
      meta.textContent = `${rule.direction || "*"} | ${rule.site || "*"} | p${rule.priority || 100}`;

      const actions = document.createElement("div");
      actions.className = "opencc-userscript-rule-actions";
      actions.append(
        createButton("編輯", () => fillRuleEditor(rule)),
        createButton(rule.enabled === false ? "啟用" : "停用", () => {
          upsertRule({ ...rule, enabled: rule.enabled === false });
          renderRules();
        }),
        createButton("刪除", () => {
          deleteRule(rule.id);
          if (panelElements.ruleId.value === rule.id) resetRuleEditor(panelElements.ruleType.value);
          renderRules();
        }),
      );

      item.append(summary, meta, actions);
      fragment.appendChild(item);
    });
    if (rules.length === 0) {
      const empty = document.createElement("div");
      empty.className = "opencc-userscript-rule-empty";
      empty.textContent = "目前尚無規則";
      fragment.appendChild(empty);
    } else if (filteredRules.length === 0) {
      const empty = document.createElement("div");
      empty.className = "opencc-userscript-rule-empty";
      empty.textContent = "目前沒有符合篩選條件的規則";
      fragment.appendChild(empty);
    }
    panelElements.ruleList.appendChild(fragment);
  }

  function exportRules() {
    const payload = JSON.stringify(rules, null, 2);
    window.prompt("請複製規則 JSON", payload);
  }

  function importRules() {
    const raw = window.prompt("請貼上規則 JSON");
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error("規則資料必須是陣列");
      saveRules(parsed);
    } catch (error) {
      window.alert(`匯入失敗：${error.message}`);
    }
  }

  function createPanel() {
    const existing = document.getElementById(PANEL_ID);
    if (existing) existing.remove();
    const style = document.createElement("style");
    style.id = `${PANEL_ID}-style`;
    const existingStyle = document.getElementById(style.id);
    if (existingStyle) existingStyle.remove();
    style.textContent = `
      #${PANEL_ID} {
        position: fixed;
        right: 16px;
        bottom: 16px;
        z-index: 2147483647;
        font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      #${PANEL_ID} * {
        box-sizing: border-box;
      }
      #${PANEL_ID} .opencc-userscript-launcher {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        min-width: 52px;
        padding: 10px 12px;
        border: 1px solid rgba(0, 0, 0, 0.14);
        border-radius: 999px;
        background: rgba(255, 252, 245, 0.96);
        color: #241c15;
        box-shadow: 0 12px 28px rgba(0, 0, 0, 0.18);
        backdrop-filter: blur(10px);
        cursor: pointer;
      }
      #${PANEL_ID}.${PANEL_HIDDEN_CLASS} {
        display: none;
      }
      #${PANEL_ID} .opencc-userscript-launcher-text {
        font-weight: 700;
        letter-spacing: 0.02em;
      }
      #${PANEL_ID} .opencc-userscript-launcher-meta {
        font-size: 11px;
        color: #7a6859;
      }
      #${PANEL_ID} .opencc-userscript-card {
        position: absolute;
        right: 0;
        bottom: 56px;
        width: min(340px, calc(100vw - 24px));
        max-height: min(80vh, 780px);
        overflow: auto;
        padding: 12px;
        border: 1px solid rgba(0, 0, 0, 0.14);
        border-radius: 12px;
        background: rgba(255, 252, 245, 0.98);
        color: #241c15;
        box-shadow: 0 18px 40px rgba(0, 0, 0, 0.22);
        backdrop-filter: blur(10px);
      }
      #${PANEL_ID} .opencc-userscript-card.${PANEL_HIDDEN_CLASS} {
        display: none;
      }
      #${PANEL_ID} h1 {
        margin: 0 0 8px;
        font-size: 14px;
      }
      #${PANEL_ID} .opencc-userscript-row {
        display: flex;
        gap: 8px;
        margin-bottom: 8px;
      }
      #${PANEL_ID} .opencc-userscript-row > * {
        flex: 1;
      }
      #${PANEL_ID} .opencc-userscript-field {
        display: grid;
        gap: 4px;
        margin-bottom: 8px;
      }
      #${PANEL_ID} .opencc-userscript-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
      }
      #${PANEL_ID} button,
      #${PANEL_ID} select,
      #${PANEL_ID} textarea,
      #${PANEL_ID} input[type="text"],
      #${PANEL_ID} input[type="number"] {
        width: 100%;
        border: 1px solid rgba(0, 0, 0, 0.15);
        border-radius: 8px;
        padding: 7px 9px;
        background: white;
        color: inherit;
      }
      #${PANEL_ID} textarea {
        min-height: 68px;
        resize: vertical;
      }
      #${PANEL_ID} button {
        cursor: pointer;
      }
      #${PANEL_ID} .opencc-userscript-toggle {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-bottom: 8px;
      }
      #${PANEL_ID} .opencc-userscript-status {
        margin-top: 8px;
        color: #5c4b3e;
        min-height: 18px;
      }
      #${PANEL_ID} .opencc-userscript-meta {
        color: #7a6859;
        font-size: 12px;
      }
      #${PANEL_ID} details {
        margin-top: 8px;
        border-top: 1px solid rgba(0, 0, 0, 0.08);
        padding-top: 8px;
      }
      #${PANEL_ID} summary {
        cursor: pointer;
        font-weight: 600;
      }
      #${PANEL_ID} .opencc-userscript-rule-list {
        display: grid;
        gap: 8px;
        margin-top: 8px;
      }
      #${PANEL_ID} .opencc-userscript-rule-item {
        padding: 8px;
        border: 1px solid rgba(0, 0, 0, 0.1);
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.75);
      }
      #${PANEL_ID} .opencc-userscript-rule-summary {
        font-weight: 600;
        word-break: break-word;
      }
      #${PANEL_ID} .opencc-userscript-rule-meta {
        margin-top: 4px;
        color: #7a6859;
        font-size: 12px;
      }
      #${PANEL_ID} .opencc-userscript-rule-actions {
        display: flex;
        gap: 6px;
        margin-top: 8px;
      }
      #${PANEL_ID} .opencc-userscript-rule-empty {
        color: #7a6859;
        font-size: 12px;
      }
      #${PANEL_ID} .opencc-userscript-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      #${PANEL_ID} .opencc-userscript-header-actions {
        display: flex;
        gap: 6px;
      }
      @media (max-width: 720px) {
        #${PANEL_ID} {
          right: 12px;
          bottom: 12px;
        }
        #${PANEL_ID} .opencc-userscript-card {
          right: 0;
          bottom: 56px;
          width: min(calc(100vw - 24px), 380px);
        }
      }
    `;
    document.documentElement.appendChild(style);

    panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <button type="button" class="opencc-userscript-launcher" id="opencc-launcher" title="OpenCC panel">
        <span class="opencc-userscript-launcher-text" id="opencc-launcher-text">中</span>
        <span class="opencc-userscript-launcher-meta" id="opencc-launcher-meta">手動</span>
      </button>
      <section class="opencc-userscript-card ${settings.panelExpanded ? "" : PANEL_HIDDEN_CLASS}" id="opencc-card">
      <div class="opencc-userscript-header">
        <h1>OpenCC 轉換</h1>
        <div class="opencc-userscript-header-actions" id="opencc-header-actions"></div>
      </div>
      <div class="opencc-userscript-toggle">
        <input id="opencc-enabled" type="checkbox">
        <label for="opencc-enabled">啟用</label>
        <input id="opencc-auto" type="checkbox">
        <label for="opencc-auto">自動</label>
      </div>
      <div id="opencc-selects"></div>
      <div class="opencc-userscript-row" id="opencc-actions"></div>
      <div class="opencc-userscript-meta" id="opencc-meta"></div>
      <div class="opencc-userscript-status" id="opencc-status"></div>
      <details>
        <summary>網站設定</summary>
        <label class="opencc-userscript-field">
          <span>白名單樣式</span>
          <textarea id="opencc-whitelist" placeholder="https://*.example.com/*"></textarea>
        </label>
        <label class="opencc-userscript-field">
          <span>黑名單樣式</span>
          <textarea id="opencc-blacklist" placeholder="https://*.example.com/*"></textarea>
        </label>
        <label class="opencc-userscript-field">
          <span>排除選擇器</span>
          <textarea id="opencc-selectors" placeholder="[contenteditable='true']&#10;textarea"></textarea>
        </label>
        <label class="opencc-userscript-field">
          <span>新規則預設範圍</span>
          <select id="opencc-default-rule-scope">
            <option value="host">主機</option>
            <option value="origin">來源</option>
            <option value="global">全域</option>
          </select>
        </label>
        <div class="opencc-userscript-row" id="opencc-site-actions"></div>
      </details>
      <details open>
        <summary>規則</summary>
        <div class="opencc-userscript-grid">
          <label class="opencc-userscript-field">
            <span>類型</span>
            <select id="opencc-rule-type">
              <option value="custom">自訂詞組</option>
              <option value="exclude">不轉換</option>
              <option value="postfix">後置修正</option>
            </select>
          </label>
          <label class="opencc-userscript-field">
            <span>方向</span>
            <select id="opencc-rule-direction">
              <option value="*">*</option>
              <option value="cn->hk">cn->hk</option>
              <option value="cn->tw">cn->tw</option>
              <option value="cn->twp">cn->twp</option>
              <option value="hk->cn">hk->cn</option>
              <option value="hk->tw">hk->tw</option>
              <option value="tw->cn">tw->cn</option>
              <option value="tw->hk">tw->hk</option>
              <option value="twp->cn">twp->cn</option>
            </select>
          </label>
        </div>
        <label class="opencc-userscript-field">
          <span>網站樣式</span>
          <input id="opencc-rule-site" type="text" placeholder="*">
        </label>
        <div class="opencc-userscript-grid">
          <label class="opencc-userscript-field">
            <span>優先度</span>
            <input id="opencc-rule-priority" type="number" value="100">
          </label>
          <label class="opencc-userscript-field">
            <span>啟用</span>
            <input id="opencc-rule-enabled" type="checkbox" checked>
          </label>
        </div>
        <label class="opencc-userscript-field">
          <span>比對文字</span>
          <input id="opencc-rule-match" type="text" placeholder="后台">
        </label>
        <label class="opencc-userscript-field">
          <span>替換文字</span>
          <input id="opencc-rule-replace" type="text" placeholder="後台">
        </label>
        <input id="opencc-rule-id" type="hidden">
        <div class="opencc-userscript-row" id="opencc-rule-editor-actions"></div>
        <div class="opencc-userscript-row" id="opencc-rule-selection-actions"></div>
        <div class="opencc-userscript-row" id="opencc-rule-site-actions"></div>
        <div class="opencc-userscript-row" id="opencc-rule-transfer-actions"></div>
        <div class="opencc-userscript-grid" id="opencc-rule-filters">
          <label class="opencc-userscript-field">
            <span>搜尋</span>
            <input id="opencc-rule-filter-text" type="text" placeholder="比對 / 替換 / 網站">
          </label>
          <label class="opencc-userscript-field">
            <span>類型篩選</span>
            <select id="opencc-rule-filter-type">
              <option value="all">全部</option>
              <option value="custom">自訂詞組</option>
              <option value="exclude">不轉換</option>
              <option value="postfix">後置修正</option>
            </select>
          </label>
        </div>
        <label class="opencc-userscript-field">
          <span>範圍篩選</span>
          <select id="opencc-rule-filter-scope">
            <option value="all">全部</option>
            <option value="global">僅全域</option>
            <option value="site">僅網站</option>
          </select>
        </label>
        <div class="opencc-userscript-rule-list" id="opencc-rule-list"></div>
      </details>
      </section>
    `;
    document.body.appendChild(panel);

    const launcher = panel.querySelector("#opencc-launcher");
    const launcherText = panel.querySelector("#opencc-launcher-text");
    const launcherMeta = panel.querySelector("#opencc-launcher-meta");
    const card = panel.querySelector("#opencc-card");
    const headerActions = panel.querySelector("#opencc-header-actions");
    const enabledInput = panel.querySelector("#opencc-enabled");
    const autoInput = panel.querySelector("#opencc-auto");
    const selects = panel.querySelector("#opencc-selects");
    const actions = panel.querySelector("#opencc-actions");
    const siteActions = panel.querySelector("#opencc-site-actions");
    const ruleEditorActions = panel.querySelector("#opencc-rule-editor-actions");
    const ruleSelectionActions = panel.querySelector("#opencc-rule-selection-actions");
    const ruleSiteActions = panel.querySelector("#opencc-rule-site-actions");
    const ruleTransferActions = panel.querySelector("#opencc-rule-transfer-actions");
    const meta = panel.querySelector("#opencc-meta");
    panelStatus = panel.querySelector("#opencc-status");
    panelElements = {
      launcher,
      launcherText,
      launcherMeta,
      card,
      whitelist: panel.querySelector("#opencc-whitelist"),
      blacklist: panel.querySelector("#opencc-blacklist"),
      selectors: panel.querySelector("#opencc-selectors"),
      defaultRuleScope: panel.querySelector("#opencc-default-rule-scope"),
      ruleType: panel.querySelector("#opencc-rule-type"),
      ruleDirection: panel.querySelector("#opencc-rule-direction"),
      ruleSite: panel.querySelector("#opencc-rule-site"),
      rulePriority: panel.querySelector("#opencc-rule-priority"),
      ruleEnabled: panel.querySelector("#opencc-rule-enabled"),
      ruleMatch: panel.querySelector("#opencc-rule-match"),
      ruleReplace: panel.querySelector("#opencc-rule-replace"),
      ruleId: panel.querySelector("#opencc-rule-id"),
      ruleFilterText: panel.querySelector("#opencc-rule-filter-text"),
      ruleFilterType: panel.querySelector("#opencc-rule-filter-type"),
      ruleFilterScope: panel.querySelector("#opencc-rule-filter-scope"),
      ruleList: panel.querySelector("#opencc-rule-list"),
    };

    const originSelect = createLabeledSelect(
      "來源",
      [
        { value: "cn", label: "cn" },
        { value: "hk", label: "hk" },
        { value: "tw", label: "tw" },
        { value: "twp", label: "twp" },
      ],
      settings.origin,
      (event) => {
        saveSettings({ origin: event.target.value });
        compileRules();
      },
    );
    const targetSelect = createLabeledSelect(
      "目標",
      [
        { value: "cn", label: "cn" },
        { value: "hk", label: "hk" },
        { value: "tw", label: "tw" },
        { value: "twp", label: "twp" },
      ],
      settings.target,
      (event) => {
        saveSettings({ target: event.target.value });
        compileRules();
      },
    );
    const siteModeSelect = createLabeledSelect(
      "網站模式",
      [
        { value: "standard", label: "標準" },
        { value: "mixed", label: "混合" },
        { value: "manual", label: "手動" },
      ],
      settings.siteMode,
      (event) => {
        saveSettings({ siteMode: event.target.value });
      },
    );

    selects.append(originSelect.wrapper, targetSelect.wrapper, siteModeSelect.wrapper);
    headerActions.append(
      createButton("收起", () => setPanelExpanded(false)),
    );
    actions.append(
      createButton("轉換頁面", () => runFullScan(true)),
      createButton("關閉", () => setPanelExpanded(false)),
    );
    siteActions.append(
      createButton("儲存網站設定", saveSiteSettings),
      createButton("重設網站設定", () => {
        panelElements.whitelist.value = "";
        panelElements.blacklist.value = "";
        panelElements.selectors.value = DEFAULT_SETTINGS.excludeSelectors.join("\n");
        panelElements.defaultRuleScope.value = DEFAULT_SETTINGS.defaultRuleSiteScope;
      }),
    );
    ruleEditorActions.append(
      createButton("新增自訂詞組", () => resetRuleEditor("custom")),
      createButton("新增不轉換", () => resetRuleEditor("exclude")),
      createButton("儲存規則", saveRuleFromEditor),
    );
    ruleSelectionActions.append(
      createButton("使用選取文字", useSelectionForMatch),
      createButton("選取設為不轉換", createExcludeFromSelection),
      createButton("選取設為自訂詞組", createCustomFromSelection),
    );
    ruleSiteActions.append(
      createButton("設為全域", () => {
        panelElements.ruleSite.value = "*";
        updateStatus("已套用全域網站樣式");
      }),
      createButton("使用目前主機", applyCurrentHostPattern),
      createButton("使用目前來源", applyCurrentSitePattern),
    );
    ruleTransferActions.append(
      createButton("匯出", exportRules),
      createButton("匯入", importRules),
    );
    panelElements.ruleType.addEventListener("change", (event) => {
      panelElements.ruleReplace.disabled = event.target.value === "exclude";
    });
    panelElements.ruleFilterText.addEventListener("input", (event) => {
      ruleFilter.text = event.target.value;
      renderRules();
    });
    panelElements.ruleFilterType.addEventListener("change", (event) => {
      ruleFilter.type = event.target.value;
      renderRules();
    });
    panelElements.ruleFilterScope.addEventListener("change", (event) => {
      ruleFilter.scope = event.target.value;
      renderRules();
    });
    launcher.addEventListener("click", () => {
      setPanelExpanded(!settings.panelExpanded);
    });

    enabledInput.addEventListener("change", (event) => {
      saveSettings({ enabled: event.target.checked });
      if (settings.enabled && settings.mode === "auto") requestFullScan();
    });
    autoInput.addEventListener("change", (event) => {
      saveSettings({ mode: event.target.checked ? "auto" : "manual" });
      if (settings.mode === "auto") requestFullScan();
    });

    panel.sync = () => {
      enabledInput.checked = settings.enabled;
      autoInput.checked = settings.mode === "auto";
      originSelect.select.value = settings.origin;
      targetSelect.select.value = settings.target;
      siteModeSelect.select.value = settings.siteMode;
      panelElements.whitelist.value = (settings.siteWhitelist || []).join("\n");
      panelElements.blacklist.value = (settings.siteBlacklist || []).join("\n");
      panelElements.selectors.value = (settings.excludeSelectors || []).join("\n");
      panelElements.defaultRuleScope.value = settings.defaultRuleSiteScope || "host";
      panelElements.ruleFilterText.value = ruleFilter.text;
      panelElements.ruleFilterType.value = ruleFilter.type;
      panelElements.ruleFilterScope.value = ruleFilter.scope;
      const launcherLabel = settings.enabled ? `${settings.origin}->${settings.target}` : "關";
      launcherText.textContent = launcherLabel;
      launcherMeta.textContent = settings.mode === "auto" ? "自動" : "手動";
      launcher.title = `${launcherLabel} | 規則 ${rules.length} 筆`;
      meta.textContent = `規則 ${rules.length} 筆，模式：${getSiteModeLabel(getSiteProfile())}，方向：${getDirection()}，排除選擇器：${getEffectiveExcludeSelectors().length}`;
      panel.classList.toggle(PANEL_HIDDEN_CLASS, !settings.panelVisible);
      card.classList.toggle(PANEL_HIDDEN_CLASS, !settings.panelExpanded);
      renderRules();
    };

    if (!panelDocumentHandlersInstalled) {
      document.addEventListener("click", (event) => {
        if (!settings.panelExpanded) return;
        if (!panel || panel.contains(event.target)) return;
        setPanelExpanded(false);
      });
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && settings.panelExpanded) setPanelExpanded(false);
      });
      panelDocumentHandlersInstalled = true;
    }

    syncPanel();
    resetRuleEditor("custom");
    updateStatus("已就緒");
  }

  function syncPanel() {
    if (panel && typeof panel.sync === "function") panel.sync();
  }

  function ensurePanelMounted() {
    const mountedPanel = document.getElementById(PANEL_ID);
    if (mountedPanel && panel === mountedPanel) {
      syncPanel();
      return;
    }
    if (!document.body) return;
    createPanel();
  }

  function handleVirtualNavigation(reason) {
    ensurePanelMounted();
    if (!document.body) return;
    if (observedBody !== document.body) connectObserver();
    if (settings.enabled && settings.mode === "auto" && isSiteAllowed()) {
      requestFullScan();
      updateStatus(`已於 ${reason} 後自動重新掃描`);
    }
  }

  function installLifecycleGuards() {
    const notifyNavigation = (reason) => {
      window.setTimeout(() => {
        if (currentUrl !== location.href) {
          currentUrl = location.href;
          handleVirtualNavigation(reason);
          return;
        }
        if (!document.getElementById(PANEL_ID) || observedBody !== document.body) {
          handleVirtualNavigation(reason);
        }
      }, 0);
    };

    const originalPushState = history.pushState;
    history.pushState = function (...args) {
      const result = originalPushState.apply(this, args);
      notifyNavigation("pushState");
      return result;
    };

    const originalReplaceState = history.replaceState;
    history.replaceState = function (...args) {
      const result = originalReplaceState.apply(this, args);
      notifyNavigation("replaceState");
      return result;
    };

    window.addEventListener("popstate", () => notifyNavigation("popstate"));
    window.addEventListener("hashchange", () => notifyNavigation("hashchange"));
    window.addEventListener("pageshow", () => notifyNavigation("pageshow"));
    document.addEventListener("astro:page-load", () => notifyNavigation("astro:page-load"));
    document.addEventListener("astro:after-swap", () => notifyNavigation("astro:after-swap"));

    lifecycleTimer = window.setInterval(() => {
      if (currentUrl !== location.href || !document.getElementById(PANEL_ID) || observedBody !== document.body) {
        currentUrl = location.href;
        handleVirtualNavigation("interval");
      }
    }, 700);
  }

  function registerMenuCommands() {
    if (typeof GM_registerMenuCommand !== "function") return;
    GM_registerMenuCommand("Toggle OpenCC panel", () => {
      saveSettings({ panelVisible: !settings.panelVisible });
      syncPanel();
    });
    GM_registerMenuCommand("Convert page now", runFullScan);
  }

  function loadState() {
    settings = normalizeSettings(gmGetValue(STORAGE_KEYS.settings, DEFAULT_SETTINGS));
    gmSetValue(STORAGE_KEYS.settings, settings);
    rules = gmGetValue(STORAGE_KEYS.rules, DEFAULT_RULES);
    compileRules();
  }

  function init() {
    loadState();
    currentUrl = location.href;
    createPanel();
    registerMenuCommands();
    installObserver();
    installLifecycleGuards();
    if (settings.enabled && settings.mode === "auto" && isSiteAllowed()) runFullScan();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
