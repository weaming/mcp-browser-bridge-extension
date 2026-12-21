// content script:抓页面快照(可交互元素 + ref 编号)与执行操作指令。
// 快照时重建 refMap;执行按 ref 查 Map,页面重渲染导致 ref 失效或节点断连返回 stale-ref。

import {
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_FILES,
  UPLOAD_CHUNK_BYTES,
  type Action,
  type FormFillField,
  type UploadAction,
  type UploadFile,
} from "../shared/actions";
import type { ContentRequest, ContentResponse, InspectResult, Snapshot, SnapshotNode, SnapshotOptions } from "../shared/messages";
import { buildExtract, querySelectorDeep } from "./extract";

const SELECTOR = [
  "button",
  "a[href]",
  "input:not([type=\"hidden\"])",
  "select",
  "textarea",
  "[role=button]",
  "[role=link]",
  "[role=checkbox]",
  "[role=radio]",
  "[role=switch]",
  "[role=tab]",
  "[role=combobox]",
  "[role=menuitem]",
  "[role=option]",
  "[role=textbox]",
  "[role=searchbox]",
  "[contenteditable]:not([contenteditable=\"false\"])",
  "[tabindex]:not([tabindex=\"-1\"])",
  "summary",
  "[onclick]",
].join(", ");

const NATIVE_ROLE_TAGS = new Set(["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"]);
const DEFAULT_MAX_NODES = 120;
const MAX_SNAPSHOT_NODES = 500;

let refMap = new Map<number, HTMLElement>();

// ---------- 快照 ----------

function clamp(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function cleanWs(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function labelledByText(el: Element): string {
  const ids = el.getAttribute("aria-labelledby");
  if (!ids) return "";
  const parts: string[] = [];
  for (const id of ids.split(/\s+/)) {
    const ref = id ? document.getElementById(id) : null;
    const t = ref ? cleanWs(ref.textContent ?? "") : "";
    if (t) parts.push(t);
  }
  return parts.join(" ");
}

function formLabelText(el: Element): string {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    if (el.labels && el.labels.length > 0) {
      const t = cleanWs([...el.labels].map((l) => l.textContent ?? "").join(" "));
      if (t) return t;
    }
  }
  return "";
}

function nodeText(el: Element): string {
  const aria = el.getAttribute("aria-label");
  if (aria && aria.trim()) return clamp(cleanWs(aria), 80);
  const by = labelledByText(el);
  if (by) return clamp(by, 80);
  const ph = el.getAttribute("placeholder");
  if (ph && ph.trim()) return clamp(cleanWs(ph), 80);
  const lbl = formLabelText(el);
  if (lbl) return clamp(lbl, 80);
  const t = cleanWs(el.textContent ?? "");
  if (t) return clamp(t, 80);
  const title = el.getAttribute("title");
  if (title && title.trim()) return clamp(cleanWs(title), 80);
  const imgAlt = el.querySelector("img[alt]")?.getAttribute("alt");
  if (imgAlt && imgAlt.trim()) return clamp(cleanWs(imgAlt), 80);
  return "";
}

// 同源链接简化为相对路径以节省 token;忽略无意义锚点/javascript:
function formatHref(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "#" || /^javascript:/i.test(trimmed)) return undefined;
  try {
    const u = new URL(trimmed, location.href);
    if (u.origin === location.origin) {
      const rel = `${u.pathname}${u.search}${u.hash}`;
      return clamp(rel || "/", 160);
    }
    return clamp(u.href, 160);
  } catch {
    return clamp(trimmed, 160);
  }
}

interface Candidate {
  el: HTMLElement;
  rect: DOMRect;
  inViewport: boolean;
}

function describeCandidate(c: Candidate, includeRect: boolean): SnapshotNode {
  const { el, rect, inViewport } = c;
  const tag = el.tagName;
  const node: SnapshotNode = {
    ref: 0, // 稍后编号
    tag,
    text: nodeText(el),
    visible: inViewport,
  };
  const type = el.getAttribute("type");
  if (type) node.type = type;

  const role = el.getAttribute("role");
  if (role && !NATIVE_ROLE_TAGS.has(tag)) node.role = role;

  const href = formatHref(el.getAttribute("href"));
  if (href && href !== node.text) node.href = href;

  const name = el.getAttribute("name");
  if (name && name !== node.text && (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA")) {
    node.name = clamp(name, 40);
  }

  if (includeRect && rect.width > 0 && rect.height > 0) {
    node.rect = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
    };
  }

  if (el.getAttribute("aria-disabled") === "true") node.disabled = true;
  if (el.getAttribute("aria-checked") === "true") node.checked = true;
  const expanded = el.getAttribute("aria-expanded");
  if (expanded === "true" || expanded === "false") node.expanded = expanded === "true";
  if (el.getAttribute("aria-selected") === "true") node.selected = true;

  if (el instanceof HTMLInputElement) {
    if (el.disabled) node.disabled = true;
    if (el.checked) node.checked = true;
    if (el.type === "password") {
      if (el.value) node.value = "••••";
    } else if (el.value && el.type !== "checkbox" && el.type !== "radio") {
      node.value = clamp(el.value, 60);
    }
  } else if (el instanceof HTMLTextAreaElement) {
    if (el.disabled) node.disabled = true;
    if (el.value) node.value = clamp(el.value, 60);
  } else if (el instanceof HTMLSelectElement) {
    if (el.disabled) node.disabled = true;
    node.opts = [...el.options].slice(0, 10).map((o) => {
      const label = clamp(o.text.trim(), 40);
      return o.selected ? `*${label}` : label;
    });
    if (el.value) node.value = clamp(el.value, 60);
  } else if (el instanceof HTMLButtonElement) {
    if (el.disabled) node.disabled = true;
  }
  return node;
}

function matchesFilter(node: SnapshotNode, q: string): boolean {
  if (node.text.toLowerCase().includes(q)) return true;
  if (node.href?.toLowerCase().includes(q)) return true;
  if (node.name?.toLowerCase().includes(q)) return true;
  if (node.value?.toLowerCase().includes(q)) return true;
  if (node.tag.toLowerCase().includes(q)) return true;
  if (node.role?.toLowerCase().includes(q)) return true;
  if (node.type?.toLowerCase().includes(q)) return true;
  if (node.opts?.some((o) => o.toLowerCase().includes(q))) return true;
  return false;
}

function queryAllDeep(root: Document | Element | ShadowRoot, selector: string, out: HTMLElement[] = []): HTMLElement[] {
  for (const el of root.querySelectorAll<HTMLElement>(selector)) out.push(el);
  for (const el of root.querySelectorAll("*")) {
    if (el.shadowRoot) queryAllDeep(el.shadowRoot, selector, out);
  }
  return out;
}

function buildSnapshot(opts: SnapshotOptions = {}): Snapshot | { error: string } {
  let root: Document | Element | ShadowRoot = document;
  if (opts.selector) {
    try {
      const found = querySelectorDeep(document, opts.selector);
      if (!found) return { error: `未找到匹配容器: ${opts.selector}` };
      root = found.shadowRoot ?? found;
    } catch {
      return { error: `非法 CSS 选择器: ${opts.selector}` };
    }
  }

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const includeRect = opts.includeRect === true;
  const maxNodes = Math.min(Math.max(opts.maxNodes ?? DEFAULT_MAX_NODES, 1), MAX_SNAPSHOT_NODES);
  const filterQ = opts.filter?.trim().toLowerCase() || "";

  const visibleList: Candidate[] = [];
  const offscreenList: Candidate[] = [];

  // 单次遍历(含 open Shadow DOM):先用 rect.width/height 过滤隐藏子树,再 O(N) 分区
  for (const el of queryAllDeep(root, SELECTOR)) {
    const isFileInput = el instanceof HTMLInputElement && el.type === "file";
    const rect = el.getBoundingClientRect();

    if (!isFileInput) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (el.closest("[aria-hidden='true'], [inert]")) continue;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
    }

    const inViewport =
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom > 0 &&
      rect.top < vh &&
      rect.right > 0 &&
      rect.left < vw;

    if (inViewport) visibleList.push({ el, rect, inViewport: true });
    else offscreenList.push({ el, rect, inViewport: false });
  }

  const totalInteractive = visibleList.length + offscreenList.length;
  const pool = opts.viewportOnly ? visibleList : visibleList.concat(offscreenList);

  const nextRefMap = new Map<number, HTMLElement>();
  const nodes: SnapshotNode[] = [];
  let matchedTotal = 0;
  let matchedVisible = 0;

  if (!filterQ) {
    // 无 filter 时达到 maxNodes 立即停止 describeCandidate,避免在大页面做无用 DOM 读取
    matchedTotal = pool.length;
    matchedVisible = visibleList.length;
    const cap = Math.min(pool.length, maxNodes);
    for (let i = 0; i < cap; i++) {
      const cand = pool[i];
      const node = describeCandidate(cand, includeRect);
      node.ref = i + 1;
      nextRefMap.set(node.ref, cand.el);
      nodes.push(node);
    }
  } else {
    for (const cand of pool) {
      const node = describeCandidate(cand, includeRect);
      if (!matchesFilter(node, filterQ)) continue;
      matchedTotal++;
      if (cand.inViewport) matchedVisible++;
      if (nodes.length < maxNodes) {
        node.ref = nodes.length + 1;
        nextRefMap.set(node.ref, cand.el);
        nodes.push(node);
      }
    }
  }

  refMap = nextRefMap;

  const truncated =
    matchedTotal > nodes.length || (opts.viewportOnly === true && offscreenList.length > 0);

  return {
    url: location.href,
    title: document.title,
    ts: Date.now(),
    scroll: {
      x: Math.round(scrollX),
      y: Math.round(scrollY),
      vh,
      vw,
      sh: Math.round(document.documentElement.scrollHeight),
      sw: Math.round(document.documentElement.scrollWidth),
    },
    totalNodes: filterQ ? matchedTotal : totalInteractive,
    visibleNodes: matchedVisible,
    ...(truncated ? { truncated: true } : {}),
    nodes,
  };
}

// ---------- 执行 ----------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isInViewport(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
}

function ensureInView(el: HTMLElement): void {
  if (!isInViewport(el)) {
    el.scrollIntoView({ block: "center", behavior: "instant" });
  }
}

async function doClick(el: HTMLElement, button: "left" | "right" | "middle" = "left"): Promise<void> {
  ensureInView(el);
  el.focus();
  const rect = el.getBoundingClientRect();
  const coords = { clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 };
  const buttonCode = button === "left" ? 0 : button === "middle" ? 1 : 2;
  if (typeof PointerEvent !== "undefined") {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse", button: buttonCode, ...coords }));
  }
  el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: buttonCode, ...coords }));
  if (typeof PointerEvent !== "undefined") {
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "mouse", button: buttonCode, ...coords }));
  }
  el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: buttonCode, ...coords }));
  if (button === "left") {
    // dispatchEvent 不会可靠触发 a[href] 的默认导航,HTMLElement.click() 会执行原生激活行为。
    el.click();
  } else if (button === "right") {
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, ...coords }));
  } else {
    el.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: buttonCode, ...coords }));
  }
}

// 兼容 React 16+ / Vue 受控输入框的原生 setter 赋值
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

async function doType(el: HTMLElement, text: string, clear: boolean, submit = false): Promise<void> {
  ensureInView(el);
  el.focus();
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    let cleared = !clear;
    if (clear) {
      try {
        el.select();
        cleared = document.execCommand("delete");
      } catch {
        // email/number/date 等 input 类型不支持 select()
        cleared = false;
      }
      if (!cleared || el.value !== "") {
        setNativeValue(el, "");
      }
    }
    if (text.length > 0) {
      const before = el.value;
      let ok = false;
      try {
        ok = document.execCommand("insertText", false, text);
      } catch {
        ok = false;
      }
      if (!ok || el.value === before) {
        setNativeValue(el, clear ? text : before + text);
      }
    }
  } else {
    if (clear) {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand("delete");
    }
    if (text.length > 0) {
      const ok = document.execCommand("insertText", false, text);
      if (!ok) {
        el.textContent = clear ? text : (el.textContent ?? "") + text;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
  }
  if (submit) {
    doPress("Enter");
  }
}

const KEY_CODES: Record<string, { keyCode: number; code: string; key?: string }> = {
  Enter: { keyCode: 13, code: "Enter" },
  Escape: { keyCode: 27, code: "Escape" },
  Tab: { keyCode: 9, code: "Tab" },
  Backspace: { keyCode: 8, code: "Backspace" },
  Delete: { keyCode: 46, code: "Delete" },
  Space: { keyCode: 32, code: "Space", key: " " },
  " ": { keyCode: 32, code: "Space", key: " " },
  ArrowDown: { keyCode: 40, code: "ArrowDown" },
  ArrowUp: { keyCode: 38, code: "ArrowUp" },
  ArrowLeft: { keyCode: 37, code: "ArrowLeft" },
  ArrowRight: { keyCode: 39, code: "ArrowRight" },
  Home: { keyCode: 36, code: "Home" },
  End: { keyCode: 35, code: "End" },
  PageUp: { keyCode: 33, code: "PageUp" },
  PageDown: { keyCode: 34, code: "PageDown" },
};

function doPress(rawKey: string, modifiers: string[] = []): void {
  const el = (document.activeElement as HTMLElement | null) ?? document.body;
  const mapped = KEY_CODES[rawKey];
  const key = mapped?.key ?? rawKey;
  const keyCode = mapped?.keyCode ?? (rawKey.length === 1 ? rawKey.toUpperCase().charCodeAt(0) : 0);
  const code =
    mapped?.code ??
    (/^[a-zA-Z]$/.test(rawKey)
      ? `Key${rawKey.toUpperCase()}`
      : /^[0-9]$/.test(rawKey)
        ? `Digit${rawKey}`
        : "");
  const mod = {
    ctrlKey: modifiers.includes("ctrl"),
    shiftKey: modifiers.includes("shift"),
    altKey: modifiers.includes("alt"),
    metaKey: modifiers.includes("meta"),
  };
  for (const type of ["keydown", "keypress", "keyup"] as const) {
    const ev = new KeyboardEvent(type, { key, code, bubbles: true, cancelable: true, ...mod });
    Object.defineProperty(ev, "keyCode", { value: keyCode });
    Object.defineProperty(ev, "which", { value: keyCode });
    el.dispatchEvent(ev);
  }
  // 合成键盘事件不会触发浏览器原生表单提交;无修饰键的 Enter 用 requestSubmit 兜底
  if (key === "Enter" && modifiers.length === 0) {
    const form = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.form : null;
    form?.requestSubmit?.();
  }
}

function doDblClick(el: HTMLElement): void {
  ensureInView(el);
  el.focus();
  const rect = el.getBoundingClientRect();
  const coords = { clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 };
  for (const type of ["mousedown", "mouseup", "click", "mousedown", "mouseup", "dblclick"] as const) {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...coords }));
  }
}

async function doHighlight(el: HTMLElement): Promise<void> {
  ensureInView(el);
  const originalOutline = el.style.outline;
  const originalOffset = el.style.outlineOffset;
  el.style.outline = "3px solid #ffb454";
  el.style.outlineOffset = "2px";
  await sleep(1200);
  el.style.outline = originalOutline;
  el.style.outlineOffset = originalOffset;
}

function doDrag(from: HTMLElement, to: HTMLElement): void {
  ensureInView(from);
  const fromRect = from.getBoundingClientRect();
  const toRect = to.getBoundingClientRect();
  const data = new DataTransfer();
  const fromCoords = { clientX: fromRect.x + fromRect.width / 2, clientY: fromRect.y + fromRect.height / 2 };
  const toCoords = { clientX: toRect.x + toRect.width / 2, clientY: toRect.y + toRect.height / 2 };

  from.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: data, ...fromCoords }));
  to.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: data, ...toCoords }));
  to.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: data, ...toCoords }));
  to.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data, ...toCoords }));
  from.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: data, ...toCoords }));
}

function doSelect(el: HTMLElement, value: string): { ok: true } | { ok: false; detail: string } {
  if (!(el instanceof HTMLSelectElement)) return { ok: false, detail: "非 select 元素" };
  const opts = [...el.options];
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  let idx = opts.findIndex((o) => o.value === value);
  if (idx === -1) idx = opts.findIndex((o) => o.text.trim() === trimmed);
  if (idx === -1) idx = opts.findIndex((o) => o.value.toLowerCase() === lower || o.text.trim().toLowerCase() === lower);

  if (idx === -1) {
    const avail = opts.slice(0, 10).map((o) => o.text.trim() || o.value).join("|");
    return { ok: false, detail: `未找到选项 "${value}"(可用: ${avail})` };
  }
  el.selectedIndex = idx;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true };
}

const NON_TEXT_INPUT_TYPES = new Set(["checkbox", "radio", "file", "button", "submit", "reset", "image"]);
const CHECKABLE_ROLES = new Set(["checkbox", "switch", "radio"]);

async function doFormFill(fields: FormFillField[], submitRef?: number): Promise<{ ok: boolean; code?: "stale-ref" | "rejected"; detail?: string }> {
  for (const f of fields) {
    const el = refMap.get(f.ref);
    if (!el || !el.isConnected) {
      return { ok: false, code: "stale-ref", detail: `ref ${f.ref} 不存在或已失效，请重新获取快照` };
    }
    if (f.checked !== undefined) {
      if (el instanceof HTMLInputElement && el.type === "checkbox") {
        if (el.checked !== f.checked) await doClick(el, "left");
      } else if (el instanceof HTMLInputElement && el.type === "radio") {
        if (!f.checked) {
          return { ok: false, code: "rejected", detail: `ref ${f.ref}: radio 不支持取消勾选(checked=false)，请勾选同组其他选项` };
        }
        if (!el.checked) await doClick(el, "left");
      } else {
        const role = el.getAttribute("role") ?? "";
        if (!CHECKABLE_ROLES.has(role) && !el.hasAttribute("aria-checked")) {
          return { ok: false, code: "rejected", detail: `ref ${f.ref} (<${el.tagName.toLowerCase()}>) 不支持 checked 勾选操作` };
        }
        if (role === "radio" && !f.checked) {
          return { ok: false, code: "rejected", detail: `ref ${f.ref}: role=radio 不支持取消勾选(checked=false)` };
        }
        const cur = el.getAttribute("aria-checked") === "true";
        if (cur !== f.checked) await doClick(el, "left");
      }
    } else if (f.value !== undefined) {
      if (el instanceof HTMLSelectElement) {
        const r = doSelect(el, f.value);
        if (!r.ok) return { ok: false, code: "rejected", detail: `ref ${f.ref}: ${r.detail}` };
      } else if (
        (el instanceof HTMLInputElement && !NON_TEXT_INPUT_TYPES.has(el.type)) ||
        el instanceof HTMLTextAreaElement ||
        el.isContentEditable
      ) {
        await doType(el, f.value, f.clear !== false, false);
      } else {
        return { ok: false, code: "rejected", detail: `ref ${f.ref} (<${el.tagName.toLowerCase()}>) 不支持 value 赋值` };
      }
    } else if (f.text !== undefined) {
      if (el instanceof HTMLSelectElement) {
        return { ok: false, code: "rejected", detail: `ref ${f.ref} 是 <select> 下拉框，请改用 value 字段而非 text` };
      }
      if (el instanceof HTMLInputElement && NON_TEXT_INPUT_TYPES.has(el.type)) {
        return { ok: false, code: "rejected", detail: `ref ${f.ref} (<input type=${el.type}>) 不支持文本输入` };
      }
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) {
        return { ok: false, code: "rejected", detail: `ref ${f.ref} (<${el.tagName.toLowerCase()}>) 不可输入文本` };
      }
      await doType(el, f.text, f.clear === true, false);
    }
  }
  if (submitRef !== undefined) {
    const btn = refMap.get(submitRef);
    if (!btn || !btn.isConnected) {
      return { ok: false, code: "stale-ref", detail: `submit_ref ${submitRef} 不存在或已失效` };
    }
    await doClick(btn, "left");
  }
  return { ok: true };
}

function doScroll(el: HTMLElement | undefined, dir: string, amount?: number): void {
  if (el) {
    el.scrollIntoView({ block: "center", behavior: "instant" });
    return;
  }
  const sign = dir === "up" || dir === "left" ? -1 : 1;
  const amt = amount ?? Math.round(window.innerHeight * 0.75);
  if (dir === "up" || dir === "down") {
    window.scrollBy({ top: sign * amt, behavior: "instant" });
  } else {
    window.scrollBy({ left: sign * amt, behavior: "instant" });
  }
}

function doHover(el: HTMLElement): void {
  ensureInView(el);
  const rect = el.getBoundingClientRect();
  const coords = { clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 };
  if (typeof PointerEvent !== "undefined") {
    for (const type of ["pointerover", "pointerenter", "pointermove"] as const) {
      el.dispatchEvent(new PointerEvent(type, { bubbles: type !== "pointerenter", cancelable: true, pointerType: "mouse", ...coords }));
    }
  }
  for (const type of ["mouseover", "mouseenter", "mousemove"] as const) {
    el.dispatchEvent(new MouseEvent(type, { bubbles: type !== "mouseenter", cancelable: true, ...coords }));
  }
}

const DEFAULT_WAIT_UI_TIMEOUT_MS = 5000;

function uiCondPresent(selector?: string, text?: string): boolean {
  if (selector) {
    return document.querySelector(selector) !== null;
  }
  if (text) {
    // 先用 textContent 快速预筛(零重排),命中后再用 innerText 确认可见文本
    const body = document.body;
    if (!body) return false;
    if (!(body.textContent ?? "").includes(text)) return false;
    return (body.innerText ?? "").includes(text);
  }
  return false;
}

function waitForUiCondition(
  selector: string | undefined,
  text: string | undefined,
  timeoutMs: number,
  gone: boolean,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  if (selector) {
    try {
      document.querySelector(selector);
    } catch {
      return Promise.resolve({ ok: false, detail: `非法 CSS 选择器: ${selector}` });
    }
  }
  const isMet = () => (gone ? !uiCondPresent(selector, text) : uiCondPresent(selector, text));
  if (isMet()) return Promise.resolve({ ok: true });

  return new Promise((resolve) => {
    let done = false;
    let throttleTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (res: { ok: true } | { ok: false; detail: string }) => {
      if (done) return;
      done = true;
      observer?.disconnect();
      if (throttleTimer !== null) clearTimeout(throttleTimer);
      clearInterval(pollTimer);
      clearTimeout(timeoutTimer);
      resolve(res);
    };

    const check = () => {
      if (isMet()) finish({ ok: true });
    };
    // 合并高频 DOM 变更(50ms 节流),避免动态页频繁触发 innerText 重排
    const scheduleCheck = () => {
      if (done || throttleTimer !== null) return;
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        check();
      }, 50);
    };

    let observer: MutationObserver | null = null;
    try {
      observer = new MutationObserver(scheduleCheck);
      // 不监听 attributes(动画/hover 高频触发);属性导致的显隐变化由 200ms pollTimer 兜底
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    } catch {
      observer = null;
    }
    const pollTimer = setInterval(check, 200);
    const timeoutTimer = setTimeout(() => {
      const what = selector ? `selector ${selector}` : `文本 "${text}"`;
      finish({ ok: false, detail: `等待超时(${timeoutMs}ms):${what} ${gone ? "仍未消失" : "未出现"}` });
    }, timeoutMs);
  });
}

interface PendingUpload {
  id: string;
  input: HTMLInputElement;
  files: (UploadFile & { parts: Uint8Array<ArrayBuffer>[]; received: number })[];
  timer?: ReturnType<typeof setTimeout>;
}

let pendingUpload: PendingUpload | undefined;

function clearUpload(): void {
  clearTimeout(pendingUpload?.timer);
  pendingUpload = undefined;
}

function validateFileInput(el: Element | undefined, count: number): asserts el is HTMLInputElement {
  if (!(el instanceof HTMLInputElement) || el.type !== "file" || !el.isConnected) {
    throw new Error("文件输入框已失效，请重新获取快照");
  }
  if (el.matches(":disabled")) throw new Error("文件输入框已禁用");
  if (count > 1 && !el.multiple) throw new Error("该输入框只接受一个文件");
}

function handleUpload(action: UploadAction): void {
  if (action.step === "start") {
    if (pendingUpload) throw new Error("此页面已有文件传输正在进行");
    const { files } = action;
    if (files.length < 1 || files.length > MAX_UPLOAD_FILES ||
        files.reduce((total, file) => total + file.size, 0) > MAX_UPLOAD_BYTES) {
      throw new Error("文件数量或总大小超限");
    }
    const input = refMap.get(action.ref);
    validateFileInput(input, files.length);
    pendingUpload = {
      id: action.id, input,
      files: files.map((file) => ({ ...file, parts: [], received: 0 })),
      timer: setTimeout(clearUpload, 30_000),
    };
    return;
  }

  const upload = pendingUpload;
  if (action.step === "cancel") {
    if (upload?.id === action.id) clearUpload();
    return;
  }
  if (!upload || upload.id !== action.id) throw new Error("文件传输已失效，请重新获取快照");

  if (action.step === "chunk") {
    const file = upload.files[action.index];
    if (action.data.length > Math.ceil(UPLOAD_CHUNK_BYTES / 3) * 4) throw new Error("文件分块过大");
    const bytes = Uint8Array.from(atob(action.data), (char) => char.charCodeAt(0));
    if (!file || file.received + bytes.length > file.size) throw new Error("文件分块与元数据不匹配");
    file.parts.push(bytes);
    file.received += bytes.length;
    clearTimeout(upload.timer);
    upload.timer = setTimeout(clearUpload, 30_000);
    return;
  }

  clearUpload();
  validateFileInput(upload.input, upload.files.length);
  const selection = new DataTransfer();
  for (const file of upload.files) {
    if (file.received !== file.size) throw new Error(`文件传输不完整: ${file.name}`);
    selection.items.add(new File(file.parts, file.name, { type: file.type, lastModified: file.lastModified }));
  }
  upload.input.files = selection.files;
  upload.input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  upload.input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function execute(action: Action): Promise<ContentResponse> {
  if (action.action === "upload") {
    try {
      handleUpload(action);
      return { kind: "execute-result", seq: 0, ok: true };
    } catch (err) {
      if (pendingUpload?.id === action.id) clearUpload();
      return { kind: "execute-result", seq: 0, ok: false, code: "rejected", detail: String(err) };
    }
  }
  if (action.action === "wait_for") {
    if (action.ms !== undefined) {
      await sleep(action.ms);
      return { kind: "execute-result", seq: 0, ok: true };
    }
    const timeoutMs = action.timeoutMs ?? DEFAULT_WAIT_UI_TIMEOUT_MS;
    const res = await waitForUiCondition(action.selector, action.text, timeoutMs, action.gone === true);
    if (res.ok) return { kind: "execute-result", seq: 0, ok: true };
    return { kind: "execute-result", seq: 0, ok: false, code: "rejected", detail: res.detail };
  }
  // goto/back/refresh 已由 background.ts 原生执行并等待加载完成
  if (action.action === "press") {
    doPress(action.key, action.modifiers);
    return { kind: "execute-result", seq: 0, ok: true };
  }

  try {
    if (action.action === "form_fill") {
      const r = await doFormFill(action.fields, action.submitRef);
      return { kind: "execute-result", seq: 0, ok: r.ok, code: r.code, detail: r.detail };
    }
    if (action.action === "scroll") {
      const el = action.ref !== undefined ? refMap.get(action.ref) : undefined;
      if (action.ref !== undefined && (!el || !el.isConnected)) {
        return { kind: "execute-result", seq: 0, ok: false, code: "stale-ref", detail: `ref ${action.ref} 已失效，请重新获取快照` };
      }
      doScroll(el, action.dir, action.amount);
      return { kind: "execute-result", seq: 0, ok: true };
    }
    if (action.action === "drag") {
      const from = refMap.get(action.fromRef);
      const to = refMap.get(action.toRef);
      if (!from || !from.isConnected || !to || !to.isConnected) {
        return { kind: "execute-result", seq: 0, ok: false, code: "stale-ref", detail: "拖拽源/目标 ref 不存在或已失效，请重新获取快照" };
      }
      doDrag(from, to);
      return { kind: "execute-result", seq: 0, ok: true };
    }

    const el = refMap.get(action.ref ?? -1);
    if (!el || !el.isConnected) {
      return {
        kind: "execute-result",
        seq: 0,
        ok: false,
        code: "stale-ref",
        detail: `ref ${action.ref} ${el ? "已从页面移除" : "不存在"}(refMap ${refMap.size})，请重新调用 browser_snapshot`,
      };
    }

    switch (action.action) {
      case "click":
        await doClick(el, action.button);
        break;
      case "type":
        await doType(el, action.text, action.clear === true, action.submit === true);
        break;
      case "dblclick":
        doDblClick(el);
        break;
      case "highlight":
        await doHighlight(el);
        break;
      case "select": {
        const res = doSelect(el, action.value);
        if (!res.ok) {
          return { kind: "execute-result", seq: 0, ok: false, code: "rejected", detail: res.detail };
        }
        break;
      }
      case "hover":
        doHover(el);
        break;
    }
    return { kind: "execute-result", seq: 0, ok: true };
  } catch (err) {
    return { kind: "execute-result", seq: 0, ok: false, code: "rejected", detail: String(err) };
  }
}

// ---------- 消息 ----------

// 幂等注入:静态 content_scripts 与动态 executeScript 可能重复注入;
// 扩展重载后旧实例不会自动移除:每次注入都注册监听并广播"接管",旧实例收到后退场。
declare global {
  interface Window {
    __browserBridgeInjected?: boolean; // 是否已有实例(诊断信息)
    __browserBridgeInstanceSeq?: number; // 本 frame 注入过多少次
    __browserBridgeCleanup?: () => void; // 上一实例的退场钩子(同 world 共享 window)
  }
}

const INSTANCE_ID = Math.random().toString(36).slice(2);

let retired = false;

function retire(): void {
  if (retired) return;
  retired = true;
  clearUpload();
  try {
    chrome.runtime.onMessage.removeListener(handleMessage);
  } catch {
    // 扩展重载后旧上下文已失效,靠 retired 标志拦下后续消息
  }
  refMap = new Map();
}

const INSPECT_STYLE_PROPS = [
  "display", "position", "visibility", "opacity", "zIndex",
  "overflow", "pointerEvents", "cursor", "color", "backgroundColor", "fontSize",
] as const;

function briefTag(el: Element): string {
  const id = el.id ? `#${el.id}` : "";
  const cls = typeof el.className === "string" && el.className.trim()
    ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
    : "";
  return `<${el.tagName.toLowerCase()}${id}${cls}>`;
}

function resolveElement(ref?: number, selector?: string): { el: HTMLElement } | { error: string } {
  if (ref !== undefined) {
    const el = refMap.get(ref);
    if (!el || !el.isConnected) return { error: `ref ${ref} 不存在或已失效，请重新调用 browser_snapshot` };
    return { el };
  }
  if (selector) {
    try {
      const el = querySelectorDeep(document, selector);
      if (!el) return { error: `未找到匹配元素: ${selector}` };
      return { el: el as HTMLElement };
    } catch {
      return { error: `非法 CSS 选择器: ${selector}` };
    }
  }
  return { error: "需提供 ref 或 selector" };
}

function buildInspect(ref?: number, selector?: string): { ok: true; data: InspectResult } | { ok: false; message: string } {
  if (ref !== undefined || selector) {
    const found = resolveElement(ref, selector);
    if ("error" in found) return { ok: false, message: found.error };
    const { el } = found;
    const rect = el.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    const styles: Record<string, string> = {};
    for (const prop of INSPECT_STYLE_PROPS) {
      const v = cs[prop];
      if (v) styles[prop] = v;
    }
    const attrs: Record<string, string> = {};
    for (const a of [...el.attributes].slice(0, 20)) {
      if (a.name === "style" || a.name === "class") continue;
      attrs[a.name] = clamp(a.value, 120);
    }
    let occludedBy: string | undefined;
    if (rect.width > 0 && rect.height > 0) {
      const cx = rect.x + rect.width / 2;
      const cy = rect.y + rect.height / 2;
      if (cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight) {
        const rootNode = el.getRootNode();
        const topEl =
          rootNode instanceof ShadowRoot && typeof rootNode.elementFromPoint === "function"
            ? rootNode.elementFromPoint(cx, cy)
            : document.elementFromPoint(cx, cy);
        if (topEl && topEl !== el && !el.contains(topEl) && !topEl.contains(el)) {
          occludedBy = briefTag(topEl);
        }
      }
    }
    const classes = typeof el.className === "string" && el.className.trim()
      ? el.className.trim().split(/\s+/).slice(0, 12)
      : undefined;
    return {
      ok: true,
      data: {
        mode: "element",
        tag: el.tagName.toLowerCase(),
        ...(el.id ? { id: el.id } : {}),
        ...(classes?.length ? { classes } : {}),
        ...(Object.keys(attrs).length ? { attrs } : {}),
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        styles,
        ...(el.getRootNode() instanceof ShadowRoot ? { inShadowDom: true } : {}),
        ...(occludedBy ? { occludedBy } : {}),
        outerHtml: clamp(el.outerHTML, 1500),
      },
    };
  }

  // 页面级开发概览(只读、紧凑、不暴露 storage value)
  const iframes = [...document.querySelectorAll("iframe")].slice(0, 15).map((f) => ({
    src: clamp(f.src || "(inline)", 160),
    ...(f.name ? { name: f.name } : {}),
  }));
  let localKeys: string[] = [];
  let sessionKeys: string[] = [];
  try { localKeys = Object.keys(localStorage).slice(0, 50); } catch { /* 跨域/隐私模式 */ }
  try { sessionKeys = Object.keys(sessionStorage).slice(0, 50); } catch { /* 跨域/隐私模式 */ }
  const failedResources: { url: string; initiator: string; status?: number }[] = [];
  try {
    for (const entry of performance.getEntriesByType("resource")) {
      const r = entry as PerformanceResourceTiming & { responseStatus?: number };
      if (typeof r.responseStatus === "number" && r.responseStatus >= 400) {
        failedResources.push({ url: clamp(r.name, 160), initiator: r.initiatorType, status: r.responseStatus });
        if (failedResources.length >= 20) break;
      }
    }
  } catch { /* ignore */ }
  return {
    ok: true,
    data: {
      mode: "page",
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      viewport: {
        vw: window.innerWidth,
        vh: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
        sw: Math.round(document.documentElement.scrollWidth),
        sh: Math.round(document.documentElement.scrollHeight),
        sx: Math.round(scrollX),
        sy: Math.round(scrollY),
      },
      ...(iframes.length ? { iframes } : {}),
      storage: { localKeys, sessionKeys },
      ...(failedResources.length ? { failedResources } : {}),
    },
  };
}

function getElementRect(ref?: number, selector?: string): ContentResponse {
  const found = resolveElement(ref, selector);
  if ("error" in found) {
    return { kind: "element-rect-result", seq: 0, ok: false, message: found.error };
  }
  const { el } = found;
  ensureInView(el);
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return { kind: "element-rect-result", seq: 0, ok: false, message: "目标元素尺寸为 0(不可见)" };
  }
  return {
    kind: "element-rect-result",
    seq: 0,
    ok: true,
    rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
    dpr: window.devicePixelRatio || 1,
  };
}

function handleMessage(msg: ContentRequest, _sender: unknown, sendResponse: (r: ContentResponse) => void): boolean {
  if (retired) return false;
  void (async () => {
    try {
      if (msg.kind === "ping") {
        sendResponse({ kind: "pong", seq: msg.seq } satisfies ContentResponse);
      } else if (msg.kind === "snapshot") {
        const s = buildSnapshot(msg.options);
        if ("error" in s) {
          sendResponse({
            kind: "snapshot-error",
            seq: msg.seq,
            code: "no-content",
            message: s.error,
          } satisfies ContentResponse);
        } else {
          sendResponse({
            kind: "snapshot",
            seq: msg.seq,
            url: s.url,
            title: s.title,
            snapshot: s,
          } satisfies ContentResponse);
        }
      } else if (msg.kind === "extract") {
        const r = buildExtract({
          format: msg.format,
          selector: msg.selector,
          maxChars: msg.maxChars,
          offset: msg.offset,
        });
        r.seq = msg.seq;
        sendResponse(r);
      } else if (msg.kind === "inspect") {
        const r = buildInspect(msg.ref, msg.selector);
        sendResponse({ kind: "inspect-result", seq: msg.seq, ...r } satisfies ContentResponse);
      } else if (msg.kind === "element-rect") {
        const r = getElementRect(msg.ref, msg.selector);
        r.seq = msg.seq;
        sendResponse(r);
      } else if (msg.kind === "execute") {
        const r = await execute(msg.action);
        r.seq = msg.seq;
        sendResponse(r);
      }
    } catch (err) {
      const detail = `页面执行异常: ${String(err)}`;
      if (msg.kind === "snapshot") {
        sendResponse({ kind: "snapshot-error", seq: msg.seq, code: "no-content", message: detail } satisfies ContentResponse);
      } else if (msg.kind === "extract") {
        sendResponse({ kind: "extract-result", seq: msg.seq, ok: false, message: detail } satisfies ContentResponse);
      } else if (msg.kind === "inspect") {
        sendResponse({ kind: "inspect-result", seq: msg.seq, ok: false, message: detail } satisfies ContentResponse);
      } else if (msg.kind === "element-rect") {
        sendResponse({ kind: "element-rect-result", seq: msg.seq, ok: false, message: detail } satisfies ContentResponse);
      } else {
        sendResponse({ kind: "execute-result", seq: msg.seq, ok: false, code: "rejected", detail } satisfies ContentResponse);
      }
    }
  })();
  return true; // 异步响应
}

if (typeof window.__browserBridgeCleanup === "function") {
  try {
    window.__browserBridgeCleanup();
  } catch {
    // 旧实例已失效,忽略
  }
}
window.__browserBridgeCleanup = retire;
window.__browserBridgeInjected = true;
window.__browserBridgeInstanceSeq = (window.__browserBridgeInstanceSeq ?? 0) + 1;

window.addEventListener("message", (e) => {
  const d = e.data as { type?: string; id?: string };
  if (d?.type === "browser-bridge-takeover" && d.id !== INSTANCE_ID) retire();
});

chrome.runtime.onMessage.addListener(handleMessage);
window.postMessage({ type: "browser-bridge-takeover", id: INSTANCE_ID }, "*");
