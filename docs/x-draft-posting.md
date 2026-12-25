# 在 X(Twitter) 等 Draft.js 富文本站点存草稿 / 发帖

以 X 的 composer 为例(2026-12 实测,扩展修复 contenteditable 输入之后)。Draft.js / Slate / Lexical / ProseMirror
等 contenteditable 富文本编辑器同理。

## 前置

- Chrome 已登录目标站点。
- `browser_list_tabs` 找标签页 → `browser_use_tab` 设为控制目标。
- 文案先落盘成 UTF-8 文本,发前核算加权字符(≤280,见文末)。
- 单帖 ≤4 张图。

## 保存一条草稿的流程

1. `browser_goto https://x.com/compose/post` —— 页面刷新即干净,编辑器自动聚焦。
2. `browser_snapshot` 取 `<DIV role=textbox>` 的 ref。
3. `browser_type {ref, text}`:整段文案一次传入(可含换行、emoji、`#话题`)。
   - contenteditable 走 `paste` 事件(Draft.js 的 onPaste),不会重复插入;
   - `clear=true` 先全选、等编辑器同步选区后再粘贴覆盖,可替换已有内容;
   - `browser_form_fill`(`value` 字段)走同一路径。
4. `browser_screenshot` 核对文案。
5. `browser_snapshot` 找 composer 的 `<INPUT type=file>` ref → `browser_upload_files` 一次传 4 张 → 等 10–12 秒 → 再 snapshot,出现 4 组「编辑媒体 / 移除媒体」即上传完成。
6. 点「关闭」→ 弹 `保存帖子?`(`data-testid=confirmationSheetConfirm` 是「保存」,旁边是「放弃」)→ 点「保存」→ 等 2–3 秒,右下角 toast「你的草稿已保存。」。
7. 验证:`browser_goto https://x.com/compose/post/unsent/drafts`,snapshot 里每个草稿条目下应有 4 个 `pbs.twimg.com/media/...` 图片链接。

## 写错了怎么办

- 优先点「关闭」→「放弃」,`browser_goto` 重开 compose 再贴;
  (`browser_type clear:true` 对 Draft.js 类编辑器会被直接拒绝并报错:清空后粘贴会丢首行 /
  Draft state 残留重复,2026-12 实测不可用)
- 也不要用 `browser_key` ⌘A+Backspace「先清空再输入」:清空本身能成功,但之后的多行粘贴同样会丢首行
  (2026-12 实测),必须重开 composer 才是干净状态;
- 话题联想弹层(`role=option`)会浮在 composer 上遮住内容,不影响上传 / 保存,**不要点它**;
  snapshot 的 group accessible name 会把选项文字拼进去(看起来像文案重复),以 `browser_screenshot` 为准。

## 旧扩展的坑(2026-12 之前,仅作回退参考)

旧版在 Draft.js 上:`browser_type` 文本重复两遍、丢首行;`browser_form_fill` 屏幕正确但 state 不同步
(含 `#标签` 时保存后草稿只剩重复 hashtag);`browser_click + browser_key` 无法触发原生编辑动作。
那时只能 `pbcopy < text.txt` + AppleScript 真实 ⌘V:

```
osascript -e 'tell application "Google Chrome" to activate' \
  -e 'delay 0.6' \
  -e 'tell application "System Events" to keystroke "v" using command down'
```

## 仍存在的限制

- `browser_eval` 在 X 上不可用:X 的 CSP `script-src` 没有 `unsafe-eval`,主世界与隔离世界都报 `EvalError`。
- 直接点「推文」发布、草稿删除、预排期、编辑 / 移除单图、调整图片顺序未验证。

## 字符计数

X 上限 280 加权字符:CJK / 全角 2,URL 固定 23,其余 1。

```python
import re

def weighted_len(s: str) -> int:
    s = re.sub(r'https?://\S+', 'X' * 23, s)
    return sum(2 if (0x1100 <= ord(c) <= 0x115F or 0x2E80 <= ord(c) <= 0xA4CF
                     or 0xAC00 <= ord(c) <= 0xD7A3 or 0xF900 <= ord(c) <= 0xFAFF
                     or 0xFE30 <= ord(c) <= 0xFE4F or 0xFF00 <= ord(c) <= 0xFF60
                     or 0xFFE0 <= ord(c) <= 0xFFE6 or 0x20000 <= ord(c) <= 0x3FFFD)
               else 1 for c in s)
```
