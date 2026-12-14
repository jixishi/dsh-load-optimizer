/**
 * dsh-load-optimizer — 会话加载优化（浏览器半边 / Module Loader 包）
 *
 * 做法（合并自 Richard2091/dsh-session-load-tuner 的有效部分）：
 *   1. 首屏：拦 `session/follow` 的 open 帧，把 payload.args.request 的
 *      maxMessages / turnWindow 换成配置值（原生 maxMessages=500 会把一页塞满
 *      数千事件，长会话切换慢）。
 *   2. 翻页：拦 `session/page`（往上滚那一页）请求体，同样改窗口。
 *   3. 懒加载：滚到接近顶部时自动点「加载更早」。
 *   4. 设置页：设置 → 会话加载优化，改窗口/懒加载参数（存 localStorage），
 *      并调用宿主 RPC 做「会话体检 / 一键归档·清理」（宿主 index.js）。
 *
 * 与旧版 dsh-session-load-tuner 的差异：
 *   - 不再依赖 configForms（当前版本客户端未暴露该服务），窗口参数存 localStorage；
 *   - 去掉「WebSocket 压缩」开关——0.2.2-rc.5 网关 websocketCompression 默认已 deflate。
 */
window.__ModuleLoader__.load({
  id: 'dsh-load-optimizer',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;

    var React = require('react');
    var h = React.createElement;

    var CONFIG_KEY = 'dsh-load-optimizer:cfg';
    // 说明：0.2.2-rc.5 的页大小下限由 turnWindow(minTurns=2) 决定，若 maxMessages 取 120
    // 往往触发不到（与原生 500 等价、无收益）；实测取 60 才能在“尾部轮次巨大”的会话上真正减小
    // 首屏体积（1289KB→774KB，约 -40%）。故默认 60，用户可在设置页调高。
    var DEFAULTS = { maxMessages: 60, minMessages: 50, minTurns: 2, lazyLoad: true, lazyList: true, hiddenPause: true, idleThrottle: true, mediaLazy: true, mediaPause: true };
    var HOOK = Symbol.for('dsh.load-optimizer.hook');
    var RPC_PATH = '/dsh-load-optimizer/rpc';

    function clampInt(value, lo, hi, fallback) {
      var n = Number(value);
      if (!isFinite(n)) return fallback;
      return Math.min(hi, Math.max(lo, Math.trunc(n)));
    }

    function normalize(raw) {
      var o = raw && typeof raw === 'object' ? raw : {};
      var maxMessages = clampInt(o.maxMessages, 20, 500, DEFAULTS.maxMessages);
      var minMessages = clampInt(o.minMessages, 1, 500, DEFAULTS.minMessages);
      if (minMessages > maxMessages) minMessages = maxMessages;
      var minTurns = clampInt(o.minTurns, 1, 50, DEFAULTS.minTurns);
      var lazyLoad = o.lazyLoad === false ? false : true;
      var flag = function (k) { return o[k] === false ? false : true; };
      return {
        maxMessages: maxMessages, minMessages: minMessages, minTurns: minTurns, lazyLoad: lazyLoad,
        lazyList: flag('lazyList'), hiddenPause: flag('hiddenPause'), idleThrottle: flag('idleThrottle'),
        mediaLazy: flag('mediaLazy'), mediaPause: flag('mediaPause'),
      };
    }

    function readConfig() {
      try {
        var raw = localStorage.getItem(CONFIG_KEY);
        if (!raw) return normalize(DEFAULTS);
        return normalize(JSON.parse(raw));
      } catch (e) {
        return normalize(DEFAULTS);
      }
    }

    function writeConfig(cfg) {
      try {
        localStorage.setItem(CONFIG_KEY, JSON.stringify(normalize(cfg)));
      } catch (e) { /* ignore */ }
    }

    // ---- 帧改写 ----
    function rewriteOpenMessage(msg, cfg) {
      if (!msg || typeof msg !== 'object') return false;
      if (msg.type !== 'open') return false;
      var ep = msg.endpoint;
      if (ep !== 'session/follow' && ep !== 'session/page') return false;
      var payload = msg.payload;
      if (!payload || typeof payload !== 'object') return false;
      var req = payload.args && payload.args.request ? payload.args.request
        : payload.request ? payload.request
          : null;
      if (!req || typeof req !== 'object') return false;
      req.maxMessages = cfg.maxMessages;
      req.turnWindow = { minMessages: cfg.minMessages, minTurns: cfg.minTurns };
      return true;
    }

    function maybeRewriteFrame(data, cfg) {
      if (typeof data !== 'string' || data.length < 20) return undefined;
      if (data.indexOf('session/follow') === -1 && data.indexOf('session/page') === -1) return undefined;
      var msg;
      try { msg = JSON.parse(data); } catch (e) { return undefined; }
      if (!rewriteOpenMessage(msg, cfg)) return undefined;
      return JSON.stringify(msg);
    }

    function noteRewrite(ep, cfg) {
      try {
        var st = globalThis.__dloStats || (globalThis.__dloStats = { follow: 0, page: 0, total: 0, lastMaxMessages: 0 });
        if (ep === 'session/follow') st.follow++; else st.page++;
        st.total++;
        st.lastMaxMessages = cfg.maxMessages;
        if (st.total === 1) {
          console.info('[dsh-load-optimizer] frame rewritten: ' + ep + ' maxMessages=' + cfg.maxMessages);
        }
      } catch (e) { /* ignore */ }
    }

    function installSendHook() {
      var WS = globalThis.WebSocket;
      if (typeof WS !== 'function' || !WS.prototype) return;
      var proto = WS.prototype;
      if (proto[HOOK]) return;
      proto[HOOK] = { send: true };
      var original = proto.send;
      if (typeof original !== 'function') return;
      proto.send = function send(data) {
        var rewritten;
        try {
          var cfg = readConfig();
          rewritten = maybeRewriteFrame(data, cfg);
          if (rewritten !== undefined) {
            var ep = data.indexOf('session/follow') !== -1 ? 'session/follow' : 'session/page';
            noteRewrite(ep, cfg);
            if (ep === 'session/follow' && typeof window.__dloOnSessionOpen === 'function') {
              try { window.__dloOnSessionOpen(); } catch (e) { /* ignore */ }
            }
          }
        } catch (e) {
          rewritten = undefined;
        }
        return original.call(this, rewritten === undefined ? data : rewritten);
      };
    }

    function installFetchHook() {
      if (typeof globalThis.fetch !== 'function') return;
      if (globalThis[HOOK]) return;
      globalThis[HOOK] = { fetch: true };
      var original = globalThis.fetch;
      globalThis.fetch = function (input, init) {
        try {
          var url = typeof input === 'string' ? input : (input && input.url);
          if (typeof url === 'string'
            && (url.indexOf('/api/session/page') !== -1 || url.indexOf('/api/session/follow') !== -1)
            && init && typeof init.body === 'string' && (init.body.indexOf('maxMessages') !== -1 || init.body.indexOf('turnWindow') !== -1 || init.body.indexOf('args') !== -1)) {
            var cfg = readConfig();
            var body = JSON.parse(init.body);
            var req = body && body.args && body.args.request ? body.args.request : (body && body.request ? body.request : null);
            if (req && typeof req === 'object') {
              req.maxMessages = cfg.maxMessages;
              req.turnWindow = { minMessages: cfg.minMessages, minTurns: cfg.minTurns };
              noteRewrite(url.indexOf('/follow') !== -1 ? 'session/follow' : 'session/page', cfg);
              return original(input, Object.assign({}, init, { body: JSON.stringify(body) }));
            }
          }
        } catch (e) { /* fall through */ }
        return original(input, init);
      };
    }

    // ---- 懒加载：滚到接近顶部自动点「加载更早」 ----
    var PREFETCH_PX = 800;
    var OLDER_LABELS = ['加载更早', 'Load earlier'];
    var lastClickAt = 0;

    function findOlderButton(root) {
      if (!root || typeof root.querySelectorAll !== 'function') return undefined;
      var buttons = root.querySelectorAll('button');
      for (var i = 0; i < buttons.length; i++) {
        var b = buttons[i];
        if (!b || b.disabled === true) continue;
        var text = typeof b.textContent === 'string' ? b.textContent.trim() : '';
        if (OLDER_LABELS.indexOf(text) !== -1) return b;
      }
      return undefined;
    }

    function installLazyLoad() {
      if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
      if (globalThis[HOOK] && globalThis[HOOK].lazy) return;
      if (!globalThis[HOOK]) globalThis[HOOK] = {};
      globalThis[HOOK].lazy = true;
      document.addEventListener('scroll', function (event) {
        try {
          var cfg = readConfig();
          if (!cfg.lazyLoad) return;
          var scroller = event && event.target;
          if (!scroller || typeof scroller.scrollTop !== 'number') return;
          if (scroller.scrollTop > PREFETCH_PX) return;
          if (scroller.scrollHeight <= scroller.clientHeight) return;
          var flow = document.querySelector('[data-chat-flow]');
          if (!flow) return;
          if (typeof scroller.contains === 'function' && !scroller.contains(flow)) return;
          if (Date.now() - lastClickAt < 800) return;
          var button = findOlderButton(flow);
          if (!button) return;
          lastClickAt = Date.now();
          button.click();
        } catch (e) { /* ignore */ }
      }, true);
    }

    // ---- RPC ----
    function rpc(method, args) {
      return fetch(RPC_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: method, args: args || {} }),
      }).then(function (res) {
        if (!res.ok) throw new Error('RPC ' + method + ' HTTP ' + res.status);
        return res.json();
      });
    }

    // ---- 设置页组件 ----
    var CSS = [
      '.dlo-root{display:flex;flex-direction:column;gap:14px;padding:2px 0;max-width:760px;color:var(--dsw-alias-label-primary)}',
      '.dlo-card{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg-hover);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:10px}',
      '.dlo-card h3{margin:0;font-size:14px;font-weight:600}',
      '.dlo-row{display:flex;align-items:center;justify-content:space-between;gap:12px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:8px 10px}',
      '.dlo-row-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}',
      '.dlo-name{font-size:13px}',
      '.dlo-desc{font-size:12px;color:var(--dsw-alias-label-tertiary);line-height:17px}',
      '.dlo-num{display:flex;align-items:center;gap:6px;flex:none}',
      '.dlo-num input{width:92px;padding:5px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:inherit;font:inherit;text-align:right}',
      '.dlo-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:8px}',
      '.dlo-stat{background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:2px}',
      '.dlo-stat b{font-size:17px;font-variant-numeric:tabular-nums}',
      '.dlo-stat span{font-size:12px;color:var(--dsw-alias-label-tertiary)}',
      '.dlo-badge{font-size:11px;padding:0 6px;border-radius:10px;flex:none}',
      '.dlo-badge-high{background:var(--dsw-alias-state-error-tertiary);color:var(--dsw-alias-state-error-primary)}',
      '.dlo-badge-medium{background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-primary)}',
      '.dlo-badge-low{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
      '.dlo-btn{border:none;border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer;flex:none;background:var(--dsw-alias-state-business-tertiary);color:var(--dsw-alias-label-primary-bluish)}',
      '.dlo-btn:disabled{opacity:.5;cursor:default}',
      '.dlo-btn-primary{background:var(--dsw-static-deepseek-500,#4d6bfe);color:#fff}',
      '.dlo-btn-ghost{background:transparent;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}',
      '.dlo-log{font-family:var(--ds-font-family-code,monospace);font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:8px 10px;max-height:130px;overflow:auto;white-space:pre-wrap;word-break:break-all}',
      '.dlo-note{font-size:12px;color:var(--dsw-alias-label-tertiary);line-height:18px;margin:0}',
      // 修复版长对话省渲染：只作用于顶层消息项；末尾 6 条可见；不对 pre 应用；不关滚动锚定。
      '.dlo-cv > [data-chat-flow-key]:not(:nth-last-child(-n+6)){content-visibility:auto;contain-intrinsic-size:auto var(--dlo-cis,220px)}',
      '.dlo-cv > [data-chat-flow-key]:nth-last-child(-n+6){content-visibility:visible}',
      '.dlo-cv > [aria-busy="true"]{content-visibility:visible}',
      '.dlo-cv pre{content-visibility:visible}',
      // 开关：圆点正圆 + 胶囊形，颜色跟随主题（修 issue #5：宿主 corner-shape:superellipse 会把圆点削成圆角方形）
      '.dlo-sw{position:relative;width:38px;height:21px;flex:0 0 38px;border-radius:999px;corner-shape:round;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-border-l3,#d0d3da);cursor:pointer;padding:0;transition:background .15s}',
      '.dlo-sw[aria-checked="true"]{background:var(--dsw-alias-brand-primary,var(--dsw-static-deepseek-500,#4d6bfe));border-color:transparent}',
      '.dlo-knob{position:absolute;top:2px;left:2px;width:15px;height:15px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-switch-thumb,var(--dsw-alias-label-primary-foreground,#fff));transition:transform .15s;box-shadow:0 0 0 1px var(--dsw-alias-border-l1)}',
      '.dlo-sw[aria-checked="true"] .dlo-knob{transform:translateX(17px)}',
    ].join('');

    function insertStyles() {
      try {
        if (typeof document === 'undefined') return;
        if (document.getElementById('dlo-css')) return;
        var s = document.createElement('style');
        s.id = 'dlo-css';
        s.textContent = CSS;
        document.head.appendChild(s);
      } catch (e) { /* ignore */ }
    }

    function sevLabel(s) { return s === 'high' ? '高' : s === 'medium' ? '中' : '低'; }

    function Panel() {
      var cfgState = React.useState(readConfig());
      var cfg = cfgState[0];
      var setCfg = cfgState[1];
      var scanState = React.useState(null);
      var scan = scanState[0];
      var setScan = scanState[1];
      var logState = React.useState([]);
      var log = logState[0];
      var setLog = logState[1];
      var busyState = React.useState(null);
      var busy = busyState[0];
      var setBusy = busyState[1];

      function pushLog(line) { setLog(function (prev) { return prev.concat([line]).slice(-19); }); }

      function update(patch) {
        var next = normalize(Object.assign({}, cfg, patch));
        writeConfig(next);
        setCfg(next);
        try { scanRender(next); } catch (e) { /* ignore */ }
      }

      function renderToggle(field, label, desc) {
        return h('div', { className: 'dlo-row', key: field },
          h('div', { className: 'dlo-row-main' }, h('div', { className: 'dlo-name' }, label), h('div', { className: 'dlo-desc' }, desc)),
          h(Switch, { on: cfg[field] === true, onChange: function (v) { var p = {}; p[field] = v; update(p); } }));
      }

      var runScan = React.useCallback(function () {
        setBusy('scan');
        rpc('load-optimizer/scan').then(function (r) {
          setScan(r);
          if (!r.ok) pushLog('扫描失败: ' + (r.message || '未知错误'));
          else pushLog('扫描完成：' + (r.stats ? r.stats.total : 0) + ' 会话 / ' + (r.stats ? r.stats.totalMB : 0) + 'MB，发现 ' + (r.issues ? r.issues.length : 0) + ' 项');
        }).catch(function (e) {
          pushLog('扫描异常: ' + String(e));
        }).then(function () { setBusy(null); });
      }, []);

      React.useEffect(function () { runScan(); }, [runScan]);

      function doFix(fix, label) {
        setBusy(fix);
        rpc('load-optimizer/apply', { fix: fix }).then(function (r) {
          pushLog((r.ok ? '✓ ' : '✗ ') + label + ': ' + (r.message || ''));
          return rpc('load-optimizer/scan');
        }).then(function (r) {
          if (r && r.ok) setScan(r);
        }).catch(function (e) {
          pushLog('✗ ' + label + ': 异常 ' + String(e));
        }).then(function () { setBusy(null); });
      }

      function fixAll() {
        if (!scan || !scan.issues) return;
        var todo = scan.issues.filter(function (i) { return i.fix && i.fix !== 'none'; });
        setBusy('all');
        var chain = Promise.resolve();
        todo.forEach(function (issue) {
          chain = chain.then(function () {
            return rpc('load-optimizer/apply', { fix: issue.fix }).then(function (r) {
              pushLog((r.ok ? '✓ ' : '✗ ') + issue.title + ': ' + (r.message || ''));
            });
          });
        });
        chain.then(function () { return rpc('load-optimizer/scan'); }).then(function (r) {
          if (r && r.ok) setScan(r);
          pushLog('一键优化完成');
        }).catch(function (e) {
          pushLog('一键优化异常: ' + String(e));
        }).then(function () { setBusy(null); });
      }

      function numberRow(field, label, desc, unit) {
        return h('div', { className: 'dlo-row', key: field },
          h('div', { className: 'dlo-row-main' },
            h('div', { className: 'dlo-name' }, label),
            h('div', { className: 'dlo-desc' }, desc)),
          h('div', { className: 'dlo-num' },
            h('input', {
              type: 'number', step: 1, value: String(cfg[field]),
              onChange: function (e) { var v = e.currentTarget.value; update(buildPatch(field, v)); },
            }),
            h('span', { className: 'dlo-desc' }, unit)));
      }

      function buildPatch(field, rawValue) {
        var patch = {};
        patch[field] = Number(rawValue);
        return patch;
      }

      var stats = scan && scan.stats ? scan.stats : null;
      var issues = scan && scan.issues ? scan.issues : [];
      var fixable = issues.filter(function (i) { return i.fix && i.fix !== 'none'; });

      return h('div', { className: 'dlo-root' },
        // 加载窗口
        h('div', { className: 'dlo-card' },
          h('h3', null, '加载窗口与懒加载'),
          h('p', { className: 'dlo-note' }, '控制打开会话时首屏加载多少历史。条数越小，打开长会话越快；往上滚动仍会继续加载更早内容。这些参数保存在本机浏览器。'),
          numberRow('maxMessages', '首屏条数上限', '替代原生 500 条；只影响首屏/翻页这一页（20–500）', '条'),
          numberRow('minMessages', '至少消息数', '首屏凑够多少条才允许在轮次边界截断（官方 50，须 ≤ 首屏条数）', '条'),
          numberRow('minTurns', '至少轮次', '首屏至少覆盖的轮次数（官方 2）', '轮'),
          h('div', { className: 'dlo-row' },
            h('div', { className: 'dlo-row-main' },
              h('div', { className: 'dlo-name' }, '懒加载'),
              h('div', { className: 'dlo-desc' }, '滚到接近顶部时自动拉上一页，不用手动点「加载更早」')),
            h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flex: 'none' } },
              h('input', {
                type: 'checkbox', checked: cfg.lazyLoad === true,
                onChange: function (e) { update({ lazyLoad: e.currentTarget.checked === true }); },
              }),
              h('span', { className: 'dlo-desc' }, cfg.lazyLoad ? '开' : '关'))),
          h('div', { style: { display: 'flex', gap: '8px' } },
            h('button', { className: 'dlo-btn dlo-btn-ghost', onClick: function () { writeConfig(normalize(DEFAULTS)); setCfg(normalize(DEFAULTS)); } }, '恢复默认'),
            h('span', { className: 'dlo-note', style: { alignSelf: 'center' } }, '条数在下次打开会话时生效（刷新页面亦可）。'))),
        // 渲染优化（修复版）
        h('div', { className: 'dlo-card' },
          h('h3', null, '渲染优化（纯客户端）'),
          h('p', { className: 'dlo-note' }, '合并 dsh-perf-boost 的有效客户端优化，并修复其 issue #2/#3/#4/#5：只作用于消息列表顶层、末尾 6 条保持可见、不周期重算占位高、不对代码块 pre 跳过、保留原生滚动锚定、开关圆点为正圆且跟随主题。'),
          renderToggle('lazyList', '长对话省渲染', '屏外消息跳过布局与绘制（末尾 6 条保持可见）'),
          renderToggle('hiddenPause', '窗口隐藏不排帧', '后台标签页暂停动画帧，切回前台恢复'),
          renderToggle('idleThrottle', '空闲降帧', '20 秒无输入降到 30fps，动一下立即恢复'),
          renderToggle('mediaLazy', '媒体懒加载', '图片/视频延后解码'),
          renderToggle('mediaPause', '视口外暂停静音视频', '滚出视口暂停解码，滚回续播（仅静音视频）')),
        // 会话体检
        h('div', { className: 'dlo-card' },
          h('h3', null, '会话体检 / 归档清理'),
          stats ? h('div', { className: 'dlo-stats' },
            h('div', { className: 'dlo-stat' }, h('b', null, String(stats.total)), h('span', null, '会话总数')),
            h('div', { className: 'dlo-stat' }, h('b', null, String(stats.totalMB)), h('span', null, '占用 (MB)')),
            h('div', { className: 'dlo-stat' }, h('b', null, String(stats.empty)), h('span', null, '空会话')),
            h('div', { className: 'dlo-stat' }, h('b', null, String(stats.big)), h('span', null, '大会话 >2MB'))) : h('p', { className: 'dlo-note' }, '正在扫描…'),
          h('div', { style: { display: 'flex', gap: '8px' } },
            h('button', { className: 'dlo-btn dlo-btn-primary', disabled: busy !== null, onClick: runScan }, busy === 'scan' ? '扫描中…' : '重新扫描'),
            h('button', { className: 'dlo-btn', disabled: busy !== null || fixable.length === 0, onClick: fixAll }, busy === 'all' ? '优化中…' : ('一键优化全部 (' + fixable.length + ')'))),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            issues.map(function (issue) {
              return h('div', { className: 'dlo-row', key: issue.id },
                h('div', { className: 'dlo-row-main' },
                  h('div', { className: 'dlo-name' },
                    h('span', { className: 'dlo-badge dlo-badge-' + issue.severity }, sevLabel(issue.severity)),
                    ' ' + issue.title),
                  h('div', { className: 'dlo-desc' }, issue.detail)),
                (issue.fix && issue.fix !== 'none')
                  ? h('button', { className: 'dlo-btn dlo-btn-ghost', disabled: busy !== null, onClick: function () { doFix(issue.fix, issue.title); } }, busy === issue.fix ? '处理中…' : '修复')
                  : null);
            })),
          h('p', { className: 'dlo-note' }, '归档会把会话目录移动到 sessions-archive（可手动移回恢复），不读取会话内容。')),
        // 日志
        h('div', { className: 'dlo-card' },
          h('h3', null, '操作日志'),
          h('div', { className: 'dlo-log' }, log.length === 0 ? '暂无操作。' : log.join('\n'))));
    }

    // ===================== 渲染优化（修复版；参考 dsh-perf-boost，修 issue #2/#3/#4/#5）=====================
    var CV_CLASS = 'dlo-cv';
    function findFlow() {
      return document.querySelector('[data-conversation-scroll] [data-chat-flow]')
        || document.querySelector('[data-chat-flow]')
        || document.querySelector('[data-slot="conversation.chat.flow"]');
    }
    function scrollerOf(el) { return el.closest('[data-conversation-scroll]') || el.parentElement || el; }
    function measureTailOnce(list) {
      var rows = list.querySelectorAll(':scope > [data-chat-flow-key]');
      var n = Math.min(rows.length, 6); var hs = [];
      for (var i = rows.length - n; i < rows.length; i++) { var h = rows[i].getBoundingClientRect().height; if (h > 0) hs.push(h); }
      if (!hs.length) return 0;
      hs.sort(function (a, b) { return a - b; });
      return Math.round(hs[hs.length >> 1]);
    }
    // 只在挂载/切会话时启用一次；不周期性重算占位高（issue #2 的修复）
    function scheduleEnable(list) {
      if (!list) return;
      if (list.dataset.dloCv === '1' && list.__dloH) return;
      list.classList.remove(CV_CLASS);
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          if (!document.contains(list)) return;
          if (list.children.length < 24) return;
          var sc = scrollerOf(list);
          var atBottom = (sc.scrollHeight - sc.scrollTop - sc.clientHeight) < 80;
          if (!list.__dloH) { list.__dloH = measureTailOnce(list) || 220; list.style.setProperty('--dlo-cis', list.__dloH + 'px'); }
          list.classList.add(CV_CLASS);
          list.dataset.dloCv = '1';
          if (atBottom) sc.scrollTop = sc.scrollHeight; // 修 issue #4：启用后补一次贴底
        });
      });
    }
    function clearContainment() {
      var els = document.querySelectorAll('.' + CV_CLASS);
      for (var i = 0; i < els.length; i++) {
        els[i].classList.remove(CV_CLASS); els[i].style.removeProperty('--dlo-cis');
        delete els[i].dataset.dloCv; els[i].__dloH = 0;
      }
    }

    // 窗口隐藏不排帧 + 空闲降帧（接管 rAF，且只还原自己这一层）
    var RAF = { installed: false, orig: null, origCancel: null, queue: [], live: new Set(), pending: false, nextId: 1e9, lastInput: Date.now(), lastTs: 0, cfg: {} };
    function markInput() { RAF.lastInput = Date.now(); }
    function idleNow() { return !!RAF.cfg.idleThrottle && Date.now() - RAF.lastInput > 20000; }
    function rafSchedule() {
      if (!RAF.orig || RAF.pending) return;
      if (RAF.cfg.hiddenPause && document.hidden) return;
      RAF.pending = true;
      if (idleNow()) {
        var wait = (1000 / 30) - (performance.now() - RAF.lastTs);
        if (wait > 2) { setTimeout(function () { if (RAF.orig) RAF.orig(RAF.frame); }, wait); return; }
      }
      RAF.orig(RAF.frame);
    }
    RAF.frame = function (ts) {
      RAF.pending = false; RAF.lastTs = ts;
      var batch = RAF.queue; RAF.queue = [];
      for (var i = 0; i < batch.length; i++) { var e = batch[i]; if (!e || e.cancelled) continue; RAF.live.delete(e.id); try { e.cb(ts); } catch (err) { /* ignore */ } }
      if (RAF.queue.length) rafSchedule();
    };
    function installRaf(cfg) {
      RAF.cfg = cfg;
      if (RAF.installed || typeof window.requestAnimationFrame !== 'function') return;
      RAF.orig = window.requestAnimationFrame.bind(window);
      RAF.origCancel = window.cancelAnimationFrame.bind(window);
      RAF.installed = true; window.__dloRaf = true;
      window.requestAnimationFrame = function (cb) {
        var id = RAF.nextId++; RAF.queue.push({ id: id, cb: cb, cancelled: false }); RAF.live.add(id);
        if (RAF.cfg.hiddenPause && document.hidden && RAF.queue.length > 200) { var d = RAF.queue.shift(); if (d) RAF.live.delete(d.id); }
        rafSchedule(); return id;
      };
      window.cancelAnimationFrame = function (id) {
        if (RAF.live.has(id)) { RAF.live.delete(id); for (var i = 0; i < RAF.queue.length; i++) { if (RAF.queue[i].id === id) RAF.queue[i].cancelled = true; } return; }
        try { RAF.origCancel(id); } catch (e) { /* ignore */ }
      };
      ['pointerdown', 'pointermove', 'keydown', 'wheel', 'scroll', 'touchstart'].forEach(function (ev) {
        window.addEventListener(ev, markInput, { passive: true, capture: true });
      });
    }
    function uninstallRaf() {
      if (!RAF.installed) return;
      RAF.installed = false; window.requestAnimationFrame = RAF.orig; window.cancelAnimationFrame = RAF.origCancel;
      RAF.queue = []; RAF.live.clear(); RAF.pending = false; RAF.orig = null; window.__dloRaf = false;
    }

    // 媒体懒加载（只加/撤自己加的属性）
    var MEDIA_MARK = 'data-dlo-lazy';
    function applyMediaLazy() {
      var list = document.querySelectorAll('img:not([' + MEDIA_MARK + ']),video:not([' + MEDIA_MARK + ']),iframe:not([' + MEDIA_MARK + '])');
      for (var i = 0; i < list.length; i++) {
        var el = list[i]; var added = [];
        try {
          if (el.tagName === 'IMG') {
            if (!el.hasAttribute('loading')) { el.setAttribute('loading', 'lazy'); added.push('loading'); }
            if (!el.hasAttribute('decoding')) { el.setAttribute('decoding', 'async'); added.push('decoding'); }
          } else if (el.tagName === 'VIDEO') {
            if (!el.hasAttribute('preload')) { el.setAttribute('preload', 'metadata'); added.push('preload'); }
          } else if (!el.hasAttribute('loading')) { el.setAttribute('loading', 'lazy'); added.push('loading'); }
          el.setAttribute(MEDIA_MARK, added.join(',') || '-');
        } catch (e) { /* ignore */ }
      }
    }
    function clearMedia() {
      var list = document.querySelectorAll('[' + MEDIA_MARK + ']');
      for (var i = 0; i < list.length; i++) {
        var el = list[i]; var flags = (el.getAttribute(MEDIA_MARK) || '').split(',');
        for (var j = 0; j < flags.length; j++) {
          var a = flags[j];
          if (a === 'loading' && el.getAttribute('loading') === 'lazy') el.removeAttribute('loading');
          if (a === 'decoding' && el.getAttribute('decoding') === 'async') el.removeAttribute('decoding');
          if (a === 'preload' && el.getAttribute('preload') === 'metadata') el.removeAttribute('preload');
        }
        el.removeAttribute(MEDIA_MARK);
      }
    }

    // 视口外暂停静音视频
    var vpObserver = null; var pausedByUs = null;
    function applyViewportMedia() {
      if (typeof IntersectionObserver !== 'function') return;
      if (!pausedByUs) pausedByUs = new WeakSet();
      if (!vpObserver) {
        vpObserver = new IntersectionObserver(function (entries) {
          for (var i = 0; i < entries.length; i++) {
            var en = entries[i]; var v = en.target;
            try {
              if (en.isIntersecting) {
                if (pausedByUs.has(v)) { pausedByUs.delete(v); var p = v.play(); if (p && p.catch) p.catch(function () {}); }
              } else if (!v.paused && (v.muted || v.volume === 0)) { pausedByUs.add(v); v.pause(); }
            } catch (e) { /* ignore */ }
          }
        }, { rootMargin: '240px' });
      }
      var vids = document.querySelectorAll('video:not([data-dlo-vp])');
      for (var k = 0; k < vids.length; k++) { vids[k].setAttribute('data-dlo-vp', '1'); try { vpObserver.observe(vids[k]); } catch (e) { /* ignore */ } }
    }
    function clearViewportMedia() {
      if (vpObserver) { try { vpObserver.disconnect(); } catch (e) { /* ignore */ } vpObserver = null; }
      var vids = document.querySelectorAll('[data-dlo-vp]');
      for (var i = 0; i < vids.length; i++) {
        var v = vids[i]; v.removeAttribute('data-dlo-vp');
        if (pausedByUs && pausedByUs.has(v)) { pausedByUs.delete(v); try { var p = v.play(); if (p && p.catch) p.catch(function () {}); } catch (e) { /* ignore */ } }
      }
    }

    function scanRender(cfg) {
      if (typeof document === 'undefined') return;
      if (cfg.hiddenPause || cfg.idleThrottle) installRaf(cfg); else uninstallRaf();
      if (cfg.lazyList) { var flow = findFlow(); if (flow) scheduleEnable(flow); } else clearContainment();
      if (cfg.mediaLazy) applyMediaLazy(); else clearMedia();
      if (cfg.mediaPause) applyViewportMedia(); else clearViewportMedia();
    }
    function initRender() {
      scanRender(readConfig());
      var t = null;
      try {
        new MutationObserver(function () {
          if (t) clearTimeout(t);
          t = setTimeout(function () { scanRender(readConfig()); }, 300);
        }).observe(document.body, { childList: true, subtree: true });
      } catch (e) { /* ignore */ }
      document.addEventListener('visibilitychange', function () { scanRender(readConfig()); });
      setTimeout(function () { scanRender(readConfig()); }, 600);
      window.__dloOnSessionOpen = function () {
        var flow = findFlow();
        if (flow) { flow.classList.remove(CV_CLASS); delete flow.dataset.dloCv; }
        scanRender(readConfig());
      };
    }

    function Switch(props) {
      return h('button', {
        type: 'button', className: 'dlo-sw', role: 'switch',
        'aria-checked': props.on ? 'true' : 'false',
        onClick: function () { props.onChange(!props.on); },
      }, h('span', { className: 'dlo-knob' }));
    }
    // ---- 入口 ----
    exports.inject = ['slots'];
    exports.apply = function apply(ctx) {
      try { insertStyles(); } catch (e) { /* ignore */ }
      try { installSendHook(); } catch (e) { /* ignore */ }
      try { installFetchHook(); } catch (e) { /* ignore */ }
      try { installLazyLoad(); } catch (e) { /* ignore */ }
      try { initRender(); } catch (e) { /* ignore */ }
      var slots = ctx && typeof ctx.get === 'function' ? ctx.get('slots') : undefined;
      if (!slots || typeof slots.inject !== 'function') return;
      slots.inject('settings.section', function () {
        return slots.register(
          { name: 'settings.section', id: 'load-optimizer', order: 51, label: function () { return '会话加载优化'; } },
          function () { return h(Panel, null); },
        );
      });
    };

    // 便于在浏览器控制台/自动化验证
    exports.__readConfig = readConfig;
    exports.__maybeRewriteFrame = maybeRewriteFrame;
    exports.__rewriteOpenMessage = rewriteOpenMessage;

    return module.exports;
  },
});
