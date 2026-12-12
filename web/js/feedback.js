'use strict';
/**
 * 反馈层：震动 / 音效 / 语音播报 / 全屏弹窗
 *
 * 平台差异（重要）：
 * - 安卓 Chrome / WebView：navigator.vibrate 可用，震动最准
 * - iOS Safari：没有震动 API，只能靠提示音 + 弹窗，属于系统限制
 * - 语音合成：iOS 需要用户先点一次屏幕（手机会拦截自动播放）
 */
const Feedback = (() => {
  let audioCtx = null;
  let unlocked = false;
  let vibOn = localStorage.getItem('hs_vib') !== '0';
  let voiceOn = localStorage.getItem('hs_voice') !== '0';
  let lastSpeakAt = 0;
  let lastSpeakText = '';

  const $ = (s) => document.querySelector(s);

  /* ---------------------------------------------------------- 解锁 */

  function unlock() {
    if (unlocked) return;
    unlocked = true;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) audioCtx = new AC();
    } catch (e) { /* 忽略 */ }
    // 预热语音：iOS 必须先有一次用户手势内的调用
    if (voiceOn && 'speechSynthesis' in window) {
      try {
        const u = new SpeechSynthesisUtterance(' ');
        u.volume = 0;
        window.speechSynthesis.speak(u);
      } catch (e) { /* 忽略 */ }
    }
  }

  document.addEventListener('touchstart', unlock, { once: true, passive: true });
  document.addEventListener('click', unlock, { once: true });

  /* ---------------------------------------------------------- 震动 */

  function vibrate(pattern) {
    if (!vibOn) return false;
    // 1) 安卓壳的原生震动（最可靠，切后台也生效）
    const hs = window.HS;
    if (hs && hs.hasNative) {
      try {
        const csv = Array.isArray(pattern) ? pattern.join(',') : String(pattern);
        if (hs.vibrate(csv)) return true;
      } catch (e) { /* 继续尝试网页震动 */ }
    }
    // 2) 浏览器/网页容器的标准接口
    if (navigator.vibrate) {
      try { navigator.vibrate(pattern); return true; } catch (e) { /* 落到音效 */ }
    }
    return false;
  }

  /** 让原生壳开/关附近的蓝牙扫描（仅安卓壳有） */
  function scan(on) {
    const hs = window.HS;
    if (!hs || !hs.setScan) return false;
    try { hs.setScan(!!on); return true; } catch (e) { return false; }
  }

  /** 读原生壳统计的附近蓝牙设备信息 */
  function nearby() {
    const hs = window.HS;
    if (!hs || !hs.nearby) return null;
    try { return JSON.parse(hs.nearby()); } catch (e) { return null; }
  }

  /** 发一条系统通知（切到后台也能提醒） */
  function notify(title, body) {
    const hs = window.HS;
    if (!hs || !hs.notify) return false;
    try { return hs.notify(title, body); } catch (e) { return false; }
  }

  /* ---------------------------------------------------------- 音效 */

  function tone(freq, duration, delay, gain) {
    if (!audioCtx) return;
    const t0 = audioCtx.currentTime + (delay || 0);
    const osc = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(gain || 0.12, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(g).connect(audioCtx.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }

  const SOUNDS = {
    tick: () => tone(880, 0.08, 0, 0.08),
    task: () => { tone(660, 0.10, 0); tone(880, 0.10, 0.12); tone(1120, 0.14, 0.24); },
    warn: () => { tone(520, 0.16, 0); tone(520, 0.16, 0.22); },
    catch: () => { tone(300, 0.18, 0); tone(240, 0.22, 0.18); },
    caught: () => { tone(200, 0.5, 0); tone(160, 0.5, 0.3); },
    end: () => { tone(660, 0.2, 0); tone(880, 0.2, 0.24); tone(1320, 0.3, 0.5); },
  };

  function beep(kind) {
    if (!audioCtx) return;
    // WebView / 浏览器里音频上下文可能被挂起，每次出声前先唤醒
    try { if (audioCtx.state === 'suspended') audioCtx.resume(); } catch (e) { }
    try { (SOUNDS[kind] || SOUNDS.tick)(); } catch (e) { /* 忽略 */ }
  }

  /* ---------------------------------------------------------- 语音 */

  function pickVoice() {
    if (!('speechSynthesis' in window)) return null;
    const vs = window.speechSynthesis.getVoices();
    return (
      vs.find((v) => /zh[-_]CN/i.test(v.lang) && /female|Ting|Xiao|Mei/i.test(v.name)) ||
      vs.find((v) => /zh[-_]CN/i.test(v.lang)) ||
      vs.find((v) => /^zh/i.test(v.lang)) ||
      null
    );
  }

  // 安卓 WebView 里没有 speechSynthesis，必须走原生 TTS 桥
  function nativeSpeak(text) {
    try {
      if (!window.HS || typeof window.HS.speak !== 'function') return false;
      if (window.HS.ttsReady && window.HS.ttsReady() === false) return false;
      return window.HS.speak(text) === true;
    } catch (e) { return false; }
  }

  function speak(text, opts) {
    if (!voiceOn) return;
    const now = Date.now();
    // 同一句话 4 秒内不重复，避免状态刷新造成连环播报
    if (!(opts && opts.force) && text === lastSpeakText && now - lastSpeakAt < 4000) return;
    lastSpeakText = text;
    lastSpeakAt = now;
    if (nativeSpeak(text)) return;
    if (!('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'zh-CN';
      u.rate = (opts && opts.rate) || 1.05;
      u.pitch = (opts && opts.pitch) || 1;
      u.volume = (opts && opts.volume) || 1;
      const v = pickVoice();
      if (v) u.voice = v;
      window.speechSynthesis.speak(u);
    } catch (e) { /* 忽略 */ }
  }

  if ('speechSynthesis' in window) {
    // 部分浏览器 voices 异步加载
    window.speechSynthesis.onvoiceschanged = () => {};
  }

  /* ---------------------------------------------------------- 全屏弹窗 */

  let hideTimer = null;
  let tickTimer = null;

  function bigAlert(cfg) {
    const el = $('#big-alert');
    if (!el) return;
    const duration = cfg.duration == null ? 3000 : cfg.duration;

    $('#big-icon').textContent = cfg.icon || '🔔';
    $('#big-title').textContent = cfg.title || '';
    $('#big-body').textContent = cfg.body || '';
    el.className = 'big-alert' + (cfg.kind ? ' ' + cfg.kind : '');

    // 按钮
    const acts = $('#big-actions');
    acts.innerHTML = '';
    (cfg.actions || []).forEach((a) => {
      const btn = document.createElement('button');
      btn.className = 'btn ' + (a.kind || 'btn-ghost');
      btn.textContent = a.label;
      btn.addEventListener('click', () => {
        closeAlert();
        if (a.onClick) a.onClick();
      });
      acts.appendChild(btn);
    });
    acts.classList.toggle('hidden', !(cfg.actions && cfg.actions.length));

    // 倒计时条
    const bar = $('#big-progress');
    const counter = $('#big-count');
    if (hideTimer) clearTimeout(hideTimer);
    if (tickTimer) clearInterval(tickTimer);
    if (cfg.sticky) {
      bar.classList.add('hidden');
      counter.textContent = '';
    } else {
      bar.classList.remove('hidden');
      let left = Math.ceil(duration / 1000);
      counter.textContent = left + ' 秒';
      bar.style.transition = 'none';
      bar.style.width = '100%';
      requestAnimationFrame(() => {
        bar.style.transition = `width ${duration}ms linear`;
        bar.style.width = '0%';
      });
      tickTimer = setInterval(() => {
        left -= 1;
        if (left >= 0) counter.textContent = left + ' 秒';
      }, 1000);
      hideTimer = setTimeout(closeAlert, duration);
    }

    el.classList.remove('hidden');
  }

  function closeAlert() {
    const el = $('#big-alert');
    if (el) el.classList.add('hidden');
    if (hideTimer) clearTimeout(hideTimer);
    if (tickTimer) clearInterval(tickTimer);
    hideTimer = tickTimer = null;
  }

  /* ---------------------------------------------------------- 常用组合 */

  /** 任务提醒：3 秒弹窗 + 短震 + 提示音 */
  function taskNotice(text) {
    vibrate([80, 60, 80]);
    beep('task');
    speak('新任务点已发布');
    notify('任务点已发布', text);
    bigAlert({ icon: '🎯', title: '任务点已发布', body: text, duration: 3000, kind: 'task' });
  }

  /** 被抓提醒：10 秒弹窗 + 长震 */
  function caughtNotice(text, isMe) {
    vibrate([0, 600, 200, 600, 200, 600]);
    beep('caught');
    speak(isMe ? '你已经被抓住了' : '有同伴被抓了');
    notify(isMe ? '你被抓住了' : '有同伴被抓', text);
    bigAlert({
      icon: '💀',
      title: isMe ? '你被抓住了' : '有猫被抓',
      body: text,
      duration: 10000,
      kind: 'bad',
    });
  }

  /** 游戏结束：10 秒弹窗 + 长震 */
  function endNotice(title, body, survived) {
    vibrate([0, 800, 300, 800, 300, 800]);
    beep('end');
    speak(title);
    notify(title, body);
    bigAlert({
      icon: survived ? '🏆' : '🏁',
      title,
      body,
      duration: 10000,
      kind: survived ? 'good' : 'bad',
    });
  }

  return {
    unlock, vibrate, beep, speak, bigAlert, closeAlert, taskNotice, caughtNotice, endNotice,
    scan, nearby, notify, get hasNative() { return !!(window.HS && window.HS.hasNative); },
    get voiceOn() { return voiceOn; },
    set voiceOn(v) {
      voiceOn = !!v;
      localStorage.setItem('hs_voice', voiceOn ? '1' : '0');
      if (!v && 'speechSynthesis' in window) window.speechSynthesis.cancel();
    },
    get vibrateOn() { return vibOn; },
    set vibrateOn(v) { vibOn = !!v; localStorage.setItem('hs_vib', vibOn ? '1' : '0'); },
  };
})();
