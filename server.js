const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const sessions = new Map();
let browser;

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 1_000_000) reject(new Error('请求内容过大')); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { reject(new Error('请求 JSON 格式无效')); } });
    req.on('error', reject);
  });
}
function checkedUrl(input) {
  const u = new URL(input);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('只支持 http 和 https 网页');
  if (u.username || u.password) throw new Error('网址中不能包含登录凭据');
  return u.href;
}
function pageFor(id) {
  const page = sessions.get(id);
  if (!page || page.isClosed()) throw new Error('浏览器页面已关闭，请重新打开网址');
  return page;
}
function selectorFor(page, selector) {
  const parts = String(selector).split(' >>> ').map(part => part.trim().replace(/^(?:>\s*)+/, '')).filter(Boolean);
  let locator = page;
  while (parts.length > 1) locator = locator.frameLocator(parts.shift());
  const target = (parts[0] || selector).trim().replace(/^(?:>\s*)+/, '');
  if (!target) throw new Error('CSS 选择器为空，请重新选取输入框');
  return locator.locator(target);
}
async function pageInfo(page) {
  const info = await page.evaluate(() => ({
    title: document.title,
    url: location.href,
    text: document.body?.innerText || '',
    links: [...document.querySelectorAll('a[href]')].map(a => ({ text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 120), href: a.href }))
  }));
  const image = await page.screenshot({ type: 'jpeg', quality: 72 });
  return { ...info, screenshot: image.toString('base64'), imageWidth: 1440, imageHeight: 900 };
}
async function runAction(page, action) {
  const timeout = 10000;
  if (action.type === 'click') {
    if (!String(action.selector || '').trim()) throw new Error('点击操作缺少 CSS 选择器；也可以直接点击右侧实时网页画面');
    await page.locator(action.selector).first().click({ timeout });
  }
  else if (action.type === 'clickAt') await page.mouse.click(Number(action.x), Number(action.y));
  else if (action.type === 'pressAt') await page.keyboard.press(String(action.key));
  else if (action.type === 'typeAt') await page.keyboard.insertText(String(action.value ?? ''));
  else if (action.type === 'fill') {
    if (!String(action.selector || '').trim()) throw new Error('填写操作缺少 CSS 选择器');
    await page.locator(action.selector).first().fill(String(action.value ?? ''), { timeout });
  }
  else if (action.type === 'wait') await page.waitForTimeout(Math.min(Number(action.ms) || 500, 10000));
  else if (action.type === 'navigate') await page.goto(checkedUrl(action.url), { waitUntil: 'domcontentloaded', timeout: 30000 });
  else if (action.type === 'press') {
    if (!String(action.selector || '').trim()) throw new Error('按键操作缺少 CSS 选择器');
    await page.locator(action.selector).first().press(String(action.key || 'Enter'), { timeout });
  }
  else throw new Error(`不支持的步骤类型：${action.type}`);
}
async function handle(req, res) {
  const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;
  if (req.method === 'GET' && pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
  }
  if (req.method !== 'POST' || !pathname.startsWith('/api/')) return json(res, 404, { error: '找不到此接口' });
  try {
    const body = await readBody(req);
    if (pathname === '/api/open') {
      browser ||= await chromium.launch({ headless: true });
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await page.goto(checkedUrl(body.url), { waitUntil: 'domcontentloaded', timeout: 30000 });
      const id = crypto.randomUUID(); sessions.set(id, page);
      return json(res, 200, { id, ...(await pageInfo(page)) });
    }
    const page = pageFor(body.id);
    if (pathname === '/api/read') return json(res, 200, await pageInfo(page));
    if (pathname === '/api/screenshot') {
      const image = await page.screenshot({ type: 'jpeg', quality: 64 });
      return json(res, 200, { screenshot: image.toString('base64') });
    }
    if (pathname === '/api/hover') {
      const x = Number(body.x), y = Number(body.y);
      await page.mouse.move(x, y);
      const cursor = await page.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        if (!el) return 'default';
        const style = getComputedStyle(el).cursor;
        if (style && style !== 'auto') return style;
        if (el.closest('a,button,[role="button"],select,[onclick]')) return 'pointer';
        if (el.matches('input:not([type=button]):not([type=submit]),textarea,[contenteditable="true"]')) return 'text';
        return 'default';
      }, { x, y });
      return json(res, 200, { cursor: ['default','pointer','text','wait','grab','grabbing','not-allowed'].includes(cursor) ? cursor : 'default' });
    }
    if (pathname === '/api/pick-selector') {
      for (const frame of page.frames()) await frame.evaluate(() => document.activeElement?.blur()).catch(() => {});
      await page.mouse.click(Number(body.x), Number(body.y));
      const frames = page.frames();
      let selected;
      for (const frame of frames) {
        const css = await frame.evaluate(() => {
          const el = document.activeElement;
          if (!el || !el.matches('input:not([type=button]):not([type=submit]):not([type=reset]):not([type=file]),textarea,select,[contenteditable="true"]')) return null;
          const esc = value => CSS.escape(value);
          const parts = [];
          for (let node = el; node && node !== document.body && node.nodeType === 1; node = node.parentElement) {
            let part = node.localName;
            const name = node.getAttribute('name');
            if (node.id) part = `#${esc(node.id)}`;
            else if (name) part += `[name="${esc(name)}"]`;
            else if (node.getAttribute('type')) part += `[type="${esc(node.getAttribute('type'))}"]`;
            else if (node.getAttribute('placeholder')) part += `[placeholder="${esc(node.getAttribute('placeholder'))}"]`;
            const siblings = node.parentElement ? [...node.parentElement.children].filter(s => s.localName === node.localName) : [];
            if (!node.id && siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
            parts.unshift(part);
            const candidate = parts.join(' > ');
            if (document.querySelectorAll(candidate).length === 1) return candidate;
          }
          return parts.join(' > ');
        }).catch(() => null);
        if (!css) continue;
        const frameSelectors = [];
        let current = frame;
        while (current.parentFrame()) {
          const frameElement = await current.frameElement();
          const frameCss = await frameElement.evaluate(el => {
            const esc = value => CSS.escape(value);
            if (el.id) return `#${esc(el.id)}`;
            const name = el.getAttribute('name');
            if (name) return `${el.localName}[name="${esc(name)}"]`;
            const siblings = [...el.parentElement.children].filter(s => s.localName === el.localName);
            return `${el.localName}:nth-of-type(${siblings.indexOf(el) + 1})`;
          });
          frameSelectors.unshift(frameCss);
          current = current.parentFrame();
        }
        selected = [...frameSelectors, css].join(' >>> ');
        break;
      }
      if (!selected) throw new Error('没有定位到输入框。请点在输入框内部；如果网页用了嵌入框，请重新点选输入框内部。');
      selected = selected.split(' >>> ').map(part => part.trim().replace(/^(?:>\s*)+/, '')).join(' >>> ');
      return json(res, 200, { selector: selected });
    }
    if (pathname === '/api/fill-many') {
      if (!Array.isArray(body.fields) || body.fields.length < 1 || body.fields.length > 20) throw new Error('请提供 1 到 20 个字段');
      const fields = body.fields.filter(field => field.value !== undefined && field.value !== null && String(field.value) !== '');
      if (!fields.length) throw new Error('请至少填写一项字段内容');
      const completed = [];
      const targets = [];
      for (const field of fields) {
        if (!field.selector) throw new Error(`“${field.name || '未命名字段'}”缺少 CSS 选择器`);
        const locator = selectorFor(page, field.selector);
        if (await locator.count() === 0) throw new Error(`页面中找不到“${field.name || field.selector}”对应的输入框，请重新选取`);
        targets.push({ locator: locator.first(), value: String(field.value), name: field.name || field.selector });
      }
      for (const target of targets) {
        await target.locator.fill(target.value, { timeout: 10000 });
        completed.push(target.name);
      }
      return json(res, 200, { completed, ...(await pageInfo(page)) });
    }
    if (pathname === '/api/action') {
      await runAction(page, body.action || {});
      return json(res, 200, await pageInfo(page));
    }
    if (pathname === '/api/scroll') {
      const amount = Math.max(-1200, Math.min(1200, Number(body.deltaY) || 0));
      await page.mouse.wheel(0, amount);
      await page.waitForTimeout(250);
      return json(res, 200, await pageInfo(page));
    }
    if (pathname === '/api/script') {
      if (!Array.isArray(body.actions) || body.actions.length > 30) throw new Error('脚本需要是最多 30 步的动作列表');
      const results = [];
      for (const action of body.actions) { await runAction(page, action); results.push(action.type); }
      return json(res, 200, { completed: results, ...(await pageInfo(page)) });
    }
    if (pathname === '/api/close') { sessions.delete(body.id); await page.context().close(); return json(res, 200, { ok: true }); }
    return json(res, 404, { error: '找不到此接口' });
  } catch (error) { return json(res, 400, { error: error.message || '操作失败' }); }
}
const server = http.createServer((req, res) => { handle(req, res).catch(e => json(res, 500, { error: e.message })); });
server.listen(PORT, () => console.log(`Web Operator is running at http://localhost:${PORT}`));
process.on('SIGINT', async () => { await browser?.close(); process.exit(0); });
