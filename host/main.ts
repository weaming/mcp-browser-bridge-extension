// browser-bridge host:唯一进程,两个角色:
// 1. native messaging host(stdin/stdout 帧协议)—— 与 Chrome 扩展通信
// 2. MCP server(Streamable HTTP,127.0.0.1:1234 起)—— 对 AI/程序暴露浏览器控制工具
//    SDK v2 双协议:modern 2026-07-28(server/discover 协商)+ legacy 2025 系列(无状态)
// 工具调用 → 帧请求 → 扩展执行 → 结果转 MCP 响应。
// BROWSER_BRIDGE_MOCK=1 时帧请求由内部模拟应答(无扩展也能测 MCP API)。

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { constants, open, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { encodeFrame, FrameReader } from "./native-protocol";
import {
  actionFromArgs,
  isValidPressKey,
  SCROLL_DIRS,
  BUTTONS,
  MODIFIERS,
  MAX_FORM_FILL_FIELDS,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_FILES,
  UPLOAD_CHUNK_BYTES,
  type Action,
  type UploadAction,
} from "../shared/actions";
import type {
  ConsoleLevel,
  ConsoleReadView,
  EvalWorld,
  ExtractFormat,
  InspectResult,
  NativeRequest,
  NativeResponse,
  NetworkReadView,
  Snapshot,
  SnapshotOptions,
} from "../shared/messages";

const START_PORT = Number(process.env.BROWSER_BRIDGE_PORT ?? 1234);
// 端口文件路径可覆盖(测试/多实例场景避免互相污染)
const PORT_FILE = process.env.BROWSER_BRIDGE_PORT_FILE ?? join(homedir(), ".browser-bridge", "port");
const MOCK = process.env.BROWSER_BRIDGE_MOCK === "1";
let port = START_PORT; // 实际监听端口,由下方端口探测决定

// 截图缓存目录:保存到本地文件,返回路径而非 base64;启动时清理 3 天前的缓存
const CACHE_DIR = process.env.BROWSER_BRIDGE_CACHE_DIR ?? join(homedir(), ".browser-bridge", "cache");
const CACHE_TTL_MS = 3 * 24 * 3600 * 1000;

function cleanCache(): void {
  const now = Date.now();
  let removed = 0;
  for (const f of readdirSync(CACHE_DIR)) {
    const p = join(CACHE_DIR, f);
    try {
      if (statSync(p).isFile() && now - statSync(p).mtimeMs > CACHE_TTL_MS) {
        unlinkSync(p);
        removed++;
      }
    } catch {
      // 文件可能已被移除,忽略
    }
  }
  if (removed > 0) console.error(`cache cleaned: removed ${removed} file(s) older than 3 days`);
}

mkdirSync(CACHE_DIR, { recursive: true });
cleanCache();
// 长运行时周期性清理(启动一次 + 每小时一次)
setInterval(cleanCache, 3600 * 1000).unref?.();

// ---------- native messaging 层(与扩展通信) ----------

const writer = Bun.stdout.writer();
let seq = 0;

interface Pending {
  resolve: (m: NativeResponse) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<number, Pending>();

type FrameRequest = Extract<NativeRequest, { seq: number }>;

function sendToExtension(msg: FrameRequest, timeoutMs = 10_000): Promise<NativeResponse> {
  if (MOCK) return mockRespond(msg);
  let frame: Uint8Array;
  try {
    frame = encodeFrame(msg);
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(msg.seq);
      reject(new Error("扩展无响应(超时)"));
    }, timeoutMs);
    pending.set(msg.seq, { resolve, reject, timer });
    try {
      writer.write(frame);
      writer.flush();
    } catch (err) {
      clearTimeout(timer);
      pending.delete(msg.seq);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

// mock 模式:模拟扩展的应答,便于无 Chrome 测试 MCP API
function mockRespond(msg: FrameRequest): Promise<NativeResponse> {
  const snap: Snapshot = {
    url: "https://example.com/mock",
    title: "Mock Page",
    ts: 0,
    scroll: { x: 0, y: 0, vh: 800, vw: 1200, sh: 1600, sw: 1200 },
    totalNodes: 2,
    visibleNodes: 2,
    nodes: [
      { ref: 1, tag: "BUTTON", text: "登录", visible: true, rect: { x: 10, y: 10, w: 80, h: 32 } },
      { ref: 2, tag: "INPUT", type: "text", text: "搜索", visible: true, rect: { x: 10, y: 50, w: 200, h: 30 } },
    ],
  };
  if (msg.t === "snapshot") {
    const q = msg.options?.filter?.trim().toLowerCase();
    const nodes = q ? snap.nodes.filter((n) => n.text.toLowerCase().includes(q)) : snap.nodes;
    return Promise.resolve({
      t: "snapshot",
      seq: msg.seq,
      url: snap.url,
      title: snap.title,
      snapshot: { ...snap, nodes, totalNodes: nodes.length },
    });
  }
  if (msg.t === "extract") {
    const full = "# Mock Page\n\n这是 mock 的正文 Markdown 内容。";
    const offset = msg.offset ?? 0;
    const maxChars = msg.maxChars ?? 16_000;
    const content = full.slice(offset, offset + maxChars);
    return Promise.resolve({
      t: "extract-result",
      seq: msg.seq,
      ok: true,
      url: "https://example.com/mock",
      title: "Mock Page",
      content,
      totalChars: full.length,
      offset,
      ...(offset + content.length < full.length ? { truncated: true } : {}),
    });
  }
  if (msg.t === "list-tabs") {
    return Promise.resolve({
      t: "tabs",
      seq: msg.seq,
      tabs: [
        { id: 1, title: "Mock Page", url: "https://example.com/mock", active: true },
        { id: 2, title: "另一个标签", url: "https://example.org", active: false },
      ],
    });
  }
  if (msg.t === "set-target") {
    return Promise.resolve({ t: "set-target-result", seq: msg.seq, ok: true, message: "Mock Page" });
  }
  if (msg.t === "get-target") {
    return Promise.resolve({
      t: "target-info",
      seq: msg.seq,
      target: { tabId: 1, title: "Mock Page", url: "https://example.com/mock" },
      connected: true,
      mode: "follow",
    });
  }
  if (msg.t === "get-port") {
    return Promise.resolve({ t: "port-info", seq: msg.seq, port: START_PORT });
  }
  if (msg.t === "new-tab") {
    return Promise.resolve({
      t: "new-tab-result",
      seq: msg.seq,
      ok: true,
      tabId: 99,
      title: "New Mock Tab",
      url: msg.url ?? "",
    });
  }
  if (msg.t === "close-tab") {
    return Promise.resolve({ t: "close-tab-result", seq: msg.seq, ok: true });
  }
  if (msg.t === "activate-tab") {
    return Promise.resolve({ t: "activate-tab-result", seq: msg.seq, ok: true });
  }
  if (msg.t === "duplicate-tab") {
    return Promise.resolve({ t: "duplicate-tab-result", seq: msg.seq, ok: true, tabId: 100 });
  }
  if (msg.t === "pin-tab") {
    return Promise.resolve({ t: "pin-tab-result", seq: msg.seq, ok: true });
  }
  if (msg.t === "screenshot") {
    return Promise.resolve({
      t: "screenshot-result",
      seq: msg.seq,
      ok: true,
      dataUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRg==", // mock 极小图片
    });
  }
  if (msg.t === "reload-ext") {
    return Promise.resolve({
      t: "reload-result",
      seq: msg.seq,
      ok: true,
      message: "mock 重载已触发",
    });
  }
  if (msg.t === "eval") {
    return Promise.resolve({
      t: "eval-result",
      seq: msg.seq,
      ok: true,
      value: JSON.stringify({ ok: true, type: "string", value: `mock-eval(${msg.code.slice(0, 20)})` }),
    });
  }
  if (msg.t === "net") {
    const allEntries: NetworkReadView["entries"] = [
      {
        id: 1,
        kind: "fetch",
        method: "POST",
        url: "https://example.com/mock/api",
        status: 200,
        ok: true,
        durationMs: 12,
        startTs: 0,
        ...(msg.includeHeaders !== false ? { requestHeaders: { authorization: "«redacted»" } } : {}),
        ...(msg.includeBody ? { responseBody: '{"ok":true}' } : {}),
      },
    ];
    let entries = allEntries;
    if (msg.entryId !== undefined) entries = entries.filter((e) => e.id === msg.entryId);
    if (msg.method) entries = entries.filter((e) => e.method === msg.method!.toUpperCase());
    if (msg.failedOnly) entries = entries.filter((e) => e.ok === false || (e.status !== null && e.status >= 400));
    if (msg.filter) entries = entries.filter((e) => e.url.toLowerCase().includes(msg.filter!.toLowerCase()));
    const snapshot: NetworkReadView = {
      installed: true,
      installedAt: 0,
      total: allEntries.length,
      dropped: 0,
      nextId: 2,
      entries,
    };
    return Promise.resolve({
      t: "net-result",
      seq: msg.seq,
      ok: true,
      op: msg.op ?? "list",
      snapshot,
      message: `mock net ${msg.op ?? "list"}`,
    });
  }
  if (msg.t === "console") {
    const allEntries: ConsoleReadView["entries"] = [
      { id: 1, level: "log", ts: 0, text: "app mounted" },
      { id: 2, level: "error", ts: 1, text: "TypeError: mock boom", stack: "TypeError: mock boom\n  at app.js:12:3" },
    ];
    let entries = allEntries;
    if (msg.level === "errors") {
      entries = entries.filter((e) => e.level === "error" || e.level === "exception");
    } else if (msg.level && msg.level !== "all") {
      entries = entries.filter((e) => e.level === msg.level);
    }
    if (msg.filter) entries = entries.filter((e) => e.text.toLowerCase().includes(msg.filter!.toLowerCase()));
    if (msg.sinceId !== undefined) entries = entries.filter((e) => e.id > msg.sinceId!);
    const snapshot: ConsoleReadView = {
      installed: true,
      installedAt: 0,
      total: allEntries.length,
      dropped: 0,
      nextId: 3,
      entries,
    };
    return Promise.resolve({
      t: "console-result",
      seq: msg.seq,
      ok: true,
      op: msg.op ?? "list",
      snapshot,
      message: `mock console ${msg.op ?? "list"}`,
    });
  }
  if (msg.t === "inspect") {
    if (msg.ref !== undefined || msg.selector !== undefined) {
      const data: InspectResult = {
        mode: "element",
        tag: "BUTTON",
        id: "login-btn",
        classes: ["btn", "primary"],
        attrs: { type: "button", "data-testid": "login" },
        rect: { x: 10, y: 10, w: 80, h: 32 },
        styles: { display: "inline-flex", position: "relative", color: "rgb(255, 255, 255)", zIndex: "1" },
        inShadowDom: false,
        outerHtml: '<button id="login-btn" class="btn primary">登录</button>',
      };
      return Promise.resolve({ t: "inspect-result", seq: msg.seq, ok: true, data });
    }
    const data: InspectResult = {
      mode: "page",
      url: "https://example.com/mock",
      title: "Mock Page",
      readyState: "complete",
      viewport: { vw: 1200, vh: 800, dpr: 2, sw: 1200, sh: 1600, sx: 0, sy: 0 },
      iframes: [],
      storage: { localKeys: ["theme", "token"], sessionKeys: ["draft"] },
      failedResources: [],
      hooks: { network: true, console: true, webmcp: true },
    };
    return Promise.resolve({ t: "inspect-result", seq: msg.seq, ok: true, data });
  }
  if (msg.t === "webmcp") {
    if (msg.op === "call") {
      return Promise.resolve({
        t: "webmcp-result",
        seq: msg.seq,
        ok: true,
        op: "call",
        result: `mock-result(${msg.name ?? "?"}): 查询参数 ${JSON.stringify(msg.args ?? {})}`,
      });
    }
    return Promise.resolve({
      t: "webmcp-result",
      seq: msg.seq,
      ok: true,
      op: "list",
      probe: {
        supported: true,
        api: "document.modelContext",
        tools: [
          {
            name: "mock_search",
            title: "站内搜索",
            description: "mock 工具:在站点内搜索",
            inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
            annotations: { readOnlyHint: true },
            origin: "https://example.com",
          },
          {
            name: "mock_add_to_cart",
            description: "mock 工具:加入购物车",
            inputSchema: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
            annotations: { consequentialHint: true },
          },
        ],
      },
    });
  }
  return Promise.resolve({ t: "execute-result", seq: msg.seq, ok: true });
}

(async () => {
  if (MOCK) return;
  const reader = new FrameReader(process.stdin);
  try {
    for await (const frame of reader.frames()) {
      // 单帧解析/处理错误不影响后续帧
      try {
        // 扩展回的是 NativeResponse;ping/get-port 是扩展发起的查询
        const msg = JSON.parse(frame.subarray(4).toString("utf8")) as
          | NativeResponse
          | { t: "ping" }
          | { t: "get-port"; seq: number };
        if (msg.t === "ping") {
          writer.write(encodeFrame({ t: "pong" }));
          writer.flush();
          continue;
        }
        if (msg.t === "get-port") {
          writer.write(encodeFrame({ t: "port-info", seq: msg.seq, port }));
          writer.flush();
          continue;
        }
        if ("seq" in msg && pending.has(msg.seq)) {
          const w = pending.get(msg.seq)!;
          pending.delete(msg.seq);
          clearTimeout(w.timer);
          if (msg.t === "error") w.reject(new Error(msg.message));
          else w.resolve(msg);
        } else if (msg.t === "error") {
          console.error(`extension error: ${msg.message}`);
        }
      } catch (err) {
        console.error(`bad frame skipped: ${String(err)}`);
      }
    }
  } catch (err) {
    console.error(`native stream error: ${String(err)}`);
  }
  // stdin EOF:扩展断开,拒绝所有未决请求;延迟退出防僵尸(Chrome 正常会 SIGTERM)
  for (const [, w] of pending) {
    clearTimeout(w.timer);
    w.reject(new Error("扩展已断开"));
  }
  pending.clear();
  console.error("native messaging channel closed, exiting in 30s if not killed");
  setTimeout(() => process.exit(0), 30_000).unref?.();
})();

// ---------- 工具实现 ----------

function snapshotText(s: Snapshot, includeRect = false, viewportOnly = false): string {
  const lines = [`URL: ${s.url}`, `标题: ${s.title}`];
  const scrollMeta: string[] = [];
  if (s.scroll.sh !== undefined && s.scroll.sh > 0) {
    const maxScroll = Math.max(0, s.scroll.sh - s.scroll.vh);
    const pct = maxScroll > 0 ? Math.min(100, Math.round((s.scroll.y / maxScroll) * 100)) : 100;
    scrollMeta.push(`滚动:${s.scroll.y}/${s.scroll.sh}(${pct}%)`);
  }
  if (s.totalNodes !== undefined) {
    const vis = s.visibleNodes !== undefined ? `,视口内 ${s.visibleNodes}` : "";
    scrollMeta.push(`元素:${s.nodes.length}/${s.totalNodes}${vis}`);
  }
  if (scrollMeta.length) lines.push(scrollMeta.join(" | "));

  for (const n of s.nodes) {
    let line = `[${n.ref}] <${n.tag}`;
    if (n.type) line += ` type=${n.type}`;
    if (n.role) line += ` role=${n.role}`;
    line += ">";
    if (n.text) line += ` "${n.text}"`;
    if (n.href) line += ` href=${n.href}`;
    if (n.name) line += ` name=${n.name}`;
    if (n.value) line += ` value="${n.value}"`;
    if (n.checked) line += " checked";
    if (n.selected) line += " selected";
    if (n.expanded !== undefined) line += ` expanded=${n.expanded}`;
    if (n.disabled) line += " disabled";
    if (includeRect && n.rect) line += ` @(${n.rect.x},${n.rect.y} ${n.rect.w}x${n.rect.h})`;
    if (!n.visible) line += " (视口外)";
    if (n.opts?.length) line += ` 选项:${n.opts.join("|")}`;
    lines.push(line);
  }
  if (s.truncated) {
    const hint = viewportOnly ? "filter/selector/max_nodes" : "viewport_only/filter/selector/max_nodes";
    lines.push(`(已截断: 共 ${s.totalNodes ?? "?"} 个元素,可用 ${hint} 缩小范围)`);
  }
  return lines.join("\n");
}

async function fetchSnapshotText(opts?: SnapshotOptions): Promise<string> {
  const resp = await sendToExtension({ t: "snapshot", seq: ++seq, ...(opts ? { options: opts } : {}) });
  if (resp.t === "snapshot") return snapshotText(resp.snapshot, opts?.includeRect === true, opts?.viewportOnly === true);
  if (resp.t === "snapshot-error") return `快照失败: ${resp.message}`;
  if (resp.t === "error") return `快照失败: ${resp.message}`;
  return "快照失败: 扩展无响应";
}

// 工具注册表:SDK(会话模式)与无状态模式共用同一套定义与实现
interface ToolContentItem {
  type: "text" | "image";
  text?: string;
  data?: string; // image 的 base64
  mimeType?: string;
}
type ToolOutput = string | ToolContentItem[];

interface ToolDef {
  description: string;
  schema: z.ZodRawShape; // 普通对象 shape,注册时包成 z.object 传给 SDK
  handler: (args: Record<string, unknown>) => Promise<ToolOutput>;
}

const TOOLS = new Map<string, ToolDef>();

function tool(
  name: string,
  description: string,
  schema: z.ZodRawShape,
  handler: (args: Record<string, unknown>) => Promise<ToolOutput>,
): void {
  TOOLS.set(name, { description, schema, handler });
}

// 把 handler 输出统一成 MCP content 数组
function toContent(out: ToolOutput): ToolContentItem[] {
  return typeof out === "string" ? [{ type: "text", text: out }] : out;
}

async function executeParsedAction(action: Action, wantSnapshot: boolean, timeoutMs = 10_000): Promise<string> {
  const resp = await sendToExtension({ t: "execute", seq: ++seq, action }, timeoutMs);
  if (resp.t === "execute-result") {
    if (resp.ok) {
      if (wantSnapshot) {
        // goto/back/refresh 已在 background 等完页面加载;页内交互后短暂等 150ms 让 SPA 渲染
        const isNav = action.action === "goto" || action.action === "back" || action.action === "refresh";
        if (!MOCK && !isNav) await Bun.sleep(150);
        const snap = await fetchSnapshotText();
        return `ok\n\n${snap}`;
      }
      return "ok";
    }
    return `失败: ${resp.code ?? "unknown"}${resp.detail ? ` — ${resp.detail}` : ""}`;
  }
  if (resp.t === "error") return `失败: ${resp.message}`;
  return "失败: 扩展无响应";
}

async function executeAction(
  kind: Parameters<typeof actionFromArgs>[0],
  args: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<string> {
  const action = actionFromArgs(kind, args);
  if (!("action" in action)) return `参数错误: ${action.error}`;
  return executeParsedAction(action, args.snapshot === true, timeoutMs);
}

async function uploadFiles(ref: number, paths: string[]): Promise<string> {
  const target = await sendToExtension({ t: "get-target", seq: ++seq });
  if (target.t !== "target-info" || !target.target) throw new Error("没有可控制的标签页");
  const tabId = target.target.tabId;
  const files = [];
  let totalBytes = 0;
  for (const path of paths) {
    if (!isAbsolute(path)) throw new Error(`文件路径必须是绝对路径: ${path}`);
    const info = await stat(path);
    if (!info.isFile()) throw new Error(`路径不是普通文件: ${path}`);
    totalBytes += info.size;
    if (totalBytes > MAX_UPLOAD_BYTES) throw new Error("文件总大小超过 64 MiB");
    files.push({
      path, name: basename(path), type: Bun.file(path).type,
      size: info.size, lastModified: info.mtimeMs,
    });
  }

  const id = randomUUID();
  async function sendUpload(action: UploadAction): Promise<void> {
    const result = await sendToExtension({ t: "execute", seq: ++seq, action, tabId });
    if (result.t !== "execute-result" || !result.ok) {
      throw new Error(result.t === "execute-result" ? result.detail ?? result.code : "扩展未确认文件操作");
    }
  }

  try {
    await sendUpload({ action: "upload", id, step: "start", ref, files: files.map(({ path, ...file }) => file) });
    const buffer = Buffer.alloc(UPLOAD_CHUNK_BYTES);
    for (const [index, file] of files.entries()) {
      const handle = await open(file.path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size !== file.size || info.mtimeMs !== file.lastModified) {
          throw new Error(`文件已变化: ${file.name}`);
        }
        let offset = 0;
        while (offset < file.size) {
          const length = Math.min(buffer.length, file.size - offset);
          const { bytesRead } = await handle.read(buffer, 0, length, offset);
          if (bytesRead === 0) throw new Error(`文件读取时被截断: ${file.name}`);
          await sendUpload({ action: "upload", id, step: "chunk", index, data: buffer.toString("base64", 0, bytesRead) });
          offset += bytesRead;
        }
        if ((await handle.stat()).mtimeMs !== file.lastModified) throw new Error(`文件已变化: ${file.name}`);
      } finally {
        await handle.close();
      }
    }
    await sendUpload({ action: "upload", id, step: "apply" });
  } catch (err) {
    try {
      await sendUpload({ action: "upload", id, step: "cancel" });
    } catch (cancelError) {
      console.error(`upload cleanup: ${String(cancelError)}`);
    }
    throw err;
  }
  return `已向文件输入框设置 ${files.length} 个文件`;
}

const keySchema = z.string().min(1).refine(isValidPressKey, "需常用键名(Enter/Escape/Tab/Backspace/Space/Arrow*等)或单字符");

// ---------- MCP 工具定义(注册到 TOOLS 表,精简描述省 schema token) ----------

tool(
  "browser_snapshot",
  "获取可交互元素快照(ref 编号,默认最多 120 条,视口内优先);支持 viewport_only/selector/filter/max_nodes/include_rect 控量省 token",
  {
    viewport_only: z.boolean().optional(),
    selector: z.string().min(1).optional(),
    filter: z.string().min(1).optional(),
    max_nodes: z.number().int().min(1).max(500).optional(),
    include_rect: z.boolean().optional(),
  },
  async (args) => {
    const opts: SnapshotOptions = {};
    if (args.viewport_only === true) opts.viewportOnly = true;
    if (typeof args.selector === "string") opts.selector = args.selector;
    if (typeof args.filter === "string") opts.filter = args.filter;
    if (typeof args.max_nodes === "number") opts.maxNodes = args.max_nodes;
    if (args.include_rect === true) opts.includeRect = true;
    return fetchSnapshotText(Object.keys(opts).length ? opts : undefined);
  },
);

tool(
  "browser_extract",
  "提取页面正文(默认 markdown,默认截断 16k 字符,支持 offset 分页与 selector 局部提取);format=html|raw",
  {
    format: z.enum(["markdown", "html", "raw"]).optional(),
    selector: z.string().min(1).optional(),
    max_chars: z.number().int().min(500).max(300_000).optional(),
    offset: z.number().int().min(0).optional(),
  },
  async (args) => {
    const resp = await sendToExtension(
      {
        t: "extract",
        seq: ++seq,
        format: args.format as ExtractFormat | undefined,
        ...(typeof args.selector === "string" ? { selector: args.selector } : {}),
        ...(typeof args.max_chars === "number" ? { maxChars: args.max_chars } : {}),
        ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
      },
      30_000,
    );
    if (resp.t === "extract-result") {
      if (!resp.ok) return `提取失败: ${resp.message ?? "未知"}`;
      const url = resp.url ?? "";
      const title = (resp.title ?? "").replace(/[\r\n]+/g, " ").trim();
      const head = [`**URL:** [${url}](${url})`, `**标题:** ${title}`];
      if (resp.fallback) head.push("(非文章型页面,以下为整页转换结果)");
      const content = resp.content ?? "";
      let tail = "";
      if (resp.truncated && resp.totalChars !== undefined) {
        const start = resp.offset ?? 0;
        const end = start + content.length;
        tail = `\n\n…(已截断: 显示 ${start}..${end} / 共 ${resp.totalChars} 字符,可传 offset=${end} 续读)`;
      }
      return `${head.join("\n\n")}\n\n${content}${tail}`;
    }
    if (resp.t === "error") return `提取失败: ${resp.message}`;
    return "提取失败: 扩展无响应";
  },
);

tool(
  "browser_click",
  "点击 ref 元素(snapshot=true 短暂等渲染后返回新快照;触发慢加载请改用 browser_wait_for)",
  {
    ref: z.number().int().positive(),
    button: z.enum(BUTTONS).optional(),
    snapshot: z.boolean().optional(),
  },
  async (args) => executeAction("click", args),
);

tool(
  "browser_type",
  "向 ref 输入文本(clear=true 清空,submit=true 输入后按 Enter,snapshot=true 返回新快照)",
  {
    ref: z.number().int().positive(),
    text: z.string(),
    clear: z.boolean().optional(),
    submit: z.boolean().optional(),
    snapshot: z.boolean().optional(),
  },
  async (args) => executeAction("type", args),
);

tool(
  "browser_upload_files",
  "向文件输入框 ref 设置本机绝对路径列表(最多 100 个/64 MiB)",
  { ref: z.number().int().positive(), paths: z.array(z.string().min(1)).min(1).max(MAX_UPLOAD_FILES) },
  async (args) => uploadFiles(args.ref as number, args.paths as string[]),
);

tool(
  "browser_select",
  "设置 ref 下拉框选项(按 value 或显示文本匹配,snapshot=true 返回新快照)",
  {
    ref: z.number().int().positive(),
    value: z.string(),
    snapshot: z.boolean().optional(),
  },
  async (args) => executeAction("select", args),
);

tool(
  "browser_scroll",
  "滚动视口或滚到 ref 元素(snapshot=true 一步返回新快照)",
  {
    dir: z.enum(SCROLL_DIRS),
    amount: z.number().int().optional(),
    ref: z.number().int().positive().optional(),
    snapshot: z.boolean().optional(),
  },
  async (args) => executeAction("scroll", args),
);

tool("browser_hover", "悬停 ref 元素(触发菜单/tooltip)", { ref: z.number().int().positive() }, async (args) =>
  executeAction("hover", args),
);

tool(
  "browser_goto",
  "跳转到 http(s) URL(默认等待加载完成,snapshot=true 一步返回快照)",
  {
    url: z.string(),
    wait: z.boolean().optional(),
    snapshot: z.boolean().optional(),
  },
  async (args) => executeAction("goto", args, 20_000),
);

tool(
  "browser_back",
  "浏览器后退(snapshot=true 返回新快照)",
  { snapshot: z.boolean().optional() },
  async (args) => executeAction("back", args, 15_000),
);

tool(
  "browser_refresh",
  "刷新页面(snapshot=true 返回新快照)",
  { snapshot: z.boolean().optional() },
  async (args) => executeAction("refresh", args, 20_000),
);

tool(
  "browser_wait_for",
  "等待条件(三选一):ms 定时(≤60s) 或 selector/text 出现(gone=true 等消失,timeout_ms 默认 5s/上限 30s)",
  {
    ms: z.number().int().positive().optional(),
    selector: z.string().optional(),
    text: z.string().optional(),
    timeout_ms: z.number().int().positive().max(30_000).optional(),
    gone: z.boolean().optional(),
    snapshot: z.boolean().optional(),
  },
  async (args) => {
    const action = actionFromArgs("wait_for", args);
    if (!("action" in action)) return `参数错误: ${action.error}`;
    const waitBudget =
      action.action === "wait_for" && action.ms !== undefined
        ? action.ms
        : action.action === "wait_for" && action.timeoutMs !== undefined
          ? action.timeoutMs
          : 5000;
    return executeParsedAction(action, args.snapshot === true, waitBudget + 3000);
  },
);

tool(
  "browser_new_tab",
  "新建标签页(url 可选,支持 http(s)/file;默认等待加载,use=true 固定为控制目标)",
  {
    url: z.string().regex(/^(?:https?|file):\/\//).optional(),
    wait: z.boolean().optional(),
    use: z.boolean().optional(),
  },
  async (args) => {
    const hasUrl = typeof args.url === "string";
    const wait = args.wait !== false;
    const resp = await sendToExtension(
      {
        t: "new-tab",
        seq: ++seq,
        ...(hasUrl ? { url: args.url as string } : {}),
        ...(typeof args.wait === "boolean" ? { wait: args.wait } : {}),
        ...(args.use === true ? { use: true } : {}),
      },
      hasUrl && wait ? 20_000 : 10_000,
    );
    if (resp.t === "new-tab-result") {
      if (resp.ok) {
        return `已打开新标签页: [${resp.tabId ?? "?"}] ${resp.title ?? ""} — ${resp.url || "(空白页)"}`;
      }
      return `失败: ${resp.message ?? "未知"}`;
    }
    if (resp.t === "error") return `失败: ${resp.message}`;
    return "失败: 扩展无响应";
  },
);

tool("browser_close_tab", "关闭标签页(缺省关当前受控页并回跟随模式)", { tabId: z.number().int().positive().optional() }, async (args) => {
  const resp = await sendToExtension({
    t: "close-tab",
    seq: ++seq,
    ...(typeof args.tabId === "number" ? { tabId: args.tabId } : {}),
  });
  if (resp.t === "close-tab-result") {
    if (resp.ok) return "已关闭";
    return `失败: ${resp.message ?? "未知"}`;
  }
  if (resp.t === "error") return `失败: ${resp.message}`;
  return "失败: 扩展无响应";
});

tool(
  "browser_screenshot",
  "截取可视区或单个元素(传 ref/selector 自动滚入并裁剪,大幅省视觉 token),默认限宽 1280px JPEG",
  {
    ref: z.number().int().positive().optional(),
    selector: z.string().min(1).optional(),
    max_width: z.number().int().min(320).max(3840).optional(),
    quality: z.number().min(0.2).max(0.95).optional(),
  },
  async (args) => {
    const resp = await sendToExtension({
      t: "screenshot",
      seq: ++seq,
      ...(typeof args.ref === "number" ? { ref: args.ref } : {}),
      ...(typeof args.selector === "string" ? { selector: args.selector } : {}),
      ...(typeof args.max_width === "number" ? { maxWidth: args.max_width } : {}),
      ...(typeof args.quality === "number" ? { quality: args.quality } : {}),
    });
    if (resp.t === "screenshot-result") {
      if (resp.ok && resp.dataUrl) {
        const comma = resp.dataUrl.indexOf(",");
        const meta = comma > 0 ? resp.dataUrl.slice(0, comma) : "";
        const base64 = comma > 0 ? resp.dataUrl.slice(comma + 1) : "";
        const ext = meta.includes("jpeg") ? "jpg" : "png";
        const file = join(CACHE_DIR, `shot-${Date.now()}.${ext}`);
        try {
          await Bun.write(file, Buffer.from(base64, "base64"));
          return `已保存截图: ${file}`;
        } catch (err) {
          return `截图保存失败: ${String(err)}`;
        }
      }
      return `失败: ${resp.message ?? "未知"}`;
    }
    if (resp.t === "error") return `失败: ${resp.message}`;
    return "失败: 扩展无响应";
  },
);

tool("browser_highlight", "高亮 ref 元素约 1 秒提示用户", { ref: z.number().int().positive() }, async (args) =>
  executeAction("highlight", args),
);

tool("browser_activate_tab", "前台激活标签页(不改控制目标)", { tabId: z.number().int().positive() }, async (args) => {
  const resp = await sendToExtension({ t: "activate-tab", seq: ++seq, tabId: args.tabId as number });
  if (resp.t === "activate-tab-result") {
    if (resp.ok) return "已激活";
    return `失败: ${resp.message ?? "未知"}`;
  }
  if (resp.t === "error") return `失败: ${resp.message}`;
  return "失败: 扩展无响应";
});

tool(
  "browser_dblclick",
  "双击 ref 元素(snapshot=true 返回新快照)",
  { ref: z.number().int().positive(), snapshot: z.boolean().optional() },
  async (args) => executeAction("dblclick", args),
);

tool(
  "browser_key",
  "按键盘键(可带 modifiers ctrl/shift/alt/meta 与 snapshot)",
  {
    key: keySchema,
    modifiers: z.array(z.enum(MODIFIERS)).optional(),
    snapshot: z.boolean().optional(),
  },
  async (args) => executeAction("press", args),
);

tool("browser_url", "查询当前控制页 URL 与标题(极省 token)", {}, async () => {
  const resp = await sendToExtension({ t: "get-target", seq: ++seq });
  if (resp.t === "target-info") {
    if (!resp.connected) return "桥未连接(扩展未加载或 host 未启动)";
    if (!resp.target) return "没有可控制的标签页";
    return `${resp.target.url}\n${resp.target.title}`;
  }
  if (resp.t === "error") return `失败: ${resp.message}`;
  return "失败: 扩展无响应";
});

tool(
  "browser_form_fill",
  "单次批量填表(最多 50 个字段,fields 支持 text/clear/value 下拉/checked 勾选;可选 submit_ref 提交与 snapshot)",
  {
    fields: z
      .array(
        z.object({
          ref: z.number().int().positive(),
          text: z.string().optional(),
          clear: z.boolean().optional(),
          value: z.string().optional(),
          checked: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(MAX_FORM_FILL_FIELDS),
    submit_ref: z.number().int().positive().optional(),
    snapshot: z.boolean().optional(),
  },
  async (args) => executeAction("form_fill", args),
);

tool(
  "browser_drag",
  "将 fromRef 拖拽到 toRef(HTML5 拖拽,snapshot=true 返回新快照)",
  {
    fromRef: z.number().int().positive(),
    toRef: z.number().int().positive(),
    snapshot: z.boolean().optional(),
  },
  async (args) => executeAction("drag", args),
);

tool("browser_duplicate_tab", "复制标签页(缺省复制受控页)", { tabId: z.number().int().positive().optional() }, async (args) => {
  const resp = await sendToExtension({
    t: "duplicate-tab",
    seq: ++seq,
    ...(typeof args.tabId === "number" ? { tabId: args.tabId } : {}),
  });
  if (resp.t === "duplicate-tab-result") {
    if (resp.ok) return `已复制,新标签页 id: ${resp.tabId ?? "?"}`;
    return `失败: ${resp.message ?? "未知"}`;
  }
  if (resp.t === "error") return `失败: ${resp.message}`;
  return "失败: 扩展无响应";
});

tool("browser_pin_tab", "固定/取消固定标签页(缺省操作受控页)", { tabId: z.number().int().positive().optional(), pinned: z.boolean().optional() }, async (args) => {
  const resp = await sendToExtension({
    t: "pin-tab",
    seq: ++seq,
    pinned: args.pinned !== false,
    ...(typeof args.tabId === "number" ? { tabId: args.tabId } : {}),
  });
  if (resp.t === "pin-tab-result") {
    if (resp.ok) return args.pinned !== false ? "已固定" : "已取消固定";
    return `失败: ${resp.message ?? "未知"}`;
  }
  if (resp.t === "error") return `失败: ${resp.message}`;
  return "失败: 扩展无响应";
});

tool("browser_list_tabs", "列出所有可控制的 http(s)/file 标签页(id/标题/URL)", {}, async () => {
  const resp = await sendToExtension({ t: "list-tabs", seq: ++seq });
  if (resp.t === "tabs") {
    const lines = resp.tabs.map((t) => `[${t.id}] ${t.title} — ${t.url}${t.active ? " (当前激活)" : ""}`);
    if (lines.length === 0) return "没有可控制的标签页(需 http(s)/file 页面)";
    return lines.join("\n");
  }
  if (resp.t === "error") return `失败: ${resp.message}`;
  return "失败: 扩展无响应";
});

tool("browser_control_status", "查询当前控制目标与桥连接状态", {}, async () => {
  const resp = await sendToExtension({ t: "get-target", seq: ++seq });
  if (resp.t === "target-info") {
    if (!resp.connected) return "桥未连接(扩展未加载或 host 未启动)";
    if (!resp.target) {
      return "没有可控制的标签页(当前激活页需是 http(s)/file)。用 browser_list_tabs 查看,browser_use_tab 固定目标。";
    }
    if (resp.mode === "follow") {
      return `跟随模式:控制你当前激活的标签页(当前: [${resp.target.tabId}] ${resp.target.title} — ${resp.target.url})。切换浏览器标签页即切换控制目标。`;
    }
    return `已固定控制: [${resp.target.tabId}] ${resp.target.title} — ${resp.target.url}`;
  }
  if (resp.t === "error") return `失败: ${resp.message}`;
  return "失败: 扩展无响应";
});

tool(
  "browser_use_tab",
  "固定控制目标标签页(tabId=-1 回跟随模式)",
  { tabId: z.number().int().refine((v) => v === -1 || v >= 1, "tabId 必须 >=1,或 -1 回到跟随模式") },
  async (args) => {
    const resp = await sendToExtension({ t: "set-target", seq: ++seq, tabId: args.tabId as number });
    if (resp.t === "set-target-result") {
      if (resp.ok) return `已切换目标: ${resp.message ?? `tab ${args.tabId}`}`;
      return `失败: ${resp.message ?? "未知"}`;
    }
    if (resp.t === "error") return `失败: ${resp.message}`;
    return "失败: 扩展无响应";
  },
);

// ---------- 页面内执行与网络抓包 ----------

function formatEvalResult(raw: string | undefined, error: string | undefined): string {
  if (raw === undefined) return `失败: ${error ?? "扩展无响应"}`;
  try {
    const p = JSON.parse(raw) as { ok: boolean; type?: string; value?: unknown; error?: string; stack?: string };
    if (!p.ok) {
      const tail = p.stack ? `\n${p.stack.split("\n").slice(0, 4).join("\n")}` : "";
      return `执行错误: ${p.error ?? "未知"}${tail}`;
    }
    const value = typeof p.value === "string" ? p.value : JSON.stringify(p.value, null, 2);
    return `ok · ${p.type ?? "unknown"}\n${value ?? "undefined"}`;
  } catch {
    return raw;
  }
}

const DEFAULT_BODY_PREVIEW = 1200;
function previewBody(s: string, maxChars: number): string {
  return s.length > maxChars ? `${s.slice(0, maxChars)}…(共 ${s.length} 字符,已截断)` : s;
}

function formatNetworkSnapshot(s: NetworkReadView, maxBodyChars = DEFAULT_BODY_PREVIEW): string {
  if (!s.installed) return "钩子未安装:先调用 browser_network(op=install) 再操作页面,之后 op=list 查看";
  const head = `缓冲区 ${s.total} 条${s.dropped ? `(已丢弃最旧 ${s.dropped} 条)` : ""};本次返回 ${s.entries.length} 条`;
  if (s.entries.length === 0) return `${head}\n(无匹配记录)`;
  const blocks = s.entries.map((e) => {
    const status = e.status === null ? (e.error ? `失败(${e.error})` : "进行中") : String(e.status);
    const dur = e.durationMs === null ? "" : ` ${e.durationMs}ms`;
    const lines = [`#${e.id} [${e.kind}] ${e.method} ${e.url} → ${status}${dur}`];
    if (e.requestHeaders && Object.keys(e.requestHeaders).length) {
      lines.push(`  req-headers: ${Object.entries(e.requestHeaders).map(([k, v]) => `${k}=${v}`).join(" ")}`);
    }
    if (e.requestBody) lines.push(`  req-body: ${previewBody(e.requestBody, maxBodyChars)}`);
    if (e.responseHeaders && Object.keys(e.responseHeaders).length) {
      lines.push(`  resp-headers: ${Object.entries(e.responseHeaders).map(([k, v]) => `${k}=${v}`).join(" ")}`);
    }
    if (e.responseBody) lines.push(`  resp-body: ${previewBody(e.responseBody, maxBodyChars)}`);
    if (e.note) lines.push(`  note: ${e.note}`);
    return lines.join("\n");
  });
  return `${head}\n\n${blocks.join("\n\n")}`;
}

function formatConsoleSnapshot(s: ConsoleReadView): string {
  if (!s.installed) return "控制台钩子未安装:先调用 browser_console(op=install) 再操作页面,之后 op=list 查看";
  const head = `缓冲区 ${s.total} 条${s.dropped ? `(已丢弃最旧 ${s.dropped} 条)` : ""};本次返回 ${s.entries.length} 条`;
  if (s.entries.length === 0) return `${head}\n(无匹配记录)`;
  const rows = s.entries.map((e) => {
    const src = e.source ? ` (${e.source})` : "";
    const headLine = `#${e.id} [${e.level}]${src} ${e.text}`;
    if (!e.stack) return headLine;
    const stackLines = e.stack.split("\n").slice(0, 4).map((l) => `  ${l}`).join("\n");
    return `${headLine}\n${stackLines}`;
  });
  return `${head}\n\n${rows.join("\n")}`;
}

function formatInspectResult(d: InspectResult): string {
  if (d.mode === "element") {
    const idPart = d.id ? `#${d.id}` : "";
    const clsPart = d.classes?.length ? `.${d.classes.slice(0, 6).join(".")}` : "";
    const lines = [`<${d.tag ?? "?"}${idPart}${clsPart}>`];
    if (d.rect) lines.push(`rect: (${d.rect.x},${d.rect.y}) ${d.rect.w}x${d.rect.h}`);
    const flags: string[] = [];
    if (d.inShadowDom) flags.push("inShadowDom");
    if (d.occludedBy) flags.push(`occludedBy=${d.occludedBy}`);
    if (flags.length) lines.push(`flags: ${flags.join(" | ")}`);
    if (d.attrs && Object.keys(d.attrs).length) {
      lines.push(`attrs: ${Object.entries(d.attrs).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ")}`);
    }
    if (d.styles && Object.keys(d.styles).length) {
      lines.push(`styles: ${Object.entries(d.styles).map(([k, v]) => `${k}:${v}`).join("; ")}`);
    }
    if (d.outerHtml) lines.push(`html: ${d.outerHtml}`);
    return lines.join("\n");
  }
  const lines = [`URL: ${d.url ?? ""}`, `标题: ${d.title ?? ""}`, `readyState: ${d.readyState ?? "?"}`];
  if (d.viewport) {
    const v = d.viewport;
    lines.push(`viewport: ${v.vw}x${v.vh} @${v.dpr}x | scroll: (${v.sx},${v.sy}) / ${v.sw}x${v.sh}`);
  }
  if (d.hooks) {
    lines.push(`hooks: network=${d.hooks.network} console=${d.hooks.console} webmcp=${d.hooks.webmcp}`);
  }
  if (d.storage) {
    const l = d.storage.localKeys;
    const s = d.storage.sessionKeys;
    lines.push(`storage: localStorage(${l.length})=[${l.join(", ")}] | sessionStorage(${s.length})=[${s.join(", ")}]`);
  }
  if (d.iframes?.length) {
    lines.push(`iframes(${d.iframes.length}): ${d.iframes.map((f) => (f.name ? `${f.name}:${f.src}` : f.src)).join(" | ")}`);
  }
  if (d.failedResources?.length) {
    lines.push(
      `failedResources(${d.failedResources.length}):\n${d.failedResources.map((r) => `  [${r.initiator}] ${r.status ?? "ERR"} ${r.url}`).join("\n")}`,
    );
  }
  return lines.join("\n");
}

tool(
  "browser_eval",
  "在页面执行 JS(默认 world=main,支持 return/顶层 await 自动包裹);结果安全 JSON 化返回,可调 max_chars",
  {
    code: z.string().min(1),
    world: z.enum(["main", "isolated"]).optional(),
    await: z.boolean().optional(),
    timeout_ms: z.number().int().positive().max(30_000).optional(),
    max_chars: z.number().int().min(200).max(50_000).optional(),
  },
  async (args) => {
    const timeoutMs = Math.min(typeof args.timeout_ms === "number" ? args.timeout_ms : 5000, 30_000);
    const resp = await sendToExtension(
      {
        t: "eval",
        seq: ++seq,
        code: args.code as string,
        world: (args.world as EvalWorld | undefined) ?? "main",
        awaitResult: args.await !== false,
        timeoutMs,
        ...(typeof args.max_chars === "number" ? { maxChars: args.max_chars } : {}),
      },
      timeoutMs + 5000,
    );
    if (resp.t === "eval-result") return formatEvalResult(resp.ok ? resp.value : undefined, resp.error);
    if (resp.t === "error") return `失败: ${resp.message}`;
    return "失败: 扩展无响应";
  },
);

tool(
  "browser_network",
  "抓包 fetch/XHR:op=install|list|clear;支持 filter/method/failed_only/entry_id/include_headers/include_body(list 默认省去 headers 省 token)",
  {
    op: z.enum(["list", "install", "clear"]).optional(),
    force: z.boolean().optional(),
    filter: z.string().optional(),
    method: z.string().min(1).optional(),
    failed_only: z.boolean().optional(),
    entry_id: z.number().int().positive().optional(),
    limit: z.number().int().positive().max(100).optional(),
    include_headers: z.boolean().optional(),
    include_body: z.boolean().optional(),
    max_body_chars: z.number().int().min(100).max(20_000).optional(),
    redact: z.boolean().optional(),
    since_id: z.number().int().nonnegative().optional(),
  },
  async (args) => {
    const op = (args.op as "list" | "install" | "clear" | undefined) ?? "list";
    // list 默认不带 headers 省 token;查看单条(entry_id)或 include_body 时默认带上 headers
    const includeHeaders =
      typeof args.include_headers === "boolean"
        ? args.include_headers
        : args.include_body === true || args.entry_id !== undefined;
    const resp = await sendToExtension(
      {
        t: "net",
        seq: ++seq,
        op,
        ...(args.force === true ? { force: true } : {}),
        ...(typeof args.filter === "string" ? { filter: args.filter } : {}),
        ...(typeof args.method === "string" ? { method: args.method } : {}),
        ...(args.failed_only === true ? { failedOnly: true } : {}),
        ...(typeof args.entry_id === "number" ? { entryId: args.entry_id } : {}),
        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
        includeHeaders,
        includeBody: args.include_body === true,
        redact: args.redact !== false,
        ...(typeof args.since_id === "number" ? { sinceId: args.since_id } : {}),
      },
      20_000,
    );
    if (resp.t === "net-result") {
      if (!resp.ok) return `失败: ${resp.message ?? "未知"}`;
      if (op !== "list") return resp.message ?? "ok";
      if (!resp.snapshot) return "失败: 未返回数据";
      const maxBodyChars = typeof args.max_body_chars === "number" ? args.max_body_chars : DEFAULT_BODY_PREVIEW;
      return formatNetworkSnapshot(resp.snapshot, maxBodyChars);
    }
    if (resp.t === "error") return `失败: ${resp.message}`;
    return "失败: 扩展无响应";
  },
);

tool(
  "browser_console",
  "捕获页面 console 日志与未捕获异常(window.error/unhandledrejection):op=install|list|clear;支持 level=errors|error|warn|exception|log|all 与 filter",
  {
    op: z.enum(["list", "install", "clear"]).optional(),
    force: z.boolean().optional(),
    level: z.enum(["all", "errors", "log", "info", "warn", "error", "debug", "exception"]).optional(),
    filter: z.string().optional(),
    limit: z.number().int().positive().max(100).optional(),
    since_id: z.number().int().nonnegative().optional(),
  },
  async (args) => {
    const op = (args.op as "list" | "install" | "clear" | undefined) ?? "list";
    const resp = await sendToExtension(
      {
        t: "console",
        seq: ++seq,
        op,
        ...(args.force === true ? { force: true } : {}),
        ...(typeof args.level === "string" ? { level: args.level as ConsoleLevel | "all" | "errors" } : {}),
        ...(typeof args.filter === "string" ? { filter: args.filter } : {}),
        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
        ...(typeof args.since_id === "number" ? { sinceId: args.since_id } : {}),
      },
      15_000,
    );
    if (resp.t === "console-result") {
      if (!resp.ok) return `失败: ${resp.message ?? "未知"}`;
      if (op !== "list") return resp.message ?? "ok";
      if (!resp.snapshot) return "失败: 未返回数据";
      return formatConsoleSnapshot(resp.snapshot);
    }
    if (resp.t === "error") return `失败: ${resp.message}`;
    return "失败: 扩展无响应";
  },
);

tool(
  "browser_inspect",
  "开发者诊断:传 ref/selector 检查元素样式/属性/rect/ShadowDOM/遮挡/outerHTML;不传则返回页面概览(viewport/DPR/storage keys/iframes/失败资源/钩子状态)",
  {
    ref: z.number().int().positive().optional(),
    selector: z.string().min(1).optional(),
  },
  async (args) => {
    const resp = await sendToExtension(
      {
        t: "inspect",
        seq: ++seq,
        ...(typeof args.ref === "number" ? { ref: args.ref } : {}),
        ...(typeof args.selector === "string" ? { selector: args.selector } : {}),
      },
      15_000,
    );
    if (resp.t === "inspect-result") {
      if (!resp.ok || !resp.data) return `失败: ${resp.message ?? "未知"}`;
      return formatInspectResult(resp.data);
    }
    if (resp.t === "error") return `失败: ${resp.message}`;
    return "失败: 扩展无响应";
  },
);

tool(
  "browser_webmcp_list",
  "列出页面通过 WebMCP(document.modelContext)注册的工具与参数 schema",
  {},
  async () => {
    const resp = await sendToExtension({ t: "webmcp", seq: ++seq, op: "list" }, 15_000);
    if (resp.t === "webmcp-result") {
      if (!resp.ok || !resp.probe) return `失败: ${resp.message ?? "未返回数据"}`;
      return JSON.stringify(resp.probe);
    }
    if (resp.t === "error") return `失败: ${resp.message}`;
    return "失败: 扩展无响应";
  },
);

tool(
  "browser_webmcp_call",
  "调用页面注册的 WebMCP 工具(先用 browser_webmcp_list 查 name 与 schema)",
  {
    name: z.string().min(1),
    args: z.record(z.string(), z.unknown()).optional(),
    timeout_ms: z.number().int().positive().max(30_000).optional(),
  },
  async (args) => {
    const timeoutMs = Math.min(typeof args.timeout_ms === "number" ? args.timeout_ms : 15_000, 30_000);
    const resp = await sendToExtension(
      {
        t: "webmcp",
        seq: ++seq,
        op: "call",
        name: args.name as string,
        ...(args.args !== undefined ? { args: args.args as Record<string, unknown> } : {}),
        timeoutMs,
      },
      timeoutMs + 5000,
    );
    if (resp.t === "webmcp-result") {
      if (resp.ok && resp.result !== undefined) return resp.result;
      return `失败: ${resp.message ?? "工具执行失败"}`;
    }
    if (resp.t === "error") return `失败: ${resp.message}`;
    return "失败: 扩展无响应";
  },
);

tool(
  "browser_reload_extension",
  "重载扩展加载磁盘新代码(≤30s 自动重连)",
  {},
  async () => {
    const resp = await sendToExtension({ t: "reload-ext", seq: ++seq });
    if (resp.t === "reload-result") return resp.ok ? (resp.message ?? "已触发重载") : `失败: ${resp.message ?? "未知"}`;
    if (resp.t === "error") return `失败: ${resp.message}`;
    return "失败: 扩展无响应";
  },
);

// ---------- MCP server ----------

// HTTP 入口按请求创建实例(无状态),工具定义共享只读 TOOLS。
function createMcpServer(): McpServer {
  const mcp = new McpServer({ name: "browser-bridge", version: "0.1.5" });
  for (const [name, def] of TOOLS) {
    (mcp as unknown as {
      registerTool: (n: string, cfg: Record<string, unknown>, cb: (a: Record<string, unknown>) => unknown) => unknown;
    }).registerTool(
      name,
      { description: def.description, inputSchema: z.object(def.schema) },
      async (args: Record<string, unknown>) => ({
        content: toContent(await def.handler(args)),
      }),
    );
  }
  return mcp;
}

// ---------- Streamable HTTP serving(v2 双协议时代) ----------

const mcpNodeHandler = toNodeHandler(createMcpHandler(() => createMcpServer()));

// ---------- 端口自愈监听 ----------
// 从初始端口(默认 1234)开始探测,被占则 +1,最多试 20 个;
// 实际端口写入 ~/.browser-bridge/port 供 MCP 客户端发现。

const http = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const origin = req.headers.origin;
  if (!allowedHosts.includes(req.headers.host ?? "") ||
      (origin !== undefined && !allowedHosts.some((host) => origin === `http://${host}`))) {
    res.statusCode = 403;
    res.end("invalid host or origin");
    return;
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== "/mcp") {
    res.statusCode = 404;
    res.end("not found");
    return;
  }
  try {
    await mcpNodeHandler(req, res);
  } catch (err) {
    console.error(`mcp http error: ${String(err)}`);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end("internal error");
    }
  }
});

// node http 的 EADDRINUSE 是异步 error 事件,不是同步 throw
function tryListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const onError = () => {
      resolve(false);
    };
    http.once("error", onError);
    http.listen(port, "127.0.0.1", () => {
      http.removeListener("error", onError);
      resolve(true);
    });
  });
}

for (let i = 0; i < 20; i++) {
  if (await tryListen(START_PORT + i)) {
    port = START_PORT + i;
    break;
  }
}
if (!http.listening) {
  console.error(`无法绑定端口 ${START_PORT}..${START_PORT + 19},退出`);
  process.exit(1);
}

mkdirSync(dirname(PORT_FILE), { recursive: true });
await Bun.write(PORT_FILE, String(port));
console.error(`browser-bridge MCP server listening on http://127.0.0.1:${port}/mcp (port file: ${PORT_FILE})`);

// ---------- 崩溃兜底:任何未捕获异常都记录而非退出 ----------

process.on("uncaughtException", (err) => {
  console.error(`uncaught exception (ignored): ${err.stack ?? String(err)}`);
});
process.on("unhandledRejection", (err) => {
  console.error(`unhandled rejection (ignored): ${String(err)}`);
});

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
