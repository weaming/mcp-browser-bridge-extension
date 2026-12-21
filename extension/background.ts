// background service worker:连接 native host(桥),
// 把 host 的帧请求转发到受控标签页的 content script,响应原路返回。
// 受控标签页由 popup 或 AI(browser_use_tab)设置。

import type {
  ConsoleReadView,
  ContentRequest,
  ContentResponse,
  InspectResult,
  NetworkReadView,
  NativeRequest,
  NativeResponse,
  PopupRequest,
  PopupResponse,
  WebMcpProbeView,
} from "../shared/messages";
import {
  callWebMcpTool,
  clearConsole,
  clearNetwork,
  evalInPage,
  installConsoleHook,
  installNetworkHook,
  readConsole,
  readNetwork,
  readWebMcpTools,
} from "./injected";

// 允许控制 http(s) 与本地 file:// 调试页(本地静态 HTML / Storybook / 构建产物)
function isControllableUrl(url?: string): boolean {
  return /^(?:https?|file):\/\//.test(url ?? "");
}

const HOST_NAME = "com.browserbridge";

let port: chrome.runtime.Port | null = null;
// 控制目标:null = 跟随模式(自动作用于当前激活标签页);非 null = 固定目标
let controlledTabId: number | null = null;
let lastError: string | null = null;
let mcpPort: number | null = null; // host 的 MCP 端口(供 popup 显示)
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1000; // 重连退避:1s 起,翻倍至 10s

// 向 host 查询 MCP 端口
function queryPort(): void {
  if (!port) return;
  try {
    port.postMessage({ t: "get-port", seq: Date.now() } satisfies NativeRequest);
  } catch {
    // 连接损坏,下次重连再查
  }
}

// ---------- 状态徽标(工具栏图标,状态一眼可见) ----------

function updateBadge(): void {
  if (!port) {
    chrome.action.setBadgeText({ text: "!" });
    chrome.action.setBadgeBackgroundColor({ color: "#ff6b6b" });
    return;
  }
  if (controlledTabId === null) {
    // 跟随模式:无徽标,保持透明(状态在 popup 里可看)
    chrome.action.setBadgeText({ text: "" });
  } else {
    chrome.action.setBadgeText({ text: "AI" });
    chrome.action.setBadgeBackgroundColor({ color: "#ffb454" });
  }
}

// 解析当前生效的控制目标:固定目标或(跟随模式)最近聚焦窗口的激活标签页。
// allowNonHttp=true 允许返回 chrome://newtab 等页面(供 browser_goto 跳转使用)。
async function resolveTargetTabId(allowNonHttp = false): Promise<number | null> {
  if (controlledTabId !== null) return controlledTabId;
  const isOk = (t?: chrome.tabs.Tab) =>
    t?.id !== undefined && (allowNonHttp || isControllableUrl(t.url));

  // 优先 lastFocusedWindow(用户切到终端/IDE 与 AI 对话时 currentWindow 可能为空)
  const [lastFocused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (isOk(lastFocused)) return lastFocused.id!;

  const [cur] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (isOk(cur)) return cur.id!;

  const activeTabs = await chrome.tabs.query({ active: true });
  const fallback = activeTabs.find(isOk);
  return fallback?.id ?? null;
}

// 先注册监听再发起导航(避免 reload/goBack 时误判旧页面的 complete 状态而提前放行)
function prepareTabLoadWait(tabId: number, timeoutMs = 12_000): { promise: Promise<void>; cancel: () => void } {
  let done = false;
  let cleanup = () => {};
  const promise = new Promise<void>((resolve) => {
    const finish = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    };
    const onUpdated = (id: number, info: chrome.tabs.OnUpdatedInfo) => {
      if (id === tabId && info.status === "complete") finish();
    };
    const onRemoved = (id: number) => {
      if (id === tabId) finish();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    const timer = setTimeout(finish, timeoutMs);
    cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      clearTimeout(timer);
    };
  });
  return { promise, cancel: cleanup };
}

// 新建标签页(创建后才拿到 tabId)专用:额外检查是否已加载完成
function waitForNewTabLoad(tabId: number, timeoutMs = 12_000): Promise<void> {
  const { promise, cancel } = prepareTabLoadWait(tabId, timeoutMs);
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      cancel();
      resolve();
    };
    void promise.then(done);
    void chrome.tabs.get(tabId).then((t) => {
      if (t.status === "complete" && t.url && !t.pendingUrl) done();
    }).catch(done);
  });
}

// 每个标签页只动态注入一次 content script(避免多实例竞争);
// 页面导航(loading)或关闭时清除记录,下次操作重新注入
const injectedTabs = new Set<number>();

// 页面里的 content script 是否还活着:扩展重载后旧实例的扩展上下文已失效,
// 既收不到也回不了消息。只有确认它已死才重新注入。
async function isContentScriptAlive(tabId: number): Promise<boolean> {
  try {
    const resp = (await chrome.tabs.sendMessage(tabId, {
      kind: "ping",
      seq: -1,
    } satisfies ContentRequest)) as ContentResponse | undefined;
    return resp?.kind === "pong";
  } catch {
    return false;
  }
}

async function ensureInjected(tabId: number): Promise<{ ok: true } | { ok: false; message: string }> {
  if (injectedTabs.has(tabId)) return { ok: true };
  if (await isContentScriptAlive(tabId)) {
    injectedTabs.add(tabId);
    return { ok: true };
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content-script.js"] });
    injectedTabs.add(tabId);
    return { ok: true };
  } catch (err) {
    // 注入失败时不标记为已注入,区分 file:// 权限与普通注入失败给出可操作提示
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.url?.startsWith("file://")) {
      return {
        ok: false,
        message: "无法注入到 file:// 页面:请在 chrome://extensions 打开本扩展详情并开启「允许访问文件网址」",
      };
    }
    return { ok: false, message: `无法注入脚本到目标页面(${String(err)})` };
  }
}

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "loading") injectedTabs.delete(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  injectedTabs.delete(tabId);
});

// 设置控制目标:tabId=-1 取消固定(回跟随模式);否则固定并激活/注入。
// 返回错误信息(null=成功)。popup 与 host 帧两个入口共用。
async function setControlledTab(tabId: number): Promise<string | null> {
  if (tabId === -1) {
    controlledTabId = null;
    updateBadge();
    return null;
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !isControllableUrl(tab.url)) {
    return "标签页不存在或不是 http(s)/file 页面";
  }
  controlledTabId = tabId;
  updateBadge();
  // 激活目标标签页并聚焦窗口,让用户看到正在控制哪个页面
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  if (tab.windowId !== undefined) {
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }
  const inj = await ensureInjected(tabId);
  if (!inj.ok) return inj.message;
  return null;
}

// 断线后立即安排重连(不等 alarm),失败时指数退避
function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (port) return; // 已连上
    if (ensurePort()) {
      reconnectDelay = 1000; // 成功,重置退避
      lastError = null;
    } else {
      reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
      scheduleReconnect();
    }
  }, reconnectDelay);
}

function ensurePort(): boolean {
  if (port) return true;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
    lastError = null;
  } catch (err) {
    lastError = `connectNative 失败: ${String(err)}`;
    port = null;
    updateBadge();
    return false;
  }
  port.onMessage.addListener((msg: NativeRequest | NativeResponse) => {
    // host 对查询的应答(扩展发起的 get-port 等)
    if (msg.t === "port-info") {
      mcpPort = msg.port;
      return;
    }
    void handleNative(msg as NativeRequest);
  });
  port.onDisconnect.addListener(() => {
    if (chrome.runtime.lastError) {
      lastError = `host 断开: ${chrome.runtime.lastError.message}`;
    }
    port = null;
    updateBadge();
    scheduleReconnect();
  });
  updateBadge();
  queryPort();
  return true;
}

async function handleNative(msg: NativeRequest): Promise<void> {
  if (msg.t === "ping") {
    port?.postMessage({ t: "pong" } satisfies NativeResponse);
    return;
  }
  if (msg.t === "list-tabs") {
    const tabs = await chrome.tabs.query({});
    const infos = tabs
      .filter((t) => t.id !== undefined && isControllableUrl(t.url))
      .map((t) => ({
        id: t.id!,
        title: t.title ?? "",
        url: t.url ?? "",
        active: t.active === true,
        ...(t.pinned !== undefined ? { pinned: t.pinned } : {}),
      }));
    port?.postMessage({ t: "tabs", seq: msg.seq, tabs: infos } satisfies NativeResponse);
    return;
  }
  if (msg.t === "get-target") {
    const mode: "follow" | "fixed" = controlledTabId === null ? "follow" : "fixed";
    const tabId = await resolveTargetTabId();
    let target: { tabId: number; title: string; url: string } | null = null;
    if (tabId !== null) {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (t) target = { tabId: t.id!, title: t.title ?? "", url: t.url ?? "" };
    }
    port?.postMessage({
      t: "target-info",
      seq: msg.seq,
      target,
      connected: port !== null,
      mode,
    } satisfies NativeResponse);
    return;
  }
  if (msg.t === "set-target") {
    const err = await setControlledTab(msg.tabId);
    // 成功时清掉历史错误(如受控标签页已关闭的提示),避免 popup 一直显示旧提示
    lastError = err;
    port?.postMessage({
      t: "set-target-result",
      seq: msg.seq,
      ok: err === null,
      message: err ?? (msg.tabId === -1 ? "已切换为跟随模式(控制当前激活标签页)" : `目标已更新`),
    } satisfies NativeResponse);
    return;
  }
  if (msg.t === "new-tab") {
    const tab = await chrome.tabs.create({ url: msg.url || undefined, active: true }).catch(() => null);
    if (!tab || tab.id === undefined) {
      port?.postMessage({ t: "new-tab-result", seq: msg.seq, ok: false, message: "创建标签页失败" } satisfies NativeResponse);
      return;
    }
    if (msg.use === true) {
      controlledTabId = tab.id;
      lastError = null;
      updateBadge();
    }
    if (msg.url && msg.wait !== false) {
      await waitForNewTabLoad(tab.id, 12_000);
    }
    const latest = await chrome.tabs.get(tab.id).catch(() => tab);
    port?.postMessage({
      t: "new-tab-result",
      seq: msg.seq,
      ok: true,
      tabId: latest.id,
      title: latest.title ?? "",
      url: latest.url ?? msg.url ?? "",
    } satisfies NativeResponse);
    return;
  }
  if (msg.t === "activate-tab") {
    const ok = await chrome.tabs
      .update(msg.tabId, { active: true })
      .then(() => true)
      .catch(() => false);
    port?.postMessage({
      t: "activate-tab-result",
      seq: msg.seq,
      ok,
      ...(ok ? {} : { message: "标签页不存在" }),
    } satisfies NativeResponse);
    return;
  }
  if (msg.t === "duplicate-tab") {
    const tabId = msg.tabId ?? (await resolveTargetTabId());
    const tab = tabId === null ? null : await chrome.tabs.duplicate(tabId).catch(() => null);
    if (!tab) {
      port?.postMessage({ t: "duplicate-tab-result", seq: msg.seq, ok: false, message: "复制标签页失败" } satisfies NativeResponse);
      return;
    }
    port?.postMessage({ t: "duplicate-tab-result", seq: msg.seq, ok: true, tabId: tab.id } satisfies NativeResponse);
    return;
  }
  if (msg.t === "pin-tab") {
    const tabId = msg.tabId ?? (await resolveTargetTabId());
    const ok = tabId === null ? false : await chrome.tabs.update(tabId, { pinned: msg.pinned }).then(() => true).catch(() => false);
    port?.postMessage({
      t: "pin-tab-result",
      seq: msg.seq,
      ok,
      ...(ok ? {} : { message: "标签页不存在" }),
    } satisfies NativeResponse);
    return;
  }
  if (msg.t === "screenshot") {
    const result = await captureScreenshot(msg.maxWidth, msg.quality, msg.ref, msg.selector);
    port?.postMessage({ t: "screenshot-result", seq: msg.seq, ...result } satisfies NativeResponse);
    return;
  }
  if (msg.t === "close-tab") {
    const tabId = msg.tabId ?? (await resolveTargetTabId(true));
    if (tabId === null) {
      port?.postMessage({
        t: "close-tab-result",
        seq: msg.seq,
        ok: false,
        message: "没有可关闭的标签页",
      } satisfies NativeResponse);
      return;
    }
    const ok = await chrome.tabs
      .remove(tabId)
      .then(() => true)
      .catch(() => false);
    port?.postMessage({
      t: "close-tab-result",
      seq: msg.seq,
      ok,
      ...(ok ? {} : { message: "标签页不存在或无法关闭" }),
    } satisfies NativeResponse);
    return;
  }
  if (msg.t === "reload-ext") {
    // 先回执再重载(重载会断开 native port、杀掉 host 进程)
    port?.postMessage({
      t: "reload-result",
      seq: msg.seq,
      ok: true,
      message: "扩展即将重载:host 会断开并在 ≤30s 内用新二进制重连",
    } satisfies NativeResponse);
    setTimeout(() => chrome.runtime.reload(), 150);
    return;
  }
  if (msg.t === "eval") {
    const tabId = await requireTarget(msg.seq);
    if (tabId === null) return;
    const world = msg.world === "isolated" ? "ISOLATED" : "MAIN";
    // executeScript 的 args 顶层不允许 undefined:未传 maxChars 时不能放进参数数组
    const evalArgs: Parameters<typeof evalInPage> = [msg.code, msg.awaitResult, msg.timeoutMs];
    if (msg.maxChars !== undefined) evalArgs[3] = msg.maxChars;
    const out = await runInPage(tabId, world, evalInPage, evalArgs);
    port?.postMessage({
      t: "eval-result",
      seq: msg.seq,
      ok: out.ok,
      value: out.ok ? (typeof out.value === "string" ? out.value : JSON.stringify(out.value)) : undefined,
      error: out.error,
    } satisfies NativeResponse);
    return;
  }
  if (msg.t === "webmcp") {
    const tabId = await requireTarget(msg.seq);
    if (tabId === null) return;
    if (msg.op === "call") {
      // 工具可能在页面里等用户输入,给足默认 15s,上限 30s
      const timeoutMs = Math.min(Math.max(msg.timeoutMs ?? 15_000, 1), 30_000);
      const out = await runInPage(tabId, "MAIN", callWebMcpTool, [msg.name ?? "", msg.args ?? {}, timeoutMs]);
      const call = out.ok ? (out.value as { ok?: boolean; result?: string; error?: string } | undefined) : undefined;
      port?.postMessage({
        t: "webmcp-result",
        seq: msg.seq,
        ok: out.ok && call?.ok === true,
        op: "call",
        result: call?.result,
        message: out.ok ? call?.error : out.error,
      } satisfies NativeResponse);
      return;
    }
    const out = await runInPage(tabId, "MAIN", readWebMcpTools, []);
    port?.postMessage({
      t: "webmcp-result",
      seq: msg.seq,
      ok: out.ok,
      op: "list",
      probe: out.ok ? (out.value as WebMcpProbeView) : undefined,
      message: out.ok ? undefined : out.error,
    } satisfies NativeResponse);
    return;
  }
  if (msg.t === "net") {
    const tabId = await requireTarget(msg.seq);
    if (tabId === null) return;
    const op = msg.op ?? "list";
    if (op === "install") {
      const out = await runInPage(tabId, "MAIN", installNetworkHook, [
        { maxEntries: NET_MAX_ENTRIES, maxBody: NET_MAX_BODY },
        msg.force === true,
      ]);
      const r = out.value as { reused?: boolean; total?: number } | undefined;
      port?.postMessage({
        t: "net-result",
        seq: msg.seq,
        ok: out.ok,
        op,
        message: out.ok
          ? r
            ? `钩子已安装(${r.reused ? "复用已有" : "新装/重建"}),缓冲区 ${r.total ?? 0} 条`
            : "钩子已安装"
          : out.error,
      } satisfies NativeResponse);
      return;
    }
    if (op === "clear") {
      const out = await runInPage(tabId, "MAIN", clearNetwork, []);
      const r = out.value as { cleared?: number } | undefined;
      port?.postMessage({
        t: "net-result",
        seq: msg.seq,
        ok: out.ok,
        op,
        message: out.ok ? `已清空 ${r?.cleared ?? 0} 条` : out.error,
      } satisfies NativeResponse);
      return;
    }
    const out = await runInPage(tabId, "MAIN", readNetwork, [
      {
        filter: msg.filter,
        method: msg.method,
        failedOnly: msg.failedOnly === true,
        entryId: msg.entryId,
        limit: Math.min(Math.max(msg.limit ?? 20, 1), 100),
        includeBody: msg.includeBody === true,
        includeHeaders: msg.includeHeaders,
        redact: msg.redact !== false,
        sinceId: msg.sinceId,
        maxBodyChars: 20_000,
      },
    ]);
    port?.postMessage({
      t: "net-result",
      seq: msg.seq,
      ok: out.ok,
      op,
      snapshot: out.ok ? (out.value as NetworkReadView) : undefined,
      message: out.error,
    } satisfies NativeResponse);
    return;
  }
  if (msg.t === "console") {
    const tabId = await requireTarget(msg.seq);
    if (tabId === null) return;
    const op = msg.op ?? "list";
    if (op === "install") {
      const out = await runInPage(tabId, "MAIN", installConsoleHook, [
        { maxEntries: CONSOLE_MAX_ENTRIES, maxMsgChars: CONSOLE_MAX_MSG },
        msg.force === true,
      ]);
      const r = out.value as { reused?: boolean; total?: number } | undefined;
      port?.postMessage({
        t: "console-result",
        seq: msg.seq,
        ok: out.ok,
        op,
        message: out.ok
          ? r
            ? `控制台钩子已安装(${r.reused ? "复用已有" : "新装/重建"}),缓冲区 ${r.total ?? 0} 条`
            : "控制台钩子已安装"
          : out.error,
      } satisfies NativeResponse);
      return;
    }
    if (op === "clear") {
      const out = await runInPage(tabId, "MAIN", clearConsole, []);
      const r = out.value as { cleared?: number } | undefined;
      port?.postMessage({
        t: "console-result",
        seq: msg.seq,
        ok: out.ok,
        op,
        message: out.ok ? `已清空 ${r?.cleared ?? 0} 条` : out.error,
      } satisfies NativeResponse);
      return;
    }
    const out = await runInPage(tabId, "MAIN", readConsole, [
      {
        level: msg.level,
        filter: msg.filter,
        limit: Math.min(Math.max(msg.limit ?? 30, 1), 100),
        sinceId: msg.sinceId,
      },
    ]);
    port?.postMessage({
      t: "console-result",
      seq: msg.seq,
      ok: out.ok,
      op,
      snapshot: out.ok ? (out.value as ConsoleReadView) : undefined,
      message: out.error,
    } satisfies NativeResponse);
    return;
  }

  // 导航类动作(goto/back/refresh)由 background 原生执行:
  // 1) 即使当前页是 chrome://newtab 或空白页也能正常跳转;
  // 2) 可等待加载完成,避免 AI 跳转后多一轮 wait_for。
  if (msg.t === "execute" && (msg.action.action === "goto" || msg.action.action === "back" || msg.action.action === "refresh")) {
    const allowNonHttp = msg.action.action === "goto";
    const tabId = msg.tabId ?? (await resolveTargetTabId(allowNonHttp));
    if (tabId === null) {
      port?.postMessage({
        t: "error",
        seq: msg.seq,
        message: "没有可控制的标签页:请先打开标签页或用 browser_new_tab 创建",
      } satisfies NativeResponse);
      return;
    }
    let waiter: { promise: Promise<void>; cancel: () => void } | null = null;
    try {
      injectedTabs.delete(tabId);
      if (msg.action.action === "goto") {
        if (msg.action.wait !== false) waiter = prepareTabLoadWait(tabId, 12_000);
        await chrome.tabs.update(tabId, { url: msg.action.url });
        if (waiter) await waiter.promise;
      } else if (msg.action.action === "back") {
        waiter = prepareTabLoadWait(tabId, 8_000);
        await chrome.tabs.goBack(tabId);
        await waiter.promise;
      } else {
        waiter = prepareTabLoadWait(tabId, 12_000);
        await chrome.tabs.reload(tabId);
        await waiter.promise;
      }
      port?.postMessage({ t: "execute-result", seq: msg.seq, ok: true } satisfies NativeResponse);
    } catch (err) {
      waiter?.cancel();
      port?.postMessage({
        t: "execute-result",
        seq: msg.seq,
        ok: false,
        code: "nav-error",
        detail: String(err),
      } satisfies NativeResponse);
    }
    return;
  }

  const targetTabId = msg.t === "execute" && msg.tabId !== undefined
    ? msg.tabId
    : await resolveTargetTabId();
  if (targetTabId === null) {
    port?.postMessage({
      t: "error",
      seq: msg.seq,
      message: "没有可控制的标签页:当前激活标签页需是 http(s)/file 页面,或用 browser_use_tab 固定目标",
    } satisfies NativeResponse);
    return;
  }
  const inj = await ensureInjected(targetTabId);
  if (!inj.ok) {
    port?.postMessage({ t: "error", seq: msg.seq, message: inj.message } satisfies NativeResponse);
    return;
  }
  let contentResp: ContentResponse | null = null;
  if (msg.t === "snapshot") {
    const req: ContentRequest = { kind: "snapshot", seq: msg.seq, options: msg.options };
    contentResp = await chrome.tabs.sendMessage(targetTabId, req).catch(() => null);
  } else if (msg.t === "extract") {
    const req: ContentRequest = {
      kind: "extract",
      seq: msg.seq,
      format: msg.format,
      selector: msg.selector,
      maxChars: msg.maxChars,
      offset: msg.offset,
    };
    contentResp = await chrome.tabs.sendMessage(targetTabId, req).catch(() => null);
  } else if (msg.t === "inspect") {
    const req: ContentRequest = { kind: "inspect", seq: msg.seq, ref: msg.ref, selector: msg.selector };
    contentResp = await chrome.tabs.sendMessage(targetTabId, req).catch(() => null);
  } else if (msg.t === "execute") {
    const req: ContentRequest = { kind: "execute", seq: msg.seq, action: msg.action };
    contentResp = await chrome.tabs.sendMessage(targetTabId, req).catch(() => null);
  }
  if (contentResp === null) {
    // content script 可能因页面刚重载而失联,清除缓存标记以便下次重试注入
    injectedTabs.delete(targetTabId);
    port?.postMessage({ t: "error", seq: msg.seq, message: "目标标签页不可达(已关闭或页面未就绪)" } satisfies NativeResponse);
    return;
  }
  if (contentResp.kind === "snapshot") {
    port?.postMessage({
      t: "snapshot",
      seq: contentResp.seq,
      url: contentResp.url,
      title: contentResp.title,
      snapshot: contentResp.snapshot,
    } satisfies NativeResponse);
  } else if (contentResp.kind === "snapshot-error") {
    port?.postMessage({
      t: "snapshot-error",
      seq: contentResp.seq,
      code: contentResp.code,
      message: contentResp.message,
    } satisfies NativeResponse);
  } else if (contentResp.kind === "extract-result") {
    port?.postMessage({
      t: "extract-result",
      seq: contentResp.seq,
      ok: contentResp.ok,
      url: contentResp.url,
      title: contentResp.title,
      content: contentResp.content,
      fallback: contentResp.fallback,
      totalChars: contentResp.totalChars,
      offset: contentResp.offset,
      truncated: contentResp.truncated,
      message: contentResp.message,
    } satisfies NativeResponse);
  } else if (contentResp.kind === "inspect-result") {
    let data: InspectResult | undefined = contentResp.data;
    if (contentResp.ok && data?.mode === "page") {
      // 补充 MAIN 世界钩子状态(network/console/webmcp),失败忽略
      const hookProbe = await runInPage(targetTabId, "MAIN", () => {
        const g = globalThis as unknown as Record<string, unknown>;
        const doc = typeof document !== "undefined" ? (document as unknown as Record<string, unknown>) : null;
        const nav = typeof navigator !== "undefined" ? (navigator as unknown as Record<string, unknown>) : null;
        return {
          network: Boolean(g.__browserBridgeNet),
          console: Boolean(g.__browserBridgeConsole),
          webmcp: Boolean(doc?.modelContext || nav?.modelContext),
        };
      }, []);
      if (hookProbe.ok && hookProbe.value) {
        data = { ...data, hooks: hookProbe.value as InspectResult["hooks"] };
      }
    }
    port?.postMessage({
      t: "inspect-result",
      seq: contentResp.seq,
      ok: contentResp.ok,
      ...(data ? { data } : {}),
      ...(contentResp.message ? { message: contentResp.message } : {}),
    } satisfies NativeResponse);
  } else if (contentResp.kind === "execute-result") {
    port?.postMessage({
      t: "execute-result",
      seq: contentResp.seq,
      ok: contentResp.ok,
      code: contentResp.code,
      detail: contentResp.detail,
    } satisfies NativeResponse);
  } else {
    port?.postMessage({
      t: "error",
      seq: msg.seq,
      message: `目标标签页返回了不匹配的响应: ${contentResp.kind}`,
    } satisfies NativeResponse);
  }
}

// ---------- 页面内执行 / 网络抓包(scripting 注入) ----------

// 网络/控制台钩子缓冲区上限
const NET_MAX_ENTRIES = 300;
const NET_MAX_BODY = 200_000;
const CONSOLE_MAX_ENTRIES = 300;
const CONSOLE_MAX_MSG = 2000;

interface InjectionOutcome {
  ok: boolean;
  value?: unknown;
  error?: string;
}

// 在受控标签页执行注入函数(world=MAIN 时运行在页面真实上下文)。
// 注入函数必须自包含(见 extension/injected.ts 顶部约束)。
async function runInPage<A extends unknown[], R>(
  tabId: number,
  world: "MAIN" | "ISOLATED",
  func: (...args: A) => R,
  args: A,
): Promise<InjectionOutcome> {
  try {
    const injection = { target: { tabId }, world, func, args } as unknown as Parameters<
      typeof chrome.scripting.executeScript
    >[0];
    const results = (await chrome.scripting.executeScript(injection)) as unknown as {
      result?: unknown;
      error?: unknown;
    }[];
    const first = results?.[0];
    if (!first) return { ok: false, error: "注入无返回(页面未就绪或其 frame 不可注入)" };
    if (first.error !== undefined) return { ok: false, error: String(first.error) };
    if (first.result === undefined || first.result === null) {
      return { ok: false, error: "注入未返回可用结果(页面可能正在刷新/导航,或返回值无法序列化)" };
    }
    return { ok: true, value: first.result };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// 目标页不可用时的统一错误响应(内部标签页/chrome:// 页面无法注入)
async function requireTarget(seq: number): Promise<number | null> {
  const tabId = await resolveTargetTabId();
  if (tabId === null) {
    port?.postMessage({
      t: "error",
      seq,
      message: "没有可控制的标签页:当前激活标签页需是 http(s)/file 页面,或用 browser_use_tab 固定目标",
    } satisfies NativeResponse);
  }
  return tabId;
}

// 截图编码上限要为 base64 和 native messaging 的 JSON 开销留出空间。
const SCREENSHOT_MAX_BYTES = 700 * 1024;
const DEFAULT_SCREENSHOT_MAX_WIDTH = 1280;
const DEFAULT_SCREENSHOT_QUALITY = 0.78;
const SCREENSHOT_QUALITIES = [0.78, 0.68, 0.58, 0.48, 0.38, 0.28] as const;

async function blobToDataUrl(blob: Blob): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error("blob 转 dataURL 失败"));
    reader.readAsDataURL(blob);
  });
}

interface CropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

async function encodeScreenshot(
  bitmap: ImageBitmap,
  maxWidth?: number,
  quality?: number,
  crop?: CropRect,
): Promise<string> {
  const srcX = crop ? crop.sx : 0;
  const srcY = crop ? crop.sy : 0;
  const srcW = crop ? crop.sw : bitmap.width;
  const srcH = crop ? crop.sh : bitmap.height;
  const targetMaxW = Math.min(Math.max(maxWidth ?? DEFAULT_SCREENSHOT_MAX_WIDTH, 320), 3840);
  const startQuality = Math.min(Math.max(quality ?? DEFAULT_SCREENSHOT_QUALITY, 0.2), 0.95);

  // 先按目标宽度缩放(兼顾清晰度、视觉 token 与传输速度);若仍超限再逐级降分辨率
  let scale = srcW > targetMaxW ? targetMaxW / srcW : 1;
  for (let attempt = 0; attempt < 3; attempt++) {
    const w = Math.max(1, Math.round(srcW * scale));
    const h = Math.max(1, Math.round(srcH * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建截图画布");
    ctx.drawImage(bitmap, srcX, srcY, srcW, srcH, 0, 0, w, h);

    const qualities = [startQuality, ...SCREENSHOT_QUALITIES.filter((q) => q < startQuality)];
    for (const q of qualities) {
      const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: q });
      if (blob.size <= SCREENSHOT_MAX_BYTES) return await blobToDataUrl(blob);
    }
    scale *= 0.75;
  }

  throw new Error(`截图压缩后仍超过 ${Math.round(SCREENSHOT_MAX_BYTES / 1024)}KB`);
}

async function captureScreenshot(
  maxWidth?: number,
  quality?: number,
  ref?: number,
  selector?: string,
): Promise<{ ok: boolean; dataUrl?: string; message?: string }> {
  const tabId = await resolveTargetTabId();
  if (tabId === null) return { ok: false, message: "没有可控制的标签页" };
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { ok: false, message: "标签页不存在" };
  // 截图需要目标页处于所在窗口的激活状态,切 tab 后稍等渲染合成避免截到旧页
  if (!tab.active) {
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    if (tab.windowId !== undefined) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  // 元素级截图:先滚入视口并获取元素 rect + dpr,捕获后裁剪,大幅省视觉 token
  let elemBox: { rect: { x: number; y: number; w: number; h: number }; dpr: number } | null = null;
  if (ref !== undefined || selector !== undefined) {
    const inj = await ensureInjected(tabId);
    if (!inj.ok) return { ok: false, message: inj.message };
    const rectResp = (await chrome.tabs
      .sendMessage(tabId, { kind: "element-rect", seq: -1, ref, selector } satisfies ContentRequest)
      .catch(() => null)) as ContentResponse | null;
    if (!rectResp || rectResp.kind !== "element-rect-result" || !rectResp.ok || !rectResp.rect) {
      return {
        ok: false,
        message: (rectResp?.kind === "element-rect-result" && rectResp.message) || "无法定位目标元素",
      };
    }
    elemBox = { rect: rectResp.rect, dpr: rectResp.dpr ?? 1 };
    await new Promise((r) => setTimeout(r, 100));
  }

  const capture = chrome.tabs.captureVisibleTab as unknown as (
    windowId: number,
    opts: { format: string },
  ) => Promise<string>;
  const png = await capture(tab.windowId, { format: "png" }).catch(() => null);
  if (!png) return { ok: false, message: "截图失败(页面不可见或窗口已最小化?)" };
  let bitmap: ImageBitmap | null = null;
  try {
    const blob = await (await fetch(png)).blob();
    bitmap = await createImageBitmap(blob);
    let crop: CropRect | undefined;
    if (elemBox) {
      const { rect, dpr } = elemBox;
      const pad = 8;
      const sx = Math.max(0, Math.min(bitmap.width - 1, Math.floor((rect.x - pad) * dpr)));
      const sy = Math.max(0, Math.min(bitmap.height - 1, Math.floor((rect.y - pad) * dpr)));
      const sw = Math.min(bitmap.width - sx, Math.max(1, Math.ceil((rect.w + pad * 2) * dpr)));
      const sh = Math.min(bitmap.height - sy, Math.max(1, Math.ceil((rect.h + pad * 2) * dpr)));
      crop = { sx, sy, sw, sh };
    }
    return { ok: true, dataUrl: await encodeScreenshot(bitmap, maxWidth, quality, crop) };
  } catch (err) {
    return { ok: false, message: `截图压缩失败: ${String(err)}` };
  } finally {
    bitmap?.close();
  }
}

// ---------- 受控标签页关闭时自动清理目标 ----------

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === controlledTabId) {
    controlledTabId = null;
    updateBadge();
    lastError = "受控标签页已关闭,已回到跟随模式(控制当前激活标签页)";
  }
});

// ---------- SW 保活 ----------
// MV3 service worker 空闲约 30s 会休眠,休眠会导致 native port 断开、
// host 进程被 Chrome 杀掉。用 alarm 周期性唤醒,保持 port 与 host 常驻。

const KEEPALIVE_ALARM = "keepalive";

function ensureKeepalive(): void {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
}

chrome.runtime.onInstalled.addListener(ensureKeepalive);
chrome.runtime.onStartup.addListener(ensureKeepalive);
ensureKeepalive();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  if (!port) {
    ensurePort();
  } else {
    try {
      port.postMessage({ t: "ping" });
    } catch {
      // 连接已损坏,下次 ensurePort 重建
    }
  }
});

// ---------- popup 消息 ----------

chrome.runtime.onMessage.addListener((msg: PopupRequest, _sender, sendResponse) => {
  ensurePort();
  if (msg.kind === "set-target") {
    void (async () => {
      const err = await setControlledTab(msg.tabId);
      // 成功时清掉历史错误(如受控标签页已关闭的提示),避免 popup 一直显示旧提示
      lastError = err;
      sendResponse({
        kind: "status",
        connected: port !== null,
        error: lastError,
        target: null,
        mode: controlledTabId === null ? "follow" : "fixed",
      } satisfies PopupResponse);
    })();
  } else if (msg.kind === "get-status") {
    void (async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const tabId = await resolveTargetTabId();
      let target: { tabId: number; title: string; url: string } | null = null;
      if (tabId !== null) {
        const t = await chrome.tabs.get(tabId).catch(() => null);
        if (t) target = { tabId: t.id!, title: t.title ?? "", url: t.url ?? "" };
      }
      sendResponse({
        kind: "status",
        connected: port !== null,
        error: lastError,
        target,
        mode: controlledTabId === null ? "follow" : "fixed",
        port: mcpPort,
        tab: tab ? { id: tab.id!, title: tab.title ?? "", url: tab.url ?? "" } : undefined,
      } satisfies PopupResponse);
    })();
  }
  return true;
});
