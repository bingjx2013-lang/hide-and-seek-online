/**
 * 更新按钮增强版（补丁脚本）
 * 老版本页面里，Service Worker 会一直返回缓存的 app.js，导致「检查更新」看着没反应。
 * 这个脚本接管了首页的「检查更新」按钮：先清 SW 与缓存再刷新，安卓包则走应用内下载安装。
 */
(function () {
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
    }, 3200);
    while (layer.children.length > 3) layer.firstChild.remove();
  }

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
    setTimeout(() => {
      try { location.replace(location.pathname + '?u=' + Date.now()); } catch (e) { location.reload(); }
    }, 700);
  }

  function nativeUpdate(url) {
    try {
      if (window.HS && window.HS.updateApk) {
        window.HS.updateApk(url);
        toast('开始下载安装包，下载完会自动弹出安装界面', 'good');
        return true;
      }
    } catch (e) {
      toast('自动安装失败：' + (e.message || '未知错误'), 'bad');
    }
    return false;
  }

  function openDownload(url) {
    const abs = url && url.startsWith('/') ? location.origin + url : url;
    if (window.HS && window.HS.openUrl) {
      try { window.HS.openUrl(abs); toast('已打开下载链接，下载后手动点安装'); return; } catch (e) {}
    }
    try { window.open(abs, '_blank'); toast('已打开下载链接，下载后手动点安装'); } catch (e) {}
  }

  function showApk(apk, myCode) {
    const body = `新版 ${apk.versionName || ''}（本机 v${myCode || '?'} → 新版 v${apk.versionCode}，${apk.sizeText || ''}）`;
    if (window.Feedback && Feedback.bigAlert) {
      Feedback.bigAlert({
        icon: '⬆️',
        title: '发现新的安卓版本',
        body,
        sticky: true,
        actions: [
          { label: '立即更新', kind: 'btn-primary', onClick: () => { if (!nativeUpdate(apk.url)) openDownload(apk.url); } },
          { label: '用浏览器下载', kind: 'btn-ghost', onClick: () => openDownload(apk.url) },
        ],
      });
      return;
    }
    if (confirm('发现新的安卓版本：' + body + '\n现在下载吗？')) openDownload(apk.url);
  }

  async function check(verbose) {
    try {
      if (verbose) toast('正在查询服务器最新版本…');
      const r = await fetch('./api/version?t=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) throw new Error('服务器返回 ' + r.status);
      const j = await r.json();

      let myCode = 0;
      try { if (window.HS && window.HS.appVersionCode) myCode = window.HS.appVersionCode(); } catch (e) {}
      const local = (window.APP_WEB_VERSION || localStorage.getItem('hs_web_ver') || '').trim();
      const serverWeb = (j.web || '').trim();
      const apk = j.apk || null;
      const webNew = serverWeb && local && serverWeb !== local;
      const apkNew = apk && apk.versionCode > 0 && (myCode === 0 || apk.versionCode > myCode);

      if (verbose) toast(`本机网页 ${local || '未知'} · 服务器 ${serverWeb || '未知'}${myCode ? ' · 安装包 v' + myCode : ''}`);

      if (webNew) {
        toast(`服务器已是 ${serverWeb}，正在清缓存刷新到最新…`, 'good');
        await hardRefresh();
        return;
      }
      if (apkNew) {
        showApk(apk, myCode);
        return;
      }
      if (verbose) {
        const body = `本机网页 ${local || '未知'} · 服务器网页 ${serverWeb || '未知'}${myCode ? ` · 本机安装包 v${myCode}` : ''}\n如果界面还是旧的、或者某个按钮没反应，点下面的「强制同步」——它会清掉缓存并重新打开页面。`;
        if (window.Feedback && Feedback.bigAlert) {
          Feedback.bigAlert({
            icon: '✅',
            title: '已经是最新版本',
            body,
            sticky: true,
            actions: [
              { label: '强制同步到最新', kind: 'btn-primary', onClick: () => { toast('正在清缓存…'); hardRefresh(); } },
              { label: '知道了', kind: 'btn-ghost', onClick: () => {} },
            ],
          });
        } else {
          toast(`已是最新（网页 ${local || serverWeb}）`, 'good');
        }
      }
    } catch (e) {
      if (verbose) toast('检查更新失败：' + (e.message || '网络不通'), 'bad');
    }
  }

  function bind() {
    const btn = document.getElementById('btn-check-update');
    if (btn) btn.onclick = () => check(true);
    const tag = document.getElementById('ver-tag');
    if (tag && window.APP_WEB_VERSION) tag.textContent = window.APP_WEB_VERSION;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(bind, 900));
  } else {
    setTimeout(bind, 900);
  }

  // 打开页面 4 秒后静默查一次（只要发现新版就自动提示）
  setTimeout(() => { if (navigator.onLine) check(false); }, 4200);

  window.HSUpdate = { check, hardRefresh };
})();
