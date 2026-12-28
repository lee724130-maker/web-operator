# 网页操作台

一个本地网页应用：通过 Playwright 打开网站，在应用中显示网站的真实浏览器画面，选中页面里的输入框后，把侧边栏填写的内容一键导入到该输入框；同时支持点击、键盘输入、滚动、读取全文、批量填写与多步骤自动化脚本。

## 运行

需要 Node.js 20 或更新版本，以及 npm：

```sh
npm install
npx playwright install chromium
npm start
```

然后访问 http://localhost:3000。可用 `PORT` 环境变量更改端口。

## 推荐流程：选中输入框 → 写入内容 → 导入

1. 在「网页连接」输入网址并点「打开网页」，右侧显示网站实时画面。
2. 点「选取网页输入框」，再点击右侧画面中目标输入框（按 `Esc` 取消）。
   - 支持普通 `input` / `textarea` / `select` / 富文本、iframe 内嵌表单、开放 Shadow DOM 组件、`label` 关联控件。
   - 选中后侧边栏显示「已选中：xxx 输入框」及生成的选择器；只读、禁用、密码框、下拉框会给出提示。
3. 在「写入要导入的内容」填写文字（`Enter` 直接导入，`Shift+Enter` 换行）。
4. 点「导入到输入框」：服务端把内容写入目标输入框并回读校验，成功后右侧画面会绿框高亮被写入的位置。

「批量填写字段」区可维护多行字段（字段名、选择器、内容），每行点「选取输入框」后在画面中点选，内容非空的行按顺序导入；失败的行会单独标出原因，不影响其他行。

## 导入时的兼容处理（不设限制）

**定位兜底**：选择器找不到输入框时不再直接报错，而是按以下顺序自动重试，直到找到可写入的输入框：

1. 原选择器（含 iframe 链）
2. 去掉 `:nth-of-type` 的简化选择器、选择器里的属性片段（`[name]`/`[placeholder]`/`[id]` 等）
3. 按字段名关键词模糊匹配（如「用户名」→ `username/user/账号`，「确认密码」→ `confirm/再次/确认` 等，匹配 placeholder、aria-label、name、id、label 文字）
4. 当前焦点输入框（在画面中点击过的输入框）
5. 页面中第一个未被占用的可见输入框

**写入不设限制**：

- 普通输入框 / 多行文本框 / 富文本：优先用 Playwright `fill`，失败时回退到原生 setter + `input`/`change` 事件（兼容 React/Vue 等受控组件）。
- 只读、禁用输入框：临时解除 `readonly` / `disabled` 写入，写完恢复原状。
- 长度限制（`maxlength`）：写入时临时移除，写完恢复，完整写入内容。
- 隐藏输入框：不可见时直接用原生 setter 写入。
- 下拉框：按「选项文字 / 选项值 / 包含匹配」自动选中对应选项。
- 延迟渲染的元素：最多等待约 8 秒直到输入框出现。
- 写入后会回读校验，若页面只接受了部分内容仍视为已导入，界面会提示“网页只接受了部分内容”。
- 错误提示均为中文，并指明是哪个字段、什么原因。

**主流程可不选取直接导入**：不点「选取网页输入框」也可以——写入内容后直接点「导入到输入框」，会写入当前焦点输入框（在画面中点击过的那个）或页面第一个可见输入框。「批量填写字段」的默认行（用户名/密码/确认密码）即使选择器与页面不符，也会按字段名自动匹配。

## API

- `POST /api/open`：`{"url":"https://example.com"}`，返回会话 id 与页面内容。
- `POST /api/read`：`{"id":"..."}`，重新读取当前页面。
- `POST /api/pick-selector`：`{"id":"...","x":240,"y":180}`，按页面坐标点击并识别输入框，返回 `selector` 与 `element`（`tag`、`type`、`name`、`placeholder`、`label`、`readonly`、`disabled`）。iframe 内的选择器以 ` >>> ` 连接，如 `#loginFrame >>> input[name="username"]`。
- `POST /api/import`：`{"id":"...","selector":"...","value":"...","name":"用户名"}`，导入单个输入框（`selector` 可为空，按名称/焦点/首个输入框兜底），返回 `filled`（含 `rect`、`complete`）与页面内容。
- `POST /api/fill-many`：`{"id":"...","fields":[{"name":"用户名","selector":"...","value":"abc"}]}`，按顺序导入多个字段（宽松定位）；返回 `completed`、`failed`（`{name, error}`）、`partial`、`highlights` 与页面内容。
- `POST /api/action`：`{"id":"...","action":{"type":"click","selector":"button"}}`。
- `POST /api/hover`：`{"id":"...","x":240,"y":180}`，移动鼠标并返回对应网页元素的光标样式。
- `POST /api/scroll`：`{"id":"...","deltaY":500}`，滚动并返回更新后的网页视口。
- `POST /api/screenshot`：`{"id":"..."}`，返回当前视口截图。
- `POST /api/script`：`{"id":"...","actions":[...]}`。
- `POST /api/close`：关闭会话。

动作类型：`navigate`（`url`）、`click`（`selector`）、`fill`（`selector`、`value`）、`select`（`selector`、`value`，下拉框按文字/值选择）、`press`（`selector`、`key`）、`wait`（`ms`）。选择器支持 `iframe选择器 >>> iframe内选择器` 逐层进入 iframe。应用内画面点击和键盘输入也会同步到当前浏览器页面。

## 当前边界

这是单机原型，浏览器会话保存在服务进程内存中，服务重启后会结束。请勿直接暴露到公网：目前没有用户登录、权限控制或会话隔离。网页画面每秒刷新一次，不是视频流。关闭状态的 Shadow DOM、跨域且无法注入脚本的特殊控件可能无法自动定位；勾选框/单选框/文件上传不在「输入框」选取范围内。
