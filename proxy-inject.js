/* 由服务端注入到经代理加载的网页中（同源 iframe 内运行）。
   职责：把页面发起的导航 / 接口请求继续走代理，保证 iframe 始终同源、可被操作。 */
(function () {
  'use strict';
  var cfg = window.__WO_CFG__ || { vp: '', base: location.href };
  // 必须用绝对地址：页面里的 <base href="目标站点"> 会把相对地址解析到目标站点域名
  var APP_ORIGIN = location.origin;
  var PROXY = APP_ORIGIN + '/proxy?vp=' + encodeURIComponent(cfg.vp) + '&u=';
  var TARGET_ORIGIN = '';
  try { TARGET_ORIGIN = new URL(cfg.base).origin; } catch (e) { TARGET_ORIGIN = ''; }
  function proxyUrl(u) { return PROXY + encodeURIComponent(u); }
  function abs(u) {
    if (u === null || u === undefined) return u;
    u = String(u);
    if (/^(data:|blob:|javascript:|about:|mailto:|tel:|#)/i.test(u)) return u;
    try { return new URL(u, cfg.base).href; } catch (e) { return u; }
  }
  // 页面脚本常拿 location.hostname / location.origin 拼接口或跳转地址，在代理下会得到
  // http://localhost:3000/... 或 https://localhost/... 这类“本地地址”，这里统一还原成目标站点地址
  function normalize(u) {
    var a = abs(u);
    if (!/^https?:/i.test(a)) return a;
    try {
      var x = new URL(a);
      if (x.origin === APP_ORIGIN) {
        if (/^\/proxy(-cookie)?$/.test(x.pathname)) return a; // 代理自身接口不处理
        return TARGET_ORIGIN + x.pathname + x.search + x.hash;
      }
      if (x.hostname === location.hostname && TARGET_ORIGIN) {
        return TARGET_ORIGIN + x.pathname + x.search + x.hash;
      }
    } catch (e) {}
    return a;
  }
  function toProxy(u) {
    var a = normalize(u);
    if (/^https?:/i.test(a)) {
      if (a.indexOf(APP_ORIGIN + '/proxy?vp=') === 0) return a; // 已经是代理地址，避免二次包装
      return proxyUrl(a);
    }
    return u;
  }
  // 反向还原：把代理地址还原成目标站点原始地址（页面脚本读取 href 等属性时看到的是真实目标地址）
  function fromProxy(u) {
    try {
      var s = String(u);
      if (s.indexOf('/proxy?vp=') === -1) return u;
      var x = new URL(s);
      if (x.origin !== APP_ORIGIN) return u;
      var t = x.searchParams.get('u');
      if (t && /^https?:/i.test(t)) return t;
    } catch (e) {}
    return u;
  }
  window.__WO__ = { vp: cfg.vp, base: cfg.base, proxyUrl: proxyUrl, abs: abs };

  // ---- 跨 iframe 的 postMessage 兼容 ----
  // 代理下父页面与子 iframe 的真实源都是 APP_ORIGIN，但页面脚本里的 location 被伪装成了目标站点源：
  //  1) 父/子调用 postMessage(msg, targetOrigin) 时，targetOrigin 常写目标站点源（如 https://account-api.proton.me），
  //     浏览器会因与接收窗口真实源不符而丢弃消息（Proton 注册页的挑战 iframe 因此无法回调，用户名输入框一直只读）。
  //     服务端会改写 JS 中 .postMessage(msg, origin) 的第二个参数为 __WO_TG(origin)，这里把它统一换成真实同源源。
  //     （不在运行时替换 window.postMessage：那样会让消息的 event.source 变成接收窗口自身，破坏 iframe 来源校验）
  //  2) 监听方常校验 event.origin 是否等于预期的目标站点源，这里把同源消息的 origin 还原成发送方页面伪装后的源。
  try {
    var realOrigin = location.origin;
    window.__WO_TG = function (o) {
      try {
        if (typeof o === 'string' && o !== '*' && /^https?:/i.test(o) && o !== realOrigin) return realOrigin;
      } catch (e) {}
      return o;
    };
    var med = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'origin');
    if (med && med.get && med.configurable) {
      Object.defineProperty(MessageEvent.prototype, 'origin', {
        configurable: true, enumerable: med.enumerable,
        get: function () {
          var real = med.get.call(this);
          if (real === realOrigin) {
            try {
              var src = this.source;
              if (src && src.__WO_CFG__ && src.__WO_CFG__.base) return new URL(src.__WO_CFG__.base).origin;
            } catch (e) {}
          }
          return real;
        }
      });
    }
  } catch (e) {}

  // ---- 伪装的 location：页面脚本读到的主机名/域名/路径应是“目标站点”的，而不是本地代理地址。
  //      很多网站会校验 location.hostname / location.host / location.origin，或拿 location.href 拼接口，
  //      在代理下会得到 localhost 导致校验失败、死循环重定向或接口 502。
  //      服务端会把页面 JS 里的 location.xxx 改写为 __WO_L.xxx（见 server.js rewriteLocationJS）。 ----
  var realLoc = window.location;
  function targetParts() {
    try { return new URL(cfg.base); } catch (e) {
      return { href: cfg.base, protocol: 'https:', host: '', hostname: '', port: '', origin: TARGET_ORIGIN, pathname: '/', search: '', hash: '' };
    }
  }
  function navTo(u) {
    try {
      var s = String(u);
      if (s.charAt(0) === '#') { realLoc.hash = s; return; }
      realLoc.href = toProxy(s);
    } catch (e) {}
  }
  function navReplace(u) {
    try {
      var s = String(u);
      if (s.charAt(0) === '#') { realLoc.replace(s); return; }
      realLoc.replace(toProxy(s));
    } catch (e) {}
  }
  var WO_L = {};
  function locGetter(name) {
    return function () { var p = targetParts(); if (name === 'hash') return realLoc.hash || p.hash || ''; return p[name] || ''; };
  }
  ['protocol', 'host', 'hostname', 'port', 'origin', 'pathname', 'search'].forEach(function (k) {
    Object.defineProperty(WO_L, k, { enumerable: true, configurable: true, get: locGetter(k) });
  });
  Object.defineProperty(WO_L, 'hash', {
    enumerable: true, configurable: true,
    get: locGetter('hash'),
    set: function (v) { try { realLoc.hash = String(v); } catch (e) {} }
  });
  Object.defineProperty(WO_L, 'href', {
    enumerable: true, configurable: true,
    get: locGetter('href'),
    set: function (v) { navTo(v); }
  });
  WO_L.replace = function (u) { navReplace(u); };
  WO_L.assign = function (u) { navTo(u); };
  WO_L.reload = function () { try { realLoc.reload(); } catch (e) {} };
  WO_L.toString = function () { return cfg.base; };
  WO_L.valueOf = function () { return cfg.base; };
  window.__WO_L = WO_L;

  // ---- 无痕浏览：localStorage / sessionStorage 改为内存实现（每次刷新清空，各视口互不共享）；
  //      indexedDB 按视口会话 key 加前缀（刷新后换新 key = 全新空库）；Cookie 由服务端按视口 Cookie 罐隔离并在刷新时清空 ----
  function makeMemoryStorage() {
    var data = {};
    var api = {
      getItem: function (k) { k = String(k); return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
      setItem: function (k, v) { data[String(k)] = String(v); },
      removeItem: function (k) { delete data[String(k)]; },
      clear: function () { data = {}; },
      key: function (i) { var ks = Object.keys(data); return i >= 0 && i < ks.length ? ks[i] : null; }
    };
    try { Object.defineProperty(api, 'length', { get: function () { return Object.keys(data).length; } }); } catch (e) {}
    return api;
  }
  try {
    var _ls = makeMemoryStorage(), _ss = makeMemoryStorage();
    Object.defineProperty(window, 'localStorage', { configurable: true, enumerable: true, get: function () { return _ls; } });
    Object.defineProperty(window, 'sessionStorage', { configurable: true, enumerable: true, get: function () { return _ss; } });
  } catch (e) {}
  try {
    if (window.IDBFactory && IDBFactory.prototype) {
      var idbPrefix = '__wo_' + cfg.vp + '_';
      var oidbOpen = IDBFactory.prototype.open, oidbDel = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.open = function (name, version) {
        var n = idbPrefix + String(name);
        return version === undefined ? oidbOpen.call(this, n) : oidbOpen.call(this, n, version);
      };
      IDBFactory.prototype.deleteDatabase = function (name) { return oidbDel.call(this, idbPrefix + String(name)); };
    }
  } catch (e) {}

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

  // ---- 导航拦截：location.href = / location.replace / location.assign / meta refresh 等
  //      这些跳转无法被 click/submit 监听覆盖，用 Navigation API 拦下后改走代理，
  //      否则 iframe 会直接跳到目标站变成跨域，父页面无法再操作，表现为一直加载 ----
  try {
    if (window.navigation && window.navigation.addEventListener) {
      window.navigation.addEventListener('navigate', function (e) {
        try {
          var dest = e.destination || {};
          var url = dest.url;
          if (!url || dest.sameDocument || e.hashChange) return;
          if (url.indexOf(APP_ORIGIN + '/proxy?vp=') === 0) return;
          if (/^(about:|blob:|data:|javascript:)/i.test(url)) return;
          if (e.downloadRequest) return;
          var target = normalize(url);
          if (!/^https?:/i.test(target)) return;
          if (!e.cancelable) return;
          // 防“规范化域名”自跳转死循环：页面脚本发现 location.host 不是目标域名时，
          // 常会 location.replace 到自己的正式地址；代理下它看到的永远是本地地址，会无限重载
          try {
            var cur = new URL(cfg.base), tgt = new URL(target);
            if (tgt.origin + tgt.pathname + tgt.search === cur.origin + cur.pathname + cur.search) { e.preventDefault(); return; }
          } catch (err2) {}
          e.preventDefault();
          location.href = proxyUrl(target);
        } catch (err) {}
      });
    }
  } catch (e) {}

  // ---- EventSource（SSE 长连接）也走代理 ----
  try {
    var OES = window.EventSource;
    if (OES) {
      var PES = function (u, c) { return new OES(toProxy(String(u)), c); };
      PES.prototype = OES.prototype;
      PES.CONNECTING = OES.CONNECTING; PES.OPEN = OES.OPEN; PES.CLOSED = OES.CLOSED;
      window.EventSource = PES;
    }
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
    function histUrl(u) {
      // 页面脚本常传 location.href（现在是目标站地址）或相对路径，直接传给 History 会因跨域被拒；
      // 统一换成同源的代理地址再交给 History
      try { return toProxy(String(u)); } catch (e) { return u; }
    }
    history.pushState = function (s, t, u) {
      var args = Array.prototype.slice.call(arguments);
      if (u !== undefined && u !== null) { syncBase(u); args[2] = histUrl(u); }
      return ps.apply(this, args);
    };
    history.replaceState = function (s, t, u) {
      var args = Array.prototype.slice.call(arguments);
      if (u !== undefined && u !== null) { syncBase(u); args[2] = histUrl(u); }
      return rs.apply(this, args);
    };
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

  // ---- 动态脚本 / document.write 写入的脚本也走代理（否则这些脚本绕过改写，仍看到 localhost） ----
  function rewriteWritten(html) {
    try {
      return String(html)
        .replace(/(<script\b[^>]*?\ssrc\s*=\s*)(["'])([^"']*)\2/gi, function (m, pre, q, src) { return pre + q + toProxy(src) + q; })
        .replace(/(<script\b[^>]*?\ssrc\s*=\s*)([^\s"'=<>`]+)/gi, function (m, pre, src) { return pre + '"' + toProxy(src) + '"'; });
    } catch (e) { return html; }
  }
  try {
    var dwrite = document.write;
    if (dwrite) {
      document.write = function () {
        var args = [];
        for (var i = 0; i < arguments.length; i++) args.push(rewriteWritten(arguments[i]));
        return dwrite.apply(document, args);
      };
      document.writeln = function () {
        var args = [];
        for (var i = 0; i < arguments.length; i++) args.push(rewriteWritten(arguments[i]) + '\n');
        return dwrite.apply(document, args);
      };
    }
  } catch (e) {}
  try {
    var sd = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src');
    if (sd && sd.set && sd.configurable) {
      Object.defineProperty(HTMLScriptElement.prototype, 'src', {
        configurable: true, enumerable: sd.enumerable,
        get: sd.get,
        set: function (v) { try { v = toProxy(String(v)); } catch (e) {} return sd.set.call(this, v); }
      });
    }
  } catch (e) {}
  try {
    var osa = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      try {
        var ln = String(name).toLowerCase();
        var tag = this && this.tagName;
        if (tag === 'SCRIPT' && ln === 'src') value = toProxy(String(value));
        if (tag === 'LINK' && ln === 'href') {
          var rl = String(this.getAttribute('rel') || '').toLowerCase();
          if (!/^(canonical|alternate|author|license|help|next|prev|search|dns-prefetch|preconnect)$/.test(rl)) value = toProxy(String(value));
        }
        // 内容经代理改写后 SRI 哈希必然不匹配，直接忽略 integrity，避免资源被浏览器拦截
        if ((tag === 'SCRIPT' || tag === 'LINK') && ln === 'integrity') return;
      } catch (e) {}
      return osa.call(this, name, value);
    };
  } catch (e) {}
  // ---- 动态 <link>（样式表 / 预加载 / 预取 / manifest / 图标）也走代理：
  //      页面 JS 动态插入的 link 若直连目标站，字体与模块会以 CORS 模式请求而被拦截 ----
  function fixLink(el) {
    try {
      if (!el || el.tagName !== 'LINK') return;
      var rel = String(el.getAttribute('rel') || '').toLowerCase();
      if (/^(canonical|alternate|author|license|help|next|prev|search|dns-prefetch|preconnect)$/.test(rel)) return;
      var href = el.getAttribute('href');
      if (!href || href.indexOf('/proxy?vp=') !== -1 || /^(data:|blob:|about:|javascript:|#)/i.test(href)) return;
      osa.call(el, 'href', toProxy(href));
    } catch (e) {}
  }
  try {
    var lhd = Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype, 'href');
    if (lhd && lhd.set && lhd.configurable) {
      Object.defineProperty(HTMLLinkElement.prototype, 'href', {
        configurable: true, enumerable: lhd.enumerable,
        get: function () { return fromProxy(lhd.get.call(this)); },
        set: function (v) { try { v = toProxy(String(v)); } catch (e) {} return lhd.set.call(this, v); }
      });
    }
  } catch (e) {}
  ['HTMLLinkElement', 'HTMLScriptElement'].forEach(function (cn) {
    try {
      var C = window[cn];
      if (!C || !C.prototype) return;
      Object.defineProperty(C.prototype, 'integrity', {
        configurable: true, enumerable: true,
        get: function () { return ''; },
        set: function () {}
      });
    } catch (e) {}
  });

  // ---- 动态创建的 iframe 也走代理，保持同源可操作 ----
  function fixIframe(el) {
    try {
      if (!el || el.tagName !== 'IFRAME') return;
      var src = el.getAttribute('src');
      if (!src || src.indexOf('/proxy?vp=') !== -1 || /^(about:|data:|javascript:)/i.test(src)) return;
      osa.call(el, 'src', toProxy(src));
    } catch (e) {}
  }
  try {
    var ifd = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
    if (ifd && ifd.set && ifd.configurable) {
      Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
        configurable: true, enumerable: ifd.enumerable,
        get: ifd.get,
        set: function (v) { try { v = toProxy(String(v)); } catch (e) {} return ifd.set.call(this, v); }
      });
    }
  } catch (e) {}
  // ---- Web Worker：脚本也走代理（同源），否则跨域 Worker 会被浏览器拒绝 ----
  try {
    var OW = window.Worker;
    if (OW) {
      var PW = function (u, o) { return new OW(toProxy(String(u)), o); };
      PW.prototype = OW.prototype;
      window.Worker = PW;
    }
  } catch (e) {}
  try {
    var mo = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var m = muts[i];
        if (m.type === 'attributes' && m.target) {
          if (m.target.tagName === 'IFRAME') fixIframe(m.target);
          else if (m.target.tagName === 'LINK' && m.attributeName === 'href') fixLink(m.target);
        }
        if (m.addedNodes) {
          for (var j = 0; j < m.addedNodes.length; j++) {
            var n = m.addedNodes[j];
            if (!n || n.nodeType !== 1) continue;
            if (n.tagName === 'IFRAME') fixIframe(n);
            else if (n.tagName === 'LINK') fixLink(n);
            if (n.querySelectorAll) {
              Array.prototype.forEach.call(n.querySelectorAll('iframe[src]'), fixIframe);
              Array.prototype.forEach.call(n.querySelectorAll('link[href]'), fixLink);
            }
          }
        }
      }
    });
    if (document.documentElement) mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'href'] });
    Array.prototype.forEach.call(document.querySelectorAll('iframe[src]'), fixIframe);
    Array.prototype.forEach.call(document.querySelectorAll('link[href]'), fixLink);
  } catch (e) {}
})();
