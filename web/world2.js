/**
 * 世界大厅扩展面板（不自成一体，只做「世界」相关 UI 与提示）
 * 依赖：net.js 的 Net、feedback.js 的 Feedback、app.js 提供的游戏状态流。
 * 全部 DOM 与样式在这里自己注入，不动现有页面结构。
 */
(function () {
  'use strict';

  const S = {
    st: null,
    open: false,
    unread: 0,
    lastChatAt: 0,
    lastFeedAt: 0,
    lastEventName: '',
    lastWantedId: '',
    lastSupplyIds: '',
    lastBeepAt: 0,
    heartAt: 0,
    x: null,
  };

  /* ---------------------------------------------------------- 工具 */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function dist(a, b) {
    if (!a || !b || a.lat == null || b.lat == null) return Infinity;
    const R = 6371000;
    const rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function distText(m) {
    if (!Number.isFinite(m)) return '距离未知';
    if (m < 100) return `${Math.round(m)} 米`;
    if (m < 1000) return `${Math.round(m / 10) * 10} 米`;
    return `${(m / 1000).toFixed(1)} 公里`;
  }

  function mmss(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function toast(text, kind) {
    const layer = document.getElementById('toast-layer');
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
    }, 3000);
    while (layer.children.length > 3) layer.firstChild.remove();
  }

  function self() {
    return S.st ? (S.st.players || []).find((p) => p.isSelf) : null;
  }

  /* ---------------------------------------------------------- 样式 */

  const CSS = `
  .w2-fab{position:fixed;right:12px;bottom:150px;z-index:60;display:none;align-items:center;gap:6px;padding:9px 13px;border-radius:22px;
    background:linear-gradient(135deg,#33246b,#5b3ea8);color:#f3eeff;font-size:13px;font-weight:600;border:1px solid rgba(180,150,255,.5);
    box-shadow:0 8px 22px rgba(40,10,90,.45)}
  .w2-fab .dot{min-width:16px;height:16px;border-radius:9px;background:#ff5c7a;color:#fff;font-size:11px;line-height:16px;text-align:center;padding:0 4px}
  .w2-mask{position:fixed;inset:0;z-index:70;background:rgba(6,8,18,.62);display:none;backdrop-filter:blur(3px)}
  .w2-panel{position:fixed;left:0;right:0;bottom:0;z-index:71;max-height:86vh;display:none;flex-direction:column;
    background:#101528;border-radius:18px 18px 0 0;border-top:1px solid rgba(120,140,255,.35);box-shadow:0 -12px 40px rgba(0,0,0,.5)}
  .w2-bar{display:flex;align-items:center;justify-content:space-between;padding:12px 14px 8px;border-bottom:1px solid rgba(120,140,255,.18)}
  .w2-bar h3{margin:0;font-size:15px;color:#eaf2ff}
  .w2-x{background:none;border:0;color:#8ea6d8;font-size:20px;padding:0 6px}
  .w2-body{overflow-y:auto;padding:10px 14px 22px;display:flex;flex-direction:column;gap:12px}
  .w2-card{background:#161e36;border:1px solid rgba(120,140,255,.22);border-radius:12px;padding:11px 12px}
  .w2-card h4{margin:0 0 8px;font-size:13px;color:#9fb4e8;font-weight:600;letter-spacing:.5px}
  .w2-me{display:flex;flex-wrap:wrap;gap:8px;font-size:12.5px;color:#c9d6f2}
  .w2-me b{color:#7ff0c4}
  .w2-tag{background:rgba(120,140,255,.16);border:1px solid rgba(120,140,255,.4);border-radius:8px;padding:2px 7px;font-size:11.5px;color:#b9c8ff}
  .w2-row{display:flex;align-items:center;gap:8px;padding:6px 0;font-size:13px;color:#dbe6ff;border-bottom:1px dashed rgba(120,140,255,.12)}
  .w2-row:last-child{border-bottom:0}
  .w2-row .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .w2-row .sub{font-size:11.5px;color:#8ea6d8}
  .w2-prog{height:6px;border-radius:4px;background:rgba(120,140,255,.18);overflow:hidden;margin-top:5px}
  .w2-prog i{display:block;height:100%;background:linear-gradient(90deg,#4de1c1,#7c9dff)}
  .w2-btn{border:0;border-radius:10px;padding:7px 11px;font-size:12.5px;font-weight:600;background:linear-gradient(135deg,#4de1c1,#3aa9ff);color:#06121f}
  .w2-btn[disabled]{opacity:.45}
  .w2-btn.ghost{background:rgba(120,140,255,.16);color:#c9d6f2;border:1px solid rgba(120,140,255,.4)}
  .w2-chat{display:flex;gap:8px;margin-top:8px}
  .w2-chat input{flex:1;min-width:0;background:#0b1122;border:1px solid rgba(120,140,255,.35);border-radius:10px;color:#eaf2ff;padding:8px 10px;font-size:13px}
  .w2-msg{font-size:12.5px;color:#c9d6f2;padding:4px 0;line-height:1.45}
  .w2-msg b{color:#7ff0c4}
  .w2-feed{font-size:12px;color:#9fb4e8;line-height:1.6;max-height:160px;overflow:auto}
  .w2-wanted{background:linear-gradient(135deg,rgba(255,92,122,.18),rgba(255,180,90,.14));border-color:rgba(255,140,120,.4)}
  .w2-event{background:linear-gradient(135deg,rgba(124,157,255,.16),rgba(77,225,193,.12))}
  .w2-empty{font-size:12px;color:#7d8db0}
  @media (min-width:720px){.w2-panel{left:auto;right:16px;bottom:16px;width:420px;border-radius:16px;max-height:82vh}}
  `;

  function injectStyle() {
    if (document.getElementById('w2-style')) return;
    const st = document.createElement('style');
    st.id = 'w2-style';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  function buildDom() {
    if (document.getElementById('w2-fab')) return;
    const fab = document.createElement('button');
    fab.id = 'w2-fab';
    fab.className = 'w2-fab';
    fab.innerHTML = '<span>🌍 世界</span><span class="dot" id="w2-unread" style="display:none">0</span>';
    fab.addEventListener('click', () => openPanel(true));

    const mask = document.createElement('div');
    mask.id = 'w2-mask';
    mask.className = 'w2-mask';
    mask.addEventListener('click', () => openPanel(false));

    const panel = document.createElement('div');
    panel.id = 'w2-panel';
    panel.className = 'w2-panel';
    panel.innerHTML = `
      <div class="w2-bar"><h3>世界大厅</h3><button class="w2-x" id="w2-close">×</button></div>
      <div class="w2-body" id="w2-body"></div>`;
    panel.querySelector('#w2-close').addEventListener('click', () => openPanel(false));

    document.body.appendChild(fab);
    document.body.appendChild(mask);
    document.body.appendChild(panel);
  }

  function openPanel(v) {
    S.open = !!v;
    const mask = document.getElementById('w2-mask');
    const panel = document.getElementById('w2-panel');
    if (!mask || !panel) return;
    mask.style.display = v ? 'block' : 'none';
    panel.style.display = v ? 'flex' : 'none';
    if (v) {
      S.unread = 0;
      updateUnread();
      if (S.st) renderPanel(S.st);
    }
  }

  function updateUnread() {
    const dot = document.getElementById('w2-unread');
    if (!dot) return;
    if (S.unread <= 0) { dot.style.display = 'none'; return; }
    dot.style.display = 'inline-block';
    dot.textContent = S.unread > 9 ? '9+' : String(S.unread);
  }

  /* ---------------------------------------------------------- 面板渲染 */

  function renderPanel(st) {
    const body = document.getElementById('w2-body');
    if (!body || !st.world) return;
    // 状态每几秒推一次，直接重建 DOM 会把正在输入的文字和光标冲掉，先存一份
    const oldInput = body.querySelector('#w2-input');
    const draft = oldInput ? oldInput.value : '';
    let caret = null;
    try { caret = oldInput && oldInput.selectionStart != null ? oldInput.selectionStart : null; } catch (e) {}
    const focused = !!(oldInput && document.activeElement === oldInput);
    const w = st.world;
    const me = self();
    const myPos = me && me.lat != null ? { lat: me.lat, lng: me.lng } : null;

    const supplyRows = (w.supplies || [])
      .map((s) => ({ ...s, d: dist(myPos, s) }))
      .sort((a, b) => a.d - b.d)
      .map((s) => {
        const name = { cloak: '隐身斗篷（15 秒雷达隐身）', shield: '护盾（20 秒抓不到）', bonus: '赏金补给（+30 分）' }[s.kind] || '补给';
        const can = Number.isFinite(s.d) && s.d <= 40;
        return `<div class="w2-row">
          <span class="nm">${esc(name)}<div class="sub">${distText(s.d)} · ${can ? '可以领取' : '走进 40 米内可领'}</div></span>
          <button class="w2-btn" data-pick="${esc(s.id)}" ${can ? '' : 'disabled'}>领取</button>
        </div>`;
      });

    const questRows = (w.quests || []).map((q) => {
      const unit = q.unit === '分钟' ? Math.floor(q.progress / 60) : Math.round(q.progress);
      const target = q.unit === '分钟' ? Math.round(q.target / 60) : q.target;
      const pct = Math.min(100, Math.round((q.progress / Math.max(1, q.target)) * 100));
      return `<div class="w2-row" style="display:block">
        <div style="display:flex;justify-content:space-between;gap:8px">
          <span class="nm">${q.done ? '✅' : '🎯'} ${esc(q.label)}</span>
          <span class="sub">${q.done ? '已完成 +' + q.reward : `${unit}/${target} ${esc(q.unit)} · +${q.reward}`}</span>
        </div>
        <div class="w2-prog"><i style="width:${pct}%"></i></div>
      </div>`;
    });

    const boardRows = (w.board || []).map((b, i) => {
      const lv = S.st.world ? '' : '';
      return `<div class="w2-row">
        <span class="w2-tag">${i + 1}</span>
        <span class="nm">${esc(b.name)}${b.id === (me ? me.id : '') ? ' (我)' : ''}</span>
        <b style="color:#7ff0c4">${b.score}</b>
      </div>`;
    });

    const chatRows = (w.chat || []).map((c) => `<div class="w2-msg"><b>${esc(c.name)}</b>：${esc(c.text)}</div>`).join('');

    const ev = w.event
      ? `<div class="w2-card w2-event"><h4>本轮天象 · 剩 ${mmss(w.event.endsAt - (st.serverNow || Date.now()))}</h4>
         <div style="font-size:13px;color:#dbe6ff">${esc(w.event.name)} —— ${esc(w.event.desc)}</div></div>`
      : '';

    const wanted = w.wanted
      ? `<div class="w2-card w2-wanted"><h4>今日通缉令</h4>
         <div style="font-size:13px;color:#ffd2c9">${esc(w.wanted.name)} · 悬赏 ${w.wanted.bounty} 分 · 抓住他得分 <b style="color:#ffb4b4">翻倍</b></div></div>`
      : '';

    const streak = w.streak
      ? `<span class="w2-tag">连抓 ${w.streak.catch || 0}</span><span class="w2-tag">存活 ${mmss((w.streak.survive || 0) * 1000)}</span>
         ${w.streak.shieldIn > 0 ? `<span class="w2-tag">🛡 ${Math.ceil(w.streak.shieldIn / 1000)}s</span>` : ''}
         ${w.streak.cloakIn > 0 ? `<span class="w2-tag">👻 ${Math.ceil(w.streak.cloakIn / 1000)}s</span>` : ''}`
      : '';

    const nbRows = (w.neighbors || [])
      .map((n) => `<button class="w2-btn ghost" data-join="${esc(n.code)}" style="margin:2px 4px 2px 0">${esc(n.dir)} ${n.online} 人</button>`)
      .join('');

    body.innerHTML = `
      <div class="w2-card">
        <h4>我 · 第 ${w.sectorName || 1} 街区</h4>
        <div class="w2-me">
          <span class="w2-tag">Lv${w.level.lv} ${esc(w.level.name)}</span>
          <span>今日 <b>${w.myScore}</b> 分${w.level.next ? `（${w.level.next - w.myScore} 分升下一级）` : ''}</span>
          <span>我的人头悬赏 <b style="color:#ffd2a1">${w.myBounty}</b></span>
        </div>
        <div class="w2-me" style="margin-top:8px">${streak}</div>
        <div class="w2-me" style="margin-top:8px">
          <span class="w2-tag">全世界 ${w.onlineAll || 0} 人在线</span>
          <span class="w2-tag">本街区上限 ${w.sectorCap}</span>
          <span class="w2-tag">附近 2 公里 ${st.nearby || 0} 人</span>
        </div>
      </div>
      <div class="w2-card"><h4>街区码 / 找朋友</h4>
        <div class="w2-me"><span class="w2-tag" style="font-family:monospace">${esc(st.code)}</span>
          <span class="sub" style="font-size:11.5px;color:#8ea6d8">把这个码发给朋友，他在下面输入就能进同一个街区</span></div>
        <div class="w2-chat">
          <input id="w2-code" placeholder="粘贴朋友的街区码（W 开头）" autocomplete="off">
          <button class="w2-btn" id="w2-join">进入</button>
        </div>
        <div style="margin-top:8px">${nbRows || '<span class="w2-empty">旁边几个街区暂时没人</span>'}</div>
      </div>
      ${ev}
      ${wanted}
      <div class="w2-card"><h4>今日任务（0 点刷新）</h4>${questRows.join('') || '<div class="w2-empty">今天没有任务</div>'}</div>
      <div class="w2-card"><h4>空投补给（每 5 分钟来一波）</h4>${supplyRows.join('') || '<div class="w2-empty">这一波已经被抢光，等下一波</div>'}</div>
      <div class="w2-card"><h4>今日排行榜</h4>${boardRows.join('') || '<div class="w2-empty">今天还没有人得分</div>'}</div>
      <div class="w2-card"><h4>公共频道（附近人能看见）</h4>
        ${chatRows || '<div class="w2-empty">还没人说话，打个招呼吧</div>'}
        <div class="w2-chat">
          <input id="w2-input" maxlength="60" placeholder="说点什么…（4 秒最多一条）">
          <button class="w2-btn" id="w2-send">发送</button>
        </div>
      </div>
      <div class="w2-card"><h4>世界战报</h4>
        <div class="w2-feed">${(w.feed || []).slice().reverse().map((f) => `${mmss(Date.now() - f.at)}前 · ${esc(f.text)}`).join('<br>') || '<div class="w2-empty">还没有战报</div>'}</div>
      </div>`;

    const goSector = (code) => {
      const name = (localStorage.getItem('hs_name') || '玩家').slice(0, 12);
      Net.send({ t: 'world', name, code });
      toast('正在进入街区 ' + code);
    };
    body.querySelectorAll('[data-join]').forEach((b) => {
      b.addEventListener('click', () => goSector(b.dataset.join));
    });
    const jb = body.querySelector('#w2-join');
    const jc = body.querySelector('#w2-code');
    if (jb && jc) {
      jb.addEventListener('click', () => {
        const code = jc.value.trim().toUpperCase();
        if (!/^W-?\d+_-?\d+_\d+$/.test(code)) return toast('街区码格式不对，应该是 W 开头、带下划线的码', 'bad');
        goSector(code);
      });
    }

    body.querySelectorAll('[data-pick]').forEach((b) => {
      b.addEventListener('click', () => {
        Net.send({ t: 'pick', supplyId: b.dataset.pick });
        b.disabled = true;
        b.textContent = '领取中…';
      });
    });
    const send = body.querySelector('#w2-send');
    const input = body.querySelector('#w2-input');
    if (input) {
      if (draft) input.value = draft;
      if (focused) {
        input.focus();
        try { if (caret != null) input.setSelectionRange(caret, caret); } catch (e) {}
      }
    }
    if (send && input) {
      const doSend = () => {
        const t = input.value.trim();
        if (!t) return;
        Net.send({ t: 'chat', text: t });
        input.value = '';
      };
      send.addEventListener('click', doSend);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSend(); });
    }
  }

  /* ---------------------------------------------------------- 状态驱动 */

  function onState(m) {
    const st = m && m.state;
    if (!st) return;
    const prevWorld = S.st && S.st.world ? S.st.world : null;
    S.st = st;
    const w = st.world;

    const fab = document.getElementById('w2-fab');
    if (fab) fab.style.display = w ? 'flex' : 'none';
    if (!w) {
      if (S.open) openPanel(false);
      return;
    }

    // ---- 自己的位置，用于距离计算 ----
    const me = self();
    S.selfPos = me && me.lat != null ? { lat: me.lat, lng: me.lng } : null;

    // ---- 心跳预警：鬼靠近就震动 + 语音（猫才需要） ----
    if (me && me.role === 'hider' && !me.caught && S.selfPos) {
      const ghosts = (st.players || []).filter((p) => p.role === 'it' && p.lat != null);
      let near = Infinity;
      for (const g of ghosts) near = Math.min(near, dist(S.selfPos, g));
      const now = Date.now();
      if (near < 60) {
        const strong = near < 15 ? 3 : near < 30 ? 2 : 1;
        const gap = strong === 3 ? 2500 : strong === 2 ? 4000 : 6500;
        if (now - S.heartAt > gap) {
          S.heartAt = now;
          Feedback.vibrate(strong === 3 ? [140, 70, 140, 70, 140] : strong === 2 ? [110, 90, 110] : [70]);
          if (strong >= 2) {
            Feedback.beep('warn');
            Feedback.speak(near < 15 ? '鬼就在你身后，快跑！' : '鬼已经很近了', { force: false });
          }
        }
      }
    }

    // ---- 空投到来 ----
    const ids = (w.supplies || []).map((s) => s.id).join(',');
    if (prevWorld && ids && ids !== S.lastSupplyIds) {
      const old = (S.lastSupplyIds || '').split(',').filter(Boolean);
      const isNewWave = (w.supplies || []).some((s) => !old.includes(s.id));
      if (isNewWave) {
        Feedback.taskNotice('空投出现了：隐身斗篷 / 护盾 / 赏金补给，走到 40 米内点「领取」');
        S.unread += 1;
      }
    }
    S.lastSupplyIds = ids;

    // ---- 天象变化 ----
    const evName = w.event ? w.event.name : '';
    if (evName && evName !== S.lastEventName) {
      Feedback.speak(`本轮天象：${evName}`);
      Feedback.beep('tick');
      toast(`天象：${evName} —— ${w.event.desc}`, 'good');
      S.unread += 1;
    }
    S.lastEventName = evName;

    // ---- 通缉令 ----
    const wid = w.wanted ? w.wanted.id : '';
    if (wid && wid !== S.lastWantedId) {
      const mineWanted = me && me.id === wid;
      Feedback.speak(mineWanted ? '你成了今日通缉目标，小心' : `${w.wanted.name} 成为通缉目标，抓住他得分翻倍`);
      Feedback.vibrate(mineWanted ? [200, 100, 200] : [80, 60, 80]);
      S.unread += 1;
    }
    S.lastWantedId = wid;

    // ---- 战报与聊天的新消息（角标 + 关键播报） ----
    const feed = w.feed || [];
    const newest = feed.length ? feed[feed.length - 1].at : 0;
    if (newest && newest !== S.lastFeedAt) {
      const fresh = feed.filter((f) => f.at > S.lastFeedAt && f.at >= newest - 3000);
      for (const f of fresh) {
        if (['quest', 'worldevent', 'wanted', 'catch'].includes(f.kind)) {
          S.unread += 1;
          if (f.kind === 'quest') {
            Feedback.beep('task');
            Feedback.speak('有人完成任务了');
          }
        }
      }
      S.lastFeedAt = Math.max(S.lastFeedAt, newest);
    }

    const chat = w.chat || [];
    const lastMsg = chat.length ? chat[chat.length - 1].at : 0;
    if (lastMsg && lastMsg > S.lastChatAt) {
      if (S.lastChatAt > 0) S.unread += 1;
      S.lastChatAt = lastMsg;
      if (!S.open) updateUnread();
    }

    if (S.open) renderPanel(st);
    updateUnread();
  }

  function boot() {
    injectStyle();
    buildDom();
    Net.on('state', onState);
    Net.on('joined', (m) => {
      const code = String(m.code || '');
      if (!/^W\d/.test(code)) {
        if (S.open) openPanel(false);
      }
    });
    // 先挂载，等第一次 state 进来再显示
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  window.WorldPanel = {
    open: () => openPanel(true),
    close: () => openPanel(false),
    isOpen: () => !!S.open,
    get state() { return S.st ? S.st.world : null; },
  };
})();
