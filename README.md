# 网页操作台（多视口版）

一个本地网页应用：通过 Playwright 同时打开多个网站页面（视口），在应用中并排显示每个视口的真实浏览器画面；在每个视口里选中输入框并填写内容后，一键把内容分别导入到对应视口；还可以在每个视口选取「确认按钮」，内容导入后点击「确认」提交并校验结果。

## 运行

需要 Node.js 20 或更新版本，以及 npm：

```sh
npm install
npx playwright install chromium
npm start
```

然后访问 http://localhost:3000。可用 `PORT` 环境变量更改端口。

## 多视口流程

1. **打开视口**：默认有「视口 1」，在卡片里输入网址点「打开」；点右上角「新建视口」可继续多开（新视口自动带入当前网址），每个视口独立连接、独立刷新、可单独关闭。
2. **各视口选取输入框**：在视口卡片点「① 选取输入框」，再点击该视口画面里的输入框（按 `Esc` 取消）。支持普通 `input` / `textarea` / `select` / 富文本、iframe 内嵌表单、开放 Shadow DOM 组件、`label` 关联控件；选中后显示「已选中：xxx 输入框」和生成的选择器。
3. **各视口填写内容**：在对应卡片的文本框里写入要导入的内容（如视口 1 填 `123`、视口 2 填 `223`）。`Enter` 只导入当前视口。
4. **一键导入全部内容**：左侧「① 一键导入全部内容」把各视口填写的内容分别导入到各自的输入框，成功后在画面中绿框高亮被写入的位置，每个视口卡片显示导入结果。
5. **选取确认按钮**：在视口卡片点「③ 选取确认按钮」，再点击网页上的确认/提交/登录按钮（只识别不点击，不会误触发提交）。支持 iframe 内按钮。
6. **确认**：左侧「② 确认」会依次点击各视口选取的确认按钮，等待页面响应并校验（URL、标题或页面文字是否变化；若打开新页面会自动切换显示），逐视口反馈「已确认 ✓ 页面已响应」或「已点击，页面暂无变化」。

侧边栏「当前视口工具」作用于「作用于视口」下拉框选中的视口（点击卡片或聚焦输入框也会切换当前视口）：包含批量填写字段、单步操作、自动化脚本。

## 导入时的兼容处理（不设限制）

**定位兜底**：选择器找不到输入框时不会直接报错，而是按以下顺序自动重试：

1. 原选择器（含 iframe 链）
2. 去掉 `:nth-of-type` 的简化选择器、选择器里的属性片段（`[name]`/`[placeholder]`/`[id]` 等）
3. 按字段名关键词模糊匹配（「用户名」→ `username/user/账号`，「确认密码」→ `confirm/再次/确认` 等）
4. 当前焦点输入框
5. 页面中第一个未被占用的可见输入框

**写入不设限制**：只读、禁用、`maxlength`、隐藏输入框都会临时解除限制后写入并恢复原状；下拉框按选项文字/值匹配；回读不一致不拦截，界面提示“网页只接受了部分内容”。

**确认按钮兜底**：确认按钮选择器失效时按文字/类型匹配（确认、确定、提交、保存、登录、confirm、submit、`button[type=submit]` 等）。

## API

- `POST /api/open`：`{"url":"https://example.com"}`，返回会话 id 与页面内容。
- `POST /api/shots`：`{"ids":["...","..."]}`，一次返回多个视口的最新截图（`{shots:{id:base64}}`）。
- `POST /api/read`：`{"id":"..."}`，重新读取当前页面。
- `POST /api/pick-selector`：`{"id":"...","x":240,"y":180}`，按页面坐标点击并识别输入框，返回 `selector` 与 `element`（`tag`、`type`、`name`、`placeholder`、`label`、`readonly`、`disabled`）。iframe 内选择器以 ` >>> ` 连接，如 `#loginFrame >>> input[name="username"]`。
- `POST /api/pick-button`：`{"id":"...","x":240,"y":180}`，识别坐标处的按钮/链接（不触发点击），返回 `selector` 与 `label`。
- `POST /api/confirm`：`{"id":"...","selector":"#okBtn"}`，点击确认按钮并校验页面响应，返回 `confirm`（`clicked`、`changed`、`popup`、`url`、`title`）与页面内容。
- `POST /api/import`：`{"id":"...","selector":"...","value":"...","name":"用户名"}`，导入单个输入框（`selector` 可为空，按名称/焦点/首个输入框兜底），返回 `filled`（含 `rect`、`complete`）与页面内容。
- `POST /api/fill-many`：`{"id":"...","fields":[{"name":"用户名","selector":"...","value":"abc"}]}`，按顺序导入多个字段；返回 `completed`、`failed`（`{name, error}`）、`partial`、`highlights` 与页面内容。
- `POST /api/action`：`{"id":"...","action":{"type":"click","selector":"button"}}`。
- `POST /api/hover`：`{"id":"...","x":240,"y":180}`，移动鼠标并返回对应网页元素的光标样式。
- `POST /api/scroll`：`{"id":"...","deltaY":500}`，滚动并返回更新后的网页视口。
- `POST /api/screenshot`：`{"id":"..."}`，返回当前视口截图。
- `POST /api/script`：`{"id":"...","actions":[...]}`。
- `POST /api/close`：关闭会话。

动作类型：`navigate`（`url`）、`click`（`selector`）、`fill`（`selector`、`value`）、`select`（`selector`、`value`）、`press`（`selector`、`key`）、`wait`（`ms`）。应用内画面点击和键盘输入会同步到当前视口。

## 当前边界

这是单机原型，浏览器会话保存在服务进程内存中，服务重启后会结束（页面上的视口列表也会重置为 1 个）。请勿直接暴露到公网：目前没有用户登录、权限控制或会话隔离。画面每秒批量刷新一次，不是视频流。关闭状态的 Shadow DOM、跨域且无法注入脚本的特殊控件可能无法自动定位；勾选框/单选框/文件上传不在输入框选取范围内。
