'use strict';
/**
 * 联机层：WebSocket 封装 + 自动重连 + 消息分发
 * 服务器地址与协议自适应（http→ws, https→wss），支持写死地址给 APK 使用
 */
const Net = (() => {
  const listeners = {};
  let ws = null;
  let connected = false;
  let retry = 0;
  let manualClose = false;
  let roomCode = null;   // 记住上次房间，断线自动重进
  let name = '';

  function pid() {
    let id = localStorage.getItem('hs_pid');
    if (!id) {
      id = Array.from({ length: 10 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)]).join('');
      localStorage.setItem('hs_pid', id);
    }
    return id;
  }

  function baseUrl() {
    // APK / 指定部署地址时优先用本地保存的服务器
    const override = localStorage.getItem('hs_server');
    if (override) return override.replace(/\/+$/, '');
    return location.origin;
  }

  function wsUrl() {
    const b = baseUrl();
    return b.replace(/^http/, 'ws') + '/ws?pid=' + pid();
  }

  function on(type, fn) {
    (listeners[type] = listeners[type] || []).push(fn);
  }

  function emit(type, payload) {
    (listeners[type] || []).forEach((fn) => {
      try { fn(payload); } catch (e) { console.error('[net] handler', type, e); }
    });
  }

  function connect() {
    manualClose = false;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    let url;
    try { url = wsUrl(); } catch { return; }
    emit('status', { state: 'connecting', url });
    try {
      ws = new WebSocket(url);
    } catch (e) {
      emit('status', { state: 'error', error: e.message });
      scheduleRetry();
      return;
    }

    // 有些网络下 WebSocket 会长时间停在 CONNECTING（尤其从后台恢复、服务器冷启动），
    // 一直不 open 也不 close，上层就会永远等不到 connected
    const openTimer = setTimeout(() => {
      if (ws && ws.readyState === 0) {
        try { ws.close(); } catch (e) {}
      }
    }, 8000);

    ws.onopen = () => {
      clearTimeout(openTimer);
      connected = true;
      retry = 0;
      emit('status', { state: 'open', url: baseUrl() });
      if (roomCode) send({ t: 'join', code: roomCode, name });
      startPing();
    };

    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      emit(m.t, m);
    };

    ws.onclose = () => {
      clearTimeout(openTimer);
      connected = false;
      stopPing();
      emit('status', { state: 'closed' });
      if (!manualClose) scheduleRetry();
    };

    ws.onerror = () => {
      emit('status', { state: 'error' });
    };
  }

  let kickTimer = null;
  let retryTimer = null;
  function scheduleRetry() {
    retry = Math.min(retry + 1, 6);
    const delay = Math.min(1000 * Math.pow(1.6, retry), 8000);
    emit('status', { state: 'retrying', delay, retry });
    // 只保留一个重连定时器，避免 close/online/visibilitychange 叠加出多条连接
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!manualClose) connect();
    }, delay);
  }

  /** 网络恢复 / 回到前台时不必等退避，立刻重连 */
  function kick() {
    if (manualClose || connected) return;
    retry = 0;
    clearTimeout(kickTimer);
    kickTimer = setTimeout(() => { if (!manualClose && !connected) connect(); }, 250);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', kick);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) kick(); });
  }

  let pingTimer = null;
  let latency = 0;
  function startPing() {
    stopPing();
    pingTimer = setInterval(() => {
      if (connected) send({ t: 'ping', ts: Date.now() });
    }, 8000);
  }
  function stopPing() {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
  }

  function send(obj) {
    if (connected && ws && ws.readyState === 1) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  function joinRoom(code, nick) {
    roomCode = code;
    name = nick;
    send({ t: 'join', code, name: nick });
  }

  function leaveRoom() {
    send({ t: 'leave' });
    roomCode = null;
  }

  function setServer(url) {
    if (url) localStorage.setItem('hs_server', url);
    else localStorage.removeItem('hs_server');
  }

  function disconnect() {
    manualClose = true;
    if (ws) ws.close();
    ws = null;
    connected = false;
  }

  return {
    connect, send, on, joinRoom, leaveRoom, setServer, disconnect,
    get connected() { return connected; },
    get pid() { return pid(); },
    get baseUrl() { return baseUrl(); },
    get roomCode() { return roomCode; },
    set roomCode(v) { roomCode = v; },
    get latency() { return latency; },
    set latency(v) { latency = v; },
  };
})();
