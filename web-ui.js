// 独立模式内置极简 Web 控制台（零外部依赖）：集成实时额度、一键体检（Doctor）、日志查看、会话管理与运行期热调参
export function renderWebConsoleHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AGY ACP Bridge 控制台</title>
  <style>
    :root {
      --bg: #0f1117;
      --card: #171a23;
      --border: #262b38;
      --text: #e6e9f2;
      --muted: #8b93a7;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #ef4444;
      --accent: #6366f1;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap { max-width: 1020px; margin: 0 auto; }
    header {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
      gap: 12px; margin-bottom: 18px; padding-bottom: 12px; border-bottom: 1px solid var(--border);
    }
    h1 { margin: 0; font-size: 20px; display: flex; align-items: center; gap: 10px; }
    .badge {
      display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px;
      font-size: 12px; font-weight: 600; background: #23283a; color: var(--muted);
    }
    .badge.ok { background: rgba(34,197,94,.15); color: var(--ok); }
    .badge.err { background: rgba(239,68,68,.15); color: var(--err); }
    .badge.tier { background: rgba(99,102,241,.2); color: #a5b4fc; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; margin-bottom: 14px; }
    .card {
      background: var(--card); border: 1px solid var(--border); border-radius: 10px;
      padding: 16px; margin-bottom: 14px;
    }
    .card h2 {
      margin: 0 0 12px; font-size: 15px; display: flex; justify-content: space-between; align-items: center;
    }
    .btn {
      background: #23283a; color: var(--text); border: 1px solid var(--border);
      padding: 6px 12px; border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: 500;
    }
    .btn:hover { background: #2d3348; }
    .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    .btn.primary:hover { filter: brightness(1.1); }
    .btn.danger { background: rgba(239,68,68,.18); border-color: rgba(239,68,68,.4); color: #fca5a5; }
    .btn-row { display: flex; flex-wrap: wrap; gap: 8px; }
    .muted { color: var(--muted); font-size: 12px; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    .endpoint-box {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      background: #10131b; border: 1px solid var(--border); padding: 8px 12px; border-radius: 6px;
    }
    .bar-track { height: 7px; background: #23283a; border-radius: 999px; overflow: hidden; margin-top: 4px; }
    .bar-fill { height: 100%; background: var(--ok); transition: width .3s; }
    .bar-fill.mid { background: var(--warn); }
    .bar-fill.low { background: var(--err); }
    .bucket { margin-bottom: 10px; }
    .bucket-row { display: flex; justify-content: space-between; font-size: 13px; }
    .check-item {
      display: flex; justify-content: space-between; align-items: flex-start; gap: 10px;
      padding: 8px 0; border-bottom: 1px solid var(--border); font-size: 13px;
    }
    .check-item:last-child { border-bottom: none; }
    .cfg-row {
      display: flex; justify-content: space-between; align-items: center; gap: 10px;
      padding: 7px 0; border-bottom: 1px solid var(--border); font-size: 13px;
    }
    .cfg-row:last-child { border-bottom: none; }
    input[type="number"], select {
      background: #10131b; color: var(--text); border: 1px solid var(--border);
      border-radius: 6px; padding: 4px 8px; font-size: 12px;
    }
    .log-box {
      background: #0b0d12; border: 1px solid var(--border); border-radius: 8px;
      padding: 10px; max-height: 280px; overflow-y: auto; font-size: 12px;
    }
    .log-line { padding: 3px 0; border-bottom: 1px dashed #1c202d; word-break: break-all; }
    .log-line .lvl-WARN { color: var(--warn); }
    .log-line .lvl-ERROR { color: var(--err); }
    .log-line .lvl-INFO { color: #60a5fa; }
    .sess-item {
      display: flex; justify-content: space-between; align-items: center;
      padding: 8px; background: #10131b; border-radius: 6px; margin-bottom: 8px; font-size: 12px;
    }
    .toast {
      position: fixed; right: 20px; bottom: 20px; background: #1e2436; border: 1px solid var(--accent);
      padding: 10px 14px; border-radius: 8px; font-size: 13px; display: none; z-index: 99;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>
        AGY ACP Bridge 控制台
        <span id="status-badge" class="badge">连接中...</span>
        <span id="tier-badge" class="badge tier" style="display:none"></span>
      </h1>
      <div class="btn-row">
        <button class="btn primary" onclick="runDoctor()">一键体检 (Doctor)</button>
        <button class="btn" onclick="refreshQuota(true)">刷新额度</button>
        <button class="btn" onclick="refreshAll()">刷新状态</button>
        <button class="btn danger" onclick="resetSessions('')">重置全部会话</button>
      </div>
    </header>

    <div class="card">
      <h2>酒馆接入地址（OpenAI 兼容自定义端点）<span class="muted" id="models-count"></span></h2>
      <div class="endpoint-box">
        <span class="mono" id="endpoint-url">http://127.0.0.1:8770/v1</span>
        <button class="btn" onclick="copyEndpoint()">复制地址</button>
      </div>
    </div>

    <div class="grid">
      <div class="card" style="margin-bottom:0">
        <h2>官方实时剩余额度 <span class="muted" id="quota-age"></span></h2>
        <div id="quota-box" class="muted">加载中...</div>
      </div>

      <div class="card" style="margin-bottom:0">
        <h2>一键体检结果 (Doctor) <button class="btn" onclick="runDoctor()">重新检测</button></h2>
        <div id="doctor-box" class="muted">点击右上角「一键体检」检查 Node、agy CLI、登录态与能力探测...</div>
      </div>
    </div>

    <div class="grid">
      <div class="card" style="margin-bottom:0">
        <h2>活跃会话与缓存统计 <span class="muted" id="cache-summary"></span></h2>
        <div id="sessions-box" class="muted">暂无活跃会话</div>
      </div>

      <div class="card" style="margin-bottom:0">
        <h2>运行期热调参（无需重启）</h2>
        <div class="cfg-row">
          <label for="cfg-virtual-ws">虚拟只读工作区（防 ls/读文件拦截）</label>
          <input id="cfg-virtual-ws" type="checkbox" onchange="pushCfg({ virtualWorkspace: this.checked })" />
        </div>
        <div class="cfg-row">
          <label for="cfg-thoughts">原生折叠思考流（reasoning_content）</label>
          <input id="cfg-thoughts" type="checkbox" onchange="pushCfg({ includeThoughts: this.checked })" />
        </div>
        <div class="cfg-row">
          <label for="cfg-remote-img">自动下载外链 HTTP(S) 图片转 Base64</label>
          <input id="cfg-remote-img" type="checkbox" onchange="pushCfg({ fetchRemoteImages: this.checked })" />
        </div>
        <div class="cfg-row">
          <label for="cfg-wb-delta">增量注入绿灯世界书</label>
          <input id="cfg-wb-delta" type="checkbox" onchange="pushCfg({ injectWorldbookDelta: this.checked })" />
        </div>
        <div class="cfg-row">
          <label for="cfg-auto-rebuild">改前文/AI 回复自动重建会话</label>
          <input id="cfg-auto-rebuild" type="checkbox" onchange="pushCfg({ autoRebuildOnEdit: this.checked })" />
        </div>
        <div class="cfg-row">
          <label for="cfg-inline-err">楼层内显示报错提示</label>
          <input id="cfg-inline-err" type="checkbox" onchange="pushCfg({ inlineErrors: this.checked })" />
        </div>
        <div class="cfg-row">
          <label for="cfg-regen">重生成（Swipe）策略</label>
          <select id="cfg-regen" onchange="pushCfg({ regenerateMode: this.value })">
            <option value="auto">智能回滚/重建（优先 Fork）</option>
            <option value="hint">保缓存 + 忽略废稿提示</option>
            <option value="keep">仅保缓存（原版）</option>
          </select>
        </div>
        <div class="cfg-row">
          <label for="cfg-timeout">单轮超时（秒）</label>
          <div>
            <input id="cfg-timeout" type="number" min="30" max="900" style="width:72px" />
            <button class="btn" onclick="pushCfg({ turnTimeoutSeconds: Number(document.getElementById('cfg-timeout').value || 300) })">应用</button>
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>最近运行日志（脱敏元数据） <button class="btn" onclick="refreshLogs()">刷新日志</button></h2>
      <div id="logs-box" class="log-box mono muted">加载中...</div>
    </div>
  </div>

  <div id="toast" class="toast"></div>

  <script>
    function toast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.style.display = 'block';
      clearTimeout(window.__t);
      window.__t = setTimeout(() => { el.style.display = 'none'; }, 2600);
    }

    function esc(s) {
      return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    }

    function copyEndpoint() {
      const txt = document.getElementById('endpoint-url').textContent;
      navigator.clipboard?.writeText(txt).then(() => toast('已复制 ' + txt)).catch(() => toast(txt));
    }

    function renderQuota(q) {
      const box = document.getElementById('quota-box');
      const age = document.getElementById('quota-age');
      if (!q || !q.ok) {
        box.innerHTML = '<div class="muted">' + esc(q?.error || '尚未拉取或查询失败，请点击刷新额度') + '</div>';
        age.textContent = '';
        return;
      }
      age.textContent = q.fetchedAt ? '更新于 ' + new Date(q.fetchedAt).toLocaleTimeString() : '';
      box.innerHTML = (q.groups || []).map(g => {
        const bHtml = (g.buckets || []).map(b => {
          const pct = b.remainingPercent;
          const cls = pct >= 50 ? '' : pct >= 20 ? 'mid' : 'low';
          const label = b.window === '5h' ? '5 小时' : b.window === 'weekly' ? '每周' : b.name;
          return '<div class="bucket">' +
            '<div class="bucket-row"><span>' + esc(label) + '</span><strong>' + (pct == null ? '--' : pct + '%') + '</strong></div>' +
            '<div class="bar-track"><div class="bar-fill ' + cls + '" style="width:' + Math.max(0, Math.min(100, pct || 0)) + '%"></div></div>' +
          '</div>';
        }).join('');
        return '<div style="margin-bottom:10px"><div style="font-size:12px;color:#a5b4fc;margin-bottom:4px">' + esc(g.name) + '</div>' + bHtml + '</div>';
      }).join('') || '<div class="muted">无分组数据</div>';
    }

    async function refreshStatus() {
      const res = await fetch('/admin/status');
      const s = await res.json();
      const sb = document.getElementById('status-badge');
      sb.textContent = s.running ? ('在线 v' + (s.version || '1.3.0')) : '离线';
      sb.className = 'badge ' + (s.running ? 'ok' : 'err');
      const tb = document.getElementById('tier-badge');
      if (s.tier?.name) { tb.textContent = s.tier.name; tb.style.display = 'inline-flex'; }
      document.getElementById('endpoint-url').textContent = s.bridgeUrl || (location.origin + '/v1');
      document.getElementById('models-count').textContent = '已加载 ' + (s.modelsCount || 0) + ' 个模型';
      if (s.quota) renderQuota(s.quota);

      const c = s.config || {};
      document.getElementById('cfg-virtual-ws').checked = c.virtualWorkspace !== false;
      document.getElementById('cfg-thoughts').checked = Boolean(c.includeThoughts);
      document.getElementById('cfg-remote-img').checked = c.fetchRemoteImages !== false;
      document.getElementById('cfg-wb-delta').checked = c.injectWorldbookDelta !== false;
      document.getElementById('cfg-auto-rebuild').checked = Boolean(c.autoRebuildOnEdit);
      document.getElementById('cfg-inline-err').checked = c.inlineErrors !== false;
      document.getElementById('cfg-regen').value = c.regenerateMode || 'auto';
      document.getElementById('cfg-timeout').value = c.turnTimeoutSeconds || 300;

      const pool = s.pool || {};
      const totals = pool.totals || {};
      const denom = (totals.inputTokens || 0) + (totals.cachedReadTokens || 0);
      const rate = denom > 0 ? Math.round((totals.cachedReadTokens / denom) * 100) + '%' : '--';
      document.getElementById('cache-summary').textContent = '累计 ' + (totals.turns || 0) + ' 轮 · 缓存命中 ' + rate;

      const sBox = document.getElementById('sessions-box');
      const list = pool.sessions || [];
      if (!list.length) {
        sBox.innerHTML = '<div class="muted">当前无活跃会话（在酒馆发一条消息后自动建立）</div>';
      } else {
        sBox.innerHTML = list.map(it => {
          const caps = [];
          if (it.supportsImagePrompt === true) caps.push('<span class="badge ok">图片✓</span>');
          if (it.supportsSessionFork === true) caps.push('<span class="badge tier">Fork✓(' + (it.checkpointsCount || 0) + ')</span>');
          return '<div class="sess-item"><div><strong>' + esc(it.model || 'default') + '</strong> · ' + it.turnCount + ' 轮 ' + caps.join(' ') +
            '<div class="muted mono">key: ' + esc(it.chatKey) + '</div></div>' +
            '<button class="btn danger" onclick="resetSessions(\\'' + esc(it.chatKey) + '\\')">关闭</button></div>';
        }).join('');
      }
    }

    async function refreshQuota(force) {
      const res = await fetch('/admin/quota' + (force ? '?force=1' : ''));
      const q = await res.json();
      renderQuota(q);
      if (force) toast(q.ok ? '额度已更新' : ('额度查询失败: ' + (q.error || '')));
    }

    async function runDoctor() {
      const box = document.getElementById('doctor-box');
      box.innerHTML = '<div class="muted">正在体检，请稍候...</div>';
      try {
        const res = await fetch('/admin/doctor');
        const d = await res.json();
        box.innerHTML = (d.checks || []).map(ch => {
          const cls = ch.ok ? 'ok' : (ch.level === 'warn' ? 'tier' : 'err');
          const tag = ch.ok ? '通过' : (ch.level === 'warn' ? '提示' : '异常');
          return '<div class="check-item"><div><strong>' + esc(ch.name) + '</strong><div class="muted">' + esc(ch.detail) + '</div></div>' +
            '<span class="badge ' + cls + '">' + tag + '</span></div>';
        }).join('');
      } catch (e) {
        box.innerHTML = '<div class="badge err">体检请求失败: ' + esc(e.message) + '</div>';
      }
    }

    async function refreshLogs() {
      const box = document.getElementById('logs-box');
      try {
        const res = await fetch('/admin/logs?limit=35');
        const d = await res.json();
        if (!d.entries || !d.entries.length) {
          box.innerHTML = '<div class="muted">暂无日志记录</div>';
          return;
        }
        box.innerHTML = d.entries.map(e => {
          const t = e.ts ? new Date(e.ts).toLocaleTimeString() : '';
          const extra = Object.entries(e).filter(([k]) => !['ts','level','event'].includes(k))
            .map(([k,v]) => k + '=' + (typeof v === 'object' ? JSON.stringify(v) : v)).join(' ');
          return '<div class="log-line"><span class="muted">[' + esc(t) + ']</span> <span class="lvl-' + esc(e.level) + '">' + esc(e.level) + '</span> <strong>' + esc(e.event) + '</strong> <span class="muted">' + esc(extra) + '</span></div>';
        }).join('');
      } catch (e) {
        box.innerHTML = '<div class="muted">读取日志失败: ' + esc(e.message) + '</div>';
      }
    }

    async function pushCfg(patch) {
      const res = await fetch('/admin/config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch)
      });
      if (res.ok) { toast('配置已热更新生效'); refreshStatus(); }
    }

    async function resetSessions(key) {
      const res = await fetch('/admin/reset', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(key ? { chatKey: key } : {})
      });
      if (res.ok) { toast('会话已重置'); refreshStatus(); }
    }

    async function refreshAll() {
      await Promise.all([refreshStatus(), refreshLogs()]);
    }

    refreshAll();
    runDoctor();
  </script>
</body>
</html>`;
}
