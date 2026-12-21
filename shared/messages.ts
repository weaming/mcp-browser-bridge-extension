// 消息类型:content↔background、background↔host(native messaging 帧)。
// host 是 MCP 协议 ↔ 帧协议的翻译器。

import type { Action } from "./actions";

// ---------- 快照 ----------

export interface SnapshotOptions {
  viewportOnly?: boolean; // 仅返回视口内元素
  selector?: string; // 仅扫描匹配 CSS 容器内的可交互元素
  filter?: string; // 按文本/href/name/tag/role/value 子串过滤(忽略大小写)
  maxNodes?: number; // 最多返回元素数(默认 120,上限 500)
  includeRect?: boolean; // 是否包含坐标(默认 false,省 token)
}

export interface SnapshotNode {
  ref: number; // 1..N,本轮快照内唯一,按视口优先 + DOM 顺序
  tag: string; // BUTTON/A/INPUT/SELECT/TEXTAREA/...
  type?: string; // input[type]
  role?: string; // 非原生语义标签上的 ARIA role(如 div[role=button])
  text: string; // aria-label || placeholder || label || textContent,≤80 字符
  href?: string; // a[href](同源简化为相对路径),≤160
  name?: string; // input/select/textarea[name]
  visible: boolean;
  rect?: { x: number; y: number; w: number; h: number }; // 视口相对整数坐标(按需返回)
  disabled?: boolean;
  checked?: boolean;
  expanded?: boolean; // aria-expanded
  selected?: boolean; // aria-selected
  value?: string; // ≤60
  opts?: string[]; // select 选项文本,≤10 个
}

export interface Snapshot {
  url: string;
  title: string;
  ts: number;
  scroll: { x: number; y: number; vh: number; vw: number; sh?: number; sw?: number };
  totalNodes?: number; // 页面匹配的可交互元素总数(过滤隐藏后)
  visibleNodes?: number; // 视口内元素数
  truncated?: boolean; // 是否因 maxNodes 或 viewportOnly 被截断
  nodes: SnapshotNode[];
}

// ---------- 开发者元素/页面诊断(browser_inspect) ----------

export interface InspectResult {
  mode: "element" | "page";
  // element 模式
  tag?: string;
  id?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  rect?: { x: number; y: number; w: number; h: number };
  styles?: Record<string, string>;
  inShadowDom?: boolean;
  occludedBy?: string; // 中心点被其它元素遮挡时,记录顶部命中元素
  outerHtml?: string;
  // page 模式
  url?: string;
  title?: string;
  readyState?: string;
  viewport?: { vw: number; vh: number; dpr: number; sw: number; sh: number; sx: number; sy: number };
  iframes?: { src: string; name?: string }[];
  storage?: { localKeys: string[]; sessionKeys: string[] };
  failedResources?: { url: string; initiator: string; status?: number }[];
  hooks?: { network: boolean; console: boolean; webmcp: boolean };
}

// ---------- 控制台日志与异常抓包(browser_console) ----------

export type ConsoleLevel = "log" | "info" | "warn" | "error" | "debug" | "exception";

export interface ConsoleEntryView {
  id: number;
  level: ConsoleLevel;
  ts: number;
  text: string;
  stack?: string;
  source?: string;
}

export interface ConsoleReadView {
  installed: boolean;
  installedAt: number | null;
  total: number;
  dropped: number;
  nextId: number;
  entries: ConsoleEntryView[];
}

// ---------- content ↔ background ----------

export type ExtractFormat = "markdown" | "html" | "raw"; // raw:原始 body HTML(分析页面结构用)

export interface ExtractOptions {
  format?: ExtractFormat;
  selector?: string; // 仅提取指定容器内容
  maxChars?: number; // 最大返回字符数
  offset?: number; // 分页起始偏移
}

export type EvalWorld = "main" | "isolated"; // main=页面真实上下文(可读页面变量);isolated=content script 世界

export type ContentRequest =
  | { kind: "ping"; seq: number }
  | { kind: "snapshot"; seq: number; options?: SnapshotOptions }
  | { kind: "extract"; seq: number; format?: ExtractFormat; selector?: string; maxChars?: number; offset?: number }
  | { kind: "inspect"; seq: number; ref?: number; selector?: string }
  | { kind: "element-rect"; seq: number; ref?: number; selector?: string }
  | { kind: "execute"; seq: number; action: Action };

export type ContentResponse =
  | { kind: "pong"; seq: number }
  | { kind: "snapshot"; seq: number; url: string; title: string; snapshot: Snapshot }
  | { kind: "snapshot-error"; seq: number; code: "no-content" | "not-injectable"; message: string }
  | {
      kind: "extract-result";
      seq: number;
      ok: boolean;
      url?: string;
      title?: string;
      content?: string;
      fallback?: boolean;
      totalChars?: number;
      offset?: number;
      truncated?: boolean;
      message?: string;
    }
  | { kind: "inspect-result"; seq: number; ok: boolean; data?: InspectResult; message?: string }
  | {
      kind: "element-rect-result";
      seq: number;
      ok: boolean;
      rect?: { x: number; y: number; w: number; h: number };
      dpr?: number;
      message?: string;
    }
  | {
      kind: "execute-result";
      seq: number;
      ok: boolean;
      code?: "stale-ref" | "nav-error" | "rejected";
      detail?: string;
    };

// ---------- 网络抓包(页面内钩子的读取结果) ----------

export interface NetworkEntryView {
  id: number;
  kind: "fetch" | "xhr";
  method: string;
  url: string;
  status: number | null;
  ok: boolean | null;
  durationMs: number | null;
  startTs: number;
  requestHeaders?: Record<string, string>;
  requestHeadersRaw?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  responseBody?: string;
  responseBodyTruncated?: boolean;
  error?: string;
  note?: string;
}

export interface NetworkReadView {
  installed: boolean;
  installedAt: number | null;
  total: number; // 缓冲区现有条数
  dropped: number; // 因超出上限被丢弃的条数
  nextId: number;
  entries: NetworkEntryView[];
}

// ---------- WebMCP(W3C webmcp:页面经 document.modelContext 注册的工具) ----------

export interface WebMcpToolView {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>; // JSON Schema
  annotations?: {
    readOnlyHint?: boolean;
    untrustedContentHint?: boolean;
    consequentialHint?: boolean;
  };
  origin?: string; // 注册工具的文档来源(getTools 可返回跨 origin 的暴露工具)
}

export interface WebMcpProbeView {
  supported: boolean; // 页面是否提供 modelContext API
  api: string; // "document.modelContext" | "navigator.modelContext" | ""
  tools: WebMcpToolView[];
  error?: string; // API 存在但枚举失败(getTools 被拒等)时的原因
}

export interface WebMcpCallView {
  ok: boolean;
  name: string;
  result?: string; // executeTool 的字符串化结果
  durationMs?: number;
  error?: string;
  available?: string[]; // name 未命中时给出当前可调用的工具名
}

// ---------- 标签页信息 ----------

export interface TabInfo {
  id: number;
  title: string;
  url: string;
  active: boolean;
  pinned?: boolean;
}

// ---------- background ↔ host(native messaging 帧) ----------

export type NativeRequest =
  | { t: "snapshot"; seq: number; options?: SnapshotOptions }
  | { t: "extract"; seq: number; format?: ExtractFormat; selector?: string; maxChars?: number; offset?: number }
  | { t: "inspect"; seq: number; ref?: number; selector?: string }
  | { t: "execute"; seq: number; action: Action; tabId?: number }
  | { t: "list-tabs"; seq: number }
  | { t: "set-target"; seq: number; tabId: number }
  | { t: "get-target"; seq: number }
  | { t: "new-tab"; seq: number; url?: string; wait?: boolean; use?: boolean }
  | { t: "close-tab"; seq: number; tabId?: number }
  | { t: "activate-tab"; seq: number; tabId: number }
  | { t: "duplicate-tab"; seq: number; tabId?: number }
  | { t: "pin-tab"; seq: number; tabId?: number; pinned: boolean }
  | { t: "screenshot"; seq: number; maxWidth?: number; quality?: number; ref?: number; selector?: string }
  | { t: "get-port"; seq: number }
  | { t: "eval"; seq: number; code: string; world: EvalWorld; awaitResult: boolean; timeoutMs: number; maxChars?: number }
  | { t: "reload-ext"; seq: number }
  | {
      t: "net";
      seq: number;
      op: "install" | "list" | "clear";
      force?: boolean; // install:丢掉旧状态重建(修复被外部改坏的钩子)
      filter?: string;
      method?: string;
      failedOnly?: boolean;
      entryId?: number;
      limit?: number;
      includeBody?: boolean;
      includeHeaders?: boolean;
      redact?: boolean;
      sinceId?: number;
    }
  | {
      t: "console";
      seq: number;
      op: "install" | "list" | "clear";
      force?: boolean;
      level?: ConsoleLevel | "all" | "errors";
      filter?: string;
      limit?: number;
      sinceId?: number;
    }
  | {
      t: "webmcp";
      seq: number;
      op: "list" | "call";
      name?: string; // call:要调用的工具名
      args?: Record<string, unknown>; // call:工具入参(对象,匹配 inputSchema)
      timeoutMs?: number; // call:执行超时
    }
  | { t: "ping" };

export type NativeResponse =
  | { t: "snapshot"; seq: number; url: string; title: string; snapshot: Snapshot }
  | { t: "snapshot-error"; seq: number; code: string; message: string }
  | {
      t: "extract-result";
      seq: number;
      ok: boolean;
      url?: string;
      title?: string;
      content?: string;
      fallback?: boolean;
      totalChars?: number;
      offset?: number;
      truncated?: boolean;
      message?: string;
    }
  | { t: "inspect-result"; seq: number; ok: boolean; data?: InspectResult; message?: string }
  | {
      t: "execute-result";
      seq: number;
      ok: boolean;
      code?: "stale-ref" | "nav-error" | "rejected";
      detail?: string;
    }
  | { t: "tabs"; seq: number; tabs: TabInfo[] }
  | { t: "set-target-result"; seq: number; ok: boolean; message?: string }
  | {
      t: "target-info";
      seq: number;
      target: { tabId: number; title: string; url: string } | null;
      connected: boolean;
      mode: "follow" | "fixed"; // follow=跟随当前激活标签页;fixed=固定目标
    }
  | { t: "port-info"; seq: number; port: number }
  | {
      t: "new-tab-result";
      seq: number;
      ok: boolean;
      tabId?: number;
      title?: string;
      url?: string;
      message?: string;
    }
  | { t: "close-tab-result"; seq: number; ok: boolean; message?: string }
  | { t: "activate-tab-result"; seq: number; ok: boolean; message?: string }
  | { t: "duplicate-tab-result"; seq: number; ok: boolean; tabId?: number; message?: string }
  | { t: "pin-tab-result"; seq: number; ok: boolean; message?: string }
  | { t: "screenshot-result"; seq: number; ok: boolean; dataUrl?: string; message?: string }
  | { t: "eval-result"; seq: number; ok: boolean; value?: string; error?: string }
  | { t: "reload-result"; seq: number; ok: boolean; message?: string }
  | { t: "net-result"; seq: number; ok: boolean; op: string; snapshot?: NetworkReadView; message?: string }
  | { t: "console-result"; seq: number; ok: boolean; op: string; snapshot?: ConsoleReadView; message?: string }
  | {
      t: "webmcp-result";
      seq: number;
      ok: boolean;
      op: "list" | "call";
      probe?: WebMcpProbeView; // op=list 的探测结果
      result?: string; // op=call 的工具输出(字符串化)
      message?: string; // 失败原因
    }
  | { t: "pong" }
  | { t: "error"; seq: number; message: string };

// ---------- popup ↔ background ----------

export type PopupRequest = { kind: "get-status" } | { kind: "set-target"; tabId: number };

export type PopupResponse =
  | {
      kind: "status";
      connected: boolean; // 扩展是否持有 host 连接(Chrome 只保活一个 host)
      error?: string | null; // host 连接错误详情(排查用)
      target?: { tabId: number; title: string; url: string } | null;
      mode?: "follow" | "fixed";
      port?: number | null; // host 的 MCP 端口
      tab?: { id: number; title: string; url: string };
    };
