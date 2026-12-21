// 动作类型与参数校验。MCP 工具参数 → Action → 扩展执行。

export const ACTION_NAMES = [
  "click", "type", "press", "select", "scroll", "hover",
  "goto", "back", "refresh", "wait_for", "dblclick", "highlight", "drag", "form_fill",
] as const;
export type ActionName = (typeof ACTION_NAMES)[number];

export const PRESS_KEYS = [
  "Enter", "Escape", "Tab", "Backspace", "Delete", "Space",
  "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown",
] as const;

export function isValidPressKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length === 0) return false;
  if ((PRESS_KEYS as readonly string[]).includes(key)) return true;
  // 允许单个可打印字符(用于 ctrl+a / meta+k 等快捷键)
  return key.length === 1 && key >= " " && key <= "~";
}

export const MODIFIERS = ["ctrl", "shift", "alt", "meta"] as const;
export type Modifier = (typeof MODIFIERS)[number];

export const SCROLL_DIRS = ["up", "down", "left", "right"] as const;
export type ScrollDir = (typeof SCROLL_DIRS)[number];

export const BUTTONS = ["left", "right", "middle"] as const;
export type ClickButton = (typeof BUTTONS)[number];

export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 100;
export const MAX_FORM_FILL_FIELDS = 50;
// 给 Base64 和 JSON 头部预留空间，满足 host → Chrome 单帧 1 MiB 的限制。
export const UPLOAD_CHUNK_BYTES = 512 * 1024;

export interface UploadFile {
  name: string;
  type: string;
  size: number;
  lastModified: number;
}

export type UploadAction = { action: "upload"; id: string } & (
  | { step: "start"; ref: number; files: UploadFile[] }
  | { step: "chunk"; index: number; data: string }
  | { step: "apply" | "cancel" }
);

export interface FormFillField {
  ref: number;
  text?: string;
  clear?: boolean;
  value?: string;
  checked?: boolean;
}

export type Action =
  | UploadAction
  | { action: "click"; ref: number; button?: ClickButton }
  | { action: "type"; ref: number; text: string; clear?: boolean; submit?: boolean }
  | { action: "press"; key: string; modifiers?: Modifier[] }
  | { action: "select"; ref: number; value: string }
  | { action: "scroll"; ref?: number; dir: ScrollDir; amount?: number }
  | { action: "hover"; ref: number }
  | { action: "dblclick"; ref: number }
  | { action: "highlight"; ref: number }
  | { action: "drag"; fromRef: number; toRef: number }
  | { action: "form_fill"; fields: FormFillField[]; submitRef?: number }
  | { action: "goto"; url: string; wait?: boolean }
  | { action: "back" }
  | { action: "refresh" }
  | { action: "wait_for"; selector?: string; text?: string; ms?: number; timeoutMs?: number; gone?: boolean };

export interface ActionParseError {
  ok: false;
  error: string;
}

// 把 MCP 工具参数解析成合法 Action;非法返回错误信息。
export function actionFromArgs(kind: ActionName, args: Record<string, unknown>): Action | ActionParseError {
  const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;
  switch (kind) {
    case "click": {
      if (!isInt(args.ref)) return { ok: false, error: "click 需要整数 ref" };
      const button = args.button as ClickButton | undefined;
      if (button !== undefined && !(BUTTONS as readonly string[]).includes(button)) {
        return { ok: false, error: "click button 非法" };
      }
      return { action: "click", ref: args.ref, ...(button ? { button } : {}) };
    }
    case "type": {
      if (!isInt(args.ref)) return { ok: false, error: "type 需要整数 ref" };
      if (typeof args.text !== "string") return { ok: false, error: "type 需要 text 字符串" };
      return {
        action: "type",
        ref: args.ref,
        text: args.text,
        ...(typeof args.clear === "boolean" ? { clear: args.clear } : {}),
        ...(args.submit === true ? { submit: true } : {}),
      };
    }
    case "press": {
      if (!isValidPressKey(args.key)) {
        return { ok: false, error: "press key 非法" };
      }
      const key = args.key;
      const modifiers = args.modifiers;
      if (modifiers !== undefined) {
        if (
          !Array.isArray(modifiers) ||
          !modifiers.every((m) => (MODIFIERS as readonly string[]).includes(m as string))
        ) {
          return { ok: false, error: "press modifiers 非法" };
        }
        return { action: "press", key, modifiers: modifiers as Modifier[] };
      }
      return { action: "press", key };
    }
    case "select": {
      if (!isInt(args.ref)) return { ok: false, error: "select 需要整数 ref" };
      if (typeof args.value !== "string") return { ok: false, error: "select 需要 value 字符串" };
      return { action: "select", ref: args.ref, value: args.value };
    }
    case "scroll": {
      const dir = args.dir as ScrollDir | undefined;
      if (!dir || !(SCROLL_DIRS as readonly string[]).includes(dir)) {
        return { ok: false, error: "scroll 需要合法 dir" };
      }
      const a: Action = { action: "scroll", dir };
      if (isInt(args.ref)) a.ref = args.ref;
      if (typeof args.amount === "number" && Number.isInteger(args.amount)) a.amount = args.amount;
      return a;
    }
    case "hover": {
      if (!isInt(args.ref)) return { ok: false, error: "hover 需要整数 ref" };
      return { action: "hover", ref: args.ref };
    }
    case "dblclick": {
      if (!isInt(args.ref)) return { ok: false, error: "dblclick 需要整数 ref" };
      return { action: "dblclick", ref: args.ref };
    }
    case "highlight": {
      if (!isInt(args.ref)) return { ok: false, error: "highlight 需要整数 ref" };
      return { action: "highlight", ref: args.ref };
    }
    case "drag": {
      if (!isInt(args.fromRef) || !isInt(args.toRef)) {
        return { ok: false, error: "drag 需要 fromRef 和 toRef" };
      }
      return { action: "drag", fromRef: args.fromRef, toRef: args.toRef };
    }
    case "form_fill": {
      if (!Array.isArray(args.fields) || args.fields.length === 0) {
        return { ok: false, error: "form_fill 需要非空 fields 数组" };
      }
      if (args.fields.length > MAX_FORM_FILL_FIELDS) {
        return { ok: false, error: `form_fill 单次最多支持 ${MAX_FORM_FILL_FIELDS} 个字段` };
      }
      const fields: FormFillField[] = [];
      for (const raw of args.fields) {
        if (!raw || typeof raw !== "object") return { ok: false, error: "form_fill 字段格式非法" };
        const f = raw as Record<string, unknown>;
        if (!isInt(f.ref)) return { ok: false, error: "form_fill 每个字段都需要整数 ref" };
        const hasText = typeof f.text === "string";
        const hasValue = typeof f.value === "string";
        const hasChecked = typeof f.checked === "boolean";
        if (!hasText && !hasValue && !hasChecked) {
          return { ok: false, error: `form_fill 字段 ref=${f.ref} 需提供 text/value/checked 之一` };
        }
        fields.push({
          ref: f.ref,
          ...(hasText ? { text: f.text as string } : {}),
          ...(typeof f.clear === "boolean" ? { clear: f.clear } : {}),
          ...(hasValue ? { value: f.value as string } : {}),
          ...(hasChecked ? { checked: f.checked as boolean } : {}),
        });
      }
      return {
        action: "form_fill",
        fields,
        ...(isInt(args.submit_ref) ? { submitRef: args.submit_ref } : {}),
      };
    }
    case "goto": {
      if (typeof args.url !== "string" || !/^(?:https?|file):\/\//.test(args.url)) {
        return { ok: false, error: "goto 需要 http(s)/file url" };
      }
      return {
        action: "goto",
        url: args.url,
        ...(typeof args.wait === "boolean" ? { wait: args.wait } : {}),
      };
    }
    case "wait_for": {
      const ms = typeof args.ms === "number" && args.ms > 0 ? Math.min(args.ms, 60_000) : undefined;
      const selector = typeof args.selector === "string" && args.selector ? args.selector : undefined;
      const text = typeof args.text === "string" && args.text ? args.text : undefined;
      const timeCond = ms !== undefined;
      const uiCond = selector !== undefined || text !== undefined;
      if (timeCond === uiCond) {
        return { ok: false, error: "wait_for 需且仅需一个条件:ms(时间) 或 selector/text(UI),二者只能选一" };
      }
      if (selector !== undefined && text !== undefined) {
        return { ok: false, error: "wait_for 的 selector 与 text 只能选一" };
      }
      const timeoutMs =
        typeof args.timeout_ms === "number" && args.timeout_ms > 0
          ? Math.min(Math.round(args.timeout_ms), 30_000)
          : undefined;
      return {
        action: "wait_for",
        ...(ms !== undefined ? { ms } : {}),
        ...(selector ? { selector } : {}),
        ...(text ? { text } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(args.gone === true ? { gone: true } : {}),
      };
    }
    case "back":
      return { action: "back" };
    case "refresh":
      return { action: "refresh" };
  }
}
