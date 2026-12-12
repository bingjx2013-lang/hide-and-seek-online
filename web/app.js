'use strict';
/**
 * 主应用逻辑：屏幕路由 / 定位 / 状态渲染 / 操作面板 / 弹层
 */
(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  const S = {
    state: null,
    selfPos: null,       // 本机定位 {lat,lng,acc}
    lastSniffAt: 0,      // 上一次处理嗅探的时间戳
    traveled: 0,         // 本局跑动距离（本地统计）
    prevPhase: null,
    wasDown: false,      // 是否经历过断线（用于提示"已恢复"）
    lastCalibAt: 0,      // 最近一次校准结果时间戳
    calibWasActive: false,
    lastDownToast: 0,
    scanOn: false,       // 原生壳蓝牙扫描是否已开启
    lastBleAt: 0,        // 上次刷新附近设备的时间
    offset: 0,           // 服务器时间 - 本地时间
    screen: 'home',
    isHost: false,
    lastEventAt: 0,
    toastKeys: new Set(),
    inRoom: false,
  };

  /* ---------------------------------------------------------- 工具函数 */

  function fmt(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function dist(a, b) {
    if (!a || !b || a.lat == null || b.lat == null) return Infinity;
    const R = 6371000;
    const rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const h =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function distText(m) {
    if (!Number.isFinite(m)) return '距离未知';
    if (m < 1000) return `${Math.round(m)} 米`;
    return `${(m / 1000).toFixed(1)} 公里`;
  }

  function esc(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function toast(text, kind) {
    const layer = $('#toast-layer');
    if (!layer) return;
    const d = document.createElement('div');
    d.className = 'toast' + (kind ? ' ' + kind : '');
    d.textContent = text;
    layer.appendChild(d);
    setTimeout(() => {
      d.style.transition = 'opacity .3s, transform .3s';
      d.style.opacity = '0';
      d.style.transform = 'translateY(-6px)';
      setTimeout(() => d.remove(), 320);
    }, 3200);
    while (layer.children.length > 3) layer.firstChild.remove();
  }

  function showScreen(name) {
    S.screen = name;
    $$('.screen').forEach((el) => el.classList.remove('active'));
    const el = $('#screen-' + name);
    if (el) el.classList.add('active');
    $('#hud').classList.toggle('hidden', name !== 'game');
    if (name === 'game') {
      // 容器必须已经可见，否则 Leaflet 会在 0 尺寸下算错投影，导致标记全部错位
      MapView.init('map');
      MapView.invalidate();
    }
  }

  /* ------------------------------------------------------------ 定位 */

  let watchId = null;
  let lastReport = 0;
  let lastAccWarn = 0;
  let lastReportPos = null;
  let gpsOk = false;

  function gpsWarn(text) {
    const w = $('#gps-warn');
    if (!text) { w.classList.add('hidden'); return; }
    w.textContent = text;
    w.classList.remove('hidden');
  }

  /* ---- 队内语音（WebRTC + 降噪） ---- */

  function nameOf(id) {
    const st = S.state;
    if (!st) return '';
    if (id === Net.pid) return '我';
    const p = (st.players || []).find((x) => x.id === id);
    return p ? p.name : '';
  }

  function bindVoice() {
    const dock = $('#voice-dock');
    if (!dock || !window.Voice) return;
    const btn = $('#btn-voice');
    const mute = $('#btn-mute');
    const panel = $('#voice-panel');
    const levelSel = $('#voice-level');

    Voice.bind((v) => {
      dock.classList.toggle('hidden', !S.inRoom);
      if (!v.on) {
        btn.classList.remove('on');
        mute.classList.add('hidden');
        $('#voice-status').textContent = v.supported ? '未开麦' : '这台设备不支持语音';
        $('#voice-talkers').textContent = '';
        return;
      }
      btn.classList.add('on');
      mute.classList.remove('hidden');
      mute.textContent = v.muted ? '🔇' : '🔈';
      mute.classList.toggle('muted', v.muted);
      $('#voice-status').textContent = v.muted ? '已静音' : `开麦 · ${v.peers} 人连线`;
      const talkers = Object.keys(v.levels || {})
        .filter((id) => (v.levels[id] || 0) > 0.35 && id !== Net.pid)
        .map(nameOf)
        .filter(Boolean);
      $('#voice-talkers').textContent = talkers.length ? '🗣 ' + talkers.slice(0, 2).join('、') : '';
    });

    btn.onclick = async () => {
      Feedback.unlock();
      panel.classList.toggle('hidden');
      try {
        if (Voice.isOn) Voice.stop();
        else await Voice.start();
      } catch (e) {
        toast('开麦失败：' + (e.message || '未知错误'), 'bad');
      }
    };
    mute.onclick = () => Voice.toggleMute();
    if (levelSel) levelSel.onchange = () => Voice.setLevel(levelSel.value);
    Net.on('signal', (m) => { try { Voice.onSignal(m); } catch (e) {} });
  }

  /* ---- 世界大厅 ---- */

  function bindWorld() {
    const b = $('#btn-world');
    if (!b) return;
    b.onclick = () => {
      // 原来这里没有任何保护：连点会同时发出多个 world 请求；连接卡在 CONNECTING 时
      // 会无限静默轮询，用户看到的就是「点了没反应，进不去」
      if (b.dataset.busy === '1') return;
      const name = currentName();
      if (!String(name || '').trim()) return toast('先起个昵称吧', 'bad');
      try { Feedback.unlock(); } catch (e) {}
      localStorage.setItem('hs_name', name);

      b.dataset.busy = '1';
      b.classList.add('is-loading');
      const label = b.textContent;
      const finish = (ok, msg) => {
        b.dataset.busy = '0';
        b.classList.remove('is-loading');
        b.textContent = label;
        if (msg) toast(msg, ok ? 'good' : 'bad');
      };
      toast('正在进入世界大厅…（按你所在位置分配街区）');

      Net.connect();
      const t0 = Date.now();
      let sent = false;
      const go = () => {
        if (b.dataset.busy !== '1') return;           // 已被收尾
        if (S.inRoom && /^W-?\d/.test(String(Net.roomCode || ''))) { finish(true); return; }
        if (Date.now() - t0 > 12000) {
          finish(false, '连不上服务器（可能正在唤醒），请稍等几秒再点一次');
          return;
        }
        if (!sent && Net.connected) {
          sent = true;
          const p = S.selfPos || {};
          Net.send({ t: 'world', name, lat: p.lat || 0, lng: p.lng || 0 });
        } else if (!sent && Date.now() - t0 > 4000) {
          // 连接一直卡在 CONNECTING：断开重连一次，别让用户干等
          try { Net.disconnect(); } catch (e) {}
          setTimeout(() => { try { Net.connect(); } catch (e) {} }, 350);
        }
        setTimeout(go, 400);
      };
      go();
    };
  }

  /* ---- 版本更新 ---- */

  const APP_WEB_VERSION = 'v10.1-ui-sec';

  /** 清掉 Service Worker 与缓存后强制刷新（否则浏览器会用旧 JS，看着像"更新没生效"） */
  async function hardRefresh() {
    try {
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      }
      if (window.caches) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
    } catch (e) {}
    setTimeout(() => location.replace(location.pathname + '?u=' + Date.now()), 700);
  }

  /** 点「立即更新」：能原生安装就走 App，不能就走浏览器下载 */
  function tryUpdateApk(apk) {
    const url = apk && apk.url && apk.url.startsWith('/') ? location.origin + apk.url : (apk && apk.url) || '/download/hide-and-seek.apk';
    try {
      if (window.HS && window.HS.updateApk) {
        window.HS.updateApk(url);
        toast('开始下载安装包，下载完会自动弹出安装界面', 'good');
        return;
      }
    } catch (e) {
      toast('自动安装失败：' + (e.message || '未知'), 'bad');
    }
    toast('已打开下载链接：下载后手动点安装', 'warn');
    try {
      if (window.HS && window.HS.openUrl) window.HS.openUrl(url);
      else window.open(url, '_blank');
    } catch (e) {}
  }

  async function checkUpdate(silent) {
    try {
      const r = await fetch('./api/version?t=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) throw new Error('服务器返回 ' + r.status);
      const j = await r.json();
      const serverWeb = j.web || '';
      const apk = j.apk || null;

      let myCode = 0;
      let info = null;
      try {
        if (window.HS && window.HS.appVersionCode) myCode = window.HS.appVersionCode();
        if (window.HS && window.HS.ttsInfo) info = window.HS.ttsInfo();
      } catch (e) {}

      const webNew = !!serverWeb && serverWeb !== APP_WEB_VERSION;
      const apkNew = !!apk && apk.versionCode > 0 && (myCode === 0 || apk.versionCode > myCode);

      if (!silent) {
        toast(`本机网页 ${APP_WEB_VERSION} · 服务器 ${serverWeb || '未知'}` + (myCode ? ` · 安装包 v${myCode}` : ''), 'good');
      }

      if (webNew) {
        toast(`服务器已是 ${serverWeb}，正在清缓存刷新到最新…`, 'good');
        await hardRefresh();
        return;
      }

      if (apkNew && apk) {
        Feedback.bigAlert({
          icon: '⬆️',
          title: '发现新的安卓版本',
          body: `${apk.versionName || ''}（本机 v${myCode || '?'} → 新版 v${apk.versionCode}，${apk.sizeText || ''}）`,
          sticky: true,
          actions: [
            { label: '立即更新', kind: 'btn-primary', onClick: () => tryUpdateApk(apk) },
            { label: '稍后再说', kind: 'btn-ghost', onClick: () => {} },
          ],
        });
        return;
      }

      if (!silent) {
        const suffix = info ? `（语音引擎 ${info.indexOf('"ready":true') >= 0 ? '正常' : '不可用'}）` : '';
        toast(`已是最新版本：网页 ${APP_WEB_VERSION}${myCode ? ' · 安装包 v' + myCode : ''}${suffix}`, 'good');
      }
    } catch (e) {
      if (!silent) toast('检查更新失败：' + (e.message || '网络不通'), 'bad');
    }
  }

  function bindUpdate() {
    const btn = $('#btn-check-update');
    const tag = $('#ver-tag');
    const line = $('#app-version');
    if (tag) tag.textContent = APP_WEB_VERSION;
    if (line) {
      let code = '';
      try { if (window.HS && window.HS.appVersionCode) code = ` · 安卓包 v${window.HS.appVersionCode()}`; } catch (e) {}
      line.textContent = '当前版本 ' + APP_WEB_VERSION + code;
    }
    if (btn) btn.onclick = () => checkUpdate(false);
    setTimeout(() => { if (navigator.onLine) checkUpdate(true); }, 2500);
  }

  function startGeo() {
    if (!navigator.geolocation) {
      gpsWarn('这台设备不支持定位，游戏需要实时位置。');
      return;
    }
    if (watchId != null) return;
    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        gpsOk = true;
        $('#btn-gps').style.color = '#22e3a1';
        const c = pos.coords;
        const acc = Number(c.accuracy) || 999;
        const prev = S.selfPos;

        // 精度太差（±60 米以上）就先不采用，避免整张地图乱飞
        if (acc > 60 && prev) {
          if (Date.now() - lastAccWarn > 8000) {
            lastAccWarn = Date.now();
            gpsWarn(`定位误差 ±${Math.round(acc)} 米，暂时不更新你的位置。请走到空旷处、打开系统"高精度定位"（GPS+WiFi+蓝牙）`);
          }
          return;
        }
        gpsWarn(null);

        let lat = c.latitude;
        let lng = c.longitude;
        if (prev) {
          const d = dist(prev, { lat, lng });
          const drift = Math.max(acc, prev.acc || acc);
          // 只在"位移小于自身误差"时做低通平滑；真的走了就直接采用
          if (d < drift * 1.2) {
            lat = prev.lat + (lat - prev.lat) * 0.5;
            lng = prev.lng + (lng - prev.lng) * 0.5;
          }
        }
        S.selfPos = { lat, lng, acc };

        // 精度一般（±20~60 米）时给一次提醒，让玩家自己校准
        if (acc > 20 && Date.now() - lastAccWarn > 60000) {
          lastAccWarn = Date.now();
          gpsWarn(`当前定位误差 ±${Math.round(acc)} 米，抓捕判定会受影响，建议走到空地或路口`);
        }
        reportPos(true);
      },
      (err) => {
        gpsOk = false;
        $('#btn-gps').style.color = '#ff5c7a';
        const map = {
          1: '定位权限被拒绝。请在浏览器/系统设置里允许「位置」后刷新页面。',
          2: '暂时拿不到位置信号，走到开阔处再试，或打开系统 GPS 开关。',
          3: '定位超时，请确认已开启「精确位置」权限。',
        };
        gpsWarn(map[err.code] || '定位失败：' + err.message);
      },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 12000 }
    );
  }

  function reportPos(force) {
    if (!S.selfPos) return;
    const now = Date.now();
    const moved = lastReportPos ? dist(lastReportPos, S.selfPos) : Infinity;
    if (!force && now - lastReport < 2500 && moved < 8) return;
    if (!force && now - lastReport < 1200) return;
    lastReport = now;
    lastReportPos = { lat: S.selfPos.lat, lng: S.selfPos.lng };
    Net.send({ t: 'pos', lat: S.selfPos.lat, lng: S.selfPos.lng, acc: S.selfPos.acc });
  }

  setInterval(() => reportPos(false), 3000);

  /* ------------------------------------------------------------ 联机 */

  Net.on('status', (e) => {
    if (e.state === 'open') {
      $('#home-hint').textContent = '已连接服务器 ' + Net.baseUrl;
      if (S.wasDown) {
        S.wasDown = false;
        if (S.inRoom) toast('连接已恢复', 'good');
      }
    } else if (e.state === 'closed' || e.state === 'retrying') {
      if (!S.inRoom) return;
      S.wasDown = true;
      const now = Date.now();
      if (!S.lastDownToast || now - S.lastDownToast > 4000) {
        S.lastDownToast = now;
        toast(e.retry ? `连接断开，正在第 ${e.retry} 次重连…` : '连接断开，正在重连…', 'bad');
      }
    }
  });

  Net.on('hello', (m) => {
    // 断线重连后自动回到房间
    if (S.inRoom && Net.roomCode) Net.joinRoom(Net.roomCode, currentName());
  });

  Net.on('joined', (m) => {
    S.inRoom = true;
    // 世界大厅走的是 {t:'world'}，不会经过 Net.joinRoom，这里补上房间码，断线重连才能自动回街区
    try { Net.roomCode = m.code; } catch (e) {}
    const isWorld = /^W\d/.test(String(m.code || '')) || m.code === 'WORLD';
    $('#lobby-code').textContent = isWorld ? '世界大厅' : m.code;
    $('#hud-code').textContent = isWorld ? '世界' : m.code;
    localStorage.setItem('hs_last_room', m.code);
  });

  Net.on('state', (m) => {
    const st = m.state;
    S.offset = st.serverNow - Date.now();
    S.isHost = st.hostId === Net.pid;
    S.state = st;
    S.isWorld = /^W\d/.test(String(st.code || '')) || st.code === 'WORLD';
    if (st.voice) { try { Voice.setSelf(Net.pid); Voice.sync(st.voice); } catch (e) {} }

    // 新一轮开始：清零本地跑动统计
    if (S.state && S.state.phase === 'hiding' && S.prevPhase !== 'hiding') {
      S.traveled = 0;
      S.lastTravelPos = null;
      S.travelT = 0;
    }
    S.prevPhase = S.state ? S.state.phase : null;

    // 累计跑动距离：每 5 秒采一个点，过滤静止抖动(<2m)和瞬移(>150m)
    if (S.selfPos) {
      const now = Date.now();
      if (!S.travelT) S.travelT = now;
      if (now - S.travelT >= 5000) {
        if (S.lastTravelPos) {
          const d = dist(S.lastTravelPos, S.selfPos);
          if (d > 2 && d < 150) S.traveled = (S.traveled || 0) + d;
        }
        S.lastTravelPos = { lat: S.selfPos.lat, lng: S.selfPos.lng };
        S.travelT = now;
      }
    }

    // ---- 多设备定位校准：倒计时 + 结果提示 ----
    const cal = st.calib;
    if (cal) {
      if (cal.active) {
        const left = Math.max(0, Math.ceil((cal.endsAt - Date.now()) / 1000));
        const got = cal.collecting || 0;
        const on = cal.online || 0;
        if (left > 0) {
          gpsWarn(`定位校准中：所有人站到一起别动 · 剩 ${left} 秒 · 已收到 ${got}/${on} 台手机定位`);
        }
      } else if (S.calibWasActive) {
        gpsWarn(null);
      }
      S.calibWasActive = cal.active;
      if (cal.result && cal.result.at && cal.result.at !== S.lastCalibAt) {
        S.lastCalibAt = cal.result.at;
        if (cal.result.ok) {
          const mine = (cal.result.applied || []).find((x) => x.pid === Net.pid);
          let txt = '定位校准完成';
          if (mine) {
            txt = mine.skipped
              ? `你的偏差太大（约 ${mine.meters} 米），这次没参与对齐，请到空旷处再来一次`
              : mine.meters < 1
                ? `你这台就是基准设备（精度 ${mine.acc} 米），坐标不动，其他手机已向你看齐`
                : `你的系统偏差 ${mine.meters} 米已扣除，位置和抓捕判定都更准了`;
          }
          const anchorName = cal.result.anchor && cal.result.anchor.name;
          if (anchorName) txt += `（基准：${anchorName}）`;
          toast(txt, 'ok');
          Feedback.speak('定位校准完成');
          Feedback.vibrate([120, 80, 120]);
        } else {
          toast('校准失败：' + (cal.result.reason || '未知原因'), 'warn');
          Feedback.speak('定位校准失败，请所有人站到一起再试一次');
        }
      }
    }

    // ---- 世界大厅状态条：轮次、今日积分、悬赏、复活倒计时 ----
    const wbar = $('#world-bar');
    if (wbar) {
      if (st.world) {
        wbar.classList.remove('hidden');
        const left = Math.max(0, Math.ceil((st.world.roundEndsAt - (st.serverNow || Date.now())) / 1000));
        const m = Math.floor(left / 60);
        const sec = left % 60;
        $('#world-round').textContent = `第 ${st.world.round || 1} 轮 · 换鬼 ${m}:${String(sec).padStart(2, '0')}`;
        $('#world-mine').textContent = `今日 ${st.world.myScore || 0} 分 · 悬赏 ${st.world.myBounty || 0}`;
        const rs = $('#world-respawn');
        if (st.world.respawnIn > 0) {
          rs.textContent = `⏳ ${Math.ceil(st.world.respawnIn / 1000)} 秒后回场`;
          rs.classList.remove('hidden');
        } else if (st.world.graceIn > 0) {
          rs.textContent = `🛡 保护 ${Math.ceil(st.world.graceIn / 1000)} 秒`;
          rs.classList.remove('hidden');
        } else {
          rs.classList.add('hidden');
        }
        const board = st.world.board || [];
        const top = board.slice(0, 3).map((b, i) => `${i + 1}.${b.name} ${b.score}`).join(' · ');
        $('#world-board').textContent = top ? '今日榜：' + top : '今日还没有人得分';
      } else {
        wbar.classList.add('hidden');
      }
    }

    // 事件 toast
    for (const ev of st.events || []) {
      const key = ev.at + '|' + ev.text;
      if (ev.at > S.lastEventAt - 60000 && !S.toastKeys.has(key)) {
        S.toastKeys.add(key);
        toast(ev.text, ev.kind === 'catch' ? 'bad' : ev.kind === 'task' ? 'good' : null);
      }
    }
    S.lastEventAt = Math.max(S.lastEventAt, ...(st.events || []).map((e) => e.at), 0);

    // 鬼的嗅探：方位 + 模糊距离，只显示给鬼
    if (st.sniff && st.sniff.at && st.sniff.at !== S.lastSniffAt && me() && me().role === 'it') {
      S.lastSniffAt = st.sniff.at;
      const el = $('#hud-sniff');
      if (st.sniff.dir) {
        const text = `嗅探：最近的猫在${st.sniff.dir}，大约 ${st.sniff.distance} 米`;
        toast(text, 'good');
        Feedback.speak(`最近的猫在${st.sniff.dir}，大约${st.sniff.distance}米`);
        el.textContent = `🧭 ${st.sniff.dir} · 约 ${st.sniff.distance} 米`;
        el.classList.remove('hidden');
        el.style.opacity = '1';
        clearTimeout(S.sniffFade);
        S.sniffFade = setTimeout(() => { el.style.opacity = '0.45'; }, 8000);
      } else {
        toast('嗅探：周围没有可闻到的猫（可能都屏息了）');
        el.textContent = '🧭 没有信号';
        el.classList.remove('hidden');
      }
    }
    if (st.phase !== 'seeking') {
      const el = $('#hud-sniff');
      if (el) { el.textContent = ''; el.classList.add('hidden'); }
    }

    render(st);
  });

  Net.on('error', (m) => toast(m.msg, 'bad'));
  Net.on('toast', (m) => toast(m.text, m.kind));
  Net.on('pong', (m) => { Net.latency = Date.now() - m.ts; });

  /* ------------------------------------------------------------ 渲染 */

  function me() {
    return S.state ? S.state.players.find((p) => p.isSelf) : null;
  }

  function render(st) {
    detectEvents(st);
    // 角色标签
    const my = me();
    const roleEl = $('#hud-role');
    if (my) {
      const isIt = my.role === 'it';
      roleEl.textContent = isIt ? '👹 鬼' : my.caught ? '🐱 已被抓' : '🐱 猫';
      roleEl.className = 'pill ' + (isIt ? 'it' : 'hider');
    }

    // 原生壳：游戏中开启附近蓝牙扫描（判断是否真的贴在一起），结束后关闭
    const wantScan = st.phase === 'hiding' || st.phase === 'seeking';
    if (wantScan !== S.scanOn) {
      S.scanOn = wantScan;
      Feedback.scan(wantScan);
    }

    // 附近设备指示（仅安卓 App）
    const bleEl = $('#hud-ble');
    if (bleEl) {
      if (Feedback.hasNative && wantScan) {
        if (!S.lastBleAt || Date.now() - S.lastBleAt > 3000) {
          S.lastBleAt = Date.now();
          const nb = Feedback.nearby();
          if (nb) {
            bleEl.classList.remove('hidden');
            if (nb.strong > 0) {
              bleEl.textContent = '📶 贴身';
              bleEl.className = 'hud-ble ok';
            } else if (nb.count > 0) {
              bleEl.textContent = '📶 附近 ' + nb.count;
              bleEl.className = 'hud-ble bad';
            } else {
              bleEl.textContent = '📶 无';
              bleEl.className = 'hud-ble bad';
            }
          }
        }
      } else {
        bleEl.classList.add('hidden');
      }
    }

    // 定位精度标签
    const accEl = $('#hud-acc');
    if (accEl) {
      const acc = S.selfPos && S.selfPos.acc;
      if (acc == null) {
        accEl.textContent = '±--';
        accEl.className = 'hud-acc';
      } else {
        accEl.textContent = '±' + Math.round(acc) + 'm';
        accEl.className = 'hud-acc ' + (acc <= 10 ? 'ok' : acc <= (st.config?.minAccuracy || 20) ? 'warn' : 'bad');
      }
    }

    if (st.phase === 'lobby') {
      if (S.screen !== 'lobby') showScreen('lobby');
      renderLobby(st);
      return;
    }

    if (st.phase === 'ended' && st.result) {
      if (S.screen !== 'result') showScreen('result');
      renderResult(st);
      return;
    }

    if (S.screen !== 'game') showScreen('game');
    MapView.update(st);
    renderSheet(st);
  }

  /* ---- 倒计时语音播报 ---- */

  const spokenKeys = new Set();
  const COUNT_MARKS = {
    hiding: [
      [60, '还有 1 分钟，快找好位置躲起来'],
      [30, '30 秒后开始搜寻'],
      [10, '10 秒后开始搜寻'],
    ],
    seeking: [
      [300, '还有 5 分钟'],
      [120, '还有 2 分钟'],
      [60, '还剩 1 分钟'],
      [30, '还剩 30 秒'],
      [10, '最后 10 秒'],
    ],
  };

  // 中途加入时，把已经过去的节点先标为"已播"，避免一进来就播"还有 5 分钟"
  function resetAnnounce(phase, left) {
    spokenKeys.clear();
    for (const [sec] of COUNT_MARKS[phase] || []) {
      if (left <= sec * 1000) spokenKeys.add(phase + ':' + sec);
    }
  }

  function announceCountdown(phase, left) {
    for (const [sec, text] of COUNT_MARKS[phase] || []) {
      const key = phase + ':' + sec;
      if (left <= sec * 1000 && !spokenKeys.has(key)) {
        spokenKeys.add(key);
        if (sec <= 10) {
          Feedback.beep('warn');
          Feedback.vibrate([80, 60, 80]);
        } else {
          Feedback.beep('tick');
        }
        Feedback.speak(text);
      }
    }
  }

  /* ---- 事件检测：震动 / 语音 / 弹窗 ---- */

  const prev = { phase: null, tasks: -1, catchId: null, caught: false, endedKey: null, outAt: 0 };

  function detectEvents(st) {
    const my = st.players.find((p) => p.isSelf);
    const taskCount = (st.taskPoints || []).length;
    const req = st.pendingCatch;

    // ① 任务点发布 → 震 3 秒弹窗
    if (prev.tasks !== -1 && taskCount > prev.tasks) {
      const added = taskCount - prev.tasks;
      const opening = prev.tasks <= 0;
      Feedback.taskNotice(
        opening
          ? `本局共 ${added} 个任务点，走到 40 米内点打卡，每个 +50 分`
          : added > 1
            ? `新增 ${added} 个任务点，快去看看吧（每个 +50 分）`
            : '发布了新任务点，快去看看吧（+50 分）'
      );
    }

    // ② 阶段播报
    if (st.phase !== prev.phase) {
      resetAnnounce(st.phase, Math.max(0, st.phaseEndsAt - (Date.now() + S.offset)));
      if (st.phase === 'hiding') {
        Feedback.beep('tick');
        Feedback.vibrate([100, 80, 100]);
        Feedback.speak(my && my.role === 'it' ? '游戏开始，你是鬼，闭眼原地等待' : '游戏开始，快躲起来');
      } else if (st.phase === 'seeking') {
        Feedback.vibrate([120, 80, 120]);
        Feedback.speak('搜寻开始，鬼出发了');
      }
    }

    // ③ 有人发起抓捕
    if (req && req.id !== prev.catchId) {
      if (req.targetId === Net.pid) {
        showCatchConfirm(req);
      } else if (req.byId === Net.pid) {
        toast(`已贴住 ${req.targetName}（${req.distance} 米），等对方确认…`, 'good');
      } else {
        toast(`${req.byName} 贴住了 ${req.targetName}，等待确认`);
      }
    }

    // ④ 我被抓 → 10 秒弹窗 + 长震（如果同时就结算了，交给结算弹窗，避免叠两层）
    if (my && my.caught && !prev.caught && st.phase !== 'ended') {
      const wsec = st.world ? Math.round((st.world.respawnIn || 45000) / 1000) : 0;
      Feedback.caughtNotice(
        st.world
          ? `你被抓了，本局不停：${wsec} 秒后自动回场，回场有 10 秒保护期。`
          : `你被 ${st.pendingCatch ? st.pendingCatch.byName : '鬼'} 抓住了，本局继续，可以帮同伴盯着倒计时。`,
        true
      );
    }
    // 世界大厅：回场提示
    if (st.world && prev.caught && my && !my.caught) {
      toast('你回场了，10 秒保护期内别人抓不到你', 'good');
      Feedback.speak('你回场了，十秒保护期');
      Feedback.vibrate([100, 60, 100]);
    }

    // ⑤ 结算
    if (st.phase === 'ended' && st.result && prev.endedKey !== st.result.endedAt) {
      prev.endedKey = st.result.endedAt;
      const mine = st.result.rankings.find((r) => r.id === Net.pid);
      const survived = !!mine && mine.role === 'hider' && !mine.caught;
      const caught = !!mine && mine.caught;
      const title = survived ? '你活下来了！' : caught ? '你被抓了' : '本局结束';
      Feedback.endNotice(
        title,
        `${st.result.hiderCount} 只猫，被抓 ${st.result.caughtCount} 只${mine ? `，你得了 ${mine.score} 分` : ''}`,
        survived
      );
    }

    // ⑥ 越界提醒（每 30 秒最多一次）
    if (
      S.selfPos &&
      st.seed &&
      st.config.areaRadius > 0 &&
      (st.phase === 'hiding' || st.phase === 'seeking')
    ) {
      const d = dist(S.selfPos, st.seed);
      if (d > st.config.areaRadius && Date.now() - prev.outAt > 30000) {
        prev.outAt = Date.now();
        Feedback.vibrate([200, 100, 200]);
        Feedback.speak('你已经离开活动范围，请往回走');
        toast(`你已离开活动范围 ${Math.round(d - st.config.areaRadius)} 米`, 'bad');
      }
    }

    prev.phase = st.phase;
    prev.tasks = taskCount;
    prev.catchId = req ? req.id : null;
    prev.caught = !!(my && my.caught);
  }

  /** 被抓确认：双方确认才成立 */
  function showCatchConfirm(req) {
    Feedback.vibrate([0, 500, 200, 500, 200, 500, 200, 500]);
    Feedback.beep('catch');
    Feedback.speak('你被贴住了，请确认是否被抓');
    Feedback.bigAlert({
      icon: '👹',
      title: '你被贴住了！',
      body: `${req.byName} 就在你 ${req.distance} 米内。确实被贴住就点「我确认被抓」；如果对方离得很远，点「我没被抓」。`,
      duration: 10000,
      kind: 'bad',
      actions: [
        {
          label: '我确认被抓',
          kind: 'btn-primary',
          onClick: () => Net.send({ t: 'catchConfirm', requestId: req.id, accept: true }),
        },
        {
          label: '我没被抓（距离太远）',
          kind: 'btn-ghost',
          onClick: () => Net.send({ t: 'catchConfirm', requestId: req.id, accept: false }),
        },
      ],
    });
  }

  /* ---- 大厅 ---- */

  let ghostSelectInit = false;

  function renderLobby(st) {
    $('#lobby-count').textContent = `${st.players.length}/12`;
    const ul = $('#lobby-players');
    ul.innerHTML = st.players
      .map((p) => {
        const tags = [];
        if (p.isHost) tags.push('<span class="tag host">房主</span>');
        if (p.isSelf) tags.push('<span class="tag">我</span>');
        if (!p.online) tags.push('<span class="tag">离线</span>');
        return `<li>
          <span class="avatar">${p.role === 'it' ? '👹' : '🐱'}</span>
          <span style="flex:1">${esc(p.name)}</span>
          ${tags.join('')}
          <span class="dot ${p.online ? '' : 'off'}"></span>
        </li>`;
      })
      .join('');

    const hostPanel = $('#host-panel');
    const isWorld = /^W\d/.test(String(st.code || '')) || st.code === 'WORLD';
    hostPanel.classList.toggle('hidden', !S.isHost || isWorld);
    if (isWorld) {
      const online = (st.players || []).filter((p) => p.online).length;
      $('#lobby-tip').classList.remove('hidden');
      $('#lobby-tip').textContent =
        online >= 2
          ? `世界大厅 · ${online} 人在线，你附近 2 公里内 ${st.nearby || 0} 人 · 5 秒后自动开局`
          : '世界大厅 · 至少 2 人自动开局，等更多人进来';
    } else {
      $('#lobby-tip').classList.toggle('hidden', S.isHost || st.players.length >= 2);
      $('#lobby-tip').textContent = st.players.length < 2 ? '至少需要 2 名玩家，把房间码发给小伙伴' : '等房主开局…';
    }

    if (S.isHost) {
      const sel = $('#set-ghost');
      const cur = sel.value;
      sel.innerHTML =
        '<option value="">随机抽签</option>' +
        st.players.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
      sel.value = cur && st.players.some((p) => p.id === cur) ? cur : '';
      $('#btn-start').disabled = st.players.length < 2;
    }
  }

  /* ---- 游戏面板 ---- */

  /** 任务点列表项（locked = 还没到搜寻阶段） */
  function taskItems(st, myPos, locked) {
    const selfId = me() ? me().id : null;
    const pts = (st.taskPoints || [])
      .filter((t) => !(t.doneBy || []).includes(selfId))
      .map((t) => ({ ...t, d: dist(myPos, t) }))
      .sort((a, b) => a.d - b.d);
    const radius = (st.config && st.config.taskRadius) || 40;
    return pts.map((t) => {
      const near = t.d <= radius;
      return {
        id: t.id,
        name: (t.label || '任务点') + ' ' + t.id,
        d: t.d,
        near,
        action: 'task',
        locked: !!locked,
        cls: near && !locked ? 'act good' : '',
        sub: locked
          ? `${distText(t.d)} · 搜寻开始后可以打卡`
          : `${distText(t.d)} · ${near ? '可以打卡' : '进入 ' + radius + ' 米内才能打卡'}`,
        task: t.title || null,
      };
    });
  }

  function renderSheet(st) {
    const my = me();
    const myPos = S.selfPos || (my && my.lat != null ? { lat: my.lat, lng: my.lng } : null);
    const list = $('#sheet-list');
    const empty = $('#sheet-empty');
    const title = $('#sheet-title');
    const items = [];

    // 屏息技能按钮（猫专用）
    const gaspBtn = $('#btn-gasp');
    const gaspTip = $('#gasp-tip');
    if (st.phase === 'seeking' && my && my.role === 'hider' && !my.caught) {
      gaspBtn.classList.remove('hidden');
      const cd = my.gaspCooldown || 0;
      if (my.gasping) {
        gaspBtn.disabled = true;
        gaspBtn.textContent = '屏息中…';
        gaspTip.textContent = '鬼的雷达上看不到你';
      } else if (cd > 0) {
        gaspBtn.disabled = true;
        gaspBtn.textContent = '冷却中';
        gaspTip.textContent = `${Math.ceil(cd / 1000)} 秒后可用`;
      } else {
        gaspBtn.disabled = false;
        gaspBtn.textContent = '屏息隐身 20 秒';
        gaspTip.textContent = '技能：让鬼暂时找不到你';
      }
    } else {
      gaspBtn.classList.add('hidden');
      gaspTip.textContent = '';
    }

    if (my && my.caught && st.phase !== 'ended') {
      if (st.world) {
        const sec = Math.max(0, Math.ceil((st.world.respawnIn || 0) / 1000));
        title.textContent = `被抓了 · ${sec} 秒后自动回场`;
        items.push({
          html: `<div class="sheet-empty">世界大厅不会结束：${sec} 秒后自动回场，回场有 10 秒保护期。这段时间可以看看战报、榜单和空投位置。</div>`,
          raw: true,
        });
      } else {
        title.textContent = '你已被抓住';
        items.push({ html: '<div class="sheet-empty">等这局结束吧，可以帮同伴盯着倒计时。</div>', raw: true });
      }
    } else if (st.phase === 'hiding') {
      if (my && my.role === 'it') {
        title.textContent = '躲藏阶段 · 闭眼等待，先别动';
        items.push({ html: '<div class="sheet-empty">猫正在散开，倒计时结束你就可以出发了。</div>', raw: true });
      } else {
        title.textContent = '躲藏阶段 · 顺手看看任务点在哪';
        const pts = taskItems(st, myPos, true);
        if (!pts.length) items.push({ html: '<div class="sheet-empty">本局没有任务点，找个好位置躲起来。</div>', raw: true });
        for (const t of pts) items.push(t);
      }
    } else if (st.phase === 'seeking') {
      if (my && my.role === 'it') {
        const pending = st.pendingCatch && st.pendingCatch.byId === my.id;
        title.textContent = pending
          ? `已贴住 ${st.pendingCatch.targetName}，等对方确认…`
          : `贴住他 · 必须进到 ${st.config.catchRadius} 米以内`;
        const targets = st.players
          .filter((p) => p.role === 'hider' && !p.caught)
          .map((p) => ({ ...p, d: dist(myPos, p) }))
          .sort((a, b) => a.d - b.d);
        if (!targets.length) items.push({ html: '<div class="sheet-empty">所有猫都被抓住了</div>', raw: true });
        for (const t of targets) {
          const lost = t.lat == null;
          const near = !lost && t.d <= st.config.catchRadius;
          const accOk = (t.acc == null || t.acc <= (st.config.minAccuracy || 20));
          items.push({
            id: t.id,
            name: t.name,
            d: t.d,
            lost,
            near,
            pending,
            accOk,
            action: 'catch',
            cls: near && accOk && !pending ? 'act' : '',
            sub: lost
              ? '信号丢失 · 雷达看不到它'
              : `${distText(t.d)} · ${!accOk ? '对方定位精度不足，等一下再抓' : near ? '已贴到，可以发起抓捕' : '还需靠近 ' + distText(Math.max(0, t.d - st.config.catchRadius))}`,
          });
        }
      } else {
        title.textContent = '打卡任务点（+50 分/个）';
        const pts = taskItems(st, myPos, false);
        if (!pts.length) items.push({ html: `<div class="sheet-empty">${(st.taskPoints || []).length ? '任务点都打完了，活下去！' : '本局没有任务点，躲到结束就行'}</div>`, raw: true });
        for (const t of pts) items.push(t);
      }
    }

    if (!items.length) {
      empty.classList.remove('hidden');
      list.innerHTML = '';
      return;
    }
    empty.classList.add('hidden');

    list.innerHTML = '';
    for (const it of items) {
      if (it.raw) {
        list.insertAdjacentHTML('beforeend', it.html);
        continue;
      }
      const row = document.createElement('div');
      row.className = 'target-row' + (it.pending ? ' disabled' : '');
      const btnLabel = it.action === 'catch'
        ? (it.pending ? '等待确认' : '贴住')
        : (it.locked ? '等搜寻' : '打卡');
      row.innerHTML = `
        <span class="avatar">${it.action === 'catch' ? '🐱' : '🎯'}</span>
        <div class="info">
          <div class="nm">${esc(it.name)}</div>
          <div class="sub">${esc(it.sub)}</div>
          ${it.task ? `<div class="task-brief">${esc(it.task)}</div>` : ''}
        </div>
        <button class="btn ${it.cls}" ${(it.action === 'catch' && (it.lost || it.pending)) || it.locked ? 'disabled' : ''}>${btnLabel}</button>`;
      const btn = row.querySelector('button');
      btn.addEventListener('click', () => {
        if (it.action === 'catch') {
          Net.send({ t: 'catch', targetId: it.id });
          btn.disabled = true;
          btn.textContent = '已发起…';
          setTimeout(() => {
            btn.disabled = false;
            btn.textContent = '贴住';
          }, 2500);
        } else {
          openTaskCard(it, () => {
            Net.send({ t: 'task', pointId: it.id });
            btn.disabled = true;
            btn.textContent = '已打卡';
            setTimeout(() => {
              btn.disabled = false;
              btn.textContent = '打卡';
            }, 1500);
          });
        }
      });
      list.appendChild(row);
    }
  }


  /* ---- 结算 ---- */

  function renderResult(st) {
    const r = st.result;
    const my = me();
    const caught = my && my.caught;
    $('#result-title').textContent = r.reason === 'timeup' ? '时间到 · 猫赢了' : '全部被抓 · 鬼获胜';
    const mine = r.rankings.find((x) => x.id === Net.pid);
    const rank = r.rankings.findIndex((x) => x.id === Net.pid) + 1;
    const traveled = Math.round(S.traveled || 0);
    const stat = `跑了 ${traveled} 米 · 打卡 ${my ? my.tasksDone : 0} 个`;
    $('#result-sub').textContent = (mine
      ? `你排第 ${rank} 名 · ${mine.score} 分${caught ? ' · 被抓住了' : ''}`
      : `共 ${r.hiderCount} 只猫，被抓 ${r.caughtCount} 只`) + ' · ' + stat;

    $('#result-list').innerHTML = r.rankings
      .map((x, i) => `<li class="${x.id === Net.pid ? 'me' : ''}">
        <span class="rank ${i === 0 ? 'top' : ''}">${i + 1}</span>
        <span class="avatar">${x.role === 'it' ? '👹' : x.caught ? '💀' : '🐱'}</span>
        <span class="rname">${esc(x.name)}</span>
        <span class="rrole ${x.role === 'it' ? 'it' : ''}">${x.role === 'it' ? '鬼' : '猫'}</span>
        <span class="rscore">${x.score}</span>
      </li>`)
      .join('');

    $('#btn-again').classList.toggle('hidden', !S.isHost);
  }

  /* ------------------------------------------------------------ 计时 */

  setInterval(() => {
    if (!S.state || (S.state.phase !== 'hiding' && S.state.phase !== 'seeking')) return;
    const now = Date.now() + S.offset;
    const w = S.state.world;
    // 世界大厅没有"本局结束时间"，顶部显示的是本轮换鬼倒计时
    const endsAt = w ? (w.roundEndsAt || 0) : S.state.phaseEndsAt;
    const left = Math.max(0, endsAt - now);
    $('#hud-timer').textContent = fmt(left);
    const my = me();
    $('#hud-phase').textContent = w
      ? `第 ${w.round || 1} 轮 · 换鬼`
      : S.state.phase === 'hiding'
        ? (my && my.role === 'it' ? '闭眼等待' : '躲藏中')
        : '搜寻中';
    // 最后 10 秒变红
    $('#hud-timer').style.color = left < 10000 ? '#ff5c7a' : '#eaf2ff';
    if (!w) announceCountdown(S.state.phase, left);
  }, 200);

  /* ------------------------------------------------------------ 交互绑定 */

  function currentName() {
    return ($('#input-name').value || localStorage.getItem('hs_name') || '玩家').slice(0, 12);
  }

  $('#input-name').addEventListener('input', (e) => {
    localStorage.setItem('hs_name', e.target.value.slice(0, 12));
  });

  $('#btn-create').addEventListener('click', async () => {
    Feedback.unlock();
    const name = currentName();
    localStorage.setItem('hs_name', name);
    if (!name.trim()) return toast('先起个昵称吧', 'bad');
    Net.connect();
    toast('正在创建房间…');
    // 建房走 WS：先连上，等待 hello 后发 create
    const tryCreate = () => {
      if (!Net.connected) return setTimeout(tryCreate, 400);
      Net.send({ t: 'create', name });
    };
    tryCreate();
  });

  $('#btn-join').addEventListener('click', async () => {
    Feedback.unlock();
    const code = $('#input-code').value.trim();
    const name = currentName();
    if (code.length !== 4) return toast('请输入 4 位房间码', 'bad');
    if (!name.trim()) return toast('先起个昵称吧', 'bad');
    localStorage.setItem('hs_name', name);
    Net.connect();
    const go = () => {
      if (!Net.connected) return setTimeout(go, 400);
      Net.joinRoom(code, name);
    };
    go();
  });

  /* ---- 房间参数：全部可自定义，并记住上次的设置 ---- */

  const CFG_KEY = 'hs_cfg';

  function updateRolesHint() {
    const g = Math.max(1, Math.round(Number($('#set-ghost-count').value) || 1));
    const max = Math.max(2, Math.round(Number($('#set-max').value) || 12));
    const hint = $('#set-roles-hint');
    if (hint) hint.textContent = `当前设置：鬼 ${g} 人，猫 = 其余在线玩家（房间上限 ${max} 人）`;
  }

  function saveSettings(cfg) {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {}
  }

  function applySavedSettings() {
    let c = {};
    try { c = JSON.parse(localStorage.getItem(CFG_KEY) || '{}') || {}; } catch (e) { c = {}; }
    const setv = (id, v) => {
      const el = $(id);
      if (el && v != null && Number.isFinite(Number(v))) el.value = v;
    };
    setv('#set-hide', c.hideSeconds);
    setv('#set-seek', c.seekSeconds ? Math.round((c.seekSeconds / 60) * 10) / 10 : undefined);
    setv('#set-catch', c.catchRadius);
    setv('#set-acc', c.minAccuracy);
    setv('#set-ghost-count', c.ghostCount);
    setv('#set-max', c.maxPlayers);
    setv('#set-task', c.taskCount);
    setv('#set-extra', c.extraTaskEvery);
    setv('#set-sniff', c.sniffEvery);
    setv('#set-confirm', c.confirmWindowMs ? Math.round(c.confirmWindowMs / 1000) : undefined);
    setv('#set-area', c.areaRadius);
    setv('#set-calib-sec', c.calibSeconds);
    if ($('#set-radar') && c.radar) $('#set-radar').value = c.radar;
    if ($('#set-move') && typeof c.allowGhostMove === 'boolean') $('#set-move').checked = c.allowGhostMove;
    updateRolesHint();
  }

  ['#set-ghost-count', '#set-max'].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener('input', updateRolesHint);
  });

  $('#btn-start').addEventListener('click', () => {
    Feedback.unlock();
    const num = (id, min, max, dflt) => {
      const v = Number($(id).value);
      if (!Number.isFinite(v)) return dflt;
      return Math.max(min, Math.min(max, v));
    };
    const cfg = {
      hideSeconds: Math.round(num('#set-hide', 15, 600, 90)),
      seekSeconds: Math.round(num('#set-seek', 1, 60, 10) * 60),
      catchRadius: Math.round(num('#set-catch', 3, 30, 8)),
      minAccuracy: Math.round(num('#set-acc', 5, 60, 20)),
      ghostCount: Math.round(num('#set-ghost-count', 1, 4, 1)),
      maxPlayers: Math.round(num('#set-max', 2, 20, 12)),
      taskCount: Math.round(num('#set-task', 0, 8, 3)),
      extraTaskEvery: Math.round(num('#set-extra', 0, 600, 90)),
      sniffEvery: Math.round(num('#set-sniff', 0, 300, 60)),
      confirmWindowMs: Math.round(num('#set-confirm', 5, 60, 10) * 1000),
      areaRadius: Math.round(num('#set-area', 0, 20000, 1200)),
      calibSeconds: Math.round(num('#set-calib-sec', 8, 30, 15)),
      radar: $('#set-radar').value,
      allowGhostMove: !!($('#set-move') && $('#set-move').checked),
    };
    const ghostId = $('#set-ghost').value || undefined;
    saveSettings(cfg);
    Net.send({ t: 'start', config: cfg, ghostId });
  });

  $('#btn-copy-code').addEventListener('click', async () => {
    const code = $('#lobby-code').textContent;
    try {
      await navigator.clipboard.writeText(code);
      toast('房间码已复制：' + code, 'good');
    } catch {
      toast('房间码：' + code);
    }
  });

  $('#btn-leave-lobby').addEventListener('click', () => {
    Net.leaveRoom();
    S.inRoom = false;
    S.state = null;
    showScreen('home');
  });

  $('#btn-again').addEventListener('click', () => Net.send({ t: 'reset' }));

  $('#btn-back-home').addEventListener('click', () => {
    Net.leaveRoom();
    S.inRoom = false;
    S.state = null;
    showScreen('home');
  });

  $('#btn-gps').addEventListener('click', () => {
    MapView.centerOnSelf();
    toast(gpsOk ? `定位精度 ${Math.round(S.selfPos?.acc || 0)} 米` : '还没有定位信号');
  });

  $('#btn-menu').addEventListener('click', () => openOverlay('menu'));

  /** 统一的"返回上一级"：由顶部 ← 按钮和安卓返回键共用 */
  window.HSAppBack = function () {
    try {
      if (window.WorldPanel && WorldPanel.isOpen && WorldPanel.isOpen()) {
        WorldPanel.close();
        return 'true';
      }
      const ov = $('#overlay');
      if (ov && !ov.classList.contains('hidden')) { closeOverlay(); return 'true'; }
      const tm = document.getElementById('task-mask');
      if (tm) { tm.remove(); return 'true'; }
      const conf = document.getElementById('catch-confirm');
      if (conf) { conf.remove(); return 'true'; }
      if (S.inRoom) {
        const isWorld = /^W\d/.test(String(S.state && S.state.code || '')) || (S.state && S.state.code === 'WORLD');
        const msg = isWorld ? '离开世界大厅回到首页？（今日积分会保留）' : '离开这个房间回到首页？';
        if (window.confirm(msg)) {
          Net.leaveRoom();
          S.inRoom = false;
          S.state = null;
          S.isWorld = false;
          // 退出时把世界面板和遮罩一起收干净，否则残留的 mask 会盖住首页按钮，
          // 再点「进世界大厅」时点到的是一层看不见的遮罩 → 看起来就是「进不去了」
          try { if (window.WorldPanel) WorldPanel.close(); } catch (e) {}
          const mk = document.getElementById('w2-mask');
          if (mk) mk.style.display = 'none';
          const pn = document.getElementById('w2-panel');
          if (pn) pn.style.display = 'none';
          showScreen('home');
          toast(isWorld ? '已离开世界大厅' : '已离开房间');
        }
        return 'true';
      }
      return 'false';
    } catch (e) {
      return 'false';
    }
  };

  const backBtn = $('#btn-back');
  if (backBtn) backBtn.addEventListener('click', () => { window.HSAppBack(); });

  // 浏览器/其它壳的返回事件
  window.addEventListener('hs-back', () => { window.HSAppBack(); });

  $('#btn-gasp').addEventListener('click', () => {
    Feedback.unlock();
    Net.send({ t: 'gasp' });
    Feedback.vibrate([60, 40, 60]);
    Feedback.speak('屏息，你从雷达上消失了');
  });

  $('#btn-invite').addEventListener('click', () => openOverlay('invite'));

  // 底部面板可上滑展开（简单手势）
  const sheet = $('#action-sheet');
  let dragStart = null;
  sheet.addEventListener('touchstart', (e) => { dragStart = e.touches[0].clientY; }, { passive: true });
  sheet.addEventListener('touchend', (e) => {
    if (dragStart == null) return;
    const dy = e.changedTouches[0].clientY - dragStart;
    sheet.style.maxHeight = dy < -40 ? '72vh' : '46vh';
    sheet.querySelector('.sheet-body').style.maxHeight = dy < -40 ? '58vh' : '34vh';
    dragStart = null;
  }, { passive: true });

  /* ------------------------------------------------------------ 弹层 */

  const RULES = `
    <h4>一句话</h4>
    <p>一个人当「鬼」，其他人当「猫」。猫先躲，鬼限时抓人，被抓到的人出局。</p>
    <h4>流程</h4>
    <ol>
      <li><b>建房 / 加入</b>：房主创建房间后把 4 位房间码发给同伴，每人用自己的手机加入。</li>
      <li><b>抽签</b>：房主点「开始游戏」，系统随机抽 1 人当鬼（也可以在设置里指定）。</li>
      <li><b>躲藏</b>：鬼闭眼原地不动 60~180 秒，猫散开躲避，顺手打卡任务点。</li>
      <li><b>搜寻</b>：倒计时结束后鬼出发。鬼走到猫身边 <b>抓捕距离</b> 以内，点「抓住」即判定成功。</li>
      <li><b>结算</b>：时间到或所有猫被抓即结束，按分数排名。</li>
    </ol>
    <h4>计分</h4>
    <ul>
      <li>鬼：每抓到一只 +100 分</li>
      <li>猫：每个任务点 +50 分，存活到结束 +30 分</li>
    </ul>
    <h4>鬼的雷达</h4>
    <p><span class="kv">精确</span>：每 3 秒刷新猫的真实位置，最容易抓到。<br>
       <span class="kv">模糊</span>：位置有 ±80 米偏移，每 12 秒抖动一次，需要靠判断。<br>
       <span class="kv">关闭</span>：地图上看不到猫，纯靠眼睛和脚步声。</p>
    <h4>安全提示</h4>
    <p>只在熟悉的开放场地玩（公园、校园、小区），不要进马路、工地、水域；被抓到就原地举手，别推搡；天黑请开手电。</p>`;

  /** 复制文本（兼容不支持 clipboard 的环境） */
  function copyText(text) {
    const fallback = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        toast('链接已复制');
      } catch (e) { toast('复制失败，请手动长按选中下面的链接', 'bad'); }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast('链接已复制'), fallback);
    } else fallback();
  }

  /** 任务卡：看清楚要拍什么，拍完才打卡 */
  function openTaskCard(it, onDone) {
    const old = document.getElementById('task-mask');
    if (old) old.remove();

    const mask = document.createElement('div');
    mask.id = 'task-mask';
    mask.className = 'modal-mask';
    mask.innerHTML = `
      <div class="modal-card">
        <h3>${esc(it.name || '任务点')}</h3>
        <p class="task-text">${esc(it.task || '走到这里，拍一张照片留作纪念（这张照片只在你自己手机里）')}</p>
        <div class="photo-row">
          <label class="btn" for="task-photo">📷 拍照 / 选图</label>
          <input id="task-photo" type="file" accept="image/*" capture="environment" hidden>
          <img id="task-preview" class="preview hidden" alt="预览">
          <span id="task-photo-hint" class="hint-inline">还没拍照</span>
        </div>
        <div class="modal-actions">
          <button class="btn btn-ghost" id="task-cancel">再走近一点</button>
          <button class="btn btn-primary" id="task-do" disabled>完成了，+50 分</button>
        </div>
        <p class="hint-inline" style="margin-top:10px">照片只存在你自己手机里，不会上传；打卡后分数才算。</p>
      </div>`;
    document.body.appendChild(mask);

    const input = mask.querySelector('#task-photo');
    const preview = mask.querySelector('#task-preview');
    const hint = mask.querySelector('#task-photo-hint');
    const doBtn = mask.querySelector('#task-do');

    input.addEventListener('change', () => {
      const file = input.files && input.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          // 压到 640 宽，避免手机里存太大
          const w = Math.min(640, img.width);
          const h = Math.round(img.height * (w / img.width));
          const cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          cv.getContext('2d').drawImage(img, 0, 0, w, h);
          preview.src = cv.toDataURL('image/jpeg', 0.7);
          preview.classList.remove('hidden');
          hint.textContent = '已拍照 ✓';
          doBtn.disabled = false;
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });

    mask.querySelector('#task-cancel').addEventListener('click', () => mask.remove());
    doBtn.addEventListener('click', () => {
      mask.remove();
      if (typeof onDone === 'function') onDone();
    });
  }

  function openOverlay(kind) {
    const title = { rules: '玩法说明', history: '历史战绩', settings: '设置', menu: '菜单', invite: '邀请好友' }[kind] || '';
    $('#overlay-title').textContent = title;
    const body = $('#overlay-body');

    if (kind === 'invite') {
      const code = S.state?.code || localStorage.getItem('hs_last_room') || '';
      const base = Net.baseUrl;
      const link = `${base}/?room=${code}`;
      const qr = `${base}/qr?data=${encodeURIComponent(link)}`;
      body.innerHTML = `
        <p class="kv">让小伙伴扫这个码，或点「分享链接」直接发给他，就能加入房间 <b>${esc(code)}</b>。</p>
        <div style="text-align:center;margin:16px 0">
          <img id="qr-img" src="${qr}" alt="邀请二维码" style="width:220px;height:220px;border-radius:14px;background:#fff;padding:8px">
          <p id="qr-fail" class="kv" style="display:none;color:#ffb4b4;margin-top:10px">二维码没加载出来（多半是服务器刚重启）。链接就在下面，直接复制也能用；点「重试」再生成一次。</p>
        </div>
        <p style="text-align:center;font-size:13px;word-break:break-all;color:#9dfedd">${esc(link)}</p>
        <div style="display:flex;gap:10px;margin-top:14px">
          <button id="btn-inv-share" class="btn btn-primary" style="flex:1">分享链接</button>
          <button id="btn-inv-copy" class="btn" style="flex:1">复制链接</button>
          <button id="btn-inv-retry" class="btn" style="flex:1">重试码</button>
        </div>
        <p class="kv" style="margin-top:14px">提示：如果提示「不安全」，是自签证书的关系，点「继续访问」即可；进来后记得填昵称。</p>`;

      const img = $('#qr-img');
      if (img) {
        img.addEventListener('error', () => {
          img.style.display = 'none';
          const f = $('#qr-fail');
          if (f) f.style.display = 'block';
        });
      }
      const copyBtn = $('#btn-inv-copy');
      if (copyBtn) copyBtn.addEventListener('click', () => copyText(link));
      const shareBtn = $('#btn-inv-share');
      if (shareBtn) shareBtn.addEventListener('click', async () => {
        try {
          if (navigator.share) {
            await navigator.share({ title: '来一起玩躲猫猫', text: `房间号 ${code}，点开链接直接加入`, url: link });
          } else {
            copyText(link);
          }
        } catch (e) { /* 用户取消，忽略 */ }
      });
      const retryBtn = $('#btn-inv-retry');
      if (retryBtn) retryBtn.addEventListener('click', () => {
        const im = $('#qr-img');
        if (im) { im.style.display = ''; im.src = qr + '&r=' + Date.now(); }
        const f = $('#qr-fail');
        if (f) f.style.display = 'none';
        toast('正在重新生成二维码…');
      });
    } else if (kind === 'rules') {
      body.innerHTML = RULES;
    } else if (kind === 'settings') {
      body.innerHTML = `
        <p class="kv">服务器：${esc(Net.baseUrl)}</p>
        <div class="seg" id="seg-map">
          <button data-src="gaode" class="${MapView.source === 'gaode' ? 'on' : ''}">高德底图</button>
          <button data-src="osm" class="${MapView.source === 'osm' ? 'on' : ''}">OSM 底图</button>
        </div>
        <p class="kv">高德在国内更稳；OSM 在海外更准。切换后可能需要重新授权定位。</p>
        <h4>自定义服务器</h4>
        <p class="kv">如果你把服务端部署到了别处（或使用打包好的 APK），可在这里填写地址，例如 https://hide.example.com</p>
        <input id="input-server" class="input" placeholder="留空 = 使用当前页面地址" value="${esc(localStorage.getItem('hs_server') || '')}">
        <button id="btn-save-server" class="btn btn-ghost btn-sm" style="margin-top:10px">保存并重连</button>
        <h4>提示方式</h4>
        <div class="seg" id="seg-voice">
          <button data-v="on" class="${Feedback.voiceOn ? 'on' : ''}">语音播报 开</button>
          <button data-v="off" class="${Feedback.voiceOn ? '' : 'on'}">关</button>
        </div>
        <div class="seg" id="seg-vib">
          <button data-v="on" class="${Feedback.vibrateOn ? 'on' : ''}">震动提醒 开</button>
          <button data-v="off" class="${Feedback.vibrateOn ? '' : 'on'}">关</button>
        </div>
        <p class="kv">苹果手机系统没有网页震动接口，只能靠提示音和弹窗提醒；安卓可以真震动。</p>
        <h4>重新授权定位</h4>
        <button id="btn-regeo" class="btn btn-ghost btn-sm">重新开始定位</button>`;
      body.querySelectorAll('#seg-map button').forEach((b) => {
        b.addEventListener('click', () => {
          MapView.setSource(b.dataset.src);
          body.querySelectorAll('#seg-map button').forEach((x) => x.classList.toggle('on', x === b));
        });
      });
      body.querySelector('#btn-save-server').addEventListener('click', () => {
        const v = body.querySelector('#input-server').value.trim();
        Net.setServer(v);
        toast('已保存，正在重连…', 'good');
        Net.disconnect();
        setTimeout(() => Net.connect(), 300);
      });
      body.querySelectorAll('#seg-voice button').forEach((b) => {
        b.addEventListener('click', () => {
          Feedback.voiceOn = b.dataset.v === 'on';
          localStorage.setItem('hs_voice', Feedback.voiceOn ? '1' : '0');
          body.querySelectorAll('#seg-voice button').forEach((x) => x.classList.toggle('on', x === b));
          if (Feedback.voiceOn) Feedback.speak('语音播报已开启');
        });
      });
      body.querySelectorAll('#seg-vib button').forEach((b) => {
        b.addEventListener('click', () => {
          Feedback.vibrateOn = b.dataset.v === 'on';
          localStorage.setItem('hs_vib', Feedback.vibrateOn ? '1' : '0');
          body.querySelectorAll('#seg-vib button').forEach((x) => x.classList.toggle('on', x === b));
          if (Feedback.vibrateOn) Feedback.vibrate([80, 50, 80]);
        });
      });
      body.querySelector('#btn-regeo').addEventListener('click', () => {
        if (watchId != null) navigator.geolocation.clearWatch(watchId);
        watchId = null;
        startGeo();
        toast('已重新申请定位');
      });
    } else if (kind === 'history') {
      body.innerHTML = '<p class="kv">加载中…</p>';
      fetch(Net.baseUrl + '/api/history')
        .then((r) => r.json())
        .then((arr) => {
          if (!arr.length) {
            body.innerHTML = '<p class="kv">还没有打完的对局</p>';
            return;
          }
          body.innerHTML = arr
            .map((h) => {
              const d = new Date(h.endedAt);
              const top = h.rankings[0];
              const time = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
              return `<p><b>${time}</b> · 房间 ${esc(h.code)} · ${h.reason === 'timeup' ? '时间到' : '团灭'} · 冠军 <b>${esc(top ? top.name : '-')}</b>（${top ? top.score : 0} 分，${h.rankings.length} 人）</p>`;
            })
            .join('');
        })
        .catch(() => { body.innerHTML = '<p class="kv">读取失败，检查服务端是否在线</p>'; });
    } else if (kind === 'menu') {
      body.innerHTML = `
        <p class="kv">房间 ${esc(S.state?.code || '-')} · 服务器 ${esc(Net.baseUrl)}</p>
        <div class="sheet-list" style="margin-top:12px">
          <button class="btn btn-ghost" data-act="rules">玩法说明</button>
          <button class="btn btn-ghost" data-act="settings">设置（地图 / 服务器）</button>
          ${S.isHost && S.state && S.state.phase !== 'lobby' && S.state.phase !== 'ended'
            ? '<button class="btn btn-ghost" data-act="retask">重排任务点（避开水面/马路）</button>' : ''}
          <button class="btn btn-ghost" data-act="center">地图回到我的位置</button>
          <button class="btn btn-ghost" data-act="leave">离开房间</button>
        </div>`;
      body.querySelectorAll('[data-act]').forEach((b) => {
        b.addEventListener('click', () => {
          const act = b.dataset.act;
          if (act === 'leave') {
            Net.leaveRoom();
            S.inRoom = false;
            S.state = null;
            closeOverlay();
            showScreen('home');
            return;
          }
          if (act === 'retask') {
            Net.send({ t: 'retask' });
            toast('正在重新挑选任务点…');
            closeOverlay();
            return;
          }
          if (act === 'center') { MapView.centerOnSelf(); closeOverlay(); return; }
          openOverlay(act);
        });
      });
    }

    $('#overlay').classList.remove('hidden');
  }

  function closeOverlay() {
    $('#overlay').classList.add('hidden');
  }

  $('#overlay-close').addEventListener('click', closeOverlay);
  $('#overlay').addEventListener('click', (e) => {
    if (e.target.id === 'overlay') closeOverlay();
  });
  $$('.link-btn').forEach((b) => b.addEventListener('click', () => openOverlay(b.dataset.open)));

  /* ------------------------------------------------------------ 初始化 */

  function boot() {
    const savedName = localStorage.getItem('hs_name');
    if (savedName) $('#input-name').value = savedName;

    // 分享链接里带房间码时自动填入
    const url = new URL(location.href);
    const room = url.searchParams.get('room');
    if (room && /^\d{4}$/.test(room)) {
      $('#input-code').value = room;
      $('#home-hint').textContent = `已填入房间码 ${room}，填昵称后点「加入」`;
    }

    // 语音 / 震动 自检（安卓上没声音时，点一下就能判断是"系统没装语音包"还是"游戏没播报"）
    const tv = $('#btn-test-voice');
    if (tv) tv.onclick = () => {
      try { Feedback.unlock(); } catch (e) {}
      Feedback.beep('task');
      Feedback.speak('语音测试：躲猫猫，搜寻开始，剩余时间两分钟', { force: true });
      let info = null;
      try { if (window.HS && window.HS.ttsInfo) info = window.HS.ttsInfo(); } catch (e) {}
      if (info) {
        try {
          const o = JSON.parse(info);
          if (o.ready) toast(`语音引擎正常（${o.engine || '系统默认'}）`, 'good');
          else if (o.engineCount > 0) toast('检测到语音引擎但中文包不可用，请在系统设置里安装「中文（中国）」语音数据', 'warn');
          else toast('这台手机没有语音引擎，已改用提示音 + 震动提醒', 'warn');
        } catch (e) { toast('语音引擎信息：' + info); }
      }
    };
    const tvb = $('#btn-test-vibrate');
    if (tvb) tvb.onclick = () => {
      try { Feedback.unlock(); } catch (e) {}
      Feedback.vibrate([200, 100, 200, 100, 400]);
    };

    const btnCalib = $('#btn-calib');
    if (btnCalib) btnCalib.onclick = () => {
      const el = $('#set-calib-sec');
      const sec = Math.max(8, Math.min(30, Math.round(Number(el && el.value) || 15)));
      Net.send({ t: 'calib', seconds: sec });
      toast(`已发起校准：所有人站到一起别动 ${sec} 秒，屏幕上方会显示已收到几台手机的定位`);
      Feedback.speak('开始定位校准，请所有人站到一起，不要走动', { force: true });
      Feedback.vibrate([80, 60, 80]);
    };

    applySavedSettings();
    bindVoice();
    bindWorld();
    bindUpdate();
    startGeo();
    Net.connect();

    // PWA 离线壳（仅安全上下文可用：https 或 localhost）
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  boot();

  // 调试/自检用（不参与游戏逻辑）
  window.__hs = {
    get state() { return S.state; },
    get me() { return me(); },
    get screen() { return S.screen; },
    get traveled() { return Math.round(S.traveled || 0); },
  };
})();
