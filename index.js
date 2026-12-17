const STORAGE_KEY = 'tavern_sync_config_v1';
const QUEUE_KEY = 'tavern_sync_offline_queue_v1';

const DEFAULT_CFG = {
  hubUrl: '',
  token: '',
  deviceId: '',
  autoPush: true,
  autoPull: true,
};

let activeHubBase = '';

function detectDeviceName() {
  const ua = navigator.userAgent || '';
  if (/Android/i.test(ua)) {
    if (/GDI-W09|MagicPad|Pad/i.test(ua)) return 'magicpad-13';
    return 'android-' + Math.random().toString(36).slice(2, 6);
  }
  if (/Windows/i.test(ua)) return 'windows-pc';
  return 'device-' + Math.random().toString(36).slice(2, 6);
}

function loadCfg() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    const cfg = { ...DEFAULT_CFG, ...parsed };
    if (!cfg.deviceId) {
      cfg.deviceId = detectDeviceName();
      saveCfg(cfg);
    }
    return cfg;
  } catch {
    return { ...DEFAULT_CFG, deviceId: detectDeviceName() };
  }
}

function saveCfg(cfg) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
}

function getCandidateHubUrls(cfg) {
  return String(cfg.hubUrl || '')
    .split(/[\s,;]+/)
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(s => /^https?:\/\//i.test(s));
}

function loadQueue() {
  try {
    return JSON.parse(localStorage.getItem(QUEUE_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveQueue(q) {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
}

const logLines = [];
function logMsg(text) {
  const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  logLines.unshift(`[${ts}] ${text}`);
  if (logLines.length > 60) logLines.length = 60;
  const el = document.getElementById('tvsync-log');
  if (el) el.textContent = logLines.join('\n');
  console.log(`[TavernSync] ${text}`);
}

function setStatus(state, text) {
  const dot = document.getElementById('tvsync-dot');
  const label = document.getElementById('tvsync-status-text');
  if (dot) dot.className = `tvsync-dot ${state}`;
  if (label) label.textContent = text;
}

function getStContext() {
  return window.SillyTavern?.getContext?.() || null;
}

let cachedCsrfToken = '';
let importedGetRequestHeaders = null;
async function ensureScriptHeadersFn() {
  if (importedGetRequestHeaders) return importedGetRequestHeaders;
  for (const rel of ['../../../../script.js', '../../../script.js', '/script.js']) {
    try {
      const mod = await import(rel);
      if (typeof mod?.getRequestHeaders === 'function') {
        importedGetRequestHeaders = mod.getRequestHeaders;
        return importedGetRequestHeaders;
      }
    } catch {}
  }
  return null;
}

async function getCsrfToken(forceRefresh = false) {
  if (cachedCsrfToken && !forceRefresh) return cachedCsrfToken;
  try {
    const res = await fetch('/csrf-token', { credentials: 'same-origin', cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (data?.token) {
        cachedCsrfToken = data.token;
        return cachedCsrfToken;
      }
    }
  } catch {}
  return '';
}

async function getStHeadersAsync(omitContentType = false, forceRefreshCsrf = false) {
  const ctx = getStContext();
  let base = {};
  const fn = ctx?.getRequestHeaders || (await ensureScriptHeadersFn());
  if (!forceRefreshCsrf && typeof fn === 'function') {
    try {
      base = { ...fn({ omitContentType }) };
    } catch {
      base = { ...fn() };
    }
  }
  const hasCsrf = Object.keys(base).some(k => k.toLowerCase() === 'x-csrf-token' && base[k]);
  if (!hasCsrf || forceRefreshCsrf) {
    const token = await getCsrfToken(forceRefreshCsrf);
    if (token) base['X-CSRF-Token'] = token;
  }
  if (omitContentType) {
    delete base['Content-Type'];
    delete base['content-type'];
  } else if (!base['Content-Type'] && !base['content-type']) {
    base['Content-Type'] = 'application/json';
  }
  return base;
}

async function stPost(path, body = {}) {
  let headers = await getStHeadersAsync(false, false);
  let res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: JSON.stringify(body),
  });
  if (res.status === 403) {
    const freshToken = await getCsrfToken(true);
    if (freshToken) {
      headers = { ...headers, 'X-CSRF-Token': freshToken };
      res = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify(body),
      });
    }
  }
  if (res.status === 403 && window.jQuery?.ajax) {
    try {
      return await new Promise((resolve, reject) => {
        window.jQuery.ajax({
          url: path,
          type: 'POST',
          contentType: 'application/json',
          data: JSON.stringify(body),
          success: resolve,
          error: (xhr) => reject(new Error(`ST(jq) ${path} -> ${xhr.status}: ${String(xhr.responseText || '').slice(0, 80)}`)),
        });
      });
    } catch (jqErr) {
      throw jqErr;
    }
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`ST ${path} -> ${res.status}: ${txt.slice(0, 80)}`);
  }
  const ct = res.headers.get('content-type') || '';
  return ct.includes('application/json') ? res.json() : res.text();
}

async function resolveActiveHubUrl(forceProbe = false) {
  const cfg = loadCfg();
  const urls = getCandidateHubUrls(cfg);
  if (urls.length === 0) return '';
  if (!forceProbe && activeHubBase && urls.includes(activeHubBase)) {
    return activeHubBase;
  }
  for (const base of urls) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(`${base}/api/health`, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        activeHubBase = base;
        return base;
      }
    } catch {}
  }
  activeHubBase = '';
  return '';
}

async function hubFetch(path, opts = {}) {
  const cfg = loadCfg();
  let base = await resolveActiveHubUrl(false);
  if (!base) base = await resolveActiveHubUrl(true);
  if (!base) throw new Error('无法连接任何中枢地址（请检查局域网或 Tailscale）');

  const headers = {
    'X-Sync-Token': cfg.token,
    'X-Device-Id': cfg.deviceId,
    ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    ...(opts.headers || {}),
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 20000);
  try {
    const res = await fetch(`${base}${path}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  } catch (err) {
    activeHubBase = '';
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function checkHubHealth() {
  const cfg = loadCfg();
  const urls = getCandidateHubUrls(cfg);
  const qCount = Object.keys(loadQueue()).length;
  if (urls.length === 0) {
    setStatus('offline', '请先填写中枢地址与 Token');
    return false;
  }
  const base = await resolveActiveHubUrl(true);
  if (base) {
    const host = base.replace(/^https?:\/\//i, '');
    setStatus('online', `已连 ${host}${qCount ? ` · 待补传 ${qCount}` : ''}`);
    return true;
  }
  setStatus('offline', `离线模式${qCount ? ` · 待补传 ${qCount}` : ''}`);
  return false;
}

function getCurrentChatTarget() {
  const ctx = getStContext();
  if (!ctx) return null;
  const chid = ctx.characterId;
  if (chid === undefined || chid === null || !ctx.characters?.[chid]) return null;
  const charObj = ctx.characters[chid];
  const avatarUrl = charObj.avatar;
  const fileName = (ctx.chatId || charObj.chat || '').replace(/\.jsonl$/i, '');
  if (!avatarUrl || !fileName) return null;
  return { avatarUrl, fileName, charName: charObj.name };
}

async function pushChat(avatarUrl, fileName, force = false) {
  const chat = await stPost('/api/chats/get', { avatar_url: avatarUrl, file_name: fileName });
  if (!Array.isArray(chat) || chat.length === 0) return { skipped: true };
  try {
    const resp = await hubFetch('/api/sync/chat/push', {
      method: 'POST',
      body: { avatarUrl, fileName, chat, force, updatedAt: Date.now() },
    });
    const q = loadQueue();
    delete q[`${avatarUrl}::${fileName}`];
    saveQueue(q);
    if (resp.status === 'saved') {
      logMsg(`已推送对话：${avatarUrl.replace(/\.png$/i, '')} / ${fileName}（${resp.messageCount} 条）`);
    } else if (resp.status === 'conflict') {
      logMsg(`冲突保护：中枢消息更多（${resp.hubMessageCount} > ${resp.incomingMessageCount}），已跳过覆盖`);
    }
    return resp;
  } catch (err) {
    const q = loadQueue();
    q[`${avatarUrl}::${fileName}`] = { avatarUrl, fileName, queuedAt: Date.now() };
    saveQueue(q);
    logMsg(`离线入队：${fileName}（${err.message}）`);
    setStatus('offline', `离线模式 · 待补传 ${Object.keys(q).length}`);
    return { queued: true };
  }
}

async function pullChatIfNewer(avatarUrl, fileName, forceReload = false) {
  const remote = await hubFetch('/api/sync/chat/pull', {
    method: 'POST',
    body: { avatarUrl, fileName },
  });
  if (!remote.exists || !Array.isArray(remote.chat) || remote.chat.length === 0) return false;
  const local = await stPost('/api/chats/get', { avatar_url: avatarUrl, file_name: fileName });
  const localCount = Array.isArray(local) ? Math.max(0, local.length - 1) : 0;
  const remoteCount = remote.meta?.messageCount ?? Math.max(0, remote.chat.length - 1);

  if (forceReload || remoteCount > localCount) {
    await stPost('/api/chats/save', {
      avatar_url: avatarUrl,
      file_name: fileName,
      chat: remote.chat,
      force: true,
    });
    logMsg(`已从中心拉取更新：${fileName}（${localCount} -> ${remoteCount} 条）`);
    const cur = getCurrentChatTarget();
    if (cur && cur.avatarUrl === avatarUrl && cur.fileName === fileName) {
      const ctx = getStContext();
      if (ctx?.reloadCurrentChat) await ctx.reloadCurrentChat();
    }
    return true;
  }
  return false;
}

async function flushOfflineQueue() {
  const q = loadQueue();
  const entries = Object.values(q);
  if (entries.length === 0) return;
  const online = await checkHubHealth();
  if (!online) return;
  logMsg(`检测到中枢上线，开始补传 ${entries.length} 条离线对话...`);
  for (const item of entries) {
    await pushChat(item.avatarUrl, item.fileName, false);
  }
  await checkHubHealth();
}

async function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function pushAllFromThisDevice(resetPcFirst = false) {
  setStatus('syncing', '正在全量推送到中心...');
  try {
    if (resetPcFirst) {
      logMsg('正在备份并清空电脑端旧数据，以本机作为中心基准...');
      await hubFetch('/api/sync/bootstrap/reset-pc', { method: 'POST', body: {} });
    }

    let settingsObj = null;
    try {
      const settingsResp = await stPost('/api/settings/get', {});
      settingsObj = typeof settingsResp.settings === 'string'
        ? JSON.parse(settingsResp.settings)
        : settingsResp.settings;
      if (settingsObj) {
        await hubFetch('/api/sync/settings/push', { method: 'POST', body: { settings: settingsObj, force: true } });
        logMsg('已推送通用配置 settings.json');
      }
    } catch (e) {
      logMsg('通用配置跳过: ' + e.message);
    }

    const ctx = getStContext();
    let chars = Array.isArray(ctx?.characters) && ctx.characters.length > 0 ? ctx.characters : [];
    if (chars.length === 0) {
      chars = await stPost('/api/characters/all', {});
    }
    logMsg(`共发现 ${chars.length} 个角色，开始同步角色卡与全部对话...`);
    let chatOk = 0;
    for (const c of chars) {
      if (!c.avatar) continue;
      try {
        const imgRes = await fetch(`/characters/${encodeURIComponent(c.avatar)}`);
        if (imgRes.ok) {
          const b64 = await arrayBufferToBase64(await imgRes.arrayBuffer());
          await hubFetch('/api/sync/character/push', {
            method: 'POST',
            body: { avatarUrl: c.avatar, base64Png: b64, force: true },
          });
        }
      } catch (e) {
        logMsg(`角色卡推送跳过 ${c.avatar}: ${e.message}`);
      }

      try {
        const chatList = await stPost('/api/characters/chats', { avatar_url: c.avatar });
        if (Array.isArray(chatList)) {
          for (const item of chatList) {
            const fname = (item.file_name || '').replace(/\.jsonl$/i, '');
            if (!fname) continue;
            await pushChat(c.avatar, fname, true);
            chatOk++;
          }
        }
      } catch (e) {
        logMsg(`对话列表读取失败 ${c.name}: ${e.message}`);
      }
    }

    try {
      const worldNames = settingsObj?.world_info?.globalSelect || [];
      const allWorlds = window.world_names || worldNames || [];
      for (const wName of allWorlds) {
        try {
          const wData = await stPost('/api/worldinfo/get', { name: wName });
          if (wData && typeof wData === 'object') {
            await hubFetch('/api/sync/world/push', { method: 'POST', body: { name: wName, data: wData } });
          }
        } catch {}
      }
      if (allWorlds.length) logMsg(`已推送世界书 ${allWorlds.length} 份`);
    } catch {}

    logMsg(`✅ 全量推送完成：${chars.length} 个角色，${chatOk} 个对话文件`);
    await checkHubHealth();
  } catch (err) {
    logMsg(`❌ 全量推送失败：${err.message}`);
    await checkHubHealth();
  }
}

async function pullAllFromHub() {
  setStatus('syncing', '正在从中心全量拉取...');
  try {
    const manifest = await hubFetch('/api/sync/manifest');
    logMsg(`中心清单：${manifest.characters.length} 个角色，${manifest.chats.length} 个对话，${manifest.worlds.length} 份世界书`);

    const ctxPull = getStContext();
    let localChars = Array.isArray(ctxPull?.characters) ? ctxPull.characters : [];
    if (localChars.length === 0) {
      try { localChars = await stPost('/api/characters/all', {}); } catch {}
    }
    const localSet = new Set(localChars.map(c => c.avatar));
    let importedChars = 0;
    for (const c of manifest.characters) {
      if (localSet.has(c.avatarUrl)) continue;
      const pulled = await hubFetch(`/api/sync/character/pull?avatar=${encodeURIComponent(c.avatarUrl)}`);
      if (!pulled.exists) continue;
      const bin = atob(pulled.base64Png);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const fd = new FormData();
      fd.append('avatar', new Blob([arr], { type: 'image/png' }), c.avatarUrl);
      fd.append('file_type', 'png');
      const headers = await getStHeadersAsync(true, false);
      const impRes = await fetch('/api/characters/import', { method: 'POST', credentials: 'same-origin', headers, body: fd });
      if (impRes.ok) importedChars++;
    }
    if (importedChars) logMsg(`已导入新角色卡 ${importedChars} 个`);

    let updatedChats = 0;
    for (const ch of manifest.chats) {
      const changed = await pullChatIfNewer(ch.avatarUrl, ch.fileName, false);
      if (changed) updatedChats++;
    }

    let updatedWorlds = 0;
    for (const w of manifest.worlds) {
      try {
        const pulled = await hubFetch(`/api/sync/world/pull?name=${encodeURIComponent(w.name)}`);
        if (pulled.exists && pulled.data) {
          await stPost('/api/worldinfo/edit', { name: w.name, data: pulled.data });
          updatedWorlds++;
        }
      } catch {}
    }

    logMsg(`✅ 拉取完成：更新对话 ${updatedChats} 份，世界书 ${updatedWorlds} 份（如导入新角色请刷新页面）`);
    await checkHubHealth();
  } catch (err) {
    logMsg(`❌ 拉取失败：${err.message}`);
    await checkHubHealth();
  }
}

let pushTimer = null;
function scheduleAutoPush() {
  const cfg = loadCfg();
  if (!cfg.autoPush) return;
  const target = getCurrentChatTarget();
  if (!target) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushChat(target.avatarUrl, target.fileName, false);
  }, 2000);
}

function mountSettingsUi() {
  const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (!container || document.getElementById('tvsync-drawer')) return;
  const cfg = loadCfg();
  const wrapper = document.createElement('div');
  wrapper.id = 'tvsync-drawer';
  wrapper.className = 'inline-drawer';
  wrapper.innerHTML = `
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>TavernSync 跨端同步 v1.2.0</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="tvsync-panel">
        <div class="tvsync-status-bar">
          <div><span id="tvsync-dot" class="tvsync-dot offline"></span><span id="tvsync-status-text">检测中...</span></div>
          <button type="button" class="tvsync-btn" id="tvsync-ping">测试连接</button>
        </div>
        <div class="tvsync-row">
          <label>中枢地址（支持逗号分隔多个，自动切换局域网/Tailscale）</label>
          <input type="text" id="tvsync-url" placeholder="http://局域网IP:18585, http://TailscaleIP:18585" value="${cfg.hubUrl}" />
        </div>
        <div class="tvsync-row">
          <label>同步密钥 (Token)</label>
          <input type="password" id="tvsync-token" placeholder="填入 config.json 中的 token" value="${cfg.token}" />
        </div>
        <div class="tvsync-row">
          <label>当前设备名</label>
          <input type="text" id="tvsync-device" value="${cfg.deviceId}" />
        </div>
        <div class="tvsync-checks">
          <label><input type="checkbox" id="tvsync-autopush" ${cfg.autoPush ? 'checked' : ''} /> 发言/回复后自动推送</label>
          <label><input type="checkbox" id="tvsync-autopull" ${cfg.autoPull ? 'checked' : ''} /> 切对话自动拉取更新</label>
        </div>
        <div class="tvsync-grid-btns">
          <button type="button" class="tvsync-btn primary" id="tvsync-sync-cur">同步当前对话</button>
          <button type="button" class="tvsync-btn" id="tvsync-pull-all">从中心拉取全部</button>
          <button type="button" class="tvsync-btn" id="tvsync-push-all">推送本机全部</button>
          <button type="button" class="tvsync-btn warn" id="tvsync-bootstrap">以本机覆盖初始化中心</button>
        </div>
        <div class="tvsync-log" id="tvsync-log">就绪</div>
      </div>
    </div>
  `;
  container.appendChild(wrapper);

  const persistInputs = () => {
    const next = {
      hubUrl: document.getElementById('tvsync-url').value.trim(),
      token: document.getElementById('tvsync-token').value.trim(),
      deviceId: document.getElementById('tvsync-device').value.trim() || detectDeviceName(),
      autoPush: document.getElementById('tvsync-autopush').checked,
      autoPull: document.getElementById('tvsync-autopull').checked,
    };
    activeHubBase = '';
    saveCfg(next);
  };

  for (const id of ['tvsync-url', 'tvsync-token', 'tvsync-device', 'tvsync-autopush', 'tvsync-autopull']) {
    document.getElementById(id)?.addEventListener('change', persistInputs);
  }

  document.getElementById('tvsync-ping')?.addEventListener('click', async () => {
    persistInputs();
    await checkHubHealth();
    await flushOfflineQueue();
  });

  document.getElementById('tvsync-sync-cur')?.addEventListener('click', async () => {
    persistInputs();
    const cur = getCurrentChatTarget();
    if (!cur) return logMsg('当前未打开角色对话');
    setStatus('syncing', '正在同步当前对话...');
    await pullChatIfNewer(cur.avatarUrl, cur.fileName, false);
    await pushChat(cur.avatarUrl, cur.fileName, false);
    await checkHubHealth();
  });

  document.getElementById('tvsync-pull-all')?.addEventListener('click', async () => {
    persistInputs();
    await pullAllFromHub();
  });

  document.getElementById('tvsync-push-all')?.addEventListener('click', async () => {
    persistInputs();
    await pushAllFromThisDevice(false);
  });

  document.getElementById('tvsync-bootstrap')?.addEventListener('click', async () => {
    persistInputs();
    if (!confirm('将先自动备份电脑端旧数据，再用当前设备的数据作为中心基准全量写入电脑酒馆。确定继续吗？')) return;
    await pushAllFromThisDevice(true);
  });
}

function bindEvents() {
  const ctx = getStContext();
  if (!ctx?.eventSource || !ctx?.event_types) return;
  const { eventSource, event_types } = ctx;

  for (const ev of [
    event_types.MESSAGE_SENT,
    event_types.MESSAGE_RECEIVED,
    event_types.MESSAGE_EDITED,
    event_types.MESSAGE_DELETED,
    event_types.MESSAGE_SWIPED,
  ]) {
    if (ev) eventSource.on(ev, scheduleAutoPush);
  }

  if (event_types.CHAT_CHANGED) {
    eventSource.on(event_types.CHAT_CHANGED, async () => {
      const cfg = loadCfg();
      if (!cfg.autoPull) return;
      const cur = getCurrentChatTarget();
      if (!cur) return;
      try {
        await pullChatIfNewer(cur.avatarUrl, cur.fileName, false);
      } catch {}
    });
  }
}

jQuery(async () => {
  mountSettingsUi();
  bindEvents();
  await checkHubHealth();
  await flushOfflineQueue();
  setInterval(flushOfflineQueue, 60_000);
});
