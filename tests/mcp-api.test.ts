// MCP API 集成测试:以 mock 模式启动 host(BROWSER_BRIDGE_MOCK=1,
// 帧请求内部模拟应答),通过 HTTP 验证 MCP 协议与工具全链路。

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const PORT = 8792;
const BASE = `http://127.0.0.1:${PORT}/mcp`;

let proc: ReturnType<typeof Bun.spawn>;
let nextId = 1;

async function mcp(method: string, params?: unknown): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = { jsonrpc: "2.0", id: nextId++, method };
  if (params !== undefined) body.params = params;
  const res = await fetch(BASE, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  // SDK 按 Accept 返回 SSE 流;取首个 data 行解析
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  if (dataLine) return JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
  return JSON.parse(text) as Record<string, unknown>;
}

beforeAll(async () => {
  proc = Bun.spawn(["bun", "run", "host/main.ts"], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      BROWSER_BRIDGE_MOCK: "1",
      BROWSER_BRIDGE_PORT: String(PORT),
      BROWSER_BRIDGE_PORT_FILE: "/tmp/browser-bridge-test-port", // 不污染共享端口文件
      BROWSER_BRIDGE_CACHE_DIR: "/tmp/browser-bridge-test-cache", // 不污染共享缓存目录
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  // 等待端口就绪
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(BASE, { method: "POST", body: "{}" });
      break;
    } catch {
      await Bun.sleep(100);
    }
  }
});

afterAll(() => {
  proc.kill();
});

describe("MCP protocol", () => {
  test("initialize 握手(legacy 2025 系列,无状态)", async () => {
    const resp = await mcp("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mcp-api-test", version: "0.1.1" },
    });
    const result = resp.result as { serverInfo: { name: string }; protocolVersion: string };
    expect(result.serverInfo.name).toBe("browser-bridge");
    // 无状态服务不派发 session id,客户端支持的版本被原样回显
    expect(result.protocolVersion).toBe("2025-06-18");
  });

  test("server/discover 协商探测(modern 2026-07-28)", async () => {
    // ZCode 等新客户端连接前先发 server/discover 探测,要求报告 supportedVersions;
    // modern 请求按 2026-07-28 HTTP 绑定携带 Mcp-Method 头与 _meta envelope
    const res = await fetch(BASE, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "server/discover",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "mcp-api-test", version: "0.1.1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
    const resp = JSON.parse(dataLine ? dataLine.slice(6) : text) as { result?: { supportedVersions?: string[] } };
    expect(resp.result?.supportedVersions).toContain("2026-07-28");
  });

  test("notifications/initialized 后 tools/list", async () => {
    const notif = await fetch(BASE, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notif.status).toBeLessThan(400);

    const list = await mcp("tools/list");
    const tools = (list.result as { tools: { name: string }[] }).tools;
    const names = tools.map((t) => t.name);
    expect(names).toContain("browser_snapshot");
    expect(names).toContain("browser_extract");
    expect(names).toContain("browser_click");
    expect(names).toContain("browser_type");
    expect(names).toContain("browser_upload_files");
    expect(names).toContain("browser_goto");
    expect(names).toContain("browser_wait_for");
    expect(names).toContain("browser_eval");
    expect(names).toContain("browser_network");
    expect(names).toContain("browser_console");
    expect(names).toContain("browser_inspect");
    expect(names).toContain("browser_key");
    expect(names).toContain("browser_webmcp_list");
    expect(names).toContain("browser_webmcp_call");
    expect(names).not.toContain("browser_press");
    expect(names).not.toContain("browser_wait");
  });

  test("browser_snapshot 返回快照文本", async () => {
    const resp = await mcp("tools/call", { name: "browser_snapshot", arguments: {} });
    const content = (resp.result as { content: { type: string; text: string }[] }).content;
    const text = content.map((c) => c.text).join("\n");
    expect(text).toContain("Mock Page");
    expect(text).toContain("[1] <BUTTON> \"登录\"");
    expect(text).toContain("[2] <INPUT type=text> \"搜索\"");
  });

  test("browser_extract 返回正文 Markdown", async () => {
    const resp = await mcp("tools/call", { name: "browser_extract", arguments: {} });
    const text = (resp.result as { content: { type: string; text: string }[] }).content[0].text;
    expect(text).toContain("**标题:** Mock Page");
    expect(text).toContain("mock 的正文 Markdown 内容");
  });

  test("browser_click 执行成功", async () => {
    const resp = await mcp("tools/call", { name: "browser_click", arguments: { ref: 1 } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toBe("ok");
  });

  test("非法参数被 SDK 校验拒绝", async () => {
    const resp = await mcp("tools/call", { name: "browser_click", arguments: {} });
    const result = resp.result as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    const text = result.content.map((c) => c.text).join("\n");
    expect(text).toContain("Invalid arguments");
  });

  test("browser_goto 拒绝非 http url", async () => {
    const resp = await mcp("tools/call", { name: "browser_goto", arguments: { url: "javascript:x" } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("参数错误");
  });

  test("browser_wait_for 条件二选一", async () => {
    const byTime = await mcp("tools/call", { name: "browser_wait_for", arguments: { ms: 100 } });
    expect((byTime.result as { content: { text: string }[] }).content[0].text).toBe("ok");

    const byUi = await mcp("tools/call", { name: "browser_wait_for", arguments: { selector: "#btn" } });
    expect((byUi.result as { content: { text: string }[] }).content[0].text).toBe("ok");

    const both = await mcp("tools/call", { name: "browser_wait_for", arguments: { ms: 100, text: "x" } });
    expect((both.result as { content: { text: string }[] }).content[0].text).toContain("参数错误");
  });

  test("browser_list_tabs 返回标签页列表", async () => {
    const resp = await mcp("tools/call", { name: "browser_list_tabs", arguments: {} });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("[1]");
    expect(text).toContain("Mock Page");
    expect(text).toContain("当前激活");
  });

  test("browser_use_tab 切换控制目标", async () => {
    const resp = await mcp("tools/call", { name: "browser_use_tab", arguments: { tabId: 2 } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("已切换目标");
  });

  test("browser_control_status 返回当前控制目标(跟随模式)", async () => {
    const resp = await mcp("tools/call", { name: "browser_control_status", arguments: {} });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("跟随模式");
    expect(text).toContain("Mock Page");
  });

  test("browser_new_tab 新建标签页", async () => {
    const resp = await mcp("tools/call", { name: "browser_new_tab", arguments: { url: "https://example.com" } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("已打开新标签页");
    expect(text).toContain("example.com");
  });

  test("browser_close_tab 关闭标签页", async () => {
    const resp = await mcp("tools/call", { name: "browser_close_tab", arguments: {} });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toBe("已关闭");
  });

  test("browser_screenshot 保存到缓存并返回路径", async () => {
    const resp = await mcp("tools/call", { name: "browser_screenshot", arguments: {} });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("已保存截图:");
    const file = text.split(": ")[1];
    expect(existsSync(file)).toBe(true); // 文件真实存在
  });

  test("browser_highlight 高亮元素", async () => {
    const resp = await mcp("tools/call", { name: "browser_highlight", arguments: { ref: 1 } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toBe("ok");
  });

  test("browser_activate_tab 激活标签页", async () => {
    const resp = await mcp("tools/call", { name: "browser_activate_tab", arguments: { tabId: 2 } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toBe("已激活");
  });

  test("browser_dblclick 双击", async () => {
    const resp = await mcp("tools/call", { name: "browser_dblclick", arguments: { ref: 1 } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toBe("ok");
  });

  test("browser_key 带修饰键按键", async () => {
    const resp = await mcp("tools/call", { name: "browser_key", arguments: { key: "Enter", modifiers: ["ctrl"] } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toBe("ok");
  });

  test("browser_url 查询当前 URL", async () => {
    const resp = await mcp("tools/call", { name: "browser_url", arguments: {} });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("example.com/mock");
  });

  test("browser_form_fill 批量填表", async () => {
    const resp = await mcp("tools/call", {
      name: "browser_form_fill",
      arguments: { fields: [{ ref: 1, text: "a" }, { ref: 2, text: "b", clear: true }] },
    });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("ok");
  });

  test("browser_upload_files 接受多个本机文件", async () => {
    const root = join(import.meta.dir, "..");
    const resp = await mcp("tools/call", {
      name: "browser_upload_files",
      arguments: { ref: 3, paths: [join(root, "README.md"), join(root, "LICENSE")] },
    });
    const content = (resp.result as { content: { text: string }[] }).content;
    expect(content[0].text).toBe("已向文件输入框设置 2 个文件");
  });

  test("browser_upload_files 拒绝相对路径", async () => {
    const resp = await mcp("tools/call", {
      name: "browser_upload_files",
      arguments: { ref: 3, paths: ["README.md"] },
    });
    expect(JSON.stringify(resp)).toContain("绝对路径");
  });

  test("MCP 拒绝跨站 Origin", async () => {
    const res = await fetch(BASE, { method: "POST", headers: { Origin: "https://example.com" } });
    expect(res.status).toBe(403);
  });

  test("browser_drag 拖拽", async () => {
    const resp = await mcp("tools/call", { name: "browser_drag", arguments: { fromRef: 1, toRef: 2 } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toBe("ok");
  });

  test("browser_duplicate_tab / browser_pin_tab", async () => {
    const dup = await mcp("tools/call", { name: "browser_duplicate_tab", arguments: {} });
    expect((dup.result as { content: { text: string }[] }).content[0].text).toContain("已复制");
    const pin = await mcp("tools/call", { name: "browser_pin_tab", arguments: {} });
    expect((pin.result as { content: { text: string }[] }).content[0].text).toBe("已固定");
  });

  test("browser_eval 返回求值结果", async () => {
    const resp = await mcp("tools/call", { name: "browser_eval", arguments: { code: "location.href" } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("ok · string");
    expect(text).toContain("mock-eval(location.href)");
  });

  test("browser_eval 拒绝空 code", async () => {
    const resp = await mcp("tools/call", { name: "browser_eval", arguments: { code: "" } });
    const result = resp.result as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
  });

  test("browser_network list 返回请求记录", async () => {
    const resp = await mcp("tools/call", { name: "browser_network", arguments: { include_body: true } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("缓冲区 1 条");
    expect(text).toContain("POST https://example.com/mock/api → 200");
    expect(text).toContain("authorization=«redacted»");
    expect(text).toContain("resp-body: {\"ok\":true}");
  });

  test("browser_network install/clear 返回操作结果", async () => {
    const inst = await mcp("tools/call", { name: "browser_network", arguments: { op: "install" } });
    expect((inst.result as { content: { text: string }[] }).content[0].text).toContain("mock net install");
    const clear = await mcp("tools/call", { name: "browser_network", arguments: { op: "clear" } });
    expect((clear.result as { content: { text: string }[] }).content[0].text).toContain("mock net clear");
  });

  test("browser_webmcp_list 返回工具列表与参数 schema", async () => {
    const resp = await mcp("tools/call", { name: "browser_webmcp_list", arguments: {} });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    const probe = JSON.parse(text) as {
      supported: boolean;
      api: string;
      tools: { name: string; inputSchema?: { required?: string[] }; annotations?: Record<string, boolean> }[];
    };
    expect(probe.supported).toBe(true);
    expect(probe.api).toBe("document.modelContext");
    const search = probe.tools.find((t) => t.name === "mock_search");
    expect(search?.inputSchema?.required).toEqual(["query"]);
    expect(search?.annotations).toEqual({ readOnlyHint: true });
  });

  test("browser_webmcp_call 调用页面工具返回结果", async () => {
    const resp = await mcp("tools/call", {
      name: "browser_webmcp_call",
      arguments: { name: "mock_search", args: { query: "socks" } },
    });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("mock-result(mock_search)");
    expect(text).toContain('"query":"socks"');
  });

  test("browser_snapshot 默认省去坐标以省 token,支持 include_rect 与 filter", async () => {
    const compact = await mcp("tools/call", { name: "browser_snapshot", arguments: {} });
    const compactText = (compact.result as { content: { text: string }[] }).content[0].text;
    expect(compactText).not.toContain("@(10,10");

    const withRect = await mcp("tools/call", { name: "browser_snapshot", arguments: { include_rect: true } });
    const rectText = (withRect.result as { content: { text: string }[] }).content[0].text;
    expect(rectText).toContain("@(10,10 80x32)");

    const filtered = await mcp("tools/call", { name: "browser_snapshot", arguments: { filter: "搜索" } });
    const filteredText = (filtered.result as { content: { text: string }[] }).content[0].text;
    expect(filteredText).toContain("搜索");
    expect(filteredText).not.toContain("登录");
  });

  test("browser_click 支持 snapshot=true 一步返回更新快照", async () => {
    const resp = await mcp("tools/call", { name: "browser_click", arguments: { ref: 1, snapshot: true } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toContain("ok");
    expect(text).toContain("Mock Page");
    expect(text).toContain('[1] <BUTTON> "登录"');
  });

  test("browser_key 支持单字符快捷键(meta+k)", async () => {
    const resp = await mcp("tools/call", { name: "browser_key", arguments: { key: "k", modifiers: ["meta"] } });
    const text = (resp.result as { content: { text: string }[] }).content[0].text;
    expect(text).toBe("ok");
  });

  test("browser_console 支持 install/list/level=errors/clear", async () => {
    const inst = await mcp("tools/call", { name: "browser_console", arguments: { op: "install" } });
    expect((inst.result as { content: { text: string }[] }).content[0].text).toContain("mock console install");

    const errs = await mcp("tools/call", { name: "browser_console", arguments: { level: "errors" } });
    const errText = (errs.result as { content: { text: string }[] }).content[0].text;
    expect(errText).toContain("[error]");
    expect(errText).toContain("mock boom");
    expect(errText).not.toContain("app mounted");
  });

  test("browser_inspect 支持页面概览与元素诊断", async () => {
    const page = await mcp("tools/call", { name: "browser_inspect", arguments: {} });
    const pageText = (page.result as { content: { text: string }[] }).content[0].text;
    expect(pageText).toContain("viewport: 1200x800 @2x");
    expect(pageText).toContain("localStorage(2)=[theme, token]");
    expect(pageText).toContain("hooks: network=true console=true webmcp=true");

    const elem = await mcp("tools/call", { name: "browser_inspect", arguments: { selector: "#login-btn" } });
    const elemText = (elem.result as { content: { text: string }[] }).content[0].text;
    expect(elemText).toContain("<BUTTON#login-btn.btn.primary>");
    expect(elemText).toContain("display:inline-flex");
  });

  test("browser_network 默认省去 headers 省 token,entry_id/failed_only 可精准过滤", async () => {
    const list = await mcp("tools/call", { name: "browser_network", arguments: {} });
    const listText = (list.result as { content: { text: string }[] }).content[0].text;
    expect(listText).toContain("POST https://example.com/mock/api → 200");
    expect(listText).not.toContain("req-headers");

    const byId = await mcp("tools/call", { name: "browser_network", arguments: { entry_id: 1 } });
    const byIdText = (byId.result as { content: { text: string }[] }).content[0].text;
    expect(byIdText).toContain("authorization=«redacted»");

    const failed = await mcp("tools/call", { name: "browser_network", arguments: { failed_only: true } });
    expect((failed.result as { content: { text: string }[] }).content[0].text).toContain("无匹配记录");
  });

  test("browser_screenshot 支持元素级 selector 截图,browser_eval 支持 max_chars", async () => {
    const shot = await mcp("tools/call", { name: "browser_screenshot", arguments: { selector: "#login-btn" } });
    expect((shot.result as { content: { text: string }[] }).content[0].text).toContain("已保存截图:");

    const ev = await mcp("tools/call", { name: "browser_eval", arguments: { code: "1+1", max_chars: 1000 } });
    expect((ev.result as { content: { text: string }[] }).content[0].text).toContain("ok · string");
  });
});
