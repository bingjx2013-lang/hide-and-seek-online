/**
 * 队内语音（WebRTC 全网状 + 本地降噪）
 * - 浏览器层：echoCancellation / noiseSuppression / autoGainControl
 * - 本地处理：高通 95Hz + 低通 7.8kHz + 动态压缩 + 噪声门（RMS 门限）
 * - 只在房间内互连，人数上限由 MAX_PEERS 控制（全网状，人太多会卡）
 */
const Voice = (() => {
  const MAX_PEERS = 8;
  const ICE = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.qq.com:3478' },
    { urls: 'stun:stun.miwifi.com:3478' },
  ];

  let isOn = false;
  let muted = false;
  let level = 'strong'; // off | system | strong
  let myId = null;
  let audioCtx = null;
  let rawStream = null;
  let outStream = null;
  let gateGain = null;
  let gateAnalyser = null;
  let gateTimer = null;
  let levelTimer = null;
  let peers = new Map(); // remoteId -> { pc, audio, analyser }
  let levels = {}; // id -> 0..1 音量
  let onUpdate = null;
  let lastError = null;

  function supported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.RTCPeerConnection);
  }

  function state() {
    return {
      supported: supported(),
      on: isOn,
      muted,
      level,
      peers: peers.size,
      levels: { ...levels },
      error: lastError,
      maxPeers: MAX_PEERS,
    };
  }

  function push() {
    try { if (onUpdate) onUpdate(state()); } catch (e) {}
  }

  function bind(cb) { onUpdate = cb; push(); }

  function ctx() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
    }
    try { if (audioCtx.state === 'suspended') audioCtx.resume(); } catch (e) {}
    return audioCtx;
  }

  /** 采集 + 本地降噪链，返回处理后的流 */
  async function openMic() {
    const audioConstraints =
      level === 'system' || level === 'strong'
        ? {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          }
        : { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };

    rawStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
    if (level !== 'strong') {
      outStream = rawStream;
      return outStream;
    }

    // 强力：高通 + 低通 + 压缩 + 噪声门（多人同时开麦时底噪不会叠成一片）
    const c = ctx();
    const src = c.createMediaStreamSource(rawStream);
    const hp = c.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 95; hp.Q.value = 0.7;
    const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 7800;
    const comp = c.createDynamicsCompressor();
    comp.threshold.value = -42; comp.knee.value = 12; comp.ratio.value = 4;
    comp.attack.value = 0.004; comp.release.value = 0.25;
    gateGain = c.createGain(); gateGain.gain.value = 0.02;
    const dest = c.createMediaStreamDestination();

    src.connect(hp); hp.connect(lp); lp.connect(comp); comp.connect(gateGain); gateGain.connect(dest);
    gateAnalyser = c.createAnalyser(); gateAnalyser.fftSize = 512;
    src.connect(gateAnalyser);

    const buf = new Float32Array(gateAnalyser.fftSize);
    gateTimer = setInterval(() => {
      if (!gateAnalyser || muted) return;
      gateAnalyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      const db = 20 * Math.log10(rms + 1e-8);
      // -48dB 以上开门，-56dB 以下关门，中间线性过渡
      const target = db > -48 ? 1 : db > -56 ? (db + 56) / 8 : 0;
      const cur = gateGain.gain.value;
      const k = target > cur ? 0.3 : 0.08;
      gateGain.gain.value = cur + (target - cur) * k;
    }, 60);

    outStream = dest.stream;
    return outStream;
  }

  function attachAudio(remoteId, stream) {
    let entry = peers.get(remoteId);
    if (!entry) return;
    const el = document.createElement('audio');
    el.autoplay = true;
    el.setAttribute('playsinline', 'true');
    el.srcObject = stream;
    el.style.display = 'none';
    el.dataset.voice = remoteId;
    document.body.appendChild(el);
    el.play().catch(() => {});
    entry.audio = el;
    try {
      const c = ctx();
      const src = c.createMediaStreamSource(stream);
      const an = c.createAnalyser();
      an.fftSize = 256;
      src.connect(an);
      entry.analyser = an;
    } catch (e) {}
  }

  function closePeer(remoteId) {
    const entry = peers.get(remoteId);
    if (!entry) return;
    try { entry.pc.onicecandidate = null; entry.pc.ontrack = null; entry.pc.close(); } catch (e) {}
    try { if (entry.audio) { entry.audio.pause(); entry.audio.srcObject = null; entry.audio.remove(); } } catch (e) {}
    peers.delete(remoteId);
    delete levels[remoteId];
  }

  async function connectTo(remoteId) {
    if (!isOn || !remoteId || remoteId === myId) return;
    if (peers.has(remoteId)) return;
    if (peers.size >= MAX_PEERS) return;
    const pc = new RTCPeerConnection({ iceServers: ICE });
    const entry = { pc, audio: null, analyser: null };
    peers.set(remoteId, entry);

    if (outStream) outStream.getAudioTracks().forEach((tr) => pc.addTrack(tr, outStream));

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        Net.send({ t: 'signal', to: remoteId, payload: { type: 'ice', candidate: e.candidate } });
      }
    };
    pc.ontrack = (e) => {
      const stream = e.streams && e.streams[0] ? e.streams[0] : new MediaStream([e.track]);
      attachAudio(remoteId, stream);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') closePeer(remoteId);
    };

    // 只让 pid 较大的一端发 offer，避免同时协商撞车
    if ((myId || '') > remoteId) {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        Net.send({ t: 'signal', to: remoteId, payload: { type: 'offer', sdp: offer.sdp } });
      } catch (e) {}
    }
    push();
  }

  async function onSignal(m) {
    if (!isOn || !m || !m.from || m.from === myId) return;
    const p = m.payload || {};
    let entry = peers.get(m.from);
    if (!entry) {
      if (p.type !== 'offer') return;
      await connectTo(m.from);
      entry = peers.get(m.from);
      if (!entry) return;
    }
    try {
      if (p.type === 'offer') {
        await entry.pc.setRemoteDescription({ type: 'offer', sdp: p.sdp });
        const ans = await entry.pc.createAnswer();
        await entry.pc.setLocalDescription(ans);
        Net.send({ t: 'signal', to: m.from, payload: { type: 'answer', sdp: ans.sdp } });
      } else if (p.type === 'answer') {
        if (entry.pc.signalingState !== 'closed') await entry.pc.setRemoteDescription({ type: 'answer', sdp: p.sdp });
      } else if (p.type === 'ice') {
        if (p.candidate) await entry.pc.addIceCandidate(p.candidate);
      }
    } catch (e) {
      lastError = e.message;
      push();
    }
  }

  /** 房间 state 里的 voice 列表变化时同步连接（最多 MAX_PEERS 人） */
  function sync(ids) {
    if (!isOn) return;
    const others = (ids || []).filter((x) => x && x !== myId);
    if (others.length > MAX_PEERS) {
      lastError = `房间开麦人数超过 ${MAX_PEERS} 人，只连前 ${MAX_PEERS} 个`;
    }
    for (const rid of others) connectTo(rid);
    for (const rid of [...peers.keys()]) {
      if (!others.includes(rid)) closePeer(rid);
    }
    push();
  }

  async function start() {
    if (isOn) return true;
    if (!supported()) throw new Error('这台设备不支持网页语音（需要 https 或 App 内使用）');
    try { ctx(); } catch (e) {}
    myId = (window.Net && Net.pid) || myId;
    outStream = await openMic();
    isOn = true;
    lastError = null;
    Net.send({ t: 'voice', on: true });
    startLevelWatch();
    push();
    return true;
  }

  function stop() {
    isOn = false;
    clearInterval(gateTimer); gateTimer = null;
    clearInterval(levelTimer); levelTimer = null;
    try { if (rawStream) rawStream.getTracks().forEach((t) => t.stop()); } catch (e) {}
    rawStream = null; outStream = null;
    for (const rid of [...peers.keys()]) closePeer(rid);
    try { Net.send({ t: 'voice', on: false }); } catch (e) {}
    levels = {};
    push();
  }

  function toggleMute(v) {
    muted = typeof v === 'boolean' ? v : !muted;
    try {
      if (rawStream) rawStream.getAudioTracks().forEach((t) => { t.enabled = !muted; });
    } catch (e) {}
    push();
    return muted;
  }

  async function setLevel(lv) {
    if (!['off', 'system', 'strong'].includes(lv)) return;
    level = lv;
    // 换档需要重新采集
    if (isOn) {
      const wasOn = isOn;
      stop();
      if (wasOn) await start();
    }
    push();
  }

  /** 说话音量检测（本地 + 远端），用于界面上「谁在说话」 */
  function startLevelWatch() {
    if (levelTimer) return;
    levelTimer = setInterval(() => {
      const buf = new Float32Array(256);
      // 自己
      if (gateAnalyser && !muted) {
        gateAnalyser.fftSize = 512;
        gateAnalyser.getFloatTimeDomainData(buf);
        levels[myId || 'self'] = rmsOf(buf);
      } else if (muted) {
        levels[myId || 'self'] = 0;
      }
      for (const [rid, e] of peers) {
        if (!e.analyser) continue;
        e.analyser.getFloatTimeDomainData(buf);
        levels[rid] = rmsOf(buf);
      }
      push();
    }, 220);
  }

  function rmsOf(buf) {
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    return Math.min(1, Math.sqrt(sum / buf.length) * 4);
  }

  function setSelf(id) { myId = id; }

  return { bind, state, start, stop, sync, onSignal, toggleMute, setLevel, setSelf, supported, get isOn() { return isOn; } };
})();

if (typeof window !== 'undefined') window.Voice = Voice;
