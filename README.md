# 网页操作台

一个本地网页应用：通过 Playwright 打开网站，在应用中显示网站的真实浏览器画面，并执行点击、键盘输入、滚动、读取全文和多步骤自动化脚本。

## 运行

需要 Node.js 20 或更新版本，以及 npm：

```sh
npm install
npx playwright install chromium
npm start
```

然后访问 http://localhost:3000。可用 `PORT` 环境变量更改端口。打开网址后，右侧每秒刷新浏览器视口截图；点击画面、键入或粘贴、滚动会同步到目标网站。下面可展开读取到的全文和链接。

## API

- `POST /api/open`：`{"url":"https://example.com"}`，返回会话 id 与页面内容。
- `POST /api/read`：`{"id":"..."}`，重新读取当前页面。
- `POST /api/action`：`{"id":"...","action":{"type":"click","selector":"button"}}`。
- `POST /api/fill-many`：`{"id":"...","fields":[{"name":"用户名","selector":"input[name=\"username\"]","value":"abc1111"}]}`，按列表顺序填写多个字段。
- `POST /api/hover`：`{"id":"...","x":240,"y":180}`，移动鼠标并返回对应网页元素的光标样式。
- `POST /api/pick-selector`：`{"id":"...","x":240,"y":180}`，按页面坐标生成目标表单控件的 CSS 选择器。
- `POST /api/scroll`：`{"id":"...","deltaY":500}`，滚动并返回更新后的网页视口。
- `POST /api/screenshot`：`{"id":"..."}`，返回当前视口截图。
- `POST /api/script`：`{"id":"...","actions":[...]}`。
- `POST /api/close`：关闭会话。

动作类型：`navigate`（`url`）、`click`（`selector`）、`fill`（`selector`、`value`）、`press`（`selector`、`key`）、`wait`（`ms`）。应用内画面点击和键盘输入也会同步到当前浏览器页面。批量填写面板支持增加、删除字段行；点“选取网页输入框”后再点目标输入框可自动记录选择器，也可手工编辑。只会填写内容非空的行；未填写的默认字段会跳过。密码类字段会隐藏显示。

## 当前边界

这是单机原型，浏览器会话保存在服务进程内存中，服务重启后会结束。请勿直接暴露到公网：目前没有用户登录、权限控制或会话隔离。网页画面每秒刷新一次，不是视频流。
