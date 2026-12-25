# Browser Bridge

**AI ↔ 浏览器控制桥**:把浏览器变成 MCP 工具集。任何 MCP 客户端(AI 程序)通过标准 MCP 协议调用 `browser_snapshot` / `browser_click` / `browser_type` 等工具,在真实浏览器里操作网页。

- 支持任意 MCP 客户端:Claude、codex、自定义 agent、curl
- 默认**跟随模式**:AI 自动控制你当前激活的标签页,零配置
- 真实浏览器,非 headless:登录态、验证码(提示你手动)、反爬特征自然

## 快速开始

### 1. 下载

从 [Releases](https://github.com/weaming/browser-bridge/releases) 下载**一个**压缩包:

- `browser-bridge-<platform>-<arch>.zip` — 按你机器的平台选

解压到任意目录(下文用 `<DIR>` 表示),目录内含 `browser-bridge/`(扩展及 `bin/browser-bridge-host`) 和 `install-host.sh`(Windows 为 `install-host.ps1`)。

### 2. 加载扩展

1. 打开 `chrome://extensions`
2. 右上角打开**开发者模式**
3. 点「加载已解压的扩展程序」,选择解压后的 `browser-bridge/` 目录

### 3. 安装 host

macOS / Linux:

```bash
cd <DIR>
./install-host.sh         # Windows(PowerShell): .\install-host.ps1
```

运行后会列出检测到的浏览器,回车安装到全部,或输入序号选特定浏览器;也支持参数直接指定:

```bash
./install-host.sh --all      # 安装到全部浏览器
./install-host.sh --chrome   # 只装 Chrome(--chromium / --edge 同理)
```

扩展 ID 已内置固定,无需手动填写;若你的扩展 ID 不同,可追加传参:`./install-host.sh <你的扩展ID>`。

> 若浏览器已打开,安装后请完全退出并重启浏览器。

### 4. 使用

任意 MCP 客户端连接:

```
MCP server: http://127.0.0.1:1234/mcp
```

端口被占时自动 +1,实际端口看扩展 popup(已连接 · MCP端口 xxxx)或 `~/.browser-bridge/port`。

codex 配置示例(`~/.codex/config.toml`):

```toml
[mcp_servers.browser]
url = "http://127.0.0.1:1234/mcp"
```

之后告诉 AI「帮我看看这个页面…」即可。

## MCP 工具

| 工具 | 参数 | 说明 |
|---|---|---|
| `browser_control_status` | — | 查询控制目标与连接状态 |
| `browser_list_tabs` | — | 列出所有标签页 |
| `browser_use_tab` | `tabId`(-1 回跟随) | 固定/切换控制目标 |
| `browser_new_tab` | `url?` | 新建标签页并立即跳转(缺省空白页) |
| `browser_close_tab` | `tabId?` | 关闭标签页(缺省关受控页,自动回跟随) |
| `browser_activate_tab` | `tabId` | 激活标签页给用户看,不改控制目标 |
| `browser_duplicate_tab` | `tabId?` | 复制标签页(缺省复制受控页) |
| `browser_pin_tab` | `tabId?`, `pinned?` | 固定/取消固定标签页 |
| `browser_snapshot` | `max_nodes?`, `viewport_only?`, `selector?`, `filter?`, `include_rect?` | 可交互元素快照(默认最多 120 个、省去坐标省 token,穿透 Shadow DOM,支持关键词过滤与按需返回坐标) |
| `browser_extract` | `format?`(markdown\|html\|raw), `selector?`, `max_chars?`, `offset?` | 提取正文(默认上限 16000 字符、支持分页与局部 `selector` 穿透 Shadow DOM);对话页按问答轮次组装 |
| `browser_screenshot` | `max_width?`, `quality?`, `ref?`, `selector?` | 截图存本地缓存并返回路径(默认 1280px JPEG 压缩省视觉 token;传 `ref`/`selector` 可只裁目标元素) |
| `browser_url` | — | 查询当前控制页 URL 与标题(轻量) |
| `browser_click` | `ref`, `button?`, `snapshot?` | 点击(支持 `snapshot=true` 一步附带更新快照) |
| `browser_dblclick` | `ref`, `snapshot?` | 双击 |
| `browser_type` | `ref`, `text`, `clear?`, `submit?`, `snapshot?` | 输入(兼容 React 受控输入与 contenteditable 富文本,`clear` 先全选再覆盖,`submit=true` 输完按 Enter) |
| `browser_form_fill` | `fields[]`, `submit_ref?`, `snapshot?` | 批量填写最多 50 个字段(支持文本/下拉/勾选框与可选提交) |
| `browser_upload_files` | `ref`, `paths[]` | 一次为文件输入框选择本机文件（绝对路径，最多 100 个、合计 64 MiB） |
| `browser_key` | `key`, `modifiers?`, `snapshot?` | 按键与快捷键(支持功能键/方向键/单字符 + ctrl/shift/alt/meta;可编辑元素上的 ⌘A/⌘Z/Backspace/Delete/Enter 走原生编辑命令兜底) |
| `browser_select` | `ref`, `value`, `snapshot?` | 下拉框 |
| `browser_scroll` | `dir`, `amount?`, `ref?`, `snapshot?` | 滚动 |
| `browser_hover` | `ref`, `snapshot?` | 悬停 |
| `browser_highlight` | `ref` | 高亮元素 1s(用户可见 AI 操作位置) |
| `browser_drag` | `fromRef`, `toRef` | HTML5 拖拽 |
| `browser_goto` | `url`, `wait?`, `snapshot?` | 跳转到 `http(s)://` 或 `file://` URL(默认等加载完成) |
| `browser_back` | `snapshot?` | 浏览器后退 |
| `browser_refresh` | `snapshot?` | 刷新页面 |
| `browser_wait_for` | `ms` 或 `selector` 或 `text`(三选一), `timeout_ms?`, `gone?`, `snapshot?` | 等待:定时(ms≤60s),或等元素/文本出现或消失(UI 条件默认 5s、上限 30s) |
| `browser_eval` | `code`, `world?`(main\|isolated), `await?`, `timeout_ms?`, `max_chars?` | 在页面执行 JS(默认 main=真实页面上下文,支持 `return`/顶层 `await` 自动包裹);结果 JSON 化并按 `max_chars` 截断 |
| `browser_network` | `op?`(list\|install\|clear), `filter?`, `method?`, `failed_only?`, `entry_id?`, `limit?`, `include_body?`, `include_headers?`, `redact?`, `since_id?` | 查看页面真实网络请求。`install` 装一次钩子后记录 fetch/XHR(含流式 SSE);默认省去 headers/body 省 token,可按 `entry_id` 细查单条,凭据 header 默认打码 |
| `browser_console` | `op?`(list\|install\|clear), `level?`(all\|errors\|log\|info\|warn\|error\|debug\|exception), `filter?`, `limit?`, `since_id?` | 捕获并查看页面 `console.*` 与未捕获异常/Promise 拒绝 |
| `browser_inspect` | `ref?`, `selector?` | 开发者诊断:无参看页面概览(URL/标题/readyState/视口与滚动/iframe/storage 键/失败资源/钩子状态);传 `ref` 或 `selector` 看标签、class、属性、rect、计算样式、Shadow DOM 与遮挡情况、outerHtml |
| `browser_webmcp_list` | — | 探测当前页面经 WebMCP(`document.modelContext`,W3C webmcp)注册的工具:名称/描述/参数 JSON Schema/annotations。按需注入只读脚本快照一次,不注册、不留监听器;页面未暴露 API(需 Chrome 146+ 开启 WebMCP)时返回 `supported:false` |
| `browser_webmcp_call` | `name`, `args?`, `timeout_ms?` | 调用页面注册的 WebMCP 工具,返回字符串化执行结果;先 `browser_webmcp_list` 拿 name 与 inputSchema |
| `browser_reload_extension` | — | 重载扩展使磁盘上的新代码生效(改完扩展文件后用,≤30s 自动重连) |

AI 自行编排:snapshot → 决策 → 操作 → 再 snapshot,直到任务完成。

> **站点经验**:X(Twitter)/ Draft.js 富文本站点的存草稿、发帖流程见 [docs/x-draft-posting.md](docs/x-draft-posting.md)。

> **富文本编辑器(contenteditable)**:Draft.js / Slate / Lexical / ProseMirror 等对 `execCommand("insertText")`
> 会因 beforeinput 与 input 双触发重复插入,`browser_type` / `browser_form_fill` 会优先派发 `paste` 事件
> (这些编辑器都有 onPaste 处理),事件没被处理时才退回原生 `execCommand`;`clear` 先全选并等编辑器同步
> 选区,再 `execCommand("delete")` 清空、轮询等编辑器落盘后才粘贴新内容。`browser_key` 的合成键盘事件
> 不会触发浏览器原生编辑动作,因此对可编辑元素额外用 `execCommand` 兜底(⌘/Ctrl+A 全选、⌘/Ctrl+Z 撤销、
> Backspace/Delete、contenteditable 内 Enter/Shift+Enter 换行)。
> Draft.js 类编辑器(`DraftEditor` / `[data-contents]`,如 X/Twitter)在清空后粘贴会丢行/状态不同步,
> 因此 `clear=true` 会被直接拒绝并报错(请关闭并重开编辑器 / 刷新页面后再输入)。

### browser_eval / browser_network 用法

前者用于读页面内部状态(如登录 token、前端 store)、调页面函数、临时改样式;后者用于观察接口协议:

```
# 1. 装钩子(一次即可,页面 reload 后需重装)
browser_network(op="install")
# 2. 照常操作页面(点击/输入/或 browser_eval 里自己发 fetch)
# 3. 看刚才发了什么
browser_network(op="list", filter="completion", include_body=true)
```

限制:钩子在页面 reload 后丢失(需重装);只覆盖 `fetch` 与 `XMLHttpRequest`(WebSocket/EventSource 不抓);响应体用 `clone()` 旁路读取,封顶 200KB/条、300 条。

## 控制模式

- **跟随模式**(默认):控制你当前激活的标签页,切 tab 即切目标
- **固定模式**:锁定某个标签页(切换不跟随);popup 一键固定/取消,或 AI 调 `browser_use_tab`

工具栏图标徽标:无 = 跟随中;`AI` 琥珀 = 已固定;`!` 红 = 连接异常。

## 架构

```
任意 MCP 客户端
   │ MCP (Streamable HTTP, 127.0.0.1:1234/mcp)
browser-bridge host(单进程 = MCP ↔ 帧协议翻译器)
   │ native messaging(stdin/stdout 帧)
Chrome 扩展
   ├─ background:转发、目标解析、保活、状态徽标
   └─ content script:快照 / 执行
```

MV3 扩展无法监听端口,native host 是唯一通道(Chrome 官方 DevTools MCP 同构)。

## 从源码构建(开发者)

需要 [bun](https://bun.sh)。日常开发用 `make`:

```bash
make            # 构建、同步扩展并注册 native host
make setup      # 首次安装:同 make
make build      # 只构建:extension-dist/(含 bin/browser-bridge-host)
make host       # 同步扩展并注册 host(HOST_TARGET=--chromium/--edge/--all 可指定)
make test       # bun test(含 mock 模式 MCP API 集成测试)
make typecheck  # tsc --noEmit
make pack       # 交叉编译 5 平台发布包 dist/release/*.zip
make reload     # 让扩展重载、加载磁盘上的新代码
make status     # 查看 host 的 MCP 端口
```

`EXT_DIR` 默认 `~/chrome/browser-bridge`(即 chrome://extensions 里加载的那个目录),可用 `make deploy EXT_DIR=...` 覆盖。

> **生效方式**:扩展是 unpacked 加载,Chrome 不会因为文件变化自动重载它。`make` 会将扩展和 host 复制到 `EXT_DIR` 并注册 host；代码更新后跑 `make reload`(调 `browser_reload_extension` 工具触发 `chrome.runtime.reload()`),或手动在 chrome://extensions 点一次「重新加载」。

手动构建(等价):

```bash
bun run build                    # 当前平台 host + 扩展(含 bin/browser-bridge-host)
./scripts/install-host.sh        # 注册当前构建的 host(默认内置扩展 ID)
bun run scripts/build.ts --all   # 交叉编译全部平台 + 发布包(发布用)
bun test                         # 单元 + MCP API 集成测试(无需浏览器)
```

## 配置

- `BROWSER_BRIDGE_PORT`:MCP 初始端口(默认 1234,被占自动 +1)
- `BROWSER_BRIDGE_MOCK=1`:模拟扩展应答(开发测试用)

## 故障排查

| 现象 | 原因 | 解决 |
|---|---|---|
| popup 显示「host 未连接」 | 未安装 host / 浏览器未重启 | 运行 install-host,完全退出浏览器重开 |
| `Invalid native messaging host name` | host 名含连字符(旧版本) | 更新到新版(host 名 `com.browserbridge`) |
| 扩展 ID 不匹配 | 用旧版 manifest 加载 | 重新下载扩展,或 install-host 传参 `install-host.sh <你的ID>` |
| MCP 连不上 | host 未运行 | 先打开浏览器+扩展(host 由 Chrome 拉起) |
| 目标标签页不可达 | 页面未就绪、不是 `http(s)/file` 或 `file://` 未授权 | 等页面加载、用 `browser_use_tab` 固定,或在 `chrome://extensions` 开启「允许访问文件网址」 |

## License

[MIT](LICENSE)
