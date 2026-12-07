// Lagor — download manager panel on Cloudflare Workers + GitHub Actions
//
// The Worker is the panel (login, lists, settings, download links).
// GitHub Actions does the real downloading, then posts the file to your private
// Telegram storage channel in 19 MB pieces; this Worker streams them back as one file.
//
// Variables (Worker → Settings → Variables and Secrets):
//   BOT_TOKEN   token of your bot (admin of the storage channel)   (Secret)
//   GH_TOKEN    GitHub fine-grained token for the lagor repo         (Secret)
//   GH_REPO     your-github-username/lagor                           (Text)
//   STORE_CHAT  id of your private storage channel (-100…)           (Text)
//
// GitHub repo → Settings → Secrets and variables → Actions:
//   LAGOR_KEY   the key shown in the panel (Account → Setup)

const VERSION = '1.0.0';
const GH_API = 'https://api.github.com';
const SUBREQUEST_BUDGET = 46;          // Cloudflare free plan allows 50 subrequests per request
const DEFAULT_KEEP_HOURS = 12;         // files leave the channel after this (0 = never), changeable in Account → Storage
const NEVER = 4102444800000;           // 2100-01-01: "keep until deleted by hand"
const SESSION_SECONDS = 24 * 3600;     // the panel asks for the password once a day
const START_TIMEOUT = 15 * 60 * 1000;  // GitHub must start a job within this
const HEARTBEAT_TIMEOUT = 4 * 60 * 1000;
const KINDS = ['dl', 'tr', 'yt', 'tw', 'st'];
const ACTIVE = ['starting', 'downloading', 'uploading'];
const KIND_LABEL = { dl: 'Direct link', tr: 'Torrent', yt: 'YouTube', tw: 'Twitter', st: 'Stream' };

const DEFAULT_CFG = {
  dl: { max: 2, threads: 8, speed_mb: 0, auto: true, retries: 3 },
  tr: { max: 3, speed_mb: 0, auto: true, retries: 2, stall_min: 15 },
  yt: { max: 2, speed_mb: 0, auto: true, retries: 2 },
  tw: { max: 2, speed_mb: 0, auto: true, retries: 2 },
  st: { max: 2, speed_mb: 0, frag: 10, auto: true, retries: 2, browser_fallback: true },
};
const CFG_LIMITS = {
  max: { dl: [1, 5], tr: [1, 10], yt: [1, 5], tw: [1, 5], st: [1, 10] },
  threads: [1, 16], speed_mb: [0, 100000], retries: [0, 10], stall_min: [3, 120], frag: [1, 32],
};

const LOGIN_HTML = "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>Lagor - Sign in</title>\n<style>\n*{box-sizing:border-box}\nhtml{color-scheme:dark}\nbody{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;color:#e8ecfa;\nfont:15px/1.5 Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;\nbackground:radial-gradient(900px 500px at 85% -10%,#1c2f7a66,transparent),radial-gradient(700px 400px at -10% 10%,#ffd23f18,transparent),#060c1f}\n.box{width:100%;max-width:380px;margin:16px;padding:32px 28px;border-radius:18px;\nbackground:linear-gradient(180deg,#121f4a,#0d1738);border:1px solid #22356b;box-shadow:0 30px 80px #000a,0 0 0 1px #ffffff06 inset}\n.logo{width:48px;height:48px;border-radius:14px;background:linear-gradient(135deg,#ffd23f,#f5a800);display:grid;place-items:center;margin-bottom:18px;box-shadow:0 8px 30px #ffd23f40}\n.logo svg{width:26px;height:26px;stroke:#0a1230;fill:none;stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round}\nh1{margin:0 0 4px;font-size:24px}\np{margin:0 0 22px;color:#8b99c3}\nlabel{display:block;margin:14px 0 6px;color:#8b99c3;font-size:13px}\ninput{width:100%;padding:12px 14px;background:#08102a;border:1px solid #22356b;border-radius:10px;color:#e8ecfa;font-size:15px;transition:.15s}\ninput:focus{outline:none;border-color:#ffd23f;box-shadow:0 0 0 3px #ffd23f22}\nbutton{width:100%;margin-top:22px;padding:13px;background:linear-gradient(180deg,#ffd23f,#f5b800);color:#0a1230;border:0;border-radius:10px;font-weight:700;font-size:15px;cursor:pointer;transition:.15s}\nbutton:hover{filter:brightness(1.06);transform:translateY(-1px)}\n#err{margin-top:14px;color:#ff6b7a;min-height:20px;font-size:13px}\n</style></head><body>\n<form class=\"box\" id=\"f\">\n<div class=\"logo\"><svg viewBox=\"0 0 24 24\"><path d=\"M12 4v12M6 11l6 6 6-6M5 20h14\"/></svg></div>\n<h1>Lagor</h1><p>Sign in to your download manager</p>\n<label>Username</label><input id=\"u\" autocomplete=\"username\" autofocus>\n<label>Password</label><input id=\"p\" type=\"password\" autocomplete=\"current-password\">\n<button type=\"submit\">Sign in</button>\n<div id=\"err\"></div>\n</form>\n<script>\ndocument.getElementById('f').addEventListener('submit', async function(e){\n  e.preventDefault();\n  var err=document.getElementById('err'); err.textContent='';\n  try{\n    var r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},\n      body:JSON.stringify({username:document.getElementById('u').value,password:document.getElementById('p').value})});\n    var j=await r.json();\n    if(r.ok){location.replace('/');}else{err.textContent=j.error||'Login failed';}\n  }catch(x){err.textContent='Connection error';}\n});\n</script></body></html>\n";
const INDEX_HTML = "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<meta name=\"referrer\" content=\"no-referrer\">\n<title>Lagor</title>\n<style>\n:root{--bg:#060c1f;--card:#101c42;--card2:#14234f;--line:#22356b;--y:#ffd23f;--y2:#f5b800;--t:#e8ecfa;--m:#8b99c3;--red:#ff6b7a;--green:#4fd69c;--blue:#6ea8ff}\n*{box-sizing:border-box}\nhtml{color-scheme:dark}\nbody{margin:0;min-height:100vh;color:var(--t);font:14px/1.5 Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;\nbackground:radial-gradient(1100px 600px at 85% -10%,#1c2f7a55,transparent),radial-gradient(800px 500px at -10% 5%,#ffd23f12,transparent),var(--bg);background-attachment:fixed}\n.hidden{display:none!important}\n.ic{width:15px;height:15px;flex-shrink:0}\nheader.top{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:14px;padding:12px 22px;background:#0a1330cc;backdrop-filter:blur(12px);border-bottom:1px solid var(--line)}\n.brand{display:flex;align-items:center;gap:10px;font-weight:800;font-size:17px}\n.logo{width:34px;height:34px;border-radius:10px;background:linear-gradient(135deg,var(--y),#f5a800);display:grid;place-items:center;box-shadow:0 6px 20px #ffd23f35}\n.logo svg{width:19px;height:19px;stroke:#0a1230;fill:none;stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round}\nnav{display:flex;gap:4px;margin:0 auto;overflow-x:auto}\n.nav{background:transparent;color:var(--m);border:0;padding:8px 16px;border-radius:10px;cursor:pointer;font-size:14px;font-weight:600;white-space:nowrap;transition:.15s}\n.nav:hover{color:var(--t);background:#ffffff0a}\n.nav.on{background:#ffd23f1c;color:var(--y)}\n.chip{padding:5px 12px;border-radius:20px;border:1px solid var(--line);color:var(--m);font-size:12px;white-space:nowrap}\nmain{max-width:1000px;margin:0 auto;padding:22px 18px 60px}\n.btn{display:inline-flex;align-items:center;gap:7px;background:#ffffff0d;color:var(--t);border:1px solid var(--line);padding:9px 15px;border-radius:10px;cursor:pointer;font-weight:600;font-size:13px;transition:.15s;white-space:nowrap}\n.btn:hover:not(:disabled){background:#ffffff18;transform:translateY(-1px)}\n.btn:disabled{opacity:.38;cursor:not-allowed}\n.btn.primary{background:linear-gradient(180deg,var(--y),var(--y2));color:#0a1230;border-color:transparent;box-shadow:0 6px 18px #ffd23f28}\n.btn.primary:hover:not(:disabled){filter:brightness(1.07)}\n.btn.danger{color:var(--red);border-color:#ff6b7a55;background:#ff6b7a10}\n.btn.danger:hover:not(:disabled){background:#ff6b7a26}\n.btn.sm{padding:6px 12px;font-size:12.5px}\n.subbar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:16px}\n.subtabs{display:flex;gap:4px;padding:4px;background:#0b1536;border:1px solid var(--line);border-radius:12px}\n.stab{background:transparent;border:0;color:var(--m);padding:8px 16px;border-radius:9px;cursor:pointer;font-weight:600;font-size:13px;transition:.15s}\n.stab.on{background:var(--card2);color:var(--y);box-shadow:0 2px 10px #0006}\n.cnt{display:inline-block;min-width:20px;padding:0 6px;margin-left:5px;border-radius:10px;background:#ffffff12;font-size:11.5px;text-align:center}\n.toolbar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:14px;padding:10px 12px;background:#0b1536;border:1px solid var(--line);border-radius:12px}\n.toolbar .grp{display:flex;flex-wrap:wrap;gap:6px}\n.toolbar .sp{flex:1}\n.sel-all{display:flex;align-items:center;gap:8px;color:var(--m);font-size:13px;cursor:pointer}\ninput[type=checkbox]{width:17px;height:17px;accent-color:var(--y);cursor:pointer}\nselect,input[type=text],input[type=number],input[type=password],input:not([type]),textarea{background:#08102a;color:var(--t);border:1px solid var(--line);border-radius:10px;padding:9px 12px;font:inherit;transition:.15s}\nselect:focus,input:focus,textarea:focus{outline:none;border-color:var(--y);box-shadow:0 0 0 3px #ffd23f1f}\n.item{display:flex;gap:12px;background:linear-gradient(180deg,var(--card),#0d1839);border:1px solid var(--line);border-left:3px solid var(--line);border-radius:14px;padding:14px 16px;margin-bottom:10px;transition:.15s}\n.item:hover{border-color:#34499a}\n.item.sel{background:linear-gradient(180deg,#1a2a5c,#101d45);box-shadow:0 0 0 1px #ffd23f55 inset}\n.item.s-downloading{border-left-color:var(--y)}.item.s-completed{border-left-color:var(--green)}.item.s-error{border-left-color:var(--red)}.item.s-ready{border-left-color:var(--blue)}\n.item .body{flex:1;min-width:0}\n.item .cb{padding-top:2px}\n.top{display:flex;justify-content:space-between;align-items:center;gap:10px}\n.name{font-weight:650;font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.badge{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;padding:3px 10px;border-radius:20px;background:#ffffff10;color:var(--m);flex-shrink:0}\n.badge.downloading{background:#ffd23f1f;color:var(--y)}.badge.completed{background:#4fd69c1f;color:var(--green)}.badge.error{background:#ff6b7a1f;color:var(--red)}.badge.ready{background:#6ea8ff1f;color:var(--blue)}\n.meta{display:flex;flex-wrap:wrap;gap:4px 18px;margin:7px 0 9px;color:var(--m);font-size:12.5px}\n.meta .pct{margin-left:auto;color:var(--y);font-weight:800}\n.bar{height:8px;background:#060d26;border-radius:8px;overflow:hidden;border:1px solid #1a2a5c}\n.fill{height:100%;border-radius:8px;background:linear-gradient(90deg,var(--y2),var(--y));box-shadow:0 0 12px #ffd23f66;transition:width .8s linear}\n.item.s-completed .fill{background:linear-gradient(90deg,#2fb783,var(--green));box-shadow:0 0 12px #4fd69c55}\n.fill.up{background:linear-gradient(90deg,#3f7ee8,var(--blue));box-shadow:0 0 12px #6ea8ff66}\n.fill.ind{width:100%!important;background:repeating-linear-gradient(45deg,var(--y),var(--y) 10px,var(--y2) 10px,var(--y2) 20px);background-size:28px 28px;animation:mv 1s linear infinite}\n@keyframes mv{to{background-position:28px 0}}\n.err{color:var(--red);font-size:12.5px;margin-top:8px;word-break:break-word}\n.actions{display:flex;gap:7px;flex-wrap:wrap;margin-top:12px}\n.empty{text-align:center;color:var(--m);padding:46px 0;border:1px dashed var(--line);border-radius:14px}\n.card{background:linear-gradient(180deg,var(--card),#0d1839);border:1px solid var(--line);border-radius:14px;padding:20px;margin-bottom:16px;max-width:540px}\n.card h3{margin:0 0 4px;font-size:16px;color:var(--y)}\n.card .hint{color:var(--m);font-size:12.5px;margin:0 0 4px}\n.card label{display:block;margin:15px 0 6px;color:var(--m);font-size:13px}\n.card input:not([type=checkbox]),.card select,.card textarea{width:100%}\n.card .btn{margin-top:18px}\n.chk{display:flex!important;align-items:center;gap:9px;color:var(--t)!important}\n.chk input{width:auto!important}\n.notice{padding:12px 16px;border-radius:12px;margin-bottom:14px;background:#ff6b7a14;border:1px solid #ff6b7a55;color:var(--red)}\n.notice a{color:var(--y);cursor:pointer;text-decoration:underline}\n.modal{position:fixed;inset:0;z-index:20;display:flex;align-items:center;justify-content:center;padding:16px;background:#030818b8;backdrop-filter:blur(6px)}\n.modal .card{width:100%;max-width:580px;margin:0;max-height:92vh;overflow:auto;box-shadow:0 40px 100px #000a;border-top:3px solid var(--y)}\n.row{display:flex;gap:8px}.row>input,.row>textarea{flex:1}.row .btn{margin-top:0!important}\n.btns{display:flex;flex-wrap:wrap;gap:8px;margin-top:18px}.btns .btn{margin-top:0!important}\n.info{margin-top:10px;font-size:13px;color:var(--m);min-height:19px}\n.info.bad{color:var(--red)}\n.pbox{margin-top:12px;padding:12px 14px;border-radius:12px;background:#08102a;border:1px solid var(--line);font-size:13px}\n.pbox b{color:var(--t)}.pbox .k{color:var(--m)}\n.pbox .warn{color:var(--red);font-weight:700;margin-top:6px}\n.seg{display:inline-flex;padding:3px;background:#08102a;border:1px solid var(--line);border-radius:10px;margin-bottom:6px}\n.seg button{background:transparent;border:0;color:var(--m);padding:7px 14px;border-radius:8px;cursor:pointer;font-weight:600;font-size:13px}\n.seg button.on{background:var(--card2);color:var(--y)}\n#toasts{position:fixed;right:16px;bottom:16px;z-index:40;display:flex;flex-direction:column;gap:8px}\n.toast{padding:11px 16px;border-radius:12px;background:#12234f;border:1px solid var(--line);box-shadow:0 10px 30px #0008;animation:in .2s}\n.toast.bad{border-color:#ff6b7a88;color:var(--red)}\n@keyframes in{from{opacity:0;transform:translateY(8px)}}\ntextarea{resize:vertical}\n.crumbs{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-weight:650;font-size:15px}\n.crumbs a{color:var(--y);cursor:pointer;text-decoration:none}.crumbs span{color:var(--m)}\n.name.dir{cursor:pointer;text-decoration:none;color:var(--t)}.name.dir:hover{text-decoration:underline}.name.vis{color:#b388ff}\n.ficon{width:40px;height:40px;border-radius:11px;display:grid;place-items:center;background:#ffffff0d;color:var(--m);flex-shrink:0}\n.ficon.dir{background:#ffd23f1a;color:var(--y)}.ficon .ic{width:20px;height:20px}\n.item.fl{align-items:center}\na.btn{text-decoration:none}\n.bigfree{display:block;padding:9px 12px;border-radius:10px;background:#4fd69c14;border:1px solid #4fd69c44;color:var(--green);font-size:13px;margin-top:12px}\n.bigfree b{color:var(--t)}\n.thumb{width:120px;border-radius:8px;float:left;margin-right:12px}\n.flist{margin-top:10px;display:flex;flex-direction:column;gap:6px}\n.frow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border-radius:10px;background:#08102a;border:1px solid var(--line);font-size:13px}\n.frow .fn{flex:1;min-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.frow .k{color:var(--m);font-size:12px}\n.checks{display:flex;flex-direction:column;gap:6px;margin-top:10px}\n.checks div{font-size:13px}.checks .ok{color:var(--green)}.checks .no{color:var(--red)}\n.keybox{display:flex;gap:8px;margin-top:8px}.keybox input{flex:1;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px}\n.keybox .btn{margin-top:0!important}\nol.steps{margin:8px 0 0;padding-left:20px;color:var(--m);font-size:12.5px}ol.steps li{margin:3px 0}ol.steps b{color:var(--t)}\n@media(max-width:640px){header.top{flex-wrap:wrap;padding:10px 12px}nav{order:3;width:100%;margin:0}.chip{display:none}.item{padding:12px}main{padding:16px 10px 60px}}\n</style></head><body>\n\n<header class=\"top\">\n  <div class=\"brand\"><div class=\"logo\"><svg viewBox=\"0 0 24 24\"><path d=\"M12 4v12M6 11l6 6 6-6M5 20h14\"/></svg></div>Lagor</div>\n  <nav>\n    <button class=\"nav on\" data-page=\"dl\">Direct Links</button>\n    <button class=\"nav\" data-page=\"tr\">Torrents</button>\n    <button class=\"nav\" data-page=\"yt\">YouTube</button>\n    <button class=\"nav\" data-page=\"tw\">Twitter</button>\n    <button class=\"nav\" data-page=\"st\">Stream</button>\n    <button class=\"nav\" data-page=\"fl\">Files</button>\n    <button class=\"nav\" data-page=\"acc\">Account</button>\n  </nav>\n  <span class=\"chip\" id=\"storeChip\">Storage: -</span>\n  <button class=\"btn sm\" id=\"btnLogout\">Logout</button>\n</header>\n\n<main>\n  <div class=\"notice hidden\" id=\"setupNotice\">Lagor is not set up yet. Open <a data-goto=\"acc\">Account \u2192 Setup</a> and finish the steps.</div>\n  <section class=\"page\" id=\"page-dl\" data-kind=\"dl\"></section>\n  <section class=\"page hidden\" id=\"page-tr\" data-kind=\"tr\"></section>\n  <section class=\"page hidden\" id=\"page-yt\" data-kind=\"yt\"></section>\n  <section class=\"page hidden\" id=\"page-tw\" data-kind=\"tw\"></section>\n  <section class=\"page hidden\" id=\"page-st\" data-kind=\"st\"></section>\n  <section class=\"page hidden\" id=\"page-fl\">\n    <div class=\"subbar\"><div class=\"crumbs\" id=\"flCrumbs\"></div><span class=\"chip\" id=\"flTotal\"></span></div>\n    <div class=\"toolbar\">\n      <button class=\"btn sm\" id=\"flUp\">Up</button>\n      <button class=\"btn sm hidden\" id=\"flRestore\">Restore hidden</button>\n      <span class=\"sp\"></span>\n      <select id=\"flSort\" title=\"Sort\"><option value=\"new\">Newest first</option><option value=\"old\">Oldest first</option><option value=\"name\">Name A-Z</option><option value=\"size\">Largest first</option><option value=\"exp\">Expiring first</option></select>\n      <button class=\"btn sm\" data-fa=\"hideall\">Remove all from list</button>\n      <button class=\"btn sm danger\" data-fa=\"delall\">Delete all from server</button>\n    </div>\n    <div id=\"fl-list\"></div>\n    <p class=\"hint\" style=\"color:var(--m);font-size:12.5px;margin-top:14px\"><span id=\"flKeep\"></span> You can change this in Account \u2192 Storage. For files bigger than about 850 MB, if the browser download stops, press Resume (or use a download manager like ADM / IDM): the link supports resuming.</p>\n  </section>\n  <section class=\"page hidden\" id=\"page-acc\">\n    <div class=\"card\"><h3>Account</h3><p class=\"hint\">Change the panel username or password. Changing the password signs out every other device.</p>\n      <label>Username</label><input id=\"aUser\" autocomplete=\"off\">\n      <label>Current password</label><input id=\"aCur\" type=\"password\" autocomplete=\"off\">\n      <label>New password (leave empty to keep)</label><input id=\"aNew\" type=\"password\" autocomplete=\"off\">\n      <button class=\"btn primary\" id=\"btnSaveAcc\">Save account</button>\n    </div>\n    <div class=\"card\"><h3>Storage</h3><p class=\"hint\">How long downloaded files stay in your Telegram channel. When the time is up they are deleted from the channel automatically. <b>0 = keep them until you delete them yourself</b> (Files tab \u2192 Delete from server). The new time also applies to files that are already stored.</p>\n      <label>Delete files after (hours, 0 = never)</label><input type=\"number\" id=\"keepHours\" min=\"0\" max=\"8760\" step=\"1\">\n      <button class=\"btn primary\" id=\"btnSaveKeep\">Save</button>\n    </div>\n    <div class=\"card\"><h3>Setup</h3><p class=\"hint\">Connects the panel to GitHub (which downloads) and to your Telegram channel (which stores the files).</p>\n      <div class=\"checks\" id=\"setupChecks\"><div style=\"color:var(--m)\">Checking...</div></div>\n      <label>LAGOR_KEY (add it as a secret in your GitHub repo)</label>\n      <div class=\"keybox\"><input id=\"setupKey\" readonly><button class=\"btn sm\" id=\"btnCopyKey\">Copy</button></div>\n      <ol class=\"steps\">\n        <li>Press <b>Install / update GitHub files</b></li>\n        <li>In GitHub open your repo \u2192 <b>Settings</b> \u2192 <b>Secrets and variables</b> \u2192 <b>Actions</b> \u2192 <b>New repository secret</b></li>\n        <li>Name: <b>LAGOR_KEY</b>, Secret: the key above, then <b>Add secret</b></li>\n        <li>Press <b>Test runner</b>: after about 30 seconds it should say the runner works</li>\n      </ol>\n      <div class=\"btns\">\n        <button class=\"btn primary\" id=\"btnInstall\">Install / update GitHub files</button>\n        <button class=\"btn\" id=\"btnTest\">Test runner</button>\n        <button class=\"btn\" id=\"btnRecheck\">Check again</button>\n        <button class=\"btn danger\" id=\"btnNewKey\">New key</button>\n      </div>\n      <div class=\"info\" id=\"setupInfo\"></div>\n    </div>\n  </section>\n</main>\n\n<!-- direct link dialog -->\n<div class=\"modal hidden\" id=\"dlg-dl\"><div class=\"card\">\n  <h3>Add direct download</h3>\n  <label>Direct link</label>\n  <input id=\"dlUrl\" placeholder=\"https://example.com/file.mp4\">\n  <label>File name (you can edit it before downloading)</label>\n  <input id=\"dlName\" placeholder=\"test.mp4  (leave empty to detect automatically)\">\n  <div class=\"bigfree\">Saved to your Telegram channel \u00b7 <span class=\"keep\"></span></div>\n  <div class=\"info\" id=\"dlInfo\"></div>\n  <div class=\"btns\">\n    <button class=\"btn\" id=\"dlAddList\">Add to list</button>\n    <button class=\"btn primary\" id=\"dlAddStart\">Add &amp; Start now</button>\n    <button class=\"btn\" id=\"dlCancel\">Cancel</button>\n  </div>\n</div></div>\n\n<!-- torrent dialog -->\n<div class=\"modal hidden\" id=\"dlg-tr\"><div class=\"card\">\n  <h3>Add torrent</h3>\n  <div class=\"seg\"><button class=\"on\" data-mode=\"magnet\">Magnet link</button><button data-mode=\"file\">Torrent file</button></div>\n  <div id=\"trMagnetBox\"><label>Magnet link</label><textarea id=\"trMagnet\" rows=\"3\" style=\"width:100%\" placeholder=\"magnet:?xt=urn:btih:...\"></textarea></div>\n  <div id=\"trFileBox\" class=\"hidden\"><label>.torrent file</label><input type=\"file\" id=\"trFile\" accept=\".torrent,application/x-bittorrent\"></div>\n  <div class=\"bigfree\">Every file of the torrent is saved to your Telegram channel \u00b7 <span class=\"keep\"></span></div>\n  <div id=\"trInfo\" class=\"info\"></div>\n  <div class=\"btns\">\n    <button class=\"btn\" id=\"trAddList\">Add to list</button>\n    <button class=\"btn primary\" id=\"trAddStart\">Add &amp; Start now</button>\n    <button class=\"btn\" id=\"trCancel\">Cancel</button>\n  </div>\n</div></div>\n\n<!-- YouTube / Twitter dialog -->\n<div class=\"modal hidden\" id=\"dlg-m\"><div class=\"card\">\n  <h3 id=\"mTitle\">Add video</h3>\n  <label>Video link</label>\n  <div class=\"row\"><input id=\"mUrl\" placeholder=\"https://...\"><button class=\"btn\" id=\"mCheck\">Check</button></div>\n  <div id=\"mStage\" class=\"info\"></div>\n  <div id=\"mPreview\" class=\"pbox hidden\"></div>\n  <div id=\"mOpts\" class=\"hidden\">\n    <label>File name (without extension, you can edit it)</label><input id=\"mName\">\n    <label>Type</label>\n    <div class=\"seg\" id=\"mType\"><button class=\"on\" data-t=\"video\">Video</button><button data-t=\"audio\">Audio only</button></div>\n    <div id=\"mVideoBox\">\n      <label>Video quality</label><select id=\"mVq\"></select>\n      <label>Audio quality</label><select id=\"mAq\"></select>\n      <label>Container</label><select id=\"mCont\"><option value=\"mp4\">MP4</option><option value=\"mkv\">MKV</option></select>\n    </div>\n    <div id=\"mAudioBox\" class=\"hidden\">\n      <label>Audio quality</label><select id=\"mAq2\"></select>\n      <label>Convert to</label><select id=\"mConv\"><option value=\"mp3\">MP3</option><option value=\"m4a\">M4A (AAC)</option><option value=\"best\">Keep original codec</option></select>\n    </div>\n  </div>\n  <div class=\"bigfree\">Saved to your Telegram channel \u00b7 <span class=\"keep\"></span></div>\n  <div id=\"mSize\" class=\"info\"></div>\n  <div id=\"mInfo\" class=\"info\"></div>\n  <div class=\"btns\">\n    <button class=\"btn\" id=\"mAddList\" disabled>Add to list</button>\n    <button class=\"btn primary\" id=\"mAddStart\" disabled>Add &amp; Start now</button>\n    <button class=\"btn\" id=\"mCancel\">Cancel</button>\n  </div>\n</div></div>\n\n<!-- Stream dialog -->\n<div class=\"modal hidden\" id=\"dlg-s\"><div class=\"card\" style=\"max-width:660px\">\n  <h3>Add stream</h3>\n  <p class=\"hint\">For sites that stream the video without a download button. Lagor opens the page in a hidden browser on GitHub, finds the video streams and downloads the one you pick. Analyzing takes 1 to 2 minutes.</p>\n  <div class=\"seg\" id=\"sMode\"><button class=\"on\" data-m=\"page\">Page link</button><button data-m=\"direct\">Direct stream link</button></div>\n  <label id=\"sUrlLabel\">Page that contains the video</label>\n  <div class=\"row\"><input id=\"sUrl\" placeholder=\"https://...\"><button class=\"btn\" id=\"sAnalyze\">Analyze</button></div>\n  <div id=\"sDirectBox\" class=\"hidden\">\n    <label>Referer (optional)</label><input id=\"sRef\" placeholder=\"https://site.com/\">\n    <label>File name (optional)</label><input id=\"sName\" placeholder=\"movie.mp4\">\n  </div>\n  <label>Folder in Files (optional)</label><input id=\"sSub\" placeholder=\"e.g. Movies\">\n  <div id=\"sStage\" class=\"info\"></div>\n  <div id=\"sResults\"></div>\n  <div id=\"sInfo\" class=\"info\"></div>\n  <div class=\"btns hidden\" id=\"sDirectBtns\">\n    <button class=\"btn\" id=\"sAddList\">Add to list</button>\n    <button class=\"btn primary\" id=\"sAddStart\">Add &amp; Start now</button>\n  </div>\n  <div class=\"btns\"><button class=\"btn\" id=\"sCancel\">Close</button></div>\n</div></div>\n\n<div id=\"toasts\"></div>\n\n<script>\nconst $=(s,r)=>(r||document).querySelector(s), $$=(s,r)=>[...(r||document).querySelectorAll(s)];\nconst esc=s=>String(s==null?'':s).replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));\nfunction fmtB(n){if(!n||n<1)return '0 B';const u=['B','KB','MB','GB','TB'];const i=Math.min(4,Math.floor(Math.log(n)/Math.log(1024)));return (n/Math.pow(1024,i)).toFixed(i?2:0)+' '+u[i];}\nfunction fmtT(s){s=Math.round(s);if(s<60)return s+'s';if(s<3600)return Math.floor(s/60)+'m '+(s%60)+'s';if(s<86400)return Math.floor(s/3600)+'h '+Math.floor(s%3600/60)+'m';return Math.floor(s/86400)+'d';}\nconst NEVER_MS=4102444800000;\nfunction expText(exp){return exp>=NEVER_MS-1000?'kept until you delete it':'expires in '+fmtLeft(exp-Date.now());}\nfunction fmtLeft(ms){if(ms<=0)return 'expired';if(ms>86400000*3)return Math.floor(ms/86400000)+'d '+Math.floor(ms%86400000/3600000)+'h';const m=Math.floor(ms/60000);return m<60?m+'m':Math.floor(m/60)+'h '+(m%60)+'m';}\nfunction fmtD(s){s=Math.round(s);const h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;return (h?h+':'+String(m).padStart(2,'0'):m)+':'+String(x).padStart(2,'0');}\nfunction toast(msg,bad){const t=document.createElement('div');t.className='toast'+(bad?' bad':'');t.textContent=msg;$('#toasts').appendChild(t);setTimeout(()=>t.remove(),3600);}\nasync function api(path,body){\n  const r=await fetch(path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json','X-Lagor':'1'},body:body===undefined?undefined:JSON.stringify(body)});\n  if(r.status===401){location='/login';throw new Error('Unauthorized');}\n  const j=await r.json().catch(()=>({}));\n  if(!r.ok)throw new Error(j.error||'Request failed');\n  return j;\n}\nasync function copyText(t,okMsg){try{await navigator.clipboard.writeText(t);toast(okMsg||'Copied');}catch(x){prompt('Copy this:',t);}}\nconst ICON={play:'<path d=\"M7 4l13 8-13 8z\"/>',pause:'<path d=\"M7 4v16M17 4v16\"/>',trash:'<path d=\"M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14\"/>',retry:'<path d=\"M3 12a9 9 0 1 0 3-6.7M3 4v5h5\"/>',plus:'<path d=\"M12 5v14M5 12h14\"/>',clear:'<path d=\"M4 7h16M10 11v6M14 11v6M5 7l1 13h12l1-13M9 7V4h6v3\"/>',folder:'<path d=\"M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z\"/>',file:'<path d=\"M6 3h8l5 5v13H6zM14 3v5h5\"/>',down:'<path d=\"M12 4v11M7 11l5 5 5-5M5 20h14\"/>',link:'<path d=\"M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1\"/>',up:'<path d=\"M12 19V5M6 11l6-6 6 6\"/>',open:'<path d=\"M5 12h14M13 6l6 6-6 6\"/>'};\nconst ic=n=>'<svg class=\"ic\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.2\" stroke-linecap=\"round\" stroke-linejoin=\"round\">'+ICON[n]+'</svg>';\n\nlet S={downloads:[],torrents:[],yt:[],tw:[],stream:[],cfg:{},files_count:0,files_size:0,keep_hours:12,configured:true},loaded=false;\nconst sel={dl:new Set(),tr:new Set(),yt:new Set(),tw:new Set(),st:new Set()};\nconst listOf=k=>k==='dl'?S.downloads:k==='tr'?S.torrents:k==='st'?S.stream:(S[k]||[]);\nconst LABEL={ready:'Ready',queued:'Queued',starting:'Starting',downloading:'Downloading',uploading:'Uploading',paused:'Paused',error:'Error',completed:'Completed'};\nconst ACTIVE=['starting','downloading','uploading'];\nconst visual=st=>ACTIVE.includes(st)?'downloading':st;\n\n// ---------- page skeletons\nconst autoFields=(k)=>`<label class=\"chk\"><input type=\"checkbox\" data-c=\"auto\"> Auto resume (start a failed download again automatically)</label>\n  <label>Auto resume attempts (0 - 10)</label><input type=\"number\" data-c=\"retries\" min=\"0\" max=\"10\">`;\nconst SETTINGS={\ndl:`<div class=\"card\"><h3>Download settings</h3><p class=\"hint\">Applies to direct-link downloads.</p>\n  <label>Simultaneous downloads (1 - 5)</label><input type=\"number\" data-c=\"max\" min=\"1\" max=\"5\">\n  <label>Threads per download (1 - 16)</label><input type=\"number\" data-c=\"threads\" min=\"1\" max=\"16\">\n  <label>Speed limit per download in MB/s (0 = Max, unlimited)</label><input type=\"number\" data-c=\"speed_mb\" min=\"0\" step=\"0.1\">\n  ${autoFields('dl')}\n  <button class=\"btn primary\" data-save=\"dl\">Save settings</button></div>`,\ntr:`<div class=\"card\"><h3>Torrent settings</h3><p class=\"hint\">Applies to the torrent list. Seeding stops as soon as a torrent is complete.</p>\n  <label>Simultaneous torrents (1 - 10)</label><input type=\"number\" data-c=\"max\" min=\"1\" max=\"10\">\n  <label>Download speed limit in MB/s (0 = Max, unlimited)</label><input type=\"number\" data-c=\"speed_mb\" min=\"0\" step=\"0.1\">\n  <label>Give up when nothing downloads for (minutes, 3 - 120)</label><input type=\"number\" data-c=\"stall_min\" min=\"3\" max=\"120\">\n  ${autoFields('tr')}\n  <button class=\"btn primary\" data-save=\"tr\">Save settings</button></div>`,\nst:`<div class=\"card\"><h3>Stream settings</h3><p class=\"hint\">Applies to the Stream tab.</p>\n  <label>Simultaneous downloads (1 - 10)</label><input type=\"number\" data-c=\"max\" min=\"1\" max=\"10\">\n  <label>Speed limit per download in MB/s (0 = Max, unlimited)</label><input type=\"number\" data-c=\"speed_mb\" min=\"0\" step=\"0.1\">\n  <label>Parallel connections per stream (1 - 32)</label><input type=\"number\" data-c=\"frag\" min=\"1\" max=\"32\">\n  <label class=\"chk\"><input type=\"checkbox\" data-c=\"browser_fallback\"> When the site blocks the downloader, download with the hidden browser instead</label>\n  ${autoFields('st')}\n  <button class=\"btn primary\" data-save=\"st\">Save settings</button></div>\n  <div class=\"card\"><h3>Engine</h3><p class=\"hint\">Videos are found with yt-dlp and a hidden Chrome browser on the GitHub runner. yt-dlp is installed fresh on every run, so it is always the newest version.</p></div>`};\nconst MSET=k=>`<div class=\"card\"><h3>${k==='yt'?'YouTube':'Twitter / X'} settings</h3><p class=\"hint\">Applies to this tab only.</p>\n  <label>Simultaneous downloads (1 - 5)</label><input type=\"number\" data-c=\"max\" min=\"1\" max=\"5\">\n  <label>Speed limit per download in MB/s (0 = Max, unlimited)</label><input type=\"number\" data-c=\"speed_mb\" min=\"0\" step=\"0.1\">\n  ${autoFields(k)}\n  <button class=\"btn primary\" data-save=\"${k}\">Save settings</button></div>\n  <div class=\"card\"><h3>Engine</h3><p class=\"hint\">yt-dlp downloads the videos, ffmpeg merges video and audio, Deno solves YouTube's player code. They are installed fresh on every GitHub run, so they are always the newest version.</p></div>\n  <div class=\"card\"><h3>Cookies (optional)</h3><p class=\"hint\">Needed when YouTube says \"Sign in to confirm you're not a bot\" (common on GitHub servers), or for age-restricted tweets/videos. Export <b>cookies.txt</b> (Netscape format) from a logged-in browser with a \"cookies.txt\" extension, then choose the file or paste its text. You can add youtube.com and x.com one after the other: new cookies are merged with the saved ones. Stored in your Worker only.</p>\n  <label>cookies.txt file</label><input type=\"file\" id=\"${k}CookieFile\" accept=\".txt,text/plain\">\n  <label>or paste the text</label><textarea id=\"${k}Cookies\" rows=\"4\" style=\"width:100%\" placeholder=\"# Netscape HTTP Cookie File\"></textarea>\n  <div class=\"btns\"><button class=\"btn primary\" data-ck=\"save\">Save cookies</button><button class=\"btn danger\" data-ck=\"clear\">Remove cookies</button></div>\n  <div class=\"info\" id=\"${k}CookieSt\"></div></div>`;\nSETTINGS.yt=MSET('yt');SETTINGS.tw=MSET('tw');\nfunction sortSel(id){return '<select id=\"'+id+'\" title=\"Sort by time\"><option value=\"new\">Newest first</option><option value=\"old\">Oldest first</option></select>';}\nfunction pageHtml(k){\n  return `<div class=\"subbar\"><div class=\"subtabs\">\n    <button class=\"stab on\" data-pane=\"active\">Downloading<span class=\"cnt\" id=\"${k}-cA\">0</span></button>\n    <button class=\"stab\" data-pane=\"done\">Completed<span class=\"cnt\" id=\"${k}-cD\">0</span></button>\n    <button class=\"stab\" data-pane=\"settings\">Settings</button></div>\n    <button class=\"btn primary\" data-open=\"${k}\">${ic('plus')}${{dl:'Add download',tr:'Add torrent',yt:'Add video',tw:'Add video',st:'Add stream'}[k]}</button></div>\n  <div class=\"pane\" data-pane=\"active\">\n    <div class=\"toolbar\">\n      <label class=\"sel-all\"><input type=\"checkbox\" class=\"selall\"><span id=\"${k}-selcount\">0 selected</span></label>\n      <div class=\"grp\">\n        <button class=\"btn sm\" data-bulk=\"start\" data-scope=\"selected\">${ic('play')}Start selected</button>\n        <button class=\"btn sm\" data-bulk=\"pause\" data-scope=\"selected\">${ic('pause')}Pause selected</button>\n        <button class=\"btn sm\" data-bulk=\"restart\" data-scope=\"selected\">${ic('retry')}Restart selected</button>\n        <button class=\"btn sm danger\" data-bulk=\"remove\" data-scope=\"selected\">${ic('trash')}Remove selected</button>\n      </div><span class=\"sp\"></span>\n      <div class=\"grp\">\n        <button class=\"btn sm\" data-bulk=\"pause\" data-scope=\"all\">${ic('pause')}Pause all</button>\n        <button class=\"btn sm\" data-bulk=\"start\" data-scope=\"all\">${ic('play')}Resume all</button>\n        <button class=\"btn sm danger\" data-bulk=\"remove\" data-scope=\"all\">${ic('trash')}Remove all</button>\n      </div>${sortSel(k+'-sortA')}\n    </div>\n    <div id=\"${k}-list-active\"></div>\n  </div>\n  <div class=\"pane hidden\" data-pane=\"done\">\n    <div class=\"toolbar\"><div class=\"grp\">\n      <button class=\"btn sm\" data-bulk=\"clear\" data-scope=\"all\">${ic('clear')}Remove all from list</button>\n      <button class=\"btn sm danger\" data-bulk=\"delete\" data-scope=\"all\">${ic('trash')}Delete all from server</button>\n    </div><span class=\"sp\"></span>${sortSel(k+'-sortD')}</div>\n    <div id=\"${k}-list-done\"></div>\n  </div>\n  <div class=\"pane hidden\" data-pane=\"settings\">${SETTINGS[k]}</div>`;\n}\nfunction lsGet(k){try{return localStorage.getItem(k);}catch(e){return null;}}\nfunction lsSet(k,v){try{localStorage.setItem(k,v);}catch(e){}}\n['dl','tr','yt','tw','st'].forEach(k=>{$('#page-'+k).innerHTML=pageHtml(k);\n  [['A','active'],['D','done']].forEach(([s,n])=>{const el=$('#'+k+'-sort'+s),v=lsGet('sort_'+k+n);if(v)el.value=v;el.onchange=()=>{lsSet('sort_'+k+n,el.value);render();};});});\n\n// ---------- items\nfunction B(act,label,icon,cls,confirmMsg){return '<button class=\"btn sm '+(cls||'')+'\" data-act=\"'+act+'\"'+(confirmMsg?' data-confirm=\"'+esc(confirmMsg)+'\"':'')+'>'+ic(icon)+label+'</button>';}\nfunction bar(p,ind,cls){return '<div class=\"bar\"><div class=\"fill'+(ind?' ind':'')+(cls?' '+cls:'')+'\" style=\"width:'+p+'%\"></div></div>';}\nfunction itemActive(k,d){\n  const st=d.status,known=d.total>0,hasP=d.pct!=null,p=hasP?Math.min(100,d.pct):(known?Math.min(100,d.downloaded/d.total*100):0);\n  const rm=B('remove','Remove','trash','danger','Remove this item?');\n  let btn;\n  if(ACTIVE.includes(st)||st==='queued')btn=B('pause','Pause','pause')+rm;\n  else if(st==='ready')btn=B('start','Start','play','primary')+rm;\n  else if(st==='paused')btn=B('resume','Resume','play','primary')+rm;\n  else btn=B('resume','Resume','play','primary')+B('retry','Retry','retry')+rm;\n  const running=st==='downloading'||st==='uploading';\n  const eta=running&&d.eta>=0?fmtT(d.eta):'-';\n  let meta;\n  if(st==='starting')meta='<span>'+esc(d.phase)+'</span>';\n  else if(running&&!known&&!hasP)meta='<span>'+esc(d.phase||'Working...')+'</span>'+(d.downloaded?'<span>'+fmtB(d.downloaded)+'</span>':'')+(d.peers!=null?'<span>Peers: '+d.peers+'</span>':'');\n  else meta=(d.phase?'<span>'+esc(d.phase)+'</span>':'')+'<span>'+fmtB(d.downloaded)+(known?' / '+fmtB(d.total):'')+'</span><span>Speed: '+(running?fmtB(d.speed)+'/s':'-')+'</span><span>ETA: '+eta+'</span>'+(d.peers!=null?'<span>Peers: '+d.peers+'</span>':'')+'<span class=\"pct\">'+((known||hasP)?p.toFixed(1)+'%':'?')+'</span>';\n  const chk=sel[k].has(d.id);\n  const ind=st==='starting'||(running&&!known&&!hasP);\n  return '<div class=\"item s-'+visual(st)+(chk?' sel':'')+'\" data-id=\"'+d.id+'\"><div class=\"cb\"><input type=\"checkbox\" class=\"selit\"'+(chk?' checked':'')+'></div><div class=\"body\">'\n   +'<div class=\"top\"><div class=\"name\" title=\"'+esc(d.filename)+'\">'+esc(d.filename)+'</div><span class=\"badge '+visual(st)+'\">'+LABEL[st]+'</span></div>'\n   +'<div class=\"meta\">'+meta+'</div>'+bar(ind?100:p,ind,st==='uploading'?'up':'')\n   +(d.error?'<div class=\"err\">'+esc(d.error)+'</div>':'')+'<div class=\"actions\">'+btn+'</div></div></div>';\n}\nfunction fileRow(f){\n  return '<div class=\"frow\"><span class=\"fn\" title=\"'+esc(f.rel)+'\">'+esc(f.name)+'</span><span class=\"k\">'+fmtB(f.size)+' \u00b7 '+expText(f.exp)+'</span>'\n    +'<a class=\"btn sm primary\" href=\"'+esc(f.link)+'\" download data-visit=\"'+esc(f.rel)+'\">'+ic('down')+'Download</a>'\n    +'<button class=\"btn sm\" data-copy=\"'+esc(f.link)+'\">'+ic('link')+'Copy link</button></div>';\n}\nfunction itemDone(k,d){\n  const files=d.files||[];\n  let fl='';\n  if(files.length===1)fl='<div class=\"flist\">'+fileRow(files[0])+'</div>';\n  else if(files.length>1){\n    const folder=files[0].rel.includes('/')?files[0].rel.split('/').slice(0,-1).join('/'):'';\n    fl='<div class=\"flist\">'+files.slice(0,5).map(fileRow).join('')+(files.length>5?'<div class=\"k\" style=\"color:var(--m);font-size:12.5px\">+ '+(files.length-5)+' more file(s)</div>':'')+'</div>'\n      +'<div class=\"actions\"><button class=\"btn sm\" data-fp=\"'+esc(folder)+'\">'+ic('folder')+'Open in Files ('+files.length+' files)</button></div>';\n  }\n  return '<div class=\"item s-completed\" data-id=\"'+d.id+'\"><div class=\"body\"><div class=\"top\"><div class=\"name\" title=\"'+esc(d.filename)+'\">'+esc(d.filename)+'</div><span class=\"badge completed\">Completed</span></div>'\n   +'<div class=\"meta\"><span>'+fmtB(d.total)+'</span><span>'+new Date(d.completed).toLocaleString()+'</span><span class=\"pct\">100%</span></div>'+bar(100)\n   +(d.error?'<div class=\"err\">'+esc(d.error)+'</div>':'')+fl\n   +'<div class=\"actions\">'+B('remove','Remove from list','clear')+B('delete','Delete from server','trash','danger','Delete this from your Telegram channel permanently?')+'</div></div></div>';\n}\nfunction put(id,html){const el=document.getElementById(id);if(el._h!==html){el._h=html;el.innerHTML=html;}}\nfunction sortList(list,key,dir){return list.slice().sort((a,b)=>dir==='old'?a[key]-b[key]:b[key]-a[key]);}\nfunction renderKind(k){\n  const all=listOf(k),act=all.filter(d=>d.status!=='completed'),done=all.filter(d=>d.status==='completed');\n  const ids=new Set(act.map(d=>d.id));sel[k].forEach(i=>{if(!ids.has(i))sel[k].delete(i);});\n  $('#'+k+'-cA').textContent=act.length;$('#'+k+'-cD').textContent=done.length;\n  put(k+'-list-active',act.length?sortList(act,'created',$('#'+k+'-sortA').value).map(d=>itemActive(k,d)).join(''):'<div class=\"empty\">No active downloads</div>');\n  put(k+'-list-done',done.length?sortList(done,'completed',$('#'+k+'-sortD').value).map(d=>itemDone(k,d)).join(''):'<div class=\"empty\">Nothing completed yet</div>');\n  const n=sel[k].size,page=$('#page-'+k);\n  $('#'+k+'-selcount').textContent=n+' selected';\n  $$('[data-scope=selected]',page).forEach(b=>b.disabled=n===0);\n  const sa=$('.selall',page);sa.checked=act.length>0&&n===act.length;\n}\nfunction fillSettings(){\n  ['dl','tr','yt','tw','st'].forEach(k=>{const c=(S.cfg||{})[k];if(!c)return;\n    $$('[data-c]',$('#page-'+k)).forEach(el=>{const v=c[el.dataset.c];if(el.type==='checkbox')el.checked=!!v;else el.value=v==null?'':v;});});\n}\nfunction render(){\n  ['dl','tr','yt','tw','st'].forEach(renderKind);\n  $('#storeChip').textContent='Storage: '+S.files_count+' file(s) \u00b7 '+fmtB(S.files_size);\n  const kh=S.keep_hours;\n  $$('.keep').forEach(e=>e.textContent=kh?'deleted automatically after '+kh+' hour'+(kh>1?'s':''):'kept until you delete it');\n  $('#flKeep').textContent=kh?'Files stay in your Telegram storage channel for '+kh+' hour'+(kh>1?'s':'')+', then they are deleted automatically.':'Files stay in your Telegram storage channel until you delete them here.';\n  $('#setupNotice').classList.toggle('hidden',!!S.configured);\n  ['yt','tw'].forEach(k=>{const e=$('#'+k+'CookieSt');if(e)e.textContent=S.cookies_set?'Saved: '+(S.cookies_info||'cookies file'):'No cookies saved.';});\n  if(!loaded&&S.cfg&&S.cfg.dl){loaded=true;fillSettings();$('#aUser').value=S.username||'';$('#keepHours').value=S.keep_hours;}\n}\nlet busy=false;\nasync function refresh(){if(busy)return;busy=true;try{S=await api('/api/state');render();}catch(e){}finally{busy=false;}}\nsetInterval(()=>{if(!document.hidden)refresh();},2000);refresh();\ndocument.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh();});\n\n// ---------- navigation and list actions\ndocument.addEventListener('click',async e=>{\n  const nav=e.target.closest('.nav');\n  if(nav){location.hash=nav.dataset.page==='fl'?'#files':'#'+nav.dataset.page;return;}\n  const go=e.target.closest('[data-goto]');if(go){location.hash='#'+go.dataset.goto;return;}\n  const st=e.target.closest('.stab');\n  if(st){const pg=st.closest('.page');$$('.stab',pg).forEach(x=>x.classList.toggle('on',x===st));$$('.pane',pg).forEach(p=>p.classList.toggle('hidden',p.dataset.pane!==st.dataset.pane));return;}\n  const op=e.target.closest('[data-open]');\n  if(op){const o=op.dataset.open;o==='dl'?openDl():o==='tr'?openTr():o==='st'?openStream():openMedia(o);return;}\n  const cp=e.target.closest('[data-copy]');if(cp){copyText(location.origin+cp.dataset.copy,'Direct link copied');return;}\n  const vi=e.target.closest('[data-visit]');if(vi){api('/api/files/visit',{path:vi.dataset.visit}).catch(()=>{});return;}\n  const fp=e.target.closest('[data-fp]');if(fp){if(e.ctrlKey||e.metaKey||e.shiftKey)return;e.preventDefault();openFolder(fp.dataset.fp);return;}\n  const fa=e.target.closest('[data-fa]');if(fa){fileAction(fa);return;}\n  const sv=e.target.closest('[data-save]');if(sv){saveSettings(sv.dataset.save);return;}\n  const b=e.target.closest('button[data-act],button[data-bulk]');\n  if(!b)return;\n  const pg=b.closest('.page'),k=pg.dataset.kind;\n  try{\n    if(b.dataset.bulk){\n      const a=b.dataset.bulk,scope=b.dataset.scope,n=sel[k].size;\n      const msgs={restart:'Restart '+n+' selected item(s)? They start again from zero.',remove:scope==='all'?'Remove ALL active items?':'Remove '+n+' selected item(s)?',delete:'Delete ALL completed items from your Telegram channel permanently?',clear:'Remove all completed items from the list? (files stay in the channel until they expire)'};\n      if(msgs[a]&&!confirm(msgs[a]))return;\n      await api('/api/bulk',{kind:k,action:a,scope:scope,ids:[...sel[k]]});\n      if(a==='remove'||a==='clear'||a==='delete')sel[k].clear();\n    }else{\n      if(b.dataset.confirm&&!confirm(b.dataset.confirm))return;\n      const id=b.closest('.item').dataset.id;\n      await api('/api/job/'+id+'/'+b.dataset.act,{});\n      if(['start','resume','retry'].includes(b.dataset.act))toast('Sent to GitHub');\n    }\n    refresh();\n  }catch(x){toast(x.message,true);}\n});\ndocument.addEventListener('change',e=>{\n  const pg=e.target.closest('.page');if(!pg||!pg.dataset.kind)return;const k=pg.dataset.kind;\n  if(e.target.classList.contains('selit')){const id=e.target.closest('.item').dataset.id;e.target.checked?sel[k].add(id):sel[k].delete(id);e.target.closest('.item').classList.toggle('sel',e.target.checked);renderKind(k);}\n  if(e.target.classList.contains('selall')){const all=listOf(k).filter(d=>d.status!=='completed');sel[k].clear();if(e.target.checked)all.forEach(d=>sel[k].add(d.id));renderKind(k);}\n});\nasync function saveSettings(k){\n  const body={};\n  $$('[data-c]',$('#page-'+k)).forEach(el=>{body[el.dataset.c]=el.type==='checkbox'?el.checked:el.value;});\n  try{const r=await api('/api/settings/'+k,body);S.cfg=r.cfg;toast('Settings saved');}catch(x){toast(x.message,true);}\n}\n\n// ---------- direct link dialog\nconst show=id=>$('#'+id).classList.remove('hidden'),hide=id=>$('#'+id).classList.add('hidden');\nfunction infoOf(id){return (t,bad)=>{const i=$('#'+id);i.textContent=t;i.className='info'+(bad?' bad':'');};}\nconst dlInfo=infoOf('dlInfo');\nfunction openDl(){$('#dlUrl').value='';$('#dlName').value='';dlInfo('');show('dlg-dl');$('#dlUrl').focus();}\n$('#dlCancel').onclick=()=>hide('dlg-dl');\n$('#dlUrl').addEventListener('input',()=>{\n  if($('#dlName').dataset.touched)return;\n  try{const u=new URL($('#dlUrl').value.trim());const n=decodeURIComponent(u.pathname.split('/').pop()||'');$('#dlName').placeholder=n?n+'  (detected from the link)':'leave empty to detect automatically';}catch(x){}\n});\n$('#dlName').addEventListener('input',()=>{$('#dlName').dataset.touched=$('#dlName').value?'1':'';});\nasync function dlAdd(start){\n  const lines=$('#dlUrl').value.split(/\\s+/).map(s=>s.trim()).filter(Boolean);\n  if(!lines.length)return dlInfo('Paste a link first',1);\n  try{\n    for(const url of lines)await api('/api/add',{kind:'dl',url,name:lines.length===1?$('#dlName').value.trim():'',start});\n    hide('dlg-dl');toast(start?'Download sent to GitHub':'Added to the list');refresh();\n  }catch(e){dlInfo(e.message,1);}\n}\n$('#dlAddList').onclick=()=>dlAdd(false);$('#dlAddStart').onclick=()=>dlAdd(true);\n\n// ---------- torrent dialog\nlet trMode='magnet';\nconst trInfo=infoOf('trInfo');\nfunction openTr(){$('#trMagnet').value='';$('#trFile').value='';trInfo('');setTrMode('magnet');show('dlg-tr');}\nfunction setTrMode(m){trMode=m;$$('#dlg-tr .seg button').forEach(b=>b.classList.toggle('on',b.dataset.mode===m));$('#trMagnetBox').classList.toggle('hidden',m!=='magnet');$('#trFileBox').classList.toggle('hidden',m!=='file');}\n$$('#dlg-tr .seg button').forEach(b=>b.onclick=()=>{trInfo('');setTrMode(b.dataset.mode);});\n$('#trCancel').onclick=()=>hide('dlg-tr');\nfunction fileB64(f){return new Promise((res,rej)=>{const r=new FileReader();r.onload=()=>res(String(r.result).split(',')[1]);r.onerror=()=>rej(new Error('Cannot read file'));r.readAsDataURL(f);});}\nasync function trAdd(start){\n  try{\n    let body={kind:'tr',start};\n    if(trMode==='magnet'){const m=$('#trMagnet').value.trim();if(!m)return trInfo('Paste a magnet link first',1);body.magnet=m;}\n    else{const f=$('#trFile').files[0];if(!f)return trInfo('Choose a .torrent file first',1);body.torrent=await fileB64(f);body.torrent_name=f.name;}\n    await api('/api/add',body);\n    hide('dlg-tr');toast(start?'Torrent sent to GitHub':'Added to the list');refresh();\n  }catch(e){trInfo(e.message,1);}\n}\n$('#trAddList').onclick=()=>trAdd(false);$('#trAddStart').onclick=()=>trAdd(true);\n\n// ---------- files page\nlet FL={path:'',entries:[],hidden:0};\nconst fsv=lsGet('sort_fl');if(fsv)$('#flSort').value=fsv;\n$('#flSort').onchange=()=>{lsSet('sort_fl',$('#flSort').value);flRender();};\n$('#flUp').innerHTML=ic('up')+'Up';\nasync function flLoad(p){\n  if(p!==undefined)FL.path=p;\n  try{const r=await api('/api/files?path='+encodeURIComponent(FL.path));FL.path=r.path;FL.entries=r.entries;FL.hidden=r.hidden;flRender();}\n  catch(e){if(FL.path){FL.path='';flLoad();}}\n}\nfunction flHash(rel){return rel?'#files/'+rel.split('/').map(encodeURIComponent).join('/'):'#files';}\nfunction openFolder(rel){if(location.hash===flHash(rel))flLoad(rel);else location.hash=flHash(rel);}\nfunction activate(page){$$('.nav').forEach(x=>x.classList.toggle('on',x.dataset.page===page));$$('.page').forEach(p=>p.classList.toggle('hidden',p.id!=='page-'+page));}\nfunction route(){\n  const h=location.hash.replace(/^#/,'');let page='dl',path='';\n  if(['tr','yt','tw','st','acc'].includes(h))page=h;\n  else if(h==='files'||h.startsWith('files/')){page='fl';if(h.startsWith('files/')){try{path=h.slice(6).split('/').map(decodeURIComponent).join('/');}catch(e){path='';}}}\n  activate(page);\n  if(page==='fl'){if(path)api('/api/files/visit',{path:path}).catch(()=>{});flLoad(path);}\n  if(page==='acc')loadSetup();\n}\nwindow.addEventListener('hashchange',route);\nfunction flRender(){\n  const v=$('#flSort').value;\n  const list=FL.entries.slice().sort((a,b)=>v==='name'?((b.dir-a.dir)||a.name.localeCompare(b.name)):v==='size'?((b.dir-a.dir)||b.size-a.size):v==='exp'?(a.exp-b.exp):(v==='old'?a.order-b.order:b.order-a.order));\n  const parts=FL.path?FL.path.split('/'):[];\n  $('#flCrumbs').innerHTML='<a href=\"/#files\" data-fp=\"\">Root</a>'+parts.map((x,i)=>{const r=parts.slice(0,i+1).join('/');return '<span>/</span><a href=\"/'+esc(flHash(r))+'\" data-fp=\"'+esc(r)+'\">'+esc(x)+'</a>';}).join('');\n  $('#flTotal').textContent=list.length+' item(s) \u00b7 '+fmtB(list.reduce((a,e)=>a+e.size,0));\n  $('#flUp').disabled=!FL.path;\n  const rb=$('#flRestore');rb.classList.toggle('hidden',!FL.hidden);rb.textContent='Restore hidden ('+FL.hidden+')';\n  $$('[data-fa=hideall],[data-fa=delall]').forEach(b=>b.disabled=!list.length);\n  put('fl-list',list.length?list.map(e=>{\n    const nm=esc(e.name),vis=e.visited?' vis':'';\n    const meta='<div class=\"meta\"><span>'+fmtB(e.size)+(e.dir?' \u00b7 '+e.count+' file(s)':'')+'</span><span>'+new Date(e.mtime*1000).toLocaleString()+'</span><span>'+expText(e.exp).replace(/^./,c=>c.toUpperCase())+'</span></div>';\n    const rm='<button class=\"btn sm\" data-fa=\"hide\" data-rel=\"'+esc(e.rel)+'\">'+ic('clear')+'Remove from list</button><button class=\"btn sm danger\" data-fa=\"del\" data-rel=\"'+esc(e.rel)+'\" data-name=\"'+nm+'\">'+ic('trash')+'Delete from server</button>';\n    if(e.dir)return '<div class=\"item fl\"><div class=\"ficon dir\">'+ic('folder')+'</div><div class=\"body\"><div class=\"top\"><a class=\"name dir'+vis+'\" href=\"/'+esc(flHash(e.rel))+'\" data-fp=\"'+esc(e.rel)+'\" title=\"'+nm+'\">'+nm+'</a><span class=\"badge\">Folder</span></div>'+meta\n      +'<div class=\"actions\"><button class=\"btn sm primary\" data-fp=\"'+esc(e.rel)+'\">'+ic('open')+'Open</button>'+rm+'</div></div></div>';\n    return '<div class=\"item fl\"><div class=\"ficon\">'+ic('file')+'</div><div class=\"body\"><div class=\"top\"><div class=\"name'+vis+'\" title=\"'+nm+'\">'+nm+'</div><span class=\"badge\">File</span></div>'+meta\n      +'<div class=\"actions\"><a class=\"btn sm primary\" href=\"'+esc(e.url)+'\" download data-visit=\"'+esc(e.rel)+'\">'+ic('down')+'Download</a><button class=\"btn sm\" data-copy=\"'+esc(e.url)+'\">'+ic('link')+'Copy link</button>'+rm+'</div></div></div>';\n  }).join(''):'<div class=\"empty\">This folder is empty</div>');\n}\nasync function fileAction(b){\n  const a=b.dataset.fa;\n  try{\n    if(a==='hide'){await api('/api/files/hide',{paths:[b.dataset.rel]});}\n    else if(a==='del'){if(!confirm('Delete \"'+b.dataset.name+'\" from your Telegram channel permanently?'))return;const r=await api('/api/files/delete',{paths:[b.dataset.rel]});r.error?toast(r.error,true):toast('Deleted');}\n    else if(a==='hideall'){if(!confirm('Remove all '+FL.entries.length+' item(s) in this view from the list? (files stay in the channel until they expire)'))return;await api('/api/files/hide',{paths:FL.entries.map(e=>e.rel)});}\n    else if(a==='delall'){if(!confirm('Delete ALL '+FL.entries.length+' item(s) in this view from your Telegram channel permanently?'))return;const r=await api('/api/files/delete',{paths:FL.entries.map(e=>e.rel)});r.error?toast(r.error,true):toast('Deleted '+r.deleted+' file(s)');}\n    flLoad();refresh();\n  }catch(x){toast(x.message,true);}\n}\n$('#flUp').onclick=()=>openFolder(FL.path.split('/').slice(0,-1).join('/'));\n$('#flRestore').onclick=async()=>{try{await api('/api/files/restore',{path:FL.path});flLoad();}catch(x){toast(x.message,true);}};\ndocument.addEventListener('click',e=>{if(e.target.closest('a[download]'))setTimeout(()=>{if(!$('#page-fl').classList.contains('hidden'))flLoad();},1500);});\nsetInterval(()=>{if(!document.hidden&&!$('#page-fl').classList.contains('hidden'))flLoad();},4000);\n\n// ---------- YouTube / Twitter dialog\nlet M={site:'yt',info:null,mode:'video',token:0};\nconst mInfo=infoOf('mInfo');\nfunction mSize(){\n  if(!M.info)return 0;const A=M.info.audio,best=A[0]?A[0].size:0;\n  if(M.mode==='audio'){const v=$('#mAq2').value;return v==='best'?best:((A[+v]||{}).size||0);}\n  const v=$('#mVq').value,a=$('#mAq').value,o=v==='best'?M.info.video[0]:M.info.video[+v];\n  if(!o)return 0;let sz=o.size||0;\n  if(!o.muxed&&a!=='none'&&A.length)sz+=a==='best'?best:((A[+a]||{}).size||0);\n  return sz;\n}\nfunction mSpec(){\n  const A=M.info.audio;\n  if(M.mode==='audio'){const v=$('#mAq2').value;return v==='best'?'ba/b':A[+v].id;}\n  const v=$('#mVq').value,a=$('#mAq').value,hasA=A.length>0;\n  if(v==='best')return a==='none'?'bv*':(a==='best'||!hasA?'bv*+ba/b':'bv*+'+A[+a].id);\n  const o=M.info.video[+v];\n  if(o.muxed||a==='none'||!hasA)return o.id;\n  return o.id+'+'+(a==='best'?'ba':A[+a].id);\n}\nfunction mSizeLine(){\n  const el=$('#mSize');if(!M.info){el.innerHTML='';return;}\n  const sz=mSize();\n  el.innerHTML=sz?'<div style=\"color:var(--m)\">Estimated size <b style=\"color:var(--t)\">'+fmtB(sz)+'</b></div>':'<div style=\"color:var(--m)\">Size unknown</div>';\n}\nfunction mFill(){\n  const I=M.info,opt=(o,i)=>'<option value=\"'+i+'\">'+esc(o.label)+(o.size?' \u00b7 ~'+fmtB(o.size):'')+'</option>';\n  $('#mVq').innerHTML='<option value=\"best\">Best available (auto)</option>'+I.video.map(opt).join('');\n  const ao=I.audio.map(opt).join('');\n  $('#mAq').innerHTML=I.audio.length?'<option value=\"best\">Best audio</option>'+ao+'<option value=\"none\">No audio (video only)</option>':'<option value=\"best\">Included in the video</option>';\n  $('#mAq').disabled=!I.audio.length;\n  $('#mAq2').innerHTML='<option value=\"best\">Best audio</option>'+ao;\n}\nfunction mSetMode(m){M.mode=m;$$('#mType button').forEach(b=>b.classList.toggle('on',b.dataset.t===m));$('#mVideoBox').classList.toggle('hidden',m!=='video');$('#mAudioBox').classList.toggle('hidden',m!=='audio');mSizeLine();}\nfunction mReset(){M.info=null;M.token++;$('#mPreview').classList.add('hidden');$('#mOpts').classList.add('hidden');$('#mStage').textContent='';$('#mCheck').disabled=false;$('#mAddList').disabled=$('#mAddStart').disabled=true;mSizeLine();}\nfunction openMedia(site){\n  M.site=site;$('#mTitle').textContent=site==='yt'?'Add YouTube download':'Add Twitter / X download';\n  $('#mUrl').value='';$('#mName').value='';mInfo('');mReset();mSetMode('video');show('dlg-m');$('#mUrl').focus();\n}\n$$('#mType button').forEach(b=>b.onclick=()=>mSetMode(b.dataset.t));\n['mVq','mAq','mAq2'].forEach(id=>$('#'+id).addEventListener('change',mSizeLine));\n$('#mUrl').addEventListener('input',()=>{if(M.info||M.token)mReset();});\n$('#mUrl').addEventListener('paste',()=>setTimeout(()=>{if(/^https?:\\/\\/\\S+$/i.test($('#mUrl').value.trim()))$('#mCheck').click();},150));\n$('#mUrl').addEventListener('keydown',e=>{if(e.key==='Enter')$('#mCheck').click();});\n$('#mCancel').onclick=()=>{M.token++;hide('dlg-m');};\n$('#mCheck').onclick=async()=>{\n  const url=$('#mUrl').value.trim();if(!url)return mInfo('Paste a link first',1);\n  mReset();mInfo('');const tk=M.token;$('#mCheck').disabled=true;\n  $('#mStage').textContent='Sending to GitHub...';const t0=Date.now();\n  try{\n    const r=await api('/api/m/'+M.site+'/probe',{url});\n    for(;;){\n      await new Promise(x=>setTimeout(x,2000));if(tk!==M.token)return;\n      const a=await api('/api/s/analyze/'+r.id);if(tk!==M.token)return;\n      $('#mStage').textContent=(a.stage||'Working...')+' ('+fmtT((Date.now()-t0)/1000)+')';\n      if(a.status==='running')continue;\n      $('#mStage').textContent='';\n      if(a.error||!a.info){mInfo(a.error||'Could not read the video information',1);break;}\n      const I=M.info=a.info;\n      $('#mPreview').innerHTML=(I.thumbnail?'<img class=\"thumb\" src=\"'+esc(I.thumbnail)+'\" referrerpolicy=\"no-referrer\">':'')+'<div><b>'+esc(I.title)+'</b></div><div style=\"color:var(--m)\">'+esc(I.uploader)+(I.duration?' &middot; '+fmtD(I.duration):'')+'</div><div style=\"clear:both\"></div>';\n      $('#mPreview').classList.remove('hidden');$('#mOpts').classList.remove('hidden');\n      if(!$('#mName').value)$('#mName').value=I.title;\n      mFill();mSizeLine();$('#mAddList').disabled=$('#mAddStart').disabled=false;\n      break;\n    }\n  }catch(e){mInfo(e.message,1);$('#mStage').textContent='';}\n  if(tk===M.token)$('#mCheck').disabled=false;\n};\nasync function mAdd(start){\n  const url=$('#mUrl').value.trim();if(!url||!M.info)return mInfo('Press Check first',1);\n  try{\n    await api('/api/add',{kind:M.site,url:url,title:M.info.title,name:$('#mName').value.trim(),mode:M.mode,format:mSpec(),container:$('#mCont').value,audio_fmt:$('#mConv').value,start:start});\n    hide('dlg-m');toast(start?'Download sent to GitHub':'Added to the list');refresh();\n  }catch(e){mInfo(e.message,1);}\n}\n$('#mAddList').onclick=()=>mAdd(false);$('#mAddStart').onclick=()=>mAdd(true);\n\n// cookies (shared by the YouTube and Twitter tabs)\ndocument.addEventListener('change',e=>{\n  const t=e.target;if(!t.id||!t.id.endsWith('CookieFile')||!t.files[0])return;\n  const k=t.id.slice(0,-10),r=new FileReader();\n  r.onload=()=>{$('#'+k+'Cookies').value=String(r.result);toast('File loaded. Press \"Save cookies\"');};\n  r.readAsText(t.files[0]);\n});\ndocument.addEventListener('click',async e=>{\n  const ck=e.target.closest('[data-ck]');\n  if(!ck)return;\n  const k=ck.closest('.page').dataset.kind;\n  try{\n    if(ck.dataset.ck==='save'){const t=$('#'+k+'Cookies').value;if(!t.trim())return toast('Paste the cookies first',true);await api('/api/cookies',{text:t});$('#'+k+'Cookies').value='';$('#'+k+'CookieFile').value='';toast('Cookies saved');}\n    else{if(!confirm('Remove the saved cookies?'))return;await api('/api/cookies',{clear:true});toast('Cookies removed');}\n    refresh();\n  }catch(x){toast(x.message,true);}\n});\n\n// ---------- Stream dialog\nlet ST={aid:null,items:[],mode:'page',token:0};\nconst KINDN={hls:'HLS',dash:'DASH',file:'MP4 / file',page:'yt-dlp'};\nconst sInfo=infoOf('sInfo');\nfunction sSetMode(m){\n  ST.mode=m;ST.token++;$$('#sMode button').forEach(b=>b.classList.toggle('on',b.dataset.m===m));\n  $('#sDirectBox').classList.toggle('hidden',m!=='direct');$('#sDirectBtns').classList.toggle('hidden',m!=='direct');\n  $('#sAnalyze').classList.toggle('hidden',m==='direct');\n  $('#sUrlLabel').textContent=m==='page'?'Page that contains the video':'Direct stream link (.m3u8 / .mp4)';\n  $('#sResults').innerHTML='';$('#sStage').textContent='';sInfo('');$('#sAnalyze').disabled=false;\n}\nfunction openStream(){ST.items=[];ST.aid=null;$('#sUrl').value='';$('#sRef').value='';$('#sName').value='';sSetMode('page');show('dlg-s');$('#sUrl').focus();}\n$$('#sMode button').forEach(b=>b.onclick=()=>sSetMode(b.dataset.m));\n$('#sCancel').onclick=()=>{ST.token++;$('#sAnalyze').disabled=false;hide('dlg-s');};\nfunction sRender(a){\n  const box=$('#sResults');\n  if(!a.items||!a.items.length){\n    box.innerHTML='<div class=\"pbox\"><div style=\"color:var(--red);font-weight:700\">No video was found on this page.</div><div class=\"k\" style=\"color:var(--m)\">If you have the direct link of the video, use the \"Direct stream link\" tab. The site may need a login, or the video may be DRM protected.</div>'+(a.error?'<div class=\"k\" style=\"color:var(--m);word-break:break-all\">'+esc(a.error)+'</div>':'')+'</div>';\n    return;\n  }\n  box.innerHTML='<div class=\"info\">'+a.items.length+' video(s) found'+(a.title?' - '+esc(a.title):'')+'</div>'+a.items.map(it=>{\n    const info=[];\n    if(it.heights&&it.heights.length)info.push('Qualities: '+it.heights.map(h=>h+'p').join(', '));\n    if(it.duration)info.push('Duration: '+fmtD(it.duration));\n    if(it.size&&!(it.sizes&&Object.keys(it.sizes).length))info.push('Size: '+fmtB(it.size));\n    if(it.extractor&&it.extractor!=='Generic')info.push('Site: '+esc(it.extractor));\n    const opts=(it.heights&&it.heights.length)?it.heights.map(h=>{const sz=(it.sizes||{})[String(h)];return '<option value=\"'+h+'\">'+h+'p'+(sz?' - '+(sz.a?'about ':'')+fmtB(sz.b):'')+'</option>';}).join(''):'<option value=\"\">Best quality</option>';\n    return '<div class=\"pbox\" data-idx=\"'+it.idx+'\"><div><span class=\"badge\">'+(KINDN[it.kind]||esc(it.kind))+'</span> '+(it.master?'<span class=\"badge\">multi-quality</span> ':'')+'<span class=\"k\" style=\"color:var(--m)\">'+info.join(' &middot; ')+'</span></div>'\n      +'<div class=\"k\" style=\"color:var(--m);word-break:break-all;font-size:12px;margin-top:4px\">'+esc(it.url)+'</div>'\n      +(it.drm?'<div style=\"color:var(--red);font-weight:700;margin-top:6px\">This video is DRM protected and cannot be downloaded.</div>':'')\n      +(it.note?'<div style=\"color:var(--red);margin-top:4px\">'+esc(it.note)+'</div>':'')\n      +'<input id=\"sfn_'+it.idx+'\" value=\"'+esc(it.name)+'\" style=\"width:100%;margin-top:8px\" placeholder=\"File name\">'\n      +'<select id=\"sq_'+it.idx+'\" style=\"width:100%;margin-top:8px\">'+opts+'</select>'\n      +'<div class=\"btns\"><button class=\"btn\" data-sadd=\"0\" data-idx=\"'+it.idx+'\"'+(it.drm?' disabled':'')+'>Add to list</button><button class=\"btn primary\" data-sadd=\"1\" data-idx=\"'+it.idx+'\"'+(it.drm?' disabled':'')+'>Add &amp; Start now</button></div></div>';\n  }).join('')+(a.warnings&&a.warnings.length?'<details><summary class=\"k\" style=\"color:var(--m)\">Technical details</summary><div class=\"k\" style=\"color:var(--m);font-size:12px\">'+a.warnings.map(esc).join('<br>')+'</div></details>':'');\n}\n$('#sAnalyze').onclick=async()=>{\n  const url=$('#sUrl').value.trim();if(!url)return sInfo('Paste a link first',1);\n  const tk=++ST.token;$('#sAnalyze').disabled=true;$('#sResults').innerHTML='';sInfo('');$('#sStage').textContent='Sending to GitHub...';\n  const t0=Date.now();\n  try{\n    const r=await api('/api/s/analyze',{url:url});\n    for(;;){\n      await new Promise(x=>setTimeout(x,2000));if(tk!==ST.token)return;\n      const a=await api('/api/s/analyze/'+r.id);if(tk!==ST.token)return;\n      $('#sStage').textContent=(a.stage||'Working...')+' ('+fmtT((Date.now()-t0)/1000)+')';\n      if(a.status!=='running'){ST.aid=r.id;ST.items=a.items||[];$('#sStage').textContent='';sRender(a);break;}\n    }\n  }catch(e){sInfo(e.message,1);$('#sStage').textContent='';}\n  if(tk===ST.token)$('#sAnalyze').disabled=false;\n};\n$('#sUrl').addEventListener('keydown',e=>{if(e.key==='Enter'&&ST.mode==='page')$('#sAnalyze').click();});\n$('#sResults').addEventListener('click',async e=>{\n  const b=e.target.closest('[data-sadd]');if(!b)return;\n  const idx=+b.dataset.idx,start=b.dataset.sadd==='1',h=$('#sq_'+idx).value;\n  b.disabled=true;\n  try{\n    await api('/api/add',{kind:'st',aid:ST.aid,idx:idx,name:$('#sfn_'+idx).value,height:h,subdir:$('#sSub').value,start:start});\n    b.textContent='Added';toast(start?'Download sent to GitHub':'Added to the list');refresh();\n  }catch(x){sInfo(x.message,1);b.disabled=false;}\n});\nasync function sDirect(start){\n  const url=$('#sUrl').value.trim();if(!url)return sInfo('Paste a link first',1);\n  try{await api('/api/add',{kind:'st',url:url,referer:$('#sRef').value,name:$('#sName').value,subdir:$('#sSub').value,start:start});hide('dlg-s');toast(start?'Download sent to GitHub':'Added to the list');refresh();}\n  catch(e){sInfo(e.message,1);}\n}\n$('#sAddList').onclick=()=>sDirect(false);$('#sAddStart').onclick=()=>sDirect(true);\n\n// ---------- account and setup\nconst setupInfo=infoOf('setupInfo');\nfunction showChecks(list){$('#setupChecks').innerHTML=list.map(c=>'<div class=\"'+(c.ok?'ok':'no')+'\">'+(c.ok?'\u2714 ':'\u2718 ')+esc(c.text)+'</div>').join('');}\nfunction pingLine(p){\n  if(!p||!p.id)return null;\n  if(p.error)return {ok:false,text:'Runner test: '+p.error};\n  if(p.ok)return {ok:true,text:'Runner test: GitHub runner works (answered in '+Math.round((p.ok-p.sent)/1000)+'s)'};\n  return {ok:false,text:'Runner test: waiting for GitHub... ('+fmtT((Date.now()-p.sent)/1000)+')'+(Date.now()-p.sent>180000?' - check the LAGOR_KEY secret and the Actions tab':'')};\n}\nlet setupData=null,pingTimer=null;\nasync function loadSetup(){\n  $('#setupChecks').innerHTML='<div style=\"color:var(--m)\">Checking...</div>';\n  try{setupData=await api('/api/setup');$('#setupKey').value=setupData.key;const pl=pingLine(setupData.ping);showChecks(setupData.checks.concat(pl?[pl]:[]));}\n  catch(e){showChecks([{ok:false,text:e.message}]);}\n}\n$('#btnRecheck').onclick=loadSetup;\n$('#btnCopyKey').onclick=()=>copyText($('#setupKey').value,'Key copied');\n$('#btnInstall').onclick=async()=>{\n  const b=$('#btnInstall');b.disabled=true;setupInfo('Writing files to GitHub...');\n  try{const r=await api('/api/setup/install',{});setupInfo(r.results.map(x=>(x.ok?'\u2714 ':'\u2718 ')+x.text).join('  \u00b7  '),r.results.some(x=>!x.ok));await loadSetup();}\n  catch(e){setupInfo(e.message,1);}\n  b.disabled=false;\n};\n$('#btnTest').onclick=async()=>{\n  setupInfo('Sending a test job to GitHub...');\n  try{\n    const r=await api('/api/setup/test',{});\n    if(!r.ok){setupInfo(r.error,1);return;}\n    setupInfo('Test sent. Waiting for the GitHub runner to answer...');\n    clearInterval(pingTimer);\n    const t0=Date.now();\n    pingTimer=setInterval(async()=>{\n      try{const p=await api('/api/setup/ping');const pl=pingLine(p);\n        if(p.ok){clearInterval(pingTimer);setupInfo(pl.text);loadSetup();}\n        else if(Date.now()-t0>300000){clearInterval(pingTimer);setupInfo('No answer from GitHub after 5 minutes. Check that the LAGOR_KEY secret is exactly the key above, and look at the Actions tab of your repo.',1);}\n        else setupInfo(pl?pl.text:'Waiting...');\n      }catch(e){}\n    },3000);\n  }catch(e){setupInfo(e.message,1);}\n};\n$('#btnNewKey').onclick=async()=>{\n  if(!confirm('Make a new key? You must then update the LAGOR_KEY secret in GitHub, otherwise downloads stop working.'))return;\n  try{const r=await api('/api/setup/newkey',{});$('#setupKey').value=r.key;setupInfo('New key made. Update the LAGOR_KEY secret in GitHub now.');}catch(e){setupInfo(e.message,1);}\n};\n$('#btnSaveKeep').onclick=async()=>{\n  const v=$('#keepHours').value.trim();\n  if(v!==''&&+v>0&&!confirm('Files older than '+v+' hour(s) will be deleted from the channel right away. Continue?'))return;\n  try{const r=await api('/api/storage',{hours:Number(v)});S.keep_hours=r.keep_hours;render();toast(r.keep_hours?'Files will be deleted after '+r.keep_hours+' hour(s)':'Files are kept until you delete them');}\n  catch(e){toast(e.message,true);}\n};\n$('#btnSaveAcc').onclick=async()=>{try{await api('/api/account',{username:$('#aUser').value,current:$('#aCur').value,password:$('#aNew').value});$('#aCur').value='';$('#aNew').value='';toast('Account saved');}catch(e){toast(e.message,true);}};\n$('#btnLogout').onclick=async()=>{try{await api('/api/logout',{});}catch(e){}location.replace('/login');};\nroute();\n</script></body></html>\n";
const REPO_FILES = {
  ".github/workflows/lagor.yml": "# Lagor - this file is written by the Cloudflare Worker (panel \u2192 Account \u2192 Setup). Do not edit.\nname: lagor\nrun-name: lagor ${{ github.event.client_payload.kind }} ${{ github.event.client_payload.id }}\n\non:\n  repository_dispatch:\n    types: [lagor]\n\npermissions:\n  contents: read\n\njobs:\n  run:\n    runs-on: ubuntu-latest\n    timeout-minutes: 340\n    env:\n      KIND: ${{ github.event.client_payload.kind }}\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          sparse-checkout: runner\n\n      - name: Install tools\n        run: bash runner/setup.sh \"$KIND\"\n\n      - name: Install Deno (needed by yt-dlp for YouTube)\n        if: contains(fromJSON('[\"yt\",\"tw\",\"mprobe\",\"st\",\"analyze\"]'), github.event.client_payload.kind)\n        uses: denoland/setup-deno@v2\n        with:\n          deno-version: v2.x\n\n      - name: Download and upload\n        env:\n          LAGOR_KEY: ${{ secrets.LAGOR_KEY }}\n        run: python3 runner/lagor.py\n\n      - name: Report failure\n        if: failure()\n        env:\n          LAGOR_KEY: ${{ secrets.LAGOR_KEY }}\n        run: python3 runner/lagor.py failed\n",
  "runner/lagor.py": "#!/usr/bin/env python3\n\"\"\"Lagor runner - runs inside GitHub Actions.\n\nThe Cloudflare Worker (the panel) starts this workflow with a job id. This script asks\nthe Worker for the job, downloads it (aria2 / yt-dlp / browser), cuts the result into\n19 MB pieces, posts them to the private Telegram storage channel and tells the Worker\nwhere they are. The Worker streams the pieces back as one file for 12 hours.\n\nUsage (from the workflow):\n  python3 runner/lagor.py          -> do the job\n  python3 runner/lagor.py failed   -> tell the panel the GitHub job crashed\n\"\"\"\nimport json\nimport math\nimport os\nimport re\nimport secrets\nimport shutil\nimport signal\nimport subprocess\nimport sys\nimport threading\nimport time\nimport traceback\nimport urllib.error\nimport urllib.parse\nimport urllib.request\nfrom concurrent.futures import ThreadPoolExecutor\nfrom pathlib import Path\n\nHERE = Path(__file__).resolve().parent\nsys.path.insert(0, str(HERE))\n\ntry:\n    with open(os.environ.get(\"GITHUB_EVENT_PATH\") or \"/nonexistent\", encoding=\"utf-8\") as _f:\n        P = json.load(_f).get(\"client_payload\") or {}\nexcept Exception:\n    P = json.loads(os.environ.get(\"LAGOR_PAYLOAD\") or \"{}\")   # local tests\n\nID = str(P.get(\"id\") or \"\")\nKIND = str(P.get(\"kind\") or \"\")\nATTEMPT = int(P.get(\"attempt\") or 0)\nBASE = str(P.get(\"base\") or \"\").rstrip(\"/\")\nKEY = os.environ.get(\"LAGOR_KEY\", \"\")\nRUN_ID = os.environ.get(\"GITHUB_RUN_ID\", \"0\")\nTG_API = os.environ.get(\"LAGOR_TG_API\", \"https://api.telegram.org\")\nWORK = Path(os.environ.get(\"RUNNER_TEMP\") or \"/tmp\") / \"lagor\"\nDEADLINE = time.time() + 325 * 60          # GitHub stops the job at 340 minutes\n\nMiB = 1024 * 1024\nGiB = 1024 * MiB\nCHUNK = 19 * MiB                           # under the 20 MB limit of the Bot API getFile\nKEEP_HOURS = 12                           # set from the panel (0 = keep until deleted)\nUA = (\"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \"\n      \"(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36\")\n\nVIDEO_EXT = {\"mp4\", \"mkv\", \"mov\", \"webm\", \"avi\", \"m4v\", \"3gp\", \"flv\", \"wmv\", \"mpeg\", \"mpg\", \"m2ts\", \"mts\", \"ts\"}\nAUDIO_EXT = {\"mp3\", \"m4a\", \"flac\", \"ogg\", \"oga\", \"opus\", \"wav\", \"aac\"}\nKNOWN_EXT = VIDEO_EXT | AUDIO_EXT | {\n    \"jpg\", \"jpeg\", \"png\", \"webp\", \"gif\", \"bmp\", \"zip\", \"rar\", \"7z\", \"tar\", \"gz\", \"xz\", \"bz2\", \"apk\",\n    \"apks\", \"xapk\", \"exe\", \"msi\", \"dmg\", \"iso\", \"img\", \"bin\", \"pdf\", \"epub\", \"doc\", \"docx\", \"xls\",\n    \"xlsx\", \"ppt\", \"pptx\", \"txt\", \"srt\", \"ass\", \"vtt\", \"json\", \"csv\", \"ipa\", \"deb\", \"rpm\", \"torrent\"}\nNO_RETRY = re.compile(r\"unavailable|private video|sign in|not a bot|members-only|copyright|removed|\"\n                      r\"unsupported url|requires authentication|age-restricted|login required|no video|\"\n                      r\"drm protected|HTTP Error 404|HTTP Error 410|not enough space\", re.I)\n\nJOB, CFG, BOT_TOKEN, STORE, COOKIES = {}, {}, \"\", \"\", \"\"\nSECRETS = set()\nPROCS = []\nSTOP = threading.Event()\n\n\nclass UserError(Exception):\n    \"\"\"An error shown in the panel as-is. retry=False skips auto resume.\"\"\"\n\n    def __init__(self, msg, retry=True):\n        super().__init__(msg)\n        self.retry = retry\n\n\n# ---------------------------------------------------------------- logging / secrets\ndef mask(value):\n    value = str(value or \"\").strip()\n    if len(value) >= 6 and value not in SECRETS:\n        SECRETS.add(value)\n        if os.environ.get(\"GITHUB_ACTIONS\"):\n            print(f\"::add-mask::{value}\", flush=True)\n\n\ndef redact(text):\n    text = str(text)\n    for s in sorted(SECRETS, key=len, reverse=True):\n        text = text.replace(s, \"***\")\n    return text\n\n\ndef log(*a):\n    print(time.strftime(\"%H:%M:%S\"), redact(\" \".join(str(x) for x in a)), flush=True)\n\n\ndef human(n):\n    n = float(n or 0)\n    for unit in (\"B\", \"KB\", \"MB\", \"GB\", \"TB\"):\n        if n < 1024 or unit == \"TB\":\n            return f\"{n:.0f} {unit}\" if unit == \"B\" else f\"{n:.2f} {unit}\"\n        n /= 1024\n\n\n# ---------------------------------------------------------------- talking to the panel\ndef hook(path, body, tries=4, timeout=30):\n    data = json.dumps({\"id\": ID, \"attempt\": ATTEMPT, **body}).encode()\n    last = None\n    for attempt in range(tries):\n        req = urllib.request.Request(BASE + path, data=data, method=\"POST\", headers={\n            \"Content-Type\": \"application/json\", \"X-Lagor-Key\": KEY, \"User-Agent\": \"lagor-runner\"})\n        try:\n            with urllib.request.urlopen(req, timeout=timeout) as r:\n                return json.loads(r.read() or b\"{}\")\n        except urllib.error.HTTPError as e:\n            last = f\"HTTP {e.code}\"\n            if e.code == 403:\n                log(\"The panel refused the key: the LAGOR_KEY secret does not match Account -> Setup\")\n                return {\"stop\": True, \"forbidden\": True}\n            if e.code < 500:\n                break\n        except Exception as e:\n            last = repr(e)\n        time.sleep(2 + attempt * 2)\n    log(f\"[hook] {path} failed: {last}\")\n    return {}\n\n\ndef stop_now(reason=\"stopped from the panel\"):\n    log(f\"[stop] {reason}\")\n    STOP.set()\n    for p in list(PROCS):\n        try:\n            os.killpg(os.getpgid(p.pid), signal.SIGTERM)\n        except Exception:\n            pass\n    time.sleep(2)\n    for p in list(PROCS):\n        try:\n            os.killpg(os.getpgid(p.pid), signal.SIGKILL)\n        except Exception:\n            pass\n    os._exit(0)\n\n\ndef popen(cmd, **kw):\n    p = subprocess.Popen(cmd, start_new_session=True, **kw)\n    PROCS.append(p)\n    return p\n\n\nclass Reporter:\n    \"\"\"Sends progress to the panel every few seconds; the answer can tell us to stop.\"\"\"\n\n    def __init__(self):\n        self.s = {\"phase\": \"download\", \"stage\": \"Preparing...\"}\n        self.lock = threading.Lock()\n        self.dirty = True\n        self.last = 0.0\n        threading.Thread(target=self.loop, daemon=True).start()\n\n    def set(self, **kw):\n        with self.lock:\n            self.s.update(kw)\n            self.dirty = True\n\n    def loop(self):\n        while True:\n            time.sleep(1)\n            if time.time() > DEADLINE:\n                fail(\"The job took longer than GitHub allows (about 5.5 hours)\", retry=False)\n                os._exit(0)\n            now = time.time()\n            if now - self.last < 4 and not (self.dirty and now - self.last >= 2):\n                continue\n            with self.lock:\n                body = dict(self.s)\n                self.dirty = False\n            self.last = now\n            r = hook(\"/hook/progress\", body, tries=1, timeout=15)\n            if r.get(\"stop\"):\n                stop_now()\n\n\nREP = None\n\n\nclass Meter:\n    \"\"\"Average speed over the last 8 seconds.\"\"\"\n\n    def __init__(self):\n        self.samples = []\n\n    def __call__(self, done):\n        now = time.time()\n        self.samples.append((now, done))\n        self.samples = [s for s in self.samples if now - s[0] <= 8]\n        if len(self.samples) < 2:\n            return 0.0\n        (t0, d0), (t1, d1) = self.samples[0], self.samples[-1]\n        return max(0.0, (d1 - d0) / max(t1 - t0, 0.001))\n\n\ndef eta(total, done, speed):\n    return (total - done) / speed if speed > 0 and total and total > done else None\n\n\ndef fail(msg, retry=True):\n    hook(\"/hook/fail\", {\"error\": str(msg)[:400], \"retry\": retry})\n\n\n# ---------------------------------------------------------------- disk\ndef free_bytes():\n    WORK.mkdir(parents=True, exist_ok=True)\n    return shutil.disk_usage(WORK).free\n\n\ndef ensure_space(need):\n    if free_bytes() > need + GiB:\n        return True\n    REP and REP.set(stage=\"Freeing disk space on the GitHub runner...\")\n    for d in (\"/usr/share/dotnet\", \"/usr/local/lib/android\", \"/opt/ghc\", \"/usr/local/.ghcup\",\n              \"/opt/hostedtoolcache/CodeQL\", \"/usr/share/swift\", \"/usr/local/share/boost\",\n              \"/usr/local/share/powershell\", \"/opt/az\"):\n        subprocess.run([\"sudo\", \"rm\", \"-rf\", d], capture_output=True)\n    subprocess.run([\"sudo\", \"docker\", \"system\", \"prune\", \"-af\"], capture_output=True)\n    log(f\"[disk] free after cleanup: {human(free_bytes())}\")\n    return free_bytes() > need + GiB\n\n\n# ---------------------------------------------------------------- names\ndef safe_name(name, limit=180):\n    name = os.path.basename(str(name or \"\").replace(\"\\\\\", \"/\"))\n    name = re.sub(r'[\\x00-\\x1f<>:\"/\\\\|?*]', \"_\", name).strip(\" .\")\n    return name[:limit].strip() or \"\"\n\n\ndef has_known_ext(name):\n    return os.path.splitext(name)[1].lower().lstrip(\".\") in KNOWN_EXT\n\n\ndef url_basename(url):\n    try:\n        return urllib.parse.unquote(Path(urllib.parse.urlparse(url).path).name)\n    except Exception:\n        return \"\"\n\n\n# ---------------------------------------------------------------- Telegram storage (same layout as demonfile2link)\ndef bot_call(method, data=None, files=None, tries=6):\n    import requests\n    last = \"\"\n    for attempt in range(tries):\n        if STOP.is_set():\n            raise RuntimeError(\"stopped\")\n        try:\n            r = requests.post(f\"{TG_API}/bot{BOT_TOKEN}/{method}\", data=data, files=files, timeout=(30, 900))\n            j = r.json()\n        except Exception as e:\n            last = redact(repr(e))[:200]\n            time.sleep(3)\n            continue\n        if j.get(\"ok\"):\n            return j[\"result\"]\n        retry = (j.get(\"parameters\") or {}).get(\"retry_after\")\n        last = j.get(\"description\", str(j))[:200]\n        if retry:\n            log(f\"[telegram] {method}: flood wait {retry}s\")\n            time.sleep(retry + 1)\n            continue\n        if r.status_code in (400, 401, 403, 404):\n            break\n        time.sleep(3)\n    raise UserError(f\"Telegram {method} failed: {last}\")\n\n\ndef upload_file(path, folder, done_before, grand_total, meter):\n    \"\"\"Post one file to the storage channel in pieces, then register it in the panel.\"\"\"\n    size = path.stat().st_size\n    name = path.name\n    n = max(1, math.ceil(size / CHUNK))\n    out = [None] * n\n    sent = {\"bytes\": 0}\n    lock = threading.Lock()\n\n    def send_one(i):\n        with open(path, \"rb\") as f:\n            f.seek(i * CHUNK)\n            data = f.read(CHUNK)\n        m = bot_call(\"sendDocument\", {\"chat_id\": STORE, \"disable_notification\": \"true\",\n                                      \"disable_content_type_detection\": \"true\"},\n                     {\"document\": (f\"{i:04d}.bin\", data, \"application/octet-stream\")})\n        out[i] = (m[\"document\"][\"file_id\"], m[\"message_id\"], m[\"document\"].get(\"file_size\") or len(data))\n        with lock:\n            sent[\"bytes\"] += len(data)\n            done = done_before + sent[\"bytes\"]\n            sp = meter(done)\n            REP.set(phase=\"upload\", stage=f\"Uploading to Telegram ({sum(1 for x in out if x)}/{n} pieces)\",\n                    done=done, total=grand_total, speed=sp, eta=eta(grand_total, done, sp),\n                    pct=done * 100 / grand_total if grand_total else None)\n\n    with ThreadPoolExecutor(4) as pool:\n        list(pool.map(send_one, range(n)))\n    with ThreadPoolExecutor(8) as pool:\n        paths = list(pool.map(lambda c: bot_call(\"getFile\", {\"file_id\": c[0]})[\"file_path\"], out))\n    exp = int(time.time() + KEEP_HOURS * 3600) if KEEP_HOURS else 4102444800\n    manifest = {\"v\": 1, \"n\": name, \"s\": size, \"c\": CHUNK, \"e\": exp,\n                \"p\": [[p, c[0], c[2]] for p, c in zip(paths, out)]}\n    mres = bot_call(\"sendDocument\", {\"chat_id\": STORE, \"disable_notification\": \"true\",\n                                     \"disable_content_type_detection\": \"true\"},\n                    {\"document\": (\"manifest.json\", json.dumps(manifest).encode(), \"application/json\")})\n    mfid = mres[\"document\"][\"file_id\"]\n    mpath = bot_call(\"getFile\", {\"file_id\": mfid})[\"file_path\"]\n    r = hook(\"/hook/file\", {\"file\": {\"name\": name, \"folder\": folder, \"size\": size, \"mfid\": mfid, \"mpath\": mpath,\n                                     \"ids\": [c[1] for c in out] + [mres[\"message_id\"]], \"chat\": STORE, \"exp\": exp}},\n             tries=6)\n    if not r:\n        raise UserError(\"Could not register the uploaded file in the panel\")\n    log(f\"[upload] {name}: {human(size)} in {n} pieces\")\n    return size\n\n\ndef upload_all(items):\n    \"\"\"items: [(path, folder)]\"\"\"\n    items = [(p, f) for p, f in items if p.exists() and p.is_file()]\n    empty = [p for p, _ in items if p.stat().st_size == 0]\n    items = [(p, f) for p, f in items if p.stat().st_size > 0]\n    if empty:\n        log(f\"[upload] skipping {len(empty)} empty file(s)\")\n    if not items:\n        raise UserError(\"The download produced no file\")\n    total = sum(p.stat().st_size for p, _ in items)\n    REP.set(phase=\"upload\", stage=\"Uploading to Telegram...\", done=0, total=total, speed=0, eta=None, pct=0)\n    meter = Meter()\n    done = 0\n    for p, folder in items:\n        done += upload_file(p, folder, done, total, meter)\n        p.unlink(missing_ok=True)\n    return total\n\n\n# ---------------------------------------------------------------- aria2 (direct links and torrents)\nclass Aria2:\n    def __init__(self, dl_dir, extra):\n        self.secret = secrets.token_hex(12)\n        self.port = 6800 + secrets.randbelow(500)\n        dl_dir.mkdir(parents=True, exist_ok=True)\n        cmd = [\"aria2c\", \"--enable-rpc\", f\"--rpc-listen-port={self.port}\", f\"--rpc-secret={self.secret}\",\n               f\"--dir={dl_dir}\", \"--quiet=true\", \"--file-allocation=none\", \"--check-certificate=false\",\n               \"--auto-file-renaming=false\", \"--allow-overwrite=true\", \"--max-tries=10\", \"--retry-wait=3\",\n               \"--connect-timeout=30\", \"--timeout=60\", \"--content-disposition-default-utf8=true\",\n               \"--seed-time=0\", \"--bt-save-metadata=false\", \"--follow-torrent=mem\", \"--enable-dht=true\",\n               \"--bt-enable-lpd=true\", \"--bt-max-peers=120\", \"--disk-cache=64M\"] + extra\n        self.errlog = open(WORK / \"aria2.log\", \"w\")\n        self.proc = popen(cmd, stdout=self.errlog, stderr=subprocess.STDOUT)\n        for _ in range(50):\n            try:\n                self.call(\"getVersion\")\n                return\n            except Exception:\n                time.sleep(0.2)\n        raise RuntimeError(\"aria2 did not start\")\n\n    def call(self, method, *params):\n        body = json.dumps({\"jsonrpc\": \"2.0\", \"id\": \"l\", \"method\": \"aria2.\" + method,\n                           \"params\": [\"token:\" + self.secret, *params]}).encode()\n        req = urllib.request.Request(f\"http://127.0.0.1:{self.port}/jsonrpc\", data=body,\n                                     headers={\"Content-Type\": \"application/json\"})\n        with urllib.request.urlopen(req, timeout=20) as r:\n            res = json.loads(r.read())\n        if \"error\" in res:\n            raise RuntimeError(res[\"error\"].get(\"message\", \"aria2 error\"))\n        return res[\"result\"]\n\n    def close(self):\n        try:\n            self.call(\"forceShutdown\")\n        except Exception:\n            pass\n        try:\n            self.proc.wait(10)\n        except Exception:\n            self.proc.kill()\n\n\ndef aria2_watch(a, gid, label):\n    \"\"\"Polls aria2 until the download finishes. Returns the final tellStatus.\"\"\"\n    meter = Meter()\n    keys = [\"status\", \"totalLength\", \"completedLength\", \"downloadSpeed\", \"connections\", \"numSeeders\",\n            \"errorMessage\", \"errorCode\", \"followedBy\", \"files\", \"bittorrent\", \"dir\"]\n    meta_seen = False\n    while True:\n        time.sleep(2)\n        st = a.call(\"tellStatus\", gid, keys)\n        status = st.get(\"status\")\n        total, done = int(st.get(\"totalLength\") or 0), int(st.get(\"completedLength\") or 0)\n        name = ((st.get(\"bittorrent\") or {}).get(\"info\") or {}).get(\"name\") or \"\"\n        files = st.get(\"files\") or []\n        is_meta = any(\"[METADATA]\" in (f.get(\"path\") or \"\") for f in files) or (not name and KIND == \"tr\" and not total)\n        if status == \"complete\" and st.get(\"followedBy\"):\n            gid = st[\"followedBy\"][0]           # magnet: metadata done, the real torrent starts\n            meta_seen = True\n            continue\n        if status == \"complete\":\n            return st\n        if status == \"error\":\n            msg = st.get(\"errorMessage\") or f\"aria2 error {st.get('errorCode')}\"\n            raise UserError(f\"Download failed: {msg}\")\n        if status == \"removed\":\n            raise UserError(\"Download was removed\")\n        sp = float(st.get(\"downloadSpeed\") or 0) or meter(done)\n        peers = int(st.get(\"connections\") or 0)\n        if KIND == \"tr\" and is_meta and not meta_seen:\n            REP.set(phase=\"download\", stage=\"Fetching torrent metadata...\", done=0, total=0, speed=0,\n                    eta=None, pct=None, peers=peers)\n            continue\n        if name:\n            REP.set(title=name)\n        REP.set(phase=\"download\", stage=label, done=done, total=total, speed=sp, eta=eta(total, done, sp),\n                pct=done * 100 / total if total else None, peers=peers if KIND == \"tr\" else None)\n\n\ndef speed_opt(mb):\n    mb = float(mb or 0)\n    return f\"{int(mb * 1024)}K\" if mb > 0 else \"0\"\n\n\ndef plain_download(url, dest):\n    \"\"\"Single connection fallback when aria2 is missing or failed.\"\"\"\n    import requests\n    meter = Meter()\n    with requests.get(url, headers={\"User-Agent\": UA}, stream=True, timeout=60, allow_redirects=True) as r:\n        if r.status_code >= 400:\n            raise UserError(f\"The server answered HTTP {r.status_code}\", retry=r.status_code >= 500)\n        total = int(r.headers.get(\"content-length\") or 0)\n        if total and not ensure_space(total):\n            raise UserError(f\"The file ({human(total)}) is bigger than the free space on GitHub\", retry=False)\n        done = 0\n        limit = float(CFG.get(\"speed_mb\") or 0) * MiB\n        t0 = time.time()\n        with open(dest, \"wb\") as f:\n            for chunk in r.iter_content(1 * MiB):\n                if STOP.is_set():\n                    raise RuntimeError(\"stopped\")\n                f.write(chunk)\n                done += len(chunk)\n                sp = meter(done)\n                REP.set(phase=\"download\", stage=\"Downloading\", done=done, total=total, speed=sp,\n                        eta=eta(total, done, sp), pct=done * 100 / total if total else None)\n                if limit:\n                    ahead = done / limit - (time.time() - t0)\n                    if ahead > 0:\n                        time.sleep(ahead)\n        if total and done < total:\n            raise UserError(\"The connection closed before the file was complete\")\n\n\ndef name_from_headers(url):\n    \"\"\"File name the server suggests (Content-Disposition) or the URL's last part.\"\"\"\n    import requests\n    cd, final = \"\", url\n    try:\n        r = requests.head(url, headers={\"User-Agent\": UA}, allow_redirects=True, timeout=20)\n        if r.status_code < 400:\n            cd, final = r.headers.get(\"content-disposition\", \"\"), r.url\n    except Exception:\n        pass\n    m = re.search(r\"filename\\*\\s*=\\s*[^']*''([^;]+)\", cd, re.I)\n    if m:\n        return safe_name(urllib.parse.unquote(m.group(1).strip().strip('\"')))\n    m = re.search(r'filename\\s*=\\s*\"?([^\";]+)\"?', cd, re.I)\n    if m:\n        return safe_name(m.group(1).strip())\n    return safe_name(url_basename(final) or url_basename(url))\n\n\ndef run_direct():\n    url = JOB[\"url\"]\n    name = safe_name(JOB.get(\"name\") or \"\")\n    if name and not has_known_ext(name):\n        ext = os.path.splitext(url_basename(url))[1]\n        if ext.lower().lstrip(\".\") in KNOWN_EXT:\n            name += ext\n    dl_dir = WORK / \"dl\"\n    dl_dir.mkdir(parents=True, exist_ok=True)\n    threads = max(1, min(16, int(CFG.get(\"threads\") or 8)))\n    REP.set(stage=\"Connecting...\")\n    if shutil.which(\"aria2c\"):\n        a = Aria2(dl_dir, [f\"--max-overall-download-limit={speed_opt(CFG.get('speed_mb'))}\"])\n        try:\n            opts = {\"split\": str(threads), \"max-connection-per-server\": str(threads), \"min-split-size\": \"1M\",\n                    \"user-agent\": UA}\n            if name:\n                opts[\"out\"] = name\n            gid = a.call(\"addUri\", [url], opts)\n            st = aria2_watch(a, gid, \"Downloading\")\n            path = Path(st[\"files\"][0][\"path\"])\n            if path.exists():\n                return [(path, \"\")]\n        except Exception as e:\n            if STOP.is_set():\n                raise\n            log(f\"[aria2] {e}; trying a single connection\")\n            if re.search(r\"No space|not enough\", str(e), re.I):\n                raise UserError(str(e), retry=False)\n        finally:\n            a.close()\n    name = name or name_from_headers(url) or \"download\"\n    dest = dl_dir / name\n    plain_download(url, dest)\n    return [(dest, \"\")]\n\n\ndef run_torrent():\n    dl_dir = WORK / \"dl\"\n    if not shutil.which(\"aria2c\"):\n        raise UserError(\"aria2 is not installed on the runner\")\n    stall = max(3, int(CFG.get(\"stall_min\") or 15)) * 60\n    a = Aria2(dl_dir, [f\"--max-overall-download-limit={speed_opt(CFG.get('speed_mb'))}\",\n                       f\"--bt-stop-timeout={stall}\"])\n    try:\n        opts = {}\n        if JOB.get(\"opts\", {}).get(\"torrent\"):\n            gid = a.call(\"addTorrent\", JOB[\"opts\"][\"torrent\"], [], opts)\n        else:\n            gid = a.call(\"addUri\", [JOB[\"url\"]], opts)\n        st = aria2_watch(a, gid, \"Downloading\")\n        total, done = int(st.get(\"totalLength\") or 0), int(st.get(\"completedLength\") or 0)\n        if total and done < total:\n            raise UserError(f\"The torrent stalled: no download for {stall // 60} minutes (no peers?)\")\n        name = ((st.get(\"bittorrent\") or {}).get(\"info\") or {}).get(\"name\") or \"\"\n        if name:\n            REP.set(title=name)\n        base = Path(st.get(\"dir\") or dl_dir)\n        items = []\n        for f in st.get(\"files\") or []:\n            if f.get(\"selected\") == \"false\" or not f.get(\"path\"):\n                continue\n            p = Path(f[\"path\"])\n            if not p.exists() or p.name.endswith(\".aria2\"):\n                continue\n            try:\n                rel = p.relative_to(base)\n            except ValueError:\n                rel = Path(p.name)\n            folder = str(rel.parent) if str(rel.parent) != \".\" else \"\"\n            items.append((p, folder))\n        return items\n    finally:\n        a.close()\n\n\n# ---------------------------------------------------------------- yt-dlp (YouTube / Twitter / streams)\nPROG_TMPL = (\"download:LAGOR|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|\"\n             \"%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|\"\n             \"%(progress.fragment_index)s|%(progress.fragment_count)s\")\nPHASES = ((\"[Merger]\", \"Merging video and audio...\"), (\"[ExtractAudio]\", \"Converting audio...\"),\n          (\"[VideoConvertor]\", \"Converting video...\"), (\"[VideoRemuxer]\", \"Remuxing video...\"),\n          (\"[Fixup\", \"Fixing the file...\"), (\"[MoveFiles]\", \"Finishing...\"))\n\n\ndef ytdlp_cmd():\n    return [sys.executable, \"-m\", \"yt_dlp\"]\n\n\ndef _num(x):\n    try:\n        v = float(x)\n        return v if v == v else None\n    except (TypeError, ValueError):\n        return None\n\n\ndef run_ytdlp(cmd, label=\"Downloading\", title_file=None):\n    \"\"\"Runs yt-dlp, turns its progress lines into panel updates. Returns (rc, last_error, title).\"\"\"\n    log(\"[yt-dlp] starting\")\n    p = popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,\n              errors=\"replace\", env={**os.environ, \"PYTHONIOENCODING\": \"utf-8\"})\n    last_err, title, part = \"\", \"\", 0\n    tail = []\n    for raw in p.stdout:\n        line = raw.rstrip(\"\\n\")\n        if title_file and not title and title_file.exists():\n            title = title_file.read_text(encoding=\"utf-8\", errors=\"replace\").strip().splitlines()[0:1]\n            title = title[0] if title else \"\"\n            if title and title != \"NA\":\n                REP.set(title=title)\n        if line.startswith(\"LAGOR|\"):\n            f = (line.split(\"|\") + [\"NA\"] * 9)[:9]\n            dl, tot, est, sp, et, fi, fc = (_num(x) for x in f[2:9])\n            total = tot or est or 0\n            if fc and fi is not None and fc > 0:\n                pct = fi / fc * 100\n            elif total and dl is not None:\n                pct = dl / total * 100\n            else:\n                pct = None\n            stage = label + (f\" (part {part})\" if part > 1 else \"\")\n            REP.set(phase=\"download\", stage=stage, done=dl or 0, total=total, speed=sp or 0,\n                    eta=et, pct=min(pct, 99.9) if pct is not None else None)\n            continue\n        tail = (tail + [line])[-40:]\n        if line.startswith(\"[download] Destination:\"):\n            part += 1\n        for tag, txt in PHASES:\n            if line.startswith(tag):\n                REP.set(stage=txt, speed=0, eta=None)\n        if line.startswith(\"ERROR\"):\n            last_err = re.sub(r\"^ERROR:\\s*(\\[[^\\]]+\\]\\s*)?\", \"\", line)\n    rc = p.wait()\n    if rc != 0:\n        log(\"[yt-dlp] output tail:\\n\" + \"\\n\".join(tail[-15:]))\n    return rc, last_err, title\n\n\ndef nice_error(msg):\n    msg = (msg or \"Unknown error\")[:300]\n    if re.search(r\"sign in|not a bot|login required|requires authentication\", msg, re.I):\n        msg += \" >> Fix: upload your browser cookies in this tab's Settings > Cookies\"\n    elif re.search(r\"no video could be found\", msg, re.I):\n        msg += \" >> Make sure the tweet really has a video. For sensitive tweets upload x.com cookies in Settings > Cookies\"\n    return msg\n\n\ndef write_cookies(text, name=\"cookies.txt\"):\n    if not text:\n        return []\n    p = WORK / name\n    p.write_text(text, encoding=\"utf-8\")\n    os.chmod(p, 0o600)\n    return [\"--cookies\", str(p)]\n\n\ndef output_template(name, default=\"%(title).150B [%(id)s]\"):\n    if name:\n        base = re.sub(r\"\\.(mp4|mkv|webm|mp3|m4a|opus|ogg|wav|flac)$\", \"\", safe_name(name), flags=re.I)\n        return base.replace(\"%\", \"%%\") + \".%(ext)s\"\n    return default + \".%(ext)s\"\n\n\ndef collect_output(outdir, folder=\"\"):\n    files = sorted((f for f in outdir.rglob(\"*\") if f.is_file() and not f.name.endswith((\".part\", \".ytdl\"))),\n                   key=lambda f: -f.stat().st_size)\n    if not files:\n        raise UserError(\"yt-dlp produced no file\")\n    return [(f, folder) for f in files]\n\n\ndef run_media():\n    o = JOB.get(\"opts\") or {}\n    out = WORK / \"out\"\n    tmp = WORK / \"tmp\"\n    out.mkdir(parents=True, exist_ok=True)\n    tmp.mkdir(parents=True, exist_ok=True)\n    h = int(o.get(\"height\") or 0)\n    if o.get(\"format\"):\n        spec = o[\"format\"]                      # the exact quality picked after \"Check\"\n    elif o.get(\"mode\") == \"audio\":\n        spec = \"ba/b\"\n    elif h:\n        spec = f\"bv*[height<={h}]+ba/b[height<={h}]/bv*+ba/b\"\n    else:\n        spec = \"bv*+ba/b\"\n    title_file = WORK / \"title.txt\"\n    title_file.unlink(missing_ok=True)\n    cmd = ytdlp_cmd() + [\"--no-playlist\", \"--newline\", \"--no-colors\", \"--no-warnings\", \"--progress\",\n                         \"--progress-template\", PROG_TMPL,\n                         \"--print-to-file\", \"before_dl:%(title)s\", str(title_file),\n                         \"-f\", spec, \"-P\", \"home:\" + str(out), \"-P\", \"temp:\" + str(tmp),\n                         \"-o\", output_template(JOB.get(\"name\")), \"-N\", \"4\", \"--retries\", \"10\",\n                         \"--fragment-retries\", \"10\", \"--socket-timeout\", \"30\", \"--no-mtime\"]\n    if o.get(\"mode\") == \"audio\":\n        cmd += [\"-x\", \"--audio-format\", o.get(\"audio_fmt\") or \"mp3\"]\n    else:\n        cmd += [\"--merge-output-format\", o.get(\"container\") or \"mp4\"]\n    sp = float(CFG.get(\"speed_mb\") or 0)\n    if sp > 0:\n        cmd += [\"--limit-rate\", f\"{int(sp * 1024)}K\"]\n    cmd += write_cookies(COOKIES) + [\"--\", JOB[\"url\"]]\n    rc, err, _title = run_ytdlp(cmd, title_file=title_file)\n    if rc != 0:\n        msg = nice_error(err or f\"yt-dlp stopped with code {rc}\")\n        raise UserError(msg, retry=not NO_RETRY.search(msg))\n    return collect_output(out)\n\n\ndef fsize(f, dur):\n    s = f.get(\"filesize\") or f.get(\"filesize_approx\")\n    if s:\n        return int(s)\n    tbr = f.get(\"tbr\")\n    return int(tbr * 125 * dur) if tbr and dur else 0\n\n\ndef media_options(info):\n    \"\"\"The quality lists shown in the panel (same as the Ubuntu Lagor).\"\"\"\n    fmts = info.get(\"formats\") or []\n    dur = info.get(\"duration\") or 0\n    vids, auds = {}, {}\n    for f in fmts:\n        vc, ac = f.get(\"vcodec\"), f.get(\"acodec\")\n        if vc != \"none\":\n            h, fps = f.get(\"height\") or 0, f.get(\"fps\") or 0\n            key = (h, 1 if fps > 30 else 0, h or str(f.get(\"format_id\")))\n            sc = (1 if f.get(\"ext\") == \"mp4\" else 0,\n                  1 if str(f.get(\"protocol\", \"\")).startswith(\"http\") else 0, f.get(\"tbr\") or 0)\n            if key not in vids or sc > vids[key][0]:\n                vids[key] = (sc, f)\n        elif ac != \"none\":\n            abr = int(f.get(\"abr\") or f.get(\"tbr\") or 0)\n            key = (abr, f.get(\"ext\"), f.get(\"language\"))\n            if key not in auds:\n                auds[key] = f\n    audio = []\n    for key in sorted(auds, key=lambda k: -k[0])[:12]:\n        f = auds[key]\n        lang = (\" - \" + str(f[\"language\"])) if f.get(\"language\") else \"\"\n        audio.append({\"id\": str(f[\"format_id\"]), \"size\": fsize(f, dur),\n                      \"label\": \"%s%s%s\" % (\"%dk\" % key[0] if key[0] else \"audio\", \" - \" + str(f.get(\"ext\") or \"\"), lang)})\n    video = []\n    for key in sorted(vids, key=lambda k: (-k[0], -k[1]) if isinstance(k[2], int) else (0, 0)):\n        f = vids[key][1]\n        h, fps = key[0], f.get(\"fps\") or 0\n        res = (\"%dp%s\" % (h, \"%d\" % round(fps) if fps > 30 else \"\")) if h else str(f.get(\"resolution\") or f.get(\"format_id\"))\n        muxed = f.get(\"acodec\") != \"none\" or not audio\n        video.append({\"id\": str(f[\"format_id\"]), \"size\": fsize(f, dur), \"muxed\": muxed,\n                      \"label\": \"%s - %s%s\" % (res, f.get(\"ext\") or \"\", \" (with audio)\" if muxed and audio else \"\")})\n    thumb = info.get(\"thumbnail\") or \"\"\n    return {\"title\": info.get(\"title\") or \"video\", \"uploader\": info.get(\"uploader\") or \"\",\n            \"duration\": dur, \"thumbnail\": thumb if thumb.startswith(\"https://\") else \"\", \"video\": video, \"audio\": audio}\n\n\ndef run_media_probe(url):\n    hook(\"/hook/analysis\", {\"stage\": \"Reading the video information...\"}, tries=1)\n    cmd = ytdlp_cmd() + [\"--no-playlist\", \"--no-warnings\", \"-J\"] + write_cookies(COOKIES) + [\"--\", url]\n    try:\n        r = subprocess.run(cmd, capture_output=True, text=True, timeout=300, errors=\"replace\")\n    except subprocess.TimeoutExpired:\n        hook(\"/hook/fail\", {\"error\": \"Timed out while reading the link\"})\n        return\n    if r.returncode != 0:\n        errs = [l for l in r.stderr.splitlines() if l.startswith(\"ERROR\")]\n        msg = re.sub(r\"^ERROR:\\s*(\\[[^\\]]+\\]\\s*)?\", \"\", errs[-1] if errs else (r.stderr.strip().splitlines() or [\"Unknown error\"])[-1])\n        hook(\"/hook/fail\", {\"error\": nice_error(redact(msg))})\n        return\n    try:\n        info = json.loads(r.stdout)\n    except Exception:\n        hook(\"/hook/fail\", {\"error\": \"Could not read the video information\"})\n        return\n    if info.get(\"entries\"):\n        info = next((e for e in info[\"entries\"] if e), info)\n    opts = media_options(info)\n    hook(\"/hook/analysis\", {\"status\": \"done\", \"info\": opts, \"title\": opts[\"title\"]}, tries=6)\n    log(f\"probe done: {len(opts['video'])} video and {len(opts['audio'])} audio qualities\")\n\n\n# ---------------------------------------------------------------- main\ndef main():\n    global JOB, CFG, BOT_TOKEN, STORE, COOKIES, REP, KEEP_HOURS\n    mode = sys.argv[1] if len(sys.argv) > 1 else \"\"\n    mask(KEY)\n    mask(BASE)\n    if not KEY or not BASE or not ID:\n        log(\"Missing LAGOR_KEY secret or job information. Add the LAGOR_KEY secret (Account -> Setup in the panel).\")\n        sys.exit(1)\n    if mode == \"failed\":\n        if ID.startswith(\"x\"):\n            hook(\"/hook/fail\", {\"error\": \"The GitHub job stopped with an error (see the Actions tab)\"})\n        elif not ID.startswith(\"p\"):\n            fail(\"The GitHub job stopped with an error (see the Actions tab of your repo)\")\n        return\n    if KIND == \"ping\":\n        hook(\"/hook/ping\", {\"run_id\": RUN_ID})\n        log(\"ping sent\")\n        return\n\n    r = hook(\"/hook/start\", {\"run_id\": RUN_ID}, tries=6)\n    if r.get(\"forbidden\"):\n        sys.exit(1)\n    if not r or r.get(\"stop\") or not r.get(\"job\"):\n        log(\"Nothing to do (the job was paused or removed in the panel)\")\n        return\n    JOB, CFG = r[\"job\"], r.get(\"cfg\") or {}\n    BOT_TOKEN, STORE, COOKIES = r.get(\"bot_token\") or \"\", str(r.get(\"store\") or \"\"), r.get(\"cookies\") or \"\"\n    KEEP_HOURS = int(r.get(\"keep_hours\", 12) or 0)\n    mask(BOT_TOKEN)\n    mask(JOB.get(\"url\"))\n    for v in (JOB.get(\"opts\") or {}).get(\"headers\", {}).values():\n        mask(v)\n    WORK.mkdir(parents=True, exist_ok=True)\n\n    if KIND == \"mprobe\":\n        run_media_probe(JOB[\"url\"])\n        return\n    if KIND == \"analyze\":\n        import stream\n        stream.CTX.update(hook=hook, log=log, mask=mask, cfg=CFG, ua=UA, work=WORK)\n        stream.run_analyze(JOB[\"url\"])\n        return\n\n    REP = Reporter()\n    if not BOT_TOKEN or not STORE:\n        fail(\"BOT_TOKEN or STORE_CHAT is not set in the Worker\", retry=False)\n        return\n    try:\n        if KIND == \"dl\":\n            items = run_direct()\n        elif KIND == \"tr\":\n            items = run_torrent()\n        elif KIND in (\"yt\", \"tw\"):\n            items = run_media()\n        elif KIND == \"st\":\n            import stream\n            stream.CTX.update(hook=hook, log=log, mask=mask, cfg=CFG, ua=UA, work=WORK, rep=REP,\n                              popen=popen, run_ytdlp=run_ytdlp, prog=PROG_TMPL, stop=STOP,\n                              ensure_space=ensure_space, UserError=UserError, cookies=COOKIES)\n            items = stream.run_stream(JOB)\n        else:\n            raise UserError(f\"Unknown job type {KIND}\", retry=False)\n        if STOP.is_set():\n            return\n        total = upload_all(items)\n        hook(\"/hook/done\", {\"title\": REP.s.get(\"title\", \"\"), \"total\": total}, tries=6)\n        log(\"done\")\n    except UserError as e:\n        log(f\"[error] {e}\")\n        fail(redact(e), retry=e.retry)\n    except Exception as e:\n        if STOP.is_set():\n            return\n        traceback.print_exc()\n        fail(redact(f\"{type(e).__name__}: {e}\"))\n\n\nif __name__ == \"__main__\":\n    main()\n",
  "runner/stream.py": "\"\"\"Lagor stream engine (from StreamDL) - finds and downloads streamed videos on web pages.\n\nRuns inside GitHub Actions, called by lagor.py:\n  run_analyze(url)  -> opens the page in a hidden Chrome, finds the video streams, sends them to the panel\n  run_stream(job)   -> downloads the stream the user picked (yt-dlp, or the browser itself when blocked)\n\"\"\"\nimport base64\nimport json\nimport os\nimport re\nimport shutil\nimport subprocess\nimport sys\nimport threading\nimport time\nimport urllib.parse\nfrom pathlib import Path\n\nCTX = {}   # filled by lagor.py: hook, log, mask, cfg, ua, work, rep, popen, run_ytdlp, prog, stop, ...\n\n\ndef log(*a):\n    CTX[\"log\"](*a)\n\n\ndef UA():\n    return CTX.get(\"ua\") or \"Mozilla/5.0\"\n\n\ndef YTDLP():\n    return [sys.executable, \"-m\", \"yt_dlp\"]\n\n\n# ---------------------------------------------------------------- helpers\ndef safe_name(s, limit=150):\n    s = re.sub(r'[\\\\/:*?\"<>|\\x00-\\x1f]', \" \", s or \"\")\n    s = re.sub(r\"\\s+\", \" \", s).strip().strip(\".\").strip()\n    s = re.sub(r\"\\.(mp4|mkv|webm|ts|m3u8|mov|avi)$\", \"\", s, flags=re.I)\n    return s[:limit].strip() or \"video\"\n\n\ndef cookies_to_netscape(cookies):\n    lines = [\"# Netscape HTTP Cookie File\"]\n    for c in cookies or []:\n        dom = c.get(\"domain\", \"\")\n        if not dom:\n            continue\n        exp = c.get(\"expires\", -1)\n        exp = int(exp) if exp and exp > 0 else 0\n        lines.append(\"\\t\".join([\n            dom, \"TRUE\" if dom.startswith(\".\") else \"FALSE\", c.get(\"path\", \"/\") or \"/\",\n            \"TRUE\" if c.get(\"secure\") else \"FALSE\", str(exp), c.get(\"name\", \"\"), c.get(\"value\", \"\")]))\n    return \"\\n\".join(lines) + \"\\n\"\n\n\ndef fmt_for_height(h):\n    if not h:\n        return \"bv*+ba/b\"\n    h = int(h)\n    return f\"bv*[height<={h}]+ba/b[height<={h}]/bv*+ba/b\"\n\n\n_IMPERSONATE = {}\n\n\ndef can_impersonate():\n    if \"v\" not in _IMPERSONATE:\n        try:\n            r = subprocess.run(YTDLP() + [\"--ignore-config\", \"--list-impersonate-targets\"],\n                               capture_output=True, text=True, timeout=60)\n            _IMPERSONATE[\"v\"] = any(\n                l.lower().startswith(\"chrome\") and \"curl_cffi\" in l and \"unavailable\" not in l.lower()\n                for l in r.stdout.splitlines())\n        except Exception:\n            _IMPERSONATE[\"v\"] = False\n    return _IMPERSONATE[\"v\"]\n\n\n# ---------------------------------------------------------------- analyzer (hidden browser)\nMEDIA_RE = re.compile(r\"\\.(m3u8|mpd|mp4|webm|mkv|m4v|mov|flv)(?:$|[?#&;/])\", re.I)\nSEG_RE = re.compile(r\"\\.(ts|m4s|aac|vtt|srt|key|jpg|png|gif|webp|js|css)(?:$|[?#])\", re.I)\nCT_MEDIA = (\"mpegurl\", \"dash+xml\", \"video/\")\nPLAY_SELECTORS = [\".vjs-big-play-button\", \".jw-icon-display\", \".jw-display-icon-container\",\n                  \".plyr__control--overlaid\", \".fp-play\", \".mejs__overlay-button\",\n                  \".ytp-large-play-button\", \"button[aria-label*='play' i]\",\n                  \"[class*='play-button']\", \"[class*='playButton']\", \"[class*='btn-play']\",\n                  \"[id*='play']\", \".play\", \"video\"]\nJS_PLAY = \"\"\"() => { let n=0; document.querySelectorAll('video,audio').forEach(v=>{\n  try{ v.muted=true; const p=v.play(); if(p&&p.catch)p.catch(()=>{}); n++; }catch(e){} });\n  return n; }\"\"\"\nJS_SRC = \"\"\"() => Array.from(document.querySelectorAll('video[src],video source[src],source[src]'))\n  .map(e=>e.src).filter(s=>s && !s.startsWith('blob:'))\"\"\"\nJS_PROBE = \"\"\"async (u) => { try { const r = await fetch(u, {headers: {Range: 'bytes=0-0'}, cache: 'no-store'});\n  const cr = r.headers.get('content-range'); try { r.body && r.body.cancel(); } catch(e) {}\n  return {s: r.status, cr: cr}; } catch (e) { return {s: 0, cr: null}; } }\"\"\"\nJS_TEXT = \"\"\"async (urls) => Promise.all(urls.map(async (u) => {\n  try { const r = await fetch(u, {cache: 'no-store'}); return r.ok ? await r.text() : ''; } catch (e) { return ''; } }))\"\"\"\nJS_PAUSE = \"() => document.querySelectorAll('video,audio').forEach(v => { try { v.pause(); } catch(e) {} })\"\n\n\ndef kind_of(url, ct=\"\"):\n    u = url.lower().split(\"?\")[0]\n    ct = (ct or \"\").lower()\n    if \".m3u8\" in u or \"mpegurl\" in ct:\n        return \"hls\"\n    if \".mpd\" in u or \"dash+xml\" in ct:\n        return \"dash\"\n    return \"file\"\n\n\ndef launch(p):\n    args = [\"--no-sandbox\", \"--disable-dev-shm-usage\", \"--mute-audio\", \"--autoplay-policy=no-user-gesture-required\"]\n    try:\n        return p.chromium.launch(headless=True, channel=\"chrome\", args=args)   # Chrome is preinstalled on GitHub runners\n    except Exception as e:\n        log(\"[browser] system Chrome not usable, using Playwright Chromium:\", str(e).splitlines()[0][:120])\n        return p.chromium.launch(headless=True, args=args)\n\n\ndef sniff(url, stage, on_ready=None):\n    from playwright.sync_api import sync_playwright\n    found, order = {}, []\n    first_found, first_stream = [None], [None]\n    resp_map, frame_of = {}, {}\n    ready_result = [None]\n\n    def add(u, headers, ct=\"\"):\n        if not u or u.startswith((\"blob:\", \"data:\")) or u in found:\n            return\n        if SEG_RE.search(u) or \"mp2t\" in ct or \"iso.segment\" in ct:\n            return\n        if len(found) >= 60:\n            return\n        k = kind_of(u, ct)\n        found[u] = {\"url\": u, \"headers\": headers, \"kind\": k}\n        order.append(u)\n        if first_found[0] is None:\n            first_found[0] = time.time()\n        if k != \"file\" and first_stream[0] is None:\n            first_stream[0] = time.time()\n\n    def hdrs(req):\n        h = {}\n        try:\n            rh = req.headers\n            for k in (\"referer\", \"origin\", \"user-agent\"):\n                if rh.get(k):\n                    h[k] = rh[k]\n            if \"referer\" not in h and req.frame:\n                h[\"referer\"] = req.frame.url\n        except Exception:\n            pass\n        return h\n\n    def on_request(req):\n        try:\n            if MEDIA_RE.search(req.url) or req.resource_type == \"media\":\n                add(req.url, hdrs(req))\n                frame_of.setdefault(req.url, req.frame)\n        except Exception:\n            pass\n\n    def on_response(resp):\n        try:\n            ct = resp.headers.get(\"content-type\", \"\")\n            u = resp.url\n            if kind_of(u, ct) == \"hls\" and (u in found or MEDIA_RE.search(u) or \"mpegurl\" in ct.lower()):\n                resp_map[u] = resp\n            if any(x in ct.lower() for x in CT_MEDIA) and u not in found:\n                add(u, hdrs(resp.request), ct)\n                frame_of.setdefault(u, resp.request.frame)\n        except Exception:\n            pass\n\n    with sync_playwright() as p:\n        browser = launch(p)\n        try:\n            ctx = browser.new_context(user_agent=UA(), ignore_https_errors=True,\n                                      viewport={\"width\": 1366, \"height\": 768}, locale=\"en-US\")\n            page = ctx.new_page()\n\n            def on_page(pg):\n                if pg is not page:\n                    try:\n                        pg.close()\n                    except Exception:\n                        pass\n            ctx.on(\"page\", on_page)\n            ctx.route(\"**/*\", lambda r: r.abort() if r.request.resource_type in (\"image\", \"font\") else r.continue_())\n            page.on(\"request\", on_request)\n            page.on(\"response\", on_response)\n            stage(\"Opening the page in the hidden browser...\")\n            try:\n                page.goto(url, wait_until=\"domcontentloaded\", timeout=45000)\n            except Exception as e:\n                log(\"[browser] goto:\", str(e).splitlines()[0][:150])\n            orig_host = urllib.parse.urlparse(url).netloc\n            stage(\"Playing the video and capturing requests...\")\n            start, clicks = time.time(), 0\n            while True:\n                el = time.time() - start\n                if el > 30:\n                    break\n                if first_stream[0] and time.time() - first_stream[0] > 6 and el > 8:\n                    break\n                if first_found[0] and time.time() - first_found[0] > 15 and el > 14:\n                    break\n                if clicks < 3 and el > 2 + clicks * 5:\n                    clicks += 1\n                    for fr in list(page.frames):\n                        try:\n                            fr.evaluate(JS_PLAY)\n                        except Exception:\n                            pass\n                        if not first_stream[0]:\n                            for sel in PLAY_SELECTORS:\n                                try:\n                                    h = fr.query_selector(sel)\n                                    if h and h.is_visible():\n                                        h.click(timeout=1500, force=True)\n                                        break\n                                except Exception:\n                                    pass\n                    try:\n                        if not first_stream[0] and urllib.parse.urlparse(page.url).netloc != orig_host:\n                            page.goto(url, wait_until=\"domcontentloaded\", timeout=30000)   # an ad tab took over\n                    except Exception:\n                        pass\n                try:\n                    page.wait_for_timeout(500)\n                except Exception:\n                    break\n            for fr in list(page.frames):\n                try:\n                    for s in fr.evaluate(JS_SRC) or []:\n                        add(s, {\"referer\": fr.url})\n                except Exception:\n                    pass\n            try:\n                title = page.title()\n            except Exception:\n                title = \"\"\n            cookies = ctx.cookies()\n            bodies = {}\n            for u, r in list(resp_map.items())[:40]:\n                try:\n                    if r.ok:\n                        t = r.text()\n                        if \"#EXTM3U\" in t:\n                            bodies[u] = t\n                except Exception:\n                    pass\n            # quality playlists the player never opened: read them through the page itself,\n            # so every quality gets its duration and size even when the site blocks plain requests\n            for mu, mt in list(bodies.items()):\n                if \"#EXT-X-STREAM-INF\" not in mt:\n                    continue\n                vs, _ = parse_master(mt, mu)\n                missing = [v[\"url\"] for v in vs if v[\"url\"] not in bodies][:12]\n                if not missing:\n                    continue\n                fr = frame_of.get(mu) or page.main_frame\n                try:\n                    texts = fr.evaluate(JS_TEXT, missing) or []\n                except Exception:\n                    try:\n                        texts = page.main_frame.evaluate(JS_TEXT, missing) or []\n                    except Exception:\n                        texts = []\n                for vu, t in zip(missing, texts):\n                    if t and \"#EXTM3U\" in t:\n                        bodies[vu] = t\n            for u in order:\n                if found[u][\"kind\"] == \"file\" and not on_ready:\n                    fr = frame_of.get(u) or page.main_frame\n                    try:\n                        pr = fr.evaluate(JS_PROBE, u) or {}\n                        mm = re.search(r\"/(\\d+)$\", pr.get(\"cr\") or \"\")\n                        if mm:\n                            found[u][\"probe_size\"] = int(mm.group(1))\n                    except Exception:\n                        pass\n            if on_ready:\n                ready_result[0] = on_ready(page, [found[u] for u in order], cookies, bodies, frame_of)\n        finally:\n            browser.close()\n    if on_ready:\n        return ready_result[0]\n    return [found[u] for u in order], title, cookies, bodies\n\n\ndef http_session(cookies):\n    import requests\n    s = requests.Session()\n    for c in cookies or []:\n        try:\n            s.cookies.set(c[\"name\"], c[\"value\"], domain=c.get(\"domain\"), path=c.get(\"path\", \"/\"))\n        except Exception:\n            pass\n    return s\n\n\ndef req_headers(h):\n    out = {\"User-Agent\": h.get(\"user-agent\") or UA()}\n    if h.get(\"referer\"):\n        out[\"Referer\"] = h[\"referer\"]\n    if h.get(\"origin\"):\n        out[\"Origin\"] = h[\"origin\"]\n    return out\n\n\ndef parse_master(text, base):\n    variants, children = [], set()\n    lines = [x.strip() for x in text.splitlines()]\n    for i, l in enumerate(lines):\n        if l.startswith(\"#EXT-X-STREAM-INF\"):\n            m = re.search(r\"RESOLUTION=\\d+x(\\d+)\", l)\n            bw = re.search(r\"(?<![-A-Z])BANDWIDTH=(\\d+)\", l)\n            avg = re.search(r\"AVERAGE-BANDWIDTH=(\\d+)\", l)\n            uri = next((x for x in lines[i + 1:] if x and not x.startswith(\"#\")), None)\n            if uri:\n                full = urllib.parse.urljoin(base, uri)\n                children.add(full)\n                variants.append({\"height\": int(m.group(1)) if m else None,\n                                 \"bandwidth\": int(bw.group(1)) if bw else None,\n                                 \"avg\": int(avg.group(1)) if avg else None, \"url\": full})\n        for mm in re.finditer(r'URI=\"([^\"]+)\"', l):\n            if l.startswith((\"#EXT-X-MEDIA\", \"#EXT-X-I-FRAME\")):\n                children.add(urllib.parse.urljoin(base, mm.group(1)))\n    return variants, children\n\n\ndef m3u8_drm(text):\n    t = text.lower()\n    return (\"method=sample-aes\" in t or \"edef8ba9-79d6-4ace-a3c8-27dcd51d21ed\" in t\n            or \"com.apple.streamingkeydelivery\" in t or \"com.microsoft.playready\" in t)\n\n\ndef enrich(cands, cookies, bodies=None):\n    bodies = bodies or {}\n    try:\n        s = http_session(cookies)\n    except Exception:\n        return [dict(c, heights=[], duration=None, size=None, drm=False, note=\"\") for c in cands]\n    items, children = [], set()\n    for c in cands:\n        it = dict(c, heights=[], duration=None, size=None, drm=False, note=\"\")\n        h = req_headers(c.get(\"headers\", {}))\n        try:\n            if c[\"kind\"] == \"hls\":\n                txt, base, code = bodies.get(c[\"url\"], \"\"), c[\"url\"], 200\n                if not txt:\n                    r = s.get(c[\"url\"], headers=h, timeout=15)\n                    txt, base, code = (r.text if r.ok else \"\"), r.url, r.status_code\n                if \"#EXT-X-STREAM-INF\" in txt:\n                    vs, ch = parse_master(txt, base)\n                    children |= ch\n                    it[\"master\"] = True\n                    it[\"heights\"] = sorted({v[\"height\"] for v in vs if v[\"height\"]}, reverse=True)\n                    it[\"drm\"] = m3u8_drm(txt)\n                    got = [v for v in vs if \"#EXTINF\" in bodies.get(v[\"url\"], \"\")]\n                    if got:\n                        best = max(got, key=lambda v: (v[\"height\"] or 0, v[\"bandwidth\"] or 0))\n                        it[\"local_media\"] = best[\"url\"]\n                        vt = bodies[best[\"url\"]]\n                    elif vs:\n                        best = max(vs, key=lambda v: (v[\"height\"] or 0, v[\"bandwidth\"] or 0))\n                        r2 = s.get(best[\"url\"], headers=h, timeout=15)\n                        vt = r2.text if r2.ok else \"\"\n                    else:\n                        vt = \"\"\n                    if vt:\n                        it[\"duration\"] = sum(float(x) for x in re.findall(r\"#EXTINF:([\\d.]+)\", vt)) or None\n                        it[\"drm\"] = it[\"drm\"] or m3u8_drm(vt)\n                    if it[\"duration\"]:\n                        sizes = {}\n                        for v in vs:\n                            rate = v.get(\"avg\") or v.get(\"bandwidth\")\n                            if v[\"height\"] and rate:\n                                b = int(rate / 8 * it[\"duration\"])\n                                if b > sizes.get(str(v[\"height\"]), {}).get(\"b\", 0):\n                                    sizes[str(v[\"height\"])] = {\"b\": b, \"a\": True}\n                        it[\"sizes\"] = sizes\n                elif \"#EXTM3U\" in txt:\n                    it[\"duration\"] = sum(float(x) for x in re.findall(r\"#EXTINF:([\\d.]+)\", txt)) or None\n                    it[\"drm\"] = m3u8_drm(txt)\n                    if c[\"url\"] in bodies:\n                        it[\"local_media\"] = c[\"url\"]\n                elif code >= 400:\n                    it[\"note\"] = f\"HTTP {code}\"\n            elif c[\"kind\"] == \"dash\":\n                r = s.get(c[\"url\"], headers=h, timeout=15)\n                if r.ok:\n                    it[\"drm\"] = \"contentprotection\" in r.text.lower()\n                    it[\"heights\"] = sorted({int(x) for x in re.findall(r'height=\"(\\d+)\"', r.text)}, reverse=True)\n            else:\n                r = s.get(c[\"url\"], headers=dict(h, Range=\"bytes=0-0\"), timeout=15, stream=True)\n                cr = r.headers.get(\"Content-Range\", \"\")\n                m = re.search(r\"/(\\d+)$\", cr)\n                if r.status_code in (200, 206):\n                    if m:\n                        it[\"size\"] = int(m.group(1))\n                    elif r.headers.get(\"Content-Length\"):\n                        it[\"size\"] = int(r.headers[\"Content-Length\"])\n                r.close()\n                if not it[\"size\"] and c.get(\"probe_size\"):\n                    it[\"size\"] = c[\"probe_size\"]\n                elif not r.ok:\n                    it[\"note\"] = f\"HTTP {r.status_code}\"\n        except Exception as e:\n            it[\"note\"] = \"not checked\"\n            log(\"[enrich]\", str(e)[:150])\n        items.append(it)\n    items = [i for i in items if i[\"url\"] not in children]\n    items = [i for i in items if not (i[\"kind\"] == \"file\" and i[\"size\"] and i[\"size\"] < 200_000)]\n    for i in items:\n        if (i[\"duration\"] and i[\"duration\"] < 60) or (i[\"kind\"] == \"file\" and i[\"size\"] and i[\"size\"] < 5_000_000):\n            i[\"note\"] = (i[\"note\"] + \" - \" if i[\"note\"] else \"\") + \"probably an ad or preview\"\n    rank = {\"hls\": 0, \"dash\": 1, \"file\": 2}\n    items.sort(key=lambda i: (rank[i[\"kind\"]], not i.get(\"master\"), -(i[\"duration\"] or 0), -(i[\"size\"] or 0)))\n    return items\n\n\ndef pick_match(fp, items):\n    if not fp or not fp.get(\"kind\"):\n        good = [i for i in items if not i.get(\"drm\") and i[\"kind\"] in (\"hls\", \"file\")]\n        good.sort(key=lambda i: (i[\"kind\"] != \"hls\", not i.get(\"master\"),\n                                 -(i.get(\"duration\") or 0), -(i.get(\"size\") or 0)))\n        return good[0] if good else None\n    same = [i for i in items if i[\"kind\"] == fp.get(\"kind\")]\n    if not same:\n        return None\n    path = fp.get(\"path\")\n    for i in same:\n        if path and urllib.parse.urlparse(i[\"url\"]).path == path:\n            return i\n    d = fp.get(\"duration\")\n    if d:\n        close = [i for i in same if i.get(\"duration\") and abs(i[\"duration\"] - d) <= max(5, d * 0.05)]\n        if close:\n            return sorted(close, key=lambda i: not i.get(\"master\"))[0]\n    sz = fp.get(\"size\")\n    if sz:\n        close = [i for i in same if i.get(\"size\") and abs(i[\"size\"] - sz) <= sz * 0.02]\n        if close:\n            return close[0]\n    same.sort(key=lambda i: (not i.get(\"master\"), -(i.get(\"duration\") or 0), -(i.get(\"size\") or 0)))\n    return same[0]\n\n\ndef format_sizes(fmts, dur):\n    \"\"\"Estimated download size per video height: {\"720\": {\"b\": bytes, \"a\": approx}}.\"\"\"\n    def fsize(f):\n        if f.get(\"filesize\"):\n            return f[\"filesize\"], False\n        if f.get(\"filesize_approx\"):\n            return f[\"filesize_approx\"], True\n        if f.get(\"tbr\") and dur:\n            return int(f[\"tbr\"] * 1000 / 8 * dur), True\n        return None, True\n    audio = [f for f in fmts if f.get(\"vcodec\") == \"none\" and f.get(\"acodec\") not in (None, \"none\")]\n    best_audio = max(audio, key=lambda f: f.get(\"abr\") or f.get(\"tbr\") or 0) if audio else None\n    sizes = {}\n    for f in fmts:\n        h = f.get(\"height\")\n        if not h or f.get(\"vcodec\") == \"none\":\n            continue\n        b, ap = fsize(f)\n        if not b:\n            continue\n        if f.get(\"acodec\") == \"none\" and best_audio:\n            ab, aap = fsize(best_audio)\n            if ab:\n                b, ap = b + ab, ap or aap\n        cur = sizes.get(str(h))\n        if not cur or b > cur[\"b\"]:\n            sizes[str(h)] = {\"b\": int(b), \"a\": ap}\n    # heights still unknown (or only estimated): ask the server for the real file size\n    want = {}\n    for f in fmts:\n        h = f.get(\"height\")\n        if (not h or f.get(\"vcodec\") == \"none\" or not f.get(\"url\")\n                or (f.get(\"protocol\") or \"https\") not in (\"https\", \"http\")):\n            continue\n        cur = sizes.get(str(h))\n        if cur and not cur[\"a\"]:\n            continue\n        if str(h) not in want or (f.get(\"tbr\") or 0) > (want[str(h)].get(\"tbr\") or 0):\n            want[str(h)] = f\n    if want:\n        from concurrent.futures import ThreadPoolExecutor\n        with ThreadPoolExecutor(max_workers=8) as ex:\n            res = dict(zip(want.keys(), ex.map(lambda f: http_size(f[\"url\"], f.get(\"http_headers\")), want.values())))\n        for h, b in res.items():\n            if b:\n                f = want[h]\n                if f.get(\"acodec\") == \"none\" and best_audio:\n                    ab, _ = fsize(best_audio)\n                    b += ab or 0\n                sizes[h] = {\"b\": b, \"a\": False}\n    return sizes\n\n\ndef http_size(url, headers=None):\n    try:\n        import requests\n        h = dict(headers or {})\n        h.setdefault(\"User-Agent\", UA())\n        h[\"Range\"] = \"bytes=0-0\"\n        r = requests.get(url, headers=h, timeout=15, stream=True)\n        cr, cl, st = r.headers.get(\"Content-Range\", \"\"), r.headers.get(\"Content-Length\"), r.status_code\n        r.close()\n        m = re.search(r\"/(\\d+)$\", cr)\n        if st == 206 and m:\n            return int(m.group(1))\n        if st == 200 and cl and int(cl) > 100_000:\n            return int(cl)\n    except Exception:\n        pass\n    return None\n\n\ndef probe_ytdlp(url):\n    cmd = YTDLP() + [\"-J\", \"--no-warnings\", \"--no-playlist\", \"--ignore-config\", \"--user-agent\", UA(), \"--\", url]\n    r = subprocess.run(cmd, capture_output=True, text=True, timeout=150)\n    if r.returncode != 0 or not r.stdout.strip():\n        return []\n    info = json.loads(r.stdout)\n    entries = info.get(\"entries\") if info.get(\"_type\") == \"playlist\" else [info]\n    out = []\n    for e in (entries or [])[:50]:\n        if not e:\n            continue\n        fmts = e.get(\"formats\") or []\n        heights = sorted({f[\"height\"] for f in fmts if f.get(\"height\") and f.get(\"vcodec\") != \"none\"}, reverse=True)\n        size = e.get(\"filesize\") or e.get(\"filesize_approx\")\n        out.append({\"kind\": \"page\", \"url\": e.get(\"webpage_url\") or e.get(\"url\") or url,\n                    \"title\": e.get(\"title\") or \"\", \"heights\": heights,\n                    \"sizes\": format_sizes(fmts, e.get(\"duration\")),\n                    \"duration\": e.get(\"duration\"), \"size\": size,\n                    \"drm\": bool(e.get(\"_has_drm\")), \"extractor\": e.get(\"extractor_key\", \"\"),\n                    \"headers\": {}, \"note\": \"\"})\n    return out\n\n\ndef run_analyze(url):\n    hook = CTX[\"hook\"]\n    last = {\"t\": 0.0, \"s\": \"\"}\n    lock = threading.Lock()\n\n    def stage(s):\n        with lock:\n            if s == last[\"s\"] or time.time() - last[\"t\"] < 1.5:\n                last[\"s\"] = s\n                return\n            last.update(s=s, t=time.time())\n        hook(\"/hook/analysis\", {\"stage\": s}, tries=1, timeout=10)\n\n    results = {\"yt\": [], \"sn\": [], \"title\": \"\", \"err\": []}\n\n    def run_yt():\n        try:\n            results[\"yt\"] = probe_ytdlp(url)\n        except Exception as e:\n            results[\"err\"].append(\"yt-dlp: \" + str(e)[:200])\n\n    def run_sniff():\n        try:\n            c, t, ck, bd = sniff(url, stage)\n            results[\"title\"] = t\n            stage(\"Checking the links that were found...\")\n            results[\"sn\"] = enrich(c, ck, bd)\n        except Exception as e:\n            log(\"[sniff] error:\", str(e)[:300])\n            results[\"err\"].append(\"Browser: \" + (str(e).splitlines() or [\"\"])[0][:200])\n\n    stage(\"Analyzing the page...\")\n    t1 = threading.Thread(target=run_yt, daemon=True)\n    t2 = threading.Thread(target=run_sniff, daemon=True)\n    t1.start(); t2.start(); t1.join(); t2.join()\n\n    title = results[\"title\"] or (results[\"yt\"][0][\"title\"] if results[\"yt\"] else \"\")\n    items = []\n    for i in results[\"yt\"]:\n        i[\"source\"] = \"yt-dlp\"\n        items.append(i)\n    seen = {i[\"url\"] for i in items}\n    for i in results[\"sn\"]:\n        if i[\"url\"] not in seen:\n            i[\"source\"] = \"browser\"\n            i[\"fp\"] = {\"kind\": i[\"kind\"], \"path\": urllib.parse.urlparse(i[\"url\"]).path,\n                       \"master\": bool(i.get(\"master\")), \"duration\": i.get(\"duration\"), \"size\": i.get(\"size\")}\n            items.append(i)\n    for n, i in enumerate(items):\n        i[\"idx\"] = n\n        base = i.get(\"title\") or title or \"video\"\n        i[\"name\"] = safe_name(base if (i.get(\"title\") or len(items) == 1) else f\"{base} {n + 1}\")\n        i.pop(\"local_media\", None)\n        i.pop(\"probe_size\", None)\n    hook(\"/hook/analysis\", {\"status\": \"done\", \"items\": items, \"title\": title,\n                            \"error\": \" | \".join(results[\"err\"]) if not items else \"\",\n                            \"warnings\": results[\"err\"]}, tries=6)\n    log(f\"analysis done: {len(items)} item(s)\")\n\n\n# ---------------------------------------------------------------- download with yt-dlp\ndef absolutize(text, base):\n    out = []\n    for line in text.splitlines():\n        t = line.strip()\n        if t and not t.startswith(\"#\"):\n            out.append(urllib.parse.urljoin(base, t))\n        elif 'URI=\"' in t:\n            out.append(re.sub(r'URI=\"([^\"]+)\"', lambda mm: 'URI=\"%s\"' % urllib.parse.urljoin(base, mm.group(1)), t))\n        else:\n            out.append(line)\n    return \"\\n\".join(out) + \"\\n\"\n\n\ndef write_local(bodies, item, tmp):\n    lm = item.get(\"local_media\")\n    if not lm or lm not in (bodies or {}):\n        return None\n    p = tmp / \"local.m3u8\"\n    p.write_text(absolutize(bodies[lm], lm), encoding=\"utf-8\")\n    return p\n\n\ndef build_cmd(url, name, out, tmp, fmt, headers, cookies_txt, local, source):\n    cfg = CTX[\"cfg\"]\n    cmd = YTDLP() + [\"--newline\", \"--progress\", \"--no-colors\", \"--no-playlist\", \"--no-mtime\",\n                     \"--continue\", \"--ignore-config\", \"--paths\", \"home:\" + str(out), \"--paths\", \"temp:\" + str(tmp),\n                     \"-o\", name.replace(\"%\", \"%%\") + \".%(ext)s\", \"--merge-output-format\", \"mp4/mkv\",\n                     \"--concurrent-fragments\", str(int(cfg.get(\"frag\") or 10)),\n                     \"--retries\", \"20\", \"--fragment-retries\", \"50\", \"--retry-sleep\", \"fragment:2\",\n                     \"--progress-template\", CTX[\"prog\"], \"--user-agent\", headers.get(\"user-agent\") or UA()]\n    if headers.get(\"referer\"):\n        cmd += [\"--referer\", headers[\"referer\"]]\n    if headers.get(\"origin\"):\n        cmd += [\"--add-header\", \"Origin:\" + headers[\"origin\"]]\n    if cookies_txt:\n        cp = tmp / \"cookies.txt\"\n        cp.write_text(cookies_txt, encoding=\"utf-8\")\n        cmd += [\"--cookies\", str(cp)]\n    if fmt:\n        cmd += [\"-f\", fmt]\n    if source in (\"browser\", \"direct\") and can_impersonate():\n        cmd += [\"--impersonate\", \"chrome\"]\n    sp = float(cfg.get(\"speed_mb\") or 0)\n    if sp > 0:\n        cmd += [\"--limit-rate\", f\"{int(sp * 1024)}K\"]\n    if local and local.exists():\n        cmd += [\"--enable-file-urls\"]\n        url = \"file://\" + str(local)\n    return cmd + [\"--\", url]\n\n\ndef run_stream(job):\n    rep, UserError = CTX[\"rep\"], CTX[\"UserError\"]\n    o = job.get(\"opts\") or {}\n    source = o.get(\"source\") or \"direct\"\n    work = CTX[\"work\"]\n    out, tmp = work / \"out\", work / \"tmp\"\n    shutil.rmtree(out, ignore_errors=True)\n    out.mkdir(parents=True, exist_ok=True)\n    tmp.mkdir(parents=True, exist_ok=True)\n    folder = o.get(\"subdir\") or \"\"\n    name = safe_name(job.get(\"name\") or job.get(\"title\") or os.path.basename(urllib.parse.urlparse(job[\"url\"]).path) or \"video\")\n    height = o.get(\"height\") or 0\n    url, headers = job[\"url\"], dict(o.get(\"headers\") or {})\n    cookies_txt, local = \"\", None\n    page_url = o.get(\"page_url\")\n\n    if source == \"browser\" and page_url:\n        # the link captured during analysis was made for another machine: capture a fresh one here\n        rep.set(stage=\"Getting a fresh link from the site...\")\n        try:\n            cands, _t, cookies, bodies = sniff(page_url, lambda s: rep.set(stage=s))\n            items = enrich(cands, cookies, bodies)\n            m = pick_match(o.get(\"fp\") or {}, items)\n            if m:\n                url, headers = m[\"url\"], dict(m.get(\"headers\") or {})\n                CTX[\"mask\"](url)\n                cookies_txt = cookies_to_netscape(cookies)\n                local = write_local(bodies, m, tmp)\n                log(\"[stream] got a fresh link\")\n            else:\n                log(\"[stream] matching video not found again on the page, using the old link\")\n        except Exception as e:\n            log(\"[stream] refresh failed:\", str(e)[:200])\n    elif source == \"yt-dlp\" and CTX.get(\"cookies\"):\n        cookies_txt = CTX[\"cookies\"]\n\n    fmt = \"bv*+ba/b\" if source == \"direct\" else fmt_for_height(height)\n    rep.set(stage=\"Downloading\", phase=\"download\")\n    cmd = build_cmd(url, name, out, tmp, fmt, headers, cookies_txt, local, source)\n    rc, err, _ = CTX[\"run_ytdlp\"](cmd)\n    if CTX[\"stop\"].is_set():\n        return []\n    if rc == 0:\n        files = sorted((f for f in out.rglob(\"*\") if f.is_file()), key=lambda f: -f.stat().st_size)\n        if files:\n            return [(f, folder) for f in files]\n        err = err or \"yt-dlp produced no file\"\n    err = err or f\"yt-dlp stopped with code {rc}\"\n    blocked = bool(re.search(r\"HTTP Error 4\\d\\d|Gone|Forbidden|impersonat|403\", err))\n    if source == \"browser\" and page_url and CTX[\"cfg\"].get(\"browser_fallback\", True):\n        log(f\"[stream] yt-dlp failed ({err[:80]}) -> browser download mode\")\n        shutil.rmtree(out, ignore_errors=True)\n        out.mkdir(parents=True, exist_ok=True)\n        final = browser_download(job, page_url, name, height, out)\n        return [(final, folder)]\n    raise UserError(err[:300], retry=not blocked)\n\n\n# ---------------------------------------------------------------- browser download mode\nJS_FETCH = \"\"\"async (items) => {\n  const out = new Array(items.length);\n  await Promise.all(items.map(async (it, i) => {\n    try {\n      const r = await fetch(it.u, {headers: it.h || {}, cache: 'no-store'});\n      if (!r.ok && r.status !== 206) { out[i] = {s: r.status}; return; }\n      const b = new Uint8Array(await r.arrayBuffer());\n      let s = ''; const C = 0x8000;\n      for (let k = 0; k < b.length; k += C) s += String.fromCharCode.apply(null, b.subarray(k, k + C));\n      out[i] = {s: r.status, b: btoa(s)};\n    } catch (e) { out[i] = {s: 0, e: String(e)}; }\n  }));\n  return out;\n}\"\"\"\nJS_POOL = \"\"\"async ({items, conc, retries}) => {\n  let next = 0, stop = false, fatal = null, retried = 0, codes = {};\n  async function one(it) {\n    for (let a = 0; a <= retries; a++) {\n      try {\n        const r = await fetch(it.u, {headers: it.h || {}, cache: 'no-store'});\n        if (r.status === 416) return {s: 416, b: ''};\n        if (r.ok || r.status === 206) {\n          const b = new Uint8Array(await r.arrayBuffer());\n          let s = ''; const C = 0x8000;\n          for (let k = 0; k < b.length; k += C) s += String.fromCharCode.apply(null, b.subarray(k, k + C));\n          return {s: r.status, b: btoa(s)};\n        }\n        codes[r.status] = (codes[r.status] || 0) + 1;\n        if (a === retries) return {s: r.status, e: 'HTTP ' + r.status};\n      } catch (e) { codes['net'] = (codes['net'] || 0) + 1; if (a === retries) return {s: 0, e: String(e)}; }\n      retried++;\n      if (stop) return {s: 0, e: 'stopped'};\n      await new Promise(res => setTimeout(res, 1500 * (a + 1)));\n    }\n  }\n  async function worker() {\n    while (!stop && next < items.length) {\n      const it = items[next++];\n      const res = await one(it);\n      if (stop) break;\n      const ans = await window.__sdl_save(it.k, res.s, res.b === undefined ? null : res.b, res.e || '');\n      if (ans === 'stop') stop = true;\n      else if (ans === 'fatal') { stop = true; fatal = res.e || ('HTTP ' + res.s); }\n    }\n  }\n  await Promise.all(Array.from({length: Math.min(conc, items.length)}, worker));\n  return {fatal, retried, codes};\n}\"\"\"\n\n\nclass DLStop(Exception):\n    pass\n\n\ndef check_stop():\n    if CTX[\"stop\"].is_set():\n        raise DLStop()\n\n\nclass BrowserFetcher:\n    \"\"\"Downloads URLs with fetch() inside the page frame that played the video.\"\"\"\n\n    def __init__(self, frames, page=None):\n        self.frames = [f for f in frames if f is not None]\n        self.i = 0\n        self.handler = None\n        if page is not None:\n            page.expose_function(\"__sdl_save\", self._save)\n\n    def _save(self, k, st, b64, err):\n        try:\n            return self.handler(k, st, b64, err) if self.handler else \"stop\"\n        except Exception as e:\n            log(\"[browser] save callback:\", e)\n            return \"fatal\"\n\n    def frame(self):\n        return self.frames[self.i]\n\n    def get(self, reqs):\n        payload = [{\"u\": r, \"h\": {}} if isinstance(r, str) else {\"u\": r[0], \"h\": r[1]} for r in reqs]\n        last = None\n        for k in range(self.i, len(self.frames)):\n            try:\n                res = self.frames[k].evaluate(JS_FETCH, payload)\n            except Exception as e:\n                last = str(e)\n                continue\n            if all(x.get(\"s\") == 0 for x in res) and k + 1 < len(self.frames):\n                last = res[0].get(\"e\")\n                continue\n            self.i = k\n            return [(x.get(\"s\", 0), base64.b64decode(x[\"b\"]) if x.get(\"b\") is not None else None, x.get(\"e\"))\n                    for x in res]\n        return [(0, None, last or \"no usable frame\")] * len(reqs)\n\n    def text(self, url):\n        st, b, e = self.get([url])[0]\n        if b is None:\n            raise RuntimeError(f\"Fetching a playlist failed (status {st} {e or ''})\")\n        return b.decode(\"utf-8\", \"replace\")\n\n\nclass Progress:\n    def __init__(self, total_units, total_bytes=None):\n        self.units, self.tbytes = total_units, total_bytes\n        self.done, self.bytes = 0, 0\n        self.samples = []\n\n    def add(self, units, nbytes, counted=True):\n        self.done += units\n        self.bytes += nbytes\n        now = time.time()\n        if counted:\n            self.samples.append((now, nbytes))\n        self.samples = [x for x in self.samples if now - x[0] < 10]\n        span = max(1.0, now - self.samples[0][0]) if self.samples else 1.0\n        speed = sum(x[1] for x in self.samples) / span if self.samples else 0\n        pct = self.done / self.units * 100 if self.units else None\n        total = self.tbytes or (self.bytes / self.done * self.units if self.done else 0)\n        eta = (total - self.bytes) / speed if speed and total else None\n        CTX[\"rep\"].set(phase=\"download\", stage=\"Browser mode: downloading pieces\",\n                       pct=round(min(pct, 99.9), 1) if pct is not None else None,\n                       done=self.bytes, total=total, speed=speed, eta=eta)\n\n\ndef hls_attr(line, key):\n    m = re.search(key + r'=(\"([^\"]*)\"|[^,]*)', line)\n    return (m.group(2) if m.group(2) is not None else m.group(1)) if m else None\n\n\ndef _write_part(path, data):\n    with open(str(path) + \".part\", \"wb\") as f:\n        f.write(data)\n    os.replace(str(path) + \".part\", path)\n\n\ndef fetch_parts(fetcher, jobs_list, prog, conc):\n    \"\"\"jobs_list: [(url_or_(url,headers), path)] -> downloads missing files in parallel.\"\"\"\n    todo = []\n    for req, path in jobs_list:\n        if os.path.exists(path) and os.path.getsize(path) > 0:\n            prog.add(1, os.path.getsize(path), counted=False)\n        else:\n            todo.append((req, path))\n    if not todo:\n        return\n    check_stop()\n    first_req, first_path = todo[0]\n    for attempt in range(4):\n        st, data, err = fetcher.get([first_req])[0]\n        if st == 416:\n            data = b\"\"\n        if data is not None and st in (200, 206, 416):\n            _write_part(first_path, data)\n            prog.add(1, len(data))\n            break\n        check_stop()\n        if attempt == 3:\n            raise RuntimeError(f\"Segment download failed (status {st} {err or ''})\")\n        time.sleep(2 + attempt * 2)\n    rest = todo[1:]\n    if not rest:\n        return\n    paths = [p for _, p in rest]\n    errors = []\n\n    def handler(k, st, b64, err):\n        if CTX[\"stop\"].is_set():\n            return \"stop\"\n        if st in (200, 206, 416) and b64 is not None:\n            data = base64.b64decode(b64) if b64 else b\"\"\n            _write_part(paths[k], data)\n            prog.add(1, len(data))\n            return \"ok\"\n        errors.append(f\"status {st} {err}\")\n        return \"fatal\"\n\n    fetcher.handler = handler\n    items = []\n    for k, (req, _) in enumerate(rest):\n        u, h = (req, {}) if isinstance(req, str) else req\n        items.append({\"u\": u, \"h\": h, \"k\": k})\n    log(f\"[browser] {len(items)} parts, {conc} parallel connections\")\n    try:\n        res = fetcher.frame().evaluate(JS_POOL, {\"items\": items, \"conc\": conc, \"retries\": 5})\n    finally:\n        fetcher.handler = None\n    check_stop()\n    if (res and res.get(\"fatal\")) or errors:\n        raise RuntimeError(\"Segment download failed (\" + (errors[0] if errors else str(res.get(\"fatal\"))) + \")\")\n    missing = [p for p in paths if not os.path.exists(p)]\n    if missing:\n        raise RuntimeError(f\"{len(missing)} segments could not be downloaded\")\n\n\ndef hls_via_browser(item, fetcher, bodies, tmp, height, batch):\n    url = item[\"url\"]\n    text = bodies.get(url) or fetcher.text(url)\n    audio_url = None\n    if \"#EXT-X-STREAM-INF\" in text:\n        lines = [x.strip() for x in text.splitlines()]\n        variants, audio = [], {}\n        for i, l in enumerate(lines):\n            if l.startswith(\"#EXT-X-MEDIA\") and hls_attr(l, \"TYPE\") == \"AUDIO\" and hls_attr(l, \"URI\"):\n                g = hls_attr(l, \"GROUP-ID\")\n                if g not in audio or hls_attr(l, \"DEFAULT\") == \"YES\":\n                    audio[g] = urllib.parse.urljoin(url, hls_attr(l, \"URI\"))\n            if l.startswith(\"#EXT-X-STREAM-INF\"):\n                uri = next((x for x in lines[i + 1:] if x and not x.startswith(\"#\")), None)\n                res = hls_attr(l, \"RESOLUTION\")\n                h = int(res.split(\"x\")[1]) if res and \"x\" in res else 0\n                bw = int(hls_attr(l, \"BANDWIDTH\") or 0)\n                if uri:\n                    variants.append((h, bw, urllib.parse.urljoin(url, uri), hls_attr(l, \"AUDIO\")))\n        if not variants:\n            raise RuntimeError(\"The playlist is empty\")\n        cand = [v for v in variants if height and v[0] and v[0] <= int(height)] or variants\n        h, bw, vurl, ag = max(cand, key=lambda v: (v[0], v[1]))\n        audio_url = audio.get(ag) if ag else None\n        log(f\"[browser] variant {h or '?'}p\")\n        url, text = vurl, bodies.get(vurl) or fetcher.text(vurl)\n    tracks = [(\"v\", url, text)]\n    if audio_url:\n        tracks.append((\"a\", audio_url, bodies.get(audio_url) or fetcher.text(audio_url)))\n\n    local_lists, all_parts = [], []\n    for tag, base, body in tracks:\n        if m3u8_drm(body):\n            raise CTX[\"UserError\"](\"This video is DRM protected and cannot be downloaded\", retry=False)\n        out, n = [], 0\n        for line in body.splitlines():\n            t = line.strip()\n            if not t:\n                continue\n            if t.startswith((\"#EXT-X-KEY\", \"#EXT-X-MAP\")) and 'URI=\"' in t:\n                ku = urllib.parse.urljoin(base, hls_attr(t, \"URI\"))\n                kp = os.path.join(tmp, f\"{tag}_{'key' if 'KEY' in t else 'init'}{n}.bin\")\n                n += 1\n                all_parts.append((ku, kp))\n                t = re.sub(r'URI=\"[^\"]*\"', 'URI=\"%s\"' % kp, t)\n                out.append(t)\n            elif t.startswith(\"#\"):\n                out.append(t)\n            else:\n                sp = os.path.join(tmp, f\"{tag}_{n:06d}.seg\")\n                n += 1\n                all_parts.append((urllib.parse.urljoin(base, t), sp))\n                out.append(sp)\n        lp = os.path.join(tmp, f\"{tag}.m3u8\")\n        with open(lp, \"w\", encoding=\"utf-8\") as f:\n            f.write(\"\\n\".join(out) + \"\\n\")\n        local_lists.append(lp)\n    prog = Progress(len(all_parts))\n    fetch_parts(fetcher, all_parts, prog, batch)\n    return local_lists\n\n\ndef file_via_browser(item, fetcher, tmp, batch):\n    CH = 4 * 1024 * 1024\n    size = item.get(\"size\")\n    if not size:\n        try:\n            pr = fetcher.frame().evaluate(JS_PROBE, item[\"url\"])\n            m = re.search(r\"/(\\d+)$\", (pr or {}).get(\"cr\") or \"\")\n            if m:\n                size = int(m.group(1))\n        except Exception:\n            pass\n    if size:\n        n = (size + CH - 1) // CH\n        parts = [((item[\"url\"], {\"Range\": f\"bytes={k * CH}-{min(size, (k + 1) * CH) - 1}\"}),\n                  os.path.join(tmp, f\"c_{k:06d}.bin\")) for k in range(n)]\n        fetch_parts(fetcher, parts, Progress(n, size), batch)\n        return [p for _, p in parts]\n    prog = Progress(0, None)\n    k, parts, done = 0, [], False\n    while not done:\n        check_stop()\n        group = []\n        for _ in range(batch):\n            p = os.path.join(tmp, f\"c_{k:06d}.bin\")\n            group.append(((item[\"url\"], {\"Range\": f\"bytes={k * CH}-{(k + 1) * CH - 1}\"}), p, k))\n            k += 1\n        fetch_parts(fetcher, [(r, p) for r, p, _ in group], prog, batch)\n        for _, p, _ in group:\n            parts.append(p)\n            sz = os.path.getsize(p)\n            if sz > CH:          # server ignored Range and sent the whole file\n                parts = [p]\n                done = True\n                break\n            if sz < CH:          # short chunk = end of file\n                done = True\n                break\n    return parts\n\n\ndef browser_download(job, page_url, name, height, out):\n    o = job.get(\"opts\") or {}\n    rep = CTX[\"rep\"]\n    rep.set(stage=\"Browser mode: opening the page...\")\n    tmp = CTX[\"work\"] / \"browser\"\n    shutil.rmtree(tmp, ignore_errors=True)\n    tmp.mkdir(parents=True, exist_ok=True)\n    batch = max(2, min(32, int(CTX[\"cfg\"].get(\"frag\") or 10)))\n\n    def work(page, cands, cookies, bodies, frame_of):\n        check_stop()\n        for fr in page.frames:\n            try:\n                fr.evaluate(JS_PAUSE)\n            except Exception:\n                pass\n        items = enrich(cands, cookies, bodies)\n        it = pick_match(o.get(\"fp\") or {}, items)\n        if not it:\n            raise CTX[\"UserError\"](\"No video was found on the page\")\n        frames = [frame_of.get(it[\"url\"])] + list(page.frames)\n        seen, uniq = set(), []\n        for f in frames:\n            if f is not None and id(f) not in seen:\n                seen.add(id(f))\n                uniq.append(f)\n        fetcher = BrowserFetcher(uniq, page)\n        rep.set(stage=\"Browser mode: downloading pieces...\")\n        if it[\"kind\"] == \"hls\":\n            return \"hls\", hls_via_browser(it, fetcher, bodies, str(tmp), height, batch)\n        if it[\"kind\"] == \"file\":\n            return \"file\", file_via_browser(it, fetcher, str(tmp), batch)\n        raise CTX[\"UserError\"](\"This stream type (DASH) is not supported in browser mode\", retry=False)\n\n    kind, data = sniff(page_url, lambda s: rep.set(stage=s), on_ready=work)\n    check_stop()\n    rep.set(stage=\"Building the final file...\", speed=0, eta=None)\n    out_tmp = tmp / \"out.mp4\"\n    if kind == \"hls\":\n        cmd = [\"ffmpeg\", \"-y\", \"-hide_banner\", \"-loglevel\", \"error\"]\n        for lp in data:\n            cmd += [\"-allowed_extensions\", \"ALL\", \"-protocol_whitelist\", \"file,crypto,data\", \"-i\", lp]\n        cmd += [\"-map\", \"0:v?\", \"-map\", (\"1:a?\" if len(data) > 1 else \"0:a?\"), \"-c\", \"copy\",\n                \"-bsf:a\", \"aac_adtstoasc\", \"-movflags\", \"+faststart\", str(out_tmp)]\n        r = subprocess.run(cmd, capture_output=True, text=True)\n        if r.returncode != 0:\n            i = cmd.index(\"-bsf:a\")\n            r = subprocess.run(cmd[:i] + cmd[i + 2:], capture_output=True, text=True)\n        if r.returncode != 0:\n            log(\"[ffmpeg]\", r.stderr[-500:])\n            raise RuntimeError(\"Merging the pieces with ffmpeg failed\")\n    else:\n        with open(out_tmp, \"wb\") as dst:\n            for p in data:\n                with open(p, \"rb\") as f:\n                    shutil.copyfileobj(f, dst, 4 * 1024 * 1024)\n    final = out / f\"{name}.mp4\"\n    shutil.move(str(out_tmp), final)\n    shutil.rmtree(tmp, ignore_errors=True)\n    return final\n",
  "runner/setup.sh": "#!/usr/bin/env bash\n# Lagor - installs only what this kind of job needs (runs inside GitHub Actions)\nKIND=\"${1:-}\"\nexport DEBIAN_FRONTEND=noninteractive\necho \"$HOME/.local/bin\" >> \"$GITHUB_PATH\"\nexport PATH=\"$HOME/.local/bin:$PATH\"\n\nPIP_PKGS=\"requests\"\nAPT_PKGS=\"\"\ncase \"$KIND\" in\n  ping)        exit 0 ;;\n  dl|tr)       command -v aria2c >/dev/null || APT_PKGS=\"aria2\" ;;\n  yt|tw|mprobe) PIP_PKGS=\"requests yt-dlp[default]\"\n               command -v ffmpeg >/dev/null || APT_PKGS=\"ffmpeg\" ;;\n  st|analyze)  PIP_PKGS=\"requests yt-dlp[default,curl-cffi] playwright\"\n               command -v ffmpeg >/dev/null || APT_PKGS=\"ffmpeg\" ;;\nesac\n\n# python packages and system tools install at the same time\npython3 -m pip install -q -U --user --break-system-packages $PIP_PKGS &\nPIP=$!\n\nif [ -n \"$APT_PKGS\" ]; then\n  sudo -E apt-get install -y -qq --no-install-recommends $APT_PKGS >/dev/null 2>&1 || {\n    sudo -E apt-get update -qq >/dev/null\n    sudo -E apt-get install -y -qq --no-install-recommends $APT_PKGS >/dev/null\n  }\nfi\n\nwait $PIP || { echo \"pip install failed, retrying\"; python3 -m pip install -q -U --user --break-system-packages $PIP_PKGS; }\n\nif [ \"$KIND\" = \"st\" ] || [ \"$KIND\" = \"analyze\" ]; then\n  # Google Chrome is preinstalled on GitHub runners; only fetch Chromium when it is missing\n  if ! command -v google-chrome >/dev/null && ! command -v google-chrome-stable >/dev/null; then\n    python3 -m playwright install --with-deps chromium\n  fi\nfi\necho \"tools ready for: $KIND\"\n"
};

// ================================================================== entry
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/dl/')) return await serveDownload(request, env, ctx, url);
      if (!env.LAGOR) return plain('Durable Object binding LAGOR is missing. Deploy with the wrangler.toml from the Lagor files.', 500);
      const stub = env.LAGOR.get(env.LAGOR.idFromName('main'));
      return await stub.fetch(request);
    } catch (e) {
      return plain('error: ' + (e.stack || e), 500);
    }
  },
};

// ================================================================== Durable Object (all panel state)
export class LagorDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.live = new Map();     // job id -> live progress (memory only)
    this.sigs = new Map();     // file id -> download link
    this.fails = new Map();    // ip -> [login failure times]
    this.ticking = null;
    this.again = false;
    state.blockConcurrencyWhile(() => this.load());
  }

  // ---------------------------------------------------------------- storage
  async load() {
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, j TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, f TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS sessions (tok TEXT PRIMARY KEY, exp INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS analyses (id TEXT PRIMARY KEY, a TEXT)');
    this.kv = {};
    for (const r of this.sql.exec('SELECT k, v FROM kv').toArray()) this.kv[r.k] = r.v;
    this.jobs = new Map();
    for (const r of this.sql.exec('SELECT j FROM jobs').toArray()) { const j = JSON.parse(r.j); this.jobs.set(j.id, j); }
    this.files = new Map();
    for (const r of this.sql.exec('SELECT f FROM files').toArray()) { const f = JSON.parse(r.f); this.files.set(f.id, f); }
    this.analyses = new Map();
    for (const r of this.sql.exec('SELECT a FROM analyses').toArray()) { const a = JSON.parse(r.a); this.analyses.set(a.id, a); }
    const now = Date.now();
    this.sessions = new Map();
    for (const r of this.sql.exec('SELECT tok, exp FROM sessions').toArray()) {
      if (r.exp > now) this.sessions.set(r.tok, r.exp);
    }
    this.sql.exec('DELETE FROM sessions WHERE exp <= ?', now);

    this.cfg = mergeCfg(this.getJSON('cfg', {}));
    if (!this.kv.auth) await this.setAuth('admin', 'admin');
    if (!this.kv.key) this.setKV('key', randomHex(24));
    this.hidden = new Set(this.getJSON('hidden', []));
    this.visited = new Set(this.getJSON('visited', []));
    for (const j of this.jobs.values()) {
      if (ACTIVE.includes(j.status)) this.live.set(j.id, { hb: now }); // grace period after a restart
    }
  }

  setKV(k, v) { this.kv[k] = v; this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, v); }
  getJSON(k, def) { try { return this.kv[k] ? JSON.parse(this.kv[k]) : def; } catch { return def; } }
  setJSON(k, v) { this.setKV(k, JSON.stringify(v)); }
  saveJob(j) { this.jobs.set(j.id, j); this.sql.exec('INSERT OR REPLACE INTO jobs (id, j) VALUES (?, ?)', j.id, JSON.stringify(j)); }
  dropJob(id) { this.jobs.delete(id); this.live.delete(id); this.sql.exec('DELETE FROM jobs WHERE id = ?', id); }
  saveFile(f) { this.files.set(f.id, f); this.sql.exec('INSERT OR REPLACE INTO files (id, f) VALUES (?, ?)', f.id, JSON.stringify(f)); }
  dropFile(id) { this.files.delete(id); this.sigs.delete(id); this.sql.exec('DELETE FROM files WHERE id = ?', id); }
  saveAnalysis(a) { this.analyses.set(a.id, a); this.sql.exec('INSERT OR REPLACE INTO analyses (id, a) VALUES (?, ?)', a.id, JSON.stringify(a)); }
  dropAnalysis(id) { this.analyses.delete(id); this.sql.exec('DELETE FROM analyses WHERE id = ?', id); }
  keepHours() {
    const h = Number(this.kv.keep_hours ?? DEFAULT_KEEP_HOURS);
    return Number.isFinite(h) && h >= 0 ? h : DEFAULT_KEEP_HOURS;
  }
  expFor(created) {
    const h = this.keepHours();
    return h ? created + h * 3600 * 1000 : NEVER;
  }
  saveFileMeta() { this.setJSON('hidden', [...this.hidden]); this.setJSON('visited', [...this.visited]); }

  async setAuth(user, pw) {
    const salt = randomHex(16);
    this.setJSON('auth', { user, salt, hash: await hashPw(pw, salt) });
  }

  // ---------------------------------------------------------------- http
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path.startsWith('/hook/')) return await this.hook(request, path);
      if (path === '/login') {
        if (this.authed(request)) return redirect('/');
        return html(LOGIN_HTML);
      }
      if (path === '/api/login' && request.method === 'POST') return await this.login(request);
      if (path === '/' || path === '/index.html') {
        if (!this.authed(request)) return redirect('/login');
        this.rememberOrigin(url);
        return html(INDEX_HTML);
      }
      if (path.startsWith('/api/')) {
        if (!this.authed(request)) return json({ error: 'Unauthorized' }, 401);
        if (request.method === 'POST' && request.headers.get('X-Lagor') !== '1') return json({ error: 'Bad request' }, 400);
        this.rememberOrigin(url);
        return await this.api(request, url, path);
      }
      if (path === '/favicon.ico') return new Response(null, { status: 204 });
      return redirect('/');
    } catch (e) {
      if (e instanceof ApiError) return json({ error: e.message }, e.status || 400);
      console.log('error:', e.stack || e);
      return json({ error: String(e.message || e) }, 500);
    }
  }

  rememberOrigin(url) {
    if (this.kv.base !== url.origin) this.setKV('base', url.origin);
  }

  token(request) {
    const m = /(?:^|;\s*)lagor_sid=([A-Za-z0-9_-]+)/.exec(request.headers.get('Cookie') || '');
    return m ? m[1] : '';
  }

  authed(request) {
    const exp = this.sessions.get(this.token(request));
    return !!exp && exp > Date.now();
  }

  async login(request) {
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const now = Date.now();
    const list = (this.fails.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
    if (list.length >= 5) {
      return json({ error: 'Too many wrong attempts. Try again in ' + Math.ceil((list[0] + 600000 - now) / 60000) + ' minutes.' }, 429);
    }
    const data = await readJSON(request);
    const auth = this.getJSON('auth', {});
    const okUser = safeEqual(String(data.username || ''), auth.user || '');
    const okPw = safeEqual(await hashPw(String(data.password || ''), auth.salt || ''), auth.hash || '');
    if (!okUser || !okPw) {
      list.push(now);
      this.fails.set(ip, list);
      await sleep(800);
      return json({ error: 'Invalid username or password' }, 401);
    }
    this.fails.delete(ip);
    const tok = randomToken();
    const exp = now + SESSION_SECONDS * 1000;
    this.sessions.set(tok, exp);
    this.sql.exec('INSERT OR REPLACE INTO sessions (tok, exp) VALUES (?, ?)', tok, exp);
    return json({ ok: true }, 200, {
      'Set-Cookie': `lagor_sid=${tok}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}`,
    });
  }

  // ---------------------------------------------------------------- panel API
  async api(request, url, path) {
    const method = request.method;
    const data = method === 'POST' ? await readJSON(request) : {};
    let m;

    if (path === '/api/logout') {
      const tok = this.token(request);
      this.sessions.delete(tok);
      this.sql.exec('DELETE FROM sessions WHERE tok = ?', tok);
      return json({ ok: true }, 200, { 'Set-Cookie': 'lagor_sid=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0' });
    }
    if (path === '/api/state') return json(await this.stateView());

    if (path === '/api/add' && method === 'POST') {
      const j = this.addJob(data);
      await this.tick();
      return json({ ok: true, id: j.id });
    }
    if ((m = /^\/api\/job\/([0-9a-f]+)\/(start|resume|pause|retry|restart|remove|delete)$/.exec(path)) && method === 'POST') {
      const j = this.jobs.get(m[1]);
      if (!j) throw new ApiError('Download not found');
      await this.jobAction(j, m[2]);
      await this.tick();
      return json({ ok: true });
    }
    if (path === '/api/bulk' && method === 'POST') {
      await this.bulk(String(data.kind), String(data.action), String(data.scope || 'all'), data.ids || []);
      await this.tick();
      return json({ ok: true });
    }
    if ((m = /^\/api\/settings\/(dl|tr|yt|tw|st)$/.exec(path)) && method === 'POST') {
      this.saveSettings(m[1], data);
      await this.tick();
      return json({ ok: true, cfg: this.cfg });
    }
    if (path === '/api/cookies' && method === 'POST') {
      if (data.clear) this.setKV('cookies', '');
      else {
        const txt = String(data.text || '');
        if (txt.length > 2000000) throw new ApiError('File is too large');
        const fresh = parseCookies(txt);
        if (!fresh.size) throw new ApiError('No valid cookie lines found. Use the Netscape cookies.txt format');
        const merged = parseCookies(this.kv.cookies || '');
        for (const [k, v] of fresh) merged.set(k, v);   // new cookies replace old ones, other sites are kept
        this.setKV('cookies', '# Netscape HTTP Cookie File\n' + [...merged.values()].join('\n') + '\n');
      }
      return json({ ok: true, cookies_set: !!this.kv.cookies, cookies_info: cookieSummary(this.kv.cookies) });
    }

    // YouTube / Twitter: list the qualities and their sizes before downloading
    if ((m = /^\/api\/m\/(yt|tw)\/probe$/.exec(path)) && method === 'POST') {
      const target = checkMediaUrl(m[1], data.url);
      const a = { id: 'x' + randomHex(6), kind: 'media', site: m[1], url: target, status: 'running',
        stage: 'Waiting for a GitHub runner...', items: [], info: null, title: '', error: '', warnings: [], created: Date.now() };
      this.saveAnalysis(a);
      const r = await this.dispatch({ id: a.id, kind: 'mprobe', attempt: 1 });
      if (!r.ok) { a.status = 'done'; a.error = r.error; a.stage = ''; this.saveAnalysis(a); }
      await this.tick();
      return json({ id: a.id });
    }

    // stream analyzer
    if (path === '/api/s/analyze' && method === 'POST') {
      const target = String(data.url || '').trim();
      if (!/^https?:\/\/[^\s]+$/i.test(target)) throw new ApiError('The link must start with http:// or https://');
      const a = { id: 'x' + randomHex(6), url: target, status: 'running', stage: 'Waiting for a GitHub runner...',
        items: [], title: '', error: '', warnings: [], created: Date.now(), attempt: 1 };
      this.saveAnalysis(a);
      const r = await this.dispatch({ id: a.id, kind: 'analyze', attempt: 1 });
      if (!r.ok) { a.status = 'done'; a.error = r.error; a.stage = ''; this.saveAnalysis(a); }
      await this.tick();
      return json({ id: a.id });
    }
    if ((m = /^\/api\/s\/analyze\/(x[0-9a-f]+)$/.exec(path))) {
      const a = this.analyses.get(m[1]);
      if (!a) throw new ApiError('Analysis not found', 404);
      if (a.status === 'running' && Date.now() - (a.hb || a.created) > START_TIMEOUT) {
        a.status = 'done'; a.error = 'GitHub did not finish the analysis in time (check the Actions tab of your repo)'; a.stage = '';
        this.saveAnalysis(a);
      }
      return json({ id: a.id, status: a.status, stage: a.stage, title: a.title, error: a.error, warnings: a.warnings || [],
        items: (a.items || []).map(publicItem), info: a.info || null });
    }

    // files
    if (path === '/api/files') {
      for (const f of this.files.values()) await this.link(f);
      return json(this.listFiles(url.searchParams.get('path') || ''));
    }
    if (path === '/api/files/visit' && method === 'POST') {
      const rel = cleanRel(data.path);
      if (rel && !this.visited.has(rel)) { this.visited.add(rel); this.saveFileMeta(); }
      return json({ ok: true });
    }
    if (path === '/api/files/hide' && method === 'POST') {
      for (const r of (data.paths || []).slice(0, 5000)) { const rel = cleanRel(r); if (rel) this.hidden.add(rel); }
      this.saveFileMeta();
      return json({ ok: true });
    }
    if (path === '/api/files/restore' && method === 'POST') {
      const rel = cleanRel(data.path);
      for (const h of [...this.hidden]) if (parentOf(h) === rel) this.hidden.delete(h);
      this.saveFileMeta();
      return json({ ok: true });
    }
    if (path === '/api/files/delete' && method === 'POST') {
      const r = await this.deletePaths((data.paths || []).slice(0, 5000).map(cleanRel).filter(Boolean));
      return json({ ok: true, deleted: r.n, error: r.error ? `Some messages could not be removed from the channel: ${r.error}. Give the bot the "Delete messages" right in the channel.` : '' });
    }

    // account and setup
    if (path === '/api/account' && method === 'POST') {
      const auth = this.getJSON('auth', {});
      if (!safeEqual(await hashPw(String(data.current || ''), auth.salt), auth.hash)) throw new ApiError('Current password is wrong');
      const user = String(data.username || auth.user).trim();
      const pw = String(data.password || '');
      if (!user) throw new ApiError('Username cannot be empty');
      if (pw && pw.length < 4) throw new ApiError('Password must be at least 4 characters');
      if (pw) {
        await this.setAuth(user, pw);
        const keep = this.token(request);   // log out every other device
        for (const t of [...this.sessions.keys()]) if (t !== keep) this.sessions.delete(t);
        this.sql.exec('DELETE FROM sessions WHERE tok != ?', keep);
      } else {
        this.setJSON('auth', { ...auth, user });
      }
      return json({ ok: true });
    }
    if (path === '/api/storage' && method === 'POST') {
      const h = Number(data.hours);
      if (!Number.isInteger(h) || h < 0 || h > 8760) throw new ApiError('Hours must be a whole number from 0 to 8760 (0 = keep until you delete)');
      this.setKV('keep_hours', String(h));
      for (const f of this.files.values()) {       // existing files follow the new setting too
        f.exp = this.expFor(f.created);
        this.saveFile(f);
        this.sigs.delete(f.id);
      }
      await this.tick();
      return json({ ok: true, keep_hours: h });
    }
    if (path === '/api/setup') return json(await this.setupStatus());
    if (path === '/api/setup/install' && method === 'POST') return json(await this.setupInstall());
    if (path === '/api/setup/test' && method === 'POST') {
      const ping = { id: 'p' + randomHex(6), sent: Date.now(), ok: 0, error: '' };
      const r = await this.dispatch({ id: ping.id, kind: 'ping', attempt: 1 });
      if (!r.ok) ping.error = r.error;
      this.setJSON('ping', ping);
      return json({ ok: r.ok, error: ping.error });
    }
    if (path === '/api/setup/ping') return json(this.getJSON('ping', {}));
    if (path === '/api/setup/newkey' && method === 'POST') {
      this.setKV('key', randomHex(24));
      return json({ ok: true, key: this.kv.key });
    }
    throw new ApiError('Not found', 404);
  }

  // ---------------------------------------------------------------- jobs
  addJob(d) {
    const kind = String(d.kind || '');
    if (!KINDS.includes(kind)) throw new ApiError('Unknown list');
    const j = {
      id: randomHex(6), kind, status: d.start ? 'queued' : 'ready', created: Date.now(), completed: 0,
      name: cleanName(d.name), title: '', url: '', opts: {}, error: '', tries: 0, next_try: 0,
      attempt: 0, run_id: 0, files: [], total: 0,
    };
    if (kind === 'dl') {
      j.url = checkUrl(d.url);
    } else if (kind === 'tr') {
      const magnet = String(d.magnet || '').trim();
      const tor = String(d.torrent || '').trim();
      if (magnet) {
        if (!/^magnet:\?/i.test(magnet)) throw new ApiError('This does not look like a magnet link');
        j.url = magnet;
        const dn = /[?&]dn=([^&]+)/i.exec(magnet);
        if (dn) { try { j.title = decodeURIComponent(dn[1].replace(/\+/g, ' ')).slice(0, 200); } catch {} }
      } else if (tor) {
        if (tor.length > 14000000) throw new ApiError('The .torrent file is too large');
        let first = '';
        try { first = atob(tor.slice(0, 8)).charAt(0); } catch {}
        if (first !== 'd') throw new ApiError('This is not a valid .torrent file');
        j.opts.torrent = tor;
        j.title = cleanName(d.torrent_name || '').replace(/\.torrent$/i, '');
      } else throw new ApiError('Provide a magnet link or a .torrent file');
    } else if (kind === 'yt' || kind === 'tw') {
      j.url = checkMediaUrl(kind, d.url);
      const spec = String(d.format || '').trim();
      if (spec && !/^[A-Za-z0-9_+\-/.,\[\]<>=!:*()&|]{1,300}$/.test(spec)) throw new ApiError('Invalid quality selection');
      if (d.title) j.title = String(d.title).slice(0, 300);
      j.opts = {
        format: spec,
        mode: d.mode === 'audio' ? 'audio' : 'video',
        height: /^\d{3,4}$/.test(String(d.height || '')) ? Number(d.height) : 0,
        container: d.container === 'mkv' ? 'mkv' : 'mp4',
        audio_fmt: ['mp3', 'm4a', 'best'].includes(d.audio_fmt) ? d.audio_fmt : 'mp3',
      };
    } else if (kind === 'st') {
      j.opts.subdir = cleanFolder(d.subdir);
      const height = /^\d{3,4}$/.test(String(d.height || '')) ? Number(d.height) : 0;
      if (d.aid) {
        const a = this.analyses.get(String(d.aid));
        if (!a) throw new ApiError('The analysis expired, please analyze again', 404);
        const it = (a.items || []).find((x) => x.idx === Number(d.idx));
        if (!it) throw new ApiError('Item not found', 404);
        if (it.drm) throw new ApiError('This video is DRM protected and cannot be downloaded');
        j.url = it.url;
        j.title = it.name || a.title || '';
        j.opts = { ...j.opts, source: it.source || 'browser', page_url: a.url, height, fp: it.fp || null,
          headers: it.headers || {}, kind: it.kind };
      } else {
        j.url = checkUrl(d.url);
        const headers = {};
        if (d.referer && /^https?:\/\//i.test(String(d.referer).trim())) headers.referer = String(d.referer).trim();
        j.opts = { ...j.opts, source: 'direct', height: 0, headers };
      }
    }
    this.saveJob(j);
    return j;
  }

  async cancelRun(j) {
    const id = j.run_id;
    j.run_id = 0;
    if (!id || !this.env.GH_TOKEN || !this.env.GH_REPO) return;
    try { await this.gh(`/repos/${this.env.GH_REPO}/actions/runs/${id}/cancel`, { method: 'POST' }); } catch {}
  }

  async jobAction(j, act) {
    const active = ACTIVE.includes(j.status);
    if (act === 'start' || act === 'resume') {
      if (['ready', 'paused', 'error'].includes(j.status)) {
        Object.assign(j, { status: 'queued', error: '', tries: 0, next_try: 0 });
        this.saveJob(j);
      }
    } else if (act === 'pause') {
      if (active || j.status === 'queued') {
        if (active) await this.cancelRun(j);
        j.status = 'paused';
        this.live.delete(j.id);
        this.saveJob(j);
      }
    } else if (act === 'retry' || act === 'restart') {
      if (j.status !== 'completed') {
        if (active) await this.cancelRun(j);
        Object.assign(j, { status: 'queued', error: '', tries: 0, next_try: 0 });
        this.live.delete(j.id);
        this.saveJob(j);
      }
    } else if (act === 'remove') {
      if (active) await this.cancelRun(j);
      this.dropJob(j.id);
    } else if (act === 'delete') {
      if (j.status !== 'completed') throw new ApiError('Only completed downloads can be deleted from the server');
      await this.deleteFiles((j.files || []).filter((id) => this.files.has(id)));
      this.dropJob(j.id);
    }
  }

  async bulk(kind, action, scope, ids) {
    if (!['start', 'pause', 'restart', 'remove', 'clear', 'delete'].includes(action)) throw new ApiError('Unknown action');
    if (!KINDS.includes(kind)) throw new ApiError('Unknown list');
    const doneGroup = action === 'clear' || action === 'delete';
    const act = action === 'clear' ? 'remove' : action;
    const want = new Set(ids.map(String));
    let items = [...this.jobs.values()].filter((j) => j.kind === kind && (j.status === 'completed') === doneGroup);
    if (scope === 'selected') items = items.filter((j) => want.has(j.id));
    if (act === 'start') items = items.filter((j) => ['ready', 'paused', 'error'].includes(j.status));
    if (act === 'pause') items = items.filter((j) => ACTIVE.includes(j.status) || j.status === 'queued');
    for (const j of items) await this.jobAction(j, act);
  }

  saveSettings(kind, d) {
    const c = { ...this.cfg[kind] };
    const num = (k, lim) => {
      if (d[k] === undefined || d[k] === '') return;
      const v = Number(d[k]);
      if (!Number.isFinite(v) || v < lim[0] || v > lim[1]) throw new ApiError(`${k.replace('_', ' ')} must be between ${lim[0]} and ${lim[1]}`);
      c[k] = k === 'speed_mb' ? Math.round(v * 100) / 100 : Math.round(v);
    };
    num('max', CFG_LIMITS.max[kind]);
    num('speed_mb', CFG_LIMITS.speed_mb);
    num('retries', CFG_LIMITS.retries);
    if (kind === 'dl') num('threads', CFG_LIMITS.threads);
    if (kind === 'tr') num('stall_min', CFG_LIMITS.stall_min);
    if (kind === 'st') {
      num('frag', CFG_LIMITS.frag);
      if (d.browser_fallback !== undefined) c.browser_fallback = !!d.browser_fallback;
    }
    if (d.auto !== undefined) c.auto = !!d.auto;
    this.cfg[kind] = c;
    this.setJSON('cfg', this.cfg);
  }

  failJob(j, msg, retry = true) {
    msg = String(msg || 'Download failed').slice(0, 400);
    const c = this.cfg[j.kind] || {};
    j.tries = (j.tries || 0) + 1;
    j.run_id = 0;
    this.live.delete(j.id);
    if (c.auto && retry && j.tries <= (c.retries ?? 2)) {
      Object.assign(j, { status: 'queued', error: `Auto-resumed after error (${j.tries}/${c.retries}): ${msg}`, next_try: Date.now() + 20000 });
    } else {
      Object.assign(j, { status: 'error', error: msg });
    }
    this.saveJob(j);
  }

  // ---------------------------------------------------------------- scheduler (alarm)
  async alarm() { await this.tick(); }

  async tick() {
    if (this.ticking) { this.again = true; return this.ticking; }
    this.ticking = (async () => {
      try {
        do { this.again = false; await this.tickOnce(); } while (this.again);
      } finally { this.ticking = null; }
    })();
    return this.ticking;
  }

  async tickOnce() {
    const now = Date.now();
    // watchdog: lost or never started runners
    for (const j of [...this.jobs.values()]) {
      if (!ACTIVE.includes(j.status)) continue;
      if (j.status === 'starting') {
        if (now - (j.started || now) > START_TIMEOUT) {
          await this.cancelRun(j);
          this.failJob(j, 'GitHub did not start this job within 15 minutes. Check the Actions tab of your repo and that the LAGOR_KEY secret matches Account → Setup');
        }
      } else {
        const lv = this.live.get(j.id);
        if (!lv) { this.live.set(j.id, { hb: now }); continue; }
        if (now - (lv.hb || now) > HEARTBEAT_TIMEOUT) {
          await this.cancelRun(j);
          this.failJob(j, 'Lost contact with the GitHub runner');
        }
      }
    }
    // start queued jobs
    for (const kind of KINDS) {
      const mine = [...this.jobs.values()].filter((j) => j.kind === kind);
      let active = mine.filter((j) => ACTIVE.includes(j.status)).length;
      const queued = mine.filter((j) => j.status === 'queued' && (j.next_try || 0) <= now).sort((a, b) => a.created - b.created);
      for (const j of queued) {
        if (active >= this.cfg[kind].max) break;
        j.attempt = (j.attempt || 0) + 1;
        j.status = 'starting';
        j.started = now;
        j.run_id = 0;
        this.live.delete(j.id);
        this.saveJob(j);
        const r = await this.dispatch({ id: j.id, kind, attempt: j.attempt });
        if (!r.ok) {
          j.status = 'error';
          j.error = r.error;
          this.saveJob(j);
          continue;
        }
        active++;
      }
    }
    // expired files leave the channel
    const expired = [...this.files.values()].filter((f) => f.exp <= now).map((f) => f.id);
    if (expired.length) await this.deleteFiles(expired);
    // old analyses
    for (const a of [...this.analyses.values()]) if (now - a.created > 2 * 3600 * 1000) this.dropAnalysis(a.id);
    await this.planAlarm();
  }

  async planAlarm() {
    const now = Date.now();
    let next = Infinity;
    for (const j of this.jobs.values()) {
      if (ACTIVE.includes(j.status)) next = Math.min(next, now + 30000);
      else if (j.status === 'queued') next = Math.min(next, Math.max(now + 5000, j.next_try || 0));
    }
    for (const f of this.files.values()) next = Math.min(next, Math.max(now + 5000, f.exp + 1000));
    for (const a of this.analyses.values()) next = Math.min(next, a.created + 2 * 3600 * 1000 + 1000);
    if (next === Infinity) return;
    const cur = await this.state.storage.getAlarm();
    if (!cur || cur > next || cur < now) await this.state.storage.setAlarm(next);
  }

  // ---------------------------------------------------------------- GitHub
  gh(path, init = {}) {
    return fetch(GH_API + path, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.env.GH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'lagor',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
    });
  }

  async dispatch(payload) {
    if (!this.env.GH_TOKEN || !this.env.GH_REPO) return { ok: false, error: 'GH_TOKEN / GH_REPO are not set in the Worker. See Account → Setup.' };
    if (!this.kv.base) return { ok: false, error: 'Open the panel once from its own address first' };
    try {
      const r = await this.gh(`/repos/${this.env.GH_REPO}/dispatches`, {
        method: 'POST',
        body: JSON.stringify({ event_type: 'lagor', client_payload: { ...payload, base: this.kv.base } }),
      });
      if (r.status === 204) return { ok: true };
      return { ok: false, error: `GitHub refused the job (HTTP ${r.status}). Check GH_TOKEN, GH_REPO and Account → Setup. ${(await r.text()).slice(0, 150)}` };
    } catch (e) {
      return { ok: false, error: 'Could not reach GitHub: ' + e.message };
    }
  }

  async setupStatus() {
    const env = this.env;
    const checks = [];
    const add = (ok, text) => checks.push({ ok, text });
    const missing = ['BOT_TOKEN', 'GH_TOKEN', 'GH_REPO', 'STORE_CHAT'].filter((k) => !env[k]);
    if (missing.length) add(false, 'Missing Worker variables: ' + missing.join(', '));
    let installed = false;
    if (env.BOT_TOKEN) {
      const me = await tg(env, 'getMe', {});
      add(!!me.ok, me.ok ? `Bot: @${me.result.username}` : 'BOT_TOKEN is wrong');
      if (me.ok && env.STORE_CHAT) {
        const cm = await tg(env, 'getChatMember', { chat_id: env.STORE_CHAT, user_id: me.result.id });
        const st = cm.ok && cm.result.status;
        if (st === 'administrator') {
          add(!!cm.result.can_delete_messages, cm.result.can_delete_messages ? 'Bot can delete messages in the channel'
            : 'The bot has no "Delete messages" right in the channel: old files cannot be removed. Turn it on in the channel admin settings');
        }
        add(st === 'administrator' || st === 'creator',
          st === 'administrator' || st === 'creator' ? `Storage channel ${env.STORE_CHAT}: bot is admin`
            : `Storage channel ${env.STORE_CHAT}: the bot is not an admin there (${cm.description || st || 'not found'})`);
      }
    }
    if (env.GH_TOKEN && env.GH_REPO) {
      const r = await this.gh(`/repos/${env.GH_REPO}`);
      if (r.status === 200) {
        const info = await r.json();
        add(true, `GitHub repo: ${info.full_name} (${info.private ? 'private' : 'public'})`);
        const w = await this.gh(`/repos/${env.GH_REPO}/contents/.github/workflows/lagor.yml`);
        installed = w.status === 200;
        if (installed) {
          const j = await w.json();
          const cur = j.content ? fromB64(j.content) : '';
          const up = cur === REPO_FILES['.github/workflows/lagor.yml'];
          add(up, up ? 'GitHub files are installed and up to date' : 'GitHub files are old: press "Install / update GitHub files"');
        } else add(false, 'GitHub files are not installed yet: press "Install / update GitHub files"');
      } else add(false, `Cannot open the GitHub repo ${env.GH_REPO} (HTTP ${r.status}). Check GH_REPO and GH_TOKEN.`);
    }
    return { checks, key: this.kv.key, repo: env.GH_REPO || '', installed, version: VERSION, base: this.kv.base || '',
      ping: this.getJSON('ping', {}) };
  }

  async setupInstall() {
    const env = this.env;
    if (!env.GH_TOKEN || !env.GH_REPO) throw new ApiError('Set GH_TOKEN and GH_REPO in the Worker first');
    const out = [];
    for (const [path, content] of Object.entries(REPO_FILES)) {
      const res = await this.putRepoFile(path, content);
      out.push({ ok: res.ok, text: res.ok ? `${path} ${res.changed ? '(written)' : '(already up to date)'}` : `${path}: ${res.error}` });
      if (!res.ok) {
        out.push({ ok: false, text: 'The GitHub token needs: Contents = Read and write, Workflows = Read and write, Actions = Read and write' });
        break;
      }
    }
    return { results: out };
  }

  async putRepoFile(path, content) {
    const api = `/repos/${this.env.GH_REPO}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
    const cur = await this.gh(api);
    let sha;
    if (cur.status === 200) {
      const j = await cur.json();
      sha = j.sha;
      if (j.content && fromB64(j.content) === content) return { ok: true, changed: false };
    } else if (cur.status !== 404) {
      return { ok: false, error: `read failed (HTTP ${cur.status})` };
    }
    const put = await this.gh(api, {
      method: 'PUT',
      body: JSON.stringify({ message: `lagor v${VERSION}: ${path}`, content: toB64(content), ...(sha ? { sha } : {}) }),
    });
    if (put.status === 200 || put.status === 201) return { ok: true, changed: true };
    return { ok: false, error: `write failed (HTTP ${put.status}) ${(await put.text()).slice(0, 150)}` };
  }

  // ---------------------------------------------------------------- runner hooks
  async hook(request, path) {
    if (request.method !== 'POST') return json({ error: 'Not found' }, 404);
    if (!safeEqual(request.headers.get('X-Lagor-Key') || '', this.kv.key || '')) return json({ error: 'forbidden' }, 403);
    const d = await readJSON(request);
    const id = String(d.id || '');
    const now = Date.now();

    // ---- runner test from Account → Setup
    if (id.startsWith('p')) {
      const ping = this.getJSON('ping', {});
      if (path === '/hook/ping' && ping.id === id) { ping.ok = now; this.setJSON('ping', ping); }
      return json({ ok: true });
    }

    // ---- stream analysis
    if (id.startsWith('x')) {
      const a = this.analyses.get(id);
      if (!a) return json({ stop: true });
      if (path === '/hook/start') {
        const media = a.kind === 'media';
        a.stage = media ? 'Reading the video information on GitHub...' : 'Opening the page on the GitHub runner...';
        a.hb = now;
        this.saveAnalysis(a);
        return json({ job: { id, kind: media ? 'mprobe' : 'analyze', url: a.url, site: a.site || '' },
          cfg: media ? this.cfg[a.site] : this.cfg.st, cookies: media ? (this.kv.cookies || '') : '' });
      }
      if (path === '/hook/analysis') {
        if (d.stage !== undefined) a.stage = String(d.stage).slice(0, 200);
        a.hb = now;
        if (d.status === 'done') {
          a.status = 'done';
          a.items = Array.isArray(d.items) ? d.items.slice(0, 60) : [];
          a.info = d.info && JSON.stringify(d.info).length < 300000 ? d.info : null;
          a.title = String(d.title || '').slice(0, 300);
          a.error = String(d.error || '').slice(0, 600);
          a.warnings = Array.isArray(d.warnings) ? d.warnings.slice(0, 10).map((x) => String(x).slice(0, 300)) : [];
          a.stage = '';
        }
        this.saveAnalysis(a);
        return json({ ok: true });
      }
      if (path === '/hook/fail') {
        a.status = 'done'; a.error = String(d.error || 'Analysis failed').slice(0, 600); a.stage = '';
        this.saveAnalysis(a);
        return json({ ok: true });
      }
      return json({ ok: true });
    }

    // ---- downloads
    const j = this.jobs.get(id);
    const current = j && ACTIVE.includes(j.status) && Number(d.attempt) === j.attempt;
    if (!current) {
      // a file that arrives late still belongs to the user: keep it in the Files tab
      if (path === '/hook/file' && d.file) this.addFile(j || { id, kind: 'dl', created: now, files: [] }, d.file, !!j);
      return json({ stop: true });
    }
    if (path === '/hook/start') {
      j.status = 'downloading';
      j.run_id = Number(d.run_id) || 0;
      this.live.set(j.id, { hb: now, stage: 'Preparing...' });
      this.saveJob(j);
      const needCookies = ['yt', 'tw', 'st'].includes(j.kind);
      return json({
        job: { id: j.id, kind: j.kind, attempt: j.attempt, url: j.url, name: j.name, title: j.title, opts: j.opts },
        cfg: this.cfg[j.kind], bot_token: this.env.BOT_TOKEN, store: this.env.STORE_CHAT, keep_hours: this.keepHours(),
        cookies: needCookies ? (this.kv.cookies || '') : '',
      });
    }
    if (path === '/hook/progress') {
      const lv = this.live.get(j.id) || {};
      Object.assign(lv, {
        hb: now, phase: String(d.phase || ''), stage: String(d.stage || '').slice(0, 160),
        done: num(d.done), total: num(d.total), speed: num(d.speed), eta: d.eta == null ? -1 : num(d.eta),
        pct: d.pct == null ? null : Math.max(0, Math.min(100, num(d.pct))), peers: d.peers == null ? null : num(d.peers),
      });
      this.live.set(j.id, lv);
      if (d.title && !j.title) { j.title = String(d.title).slice(0, 300); this.saveJob(j); }
      const st = d.phase === 'upload' ? 'uploading' : 'downloading';
      if (j.status !== st) { j.status = st; this.saveJob(j); }
      return json({ stop: false });
    }
    if (path === '/hook/file') {
      if (d.file) this.addFile(j, d.file, true);
      const lv = this.live.get(j.id);
      if (lv) lv.hb = now;
      return json({ stop: false });
    }
    if (path === '/hook/done') {
      const files = (j.files || []).map((x) => this.files.get(x)).filter(Boolean);
      Object.assign(j, {
        status: 'completed', completed: now, error: '', run_id: 0,
        total: files.reduce((s, f) => s + (f.size || 0), 0),
        title: j.title || String(d.title || '').slice(0, 300),
      });
      this.live.delete(j.id);
      this.saveJob(j);
      await this.planAlarm();
      return json({ ok: true });
    }
    if (path === '/hook/fail') {
      this.failJob(j, d.error, d.retry !== false);
      await this.tick();
      return json({ ok: true });
    }
    return json({ error: 'Not found' }, 404);
  }

  addFile(j, f, attach) {
    const name = cleanName(f.name) || 'file';
    const folder = cleanFolder(f.folder);
    const taken = new Set([...this.files.values()].filter((x) => x.folder === folder).map((x) => x.name));
    let final = name;
    if (taken.has(final)) {
      const dot = name.lastIndexOf('.');
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      for (let i = 2; taken.has(final); i++) final = `${stem} (${i})${ext}`;
    }
    const rec = {
      id: randomHex(8), job: j.id, kind: j.kind, folder, name: final, size: num(f.size),
      mfid: String(f.mfid || ''), mpath: String(f.mpath || ''), ids: (f.ids || []).map(Number).filter(Boolean),
      chat: String(f.chat || this.env.STORE_CHAT || ''), created: Date.now(), order: j.created || Date.now(),
      exp: 0,
    };
    rec.exp = this.expFor(rec.created);
    if (!rec.mfid || !rec.mpath) return;
    this.saveFile(rec);
    if (attach) {
      j.files = [...(j.files || []), rec.id];
      this.saveJob(j);
    }
  }

  // ---------------------------------------------------------------- files
  async link(f) {
    let l = this.sigs.get(f.id);
    if (!l) {
      const exp = Math.floor(f.exp / 1000);
      l = `/dl/${exp}/${await dlSig(this.env, f.mfid, exp)}/${f.mfid}/${b64url(f.mpath)}/${encodeURIComponent(f.name)}`;
      this.sigs.set(f.id, l);
    }
    return l;
  }

  relOf(f) { return f.folder ? `${f.folder}/${f.name}` : f.name; }

  listFiles(raw) {
    const path = cleanFolder(raw);
    const entries = new Map();
    let hiddenHere = 0;
    for (const f of this.files.values()) {
      const rel = this.relOf(f);
      let entryRel, isDir;
      if (f.folder === path) { entryRel = rel; isDir = false; }
      else if (!path || f.folder.startsWith(path + '/')) {
        const rest = path ? f.folder.slice(path.length + 1) : f.folder;
        if (!rest) continue;
        entryRel = (path ? path + '/' : '') + rest.split('/')[0];
        isDir = true;
      } else continue;
      const e = entries.get(entryRel) || { name: entryRel.split('/').pop(), rel: entryRel, dir: isDir, size: 0, count: 0,
        mtime: 0, order: 0, exp: Infinity, url: null, visited: this.visited.has(entryRel) };
      e.size += f.size; e.count++;
      e.mtime = Math.max(e.mtime, f.created / 1000);
      e.order = Math.max(e.order, f.order / 1000);
      e.exp = Math.min(e.exp, f.exp);
      if (!isDir) { e.url = this.sigs.get(f.id) || null; e.fid = f.id; }
      entries.set(entryRel, e);
    }
    const out = [];
    for (const e of entries.values()) {
      if (this.hidden.has(e.rel)) { hiddenHere++; continue; }
      out.push(e);
    }
    return { path, entries: out, hidden: hiddenHere };
  }

  async deletePaths(rels) {
    const ids = new Set();
    for (const rel of rels) {
      for (const f of this.files.values()) {
        const r = this.relOf(f);
        if (r === rel || r.startsWith(rel + '/')) ids.add(f.id);
      }
      for (const h of [...this.hidden]) if (h === rel || h.startsWith(rel + '/')) this.hidden.delete(h);
      for (const v of [...this.visited]) if (v === rel || v.startsWith(rel + '/')) this.visited.delete(v);
    }
    this.saveFileMeta();
    const r = await this.deleteFiles([...ids]);
    return { n: ids.size, error: r.error };
  }

  async deleteFiles(ids) {
    const byChat = new Map();
    for (const id of ids) {
      const f = this.files.get(id);
      if (!f) continue;
      const list = byChat.get(f.chat) || [];
      list.push(...f.ids);
      byChat.set(f.chat, list);
      this.dropFile(id);
    }
    let error = '';
    for (const [chat, msgIds] of byChat) {
      for (let k = 0; k < msgIds.length; k += 100) {
        try {
          const r = await tg(this.env, 'deleteMessages', { chat_id: chat, message_ids: msgIds.slice(k, k + 100) });
          if (!r.ok) error = r.description || 'Telegram refused to delete';
        } catch (e) { error = e.message; }
      }
    }
    if (error) console.log('delete from channel failed:', error);
    return { error };
  }

  // ---------------------------------------------------------------- views
  async stateView() {
    const now = Date.now();
    for (const f of this.files.values()) await this.link(f);
    const lists = { dl: [], tr: [], yt: [], tw: [], st: [] };
    for (const j of this.jobs.values()) lists[j.kind].push(this.jobView(j, now));
    let fsize = 0;
    for (const f of this.files.values()) fsize += f.size;
    const auth = this.getJSON('auth', {});
    return {
      downloads: lists.dl, torrents: lists.tr, yt: lists.yt, tw: lists.tw, stream: lists.st,
      cfg: this.cfg, cookies_set: !!this.kv.cookies, cookies_info: cookieSummary(this.kv.cookies),
      files_count: this.files.size, files_size: fsize, username: auth.user || 'admin', version: VERSION,
      keep_hours: this.keepHours(), configured: !!(this.env.BOT_TOKEN && this.env.GH_TOKEN && this.env.GH_REPO && this.env.STORE_CHAT),
    };
  }

  jobView(j, now) {
    const lv = this.live.get(j.id) || {};
    const files = (j.files || []).map((id) => this.files.get(id)).filter(Boolean)
      .map((f) => ({ id: f.id, name: f.name, size: f.size, rel: this.relOf(f), link: this.sigs.get(f.id) || '', exp: f.exp }));
    const v = {
      id: j.id, kind: j.kind, filename: j.name || j.title || shortUrl(j.url) || KIND_LABEL[j.kind], status: j.status,
      total: 0, downloaded: 0, speed: 0, eta: -1, pct: null, phase: '', error: j.error || '', created: j.created,
      completed: j.completed || 0, files, peers: null,
    };
    if (j.status === 'completed') {
      v.total = v.downloaded = j.total || files.reduce((s, f) => s + f.size, 0);
      v.pct = 100;
      if (!files.length && (j.files || []).length) v.error = 'Files expired or were deleted from the channel';
    } else if (j.status === 'starting') {
      v.phase = 'Waiting for a GitHub runner...';
    } else if (ACTIVE.includes(j.status)) {
      Object.assign(v, { total: lv.total || 0, downloaded: lv.done || 0, speed: lv.speed || 0, eta: lv.eta ?? -1,
        pct: lv.pct ?? null, peers: lv.peers ?? null });
      v.phase = lv.stage || (j.status === 'uploading' ? 'Uploading to Telegram...' : '');
    } else if (j.status === 'queued' && j.next_try > now) {
      v.phase = `Retrying in ${Math.ceil((j.next_try - now) / 1000)}s`;
    }
    return v;
  }
}

// ================================================================== file → link downloads (same format as demonfile2link)
// /dl/<exp>/<sig>/<manifest file_id>/<manifest path, base64url>/<name>
async function serveDownload(request, env, ctx, url) {
  const seg = url.pathname.split('/').slice(2);
  const [expS, sig, mfid, mp64] = seg;
  const exp = Number(expS);
  if (!exp || !mfid || !mp64 || sig !== (await dlSig(env, mfid, exp))) return plain('Invalid link.', 403);
  if (Date.now() / 1000 > exp) return plain('This link has expired.', 410);

  const budget = { left: SUBREQUEST_BUDGET };
  let m;
  try {
    const r = await tgFile(env, b64urlDecode(mp64), mfid, budget);
    if (!r.ok) throw new Error('manifest ' + r.status);
    m = await r.json();
  } catch (e) {
    return plain('Could not read the file information from Telegram. Try again in a moment.\n' + e.message, 502);
  }

  const total = m.s;
  let start = 0;
  let end = total - 1;
  let partial = false;
  const rh = request.headers.get('Range');
  const mm = rh && /^bytes=(\d*)-(\d*)$/.exec(rh.trim());
  if (mm && (mm[1] !== '' || mm[2] !== '')) {
    if (mm[1] === '') start = Math.max(0, total - Number(mm[2]));
    else {
      start = Number(mm[1]);
      if (mm[2] !== '') end = Math.min(Number(mm[2]), total - 1);
    }
    if (start > end || start >= total) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
    }
    partial = true;
  }

  const length = end - start + 1;
  const headers = new Headers({
    'Content-Type': mimeFor(m.n),
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(m.n)}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(length),
    'Cache-Control': 'no-store',
  });
  if (partial) headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  if (request.method === 'HEAD') return new Response(null, { status: partial ? 206 : 200, headers });

  const { readable, writable } = new FixedLengthStream(length);
  ctx.waitUntil(pumpChunks(env, m, start, end, writable, budget));
  return new Response(readable, { status: partial ? 206 : 200, headers });
}

async function pumpChunks(env, m, start, end, writable, budget) {
  try {
    let pos = start;
    while (pos <= end) {
      const ci = Math.floor(pos / m.c);
      const [path, fid, csize] = m.p[ci];
      const cStart = ci * m.c;
      const from = pos - cStart;
      const to = Math.min(end - cStart, csize - 1);
      const whole = from === 0 && to === csize - 1;
      // out of subrequests: stop here; download managers continue with a new Range request
      if (budget.left < 1) throw new Error('subrequest budget used up at chunk ' + ci);
      const r = await tgFile(env, path, fid, budget, whole ? null : `bytes=${from}-${to}`);
      if (!r.ok) throw new Error(`chunk ${ci}: HTTP ${r.status}`);
      if (whole || r.status === 206) await r.body.pipeTo(writable, { preventClose: true });
      else await sliceInto(r.body, writable, from, to - from + 1); // server ignored Range
      pos = cStart + to + 1;
    }
    await writable.close();
  } catch (e) {
    console.log('download error:', e.message || e);
    try { await writable.abort(e); } catch {}
  }
}

// fetch a file from Telegram's file server; refresh the path once if it has expired
async function tgFile(env, path, fileId, budget, range) {
  const get = (p) => {
    budget.left--;
    return fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${p}`, range ? { headers: { Range: range } } : {});
  };
  let r = await get(path);
  if ((r.status === 404 || r.status === 400) && budget.left >= 2) {
    budget.left--;
    const j = await tg(env, 'getFile', { file_id: fileId });
    if (!j.ok) throw new Error('getFile: ' + (j.description || 'failed'));
    r = await get(j.result.file_path);
  }
  return r;
}

async function sliceInto(body, writable, skip, len) {
  const reader = body.getReader();
  const writer = writable.getWriter();
  try {
    while (len > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      let chunk = value;
      if (skip > 0) {
        if (chunk.length <= skip) { skip -= chunk.length; continue; }
        chunk = chunk.subarray(skip);
        skip = 0;
      }
      if (chunk.length > len) chunk = chunk.subarray(0, len);
      await writer.write(chunk);
      len -= chunk.length;
    }
  } finally {
    writer.releaseLock();
    reader.cancel().catch(() => {});
  }
}

async function dlSig(env, mfid, exp) {
  const data = new TextEncoder().encode(`dl:${env.BOT_TOKEN}:${mfid}:${exp}`);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 20);
}

function mimeFor(name) {
  const ext = (String(name).split('.').pop() || '').toLowerCase();
  return ({
    mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm', mov: 'video/quicktime', avi: 'video/x-msvideo',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
    zip: 'application/zip', rar: 'application/vnd.rar', pdf: 'application/pdf', apk: 'application/vnd.android.package-archive',
  })[ext] || 'application/octet-stream';
}

// ================================================================== helpers
class ApiError extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

function mergeCfg(saved) {
  const out = {};
  for (const k of KINDS) out[k] = { ...DEFAULT_CFG[k], ...((saved && saved[k]) || {}) };
  return out;
}

async function hashPw(pw, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 100000 }, key, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0 && a.length > 0;
}

function randomHex(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function randomToken() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function num(x) { const v = Number(x); return Number.isFinite(v) ? v : 0; }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function cleanName(s) {
  s = String(s || '').replace(/\\/g, '/').split('/').pop();
  s = s.replace(/[\x00-\x1f<>:"|?*]/g, '_').trim().replace(/^\.+|\.+$/g, '').trim();
  return s.slice(0, 200);
}

function cleanFolder(s) {
  return String(s || '').replace(/\\/g, '/').split('/').map((p) => cleanName(p)).filter((p) => p && p !== '.' && p !== '..').join('/').slice(0, 400);
}

function cleanRel(s) { return cleanFolder(s); }
function parentOf(rel) { const i = rel.lastIndexOf('/'); return i < 0 ? '' : rel.slice(0, i); }

function checkUrl(u) {
  u = String(u || '').trim();
  let p;
  try { p = new URL(u); } catch { throw new ApiError('Enter a valid http(s) link'); }
  if (!['http:', 'https:'].includes(p.protocol)) throw new ApiError('Only http:// and https:// links are supported');
  return u;
}

function hostOk(host, domains) { return domains.some((d) => host === d || host.endsWith('.' + d)); }

function checkMediaUrl(kind, u) {
  u = checkUrl(u);
  const host = new URL(u).hostname.toLowerCase();
  if (kind === 'yt' && !hostOk(host, ['youtube.com', 'youtu.be', 'youtube-nocookie.com'])) throw new ApiError('This tab only accepts YouTube links');
  if (kind === 'tw' && !hostOk(host, ['twitter.com', 'x.com', 't.co'])) throw new ApiError('This tab only accepts Twitter / X links');
  return u;
}

function publicItem(it) {
  const { headers, fp, ...rest } = it;   // eslint-disable-line no-unused-vars
  return rest;
}

function parseCookies(text) {
  const out = new Map();
  for (let line of String(text).replace(/\r/g, '').split('\n')) {
    line = line.trim();
    if (!line || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    let parts = line.split('\t');
    if (parts.length < 7) parts = line.split(/\s+/);
    if (parts.length < 7) continue;
    if (parts.length > 7) parts = [...parts.slice(0, 6), parts.slice(6).join(' ')];
    out.set(`${parts[0]}\t${parts[2]}\t${parts[5]}`, parts.slice(0, 7).join('\t'));
  }
  return out;
}

function cookieSummary(text) {
  if (!text) return '';
  const c = parseCookies(text);
  const doms = [...new Set([...c.keys()].map((k) => k.split('\t')[0].replace('#HttpOnly_', '').replace(/^\./, '')))].sort();
  return `${c.size} cookies (${doms.slice(0, 8).join(', ')}${doms.length > 8 ? ' ...' : ''})`;
}

function shortUrl(u) {
  if (!u) return '';
  try {
    const x = new URL(u);
    const name = decodeURIComponent(x.pathname.split('/').pop() || '') || x.hostname;
    return name.length > 80 ? name.slice(0, 77) + '...' : name;
  } catch { return String(u).slice(0, 80); }
}

async function readJSON(request) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > 20 * 1024 * 1024) throw new ApiError('Request too large', 413);
  try { return (await request.json()) || {}; } catch { return {}; }
}

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try { return await r.json(); } catch { return { ok: false, status: r.status }; }
}

function toB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function fromB64(b64) {
  const bin = atob(String(b64).replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function b64url(s) { return toB64(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }

function b64urlDecode(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return fromB64(s);
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function html(body) {
  return new Response(body, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer' },
  });
}

function redirect(to) { return new Response(null, { status: 302, headers: { Location: to } }); }

function plain(text, status = 200) {
  return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
