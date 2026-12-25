(function () {
  'use strict';

  if (window.__TB_ADMIN_AI__) return;

  var memToken = '';
  var memExpiresAt = 0;
  var memHistory = [];
  var memScope = 'summary';
  var memAuthMode = 'workspace_cyber_pin';
  var memAiConfigured = true;
  var memSending = false;
  var panelEl = null;
  var backdropEl = null;
  var getSnapshotFn = null;
  var checkAdminFn = null;

  function el(tag, attrs, text) {
    var node = document.createElement(tag);
    if (attrs) {
      var keys = Object.keys(attrs);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k === 'className') node.className = attrs[k];
        else if (k === 'style') node.setAttribute('style', attrs[k]);
        else node.setAttribute(k, attrs[k]);
      }
    }
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function injectStylesOnce() {
    if (document.getElementById('tb-admin-ai-style')) return;
    var css = [
      '#tb-ai-backdrop{position:fixed;inset:0;background:rgba(15,23,42,0.48);z-index:99980;display:flex;align-items:center;justify-content:center;padding:12px;}',
      '#tb-ai-panel{width:100%;max-width:560px;max-height:88vh;background:#FFFFFF;border-radius:16px;box-shadow:0 24px 60px rgba(15,23,42,0.32);display:flex;flex-direction:column;overflow:hidden;border:1px solid #CBD5E1;font-family:Inter,"Noto Sans Ethiopic",Arial,sans-serif;color:#0F172A;}',
      '.tb-ai-hdr{background:#0F172A;color:#FFFFFF;padding:14px 16px;display:flex;align-items:center;justify-content:space-between;gap:10px;}',
      '.tb-ai-title{font-size:15px;font-weight:800;letter-spacing:-0.01em;}',
      '.tb-ai-sub{font-size:11px;color:#A7F3D0;font-weight:600;margin-top:2px;}',
      '.tb-ai-hdr-btns{display:flex;align-items:center;gap:6px;}',
      '.tb-ai-icon-btn{background:rgba(255,255,255,0.14);color:#FFFFFF;border:none;border-radius:8px;padding:6px 10px;font-size:11.5px;font-weight:700;cursor:pointer;}',
      '.tb-ai-icon-btn:hover{background:rgba(255,255,255,0.24);}',
      '.tb-ai-ro-bar{background:#ECFDF5;border-bottom:1px solid #A7F3D0;color:#065F46;padding:8px 14px;font-size:11.5px;font-weight:700;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;}',
      '.tb-ai-scope-sel{font-size:11px;font-weight:700;color:#0F172A;background:#FFFFFF;border:1px solid #6EE7B7;border-radius:7px;padding:3px 6px;}',
      '.tb-ai-body{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:10px;background:#F8FAFC;min-height:220px;}',
      '.tb-ai-msg{max-width:90%;padding:10px 12px;border-radius:12px;font-size:13px;line-height:1.5;white-space:pre-wrap;word-break:break-word;}',
      '.tb-ai-msg-user{align-self:flex-end;background:#1E3A8A;color:#FFFFFF;font-weight:500;}',
      '.tb-ai-msg-ai{align-self:flex-start;background:#FFFFFF;color:#0F172A;border:1px solid #CBD5E1;font-weight:500;}',
      '.tb-ai-msg-sys{align-self:center;background:#FFFBEB;color:#92400E;border:1px solid #FDE68A;font-size:12px;font-weight:600;text-align:center;max-width:96%;}',
      '.tb-ai-err{align-self:stretch;background:#FEF2F2;color:#991B1B;border:1px solid #FECACA;border-radius:10px;padding:9px 11px;font-size:12px;font-weight:600;}',
      '.tb-ai-chips{padding:8px 12px 0;display:flex;gap:6px;flex-wrap:wrap;background:#FFFFFF;border-top:1px solid #E2E8F0;}',
      '.tb-ai-chip{background:#EFF6FF;color:#1E40AF;border:1px solid #BFDBFE;border-radius:8px;padding:5px 9px;font-size:11.5px;font-weight:700;cursor:pointer;}',
      '.tb-ai-chip:hover{background:#DBEAFE;}',
      '.tb-ai-foot{padding:10px 12px;background:#FFFFFF;display:flex;gap:8px;align-items:flex-end;}',
      '.tb-ai-input{flex:1;border:1.5px solid #CBD5E1;border-radius:10px;padding:9px 11px;font-size:13px;font-family:inherit;resize:none;min-height:40px;max-height:110px;color:#0F172A;background:#FFFFFF;}',
      '.tb-ai-input:focus{outline:none;border-color:#1D4ED8;}',
      '.tb-ai-send{background:#1D4ED8;color:#FFFFFF;border:none;border-radius:10px;padding:10px 14px;font-size:12.5px;font-weight:800;cursor:pointer;white-space:nowrap;}',
      '.tb-ai-send:disabled{opacity:0.55;cursor:not-allowed;}',
      '.tb-ai-gate{padding:24px 18px;display:flex;flex-direction:column;gap:12px;background:#FFFFFF;}',
      '.tb-ai-gate-lbl{font-size:12.5px;font-weight:700;color:#1E293B;}',
      '.tb-ai-gate-desc{font-size:12px;color:#475569;line-height:1.45;}',
      '.tb-ai-gate-inp{width:100%;border:1.5px solid #CBD5E1;border-radius:10px;padding:10px 12px;font-size:14px;color:#0F172A;}',
      '.tb-ai-gate-inp:focus{outline:none;border-color:#1D4ED8;}',
    ].join('\n');
    var styleEl = document.createElement('style');
    styleEl.id = 'tb-admin-ai-style';
    styleEl.textContent = css;
    document.head.appendChild(styleEl);
  }

  function hasValidMemToken() {
    return Boolean(memToken && memExpiresAt > Date.now() + 10000);
  }

  function clearMemSession(notifyServer) {
    var oldTok = memToken;
    memToken = '';
    memExpiresAt = 0;
    memHistory = [];
    if (notifyServer && oldTok) {
      try {
        fetch('/api/admin-ai/logout', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + oldTok },
        }).catch(function () {});
      } catch (e) {}
    }
  }

  function safeClose() {
    if (backdropEl && backdropEl.parentNode) backdropEl.parentNode.removeChild(backdropEl);
    backdropEl = null;
    panelEl = null;
  }

  function renderLockedView(errorMsg) {
    if (!panelEl) return;
    while (panelEl.firstChild) panelEl.removeChild(panelEl.firstChild);

    var hdr = el('div', { className: 'tb-ai-hdr' });
    var titleWrap = el('div');
    titleWrap.appendChild(el('div', { className: 'tb-ai-title' }, 'Admin AI Assistant'));
    titleWrap.appendChild(el('div', { className: 'tb-ai-sub' }, 'Isolated Read-Only Add-On'));
    hdr.appendChild(titleWrap);
    var closeBtn = el('button', { type: 'button', className: 'tb-ai-icon-btn' }, 'Close');
    closeBtn.onclick = safeClose;
    hdr.appendChild(closeBtn);
    panelEl.appendChild(hdr);

    var gate = el('div', { className: 'tb-ai-gate' });
    var isEnvPass = memAuthMode === 'admin_passcode';
    var descTxt = isEnvPass
      ? 'This server has a dedicated ADMIN_PASSCODE set in Settings > Secrets (it overrides your TableBot Cyber PIN). Enter that Admin Passcode to open the isolated read-only AI Assistant.'
      : 'Verify your TableBot Cyber Security PIN to open the isolated read-only AI Assistant. It never modifies Supabase tables, customer records, formulas, settings, or existing authentication.';
    gate.appendChild(el('div', { className: 'tb-ai-gate-desc' }, descTxt));

    if (errorMsg) {
      gate.appendChild(el('div', { className: 'tb-ai-err' }, errorMsg));
    }

    var lblText = isEnvPass
      ? 'Admin Passcode (Settings > Secrets)'
      : 'TableBot Cyber Security PIN';
    gate.appendChild(el('label', { className: 'tb-ai-gate-lbl', for: 'tb-ai-pin-inp' }, lblText));

    var inp = el('input', {
      id: 'tb-ai-pin-inp',
      type: 'password',
      className: 'tb-ai-gate-inp',
      placeholder: isEnvPass ? 'Enter ADMIN_PASSCODE' : 'Enter Cyber Security PIN',
      autocomplete: 'off',
    });
    gate.appendChild(inp);

    var unlockBtn = el('button', { type: 'button', className: 'tb-ai-send' }, 'Verify & Open Read-Only AI');
    var doUnlock = function () {
      var code = String(inp.value || '').trim();
      if (!code) {
        renderLockedView(isEnvPass ? 'Please enter your Admin Passcode.' : 'Please enter your Cyber Security PIN.');
        return;
      }
      unlockBtn.disabled = true;
      unlockBtn.textContent = 'Verifying…';
      fetch('/api/admin-ai/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: code }),
      })
        .then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d }; }); })
        .then(function (res) {
          if (!res.data || !res.data.ok || !res.data.token) {
            renderLockedView((res.data && res.data.error) || 'Verification failed.');
            return;
          }
          memToken = res.data.token;
          memExpiresAt = Number(res.data.expiresAt) || (Date.now() + 3600000);
          memAiConfigured = res.data.aiConfigured !== false;
          renderChatView();
        })
        .catch(function () {
          renderLockedView('Could not reach the backend AI endpoint. TableBot continues working normally.');
        });
    };
    unlockBtn.onclick = doUnlock;
    inp.onkeydown = function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        doUnlock();
      }
    };
    gate.appendChild(unlockBtn);
    panelEl.appendChild(gate);
    setTimeout(function () { try { inp.focus(); } catch (e) {} }, 30);
  }

  function renderChatView(errorMsg) {
    if (!panelEl) return;
    while (panelEl.firstChild) panelEl.removeChild(panelEl.firstChild);

    var hdr = el('div', { className: 'tb-ai-hdr' });
    var titleWrap = el('div');
    titleWrap.appendChild(el('div', { className: 'tb-ai-title' }, 'Admin AI Assistant'));
    titleWrap.appendChild(el('div', { className: 'tb-ai-sub' }, 'Read-Only · Stateless · PII-Masked'));
    hdr.appendChild(titleWrap);

    var hdrBtns = el('div', { className: 'tb-ai-hdr-btns' });
    var clrBtn = el('button', { type: 'button', className: 'tb-ai-icon-btn' }, 'Clear');
    clrBtn.onclick = function () { memHistory = []; renderChatView(); };
    var lockBtn = el('button', { type: 'button', className: 'tb-ai-icon-btn' }, 'Lock');
    lockBtn.onclick = function () { clearMemSession(true); renderLockedView(); };
    var closeBtn = el('button', { type: 'button', className: 'tb-ai-icon-btn' }, 'Close');
    closeBtn.onclick = safeClose;
    hdrBtns.appendChild(clrBtn);
    hdrBtns.appendChild(lockBtn);
    hdrBtns.appendChild(closeBtn);
    hdr.appendChild(hdrBtns);
    panelEl.appendChild(hdr);

    var roBar = el('div', { className: 'tb-ai-ro-bar' });
    roBar.appendChild(el('span', null, 'Read-Only Mode · No DB Writes'));
    var scopeSel = el('select', { className: 'tb-ai-scope-sel', 'aria-label': 'Data privacy scope' });
    var scopes = [
      { value: 'summary', label: 'Summary Only (Safest)' },
      { value: 'table_sample', label: 'Active Table Sample (PII Masked)' },
      { value: 'activity', label: 'Activity & Security Counts' },
    ];
    for (var si = 0; si < scopes.length; si++) {
      var opt = el('option', { value: scopes[si].value }, scopes[si].label);
      if (scopes[si].value === memScope) opt.selected = true;
      scopeSel.appendChild(opt);
    }
    scopeSel.onchange = function () { memScope = scopeSel.value || 'summary'; };
    roBar.appendChild(scopeSel);
    panelEl.appendChild(roBar);

    var body = el('div', { className: 'tb-ai-body' });
    if (!memAiConfigured) {
      body.appendChild(
        el(
          'div',
          { className: 'tb-ai-msg tb-ai-msg-sys' },
          'Server AI is not configured yet. Add the server AI secret in Settings > Secrets to enable responses.',
        ),
      );
    } else if (memHistory.length === 0) {
      body.appendChild(
        el(
          'div',
          { className: 'tb-ai-msg tb-ai-msg-sys' },
          'Ask a question in English or አማርኛ. Data stays read-only, sensitive fields are masked, and nothing is saved on the AI server.',
        ),
      );
    }

    for (var i = 0; i < memHistory.length; i++) {
      var item = memHistory[i];
      var cls = item.role === 'user' ? 'tb-ai-msg tb-ai-msg-user' : 'tb-ai-msg tb-ai-msg-ai';
      body.appendChild(el('div', { className: cls }, item.text));
    }

    if (memSending) {
      body.appendChild(el('div', { className: 'tb-ai-msg tb-ai-msg-sys' }, 'Analyzing read-only snapshot…'));
    }
    if (errorMsg) {
      body.appendChild(el('div', { className: 'tb-ai-err' }, errorMsg));
    }
    panelEl.appendChild(body);

    var chips = el('div', { className: 'tb-ai-chips' });
    var quickPrompts = [
      { label: 'Summarize Table', text: 'Summarize the active table structure, row count, columns, and key totals.' },
      { label: 'Explain Formulas', text: 'Explain what each formula column in the active table calculates.' },
      { label: 'Data Checks', text: 'Suggest read-only data quality checks I should review on this table.' },
      { label: 'Activity Summary', text: 'Summarize recent workspace user activity and security counts.' },
    ];
    for (var qi = 0; qi < quickPrompts.length; qi++) {
      (function (qp) {
        var b = el('button', { type: 'button', className: 'tb-ai-chip' }, qp.label);
        b.onclick = function () {
          if (qp.label === 'Activity Summary') memScope = 'activity';
          sendPrompt(qp.text);
        };
        chips.appendChild(b);
      })(quickPrompts[qi]);
    }
    panelEl.appendChild(chips);

    var foot = el('div', { className: 'tb-ai-foot' });
    var inp = el('textarea', {
      className: 'tb-ai-input',
      placeholder: 'Ask Admin AI (English or አማርኛ)…',
      rows: '1',
    });
    var sendBtn = el('button', { type: 'button', className: 'tb-ai-send' }, memSending ? 'Sending…' : 'Ask AI');
    sendBtn.disabled = memSending;
    var triggerSend = function () {
      var q = String(inp.value || '').trim();
      if (!q || memSending) return;
      inp.value = '';
      sendPrompt(q);
    };
    sendBtn.onclick = triggerSend;
    inp.onkeydown = function (ev) {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        triggerSend();
      }
    };
    foot.appendChild(inp);
    foot.appendChild(sendBtn);
    panelEl.appendChild(foot);

    body.scrollTop = body.scrollHeight;
  }

  function sendPrompt(text) {
    if (typeof checkAdminFn === 'function' && !checkAdminFn()) {
      clearMemSession(true);
      safeClose();
      return;
    }
    if (!hasValidMemToken()) {
      clearMemSession(false);
      renderLockedView('Admin session expired. Please verify again.');
      return;
    }
    memSending = true;
    memHistory.push({ role: 'user', text: text });
    renderChatView();

    var snap = {};
    try {
      if (typeof getSnapshotFn === 'function') snap = getSnapshotFn(memScope) || {};
    } catch (eSnap) {
      snap = {};
    }

    fetch('/api/admin-ai/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + memToken,
      },
      body: JSON.stringify({
        message: text,
        scope: memScope,
        context: snap,
        history: memHistory.slice(0, -1).slice(-8),
      }),
    })
      .then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d }; }); })
      .then(function (res) {
        memSending = false;
        if (res.status === 401) {
          clearMemSession(false);
          renderLockedView((res.data && res.data.error) || 'Please verify administrator access again.');
          return;
        }
        if (!res.data || !res.data.ok || !res.data.reply) {
          memHistory.pop();
          renderChatView((res.data && res.data.error) || 'AI Assistant could not respond right now.');
          return;
        }
        memHistory.push({ role: 'assistant', text: res.data.reply });
        if (memHistory.length > 24) memHistory = memHistory.slice(-24);
        renderChatView();
      })
      .catch(function () {
        memSending = false;
        memHistory.pop();
        renderChatView('Network error reaching AI backend. TableBot continues working normally.');
      });
  }

  function open(snapshotGetter, adminChecker) {
    getSnapshotFn = snapshotGetter || null;
    checkAdminFn = adminChecker || null;
    if (typeof checkAdminFn === 'function' && !checkAdminFn()) {
      clearMemSession(true);
      return;
    }
    injectStylesOnce();
    if (!backdropEl) {
      backdropEl = el('div', { id: 'tb-ai-backdrop' });
      panelEl = el('div', { id: 'tb-ai-panel', role: 'dialog', 'aria-label': 'Admin AI Assistant' });
      backdropEl.appendChild(panelEl);
      backdropEl.onclick = function (ev) {
        if (ev.target === backdropEl) safeClose();
      };
      document.body.appendChild(backdropEl);
    }

    var isStaticGithub = /(^|\.)github\.io$/i.test(String((window.location && window.location.hostname) || ''));
    if (isStaticGithub) {
      while (panelEl.firstChild) panelEl.removeChild(panelEl.firstChild);
      var sHdr = el('div', { className: 'tb-ai-hdr' });
      var sTw = el('div');
      sTw.appendChild(el('div', { className: 'tb-ai-title' }, 'Admin AI Needs Hosted Server'));
      sTw.appendChild(el('div', { className: 'tb-ai-sub' }, 'GitHub Pages is static-only'));
      sHdr.appendChild(sTw);
      var sClose = el('button', { type: 'button', className: 'tb-ai-icon-btn' }, 'Close');
      sClose.onclick = safeClose;
      sHdr.appendChild(sClose);
      panelEl.appendChild(sHdr);
      var sBody = el('div', { className: 'tb-ai-gate' });
      sBody.appendChild(el('div', { className: 'tb-ai-gate-desc' }, 'GitHub Pages (abdume.github.io) only serves static files and cannot run the secure server-side AI endpoint without exposing API keys. Open the hosted TableBot app to use Admin AI safely.'));
      var hostUrl = 'https://ais-dev-kwg7lh25npjdudyksorlo7-674137162718.europe-west2.run.app';
      var uBox = el('div', { style: 'background:#F1F5F9;border:1px solid #CBD5E1;border-radius:10px;padding:9px 11px;font-size:11.5px;word-break:break-all;font-weight:700;color:#0F172A;' }, hostUrl);
      sBody.appendChild(uBox);
      var rowBtn = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' });
      var linkA = el('a', { href: hostUrl, target: '_blank', rel: 'noopener noreferrer', style: 'background:#1D4ED8;color:#FFFFFF;text-decoration:none;border-radius:10px;padding:10px 14px;font-size:12.5px;font-weight:800;display:inline-block;' }, 'Open Hosted TableBot');
      rowBtn.appendChild(linkA);
      var cpBtn = el('button', { type: 'button', className: 'tb-ai-chip', style: 'padding:10px 14px;font-size:12.5px;' }, 'Copy Link');
      cpBtn.onclick = function () {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(hostUrl).then(function () { cpBtn.textContent = 'Copied!'; }).catch(function () {});
          }
        } catch (eCp) {}
      };
      rowBtn.appendChild(cpBtn);
      sBody.appendChild(rowBtn);
      panelEl.appendChild(sBody);
      return;
    }

    if (hasValidMemToken()) {
      renderChatView();
      return;
    }
    renderLockedView();
    fetch('/api/admin-ai/status', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (st) {
        if (st && st.ok) {
          var prevMode = memAuthMode;
          memAuthMode = st.authMode || 'workspace_cyber_pin';
          memAiConfigured = st.aiConfigured !== false;
          var curInp = document.getElementById('tb-ai-pin-inp');
          var hasTyped = Boolean(curInp && curInp.value);
          if (!hasValidMemToken() && panelEl && !hasTyped && prevMode !== memAuthMode) {
            renderLockedView();
          }
        }
      })
      .catch(function () {});
  }

  window.__TB_ADMIN_AI__ = {
    open: open,
    close: safeClose,
    lock: function () { clearMemSession(true); safeClose(); },
  };
})();
