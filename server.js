const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const VIEWPORT = { width: 1600, height: 900 };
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
  if (!browser || !browser.isConnected()) {
    browser = await chromium.launch({
      headless: true,
      // 多视口同时实时渲染：避免后台页面被节流（定时器/渲染降频）
      args: ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding']
    });
  }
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

// ---------- 输入框定位（宽松模式：不因“找不到”而拒绝导入） ----------
// 通用可填写元素（不含勾选/单选/文件/按钮，排除已用过的标记元素）
const GENERIC_FIELD_CSS = 'input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=color]):not([data-wo-used]), textarea:not([data-wo-used]), [contenteditable]:not([contenteditable="false"]):not([data-wo-used])';

// 字段名 → 常见中英文关键词（按优先级）
function nameKeywords(name) {
  const raw = String(name || '').trim();
  if (!raw) return [];
  const keys = [];
  const add = (...arr) => arr.forEach(k => { if (k && !keys.includes(k)) keys.push(k); });
  add(raw);
  if (/确认|再次|重复|confirm|repeat|re-?enter|retype/i.test(raw)) add('确认密码', '确认', '再次', '重复', 'confirm', 'repeat', 'repassword', 'retype');
  if (/密码|password|pwd|pass/i.test(raw)) add('密码', 'password', 'passwd', 'pwd');
  if (/用户名|账号|帐号|username|user|account|login/i.test(raw)) add('用户名', '账号', '帐号', 'username', 'user', 'account', 'login');
  if (/邮箱|email|mail/i.test(raw)) add('邮箱', 'email', 'mail');
  if (/手机|电话|phone|mobile|tel/i.test(raw)) add('手机', '手机号', '电话', 'phone', 'mobile', 'tel');
  if (/验证码|校验码|code|captcha|verify/i.test(raw)) add('验证码', '校验码', 'captcha', 'verify', 'code');
  if (/搜索|查找|search|query|keyword/i.test(raw)) add('搜索', 'search', 'keyword', 'query');
  if (/昵称|nick/i.test(raw)) add('昵称', 'nick', 'nickname');
  return keys;
}

// 按优先级生成候选选择器：原始选择器 → 去掉 nth-of-type → 属性片段 → 字段名关键词模糊匹配
function selectorCandidates(selector, name) {
  const parts = splitSelector(selector);
  const last = parts[parts.length - 1] || '';
  const list = [];
  const add = s => { s = String(s || '').trim(); if (s && !list.includes(s)) list.push(s); };
  if (last) {
    add(last);
    const stripped = last.replace(/:nth-of-type\(\d+\)/g, '');
    if (stripped && stripped !== last) add(stripped);
    const re = /\[(name|placeholder|aria-label|id|autocomplete|type|title)="((?:[^"\\]|\\.)*)"\]/g;
    let m;
    while ((m = re.exec(last))) add(`[${m[1]}="${m[2]}"]`);
    const idm = last.match(/^#([^\s>]+)$/);
    if (idm) add(`[id="${idm[1]}"]`);
  }
  for (const k of nameKeywords(name)) {
    add(`[placeholder*="${k}" i]`);
    add(`[aria-label*="${k}" i]`);
    add(`[name*="${k}" i]`);
    add(`[id*="${k}" i]`);
  }
  return list;
}

async function probeCss(frame, css) {
  try {
    const loc = frame.locator(css);
    if (!(await loc.count())) return null;
    const vis = loc.filter({ visible: true });
    if (await vis.count().catch(() => 0)) return { frame, locator: vis.first(), css, visible: true };
    return { frame, locator: loc.first(), css, visible: false };
  } catch { return null; }
}

const IS_FIELD_MATCH = 'input:not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=color]), textarea, select, [contenteditable]:not([contenteditable="false"])';

async function locateFocused(page) {
  const token = 'wo-focus-' + crypto.randomUUID().slice(0, 8);
  for (const frame of page.frames()) {
    const ok = await frame.evaluate(({ token, matcher }) => {
      const isField = el => !!el && el.nodeType === 1 && typeof el.matches === 'function' && el.matches(matcher);
      let el = document.activeElement;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      if (!isField(el) || el.hasAttribute('data-wo-used')) return false;
      el.setAttribute('data-wo-target', token);
      return true;
    }, { token, matcher: IS_FIELD_MATCH }).catch(() => false);
    if (ok) return { frame, locator: frame.locator(`[data-wo-target="${token}"]`).first(), css: null, visible: true };
  }
  return null;
}

async function locateByText(page, name) {
  const keys = nameKeywords(name).map(k => k.toLowerCase());
  if (!keys.length) return null;
  const token = 'wo-text-' + crypto.randomUUID().slice(0, 8);
  for (const frame of page.frames()) {
    const ok = await frame.evaluate(({ token, keys }) => {
      const isField = el => !!el && el.nodeType === 1 && typeof el.matches === 'function' && el.matches('input:not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=color]), textarea, select, [contenteditable]:not([contenteditable="false"])');
      const visible = el => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
      const textOf = el => {
        let t = [el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('name'), el.id, el.getAttribute('title')].filter(Boolean).join(' ');
        const lab = el.closest && el.closest('label');
        if (lab) t += ' ' + (lab.innerText || '');
        if (el.id) { const l2 = document.querySelector(`label[for="${CSS.escape(el.id)}"]`); if (l2) t += ' ' + (l2.innerText || ''); }
        const prev = el.previousElementSibling;
        if (prev && (prev.innerText || '').length < 30) t += ' ' + prev.innerText;
        const parent = el.parentElement;
        if (parent && (parent.innerText || '').length < 60) t += ' ' + parent.innerText;
        return t.toLowerCase();
      };
      const all = [...document.querySelectorAll('input,textarea,select,[contenteditable]:not([contenteditable="false"])')].filter(el => isField(el) && !el.hasAttribute('data-wo-used'));
      let best = null, bestScore = -1;
      for (const el of all) {
        const text = textOf(el);
        let s = -1;
        keys.forEach((k, i) => { if (text.includes(k)) s = Math.max(s, 1000 - i * 10 + (visible(el) ? 50 : 0)); });
        if (s > bestScore) { bestScore = s; best = el; }
      }
      if (!best) return false;
      best.setAttribute('data-wo-target', token);
      return true;
    }, { token, keys }).catch(() => false);
    if (ok) return { frame, locator: frame.locator(`[data-wo-target="${token}"]`).first(), css: null, visible: true };
  }
  return null;
}

async function locateFirst(page) {
  for (const frame of page.frames()) {
    try {
      const loc = frame.locator(GENERIC_FIELD_CSS).filter({ visible: true });
      if (await loc.count()) return { frame, locator: loc.first(), css: GENERIC_FIELD_CSS, visible: true };
    } catch {}
  }
  return null;
}

// 宽松定位：依次尝试 选择器 → 简化选择器 → 属性 → 字段名关键词 → 焦点元素 → 标签文字 → 第一个可见输入框
async function resolveField(page, { selector, name }) {
  const cssList = selectorCandidates(selector, name);
  for (let attempt = 0; attempt < 3; attempt++) {
    const frames = page.frames();
    let hidden = null;
    for (const css of cssList) {
      for (const frame of frames) {
        const hit = await probeCss(frame, css);
        if (!hit) continue;
        if (hit.visible) return { ...hit, via: 'css' };
        if (!hidden) hidden = { ...hit, via: 'css-hidden' };
      }
    }
    const focused = await locateFocused(page);
    if (focused) return { ...focused, via: 'focused' };
    const byText = await locateByText(page, name);
    if (byText) return { ...byText, via: 'text' };
    if (hidden) return hidden;
    const first = await locateFirst(page);
    if (first) return { ...first, via: 'first' };
    if (attempt < 2) await page.waitForTimeout(600);
  }
  return null;
}

async function clearMarks(page, includeUsed) {
  for (const frame of page.frames()) {
    await frame.locator('[data-wo-target]').evaluateAll(els => els.forEach(el => el.removeAttribute('data-wo-target'))).catch(() => {});
    if (includeUsed) await frame.locator('[data-wo-used]').evaluateAll(els => els.forEach(el => el.removeAttribute('data-wo-used'))).catch(() => {});
  }
}

async function pageInfo(page, withShot = true) {
  const info = await page.evaluate(() => ({
    title: document.title,
    url: location.href,
    text: document.body?.innerText || '',
    links: [...document.querySelectorAll('a[href]')].map(a => ({ text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 120), href: a.href }))
  }));
  if (!withShot) return { ...info, screenshot: '', imageWidth: VIEWPORT.width, imageHeight: VIEWPORT.height };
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
      displayName: (() => {
        let t = '';
        const lab = el.closest && el.closest('label');
        if (lab) t = (lab.innerText || '').trim();
        if (!t) t = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.id || '';
        return String(t).replace(/\s+/g, ' ').slice(0, 24);
      })(),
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

async function fillField(page, field, opts = {}) {
  const name = String(field.name || '').trim() || '输入框';
  const value = String(field.value ?? '');
  const selector = String(field.selector || '').trim();
  const strict = !!opts.strict;

  let target;
  if (strict) {
    if (!selector) throw new Error(`“${name}”缺少 CSS 选择器，请先选取输入框`);
    target = selectorFor(page, selector).first();
    try { await target.waitFor({ state: 'attached', timeout: 8000 }); }
    catch { throw new Error(`页面中找不到“${name}”对应的输入框，请重新选取`); }
  } else {
    // 宽松模式：选择器失效/不存在时自动按 属性 → 字段名关键词 → 焦点元素 → 标签文字 → 第一个可见输入框 逐级兜底
    const resolved = await resolveField(page, { selector, name });
    if (!resolved) throw new Error('当前页面没有可写入的输入框，请确认网页已加载完成');
    target = resolved.locator;
  }
  await target.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});

  let meta;
  try { meta = await inspectTarget(target); }
  catch { throw new Error(`“${name}”对应的输入框已失效，请重新选取`); }
  const finalName = (name === '输入框' && meta.displayName) ? meta.displayName : name;

  let unlock = [];
  try {
    // 不设限制：禁用、只读、长度限制先临时解除，写入后恢复原状
    unlock = await target.evaluate(el => {
      const undo = [];
      if (el.disabled) { el.disabled = false; undo.push('disabled'); }
      if (el.hasAttribute('readonly')) { el.removeAttribute('readonly'); undo.push('readonly'); }
      if (el.hasAttribute('maxlength')) { el.dataset.woMaxlength = el.getAttribute('maxlength'); el.removeAttribute('maxlength'); undo.push('maxlength'); }
      return undo;
    }).catch(() => []);

    // 下拉框：按 文本/值/包含 匹配选项
    if (meta.tag === 'select') {
      const options = await target.evaluate(el => [...el.options].map((o, i) => ({ i, label: (o.label || o.textContent || '').trim(), value: o.value, disabled: o.disabled })));
      const usable = options.filter(o => !o.disabled);
      let pick = usable.find(o => o.label === value || o.value === value)
        || usable.find(o => o.label.toLowerCase() === value.toLowerCase() || o.value.toLowerCase() === value.toLowerCase())
        || usable.find(o => o.label.includes(value) || o.value.includes(value));
      if (!pick) throw new Error(`“${name}”下拉框中没有“${value}”这个选项（可选：${usable.map(o => o.label).join('、').slice(0, 80)}）`);
      await target.selectOption({ index: pick.i }, { timeout: 5000 });
      return { name: finalName, tag: 'select', value: pick.label, rect: meta.rect, complete: true };
    }

    // 可见元素优先用 Playwright fill（兼容受控组件）；不可见/被拦截时用原生 setter 直接写入
    let filled = false;
    if (meta.visible) { try { await target.fill(value, { timeout: 4000 }); filled = true; } catch {} }
    if (!filled) {
      if (meta.contentEditable) {
        await target.evaluate((el, v) => { el.focus(); el.textContent = v; el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: v })); }, value).catch(() => {});
        filled = true;
      } else {
        filled = await setNativeValue(target, value);
      }
    }
    if (!filled) throw new Error(`无法向“${name}”导入内容`);

    // 回读校验：不一致时用原生 setter 再兜底一次；仍不一致也不拦截，只标记 complete=false 供界面提示
    const norm = s => String(s).replace(/\r\n/g, '\n').trim();
    let actual = await readValue(target);
    if (actual !== null && norm(actual) !== norm(value) && actual !== value) {
      if (meta.contentEditable) await target.evaluate((el, v) => { el.textContent = v; el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: v })); }, value).catch(() => {});
      else await setNativeValue(target, value).catch(() => {});
      actual = await readValue(target);
    }
    const complete = actual === null || norm(actual) === norm(value) || actual === value;
    if (!meta.contentEditable) await target.evaluate(el => el.dispatchEvent(new Event('change', { bubbles: true }))).catch(() => {});
    return { name: finalName, tag: meta.tag, type: meta.type, rect: meta.rect, complete };
  } finally {
    await target.evaluate((el, undo) => {
      if (undo.includes('disabled')) el.disabled = true;
      if (undo.includes('readonly')) el.setAttribute('readonly', '');
      if (undo.includes('maxlength') && el.dataset.woMaxlength !== undefined) { el.setAttribute('maxlength', el.dataset.woMaxlength); delete el.dataset.woMaxlength; }
      el.setAttribute('data-wo-used', '1');
    }, unlock).catch(() => {});
    await clearMarks(page, false);
  }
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
    await fillField(page, { selector: action.selector, value: action.value ?? '', name: action.name || action.selector }, { strict: true });
  }
  else if (action.type === 'select') {
    if (!String(action.selector || '').trim()) throw new Error('下拉选择缺少 CSS 选择器');
    await fillField(page, { selector: action.selector, value: action.value ?? '', name: action.name || action.selector }, { strict: true });
  }
  else if (action.type === 'wait') await page.waitForTimeout(Math.min(Number(action.ms) || 500, 10000));
  else if (action.type === 'navigate') await page.goto(checkedUrl(action.url), { waitUntil: 'domcontentloaded', timeout: 30000 });
  else if (action.type === 'press') {
    if (!String(action.selector || '').trim()) throw new Error('按键操作缺少 CSS 选择器');
    await selectorFor(page, action.selector).first().press(String(action.key || 'Enter'), { timeout });
  }
  else throw new Error(`不支持的步骤类型：${action.type}`);
}

// ---------- 选取确认按钮（只识别，不触发点击） ----------
async function frameSelectorChain(frame) {
  const parts = [];
  let current = frame;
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
    parts.unshift(frameCss);
    current = current.parentFrame();
  }
  return parts;
}

async function pickClickable(page, x, y) {
  for (const frame of page.frames()) {
    const hit = await frame.evaluate(({ px, py }) => {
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
      while (el && el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(lx, ly); if (!inner || inner === el) break; el = inner; }
      if (!el) return null;
      const CLICKABLE = 'button, a[href], input[type="submit"], input[type="button"], input[type="reset"], input[type="image"], [role="button"], [onclick], summary, label';
      let btn = el.closest ? el.closest(CLICKABLE) : null;
      if (!btn) {
        for (let n = el; n && n !== document.body; n = n.parentElement) {
          if (getComputedStyle(n).cursor === 'pointer') { btn = n; break; }
        }
      }
      if (!btn) return null;

      const escAttr = v => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const escId = v => CSS.escape(v);
      const root = btn.getRootNode() || document;
      const unique = (r, sel) => { try { return r.querySelectorAll(sel).length === 1; } catch { return false; } };
      const tag = btn.localName;
      const attr = n => btn.getAttribute(n);
      const cands = [];
      if (btn.id) cands.push('#' + escId(btn.id));
      if (attr('name')) cands.push(`${tag}[name="${escAttr(attr('name'))}"]`);
      if (attr('aria-label')) cands.push(`${tag}[aria-label="${escAttr(attr('aria-label'))}"]`);
      if (attr('value')) cands.push(`${tag}[value="${escAttr(attr('value'))}"]`);
      if (attr('type')) cands.push(`${tag}[type="${escAttr(attr('type'))}"]`);
      const path = [];
      for (let node = btn; node && node.nodeType === 1 && node !== root && node !== document.body && node !== document.documentElement; node = node.parentElement) {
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
      const label = String(btn.innerText || btn.value || btn.getAttribute('aria-label') || btn.getAttribute('title') || btn.localName).trim().replace(/\s+/g, ' ').slice(0, 24);
      return { selector: sel, label };
    }, { px: x, py: y }).catch(() => null);
    if (hit) {
      const chain = await frameSelectorChain(frame);
      return { selector: [...chain, hit.selector].join(' >>> '), label: hit.label, frame: frame === page.mainFrame() ? 'main' : 'iframe' };
    }
  }
  return null;
}

// ---------- 按选择器检查元素（供多视口同步选取：把源视口选中的元素同步到其他视口） ----------
async function inspectSelection(page, selector, kind) {
  const loc = selectorFor(page, selector).first();
  const count = await loc.count();
  if (!count) throw new Error('页面中没有找到同一个元素');
  if (kind === 'button') {
    const label = await loc.evaluate(el => String(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.localName).trim().replace(/\s+/g, ' ').slice(0, 24)).catch(() => '');
    return { selector, label };
  }
  const element = await loc.evaluate(el => {
    const tag = el.localName;
    const attr = n => el.getAttribute(n);
    const escAttr = v => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    let label = '';
    const lab = el.closest && el.closest('label');
    if (lab) label = (lab.innerText || '').trim().slice(0, 30);
    if (!label && attr('aria-label')) label = attr('aria-label');
    if (!label && el.id) {
      const root = el.getRootNode() || document;
      const l2 = root.querySelector ? root.querySelector(`label[for="${escAttr(el.id)}"]`) : null;
      if (l2) label = (l2.innerText || '').trim().slice(0, 30);
    }
    if (!label && attr('placeholder')) label = attr('placeholder');
    return {
      tag,
      type: (attr('type') || '').toLowerCase(),
      name: attr('name') || '',
      placeholder: attr('placeholder') || '',
      label: label.slice(0, 30),
      readonly: (tag === 'input' || tag === 'textarea') && el.hasAttribute('readonly'),
      disabled: el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true'
    };
  });
  return { selector, element };
}

// ---------- 确认按钮：点击并校验页面是否响应 ----------
async function pageSnapshot(page) {
  return page.evaluate(() => ({ url: location.href, title: document.title, text: (document.body?.innerText || '').slice(0, 4000) })).catch(() => ({ url: '', title: '', text: '' }));
}
async function resolveConfirmButton(page, selector) {
  const parts = splitSelector(selector);
  const last = parts[parts.length - 1] || '';
  const cands = [];
  const add = s => { s = String(s || '').trim(); if (s && !cands.includes(s)) cands.push(s); };
  if (selector) add(selector);
  if (last) { add(last); add(last.replace(/:nth-of-type\(\d+\)/g, '')); }
  for (const k of ['确认', '确定', '提交', '保存', '登录', '下一步', '完成', 'confirm', 'submit', 'ok', 'save', 'login', 'next']) {
    add(`button:has-text("${k}")`);
    add(`input[type="submit"][value*="${k}" i]`);
    add(`input[type="button"][value*="${k}" i]`);
    add(`[role="button"]:has-text("${k}")`);
  }
  add('button[type="submit"]'); add('input[type="submit"]'); add('button');
  for (const css of cands) {
    for (const frame of page.frames()) {
      try {
        const loc = frame.locator(css).filter({ visible: true });
        if (await loc.count()) return { locator: loc.first(), css };
      } catch {}
    }
  }
  return null;
}
async function confirmOnPage(page, selector, sessionId) {
  const before = await pageSnapshot(page);
  const resolved = await resolveConfirmButton(page, selector);
  if (!resolved) throw new Error('页面中找不到确认按钮，请重新选取');
  const context = page.context();
  let popup = null;
  const onPage = p => { if (p !== page) popup = p; };
  context.on('page', onPage);
  try {
    await resolved.locator.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    await resolved.locator.click({ timeout: 8000 });
    await page.waitForTimeout(900);
    if (!popup) await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(250);
  } finally {
    context.off('page', onPage);
  }
  if (popup) {
    await popup.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    await popup.waitForTimeout(300);
    const info = await pageSnapshot(popup);
    if (sessionId) { sessions.set(sessionId, popup); await rebindCast(sessionId); }
    return { clicked: true, changed: true, popup: true, url: info.url, title: info.title, page: popup };
  }
  const after = await pageSnapshot(page);
  const changed = before.url !== after.url || before.title !== after.title || before.text !== after.text;
  return { clicked: true, changed, popup: false, url: after.url, title: after.title, page };
}

// ---------- 实时画面：CDP 推流（screencast）+ WebSocket 输入转发 ----------
// 每个视口订阅后由浏览器主动推送画面帧（页面有变化才发），鼠标/键盘/滚轮直接转发给网页，
// 不再靠定时整页截图轮询，滚动、输入、动画都即时可见。
const casts = new Map(); // sessionId -> cast
const castPending = new Map(); // sessionId -> { page, promise }
const CURSOR_STYLES = ['default', 'pointer', 'text', 'wait', 'grab', 'grabbing', 'not-allowed'];
const FRAME_INTERVAL = 24; // 单视口最高约 40fps，多余帧合并为最新一帧
const KEY_DEFS = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Tab: { code: 'Tab', vk: 9 },
  Backspace: { code: 'Backspace', vk: 8 },
  Delete: { code: 'Delete', vk: 46 },
  Escape: { code: 'Escape', vk: 27 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
  PageUp: { code: 'PageUp', vk: 33 },
  PageDown: { code: 'PageDown', vk: 34 }
};

function sendWs(ws, value) {
  if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(value)); } catch {} }
}
function packFrame(id, jpeg) {
  const header = Buffer.from(JSON.stringify({ i: id }), 'utf8');
  const out = Buffer.allocUnsafe(2 + header.length + jpeg.length);
  out.writeUInt16LE(header.length, 0);
  header.copy(out, 2);
  jpeg.copy(out, 2 + header.length);
  return out;
}
function flushFrame(id, cast) {
  if (cast.closed || !cast.lastFrame) return;
  const clients = [...cast.clients].filter(ws => ws.readyState === 1);
  if (!clients.length) return;
  const now = Date.now();
  const wait = FRAME_INTERVAL - (now - cast.lastSentAt);
  if (wait > 0) {
    if (!cast.sendTimer) cast.sendTimer = setTimeout(() => { cast.sendTimer = null; flushFrame(id, cast); }, wait);
    return;
  }
  if (clients.some(ws => ws.bufferedAmount > 2_500_000)) {
    if (!cast.retryTimer) cast.retryTimer = setTimeout(() => { cast.retryTimer = null; flushFrame(id, cast); }, 80);
    return;
  }
  cast.lastSentAt = now;
  const payload = packFrame(id, cast.lastFrame);
  for (const ws of clients) { try { ws.send(payload, { binary: true }); } catch {} }
}
async function stopCast(id, cast) {
  cast = cast || casts.get(id);
  if (!cast) return;
  if (casts.get(id) === cast) casts.delete(id);
  if (cast.closed) return;
  cast.closed = true;
  clearTimeout(cast.sendTimer); clearTimeout(cast.retryTimer); clearTimeout(cast.cursorTimer);
  cast.clients.clear();
  try { await cast.cdp.send('Page.stopScreencast'); } catch {}
  try { await cast.cdp.detach(); } catch {}
}
function ensureCast(id) {
  const page = sessions.get(id);
  if (!page || page.isClosed()) return Promise.reject(new Error('浏览器页面已关闭，请重新打开网址'));
  const existing = casts.get(id);
  if (existing && !existing.closed && existing.page === page) return Promise.resolve(existing);
  const pending = castPending.get(id);
  if (pending && pending.page === page) return pending.promise;
  const promise = (async () => {
    if (existing) await stopCast(id, existing);
    const cdp = await page.context().newCDPSession(page);
    const cast = {
      id, page, cdp, clients: new Set(), lastFrame: null, lastMeta: null, lastSentAt: 0,
      sendTimer: null, retryTimer: null, cursorTimer: null, cursor: '',
      pointerX: 0, pointerY: 0, lastClickAt: 0, lastClickX: 0, lastClickY: 0, clickCount: 1, closed: false
    };
    casts.set(id, cast);
    cdp.on('Page.screencastFrame', ev => {
      if (cast.closed) return;
      cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
      cast.lastFrame = Buffer.from(ev.data, 'base64');
      cast.lastMeta = ev.metadata || null;
      flushFrame(id, cast);
    });
    await cdp.send('Page.enable');
    // 后台页面也保持活跃渲染与定时器（多视口同时实时更新）
    cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height, everyNthFrame: 1 });
    return cast;
  })();
  const entry = { page, promise };
  castPending.set(id, entry);
  const cleanup = () => { if (castPending.get(id) === entry) castPending.delete(id); };
  promise.then(cleanup, cleanup);
  return promise;
}
// 确认按钮打开新页面后，把该视口的推流订阅迁移到新页面
async function rebindCast(id) {
  const cast = casts.get(id);
  if (!cast) return;
  const page = sessions.get(id);
  if (cast.page === page) return;
  const clients = [...cast.clients];
  await stopCast(id, cast);
  if (!clients.length || !page || page.isClosed()) return;
  try {
    const next = await ensureCast(id);
    for (const ws of clients) {
      if (ws.readyState !== 1) continue;
      next.clients.add(ws);
    }
    if (next.lastFrame) flushFrame(id, next);
  } catch {}
}
async function cursorAt(page, x, y) {
  const cursor = await page.evaluate(({ x, y }) => {
    let el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner; }
    if (!el) return 'default';
    const style = getComputedStyle(el).cursor;
    if (style && style !== 'auto') return style;
    if (el.closest('a,button,[role="button"],select,[onclick],summary,label')) return 'pointer';
    if (el.matches('input:not([type=button]):not([type=submit]),textarea,[contenteditable]:not([contenteditable="false"])')) return 'text';
    return 'default';
  }, { x, y }).catch(() => 'default');
  return CURSOR_STYLES.includes(cursor) ? cursor : 'default';
}
function clampCoord(v, max) { const n = Number(v); return Math.max(0, Math.min(max - 1, Number.isFinite(n) ? n : 0)); }

async function handleMouse(ws, msg) {
  let cast;
  try { cast = await ensureCast(msg.id); } catch (e) { sendWs(ws, { t: 'stream', id: msg.id, ok: false, error: cleanError(e) }); return; }
  if (cast.closed) return;
  const x = clampCoord(msg.x, VIEWPORT.width), y = clampCoord(msg.y, VIEWPORT.height);
  if (msg.type === 'move') {
    cast.pointerX = x; cast.pointerY = y;
    await cast.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }).catch(() => {});
    if (!cast.cursorTimer) {
      cast.cursorTimer = setTimeout(async () => {
        cast.cursorTimer = null;
        if (cast.closed) return;
        const c = await cursorAt(cast.page, cast.pointerX, cast.pointerY);
        if (c !== cast.cursor) { cast.cursor = c; for (const w of cast.clients) sendWs(w, { t: 'cursor', id: cast.id, cursor: c }); }
      }, 90);
    }
    return;
  }
  if (msg.type === 'down') {
    const now = Date.now();
    if (now - cast.lastClickAt < 420 && Math.abs(x - cast.lastClickX) < 6 && Math.abs(y - cast.lastClickY) < 6) cast.clickCount = Math.min(3, cast.clickCount + 1);
    else cast.clickCount = 1;
    cast.lastClickAt = now; cast.lastClickX = x; cast.lastClickY = y;
    await cast.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: cast.clickCount }).catch(() => {});
    return;
  }
  if (msg.type === 'up') {
    await cast.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: cast.clickCount }).catch(() => {});
    return;
  }
  if (msg.type === 'wheel') {
    await cast.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: Number(msg.deltaX) || 0, deltaY: Number(msg.deltaY) || 0 }).catch(() => {});
  }
}
async function handleKey(ws, msg) {
  let cast;
  try { cast = await ensureCast(msg.id); } catch (e) { sendWs(ws, { t: 'stream', id: msg.id, ok: false, error: cleanError(e) }); return; }
  if (cast.closed) return;
  if (msg.action === 'text') {
    const text = String(msg.text || '');
    if (text) await cast.cdp.send('Input.insertText', { text }).catch(() => {});
    return;
  }
  const modifiers = Number(msg.modifiers) || 0;
  const key = String(msg.key || '');
  const def = KEY_DEFS[key];
  if (def) {
    const base = { key, code: def.code, windowsVirtualKeyCode: def.vk, nativeVirtualKeyCode: def.vk, modifiers };
    const down = Object.assign({ type: 'keyDown' }, base);
    if (def.text) { down.text = def.text; down.unmodifiedText = def.text; }
    await cast.cdp.send('Input.dispatchKeyEvent', down).catch(() => {});
    await cast.cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base)).catch(() => {});
    return;
  }
  // 组合键（Ctrl+A / Ctrl+C / Ctrl+Z 等）
  if (key.length === 1) {
    const upper = key.toUpperCase();
    let code = '';
    if (/[a-z]/i.test(key)) code = 'Key' + upper;
    else if (/[0-9]/.test(key)) code = 'Digit' + key;
    const vk = upper.charCodeAt(0);
    const base = { key, code: code || undefined, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
    await cast.cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'rawKeyDown' }, base)).catch(() => {});
    await cast.cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base)).catch(() => {});
  }
}
function cleanupClient(ws) {
  if (!ws.subs) return;
  for (const id of [...ws.subs]) {
    const cast = casts.get(id);
    if (cast) { cast.clients.delete(ws); if (!cast.clients.size) stopCast(id, cast); }
  }
  ws.subs.clear();
}
async function handleWsMessage(ws, msg) {
  if (msg.t === 'sub') {
    const id = String(msg.id || '');
    const page = sessions.get(id);
    if (!page || page.isClosed()) { sendWs(ws, { t: 'stream', id, ok: false, error: '页面未打开' }); return; }
    ws.subs = ws.subs || new Set();
    ws.subs.add(id);
    let cast;
    try { cast = await ensureCast(id); } catch (e) { sendWs(ws, { t: 'stream', id, ok: false, error: cleanError(e) }); return; }
    cast.clients.add(ws);
    sendWs(ws, { t: 'stream', id, ok: true });
    if (cast.lastFrame) flushFrame(id, cast);
    return;
  }
  if (msg.t === 'unsub') {
    const id = String(msg.id || '');
    if (ws.subs) ws.subs.delete(id);
    const cast = casts.get(id);
    if (cast) { cast.clients.delete(ws); if (!cast.clients.size) stopCast(id, cast); }
    return;
  }
  if (msg.t === 'mouse') return handleMouse(ws, msg);
  if (msg.t === 'key') return handleKey(ws, msg);
}

// ---------- 原生模式：同源反向代理（iframe 直接渲染真实网页 DOM） ----------
let INJECT_JS = '';
try { INJECT_JS = fs.readFileSync(path.join(ROOT, 'proxy-inject.js'), 'utf8'); } catch {}
const proxyJars = new Map(); // vpKey -> Map(id -> { name, value, path, expires, httpOnly, secure })
const directFailHosts = new Map(); // host -> { at, msg } 近期直连失败的站点，10 分钟内直接走代理避免重复等待超时
const directOkHosts = new Map(); // host -> at 近期直连成功的站点，5 分钟内不再与代理并发竞速
const PROXY_DROP = new Set([
  'content-security-policy', 'content-security-policy-report-only', 'x-frame-options',
  'cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy',
  'strict-transport-security', 'permissions-policy', 'set-cookie', 'connection', 'keep-alive',
  'transfer-encoding', 'location', 'refresh', 'proxy-authenticate', 'proxy-authorization', 'upgrade', 'te'
]);
function escHtml(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
// 代理地址必须是绝对地址：目标页注入的 <base> 会把相对路径解析到目标站点域名下
function proxyUrlFor(origin, key, target) { return origin + '/proxy?vp=' + encodeURIComponent(key) + '&u=' + encodeURIComponent(target); }
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > 20_000_000) { reject(new Error('请求内容过大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function storeCookie(key, raw, targetUrl) {
  const parts = String(raw || '').split(';');
  const first = parts.shift() || '';
  const eq = first.indexOf('=');
  if (eq <= 0) return;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  let cpath = '/', expires = null, httpOnly = false, secure = false;
  for (const p of parts) {
    const seg = p.trim(); if (!seg) continue;
    const i = seg.indexOf('=');
    const lk = (i === -1 ? seg : seg.slice(0, i)).trim().toLowerCase();
    const v = i === -1 ? '' : seg.slice(i + 1).trim();
    if (lk === 'path' && v) cpath = v;
    else if (lk === 'max-age') { const n = Number(v); if (Number.isFinite(n)) expires = Date.now() + n * 1000; }
    else if (lk === 'expires') { const t = Date.parse(v); if (!Number.isNaN(t)) expires = t; }
    else if (lk === 'httponly') httpOnly = true;
    else if (lk === 'secure') secure = true;
  }
  let jar = proxyJars.get(key);
  if (!jar) { jar = new Map(); proxyJars.set(key, jar); }
  const id = name + '|' + cpath;
  if (expires !== null && expires <= Date.now()) jar.delete(id);
  else jar.set(id, { name, value, path: cpath, expires, httpOnly, secure });
}
function cookieHeader(key, targetUrl) {
  const jar = proxyJars.get(key);
  if (!jar || !jar.size) return '';
  const p = targetUrl.pathname || '/';
  const now = Date.now();
  const out = [];
  for (const c of jar.values()) {
    if (c.expires && c.expires <= now) continue;
    if (c.path && c.path !== '/' && !p.startsWith(c.path)) continue;
    if (c.secure && targetUrl.protocol !== 'https:') continue;
    out.push(c.name + '=' + c.value);
  }
  return out.join('; ');
}
function decodeBody(buf, enc) {
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
  if (enc === 'deflate') return zlib.inflateSync(buf);
  if (enc === 'br') return zlib.brotliDecompressSync(buf);
  return buf;
}
// 把页面 JS 里对 location 的读取/跳转改写为伪装对象 __WO_L（目标站点视角），
// 否则 location.hostname 永远是 localhost，做域名校验/拼接口的站点会白屏或死循环重定向
function rewriteLocationJS(js) {
  return js
    .replace(/\b(?:window|document|self|top|parent)\.location\s*=(?!=)/g, '__WO_L.href =')
    .replace(/\b(?:window|document|self|top|parent)\.location\b/g, '__WO_L')
    .replace(/(^|[^.\w$])location\s*\.\s*(href|hostname|host|origin|protocol|pathname|search|hash|replace|assign|reload|toString)\b/g, '$1__WO_L.$2');
}
// 模块脚本里的相对 import 改写为代理地址（保证 ES Module 也能同源加载）
// 把 JS 里 `.postMessage(msg, targetOrigin)` 的第二个参数包成 __WO_TG(targetOrigin)：
// 代理下 iframe 与父页面的真实源都是 localhost，页面写的目标站点源会导致消息被浏览器丢弃；
// 由注入脚本提供的 __WO_TG 在运行时换成真实同源源（数组等非字符串参数原样返回）。
// 用轻量词法扫描跳过字符串/注释/模板/正则，避免误改字面量内容。
function rewritePostMessageOrigins(js) {
  if (!js || js.indexOf('postMessage') === -1) return js;
  const N = js.length;
  const isIdChar = c => !!c && /[\w$]/.test(c);
  const REGEX_KEYWORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'throw', 'else', 'do', 'yield', 'await']);
  function skipQuoted(pos, quote) {
    pos++;
    while (pos < N) {
      const c = js[pos];
      if (c === '\\') { pos += 2; continue; }
      if (c === quote) return pos + 1;
      if (c === '\n') return pos;
      pos++;
    }
    return N;
  }
  function skipTemplate(pos) {
    pos++;
    while (pos < N) {
      const c = js[pos];
      if (c === '\\') { pos += 2; continue; }
      if (c === '`') return pos + 1;
      if (c === '$' && js[pos + 1] === '{') {
        pos += 2; let d = 1;
        while (pos < N && d > 0) {
          const ch = js[pos];
          if (ch === '{') { d++; pos++; }
          else if (ch === '}') { d--; pos++; }
          else if (ch === '"' || ch === "'") pos = skipQuoted(pos, ch);
          else if (ch === '`') pos = skipTemplate(pos);
          else if (ch === '/' && js[pos + 1] === '/') { while (pos < N && js[pos] !== '\n') pos++; }
          else if (ch === '/' && js[pos + 1] === '*') { const e = js.indexOf('*/', pos + 2); pos = e === -1 ? N : e + 2; }
          else pos++;
        }
        continue;
      }
      pos++;
    }
    return N;
  }
  function skipRegex(pos) {
    pos++;
    let inClass = false;
    while (pos < N) {
      const c = js[pos];
      if (c === '\\') { pos += 2; continue; }
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) { pos++; while (pos < N && /[a-z]/i.test(js[pos])) pos++; return pos; }
      else if (c === '\n') return pos;
      pos++;
    }
    return N;
  }
  function parseCall(openPos) {
    let pos = openPos + 1;
    const args = [];
    let argStart = pos, depth = 0;
    while (pos < N) {
      const c = js[pos];
      if (c === '"' || c === "'") { pos = skipQuoted(pos, c); continue; }
      if (c === '`') { pos = skipTemplate(pos); continue; }
      if (c === '/' && js[pos + 1] === '/') { pos += 2; while (pos < N && js[pos] !== '\n') pos++; continue; }
      if (c === '/' && js[pos + 1] === '*') { const e = js.indexOf('*/', pos + 2); pos = e === -1 ? N : e + 2; continue; }
      if (c === '(' || c === '[' || c === '{') { depth++; pos++; continue; }
      if (c === ')' ) {
        if (depth === 0) { args.push({ start: argStart, end: pos }); return { end: pos, args }; }
        depth--; pos++; continue;
      }
      if (c === ']' || c === '}') { depth--; pos++; continue; }
      if (c === ',' && depth === 0) { args.push({ start: argStart, end: pos }); pos++; argStart = pos; continue; }
      pos++;
    }
    return { end: N, args };
  }
  let out = '';
  let i = 0, lastSig = '', word = '', prevWord = '';
  while (i < N) {
    const c = js[i];
    if (c === '"' || c === "'") { const e = skipQuoted(i, c); out += js.slice(i, e); i = e; lastSig = c; prevWord = ''; continue; }
    if (c === '`') { const e = skipTemplate(i); out += js.slice(i, e); i = e; lastSig = '`'; prevWord = ''; continue; }
    if (c === '/' && js[i + 1] === '/') { let e = js.indexOf('\n', i); if (e === -1) e = N; out += js.slice(i, e); i = e; continue; }
    if (c === '/' && js[i + 1] === '*') { let e = js.indexOf('*/', i + 2); e = e === -1 ? N : e + 2; out += js.slice(i, e); i = e; continue; }
    if (c === '/' && (!lastSig || /[(\[{,=:!&|?;+\-*%<>~^]/.test(lastSig) || REGEX_KEYWORDS.has(prevWord))) {
      const e = skipRegex(i); out += js.slice(i, e); i = e; lastSig = '/'; prevWord = ''; continue;
    }
    if (isIdChar(c)) {
      let e = i; while (e < N && isIdChar(js[e])) e++;
      word = js.slice(i, e);
      if (word === 'postMessage' && out.endsWith('.')) {
        let p = e; while (p < N && /\s/.test(js[p])) p++;
        if (js[p] === '(') {
          const call = parseCall(p);
          if (call.args.length >= 2) {
            const a2 = call.args[1];
            const argText = js.slice(a2.start, a2.end);
            const trimmed = argText.trim();
            if (trimmed && !/^__WO_TG\s*\(/.test(trimmed) && !/__WO_TG\s*\(\s*$/.test(trimmed)) {
              const lead = argText.match(/^\s*/)[0];
              const trail = argText.match(/\s*$/)[0];
              const core = argText.slice(lead.length, argText.length - trail.length);
              // 用 typeof 保护：Worker 等没有注入脚本的环境里 __WO_TG 不存在，原样返回参数
              out += js.slice(i, a2.start) + lead + '(typeof __WO_TG==="function"?__WO_TG(' + core + '):' + core + ')' + trail + js.slice(a2.end, call.end + 1);
              i = call.end + 1;
              lastSig = ')'; prevWord = ''; word = '';
              continue;
            }
          }
          out += js.slice(i, call.end + 1);
          i = call.end + 1;
          lastSig = ')'; prevWord = ''; word = '';
          continue;
        }
      }
      out += word; prevWord = word; word = ''; lastSig = js[e - 1]; i = e;
      continue;
    }
    out += c;
    if (!/\s/.test(c)) lastSig = c;
    i++;
  }
  return out;
}
function rewriteModuleImports(js, baseUrl, key, origin) {
  return js.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'`])([^"'`\r\n]+)\2/g, (m, pre, q, spec) => {
    if (!/^(\.{0,2}\/|https?:\/\/)/i.test(spec)) return m;
    try {
      const abs = new URL(spec, baseUrl).href;
      if (!/^https?:/i.test(abs)) return m;
      return pre + q + proxyUrlFor(origin, key, abs) + q;
    } catch { return m; }
  });
}
// 把 CSS 里的 url(...) / @import 改写成同源代理地址：CSS 本身经 /proxy 返回，
// 相对路径会解析到 localhost:3000 而不是目标站，字体/图片/子样式表必须显式走代理
function rewriteCss(css, baseUrl, key, origin) {
  const toP = raw => {
    const s = String(raw).trim().replace(/^['"]|['"]$/g, '');
    if (!s || /^(data:|blob:|about:|javascript:|#|var\()/i.test(s)) return null;
    try {
      const abs = new URL(s, baseUrl).href;
      if (!/^https?:/i.test(abs)) return null;
      if (abs.indexOf(origin + '/proxy?vp=') === 0) return null;
      return proxyUrlFor(origin, key, abs);
    } catch { return null; }
  };
  let out = css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi, (m, dq, sq, bare) => {
    const p = toP(dq !== undefined ? dq : (sq !== undefined ? sq : bare));
    return p ? 'url("' + p + '")' : m;
  });
  out = out.replace(/(@import\s+)(["'])([^"']+)\2/gi, (m, pre, q, spec) => {
    const p = toP(spec);
    return p ? pre + q + p + q : m;
  });
  return out;
}
function rewriteHtml(html, targetUrl, key, origin) {
  const baseHref = targetUrl.href;
  const rewriteAttr = (tag, attrRe) => tag.replace(attrRe, (m, pre, q, dq, sq, bare) => {
    const raw = dq !== undefined ? dq : (sq !== undefined ? sq : bare);
    try {
      const abs = new URL(raw, targetUrl).href;
      if (!/^https?:/i.test(abs)) return m;
      return pre + '"' + proxyUrlFor(origin, key, abs) + '"';
    } catch { return m; }
  });
  // 先整体摘出 <script>…</script>（含内联脚本），避免后面的标签正则误改脚本字符串里的 HTML 片段
  const stripIntegrity = attrs => attrs.replace(/\sintegrity\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  const scriptSlots = [];
  html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (m, attrs, body) => {
    if (/\ssrc\s*=/i.test(attrs)) {
      // 所有外链脚本（普通/模块）都走代理：统一做 location 改写、Cookie 罐隔离，避免跨域脚本直连目标站
      // 注意：脚本内容会被改写，原 integrity 哈希必然不匹配，必须去掉 SRI 校验属性
      const outAttrs = stripIntegrity(rewriteAttr(attrs, /(\ssrc\s*=\s*)("([^"]*)"|'([^']*)'|([^\s>]+))/i));
      scriptSlots.push('<script' + outAttrs + '>' + body + '</script>');
      return '\u0000WOSCRIPT' + (scriptSlots.length - 1) + '\u0000';
    }
    const tm = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
    const type = tm ? tm[1].toLowerCase() : '';
    const isModule = type === 'module';
    if (type && !isModule && type !== 'text/javascript' && type !== 'application/javascript' && type !== 'text/ecmascript' && type !== 'application/ecmascript') {
      scriptSlots.push(m);
      return '\u0000WOSCRIPT' + (scriptSlots.length - 1) + '\u0000';
    }
    // 内联脚本：module 的 import 说明符改写为绝对代理地址；所有内联脚本把 location 改写为伪装对象
    let out = body;
    if (isModule) out = rewriteModuleImports(out, baseHref, key, origin);
    out = rewriteLocationJS(out);
    out = rewritePostMessageOrigins(out);
    scriptSlots.push('<script' + attrs + '>' + out + '</script>');
    return '\u0000WOSCRIPT' + (scriptSlots.length - 1) + '\u0000';
  });
  html = html.replace(/<meta[^>]+http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '');
  html = html.replace(/<base\b[^>]*>/gi, '');
  // meta refresh 跳转也改走代理，否则 iframe 会直接跳去目标站变成跨域
  html = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, tag => {
    return tag.replace(/(content\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i, (m, pre, dq, sq, bare) => {
      const raw = dq !== undefined ? dq : (sq !== undefined ? sq : bare);
      const mm = raw.match(/^(\s*[\d.]+\s*[;,]\s*url\s*=\s*)(['"]?)(.*?)\2\s*$/i);
      if (!mm) return m;
      try {
        const abs = new URL(mm[3], targetUrl).href;
        if (!/^https?:/i.test(abs)) return m;
        return pre + '"' + mm[1] + proxyUrlFor(origin, key, abs) + '"';
      } catch { return m; }
    });
  });
  html = html.replace(/<iframe\b[^>]*>/gi, tag => {
    if (!/\ssrc\s*=/i.test(tag)) return tag;
    return rewriteAttr(tag, /(\ssrc\s*=\s*)("([^"]*)"|'([^']*)'|([^\s>]+))/i);
  });
  html = html.replace(/<link\b[^>]*>/gi, tag => {
    let t = stripIntegrity(tag);
    const rel = ((t.match(/\brel\s*=\s*["']?([^"'\s>]+)/i) || [])[1] || '').toLowerCase();
    // 样式表/预加载/预取/manifest 等一律走代理：既保持同源可读写，也让 CSS 内的 url() 能被改写到代理
    const skip = /^(canonical|alternate|author|license|help|next|prev|search|dns-prefetch|preconnect)$/.test(rel);
    if (!skip && /\shref\s*=/i.test(t)) t = rewriteAttr(t, /(\shref\s*=\s*)("([^"]*)"|'([^']*)'|([^\s>]+))/i);
    return t;
  });
  // 内联 <style> 里的 url() / @import 同样改写
  html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, (m, open, body, close) => open + rewriteCss(body, baseHref, key, origin) + close);
  html = html.replace(/\u0000WOSCRIPT(\d+)\u0000/g, (m, i) => scriptSlots[+i] !== undefined ? scriptSlots[+i] : '');
  const cfg = JSON.stringify({ vp: key, base: baseHref }).replace(/</g, '\\u003c');
  const inject = '<base href="' + escHtml(baseHref) + '"><script>window.__WO_CFG__=' + cfg + ';' + INJECT_JS.replace(/<\/script/gi, '<\\/script') + '</script>';
  const head = html.match(/<head\b[^>]*>/i);
  if (head) return html.replace(head[0], head[0] + inject);
  const htmlTag = html.match(/<html\b[^>]*>/i);
  if (htmlTag) return html.replace(htmlTag[0], htmlTag[0] + '<head>' + inject + '</head>');
  return inject + html;
}
function proxyErrorPage(res, status, message) {
  const html = '<!doctype html><html data-wo-error="' + escHtml(message) + '"><head><meta charset="utf-8"><title>网页无法打开</title>' +
    '<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;padding:48px 40px;color:#334155;background:#f8fafc}h2{margin:0 0 10px;font-size:18px;color:#0f172a}p{margin:0;font-size:13px;line-height:1.7;color:#64748b;word-break:break-word}</style>' +
    '</head><body><h2>网页无法打开</h2><p>' + escHtml(message) + '</p></body></html>';
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}
// 本机地址（localhost / 127.x / ::1 / *.localhost）不应经外部代理转发
function isLocalTarget(targetUrl) {
  const h = String(targetUrl.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '0.0.0.0' || h === '::1' || /^127\./.test(h) || /\.localhost$/.test(h);
}
// 直连或经本机 HTTP 代理（CONNECT 隧道）向上游发起请求；直连失败时再尝试系统/本机代理
function probeTcp(host, port) {
  return new Promise(resolve => {
    const sock = net.connect({ host, port });
    let done = false;
    const finish = ok => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(ok); };
    sock.setTimeout(350, () => finish(false));
    sock.on('connect', () => finish(true));
    sock.on('error', () => finish(false));
  });
}
let localProxyCache = { at: 0, list: [] };
async function proxyCandidates() {
  const list = [];
  const add = u => { try { const p = new URL(u); if (p.protocol === 'http:' && p.hostname && !list.includes('http://' + p.host)) list.push('http://' + p.host); } catch {} };
  if (Date.now() - localProxyCache.at > 60000) {
    const ports = [7890, 7897, 10809, 7891, 1087, 8888, 1080];
    const found = [];
    await Promise.all(ports.map(async p => { if (await probeTcp('127.0.0.1', p)) found.push(p); }));
    localProxyCache = { at: Date.now(), list: found.map(p => 'http://127.0.0.1:' + p) };
  }
  // 本机可用代理优先（延迟最低），环境变量里的代理放后面并做连通性探测，避免卡在已失效的代理上
  for (const u of localProxyCache.list) if (!list.includes(u)) list.push(u);
  const envList = [];
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) if (process.env[k]) { try { const p = new URL(process.env[k]); if (p.protocol === 'http:' && p.hostname) { const o = 'http://' + p.host; if (!list.includes(o) && !envList.includes(o)) envList.push(o); } } catch {} }
  const envAlive = await Promise.all(envList.map(async u => { try { const p = new URL(u); return (await probeTcp(p.hostname, Number(p.port) || 80)) ? u : null; } catch { return null; } }));
  for (const u of envAlive) if (u && !list.includes(u)) list.push(u);
  return list.filter(u => { try { const p = new URL(u); return !(Number(p.port) === PORT && (p.hostname === 'localhost' || p.hostname === '127.0.0.1')); } catch { return false; } }).slice(0, 4);
}
// ---- 连接复用：直连与代理隧道都使用 keep-alive Agent，避免每个资源请求都重新 TCP/TLS 握手 ----
const directHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 48, rejectUnauthorized: false, scheduling: 'lifo' });
const directHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 48, scheduling: 'lifo' });
const proxyAgentPool = new Map(); // proxyUrl -> { https: TunnelAgent, http: Agent }
class TunnelAgent extends https.Agent {
  constructor(proxy) {
    super({ keepAlive: true, maxSockets: 128, maxFreeSockets: 48, rejectUnauthorized: false, scheduling: 'lifo' });
    this.proxyHost = proxy.hostname;
    this.proxyPort = Number(proxy.port) || 80;
  }
  createConnection(options, callback) {
    const targetHost = options.host + ':' + (options.port || 443);
    const connectReq = http.request({ host: this.proxyHost, port: this.proxyPort, method: 'CONNECT', path: targetHost, timeout: 8000, headers: { host: targetHost } });
    let finished = false;
    const fail = err => { if (finished) return; finished = true; callback(err); };
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return fail(new Error('代理拒绝连接（' + res.statusCode + '）')); }
      const tlsSock = tls.connect({ socket, servername: options.servername || options.host, rejectUnauthorized: false });
      const onErr = err => { tlsSock.destroy(); fail(err); };
      tlsSock.once('error', onErr);
      tlsSock.once('secureConnect', () => {
        if (finished) { tlsSock.destroy(); return; }
        finished = true;
        tlsSock.removeListener('error', onErr);
        callback(null, tlsSock);
      });
    });
    connectReq.on('error', fail);
    connectReq.on('timeout', () => connectReq.destroy(new Error('连接代理超时')));
    connectReq.end();
  }
}
function proxyAgentsFor(proxyUrl) {
  let a = proxyAgentPool.get(proxyUrl);
  if (!a) {
    a = { https: new TunnelAgent(new URL(proxyUrl)), http: new http.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 48, scheduling: 'lifo' }) };
    proxyAgentPool.set(proxyUrl, a);
  }
  return a;
}
function sendUpstream(targetUrl, method, headers, bodyBuf, proxyUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timeout = timeoutMs || 30000;
    let settled = false;
    const ok = r => { if (settled) return; settled = true; resolve(r); };
    const bad = e => { if (settled) return; settled = true; reject(e); };
    const attach = req => {
      req.on('error', bad);
      req.on('timeout', () => req.destroy(new Error('连接目标网站超时')));
      if (bodyBuf && bodyBuf.length) req.write(bodyBuf);
      req.end();
    };
    if (!proxyUrl) {
      const isHttps = targetUrl.protocol === 'https:';
      const lib = isHttps ? https : http;
      const req = lib.request({
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (isHttps ? 443 : 80),
        path: targetUrl.pathname + targetUrl.search,
        method, headers,
        agent: isHttps ? directHttpsAgent : directHttpAgent,
        rejectUnauthorized: false, // 允许自签名证书的内网/测试站点
        timeout
      }, ok);
      attach(req);
      return;
    }
    const agents = proxyAgentsFor(proxyUrl);
    if (targetUrl.protocol === 'https:') {
      const req = https.request({
        host: targetUrl.hostname,
        port: targetUrl.port || 443,
        path: targetUrl.pathname + targetUrl.search,
        method, headers,
        agent: agents.https,
        timeout
      }, ok);
      attach(req);
      return;
    }
    const p = new URL(proxyUrl);
    const req = http.request({ host: p.hostname, port: p.port || 80, method, path: targetUrl.href, headers: Object.assign({}, headers, { host: targetUrl.host }), agent: agents.http, timeout }, ok);
    attach(req);
  });
}
function relayProxyResponse(res, proxyRes, targetUrl, key, origin) {
  try {
    // 统一补上 CORS 头：页面里有些资源（manifest、字体、跨域 fetch 等）会以 CORS 模式请求，缺头会被浏览器拦截
    const corsH = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'cross-origin-resource-policy': 'cross-origin' };
    const status = proxyRes.statusCode || 200;
    const setCookies = proxyRes.headers['set-cookie'] || [];
    for (const sc of setCookies) storeCookie(key, sc, targetUrl);
    const loc = proxyRes.headers['location'];
    if (status >= 300 && status < 400 && loc) {
      let absLoc = loc;
      try { absLoc = new URL(loc, targetUrl).href; } catch {}
      const out = {};
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        const lk = k.toLowerCase();
        if (PROXY_DROP.has(lk) || lk === 'content-length') continue;
        out[k] = v;
      }
      Object.assign(out, corsH);
      if (/^https?:/i.test(absLoc)) out['location'] = proxyUrlFor(origin, key, absLoc);
      res.writeHead(status, out);
      proxyRes.resume();
      return res.end();
    }
    const ct = String(proxyRes.headers['content-type'] || '');
    const enc = String(proxyRes.headers['content-encoding'] || '').toLowerCase();
    const isHtml = /text\/html|application\/xhtml\+xml/i.test(ct);
    const isJs = /javascript|ecmascript/i.test(ct);
    const isCss = /text\/css/i.test(ct);
    if (isHtml || isJs || isCss) {
      const chunks = [];
      proxyRes.on('data', c => chunks.push(c));
      proxyRes.on('end', () => {
        try {
          let buf = Buffer.concat(chunks);
          if (enc) { try { buf = decodeBody(buf, enc); } catch {} }
          let text = buf.toString('utf8');
          if (isHtml) text = rewriteHtml(text, targetUrl, key, origin);
          else if (isCss) text = rewriteCss(text, targetUrl.href, key, origin);
          else text = rewritePostMessageOrigins(rewriteLocationJS(rewriteModuleImports(text, targetUrl.href, key, origin)));
          const outBuf = Buffer.from(text, 'utf8');
          const out = {};
          for (const [k, v] of Object.entries(proxyRes.headers)) {
            const lk = k.toLowerCase();
            if (PROXY_DROP.has(lk) || lk === 'content-encoding' || lk === 'content-length' || lk === 'content-type') continue;
            out[k] = v;
          }
          out['content-type'] = isHtml ? 'text/html; charset=utf-8' : (isCss ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8');
          out['content-length'] = String(outBuf.length);
          // HTML 不缓存（保证每次都是最新页面）；JS/CSS 静态资源沿用上游缓存策略，同一视口内导航可复用
          if (isHtml) out['cache-control'] = 'no-store';
          else if (!out['cache-control']) out['cache-control'] = 'public, max-age=300';
          Object.assign(out, corsH);
          res.writeHead(status, out);
          res.end(outBuf);
        } catch (e) { try { proxyErrorPage(res, 502, '页面处理失败：' + cleanError(e)); } catch {} }
      });
      proxyRes.on('error', () => { try { res.end(); } catch {} });
      return;
    }
    const out = {};
    for (const [k, v] of Object.entries(proxyRes.headers)) {
      if (PROXY_DROP.has(k.toLowerCase())) continue;
      out[k] = v;
    }
    Object.assign(out, corsH);
    res.writeHead(status, out);
    proxyRes.pipe(res);
  } catch (e) { try { proxyErrorPage(res, 502, cleanError(e)); } catch {} }
}
async function handleProxy(req, res, urlObj) {
  const key = String(urlObj.searchParams.get('vp') || 'default');
  const origin = 'http://' + (req.headers.host || ('localhost:' + PORT));
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'access-control-allow-headers': req.headers['access-control-request-headers'] || '*',
      'access-control-max-age': '600'
    });
    return res.end();
  }
  const rawTarget = urlObj.searchParams.get('u');
  if (!rawTarget) return proxyErrorPage(res, 400, '缺少要访问的网址');
  let targetUrl;
  try { targetUrl = new URL(rawTarget); } catch { return proxyErrorPage(res, 400, '网址格式无效'); }
  if (!/^https?:$/i.test(targetUrl.protocol)) return proxyErrorPage(res, 400, '只支持 http 和 https 网页');
  if (targetUrl.username || targetUrl.password) return proxyErrorPage(res, 400, '网址中不能包含登录凭据');

  let bodyBuf = Buffer.alloc(0);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    try { bodyBuf = await readRawBody(req); } catch (e) { return proxyErrorPage(res, 413, cleanError(e)); }
  }
  const headers = {};
  // 透传浏览器请求头：保留标准头 + 站点自定义头（x-pm-appversion、x-csrf-token 等），
  // 丢弃逐跳头以及由代理自己重建的 host/origin/referer/cookie 等
  const dropReq = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'origin', 'referer', 'cookie', 'accept-encoding', 'content-length', 'expect', 'http2-settings']);
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (dropReq.has(lk) || lk.startsWith('sec-') || lk.startsWith('proxy-')) continue;
    headers[lk] = v;
  }
  headers['accept-encoding'] = 'gzip, deflate, br';
  headers['host'] = targetUrl.host;
  headers['user-agent'] = req.headers['user-agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
  headers['origin'] = targetUrl.origin;
  // Referer 还原成目标页面地址（浏览器发来的是本地代理页地址，直接透传会被目标站判为非法请求）
  let ref = targetUrl.href;
  try {
    const rh = req.headers.referer;
    if (rh) {
      const ru = new URL(rh);
      const pu = ru.searchParams.get('u');
      if (pu && /^https?:/i.test(pu)) ref = pu;
    }
  } catch {}
  headers['referer'] = ref;
  // 跨域接口会校验 Origin 为“发起页面”的源，而不是接口自己的源；浏览器没带 Origin 的请求也不要凭空加
  if (req.headers.origin) {
    try { headers['origin'] = new URL(ref).origin; } catch { headers['origin'] = targetUrl.origin; }
  } else {
    delete headers['origin'];
  }
  if (bodyBuf.length) headers['content-length'] = String(bodyBuf.length);
  const cookie = cookieHeader(key, targetUrl);
  if (cookie) headers['cookie'] = cookie;

  let proxyRes = null;
  let directErr = null;
  const hostKey = targetUrl.host;
  const local = isLocalTarget(targetUrl);
  const recentFail = directFailHosts.get(hostKey);
  const skipDirect = !local && recentFail && (Date.now() - recentFail.at < 10 * 60 * 1000);
  if (skipDirect) directErr = new Error(recentFail.msg || '直连失败');
  const cands = local ? [] : await proxyCandidates();
  const directFreshOk = directOkHosts.has(hostKey) && (Date.now() - directOkHosts.get(hostKey) < 5 * 60 * 1000);
  // GET/HEAD：直连与各代理并发竞速，谁先返回响应头用谁，彻底消除“目标站被墙时直连要等十几秒超时”的卡顿
  if (!local && !skipDirect && cands.length && !directFreshOk && (req.method === 'GET' || req.method === 'HEAD')) {
    proxyRes = await new Promise(resolve => {
      let pending = 1 + cands.length, done = false, lastErr = null;
      const settle = (r, err, from) => {
        if (done) { if (r) { try { r.destroy(); } catch {} } return; }
        if (r) {
          done = true;
          if (from === 'direct') { directOkHosts.set(hostKey, Date.now()); directFailHosts.delete(hostKey); }
          resolve(r);
          return;
        }
        if (from === 'direct') {
          lastErr = err;
          directErr = err;
          directFailHosts.set(hostKey, { at: Date.now(), msg: cleanError(err) });
        }
        if (--pending === 0 && !done) { done = true; directErr = directErr || lastErr || new Error('无法连接目标网站'); resolve(null); }
      };
      sendUpstream(targetUrl, req.method, headers, bodyBuf, null, 6000).then(r => settle(r, null, 'direct'), e => settle(null, e, 'direct'));
      for (const cand of cands) sendUpstream(targetUrl, req.method, headers, bodyBuf, cand, 8000).then(r => settle(r, null, cand), e => settle(null, e, cand));
    });
  } else {
    if (!skipDirect) {
      try {
        proxyRes = await sendUpstream(targetUrl, req.method, headers, bodyBuf, null, local ? 30000 : 6000);
        directOkHosts.set(hostKey, Date.now());
        directFailHosts.delete(hostKey);
      } catch (err) {
        directErr = err;
        if (!local) directFailHosts.set(hostKey, { at: Date.now(), msg: cleanError(err) });
        console.error('[proxy] 直连失败', targetUrl.href, ((err && err.code) || '') + ' ' + cleanError(err));
      }
    }
    if (!proxyRes && cands.length) {
      // 多个代理候选并发竞速：谁先成功用谁，避免卡在失效代理的超时上
      proxyRes = await new Promise(resolve => {
        let pending = cands.length, done = false;
        for (const cand of cands) {
          sendUpstream(targetUrl, req.method, headers, bodyBuf, cand, 10000).then(r => {
            if (done) { try { r.destroy(); } catch {} return; }
            done = true;
            console.error('[proxy] 已通过代理重试成功', targetUrl.href, cand);
            resolve(r);
          }).catch(e2 => {
            if (--pending === 0 && !done) { done = true; resolve(null); }
          });
        }
      });
    }
  }
  if (!proxyRes) {
    console.error('[proxy] 打开失败', targetUrl.href, ((directErr && directErr.code) || '') + ' ' + cleanError(directErr));
    return proxyErrorPage(res, 502, '无法打开该网页：' + cleanError(directErr));
  }
  relayProxyResponse(res, proxyRes, targetUrl, key, origin);
}

async function handle(req, res) {
  const urlObj = new URL(req.url, `http://${req.headers.host}`);
  const pathname = urlObj.pathname;
  if (req.method === 'GET' && pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
  }
  if (pathname === '/proxy') return handleProxy(req, res, urlObj);
  if (req.method === 'POST' && pathname === '/proxy-cookie') {
    try {
      const body = await readBody(req);
      const key = String(body.vp || 'default');
      if (body.name) storeCookie(key, String(body.name) + '=' + String(body.value == null ? '' : body.value) + '; Path=/', new URL(body.url || 'http://localhost/'));
      return json(res, 200, { ok: true });
    } catch (error) { return json(res, 400, { error: cleanError(error) }); }
  }
  if (req.method !== 'POST' || !pathname.startsWith('/api/')) return json(res, 404, { error: '找不到此接口' });
  try {
    const body = await readBody(req);
    if (pathname === '/api/proxy-close') { if (body.vp) proxyJars.delete(String(body.vp)); return json(res, 200, { ok: true }); }
    if (pathname === '/api/open') {
      await ensureBrowser();
      const context = await browser.newContext({ viewport: VIEWPORT });
      const page = await context.newPage();
      await page.goto(checkedUrl(body.url), { waitUntil: 'domcontentloaded', timeout: 30000 });
      const id = crypto.randomUUID(); sessions.set(id, page);
      return json(res, 200, { id, ...(await pageInfo(page)) });
    }
    // 批量截图：一次请求返回多个视口的最新画面
    if (pathname === '/api/shots') {
      const ids = Array.isArray(body.ids) ? body.ids.slice(0, 12) : [];
      const shots = {};
      await Promise.all(ids.map(async id => {
        const p = sessions.get(id);
        if (!p || p.isClosed()) return;
        try { const image = await p.screenshot({ type: 'jpeg', quality: 60 }); shots[id] = image.toString('base64'); } catch {}
      }));
      return json(res, 200, { shots });
    }
    const page = pageFor(body.id);
    if (pathname === '/api/read') return json(res, 200, await pageInfo(page, body.shot !== false));
    if (pathname === '/api/screenshot') {
      const image = await page.screenshot({ type: 'jpeg', quality: 64 });
      return json(res, 200, { screenshot: image.toString('base64') });
    }
    if (pathname === '/api/hover') {
      const x = Number(body.x), y = Number(body.y);
      await page.mouse.move(x, y);
      return json(res, 200, { cursor: await cursorAt(page, x, y) });
    }
    if (pathname === '/api/pick-selector') {
      const x = Number(body.x), y = Number(body.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('点击坐标无效，请重新点击画面中的输入框');
      const found = await pickElement(page, x, y);
      if (!found) throw new Error('没有定位到输入框：请点击网页中真正可以输入文字的位置（输入框内部），而不是旁边的文字或按钮');
      return json(res, 200, { selector: found.selector, element: found.meta });
    }
    // 选取确认按钮：按坐标识别可点击元素，不触发点击
    if (pathname === '/api/pick-button') {
      const x = Number(body.x), y = Number(body.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('点击坐标无效，请重新点击画面中的按钮');
      const found = await pickClickable(page, x, y);
      if (!found) throw new Error('没有定位到按钮：请点击网页中的按钮或链接（如登录、提交、确认）');
      return json(res, 200, { selector: found.selector, label: found.label, frame: found.frame });
    }
    // 按选择器检查元素：多视口同步选取时，其他视口用它确认并读取同一元素的信息（不点击、不写入）
    if (pathname === '/api/inspect') {
      const selector = String(body.selector || '').trim();
      if (!selector) throw new Error('缺少要同步的选择器');
      return json(res, 200, await inspectSelection(page, selector, body.kind === 'button' ? 'button' : 'input'));
    }
    // 确认：点击该视口选取的确认按钮，并校验页面是否响应
    if (pathname === '/api/confirm') {
      const selector = String(body.selector || '').trim();
      if (!selector) throw new Error('请先选取确认按钮');
      const result = await confirmOnPage(page, selector, body.id);
      const info = await pageInfo(result.page);
      delete result.page;
      return json(res, 200, { ok: true, confirm: result, ...info });
    }
    // 单字段导入：选中输入框 → 侧边栏写内容 → 点击导入（宽松模式：选择器为空/失效也会按内容兜底定位）
    if (pathname === '/api/import') {
      if (body.value === undefined || body.value === null || String(body.value) === '') throw new Error('请输入要导入的内容');
      await clearMarks(page, true);
      const filled = await fillField(page, { selector: String(body.selector || '').trim(), value: body.value, name: body.name || '输入框' });
      return json(res, 200, { ok: true, filled, ...(await pageInfo(page)) });
    }
    if (pathname === '/api/fill-many') {
      if (!Array.isArray(body.fields) || body.fields.length < 1 || body.fields.length > 20) throw new Error('请提供 1 到 20 个字段');
      const fields = body.fields.filter(field => field.value !== undefined && field.value !== null && String(field.value) !== '');
      if (!fields.length) throw new Error('请至少填写一项字段内容');
      await clearMarks(page, true);
      const completed = [];
      const failed = [];
      const partial = [];
      const highlights = [];
      for (const field of fields) {
        const label = String(field.name || '').trim() || field.selector || '输入框';
        try {
          const result = await fillField(page, field);
          completed.push(label);
          if (result.complete === false) partial.push(label);
          if (result.rect && result.rect.width > 0) highlights.push(result.rect);
        } catch (error) {
          failed.push({ name: label, error: cleanError(error) });
        }
      }
      return json(res, 200, { completed, failed, partial, highlights, ...(await pageInfo(page)) });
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
    if (pathname === '/api/close') { await stopCast(body.id); sessions.delete(body.id); await page.context().close(); return json(res, 200, { ok: true }); }
    return json(res, 404, { error: '找不到此接口' });
  } catch (error) { return json(res, 400, { error: cleanError(error) }); }
}
const server = http.createServer((req, res) => { handle(req, res).catch(e => json(res, 500, { error: cleanError(e) })); });

// WebSocket：实时画面推流 + 输入转发
const wss = new WebSocketServer({ server, maxPayload: 1_000_000 });
wss.on('connection', (ws, req) => {
  if (!req.url || !req.url.startsWith('/ws')) { ws.close(); return; }
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    ws.queue = (ws.queue || Promise.resolve()).then(() => handleWsMessage(ws, msg)).catch(() => {});
  });
  ws.on('close', () => cleanupClient(ws));
  ws.on('error', () => {});
});
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { try { ws.terminate(); } catch {} continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 30000).unref();

server.listen(PORT, () => console.log(`Web Operator is running at http://localhost:${PORT}`));
process.on('SIGINT', async () => { await browser?.close(); process.exit(0); });
