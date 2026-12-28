const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const VIEWPORT = { width: 1440, height: 900 };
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
function cleanError(error) {
  const raw = String((error && error.message) || error || '操作失败').replace(/\u001b\[[0-9;]*m/g, '');
  const first = raw.split('\n').map(s => s.trim()).find(Boolean) || '操作失败';
  return first.replace(/^[\w.]+:\s*/, '').replace(/^Error:\s*/, '').slice(0, 300);
}
function checkedUrl(input) {
  const u = new URL(input);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('只支持 http 和 https 网页');
  if (u.username || u.password) throw new Error('网址中不能包含登录凭据');
  return u.href;
}
async function ensureBrowser() {
  if (!browser || !browser.isConnected()) browser = await chromium.launch({ headless: true });
  return browser;
}
function pageFor(id) {
  const page = sessions.get(id);
  if (!page || page.isClosed()) throw new Error('浏览器页面已关闭，请重新打开网址');
  return page;
}
// 选择器语法：'iframe选择器 >>> iframe内选择器'，逐层进入 iframe；单层即普通 CSS（Playwright 的 CSS 引擎可穿透开放的 Shadow DOM）
function splitSelector(selector) {
  return String(selector || '').split(/\s*>>>\s*/).map(part => part.trim()).filter(Boolean);
}
function selectorFor(page, selector) {
  const parts = splitSelector(selector);
  if (!parts.length) throw new Error('CSS 选择器为空，请重新选取输入框');
  let locator = page;
  while (parts.length > 1) locator = locator.frameLocator(parts.shift());
  return locator.locator(parts[0]);
}

async function pageInfo(page) {
  const info = await page.evaluate(() => ({
    title: document.title,
    url: location.href,
    text: document.body?.innerText || '',
    links: [...document.querySelectorAll('a[href]')].map(a => ({ text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 120), href: a.href }))
  }));
  const image = await page.screenshot({ type: 'jpeg', quality: 72 });
  return { ...info, screenshot: image.toString('base64'), imageWidth: VIEWPORT.width, imageHeight: VIEWPORT.height };
}

// ---------- 选取输入框 ----------
// 在目标页面坐标 (x, y) 点击，识别命中的输入框并生成 Playwright 可用的选择器。
// 支持：普通 input/textarea/select/contenteditable、开放 Shadow DOM、iframe 内嵌表单、label 关联控件。
async function pickElement(page, x, y) {
  for (const frame of page.frames()) await frame.evaluate(() => document.activeElement?.blur?.()).catch(() => {});
  await page.mouse.click(x, y);
  await page.waitForTimeout(120);

  let found = null;
  for (const frame of page.frames()) {
    const hit = await frame.evaluate(({ px, py }) => {
      const isField = el => !!el && el.nodeType === 1 && typeof el.matches === 'function' && el.matches(
        'input:not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=color]), textarea, select, [contenteditable]:not([contenteditable="false"])'
      );
      const escAttr = v => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const escId = v => CSS.escape(v);
      const unique = (root, sel) => { try { return root.querySelectorAll(sel).length === 1; } catch { return false; } };

      const describe = el => {
        const root = el.getRootNode() || document;
        const tag = el.localName;
        const attr = n => el.getAttribute(n);
        const cands = [];
        if (el.id) cands.push('#' + escId(el.id));
        if (attr('name')) cands.push(`${tag}[name="${escAttr(attr('name'))}"]`);
        if (attr('placeholder')) cands.push(`${tag}[placeholder="${escAttr(attr('placeholder'))}"]`);
        if (attr('aria-label')) cands.push(`${tag}[aria-label="${escAttr(attr('aria-label'))}"]`);
        if (attr('autocomplete') && attr('autocomplete') !== 'off') cands.push(`${tag}[autocomplete="${escAttr(attr('autocomplete'))}"]`);
        // 兜底：自底向上的 nth-of-type 路径
        const path = [];
        for (let node = el; node && node.nodeType === 1 && node !== root && node !== document.body && node !== document.documentElement; node = node.parentElement) {
          let part = node.localName;
          const nm = node.getAttribute('name');
          if (node.id && unique(root, '#' + escId(node.id))) part = '#' + escId(node.id);
          else if (nm) part += `[name="${escAttr(nm)}"]`;
          const sibs = node.parentElement ? [...node.parentElement.children].filter(s => s.localName === node.localName) : [];
          if (sibs.length > 1) part += `:nth-of-type(${sibs.indexOf(node) + 1})`;
          path.unshift(part);
          const cand = path.join(' > ');
          if (unique(root, cand)) { cands.push(cand); break; }
        }
        let sel = cands.find(c => unique(root, c)) || cands[cands.length - 1] || tag;
        // Shadow DOM：为选择器补上宿主前缀（Playwright CSS 引擎可穿透开放 shadow root）
        const hosts = [];
        let r = root;
        while (r && r.nodeType === 11 && r.host) {
          const host = r.host;
          let hsel;
          if (host.id) hsel = '#' + escId(host.id);
          else {
            const hs = host.parentElement ? [...host.parentElement.children].filter(s => s.localName === host.localName) : [];
            hsel = host.localName + (hs.length > 1 ? `:nth-of-type(${hs.indexOf(host) + 1})` : '');
          }
          hosts.unshift(hsel);
          r = host.getRootNode();
        }
        if (hosts.length) sel = hosts.join(' ') + ' ' + sel;

        let label = '';
        const lab = el.closest && el.closest('label');
        if (lab) label = (lab.innerText || '').trim().slice(0, 30);
        if (!label && attr('aria-label')) label = attr('aria-label');
        if (!label && el.id) { const l2 = document.querySelector(`label[for="${escAttr(el.id)}"]`); if (l2) label = (l2.innerText || '').trim().slice(0, 30); }
        if (!label && attr('placeholder')) label = attr('placeholder');
        return {
          selector: sel,
          meta: {
            tag,
            type: (attr('type') || '').toLowerCase(),
            name: attr('name') || '',
            placeholder: attr('placeholder') || '',
            label: label.slice(0, 30),
            readonly: (tag === 'input' || tag === 'textarea') && el.hasAttribute('readonly'),
            disabled: el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true'
          }
        };
      };

      // 1) 焦点元素（穿透 Shadow DOM）
      let active = document.activeElement;
      while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
      if (isField(active)) return { mode: 'active', ...describe(active) };

      // 2) 按坐标查找（穿透 Shadow DOM，并换算 iframe 内坐标）
      let ox = 0, oy = 0, win = window;
      while (win !== win.top) {
        let fe; try { fe = win.frameElement; } catch { return null; }
        if (!fe) break;
        const r = fe.getBoundingClientRect();
        const cs = getComputedStyle(fe);
        ox += r.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
        oy += r.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
        win = win.parent;
      }
      const lx = px - ox, ly = py - oy;
      let el = document.elementFromPoint(lx, ly);
      while (el && el.shadowRoot) {
        const inner = el.shadowRoot.elementFromPoint(lx, ly);
        if (!inner || inner === el) break;
        el = inner;
      }
      if (el && !isField(el)) {
        const label = el.closest && el.closest('label');
        if (label) { const c = label.control || label.querySelector('input,textarea,select'); if (isField(c)) el = c; }
      }
      if (isField(el)) return { mode: 'point', ...describe(el) };
      return null;
    }, { px: x, py: y }).catch(() => null);
    if (hit) { found = { frame, ...hit }; break; }
  }
  if (!found) return null;

  // 若目标在 iframe 内，拼出逐层 iframe 选择器链
  const frameParts = [];
  let current = found.frame;
  while (current.parentFrame()) {
    const frameElement = await current.frameElement();
    const frameCss = await frameElement.evaluate(el => {
      const esc = value => CSS.escape(value);
      if (el.id) return `#${esc(el.id)}`;
      const name = el.getAttribute('name');
      if (name) return `${el.localName}[name="${String(name).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
      const siblings = [...el.parentElement.children].filter(s => s.localName === el.localName);
      return `${el.localName}:nth-of-type(${siblings.indexOf(el) + 1})`;
    });
    frameParts.unshift(frameCss);
    current = current.parentFrame();
  }
  return { selector: [...frameParts, found.selector].join(' >>> '), meta: found.meta, frame: found.frame === page.mainFrame() ? 'main' : 'iframe' };
}

// ---------- 向输入框写入内容 ----------
async function inspectTarget(target) {
  return target.evaluate(el => {
    const tag = el.localName;
    const type = (el.getAttribute('type') || '').toLowerCase();
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const visible = cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    // 换算到主视口坐标，供前端高亮提示
    let x = r.x, y = r.y;
    try {
      let win = el.ownerDocument.defaultView;
      while (win && win !== win.top) {
        const fe = win.frameElement;
        if (!fe) break;
        const fr = fe.getBoundingClientRect();
        const fcs = getComputedStyle(fe);
        x += fr.left + (parseFloat(fcs.borderLeftWidth) || 0) + (parseFloat(fcs.paddingLeft) || 0);
        y += fr.top + (parseFloat(fcs.borderTopWidth) || 0) + (parseFloat(fcs.paddingTop) || 0);
        win = win.parent;
      }
    } catch {}
    return {
      tag,
      type,
      readonly: (tag === 'input' || tag === 'textarea') && el.hasAttribute('readonly'),
      disabled: el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true',
      contentEditable: !!el.isContentEditable,
      visible,
      rect: { x, y, width: r.width, height: r.height }
    };
  });
}
async function setNativeValue(target, value) {
  try {
    return await target.evaluate((el, v) => {
      el.focus();
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, v); else el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, value);
  } catch { return false; }
}
async function readValue(target) {
  return target.evaluate(el => el.isContentEditable ? (el.innerText || el.textContent || '') : (el.value ?? '')).catch(() => null);
}

async function fillField(page, field) {
  const name = String(field.name || '').trim() || '输入框';
  const value = String(field.value ?? '');
  const selector = String(field.selector || '').trim();
  if (!selector) throw new Error(`“${name}”缺少 CSS 选择器，请先选取输入框`);

  const target = selectorFor(page, selector).first();
  try { await target.waitFor({ state: 'attached', timeout: 8000 }); }
  catch { throw new Error(`页面中找不到“${name}”对应的输入框，请重新选取`); }
  await target.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});

  let meta;
  try { meta = await inspectTarget(target); }
  catch { throw new Error(`“${name}”对应的输入框已失效，请重新选取`); }
  if (!meta.visible) throw new Error(`“${name}”输入框当前不可见（可能被隐藏或需要先点击展开），请让输入框显示后再导入`);
  if (meta.disabled) throw new Error(`“${name}”输入框处于禁用状态，无法导入内容`);

  // 下拉框：按 文本/值/包含 匹配选项
  if (meta.tag === 'select') {
    const options = await target.evaluate(el => [...el.options].map((o, i) => ({ i, label: (o.label || o.textContent || '').trim(), value: o.value, disabled: o.disabled })));
    const usable = options.filter(o => !o.disabled);
    let pick = usable.find(o => o.label === value || o.value === value)
      || usable.find(o => o.label.toLowerCase() === value.toLowerCase() || o.value.toLowerCase() === value.toLowerCase())
      || usable.find(o => o.label.includes(value) || o.value.includes(value));
    if (!pick) throw new Error(`“${name}”下拉框中没有“${value}”这个选项（可选：${usable.map(o => o.label).join('、').slice(0, 80)}）`);
    await target.selectOption({ index: pick.i }, { timeout: 5000 });
    return { name, tag: 'select', value: pick.label, rect: meta.rect };
  }

  let filled = false;
  if (meta.contentEditable) {
    try { await target.fill(value, { timeout: 5000 }); filled = true; } catch {}
    if (!filled) {
      await target.evaluate((el, v) => { el.focus(); el.textContent = v; el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: v })); }, value);
      filled = true;
    }
  } else if (meta.readonly) {
    // 只读输入框：临时移除 readonly 写入，随后恢复属性，兼容 React/Vue 等受控组件
    await target.evaluate(el => { el.dataset.woReadonly = '1'; el.removeAttribute('readonly'); }).catch(() => {});
    try { await target.fill(value, { timeout: 5000 }); filled = true; } catch {}
    if (!filled) filled = await setNativeValue(target, value);
    await target.evaluate(el => { if (el.dataset.woReadonly) { el.setAttribute('readonly', ''); delete el.dataset.woReadonly; } }).catch(() => {});
  } else {
    try { await target.fill(value, { timeout: 5000 }); filled = true; } catch {}
    if (!filled) filled = await setNativeValue(target, value);
  }
  if (!filled) throw new Error(`无法向“${name}”导入内容，该输入框可能被网页限制编辑`);

  // 校验是否真的写进去了；不一致时用原生 setter 兜底重试
  const norm = s => String(s).replace(/\r\n/g, '\n').trim();
  let actual = await readValue(target);
  if (actual !== null && norm(actual) !== norm(value) && actual !== value) {
    if (!meta.contentEditable) await setNativeValue(target, value).catch(() => {});
    actual = await readValue(target);
    if (actual !== null && norm(actual) !== norm(value) && actual !== value) {
      throw new Error(`“${name}”输入框未能完整写入（可能限制了输入长度或被网页改写）`);
    }
  }
  if (!meta.contentEditable) await target.evaluate(el => el.dispatchEvent(new Event('change', { bubbles: true }))).catch(() => {});
  return { name, tag: meta.tag, type: meta.type, rect: meta.rect };
}

async function runAction(page, action) {
  const timeout = 10000;
  if (action.type === 'click') {
    if (!String(action.selector || '').trim()) throw new Error('点击操作缺少 CSS 选择器；也可以直接点击右侧实时网页画面');
    await selectorFor(page, action.selector).first().click({ timeout });
  }
  else if (action.type === 'clickAt') await page.mouse.click(Number(action.x), Number(action.y));
  else if (action.type === 'pressAt') await page.keyboard.press(String(action.key));
  else if (action.type === 'typeAt') await page.keyboard.insertText(String(action.value ?? ''));
  else if (action.type === 'fill') {
    if (!String(action.selector || '').trim()) throw new Error('填写操作缺少 CSS 选择器');
    await fillField(page, { selector: action.selector, value: action.value ?? '', name: action.name || action.selector });
  }
  else if (action.type === 'select') {
    if (!String(action.selector || '').trim()) throw new Error('下拉选择缺少 CSS 选择器');
    await fillField(page, { selector: action.selector, value: action.value ?? '', name: action.name || action.selector });
  }
  else if (action.type === 'wait') await page.waitForTimeout(Math.min(Number(action.ms) || 500, 10000));
  else if (action.type === 'navigate') await page.goto(checkedUrl(action.url), { waitUntil: 'domcontentloaded', timeout: 30000 });
  else if (action.type === 'press') {
    if (!String(action.selector || '').trim()) throw new Error('按键操作缺少 CSS 选择器');
    await selectorFor(page, action.selector).first().press(String(action.key || 'Enter'), { timeout });
  }
  else throw new Error(`不支持的步骤类型：${action.type}`);
}

async function handle(req, res) {
  const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;
  if (req.method === 'GET' && pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
  }
  if (req.method !== 'POST' || !pathname.startsWith('/api/')) return json(res, 404, { error: '找不到此接口' });
  try {
    const body = await readBody(req);
    if (pathname === '/api/open') {
      await ensureBrowser();
      const context = await browser.newContext({ viewport: VIEWPORT });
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
        let el = document.elementFromPoint(x, y);
        while (el && el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner; }
        if (!el) return 'default';
        const style = getComputedStyle(el).cursor;
        if (style && style !== 'auto') return style;
        if (el.closest('a,button,[role="button"],select,[onclick],summary,label')) return 'pointer';
        if (el.matches('input:not([type=button]):not([type=submit]),textarea,[contenteditable]:not([contenteditable="false"])')) return 'text';
        return 'default';
      }, { x, y });
      return json(res, 200, { cursor: ['default', 'pointer', 'text', 'wait', 'grab', 'grabbing', 'not-allowed'].includes(cursor) ? cursor : 'default' });
    }
    if (pathname === '/api/pick-selector') {
      const x = Number(body.x), y = Number(body.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('点击坐标无效，请重新点击画面中的输入框');
      const found = await pickElement(page, x, y);
      if (!found) throw new Error('没有定位到输入框：请点击网页中真正可以输入文字的位置（输入框内部），而不是旁边的文字或按钮');
      return json(res, 200, { selector: found.selector, element: found.meta });
    }
    // 单字段导入：选中输入框 → 侧边栏写内容 → 点击导入
    if (pathname === '/api/import') {
      const selector = String(body.selector || '').trim();
      if (!selector) throw new Error('请先选取一个输入框');
      if (body.value === undefined || body.value === null || String(body.value) === '') throw new Error('请输入要导入的内容');
      const filled = await fillField(page, { selector, value: body.value, name: body.name || '输入框' });
      return json(res, 200, { ok: true, filled, ...(await pageInfo(page)) });
    }
    if (pathname === '/api/fill-many') {
      if (!Array.isArray(body.fields) || body.fields.length < 1 || body.fields.length > 20) throw new Error('请提供 1 到 20 个字段');
      const fields = body.fields.filter(field => field.value !== undefined && field.value !== null && String(field.value) !== '');
      if (!fields.length) throw new Error('请至少填写一项字段内容');
      const completed = [];
      const failed = [];
      const highlights = [];
      for (const field of fields) {
        const label = String(field.name || '').trim() || field.selector || '输入框';
        try {
          const result = await fillField(page, field);
          completed.push(label);
          if (result.rect && result.rect.width > 0) highlights.push(result.rect);
        } catch (error) {
          failed.push({ name: label, error: cleanError(error) });
        }
      }
      return json(res, 200, { completed, failed, highlights, ...(await pageInfo(page)) });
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
  } catch (error) { return json(res, 400, { error: cleanError(error) }); }
}
const server = http.createServer((req, res) => { handle(req, res).catch(e => json(res, 500, { error: cleanError(e) })); });
server.listen(PORT, () => console.log(`Web Operator is running at http://localhost:${PORT}`));
process.on('SIGINT', async () => { await browser?.close(); process.exit(0); });
