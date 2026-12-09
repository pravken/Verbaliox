// «Уведомления»: the bell of the top strip (#tb-bell, between «Обработка» and «Импорт», at the same place in both
// interface levels) with the count of what is new, and its drawer at the right edge (#nt-pop) in the look of
// «Обработка» (queue.js). «Новое»: the card of a new version first, then what has not been read; «Ранее»: the rest.
// What is told: a recording transcribed or summarized, a recording that failed («Повторить»), a model installed or
// whose download failed («Повторить»), a new version (the card). The toasts stay as they are: this is the list of
// what happened while nobody looked. Kept in this browser (localStorage): the list and what was read.
// The card of a new version (renderUpdateCards) also stands at the top of Settings → Обновления.
const nt = { open: false, html: '', items: [], updRead: '', seq: 0 };
const NT_STORE = 'verbaliox_notices';
const NT_MAX = 40;
const NT_WORKING = ['queued', 'downloading', 'extracting_audio', 'transcribing', 'diarizing', 'summarizing'];
// What a notification's button may call (its name is kept in the browser's storage)
const NT_ACTS = ['ntOpenMeeting', 'ntRetryMeeting', 'mdRetry'];

function ntLoad() {
  try {
    const d = JSON.parse(localStorage.getItem(NT_STORE) || '{}');
    nt.items = Array.isArray(d.items) ? d.items.filter(x => x && x.id && x.key).slice(0, NT_MAX) : [];
    nt.updRead = String(d.updRead || '');
    nt.seq = nt.items.reduce((a, x) => Math.max(a, Number(String(x.id).split('-')[1]) || 0), 0);
  } catch (e) { nt.items = []; }
}
function ntSave() {
  try { localStorage.setItem(NT_STORE, JSON.stringify({ items: nt.items.slice(0, NT_MAX), updRead: nt.updRead })); } catch (e) {}
}

// A new notification, the newest first. dedupe: the same event told twice in a minute (an event and a reload of the
// list) is told once
function ntAdd(n) {
  const now = Date.now();
  if (n.dedupe && nt.items.some(x => x.dedupe === n.dedupe && now - x.at < 60000)) return null;
  const item = { id: `n-${++nt.seq}`, at: now, read: false, kind: n.kind || 'inf', key: n.key, vars: n.vars || {},
    textKey: n.textKey || '', text: n.text || '', act: n.act && NT_ACTS.includes(n.act.fn) ? n.act : null,
    mid: n.mid ?? null, dedupe: n.dedupe || '' };
  nt.items.unshift(item);
  nt.items.length = Math.min(nt.items.length, NT_MAX);
  ntSave();
  renderNoticeBell();
  renderNoticeDrawer();
  return item;
}

// --- What the app already knows: a recording that changes its state (an event of /api/events, library.js
// handleLiveEvent, or a reload of the list, loadMeetingsList) ---
function ntSeeStatus(m, was) {
  if (!m || !NT_WORKING.includes(was) || was === m.status) return;
  const title = m.title || '';
  if (m.status === 'completed') {
    if (was === 'summarizing') {
      // the analysis ended: «Итоги готовы» once the list says the recording has its summary (the event has not)
      nt.pendingSummary = nt.pendingSummary || new Set();
      nt.pendingSummary.add(m.id);
      if (m.has_summary) ntSummaryDone(m);
      else if (typeof scheduleListReload === 'function') scheduleListReload();
      return;
    }
    ntAdd({ key: 'ntTextReady', vars: { title }, textKey: 'ntTextText', kind: 'ok', mid: m.id, dedupe: `done:${m.id}`,
      act: { fn: 'ntOpenMeeting', args: [m.id], label: 'ntOpen' } });
  } else if (m.status === 'failed') {
    const err = typeof humanError === 'function' ? humanError(m.error_message || '').short : '';
    ntAdd({ key: 'ntFailed', vars: { title }, text: err || m.error_message || '', kind: 'err', mid: m.id, dedupe: `failed:${m.id}`,
      act: { fn: 'ntRetryMeeting', args: [m.id], label: 'ntRetry' } });
  }
}
function ntSummaryDone(m) {
  nt.pendingSummary?.delete(m.id);
  ntAdd({ key: 'ntSummaryReady', vars: { title: m.title || '' }, textKey: 'ntSummaryText', kind: 'ok', mid: m.id, dedupe: `summary:${m.id}`,
    act: { fn: 'ntOpenMeeting', args: [m.id], label: 'ntOpenSummary' } });
}
function ntSeeList(before, after) {
  if (!Array.isArray(before) || !before.length || !Array.isArray(after)) return;
  const old = new Map(before.map(m => [m.id, m.status]));
  for (const m of after) {
    if (nt.pendingSummary?.has(m.id) && m.status === 'completed') {
      if (m.has_summary) ntSummaryDone(m);
      else nt.pendingSummary.delete(m.id);  // the analysis gave no summary: nothing to open
      continue;
    }
    const was = old.get(m.id);
    if (was && was !== m.status) ntSeeStatus(m, was);
  }
}

// --- The actions of a notification ---
function ntAct(id) {
  const item = nt.items.find(x => x.id === id);
  if (!item || !item.act || !NT_ACTS.includes(item.act.fn)) return;
  item.read = true;
  ntSave();
  renderNoticeBell();
  closeNoticeDrawer();
  callPage(item.act.fn, ...(item.act.args || []));
}
function ntItemClick(id) {
  const item = nt.items.find(x => x.id === id);
  if (!item) return;
  // a row of a recording opens it; its action (send again, …) is only its button (found in a review: a click on an old
  // «failed» row sent the recording to be transcribed again, without asking)
  if (item.mid != null) {
    item.read = true;
    ntSave();
    renderNoticeBell();
    closeNoticeDrawer();
    ntOpenMeeting(item.mid);
    return;
  }
  item.read = true;
  ntSave();
  renderNoticeBell();
  renderNoticeDrawer();
}
function ntOpenMeeting(mid) {
  if (typeof openMeeting === 'function') openMeeting(mid);
}
async function ntRetryMeeting(mid) {
  // the recording as it is now (the notice may be old): one that has a text gets the dialog «Распознать заново», as
  // the library's status does (ltStatusDo)
  const cur = await fetch(`/api/meetings/${encodeURIComponent(mid)}`).then(r => r.ok ? r.json() : null).catch(() => null);
  if (cur && (cur.status === 'cleared' || ((cur.segments || []).length && cur.transcript_model))) {
    if (typeof openRecogDialog === 'function') openRecogDialog(mid);
    return;
  }
  const res = await fetch(`/api/meetings/${encodeURIComponent(mid)}/retry`, { method: 'POST' }).catch(() => null);
  if (!res || !res.ok) { showError(res ? serverText((await readJson(res)).detail) : t('errorGeneric')); return; }
  if (typeof loadMeetingsList === 'function') await loadMeetingsList();
  if (typeof loadQueue === 'function') loadQueue().catch(() => {});
}
// One notification read without opening it (asked by the user: only a click on the row, which opens the
// recording, or «Отметить всё прочитанным» did it); it goes under «Ранее», the drawer stays open
function ntMarkRead(id) {
  const item = nt.items.find(x => x.id === id);
  if (!item || item.read) return;
  item.read = true;
  ntSave();
  renderNoticeBell();
  renderNoticeDrawer();
  document.querySelector('#nt-pop .nt-read-all:not(:disabled), #nt-pop .q-close')?.focus();  // the button pressed is gone
}
function ntReadAll() {
  nt.items.forEach(x => { x.read = true; });
  nt.updRead = ntUpdSig();
  ntSave();
  renderNoticeBell();
  renderNoticeDrawer();
}

// --- The card of a new version (app/updater.py through app.js updateState) ---
// ready: downloaded and checked; loading: downloading; new: found, not downloaded (automatic updates off, or failed)
function ntUpdPhase(info) {
  if (!info || !info.available || !info.latest) return '';
  const dl = info.download || {};
  if (info.git_checkout) return 'git';
  if (dl.active) return 'loading';
  if (dl.done && !dl.stale) return 'ready';
  return 'new';
}
function ntUpdSig() {
  const info = typeof updateState === 'object' ? updateState.info : null;
  const ph = ntUpdPhase(info);
  return ph ? `${info.latest.version}:${ph === 'loading' ? 'new' : ph}` : '';
}
function updCardHtml(info) {
  const ph = ntUpdPhase(info);
  if (!ph) return '';
  const v = info.latest.version || '';
  const dl = info.download || {};
  const title = t(ph === 'ready' ? 'updCardReady' : ph === 'loading' ? 'updCardLoading' : 'updCardNew').replace('{v}', () => v);
  const mb = Number(info.latest.zip_size || 0) / 1048576;
  const size = mb ? mdSize(mb) : '';
  // the step running: the download (with its percent), then waiting for the exit or the button
  const on = ph === 'ready' ? 2 : ph === 'loading' ? 0 : -1;
  const labels = [
    [t('updStepDownloaded'), ph === 'loading' ? `${Math.round(dl.progress || 0)}%` : ''],
    [t(info.signature_checked ? 'updStepSigned' : 'updStepSum'), ''],
    [t(info.auto ? 'updStepOnExit' : 'updStepOnClick'), ''],
  ];
  const steps = ph === 'git' ? '' : `<ol class="qd-steps qd-steps3">${labels.map(([label, small], i) => {
    const cls = i < on ? 'done' : i === on ? 'on' : '';
    return `<li class="${cls}"><span class="qd-dot">${cls === 'done' ? '✓' : cls === 'on' ? '<i></i>' : ''}</span>${escapeHtml(label)}${small ? `<small>${escapeHtml(small)}</small>` : ''}</li>`;
  }).join('')}</ol>`;
  const goLabel = ph === 'git' ? t('updateGitBtn') : ph === 'new' ? t('updCardInstall') : t('updCardRestart');
  const go = `<button type="button" class="st-btn st-btn-sm st-btn-go" ${ph === 'loading' ? 'disabled' : 'data-click="installUpdate"'} title="${escapeHtml(ph === 'ready' ? t('updCardRestartTip') : goLabel)}">${escapeHtml(goLabel)}</button>`;
  const notes = `<button type="button" class="st-btn st-btn-sm" data-click="openUpdateDialog">${escapeHtml(t('updCardNotes'))}</button>`;
  return `<div class="vcard" data-phase="${ph}"><div class="vcard-h"><b>${escapeHtml(title)}</b><span class="qd-kind">${escapeHtml(size)}</span></div>`
    + steps
    + (dl.error && ph === 'new' ? `<p class="vcard-err">${escapeHtml(serverText(dl.error))}</p>` : '')
    + `<div class="qd-acts">${go}${notes}</div></div>`;
}
// The card at the top of Settings → Обновления and in the drawer; called by app.js renderUpdateStatus
function renderUpdateCards() {
  const info = typeof updateState === 'object' ? updateState.info : null;
  const slot = document.getElementById('upd-card-set');
  if (slot) {
    const html = updCardHtml(info);
    // compared with the HTML made last, not with the page's own (it writes «disabled» as «disabled=""»): the card was
    // drawn again at every look at the update, its buttons losing focus and hover (found in a review)
    const was = !!slot.dataset.html;
    if (slot.dataset.html !== html) { slot.innerHTML = html; slot.dataset.html = html; }
    slot.classList.toggle('hidden', !html);
    // it comes in with a fade (asked by the user: it appeared at once), only when it was not shown: the card is
    // drawn again with each percent of the download
    if (html && !was) {
      slot.classList.add('vcard-in');
      slot.addEventListener('animationend', () => slot.classList.remove('vcard-in'), { once: true });
    }
  }
  renderNoticeBell();
  renderNoticeDrawer();
}

// --- The bell and the drawer ---
function ntUnread() {
  return nt.items.filter(x => !x.read).length + (ntUpdSig() && ntUpdSig() !== nt.updRead ? 1 : 0);
}
function renderNoticeBell() {
  const btn = document.getElementById('tb-bell');
  if (!btn) return;
  const n = ntUnread();
  const badge = document.getElementById('tb-bell-n');
  const text = n > 99 ? '99+' : String(n);
  if (n && badge.textContent !== text) badge.textContent = text;  // the last count stays on it while it fades out, not «0»
  badge.classList.toggle('hidden', !n);
  const label = n ? t('ntBellTip').replace('{n}', () => n) : t('ntBellNone');
  if (btn.title !== label) { btn.title = label; btn.setAttribute('aria-label', label); }
}
function ntTime(at) {
  const d = new Date(at), now = new Date();
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  if (diff === 0) return d.toLocaleTimeString(state.uiLang === 'en' ? 'en-GB' : 'ru-RU', { hour: '2-digit', minute: '2-digit' });
  if (diff === 1) return t('ntYesterday');
  return d.toLocaleDateString(state.uiLang === 'en' ? 'en-GB' : 'ru-RU', { day: 'numeric', month: 'short' }).replace('.', '');
}
function ntRow(x) {
  const fill = s => String(s).replace(/\{(\w+)\}/g, (all, k) => (x.vars && k in x.vars ? x.vars[k] : all));
  const title = fill(t(x.key));
  const text = x.textKey ? t(x.textKey) : serverText(x.text || '');
  const icon = x.kind === 'err' ? '!' : x.kind === 'ok' ? '✓' : 'i';
  const act = x.act ? `<button type="button" class="nt-act" ${pageCall('click', 'stopThen', [{ $: 'event' }, 'ntAct', x.id])}>${escapeHtml(t(x.act.label || 'ntOpen'))}</button>` : '';
  const link = x.mid != null ? ' nt-link' : '';
  return `<div class="nt${x.read ? '' : ' unread'}${link}" ${pageCall('click', 'ntItemClick', [x.id])} role="button" tabindex="0">`
    + `<span class="nt-ic nt-${escapeHtml(x.kind)}" aria-hidden="true">${icon}</span>`
    + `<span class="nt-b"><b>${escapeHtml(title)}</b>${text ? `<small>${escapeHtml(text)}</small>` : ''}${act}</span>`
    + `<span class="nt-r"><span class="nt-t">${escapeHtml(ntTime(x.at))}</span>${x.read ? '' : `<button type="button" class="nt-seen" `
      + `${pageCall('click', 'stopThen', [{ $: 'event' }, 'ntMarkRead', x.id])} title="${escapeHtml(t('ntMarkRead'))}" aria-label="${escapeHtml(t('ntMarkRead'))}">`
      + `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button>`}</span></div>`;
}
function renderNoticeDrawer() {
  const pop = document.getElementById('nt-pop');
  if (!pop || !nt.open) return;
  const info = typeof updateState === 'object' ? updateState.info : null;
  const card = updCardHtml(info);
  const fresh = nt.items.filter(x => !x.read);
  const old = nt.items.filter(x => x.read).slice(0, 20);
  const unread = ntUnread();
  let html = `<div class="qd-head"><h4 id="nt-pop-title">${escapeHtml(t('ntTitle'))}</h4>`
    // drawn in the state shown before and turned to the new one after (below): it fades in and out, not jumps
    + `<button type="button" class="st-btn st-btn-sm nt-read-all${nt.raOn ? ' is-on' : ''}" data-click="ntReadAll" ${nt.raOn ? '' : 'tabindex="-1" aria-hidden="true"'}>${escapeHtml(t('ntReadAll'))}</button>`
    + `<button type="button" class="q-close" data-click="closeNoticeDrawer" title="${escapeHtml(t('close'))}" aria-label="${escapeHtml(t('close'))}">✕</button></div>`;
  if (card || fresh.length) {
    html += `<div class="qd-sec">${escapeHtml(t('ntNew'))} <span class="qd-dim">${unread}</span></div>`
      + card
      + (fresh.length ? `<div class="qd-list" id="nt-new">${fresh.map(ntRow).join('')}</div>` : '');
  }
  if (old.length) {
    html += `<div class="qd-sec">${escapeHtml(t('ntEarlier'))}</div><div class="qd-list" id="nt-old">${old.map(ntRow).join('')}</div>`;
  }
  if (!card && !nt.items.length) html += `<div class="qd-note qd-empty">${escapeHtml(t('ntEmpty'))}</div>`;
  if (html === nt.html) return ntReadAllShow(pop, !!unread);
  nt.html = html;
  const keep = pop.scrollTop;
  pop.innerHTML = html;
  pop.scrollTop = keep;
  ntReadAllShow(pop, !!unread);
}
// «Отметить всё прочитанным» only while something is new: shown and hidden with a fade (styles.css .nt-read-all)
function ntReadAllShow(pop, on) {
  const b = pop.querySelector('.nt-read-all');
  if (!b || b.classList.contains('is-on') === on) { nt.raOn = on; return; }
  nt.raOn = on;
  void b.offsetWidth;  // the state drawn first is laid out, so the change runs as a transition
  b.classList.toggle('is-on', on);
  if (on) { b.removeAttribute('tabindex'); b.removeAttribute('aria-hidden'); }
  else { b.setAttribute('tabindex', '-1'); b.setAttribute('aria-hidden', 'true'); if (document.activeElement === b) pop.querySelector('.q-close')?.focus(); }
}

function openNoticeDrawer() {
  const pop = document.getElementById('nt-pop');
  if (!pop) return;
  if (nt.open) { renderNoticeDrawer(); return; }
  closeOtherDrawers('nt-pop');
  if (typeof closeLoadPop === 'function') closeLoadPop();
  nt.open = true;
  nt.html = '';
  nt.raOn = ntUnread() > 0;  // opened: in its place at once, no fade
  pop.classList.remove('hidden');
  document.getElementById('tb-bell')?.setAttribute('aria-expanded', 'true');
  placeDrawer(pop);
  renderNoticeDrawer();
}
function closeNoticeDrawer() {
  if (!nt.open) return;
  nt.open = false;
  document.getElementById('nt-pop')?.classList.add('hidden');
  document.getElementById('tb-bell')?.setAttribute('aria-expanded', 'false');
}
function toggleNoticeDrawer() {
  if (nt.open) closeNoticeDrawer();
  else openNoticeDrawer();
}

ntLoad();
document.addEventListener('DOMContentLoaded', renderNoticeBell);
// another window of the program read or got notifications: the same list here
window.addEventListener('storage', e => { if (e.key === NT_STORE) { ntLoad(); renderNoticeBell(); renderNoticeDrawer(); } });
document.addEventListener('pointerdown', e => {
  if (nt.open && !e.target.closest('#nt-pop, #tb-bell, .modal-backdrop, #upd-dlg')) closeNoticeDrawer();
});
window.addEventListener('resize', () => { if (nt.open) placeDrawer(document.getElementById('nt-pop')); });
