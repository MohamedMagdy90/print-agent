'use strict';
/**
 * Status page at http://localhost:2182/ - offline, no external assets. Printer health, test print,
 * per-printer mode/paper/darkness, LAN printers, cash-drawer sites, recent jobs, logs, restart.
 */

function renderStatusPage(meta) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${meta.product}</title>
<style>
:root{
  --paper:#f3efe4; --card:#fbf9f3; --ink:#17160f; --muted:#6d685a; --rule:#dcd5c3; --rule2:#e9e3d4;
  --ok:#2e7a4c; --ok-bg:#e3efe5; --bad:#b4361f; --bad-bg:#f6e2dc; --warn:#a2650c; --warn-bg:#f5ead2; --accent:#c2410c;
  --display:"Bahnschrift","DIN Alternate","Segoe UI",system-ui,sans-serif;
  --body:"Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;
  --mono:"Cascadia Mono","Cascadia Code",Consolas,"SF Mono",monospace;
}
*{box-sizing:border-box}
[hidden]{display:none!important}
html{background:var(--paper)}
body{margin:0;color:var(--ink);font:14px/1.45 var(--body);background-image:radial-gradient(rgba(23,22,15,.035) 1px,transparent 1px);background-size:4px 4px}
.wrap{max-width:1180px;margin:0 auto;padding:28px 22px 60px}
header{display:flex;flex-wrap:wrap;align-items:flex-end;gap:18px 28px;border-bottom:2px solid var(--ink);padding-bottom:16px}
.brand{flex:1 1 320px}
.brand small{font:600 11px/1 var(--mono);letter-spacing:.18em;text-transform:uppercase;color:var(--muted)}
h1{margin:6px 0 0;font:600 34px/1 var(--display);letter-spacing:-.01em}
h1 span{color:var(--accent)}
.overall{display:flex;align-items:center;gap:10px;padding:10px 14px;border:1.5px solid var(--ink);background:var(--card);font:600 13px/1 var(--display);letter-spacing:.04em;text-transform:uppercase}
.dot{width:10px;height:10px;border-radius:50%;background:var(--muted);flex:none}
.dot.ok{background:var(--ok);box-shadow:0 0 0 3px var(--ok-bg)}
.dot.bad{background:var(--bad);box-shadow:0 0 0 3px var(--bad-bg);animation:pulse 1.4s infinite}
.dot.warn{background:var(--warn);box-shadow:0 0 0 3px var(--warn-bg)}
@keyframes pulse{50%{opacity:.35}}
.facts{display:flex;gap:22px;font:12px/1.3 var(--mono);color:var(--muted)}
.facts b{display:block;color:var(--ink);font-weight:600;font-size:13px}
section{margin-top:34px}
.sec-h{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:12px}
h2{margin:0;font:600 13px/1 var(--display);letter-spacing:.2em;text-transform:uppercase}
h2 em{font-style:normal;color:var(--muted);letter-spacing:.06em;margin-left:8px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:16px}
.ticket{position:relative;background:var(--card);border:1px solid var(--rule);padding:16px 16px 14px;box-shadow:0 8px 18px -14px rgba(23,22,15,.35)}
.grid.intro .ticket{animation:feed .35s ease both}
.ticket:before{content:"";position:absolute;left:-1px;right:-1px;top:-7px;height:7px;background:linear-gradient(-45deg,var(--card) 4px,transparent 0) 0 0/10px 7px repeat-x,linear-gradient(45deg,var(--card) 4px,transparent 0) 0 0/10px 7px repeat-x}
.ticket.down{border-color:#e3b9ad}
.ticket.down .t-name{color:var(--bad)}
@keyframes feed{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:none}}
.t-top{display:flex;gap:10px;align-items:flex-start}
.t-name{font:600 18px/1.15 var(--display);word-break:break-word;flex:1}
.badge{display:inline-flex;align-items:center;gap:6px;font:600 10.5px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;padding:5px 7px;border:1px solid var(--rule);background:#fff;color:var(--muted);white-space:nowrap}
.badge.ok{color:var(--ok);border-color:#bcd8c4;background:var(--ok-bg)}
.badge.bad{color:var(--bad);border-color:#e6b8ab;background:var(--bad-bg)}
.badge.warn{color:var(--warn);border-color:#e6cf9f;background:var(--warn-bg)}
.meta{margin:10px 0 12px;font:12px/1.55 var(--mono);color:var(--muted);border-top:1px dashed var(--rule);border-bottom:1px dashed var(--rule);padding:8px 0}
.meta div{display:flex;justify-content:space-between;gap:10px}
.meta span:last-child{color:var(--ink);text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:64%}
.err{margin:-4px 0 12px;padding:8px 10px;background:var(--bad-bg);color:var(--bad);font:12px/1.4 var(--mono);border-left:3px solid var(--bad)}
.controls{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}
label.f{display:flex;flex-direction:column;gap:4px;font:600 10px/1 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
select,input{font:13px/1.2 var(--body);color:var(--ink);background:#fff;border:1px solid var(--rule);padding:7px 8px;border-radius:0;width:100%}
select:focus,input:focus{outline:2px solid var(--ink);outline-offset:-1px}
.actions{display:flex;gap:8px;margin-top:12px;align-items:center}
button{font:600 12px/1 var(--display);letter-spacing:.08em;text-transform:uppercase;cursor:pointer;border:1.5px solid var(--ink);background:var(--ink);color:var(--card);padding:10px 14px;border-radius:0;transition:transform .08s ease,background .15s}
button:hover{background:var(--accent);border-color:var(--accent)}
button:active{transform:translateY(1px)}
button.ghost{background:transparent;color:var(--ink)}
button.ghost:hover{background:var(--ink);color:var(--card);border-color:var(--ink)}
button[disabled]{opacity:.5;cursor:wait}
.stat{margin-left:auto;font:11px/1.3 var(--mono);color:var(--muted);text-align:right}
.panel{background:var(--card);border:1px solid var(--rule);padding:14px 16px}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end}
.row label.f{flex:1 1 150px}
table{width:100%;border-collapse:collapse;font:12.5px/1.35 var(--mono)}
th{text-align:left;font:600 10px/1 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--muted);padding:8px;border-bottom:1.5px solid var(--ink)}
td{padding:7px 8px;border-bottom:1px solid var(--rule2);vertical-align:top}
td.r{text-align:right}
.ok-t{color:var(--ok)} .bad-t{color:var(--bad)} .muted{color:var(--muted)}
.two{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.list{margin:0;padding:0;list-style:none}
.list li{display:flex;justify-content:space-between;gap:10px;align-items:center;padding:7px 0;border-bottom:1px dashed var(--rule);font:12.5px/1.3 var(--mono)}
.list li:last-child{border-bottom:0}
.x{background:transparent;color:var(--muted);border:0;padding:4px 6px;font:600 12px var(--mono)}
.x:hover{background:transparent;color:var(--bad)}
pre.logs{margin:0;max-height:340px;overflow:auto;background:#1c1b16;color:#e9e4d6;padding:14px;font:11.5px/1.5 var(--mono);white-space:pre-wrap;word-break:break-word}
pre.logs .e{color:#ff9b80} pre.logs .w{color:#f3c76b}
details summary{cursor:pointer;font:600 12px/1 var(--display);letter-spacing:.12em;text-transform:uppercase;padding:6px 0}
.toast{position:fixed;right:18px;bottom:18px;max-width:380px;background:var(--ink);color:var(--card);padding:12px 14px;font:13px/1.35 var(--body);transform:translateY(140%);transition:transform .25s ease;border-left:4px solid var(--accent);z-index:9}
.toast.show{transform:none}
.empty{padding:26px;border:1.5px dashed var(--rule);text-align:center;color:var(--muted);font:13px/1.5 var(--mono)}
.hint{font:12px/1.5 var(--body);color:var(--muted);margin:8px 0 0}
.site{padding:12px 0 14px;border-bottom:1px dashed var(--rule)}
.site:first-child{padding-top:2px}
.site:last-child{border-bottom:0;padding-bottom:2px}
.v-h{display:flex;gap:10px;align-items:center;font:600 16px/1.25 var(--display)}
.v-host{margin-left:auto;font:12px/1 var(--mono);color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:45%}
.v-sub{margin:5px 0 0 20px;font:13px/1.45 var(--body);color:var(--muted)}
.site .meta{margin:10px 0 0 20px}
ol.steps{margin:10px 0 0 20px;padding-left:18px;font:13px/1.55 var(--body)}
ol.steps li{margin:4px 0}
ol.steps b{font-weight:600}
@media (max-width:760px){.two{grid-template-columns:1fr}.controls{grid-template-columns:1fr 1fr}.facts{flex-wrap:wrap}h1{font-size:28px}}
@media (max-width:480px){.grid{grid-template-columns:minmax(0,1fr)}.sec-h{align-items:flex-start;flex-wrap:wrap}h2 em{display:block;margin:7px 0 0}.wrap{padding:20px 14px 40px}.v-h{flex-wrap:wrap}.v-host{max-width:100%;margin-left:20px}.meta span:last-child{max-width:60%}}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand"><small>Local print service · port <span id="port">2182</span></small><h1>Softwari <span>Print Agent</span></h1></div>
    <div class="facts">
      <div>Version<b id="ver">${meta.version}</b></div>
      <div>Running for<b id="uptime">-</b></div>
      <div>Renderer<b id="rend">-</b></div>
      <div>Self-heals<b id="heals">0</b></div>
    </div>
    <div class="overall"><span class="dot" id="odot"></span><span id="otext">Connecting…</span></div>
  </header>

  <section>
    <div class="sec-h"><h2>Printers<em id="pcount"></em></h2><button class="ghost" data-act="refresh">Re-scan printers</button></div>
    <div class="grid intro" id="printers"><div class="empty">Looking for printers…</div></div>
  </section>

  <section aria-labelledby="direct-title">
    <div class="sec-h"><h2 id="direct-title">Direct printing<em>phone and tablet orders</em></h2></div>
    <div class="panel">
      <div id="direct-status"><span class="muted">Checking connection…</span></div>
      <p class="hint">Connect this agent to your POS so phone and tablet tickets print even when the POS tab on this PC is closed. Existing local printing is unchanged.</p>
      <div class="row" id="direct-pair-controls" style="margin-top:14px">
        <label class="f" style="max-width:360px" for="direct-server">POS server address<input id="direct-server" type="url" autocomplete="off" placeholder="https://your-pos-address" aria-describedby="direct-help"></label>
        <label class="f" style="max-width:240px" for="direct-code">Pairing code<input id="direct-code" type="text" inputmode="numeric" autocomplete="off" maxlength="8" placeholder="8 digits from POS Print Settings" aria-describedby="direct-help"></label>
        <button data-act="direct-pair">Connect this PC</button>
      </div>
      <p class="hint" id="direct-help">Copy the POS server address and create a single-use code in POS Print Settings. Never enter a password here. Pairing is tied to one business and till.</p>
      <div class="actions" id="direct-disconnect-controls" hidden><button class="ghost" data-act="direct-disconnect">Disconnect this PC</button></div>
    </div>
  </section>

  <section>
    <div class="sec-h"><h2>POS connection<em>phone and tablet orders print through this PC</em></h2></div>
    <div class="panel" id="pos"><span class="muted">Checking…</span></div>
  </section>

  <section class="two">
    <div>
      <div class="sec-h"><h2>Network printer<em>no Windows driver needed</em></h2></div>
      <div class="panel">
        <div class="row">
          <label class="f">Name used in POS<input id="np-name" placeholder="Kitchen"></label>
          <label class="f">IP address<input id="np-ip" placeholder="192.168.1.50"></label>
        </div>
        <div class="row" style="margin-top:10px">
          <label class="f">Port<input id="np-port" value="9100"></label>
          <label class="f">Paper<select id="np-paper"><option value="80">80 mm</option><option value="58">58 mm</option></select></label>
          <button data-act="add-net">Add</button>
        </div>
        <p class="hint">Network printers installed in Windows are found automatically. Use this only for LAN ESC/POS printers not installed on this PC.</p>
      </div>
    </div>
    <div>
      <div class="sec-h"><h2>Cash drawer<em>sites allowed to open it</em></h2></div>
      <div class="panel">
        <ul class="list" id="origins"></ul>
        <div id="blocked"></div>
        <div class="row" style="margin-top:10px">
          <label class="f">Add site<input id="origin-new" placeholder="https://yourname.softwari.com"></label>
          <button class="ghost" data-act="add-origin">Allow</button>
        </div>
      </div>
    </div>
  </section>

  <section>
    <div class="sec-h"><h2>Recent jobs</h2><span class="muted" style="font:12px var(--mono)" id="jobsum"></span></div>
    <div class="panel" style="padding:4px 10px 8px;overflow:auto">
      <table><thead><tr><th>Time</th><th>Printer</th><th>Document</th><th>Result</th><th>Route</th><th class="r">ms</th></tr></thead><tbody id="jobs"></tbody></table>
    </div>
  </section>

  <section>
    <div class="sec-h"><h2>System</h2><div style="display:flex;gap:8px"><button class="ghost" data-act="check-updates">Check for updates</button><button class="ghost" data-act="restart">Restart agent</button></div></div>
    <div class="panel">
      <div class="meta" style="margin:0;border-top:0" id="sys"></div>
      <details style="margin-top:10px"><summary>Logs</summary><pre class="logs" id="logs"></pre></details>
    </div>
  </section>
</div>
<div class="toast" id="toast"></div>
<script>
(function(){
  var $ = function(id){ return document.getElementById(id); };
  var busy = {}, editing = false;
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function toast(msg){ var t=$('toast'); t.textContent=msg; t.classList.add('show'); clearTimeout(t._h); t._h=setTimeout(function(){t.classList.remove('show');},3800); }
  function api(path, body){
    return fetch('/api/' + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type':'application/json', 'X-Agent-Admin':'1' }, body: body ? JSON.stringify(body) : undefined })
      .then(function(r){ return r.json().then(function(j){ if(!r.ok || j.ok === false) throw new Error(j.message || ('HTTP '+r.status)); return j; }); });
  }
  function dur(ms){ var s=Math.floor((ms||0)/1000), d=Math.floor(s/86400), h=Math.floor(s%86400/3600), m=Math.floor(s%3600/60);
    return d ? d+'d '+h+'h' : h ? h+'h '+m+'m' : m ? m+'m '+(s%60)+'s' : s+'s'; }
  function time(t){ return new Date(t).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'}); }
  // Replace a section only when its content really changed, so nothing flickers, scrolls or closes.
  function setHtml(id, html){ var el=$(id); if (el._html === html) return false; el._html = html; el.innerHTML = html; return true; }
  // Someone is using a dropdown/field on a printer card: leave the cards alone until they are done.
  function busyInGrid(){ var a=document.activeElement; return a && a !== document.body && $('printers').contains(a) && /^(SELECT|INPUT)$/.test(a.tagName); }
  function opt(v, cur, label){ return '<option value="'+esc(v)+'"'+(String(cur)===String(v)?' selected':'')+'>'+esc(label)+'</option>'; }
  function conn(p){
    if (p.source === 'network') return '<span class="badge">LAN '+esc(p.ip)+'</span>';
    if (p.ip) return '<span class="badge">Network '+esc(p.ip)+'</span>';
    if (/^usb/i.test(p.port)) return '<span class="badge">USB</span>';
    if (p.shared || /^\\\\\\\\/.test(p.name)) return '<span class="badge">Shared</span>';
    return '<span class="badge">'+esc(p.port || 'Local')+'</span>';
  }
  function isDown(p){ return (p.health && p.health.state === 'offline') || (p.lane && p.lane.down) || p.down; }
  function health(p){
    if (isDown(p)) return '<span class="badge bad"><span class="dot bad"></span>Offline</span>';
    if (p.lane && p.lane.busy) return '<span class="badge warn"><span class="dot warn"></span>Printing</span>';
    if (p.health && p.health.state === 'unknown') return '<span class="badge"><span class="dot"></span>Checking</span>';
    return '<span class="badge ok"><span class="dot ok"></span>Ready</span>';
  }
  function renderPrinters(s){
    var list = s.printers || [];
    $('pcount').textContent = list.length ? list.length + ' found' : '';
    if (busyInGrid()) return;
    var miss = s.install && s.install.missing;
    if (miss && miss.length && !list.length){ setHtml('printers', '<div class="empty" style="color:var(--bad);border-color:#e6b8ab">This installation is damaged (missing '+esc(miss.join(', '))+'), so printers cannot be read.<br>A complete copy is being downloaded and installed automatically (1-3 minutes).<br>If this stays, download and run the installer again.</div>'); return; }
    if (!list.length){ setHtml('printers', '<div class="empty">No printers found on this PC.<br>Install the printer in Windows, or add a network printer below.</div>'); return; }
    setHtml('printers', list.map(function(p){
      var st = (p.lane && p.lane.stats) || {};
      var err = isDown(p) ? ((p.health && p.health.reason) || (p.lane && p.lane.downReason) || p.statusText || 'Printer is not answering') : '';
      if (err && p.health && p.health.since) err += ' - since ' + time(p.health.since);
      var route = p.profile.mode==='escpos' ? (p.profile.ip ? 'direct '+p.profile.ip+':'+p.profile.tcpPort : 'Windows queue (raw)') : 'Windows driver';
      return '<div class="ticket'+(isDown(p)?' down':'')+'" data-name="'+esc(p.name)+'">'+
        '<div class="t-top"><div class="t-name">'+esc(p.name)+(p.isDefault?' <span class="badge">default</span>':'')+'</div>'+health(p)+'</div>'+
        '<div class="meta">'+
          '<div><span>Connection</span><span>'+conn(p)+'</span></div>'+
          '<div><span>Driver</span><span title="'+esc(p.driver)+'">'+esc(p.driver||'-')+'</span></div>'+
          '<div><span>Printing as</span><span title="'+esc(p.profile.why)+'">'+(p.profile.mode==='escpos'?'Fast (ESC/POS)':'Windows driver')+' · '+p.profile.paperMm+' mm</span></div>'+
          '<div><span>Route</span><span>'+esc(route)+'</span></div>'+
        '</div>'+
        (err ? '<div class="err">'+esc(err)+'</div>' : (st.lastError && !st.lastOkAt ? '<div class="err">'+esc(st.lastError)+'</div>' : ''))+
        '<div class="controls">'+
          '<label class="f">Mode<select data-k="mode">'+opt('auto',p.profile.setting,'Auto')+opt('escpos',p.profile.setting,'Fast ESC/POS')+opt('driver',p.profile.setting,'Windows driver')+'</select></label>'+
          '<label class="f">Paper<select data-k="paperMm">'+opt(0,p.settings.paperMm,'Auto')+opt(80,p.settings.paperMm,'80 mm')+opt(58,p.settings.paperMm,'58 mm')+'</select></label>'+
          '<label class="f">Darkness<select data-k="darkness">'+opt('light',p.settings.darkness,'Light')+opt('normal',p.settings.darkness,'Normal')+opt('dark',p.settings.darkness,'Dark')+'</select></label>'+
        '</div>'+
        '<div class="actions"><button data-act="test">Test print</button>'+(p.source==='network'?'<button class="ghost" data-act="remove-net">Remove</button>':'')+
          '<div class="stat">'+(st.ok||0)+' printed · '+(st.failed||0)+' failed<br>'+(st.lastMs?('last '+st.lastMs+' ms'):'no jobs yet')+'</div></div>'+
      '</div>';
    }).join(''));
    var g=$('printers'); if (g.classList.contains('intro')) setTimeout(function(){ g.classList.remove('intro'); }, 700);
  }
  function renderOrigins(s){
    setHtml('origins', (s.drawerOrigins||[]).map(function(o){ return '<li><span>'+esc(o)+'</span><button class="x" data-act="rm-origin" data-origin="'+esc(o)+'">remove</button></li>'; }).join('') || '<li class="muted">No sites allowed</li>');
    var b = s.blockedOrigins || [];
    setHtml('blocked', b.length ? '<p class="hint" style="color:var(--bad)">Blocked attempts:</p><ul class="list">'+b.map(function(x){
      return '<li><span>'+esc(x.origin)+' <span class="muted">×'+esc(x.count)+'</span></span><button class="ghost" data-act="allow-origin" data-origin="'+esc(x.origin)+'">Allow</button></li>'; }).join('')+'</ul>' : '');
  }
  // The POS polls GET /getPrinters every 60 s only while this PC is its print station (tabs in the
  // background can stretch that to ~2 min), so a recent poll = "phones' orders reach this PC".
  var STATION_MS = 150000;
  // 10 s steps: the panel only redraws when the text really changes (no swallowed clicks).
  function ago(now, t){ if (!t) return 'never'; var ms = Math.max(0, now - t); return ms < 10000 ? 'just now' : dur(Math.floor(ms / 10000) * 10000) + ' ago'; }
  function host(o){ return String(o || '').replace(/^https?:\\/\\//, ''); }
  function steps(items){ return '<ol class="steps">' + items.map(function(x){ return '<li>'+x+'</li>'; }).join('') + '</ol>'; }
  function verdict(kind, title, sub, siteHost){
    return '<div class="v-h"><span class="dot '+kind+'"></span><span>'+esc(title)+'</span>'+(siteHost?'<span class="v-host" title="'+esc(siteHost)+'">'+esc(siteHost)+'</span>':'')+'</div>'+
      (sub ? '<p class="v-sub">'+esc(sub)+'</p>' : '');
  }
  var LNA_STEP = 'If the POS is open but nothing appears here, the browser is blocking it from reaching this agent: click the icon to the <b>left of the address bar</b> → <b>Site settings</b> → set <b>Local network access</b> to <b>Allow</b>, then reload the POS page. If a pop-up asks to access devices or apps on this device or your local network, click <b>Allow</b>.';
  function renderPos(s){
    var now = s.now || Date.now(), list = s.sites || [];
    if (!list.length) {
      setHtml('pos', '<div class="site">' + verdict('bad', 'No POS has contacted this agent yet', 'Browser-routed phone and tablet orders need the POS open on this PC. Direct printing has its own connection status above.') + steps([
        'Open the POS in <b>Chrome</b> or <b>Edge</b> on this PC and sign in (not in an incognito/InPrivate window).',
        LNA_STEP
      ]) + '</div>');
      return;
    }
    setHtml('pos', list.map(function(x){
      var h = host(x.origin), station = x.list && now - x.list < STATION_MS, out;
      if (station) {
        out = verdict('ok', 'POS is checking this agent', 'Local communication is working. Server registration is confirmed in POS Print Settings, not by this local check. Keep the POS open unless direct printing above is connected.', h);
      } else if (x.lists > 1) {
        out = verdict('bad', 'Print station stopped checking in', 'Last check-in ' + ago(now, x.list) + '. The POS tab was closed, put to sleep by the browser, or lost its internet connection.', h) + steps([
          'Open the POS again on this PC and keep it open (minimized is fine).',
          'Stop the browser putting it to sleep: Chrome → <b>Settings → Performance → Always keep these sites active</b> → add <b>' + esc(h) + '</b>. Edge → <b>Settings → System and performance → Never put these sites to sleep</b>.'
        ]);
      } else {
        out = verdict('warn', 'POS reaches the agent, but this PC is not its print station', 'Receipts printed on this PC work, but phone and tablet orders go to another device or nowhere.', h) + steps([
          'In the POS on this PC: <b>Settings → Print Settings → This device → Main POS PC</b>.',
          'Sign in on the phone with the <b>same branch and POS register</b> as this PC.',
          'Then reload the POS page on this PC. This line turns green within a minute.'
        ]);
      }
      var rows = [
        ['Last contact', ago(now, x.lastAt)],
        ['Print station check-in', x.list ? ago(now, x.list) : 'never'],
        ['Tickets sent from this site', String(x.prints || 0) + (x.print ? ' · last ' + ago(now, x.print) : '')],
        ['Cash drawer', x.drawerAllowed ? 'allowed' : 'not allowed for this site']
      ];
      return '<div class="site">' + out + '<div class="meta">' + rows.map(function(r){ return '<div><span>'+esc(r[0])+'</span><span>'+esc(r[1])+'</span></div>'; }).join('') + '</div>' +
        (x.drawerAllowed ? '' : '<div class="actions" style="margin-left:20px"><button class="ghost" data-act="allow-origin" data-origin="'+esc(x.origin)+'">Allow cash drawer for this site</button></div>') +
        '</div>';
    }).join(''));
  }
  function renderDirect(s){
    var d = s.direct || {state:'unpaired'};
    var state = typeof d.state === 'string' ? d.state : 'unpaired';
    var online = state === 'online';
    var labels = {
      unpaired:'Not connected',
      pairing:'Connecting this PC…',
      connecting:'Connecting to POS…',
      online:'Connected to POS',
      reconnecting:'Connection interrupted · retrying',
      revoked:'Pairing refused or revoked',
      blocked:'Direct printing stopped safely'
    };
    var kind = online ? 'ok' : (state === 'blocked' || state === 'revoked') ? 'bad' : 'warn';
    var text = online
      ? 'The agent receives tickets directly from your POS. A POS browser tab on this PC is not needed for these jobs.'
      : 'Local printing still works. Connect this PC using the POS server address and pairing code in Print Settings.';
    var out = verdict(kind, Object.prototype.hasOwnProperty.call(labels, state) ? labels[state] : 'Not connected', text);
    if (d.paired) {
      out += '<div class="meta"><div><span>POS server</span><span title="'+esc(d.server||'')+'">'+esc(d.server||'-')+'</span></div><div><span>Station</span><span>'+esc(d.label || '-')+'</span></div><div><span>POS room</span><span>'+esc(d.room || '-')+'</span></div><div><span>Active tickets</span><span>'+esc(d.activeJobs || 0)+'</span></div><div><span>Results awaiting confirmation</span><span>'+esc(d.pendingResults || 0)+'</span></div></div>';
    }
    if (d.error) out += '<p class="err" style="margin-top:12px">'+esc(d.error)+'</p>';
    if (d.lastResult) {
      var resultId = d.lastResult.id == null ? '-' : d.lastResult.id;
      var resultStatus = d.lastResult.status == null ? '-' : d.lastResult.status;
      out += '<p class="hint">Last ticket: '+esc(resultId)+' · '+esc(resultStatus)+(resultStatus === 'uncertain' ? ' — check the printer before manually reprinting.' : '')+'</p>';
    }
    setHtml('direct-status', out);
    $('direct-pair-controls').hidden = !!d.paired;
    $('direct-disconnect-controls').hidden = !d.paired;
  }
  function renderJobs(s){
    var jobs = s.recentJobs || [], ok = jobs.filter(function(j){return j.ok;}).length;
    $('jobsum').textContent = jobs.length ? ok + ' / ' + jobs.length + ' succeeded' : '';
    setHtml('jobs', jobs.slice(0, 60).map(function(j){
      return '<tr><td>'+time(j.at)+'</td><td>'+esc(j.printer)+'</td><td>'+esc(j.doc||j.kind)+'</td><td class="'+(j.ok?'ok-t':'bad-t')+'">'+(j.ok?'printed':esc(j.reason+(j.message?': '+j.message:'')))+'</td><td class="muted">'+esc(j.route||'')+'</td><td class="r">'+esc(j.ms||'')+'</td></tr>';
    }).join('') || '<tr><td colspan="6" class="muted">No jobs yet. Use "Test print" on a printer.</td></tr>');
  }
  function renderSys(s){
    var a=s.agent, r=s.renderer||{}, sup=s.supervisor||{};
    var rows = [
      ['Data folder', a.dataDir], ['Agent process', 'pid '+a.pid+' · '+a.memoryMb+' MB'],
      ['Renderer', (r.state||'-')+(r.readyInfo&&r.readyInfo.version?' · '+r.readyInfo.version:'')+(r.lastError&&r.state!=='ready'?' · '+r.lastError:'')],
      ['Renderer recoveries', (r.crashes||0)+' crashes · '+(r.timeouts||0)+' timeouts'],
      ['Printer drivers isolated', ((s.spooler&&s.spooler.printers)||[]).length+' worker(s)'],
      ['Supervisor', sup.pid ? ('pid '+sup.pid+' · agent restarts: '+(sup.restarts||0)) : 'not running (development mode)'],
      ['Automatic updates', updText(s.updates)]
    ];
    setHtml('sys', rows.map(function(x){ return '<div><span>'+esc(x[0])+'</span><span title="'+esc(x[1])+'">'+esc(x[1])+'</span></div>'; }).join(''));
    var el=$('logs'), atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
    var changed = setHtml('logs', (s.logs||[]).slice(-200).map(function(l){ var c = l.level==='ERROR'?'e':l.level==='WARN'?'w':''; return '<span class="'+c+'">'+time(l.at)+' '+esc(l.text)+'</span>'; }).join('\\n'));
    if (changed && atBottom) el.scrollTop = el.scrollHeight;
  }
  function updText(u){
    if (!u) return '-';
    if (!u.enabled) return 'turned off';
    if (!u.installed) return 'only on installed PCs';
    if (u.pending) return 'installing '+u.pending+'…';
    var t = 'v'+(u.current||'?');
    if (u.lastError) t += ' · last check failed: '+u.lastError;
    else if (u.lastResult) t += ' · '+u.lastResult;
    if (u.lastCheckAt) t += ' · checked '+time(u.lastCheckAt);
    else t += ' · first check within 6 h';
    return t;
  }
  function renderTop(s){
    $('port').textContent = s.agent.port; $('ver').textContent = s.agent.version; $('uptime').textContent = dur(s.agent.uptimeMs);
    var r = s.renderer || {};
    $('rend').textContent = r.state === 'ready' ? 'Ready' : r.state === 'starting' ? 'Starting' : (r.lastError ? 'Problem' : 'Idle');
    var spoolHeals = s.spooler ? (s.spooler.printers||[]).reduce(function(n,w){return n+w.crashes+w.timeouts;},0) : 0;
    $('heals').textContent = String((r.crashes||0)+(r.timeouts||0)+((s.supervisor&&s.supervisor.restarts)||0)+spoolHeals);
    var down = (s.printers||[]).filter(isDown);
    var dot=$('odot'), txt=$('otext');
    var broken = s.install && s.install.missing && s.install.missing.length;
    if (broken) { dot.className='dot bad'; txt.textContent='Installation damaged · repairing'; }
    else if (r.lastError && r.state !== 'ready' && r.starts > 1) { dot.className='dot bad'; txt.textContent='Renderer problem'; }
    else if (down.length) { dot.className='dot bad'; txt.textContent = down.length+' printer'+(down.length>1?'s':'')+' offline'; }
    else if (!(s.printers||[]).length) { dot.className='dot warn'; txt.textContent='No printers'; }
    else { dot.className='dot ok'; txt.textContent='All printers ready'; }
  }
  function load(){
    if (editing) return;
    api('status').then(function(s){ renderTop(s); renderPrinters(s); renderDirect(s); renderPos(s); renderOrigins(s); renderJobs(s); renderSys(s); })
      .catch(function(){ $('odot').className='dot bad'; $('otext').textContent='Agent not responding'; });
  }
  document.addEventListener('focusin', function(e){ if (e.target.matches('input')) editing = true; });
  document.addEventListener('focusout', function(e){ if (e.target.matches('input')) editing = false; });
  document.addEventListener('change', function(e){
    var sel = e.target.closest('select[data-k]'); if (!sel) return;
    var card = sel.closest('[data-name]'), patch = {};
    patch[sel.dataset.k] = sel.dataset.k === 'paperMm' ? Number(sel.value) : sel.value;
    api('printer', { name: card.dataset.name, patch: patch }).then(function(){ toast('Saved for ' + card.dataset.name); sel.blur(); load(); }).catch(function(err){ toast(err.message); });
  });
  document.addEventListener('click', function(e){
    var b = e.target.closest('button[data-act]'); if (!b) return;
    var act = b.dataset.act, card = b.closest('[data-name]'), name = card && card.dataset.name, key = act + (name || '');
    if (busy[key]) return; busy[key] = true; b.disabled = true;
    var done = function(){ busy[key] = false; b.disabled = false; load(); }, p;
    if (act === 'test') p = api('test', { name: name }).then(function(r){ toast(r.result && r.result.ok ? 'Test page sent to '+name+' ('+(r.result.ms||0)+' ms)' : 'Test failed: '+((r.result&&r.result.message)||'unknown')); });
    else if (act === 'direct-pair') {
      var code = $('direct-code').value.trim();
      if (!/^\\d{8}$/.test(code)) { toast('Enter the 8-digit pairing code.'); done(); return; }
      var server=$('direct-server').value.trim();
      if (!/^https:\\/\\//i.test(server)) { toast('Enter the HTTPS POS server address from Print Settings.'); done(); return; }
      $('direct-code').value = '';
      p = api('direct-pair', { code: code, server: server }).then(function(){ toast('Connected to POS'); });
    }
    else if (act === 'direct-disconnect') {
      if (!confirm('Disconnect direct printing on this PC? Any ticket already printing will finish. Remove or revoke this PC in POS Print Settings as well.')) { done(); return; }
      p = api('direct-disconnect', {}).then(function(){ toast('Direct printing disconnected'); });
    }
    else if (act === 'refresh') p = api('refresh', {}).then(function(){ toast('Printer list refreshed'); });
    else if (act === 'check-updates') p = api('check-updates', {}).then(function(){ toast('Checking for updates… the result appears under System in a minute'); });
    else if (act === 'restart') { if (!confirm('Restart the print agent now? Printing pauses for a few seconds.')) { done(); return; } p = api('restart', {}).then(function(){ toast('Restarting…'); }); }
    else if (act === 'add-net') p = api('network-printer', { action:'add', name:$('np-name').value, ip:$('np-ip').value, port:Number($('np-port').value)||9100, paperMm:Number($('np-paper').value) }).then(function(){ toast('Network printer added'); $('np-name').value=''; $('np-ip').value=''; });
    else if (act === 'remove-net') p = api('network-printer', { action:'remove', name:name }).then(function(){ toast('Removed'); });
    else if (act === 'add-origin') p = api('drawer-origin', { action:'add', origin:$('origin-new').value }).then(function(){ toast('Site allowed'); $('origin-new').value=''; });
    else if (act === 'allow-origin') p = api('drawer-origin', { action:'add', origin:b.dataset.origin }).then(function(){ toast('Site allowed'); });
    else if (act === 'rm-origin') p = api('drawer-origin', { action:'remove', origin:b.dataset.origin }).then(function(){ toast('Site removed'); });
    else { done(); return; }
    p.catch(function(err){ toast(err.message); }).then(done);
  });
  load(); setInterval(load, 2000);
})();
</script>
</body>
</html>`;
}

module.exports = { renderStatusPage };
