/* 由服务端注入到经代理加载的网页中（同源 iframe 内运行）。
   职责：把页面发起的导航 / 接口请求继续走代理，保证 iframe 始终同源、可被操作。 */
(function () {
  'use strict';
  var cfg = window.__WO_CFG__ || { vp: '', base: location.href };
  // 必须用绝对地址：页面里的 <base href="目标站点"> 会把相对地址解析到目标站点域名
  var APP_ORIGIN = location.origin;
  var PROXY = APP_ORIGIN + '/proxy?vp=' + encodeURIComponent(cfg.vp) + '&u=';
  function proxyUrl(u) { return PROXY + encodeURIComponent(u); }
  function abs(u) {
    if (u === null || u === undefined) return u;
    u = String(u);
    if (/^(data:|blob:|javascript:|about:|mailto:|tel:|#)/i.test(u)) return u;
    try { return new URL(u, cfg.base).href; } catch (e) { return u; }
  }
  function toProxy(u) {
    var a = abs(u);
    if (/^https?:/i.test(a)) return proxyUrl(a);
    return u;
  }
  window.__WO__ = { vp: cfg.vp, base: cfg.base, proxyUrl: proxyUrl, abs: abs };

  // ---- 请求转发：fetch / XHR / sendBeacon ----
  try {
    var ofetch = window.fetch;
    if (ofetch) {
      window.fetch = function (input, init) {
        try {
          if (typeof input === 'string' || (window.URL && input instanceof URL)) input = toProxy(String(input));
          else if (input && typeof input === 'object' && typeof input.url === 'string') {
            var pu = toProxy(input.url);
            if (pu !== input.url) input = new Request(pu, input);
          }
        } catch (e) {}
        return ofetch.call(this, input, init);
      };
    }
  } catch (e) {}
  try {
    var XO = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      try { arguments[1] = toProxy(String(url)); } catch (e) {}
      return XO.apply(this, arguments);
    };
  } catch (e) {}
  try {
    if (navigator.sendBeacon) {
      var ob = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (u, d) {
        try { return ob(toProxy(String(u)), d); } catch (e) { return false; }
      };
    }
  } catch (e) {}

  // ---- 新窗口：统一在当前视口内用代理打开 ----
  try {
    window.open = function (u) {
      if (u) { try { location.href = toProxy(String(u)); } catch (e) {} }
      return window;
    };
  } catch (e) {}

  // ---- 路由：pushState / replaceState 同步 base ----
  function syncBase(u) {
    try {
      cfg.base = new URL(u === null || u === undefined ? cfg.base : String(u), cfg.base).href;
      window.__WO__.base = cfg.base;
      var b = document.querySelector('base');
      if (b) b.setAttribute('href', cfg.base);
    } catch (e) {}
  }
  try {
    var ps = history.pushState, rs = history.replaceState;
    history.pushState = function (s, t, u) { if (u !== undefined && u !== null) syncBase(u); return ps.apply(this, arguments); };
    history.replaceState = function (s, t, u) { if (u !== undefined && u !== null) syncBase(u); return rs.apply(this, arguments); };
  } catch (e) {}

  // ---- 链接点击：改为通过代理导航（页面自己 preventDefault 的不干预） ----
  try {
    window.addEventListener('click', function (e) {
      if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!a) return;
      var href = a.getAttribute('href');
      if (!href || /^(#|javascript:|mailto:|tel:)/i.test(href)) return;
      if (a.hasAttribute('download')) return;
      e.preventDefault();
      try { location.href = toProxy(href); } catch (err) {}
    }, false);
  } catch (e) {}

  // ---- 表单提交：GET 改写为代理地址后导航；POST 改写 action 后原生提交（保留页面自己的提交处理） ----
  try {
    window.addEventListener('submit', function (e) {
      var f = e.target;
      if (!f || f.tagName !== 'FORM' || e.defaultPrevented) return;
      var method = (f.getAttribute('method') || 'get').toLowerCase();
      try {
        if (method === 'get') {
          e.preventDefault();
          var absAction = new URL(f.getAttribute('action') || cfg.base, cfg.base);
          var params = new URLSearchParams();
          var fd = new FormData(f);
          fd.forEach(function (v, k) { if (typeof v === 'string') params.append(k, v); });
          var q = params.toString();
          if (q) absAction.search = absAction.search ? (absAction.search + '&' + q) : ('?' + q);
          location.href = proxyUrl(absAction.href);
        } else {
          f.setAttribute('action', toProxy(f.getAttribute('action') || cfg.base));
          f.removeAttribute('target');
        }
      } catch (err) {}
    }, false);
  } catch (e) {}
  try {
    var osub = HTMLFormElement.prototype.submit;
    HTMLFormElement.prototype.submit = function () {
      try {
        var act = this.getAttribute('action') || cfg.base;
        if (String(act).indexOf('/proxy?vp=') === -1) this.setAttribute('action', toProxy(act));
      } catch (e) {}
      return osub.apply(this, arguments);
    };
  } catch (e) {}

  // ---- document.cookie：页面脚本写的 Cookie 同步回服务端 Cookie 罐 ----
  try {
    var cookieMap = {};
    var desc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    if (desc && desc.configurable) {
      Object.defineProperty(Document.prototype, 'cookie', {
        configurable: true,
        get: function () {
          var out = [];
          for (var k in cookieMap) if (Object.prototype.hasOwnProperty.call(cookieMap, k)) out.push(k + '=' + cookieMap[k]);
          return out.join('; ');
        },
        set: function (v) {
          try {
            var s = String(v), i = s.indexOf('=');
            if (i <= 0) return;
            var name = s.slice(0, i).trim();
            var val = s.slice(i + 1).split(';')[0].trim();
            cookieMap[name] = val;
            var x = new XMLHttpRequest();
            x.open('POST', APP_ORIGIN + '/proxy-cookie?vp=' + encodeURIComponent(cfg.vp));
            x.setRequestHeader('content-type', 'application/json');
            x.send(JSON.stringify({ name: name, value: val, url: cfg.base }));
          } catch (e) {}
        }
      });
    }
  } catch (e) {}

  // ---- 动态创建的 iframe 也走代理，保持同源可操作 ----
  function fixIframe(el) {
    try {
      if (!el || el.tagName !== 'IFRAME') return;
      var src = el.getAttribute('src');
      if (!src || src.indexOf('/proxy?vp=') !== -1 || /^(about:|data:|javascript:)/i.test(src)) return;
      el.setAttribute('src', toProxy(src));
    } catch (e) {}
  }
  try {
    var mo = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var m = muts[i];
        if (m.type === 'attributes' && m.target && m.target.tagName === 'IFRAME') fixIframe(m.target);
        if (m.addedNodes) {
          for (var j = 0; j < m.addedNodes.length; j++) {
            var n = m.addedNodes[j];
            if (!n || n.nodeType !== 1) continue;
            if (n.tagName === 'IFRAME') fixIframe(n);
            else if (n.querySelectorAll) Array.prototype.forEach.call(n.querySelectorAll('iframe[src]'), fixIframe);
          }
        }
      }
    });
    if (document.documentElement) mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
    Array.prototype.forEach.call(document.querySelectorAll('iframe[src]'), fixIframe);
  } catch (e) {}
})();
