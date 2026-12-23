import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const NODE_TYPE = "LoraManager";
const BASE = "/lora_manager/";
const DEFAULT_GROUP = "未分组";
const HIDDEN_FIELDS = ["loras", "groups", "mode"];
const RECENT_KEY = "lm_recent_v1";
const CSS_HREF = new URL("./lora_manager.css", import.meta.url).href;

// ComfyUI 画布会在捕获阶段拦截 wheel（用于缩放画布），导致权重框自身的 wheel
// 监听器收不到事件。这里在 window 捕获阶段统一委托：命中权重框就调用它挂载的
// _lmWheel 处理函数并阻止继续传播，从而既调整权重又不触发画布缩放。
// 元素移除后不再匹配 target，无需手动清理，避免内存泄漏。
window.addEventListener("wheel", event => {
  const target = event.target;
  if (!target || target.nodeType !== 1) return;
  const box = target.closest?.(".lm-row-w");
  if (!box || typeof box._lmWheel !== "function") return;
  event.preventDefault();
  event.stopPropagation();
  box._lmWheel(event);
}, { capture: true, passive: false });

/* ======================================================================
 * 基础工具
 * ==================================================================== */

function ensureStyles() {
  if (document.querySelector("link[data-lm-css]")) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.lmCss = "1";
  document.head.append(link);
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function run(fn) {
  Promise.resolve().then(fn).catch(error => toast(error?.message || String(error), "error"));
}

function mkButton(text, cls, handler, title) {
  const b = el("button", cls || "lm-btn", text);
  b.type = "button";
  if (title) b.title = title;
  b.addEventListener("click", event => {
    event.stopPropagation();
    run(() => handler?.(event));
  });
  return b;
}

function stripExt(name) { return String(name || "").replace(/\.[^.]+$/, ""); }
function baseName(path) { return String(path || "").split("/").pop() || ""; }
function normExpr(value) { return String(value || "").replace(/\s+/g, " ").trim(); }

function triggerLinesFromWords(words) {
  const out = [];
  for (const word of words || []) {
    for (const line of String(word).split(/\r?\n/)) {
      const text = normExpr(line);
      if (text && !out.includes(text)) out.push(text);
    }
  }
  return out;
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return "—";
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + " GB";
  return (n / 1024 ** 2).toFixed(1) + " MB";
}

function fmtDate(seconds) {
  const n = Number(seconds) || 0;
  if (!n) return "—";
  const d = new Date(n * 1000);
  const pad = v => String(v).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

function getRecentIds() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    return Array.isArray(list) ? list.filter(x => typeof x === "string") : [];
  } catch { return []; }
}

function pushRecentId(id) {
  const list = getRecentIds().filter(x => x !== id);
  list.unshift(id);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 40))); } catch { /* ignore */ }
}

let toastBox = null;
function toast(message, kind = "ok") {
  if (!toastBox || !toastBox.isConnected) {
    toastBox = el("div", "lm-toasts");
    document.body.append(toastBox);
  }
  while (toastBox.children.length >= 4) toastBox.firstElementChild.remove();
  const item = el("div", "lm-toast " + kind, message);
  toastBox.append(item);
  setTimeout(() => {
    item.classList.add("out");
    setTimeout(() => item.remove(), 220);
  }, kind === "error" ? 4800 : 3200);
}

async function copyText(text) {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = el("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

async function copyWithToast(text, label = "") {
  if (!text) { toast("没有可复制的内容", "warn"); return; }
  const ok = await copyText(text);
  toast(ok ? (label ? `已复制${label}` : "已复制") : "复制失败，请手动选择复制", ok ? "ok" : "error");
}

/* ======================================================================
 * 后端接口
 * ==================================================================== */

async function apiCall(path, options) {
  const response = await api.fetchApi(BASE + path, options);
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok) throw new Error(data?.error || `请求失败 (${response.status})`);
  return data;
}

const getLibrary = () => apiCall("library", { cache: "no-store" });
const getGroupFavs = () => apiCall("groups", { cache: "no-store" });
const setGroupFavRemote = (name, favorite) => postJSON("groups", { name, favorite });
const postJSON = (path, body = {}) => apiCall(path, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

// 全局收藏组：跨节点、跨界面共享的分组收藏状态（组名 -> 是否收藏）。
// 节点 widget 的 group.favorite 与这份表双向同步，显示时以这份表为准。
let groupFavs = new Map();
let groupFavsLoaded = false;
const isGroupFav = name => groupFavs.has(name) ? !!groupFavs.get(name) : false;

function allManagerNodes() {
  const nodes = new Set();
  try { for (const node of (app.graph?.findNodesByType?.(NODE_TYPE) || [])) nodes.add(node); } catch { /* ignore */ }
  if (activeNode) nodes.add(activeNode);
  return nodes;
}

function syncGroupFavToNodes(name, fav) {
  for (const node of allManagerNodes()) {
    const groups = readGroups(node);
    let changed = false;
    for (const g of groups) if (g.name === name && !!g.favorite !== fav) { g.favorite = fav; changed = true; }
    if (changed) setWidgetValue(node, "groups", JSON.stringify(groups));
    // 显示以全局表为准：无论 widget 是否已一致，都要重渲染，
    // 避免 widget 与 groupFavs 不一致时节点 DOM 停留在旧的 ★/☆。
    node._lmRender?.();
  }
}

async function loadGroupFavs() {
  try {
    const data = await getGroupFavs();
    groupFavs = new Map(Object.entries(data?.groups || {}).map(([n, v]) => [n, !!(v && v.favorite)]));
  } catch { /* 后端可能尚未重启，保持空表 */ }
  // 迁移：把节点 widget 里已收藏但全局表尚无记录的组名补进全局表。
  const seeds = new Map();
  for (const node of allManagerNodes()) {
    for (const g of readGroups(node)) if (g.favorite && !groupFavs.has(g.name)) seeds.set(g.name, true);
  }
  for (const [name] of seeds) {
    groupFavs.set(name, true);
    try { await setGroupFavRemote(name, true); } catch { /* ignore */ }
  }
  groupFavsLoaded = true;
  // 用全局表刷新所有节点的分组显示。
  for (const node of allManagerNodes()) {
    const groups = readGroups(node);
    let changed = false;
    for (const g of groups) if (!!g.favorite !== isGroupFav(g.name)) { g.favorite = isGroupFav(g.name); changed = true; }
    if (changed) setWidgetValue(node, "groups", JSON.stringify(groups));
    node._lmRender?.();
  }
}

async function toggleGroupFav(name, fav) {
  const next = typeof fav === "boolean" ? fav : !isGroupFav(name);
  groupFavs.set(name, next);
  syncGroupFavToNodes(name, next);
  try {
    await setGroupFavRemote(name, next);
  } catch (error) {
    toast("收藏同步到全局失败：" + error.message, "warn");
  }
}

function coverUrl(item) {
  if (!item?.has_image) return "";
  return api.apiURL(`${BASE}cover/${encodeURIComponent(item.id)}?v=${item.coverVersion || 0}`);
}

const COVER_MIME = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp", "image/avif"];

function pickImageFile() {
  return new Promise(resolve => {
    const input = el("input");
    input.type = "file";
    input.accept = ".png,.jpg,.jpeg,.webp,.gif,.bmp,.avif," + COVER_MIME.join(",");
    input.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.append(input);
    let done = false;
    const finish = value => { if (done) return; done = true; input.remove(); resolve(value); };
    input.addEventListener("change", () => finish(input.files?.[0] || null));
    // 用户取消时不会触发 change，用 focus 兜底清理
    window.addEventListener("focus", () => setTimeout(() => { if (!input.files?.length) finish(null); }, 400), { once: true });
    input.click();
  });
}

function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

// 供节点与管理器共用：选图 -> 上传 -> 成功后由调用方刷新
async function uploadCoverForItem(item, afterSave) {
  const file = await pickImageFile();
  if (!file) return;
  if (file.size > 40 * 1024 * 1024) { toast("图片超过 40 MB，请选择更小的图片", "error"); return; }
  if (file.type && !COVER_MIME.includes(file.type)) { toast("不支持的图片格式：" + file.type, "error"); return; }
  const dataUrl = await readFileAsDataURL(file);
  const res = await postJSON("cover/" + item.id, { image: dataUrl });
  toast("封面已设置：" + (res.saved?.image_name || file.name), "ok");
  await afterSave?.();
}

/* ======================================================================
 * 通用弹层（modal / 浮动菜单）
 * ==================================================================== */

function showModal({ title, icon = "", confirmText = "确定", cancelText = "取消", danger = false, hideCancel = false, content, onConfirm }) {
  return new Promise(resolve => {
    const overlay = el("div", "lm-modal-ov");
    const dialog = el("section", "lm-modal");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-label", title);
    const head = el("div", "lm-modal-h");
    if (icon) head.append(el("span", "", icon));
    head.append(el("span", "", title));
    const body = el("div", "lm-modal-b");
    const foot = el("div", "lm-modal-f");
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      overlay.remove();
      resolve(value);
    };
    if (content instanceof Node) body.append(content);
    else if (typeof content === "function") content(body, { finish });
    let cancelBtn = null;
    if (!hideCancel) {
      cancelBtn = el("button", "lm-btn", cancelText);
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", () => finish(null));
      foot.append(cancelBtn);
    }
    const confirmBtn = el("button", "lm-btn " + (danger ? "danger" : "primary"), confirmText);
    confirmBtn.type = "button";
    confirmBtn.addEventListener("click", async () => {
      confirmBtn.disabled = true;
      try {
        const result = onConfirm ? await onConfirm() : true;
        if (result === false) return;
        finish(result === undefined ? true : result);
      } catch (error) {
        toast(error?.message || String(error), "error");
      } finally {
        confirmBtn.disabled = false;
      }
    });
    foot.append(confirmBtn);
    dialog.append(head, body, foot);
    overlay.append(dialog);
    overlay.addEventListener("keydown", event => {
      event.stopPropagation();
      if (event.key === "Escape") { event.preventDefault(); finish(null); }
      else if (event.key === "Enter" && !event.shiftKey && event.target?.tagName !== "TEXTAREA") {
        event.preventDefault();
        confirmBtn.click();
      }
    });
    overlay.addEventListener("pointerdown", event => { if (event.target === overlay) finish(null); });
    overlay.addEventListener("wheel", event => event.stopPropagation(), { passive: true });
    document.body.append(overlay);
    setTimeout(() => {
      const first = body.querySelector("input, textarea");
      (first || confirmBtn).focus?.();
      first?.select?.();
    }, 0);
  });
}

function askFields({ title, hint = "", fields, confirmText = "确定", danger = false }) {
  const wrap = el("div");
  if (hint) { const h = el("div", "lm-edit-hint dim", hint); h.style.marginBottom = "10px"; wrap.append(h); }
  const refs = {};
  for (const field of fields) {
    const box = el("div", "lm-field");
    const label = el("label");
    label.append(document.createTextNode(field.label));
    if (field.required) label.append(el("span", "lm-req", "*"));
    const input = el(field.multiline ? "textarea" : "input");
    if (!field.multiline) input.type = "text";
    if (field.multiline && field.rows) input.rows = field.rows;
    input.value = field.value || "";
    if (field.placeholder) input.placeholder = field.placeholder;
    box.append(label, input);
    wrap.append(box);
    refs[field.key] = { input, field };
  }
  return showModal({
    title, content: wrap, confirmText, danger,
    onConfirm: () => {
      const result = {};
      for (const [key, { input, field }] of Object.entries(refs)) {
        const value = input.value.trim();
        if (field.required && !value) {
          toast(`请填写：${field.label}`, "warn");
          input.focus();
          return false;
        }
        result[key] = value;
      }
      return result;
    },
  });
}

function askConfirm({ title = "请确认", message, confirmText = "确定", cancelText = "取消", danger = false }) {
  return showModal({
    title, confirmText, cancelText, danger,
    content: el("div", "lm-modal-msg", message),
    onConfirm: () => true,
  });
}

let floatMenu = null;
function closeFloatMenu() {
  if (!floatMenu) return;
  try { floatMenu.abort.abort(); } catch { /* ignore */ }
  floatMenu.menu.remove();
  floatMenu = null;
}

function showFloatMenu(anchor, items) {
  closeFloatMenu();
  const menu = el("div", "lm-menu");
  for (const item of items) {
    if (item.header) { menu.append(el("div", "lm-menu-lbl", item.header)); continue; }
    if (item.divider) { menu.append(el("div", "lm-menu-sep")); continue; }
    const b = el("button", "lm-menu-item" + (item.checked || item.active ? " on" : ""));
    b.type = "button";
    b.append(el("span", "lm-menu-check", item.checked ? "✓" : ""), el("span", "", item.label));
    b.addEventListener("click", event => {
      event.stopPropagation();
      closeFloatMenu();
      run(async () => { await item.onClick?.(); });
    });
    menu.append(b);
  }
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  let left = Math.min(window.innerWidth - mw - 8, Math.max(8, rect.left));
  let top = rect.bottom + 6;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 6);
  menu.style.left = Math.round(left) + "px";
  menu.style.top = Math.round(top) + "px";
  const abort = new AbortController();
  document.addEventListener("pointerdown", event => { if (!menu.contains(event.target)) closeFloatMenu(); }, { capture: true, signal: abort.signal });
  document.addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeFloatMenu(); } }, { capture: true, signal: abort.signal });
  floatMenu = { menu, abort };
}

/* ======================================================================
 * 节点侧工具（隐藏 widget / 选择状态 / 节点库缓存）
 * ==================================================================== */

function hideWidget(w) {
  w.type = "hidden";
  w.hidden = true;
  w.draw = () => {};
  w.mouse = () => false;
  w.computeSize = () => [0, -4];
  w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0 });
  if (w.inputEl) w.inputEl.style.setProperty("display", "none", "important");
}

function pruneHiddenInputs(node) {
  for (let i = (node.inputs?.length || 0) - 1; i >= 0; i--) {
    const input = node.inputs[i];
    if (input.link == null && HIDDEN_FIELDS.includes(input.widget?.name || input.name)) {
      node.removeInput(i);
      node._widgetSlotsDirty = true;
    }
  }
}

function getWidget(node, name) { return node.widgets?.find(w => w.name === name); }
function setWidgetValue(node, name, value) {
  const w = getWidget(node, name);
  if (w) w.value = value;
}

function readLoras(node) {
  const w = getWidget(node, "loras");
  let list;
  try { list = JSON.parse(w?.value || "[]"); } catch { list = []; }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (!entry.path) continue;
    const strength = Number(entry.strength_model);
    out.push({
      id: typeof entry.id === "string" ? entry.id : "",
      root: typeof entry.root === "string" ? entry.root : "",
      path: String(entry.path),
      enabled: entry.enabled !== false,
      strength_model: Number.isFinite(strength) ? strength : 1,
      group: typeof entry.group === "string" && entry.group ? entry.group : DEFAULT_GROUP,
    });
  }
  return out;
}

function readGroups(node) {
  const w = getWidget(node, "groups");
  let list;
  try { list = JSON.parse(w?.value || "[]"); } catch { list = []; }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const group of list) {
    if (!group || typeof group !== "object") continue;
    const name = String(group.name || "").trim();
    if (!name) continue;
    out.push({ name, enabled: group.enabled !== false, favorite: group.favorite === true, collapsed: group.collapsed === true });
  }
  return out;
}

function readMode(node) {
  const w = getWidget(node, "mode");
  return String(w?.value || "multi").trim().toLowerCase() === "single" ? "single" : "multi";
}

function commitNode(node) {
  node.setDirtyCanvas?.(true, true);
  app.graph?.change?.();
}

function findNodeMeta(node, entry) {
  const lib = node._lmLibrary;
  if (!lib) return null;
  if (entry.id && lib.has(entry.id)) return lib.get(entry.id);
  for (const item of lib.values()) {
    if (item.root === entry.root && item.path === entry.path) return item;
  }
  return null;
}

function refreshNodeLibrary(node) {
  if (node._lmLoaded) return Promise.resolve(node._lmLibrary || new Map());
  if (!node._lmFetching) {
    node._lmFetching = getLibrary().then(data => {
      node._lmLibrary = new Map((data.items || []).map(item => [item.id, item]));
      node._lmLoaded = true;
      node._lmRender?.();
      return node._lmLibrary;
    }).catch(() => new Map()).finally(() => { node._lmFetching = null; });
  }
  return node._lmFetching;
}

function syncNodesLibrary(items) {
  const map = new Map((items || []).map(item => [item.id, item]));
  const nodes = new Set();
  try { for (const node of (app.graph?.findNodesByType?.(NODE_TYPE) || [])) nodes.add(node); } catch { /* ignore */ }
  if (activeNode) nodes.add(activeNode);
  for (const node of nodes) {
    node._lmLibrary = map;
    node._lmLoaded = true;
    node._lmRender?.();
  }
}

let activeNode = null;
let activeManager = null;

function openManager(node, options = {}) {
  if (activeManager) return activeManager;
  activeNode = node || null;
  activeManager = createManager(node || null, options);
  return activeManager;
}

/* ======================================================================
 * 画布节点 UI
 * ==================================================================== */

function attachNodeUI(node) {
  ensureStyles();
  for (const name of HIDDEN_FIELDS) {
    const w = getWidget(node, name);
    if (w) hideWidget(w);
  }
  pruneHiddenInputs(node);

  const root = el("div", "lm-node");
  const inner = el("div", "lm-node-inner");
  const top = el("div", "lm-node-top");
  const seg = el("div", "lm-seg");
  const btnSingle = mkButton("单 LoRA", "", () => { if (readMode(node) !== "single") setNodeMode(node, "single"); });
  const btnMulti = mkButton("多 LoRA", "", () => { if (readMode(node) !== "multi") setNodeMode(node, "multi"); });
  seg.append(btnSingle, btnMulti);
  const openBtn = mkButton("⊞ 打开管理器", "lm-btn primary", () => openManager(node));
  top.append(seg, openBtn);
  const tools = el("div", "lm-node-tools");
  const countEl = el("span", "lm-node-count", "");
  tools.append(
    mkButton("＋ 新建分组", "lm-btn", () => createNodeGroup(node), "新建一个分组（之后可在 LoRA 行的 ⋯ 里移入）"),
    mkButton("★ 收藏组", "lm-btn", () => useFavoriteGroups(node), "只启用被收藏（★）的分组，关闭其他分组"),
    mkButton("⧉ 导入串", "lm-btn", () => importLoraString(node), "从 <lora:名称:权重> 提示词或 LORA 串导入"),
    countEl,
  );
  const groupsEl = el("div", "lm-groups");
  root.append(inner);
  inner.append(top, tools, groupsEl);

  let domHeight = 160;
  // 上一次「内容测量高度」。只有当内容真的增减时才允许改节点尺寸，
  // 用户手动拉伸节点时内容高度不变，不能再回写 setSize，否则会来回打架导致闪烁。
  let lastMeasured = 0;
  let fitting = false;
  const currentHeight = () => node._lmDom?.height || domHeight;
  const domWidget = node.addDOMWidget("lm_ui", "div", root, {
    serialize: false,
    margin: 4,
    getMinHeight: () => currentHeight(),
    getMaxHeight: () => currentHeight(),
    getHeight: () => currentHeight(),
  });
  domWidget.computeLayoutSize = () => {
    const h = currentHeight();
    return { minHeight: h, maxHeight: h, minWidth: 0 };
  };
  Object.defineProperty(domWidget, "width", {
    configurable: true,
    get() { return node.size?.[0] || 0; },
    set(_) {},
  });

  node._lmDom = { root, inner, groupsEl, btnSingle, btnMulti, countEl, height: domHeight };
  node._lmRender = () => renderNode(node);
  node._lmAddItem = (item) => addNodeItem(node, item);
  node._lmLibrary = node._lmLibrary || new Map();
  node._lmLoaded = node._lmLoaded || false;

  // 统一的内容高度同步入口。关键：只有「内容测量高度」变化时才回写节点尺寸，
  // 用户手动拉伸节点（内容高度不变）绝不再 setSize，避免拉伸时来回抖动闪烁。
  const fit = () => {
    const dom = node._lmDom;
    if (!dom || !dom.root.isConnected || fitting) return;
    const measured = dom.inner.scrollHeight;
    if (!measured) return;
    const contentHeight = Math.max(70, Math.ceil(measured) + 8);
    const changed = Math.abs(contentHeight - lastMeasured) > 1;
    lastMeasured = contentHeight;
    dom.height = contentHeight;
    domWidget.options.getMinHeight = () => currentHeight();
    domWidget.options.getMaxHeight = () => currentHeight();
    domWidget.options.getHeight = () => currentHeight();
    if (!changed) return;
    fitting = true;
    try {
      const width = Math.max(480, node.size?.[0] || 480);
      // 内容变高时增长节点；内容变矮时允许收缩，但设一个内容高度下限，
      // 用户此前手动拉大的高度在内容不变时不会被触碰。
      const totalHeight = Math.max(140, node.computeSize()[1] - 8);
      if (Math.abs((node.size?.[0] || 0) - width) > 1 || Math.abs((node.size?.[1] || 0) - totalHeight) > 1) {
        node.setSize([width, totalHeight]);
        node.setDirtyCanvas(true, true);
      }
    } finally {
      fitting = false;
    }
  };
  node._lmFit = fit;
  // 只观察 inner（内容区），不再观察 root：root 会随节点拉伸而变化，
  // 观察它会在用户拉伸时反复触发 fit，是闪烁的另一个来源。
  const observer = new ResizeObserver(() => requestAnimationFrame(fit));
  observer.observe(inner);
  const added = node.onAdded;
  node.onAdded = function () { added?.apply(this, arguments); observer.observe(inner); requestAnimationFrame(fit); };
  const removed = node.onRemoved;
  node.onRemoved = function () {
    observer.disconnect();
    clearTimeout(node._lmPreviewTimer);
    node._lmPreview?.remove();
    node._lmPreview = null;
    removed?.apply(this, arguments);
  };
  const resized = node.onResize;
  node.onResize = function (size) {
    const result = resized?.apply(this, arguments);
    if (size[0] < 480) size[0] = 480;
    return result;
  };
  root.addEventListener("wheel", event => event.stopPropagation(), { passive: true });

  renderNode(node);
  refreshNodeLibrary(node);
  node.setSize?.([Math.max(node.size?.[0] || 480, 480), node.size?.[1] || 200]);
  requestAnimationFrame(() => { renderNode(node); requestAnimationFrame(fit); });
}

function normalizeNodeState(node) {
  let loras = readLoras(node);
  let groups = readGroups(node);
  const seen = new Set();
  const cleanGroups = [];
  let changedG = false, changedL = false;
  for (const group of groups) {
    if (seen.has(group.name)) { changedG = true; continue; }
    seen.add(group.name);
    cleanGroups.push(group);
  }
  groups = cleanGroups;
  for (const entry of loras) {
    const g = entry.group || DEFAULT_GROUP;
    if (entry.group !== g) { entry.group = g; changedL = true; }
    if (!seen.has(g)) { groups.push({ name: g, enabled: true, favorite: false, collapsed: false }); seen.add(g); changedG = true; }
  }
  if (changedL) setWidgetValue(node, "loras", JSON.stringify(loras));
  if (changedG) setWidgetValue(node, "groups", JSON.stringify(groups));
  return { loras, groups, mode: readMode(node) };
}

function setNodeMode(node, mode) {
  const { loras, groups } = normalizeNodeState(node);
  if (mode === "single") {
    const enabledGroups = new Set(groups.filter(g => g.enabled !== false).map(g => g.name));
    let active = loras.find(e => e.enabled !== false && enabledGroups.has(e.group || DEFAULT_GROUP));
    if (!active) active = loras.find(e => e.enabled !== false) || loras[0];
    for (const entry of loras) entry.enabled = entry === active;
    if (active) {
      const group = groups.find(g => g.name === (active.group || DEFAULT_GROUP));
      if (group && group.enabled === false) { group.enabled = true; setWidgetValue(node, "groups", JSON.stringify(groups)); }
    }
    setWidgetValue(node, "loras", JSON.stringify(loras));
  }
  setWidgetValue(node, "mode", mode);
  commitNode(node);
  renderNode(node);
}

function buildThumb(meta, entry) {
  if (meta?.has_image) {
    const img = el("img", "lm-row-th");
    img.alt = "";
    img.draggable = false;
    img.loading = "lazy";
    img.src = coverUrl(meta);
    img.addEventListener("error", () => {
      const ph = el("div", "lm-row-th lm-placeholder");
      ph.append(el("span", "lm-ph-big", (stripExt(meta?.stem || baseName(entry.path) || "L")[0] || "L").toUpperCase()));
      img.replaceWith(ph);
    }, { once: true });
    return img;
  }
  const ph = el("div", "lm-row-th lm-placeholder");
  ph.append(el("span", "lm-ph-big", (stripExt(meta?.stem || baseName(entry.path) || "L")[0] || "L").toUpperCase()));
  return ph;
}

function nodeRowToggle(node, index, mode) {
  const loras = readLoras(node);
  const groups = readGroups(node);
  const entry = loras[index];
  if (!entry) return;
  const group = groups.find(g => g.name === (entry.group || DEFAULT_GROUP));
  if (group && group.enabled === false) {
    group.enabled = true;
    setWidgetValue(node, "groups", JSON.stringify(groups));
  }
  if (mode === "single") {
    for (const item of loras) item.enabled = item === entry;
  } else {
    entry.enabled = entry.enabled === false;
  }
  setWidgetValue(node, "loras", JSON.stringify(loras));
  commitNode(node);
  renderNode(node);
}

function openRowMenu(node, entry, index, anchor) {
  const groups = readGroups(node);
  const items = [{ header: "移动到分组" }];
  for (const group of groups) {
    items.push({
      label: group.name,
      checked: (entry.group || DEFAULT_GROUP) === group.name,
      onClick: () => moveNodeEntryToGroup(node, index, group.name),
    });
  }
  items.push({
    label: "＋ 新建分组…",
    onClick: async () => {
      const res = await askFields({
        title: "新建分组", confirmText: "创建并移入",
        fields: [{ key: "name", label: "分组名称", placeholder: "例如：角色组 / 画风组", required: true }],
      });
      if (!res) return;
      const name = res.name.trim();
      const loras = readLoras(node);
      if (!loras[index]) return;
      const gs = readGroups(node);
      if (!gs.some(g => g.name === name)) { gs.push({ name, enabled: true, favorite: false, collapsed: false }); setWidgetValue(node, "groups", JSON.stringify(gs)); }
      loras[index].group = name;
      setWidgetValue(node, "loras", JSON.stringify(loras));
      commitNode(node);
      renderNode(node);
      toast("已移动到分组：" + name, "ok");
    },
  });
  items.push({ divider: true });
  items.push({
    label: "🖼 更换封面",
    onClick: () => run(async () => {
      const meta = findNodeMeta(node, entry);
      if (!meta) { toast("该 LoRA 不在资料库中，请先打开管理器刷新", "warn"); return; }
      await uploadCoverForItem(meta, async () => {
        const data = await getLibrary().catch(() => null);
        if (data?.items) {
          node._lmLibrary = new Map(data.items.map(it => [it.id, it]));
          syncNodesLibrary(data.items);
        }
        renderNode(node);
      });
    }),
  });
  items.push({ label: "移出节点", onClick: () => removeNodeEntry(node, index) });
  showFloatMenu(anchor, items);
}

function moveNodeEntryToGroup(node, index, groupName) {
  const loras = readLoras(node);
  const groups = readGroups(node);
  if (!loras[index]) return;
  if (!groups.some(g => g.name === groupName)) groups.push({ name: groupName, enabled: true, favorite: false, collapsed: false });
  loras[index].group = groupName;
  setWidgetValue(node, "loras", JSON.stringify(loras));
  setWidgetValue(node, "groups", JSON.stringify(groups));
  commitNode(node);
  renderNode(node);
}

function removeNodeEntry(node, index) {
  const loras = readLoras(node);
  if (!loras[index]) return;
  const meta = findNodeMeta(node, loras[index]);
  const [gone] = loras.splice(index, 1);
  setWidgetValue(node, "loras", JSON.stringify(loras));
  commitNode(node);
  renderNode(node);
  toast("已移出：" + (meta?.stem || stripExt(baseName(gone.path))), "ok");
}

async function createNodeGroup(node) {
  const res = await askFields({
    title: "新建分组", confirmText: "创建",
    fields: [{ key: "name", label: "分组名称", placeholder: "例如：角色组 / 画风组", required: true }],
  });
  if (!res) return;
  const name = res.name.trim();
  const groups = readGroups(node);
  if (groups.some(g => g.name === name)) { toast("分组已存在：" + name, "warn"); return; }
  groups.push({ name, enabled: true, favorite: false, collapsed: false });
  setWidgetValue(node, "groups", JSON.stringify(groups));
  commitNode(node);
  renderNode(node);
  toast("已创建分组：" + name + "（在 LoRA 行的 ⋯ 里移入）", "ok");
}

async function renameNodeGroup(node, oldName) {
  const res = await askFields({
    title: "重命名分组", confirmText: "重命名",
    fields: [{ key: "name", label: "新的分组名称", value: oldName, required: true }],
  });
  if (!res) return;
  const name = res.name.trim();
  if (!name || name === oldName) return;
  const groups = readGroups(node), loras = readLoras(node);
  if (groups.some(g => g.name === name)) { toast("分组已存在：" + name, "warn"); return; }
  for (const group of groups) if (group.name === oldName) group.name = name;
  for (const entry of loras) if ((entry.group || DEFAULT_GROUP) === oldName) entry.group = name;
  // 收藏状态跟随组名迁移（全局表按组名存储）。
  if (isGroupFav(oldName)) {
    run(async () => {
      await toggleGroupFav(name, true);
      await toggleGroupFav(oldName, false);
    });
  }
  if (activeManager) activeManager.refresh?.();
  setWidgetValue(node, "groups", JSON.stringify(groups));
  setWidgetValue(node, "loras", JSON.stringify(loras));
  commitNode(node);
  renderNode(node);
  toast("分组已重命名：" + name, "ok");
}

function deleteNodeGroup(node, oldName) {
  const loras = readLoras(node);
  const inGroup = loras.filter(e => (e.group || DEFAULT_GROUP) === oldName);
  const action = async () => {
    const groups = readGroups(node).filter(g => g.name !== oldName);
    // 若删除的是默认组，组内条目回到默认组；否则把组内条目退回默认组，不删除 LoRA。
    for (const entry of loras) if ((entry.group || DEFAULT_GROUP) === oldName) entry.group = DEFAULT_GROUP;
    if (!groups.some(g => g.name === DEFAULT_GROUP)) groups.unshift({ name: DEFAULT_GROUP, enabled: true, favorite: false, collapsed: false });
    setWidgetValue(node, "groups", JSON.stringify(groups));
    setWidgetValue(node, "loras", JSON.stringify(loras));
    commitNode(node);
    renderNode(node);
    toast(`已删除分组「${oldName}」${inGroup.length ? `，${inGroup.length} 个 LoRA 已退回「${DEFAULT_GROUP}」` : ""}`, "ok");
  };
  if (oldName === DEFAULT_GROUP) {
    toast("「未分组」是默认组，不能删除", "warn");
    return;
  }
  const msg = inGroup.length
    ? `删除分组「${oldName}」？组内 ${inGroup.length} 个 LoRA 不会删除，会退回「${DEFAULT_GROUP}」。`
    : `删除空分组「${oldName}」？`;
  run(async () => { const ok = await askConfirm({ title: "删除分组", message: msg, confirmText: "删除分组", danger: true }); if (ok) await action(); });
}

function useFavoriteGroups(node) {
  const groups = readGroups(node);
  const favorites = groups.filter(g => isGroupFav(g.name));
  if (!favorites.length) { toast("还没有收藏组：点分组右侧的 ☆ 收藏一个分组（收藏状态全局同步）", "warn"); return; }
  for (const group of groups) group.enabled = isGroupFav(group.name);
  setWidgetValue(node, "groups", JSON.stringify(groups));
  commitNode(node);
  renderNode(node);
  toast("已只启用收藏组：" + favorites.map(g => g.name).join("、"), "ok");
}

async function importLoraString(node) {
  const res = await askFields({
    title: "导入 LoRA 串", confirmText: "导入",
    hint: "粘贴包含 <lora:名称:权重> 的提示词或整段 LORA 串，按名称匹配本地 LoRA 库，导入到「导入」分组。",
    fields: [{ key: "text", label: "提示词 / LORA 串", multiline: true, rows: 5, placeholder: "<lora:画风名:0.8>, 1girl, ...", required: true }],
  });
  if (!res) return;
  await refreshNodeLibrary(node);
  const library = [...(node._lmLibrary?.values() || [])];
  const tokens = [];
  const re = /<lora:([^:>]+?)(?::([^>]+?))?>/gi;
  let match;
  while ((match = re.exec(res.text))) tokens.push({ name: match[1].trim(), weight: match[2] });
  if (!tokens.length) { toast("没有找到 <lora:名称:权重> 形式的片段", "warn"); return; }
  const loras = readLoras(node), groups = readGroups(node);
  const mode = readMode(node);
  let added = 0;
  const missing = [];
  for (const token of tokens) {
    const needle = token.name.replace(/\\/g, "/").toLowerCase();
    const needleNoExt = stripExt(needle);
    const found = library.find(item =>
      item.id === token.name ||
      item.path.toLowerCase() === needle ||
      item.name.toLowerCase() === needle ||
      stripExt(item.path).toLowerCase() === needleNoExt ||
      stripExt(item.name).toLowerCase() === needleNoExt ||
      item.path.toLowerCase().endsWith("/" + needleNoExt) ||
      item.path.toLowerCase().endsWith("/" + needle)
    );
    if (!found) { missing.push(token.name); continue; }
    if (loras.some(e => e.id === found.id || (e.root === found.root && e.path === found.path))) continue;
    const parsed = Number(token.weight);
    const weight = token.weight !== undefined && Number.isFinite(parsed) ? Math.round(Math.max(-10, Math.min(10, parsed)) * 100) / 100 : 1;
    const groupName = "导入";
    if (!groups.some(g => g.name === groupName)) groups.push({ name: groupName, enabled: true, favorite: false, collapsed: false });
    if (mode === "single") for (const e of loras) e.enabled = false;
    loras.push({ id: found.id, root: found.root, path: found.path, enabled: true, strength_model: weight, group: groupName });
    added++;
  }
  if (added) {
    setWidgetValue(node, "loras", JSON.stringify(loras));
    setWidgetValue(node, "groups", JSON.stringify(groups));
    commitNode(node);
    renderNode(node);
  }
  const parts = [];
  if (added) parts.push(`已导入 ${added} 个 LoRA 到「导入」分组`);
  if (missing.length) parts.push(`未找到：${missing.join("、")}`);
  if (!added && !missing.length) parts.push("这些 LoRA 都已经在节点里了");
  toast(parts.join("；"), added ? (missing.length ? "warn" : "ok") : "warn");
}

function addNodeItem(node, item) {
  const loras = readLoras(node);
  if (loras.some(e => e.id === item.id || (e.root === item.root && e.path === item.path))) {
    toast("该 LoRA 已在节点中", "warn");
    return false;
  }
  const groups = readGroups(node);
  const groupName = DEFAULT_GROUP;
  if (!groups.some(g => g.name === groupName)) groups.unshift({ name: groupName, enabled: true, favorite: false, collapsed: false });
  const mode = readMode(node);
  if (mode === "single") for (const e of loras) e.enabled = false;
  loras.push({ id: item.id, root: item.root, path: item.path, enabled: true, strength_model: 1, group: groupName });
  setWidgetValue(node, "loras", JSON.stringify(loras));
  setWidgetValue(node, "groups", JSON.stringify(groups));
  node._lmLibrary = node._lmLibrary || new Map();
  node._lmLibrary.set(item.id, item);
  commitNode(node);
  renderNode(node);
  return true;
}

function scheduleHideNodePreview(node, delay = 220) {
  clearTimeout(node._lmPreviewTimer);
  node._lmPreviewTimer = setTimeout(() => {
    const preview = node._lmPreview;
    if (!preview) return;
    if (preview.matches(":hover")) { scheduleHideNodePreview(node, 180); return; }
    preview.remove();
    node._lmPreview = null;
  }, delay);
}

function closeNodePreview(node) {
  clearTimeout(node._lmPreviewTimer);
  node._lmPreview?.remove();
  node._lmPreview = null;
}

function showNodePreview(node, row, entry, meta) {
  clearTimeout(node._lmPreviewTimer);
  node._lmPreview?.remove();
  const preview = el("div", "lm-node-preview");
  if (meta?.has_image) {
    const img = el("img", "lm-np-img");
    img.alt = ""; img.draggable = false; img.src = coverUrl(meta);
    img.addEventListener("error", () => img.remove(), { once: true });
    preview.append(img);
  }
  preview.append(el("div", "lm-np-title", meta?.stem || stripExt(baseName(entry.path))));
  preview.append(el("div", "lm-np-sub", meta?.path || entry.path));
  if (!meta) {
    const sec = el("div", "lm-np-sec");
    sec.append(el("div", "lm-muted-line", "本地库中没有该 LoRA 的资料（可能文件已移动）。打开管理器刷新可重新同步。"));
    preview.append(sec);
  } else {
    const secNote = el("div", "lm-np-sec");
    secNote.append(el("div", "lm-np-lbl", "作者简介 · TXT（只读）"));
    const desc = (meta.description || "").trim();
    secNote.append(desc ? el("div", "lm-np-note", desc) : el("div", "lm-muted-line", "缺少 TXT 简介"));
    preview.append(secNote);
    if (meta.tags?.length) {
      const sec = el("div", "lm-np-sec");
      sec.append(el("div", "lm-np-lbl", "标签"));
      const tags = el("div", "lm-tags");
      for (const tag of meta.tags.slice(0, 12)) tags.append(el("span", "lm-tg", tag));
      sec.append(tags);
      preview.append(sec);
    }
    const secTrig = el("div", "lm-np-sec");
    secTrig.append(el("div", "lm-np-lbl", "触发词 · 点 ⧉ 复制这一行"));
    const triggers = meta.triggers || [];
    if (triggers.length) {
      const wrap = el("div", "lm-np-trigs");
      for (const trig of triggers) {
        const box = el("div", "lm-np-trig");
        const top = el("div", "lm-np-trig-top");
        top.append(el("span", "lm-np-trig-note" + (trig.note ? "" : " empty"), trig.note || "未写备注"));
        const bot = el("div", "lm-np-trig-bot");
        const expr = el("span", "lm-np-trig-expr", trig.expr);
        expr.title = trig.expr;
        const copy = el("button", "lm-np-copy", "⧉");
        copy.type = "button"; copy.title = "复制这一行触发词（完整内容）";
        copy.addEventListener("click", async event => {
          event.stopPropagation();
          const ok = await copyText(trig.expr);
          toast(ok ? "已复制：" + trig.expr : "复制失败", ok ? "ok" : "error");
        });
        bot.append(expr, copy);
        box.append(top, bot);
        wrap.append(box);
      }
      secTrig.append(wrap);
    } else {
      secTrig.append(el("div", "lm-muted-line", "暂无触发词：打开管理器 → 编辑资料，或查 C 站补齐。"));
    }
    preview.append(secTrig);
    const foot = el("div", "lm-np-foot");
    const url = meta.civitai?.url || meta.manual_url;
    if (url) {
      const a = el("a", "", "↗ " + (meta.civitai?.modelName || "C 站原链接"));
      a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; a.title = url;
      a.addEventListener("click", event => event.stopPropagation());
      foot.append(a);
    }
    foot.append(mkButton("✎ 打开管理器", "lm-np-linkbtn", () => {
      closeNodePreview(node);
      openManager(node, { selectedId: meta.id });
    }));
    preview.append(foot);
  }
  preview.addEventListener("pointerenter", () => clearTimeout(node._lmPreviewTimer));
  preview.addEventListener("pointerleave", () => scheduleHideNodePreview(node, 100));
  preview.addEventListener("pointerdown", event => event.stopPropagation());
  preview.addEventListener("wheel", event => event.stopPropagation(), { passive: true });
  document.body.append(preview);
  node._lmPreview = preview;
  const rootRect = node._lmDom.root.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const pw = preview.offsetWidth || 336;
  const ph = preview.offsetHeight || 260;
  let left = rootRect.right + 14;
  if (left + pw > window.innerWidth - 8) left = rootRect.left - pw - 14;
  if (left < 8) left = Math.max(8, Math.min(rootRect.left, window.innerWidth - pw - 8));
  const top = Math.max(8, Math.min(rowRect.top - 16, window.innerHeight - ph - 8));
  preview.style.left = Math.round(left) + "px";
  preview.style.top = Math.round(top) + "px";
}

function renderNode(node) {
  const dom = node._lmDom;
  if (!dom) return;
  const { groupsEl, btnSingle, btnMulti, countEl } = dom;
  closeNodePreview(node);
  closeFloatMenu();
  const mode = readMode(node);
  btnSingle.classList.toggle("on", mode === "single");
  btnMulti.classList.toggle("on", mode === "multi");
  const { loras, groups } = normalizeNodeState(node);
  const enabledGroupNames = new Set(groups.filter(g => g.enabled !== false).map(g => g.name));
  let activeIndex = -1;
  if (mode === "single") {
    activeIndex = loras.findIndex(e => e.enabled !== false && enabledGroupNames.has(e.group || DEFAULT_GROUP));
  }
  const effective = loras.filter(e => e.enabled !== false && enabledGroupNames.has(e.group || DEFAULT_GROUP)).length;
  countEl.textContent = loras.length ? (mode === "single" ? "单 LoRA 已选" : `已启用 ${effective} / ${loras.length}`) : "";

  groupsEl.replaceChildren();
  if (!loras.length && !groups.length) {
    groupsEl.append(el("div", "lm-empty-node", "还没有 LoRA。点上方「⊞ 打开管理器」选择，点「添加到节点」后退回画布即可在这里显示。"));
  }

  for (const group of groups) {
    const rows = [];
    loras.forEach((entry, index) => { if ((entry.group || DEFAULT_GROUP) === group.name) rows.push({ entry, index }); });
    const groupEl = el("div", "lm-group" + (group.enabled === false ? " g-off" : ""));
    const head = el("div", "lm-group-h");
    const caret = el("button", "lm-g-caret" + (group.collapsed ? " collapsed" : ""), "▾");
    caret.type = "button"; caret.title = "折叠 / 展开分组";
    caret.addEventListener("click", event => {
      event.stopPropagation();
      const gs = readGroups(node);
      const target = gs.find(g => g.name === group.name);
      if (!target) return;
      target.collapsed = !target.collapsed;
      setWidgetValue(node, "groups", JSON.stringify(gs));
      commitNode(node);
      renderNode(node);
    });
    const nameEl = el("span", "lm-g-name", group.name);
    nameEl.title = "双击重命名分组";
    nameEl.addEventListener("dblclick", event => { event.stopPropagation(); run(() => renameNodeGroup(node, group.name)); });
    const editBtn = el("button", "lm-g-edit", "✎");
    editBtn.type = "button";
    editBtn.title = "重命名 / 删除该分组";
    editBtn.addEventListener("click", event => {
      event.stopPropagation();
      showFloatMenu(editBtn, [
        { label: "✎ 重命名分组", onClick: () => run(() => renameNodeGroup(node, group.name)) },
        { label: "🗑 删除分组", danger: true, onClick: () => run(() => deleteNodeGroup(node, group.name)) },
      ]);
    });
    const enabledCount = rows.filter(({ entry }) => entry.enabled !== false).length;
    const countSpan = el("span", "lm-g-count", `${enabledCount}/${rows.length}`);
    const spacer = el("span", "lm-g-spacer");
    const sw = el("button", "lm-sw" + (group.enabled !== false ? " on" : ""));
    sw.type = "button";
    sw.title = "整组开关：关闭后本组全部 LoRA 停用，开启后恢复各自的小开关";
    sw.setAttribute("role", "switch");
    sw.setAttribute("aria-checked", String(group.enabled !== false));
    sw.addEventListener("click", event => {
      event.stopPropagation();
      const gs = readGroups(node);
      const target = gs.find(g => g.name === group.name);
      if (!target) return;
      target.enabled = target.enabled === false;
      setWidgetValue(node, "groups", JSON.stringify(gs));
      commitNode(node);
      renderNode(node);
    });
    const gLabel = el("span", "lm-g-label", group.enabled !== false ? "整组" : "已关");
    const fav = isGroupFav(group.name);
    const star = el("button", "lm-g-star" + (fav ? " on" : ""), fav ? "★" : "☆");
    star.type = "button";
    star.title = fav ? "取消收藏分组（全局同步）" : "收藏分组（全局同步，工具栏「★ 收藏组」可只启用收藏组）";
    star.addEventListener("click", event => {
      event.stopPropagation();
      run(async () => {
        await toggleGroupFav(group.name, !fav);
        commitNode(node);
        renderNode(node);
        if (activeManager) activeManager.refreshFavView?.();
      });
    });
    head.append(caret, nameEl, editBtn, countSpan, spacer, sw, gLabel, star);
    groupEl.append(head);

    if (!group.collapsed) {
      const bodyEl = el("div", "lm-group-b");
      if (!rows.length) bodyEl.append(el("div", "lm-empty-node", "空组 · 在 LoRA 行的 ⋯ 里选择「移动到分组」放进这里"));
      for (const { entry, index } of rows) {
        bodyEl.append(buildNodeRow(node, entry, index, group, mode, activeIndex));
      }
      groupEl.append(bodyEl);
    }
    groupsEl.append(groupEl);
  }

  // 复用统一的 fit：它内部比较内容测量高度，内容没变时不会回写节点尺寸，
  // 因此用户手动拉高节点后，重渲染不会再把它拉回、也就不会闪烁。
  requestAnimationFrame(() => node._lmFit?.());
}

function buildNodeRow(node, entry, index, group, mode, activeIndex) {
  const meta = findNodeMeta(node, entry);
  const row = el("div", "lm-row");
  if (!(entry.enabled !== false && group.enabled !== false)) row.classList.add("off");
  if (mode === "single" && index === activeIndex) row.classList.add("sel");

  row.append(buildThumb(meta, entry));
  const info = el("div", "lm-row-i");
  const nm = el("div", "lm-row-nm", meta?.stem || stripExt(baseName(entry.path)));
  nm.title = meta?.name || baseName(entry.path);
  const sub = el("div", "lm-row-sub");
  let currentStrength = Number.isFinite(Number(entry.strength_model)) ? Number(entry.strength_model) : 1;
  const bar = el("div", "lm-row-bar");
  const fill = el("i");
  fill.style.width = Math.max(0, Math.min(100, (Math.max(0, currentStrength) / 1.5) * 100)) + "%";
  bar.append(fill);
  sub.append(bar);
  info.append(nm, sub);

  const weight = el("input", "lm-row-w");
  weight.type = "text";
  weight.inputMode = "decimal";
  weight.value = currentStrength.toFixed(2);
  weight.title = "模型强度（-10 ~ 10）：左右拖动或滚轮调整；Shift 加速 / Alt 精细；也可直接输入";
  weight.addEventListener("click", event => event.stopPropagation());

  // 只更新数值与进度条；commit=true 时再通知画布/图（拖拽过程中不逐个提交，松手统一提交）
  const applyStrength = (value, commit = true) => {
    if (!Number.isFinite(value)) { weight.value = currentStrength.toFixed(2); return; }
    value = Math.round(Math.max(-10, Math.min(10, value)) * 100) / 100;
    const loras = readLoras(node);
    if (!loras[index]) return;
    loras[index].strength_model = value;
    setWidgetValue(node, "loras", JSON.stringify(loras));
    if (commit) commitNode(node);
    currentStrength = value;
    weight.value = value.toFixed(2);
    fill.style.width = Math.max(0, Math.min(100, (Math.max(0, value) / 1.5) * 100)) + "%";
  };
  const commitWeight = () => applyStrength(Number(weight.value), true);

  weight.addEventListener("change", commitWeight);
  weight.addEventListener("keydown", event => {
    event.stopPropagation();
    if (event.key === "Enter") { event.preventDefault(); commitWeight(); weight.blur(); }
    else if (event.key === "Escape") { weight.value = currentStrength.toFixed(2); weight.blur(); }
  });
  // 由 window 捕获阶段的全局委托调用（见文件顶部），以绕过 ComfyUI 画布对 wheel 的拦截
  weight._lmWheel = event => {
    let value = Number(weight.value);
    if (!Number.isFinite(value)) value = currentStrength;
    const step = event.altKey ? 0.01 : (event.shiftKey ? 0.2 : 0.05);
    applyStrength(value - Math.sign(event.deltaY) * step, true);
  };

  // 长按左右拖动调整权重（类似 ComfyUI 原生数字控件）：移动超过阈值才算拖拽，否则保留点击输入
  let wDrag = null;
  weight.addEventListener("pointerdown", event => {
    event.stopPropagation();
    if (event.button !== 0) return;
    wDrag = { id: event.pointerId, x: event.clientX, value: Number(weight.value) || currentStrength, moved: false };
  });
  weight.addEventListener("pointermove", event => {
    if (!wDrag || event.pointerId !== wDrag.id) return;
    const dx = event.clientX - wDrag.x;
    if (!wDrag.moved && Math.abs(dx) < 3) return;
    event.preventDefault();
    event.stopPropagation();
    if (!wDrag.moved) {
      wDrag.moved = true;
      weight.blur();
      weight.classList.add("lm-dragging");
      document.body.classList.add("lm-w-drag");
      try { weight.setPointerCapture(event.pointerId); } catch (_) {}
    }
    const perPx = event.altKey ? 0.002 : (event.shiftKey ? 0.05 : 0.01);
    applyStrength(wDrag.value + dx * perPx, false);
  });
  const endWDrag = event => {
    if (!wDrag) return;
    if (event && event.pointerId !== wDrag.id) return;
    const moved = wDrag.moved;
    wDrag = null;
    weight.classList.remove("lm-dragging");
    document.body.classList.remove("lm-w-drag");
    if (event) { try { weight.releasePointerCapture(event.pointerId); } catch (_) {} }
    if (moved) commitNode(node);
  };
  weight.addEventListener("pointerup", endWDrag);
  weight.addEventListener("pointercancel", endWDrag);
  weight.addEventListener("lostpointercapture", () => {
    if (wDrag) { wDrag = null; weight.classList.remove("lm-dragging"); document.body.classList.remove("lm-w-drag"); }
  });

  const copyBtn = el("button", "lm-row-copy", "⧉ 触发词");
  copyBtn.type = "button";
  copyBtn.title = "复制该 LoRA 的触发词（多行会合并为逗号分隔）；悬停行可看每行单独复制";
  copyBtn.addEventListener("click", event => {
    event.stopPropagation();
    run(async () => {
      const current = findNodeMeta(node, entry);
      const text = (current?.triggers || []).map(t => t.expr).filter(Boolean).join(", ");
      if (!text) { toast("该 LoRA 暂无触发词：打开管理器 → 编辑资料，或查 C 站补齐", "warn"); return; }
      const ok = await copyText(text);
      toast(ok ? "已复制触发词" : "复制失败", ok ? "ok" : "error");
    });
  });

  const moreBtn = el("button", "lm-row-more", "⋯");
  moreBtn.type = "button";
  moreBtn.title = "移动到分组 / 移出节点";
  moreBtn.addEventListener("click", event => {
    event.stopPropagation();
    openRowMenu(node, entry, index, moreBtn);
  });

  row.append(info, weight, copyBtn, moreBtn);
  row.addEventListener("click", event => {
    if (event.target.closest("button, input, a")) return;
    event.stopPropagation();
    nodeRowToggle(node, index, mode);
  });
  row.addEventListener("pointerenter", () => showNodePreview(node, row, entry, meta));
  row.addEventListener("pointerleave", () => scheduleHideNodePreview(node));
  return row;
}

/* ======================================================================
 * 管理器全屏界面
 * ==================================================================== */

function placeholderBlock(name) {
  const ph = el("div", "lm-placeholder");
  const letter = (stripExt(name || "L").trim()[0] || "L").toUpperCase();
  ph.append(el("span", "lm-ph-big", letter), el("span", "", "无封面图"));
  return ph;
}

function createManager(node, options = {}) {
  ensureStyles();
  const st = {
    data: null,
    items: [],
    tags: [],
    filter: "all",
    folder: null,
    selectedId: options.selectedId || null,
    search: "",
    tagFilter: new Set(),
    sort: "name",
    editing: false,
    draft: null,
    busy: null,
    expanded: new Set(),
    noteExpanded: false,
    view: "library", // library | selected | favgroups
  };

  const overlay = el("div", "lm-overlay");
  const panel = el("section", "lm-panel");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "LoRA 管理器");
  overlay.append(panel);

  const topbar = el("div", "lm-topbar");
  const brand = el("div", "lm-brand");
  brand.append(el("span", "lm-brand-gem", "L"), el("span", "lm-brand-name", "LoRA 管理器"), el("span", "lm-brand-ver", "v1.0"));
  const status = el("div", "lm-status", "正在读取本地 LoRA…");
  const refreshBtn = mkButton("↻ 刷新", "lm-btn sm", () => reload(true), "重新扫描本地 LoRA 目录");
  const closeBtn = mkButton("✕ 关闭", "lm-btn sm lm-close", () => close(false), "关闭管理器（Esc）");
  topbar.append(brand, status, el("div", "lm-spacer"), refreshBtn, closeBtn);

  const managerEl = el("div", "lm-manager");
  const sidebar = el("aside", "lm-sidebar");
  const main = el("main", "lm-main");
  const toolbar = el("div", "lm-toolbar");
  const searchWrap = el("div", "lm-search");
  searchWrap.append(el("span", "lm-search-ico", "⌕"));
  const searchInput = el("input");
  searchInput.type = "text";
  searchInput.placeholder = "多词搜索：文件名 / 标签 / 备注 / 触发词（空格分隔）";
  searchInput.addEventListener("input", () => { st.search = searchInput.value; hideHover(); renderCards(); });
  searchWrap.append(searchInput);
  const chips = el("div", "lm-chips");
  const sortWrap = el("div", "lm-sort-wrap");
  const sortBtn = mkButton("⌄ 排序", "lm-btn sm lm-sort-btn", () => openSortMenu());
  sortWrap.append(sortBtn);
  toolbar.append(searchWrap, chips, sortWrap);
  const cards = el("div", "lm-cards");
  main.append(toolbar, cards);
  const editor = el("aside", "lm-editor");
  managerEl.append(sidebar, main, editor);
  panel.append(topbar, managerEl);

  let hoverEl = null;
  const hideHover = () => { if (hoverEl) { hoverEl.remove(); hoverEl = null; } };
  cards.addEventListener("scroll", hideHover, { passive: true });

  const SORT_LABELS = { name: "名称", mtime: "修改时间", size: "大小", favorite: "收藏优先" };

  const currentItem = () => st.items.find(item => item.id === st.selectedId) || null;

  /* ---------- toast / action helpers ---------- */

  async function reload(manual = false) {
    try {
      status.textContent = "正在扫描本地 LoRA…";
      const data = await getLibrary();
      st.data = data;
      st.items = data.items || [];
      st.tags = data.tags || [];
      if (st.selectedId && !st.items.some(item => item.id === st.selectedId)) {
        st.selectedId = null; st.editing = false; st.draft = null;
      }
      const selected = currentItem();
      if (!selected) { st.editing = false; st.draft = null; }
      syncNodesLibrary(st.items);
      renderAll();
      status.textContent = `共 ${st.items.length} 个 LoRA · 资料保存在 ${data.storage || "用户目录"}`;
      if (manual) toast("已刷新 LoRA 库", "ok");
    } catch (error) {
      status.textContent = "读取失败：" + error.message;
      cards.replaceChildren(el("div", "lm-empty", "读取 LoRA 库失败：" + error.message + "　（若刚安装插件，请完整重启 ComfyUI 后端，仅刷新页面无效）"));
      editor.replaceChildren(el("div", "lm-ed-empty", "无法读取 LoRA 库"));
      toast(error.message, "error");
    }
  }

  function renderAll() {
    hideHover();
    renderSidebar();
    renderChips();
    renderSortBtn();
    renderCards();
    renderDetail();
  }

  /* ---------- sidebar ---------- */

  function folderKey(root, path) { return root + "\u0000" + path; }

  function buildFolderTree() {
    const count = new Map();
    const children = new Map();
    for (const item of st.items) {
      count.set(folderKey(item.root, ""), (count.get(folderKey(item.root, "")) || 0) + 1);
      const parts = String(item.dir || "").split("/").filter(Boolean);
      let acc = "";
      for (const part of parts) {
        acc = acc ? acc + "/" + part : part;
        count.set(folderKey(item.root, acc), (count.get(folderKey(item.root, acc)) || 0) + 1);
      }
    }
    for (const dir of st.data?.directories || []) {
      if (!dir.path) continue; // 根目录由 st.data.roots 渲染，不能塞进自己的 children
      const parentPath = dir.path.includes("/") ? dir.path.slice(0, dir.path.lastIndexOf("/")) : "";
      const key = folderKey(dir.root, parentPath);
      if (!children.has(key)) children.set(key, []);
      children.get(key).push(dir);
    }
    for (const list of children.values()) list.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    return { count, children };
  }

  function renderSidebar() {
    sidebar.replaceChildren();
    const items = st.items;
    const favCount = items.filter(item => item.favorite).length;
    const recent = getRecentIds();
    const recentCount = items.filter(item => recent.includes(item.id)).length;

    sidebar.append(el("div", "lm-side-head", "库"));
    const sideBtn = (icon, label, count, active, onClick, iconCls = "") => {
      const b = el("button", "lm-side-btn" + (active ? " active" : ""));
      b.type = "button";
      b.append(el("span", "lm-ico " + iconCls, icon), el("span", "", label), el("span", "lm-cnt", String(count ?? "")));
      b.addEventListener("click", onClick);
      sidebar.append(b);
    };
    sideBtn("▦", "全部 LoRA", items.length, st.filter === "all" && !st.folder && st.view === "library", () => { st.view = "library"; st.filter = "all"; st.folder = null; renderAll(); });
    sideBtn("★", "收藏", favCount, st.filter === "favorites" && !st.folder && st.view === "library", () => { st.view = "library"; st.filter = "favorites"; st.folder = null; renderAll(); }, "amber");
    sideBtn("◷", "最近使用", recentCount, st.filter === "recent" && !st.folder && st.view === "library", () => { st.view = "library"; st.filter = "recent"; st.folder = null; renderAll(); });

    sidebar.append(el("div", "lm-side-head", "节点视图"));
    const selCount = selectedIds().size;
    const nodeGroups = activeNode ? readGroups(activeNode) : [];
    const favGroupCount = nodeGroups.filter(g => isGroupFav(g.name)).length;
    sideBtn("◉", "已选 LoRA", selCount, st.view === "selected", () => { st.view = "selected"; st.folder = null; renderAll(); }, "accent");
    sideBtn("★", "收藏组", favGroupCount, st.view === "favgroups", () => { st.view = "favgroups"; st.folder = null; renderAll(); }, "amber");

    sidebar.append(el("div", "lm-side-head", "真实目录 · 点击展开"));
    const tree = buildFolderTree();
    const renderDir = (root, path, name, depth) => {
      const key = folderKey(root, path);
      const kids = tree.children.get(key) || [];
      const expanded = st.expanded.has(key);
      const active = st.folder && st.folder.root === root && st.folder.path === path;
      const row = el("div", "lm-folder" + (active ? " active" : ""));
      row.style.paddingLeft = (6 + depth * 13) + "px";
      row.title = path || (depth === 0 ? root : name);
      if (kids.length) {
        const caret = el("button", "lm-folder-caret" + (expanded ? " expanded" : ""), "▸");
        caret.type = "button";
        caret.title = expanded ? "收起子文件夹" : "展开子文件夹";
        caret.addEventListener("click", event => {
          event.stopPropagation();
          if (st.expanded.has(key)) st.expanded.delete(key); else st.expanded.add(key);
          renderSidebar();
        });
        row.append(caret);
      } else {
        row.append(el("span", "lm-folder-caret", ""));
      }
      row.append(el("span", "lm-folder-ico", path ? "📁" : "▦"), el("span", "lm-folder-name", name), el("span", "lm-folder-cnt", String(tree.count.get(key) || 0)));
      row.addEventListener("click", () => {
        st.expanded.add(folderKey(root, ""));
        let acc = "";
        for (const part of String(path || "").split("/").filter(Boolean)) {
          acc = acc ? acc + "/" + part : part;
          st.expanded.add(folderKey(root, acc));
        }
        st.expanded.add(key);
        st.folder = { root, path };
        st.filter = "all";
        st.view = "library";
        renderAll();
      });
      sidebar.append(row);
      if (expanded) for (const kid of kids) renderDir(kid.root, kid.path, kid.name, depth + 1);
    };
    const roots = st.data?.roots || [];
    for (const rootEntry of roots) {
      const rootKey = folderKey(rootEntry.root, "");
      if (!st.expanded.has(rootKey)) st.expanded.add(rootKey);
      const dup = roots.filter(r => r.name === rootEntry.name).length > 1;
      const parentDir = String(rootEntry.root).split(/[\\/]/).filter(Boolean).slice(-2, -1)[0] || "";
      const label = dup && parentDir ? `${rootEntry.name}（${parentDir}）` : rootEntry.name;
      renderDir(rootEntry.root, "", label, 0);
    }

    sidebar.append(el("div", "lm-side-head", "筛选"));
    const filters = [
      ["missing_txt", "缺 TXT 简介", items.filter(item => !(item.description || "").trim()).length],
      ["missing_cover", "缺封面图", items.filter(item => !item.has_image).length],
      ["matched", "已匹配 C 站", items.filter(item => !!item.civitai).length],
    ];
    for (const [key, label, count] of filters) {
      const row = el("div", "lm-folder" + (st.filter === key ? " active" : ""));
      row.append(el("span", "lm-folder-caret", ""), el("span", "lm-folder-ico amber", "◇"), el("span", "lm-folder-name", label), el("span", "lm-folder-cnt", String(count)));
      row.addEventListener("click", () => { st.filter = st.filter === key ? "all" : key; st.folder = null; st.view = "library"; renderAll(); });
      sidebar.append(row);
    }
  }

  /* ---------- chips & sort ---------- */

  function renderChips() {
    chips.replaceChildren();
    for (const tag of [...st.tagFilter]) {
      const chip = el("span", "lm-chip on");
      chip.append(el("span", "", tag), el("span", "lm-chip-x", "✕"));
      chip.title = "点击移除该标签筛选";
      chip.addEventListener("click", () => { st.tagFilter.delete(tag); renderChips(); renderCards(); renderDetail(); });
      chips.append(chip);
    }
    const add = mkButton(st.tagFilter.size ? "+ 多标签筛选" : "+ 标签筛选", "lm-btn sm", () => openTagPicker());
    add.style.borderStyle = "dashed";
    chips.append(add);
    if (st.tagFilter.size) chips.append(mkButton("清除", "lm-btn xs", () => { st.tagFilter.clear(); renderChips(); renderCards(); renderDetail(); }));
  }

  function openTagPicker() {
    const all = [...new Set([...(st.tags || []), ...st.items.flatMap(item => item.tags || [])])].sort((a, b) => a.localeCompare(b, "zh-CN"));
    const selected = new Set(st.tagFilter);
    const wrap = el("div");
    const search = el("input", "lm-tagpick-search");
    search.type = "text";
    search.placeholder = "搜索标签…（勾选多个 = 同时满足）";
    const list = el("div", "lm-tagpick-list");
    const renderList = () => {
      list.replaceChildren();
      const q = search.value.trim().toLowerCase();
      const tags = all.filter(tag => !q || tag.toLowerCase().includes(q));
      if (!tags.length) { list.append(el("div", "lm-empty-box", all.length ? "没有匹配的标签" : "还没有任何标签：可在「编辑资料」里给 LoRA 加标签")); return; }
      for (const tag of tags) {
        const count = st.items.filter(item => (item.tags || []).includes(tag)).length;
        const b = el("button", "lm-chip" + (selected.has(tag) ? " on" : ""), `${tag} (${count})`);
        b.type = "button";
        b.addEventListener("click", () => {
          if (selected.has(tag)) selected.delete(tag); else selected.add(tag);
          renderList();
        });
        list.append(b);
      }
    };
    search.addEventListener("input", renderList);
    wrap.append(search, list);
    renderList();
    showModal({
      title: "多标签筛选（同时选中 = 同时满足）",
      content: wrap,
      confirmText: "应用筛选",
      onConfirm: () => { st.tagFilter = selected; return true; },
    }).then(ok => {
      if (ok) { renderChips(); renderCards(); renderDetail(); }
    });
  }

  function renderSortBtn() {
    sortBtn.textContent = "⌄ 排序：" + SORT_LABELS[st.sort];
  }

  function openSortMenu() {
    const options = [["name", "名称 A→Z"], ["mtime", "修改时间（新→旧）"], ["size", "大小（大→小）"], ["favorite", "收藏优先"]];
    showFloatMenu(sortBtn, options.map(([key, label]) => ({
      label, checked: st.sort === key,
      onClick: () => { st.sort = key; renderSortBtn(); renderCards(); },
    })));
  }

  /* ---------- cards ---------- */

  function visibleItems() {
    const words = st.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const recent = getRecentIds();
    const selected = st.view === "selected" ? selectedIds() : null;
    const list = st.items.filter(item => {
      if (selected && !selected.has(item.id)) return false;
      if (st.folder) {
        if (item.root !== st.folder.root) return false;
        if (st.folder.path && !(item.dir === st.folder.path || item.dir.startsWith(st.folder.path + "/"))) return false;
      }
      if (st.filter === "favorites" && !item.favorite) return false;
      if (st.filter === "recent" && !recent.includes(item.id)) return false;
      if (st.filter === "missing_txt" && (item.description || "").trim()) return false;
      if (st.filter === "missing_cover" && item.has_image) return false;
      if (st.filter === "matched" && !item.civitai) return false;
      if (st.tagFilter.size) {
        for (const tag of st.tagFilter) if (!(item.tags || []).includes(tag)) return false;
      }
      if (words.length) {
        const hay = [
          item.name, item.stem, item.path, item.dir,
          (item.tags || []).join(" "),
          item.description || "",
          ...(item.triggers || []).flatMap(t => [t.expr, t.note]),
        ].join("\n").toLowerCase();
        for (const word of words) if (!hay.includes(word)) return false;
      }
      return true;
    });
    const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
    list.sort((a, b) => {
      if (st.sort === "mtime") return (b.mtime || 0) - (a.mtime || 0);
      if (st.sort === "size") return (b.size || 0) - (a.size || 0);
      if (st.sort === "favorite") return (Number(b.favorite) - Number(a.favorite)) || collator.compare(a.stem || a.name, b.stem || b.name);
      return collator.compare(a.stem || a.name, b.stem || b.name);
    });
    return list;
  }

  function showCardHover(card, item) {
    hideHover();
    const box = el("div", "lm-hover");
    if (item.has_image) {
      const img = el("img", "lm-hover-img");
      img.alt = ""; img.src = coverUrl(item);
      img.addEventListener("error", () => img.remove(), { once: true });
      box.append(img);
    }
    box.append(el("div", "lm-hv-title", item.stem || stripExt(item.name)), el("div", "lm-hv-sub", item.path));
    const secNote = el("div", "lm-hv-sec");
    secNote.append(el("div", "lm-hv-lbl", "作者简介 · TXT（只读）"));
    const desc = (item.description || "").trim();
    if (desc) secNote.append(el("div", "lm-hv-note", desc));
    else secNote.append(el("div", "lm-hv-more", "缺少 TXT 简介"));
    box.append(secNote);
    if (item.tags?.length) {
      const sec = el("div", "lm-hv-sec");
      sec.append(el("div", "lm-hv-lbl", "标签"));
      const tags = el("div", "lm-tags");
      for (const tag of item.tags.slice(0, 12)) tags.append(el("span", "lm-tg", tag));
      sec.append(tags);
      box.append(sec);
    }
    const triggers = item.triggers || [];
    if (triggers.length) {
      const sec = el("div", "lm-hv-sec");
      sec.append(el("div", "lm-hv-lbl", `触发词 · ${triggers.length} 条`));
      const wrap = el("div", "lm-hv-trigs");
      for (const trig of triggers.slice(0, 3)) {
        const row = el("div", "lm-hv-trig");
        if (trig.note) row.append(el("span", "lm-trig-note", trig.note));
        row.append(el("span", "lm-trig-expr", trig.expr));
        wrap.append(row);
      }
      sec.append(wrap);
      if (triggers.length > 3) sec.append(el("div", "lm-hv-more", `还有 ${triggers.length - 3} 条，见右侧详情`));
      box.append(sec);
    }
    const link = item.civitai?.url || item.manual_url;
    if (link) {
      const row = el("div", "lm-hv-link");
      row.append(el("span", "lm-dot"), el("span", "", "原链接 " + link.replace(/^https?:\/\//, "")));
      box.append(row);
    }
    overlay.append(box);
    const rect = card.getBoundingClientRect();
    const bw = 320;
    const bh = box.offsetHeight;
    let left = rect.right + 12;
    if (left + bw > window.innerWidth - 8) left = rect.left - bw - 12;
    if (left < 8) left = Math.max(8, Math.min(rect.left, window.innerWidth - bw - 8));
    const top = Math.max(8, Math.min(rect.top, window.innerHeight - Math.min(bh, window.innerHeight - 16) - 8));
    box.style.maxHeight = `${window.innerHeight - 16}px`;
    box.style.left = Math.round(left) + "px";
    box.style.top = Math.round(top) + "px";
    hoverEl = box;
  }

  function renderCards() {
    hideHover();
    cards.replaceChildren();
    if (st.view === "favgroups") {
      renderFavGroupsView();
      return;
    }
    if (st.view === "selected") {
      const viewBanner = el("div", "lm-view-banner");
      viewBanner.append(el("div", "lm-view-banner-t", "◉ 已选 LoRA · 当前节点已添加的 LoRA"));
      viewBanner.append(el("div", "lm-view-banner-s", "与节点内容一致，可点卡片查看详情、看触发词；双击不会重复添加。"));
      viewBanner.append(mkButton("✕ 关闭管理器", "lm-btn sm", () => close(false), "回到节点继续编辑"));
      cards.append(viewBanner);
    }
    const list = visibleItems();
    if (!list.length) {
      const emptyText = st.items.length
        ? "没有符合条件的 LoRA（可清空搜索、标签或筛选试试）"
        : "本地 LoRA 目录里还没有模型文件。把 .safetensors 放进 loras 目录后点「刷新」。";
      cards.append(el("div", "lm-empty", emptyText));
      return;
    }
    for (const item of list) {
      const card = el("article", "lm-card" + (item.id === st.selectedId ? " sel" : ""));
      const thumb = el("div", "lm-card-thumb");
      if (item.has_image) {
        const img = el("img");
        img.alt = ""; img.loading = "lazy"; img.draggable = false;
        img.src = coverUrl(item);
        img.addEventListener("error", () => { img.replaceWith(placeholderBlock(item.stem)); }, { once: true });
        thumb.append(img);
      } else {
        thumb.append(placeholderBlock(item.stem));
      }
      const badge = item.civitai?.baseModel ? `LoRA · ${item.civitai.baseModel}` : `LoRA · ${(item.ext || ".safetensors").replace(".", "").toUpperCase()}`;
      thumb.append(el("span", "lm-card-badge", badge));
      const files = el("div", "lm-card-files");
      const dotImg = el("span", "lm-fdot " + (item.has_image ? "ok" : "miss"), "图");
      dotImg.title = item.has_image ? "同名封面图：有" : "同名封面图：缺失";
      const dotTxt = el("span", "lm-fdot " + (item.has_txt ? "ok" : "miss"), "TXT");
      dotTxt.title = item.has_txt ? "同名 TXT 简介：有" : "同名 TXT 简介：缺失";
      const dotModel = el("span", "lm-fdot ok", "safetensors");
      dotModel.title = "模型文件";
      files.append(dotImg, dotTxt, dotModel);
      thumb.append(files);
      card.append(thumb);
      const meta = el("div", "lm-card-meta");
      meta.append(el("div", "lm-card-name", item.name));
      const pathLine = el("div", "lm-card-path", (item.dir ? item.dir + "/" : "") + (item.favorite ? "★ 已收藏" : ""));
      meta.append(pathLine);
      card.append(meta);

      const star = el("button", "lm-card-star" + (item.favorite ? " on" : ""), item.favorite ? "★" : "☆");
      star.type = "button";
      star.title = item.favorite ? "取消收藏" : "收藏";
      star.addEventListener("click", event => { event.stopPropagation(); toggleFavorite(item); });
      card.append(star);

      card.addEventListener("click", () => { run(() => selectItem(item.id)); });
      card.addEventListener("dblclick", event => { event.preventDefault(); addItemToNode(item); });
      card.addEventListener("pointerenter", () => showCardHover(card, item));
      card.addEventListener("pointerleave", hideHover);
      cards.append(card);
    }
  }

  /* ---------- actions ---------- */

  async function selectItem(id) {
    if (st.editing && draftDirty()) {
      const ok = await askConfirm({
        title: "切换 LoRA", message: "「编辑资料」还有未保存的修改，切换后将丢弃，继续吗？",
        confirmText: "丢弃并切换", danger: true,
      });
      if (!ok) return;
    }
    st.selectedId = id;
    st.editing = false;
    st.draft = null;
    st.noteExpanded = false;
    hideHover();
    renderCards();
    renderDetail();
  }

  function targetNode() {
    let target = activeNode && (activeNode.graph || app.graph?.nodes?.includes?.(activeNode)) ? activeNode : null;
    if (!target) {
      target = LiteGraph.createNode(NODE_TYPE);
      if (!target) throw new Error("LoRA 管理器节点尚未注册，请刷新页面");
      const mouse = app.canvas?.graph_mouse || [90, 90];
      target.pos = [Math.max(20, mouse[0]), Math.max(20, mouse[1])];
      app.graph.add(target);
      activeNode = target;
    }
    return target;
  }

  function selectedIds() {
    const node = activeNode || null;
    if (!node) return new Set();
    return new Set(readLoras(node).map(entry => entry.id).filter(Boolean));
  }

  function addItemToNode(item) {
    let target;
    try { target = targetNode(); } catch (error) { toast(error.message, "error"); return; }
    if (!target._lmAddItem) { toast("节点界面尚未初始化，请刷新页面后重试", "error"); return; }
    const added = target._lmAddItem(item);
    if (!added) return;
    pushRecentId(item.id);
    toast("已添加：" + (item.stem || item.name) + "（可继续添加，完成后点右上「关闭」）", "ok");
    // 不退出管理器：刷新详情/卡片/侧栏以反映已选状态，用户自行关闭。
    renderCards();
    renderDetail();
    renderSidebar();
  }

  function addItemsToNode(items, label = "") {
    let target;
    try { target = targetNode(); } catch (error) { toast(error.message, "error"); return; }
    if (!target._lmAddItem) { toast("节点界面尚未初始化，请刷新页面后重试", "error"); return; }
    let count = 0, dup = 0;
    for (const item of items) {
      pushRecentId(item.id);
      if (target._lmAddItem(item)) count++; else dup++;
    }
    toast(`已添加 ${count} 个 LoRA${label ? "（" + label + "）" : ""}${dup ? `，${dup} 个已在节点中` : ""}（可继续添加，完成后点右上「关闭」）`, "ok");
    renderCards(); renderDetail(); renderSidebar();
  }

  // 收藏组视图：列出当前节点里建的分组，收藏状态与节点/全局双向同步。
  function renderFavGroupsView() {
    hideHover();
    cards.replaceChildren();
    const banner = el("div", "lm-view-banner");
    banner.append(el("div", "lm-view-banner-t", "★ 收藏组 · 节点分组集中管理"));
    banner.append(el("div", "lm-view-banner-s", "这里是你建的分组，点 ☆ 收藏（节点界面同步显示 ★）；点「加入节点」把整组 LoRA 加进当前节点。"));
    cards.append(banner);

    if (!activeNode) {
      cards.append(el("div", "lm-empty", "请从节点里点「⊞ 打开管理器」，才能管理该节点的分组。"));
      return;
    }
    const groups = readGroups(activeNode);
    const loras = readLoras(activeNode);
    if (!groups.length) {
      cards.append(el("div", "lm-empty", "这个节点还没有分组。在节点里点「＋ 新建分组」建一个，再回来收藏、管理。"));
      return;
    }
    const favNames = groups.filter(g => isGroupFav(g.name)).map(g => g.name);
    const toolbar = el("div", "lm-favgrp-bar");
    toolbar.append(el("span", "lm-favgrp-sum", `共 ${groups.length} 个分组 · 已收藏 ${favNames.length} 个`));
    if (favNames.length) {
      toolbar.append(mkButton("◉ 只启用收藏组", "lm-btn sm", () => { useFavoriteGroups(activeNode); renderFavGroupsView(); }, "只启用被收藏的分组，关闭其他分组"));
      toolbar.append(mkButton("＋ 加入全部收藏组", "lm-btn sm primary", () => addGroupsToNode(favNames), "把所有收藏组的 LoRA 加入当前节点"));
    }
    cards.append(toolbar);

    const grid = el("div", "lm-favgrp-grid");
    for (const group of groups) {
      const fav = isGroupFav(group.name);
      const members = loras.filter(e => (e.group || DEFAULT_GROUP) === group.name);
      const card = el("div", "lm-favgrp-card" + (fav ? " fav" : ""));
      const head = el("div", "lm-favgrp-h");
      const star = el("button", "lm-card-star" + (fav ? " on" : ""), fav ? "★" : "☆");
      star.type = "button";
      star.title = fav ? "取消收藏该分组" : "收藏该分组";
      star.addEventListener("click", event => {
        event.stopPropagation();
        run(async () => {
          await toggleGroupFav(group.name, !fav);
          renderFavGroupsView();
          renderSidebar();
        });
      });
      head.append(star, el("span", "lm-favgrp-name", group.name));
      if (group.enabled === false) head.append(el("span", "lm-favgrp-off", "已关"));
      head.append(el("span", "lm-favgrp-cnt", members.length + " 个"));
      card.append(head);

      const thumbs = el("div", "lm-favgrp-thumbs");
      if (!members.length) {
        thumbs.append(el("div", "lm-favgrp-empty", "空组"));
      } else {
        for (const entry of members.slice(0, 12)) {
          const meta = findNodeMeta(activeNode, entry) || st.items.find(it => it.id === entry.id);
          const box = el("div", "lm-favgrp-thumb");
          if (meta?.has_image) {
            const img = el("img"); img.alt = ""; img.loading = "lazy"; img.src = coverUrl(meta);
            img.addEventListener("error", () => img.replaceWith(placeholderBlock(meta.stem || stripExt(baseName(entry.path)))), { once: true });
            box.append(img);
          } else {
            box.append(placeholderBlock(meta?.stem || stripExt(baseName(entry.path))));
          }
          box.title = meta?.stem || stripExt(baseName(entry.path));
          thumbs.append(box);
        }
        if (members.length > 12) thumbs.append(el("div", "lm-favgrp-more", "+" + (members.length - 12)));
      }
      card.append(thumbs);

      const ops = el("div", "lm-favgrp-ops");
      ops.append(mkButton("＋ 加入节点", "lm-btn sm", () => addGroupsToNode([group.name]), "把该分组的 LoRA 加入当前节点"));
      ops.append(mkButton("◉ 只启用此组", "lm-btn sm", () => {
        const gs = readGroups(activeNode);
        for (const g of gs) g.enabled = g.name === group.name;
        setWidgetValue(activeNode, "groups", JSON.stringify(gs));
        commitNode(activeNode);
        renderNode(activeNode);
        renderFavGroupsView();
        toast("已只启用分组：" + group.name, "ok");
      }, "只启用这个分组，关闭其他分组"));
      card.append(ops);
      grid.append(card);
    }
    cards.append(grid);
  }

  function addGroupsToNode(groupNames) {
    const nameSet = new Set(groupNames);
    const loras = activeNode ? readLoras(activeNode) : [];
    const wanted = loras.filter(e => nameSet.has(e.group || DEFAULT_GROUP));
    if (!wanted.length) { toast("这些分组里还没有 LoRA", "warn"); return; }
    const items = [];
    for (const entry of wanted) {
      const meta = st.items.find(it => it.id === entry.id || (it.root === entry.root && it.path === entry.path));
      if (meta) items.push(meta);
    }
    if (!items.length) { toast("没在库里找到这些分组的 LoRA，请点「↻ 刷新」后重试", "warn"); return; }
    addItemsToNode(items, "收藏组");
  }

  async function toggleFavorite(item) {
    try {
      const next = !item.favorite;
      await postJSON("metadata/" + item.id, { favorite: next });
      item.favorite = next;
      syncNodesLibrary(st.items);
      renderSidebar(); renderCards();
      if (item.id === st.selectedId) renderDetail();
      toast(next ? "已加入收藏" : "已取消收藏", "ok");
    } catch (error) { toast(error.message, "error"); }
  }

  function toggleTagFilter(tag) {
    if (st.tagFilter.has(tag)) st.tagFilter.delete(tag); else st.tagFilter.add(tag);
    renderChips(); renderCards(); renderDetail();
  }

  async function doLookup(item) {
    if (st.busy) return;
    st.busy = { type: "lookup", id: item.id };
    renderDetail();
    try {
      const res = await postJSON("civitai/" + item.id);
      if (res.sha256) item.hash = res.sha256;
      if (res.status === "found" && res.civitai) {
        item.civitai = res.civitai;
        const title = [res.civitai.modelName, res.civitai.versionName].filter(Boolean).join(" · ") || "已找到原链接";
        toast("已匹配 C 站：" + title, "ok");
      } else if (res.status === "not_found") {
        toast("C 站未找到这个哈希（自炼或未公开的 LoRA），可在下方手动填写链接", "warn");
      } else {
        toast("检索失败：" + (res.message || "网络错误"), "error");
      }
    } catch (error) {
      toast("检索失败：" + error.message, "error");
    } finally {
      st.busy = null;
      syncNodesLibrary(st.items);
      renderSidebar(); renderChips(); renderCards(); renderDetail();
    }
  }

  async function doFill(item) {
    if (st.busy) return;
    st.busy = { type: "fill", id: item.id };
    renderDetail();
    try {
      const res = await postJSON("fill/" + item.id);
      const report = res.report || {};
      const parts = [];
      let warn = false;
      if (report.description === "written") parts.push("简介已写入 TXT");
      else if (report.description === "kept") parts.push("已有 TXT 简介，保留未覆盖");
      else if (report.description === "failed") { parts.push("TXT 写入失败" + (report.descriptionError ? "：" + report.descriptionError : "")); warn = true; }
      if (report.triggers === "adopted") parts.push(`已采用 ${report.triggersAdded} 条 C 站触发词`);
      else if (report.triggers === "kept") parts.push(`已有 ${report.triggersKept || ""} 条触发词，保留未覆盖`);
      else if (report.triggers === "none") { parts.push("C 站没有提供触发词" + (report.triggersError ? "（" + report.triggersError + "）" : "")); warn = true; }
      if (!parts.length) parts.push("没有可补齐的内容");
      toast((warn ? "补齐完成（部分失败）：" : "补齐完成：") + parts.join(" · "), warn ? "warn" : "ok");
      await reload(false);
    } catch (error) {
      toast("补齐失败：" + error.message, "error");
      st.busy = null;
      renderDetail();
      return;
    }
    st.busy = null;
    renderDetail();
  }

  /* ---------- right detail ---------- */

  function kvRow(kv, key, value, cls) {
    kv.append(el("span", "lm-k", key), el("span", "lm-v" + (cls ? " " + cls : ""), value));
  }

  function section(title, right) {
    const sec = el("div", "lm-ed-sec");
    const head = el("div", "lm-sec-h");
    head.append(el("span", "", title));
    if (right) head.append(el("span", right.cls || "lm-more", right.text));
    sec.append(head);
    return sec;
  }

  function startEdit(item) {
    st.editing = true;
    st.draft = {
      tags: [...(item.tags || [])],
      triggers: (item.triggers || []).map(t => ({ note: t.note || "", expr: t.expr || "" })),
      raw: "",
      tagFocus: false,
    };
    renderDetail();
  }

  function cancelEdit() {
    st.editing = false;
    st.draft = null;
    renderDetail();
  }

  function draftDirty() {
    const item = currentItem();
    if (!item || !st.draft) return false;
    if ((st.draft.raw || "").trim()) return true;
    return JSON.stringify({ tags: item.tags || [], triggers: item.triggers || [] }) !==
      JSON.stringify({ tags: st.draft.tags, triggers: st.draft.triggers });
  }

  async function saveEdit() {
    const item = currentItem();
    if (!item || !st.draft) return;
    // 保存前把「整段提示词」文本框里尚未拆分的内容并入触发词，
    // 避免用户直接点保存时提示词丢失（与「按行拆分成绿框」逻辑一致）。
    const rawText = (st.draft.raw || "").trim();
    if (rawText) {
      for (const line of rawText.split(/\r?\n/).map(normExpr).filter(Boolean)) {
        if (!st.draft.triggers.some(t => normExpr(t.expr) === line)) {
          st.draft.triggers.push({ note: "", expr: line });
        }
      }
      st.draft.raw = "";
    }
    const payload = {
      tags: st.draft.tags.map(t => String(t).trim()).filter(Boolean),
      triggers: st.draft.triggers.map(t => ({ note: String(t.note || "").trim(), expr: normExpr(t.expr) })).filter(t => t.expr),
    };
    await postJSON("metadata/" + item.id, payload);
    item.tags = payload.tags;
    item.triggers = payload.triggers;
    st.editing = false;
    st.draft = null;
    syncNodesLibrary(st.items);
    renderSidebar(); renderChips(); renderCards(); renderDetail();
    toast("资料已保存", "ok");
  }

  function triggerRowView(trig) {
    const row = el("div", "lm-tgrow");
    const top = el("div", "lm-tg-top");
    top.append(el("span", "lm-tg-note" + (trig.note ? "" : " empty"), trig.note || "未写备注"));
    const bot = el("div", "lm-tg-bot");
    const expr = el("span", "lm-tg-expr", trig.expr);
    expr.title = trig.expr;
    const copy = el("button", "lm-tg-copy", "⧉");
    copy.type = "button"; copy.title = "复制完整触发词";
    copy.addEventListener("click", event => { event.stopPropagation(); run(() => copyWithToast(trig.expr, "触发词")); });
    bot.append(expr, copy);
    row.append(top, bot);
    return row;
  }

  function triggerRowEdit(trig, index) {
    const draft = st.draft;
    const row = el("div", "lm-tgrow");
    const top = el("div", "lm-tg-top");
    const note = el("span", "lm-tg-note" + (trig.note ? "" : " empty"), trig.note || "点 ✎ 写备注");
    note.title = "点击编辑中文备注";
    const editNote = el("button", "lm-tg-edit", "✎");
    editNote.type = "button"; editNote.title = "编辑中文备注";
    const editNoteFn = async () => {
      const res = await askFields({
        title: "编辑中文备注", confirmText: "保存备注",
        hint: "给这一行触发词写个中文备注，便于识别它是什么角色 / 服装。",
        fields: [{ key: "note", label: "中文备注", value: trig.note || "", placeholder: "例如：白发角色 / 校服" }],
      });
      if (!res) return;
      trig.note = res.note;
      renderDetail();
    };
    note.addEventListener("click", event => { event.stopPropagation(); run(editNoteFn); });
    editNote.addEventListener("click", event => { event.stopPropagation(); run(editNoteFn); });
    const del = el("button", "lm-tg-del", "✕");
    del.type = "button"; del.title = "删除这一行";
    del.addEventListener("click", event => { event.stopPropagation(); draft.triggers.splice(index, 1); renderDetail(); });
    top.append(note, editNote, del);
    const bot = el("div", "lm-tg-bot");
    const expr = el("span", "lm-tg-expr", trig.expr);
    expr.title = "点击编辑触发词\n" + trig.expr;
    const editExprFn = async () => {
      const res = await askFields({
        title: "编辑触发词", confirmText: "保存",
        fields: [{ key: "expr", label: "触发词（提示词）", value: trig.expr, multiline: true, rows: 3, required: true }],
      });
      if (!res) return;
      trig.expr = normExpr(res.expr);
      renderDetail();
    };
    expr.addEventListener("click", event => { event.stopPropagation(); run(editExprFn); });
    const editExpr = el("button", "lm-tg-edit-expr", "✎");
    editExpr.type = "button"; editExpr.title = "编辑触发词";
    editExpr.addEventListener("click", event => { event.stopPropagation(); run(editExprFn); });
    const copy = el("button", "lm-tg-copy", "⧉");
    copy.type = "button"; copy.title = "复制完整触发词";
    copy.addEventListener("click", event => { event.stopPropagation(); run(() => copyWithToast(trig.expr, "触发词")); });
    bot.append(expr, editExpr, copy);
    row.append(top, bot);
    return row;
  }

  function buildSourceSection(item, editing) {
    const sec = section("来源 · 哈希检索");
    const civ = item.civitai;
    const url = civ?.url || item.manual_url || "";
    if (url) {
      const line = el("div", "lm-src-link");
      line.append(el("span", "lm-dot"));
      const a = el("a", "", "↗ " + url.replace(/^https?:\/\//, ""));
      a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; a.title = url;
      line.append(a);
      sec.append(line);
      const bits = [];
      if (civ?.modelName) bits.push(civ.modelName);
      if (civ?.versionName) bits.push("版本 " + civ.versionName);
      if (civ?.baseModel) bits.push("底模 " + civ.baseModel);
      if (civ?.creator) bits.push("作者 " + civ.creator);
      if (bits.length) sec.append(el("div", "lm-src-meta", bits.join(" · ")));
      if (civ?.source === "info.json") sec.append(el("div", "lm-src-meta", "来自本地 .info.json；点「查原链接」可按哈希重新核验"));
      else if (civ?.source === "hash") sec.append(el("div", "lm-src-meta", "已按 SHA256 哈希匹配 C 站"));
    } else {
      sec.append(el("div", "lm-src-none", "未匹配 C 站：点「查原链接」按 SHA256 哈希检索（不内嵌任何 C 站节点），查不到可在下方手填链接"));
    }
    const hashPill = el("span", "lm-hashpill", item.hash ? `SHA256 ${item.hash.slice(0, 16)}…` : "SHA256 尚未计算（查原链接时自动计算）");
    if (item.hash) hashPill.title = item.hash;
    sec.append(hashPill);

    if (!editing) {
      const busyType = st.busy && st.busy.id === item.id ? st.busy.type : "";
      const actions = el("div", "lm-src-actions");
      const lookupBtn = mkButton("🔍 " + (busyType === "lookup" ? "检索中…" : "查原链接"), "lm-btn sm", () => doLookup(item), "按文件 SHA256 在 C 站查找原链接");
      lookupBtn.disabled = !!st.busy;
      const fillBtn = mkButton("⬇ " + (busyType === "fill" ? "补齐中…" : "补齐资料"), "lm-btn sm", () => doFill(item), "只写简介到同名 TXT（已有不覆盖）、采用 C 站触发词；不下载封面，封面请点「更换封面」手动添加");
      fillBtn.disabled = !!st.busy;
      actions.append(lookupBtn, fillBtn);
      sec.append(actions);

      const manual = el("div", "lm-manual");
      manual.append(el("label", "", "手动填写 C 站链接（查不到 / 自炼 LoRA 用）"));
      const row = el("div", "lm-manual-row");
      const input = el("input");
      input.type = "text"; input.value = item.manual_url || ""; input.placeholder = "https://civitai.com/models/…"; input.disabled = !!st.busy;
      input.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); saveManual(); } });
      const saveBtn = mkButton("保存", "lm-btn sm", () => saveManual());
      saveBtn.disabled = !!st.busy;
      const saveManual = async () => {
        const value = input.value.trim();
        if (value && !/^https?:\/\//i.test(value)) { toast("链接需以 http:// 或 https:// 开头", "warn"); return; }
        try {
          await postJSON("metadata/" + item.id, { manual_url: value });
          item.manual_url = value;
          syncNodesLibrary(st.items);
          renderDetail();
          toast(value ? "已保存手动链接" : "已清除手动链接", "ok");
        } catch (error) { toast(error.message, "error"); }
      };
      row.append(input, saveBtn);
      manual.append(row);
      sec.append(manual);
    }
    return sec;
  }

  function renderViewBody(body, item) {
    const secInfo = section("详细信息");
    const kv = el("div", "lm-kv");
    kvRow(kv, "类型", item.civitai?.baseModel ? `LoRA · ${item.civitai.baseModel}` : `LoRA · ${(item.ext || ".safetensors").replace(".", "").toUpperCase()}`);
    kvRow(kv, "大小", fmtSize(item.size));
    kvRow(kv, "修改日期", fmtDate(item.mtime));
    kvRow(kv, "推荐权重", item.recommendedWeight || "—");
    secInfo.append(kv);
    body.append(secInfo);

    const secFiles = section("本地三件套", { text: "自动读取", cls: "lm-more" });
    const kvFiles = el("div", "lm-kv");
    kvRow(kvFiles, "模型", "● " + (item.ext || ".safetensors"), "ok");
    if (item.has_image) kvRow(kvFiles, "封面", "● " + item.image_name, "ok");
    else kvRow(kvFiles, "封面", "● 缺失（同名图片 / .preview 图都没有）", "miss");
    if (item.has_txt) kvRow(kvFiles, "简介", "● " + (item.txt_name || "同名 .txt"), "ok");
    else kvRow(kvFiles, "简介", "● 缺失（同名 .txt 为空或不存在）", "miss");
    secFiles.append(kvFiles);
    body.append(secFiles);

    const secTags = section("标签", { text: "点标签多选筛选", cls: "lm-more" });
    if (item.tags?.length) {
      const wrap = el("div", "lm-tags");
      for (const tag of item.tags) {
        const active = st.tagFilter.has(tag);
        const b = el("button", "lm-tg" + (active ? " on" : ""), tag + (active ? " ✓" : ""));
        b.type = "button";
        b.title = active ? "点击取消该标签筛选" : "点击按该标签筛选（可多选同时满足）";
        b.addEventListener("click", event => { event.stopPropagation(); toggleTagFilter(tag); });
        wrap.append(b);
      }
      secTags.append(wrap);
    } else {
      secTags.append(el("div", "lm-muted-line", "未添加标签。点「编辑资料」可添加标签。"));
    }
    body.append(secTags);

    const secDesc = section("作者简介 · 来自 TXT", { text: "只读 · 可拖选复制", cls: "lm-ro-tag" });
    const desc = (item.description || "").trim();
    if (desc) {
      const note = el("div", "lm-note" + (st.noteExpanded ? "" : " clamp"), desc);
      note.title = "只读 · 可用鼠标拖选复制；也可点右侧「⧉ 复制全文」";
      secDesc.append(note);
      secDesc.append(mkButton("⧉ 复制全文", "lm-note-toggle", () => copyWithToast(desc, "作者简介")));
      if (desc.length > 120 || desc.split("\n").length > 4) {
        secDesc.append(mkButton(st.noteExpanded ? "收起" : "展开全文", "lm-note-toggle", () => { st.noteExpanded = !st.noteExpanded; renderDetail(); }));
      }
    } else {
      secDesc.append(el("div", "lm-empty-box", "缺少 TXT 简介：可点下方「补齐资料」按哈希从 C 站恢复，或放一个同名 .txt 文件。"));
    }
    body.append(secDesc);

    const secTrig = section("触发词 · 逐行绿框", { text: "编辑资料里增删", cls: "lm-more" });
    if (item.triggers?.length) {
      const list = el("div", "lm-trig-mgr");
      for (const trig of item.triggers) list.append(triggerRowView(trig));
      secTrig.append(list);
    } else {
      secTrig.append(el("div", "lm-empty-box", "暂无触发词。可点「编辑资料」逐行添加，或点下方「补齐资料 / 查原链接」采用 C 站触发词。"));
    }
    body.append(secTrig);

    body.append(buildSourceSection(item, false));
  }

  function renderEditBody(body, item) {
    const draft = st.draft;
    body.append(el("div", "lm-edit-warn", "编辑资料只修改标签 / 触发词 / 中文备注；作者简介来自同名 TXT，只读，不在此编辑。"));

    const secTags = section("标签 · 编辑", { text: "回车 / 逗号添加", cls: "lm-more" });
    const tagWrap = el("div", "lm-edit-tags");
    draft.tags.forEach((tag, index) => {
      const chip = el("span", "lm-tag-chip");
      chip.append(el("span", "", tag));
      const x = el("button", "lm-tag-chip-x", "✕");
      x.type = "button"; x.title = "移除标签";
      x.addEventListener("click", event => { event.stopPropagation(); draft.tags.splice(index, 1); draft.tagFocus = true; renderDetail(); });
      chip.append(x);
      tagWrap.append(chip);
    });
    const tagInput = el("input", "lm-tag-input");
    tagInput.type = "text"; tagInput.placeholder = "输入标签后回车";
    const commitTag = () => {
      const raw = tagInput.value;
      if (!raw.trim()) return;
      let changed = false;
      for (const part of raw.split(/[,，]/)) {
        const tag = part.trim();
        if (tag && !draft.tags.includes(tag)) { draft.tags.push(tag); changed = true; }
      }
      if (draft.tags.length > 200) { draft.tags.length = 200; toast("标签最多 200 个", "warn"); }
      tagInput.value = "";
      if (changed) { draft.tagFocus = true; renderDetail(); }
    };
    tagInput.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === "," || event.key === "，") { event.preventDefault(); event.stopPropagation(); commitTag(); }
    });
    tagInput.addEventListener("input", () => { if (/[,，]/.test(tagInput.value)) commitTag(); });
    tagWrap.append(tagInput);
    secTags.append(tagWrap);
    body.append(secTags);

    const secTrig = section("触发词 · 逐行绿框", { text: "上排备注 / 下排触发词", cls: "lm-more" });
    const list = el("div", "lm-trig-mgr");
    draft.triggers.forEach((trig, index) => list.append(triggerRowEdit(trig, index)));
    if (!draft.triggers.length) list.append(el("div", "lm-empty-box", "还没有触发词。可点下方灰框添加，或把整段提示词按行拆成绿框。"));
    const addBox = mkButton("＋ 添加提示词 / 备注", "lm-tgadd", async () => {
      const res = await askFields({
        title: "添加触发词", confirmText: "添加",
        fields: [
          { key: "expr", label: "触发词（提示词）", multiline: true, rows: 3, required: true, placeholder: "例如：white hair, red eyes, 1girl" },
          { key: "note", label: "中文备注（这一行是什么）", placeholder: "例如：白发角色 / 校服（可选）" },
        ],
      });
      if (!res) return;
      draft.triggers.push({ note: res.note, expr: normExpr(res.expr) });
      renderDetail();
    });
    list.append(addBox);
    secTrig.append(list);

    const rawHead = el("div", "lm-sec-h");
    rawHead.style.marginTop = "11px";
    rawHead.append(el("span", "", "整段提示词 · 按行拆成绿框"));
    secTrig.append(rawHead);
    const raw = el("textarea", "lm-raw");
    raw.placeholder = "把整段提示词粘进来（一行一条）\nwhite hair, red eyes\nschool uniform, sailor collar";
    raw.value = draft.raw || "";
    raw.addEventListener("input", () => { draft.raw = raw.value; });
    secTrig.append(raw);
    const trigTools = el("div", "lm-trig-tools");
    trigTools.append(mkButton("按行拆分成绿框", "lm-btn sm", () => {
      const text = (draft.raw || "").trim();
      if (!text) { toast("先把整段提示词粘贴到上面的文本框（一行一条）", "warn"); return; }
      const lines = text.split(/\r?\n/).map(normExpr).filter(Boolean);
      let added = 0;
      for (const line of lines) {
        if (!draft.triggers.some(t => normExpr(t.expr) === line)) { draft.triggers.push({ note: "", expr: line }); added++; }
      }
      draft.raw = "";
      renderDetail();
      toast(added ? `已拆成 ${added} 条绿框，可继续点 ✎ 写中文备注` : "这些行都已在绿框中", added ? "ok" : "warn");
    }));
    const words = triggerLinesFromWords(item.civitai?.trainedWords);
    if (item.civitai) {
      const adoptBtn = mkButton("采用 C 站触发词" + (words.length ? `（${words.length}）` : ""), "lm-btn sm", () => {
        if (!words.length) { toast("C 站没有提供触发词", "warn"); return; }
        let added = 0;
        for (const line of words) {
          if (!draft.triggers.some(t => normExpr(t.expr) === line)) { draft.triggers.push({ note: "", expr: line }); added++; }
        }
        renderDetail();
        toast(added ? `已采用 ${added} 条 C 站触发词，可逐条写中文备注` : "C 站触发词都已在绿框中", added ? "ok" : "warn");
      });
      if (!words.length) adoptBtn.disabled = true;
      trigTools.append(adoptBtn);
    }
    secTrig.append(trigTools);
    secTrig.append(el("div", "lm-edit-hint dim", "绿框上排 = 中文备注（hover 冒 ✎ 可编辑），下排 = 触发词（过长省略显示，点 ⧉ 复制完整内容）。"));
    body.append(secTrig);

    const secDesc = section("作者简介 · 来自 TXT（只读）", { text: "只读 · 不随编辑资料修改", cls: "lm-ro-tag" });
    const desc = (item.description || "").trim();
    if (desc) secDesc.append(el("div", "lm-note" + (st.noteExpanded ? "" : " clamp"), desc));
    else secDesc.append(el("div", "lm-empty-box", "缺少 TXT 简介（编辑资料不会修改它；保存后可用「补齐资料」恢复）。"));
    body.append(secDesc);

    body.append(buildSourceSection(item, true));
  }

  function renderDetail() {
    editor.replaceChildren();
    const item = currentItem();
    if (!item) {
      const empty = el("div", "lm-ed-empty");
      empty.append(el("span", "lm-ed-empty-ico", "▦"), el("div", "", "点击卡片选择 LoRA 查看详细信息"), el("div", "", "悬停卡片可预览作者简介与标签；双击卡片可直接添加到节点。"));
      editor.append(empty);
      return;
    }
    const editing = st.editing && st.draft;
    const hero = el("div", "lm-ed-hero");
    let heroImg;
    if (item.has_image) {
      heroImg = el("img", "lm-ed-hero-img");
      heroImg.alt = ""; heroImg.src = coverUrl(item);
      heroImg.addEventListener("error", () => heroImg.replaceWith(placeholderBlock(item.stem)), { once: true });
      hero.append(heroImg);
    } else {
      hero.append(placeholderBlock(item.stem));
    }
    const coverBtn = mkButton("✎ 更换封面", "lm-hero-cover-btn", () => run(async () => {
      await uploadCoverForItem(item, async () => {
        await reload(false);
      });
    }), "从本地图片设置该 LoRA 的同名封面（会覆盖已有封面）");
    hero.append(coverBtn);
    const nameLine = el("div", "lm-ed-name");
    const star = el("button", "lm-ed-star" + (item.favorite ? " on" : ""), item.favorite ? "★" : "☆");
    star.type = "button"; star.title = item.favorite ? "取消收藏" : "收藏";
    star.addEventListener("click", event => { event.stopPropagation(); run(() => toggleFavorite(item)); });
    nameLine.append(el("span", "", item.name), star);
    hero.append(nameLine, el("div", "lm-ed-path", item.path));
    editor.append(hero);

    const ops = el("div", "lm-ed-ops");
    if (editing) {
      ops.append(mkButton("✕ 取消", "lm-btn", () => cancelEdit()), mkButton("✔ 保存资料", "lm-btn primary", () => saveEdit()));
    } else {
      ops.append(
        mkButton("＋ 添加到节点", "lm-btn primary", () => addItemToNode(item)),
        mkButton("✎ 编辑资料", "lm-btn", () => startEdit(item)),
        mkButton("🖼 封面", "lm-btn", () => run(async () => { await uploadCoverForItem(item, async () => { await reload(false); }); }), "从本地图片设置该 LoRA 的同名封面"),
      );
    }
    editor.append(ops);

    const body = el("div", "lm-ed-body");
    editor.append(body);
    if (editing) renderEditBody(body, item);
    else renderViewBody(body, item);

    if (editing && st.draft.tagFocus) {
      st.draft.tagFocus = false;
      requestAnimationFrame(() => {
        const input = body.querySelector(".lm-tag-input");
        if (input) { input.focus(); input.select(); }
      });
    }
  }

  /* ---------- events & lifecycle ---------- */

  overlay.addEventListener("keydown", event => {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      if (floatMenu) { closeFloatMenu(); return; }
      run(() => close(false));
    }
  });
  overlay.addEventListener("wheel", event => event.stopPropagation(), { passive: true });
  overlay.addEventListener("pointerdown", event => event.stopPropagation());

  async function close(force = false) {
    if (!force && st.editing && draftDirty()) {
      const ok = await askConfirm({
        title: "关闭管理器", message: "「编辑资料」还有未保存的修改，确定放弃并关闭吗？",
        confirmText: "放弃并关闭", danger: true,
      });
      if (!ok) return false;
    }
    hideHover();
    closeFloatMenu();
    overlay.remove();
    if (activeManager === api) activeManager = null;
    activeNode = null;
    return true;
  }

  const api = {
    close,
    refresh: () => reload(false),
    refreshFavView: () => { if (st.view === "favgroups") renderFavGroupsView(); renderSidebar(); },
  };
  document.body.append(overlay);
  setTimeout(() => searchInput.focus(), 30);
  reload(false);
  return api;
}

/* ======================================================================
 * Extension 注册
 * ==================================================================== */

app.registerExtension({
  name: "LoraManager.Next",
  setup() {
    ensureStyles();
    run(() => loadGroupFavs());
  },
  beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_TYPE) return;

    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      originalCreated?.apply(this, arguments);
      attachNodeUI(this);
    };

    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      originalConfigure?.apply(this, arguments);
      if (!this._lmDom) return;
      for (const name of HIDDEN_FIELDS) {
        const w = getWidget(this, name);
        if (w && !w.hidden) hideWidget(w);
      }
      pruneHiddenInputs(this);
      this._lmRender?.();
    };
  },
});
