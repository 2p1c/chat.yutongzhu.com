(function () {
  'use strict';

  // Production: same origin (nginx proxies /api). Local: Docker Desktop
  // drops SSE from the web container to host uvicorn, so the browser talks
  // to :8001 directly.
  var API_BASE = (location.port === '8000' &&
    (location.hostname === '127.0.0.1' || location.hostname === 'localhost'))
    ? 'http://127.0.0.1:8001'
    : '';

  var AUTH_EVENT = 'chat:ready';
  var SESSION_KEY = 'session_id';

  function isLocalHost() {
    return location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  }

  function apiFetch(path, opts) {
    opts = opts || {};
    var headers = {};
    if (opts.headers) {
      Object.keys(opts.headers).forEach(function (k) { headers[k] = opts.headers[k]; });
    }
    opts.headers = headers;
    opts.credentials = 'include';
    return fetch(API_BASE + path, opts);
  }

  var CONTEXT_WINDOW = 1000000;
  var COMPACT_RATIO = 0.8;

  function applySessionUsage(usage) {
    var el = document.getElementById('chat-usage');
    if (!el) return;
    var total = 0;
    if (usage && typeof usage.total_tokens === 'number' && isFinite(usage.total_tokens)) {
      total = usage.total_tokens;
    }
    if (total <= 0) {
      el.hidden = true;
      el.textContent = '';
    } else {
      el.hidden = false;
      el.textContent = total.toLocaleString() + ' tokens';
    }
    try {
      window.dispatchEvent(new CustomEvent('chat:usage', { detail: usage || null }));
    } catch (e) {}
  }

  function apiErrorDetail(data, fallback) {
    if (!data) return fallback;
    if (typeof data.detail === 'string') return data.detail;
    if (Array.isArray(data.detail) && data.detail[0] && data.detail[0].msg) {
      return data.detail[0].msg;
    }
    return fallback;
  }

  function lucideSvg(pathDs, rects) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    (rects || []).forEach(function (r) {
      var rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('width', r.w);
      rect.setAttribute('height', r.h);
      rect.setAttribute('x', r.x);
      rect.setAttribute('y', r.y);
      rect.setAttribute('rx', r.rx);
      rect.setAttribute('ry', r.ry);
      svg.appendChild(rect);
    });
    (pathDs || []).forEach(function (d) {
      var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    });
    return svg;
  }

  function copyIcon() {
    return lucideSvg(
      ['M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'],
      [{ w: '14', h: '14', x: '8', y: '8', rx: '2', ry: '2' }]
    );
  }

  function checkIcon() {
    return lucideSvg(['M20 6 9 17l-5-5']);
  }

  function xIcon() {
    return lucideSvg(['M18 6 6 18', 'm6 6 12 12']);
  }

  function pencilIcon() {
    return lucideSvg([
      'M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z',
      'm15 5 4 4'
    ]);
  }

  function trashIcon() {
    return lucideSvg([
      'M3 6h18',
      'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6',
      'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2',
      'M10 11v6',
      'M14 11v6'
    ]);
  }

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'absolute';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () {
        fallbackCopy(text);
      });
    }
    fallbackCopy(text);
    return Promise.resolve();
  }

  function flashCopied(btn) {
    if (btn._copyTimer) clearTimeout(btn._copyTimer);
    if (!btn.getAttribute('data-copy-label')) {
      btn.setAttribute('data-copy-label', btn.getAttribute('aria-label') || 'Copy');
    }
    var origLabel = btn.getAttribute('data-copy-label') || 'Copy';
    btn.textContent = '';
    btn.appendChild(checkIcon());
    btn.setAttribute('aria-label', 'Copied');
    btn._copyTimer = setTimeout(function () {
      btn.textContent = '';
      btn.appendChild(copyIcon());
      btn.setAttribute('aria-label', origLabel);
      btn._copyTimer = null;
    }, 1500);
  }

  function formatLoopEvent(evt) {
    if (!evt || !evt.type) return JSON.stringify(evt);
    var step = evt.step != null ? ('step ' + evt.step) : 'step ?';
    if (evt.type === 'llm') {
      var calls = (evt.toolCalls || []).map(function (c) {
        return (c.name || '?') + '(' + (c.arguments || '') + ')';
      }).join(', ');
      return step + ' · llm' + (calls ? ' · ' + calls : '')
        + (evt.contentPreview ? '\n' + evt.contentPreview : '');
    }
    if (evt.type === 'tool_result') {
      return step + ' · tool ' + (evt.name || '?')
        + (evt.resultPreview ? '\n' + evt.resultPreview : '');
    }
    if (evt.type === 'final') {
      return step + ' · final'
        + (evt.content ? '\n' + evt.content : '');
    }
    if (evt.type === 'max_steps') {
      return step + ' · max steps'
        + (evt.content ? '\n' + evt.content : '');
    }
    if (evt.type === 'interrupt') {
      var pending = (evt.pending || []).map(function (p) {
        return (p.name || '?') + (p.summary ? ': ' + p.summary : '');
      }).join('\n');
      return step + ' · interrupt' + (pending ? '\n' + pending : '');
    }
    return step + ' · ' + evt.type;
  }

  function clearLoopDebug() {
    var list = document.getElementById('loop-debug-list');
    if (list) list.textContent = '';
    updateLoopEmptyHint();
  }

  function updateLoopEmptyHint() {
    var list = document.getElementById('loop-debug-list');
    var hint = document.getElementById('loop-debug-empty');
    if (!list || !hint) return;
    hint.hidden = list.childNodes.length > 0;
  }

  function setLoopDebugOpen(open) {
    var panel = document.getElementById('loop-debug');
    var toggle = document.getElementById('btn-loop-toggle');
    if (!panel) return;
    panel.classList.toggle('open', open);
    panel.setAttribute('aria-hidden', open ? 'false' : 'true');
    document.body.classList.toggle('loop-debug-open', open);
    if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    try { localStorage.setItem('loop_debug_open', open ? '1' : '0'); } catch (e) {}
  }

  function showLoopDebugToggle() {
    if (!isLocalHost()) return;
    var toggle = document.getElementById('btn-loop-toggle');
    if (toggle) toggle.hidden = false;
    updateLoopEmptyHint();
  }

  function appendLoopEvent(evt) {
    if (!isLocalHost()) return;
    var list = document.getElementById('loop-debug-list');
    if (!list) return;
    var li = document.createElement('li');
    li.className = 'loop-debug-item';
    li.textContent = formatLoopEvent(evt);
    list.appendChild(li);
    list.scrollTop = list.scrollHeight;
    updateLoopEmptyHint();
  }

  /* ── Animated Vanta fog background (ink-wash palettes) ── */

  // Light: 宣纸 + 焦/浓/淡墨. Dark: 墨底 + 飞白高光.
  var THEMES = {
    light: {
      highlightColor: 0xcfc9bc,
      midtoneColor: 0x5c5852,
      lowlightColor: 0x1c1b19,
      baseColor: 0xe8e4da,
      blurFactor: 0.62,
      speed: 0.5,
      zoom: 1.15
    },
    dark: {
      highlightColor: 0x8a8680,
      midtoneColor: 0x3d3a36,
      lowlightColor: 0x080807,
      baseColor: 0x141311,
      blurFactor: 0.55,
      speed: 0.45,
      zoom: 1.1
    }
  };

  var vanta = null;
  var vantaScriptsPromise = null;

  // Respect the system "reduce motion" preference: no animation, plain background.
  var prefersReducedMotion = window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var isCoarsePointer = window.matchMedia &&
    window.matchMedia('(pointer: coarse)').matches;

  function currentTheme() {
    // Only light/dark are valid theme keys; anything else (e.g. a stale
    // 'auto'/'system' value in localStorage) falls back to dark.
    var t = document.documentElement.getAttribute('data-theme');
    return THEMES[t] ? t : 'dark';
  }

  function vantaHex(color) {
    return '#' + ('000000' + color.toString(16)).slice(-6);
  }

  function applyVantaFallback(el) {
    if (!el) el = document.getElementById('vanta-bg');
    if (!el) return;
    el.style.backgroundColor = vantaHex(THEMES[currentTheme()].baseColor);
  }

  function destroyVanta() {
    if (!vanta) return;
    try { vanta.destroy(); } catch (e) {}
    vanta = null;
  }

  // Builds the fog effect for the active theme. Destroying + rebuilding on theme
  // switch is simple and reliable (switches are rare, so the cost is negligible).
  function initVanta() {
    // Vanta is purely decorative. If WebGL/three.js fails (hardware acceleration
    // disabled, bad driver, etc.) it must never break the chat — so isolate it.
    try {
      var el = document.getElementById('vanta-bg');
      if (!el) return;
      applyVantaFallback(el);
      if (prefersReducedMotion || document.hidden) return;
      if (!window.VANTA || !window.VANTA.FOG) return;
      destroyVanta();
      var palette = THEMES[currentTheme()];
      vanta = window.VANTA.FOG({
        el: el,
        mouseControls: true,
        touchControls: true,
        gyroControls: false,
        minHeight: 200,
        minWidth: 200,
        highlightColor: palette.highlightColor,
        midtoneColor: palette.midtoneColor,
        lowlightColor: palette.lowlightColor,
        baseColor: palette.baseColor,
        backgroundColor: palette.baseColor,
        blurFactor: palette.blurFactor,
        speed: palette.speed,
        zoom: palette.zoom
      });
    } catch (err) {
      console.warn('[vanta] init failed (decorative only):', err);
    }
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('failed to load ' + src)); };
      document.body.appendChild(s);
    });
  }

  function loadVantaScripts() {
    if (prefersReducedMotion) {
      applyVantaFallback();
      return Promise.resolve();
    }
    if (window.VANTA && window.VANTA.FOG) {
      initVanta();
      return Promise.resolve();
    }
    if (vantaScriptsPromise) return vantaScriptsPromise;
    vantaScriptsPromise = loadScript('https://cdnjs.cloudflare.com/ajax/libs/three.js/r134/three.min.js')
      .then(function () {
        return loadScript('https://cdn.jsdelivr.net/npm/vanta@0.5.24/dist/vanta.fog.min.js');
      })
      .then(function () {
        initVanta();
      })
      .catch(function (err) {
        vantaScriptsPromise = null;
        console.warn('[vanta] script load failed (decorative only):', err);
        applyVantaFallback();
      });
    return vantaScriptsPromise;
  }

  function scheduleVantaLoad() {
    var run = function () { loadVantaScripts(); };
    if (window.requestIdleCallback) {
      requestIdleCallback(run, { timeout: 2500 });
    } else {
      setTimeout(run, 1);
    }
  }

  function bootVanta() {
    if (prefersReducedMotion) return;
    if (window.VANTA && window.VANTA.FOG) initVanta();
  }

  applyVantaFallback();

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      destroyVanta();
      return;
    }
    if (prefersReducedMotion) {
      applyVantaFallback();
      return;
    }
    initVanta();
  });

  // Mobile Safari often finishes layout after first paint; retry without touching desktop.
  if (isCoarsePointer) {
    window.addEventListener('pageshow', bootVanta);
    var vantaResizeTimer;
    window.addEventListener('resize', function () {
      clearTimeout(vantaResizeTimer);
      vantaResizeTimer = setTimeout(function () {
        if (prefersReducedMotion) return;
        if (vanta && typeof vanta.resize === 'function') vanta.resize();
        else bootVanta();
      }, 250);
    });
  }

  /* ── Chat input placeholder: one random line per page load ── */
  var CHAT_PLACEHOLDER_OPTIONS = [
    'Ask anything...',
    'Understand yourself...',
    'Observation is inherently theory-laden...',
    'Is all battle of the mind...',
    'Stop judge yourself...',
    'Appreciate every moment...'
  ];
  var chatPlaceholderText = CHAT_PLACEHOLDER_OPTIONS[
    Math.floor(Math.random() * CHAT_PLACEHOLDER_OPTIONS.length)
  ];

  function setChatPlaceholder() {
    var t = document.getElementById('chat-textarea');
    if (!t) return;
    t.placeholder = chatPlaceholderText;
  }
  setChatPlaceholder();

  /* ── Theme toggle (mirrors src/lib/theme.ts) ── */
  (function () {
    var btn = document.getElementById('theme-toggle');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var current = document.documentElement.getAttribute('data-theme') || 'dark';
      var next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('theme', next); } catch (e) {}
      // Swap the animation to the new theme's palette.
      if (!prefersReducedMotion) initVanta();
      else applyVantaFallback();
    });
  })();

  /* ── Language toggle (mirrors src/lib/lang.ts) ── */
  (function () {
    var btn = document.getElementById('lang-toggle');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var current = document.documentElement.getAttribute('data-lang') || 'zh';
      var next = current === 'zh' ? 'en' : 'zh';
      document.documentElement.setAttribute('data-lang', next);
      try { localStorage.setItem('lang', next); } catch (e) {}
      setChatPlaceholder();
    });
  })();

  /* ── Assistant "think" trace dropdown ──
     Splits <think>...</think> from the rest of an assistant message and
     renders the trace inside a <details> block. The open/closed state is
     persisted in localStorage so the user's choice survives a refresh.
  */
  function parseThink(text) {
    var s = String(text == null ? '' : text);
    var openIdx = s.indexOf('<think>');
    if (openIdx < 0) return { pre: s, think: null, body: '' };
    var pre = s.slice(0, openIdx);
    var afterOpen = s.slice(openIdx + '<think>'.length);
    var closeIdx = afterOpen.indexOf('</think>');
    if (closeIdx < 0) return { pre: pre, think: afterOpen, body: '' };
    return {
      pre: pre,
      think: afterOpen.slice(0, closeIdx),
      // Strip leading whitespace (the "\n\n" Agent emits after </think>) so
      // .chat-body displays the first character flush against the left edge.
      body: afterOpen.slice(closeIdx + '</think>'.length).replace(/^\s+/, '')
    };
  }

  var THINK_OPEN_KEY = 'think_open';
  function getThinkOpen() {
    try {
      var v = localStorage.getItem(THINK_OPEN_KEY);
      // Default: open. The user can collapse it, and the choice persists.
      if (v == null) return true;
      return v === '1';
    } catch (e) { return true; }
  }
  function setThinkOpen(open) {
    try { localStorage.setItem(THINK_OPEN_KEY, open ? '1' : '0'); } catch (e) {}
  }

  function canParseMarkdown() {
    var md = typeof marked !== 'undefined' ? marked : null;
    var purify = typeof DOMPurify !== 'undefined' ? DOMPurify : null;
    return !!(md && typeof md.parse === 'function'
      && purify && typeof purify.sanitize === 'function');
  }

  function isLineStart(text, pos) {
    return pos === 0 || text.charAt(pos - 1) === '\n';
  }

  // CommonMark fence: up to 3 spaces, then 3+ backticks or tildes, at line start.
  function fenceLenAt(text, pos) {
    if (!isLineStart(text, pos)) return 0;
    var k = pos;
    var n = text.length;
    while (k < n && k - pos < 3 && text.charAt(k) === ' ') k++;
    var ch = text.charAt(k);
    if (ch !== '`' && ch !== '~') return 0;
    var run = 0;
    while (k + run < n && text.charAt(k + run) === ch) run++;
    return run >= 3 ? (k - pos + run) : 0;
  }

  function skipLine(text, pos) {
    var n = text.length;
    while (pos < n && text.charAt(pos) !== '\n') pos++;
    if (pos < n) pos++;
    return pos;
  }

  // Skip a complete fenced block starting at `pos`. -1 if the closer is missing.
  function skipClosedFence(text, pos) {
    pos = skipLine(text, pos);
    var n = text.length;
    while (pos < n) {
      if (fenceLenAt(text, pos)) return skipLine(text, pos);
      pos = skipLine(text, pos);
    }
    return -1;
  }

  function indexOfBeforeFence(text, token, from) {
    var i = from;
    var n = text.length;
    var tlen = token.length;
    while (i < n) {
      if (fenceLenAt(text, i)) return -1;
      if (text.substr(i, tlen) === token) return i;
      i++;
    }
    return -1;
  }

  function findBacktickClose(text, from, run) {
    var i = from;
    var n = text.length;
    while (i < n) {
      if (fenceLenAt(text, i)) return -1;
      if (text.charAt(i) === '`') {
        var r = 1;
        while (i + r < n && text.charAt(i + r) === '`') r++;
        if (r === run) return i;
        i += r;
        continue;
      }
      i++;
    }
    return -1;
  }

  // Index of the first still-open markdown opener, or -1 if the text is closed.
  // Covers fences, inline code, links/images, **, __, and ~~ — the constructs
  // that make marked swallow the rest of the message while they are open.
  function incompleteMarkdownSplit(text) {
    var i = 0;
    var n = text.length;
    while (i < n) {
      var fl = fenceLenAt(text, i);
      if (fl) {
        var end = skipClosedFence(text, i);
        if (end < 0) return i;
        i = end;
        continue;
      }
      var ch = text.charAt(i);
      if (ch === '`') {
        var run = 1;
        while (i + run < n && text.charAt(i + run) === '`') run++;
        var tickClose = findBacktickClose(text, i + run, run);
        if (tickClose < 0) return i;
        i = tickClose + run;
        continue;
      }
      if (ch === '[' || (ch === '!' && text.charAt(i + 1) === '[')) {
        var opener = i;
        var bracket = ch === '!' ? i + 1 : i;
        var rb = indexOfBeforeFence(text, ']', bracket + 1);
        if (rb < 0) return opener;
        if (text.charAt(rb + 1) === '(') {
          var rp = indexOfBeforeFence(text, ')', rb + 2);
          if (rp < 0) return opener;
          i = rp + 1;
          continue;
        }
        i = rb + 1;
        continue;
      }
      if ((ch === '*' && text.charAt(i + 1) === '*')
        || (ch === '_' && text.charAt(i + 1) === '_')
        || (ch === '~' && text.charAt(i + 1) === '~')) {
        var close = indexOfBeforeFence(text, ch + ch, i + 2);
        if (close < 0) return i;
        i = close + 2;
        continue;
      }
      i++;
    }
    return -1;
  }

  function fillMarkdownBody(el, raw, finalize) {
    el.setAttribute('data-raw', raw);
    if (!canParseMarkdown()) {
      el.textContent = raw;
      return;
    }
    var closed = raw;
    var rest = '';
    if (!finalize) {
      var split = incompleteMarkdownSplit(raw);
      if (split >= 0) {
        closed = raw.slice(0, split);
        rest = raw.slice(split);
      }
    }
    if (closed) {
      var wrap = document.createElement('div');
      wrap.className = 'chat-md';
      try {
        wrap.innerHTML = DOMPurify.sanitize(marked.parse(closed, { gfm: true, breaks: true }));
        var links = wrap.querySelectorAll('a[href]');
        for (var li = 0; li < links.length; li++) {
          var href = links[li].getAttribute('href') || '';
          if (href.indexOf('http') === 0) {
            links[li].setAttribute('target', '_blank');
            links[li].setAttribute('rel', 'noopener noreferrer');
          }
        }
        var pres = wrap.querySelectorAll('pre');
        for (var pi = 0; pi < pres.length; pi++) {
          var pre = pres[pi];
          if (pre.parentNode && pre.parentNode.classList && pre.parentNode.classList.contains('chat-code-block')) {
            continue;
          }
          var block = document.createElement('div');
          block.className = 'chat-code-block';
          pre.parentNode.insertBefore(block, pre);
          block.appendChild(pre);
          var codeCopyBtn = document.createElement('button');
          codeCopyBtn.type = 'button';
          codeCopyBtn.className = 'chat-code-copy';
          codeCopyBtn.setAttribute('aria-label', 'Copy code');
          codeCopyBtn.setAttribute('title', '复制代码');
          codeCopyBtn.appendChild(copyIcon());
          block.appendChild(codeCopyBtn);
        }
      } catch (e) {
        wrap.textContent = closed;
      }
      el.appendChild(wrap);
    }
    if (rest) {
      var tail = document.createElement('span');
      tail.className = 'chat-md-pending';
      tail.textContent = rest;
      el.appendChild(tail);
    }
  }

  // Replaces the content of `parent` (a .chat-message) with the think details
  // + chat-body for the given text. Preserves any existing first child (the
  // role label) so this works both for one-shot rendering and for incremental
  // re-renders during a streaming response.
  // `finalize` (history load / stream done): parse the full body even if a
  // trailing construct is still open. During deltas, unclosed syntax stays
  // plain text until it closes.
  function renderMessageContent(parent, content, finalize) {
    while (parent.childNodes.length > 1) {
      parent.removeChild(parent.lastChild);
    }
    var parts = parseThink(content || '');
    if (parts.think != null) {
      var details = document.createElement('details');
      details.className = 'chat-think';
      if (getThinkOpen()) details.open = true;
      details.addEventListener('toggle', function () { setThinkOpen(details.open); });
      var summary = document.createElement('summary');
      // Lucide chevron-down (24x24 stroke SVG). Rotated 180° via CSS when
      // <details> is open so the same icon doubles as chevron-up.
      var chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      chevron.setAttribute('class', 'chat-think-chevron');
      chevron.setAttribute('viewBox', '0 0 24 24');
      chevron.setAttribute('fill', 'none');
      chevron.setAttribute('stroke', 'currentColor');
      chevron.setAttribute('stroke-width', '2');
      chevron.setAttribute('stroke-linecap', 'round');
      chevron.setAttribute('stroke-linejoin', 'round');
      var chevronPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      chevronPath.setAttribute('d', 'm6 9 6 6 6-6');
      chevron.appendChild(chevronPath);
      summary.appendChild(chevron);
      summary.appendChild(document.createTextNode('think'));
      details.appendChild(summary);
      var thinkBody = document.createElement('div');
      thinkBody.className = 'chat-think-body';
      thinkBody.textContent = parts.think;
      details.appendChild(thinkBody);
      parent.appendChild(details);
    }
    var bodyDiv = document.createElement('div');
    bodyDiv.className = 'chat-body';
    var rawBody = parts.pre + parts.body;
    if (parent.classList.contains('chat-message-user')) {
      bodyDiv.setAttribute('data-raw', rawBody);
      bodyDiv.textContent = rawBody;
    } else {
      fillMarkdownBody(bodyDiv, rawBody, !!finalize);
    }
    parent.appendChild(bodyDiv);
    var copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'chat-message-copy';
    copyBtn.setAttribute('aria-label', 'Copy');
    copyBtn.setAttribute('title', 'Copy');
    copyBtn.appendChild(copyIcon());
    parent.appendChild(copyBtn);
  }

  function createMessageEl(msg) {
    var div = document.createElement('div');
    div.className = 'chat-message'
      + (msg.role === 'user' ? ' chat-message-user' : '')
      + (msg.mock ? ' chat-message-mock' : '');
    var roleEl = document.createElement('span');
    roleEl.className = 'chat-role';
    roleEl.textContent = msg.role === 'user' ? 'You' : (msg.mock ? 'Agent (Mock)' : 'Agent');
    div.appendChild(roleEl);
    if (msg.id) div.setAttribute('data-message-id', msg.id);
    renderMessageContent(div, msg.content, true);
    return div;
  }

  var EMPTY_PROMPTS = [
    {
      title: '了解这个站点的能力',
      sub: '自我介绍 · 工具与斜杠命令',
      mode: 'send',
      text: '简单介绍一下你有哪些能力，以及 /rag、/compact、页面修改审批怎么玩？'
    },
    {
      title: '/rag 知识库检索',
      sub: '输入关键词检索本地索引',
      mode: 'insert',
      text: '/rag '
    },
    {
      title: '试试实时改页面风格',
      sub: '触发浏览器 DOM 审批（HITL）',
      mode: 'send',
      text: '把顶部标题改成暖琥珀色，展示一下你的页面修改审批卡片'
    }
  ];

  function removeEmptyState(container) {
    if (!container) return;
    var el = container.querySelector('.chat-empty');
    if (el) el.remove();
  }

  function renderEmptyState(container) {
    if (!container) return;
    if (container.querySelector('.chat-message')) return;
    if (container.querySelector('.chat-empty')) return;
    var wrap = document.createElement('div');
    wrap.className = 'chat-empty';

    var title = document.createElement('h2');
    title.className = 'chat-empty-title';
    title.textContent = '有什么可以帮你？';
    wrap.appendChild(title);

    var sub = document.createElement('p');
    sub.className = 'chat-empty-sub';
    sub.textContent = '支持自由对话、本地知识库检索与页面实时交互';
    wrap.appendChild(sub);

    var grid = document.createElement('div');
    grid.className = 'chat-prompt-grid';
    EMPTY_PROMPTS.forEach(function (item, idx) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chat-prompt-chip';
      btn.setAttribute('data-prompt-idx', String(idx));

      var t = document.createElement('span');
      t.className = 'chat-prompt-title';
      t.textContent = item.title;
      btn.appendChild(t);

      var s = document.createElement('span');
      s.className = 'chat-prompt-sub';
      s.textContent = item.sub;
      btn.appendChild(s);

      grid.appendChild(btn);
    });
    wrap.appendChild(grid);
    container.appendChild(wrap);
  }

  /* ── Chat — wired to the Storage Service API ──
     Frontend → HTTP API (/api/sessions/{id}/...) → StorageService → Redis / PostgreSQL / pgvector.
     No Agent / LLM in this phase; the backend returns a clearly-marked MOCK reply.
  */
  (function () {
    var textarea = document.getElementById('chat-textarea');
    var sendBtn = document.getElementById('chat-send');
    var messages = document.getElementById('messages');
    var composer = document.getElementById('composer-card');
    var composerWrap = document.querySelector('.chat-composer');
    var runWhateverBadge = document.getElementById('run-whatever-badge');
    if (!textarea || !sendBtn) return;
    setChatPlaceholder();

    // Focus halo: fade the glass backdrop to transparent around the input.
    var page = document.querySelector('.page');
    var inputBox = textarea.closest('.chat-input');
    if (page && inputBox) {
      inputBox.addEventListener('focusin', function () { page.classList.add('chat-focus'); });
      inputBox.addEventListener('focusout', function () { page.classList.remove('chat-focus'); });
    }

    // API_BASE is set at the top of this file.


    // Session id persisted in localStorage so a page refresh restores the same session.
    var sessionId = (function () {
      try {
        var existing = localStorage.getItem(SESSION_KEY);
        if (existing) return existing;
        var fresh = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now());
        localStorage.setItem(SESSION_KEY, fresh);
        return fresh;
      } catch (e) {
        return String(Date.now());
      }
    })();

    var sending = false;
    var streamAbort = null;

    function sendArrowIcon() {
      var svg = lucideSvg(['M12 19V5', 'm5 12 7-7 7 7']);
      svg.setAttribute('class', 'chat-send-icon');
      return svg;
    }

    function sendStopIcon() {
      var svg = lucideSvg([], [{ w: '10', h: '10', x: '7', y: '7', rx: '1', ry: '1' }]);
      svg.setAttribute('class', 'chat-send-icon');
      svg.setAttribute('fill', 'currentColor');
      return svg;
    }

    function autogrow() {
      textarea.style.height = 'auto';
      textarea.style.height = Math.min(textarea.scrollHeight, 200) + 'px';
    }

    function updateSend() {
      if (sending) {
        sendBtn.disabled = false;
        sendBtn.classList.add('chat-send-stop');
        sendBtn.setAttribute('aria-label', '停止');
        sendBtn.setAttribute('title', '停止');
        sendBtn.textContent = '';
        sendBtn.appendChild(sendStopIcon());
        if (messages) messages.classList.add('is-generating');
        return;
      }
      sendBtn.classList.remove('chat-send-stop');
      sendBtn.setAttribute('aria-label', 'Send');
      sendBtn.setAttribute('title', 'Send');
      sendBtn.textContent = '';
      sendBtn.appendChild(sendArrowIcon());
      sendBtn.disabled = textarea.value.trim().length === 0;
      if (messages) messages.classList.remove('is-generating');
    }

    // msg: { role: 'user'|'assistant', content: string, mock?: boolean }
    function addMessage(msg) {
      if (!messages) return null;
      removeEmptyState(messages);
      var el = createMessageEl(msg);
      messages.appendChild(el);
      messages.scrollTop = messages.scrollHeight;
      return el;
    }

    function isNearBottom() {
      return messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
    }

    function render(list) {
      if (!messages) return;
      messages.textContent = '';
      if (!list || !list.length) {
        renderEmptyState(messages);
        return;
      }
      list.forEach(addMessage);
    }

    function restoreSession() {
      var sid;
      try { sid = localStorage.getItem(SESSION_KEY) || sessionId; }
      catch (e) { sid = sessionId; }
      sessionId = sid;
      updateRunWhateverBadge();
      apiFetch('/api/sessions/' + sid)
        .then(function (r) {
          if (r.status === 401) return null;
          if (r.status === 404) {
            var fresh = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now());
            try { localStorage.setItem(SESSION_KEY, fresh); } catch (e) {}
            sessionId = fresh;
            render([]);
            return null;
          }
          return r.ok ? r.json() : null;
        })
        .then(function (data) {
          if (data) {
            render(data.messages);
            applySessionUsage(data.usage);
          } else {
            if (messages && !messages.querySelector('.chat-message') && !messages.querySelector('.chat-empty')) {
              render([]);
            }
            applySessionUsage(null);
          }
          restoreHitlForSession(sessionId);
          updateRunWhateverBadge();
        })
        .catch(function (err) {
          console.error('[chat] failed to restore session:', err);
          addMessage({ role: 'assistant', mock: true, content: '[Storage service unreachable — is the backend running?]' });
        });
    }

    window.addEventListener(AUTH_EVENT, restoreSession);

    function currentSid() {
      try { return localStorage.getItem(SESSION_KEY) || sessionId; }
      catch (e) { return sessionId; }
    }

    function hitlKey(sid) { return 'hitl:' + sid; }
    function runWhateverKey(sid) { return 'run_whatever:' + sid; }

    function loadHitl(sid) {
      try {
        var raw = localStorage.getItem(hitlKey(sid));
        if (!raw) return null;
        var parsed = JSON.parse(raw);
        if (!parsed || !parsed.run_id || !Array.isArray(parsed.pending)) return null;
        return parsed;
      } catch (e) { return null; }
    }

    function saveHitl(sid, payload) {
      try { localStorage.setItem(hitlKey(sid), JSON.stringify(payload)); } catch (e) {}
    }

    function clearHitl(sid) {
      try { localStorage.removeItem(hitlKey(sid)); } catch (e) {}
    }

    function isRunWhatever(sid) {
      try { return localStorage.getItem(runWhateverKey(sid)) === '1'; }
      catch (e) { return false; }
    }

    function setRunWhatever(sid, on) {
      try {
        if (on) localStorage.setItem(runWhateverKey(sid), '1');
        else localStorage.removeItem(runWhateverKey(sid));
      } catch (e) {}
      if (sid === currentSid()) updateRunWhateverBadge();
    }

    function updateRunWhateverBadge() {
      if (!runWhateverBadge) return;
      var on = isRunWhatever(currentSid());
      runWhateverBadge.hidden = !on;
      runWhateverBadge.textContent = on ? '自动执行已开启 · 点击关闭' : '';
    }

    if (runWhateverBadge) {
      runWhateverBadge.addEventListener('click', function () {
        setRunWhatever(currentSid(), false);
        updateRunWhateverBadge();
      });
    }

    function hideComposerCard() {
      if (!composer) return;
      composer.hidden = true;
      composer.textContent = '';
      composer.className = 'composer-card';
      composer.removeAttribute('data-compact-hint');
      if (composerWrap) composerWrap.classList.remove('composer-open');
    }

    function showComposerCard(kind) {
      if (!composer) return;
      composer.hidden = false;
      composer.className = 'composer-card composer-card-' + kind;
      composer.textContent = '';
      composer.removeAttribute('data-compact-hint');
      if (composerWrap) composerWrap.classList.add('composer-open');
    }

    function isHitlCardOpen() {
      return !!(composer && !composer.hidden && composer.classList.contains('composer-card-hitl'));
    }

    function addComposerOption(label, hint, onClick) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'composer-option';
      var title = document.createElement('span');
      title.textContent = label;
      btn.appendChild(title);
      if (hint) {
        var hintEl = document.createElement('span');
        hintEl.className = 'composer-option-hint';
        hintEl.textContent = hint;
        btn.appendChild(hintEl);
      }
      btn.addEventListener('click', onClick);
      btn.addEventListener('mouseenter', function () {
        if (!isSlashMenuOpen()) return;
        var buttons = slashOptionButtons();
        var i = buttons.indexOf(btn);
        if (i >= 0) setSlashHighlight(i);
      });
      composer.appendChild(btn);
      return btn;
    }

    var slashIndex = 0;

    function isSlashMenuOpen() {
      return !!(composer && !composer.hidden && composer.classList.contains('composer-card-slash'));
    }

    function slashOptionButtons() {
      if (!composer) return [];
      return Array.prototype.slice.call(composer.querySelectorAll('.composer-option'));
    }

    function setSlashHighlight(index) {
      var buttons = slashOptionButtons();
      if (!buttons.length) return;
      var i = ((index % buttons.length) + buttons.length) % buttons.length;
      slashIndex = i;
      buttons.forEach(function (btn, j) {
        if (j === i) btn.classList.add('is-active');
        else btn.classList.remove('is-active');
      });
    }

    var SLASH_COMMANDS = [
      { cmd: '/compact', hint: '压缩旧对话，界面气泡保留' },
      { cmd: '/rag', hint: '检索知识库，空格后写检索词', insertOnly: true },
      { cmd: '/run-whatever', hint: '跳过审批，自动执行页面修改' }
    ];

    function matchingSlash(text) {
      if (!text || text.charAt(0) !== '/') return [];
      var q = text.toLowerCase();
      return SLASH_COMMANDS.filter(function (item) {
        return item.cmd.indexOf(q) === 0;
      });
    }

    function updateSlashMenu() {
      if (isHitlCardOpen()) return;
      var matches = matchingSlash(textarea.value);
      if (!matches.length) {
        if (
          composer &&
          composer.classList.contains('composer-card-slash') &&
          composer.getAttribute('data-compact-hint') !== '1'
        ) {
          hideComposerCard();
        }
        return;
      }
      showComposerCard('slash');
      matches.forEach(function (item) {
        addComposerOption(item.cmd, item.hint, function () {
          if (item.insertOnly) {
            textarea.value = item.cmd + ' ';
            hideComposerCard();
            autogrow();
            updateSend();
            textarea.focus();
            return;
          }
          textarea.value = item.cmd;
          hideComposerCard();
          send();
        });
      });
      setSlashHighlight(0);
    }

    function lastPromptTokens(usage) {
      var n = usage && usage.last_prompt_tokens;
      if (typeof n !== 'number' || !isFinite(n)) return 0;
      return n;
    }

    function showCompactHint() {
      if (isHitlCardOpen() || sending) return;
      showComposerCard('slash');
      composer.setAttribute('data-compact-hint', '1');
      var summaryEl = document.createElement('div');
      summaryEl.className = 'composer-summary';
      summaryEl.textContent = '上下文已超过 80%，建议执行 /compact';
      composer.appendChild(summaryEl);
      addComposerOption('/compact', '压缩旧对话，界面气泡保留', function () {
        textarea.value = '/compact';
        hideComposerCard();
        send();
      });
      setSlashHighlight(0);
    }

    var lastUsage = null;
    function maybeSuggestCompact(usage) {
      if (usage !== undefined) lastUsage = usage;
      var over = lastPromptTokens(lastUsage) >= CONTEXT_WINDOW * COMPACT_RATIO;
      var hintOpen = composer && !composer.hidden && composer.getAttribute('data-compact-hint') === '1';
      if (!over) {
        if (hintOpen) hideComposerCard();
        return;
      }
      if (textarea.value.trim()) return;
      if (hintOpen) return;
      showCompactHint();
    }

    window.addEventListener('chat:usage', function (e) {
      maybeSuggestCompact(e && e.detail);
    });

    function removeHitlCards() {
      if (isHitlCardOpen()) hideComposerCard();
    }

    function showHitlCard(payload) {
      var pending = payload.pending || [];
      var summaries = [];
      pending.forEach(function (item) {
        if (item.summary) summaries.push(item.summary);
      });
      showComposerCard('hitl');
      if (summaries.length) {
        var summaryEl = document.createElement('div');
        summaryEl.className = 'composer-summary';
        summaryEl.textContent = summaries.join('\n');
        composer.appendChild(summaryEl);
      }
      if (pending.length) {
        var codeDetails = document.createElement('details');
        codeDetails.className = 'composer-code-details';
        var codeSummary = document.createElement('summary');
        codeSummary.textContent = '查看即将执行的代码';
        codeDetails.appendChild(codeSummary);
        var codePre = document.createElement('pre');
        var codeEl = document.createElement('code');
        codeEl.textContent = pending.map(function (item) {
          return item && item.code ? String(item.code) : '';
        }).join('\n\n');
        codePre.appendChild(codeEl);
        codeDetails.appendChild(codePre);
        composer.appendChild(codeDetails);
      }
      var options = [
        { label: '同意', hint: '在当前页执行修改', action: 'approve' },
        { label: '拒绝', hint: '不改页面，把拒绝发给 Agent', action: 'reject' },
        { label: 'run-whatever', hint: '本次执行，之后也跳过审批', action: 'run-whatever' }
      ];
      options.forEach(function (opt) {
        addComposerOption(opt.label, opt.hint, function () {
          var buttons = composer.querySelectorAll('button');
          for (var i = 0; i < buttons.length; i++) buttons[i].disabled = true;
          resumeHitl(currentSid(), payload, opt.action);
        });
      });
    }

    function resultsForPending(pending, rejected) {
      return (pending || []).map(function (item) {
        if (rejected) {
          return {
            tool_call_id: item.tool_call_id,
            content: '用户拒绝修改页面',
            outcome: 'rejected'
          };
        }
        var outcome = 'ok';
        var content;
        try {
          var value = eval(item.code); // current page — must not be an isolated iframe
          content = value === undefined ? 'undefined' : String(value);
        } catch (err) {
          outcome = 'error';
          content = err && err.message ? err.message : String(err);
        }
        return { tool_call_id: item.tool_call_id, content: content, outcome: outcome };
      });
    }

    function restoreHitlForSession(sid) {
      removeHitlCards();
      var saved = loadHitl(sid);
      if (!saved) {
        sending = false;
        updateSend();
        return;
      }
      sending = false;
      updateSend();
      showHitlCard(saved);
    }

    function handleInterrupt(evt) {
      var sid = currentSid();
      var payload = { run_id: evt.run_id, pending: evt.pending || [] };
      saveHitl(sid, payload);
      sending = false;
      updateSend();
      if (isRunWhatever(sid)) {
        resumeHitl(sid, payload, 'approve');
        return;
      }
      showHitlCard(payload);
    }

    function resumeHitl(sid, payload, action) {
      if (action === 'run-whatever') setRunWhatever(sid, true);
      var results = resultsForPending(payload.pending, action === 'reject');
      removeHitlCards();
      clearHitl(sid);
      sending = true;
      updateSend();
      streamAgent('/api/sessions/' + sid + '/resume', {
        run_id: payload.run_id,
        results: results
      });
    }

    window.addEventListener('chat:session-changed', function (e) {
      var sid = e && e.detail && e.detail.sessionId;
      if (!sid) return;
      if (sending || streamAbort) {
        if (streamAbort) streamAbort.abort();
        streamAbort = null;
        sending = false;
        updateSend();
      }
      sessionId = sid;
      restoreHitlForSession(sid);
      updateRunWhateverBadge();
    });

    // Parse an SSE stream from a ReadableStream reader.
    // onMessage(json) receives parsed JSON from `data:` lines.
    // The terminator `[DONE]` resolves; `event: error` rejects.
    // `event: interrupt` calls onInterrupt and resolves — it is not a failure.
    function readSSE(reader, onMessage, onError, onLoop, onInterrupt, onCancelled) {
      var decoder = new TextDecoder('utf-8');
      var buffer = '';
      function pump() {
        return reader.read().then(function (res) {
          if (res.done) return;
          buffer += decoder.decode(res.value, { stream: true });
          // SSE events are separated by a blank line.
          var parts = buffer.split('\n\n');
          buffer = parts.pop(); // keep the trailing partial
          for (var i = 0; i < parts.length; i++) {
            var block = parts[i];
            var eventName = 'message';
            var dataLines = [];
            var lines = block.split('\n');
            for (var j = 0; j < lines.length; j++) {
              var line = lines[j];
              if (line.indexOf('event:') === 0) eventName = line.slice(6).trim();
              else if (line.indexOf('data:') === 0) dataLines.push(line.slice(5).trim());
            }
            var data = dataLines.join('\n');
            if (!data) continue;
            if (data === '[DONE]') return;  // resolve
            var json = null;
            try { json = JSON.parse(data); } catch (e) { continue; }
            if (eventName === 'error') throw { sseError: true, payload: json };
            if (eventName === 'interrupt') {
              if (onInterrupt) onInterrupt(json);
              return;
            }
            if (eventName === 'cancelled') {
              if (onCancelled) onCancelled(json);
              return;
            }
            if (eventName === 'loop') {
              if (onLoop) onLoop(json);
              continue;
            }
            onMessage(json);
          }
          return pump();
        });
      }
      return pump();
    }

    function streamAgent(path, body) {
      var bubble = document.createElement('div');
      bubble.className = 'chat-message';
      var roleEl = document.createElement('span');
      roleEl.className = 'chat-role';
      roleEl.textContent = 'Agent';
      bubble.appendChild(roleEl);
      var typing = document.createElement('span');
      typing.className = 'chat-typing';
      typing.setAttribute('aria-label', '生成中');
      typing.appendChild(document.createElement('span'));
      typing.appendChild(document.createElement('span'));
      typing.appendChild(document.createElement('span'));
      bubble.appendChild(typing);
      removeEmptyState(messages);
      messages.appendChild(bubble);
      messages.scrollTop = messages.scrollHeight;
      var assistantText = '';
      var streamFinalized = false;
      var renderFrame = 0;
      var ac = new AbortController();
      streamAbort = ac;
      var streamSid = currentSid();
      function streamIsStale() {
        return currentSid() !== streamSid;
      }

      // Re-parsing the whole markdown body on every delta is O(n²); coalesce to one render per frame.
      function scheduleRender() {
        if (renderFrame) return;
        renderFrame = requestAnimationFrame(function () {
          renderFrame = 0;
          if (streamIsStale()) return;
          var stick = isNearBottom();
          renderMessageContent(bubble, assistantText, false);
          if (stick) messages.scrollTop = messages.scrollHeight;
        });
      }

      function cancelRender() {
        if (renderFrame) cancelAnimationFrame(renderFrame);
        renderFrame = 0;
      }

      // The backend persists assistant text only on done, so a stopped reply is gone after refresh.
      function keepStopped() {
        cancelRender();
        if (!bubble.parentNode || streamFinalized) return;
        if (!assistantText) { bubble.remove(); return; }
        renderMessageContent(bubble, assistantText, true);
        var note = document.createElement('span');
        note.className = 'chat-stopped-note';
        note.textContent = '已停止 · 未保存';
        bubble.appendChild(note);
      }

      function failAndCleanup(reason) {
        if (streamAbort === ac) streamAbort = null;
        if (streamIsStale()) return;
        cancelRender();
        bubble.remove();
        console.error('[chat] send failed:', reason);
        var oldRetries = messages.querySelectorAll('.chat-retry-btn');
        for (var ri = 0; ri < oldRetries.length; ri++) oldRetries[ri].remove();
        var errEl = addMessage({ role: 'assistant', mock: true, content: '[Send failed — ' + reason + ']' });
        if (errEl && path && body) {
          var retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'chat-retry-btn';
          retryBtn.textContent = '重试';
          retryBtn.addEventListener('click', function () {
            if (sending) return;
            if (errEl.parentNode) errEl.remove();
            sending = true;
            updateSend();
            streamAgent(path, body);
          });
          errEl.appendChild(retryBtn);
          messages.scrollTop = messages.scrollHeight;
        }
        sending = false;
        updateSend();
      }

      return apiFetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ac.signal
      })
        .then(function (r) {
          if (r.status === 401) throw new Error('not authenticated');
          if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
          var interruptEvt = null;
          return readSSE(
            r.body.getReader(),
            function onMessage(evt) {
              if (streamIsStale()) return;
              if (evt && typeof evt.delta === 'string') {
                assistantText += evt.delta;
                scheduleRender();
              } else if (evt && evt.done && evt.message) {
                assistantText = evt.message.content || '';
                cancelRender();
                var stick = isNearBottom();
                renderMessageContent(bubble, assistantText, true);
                if (stick) messages.scrollTop = messages.scrollHeight;
                streamFinalized = true;
                applySessionUsage(evt.usage);
              }
            },
            null,
            function (evt) { if (!streamIsStale()) appendLoopEvent(evt); },
            function onInterrupt(evt) {
              if (streamIsStale()) return;
              interruptEvt = evt;
              applySessionUsage(evt && evt.usage);
            },
            function onCancelled(evt) {
              if (streamIsStale()) return;
              applySessionUsage(evt && evt.usage);
            }
          ).then(function () { return interruptEvt; });
        })
        .then(function (interruptEvt) {
          if (streamAbort === ac) streamAbort = null;
          if (streamIsStale()) return;
          if (ac.signal.aborted) {
            keepStopped();
            sending = false;
            updateSend();
            return;
          }
          cancelRender();
          if (interruptEvt) {
            if (!assistantText) bubble.remove();
            else renderMessageContent(bubble, assistantText, true);
            handleInterrupt(interruptEvt);
            return;
          }
          if (!assistantText) {
            bubble.remove();
          } else if (!streamFinalized) {
            renderMessageContent(bubble, assistantText, true);
          }
          sending = false;
          updateSend();
          textarea.focus();
          maybeSuggestCompact();
          try { window.dispatchEvent(new CustomEvent('chat:message-sent')); } catch (e) {}
        })
        .catch(function (err) {
          if (streamAbort === ac) streamAbort = null;
          if (streamIsStale()) return;
          if (err && (err.name === 'AbortError' || err.code === 20)) {
            keepStopped();
            sending = false;
            updateSend();
            return;
          }
          if (err && String(err.message || '').indexOf('HTTP 409') === 0) {
            cancelRender();
            if (bubble.parentNode) bubble.remove();
            sending = false;
            updateSend();
            restoreSession();
            return;
          }
          if (err && err.sseError) {
            var payload = err.payload || {};
            var reason = payload.detail || payload.error || 'agent error';
            if (payload.status) reason = String(payload.status) + ' — ' + reason;
            failAndCleanup(reason);
          } else {
            failAndCleanup(err && err.message ? err.message : 'storage service unreachable');
          }
        });
    }

    var editState = null;

    function setComposerHidden(hidden) {
      if (composerWrap) composerWrap.hidden = !!hidden;
    }

    function cancelEdit() {
      if (!editState) return;
      renderMessageContent(editState.bubble, editState.raw, true);
      editState = null;
      setComposerHidden(false);
    }

    function startEdit(bubble) {
      if (sending) return;
      var mid = bubble.getAttribute('data-message-id');
      if (!mid) return;
      if (editState && editState.bubble === bubble) return;
      cancelEdit();
      var body = bubble.querySelector('.chat-body');
      var raw = (body && (body.getAttribute('data-raw') || body.textContent)) || '';
      editState = { bubble: bubble, raw: raw, id: mid };
      while (bubble.childNodes.length > 1) bubble.removeChild(bubble.lastChild);
      var wrap = document.createElement('div');
      wrap.className = 'chat-edit';
      var input = document.createElement('textarea');
      input.className = 'chat-edit-text';
      input.rows = 1;
      input.value = raw;
      input.setAttribute('aria-label', 'Edit message');
      var cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'chat-edit-btn chat-edit-cancel';
      cancel.setAttribute('aria-label', '取消');
      cancel.setAttribute('title', '取消');
      var cancelSvg = xIcon();
      cancelSvg.setAttribute('class', 'chat-send-icon');
      cancel.appendChild(cancelSvg);
      var confirm = document.createElement('button');
      confirm.type = 'button';
      confirm.className = 'chat-edit-btn chat-edit-ok';
      confirm.setAttribute('aria-label', '确认');
      confirm.setAttribute('title', '确认');
      var confirmSvg = checkIcon();
      confirmSvg.setAttribute('class', 'chat-send-icon');
      confirm.appendChild(confirmSvg);
      function growEdit() {
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 200) + 'px';
      }
      function updateEditOk() {
        confirm.disabled = input.value.trim().length === 0;
      }
      function commit() {
        var text = input.value.trim();
        if (!text) return;
        var id = editState.id;
        editState = null;
        setComposerHidden(false);
        var node = bubble.nextSibling;
        while (node) {
          var next = node.nextSibling;
          node.remove();
          node = next;
        }
        removeHitlCards();
        clearHitl(currentSid());
        renderMessageContent(bubble, text, true);
        sending = true;
        updateSend();
        streamAgent('/api/sessions/' + currentSid() + '/messages/' + id, { message: text });
      }
      input.addEventListener('input', function () {
        growEdit();
        updateEditOk();
      });
      input.addEventListener('keydown', function (e) {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          cancelEdit();
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          commit();
        }
      });
      cancel.addEventListener('click', function (e) {
        e.stopPropagation();
        cancelEdit();
      });
      confirm.addEventListener('click', function (e) {
        e.stopPropagation();
        commit();
      });
      wrap.appendChild(input);
      wrap.appendChild(cancel);
      wrap.appendChild(confirm);
      bubble.appendChild(wrap);
      hideComposerCard();
      setComposerHidden(true);
      growEdit();
      updateEditOk();
      input.focus();
      input.setSelectionRange(raw.length, raw.length);
    }

    function send() {
      var text = textarea.value.trim();
      if (!text || sending) return;
      var sid = currentSid();
      cancelEdit();

      if (text === '/run-whatever') {
        var next = !isRunWhatever(sid);
        setRunWhatever(sid, next);
        addMessage({ role: 'user', content: text });
        textarea.value = '';
        textarea.style.height = 'auto';
        hideComposerCard();
        addMessage({
          role: 'assistant',
          mock: true,
          content: next
            ? '已开启 run-whatever：之后改页面将自动执行，不再弹出审批。再输入一次则关闭。'
            : '已关闭 run-whatever：之后改页面会再次弹出审批。'
        });
        updateSend();
        return;
      }

      sending = true;
      updateSend();
      var oldRetries = messages ? messages.querySelectorAll('.chat-retry-btn') : [];
      for (var ri = 0; ri < oldRetries.length; ri++) oldRetries[ri].remove();
      var msgId = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : '';
      addMessage({ role: 'user', content: text, id: msgId });
      // Clear the input immediately on send so the user can keep typing while
      // the agent streams its reply. The message text itself is already in the
      // chat history above.
      textarea.value = '';
      textarea.style.height = 'auto';
      hideComposerCard();
      clearHitl(sid);
      clearLoopDebug();
      streamAgent('/api/sessions/' + sid + '/messages', { message: text, id: msgId || undefined });
    }

    textarea.addEventListener('input', function () {
      autogrow();
      updateSend();
      updateSlashMenu();
    });
    textarea.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (isSlashMenuOpen()) {
          e.preventDefault();
          hideComposerCard();
        }
        return;
      }
      if (isSlashMenuOpen() && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        setSlashHighlight(slashIndex + (e.key === 'ArrowDown' ? 1 : -1));
        return;
      }
      // Enter sends; Shift+Enter inserts a newline.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (isSlashMenuOpen()) {
          var buttons = slashOptionButtons();
          var btn = buttons[slashIndex] || buttons[0];
          if (btn) btn.click();
          return;
        }
        send();
      }
    });
    sendBtn.addEventListener('click', function () {
      if (sending) {
        if (streamAbort) streamAbort.abort();
        return;
      }
      send();
    });
    if (messages) {
      messages.addEventListener('click', function (e) {
        var chip = e.target.closest && e.target.closest('.chat-prompt-chip');
        if (chip && messages.contains(chip)) {
          if (sending) return;
          var idx = parseInt(chip.getAttribute('data-prompt-idx'), 10);
          var item = EMPTY_PROMPTS[idx];
          if (!item) return;
          if (item.mode === 'insert') {
            textarea.value = item.text;
            hideComposerCard();
            autogrow();
            updateSend();
            textarea.focus();
            try { textarea.setSelectionRange(textarea.value.length, textarea.value.length); } catch (err) {}
            return;
          }
          textarea.value = item.text;
          autogrow();
          updateSend();
          send();
          return;
        }
        if (sending) return;
        if (e.target.closest && (
          e.target.closest('.chat-message-copy') ||
          e.target.closest('.chat-code-copy') ||
          e.target.closest('.chat-retry-btn')
        )) return;
        if (e.target.closest && (e.target.closest('.chat-edit') || e.target.closest('.chat-edit-btn'))) return;
        var bubble = e.target.closest && e.target.closest('.chat-message-user');
        if (!bubble || !messages.contains(bubble)) return;
        if (window.getSelection && window.getSelection().toString()) return;
        startEdit(bubble);
      });
    }
    updateSend();
    updateRunWhateverBadge();
  })();

  /* ── Dynamic year (this page is static HTML so the server-side ${...} approach doesn't apply) ── */
  (function () {
    var el = document.getElementById('current-year');
    if (el) el.textContent = new Date().getFullYear();
  })();

  /* ── Sidebar — icon rail + session list grouped by recency ──
     Independent from the chat IIFE above: reads the same localStorage key and
     fetches its own session view on switch. Sends a `chat:message-sent` event
     after a successful send so the sidebar can refresh its `message_count`.
  */
  (function () {
    var SENT_EVENT = 'chat:message-sent';

    var sidebar = document.getElementById('sidebar');
    var sidebarList = document.getElementById('sidebar-list');
    var sidebarSearch = document.getElementById('sidebar-search');
    var sidebarBackdrop = document.getElementById('sidebar-backdrop');
    var btnToggle = document.getElementById('btn-sidebar-toggle');
    var btnNew = document.getElementById('btn-new-session');
    var btnClose = document.getElementById('btn-sidebar-close');
    var btnNewInline = document.getElementById('btn-new-session-inline');
    var messagesEl = document.getElementById('messages');
    var SIDEBAR_OPEN_KEY = 'sidebar_open';
    var cachedSessions = [];
    if (!sidebar || !btnToggle || !btnNew) return;

    // Restore the open/closed state from the previous page load so the user's
    // choice survives a refresh. Load the session list eagerly (no toggle
    // handler fires here) so the panel isn't briefly empty.
    if (localStorage.getItem(SIDEBAR_OPEN_KEY) === '1') {
      setSidebarOpen(true);
    }

    function currentSessionId() {
      try { return localStorage.getItem(SESSION_KEY); }
      catch (e) { return null; }
    }

    function setCurrentSessionId(id) {
      try { localStorage.setItem(SESSION_KEY, id); } catch (e) {}
    }

    // Backend returns "YYYY-MM-DDTHH:MM:SS[.fff]" without a timezone suffix;
    // treat it as UTC so JS computes day-buckets against the same wall clock
    // the user sees locally.
    function parseTime(s) {
      if (!s) return 0;
      var needsZ = s.charAt(s.length - 1) !== 'Z' && s.indexOf('+') < 0;
      return new Date(needsZ ? s + 'Z' : s).getTime();
    }

    function truncate(s, n) {
      if (!s) return '新会话';
      return s.length > n ? s.slice(0, n) + '…' : s;
    }

    function renderMessage(msg) {
      if (!messagesEl || !msg) return;
      removeEmptyState(messagesEl);
      messagesEl.appendChild(createMessageEl(msg));
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    function renderMessages(list) {
      if (!messagesEl) return;
      messagesEl.textContent = '';
      if (!list || !list.length) {
        renderEmptyState(messagesEl);
        return;
      }
      list.forEach(renderMessage);
    }

    function dispatchSessionChanged(sessionId) {
      try {
        window.dispatchEvent(new CustomEvent('chat:session-changed', {
          detail: { sessionId: sessionId }
        }));
      } catch (e) {}
    }

    function loadSessionIntoView(sessionId) {
      if (!sessionId) { renderMessages([]); applySessionUsage(null); return; }
      apiFetch('/api/sessions/' + encodeURIComponent(sessionId))
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          renderMessages((data && data.messages) || []);
          applySessionUsage(data && data.usage);
          dispatchSessionChanged(sessionId);
        })
        .catch(function () {
          renderMessages([]);
          applySessionUsage(null);
          dispatchSessionChanged(sessionId);
        });
    }

    function highlightActive() {
      var cur = currentSessionId();
      var rows = sidebarList.querySelectorAll('.sidebar-item-row');
      for (var i = 0; i < rows.length; i++) {
        var isCur = rows[i].getAttribute('data-session-id') === cur;
        rows[i].classList.toggle('active', isCur);
        var itemBtn = rows[i].querySelector('.sidebar-item');
        if (itemBtn) itemBtn.classList.toggle('active', isCur);
      }
    }

    function bucketize(sessions) {
      var now = new Date();
      var startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      var sevenDaysAgo = startOfToday - 7 * 24 * 60 * 60 * 1000;
      var thirtyDaysAgo = startOfToday - 30 * 24 * 60 * 60 * 1000;
      var groups = { today: [], sevenDays: [], thirtyDays: [], older: [] };
      (sessions || []).forEach(function (s) {
        var t = parseTime(s.created_at);
        if (t >= startOfToday) groups.today.push(s);
        else if (t >= sevenDaysAgo) groups.sevenDays.push(s);
        else if (t >= thirtyDaysAgo) groups.thirtyDays.push(s);
        else groups.older.push(s);
      });
      return groups;
    }

    function getSearchQuery() {
      return sidebarSearch ? sidebarSearch.value.trim().toLowerCase() : '';
    }

    function renderFilteredSidebar() {
      var q = getSearchQuery();
      var list = cachedSessions;
      if (q) {
        list = cachedSessions.filter(function (s) {
          var title = String((s && s.title) || '新会话').toLowerCase();
          return title.indexOf(q) >= 0;
        });
      }
      renderSidebar(list, !!q);
    }

    function renderSidebar(sessions, isSearch) {
      if (!sidebarList) return;
      var groups = bucketize(sessions);
      var sections = [
        { key: 'today', label: '今天' },
        { key: 'sevenDays', label: '7 天内' },
        { key: 'thirtyDays', label: '30 天内' },
        { key: 'older', label: '更早' }
      ];
      sidebarList.textContent = '';
      var hasAny = false;
      sections.forEach(function (sec) {
        var items = groups[sec.key];
        if (!items.length) return;
        hasAny = true;
        var groupEl = document.createElement('div');
        groupEl.className = 'sidebar-group';

        var titleEl = document.createElement('div');
        titleEl.className = 'sidebar-group-title';
        titleEl.textContent = sec.label;
        groupEl.appendChild(titleEl);

        items.forEach(function (s) {
          var row = document.createElement('div');
          row.className = 'sidebar-item-row';
          row.setAttribute('data-session-id', s.session_id);

          var itemBtn = document.createElement('button');
          itemBtn.className = 'sidebar-item';
          itemBtn.type = 'button';
          itemBtn.setAttribute('data-session-id', s.session_id);
          itemBtn.setAttribute('title', s.title || '新会话');
          itemBtn.textContent = truncate(s.title, 30);
          row.appendChild(itemBtn);

          var actions = document.createElement('div');
          actions.className = 'sidebar-item-actions';

          var renameBtn = document.createElement('button');
          renameBtn.className = 'sidebar-action-btn sidebar-action-rename';
          renameBtn.type = 'button';
          renameBtn.setAttribute('aria-label', '重命名');
          renameBtn.setAttribute('title', '重命名');
          renameBtn.appendChild(pencilIcon());
          actions.appendChild(renameBtn);

          var deleteBtn = document.createElement('button');
          deleteBtn.className = 'sidebar-action-btn sidebar-action-delete';
          deleteBtn.type = 'button';
          deleteBtn.setAttribute('aria-label', '删除');
          deleteBtn.setAttribute('title', '删除');
          deleteBtn.appendChild(trashIcon());
          actions.appendChild(deleteBtn);

          row.appendChild(actions);
          groupEl.appendChild(row);
        });
        sidebarList.appendChild(groupEl);
      });
      if (!hasAny) {
        var emptyEl = document.createElement('div');
        emptyEl.className = 'sidebar-empty';
        emptyEl.textContent = isSearch ? '没有匹配的会话' : '暂无最近会话';
        sidebarList.appendChild(emptyEl);
      }
      highlightActive();
    }

    function resetDeleteConfirm(btn) {
      if (!btn) return;
      if (btn._confirmTimer) {
        clearTimeout(btn._confirmTimer);
        btn._confirmTimer = null;
      }
      btn.removeAttribute('data-confirm');
      btn.classList.remove('is-confirming');
      btn.disabled = false;
      btn.setAttribute('aria-label', '删除');
      btn.setAttribute('title', '删除');
      btn.textContent = '';
      btn.appendChild(trashIcon());
      var row = btn.closest && btn.closest('.sidebar-item-row');
      if (row) row.classList.remove('has-confirm');
    }

    function resetAllDeleteConfirms(exceptBtn) {
      if (!sidebarList) return;
      var btns = sidebarList.querySelectorAll('.sidebar-action-delete[data-confirm="1"]');
      for (var i = 0; i < btns.length; i++) {
        if (btns[i] !== exceptBtn) resetDeleteConfirm(btns[i]);
      }
    }

    function startRename(row, sid) {
      if (!row || !sid) return;
      if (row.querySelector('.sidebar-rename-input')) return;
      resetAllDeleteConfirms();
      var existing = null;
      for (var i = 0; i < cachedSessions.length; i++) {
        if (cachedSessions[i].session_id === sid) {
          existing = cachedSessions[i];
          break;
        }
      }
      var itemBtn = row.querySelector('.sidebar-item');
      var origTitle = (existing && existing.title) ? String(existing.title) : (itemBtn ? itemBtn.getAttribute('title') || '' : '');
      if (origTitle === '新会话' && !(existing && existing.title)) origTitle = '';

      row.textContent = '';
      var input = document.createElement('input');
      input.type = 'text';
      input.className = 'sidebar-rename-input';
      input.value = origTitle;
      input.placeholder = '输入会话标题';
      input.setAttribute('aria-label', '重命名会话');
      row.appendChild(input);

      var finished = false;
      function cancel() {
        if (finished) return;
        finished = true;
        renderFilteredSidebar();
      }
      function commit() {
        if (finished) return;
        var nextTitle = input.value.trim();
        if (!nextTitle || nextTitle === origTitle) {
          cancel();
          return;
        }
        finished = true;
        input.disabled = true;
        apiFetch('/api/sessions/' + encodeURIComponent(sid), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: nextTitle })
        })
          .then(function (r) {
            return r.json().then(function (data) {
              return { ok: r.ok, status: r.status, data: data };
            }).catch(function () {
              return { ok: r.ok, status: r.status, data: null };
            });
          })
          .then(function (res) {
            if (!res.ok) {
              throw new Error(apiErrorDetail(res.data, 'HTTP ' + res.status));
            }
            var finalTitle = (res.data && res.data.title) || nextTitle;
            for (var j = 0; j < cachedSessions.length; j++) {
              if (cachedSessions[j].session_id === sid) {
                cachedSessions[j].title = finalTitle;
                break;
              }
            }
            renderFilteredSidebar();
          })
          .catch(function (err) {
            console.error('[sidebar] rename failed:', err);
            window.alert('重命名失败：' + ((err && err.message) || '请稍后重试'));
            renderFilteredSidebar();
          });
      }

      input.addEventListener('keydown', function (e) {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          cancel();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        }
      });
      input.addEventListener('blur', cancel);
      input.focus();
      input.select();
    }

    function handleDeleteClick(btn, row, sid) {
      if (!btn || !sid || btn.disabled) return;
      if (btn.getAttribute('data-confirm') !== '1') {
        resetAllDeleteConfirms(btn);
        btn.setAttribute('data-confirm', '1');
        btn.classList.add('is-confirming');
        if (row) row.classList.add('has-confirm');
        btn.setAttribute('aria-label', '确认删除');
        btn.setAttribute('title', '再次点击确认删除');
        btn.textContent = '确认？';
        btn._confirmTimer = setTimeout(function () {
          resetDeleteConfirm(btn);
        }, 3000);
        return;
      }

      if (btn._confirmTimer) {
        clearTimeout(btn._confirmTimer);
        btn._confirmTimer = null;
      }
      btn.disabled = true;
      apiFetch('/api/sessions/' + encodeURIComponent(sid), { method: 'DELETE' })
        .then(function (r) {
          return r.json().then(function (data) {
            return { ok: r.ok, status: r.status, data: data };
          }).catch(function () {
            return { ok: r.ok, status: r.status, data: null };
          });
        })
        .then(function (res) {
          if (!res.ok) {
            if (res.status === 409) {
              throw new Error(apiErrorDetail(res.data, '该会话正在生成回复，请先停止后再删除'));
            }
            throw new Error(apiErrorDetail(res.data, 'HTTP ' + res.status));
          }
          cachedSessions = cachedSessions.filter(function (s) {
            return s.session_id !== sid;
          });
          try {
            localStorage.removeItem('hitl:' + sid);
            localStorage.removeItem('run_whatever:' + sid);
          } catch (e) {}
          if (sid === currentSessionId()) {
            if (cachedSessions.length > 0) {
              switchTo(cachedSessions[0].session_id);
            } else {
              var fresh = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now());
              setCurrentSessionId(fresh);
              renderMessages([]);
              applySessionUsage(null);
              dispatchSessionChanged(fresh);
            }
          }
          renderFilteredSidebar();
        })
        .catch(function (err) {
          console.error('[sidebar] delete failed:', err);
          window.alert('删除会话失败：' + ((err && err.message) || '请稍后重试'));
          resetDeleteConfirm(btn);
        });
    }

    function loadSidebar() {
      apiFetch('/api/me/sessions')
        .then(function (r) { return r.ok ? r.json() : []; })
        .then(function (data) {
          cachedSessions = Array.isArray(data) ? data : [];
          renderFilteredSidebar();
        })
        .catch(function (err) {
          console.error('[sidebar] list failed:', err);
          if (sidebarList) {
            sidebarList.textContent = '';
            var errEl = document.createElement('div');
            errEl.className = 'sidebar-empty';
            errEl.textContent = '无法加载会话列表';
            sidebarList.appendChild(errEl);
          }
        });
    }

    function switchTo(sessionId) {
      if (!sessionId) return;
      setCurrentSessionId(sessionId);
      loadSessionIntoView(sessionId);
      highlightActive();
    }

    function toggleSidebar() {
      var open = !sidebar.classList.contains('open');
      setSidebarOpen(open);
      if (open) loadSidebar();
    }

    function setSidebarOpen(open) {
      sidebar.classList.toggle('open', open);
      sidebar.setAttribute('aria-hidden', open ? 'false' : 'true');
      document.body.classList.toggle('sidebar-open', open);
      if (sidebarBackdrop) {
        sidebarBackdrop.classList.toggle('open', open);
        sidebarBackdrop.setAttribute('aria-hidden', open ? 'false' : 'true');
      }
      try { localStorage.setItem(SIDEBAR_OPEN_KEY, open ? '1' : '0'); } catch (e) {}
    }

    function createNewSession() {
      if (btnNew.disabled) return;
      btnNew.disabled = true;
      apiFetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(function (data) {
          if (data && data.session_id) {
            switchTo(data.session_id);
            loadSidebar();
            if (window.innerWidth <= 768) setSidebarOpen(false);
          }
        })
        .catch(function (err) {
          console.error('[sidebar] create session failed:', err);
          window.alert('新建会话失败');
        })
        .then(function () { btnNew.disabled = false; });
    }

    btnToggle.addEventListener('click', toggleSidebar);
    btnNew.addEventListener('click', createNewSession);
    if (btnClose) btnClose.addEventListener('click', function () { setSidebarOpen(false); });
    if (btnNewInline) btnNewInline.addEventListener('click', createNewSession);
    if (sidebarBackdrop) {
      sidebarBackdrop.addEventListener('click', function () { setSidebarOpen(false); });
    }
    if (sidebarSearch) {
      sidebarSearch.addEventListener('input', renderFilteredSidebar);
      sidebarSearch.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && sidebarSearch.value) {
          e.preventDefault();
          sidebarSearch.value = '';
          renderFilteredSidebar();
        }
      });
    }
    sidebarList.addEventListener('click', function (e) {
      var renameBtn = e.target.closest && e.target.closest('.sidebar-action-rename');
      if (renameBtn) {
        e.stopPropagation();
        var renameRow = renameBtn.closest('.sidebar-item-row');
        var renameSid = renameRow && renameRow.getAttribute('data-session-id');
        if (renameRow && renameSid) startRename(renameRow, renameSid);
        return;
      }
      var deleteBtn = e.target.closest && e.target.closest('.sidebar-action-delete');
      if (deleteBtn) {
        e.stopPropagation();
        var deleteRow = deleteBtn.closest('.sidebar-item-row');
        var deleteSid = deleteRow && deleteRow.getAttribute('data-session-id');
        if (deleteRow && deleteSid) handleDeleteClick(deleteBtn, deleteRow, deleteSid);
        return;
      }
      if (e.target.closest && e.target.closest('.sidebar-rename-input')) return;
      var btn = e.target.closest && e.target.closest('.sidebar-item');
      if (!btn) return;
      var sid = btn.getAttribute('data-session-id');
      if (sid) {
        switchTo(sid);
        if (window.innerWidth <= 768) setSidebarOpen(false);
      }
    });
    // Refresh message_count after a chat send. The chat IIFE above dispatches
    // this event on successful send; refresh only — don't touch current view.
    window.addEventListener(SENT_EVENT, function () { if (sidebar.classList.contains('open')) loadSidebar(); });
    window.addEventListener(AUTH_EVENT, function () {
      if (sidebar.classList.contains('open')) loadSidebar();
      else cachedSessions = [];
    });
  })();

  /* ── Copy button (event delegation so streaming re-renders keep working) ── */
  (function () {
    var messagesEl = document.getElementById('messages');
    if (!messagesEl) return;
    messagesEl.addEventListener('click', function (e) {
      var codeBtn = e.target.closest && e.target.closest('.chat-code-copy');
      if (codeBtn) {
        e.preventDefault();
        var block = codeBtn.closest('.chat-code-block') || codeBtn.closest('pre');
        var pre = block && (block.tagName === 'PRE' ? block : block.querySelector('pre'));
        var code = pre && pre.querySelector('code');
        var codeText = code ? code.textContent : (pre ? pre.textContent : '');
        copyText(codeText || '').then(function () { flashCopied(codeBtn); });
        return;
      }
      var btn = e.target.closest && e.target.closest('.chat-message-copy');
      if (!btn) return;
      e.preventDefault();
      var msg = btn.closest('.chat-message');
      var body = msg && msg.querySelector('.chat-body');
      var text = (body && (body.getAttribute('data-raw') || body.textContent)) || '';
      copyText(text).then(function () { flashCopied(btn); });
    });
  })();

  /* ── Local loop inspector (right sidebar, localhost only) ── */
  (function () {
    showLoopDebugToggle();
    var toggle = document.getElementById('btn-loop-toggle');
    var closeBtn = document.getElementById('btn-loop-close');
    var clearBtn = document.getElementById('loop-debug-clear');
    var panel = document.getElementById('loop-debug');
    if (!isLocalHost() || !panel) return;
    if (toggle) {
      toggle.addEventListener('click', function () {
        setLoopDebugOpen(!panel.classList.contains('open'));
      });
    }
    if (closeBtn) {
      closeBtn.addEventListener('click', function () { setLoopDebugOpen(false); });
    }
    if (clearBtn) clearBtn.addEventListener('click', clearLoopDebug);
    try {
      if (localStorage.getItem('loop_debug_open') === '1') setLoopDebugOpen(true);
    } catch (e) {}
  })();

  /* ── Email OTP (optional overlay; guests can chat without signing in) ── */
  (function () {
    var gate = document.getElementById('auth-gate');
    var form = document.getElementById('auth-form');
    var emailInput = document.getElementById('auth-email');
    var codeWrap = document.getElementById('auth-code-wrap');
    var codeInput = document.getElementById('auth-code');
    var errorEl = document.getElementById('auth-error');
    var submitBtn = document.getElementById('auth-submit');
    var loginBtn = document.getElementById('btn-login');
    var logoutBtn = document.getElementById('btn-logout');
    var closeBtn = document.getElementById('auth-close');
    if (!gate || !form || !emailInput || !submitBtn) return;

    var awaitingCode = false;

    function setAuthError(msg) {
      if (!errorEl) return;
      if (!msg) {
        errorEl.hidden = true;
        errorEl.textContent = '';
        return;
      }
      errorEl.hidden = false;
      errorEl.textContent = msg;
    }

    function setVerifyMode(on) {
      awaitingCode = on;
      if (codeWrap) codeWrap.hidden = !on;
      var sends = form.querySelectorAll('[data-auth-send]');
      var verifies = form.querySelectorAll('[data-auth-verify]');
      for (var i = 0; i < sends.length; i++) sends[i].hidden = on;
      for (var j = 0; j < verifies.length; j++) verifies[j].hidden = !on;
      if (on && codeInput) codeInput.focus();
    }

    var changeEmailBtn = document.getElementById('auth-change-email');
    if (changeEmailBtn) {
      changeEmailBtn.addEventListener('click', function () {
        setVerifyMode(false);
        setAuthError('');
        if (codeInput) codeInput.value = '';
        if (emailInput) emailInput.focus();
      });
    }

    function setAuthButtons(loggedIn) {
      if (loginBtn) loginBtn.hidden = loggedIn;
      if (logoutBtn) logoutBtn.hidden = !loggedIn;
    }

    function hideOverlay() {
      gate.hidden = true;
    }

    function showGate() {
      gate.hidden = false;
      setVerifyMode(false);
      setAuthError('');
      if (emailInput) emailInput.focus();
    }

    function enterGuestMode() {
      hideOverlay();
      setAuthButtons(false);
      try { window.dispatchEvent(new CustomEvent(AUTH_EVENT)); } catch (e) {}
    }

    function onLoggedIn() {
      hideOverlay();
      setAuthButtons(true);
      try { window.dispatchEvent(new CustomEvent(AUTH_EVENT)); } catch (e) {}
    }

    function clearChatUi() {
      var messagesEl = document.getElementById('messages');
      if (messagesEl) messagesEl.textContent = '';
      var list = document.getElementById('sidebar-list');
      if (list) list.innerHTML = '';
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var email = emailInput.value.trim();
      if (!email) return;
      setAuthError('');
      submitBtn.disabled = true;
      var path = awaitingCode ? '/api/auth/verify' : '/api/auth/request';
      var body = awaitingCode
        ? { email: email, code: (codeInput && codeInput.value.trim()) || '' }
        : { email: email };
      apiFetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
        .then(function (r) {
          return r.json().then(function (data) {
            return { ok: r.ok, status: r.status, data: data };
          }).catch(function () {
            return { ok: r.ok, status: r.status, data: null };
          });
        })
        .then(function (res) {
          if (!res.ok) {
            setAuthError(apiErrorDetail(res.data, 'request failed (' + res.status + ')'));
            return;
          }
          if (awaitingCode) {
            clearChatUi();
            onLoggedIn();
            return;
          }
          setVerifyMode(true);
        })
        .catch(function (err) {
          setAuthError((err && err.message) || 'network error');
        })
        .then(function () { submitBtn.disabled = false; });
    });

    if (loginBtn) {
      loginBtn.addEventListener('click', showGate);
    }
    if (closeBtn) {
      closeBtn.addEventListener('click', hideOverlay);
    }
    gate.addEventListener('click', function (e) {
      if (e.target === gate) hideOverlay();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (gate.hidden) return;
      hideOverlay();
    });

    if (logoutBtn) {
      logoutBtn.addEventListener('click', function () {
        apiFetch('/api/auth/logout', { method: 'POST' })
          .catch(function () {})
          .then(function () {
            clearChatUi();
            enterGuestMode();
          });
      });
    }

    apiFetch('/api/me')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (data && data.guest === false) onLoggedIn();
        else enterGuestMode();
      })
      .catch(function () { enterGuestMode(); });
  })();

  if (document.readyState === 'complete') scheduleVantaLoad();
  else window.addEventListener('load', scheduleVantaLoad);
})();
