/* Capa "en vivo" del prototipo: cambia los datos de ejemplo por los del servidor.
   Conectado: Bandeja, Pipeline, Aprobaciones y Fuentes de conocimiento.
   Todo lo demas sigue siendo demo y se marca como tal. */
(function () {
  'use strict';
  const API = '/api/panel';
  const LIVE = new Set(['inbox', 'pipe', 'appr', 'kb']);
  let token = '', timer = null, lastHash = '', dry = true, typingAt = 0;
  try { token = sessionStorage.getItem('pt') || ''; } catch (e) {}
  const seen = {};

  const css = document.createElement('style');
  css.textContent =
    '.demo-tag{margin-left:8px;font-size:10px;letter-spacing:.04em;text-transform:uppercase;padding:1px 6px;border-radius:99px;background:#F3E7C8;color:#7F5208;font-weight:600}' +
    '.livebanner{margin:12px 24px 0;padding:9px 14px;border-radius:8px;background:#FDF3DC;color:#7F5208;font-size:13px;line-height:1.4}' +
    '.livebanner.ok{background:#E6F1EE;color:#0B4F3F}';
  document.head.appendChild(css);

  async function api(path, body) {
    const r = await fetch(API + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401) { logout(); throw new Error('La sesión venció. Vuelve a ingresar.'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Error ' + r.status);
    return j;
  }

  function logout() {
    token = ''; try { sessionStorage.removeItem('pt'); } catch (e) {}
    if (timer) clearInterval(timer); timer = null; lastHash = '';
    S.page = 'login'; render();
  }

  function merge(j) {
    dry = !!j.dryRun;
    for (const m of j.marcas) {
      const b = S.brands[m.slug]; if (!b) continue;
      b.live = true; b.name = m.name; b.stages = m.stages; b.tone = m.tone; b.wa = m.whatsapp;
      b.appr = m.appr; b.kb = m.kb;
      b.convs = m.convs.map((c) => {
        if (c.id === S.sel && S.view === 'inbox') seen[c.id] = c.msgs.length;
        if (c.msgs.length <= (seen[c.id] || 0)) c.unread = 0;
        return c;
      });
      if (m.whatsapp && b.ch && b.ch.wa) b.ch.wa = { on: true, det: (m.whatsapp.display || m.whatsapp.phoneNumberId) + ' (número de prueba)' };
    }
    const b = B();
    if (b && !b.convs.some((c) => c.id === S.sel)) S.sel = b.convs[0] ? b.convs[0].id : null;
    if (S.typing) {
      const c = b && b.convs.find((x) => x.id === S.typing), last = c && c.msgs[c.msgs.length - 1];
      if (!c || !last || last.f !== 'client' || Date.now() - typingAt > 40000) S.typing = null;
    }
  }

  async function refresh(force) {
    const j = await api('/estado');
    const h = JSON.stringify(j.marcas) + j.dryRun;
    if (h === lastHash && !force) return false;
    lastHash = h; merge(j); return true;
  }
  const tick = async () => { try { await refresh(true); render(); } catch (e) {} };

  function startPoll() {
    if (timer) clearInterval(timer);
    timer = setInterval(async () => {
      if (document.hidden || S.page !== 'app') return;
      try { if (await refresh(false)) render(); } catch (e) {}
    }, 3000);
  }

  async function enter() {
    await refresh(true);
    S.page = 'app'; S.view = 'inbox'; S.loginErr = ''; S.drafts.lg_u = ''; S.drafts.lg_p = '';
    startPoll(); render();
  }

  /* ---------- acciones reales ---------- */
  H.dologin = async () => {
    const user = (S.drafts.lg_u || '').trim(), password = S.drafts.lg_p || '';
    try {
      const r = await fetch(API + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user, password }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { S.loginErr = j.error || 'No se pudo ingresar.'; render(); return; }
      token = j.token; try { sessionStorage.setItem('pt', token); } catch (e) {}
      await enter();
    } catch (e) { S.loginErr = 'No se pudo conectar con el servidor.'; render(); }
  };
  H.logout = logout;

  H.brand = (e) => { S.brand = e.dataset.b; const b = B(); S.sel = b.convs[0] ? b.convs[0].id : null; S.test = null; render(); };
  H.sel = (e) => { S.sel = e.dataset.id; const c = conv(S.sel); if (c) { c.unread = 0; seen[c.id] = c.msgs.length; } render(); };
  H.open = (e) => { S.sel = e.dataset.id; S.view = 'inbox'; const c = conv(S.sel); if (c) { c.unread = 0; seen[c.id] = c.msgs.length; } render(); };

  window.clientSays = async function (text) {
    const c = conv(S.sel); text = (text || '').trim(); if (!c || !text) return;
    S.drafts.cl = '';
    c.msgs.push({ f: 'client', t: text, h: nowT() });
    if (c.handler === 'agent') { S.typing = c.id; typingAt = Date.now(); }
    render();
    try { await api('/cliente', { marca: S.brand, phone: c.phone, texto: text }); }
    catch (e) { S.typing = null; toast(e.message); }
    await tick();
  };

  window.humanSays = async function (text) {
    const c = conv(S.sel); text = (text || '').trim(); if (!c || !text) return;
    S.drafts.hu = '';
    c.msgs.push({ f: 'human', t: text, h: nowT() }); render();
    try { const r = await api('/mensaje', { conversacion: c.id, texto: text }); if (!r.ok) toast('No se pudo enviar: ' + (r.error || 'error')); }
    catch (e) { toast(e.message); }
    await tick();
  };

  async function setHandler(h) {
    const c = conv(S.sel); if (!c) return;
    if (h === 'agent' && (c.ch === 'ig' || c.ch === 'fb') && c.hrs > 24) { toast('La ventana de 24 h venció: el agente podrá responder cuando el cliente escriba de nuevo'); return; }
    c.handler = h; render();
    try { await api('/handler', { conversacion: c.id, handler: h }); } catch (e) { toast(e.message); }
    await tick();
  }
  window.takeControl = () => setHandler('human');
  window.giveBack = () => setHandler('agent');
  H.take = window.takeControl; H.give = window.giveBack;

  window.setStage = async function (cid, st, who) {
    const b = B(), c = conv(cid, b); if (!c || c.stage === st) return;
    if (who === 'agent') { const sg = b.stages.find((x) => x.name === st); if (!sg || sg.zone !== 'a') return; }
    const prev = c.stage; c.stage = st; render();
    try { await api('/etapa', { conversacion: cid, etapa: st }); }
    catch (e) { c.stage = prev; toast(e.message); render(); return; }
    await tick();
  };

  window.resolve = async function (id, ok) {
    const a = B().appr.find((x) => x.id === id); if (!a) return;
    a.st = ok ? 'ok' : 'no'; render();
    try { await api('/handoff', { id, ok }); } catch (e) { toast(e.message); }
    await tick();
  };

  window.addDoc = async function (name, text, real) {
    if (!real || !text) { toast('Por ahora se cargan textos (.txt, .md, .csv) o texto pegado. PDF y Word: pendiente en el servidor.'); return; }
    try { const r = await api('/conocimiento', { marca: S.brand, fuente: name, texto: text }); toast('Guardado: ' + r.fragmentos + ' fragmentos. El agente ya los usa.'); }
    catch (e) { toast(e.message); }
    await tick();
  };
  H.deldoc = async (e) => {
    const d = B().kb.find((x) => x.id === e.dataset.id); if (!d) return;
    try { await api('/conocimiento/borrar', { marca: S.brand, fuente: d.name }); toast('Documento quitado'); } catch (er) { toast(er.message); }
    await tick();
  };
  H.toggledoc = () => toast('Activar o desactivar documentos: pendiente de conectar.');
  H.webhook = () => toast('Pagos con Mercado Pago: pendiente de construir en el servidor.');
  H.voucher = () => toast('Verificación de comprobantes: pendiente de construir en el servidor.');
  H.stedit = () => toast('Editar las etapas del pipeline: pendiente de conectar. Por ahora son las del servidor.');

  async function newCustomer() {
    const digits = '519' + String(Math.floor(Math.random() * 1e8)).padStart(8, '0');
    try {
      await api('/cliente', { marca: S.brand, phone: digits, texto: 'Hola, quisiera información', nombre: 'Cliente de prueba' });
      await refresh(true);
      const c = B().convs.find((x) => x.phone === '+' + digits);
      if (c) { S.sel = c.id; S.view = 'inbox'; S.typing = c.id; typingAt = Date.now(); }
      render();
    } catch (e) { toast(e.message); }
  }
  document.addEventListener('click', (ev) => {
    const t = ev.target.closest && ev.target.closest('[data-live="newcust"]');
    if (t) { ev.preventDefault(); newCustomer(); }
  });

  /* ---------- marcar lo que sigue siendo demo ---------- */
  function decorate() {
    if (S.page !== 'app') return;
    document.querySelectorAll('button.nv[data-v]').forEach((btn) => {
      const v = btn.dataset.v;
      if (!LIVE.has(v) && v !== 'set' && !btn.querySelector('.demo-tag')) btn.insertAdjacentHTML('beforeend', '<span class="demo-tag">demo</span>');
    });
    const nd = document.querySelector('.side .demo');
    if (nd) nd.textContent = 'Conectado al servidor. Bandeja, Pipeline, Aprobaciones y Conocimiento usan datos reales; lo marcado "demo" aún no está conectado.' + (dry ? ' No se envía nada a WhatsApp.' : '');
    const bar = document.querySelector('.demo-bar');
    if (bar) {
      const s = bar.querySelector('.small');
      if (s) s.textContent = 'PRUEBA · Escribe como si fueras el cliente: responde el agente real (Claude) con el conocimiento cargado.';
      const row = bar.querySelector('.row');
      if (row && !row.querySelector('[data-live]')) row.insertAdjacentHTML('beforeend', '<button class="btn sm" data-live="newcust">Nuevo cliente de prueba</button>');
    }
    const vw = document.getElementById('vw');
    if (vw && !LIVE.has(S.view) && !vw.querySelector('.livebanner')) {
      vw.insertAdjacentHTML('afterbegin', '<div class="livebanner">Esta pantalla todavía usa datos de ejemplo: aún no está conectada al servidor.</div>');
    }
  }
  const baseRender = window.render;
  window.render = function () { baseRender(); try { decorate(); } catch (e) {} };

  /* ---------- arranque ---------- */
  if (token) { enter().catch(() => { S.page = 'login'; render(); }); }
  else { S.page = 'login'; render(); }
})();
