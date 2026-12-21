// 正文提取:普通文章页走 Readability;对话站(ChatGPT/Gemini/Google AI 模式)Readability 会丢弃对话轮次,
// 按站点规则直接组装 Markdown,仅复用库的 htmlToMarkdown。
// 支持 selector 局部提取与 offset/maxChars 分页,兼顾完整度与 token 控制。

import { extract, htmlToMarkdown } from "@weaming/readability-markdown";
import type { ContentResponse, ExtractFormat, ExtractOptions } from "../shared/messages";

const DEFAULT_EXTRACT_CHARS = 16_000;
const MAX_EXTRACT_CHARS = 100_000;
// Chrome Native Messaging 单帧上限 1 MiB;CJK 字符 UTF-8 占 3 字节,raw 模式封顶 300k 字符以保证安全
const DEFAULT_RAW_CHARS = 50_000;
const MAX_RAW_CHARS = 300_000;

// 操作按钮、图标、读屏文本、引用来源角标等界面噪音
const NOISE_SELECTOR = [
  "button",
  "svg",
  "textarea",
  "[aria-hidden]",
  "[role=\"dialog\"]",
  "[popover]",
  "[style*=\"display: none\"]",
  "[data-container-id=\"rhs-col\"]",
  ".sr-only",
  ".cdk-visually-hidden",
  ".P8PNlb",
  "sup",
  "source-inline-chip",
  "source-footnote",
  "sources-carousel-inline",
  "response-element",
].join(", ");

const LINE_BLOCK_TAG = /^(P|DIV|LI)$/;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

// 穿透 open Shadow DOM 查找元素(snapshot/inspect/extract 共用)
export function querySelectorDeep(root: Document | Element | ShadowRoot, selector: string): Element | null {
  const direct = root.querySelector(selector);
  if (direct) return direct;
  for (const el of root.querySelectorAll("*")) {
    if (el.shadowRoot) {
      const found = querySelectorDeep(el.shadowRoot, selector);
      if (found) return found;
    }
  }
  return null;
}

function sliceAndBuildResult(
  full: string,
  opts: { title?: string; fallback?: boolean; offset: number; maxChars: number },
): ContentResponse {
  const totalChars = full.length;
  let start = Math.min(Math.max(0, opts.offset), totalChars);
  // 避免在 UTF-16 代理对(emoji 等)中间切开
  if (start > 0 && start < totalChars && isLowSurrogate(full.charCodeAt(start)) && isHighSurrogate(full.charCodeAt(start - 1))) {
    start -= 1;
  }
  let end = Math.min(start + opts.maxChars, totalChars);
  if (end > start && end < totalChars && isHighSurrogate(full.charCodeAt(end - 1)) && isLowSurrogate(full.charCodeAt(end))) {
    end -= 1;
  }
  const content = full.slice(start, end);
  const truncated = end < totalChars;
  return {
    kind: "extract-result",
    seq: 0,
    ok: true,
    url: location.href,
    title: opts.title ?? document.title,
    content,
    totalChars,
    offset: start,
    ...(truncated ? { truncated: true } : {}),
    ...(opts.fallback ? { fallback: true } : {}),
  };
}

// ---------- 代码块归一化 ----------

// ChatGPT 等站点代码块是 <pre><div><div><p>语言标签</p></div><div data-language="x"><p>每行</p></div></div>,
// 直接 textContent 会丢换行、语言标签文本泄漏进正文,提取前转成标准 pre>code
function normalizeEditorBlocks(root: Document | Element): void {
  const doc = root instanceof Document ? root : root.ownerDocument;
  for (const pre of [...root.querySelectorAll("pre")]) {
    if (pre.querySelector(":scope > code")) continue;
    let editor = pre.querySelector<HTMLElement>("[data-language], [role='textbox']");
    if (!editor) {
      if (blockLines(pre).length < 2) continue;
      editor = pre;
    }
    // 编辑器前面的兄弟 div 通常是语言标签(如 "JSON"),移除避免泄漏
    if (editor !== pre) {
      const wrapper = editor.parentElement;
      const label = wrapper?.firstElementChild;
      if (wrapper && label !== editor && label?.textContent?.trim()) label.remove();
    }
    const lang = editor.getAttribute("data-language") ?? "";
    const code = doc.createElement("code");
    if (lang) {
      code.className = `language-${lang}`;
      code.setAttribute("data-language", lang);
    }
    // 每行一个 <p>/<div>,textContent 拼接会丢换行,逐行拼
    const lines = blockLines(editor).map((el) => el.textContent ?? "");
    code.textContent = (lines.length ? lines : [editor.textContent ?? ""]).join("\n");
    pre.replaceChildren(code);
  }
}

// 部分文档的目录会生成只有子列表、没有文本的空 li,转换后会多出一个无意义的列表标记。
function unwrapEmptyListItems(root: Document | Element): void {
  for (const li of [...root.querySelectorAll<HTMLLIElement>("li")]) {
    const childLists = [...li.children].filter(
      (child): child is HTMLUListElement | HTMLOListElement => child.tagName === "UL" || child.tagName === "OL",
    );
    const hasDirectText = [...li.childNodes]
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .some((node) => (node.textContent ?? "").trim());

    if (li.children.length === 1 && childLists.length === 1 && !hasDirectText) {
      li.replaceWith(childLists[0]);
    }
  }
}

export interface HeadingAnchor {
  id: string;
  text: string;
}

function collectHeadingAnchors(root: Document | Element): HeadingAnchor[] {
  return [...root.querySelectorAll<HTMLHeadingElement>("h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]")]
    .map((heading) => ({ id: heading.id, text: heading.textContent?.replace(/\s+/g, " ").trim() ?? "" }))
    .filter((heading) => heading.id && heading.text);
}

function blockLines(el: HTMLElement): HTMLElement[] {
  return [...el.children].filter((c): c is HTMLElement => LINE_BLOCK_TAG.test(c.tagName));
}

// ---------- 对话页规则 ----------

interface ChatMessage {
  el: HTMLElement;
  isUser: boolean;
}

interface ChatRule {
  headingLevel?: 1 | 2; // 提问/回答标题层级,默认 2
  match?: () => boolean; // 同源不同页面类型时额外校验,返回 false 跳过
  messages: (doc: Document) => ChatMessage[];
}

const CHAT_RULES: Record<string, ChatRule> = {
  "https://chatgpt.com": {
    messages: (doc) => {
      const labels = [...doc.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")]
        .map((heading) => {
          const label = (heading.textContent ?? "").replace(/\s+/g, " ").trim();
          const isUser = /^(?:你说|you said)[：:]$/i.test(label);
          const isAssistant = /^(?:chatgpt 说|chatgpt said)[：:]$/i.test(label);
          return { heading, isUser, isMessage: isUser || isAssistant };
        })
        .filter((item) => item.isMessage);

      if (labels.length) {
        return labels.flatMap(({ heading, isUser }) => {
          const el = heading.parentElement;
          if (!el) return [];
          heading.remove();
          return [{ el, isUser }];
        });
      }

      return [...doc.querySelectorAll<HTMLElement>("[data-message-author-role]")].map((el) => ({
        el,
        isUser: el.getAttribute("data-message-author-role") === "user",
      }));
    },
  },
  "https://gemini.google.com": {
    headingLevel: 1,
    messages: (doc) =>
      // querySelectorAll 分别查询会丢交叉顺序,按 DOM 位置重排
      domOrder([
        ...query(doc, "user-query-content .query-text", true),
        ...query(doc, "message-content div.md-content", false),
      ]),
  },
  "https://www.google.com": {
    headingLevel: 1,
    match: () => !!document.querySelector('div.CKgc1d[data-scope-id="turn"]'),
    messages: (doc) => {
      const msgs: ChatMessage[] = [];
      for (const turn of doc.querySelectorAll<HTMLElement>('div.CKgc1d[data-scope-id="turn"]')) {
        const heading = turn.querySelector<HTMLElement>("h2.iMqumd");
        if (heading) {
          const text = (heading.textContent ?? "").replace(/^您说[：:]\s*/, "").trim();
          if (text) {
            const span = doc.createElement("span");
            span.textContent = text;
            msgs.push({ el: span, isUser: true });
          }
        }
        const answer = turn.querySelector<HTMLElement>('[data-subtree="aimc"]');
        if (answer) {
          const clone = answer.cloneNode(true) as HTMLElement;
          const chips = [...clone.querySelectorAll<HTMLElement>("span[role='button']")];
          if (chips.length) {
            if (chips[0].closest("li")) {
              for (const chip of chips) chip.replaceWith(doc.createTextNode(chip.textContent ?? ""));
            } else {
              const ul = doc.createElement("ul");
              for (const chip of chips) {
                const li = doc.createElement("li");
                li.textContent = chip.textContent ?? "";
                ul.appendChild(li);
              }
              chips[0].replaceWith(ul);
              for (let i = 1; i < chips.length; i++) chips[i].remove();
            }
          }
          msgs.push({ el: clone, isUser: false });
        }
      }
      return msgs;
    },
  },
};

function query(doc: Document, selector: string, isUser: boolean): ChatMessage[] {
  return [...doc.querySelectorAll<HTMLElement>(selector)].map((el) => ({ el, isUser }));
}

function domOrder(messages: ChatMessage[]): ChatMessage[] {
  return messages.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
}

// 每轮组装为 提问/回答 标题节,连续同角色消息合并为一节(保持问答交替);
// 历史未完全加载时允许首节为孤立的回答
function buildChatExtract(offset: number, maxChars: number): ContentResponse | null {
  const rule = CHAT_RULES[location.origin];
  if (!rule) return null;
  if (rule.match && !rule.match()) return null;

  const doc = document.cloneNode(true) as Document;
  normalizeEditorBlocks(doc);

  const heading = "#".repeat(rule.headingLevel ?? 2);
  const sections: string[] = [];
  let lastIsUser: boolean | null = null;
  for (const { el, isUser } of rule.messages(doc)) {
    for (const noise of el.querySelectorAll(NOISE_SELECTOR)) noise.remove();
    const body = isUser
      ? (el.textContent ?? "").replace(/\s+/g, " ").trim()
      : cleanAnswerMd(htmlToMarkdown(el.innerHTML)).trim();
    if (!body) continue;
    if (lastIsUser === isUser) {
      sections[sections.length - 1] += `\n\n${body}`;
    } else {
      sections.push(`${heading} ${isUser ? "提问" : "回答"}\n\n${body}`);
      lastIsUser = isUser;
    }
  }
  if (!sections.length) return null;
  return sliceAndBuildResult(sections.join("\n\n"), { offset, maxChars });
}

// ---------- Markdown 清理 ----------

// turndown 在列表内会把围栏代码块整体缩进(顶格恢复,保留块内相对缩进);
// 标题行不会触发列表/强调等语法,去掉多余转义(如 "2\. xxx")
function cleanAnswerMd(md: string): string {
  return collapseListBlanks(cleanLines(md))
    .join("\n")
    .replace(/\\\*\\\*/g, "**")
    .replace(/^(\d+)\\\. /gm, "$1. ")
    .replace(/^(\w+)\n+(\n```)\n/gm, "$2$1\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Turndown 默认在列表标记后填充三个空格,统一成更紧凑且更易渲染的 Markdown。
export function normalizeMarkdown(md: string): string {
  const lines = md.split("\n");
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*```/.test(line);
    if (!inFence) {
      lines[i] = line.trim() === "" ? "" : line.replace(/^(\s*)([-*+]|\d{1,9}[.)])\s+/, "$1$2 ");
    }
    if (fence) inFence = !inFence;
  }

  const out: string[] = [];
  inFence = false;
  for (const line of collapseListBlanks(lines)) {
    const fence = /^\s*```/.test(line);
    if (!inFence && line === "" && out.at(-1) === "") continue;
    out.push(line);
    if (fence) inFence = !inFence;
  }
  return out.join("\n");
}

function comparableHeadingText(text: string): string {
  return text
    .replace(/\\([\\`*_{}\[\]()#+.!-])/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Markdown 标题不会保留原 HTML 的 id,在标题前补一个相对页面可跳转的 HTML 锚点。
export function addHeadingAnchors(md: string, anchors: HeadingAnchor[]): string {
  if (anchors.length === 0) return md;

  const lines = md.split("\n");
  const out: string[] = [];
  let anchorIndex = 0;
  let inFence = false;

  for (const line of lines) {
    const fence = /^\s*```/.test(line);
    if (!inFence) {
      const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
      if (match) {
        const headingText = comparableHeadingText(match[2]);
        const nextAnchorIndex = anchors.slice(anchorIndex).findIndex(
          (anchor) => comparableHeadingText(anchor.text) === headingText,
        );
        if (nextAnchorIndex >= 0) {
          const anchor = anchors[anchorIndex + nextAnchorIndex];
          out.push(`<a id="${escapeHtmlAttr(anchor.id)}"></a>`);
          anchorIndex += nextAnchorIndex + 1;
        }
      }
    }
    out.push(line);
    if (fence) inFence = !inFence;
  }

  return out.join("\n");
}

function cleanLines(md: string): string[] {
  const lines = md.split("\n");
  let inFence = false;
  let fenceIndent = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inFence) {
      const m = /^(\s*)```/.exec(line);
      if (m) {
        inFence = true;
        fenceIndent = m[1].length;
        lines[i] = line.slice(fenceIndent);
      } else if (/^#{1,6} /.test(line)) {
        lines[i] = line.replace(/\\(.)/g, "$1");
      } else if (/^#{1,6}[^\s#]/.test(line)) {
        lines[i] = line.replace(/^(#{1,6})(?=[^\s#])/, "$1 ");
      } else {
        lines[i] = line.trimStart().replace(/^((?:[-*+]|\d{1,9}[.)]))\s{2,}/, "$1 ");
      }
      continue;
    }
    if (fenceIndent > 0) {
      lines[i] = line.startsWith(" ".repeat(fenceIndent)) ? line.slice(fenceIndent) : line.trimStart();
    }
    if (/^```/.test(lines[i])) inFence = false;
  }
  return lines;
}

// 相邻列表项之间的空行去掉,松散列表收紧为紧凑列表
function collapseListBlanks(lines: string[]): string[] {
  const isListCtx = (line: string) => /^\s*([-*+]|\d{1,9}[.)]) /.test(line);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === "") {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === "") j++;
      const prev = out[out.length - 1];
      if (prev !== undefined && lines[j] !== undefined && isListCtx(prev) && isListCtx(lines[j])) {
        continue;
      }
    }
    out.push(lines[i]);
  }
  return out;
}

// ---------- 入口 ----------

export function buildExtract(optsOrFormat: ExtractFormat | ExtractOptions = "markdown"): ContentResponse {
  const opts: ExtractOptions = typeof optsOrFormat === "string" ? { format: optsOrFormat } : optsOrFormat;
  const format: ExtractFormat = opts.format ?? "markdown";
  const offset = typeof opts.offset === "number" && opts.offset > 0 ? Math.floor(opts.offset) : 0;
  const maxChars =
    format === "raw"
      ? Math.min(Math.max(opts.maxChars ?? DEFAULT_RAW_CHARS, 1000), MAX_RAW_CHARS)
      : Math.min(Math.max(opts.maxChars ?? DEFAULT_EXTRACT_CHARS, 500), MAX_EXTRACT_CHARS);

  // 指定容器的局部提取(最省 token)
  if (opts.selector) {
    let target: Element | null = null;
    try {
      target = querySelectorDeep(document, opts.selector);
    } catch {
      return { kind: "extract-result", seq: 0, ok: false, message: `非法 CSS 选择器: ${opts.selector}` };
    }
    if (!target) {
      return { kind: "extract-result", seq: 0, ok: false, message: `未找到匹配元素: ${opts.selector}` };
    }
    if (format === "raw") {
      return sliceAndBuildResult(target.outerHTML, { offset, maxChars });
    }
    const clone = target.cloneNode(true) as Element;
    for (const noise of clone.querySelectorAll(NOISE_SELECTOR)) noise.remove();
    normalizeEditorBlocks(clone);
    unwrapEmptyListItems(clone);
    if (format === "html") {
      return sliceAndBuildResult(clone.innerHTML, { offset, maxChars });
    }
    const anchors = collectHeadingAnchors(clone);
    const md = addHeadingAnchors(normalizeMarkdown(htmlToMarkdown(clone.innerHTML)), anchors);
    return sliceAndBuildResult(md, { offset, maxChars });
  }

  if (format === "raw") {
    // 原始 body HTML,用于分析页面 DOM 结构
    return sliceAndBuildResult(document.body?.innerHTML ?? "", { offset, maxChars });
  }

  const chat = buildChatExtract(offset, maxChars);
  if (chat) return chat;

  const doc = document.cloneNode(true) as Document;
  normalizeEditorBlocks(doc);
  unwrapEmptyListItems(doc);
  const headingAnchors = collectHeadingAnchors(doc);
  try {
    const article = extract(doc, { format });
    const content =
      format === "markdown" ? addHeadingAnchors(normalizeMarkdown(article.content), headingAnchors) : article.content;
    return sliceAndBuildResult(content, { title: article.title, offset, maxChars });
  } catch {
    // 非文章型页面(SPA/列表页)Readability 提取失败,回退整页 body 转 Markdown
    const md = normalizeMarkdown(htmlToMarkdown(document.body?.innerHTML ?? ""));
    return sliceAndBuildResult(addHeadingAnchors(md, headingAnchors), { fallback: true, offset, maxChars });
  }
}
