/*
 * pay-helper.js — the "little helper at the gate".
 *
 * One file that adds "pay once, unlock the full game" to a game on a web page.
 * It shows the Buy button, takes the buyer's code, and asks the ticket booth
 * (the payment service, Polar) whether the code is real. No server of your own.
 * Everything that knows about the payment service lives in this file.
 *
 * Use:
 *   <script src="pay-helper.js"></script>
 *   <script>
 *     PayHelper.start({
 *       game: 'my-game',                 // short name, letters and dashes
 *       booth: 'practice',               // 'practice' (pretend money) or 'real'
 *       buyLink: 'https://...',          // the checkout link made in the booth
 *       boothNumber: '00000000-...',     // Polar "organization ID" (Settings)
 *       ticketNumber: '00000000-...',    // Polar "benefit ID" of this game's licence key
 *       purchasesLink: 'https://...',    // the booth's "my purchases" page
 *       childrenPlay: false,             // true: a grown-up question before Buy
 *       counterLink: null                // optional: where to send plain counts
 *     }).then(function (isOpen) { ... });
 *
 *   PayHelper.isOpen()        true when the full game is unlocked
 *   PayHelper.showGate()      show the Buy / "I have a code" panel
 *   PayHelper.isShowing()     true while the panel is on screen (pause the game's own keys)
 *   PayHelper.onChange(fn)    fn(isOpen) whenever the gate opens or closes
 *
 * In the booth, the checkout link's "Success URL" must be the game's address with
 * ?checkout_id={CHECKOUT_ID} at the end. That is how the buyer gets back to the game.
 *
 * What it keeps on the player's device: the code, whether the gate is open,
 * and when it last asked. Nothing about the person. The booth's answer contains
 * the buyer's e-mail; this file reads only "valid or not" and throws the rest away.
 *
 * Counts sent to counterLink (game name and event name, nothing else):
 *   buy_seen     once per browser, the first time the Buy panel is shown
 *   buy_click    the player left for the checkout
 *   paid_return  the player came back from paying
 *   code_ok      a code was accepted in a browser that came back from paying
 *   code_ok_other_device   a code was accepted in a browser that never paid here
 *   code_bad     a code was refused
 * "Paid but never put in a code" = paid_return minus code_ok.
 *
 * Honest limit: the game is already in the player's browser, so someone who
 * knows how can open the gate without paying. This file stops ordinary players,
 * not determined ones.
 */
(function (global) {
  'use strict';

  var BOOTHS = {
    practice: 'https://sandbox-api.polar.sh',
    real: 'https://api.polar.sh'
  };
  var CHECK_PATH = '/v1/customer-portal/license-keys/validate';
  var TIMEOUT_MS = 8000;
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var PANEL_EVENTS = ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu',
    'touchstart', 'touchmove', 'touchend', 'pointerdown', 'pointerup', 'pointermove', 'wheel'];

  var TEXT = {
    title: 'Get the full game',
    promise: 'You pay once. Money back within 14 days if you ask.',
    buy: 'Buy full game',
    haveCode: 'I have a code',
    codeLabel: 'Your code',
    codeHelp: 'Paste the code from your purchase here.',
    unlock: 'Unlock',
    back: 'Back',
    close: 'Close',
    checking: 'Checking your code…',
    codeEmpty: 'Please put in your code first.',
    codeBad: 'That code does not work. Check it and try again.',
    codeGone: 'Your code no longer works. The full game is closed again.',
    unreachable: 'We could not reach the shop just now. Please try again in a minute.',
    setupWrong: 'Buying is not set up correctly yet. Please tell the maker of this game.',
    thanksTitle: 'Thank you!',
    thanks: 'Your code is waiting on your purchases page. Copy it and paste it here.',
    thanksNoLink: 'Your code is in the e-mail from the shop. Copy it and paste it here.',
    findCode: 'Find my code',
    openTitle: 'The full game is open',
    open: 'Thank you for buying. On another computer or phone, put in the same code again.',
    grownupTitle: 'Ask a grown-up',
    grownup: 'Buying is for grown-ups. What is {a} × {b}?',
    grownupWrong: 'That is not right. Please ask a grown-up to help.',
    grownupLabel: 'Answer',
    next: 'Continue',
    practice: 'Practice mode — pretend money only',
    practiceBadge: 'Practice mode'
  };

  var cfg = null;
  var store = blankStore();
  var started = false;
  var lastNotified = false;
  var listeners = [];
  var root = null;
  var cardHost = null;
  var live = null;
  var returnFocus = null;
  var view = 'offer';
  var message = '';
  var puzzle = null;
  var busy = false;

  // ---------------------------------------------------------------- storage
  // Every change re-reads what is saved first, so two open tabs of the game
  // never overwrite each other (a stale tab must not erase a buyer's code).

  function storeKey() { return 'payhelper:' + cfg.game; }

  function blankStore() {
    return { code: null, open: false, checkedAt: 0, seenBuy: false, lastReturn: null, counts: {} };
  }

  function tidy(s) {
    if (!s || typeof s !== 'object') return null;
    return {
      code: typeof s.code === 'string' ? s.code : null,
      open: s.open === true,
      checkedAt: typeof s.checkedAt === 'number' ? s.checkedAt : 0,
      seenBuy: s.seenBuy === true,
      lastReturn: typeof s.lastReturn === 'string' ? s.lastReturn : null,
      counts: (s.counts && typeof s.counts === 'object') ? s.counts : {}
    };
  }

  // Takes what is saved, if anything readable is there; otherwise keeps what is in memory
  // (private browsing, storage switched off: the gate then lasts for this visit).
  function refresh() {
    var saved = null;
    try { saved = tidy(JSON.parse(global.localStorage.getItem(storeKey()) || 'null')); } catch (e) { saved = null; }
    if (saved) store = saved;
  }

  function change(fn) {
    refresh();
    fn(store);
    try { global.localStorage.setItem(storeKey(), JSON.stringify(store)); } catch (e) {}
  }

  function tellListeners() {
    if (store.open === lastNotified) return;
    lastNotified = store.open;
    listeners.slice().forEach(function (fn) { try { fn(lastNotified); } catch (e) {} });
  }

  function setOpen(isOpen) {
    change(function (s) { s.open = isOpen; });
    tellListeners();
  }

  // Another tab of the same game bought, unlocked or lost its code.
  function onStorage(e) {
    if (!cfg || e.key !== storeKey()) return;
    refresh();
    tellListeners();
    if (isShowing()) {
      if (store.open) view = 'open';
      else if (view === 'open') view = 'offer';
      render();
    }
  }

  // ---------------------------------------------------------------- counting

  // Sends a plain count: the game's name and the event's name. No cookie, no
  // identifier, no page address, nothing about the person.
  function count(name) {
    change(function (s) { s.counts[name] = (s.counts[name] || 0) + 1; });
    if (typeof cfg.onCount === 'function') { try { cfg.onCount(name); } catch (e) {} }
    if (!cfg.counterLink) return;
    var sep = cfg.counterLink.indexOf('?') >= 0 ? '&' : '?';
    var url = cfg.counterLink + sep + 'game=' + encodeURIComponent(cfg.game) + '&event=' + encodeURIComponent(name);
    try {
      global.fetch(url, { method: 'GET', mode: 'no-cors', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true, cache: 'no-store' })
        .catch(function () {});
    } catch (e) {}
  }

  // ---------------------------------------------------------------- the booth

  // Returns 'valid', 'invalid', 'setup' (our settings are wrong) or 'unreachable'.
  // No API version is pinned on purpose: Polar removes old versions, and an
  // unknown version answers 404, which would look like "bad code" to every buyer.
  // So only an answer that clearly says "not found" counts as invalid.
  function askBooth(code) {
    var body = { key: code, organization_id: cfg.boothNumber };
    if (cfg.ticketNumber) body.benefit_id = cfg.ticketNumber;

    var ctrl = (typeof global.AbortController === 'function') ? new global.AbortController() : null;
    var timer = ctrl ? global.setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS) : null;

    return global.fetch(cfg.boothAddress + CHECK_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        if (timer) global.clearTimeout(timer);
        if (res.status === 200) {
          if (!data || (data.status && data.status !== 'granted')) return 'invalid';
          if (cfg.ticketNumber && data.benefit_id && data.benefit_id !== cfg.ticketNumber) return 'invalid';
          return 'valid';
        }
        if (res.status === 404 && data && data.error === 'ResourceNotFound') return 'invalid';
        if (res.status === 422) return 'setup';
        return 'unreachable';
      });
    }).catch(function () {
      if (timer) global.clearTimeout(timer);
      return 'unreachable';
    });
  }

  // ---------------------------------------------------------------- gate state

  // Asks the booth about the kept code. Runs every time the game starts.
  // Booth says no  -> close the gate.
  // Booth silent   -> keep the gate as it was last time.
  function recheck() {
    refresh();
    if (!store.code) { if (store.open) setOpen(false); return Promise.resolve(false); }
    var asked = store.code;
    return askBooth(asked).then(function (answer) {
      refresh();
      if (store.code !== asked) { tellListeners(); return store.open; }   // another tab changed it meanwhile
      if (answer === 'valid') {
        change(function (s) { s.checkedAt = Date.now(); s.open = true; });
      } else if (answer === 'invalid') {
        change(function (s) { s.code = null; s.checkedAt = Date.now(); s.open = false; });
        message = t('codeGone');
      }
      tellListeners();
      return store.open;
    });
  }

  function submitCode(raw) {
    var code = String(raw || '').trim();
    if (!code) { message = t('codeEmpty'); render(); return Promise.resolve(false); }
    if (cfg.setupProblem) { message = t('setupWrong'); render(); return Promise.resolve(false); }
    busy = true; message = t('checking'); render();
    return askBooth(code).then(function (answer) {
      busy = false;
      if (answer === 'valid') {
        var first = !store.open;
        change(function (s) { s.code = code; s.checkedAt = Date.now(); s.open = true; });
        if (first) count(store.lastReturn ? 'code_ok' : 'code_ok_other_device');
        message = '';
        view = 'open';
        tellListeners();
      } else if (answer === 'invalid') {
        count('code_bad');
        message = t('codeBad');
      } else if (answer === 'setup') {
        message = t('setupWrong');
      } else {
        message = t('unreachable');
      }
      render();
      return answer === 'valid';
    });
  }

  function tiny(text) {
    var h = 0;
    for (var i = 0; i < text.length; i++) h = ((h * 31) + text.charCodeAt(i)) | 0;
    return String(h);
  }

  // The buyer comes back from paying: the booth adds ?checkout_id=... to the address.
  // The id is taken out of the address at once and never kept or sent; only a short
  // scrambled mark of it stays, so a reload does not count the same return twice.
  function noticeReturn() {
    var params;
    try { params = new global.URLSearchParams(global.location.search); } catch (e) { return false; }
    var id = params.get('checkout_id');
    if (!id) return false;
    try {
      params.delete('checkout_id');
      var rest = params.toString();
      global.history.replaceState(null, '', global.location.pathname + (rest ? '?' + rest : '') + global.location.hash);
    } catch (e) {}
    var mark = tiny(id);
    refresh();
    if (store.lastReturn !== mark) {
      change(function (s) { s.lastReturn = mark; });
      count('paid_return');
    }
    return true;
  }

  // ---------------------------------------------------------------- the panel

  function t(name, vars) {
    var s = (cfg && cfg.text && cfg.text[name]) || TEXT[name] || name;
    if (vars) Object.keys(vars).forEach(function (k) { s = s.replace('{' + k + '}', vars[k]); });
    return s;
  }

  function el(tag, attrs, children) {
    var node = global.document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') node.textContent = attrs[k];
      else if (k.indexOf('on') === 0) node.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== false && attrs[k] != null) node.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  var CSS = [
    '.payhelper-veil{position:fixed;inset:0;z-index:2147483000;display:flex;overflow-y:auto;-webkit-overflow-scrolling:touch;',
    'background:rgba(8,10,16,.72);padding:16px;box-sizing:border-box;font-family:var(--payhelper-font,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif)}',
    '.payhelper-veil[hidden]{display:none}',
    '.payhelper-card{margin:auto;width:100%;max-width:400px;box-sizing:border-box;background:var(--payhelper-bg,#171a24);color:var(--payhelper-ink,#f2f3f7);',
    'border:1px solid var(--payhelper-line,#2c3142);border-radius:14px;padding:22px 22px 18px;box-shadow:0 18px 60px rgba(0,0,0,.5);text-align:left}',
    '.payhelper-card h2{margin:0 0 8px;font-size:21px;line-height:1.25;font-weight:650;color:inherit}',
    '.payhelper-card p{margin:0 0 14px;font-size:15px;line-height:1.5;color:var(--payhelper-soft,#c3c7d4)}',
    '.payhelper-card label{display:block;margin:0 0 6px;font-size:14px;font-weight:600}',
    '.payhelper-card input{width:100%;box-sizing:border-box;margin:0 0 12px;padding:12px;font:inherit;font-size:16px;color:inherit;',
    'background:var(--payhelper-field,#0f1119);border:1px solid var(--payhelper-line,#2c3142);border-radius:9px}',
    '.payhelper-card input:focus-visible,.payhelper-card button:focus-visible,.payhelper-card a:focus-visible{outline:2px solid var(--payhelper-accent,#ffb347);outline-offset:2px}',
    '.payhelper-btn{display:block;width:100%;box-sizing:border-box;margin:0 0 10px;padding:13px 16px;font:inherit;font-size:16px;font-weight:650;',
    'text-align:center;text-decoration:none;cursor:pointer;border-radius:9px;border:1px solid var(--payhelper-line,#2c3142);',
    'background:transparent;color:inherit;touch-action:manipulation}',
    '.payhelper-btn:hover{background:rgba(255,255,255,.06)}',
    '.payhelper-btn[disabled]{opacity:.55;cursor:default}',
    '.payhelper-main{background:var(--payhelper-accent,#ffb347);border-color:var(--payhelper-accent,#ffb347);color:var(--payhelper-on-accent,#1a1205)}',
    '.payhelper-main:hover{background:var(--payhelper-accent,#ffb347);filter:brightness(1.07)}',
    '.payhelper-quiet{border-color:transparent;font-weight:500;font-size:14px;color:var(--payhelper-soft,#c3c7d4);margin-bottom:0}',
    '.payhelper-msg{min-height:1.5em;margin:0 0 12px;font-size:14px;color:var(--payhelper-warn,#ffd28a)}',
    '.payhelper-practice{margin:0 0 14px;padding:6px 10px;border-radius:7px;font-size:13px;font-weight:650;',
    'background:rgba(255,179,71,.14);color:var(--payhelper-accent,#ffb347);border:1px dashed var(--payhelper-accent,#ffb347)}',
    '.payhelper-live{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}',
    '.payhelper-badge{position:fixed;left:8px;bottom:8px;z-index:2147482999;pointer-events:none;padding:4px 9px;border-radius:7px;',
    'font:650 12px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#2a1f0a;color:#ffb347;border:1px dashed #ffb347}'
  ].join('');

  function isShowing() { return !!(root && !root.hasAttribute('hidden')); }

  function focusables() {
    return Array.prototype.slice.call(cardHost.querySelectorAll('a[href],button:not([disabled]),input:not([disabled])'));
  }

  // Keeps Tab inside the panel while it is open.
  function trapTab(e) {
    var items = focusables();
    if (!items.length) return;
    var first = items[0], last = items[items.length - 1];
    var active = global.document.activeElement;
    if (e.shiftKey && (active === first || !cardHost.contains(active))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (active === last || !cardHost.contains(active))) { e.preventDefault(); first.focus(); }
  }

  function ensureRoot() {
    if (root) return;
    var doc = global.document;
    doc.head.appendChild(el('style', { text: CSS }));
    cardHost = el('div', { 'class': 'payhelper-card' });
    live = el('div', { 'class': 'payhelper-live', role: 'status', 'aria-live': 'polite' });
    root = el('div', { 'class': 'payhelper-veil', hidden: '', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'payhelper-title' }, [cardHost, live]);
    // Keys, clicks and touches inside the panel stay inside it, so the game's own
    // handlers (which often swallow keys and touches) do not see them.
    PANEL_EVENTS.forEach(function (type) {
      root.addEventListener(type, function (e) {
        if (type === 'keydown') {
          if (e.key === 'Escape') hideGate();
          else if (e.key === 'Tab') trapTab(e);
        }
        if (type === 'mousedown' && e.target === root) hideGate();
        e.stopPropagation();
      });
    });
    doc.body.appendChild(root);
  }

  // A page in full-screen mode draws only the full-screen element. Put the panel
  // inside it when that is possible; leave full screen when it is a bare canvas.
  function placeRoot() {
    var doc = global.document;
    var fs = doc.fullscreenElement || doc.webkitFullscreenElement || null;
    if (fs && !fs.contains(root)) {
      if (/^(CANVAS|VIDEO|IMG|IFRAME)$/.test(fs.tagName)) {
        try { (doc.exitFullscreen || doc.webkitExitFullscreen).call(doc); } catch (e) {}
        if (root.parentNode !== doc.body) doc.body.appendChild(root);
      } else {
        fs.appendChild(root);
      }
    } else if (!fs && root.parentNode !== doc.body) {
      doc.body.appendChild(root);
    }
  }

  function newPuzzle() {
    puzzle = { a: 12 + Math.floor(Math.random() * 8), b: 6 + Math.floor(Math.random() * 4) };
  }

  function go(next) { view = next; message = ''; render(); }

  function leaveToBuy() {
    count('buy_click');
    if (typeof cfg.beforeLeave === 'function') { try { cfg.beforeLeave(); } catch (e) {} }
    global.location.href = cfg.buyLink;
  }

  function onBuy() {
    if (cfg.setupProblem) { message = t('setupWrong'); render(); return; }
    if (cfg.childrenPlay) { newPuzzle(); go('grownup'); }
    else leaveToBuy();
  }

  function render() {
    if (!isShowing()) return;
    var kept = '';
    var old = cardHost.querySelector('#payhelper-code');
    if (old) kept = old.value;

    var parts = [];
    var focus = null;
    if (cfg.booth === 'practice') parts.push(el('div', { 'class': 'payhelper-practice', text: t('practice') }));

    if (view === 'open') {
      parts.push(el('h2', { id: 'payhelper-title', text: t('openTitle') }));
      parts.push(el('p', { text: t('open') }));
      focus = el('button', { type: 'button', 'class': 'payhelper-btn payhelper-main', onclick: hideGate, text: t('close') });
      parts.push(focus);
    } else if (view === 'grownup') {
      var answer = el('input', { id: 'payhelper-answer', type: 'text', inputmode: 'numeric', autocomplete: 'off', 'aria-describedby': 'payhelper-msg' });
      parts.push(el('h2', { id: 'payhelper-title', text: t('grownupTitle') }));
      parts.push(el('p', { text: t('grownup', puzzle) }));
      parts.push(el('form', { onsubmit: function (e) {
        e.preventDefault();
        if (Number(String(answer.value).trim()) === puzzle.a * puzzle.b) leaveToBuy();
        else { message = t('grownupWrong'); newPuzzle(); render(); }
      } }, [
        el('label', { 'for': 'payhelper-answer', text: t('grownupLabel') }),
        answer,
        el('div', { id: 'payhelper-msg', 'class': 'payhelper-msg', text: message }),
        el('button', { type: 'submit', 'class': 'payhelper-btn payhelper-main', text: t('next') })
      ]));
      parts.push(el('button', { type: 'button', 'class': 'payhelper-btn payhelper-quiet', onclick: function () { go('offer'); }, text: t('back') }));
      focus = answer;
    } else if (view === 'code' || view === 'thanks') {
      var input = el('input', { id: 'payhelper-code', type: 'text', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', 'aria-describedby': 'payhelper-msg' });
      input.value = kept;
      if (view === 'thanks') {
        parts.push(el('h2', { id: 'payhelper-title', text: t('thanksTitle') }));
        parts.push(el('p', { text: cfg.purchasesLink ? t('thanks') : t('thanksNoLink') }));
      } else {
        parts.push(el('h2', { id: 'payhelper-title', text: t('haveCode') }));
        parts.push(el('p', { text: t('codeHelp') }));
      }
      if (cfg.purchasesLink) {
        parts.push(el('a', { 'class': 'payhelper-btn', href: cfg.purchasesLink, target: '_blank', rel: 'noopener', text: t('findCode') }));
      }
      parts.push(el('form', { onsubmit: function (e) { e.preventDefault(); if (!busy) submitCode(input.value); } }, [
        el('label', { 'for': 'payhelper-code', text: t('codeLabel') }),
        input,
        el('div', { id: 'payhelper-msg', 'class': 'payhelper-msg', text: message }),
        el('button', { type: 'submit', 'class': 'payhelper-btn payhelper-main', disabled: busy ? '' : false, text: t('unlock') })
      ]));
      parts.push(el('button', { type: 'button', 'class': 'payhelper-btn payhelper-quiet', onclick: function () { go('offer'); }, text: t('back') }));
      focus = input;
    } else {
      parts.push(el('h2', { id: 'payhelper-title', text: t('title') }));
      parts.push(el('p', { text: t('promise') }));
      parts.push(el('div', { id: 'payhelper-msg', 'class': 'payhelper-msg', text: message }));
      focus = el('button', { type: 'button', 'class': 'payhelper-btn payhelper-main', onclick: onBuy, text: t('buy') });
      parts.push(focus);
      parts.push(el('button', { type: 'button', 'class': 'payhelper-btn', onclick: function () { go('code'); }, text: t('haveCode') }));
      parts.push(el('button', { type: 'button', 'class': 'payhelper-btn payhelper-quiet', onclick: hideGate, text: t('close') }));
    }

    cardHost.textContent = '';
    parts.forEach(function (p) { cardHost.appendChild(p); });
    if (focus) { try { focus.focus(); } catch (e) {} }
    // Screen readers hear a change of text in a region that was already there.
    if (live.textContent !== message) live.textContent = message;
  }

  function showGate(which) {
    if (!cfg) throw new Error('PayHelper.start(...) must be called first');
    ensureRoot();
    placeRoot();
    refresh();
    if (which) view = which;
    else if (store.open) view = 'open';
    else if (view === 'open') view = 'offer';
    if (!isShowing()) returnFocus = global.document.activeElement;
    root.removeAttribute('hidden');
    if (view === 'offer' && !store.seenBuy) {
      change(function (s) { s.seenBuy = true; });
      count('buy_seen');
    }
    render();
  }

  function hideGate() {
    if (!isShowing()) return;
    root.setAttribute('hidden', '');
    message = '';
    live.textContent = '';
    if (view !== 'open') view = 'offer';
    if (returnFocus && typeof returnFocus.focus === 'function') { try { returnFocus.focus(); } catch (e) {} }
    returnFocus = null;
    if (typeof cfg.onClose === 'function') { try { cfg.onClose(); } catch (e) {} }
  }

  // ---------------------------------------------------------------- start

  function checkSetup(c) {
    var problems = [];
    if (!c.game || !/^[a-z0-9-]+$/i.test(c.game)) problems.push('game: a short name with letters, numbers and dashes');
    if (c.booth !== 'practice' && c.booth !== 'real') problems.push("booth: 'practice' or 'real'");
    if (!c.buyLink || !/^https:\/\//i.test(c.buyLink)) problems.push('buyLink: the checkout link from the booth (https://...)');
    if (!c.boothNumber || !UUID.test(c.boothNumber)) problems.push('boothNumber: the organization ID from the booth settings');
    if (c.ticketNumber && !UUID.test(c.ticketNumber)) problems.push('ticketNumber: the benefit ID of the licence key');
    if (c.purchasesLink && !/^https:\/\//i.test(c.purchasesLink)) problems.push('purchasesLink: the "my purchases" page (https://...)');
    if (c.buyLink && c.booth === 'real' && /sandbox/i.test(c.buyLink)) problems.push('buyLink is a practice link but booth is real');
    if (c.buyLink && c.booth === 'practice' && /^https:\/\/(buy\.)?polar\.sh/i.test(c.buyLink)) problems.push('buyLink is a real link but booth is practice');
    return problems;
  }

  function whenPageReady() {
    var doc = global.document;
    if (doc.body) return Promise.resolve();
    return new Promise(function (resolve) { doc.addEventListener('DOMContentLoaded', function () { resolve(); }); });
  }

  function start(config) {
    var c = config || {};
    cfg = {
      game: c.game,
      booth: c.booth,
      buyLink: c.buyLink,
      boothNumber: c.boothNumber,
      ticketNumber: c.ticketNumber || null,
      purchasesLink: c.purchasesLink || null,
      childrenPlay: c.childrenPlay === true,
      counterLink: c.counterLink || null,
      text: c.text || null,
      onCount: c.onCount,
      onClose: c.onClose,
      beforeLeave: c.beforeLeave,
      // For tests only: point the helper at a pretend booth on this computer.
      boothAddress: c.testBoothAddress || BOOTHS[c.booth],
      setupProblem: false
    };
    var problems = checkSetup(c);
    // The pretend booth runs on http://localhost, so the https checks do not apply to it.
    if (c.testBoothAddress) problems = problems.filter(function (p) { return p.indexOf('buyLink') !== 0 && p.indexOf('purchasesLink') !== 0; });
    if (!cfg.game || !/^[a-z0-9-]+$/i.test(cfg.game)) cfg.game = 'game';
    if (problems.length) {
      cfg.setupProblem = true;
      if (global.console) global.console.error('PayHelper is set up wrong:\n- ' + problems.join('\n- '));
    }
    if (!cfg.ticketNumber && global.console) {
      global.console.warn('PayHelper: no ticketNumber. A code bought for another of your games would open this one too.');
    }
    store = blankStore();
    refresh();
    lastNotified = store.open;

    return whenPageReady().then(function () {
      if (!started) {
        started = true;
        global.addEventListener('storage', onStorage);
        if (cfg.booth === 'practice') {
          ensureRoot();   // also adds the styles the badge needs
          global.document.body.appendChild(el('div', { 'class': 'payhelper-badge', 'aria-hidden': 'true', text: t('practiceBadge') }));
        }
      }
      if (cfg.setupProblem) return store.open;

      var returned = noticeReturn();
      if (store.code && store.open) {
        // A buyer's game opens at once; the booth is asked again in the background.
        recheck().then(function () { if (message) showGate('offer'); });
        return true;
      }
      return recheck().then(function (isOpen) {
        if (returned && !isOpen) showGate('thanks');
        else if (message) showGate('offer');
        return isOpen;
      });
    });
  }

  global.PayHelper = {
    start: start,
    isOpen: function () { return !!(cfg && store.open); },
    showGate: function () { showGate(); },
    hideGate: hideGate,
    isShowing: isShowing,
    onChange: function (fn) { if (typeof fn === 'function') listeners.push(fn); },
    // Takes the code off this device (for testing, or when a buyer asks).
    forget: function () { if (!cfg) return; change(function (s) { s.code = null; s.checkedAt = 0; s.open = false; }); tellListeners(); },
    // Counts seen in this browser only. Counts across all players need counterLink.
    counts: function () { return JSON.parse(JSON.stringify(store.counts)); }
  };
})(typeof window !== 'undefined' ? window : this);
