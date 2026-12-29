'use strict';

/**
 * Send a message to C++ via WebView2. Falls back to console.log outside WebView2.
 * @param {object} msg Message object with an `action` field.
 * @returns {boolean} True when delivered through WebView2.
 */
function _postToNative(msg) {
  // NOTE: always send a JSON string (not an object) — C++ reads the
  // message with TryGetWebMessageAsString, same as the proven CRM popup.
  let text = null;
  try { text = JSON.stringify(msg); } catch (err) { console.warn('[MaxCallBridge] stringify failed:', err); return false; }
  try {
    if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function') {
      window.chrome.webview.postMessage(text);
      return true;
    }
  } catch (err) {
    console.warn('[MaxCallBridge] postMessage failed:', err);
  }
  console.log('[MaxCallBridge:fallback]', text);
  return false;
}

/**
 * Broadcast an internal DOM event for UI updates.
 * @param {string} name Event short name (suffixed to `maxcall:`).
 * @param {object} [detail] Event payload.
 */
function _emit(name, detail) {
  window.dispatchEvent(new CustomEvent('maxcall:' + name, { detail: detail || {} }));
}

/** @type {number} Active call id, -1 when idle. */
let _currentCallId = -1;
/** @type {boolean} Whether a call is currently in progress. */
let _inCall = false;
/** @type {number} Timestamp (ms) when the active state started. */
let _activeSince = 0;
/** @type {number|null} Interval id for the duration counter. */
let _timerId = null;
/** @type {boolean} Whether the first onRegState has arrived (hides the engine banner). */
let _gotFirstReg = false;
/** @type {number} Last auto-update state pushed by C++ (0 idle, 1 checking, 2 available, 3 downloading, 4 verifying, 5 ready, 6 restarted, 7 error). */
let _updateState = 0;
/** @type {boolean} Whether the user hid the update banner for this session. */
let _updateDismissed = false;
/** @type {Array<{name:string,number:string,presence:string}>} Cached contacts. */
let _contacts = [];
/** @type {Array<{extension:string,name:string}>} Online agents for group transfer. */
let _availableAgents = [];
/** @type {Set<string>} Selected agent extensions. */
const _transferSelection = new Set();
/** @type {string} This agent's own SIP extension. */
let _selfExtension = '';
/** Check icon for a selected agent row. */
const AGENT_CHECK_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" class="h-3 w-3"><path d="m5 13 4 4L19 7"/></svg>';
/** @type {Map<number,{number:string,name:string,direction:string,wasActive:boolean}>} Per-call tracking for log typing. */
const _callMeta = new Map();
/** @type {string} Last dialed number (marks direction=out on ended). */
let _lastDialed = '';
/** @type {number} When the tagged task call started (for duration). */
let _pendingCallStartedAt = 0;
/** @type {?{tag:string,number:string,localHangup:boolean,dur:number,startedAt:number}} Call waiting for CDR proof. */
let _pendingOutcome = null;
/** @type {?{kind:string,id:number,phone:string}} Task call waiting for its claim to be confirmed by the server. */
let _pendingDial = null;
/** @type {?number} Safety timeout for _pendingDial if the claim answer never arrives. */
let _pendingDialTimer = null;
/** @type {boolean} Whether the outbound call confirmation dialog is open. */
let _callConfirmOpen = false;
/** @type {string} Number waiting for confirmation. */
let _callConfirmNumber = '';

/**
 * Format seconds as m:ss.
 * @param {number} secs Elapsed seconds.
 * @returns {string} Formatted duration.
 */
function _fmtDur(secs) {
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return m + ':' + String(s).padStart(2, '0');
}

/** Refresh the duration counter display. */
function _tickTimer() {
  const el = document.getElementById('acTimer');
  if (!el || !_activeSince) return;
  el.textContent = _fmtDur((Date.now() - _activeSince) / 1000);
}

/** Start the JS-side duration counter. */
function _startTimer() {
  _activeSince = Date.now();
  _tickTimer();
  if (_timerId !== null) clearInterval(_timerId);
  _timerId = setInterval(_tickTimer, 500);
}

/** @type {Map<number,HTMLElement>} One independent bar per ringing call id. */
const _incomingBars = new Map();
/** @type {Set<number>} Calls that reached active/held state. */
const _activeCallIds = new Set();

/** Escape user-supplied text before placing it in a bar's innerHTML. */
function _esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Compact enriched chips for an incoming caller — same fields as the Tasks tab. */
function _incomingChips(info) {
  if (!info) return '';
  const parts = [];
  const age = String(info.age || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const sex = String(info.sex || '').toUpperCase().charAt(0);
  if (age) {
    const simple = /^(\d+)\s*y(?:r|rs|ear[s]?)?(?![a-z])/.exec(age);
    let label = simple ? simple[1] + 'y' : age.slice(0, 10);
    if (simple && (sex === 'M' || sex === 'F')) label += ' ' + sex.toLowerCase();
    parts.push(_chip(_esc(label), 'bg-slate-50 text-slate-500'));
  } else if (sex === 'M' || sex === 'F') {
    parts.push(_chip(_esc(sex.toLowerCase()), 'bg-slate-50 text-slate-500'));
  }
  if (info.nationality) {
    parts.push(_chip(_esc(String(info.nationality).slice(0, 12)), 'bg-slate-50 text-slate-500'));
  }
  return parts.join('');
}

/** Remove only the bar belonging to one call id. */
function _removeIncomingBar(callId) {
  const id = Number(callId);
  const el = _incomingBars.get(id);
  if (el) {
    el.remove();
    _incomingBars.delete(id);
  }
}

const _PHONE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-4 w-4"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.5 2.1L8 10a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.9.7a2 2 0 0 1 1.7 2Z"/></svg>';
const _HANGUP_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-4 w-4"><path d="M10.7 13.3a16 16 0 0 1-2.7-2.7l1.3-1.3a2 2 0 0 0 .5-2.1c-.3-.9-.6-1.9-.7-2.9a2 2 0 0 0-2-1.7H4.1a2 2 0 0 0-2 2.1c.1 1.4.5 2.8 1 4.1m6.6 9.6c1.3.5 2.7.9 4.1 1a2 2 0 0 0 2.1-2v-2.9a2 2 0 0 0-1.7-2c-1-.1-2-.4-2.9-.7a2 2 0 0 0-2.1.5l-.5.5"/><path d="m2 2 20 20"/></svg>';

const _CALL_SPINNER = '<span data-loading role="status" aria-label="Loading caller info" class="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-slate-300 border-t-brand"></span>';

/** Paint the group-transfer picker from the latest server roster. */
function _renderTransferAgents() {
  const list = document.getElementById('transferGroupList');
  if (!list) return;
  const valid = new Set(_availableAgents.map((a) => a.extension));
  Array.from(_transferSelection).forEach((ext) => { if (!valid.has(ext)) _transferSelection.delete(ext); });
  const agents = _availableAgents.filter((a) => a.extension !== _selfExtension);
  list.innerHTML = agents.map((a) => {
    const on = _transferSelection.has(a.extension);
    return '<button type="button" data-agent="' + _esc(a.extension) + '" class="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left ' + (on ? 'bg-teal-50 ring-1 ring-teal-300' : 'hover:bg-slate-50') + '">' +
      '<span class="flex min-w-0 items-center gap-2">' +
        '<span class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full ' + (on ? 'bg-teal-600 text-white' : 'bg-slate-100 text-slate-400') + '">' + (on ? AGENT_CHECK_ICON : '') + '</span>' +
        '<span class="truncate text-[11px] font-semibold text-slate-700">' + _esc(a.name || a.extension) + '</span>' +
      '</span>' +
      '<span class="shrink-0 text-[11px] text-slate-500" dir="ltr">' + _esc(a.extension) + '</span>' +
    '</button>';
  }).join('') || '<p class="py-2 text-center text-[11px] text-slate-400">No available agents</p>';
  const count = document.getElementById('transferGroupCount');
  if (count) count.textContent = _transferSelection.size + ' selected';
  const badge = document.getElementById('transferGroupBadge');
  if (badge) badge.textContent = String(agents.length);
  const total = document.getElementById('transferGroupTotal');
  if (total) total.textContent = '(' + agents.length + ' online)';
  _postToNative({ action: 'uiLog', text: 'render agents=' + agents.length +
    ' badge=' + (badge ? badge.textContent : 'MISSING') + ' self=' + _selfExtension });
}

/** Paint one bar; `snoozed` is the compact strip that restoring reveals. */
function _renderIncomingBar(bar, meta) {
  const num = String(meta.number || '');
  const nm = String(meta.name || '');
  const isTransfer = /^(from|xfer)/i.test(nm) || /^(from|xfer)/i.test(String(meta.transferSource || ''));
  const displayName = (meta.info && meta.info.name) || (isTransfer ? '' : nm) || num;
  if (meta.snoozed) {
    bar.className = 'flex w-full items-center justify-between gap-2 border-b border-amber-200 bg-amber-100/70 px-3 py-1.5 text-left active:bg-amber-100';
    bar.innerHTML =
      '<span class="flex min-w-0 items-center gap-2">' +
        '<span class="flex h-6 w-6 shrink-0 animate-pulse items-center justify-center rounded-full bg-brand text-white">' +
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-3 w-3"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.5 2.1L8 10a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.9.7a2 2 0 0 1 1.7 2Z"/></svg>' +
        '</span>' +
        '<span class="truncate text-xs font-semibold text-amber-900" dir="ltr">' + _esc(num) + '</span>' +
      '</span>' +
      '<span class="shrink-0 text-[11px] font-bold text-amber-800">Answer</span>';
    return;
  }
  bar.className = 'flex items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5';
  bar.innerHTML =
    '<div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">' +
      '<span class="flex h-7 w-7 shrink-0 animate-pulse items-center justify-center rounded-full bg-brand text-white">' + _PHONE_SVG + '</span>' +
      (displayName ? '<span class="max-w-[46%] truncate text-[11px] font-semibold text-slate-700" dir="ltr" data-name>' + _esc(displayName) + '</span>' : '<span data-name></span>') +
      (isTransfer ? '<span class="shrink-0 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">' + _esc(meta.transferSource || nm) + '</span>' : '') +
      '<span class="shrink-0 text-[11px] text-slate-500" dir="ltr" data-number>' + _esc(num) + '</span>' +
      (meta.infoPending ? _CALL_SPINNER : '') +
      '<span class="flex shrink-0 flex-wrap gap-1" data-info>' + _incomingChips(meta.info) + '</span>' +
    '</div>' +
    '<div class="flex shrink-0 gap-1.5">' +
      '<button type="button" data-incoming-action="answer" title="Answer" aria-label="Answer" class="flex h-7 w-7 items-center justify-center rounded-full bg-emerald-500 text-white active:scale-95">' + _PHONE_SVG + '</button>' +
      '<button type="button" data-incoming-action="hide" title="Hide" aria-label="Hide" class="flex h-7 w-7 items-center justify-center rounded-full bg-rose-500 text-white active:scale-95">' + _HANGUP_SVG + '</button>' +
    '</div>';
}

/** Show the outgoing-call banner with a number. */
function _showOutgoing(number, name) {
  const banner = document.getElementById('outgoingBanner');
  const numEl = document.getElementById('outgoingNumber');
  const nameEl = document.getElementById('outgoingName');
  if (numEl) numEl.textContent = String(number || '');
  if (nameEl) nameEl.textContent = String(name || '');
  if (banner) { banner.classList.remove('hidden'); banner.classList.add('flex'); }
}

/** Hide the outgoing-call banner. */
function _hideOutgoing() {
  document.getElementById('outgoingBanner')?.classList.add('hidden');
  document.getElementById('outgoingBanner')?.classList.remove('flex');
}

/** Stop the JS-side duration counter. */
function _stopTimer() {
  if (_timerId !== null) { clearInterval(_timerId); _timerId = null; }
  _activeSince = 0;
  const el = document.getElementById('acTimer');
  if (el) el.textContent = '0:00';
}

/** @type {number} Last processed call id for dedupe. */
let _lastStateCall = -2;
/** @type {string} Last processed state for dedupe. */
let _lastState = '';

/** Pause icon for the hold button. */
const HOLD_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-4 w-4"><path d="M9 5v14M15 5v14"/></svg>';
/** Play icon for the resume button. */
const RESUME_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-4 w-4"><path d="m6 4 14 8-14 8V4Z"/></svg>';
/** Slanted arrow icons for the call log (Tailwind colors inherited from badge). */
const LOG_ICON_MISSED = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-4 w-4"><path d="M17 7 7 17M16 17H7V8"/></svg>';
const LOG_ICON_IN = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-4 w-4"><path d="M7 7l10 10M17 8v9H8"/></svg>';
const LOG_ICON_OUT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-4 w-4"><path d="M7 17 17 7M8 7h9v9"/></svg>';

/**
 * Update the hold button icon and label.
 * @param {boolean} held True when the call is held (show Resume).
 * @returns {void}
 */
function _setHoldUI(held) {
  const b = document.getElementById('btnHold');
  if (!b) return;
  b.title = held ? 'Resume' : 'Hold';
  b.setAttribute('aria-label', held ? 'Resume' : 'Hold');
  b.innerHTML = held ? RESUME_ICON : HOLD_ICON;
}

/**
 * Color tones for the update banner: [banner background, title color, message color].
 */
const UPDATE_TONES = {
  info: ['bg-emerald-50', 'text-emerald-900', 'text-emerald-700'],
  error: ['bg-rose-50', 'text-rose-900', 'text-rose-700'],
};

/** Show or hide the update banner row. */
function _showUpdateBanner(show) {
  const banner = document.getElementById('updateBanner');
  if (!banner) return;
  banner.classList.toggle('hidden', !show);
  banner.classList.toggle('flex', !!show);
}

/** Repaint the update banner with one of the UPDATE_TONES palettes. */
function _setUpdateTone(name) {
  const palette = UPDATE_TONES[name] || UPDATE_TONES.info;
  const targets = ['updateBanner', 'updateVersion', 'updateMessage'];
  targets.forEach((id, i) => {
    const el = document.getElementById(id);
    if (!el) return;
    Object.values(UPDATE_TONES).forEach((tone) => el.classList.toggle(tone[i], tone[i] === palette[i]));
  });
}

/** Enable or disable every update-banner button. */
function _setUpdateButtonsDisabled(disabled) {
  ['btnUpdateNow', 'btnUpdateRetry', 'btnUpdateLater'].forEach((id) => {
    const b = document.getElementById(id);
    if (b) b.disabled = !!disabled;
  });
}

/**
 * The MaxCall bridge: senders (JS->C++) and receivers (C++->JS).
 */
const MaxCallBridge = {
  // ---------- Senders: JS -> C++ (via window.chrome.webview.postMessage) ----------

  /**
   * Notify C++ that the shell is ready; C++ replies with a full snapshot.
   * @returns {void}
   */
  shellReady() { _postToNative({ action: 'shellReady' }); },

  /**
   * Request a data snapshot (used by the Retry button).
   * @returns {void}
   */
  getData() { _postToNative({ action: 'getData' }); },

  /**
   * Start an outgoing call.
   * @param {string} number Destination number.
   * @param {string} [tag] Task tag echoed back with the call outcome (fb:<id>, mc:<id>).
   * @returns {void}
   */
  makeCall(number, tag) {
    const num = String(number || '').trim();
    if (!num) return;
    if (num === '#8088' || num === '8088') {
      _postToNative({ action: 'openSoundSettings' });
      return;
    }
    if (num === '###') {
      _openAllDayOverridePanel();
      return;
    }
    _lastDialed = num;
    _pendingCallStartedAt = tag ? Date.now() : 0;
    _postToNative({ action: 'makeCall', number: num, tag: String(tag || '') });
  },

  /** Toggle server all-day override (backup always_on). */
  setAllDayOverride(on) { _postToNative({ action: 'setAllDayOverride', on: !!on }); },

  /** Re-read all-day override state. */
  refreshAllDayOverride() { _postToNative({ action: 'refreshAllDayOverride' }); },

  /**
   * Hang up a call.
   * @param {number} [callId] Call id, -1 = current.
   * @returns {void}
   */
  hangup(callId) { _postToNative({ action: 'hangup', callId: callId ?? _currentCallId }); },

  /**
   * Answer an incoming call.
   * @param {number} [callId] Call id, -1 = current.
   * @returns {void}
   */
  answer(callId) { _postToNative({ action: 'answer', callId: callId ?? _currentCallId }); },

  /**
   * Hold or resume a call.
   * @param {number} [callId] Call id, -1 = current.
   * @param {boolean} on True = hold, false = resume.
   * @returns {void}
   */
  hold(callId, on) { _postToNative({ action: 'hold', callId: callId ?? _currentCallId, on: !!on }); },

  /**
   * Blind-transfer a call to another target.
   * @param {number} [callId] Call id, -1 = current.
   * @param {string} target Transfer destination.
   * @returns {void}
   */
  transfer(callId, target) {
    _postToNative({ action: 'transfer', callId: callId ?? _currentCallId, target: String(target || '').trim() });
  },

  /** Ask the server for a short-lived simultaneous-ring slot, then REFER there. */
  transferMany(callId, targets) {
    _postToNative({ action: 'transferMany', callId: callId ?? _currentCallId, targets: targets.map(String) });
  },

  /** Refresh the roster used by the group-transfer picker. */
  refreshAgents() { _postToNative({ action: 'refreshAgents' }); },

  /**
   * Send a DTMF digit on a call.
   * @param {number} [callId] Call id, -1 = current.
   * @param {string} digit Single digit 0-9 * #.
   * @returns {void}
   */
  sendDTMF(callId, digit) {
    _postToNative({ action: 'sendDTMF', callId: callId ?? _currentCallId, digit: String(digit || '') });
  },

  /**
   * Change presence status.
   * @param {string} status One of available|busy|away|offline.
   * @returns {void}
   */
  setPresence(status) { _postToNative({ action: 'setPresence', status: String(status || 'available') }); },

  /**
   * Ask C++ to open the settings dialog.
   * @returns {void}
   */
  openSettings() { _postToNative({ action: 'openSettings' }); },

  /**
   * Ask C++ to quit the app.
   * @returns {void}
   */
  quitApp() { _postToNative({ action: 'quitApp' }); },

  /**
   * Ask C++ to minimize the app window.
   * @returns {void}
   */
  minimizeApp() { _postToNative({ action: 'minimizeApp' }); },

  /**
   * Ask C++ to open the caller-details popup for a number.
   * @param {string} number Phone number.
   * @returns {void}
   */
  openPopup(number) {
    const num = String(number || '').trim();
    if (!num) return;
    _postToNative({ action: 'openPopup', number: num });
  },

  /**
   * Toggle always-on-top pinning.
   * @param {boolean} on True = pin on top.
   * @returns {void}
   */
  pinToggle(on) { _postToNative({ action: 'pinToggle', on: !!on }); },

  /**
   * Ask C++ to check for updates right now.
   * @returns {void}
   */
  checkUpdate() { _postToNative({ action: 'checkUpdate' }); },

  /**
   * Ask C++ to download and install the pending update.
   * @returns {void}
   */
  installUpdate() { _postToNative({ action: 'installUpdate' }); },

  /**
   * Hide the update banner for this session. C++ keeps its own state untouched,
   * so the next onUpdateState brings the banner back.
   * @returns {void}
   */
  dismissUpdate() {
    _updateDismissed = true;
    _showUpdateBanner(false);
    _postToNative({ action: 'dismissUpdate' });
    _emit('update-dismissed', { state: _updateState, dismissed: true });
  },

  /**
   * Request the feedback task queue from C++ (via the bridge → server).
   * @returns {void}
   */
  feedbackQueue(offset = 0) { _postToNative({ action: 'feedbackQueue', offset }); },

  /**
   * Request this agent's claimed (in-progress) feedback tasks from C++.
   * @returns {void}
   */
  feedbackMy() { _postToNative({ action: 'feedbackMy' }); },

  /**
   * Claim a feedback task.
   * @param {number|string} taskId Task id.
   * @returns {void}
   */
  feedbackClaim(taskId) { _postToNative({ action: 'feedbackClaim', taskId: String(taskId) }); },

  /**
   * Respond to a feedback task.
   * @param {number|string} taskId Task id.
   * @param {string} outcome One of done|no_answer|refused|wrong_number|callback_later|not_applicable.
   * @param {object} [fields] Extra fields (score, categories, comment, duration_sec, next_attempt_at).
   * @returns {void}
   */
  feedbackRespond(taskId, outcome, fields = {}) {
    _postToNative({ action: 'feedbackRespond', taskId: String(taskId), outcome, ...fields });
  },

  /**
   * Skip a feedback task.
   * @param {number|string} taskId Task id.
   * @returns {void}
   */
  feedbackSkip(taskId) { _postToNative({ action: 'feedbackSkip', taskId: String(taskId) }); },

  /** Request missed-call callback tasks (Missed tab) from C++ (via the bridge → server). */
  missedTasks() { _postToNative({ action: 'missedTasks' }); },

  history() { _postToNative({ action: 'history' }); },

  /**
   * Record one missed-callback attempt. counted=0 when the agent hung up
   * during ringing (must not progress the task).
   * @param {number|string} taskId Missed task id.
   * @param {number} counted 1 = attempt counts, 0 = local cancel.
   * @param {number} [durationSec] Call duration.
   * @returns {void}
   */
  missedAttempt(taskId, counted, durationSec) {
    _postToNative({ action: 'missedAttempt', taskId: String(taskId), counted: counted ? 1 : 0, duration_sec: Number(durationSec) || 0 });
  },

  /**
   * Claim a missed-callback task before calling (15-minute lock for everyone).
   * The call itself starts only after C++ reports onClaimOk.
   * @param {number|string} taskId Missed task id.
   * @returns {void}
   */
  missedClaim(taskId) { _postToNative({ action: 'missedClaim', taskId: String(taskId) }); },

  // ---------- Receivers: C++ -> JS (called via ExecuteScript) ----------

  /**
   * Registration state changed.
   * @param {boolean} registered Whether the account is registered.
   * @param {string} message Human-readable detail.
   * @returns {void}
   */
  onRegState(registered, message) {
    const dot = document.getElementById('regDot');
    const txt = document.getElementById('regText');
    if (dot) dot.className = 'h-2 w-2 rounded-full ' + (registered ? 'bg-emerald-400' : 'bg-rose-400');
    if (txt) txt.textContent = registered ? 'Registered' : 'Offline';
    // do not touch btnQuit here; visibility is owned by onQuitVisible
    applyQuit();
    // sign-in screen covers the UI when not registered
    if (registered) hideSignInScreen();
    else if (_gotFirstReg) showSignInScreen(message);
    if (!_gotFirstReg) {
      _gotFirstReg = true;
      document.getElementById('engineBanner')?.classList.add('hidden');
    }
    _emit('reg-state', { registered: !!registered, message: String(message || '') });
  },

  /**
   * Call state changed.
   * @param {number} callId Call id.
   * @param {string} state One of idle|calling|ringing|active|held|ended.
   * @param {string} [number] Remote number.
   * @param {string} [name] Remote name.
   * @returns {void}
   */
  onCallState(callId, state, number, name) {
    const num = String(number || '');
    const nm = String(name || '');
    const id = Number(callId ?? _currentCallId);
    // A held call must not steal the focused tile from the active one.
    if (state !== 'held') _currentCallId = id;

    if (!_callMeta.has(id)) {
      const direction = _lastDialed && num && _lastDialed === num ? 'out' : (_lastDialed ? 'out' : 'in');
      _callMeta.set(id, { number: num, name: nm, direction, wasActive: false });
    }
    const meta = _callMeta.get(id);
    if (num) meta.number = num;
    if (nm) {
      if (/^(from|xfer)/i.test(nm)) meta.transferSource = nm;
      else meta.name = nm;
    }
    meta.state = state;

    // Dedupe: PJSUA repeats identical transitions; ignore exact repeats.
    if (id === _lastStateCall && state === _lastState) return;
    _lastStateCall = id;
    _lastState = state;

    const bar = document.getElementById('activeCallBar');
    const acNum = document.getElementById('acNumber');
    const acName = document.getElementById('acName');
    const acState = document.getElementById('acState');
    if (state !== 'held') {
      if (acNum) acNum.textContent = meta.number || num || '—';
      if (acName) acName.textContent = _nameOf(meta);
      if (acState) acState.textContent = state;
    }

    if (state === 'active') {
      meta.wasActive = true;
      _activeCallIds.add(id);
      _inCall = true;
      bar?.classList.remove('hidden');
      _setHoldUI(false);
      _removeIncomingBar(id);
      _hideOutgoing();
      _startTimer();
    } else if (state === 'held') {
      _activeCallIds.add(id);
      _inCall = true;
      bar?.classList.remove('hidden');
      _setHoldUI(true);
      _hideOutgoing();
    } else if (state === 'calling') {
      _inCall = true;
      bar?.classList.add('hidden');
      _showOutgoing(meta.number || num, meta.name || nm);
    } else if (state === 'ringing') {
      _inCall = true;
      if (meta.direction === 'out') {
        bar?.classList.add('hidden');
        _showOutgoing(meta.number || num, meta.name || nm);
      } else {
        bar?.classList.add('hidden');
        _hideOutgoing();
      }
    } else if (state === 'ended' || state === 'idle') {
      _activeCallIds.delete(Number(callId));
      _removeIncomingBar(Number(callId));
      if (state === 'ended') {
        _appendLog(meta);
        // a callback may have completed -> server reconciles CDR; re-pull missed tasks
        setTimeout(_fetchMissedTasks, 3000);
      }
      if (_activeCallIds.size) {
        // Another answered call is still up — keep the active bar, switch to it.
        _inCall = true;
        _currentCallId = Array.from(_activeCallIds)[_activeCallIds.size - 1];
        const other = _callMeta.get(_currentCallId);
        if (other) {
          if (acNum) acNum.textContent = other.number || '—';
          if (acName) acName.textContent = _nameOf(other);
          if (acState) acState.textContent = 'active';
        }
        // A call ended -> remaining call must not stay on hold.
        _setHoldUI(false);
        if (other) other.state = 'active';
        _postToNative({ action: 'hold', callId: _currentCallId, on: false });
      } else {
        _inCall = false;
        _stopTimer();
        bar?.classList.add('hidden');
        document.getElementById('transferGroupPanel')?.classList.add('hidden');
        _transferSelection.clear();
        _hideOutgoing();
        _currentCallId = -1;
        _lastDialed = '';
      }
      _callMeta.delete(Number(callId));
    }
    MaxCallBridge._renderHeldCalls();
    _emit('call-state', { callId: _currentCallId, state, number: meta.number, name: meta.name });
  },

  /**
   * New incoming call.
   * @param {string} number Caller number.
   * @param {string} name Caller name.
   * @param {number} callId Call id.
   * @param {string} callKey Stable Asterisk Linkedid (may be empty on older PBX).
   * @returns {void}
   */
  onIncomingCall(number, name, callId, callKey = '') {
    const id = Number(callId);
    const num = String(number || '');
    const nm = String(name || '');
    const key = String(callKey || '');
    const host = document.getElementById('incomingBars');
    if (!host) return;

    const meta = _callMeta.get(id) || { wasActive: false, info: null, snoozed: false, infoPending: true };
    meta.number = num;
    if (/^(from|xfer)/i.test(nm)) meta.transferSource = nm;
    else meta.name = nm;
    meta.direction = 'in';
    if (key) meta.callKey = key;
    _callMeta.set(id, meta);

    let bar = _incomingBars.get(id);
    if (!bar) {
      bar = document.createElement('div');
      bar.setAttribute('data-call-id', String(id));
      bar.setAttribute('data-call-key', key);
      host.appendChild(bar);
      _incomingBars.set(id, bar);
    }
    _postToNative({ action: 'uiLog', text: 'incoming id=' + id +
      ' key=' + (key || '-') + ' bars=' + _incomingBars.size });
    _renderIncomingBar(bar, meta);

    _hideOutgoing();
    _emit('incoming-call', { number: num, name: nm, callId: id });
  },

  /** Enriched caller info (name/age/sex/nationality) pushed from C++. */
  onIncomingInfo(callId, infoJson) {
    const id = Number(callId);
    let info = null;
    try { info = infoJson ? JSON.parse(infoJson) : null; } catch (err) { info = null; }
    const meta = _callMeta.get(id);
    if (meta) {
      meta.info = info;
      meta.infoPending = false;
    }
    const bar = _incomingBars.get(id);
    if (!bar || !info) return;
    _renderIncomingBar(bar, meta);
    _emit('incoming-info', { callId: id, info: info });
  },

  /**
   * Text message / alert from C++.
   * @param {string} from Sender.
   * @param {string} text Message text.
   * @returns {void}
   */
  onMessage(from, text) {
    const toast = document.getElementById('msgToast');
    const body = document.getElementById('msgText');
    if (body) body.textContent = (from ? from + ': ' : '') + String(text || '');
    if (toast) {
      toast.classList.remove('hidden');
      clearTimeout(toast._hideT);
      toast._hideT = setTimeout(() => toast.classList.add('hidden'), 3500);
    }
    _emit('message', { from: String(from || ''), text: String(text || '') });
  },

  /**
   * Full contact list snapshot.
   * @param {string} jsonText JSON array string: [{name,number,presence}].
   * @returns {void}
   */
  onContacts(jsonText) {
    let arr = [];
    try { arr = JSON.parse(String(jsonText || '[]')); } catch { arr = []; }
    if (!Array.isArray(arr)) arr = [];
    _contacts = arr.map((c) => ({
      name: String(c && c.name || ''),
      number: String(c && c.number || ''),
      presence: String(c && c.presence || ''),
    }));
    _renderContacts(document.getElementById('contactSearch')?.value || '');
    _emit('contacts', { contacts: _contacts });
  },

  /** Roster of online agents for the group-transfer picker. */
  onAvailableAgents(input) {
    let payload = input;
    if (typeof payload === 'string') {
      try { payload = JSON.parse(payload || '{}'); } catch { payload = {}; }
    }
    if (!payload || typeof payload !== 'object') payload = {};
    _availableAgents = Array.isArray(payload.agents) ? payload.agents
      .map((a) => ({ extension: String(a && a.extension || ''), name: String(a && a.name || '') }))
      .filter((a) => /^\d{3,4}$/.test(a.extension)) : [];
    _postToNative({ action: 'uiLog', text: 'onAvailableAgents type=' + typeof input +
      ' agents=' + _availableAgents.length + ' self=' + _selfExtension });
    _renderTransferAgents();
    _emit('available-agents', { agents: _availableAgents });
  },

  /** Other live calls, each with explicit hold/resume/hangup buttons. */
  _renderHeldCalls() {
    const host = document.getElementById('heldCalls');
    if (!host) return;
    const others = Array.from(_activeCallIds).filter((id) => id >= 0 && id !== _currentCallId);
    host.classList.toggle('hidden', others.length === 0);
    host.classList.toggle('flex', others.length > 0);
    host.innerHTML = others.map((id) => {
      const meta = _callMeta.get(id) || {};
      const held = meta.state === 'held';
      return '<div data-call-id="' + Number(id) + '" class="flex items-center justify-between gap-2 rounded-lg bg-white px-2 py-0.5 ring-1 ring-slate-200">' +
        '<span class="flex min-w-0 items-center gap-1.5"><span class="truncate text-[10px] font-semibold text-slate-600">' + _esc(_nameOf(meta)) + '</span>' +
        '<span class="shrink-0 text-[10px] text-slate-400" dir="ltr">' + _esc(meta.number || '') + '</span></span>' +
        '<span class="flex shrink-0 items-center gap-1"><span class="text-[10px] text-slate-400">' + (held ? 'Held' : 'Active') + '</span>' +
        '<button type="button" data-held-action="' + (held ? 'resume' : 'hold') + '" data-call-id="' + Number(id) + '" title="' + (held ? 'Resume' : 'Hold') + '" aria-label="' + (held ? 'Resume' : 'Hold') + '" class="flex h-6 w-6 items-center justify-center rounded-full bg-slate-100 text-slate-600 active:scale-95">' + _PHONE_SVG + '</button>' +
        '<button type="button" data-held-action="hangup" data-call-id="' + Number(id) + '" title="Hangup" aria-label="Hangup" class="flex h-6 w-6 items-center justify-center rounded-full bg-rose-500 text-white active:scale-95">' + _HANGUP_SVG + '</button></span></div>';
    }).join('');
  },

  /** Device list for the #8088 sound settings card. */
  onSoundDevices(input) {
    let data = input;
    if (typeof data === 'string') {
      try { data = JSON.parse(data || '{}'); } catch (err) { data = {}; }
    }
    if (!data || typeof data !== 'object') data = {};
    const panel = document.getElementById('soundPanel');
    if (!panel) return;
    const devices = Array.isArray(data.devices) ? data.devices : [];
    const fill = (id, selected, filter) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.innerHTML = devices.filter(filter).map((d) => {
        const name = String(d.name || ('Device ' + d.index));
        return '<option value="' + _esc(name) + '"' + (name === selected ? ' selected' : '') + '>' + _esc(name) + '</option>';
      }).join('');
    };
    fill('ringDevice', String(data.ring || ''), (d) => d.output);
    fill('callDevice', String(data.call || ''), (d) => d.output);
    fill('inputDevice', String(data.input || ''), (d) => d.input);
    panel.classList.remove('hidden');
    panel.classList.add('flex');
    _postToNative({ action: 'uiLog', text: 'sound devices=' + devices.length });
  },

  /**
   * Account identity.
   * @param {string} user SIP user.
   * @param {string} domain SIP domain.
   * @param {string} [name] Display name (optional).
   * @returns {void}
   */
  onAccount(user, domain, name) {
    const el = document.getElementById('accountLine');
    const raw = String(user || '').split('@')[0];
    _selfExtension = /^\d{3,4}$/.test(raw) ? raw : '';
    if (el) {
      const disp = String(name || raw || '');
      el.textContent = raw ? raw + '-' + (disp || raw) : 'not signed in';
    }
    _emit('account', { user: String(user || ''), domain: String(domain || ''), name: String(name || '') });
  },

  /**
   * Always-on-top pin state (sent in every snapshot).
   * @param {boolean} on Whether the window is pinned.
   * @returns {void}
   */
  onPinState(on) {
    const btn = document.getElementById('btnPin');
    if (btn) {
      btn.classList.toggle('bg-gold', !!on);
      btn.classList.toggle('text-teal-950', !!on);
      btn.classList.toggle('text-white/70', !on);
    }
    _emit('pin-state', { on: !!on });
  },

  /**
   * Auto-update state pushed by C++.
   * @param {number} state 0 idle | 1 checking | 2 available | 3 downloading | 4 verifying | 5 ready | 6 restarted | 7 error.
   * @param {string} version Available version, may be empty.
   * @param {number} percent Download progress 0..100 (state 3 only).
   * @param {string} message Ready-to-display English text, may be empty.
   * @returns {void}
   */
  onUpdateState(state, version, percent, message) {
    const st = Number(state) || 0;
    const ver = String(version || '');
    const msg = String(message || '');
    const pct = Math.max(0, Math.min(100, Number(percent) || 0));
    const wasDismissed = _updateDismissed;
    _updateState = st;
    _updateDismissed = false;

    const verEl = document.getElementById('updateVersion');
    const msgEl = document.getElementById('updateMessage');
    const prog = document.getElementById('updateProgress');
    const bar = document.getElementById('updateProgressBar');
    const btnNow = document.getElementById('btnUpdateNow');
    const btnRetry = document.getElementById('btnUpdateRetry');

    // The bar is the only inline-styled node: Tailwind cannot express a ratio.
    const progress = (on) => {
      if (prog) prog.classList.toggle('hidden', !on);
      if (!on || !bar) return;
      bar.style.width = pct + '%';
      prog?.setAttribute('aria-valuenow', String(Math.round(pct)));
    };

    // No default heading here: writing "Update available" before the state is
    // known made a failed check look like a real update offer.
    progress(st === 3);
    _setUpdateTone(st === 7 ? 'error' : 'info');

    if (st === 0 || st === 6) {
      _showUpdateBanner(false);
      _setUpdateButtonsDisabled(false);
    } else if (st === 1) {
      // Keep the banner hidden during a silent background check; only refresh it if already open.
      if (verEl) verEl.textContent = 'Checking…';
      if (msgEl) msgEl.textContent = 'Contacting the update server…';
      _setUpdateButtonsDisabled(true);
      _showUpdateBanner(!document.getElementById('updateBanner')?.classList.contains('hidden'));
    } else if (st === 2) {
      if (verEl) verEl.textContent = ver ? 'Update ' + ver : 'Update available';
      if (msgEl) msgEl.textContent = msg || 'A new version is ready to install';
      btnNow?.classList.remove('hidden');
      btnNow?.classList.add('flex');
      btnRetry?.classList.add('hidden');
      _setUpdateButtonsDisabled(false);
      _showUpdateBanner(true);
    } else if (st === 3 || st === 4) {
      if (verEl) verEl.textContent = ver ? 'Update ' + ver : 'Update';
      if (msgEl) msgEl.textContent = st === 4 ? 'Verifying…' : (msg || 'Downloading… ' + Math.round(pct) + '%');
      btnNow?.classList.remove('hidden');
      btnNow?.classList.add('flex');
      btnRetry?.classList.add('hidden');
      _setUpdateButtonsDisabled(true);
      _showUpdateBanner(true);
    } else if (st === 5) {
      if (verEl) verEl.textContent = ver ? 'MaxCall ' + ver : 'MaxCall';
      if (msgEl) msgEl.textContent = 'Restarting MaxCall…';
      btnNow?.classList.add('hidden');
      btnNow?.classList.remove('flex');
      btnRetry?.classList.add('hidden');
      _setUpdateButtonsDisabled(true);
      _showUpdateBanner(true);
    } else if (st === 7) {
      if (verEl) verEl.textContent = 'Update check failed';
      if (msgEl) msgEl.textContent = msg || 'MaxCall could not reach the update server.';
      btnNow?.classList.add('hidden');
      btnNow?.classList.remove('flex');
      btnRetry?.classList.remove('hidden');
      btnRetry?.classList.add('flex');
      _setUpdateButtonsDisabled(false);
      _showUpdateBanner(true);
    } else {
      _showUpdateBanner(false);
    }

    _emit('update-state', { state: st, version: ver, percent: pct, message: msg, wasDismissed });
  },

  /**
   * Full call-history snapshot (newest first as received). Replaces logList content.
   * @param {string} jsonText JSON array string: [{time,number,name,direction,status,duration,answered_by,has_rec}].
   * @returns {void}
   */
  onCallHistory(jsonText) {
    let arr = [];
    try {
      const parsed = JSON.parse(String(jsonText || '[]'));
      // السيرفر يرسل {rows:[...]} — ونقبل المصفوفة المباشرة أيضاً
      arr = Array.isArray(parsed) ? parsed : (parsed && parsed.rows) || [];
    } catch { arr = []; }
    if (!Array.isArray(arr)) arr = [];
    if (typeof window.__resolvePendingFromHistory === 'function') window.__resolvePendingFromHistory(arr);
    const list = document.getElementById('logList');
    const empty = document.getElementById('logEmpty');
    if (!list) return;
    list.innerHTML = '';
    arr.forEach((it) => {
      const number = String((it && it.number) || '');
      const name = String((it && it.name) || '');
      const time = String((it && it.time) || '');
      const status = String((it && it.status) || '');
      const answeredBy = String((it && it.answered_by) || '');
      const dur = Number((it && it.duration) || 0);
      void ((it && it.direction) || '');
      void (it && it.has_rec);
      const durSuffix = dur > 0 ? ' • ' + _fmtDur(dur) : '';
      let type;
      let label;
      if (status === 'answered-by') {
        type = 'answered-by';
        label = answeredBy ? 'Answered by ' + answeredBy : 'Answered by';
      } else if (status === 'missed') {
        type = 'missed';
        label = 'Missed';
      } else if (status === 'outgoing') {
        type = 'outgoing';
        label = 'Outgoing';
      } else if (status === 'outgoing-no-answer') {
        type = 'outgoing-no-answer';
        label = 'No answer';
      } else if (status === 'called-back-answered') {
        type = 'called-back-answered';
        label = 'Called back \u2713';
      } else if (status === 'called-back-no-answer') {
        type = 'called-back-no-answer';
        label = 'Called back \u2717';
      } else {
        type = 'in';
        label = 'Incoming';
      }
      const row = _buildLogRow({
        number,
        name,
        label,
        time: time + durSuffix,
        type,
        withRedial: true,
      });
      list.appendChild(row);
    });
    if (empty) empty.classList.toggle('hidden', arr.length > 0);
    if (typeof _applyLogFilter === 'function') _applyLogFilter();
    _emit('call-history', { count: arr.length });
  },
};

/**
 * Render the contact list, filtered by a query.
 * @param {string} query Search text.
 * @returns {void}
 */
function _renderContacts(query) {
  const list = document.getElementById('contactList');
  const empty = document.getElementById('contactEmpty');
  const count = document.getElementById('contactCount');
  if (!list) return;
  const q = String(query || '').toLowerCase().trim();
  const shown = _contacts.filter((c) =>
    !q || c.name.toLowerCase().includes(q) || c.number.replace(/\s/g, '').includes(q.replace(/\s/g, '')));
  if (count) count.textContent = String(shown.length);
  list.innerHTML = '';
  shown.forEach((c) => {
    const row = document.createElement('div');
    row.className = 'flex items-center justify-between bg-white p-2.5';
    const dot = c.presence === 'busy' ? 'bg-rose-400' : c.presence === 'away' ? 'bg-amber-400' : 'bg-emerald-400';
    row.innerHTML =
      '<div class="flex min-w-0 items-center gap-2">' +
      '<span class="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-teal-50 text-xs font-bold text-teal-800">' +
      '<span></span>' +
      '<span class="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-white ' + dot + '"></span></div>' +
      '<div class="min-w-0"><p class="truncate text-xs font-bold select-text"></p><p class="text-[11px] text-slate-400 select-text" dir="ltr"></p></div></div>' +
      '<div class="flex shrink-0 items-center gap-1">' +
      '<button data-act="info" title="Caller details" aria-label="Caller details" class="flex h-7 w-7 items-center justify-center rounded-full bg-slate-800 text-white active:scale-95">' + _MISSED_INFO_SVG + '</button>' +
      '<button data-act="call" title="Call" aria-label="Call" class="flex h-7 w-7 items-center justify-center rounded-full bg-teal-700/10 text-teal-800 active:scale-95"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-3.5 w-3.5"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.5 2.1L8 10a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.9.7a2 2 0 0 1 1.7 2Z"/></svg></button></div>';
    row.querySelector('span span').textContent = (c.name || c.number || '?').charAt(0).toUpperCase();
    row.querySelector('p').textContent = c.name || c.number;
    row.querySelectorAll('p')[1].textContent = c.number;
    row.querySelector('[data-act="call"]').addEventListener('click', () => {
      MaxCallBridge.makeCall(c.number);
      _switchTab('tabDial');
    });
    row.querySelector('[data-act="info"]').addEventListener('click', () => MaxCallBridge.openPopup(c.number));
    list.appendChild(row);
  });
  if (empty) empty.classList.toggle('hidden', shown.length > 0);
}

/**
 * Build a call-log row element (shared by live log and server history).
 * @param {{number:string,name:string,label:string,time:string,type:string,withRedial:boolean}} opts Row data.
 * @returns {HTMLDivElement} Row element.
 */
function _buildLogRow(opts) {
  const o = opts || {};
  const number = String(o.number || '');
  const name = String(o.name || '');
  const label = String(o.label || '');
  const time = String(o.time || '');
  const type = String(o.type || '');
  const withRedial = o.withRedial !== false;
  let badge;
  let icon;
  if (type === 'missed') {
    badge = 'bg-rose-50 text-rose-600';
    icon = LOG_ICON_MISSED;
  } else if (type === 'answered-by') {
    badge = 'bg-teal-50 text-teal-600';
    icon = LOG_ICON_IN;
  } else if (type === 'no-answer' || type === 'outgoing-no-answer' || type === 'called-back-no-answer') {
    badge = 'bg-amber-50 text-amber-600';
    icon = LOG_ICON_OUT;
  } else if (type === 'out' || type === 'outgoing') {
    badge = 'bg-sky-50 text-sky-600';
    icon = LOG_ICON_OUT;
  } else if (type === 'called-back-answered') {
    badge = 'bg-emerald-50 text-emerald-600';
    icon = LOG_ICON_OUT;
  } else {
    badge = 'bg-emerald-50 text-emerald-600';
    icon = LOG_ICON_IN;
  }
  const row = document.createElement('div');
  row.className = 'flex items-center justify-between rounded-2xl border border-slate-100 bg-white p-2.5';
  row.innerHTML =
    '<div class="flex min-w-0 items-center gap-2">' +
    '<span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full ' + badge + '">' + icon + '</span>' +
    '<div class="min-w-0"><p class="truncate text-xs font-bold select-text" dir="ltr"></p>' +
    '<p class="truncate text-[11px] text-slate-400 select-text"></p></div></div>' +
    '<div class="flex shrink-0 items-center gap-1.5">' +
    '<span class="rounded-full px-2 py-0.5 text-[11px] font-bold ' + badge + '">' + label + '</span>' +
    '<button data-act="info" title="Caller details" aria-label="Caller details" class="flex h-7 w-7 items-center justify-center rounded-full bg-slate-800 text-white active:scale-95">' + _MISSED_INFO_SVG + '</button>' +
    (withRedial ? '<button data-act="redial" title="Redial" aria-label="Redial" class="flex h-7 w-7 items-center justify-center rounded-full bg-slate-100 text-slate-600 active:scale-95"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-3.5 w-3.5"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.5 2.1L8 10a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.9.7a2 2 0 0 1 1.7 2Z"/></svg></button>' : '') + '</div>';
  row.querySelectorAll('p')[0].textContent = number || name || 'Unknown';
  row.querySelectorAll('p')[1].textContent = (name || number || 'Unknown') + ' • ' + time;
  row.querySelector('[data-act="redial"]')?.addEventListener('click', () => {
    const input = document.getElementById('dialInput');
    if (input) input.value = number;
    MaxCallBridge.makeCall(number);
    _switchTab('tabDial');
  });
  row.querySelector('[data-act="info"]').addEventListener('click', () => MaxCallBridge.openPopup(number));
  return row;
}

/**
 * Append one row to the JS-side call log.
 * @param {{number:string,name:string,direction:string,wasActive:boolean}} meta Call metadata.
 * @returns {void}
 */
function _appendLog(meta) {
  const list = document.getElementById('logList');
  const empty = document.getElementById('logEmpty');
  if (!list) return;
  const type = meta.direction === 'in' && !meta.wasActive ? 'missed' : meta.direction;
  const time = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const label = type === 'missed' ? 'Missed' : type === 'in' ? 'Incoming' : 'Outgoing';
  const row = _buildLogRow({
    number: meta.number || '',
    name: meta.name || '',
    label,
    time: time + ' • ' + type,
    type,
    withRedial: true,
  });
  list.prepend(row);
  if (empty) empty.classList.add('hidden');
  _applyLogFilter();
}

/**
 * Filter visible log rows by number/name query.
 * @param {string} query Search text.
 * @returns {void}
 */
function _applyLogFilter(query) {
  const list = document.getElementById('logList');
  if (!list) return;
  const q = String(query === undefined ? document.getElementById('logSearch')?.value || '' : query).toLowerCase().trim();
  const norm = q.replace(/\s/g, '');
  list.querySelectorAll(':scope > div').forEach((row) => {
    const text = (row.textContent || '').toLowerCase();
    const compact = text.replace(/\s/g, '');
    row.classList.toggle('hidden', !(!q || text.includes(q) || (norm && compact.includes(norm))));
  });
}

/** Open the outbound-call confirmation (Enter, then Enter again to call). */
function _openCallConfirm(number) {
  if (String(number || '').trim() === '###') { _openAllDayOverridePanel(); return; }
  const n = String(number || '').trim();
  if (!n) return;
  const dlg = document.getElementById('callConfirmDialog');
  if (!dlg) { MaxCallBridge.makeCall(n); return; }
  _callConfirmNumber = n;
  const label = document.getElementById('callConfirmNumber');
  if (label) label.textContent = n;
  dlg.classList.remove('hidden');
  dlg.classList.add('flex');
  _callConfirmOpen = true;
  // Focus the panel, not the button, so a second Enter is handled once by
  // the document listener instead of also triggering a native button click.
  document.getElementById('callConfirmPanel')?.focus();
}

function _closeCallConfirm() {
  const dlg = document.getElementById('callConfirmDialog');
  if (dlg) { dlg.classList.add('hidden'); dlg.classList.remove('flex'); }
  _callConfirmOpen = false;
  _callConfirmNumber = '';
  document.getElementById('dialInput')?.focus();
}

/** Place the call through the same bridge path used by the Call button. */
function _confirmCall() {
  if (!_callConfirmOpen) return;
  const n = _callConfirmNumber;
  _closeCallConfirm();
  if (n) MaxCallBridge.makeCall(n);
}

/**
 * Switch visible tab panel.
 * @param {string} id Panel id: tabDial|tabContacts|tabFeedback.
 * @returns {void}
 */
function _switchTab(id) {
  if (_callConfirmOpen) _closeCallConfirm();
  ['tabDial', 'tabFeedback', 'tabMissed'].forEach((t) => document.getElementById(t)?.classList.add('hidden'));
  document.getElementById(id)?.classList.remove('hidden');
  document.querySelectorAll('.tab-btn').forEach((b) => {
    const active = b.dataset.tab === id;
    b.classList.toggle('bg-brand', active);
    b.classList.toggle('text-white', active);
    b.classList.toggle('font-bold', active);
    b.classList.toggle('font-medium', !active);
    b.classList.toggle('text-slate-400', !active);
  });
  if (id === 'tabDial') document.getElementById('dialInput')?.focus();
  else if (id === 'tabFeedback') { _fetchFeedbackQueue(); _fetchFeedbackMy(); }
  else if (id === 'tabMissed') { _fetchMissedTasks(); }
}

/**
 * Switch between the New and My panes inside the Tasks section.
 * @param {string} which 'new' or 'my'.
 * @returns {void}
 */
function _switchFeedbackSub(which) {
  const isNew = which !== 'my';
  [['fbSubNew', true], ['fbSubMy', false]].forEach(([id, cond]) => {
    const b = document.getElementById(id);
    if (!b) return;
    const on = cond === isNew;
    b.classList.toggle('shadow-sm', on);
    b.classList.toggle('font-bold', on);
    b.classList.toggle('text-slate-800', on);
    b.classList.toggle('font-medium', !on);
    b.classList.toggle('text-slate-400', !on);
  });
  document.getElementById('fbPaneNew')?.classList.toggle('hidden', !isNew);
  document.getElementById('fbPaneMy')?.classList.toggle('hidden', isNew);
  // Switching to My always re-reads the server copy (attempt counters, due times).
  if (!isNew) _fetchFeedbackMy();
}

/** Wire up all DOM controls. */
function _wireUI() {
  // Keep the native menu inside text fields so cut/copy/paste and Select All
  // still work; only suppress it on the decorative shell surfaces.
  document.addEventListener('contextmenu', (e) => {
    if (!e.target.closest('input, textarea, [contenteditable="true"]')) e.preventDefault();
  });

  document.querySelectorAll('.tab-btn').forEach((b) =>
    b.addEventListener('click', () => _switchTab(b.dataset.tab)));

  const input = document.getElementById('dialInput');

  /** Bring the dial pad forward and focus its input before typing a number. */
  function _startDialTyping() {
    if (document.getElementById('tabDial')?.classList.contains('hidden')) _switchTab('tabDial');
    input?.focus();
  }

  // Keyboard-first dialing: type a number anywhere in the window, Enter to
  // review, Enter again to confirm. Modal dialogs always own the keyboard.
  document.addEventListener('keydown', (e) => {
    if (_callConfirmOpen) {
      if (e.key === 'Enter') { e.preventDefault(); _confirmCall(); }
      else if (e.key === 'Escape') { e.preventDefault(); _closeCallConfirm(); }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!document.getElementById('fbDialog')?.classList.contains('hidden')) return;
    const ae = document.activeElement;
    const inField = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable);

    if (e.key === 'Enter') {
      if (ae === input && input?.value.trim()) {
        e.preventDefault();
        _openCallConfirm(input.value.trim());
      }
      return;
    }
    if (e.key === 'Escape') {
      if (ae === input && input) { input.value = ''; input.blur(); }
      return;
    }
    if (_inCall) return;
    if (/^[0-9+*#]$/.test(e.key)) {
      if (inField && ae !== input) return;
      e.preventDefault();
      _startDialTyping();
      if (input) {
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? start;
        input.setRangeText(e.key, start, end, 'end');
      }
      return;
    }
    if (e.key === 'Backspace') {
      if (inField && ae !== input) return;
      e.preventDefault();
      _startDialTyping();
      if (input) {
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? start;
        if (start === end) {
          if (start > 0) input.setRangeText('', start - 1, start, 'end');
        } else {
          input.setRangeText('', start, end, 'start');
        }
      }
    }
  });

  let zeroTimer = null;
  let zeroLong = false;
  const zeroBtn = document.querySelector('[data-digit="0"]');
  function zeroStart() {
    zeroLong = false;
    if (zeroTimer !== null) clearTimeout(zeroTimer);
    zeroTimer = setTimeout(() => {
      zeroLong = true;
      if (_inCall) MaxCallBridge.sendDTMF(undefined, '+');
      else if (input) input.value += '+';
    }, 500);
  }
  function zeroCancel() {
    if (zeroTimer !== null) { clearTimeout(zeroTimer); zeroTimer = null; }
  }
  if (zeroBtn) {
    zeroBtn.addEventListener('mousedown', zeroStart);
    zeroBtn.addEventListener('mouseup', zeroCancel);
    zeroBtn.addEventListener('mouseleave', zeroCancel);
    zeroBtn.addEventListener('touchstart', zeroStart, { passive: true });
    zeroBtn.addEventListener('touchend', zeroCancel);
  }
  document.getElementById('dialPad')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-digit]');
    if (!b || !input) return;
    const d = b.dataset.digit;
    if (d === '0' && zeroLong) { zeroLong = false; return; }
    if (_inCall) MaxCallBridge.sendDTMF(undefined, d);
    else input.value += d;
  });
  document.getElementById('btnBackspace')?.addEventListener('click', () => {
    if (input) input.value = input.value.slice(0, -1);
  });

  document.getElementById('btnCall')?.addEventListener('click', () => {
    const n = input?.value.trim() || '';
    if (_allDayOverride) { _openOverrideCancelConfirm(); return; }
    if (n === '###') { _openAllDayOverridePanel(); return; }
    if (n) _openCallConfirm(n);
  });
  document.getElementById('callConfirmCancel')?.addEventListener('click', _closeCallConfirm);
  document.getElementById('callConfirmCall')?.addEventListener('click', _confirmCall);
  document.getElementById('btnHangup')?.addEventListener('click', () => MaxCallBridge.hangup(undefined));
  document.getElementById('btnPopup')?.addEventListener('click', () =>
    MaxCallBridge.openPopup(input?.value.trim() || _callMeta.get(_currentCallId)?.number));
  document.getElementById('btnPin')?.addEventListener('click', () => {
    const pinned = document.getElementById('btnPin')?.classList.contains('bg-gold');
    MaxCallBridge.pinToggle(!pinned);
  });
  document.getElementById('btnHold')?.addEventListener('click', () => {
    const holding = document.getElementById('btnHold')?.title === 'Hold';
    MaxCallBridge.hold(undefined, holding);
  });
  const transferInput = document.getElementById('transferTarget');
  const doTransfer = () => {
    const target = transferInput?.value.trim() || '';
    if (!target) return;
    // Every transfer goes through the server-managed slot: if nobody answers,
    // the caller is rung back to this agent instead of being lost.
    MaxCallBridge.transferMany(undefined, [target]);
    transferInput.value = '';
  };
  document.getElementById('btnTransfer')?.addEventListener('click', doTransfer);
  transferInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      doTransfer();
    }
  });

  const groupPanel = document.getElementById('transferGroupPanel');
  document.getElementById('btnTransferGroup')?.addEventListener('click', () => {
    if (!groupPanel) return;
    groupPanel.classList.remove('hidden');
    MaxCallBridge.refreshAgents();
  });
  document.getElementById('btnTransferGroupClose')?.addEventListener('click', () => groupPanel?.classList.add('hidden'));
  document.getElementById('transferGroupList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-agent]');
    if (!btn) return;
    const ext = btn.getAttribute('data-agent');
    if (_transferSelection.has(ext)) _transferSelection.delete(ext);
    else _transferSelection.add(ext);
    _renderTransferAgents();
  });
  document.getElementById('btnTransferGroupSend')?.addEventListener('click', () => {
    if (!_transferSelection.size) return;
    MaxCallBridge.transferMany(undefined, Array.from(_transferSelection));
    groupPanel?.classList.add('hidden');
    _transferSelection.clear();
    _renderTransferAgents();
  });

  // #8088 sound card — each change is saved and plays a 1s test tone.
  ['ringDevice', 'callDevice', 'inputDevice'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', (e) => {
      const kind = id === 'ringDevice' ? 'ring' : (id === 'inputDevice' ? 'input' : 'call');
      _postToNative({ action: 'setSoundDevice', kind: kind, name: e.target.value });
    });
  });
  document.getElementById('btnSoundClose')?.addEventListener('click', () => {
    const panel = document.getElementById('soundPanel');
    panel?.classList.add('hidden');
    panel?.classList.remove('flex');
  });

  // Held/other live calls — every action carries an explicit call id.
  document.getElementById('heldCalls')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-held-action]');
    if (!btn) return;
    const id = Number(btn.getAttribute('data-call-id'));
    const action = btn.getAttribute('data-held-action');
    if (!Number.isFinite(id)) return;
    if (action === 'hold') MaxCallBridge.hold(id, true);
    else if (action === 'resume') MaxCallBridge.hold(id, false);
    else if (action === 'hangup') MaxCallBridge.hangup(id);
  });

  // One listener for every incoming bar — each button carries its own call id.
  document.getElementById('incomingBars')?.addEventListener('click', (e) => {
    const barEl = e.target.closest('[data-call-id]');
    if (!barEl) return;
    const id = Number(barEl.getAttribute('data-call-id'));
    const meta = _callMeta.get(id);
    if (!meta || !Number.isFinite(id)) return;
    const action = e.target.closest('button[data-incoming-action]')?.getAttribute('data-incoming-action');
    if (action === 'answer') {
      MaxCallBridge.answer(id);
      _removeIncomingBar(id);
      return;
    }
    // Hide is only a local snooze — the call keeps ringing. Tapping the strip
    // brings the full bar back for that call only.
    if (action === 'hide') {
      meta.snoozed = true;
      _renderIncomingBar(barEl, meta);
      return;
    }
    if (meta.snoozed) {
      meta.snoozed = false;
      _renderIncomingBar(barEl, meta);
    }
  });
  document.getElementById('btnOutgoingCancel')?.addEventListener('click', () => MaxCallBridge.hangup(undefined));

  document.getElementById('btnMinimize')?.addEventListener('click', () => MaxCallBridge.minimizeApp());
  document.getElementById('btnQuit')?.addEventListener('click', () => MaxCallBridge.quitApp());
  applyQuit();
  document.getElementById('btnRetry')?.addEventListener('click', () => MaxCallBridge.getData());

  document.getElementById('btnUpdateNow')?.addEventListener('click', () => MaxCallBridge.installUpdate());
  document.getElementById('btnUpdateLater')?.addEventListener('click', () => MaxCallBridge.dismissUpdate());
  document.getElementById('btnUpdateRetry')?.addEventListener('click', () => MaxCallBridge.checkUpdate());

  document.getElementById('contactSearch')?.addEventListener('input', (e) =>
    _renderContacts(e.target.value));

  document.getElementById('logSearch')?.addEventListener('input', (e) =>
    _applyLogFilter(e.target.value));

  document.getElementById('feedbackRetry')?.addEventListener('click', () => {
    _fetchFeedbackQueue();
    _fetchFeedbackMy();
  });
  document.getElementById('feedbackLoadMore')?.addEventListener('click', () => {
    if (_feedbackLoading) return;
    _fetchFeedbackQueue(_feedbackTasks.length);
  });

  /* feedback section: New/My sub-tabs + outcome dialog */
  document.getElementById('fbSubNew')?.addEventListener('click', () => _switchFeedbackSub('new'));
  document.getElementById('fbSubMy')?.addEventListener('click', () => _switchFeedbackSub('my'));

  const dlg = document.getElementById('fbDialog');
  dlg?.querySelectorAll('[data-score]').forEach((b) =>
    b.addEventListener('click', () => {
      dlg.querySelectorAll('[data-score]').forEach((x) => {
        x.classList.remove('bg-brand', 'text-white');
        x.classList.add('bg-slate-100', 'text-slate-500');
      });
      b.classList.remove('bg-slate-100', 'text-slate-500');
      b.classList.add('bg-brand', 'text-white');
    }));
  document.getElementById('fbDialogSubmit')?.addEventListener('click', () => {
    if (!_fbDialogTask) return;
    const sel = dlg?.querySelector('[data-score].bg-brand');
    const score = sel ? parseInt(sel.dataset.score, 10) : null;
    // Mandatory card: it stays open until a score is chosen.
    if (!score) return;
    const comment = document.getElementById('fbComment')?.value.trim() || '';
    MaxCallBridge.feedbackRespond(_fbDialogTask.id, 'done', { score, comment });
    _closeFeedbackDialog();
    // The native side refetches queue + my list once the server confirms.
  });
}

document.addEventListener('DOMContentLoaded', () => {
  _wireUI();
  _hideContextTab();
  MaxCallBridge.shellReady();
  // Keep the Missed counter/task list live without needing to open the tab.
  _fetchMissedTasks();
  setInterval(_fetchMissedTasks, 15000);
  setInterval(_hideContextTab, 2000);
});

/** Hide any leftover 'Context' tab (button + panel) if present. */
function _hideContextTab() {
  const sels = ['#tabBtnContext', '#tabContext', '#btnContext', '[data-tab="tabContext"]', '[aria-controls="tabContext"]', '#contextPanel'];
  sels.forEach((sel) => { document.querySelectorAll(sel).forEach((el) => { el.style.display = 'none'; }); });
  // scan any element whose label is exactly 'Context'
  document.querySelectorAll('.tab-btn,[role="tab"],[role="tabpanel"],button,nav *').forEach((el) => {
    const txt = (el.textContent || '').trim().toLowerCase();
    if (txt === 'context' || txt === 'context tab') { el.style.display = 'none'; }
  });
}

// Global entry points called by C++ via ExecuteScript.
function showSignInScreen(message) {
  const el = document.getElementById('signInScreen');
  const msg = document.getElementById('signInMsg');
  const text = (message && String(message).trim()) || 'Please sign in to Solver';
  if (msg) msg.textContent = text;
  if (el) el.classList.remove('hidden');
  window.__signInShown = true;
}
function hideSignInScreen() {
  const el = document.getElementById('signInScreen');
  if (el) el.classList.add('hidden');
  window.__signInShown = false;
}
window.showSignInScreen = showSignInScreen;
window.hideSignInScreen = hideSignInScreen;

function applyQuit() {
  const b = document.getElementById('btnQuit');
  if (b) b.style.display = (window.__quitVisible === false) ? 'none' : '';
}
window.onQuitVisible = (visible) => { window.__quitVisible = !!visible; applyQuit(); };
window.onRegState = (...a) => MaxCallBridge.onRegState(...a);
window.onCallState = (...a) => MaxCallBridge.onCallState(...a);
window.onIncomingCall = (...a) => { MaxCallBridge.onIncomingCall(...a); setTimeout(_fetchMissedTasks, 2000); };
window.onIncomingInfo = (...a) => MaxCallBridge.onIncomingInfo(...a);
window.onMessage = (...a) => MaxCallBridge.onMessage(...a);
window.onContacts = (...a) => MaxCallBridge.onContacts(...a);
window.onAccount = (...a) => MaxCallBridge.onAccount(...a);
window.onPinState = (...a) => MaxCallBridge.onPinState(...a);
  window.onCallHistory = (...a) => MaxCallBridge.onCallHistory(...a);
  window.onUpdateState = (...a) => MaxCallBridge.onUpdateState(...a);
  window.onAvailableAgents = (...a) => MaxCallBridge.onAvailableAgents(...a);
  window.onSoundDevices = (...a) => MaxCallBridge.onSoundDevices(...a);

  /* ---------- feedback queue (via C++ bridge) ---------- */
  /** @type {Array<{id:number,phone:string,patient_name:string,visit_date:string,doctor:string,payer:string,visit_amount:number,status:string,attempts:number,max_attempts:number}>} */
  let _feedbackTasks = [];
  /** @type {number} Total due tasks reported by the server (can exceed loaded rows). */
  let _feedbackTotal = 0;
  /** @type {boolean} Whether a queue page request is in flight. */
  let _feedbackLoading = false;
  /** @type {Array<object>} Claimed tasks waiting for an outcome (My pane). */
  let _myTasks = [];
  /** Task id currently open in the feedback dialog. */
  let _fbDialogTask = null;
  /** Signature of the last full queue render, to skip identical re-renders. */
  let _lastFeedbackSig = null;

  /** Update the notification bubble on the Tasks tab icon + pane counters. */
  function _setFeedbackCounts() {
    const newCount = Math.max(_feedbackTotal, _feedbackTasks.length);
    const myCount = _myTasks.length;
    const navBadge = document.getElementById('feedbackCountBadge');
    if (navBadge) {
      navBadge.textContent = newCount > 99 ? '99+' : String(newCount);
      navBadge.classList.toggle('hidden', newCount === 0);
    }
    const n = document.getElementById('fbNewCount');
    const m = document.getElementById('fbMyCount');
    if (n) n.textContent = String(newCount);
    if (m) m.textContent = String(myCount);
  }

  /** Reflect loaded/total counts on the "Load more" control. */
  function _updateFeedbackLoadMore(hasMore) {
    const info = document.getElementById('feedbackLoadInfo');
    if (info) info.textContent = _feedbackTasks.length + ' / ' + (_feedbackTotal || _feedbackTasks.length);
    const btn = document.getElementById('feedbackLoadMore');
    if (btn) {
      btn.classList.toggle('hidden', !hasMore);
      btn.disabled = _feedbackLoading;
    }
  }

  /** Ask C++ to fetch a page of due tasks; offset 0 replaces the whole list. */
  function _fetchFeedbackQueue(offset = 0) {
    const err = document.getElementById('feedbackError');
    if (err) err.classList.add('hidden');
    _feedbackLoading = true;
    _updateFeedbackLoadMore(false);
    // If the native side never answers (e.g. no credentials), do not let the
    // flag block polling forever.
    setTimeout(function () { if (_feedbackLoading) _feedbackLoading = false; }, 20000);
    MaxCallBridge.feedbackQueue(offset);
  }

  /** Ask C++ to fetch the agent's claimed tasks (My pane). */
  function _fetchFeedbackMy() {
    MaxCallBridge.feedbackMy();
  }

  // Keep the Tasks tab live like the Missed tab, but only while it is visible
  // and no request is in flight (the render dedupe above avoids any flicker).
  // Both panes refresh: My carries the attempt counters employees watch.
  setInterval(function () {
    const tab = document.getElementById('tabFeedback');
    if (tab && !tab.classList.contains('hidden') && !_feedbackLoading) {
      _fetchFeedbackQueue();
      _fetchFeedbackMy();
    }
  }, 15000);

  /** Shared task card shell (name + chips + meta, actions right). */
  function _taskCard() {
    const row = document.createElement('div');
    row.className = 'rounded-2xl border border-slate-100 bg-white p-2.5';
    row.innerHTML =
      '<div class="flex items-center justify-between gap-2">' +
      '<div class="min-w-0"><p class="truncate text-xs font-bold select-text" dir="ltr"></p></div></div>' +
      '<div data-chips class="mt-1.5 flex flex-wrap items-center gap-1"></div>' +
      '<p data-meta class="mt-1 truncate text-[10px] text-slate-400 select-text" dir="ltr"></p>';
    return row;
  }

  /** Small high-signal chip. */
  function _chip(text, cls) {
    return '<span class="rounded-md px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ' + (cls || 'bg-slate-50 text-slate-500') + '">' + text.replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</span>';
  }

  /**
   * Quick-glance chips: age/gender, nationality, visit recency, cash/insurance.
   * @param {object} t Task row from the server.
   * @returns {string} HTML for the chips container.
   */
  function _chipsHtml(t) {
    const parts = [];
    const rawAge = String(t.pat_age || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const sex = String(t.pat_sex || '').toUpperCase().charAt(0);
    if (rawAge) {
      // Formats: '40Y' simple years, or like '11M 15D' for infants — we
      // abbreviate simply: '11m15d'. The gender joins only simple years.
      const simple = /^(\d+)\s*y(?:r|rs|ear[s]?)?(?![a-z])/.exec(rawAge);
      parts.push(_chip(simple
        ? simple[1] + 'y' + (sex === 'M' || sex === 'F' ? ' ' + sex.toLowerCase() : '')
        : rawAge));
    }
    if (t.pat_nationality) parts.push(_chip(String(t.pat_nationality).slice(0, 12)));
    const vd = String(t.last_event_date || t.visit_date || '').trim();
    if (vd) {
      if (t.is_inpatient) {
        parts.push(_chip('Inpatient', 'bg-slate-900 text-white'));
        if (t.admission_period) parts.push(_chip(t.admission_period, 'bg-slate-700 text-white'));
      } else {
        // A full timestamp gives a real duration; a date-only value (fallback)
        // must not pretend it is "since midnight" — show the day instead.
        const hasTime = /\d{1,2}:\d{2}/.test(vd);
        const since = hasTime ? (_relSince(vd) || 'today') : _shortDay(vd);
        if (since) parts.push(_chip(since, 'bg-slate-900 text-white'));
        if (t.admission_period) parts.push(_chip(t.admission_period, 'bg-slate-700 text-white'));
      }
    }
    const code = String(t.pat_payer_code || '').toUpperCase();
    if (code) {
      parts.push(code === 'CSH' ? _chip('cash', 'bg-amber-50 text-amber-600') : _chip(code, 'bg-teal-50 text-teal-700'));
    }
    return parts.join('');
  }

  /** Compact icon button used in task cards. */
  function _taskBtn(action, title, cls, svg, disabled) {
    return '<button data-act="' + action + '" title="' + title + '" aria-label="' + title + '"' + (disabled ? ' disabled' : '') + ' class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full ' + cls + (disabled ? ' opacity-40' : ' active:scale-95') + '">' + svg + '</button>';
  }

  const CALL_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-3.5 w-3.5"><path stroke-linecap="round" stroke-linejoin="round" d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.5 2.1L8 10a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.9.7a2 2 0 0 1 1.7 2Z"/></svg>';
  const INFO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-3.5 w-3.5"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/></svg>';

  /** Build one task card and wire its actions. */
  function _appendTaskRow(t, list) {
    const row = _taskCard();
    const attempts = String(t.attempts || 0) + '/' + String(t.max_attempts || 3);
    // المريض المنوم: لا تُنشأ له مهمة اتصال؛ تُضاف من آخر يوم له عند خروجه مع توضيح الفترة.
    if (t.is_inpatient) {
      row.innerHTML +=
        '<div class="flex shrink-0 items-center gap-1.5">' +
        _taskBtn('info', 'مريض منوم', 'bg-slate-400 text-white opacity-60', _MISSED_INFO_SVG) +
        '</div>';
    } else {
      row.innerHTML +=
        '<div class="flex shrink-0 items-center gap-1.5">' +
        _taskBtn('call', 'Call', 'bg-emerald-500 text-white', CALL_SVG) +
        _taskBtn('popup', 'Caller details', 'bg-slate-800 text-white', _MISSED_INFO_SVG) +
        '</div>';
    }
    row.querySelector('p').textContent = t.patient_name || '—';
    row.querySelector('[data-chips]').innerHTML = _chipsHtml(t);
    row.querySelector('[data-meta]').textContent = (t.phone || '') + ' · ' + attempts;
    const callBtn = row.querySelector('[data-act="call"]');
    if (callBtn) callBtn.addEventListener('click', () => { _claimThenCall('fb', t); });
    const popupBtn = row.querySelector('[data-act="popup"]');
    if (popupBtn) popupBtn.addEventListener('click', () => { MaxCallBridge.openPopup(t.phone); });
    list.appendChild(row);
  }

  /** Render a queue page. `append` keeps earlier pages and only adds new rows. */
  function _renderFeedback(jsonText, append) {
    let payload = null;
    try { payload = JSON.parse(String(jsonText || '[]')); } catch { payload = []; }
    const arr = Array.isArray(payload) ? payload : ((payload && payload.data) || []);
    const ok = Array.isArray(payload) || payload.ok !== false;
    if (typeof payload.total === 'number') _feedbackTotal = payload.total;
    else if (!append) _feedbackTotal = arr.length;
    _feedbackLoading = false;

    // Same payload as the last full render: keep the DOM (and scroll position)
    // untouched so the auto-refresh never yanks the list back to the top.
    const _sig = String(jsonText || '');
    if (!append && ok && _sig === _lastFeedbackSig) {
      _updateFeedbackLoadMore(Boolean(payload && payload.has_more));
      _setFeedbackCounts();
      return;
    }
    if (!append) _lastFeedbackSig = _sig;

    const list = document.getElementById('feedbackList');
    const empty = document.getElementById('feedbackEmpty');
    const err = document.getElementById('feedbackError');
    if (!list) return;
    if (!ok && err) {
      err.textContent = 'Could not load tasks. Check the connection and retry.';
      err.classList.remove('hidden');
    } else if (err) {
      err.classList.add('hidden');
    }
    if (!append) {
      _feedbackTasks = [];
      list.innerHTML = '';
    }
    if (arr.length === 0 && !append) {
      if (empty) empty.classList.remove('hidden');
      _updateFeedbackLoadMore(false);
      _setFeedbackCounts();
      return;
    }
    if (empty) empty.classList.add('hidden');
    // The still-admitted patient has no task; it appears only after discharge.
    arr.filter((t) => !t.is_inpatient).forEach((t) => { try { _appendTaskRow(t, list); } catch (e) { /* one bad row must not stop the rest */ } });
    _feedbackTasks = _feedbackTasks.concat(arr);
    _updateFeedbackLoadMore(Boolean(payload.has_more));
    _setFeedbackCounts();
    _emit('feedback-queue', { count: _feedbackTasks.length, total: _feedbackTotal });
  }

  /** Render the agent's claimed tasks (My pane): record outcome here. */
  function _renderMy(jsonText) {
    let arr = [];
    try { arr = JSON.parse(String(jsonText || '[]')); } catch { arr = []; }
    if (!Array.isArray(arr)) arr = (arr && arr.data) || [];
    _myTasks = arr;
    const list = document.getElementById('myList');
    const empty = document.getElementById('myEmpty');
    if (!list) return;
    list.innerHTML = '';
    if (arr.length === 0) {
      if (empty) empty.classList.remove('hidden');
      _setFeedbackCounts();
      return;
    }
    if (empty) empty.classList.add('hidden');
    arr.forEach((t) => {
      const row = _taskCard();
      // An unanswered call comes back here: only "call again" is offered.
      // The rating card opens by itself when a call is answered.
      // Inside the 30-minute spacing the button is disabled with its due time.
      const callable = _taskCallable(t);
      row.innerHTML +=
        '<div class="flex shrink-0 items-center gap-1.5">' +
        _taskBtn('call', callable ? 'Call again' : 'Available after spacing', callable ? 'bg-emerald-500 text-white' : 'bg-slate-300 text-white', CALL_SVG, !callable) +
        '</div>';
      row.querySelector('p').textContent = t.patient_name || '—';
      row.querySelector('[data-chips]').innerHTML = _chipsHtml(t);
      row.querySelector('[data-meta]').textContent =
        (t.phone || '') + ' · ' + String(t.attempts || 0) + '/' + String(t.max_attempts || 3) + _dueText(t);
      row.querySelector('[data-act="call"]').addEventListener('click', () => { _claimThenCall('fb', t); });
      list.appendChild(row);
    });
    _setFeedbackCounts();
  }

  /* ---------- feedback recording dialog ---------- */

  /** Open the outcome dialog for a claimed task. */
  function _openFeedbackDialog(task) {
    _fbDialogTask = task;
    const dlg = document.getElementById('fbDialog');
    const who = document.getElementById('fbDialogWho');
    const comment = document.getElementById('fbComment');
    if (!dlg) return;
    if (who) who.textContent = (task.patient_name || '') + (task.phone ? ' · ' + task.phone : '');
    if (comment) comment.value = '';
    dlg.querySelectorAll('[data-score]').forEach((b) => {
      b.classList.remove('bg-brand', 'text-white');
      b.classList.add('bg-slate-100', 'text-slate-500');
    });
    dlg.classList.remove('hidden');
    dlg.classList.add('flex');
  }

  /** Close the outcome dialog without saving. */
  function _closeFeedbackDialog() {
    const dlg = document.getElementById('fbDialog');
    if (!dlg) return;
    dlg.classList.add('hidden');
    dlg.classList.remove('flex');
    _fbDialogTask = null;
  }

  /** Called by C++ via ExecuteScript when the due-task queue arrives from the server. */
  const _MISSED_CALL_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-3.5 w-3.5"><path stroke-linecap="round" stroke-linejoin="round" d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.5 2.1L8 10a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.9.7a2 2 0 0 1 1.7 2Z"/></svg>';
var _MISSED_INFO_SVG = '<span class="text-lg font-semibold leading-none">!</span>';

/* ---- Missed callback tasks (Missed tab) ---- */
let _missedTasks = [];
let _lastMissedAlertTime = 0;
let _lastOverdueCount = 0;
function _fetchMissedTasks() { try { MaxCallBridge.missedTasks(); } catch (e) {} }
function _setMissedCount(n) {
  const b = document.getElementById('missedCountBadge');
  if (!b) return;
  b.textContent = n > 99 ? '99+' : String(n);
  b.classList.toggle('hidden', !n);
}
function _renderMissedTasks(list) {
  _missedTasks = Array.isArray(list) ? list : [];
  const wrap = document.getElementById('missedList');
  const empty = document.getElementById('missedEmpty');
  if (!wrap) return;
  wrap.innerHTML = _missedTasks.map(_missedCard).join('');
  if (empty) empty.classList.toggle('hidden', _missedTasks.length > 0);
  _wireMissed();
}
/** Parse a server naive-local (+04) timestamp to epoch ms (0 when unusable). */
function _localMs(str) {
  const s = String(str == null ? '' : str).trim();
  if (!s) return 0;
  const OMAN = 4 * 3600 * 1000; // app + DB are Asia/Muscat +04; stored stamps have no tz suffix
  const hasTz = /[zZ]|[+-]\d{2}:?\d{2}$/.test(s);
  const rx = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (rx && !hasTz) return Date.UTC(+rx[1], +rx[2] - 1, +rx[3], +rx[4], +rx[5], +(rx[6] || 0)) - OMAN;
  // ISO with Z / offset -> Date.parse already gives epoch ms (server stamps are local +04 without tz)
  const ms = Date.parse(s.replace(' ', 'T'));
  return isNaN(ms) ? 0 : ms;
}

/**
 * Missed-call audio alert: if any open missed task is older than 30 minutes,
 * play a short ring.wav beep ONCE on the Ringing device (#8088 -> msip_audio_ring).
 * The beep repeats once per 30 minutes while overdue open tasks remain.
 * Checked on every missed-tasks refresh.
 */
function _checkMissedAlert() {
  const now = Date.now();
  const halfHourMs = 30 * 60 * 1000;
  let overdueCount = 0;
  let oldestMs = 0;
  for (let i = 0; i < _missedTasks.length; i++) {
    const t = _missedTasks[i];
    const st = (t.status || '').toLowerCase();
    if (st === 'closed' || st === 'completed' || st === 'resolved' || st === 'done') continue;
    const missedMs = _localMs(t && t.missed_at);
    if (!missedMs) continue;
    if (missedMs > oldestMs) { oldestMs = missedMs; }
    if (now - missedMs >= halfHourMs) { overdueCount++; }
  }
  const overdue = overdueCount > 0;
  const newOverdue = overdue && _lastOverdueCount === 0;
  const cleared = !overdue && _lastOverdueCount > 0;
  // Reset the global timer when all tasks are cleared or a new task becomes overdue,
  // so the next overdue task triggers an immediate alert instead of waiting for the
  // old 30-minute window to expire.
  if (cleared || newOverdue) { _lastMissedAlertTime = 0; }
  _lastOverdueCount = overdueCount;
  const canPlay = overdue && (!_lastMissedAlertTime || now - _lastMissedAlertTime >= halfHourMs);
  const oldestAgeMin = oldestMs ? Math.round((now - oldestMs) / 60000) : -1;
  _postToNative({ action: 'uiLog', text: 'missed-alert count=' + overdueCount + ' oldestAgeMin=' + oldestAgeMin + ' lastAlert=' + _lastMissedAlertTime + ' canPlay=' + canPlay + (cleared ? ' CLEARED' : '') + (newOverdue ? ' NEW' : '') });
  if (canPlay) {
    try { _postToNative({ action: 'playMissedAlert' }); } catch (e) {}
    _lastMissedAlertTime = now;
  }
}

/** " · retry HH:MM" while the 30-minute spacing after a counted attempt runs. */
function _dueText(t) {
  const ms = _localMs(t && t.next_attempt_at);
  if (!ms || ms <= Date.now()) return '';
  const d = new Date(ms + 4 * 3600 * 1000); // render in Oman wall time
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return ' · retry ' + hh + ':' + mm;
}

/** A task is callable only once its spacing deadline has passed. */
function _taskCallable(t) {
  const ms = _localMs(t && t.next_attempt_at);
  return !ms || ms <= Date.now();
}

/**
 * Claim-then-call: the SIP call starts only after the server confirms the
 * claim (C++ pushes onClaimOk), so a task already taken by someone else or
 * still inside its spacing window is never dialled. Feedback tasks also
 * move New -> My optimistically; the server refetch reconciles on failure.
 */
function _claimThenCall(kind, t) {
  if (!t || !t.id || !_taskCallable(t)) return;
  _pendingDial = { kind: kind, id: Number(t.id), phone: String(t.phone || '') };
  clearTimeout(_pendingDialTimer);
  _pendingDialTimer = setTimeout(function () {
    if (_pendingDial && _pendingDial.id === Number(t.id)) {
      _pendingDial = null;
      _fetchFeedbackQueue(); _fetchFeedbackMy(); _fetchMissedTasks();
    }
  }, 10000);
  if (kind === 'fb') {
    const idx = _feedbackTasks.findIndex((x) => Number(x.id) === Number(t.id));
    if (idx >= 0 && !_myTasks.some((x) => Number(x.id) === Number(t.id))) {
      _myTasks = _myTasks.concat([_feedbackTasks[idx]]);
      _feedbackTasks = _feedbackTasks.filter((x) => Number(x.id) !== Number(t.id));
      _renderFeedback(JSON.stringify({ ok: true, data: _feedbackTasks, total: _feedbackTasks.length, has_more: false }), false);
      _renderMy(JSON.stringify(_myTasks));
    }
    MaxCallBridge.feedbackClaim(t.id);
  } else {
    MaxCallBridge.missedClaim(t.id);
  }
}

function _relSince(iso) {
  const str = String(iso == null ? '' : iso).trim();
  if (!str) return '';
  let ms;
  const OMAN = 4 * 3600 * 1000; // app + DB are Asia/Muscat +04; stored stamps have no tz suffix
  const hasTz = /[zZ]|[+-]\d{2}:?\d{2}$/.test(str);
  const rx = str.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.test(str);
  if (rx && !hasTz) {
    ms = Date.UTC(+rx[1], +rx[2] - 1, +rx[3], +rx[4], +rx[5], +(rx[6] || 0)) - OMAN; // local +04
  } else if (dateOnly && !hasTz) {
    const p = str.split('-'); ms = Date.UTC(+p[0], +p[1] - 1, +p[2], 0, 0, 0) - OMAN; // local midnight +04
  } else {
    ms = Date.parse(str.replace(' ', 'T'));
    if (isNaN(ms)) return '';
  }
  let sec = Math.floor((Date.now() - ms) / 1000);
  if (sec < 0) sec = 0;
  if (sec < 60) return sec + ' s';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + ' m';
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 24) return h + ' h' + (m ? ' ' + m + ' m' : '');
  const day = Math.floor(h / 24);
  const hh = h % 24;
  return day + ' d' + (hh ? ' ' + hh + ' h' : '');
}
function _relMissed(iso) { return _relSince(iso); }
/** Date-only fallback chip: today / yesterday / '6 Dec' (no fake duration). */
function _shortDay(iso) {
  const str = String(iso == null ? '' : iso).trim();
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  const OMAN = 4 * 3600 * 1000;
  const nowLocal = new Date(Date.now() + OMAN);
  const day = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  const today = new Date(Date.UTC(nowLocal.getUTCFullYear(), nowLocal.getUTCMonth(), nowLocal.getUTCDate()));
  const diff = Math.round((today - day) / 86400000);
  if (diff === 0) return 'today';
  if (diff === 1) return 'yesterday';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return (+m[3]) + ' ' + months[+m[2] - 1];
}

function _missedCard(t) {
  const phone = _esc(String(t.phone || '').trim());
  const name = _esc(_missedCleanName(t.name || t.caller_name || t.his_name) || '—');
  const attempts = (t.attempts || 0) + '/' + (t.max_attempts || 3);
  const chips = [];
  const rawAge = String(t.his_age || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const sex = String(t.his_sex || '').toUpperCase().charAt(0);
  if (rawAge) chips.push(_missedChip(rawAge));
  if (sex === 'F') chips.push(_missedChip('F', 'bg-pink-50 text-pink-700 ring-1 ring-pink-300'));
  else if (sex === 'M') chips.push(_missedChip('M', 'bg-blue-50 text-blue-700 ring-1 ring-blue-300'));
  if (t.his_nationality) chips.push(_missedChip(String(t.his_nationality).slice(0, 12)));
  if (t.his_payer) chips.push(_missedChip(String(t.his_payer).slice(0, 12)));
  const when = _relMissed(t.missed_at);
  const callable = _taskCallable(t);
  const due = _dueText(t);
  // single compact line: phone - <clear since-time> - attempts (no "Missed"/"callbacks")
  return '<div class="rounded-2xl border border-slate-100 bg-white p-2.5" data-missed-id="' + _esc(String(t.id)) + '">'
    + '<div class="flex items-center justify-between gap-2">'
    + '<div class="min-w-0"><p class="truncate text-xs font-bold select-text">' + name + '</p></div>'
    + '<div class="flex shrink-0 items-center gap-1.5">'
    + '<button type="button" data-mact="call" data-id="' + _esc(String(t.id)) + '" data-num="' + phone + '" title="' + (callable ? 'Call' : 'Available after spacing') + '" aria-label="Call"' + (callable ? '' : ' disabled') + ' class="flex h-8 w-8 items-center justify-center rounded-full ' + (callable ? 'bg-emerald-500 text-white active:scale-95' : 'bg-slate-300 text-white opacity-40') + '">' + _MISSED_CALL_SVG + '</button>'
    + '<button type="button" data-mact="popup" data-num="' + phone + '" title="Caller details" aria-label="Caller details" class="flex h-8 w-8 items-center justify-center rounded-full bg-slate-800 text-white active:scale-95">' + _MISSED_INFO_SVG + '</button>'
    + '</div></div>'
    + '<div data-chips class="mt-1.5 flex flex-wrap items-center gap-1">' + chips.join('') + '</div>'
    + '<p class="mt-1 truncate text-[11px] select-text" dir="ltr">' + phone
    + (when ? ' - <span class="font-bold text-red-600">' + _esc(when) + '</span>' : '')
    + ' - <span class="font-bold text-slate-500">' + _esc(attempts) + '</span>'
    + (due ? ' - <span class="font-bold text-amber-600">' + _esc(due.replace(/^ · /, '')) + '</span>' : '')
    + '</p>'
    + '</div>';
}
function _nameOf(meta) {
  if (!meta) return 'Unknown';
  const info = meta.info || {};
  const cands = [info.name, meta.name, meta.caller_name, meta.his_name, meta.number];
  for (let i = 0; i < cands.length; i++) {
    const v = String(cands[i] == null ? '' : cands[i]).trim();
    if (v && v.toLowerCase() !== 'unknown') return v;
  }
  return 'Unknown';
}
function _missedCleanName(v) { return String(v == null ? '' : v).replace(/(?:\s*[.\-]\s*)+/g, ' ').replace(/\s{2,}/g, ' ').trim(); }
function _missedChip(text, cls) {
  return '<span class="rounded-md px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ' + (cls || 'bg-slate-50 text-slate-500') + '">' + _esc(text).replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</span>';
}

function _wireMissed() {
  document.querySelectorAll('#missedList [data-mact]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const num = btn.dataset.num || '';
      if (!num) return;
      if (btn.dataset.mact === 'call') {
        const t = _missedTasks.find((x) => String(x.id) === String(btn.dataset.id || ''))
          || { id: btn.dataset.id || '', phone: num };
        _claimThenCall('mc', t);
      }
      else if (btn.dataset.mact === 'popup') { MaxCallBridge.openPopup(num); }
    });
  });
}
/** C++ -> JS: missed callback tasks snapshot. */
window.onMissedTasks = function (jsonText) {
  let j = {};
  try { j = JSON.parse(String(jsonText || '{}')); } catch { j = {}; }
  const list = Array.isArray(j.data) ? j.data : [];
  _renderMissedTasks(list);
  _setMissedCount(j.total_open != null ? j.total_open : list.length);
  _checkMissedAlert();
};

window.onFeedbackQueue = (jsonText, append) => {
    _renderFeedback(jsonText, append === true);
  };

  /** Called by C++ via ExecuteScript when the claimed-task list arrives. */
  window.onFeedbackMy = (jsonText) => {
    _renderMy(jsonText);
  };

  /** C++ -> JS: the server confirmed a claim; start the pending call now. */
  window.onClaimOk = function (kind, id) {
    const p = _pendingDial;
    if (!p || p.kind !== kind || p.id !== Number(id)) return;
    _pendingDial = null;
    clearTimeout(_pendingDialTimer);
    MaxCallBridge.makeCall(p.phone, kind + ':' + p.id);
    _switchTab('tabDial');
  };

  /** C++ -> JS: claim refused (taken / spacing). Re-sync lists, dial nothing. */
  window.onClaimFail = function (kind, id) {
    const p = _pendingDial;
    if (p && p.kind === kind && p.id === Number(id)) {
      _pendingDial = null;
      clearTimeout(_pendingDialTimer);
    }
    _fetchFeedbackQueue(); _fetchFeedbackMy(); _fetchMissedTasks();
  };

  /**
   * Call outcome pushed by C++ when an outgoing call ends.
   * tag identifies the task that started the call ('' for ordinary calls).
   * answered = the SIP leg connected; localHangup = the agent ended it.
   *
   * The PBX answers the SIP leg while the customer's phone is still ringing,
   * so a connected leg is NOT proof that the customer answered. When the leg
   * connected we wait for the CDR-backed call history and decide from it.
   */
  /* Rating-card verification indicator + outcome polling: after a feedback
     call the CDR-backed history decides answered/no-answer; poll it every
     2.5s (20s cap, same worst case as the old single retry) and show
     progress meanwhile instead of a silent wait. */
  let _outcomePoll = null;

  function _showVerifyingCall() {
    let el = document.getElementById('fbVerifyingPill');
    if (!el) {
      el = document.createElement('div');
      el.id = 'fbVerifyingPill';
      el.setAttribute('role', 'status');
      el.className = 'fixed bottom-5 left-1/2 -translate-x-1/2 z-[130] flex items-center gap-2 rounded-full bg-slate-900/90 px-4 py-2 text-sm text-white shadow-lg';
      el.innerHTML = '<span class="inline-block h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-white/30 border-t-white"></span><span>Verifying call…</span>';
      document.body.appendChild(el);
    }
    el.classList.remove('hidden');
  }

  function _hideVerifyingCall() {
    const el = document.getElementById('fbVerifyingPill');
    if (el) el.classList.add('hidden');
    if (_outcomePoll) { clearInterval(_outcomePoll); _outcomePoll = null; }
  }

  window.onCallOutcome = function (tag, number, answered, localHangup) {
    tag = String(tag || '');
    answered = answered === true;
    localHangup = localHangup === true;
    const startedAt = _pendingCallStartedAt || Date.now();
    const dur = _pendingCallStartedAt ? Math.max(0, Math.round((Date.now() - _pendingCallStartedAt) / 1000)) : 0;
    _pendingCallStartedAt = 0;
    if (!tag) return;
    if (!answered) {
      // The SIP leg never connected: certainly no answer.
      _finalizeCallOutcome(tag, number, false, localHangup, dur);
      return;
    }
    _pendingOutcome = { tag: tag, number: String(number || ''), localHangup: localHangup, dur: dur, startedAt: startedAt };
    // The CDR-backed history usually lands within a few seconds of the
    // hangup (native also auto-fetches ~1.5s after the call ends): poll
    // every 2.5s instead of one retry at 12s, same 20s worst-case cap.
    _hideVerifyingCall(); // clear any superseded poll/pill first
    if (tag.indexOf('fb:') === 0) _showVerifyingCall();
    let _polls = 0;
    _outcomePoll = setInterval(function () {
      const p = _pendingOutcome;
      if (!p || p.tag !== tag) { _hideVerifyingCall(); return; }
      if (++_polls > 8) {
        _pendingOutcome = null;
        _hideVerifyingCall();
        _finalizeCallOutcome(tag, number, false, localHangup, dur);
        return;
      }
      try { MaxCallBridge.history(); } catch (e) { /* ignore */ }
    }, 2500);
  };

  /** Apply the (possibly CDR-verified) outcome to its task. */
  function _finalizeCallOutcome(tag, number, answered, localHangup, dur) {
    _hideVerifyingCall();
    if (tag.indexOf('fb:') === 0) {
      const id = Number(tag.slice(3));
      const task = _feedbackTasks.concat(_myTasks).find((x) => Number(x.id) === id)
        || { id: id, phone: String(number || '') };
      if (answered) {
        // Customer really picked up: ask for the rating immediately.
        _openFeedbackDialog(task);
      } else if (!localHangup) {
        // Remote/automatic no-answer counts as one attempt (closes at 3).
        MaxCallBridge.feedbackRespond(id, 'no_answer');
        _switchTab('tabFeedback');
        _switchFeedbackSub('my');
      } else {
        // Agent hung up during ringing: nothing counted, task stays in My.
        _switchTab('tabFeedback');
        _switchFeedbackSub('my');
      }
    } else if (tag.indexOf('mc:') === 0 && !answered) {
      // Missed callback: only a remote/automatic no-answer is an attempt.
      MaxCallBridge.missedAttempt(Number(tag.slice(3)), localHangup ? 0 : 1, dur);
    }
  }

  /** Local epoch ms for a 'YYYY-MM-DD HH:MM' history stamp (Asia/Muscat +04). */
  function _historyMs(s) {
    const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
    if (!m) return NaN;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - 4 * 3600 * 1000;
  }

  /** Resolve a waiting call outcome from the CDR-backed history rows. */
  function _resolvePendingFromHistory(rows) {
    const p = _pendingOutcome;
    if (!p || !Array.isArray(rows) || !rows.length) return;
    const want = String(p.number || '').replace(/\D/g, '');
    if (!want) return;
    let best = null;
    rows.forEach(function (it) {
      if (!it) return;
      const num = String(it.number || '').replace(/\D/g, '');
      if (!num || num.slice(-8) !== want.slice(-8)) return;
      if (String(it.direction || '') !== 'out') return;
      const ms = _historyMs(it.time);
      if (!isNaN(ms) && ms < p.startedAt - 120000) return; // an older call
      if (!best || String(it.time || '') >= String(best.time || '')) best = it;
    });
    if (!best) {
      // Number was rewritten by the dial plan: the latest outgoing call in the
      // window is still this one.
      rows.forEach(function (it) {
        if (!it || String(it.direction || '') !== 'out') return;
        const ms = _historyMs(it.time);
        if (!isNaN(ms) && ms < p.startedAt - 120000) return;
        if (!best || String(it.time || '') >= String(best.time || '')) best = it;
      });
    }
    if (!best) return;
    const status = String(best.status || '');
    const answered = ['outgoing', 'called-back-answered', 'answered', 'answered-by', 'answered-human'].indexOf(status) !== -1;
    _pendingOutcome = null;
    _finalizeCallOutcome(p.tag, p.number, answered, p.localHangup, p.dur);
  }
  window.__resolvePendingFromHistory = _resolvePendingFromHistory;

  window.MaxCallBridge = MaxCallBridge;


/* ---- hidden ### All-day override ---- */
let _allDayOverride = false;
let _callSvgCache = '';
const _LOCK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-4 w-4"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
const _PHONE_CALL_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-4 w-4"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.5 2.1L8 10a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.9.7a2 2 0 0 1 1.7 2Z"/></svg>';

function _openAllDayOverridePanel() {
  const panel = document.getElementById('overridePanel');
  if (panel) { panel.classList.remove('hidden'); panel.classList.add('flex'); }
  _syncOverridePanel();
  _postToNative({ action: 'openAllDayOverride' });
}
function _closeAllDayOverridePanel() {
  const panel = document.getElementById('overridePanel');
  if (panel) { panel.classList.add('hidden'); panel.classList.remove('flex'); }
}
function _syncOverridePanel() {
  const cb = document.getElementById('allDayOverrideToggle');
  if (cb) cb.checked = !!_allDayOverride;
}
function _openOverrideCancelConfirm() {
  const panel = document.getElementById('overrideCancelPanel');
  if (panel) { panel.classList.remove('hidden'); panel.classList.add('flex'); }
}
function _closeOverrideCancelConfirm() {
  const panel = document.getElementById('overrideCancelPanel');
  if (panel) { panel.classList.add('hidden'); panel.classList.remove('flex'); }
}
function _setAllDayOverrideUI(on) {
  _allDayOverride = !!on;
  const btn = document.getElementById('btnCall');
  if (btn) {
    if (!_callSvgCache) _callSvgCache = _PHONE_CALL_SVG;
    btn.classList.toggle('bg-amber-500', _allDayOverride);
    btn.classList.toggle('bg-emerald-500', !_allDayOverride);
    btn.classList.toggle('hover:bg-amber-600', _allDayOverride);
    btn.classList.toggle('hover:bg-emerald-600', !_allDayOverride);
    btn.classList.toggle('shadow-amber-900/20', _allDayOverride);
    btn.classList.toggle('shadow-emerald-900/20', !_allDayOverride);
    btn.classList.toggle('all-day-override', _allDayOverride);
    btn.setAttribute('title', _allDayOverride ? 'All-day override active — click to disable' : 'Call');
    btn.setAttribute('aria-label', _allDayOverride ? 'All-day override active; click to disable' : 'Call');
    btn.innerHTML = _allDayOverride ? _LOCK_SVG : _callSvgCache;
  }
  _syncOverridePanel();
}
function _requestAllDayOverride() { _postToNative({ action: 'refreshAllDayOverride' }); }

window.onAllDayOverride = function (jsonText) {
  let j = {};
  try { j = JSON.parse(String(jsonText || '{}')); } catch { j = {}; }
  const status = document.getElementById('overrideStatus');
  if (j.ok === false) {
    if (status) status.textContent = 'Could not read/update All-day override. ' + (j.error || '');
    return;
  }
  const on = !!j.always_on;
  _setAllDayOverrideUI(on);
  if (status) {
    if (on) status.textContent = j.reason ? ('Active: ' + j.reason + '.') : 'All-day override is enabled.';
    else status.textContent = 'Calls are routed with the current schedule.';
  }
};

document.addEventListener('DOMContentLoaded', () => {
  const panel = document.getElementById('overridePanel');
  const cb = document.getElementById('allDayOverrideToggle');
  document.getElementById('btnOverrideClose')?.addEventListener('click', _closeAllDayOverridePanel);
  panel?.addEventListener('click', (e) => { if (e.target === panel) _closeAllDayOverridePanel(); });
  cb?.addEventListener('change', () => MaxCallBridge.setAllDayOverride(cb.checked));
  document.getElementById('overrideCancelNo')?.addEventListener('click', _closeOverrideCancelConfirm);
  document.getElementById('overrideCancelYes')?.addEventListener('click', () => {
    _closeOverrideCancelConfirm();
    MaxCallBridge.setAllDayOverride(false);
  });
  _requestAllDayOverride();
});
