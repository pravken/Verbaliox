// Verbaliox page script, part 4 of 9: Library: the list, live updates, the queue, app views, the assistant, folders, views and sorting, dropped files.
// The parts are classic scripts sharing one global scope, loaded in order by index.html.

// --- Meetings List, Global Search & Sidebar ---
// opts.poll: a background check. It sends the list's ETag back and an unchanged library answers 304
// with no body: 3000 recordings are megabytes of JSON to parse and draw again for nothing
async function loadMeetingsList(opts = {}) {
  const ask = opts.poll && live.listEtag ? { headers: { 'If-None-Match': live.listEtag }, cache: 'no-store' } : {};
  const before = opts.poll ? JSON.stringify([state.folders, state.features]) : '';
  const [res] = await Promise.all([fetch('/api/meetings', ask), loadFolders(), loadFeatures()]);
  if (res.status === 304) {
    // the recordings are the same; a folder or a feature may have changed beside them
    if (before !== JSON.stringify([state.folders, state.features]) && !state.globalSearchQuery) renderMeetingsSidebar();
    return;
  }
  const list = await readJson(res);
  if (res.ok && Array.isArray(list)) live.listEtag = res.headers.get('ETag') || '';
  if (!res.ok || !Array.isArray(list)) return;  // the list shown stays (a lost session reloads the page)
  if (typeof ntSeeList === 'function') ntSeeList(state.meetings, list);  // a recording done or failed: «Уведомления»
  state.meetings = list;
  onLibraryChanged();
  // The empty editor points to the list on the left when there is something in it
  document.getElementById('workspace-empty-pick')?.classList.toggle('hidden', !list.length);
  if (!state.globalSearchQuery) {
    renderMeetingsSidebar();
  } else if (typeof rerunGlobalSearch === 'function') {
    rerunGlobalSearch();  // deleted or renamed recordings must not stay in the results
  }
  if (state.appView === 'ask') renderAskScope();

  if (state.activeMeeting) {
    const updated = state.meetings.find(m => m.id === state.activeMeeting.id);
    if (updated && updated.title !== state.activeMeeting.title) {
      // Renamed elsewhere (e.g. a title made from the content after processing)
      state.activeMeeting.title = updated.title;
      const input = document.getElementById('meeting-title-input');
      if (document.activeElement !== input) input.value = updated.title;
    }
    // another recording being opened by a click: this refresh must not take its place
    if (updated && updated.status !== state.activeMeeting.status && (state.pendingMeetingId == null || state.pendingMeetingId === updated.id)) {
      // Segments and speakers only change when a processing stage finishes
      const finished = updated.status === 'completed';
      // a recording opened while its tracks were mixed had no file: its player is loaded now it has one
      await selectMeeting(updated.id, state.activeMeeting.status === 'mixing');
      if (finished) buildPlayerWaveformEnvelope(state.activeMeeting);
      mfuTasksIfDue();
    } else if (updated && ['progress', 'stage_text', 'mix_wait', 'mix_why', 'mix_deleting'].some(f => updated[f] !== state.activeMeeting[f])) {
      for (const f of ['progress', 'stage_text', 'mix_wait', 'mix_why', 'mix_deleting']) state.activeMeeting[f] = updated[f];
      updateProcessingBanner(state.activeMeeting);
    }
  }
  if (state.activeMeeting) {
    syncAnalysisMark();  // the analysis after the transcription started or ended
  } else if (state.meetings.length > 0) {
    // The top row as the list is sorted (not the newest id), scrolled into view
    const first = libVisibleIds()[0] ?? state.meetings[0].id;
    await selectMeeting(first, true);
    document.querySelector(`#meetings-list [data-mid="${first}"]`)?.scrollIntoView({ block: 'nearest' });
  }
}

// --- Live updates ---
// The server pushes progress over Server-Sent Events (/api/events). Polling stays as a safety
// net: every 5 min while the stream is connected (the events carry the changes), at the old 2 s / 8 s
// cadence when it is not, never while the window is hidden.
const live = { connected: false, greeted: false, reloadTimer: null, renderQueued: false, listEtag: '', polledAt: 0 };
const LIVE_PROGRESS_FIELDS = ['status', 'progress', 'stage_text', 'error_message', 'duration', 'asr_now', 'mix_wait', 'mix_why', 'mix_deleting'];
// the fields no sort, group or filter of the list reads: a change of only these redraws one row
const LIVE_ROW_FIELDS = ['progress', 'stage_text', 'asr_now', 'mix_wait', 'mix_why', 'mix_deleting'];

function startLiveUpdates() {
  if (!window.EventSource) return;
  const es = new EventSource('/api/events');
  es.onopen = () => {
    live.connected = true;
    // An event sent while the stream was reconnecting is lost: a call that ended meanwhile must
    // still stop its recording
    if (state.callRecording) {
      fetch('/api/calls/status').then(r => r.json()).then(st => {
        if (state.callRecording && st && st.active !== state.callRecording) {
          handleCallEvent({ state: 'ended', app: state.callRecording });
        }
      }).catch(() => {});
    }
  };
  // EventSource reconnects by itself (server sends retry: 3000)
  es.onerror = () => { live.connected = false; };
  es.onmessage = (e) => {
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    handleLiveEvent(ev);
  };
}

function scheduleListReload() {
  clearTimeout(live.reloadTimer);
  live.reloadTimer = setTimeout(() => loadMeetingsList().catch(console.error), 150);
}

// rowId: only that recording's progress changed (LIVE_ROW_FIELDS), which neither moves it nor changes its
// group: its row alone is drawn again, not the sorted and grouped list of every recording
function scheduleSidebarRender(rowId) {
  if (rowId == null) live.renderAll = true;
  else {
    live.renderRows = live.renderRows || new Set();
    live.renderRows.add(rowId);
  }
  if (live.renderQueued) return;
  live.renderQueued = true;
  requestAnimationFrame(() => {
    live.renderQueued = false;
    const all = live.renderAll, rows = live.renderRows;
    live.renderAll = false;
    live.renderRows = null;
    if (!state.globalSearchQuery) {
      if (all || !rows) renderMeetingsSidebar();
      else for (const id of rows) if (!renderSidebarRow(id)) { renderMeetingsSidebar(); break; }
    }
    if (state.appView === 'libtable' && typeof renderLibTableLive === 'function') renderLibTableLive(all || !rows ? null : rows);
  });
}

// --- Processing time: elapsed and a rough estimate of the remaining time ---
function formatDurationShort(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

// Stages of a job run at very different speeds (e.g. translation vs. speech synthesis), so the
// remaining time is estimated from the progress rate of the last few minutes, not since the start.
// The rate needs a few points of progress in the window: one point (86 → 87 %) over a long step made the
// estimate grow with every second of the step, «≈ ещё 1 мин» became «≈ 41 мин» in 4 minutes (reported by
// the user, the merge of the versions); with less, the rate since the start of the job is used
const _progressHistory = {};
const ETA_WINDOW_SEC = 240;
const ETA_MIN_POINTS = 3;

function jobTiming(q, pct) {
  // on «Пауза» the job running stands still (app/transcriber._hold_if_paused): no time left to tell
  if (!q || !q.started_at || (typeof state !== 'undefined' && state.queuePaused)) return null;
  const now = Date.now() / 1000;
  const elapsed = Math.max(0, now - q.started_at);
  let hist = _progressHistory[q.id];
  if (!hist || hist.started !== q.started_at) hist = _progressHistory[q.id] = { started: q.started_at, samples: [] };
  const samples = hist.samples;
  if (!samples.length || samples[samples.length - 1].p !== pct) samples.push({ t: now, p: pct });
  while (samples.length > 2 && now - samples[1].t > ETA_WINDOW_SEC) samples.shift();

  let remaining = null;
  const first = samples[0];
  const span = now - first.t;  // includes time without progress, so a stall raises the estimate
  if (samples.length >= 2 && pct - first.p >= ETA_MIN_POINTS && span >= 30 && pct < 100) {
    remaining = (100 - pct) * span / (pct - first.p);
  } else if (pct >= 5 && pct < 100 && elapsed >= 10) {
    remaining = elapsed * (100 - pct) / pct;
  }
  return { elapsed, remaining };
}

function formatTiming(timing) {
  if (!timing) return '';
  let text = formatDurationShort(timing.elapsed);
  if (timing.remaining != null) {
    const mins = Math.round(timing.remaining / 60);
    text += ' · ' + (mins < 1 ? t('etaUnderMinute') : t('etaMinutes').replace('{n}', () => mins));
  }
  return text;
}

// Re-render the elapsed time every second while something is running
setInterval(() => {
  if (document.hidden || !(state.queue || []).some(q => q.state === 'running')) return;
  renderQueuePanel();
  if (typeof renderQueueChip === 'function') { renderQueueChip(); renderQueueDrawer(); }  // «Обработка» (queue.js)
  if (state.activeMeeting) updateProcessingBanner(state.activeMeeting);
}, 1000);

// --- Processing queue panel ---
function scheduleQueueReload() {
  clearTimeout(live.queueTimer);
  live.queueTimer = setTimeout(() => loadQueue().catch(console.error), 120);
}

// Asked from many places (a poll, the pause's end, an action): only the newest answer is taken. An older one that came
// later put back what was true before (the window said «Идёт встреча» in the pause after it; found by a CI run)
let _queueAsk = 0;
async function loadQueue() {
  const ask = ++_queueAsk;
  const [res, paused] = await Promise.all([fetch('/api/queue'),
    fetch('/api/queue/paused').then(r => (r.ok ? r.json() : null)).catch(() => null)]);
  if (!res.ok || ask !== _queueAsk) return;
  const queue = await readJson(res);
  if (ask !== _queueAsk) return;
  state.queue = queue;
  if (paused) {
    state.queuePaused = !!paused.paused;
    state.queueMeeting = !!paused.meeting;
    // a meeting goes on, or the pause after it: its end counted on this clock (the window counts down to it)
    const h = paused.hold || {};
    state.queueHold = { kind: h.kind || '', end: h.kind === 'pause' ? Date.now() + Math.max(0, Number(h.left) || 0) * 1000 : 0 };
    // «Фоновая обработка»: {kind: "idle"|"schedule", from: "HH:MM"} while the automatic jobs wait (app/queue_window.py)
    state.queueWindow = paused.window && paused.window.kind ? { kind: paused.window.kind, from: paused.window.from || '' } : null;
    holdTick();
  }
  renderQueuePanel();
  renderStatusbar();
}

async function toggleQueuePause() {
  const res = await fetch('/api/queue/pause', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paused: !state.queuePaused }) }).catch(() => null);
  if (!res || !res.ok) {
    showError(t('errorGeneric'));
    // the switch in the drawer goes back (its HTML is the same as before the click: not drawn again otherwise)
    if (typeof qd !== 'undefined') qd.html = '';
    renderQueuePanel();
    renderStatusbar();  // the drawer too (renderQueuePanel draws only the side panel: a review)
    return;
  }
  _queueAsk++;  // an ask of the queue begun before the click would put the old state back when it answers
  state.queuePaused = !!(await res.json()).paused;
  renderQueuePanel();
  renderStatusbar();
}

async function cancelWholeQueue() {
  const n = (state.queue || []).length;
  if (!n) return;
  if (!await confirmDialog(t('queueCancelAllTitle'), t('queueCancelAllText').replace('{n}', () => n), t('queueCancelAllOk'))) return;
  const res = await fetch('/api/queue/cancel-all', { method: 'POST' }).catch(() => null);
  if (!res || !res.ok) { showError(t('errorGeneric')); return; }
  if (typeof queueCancelled === 'function') queueCancelled();  // the queue ends without «Готово»
  showToast(t('uiCancelling'));
  await loadMeetingsList().catch(() => {});
  loadQueue();
}

const QUEUE_WHAT = { analysis: 'queueKindSection', tasks: 'queueKindTasks', title: 'queueKindTitle', check: 'queueKindCheck' };
function queueKindLabel(q) {
  const lang = (q.lang || '').toUpperCase();
  if (q.kind === 'dub') return `${t('queueKindDub')} → ${lang}`;
  if (q.kind === 'translate') return `${t('queueKindTranslate')} → ${lang}`;
  if (q.kind === 'burn_subs') return `${t('queueKindBurnSubs')} (${lang})`;
  if (q.kind === 'cut') return t('queueKindCut');
  // a section, the tasks, a title or a check made by hand (app/transcriber.run_section_job): what it makes
  if (q.kind === 'analysis' && QUEUE_WHAT[q.what]) return t(QUEUE_WHAT[q.what]);
  if (q.kind === 'analysis') return t(q.follows ? 'queueKindAnalysisNext' : 'queueKindAnalysis');  // after its transcription
  if (q.kind === 'complete') return t('queueKindComplete');
  return t('queueKindTranscribe');
}

function renderQueuePanel() {
  const panel = document.getElementById('queue-panel');
  if (!panel || !sidebarShown()) return;
  const items = state.queue || [];
  panel.classList.toggle('hidden', items.length === 0);
  document.getElementById('queue-count').textContent = items.length ? `(${items.length})` : '';
  // «Пауза» / «Продолжить» and «Отменить все»: the whole queue at once
  const paused = !!state.queuePaused;
  const pauseBtn = document.getElementById('queue-pause-btn');
  if (pauseBtn) {
    const label = t(paused ? 'queueResume' : 'queuePause');
    pauseBtn.innerHTML = (paused
      ? '<svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l13-7.5z"/></svg>'
      : '<svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="4" width="5" height="16" rx="1"/><rect x="14" y="4" width="5" height="16" rx="1"/></svg>')
      + `<span>${escapeHtml(label)}</span>`;
    pauseBtn.title = t(paused ? 'queueResumeTip' : 'queuePauseTip');
    pauseBtn.classList.toggle('q-tool-on', paused);
  }
  document.getElementById('queue-list').innerHTML = items.map(q => {
    // Live progress comes from SSE updates of the library list
    const m = state.meetings.find(x => x.id === q.id) || {};
    const running = q.state === 'running';
    const pct = running ? (m.progress ?? q.progress ?? 0) : 0;
    const detail = q.cancelling
      ? t('queueCancelling')
      : running ? serverText(m.stage_text || q.stage_text || '')
      : q.follows ? t('queueAfterTranscribe')
      : paused ? t('queuePausedItem')
      : holdItemText(q, 'queueMeetingItem') || t('queueWaiting').replace('{n}', () => q.position);
    const timing = running && !q.cancelling ? formatTiming(jobTiming(q, pct)) : '';
    const cancel = queueCancelCall(q);
    return `
      <div data-click="openMeeting" data-click-args='[${q.id}, true]' tabindex="0" role="button" title="${escapeHtml(detail)}"
        class="group px-2 py-1.5 rounded-md cursor-pointer hover:bg-white/5 ${running ? 'bg-apple-blue/10' : ''}">
        <div class="flex items-center justify-between gap-2">
          <span class="flex items-center gap-1.5 min-w-0">
            ${running && !q.cancelling && !paused ? '<span class="live-dot"></span>' : ''}
            <span class="text-[12px] font-medium text-white truncate">${escapeHtml(q.title)}</span>
          </span>
          <button ${pageCall('click', 'stopThen', [{ $: 'event' }, cancel.fn, Number(q.id) || 0])} title="${escapeHtml(cancel.tip)}"
            class="shrink-0 text-apple-tertiary hover:text-apple-red opacity-80 group-hover:opacity-100 transition ${q.cancelling ? 'hidden' : ''}">${SVG_ICONS.closeX}</button>
        </div>
        <div class="flex items-center justify-between gap-2 text-[11px] mt-0.5">
          <span class="${q.kind === 'transcribe' ? 'text-apple-secondary' : 'text-apple-amber'} shrink-0">${escapeHtml(queueKindLabel(q))}</span>
          <span class="text-apple-tertiary truncate font-mono">${running && !q.cancelling ? `${escapeHtml(timing)}${timing ? ' · ' : ''}${pct}%` : escapeHtml(detail)}</span>
        </div>
        ${running ? `<div class="w-full h-1 bg-white/10 rounded-full overflow-hidden mt-1"><div class="h-full bg-apple-blue progress-live transition-all duration-300" style="width:${Math.max(3, pct)}%"></div></div>` : ''}
      </div>`;
  }).join('');
}

function handleLiveEvent(ev) {
  if (ev.type === 'hello') {
    // After a reconnect (e.g. server restart) changes may have been missed
    if (live.greeted) scheduleListReload();
    live.greeted = true;
    return;
  }
  if (ev.type === 'list') { scheduleListReload(); return; }
  if (ev.type === 'queue') { scheduleQueueReload(); scheduleVramRefresh(800); return; }
  if (ev.type === 'exported') { onExportedEvent(ev); scheduleListReload(); return; }
  if (ev.type === 'call') { handleCallEvent(ev); return; }
  if (ev.type === 'economy') { onEconomyEvent(ev); return; }
  if (ev.type === 'work_mode') { wmLoad(); return; }  // the mode in force or a mode changed (static/js/modes.js)
  if (ev.type === 'ask_stage') { assistantStageEvent(ev); return; }  // the stages of an answer (static/js/assistant.js)
  // Text recognized so far, while the recording is still being transcribed
  if (ev.type === 'segments') {
    if (state.activeMeeting && state.activeMeeting.id === ev.id) selectMeeting(ev.id, false);
    return;
  }
  if (ev.type !== 'progress') return;

  const m = state.meetings.find(x => x.id === ev.id);
  if (!m) { scheduleListReload(); return; }
  const changed = LIVE_PROGRESS_FIELDS.filter(f => f in ev && m[f] !== ev[f]);
  const was = m.status;
  for (const f of changed) m[f] = ev[f];
  if (was !== m.status && typeof ntSeeStatus === 'function') ntSeeStatus(m, was);  // «Уведомления» (notices.js)
  if ((state.queue || []).some(q => q.id === ev.id)) {
    renderQueuePanel();
    if (typeof renderQueueChip === 'function') { renderQueueChip(); renderQueueDrawer(); }
  }
  if (changed.length) scheduleSidebarRender(changed.every(f => LIVE_ROW_FIELDS.includes(f)) ? ev.id : undefined);

  const active = state.activeMeeting;
  if (!active || active.id !== ev.id) return;
  if (ev.status && ev.status !== active.status) {
    // another recording being opened by a click: this refresh must not take its place
    if (state.pendingMeetingId != null && state.pendingMeetingId !== ev.id) return;
    // Segments and speakers only change when a processing stage finishes
    selectMeeting(ev.id, active.status === 'mixing').then(() => {
      if (ev.status === 'completed') buildPlayerWaveformEnvelope(state.activeMeeting);
      mfuTasksIfDue();
    });
  } else {
    for (const f of ['progress', 'stage_text', 'mix_wait', 'mix_why', 'mix_deleting']) active[f] = m[f];
    updateProcessingBanner(active);
    if (active.asr_now !== m.asr_now) { active.asr_now = m.asr_now; renderTxModelBar(); }
  }
}

async function pollMeetingsLoop() {
  const busy = state.meetings.some(m => !DONE_STATUSES.includes(m.status));
  // Live updates come by events; the poll is the fallback. A hidden window (tray) does not ask at all
  // and catches up when it is shown again (app.js visibilitychange). A short tick, so a lost event
  // stream falls back to the fast cadence at once
  const every = live.connected ? 300000 : (busy ? 2000 : 8000);
  if ((!document.hidden || !live.polledAt) && Date.now() - live.polledAt >= every) {
    live.polledAt = Date.now();
    try {
      await loadMeetingsList({ poll: true });
      await loadQueue();
    } catch (e) {
      console.error(e);
    }
  }
  setTimeout(pollMeetingsLoop, 2000);
}

async function handleGlobalSidebarSearch(rawVal) {
  const q = (rawVal || '').trim();
  state.globalSearchQuery = q;
  clearTimeout(window._globalSearchDebounce);  // also when cleared: a pending search must not come back
  if (!q) {
    state.globalSearchResults = null;
    renderMeetingsSidebar();
    return;
  }
  window._globalSearchDebounce = setTimeout(() => runGlobalSearch(q), 180);
}

async function runGlobalSearch(q) {
  const res = await fetch(`/api/meetings/search?q=${encodeURIComponent(q)}`);
  const data = await readJson(res);
  if (q !== state.globalSearchQuery) return;  // an older search answered late
  state.globalSearchResults = Array.isArray(data) ? data : [];
  renderMeetingsSidebar();
}

function rerunGlobalSearch() {
  if (state.globalSearchQuery) runGlobalSearch(state.globalSearchQuery);
}

// The views of the main area (library, studio, questions…) and switchAppView: static/js/shell.js

// --- Questions: about one recording, a folder (with its subfolders) or the whole library ---
const SVG_SPARK = '<svg class="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.75" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z"/></svg>';
state.askScope = { type: 'all' };
const askThread = [];
let _askSeq = 0;
// The id of a question, a digest or a brief in the assistant: unique across the saved conversations
// (they outlive the page), so a source link or «Спросить снова» finds its own item
function newAskItemId() { return Date.now() * 1000 + (++_askSeq % 1000); }

function folderById(id) {
  return (state.folders || []).find(f => f.id === id) || null;
}

function folderName(f) {
  if (!f) return '';
  return f.system_key ? t(`folderSystem_${f.system_key}`) : f.name;
}

// Ids of a folder and all folders inside it
function folderSubtreeIds(id) {
  const out = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of state.folders || []) {
      if (f.parent_id != null && out.has(f.parent_id) && !out.has(f.id)) { out.add(f.id); grew = true; }
    }
  }
  return out;
}

function meetingsInFolderTree(id) {
  const ids = folderSubtreeIds(id);
  return state.meetings.filter(m => ids.has(m.folder_id));
}

function askScopeValid(scope) {
  if (scope.type === 'folder') return !!folderById(scope.id);
  if (scope.type === 'person') return !!personByName(scope.name);
  if (scope.type === 'series') return (state.series || []).some(s => s.id === scope.id);
  if (scope.type === 'meeting') return state.meetings.some(m => m.id === scope.id);
  if (scope.type === 'feature') return !!featureById(scope.id);
  return true;
}

function askScopeLabel(scope) {
  if (scope.type === 'folder') {
    const f = folderById(scope.id);
    return `${t('askScopeFolder')}: ${folderName(f)} · ${t('askRecordingsCount').replace('{n}', () => meetingsInFolderTree(scope.id).length)}`;
  }
  if (scope.type === 'meeting') {
    const m = state.meetings.find(x => x.id === scope.id);
    return `${t('askScopeMeeting')}: ${m ? m.title : ''}`;
  }
  if (scope.type === 'series') {
    const s = (state.series || []).find(x => x.id === scope.id);
    return `${t('askScopeSeries')}: ${s ? s.name : ''} · ${t('askRecordingsCount').replace('{n}', () => s ? s.count : 0)}`;
  }
  if (scope.type === 'feature') {
    const f = featureById(scope.id);
    return `${t('ftDictTitle')}: ${f ? f.name : ''} · ${t('askRecordingsCount').replace('{n}', () => state.meetings.filter(m => (m.features || []).includes(scope.id)).length)}`;
  }
  if (scope.type === 'person') {
    const p = personByName(scope.name);
    return `${t('askScopePerson').replace('{name}', () => scope.name)} · ${t('askRecordingsCount').replace('{n}', () => p ? p.recordings.length : 0)}`;
  }
  return `${t('askScopeAll')} · ${t('askRecordingsCount').replace('{n}', () => state.meetings.length)}`;
}

// --- People: everyone named in the library, and the recordings they speak in ---
state.people = [];

function personByName(name) {
  return (state.people || []).find(p => p.name.toLowerCase() === String(name || '').toLowerCase()) || null;
}

async function loadPeople() {
  [state.people] = await Promise.all([fetch('/api/people').then(r => r.ok ? r.json() : []).catch(() => []), loadSeries()]);
  if (state.appView === 'ask') renderAskScope();
}

function askScopePayload(scope) {
  if (scope.type === 'folder') return { folder_id: scope.id };
  if (scope.type === 'person') return { meeting_ids: (personByName(scope.name) || { recordings: [] }).recordings.map(r => r.meeting_id) };
  if (scope.type === 'series') return { meeting_ids: state.meetings.filter(m => m.series_id === scope.id).map(m => m.id) };
  if (scope.type === 'meeting') return { meeting_ids: [scope.id] };
  if (scope.type === 'feature') return { meeting_ids: state.meetings.filter(m => (m.features || []).includes(scope.id)).map(m => m.id) };
  return {};
}

// --- Digest: one summary of a folder or a period, shown in the thread like an answer ---
function openDigestMenu(e) {
  e.stopPropagation();
  document.getElementById('digest-menu')?.remove();
  const scope = state.askScope;
  const menu = document.createElement('div');
  menu.id = 'digest-menu';
  menu.className = 'fixed w-56 macos-menu z-50';
  const where = scope.type === 'folder' ? t('digestScopeFolder') : t('digestScopeAll');
  // Before the next meeting of a series, or with a person
  const brief = scope.type === 'series' || scope.type === 'person'
    ? `<button class="macos-menu-item" data-brief="1"><span>${escapeHtml(t('briefBtn'))}</span></button><div class="my-1 h-px bg-white/10"></div>` : '';
  menu.innerHTML = brief + `<div class="px-2.5 py-1 text-[11px] text-apple-tertiary">${escapeHtml(where)}</div>`
    + [[7, t('digestWeek')], [30, t('digestMonth')], [0, t('digestEverything')]]
      .map(([d, label]) => `<button class="macos-menu-item" data-days="${d}"><span>${escapeHtml(label)}</span></button>`).join('');
  menu.addEventListener('click', (ev) => {
    if (ev.target.closest('button[data-brief]')) { ev.stopPropagation(); menu.remove(); makeBrief(); return; }
    const b = ev.target.closest('button[data-days]');
    ev.stopPropagation();
    if (!b) return;
    menu.remove();
    makeDigest(Number(b.dataset.days) || null);
  });
  document.body.appendChild(menu);
  const r = e.currentTarget.getBoundingClientRect();
  menu.style.left = `${Math.min(zpx(r.left), viewW() - 232)}px`;
  menu.style.top = `${zpx(r.bottom) + 4}px`;
}

document.addEventListener('click', () => document.getElementById('digest-menu')?.remove());

// A brief or a digest needs the analysis model: without one the bar «модель не установлена» says so, and no
// request is sent (it was answered by «503» in the console)
function askNeedsModel() {
  if (typeof assistantModelOff !== 'function' || !assistantModelOff(currentChat()?.model || '')) return false;
  flashNoAiBanner(state.appView === 'ask' ? 'as-noai' : '');
  return true;
}

// A brief or a digest answered: shown, and kept with its conversation (it was lost on a reload: the save waited
// for the item to come through askThread again, which it never does once it is in the conversation)
function askItemDone(item) {
  renderAskThread();
  if (item.status === 'done' && !item._saved && typeof assistantSaveSoon === 'function') { item._saved = true; assistantSaveSoon(); }
}

async function makeBrief() {
  if (askNeedsModel()) return;
  const scope = { ...state.askScope };
  const item = { id: newAskItemId(), question: t('briefBtn'), scopeLabel: askScopeLabel(scope), status: 'pending', data: null, error: '' };
  askThread.unshift(item);
  renderAskThread();
  try {
    const res = await fetch('/api/library/brief', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ series_id: scope.type === 'series' ? scope.id : null, person: scope.type === 'person' ? scope.name : null,
        lang: state.uiLang === 'en' ? 'en' : 'ru' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || t('errorGeneric'));
    item.data = data;
    item.status = 'done';
    item.doneAt = new Date().toISOString();
  } catch (e) {
    item.error = e.message;
    item.status = 'error';
  }
  askItemDone(item);
}

async function makeDigest(days) {
  if (askNeedsModel()) return;
  const scope = state.askScope.type === 'folder' ? { ...state.askScope } : { type: 'all' };
  const period = days === 7 ? t('digestWeek') : days === 30 ? t('digestMonth') : t('digestEverything');
  const item = { id: newAskItemId(), question: `${t('digestBtn')} · ${period}`, scopeLabel: askScopeLabel(scope), status: 'pending', data: null, error: '' };
  askThread.unshift(item);
  renderAskThread();
  try {
    const res = await fetch('/api/library/digest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder_id: scope.type === 'folder' ? scope.id : null, days: days || null, lang: state.uiLang === 'en' ? 'en' : 'ru' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || t('errorGeneric'));
    item.data = data;
    item.status = 'done';
    item.doneAt = new Date().toISOString();
  } catch (e) {
    item.error = e.message;
    item.status = 'error';
  }
  askItemDone(item);
}

// The citations of an answer: [2], [1, 3] and the ranges [1-3] / [11–12] / [2, 4-5] the models also write (read as
// cited_numbers in app/library_qa.py does)
const CITE_GROUP = /\[(\d{1,3}(?:\s*[-–—]\s*\d{1,3})?(?:\s*[,;]\s*\d{1,3}(?:\s*[-–—]\s*\d{1,3})?)*)\]/g;
function citeGroupNumbers(group) {
  const out = [];
  for (const part of String(group).split(/\s*[,;]\s*/)) {
    const ends = part.split(/\s*[-–—]\s*/).filter(Boolean).map(Number);
    if (ends.length === 2 && ends[1] > ends[0] && ends[1] - ends[0] <= 60) for (let n = ends[0]; n <= ends[1]; n++) out.push(n);
    else out.push(...ends);
  }
  return out;
}
function citedNumbers(text) {
  return new Set([...String(text || '').matchAll(CITE_GROUP)].flatMap(m => citeGroupNumbers(m[1])));
}

// "[2]" in an answer becomes a button to its source, "[1-3]" a button for each of them. Text nodes are rewritten, never
// the sanitized HTML string: a [2] inside a link title or an image's alt text stays text there
function linkifyCitations(root, byN, itemId) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    const n = walker.currentNode;
    if (/\[\d{1,3}/.test(n.nodeValue) && !n.parentElement.closest('button, a, code')) nodes.push(n);
  }
  for (const node of nodes) {
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of node.nodeValue.matchAll(CITE_GROUP)) {
      const nums = [...new Set(citeGroupNumbers(m[1]))].filter(n => byN[n]);
      if (!nums.length) continue;  // a group naming no source stays text
      frag.append(node.nodeValue.slice(last, m.index));
      for (const n of nums) {
        const src = byN[n];
        const b = document.createElement('button');
        b.className = 'lib-cite';
        b.textContent = String(n);
        b.title = src.whole ? src.title : `${src.title} · ${formatTime(src.start)}`;
        b.addEventListener('click', () => openLibrarySource(itemId, n));
        frag.append(b);
      }
      last = m.index + m[0].length;
    }
    if (!last) continue;
    frag.append(node.nodeValue.slice(last));
    node.replaceWith(frag);
  }
}

// A click in the library list: the recording opens in the library, whatever part of the app is shown
function openMeeting(id) {
  if (state.appView !== 'library') switchAppView('library');
  return selectMeeting(id, true);
}

async function selectMeetingAndSeek(meetingId, startSec) {
  await selectMeeting(meetingId, true);
  switchWorkspaceTab('transcript');
  // The moment is shown as soon as the media can seek, not after a delay that showed the start first
  const p = document.getElementById('media-player');
  if (!p || p.readyState >= 1) seekPlayer(startSec);
  else p.addEventListener('loadedmetadata', () => seekPlayer(startSec), { once: true });
}

// --- Library: recordings in folders, sorted by dragging ---
const ICON_LIBRARY = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.75" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M3.75 6A2.25 2.25 0 016 3.75h2.25A2.25 2.25 0 0110.5 6v2.25a2.25 2.25 0 01-2.25 2.25H6a2.25 2.25 0 01-2.25-2.25V6zM3.75 15.75A2.25 2.25 0 016 13.5h2.25a2.25 2.25 0 012.25 2.25V18a2.25 2.25 0 01-2.25 2.25H6A2.25 2.25 0 013.75 18v-2.25zM13.5 6a2.25 2.25 0 012.25-2.25H18A2.25 2.25 0 0120.25 6v2.25A2.25 2.25 0 0118 10.5h-2.25a2.25 2.25 0 01-2.25-2.25V6zM13.5 15.75a2.25 2.25 0 012.25-2.25H18a2.25 2.25 0 012.25 2.25V18A2.25 2.25 0 0118 20.25h-2.25A2.25 2.25 0 0113.5 18v-2.25z"/></svg>';
const ICON_FILE = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.75" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"/></svg>';
const ICON_FOLDER = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.75" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z"/></svg>';
const ICON_MIC = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.75" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 18.75a6 6 0 006-6v-1.5m-6 7.5a6 6 0 01-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 01-3-3V4.5a3 3 0 116 0v8.25a3 3 0 01-3 3z"/></svg>';
const ICON_IMPORT = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.75" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3"/></svg>';
const ICON_DICTATION = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.75" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M7.5 8.25h9m-9 3H12m-9.75 1.51c0 1.6 1.123 2.994 2.707 3.227 1.129.166 2.27.293 3.423.379.35.026.67.21.865.501L12 21l2.755-4.133a1.14 1.14 0 01.865-.501 48.172 48.172 0 003.423-.379c1.584-.233 2.707-1.626 2.707-3.228V6.741c0-1.602-1.123-2.995-2.707-3.228A48.394 48.394 0 0012 3c-2.392 0-4.744.175-7.043.513C3.373 3.746 2.25 5.14 2.25 6.741v6.018z"/></svg>';
const ICON_FOLD_ALL = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8.25 4.5L12 8.25 15.75 4.5m-7.5 15L12 15.75l3.75 3.75"/></svg>';
const ICON_UNFOLD_ALL = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8.25 15L12 18.75 15.75 15m-7.5-6L12 5.25 15.75 9"/></svg>';
const ICON_CHEVRON = '<svg class="w-3 h-3" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5"/></svg>';

function folderIcon(f) {
  return f.system_key === 'recordings' ? ICON_MIC : f.system_key === 'imports' ? ICON_IMPORT
    : f.system_key === 'dictations' ? ICON_DICTATION : ICON_FOLDER;
}

// System folders first (recordings, then imports), then the user's folders by name
function sortedFolders(parentId) {
  const order = { recordings: 0, imports: 1, dictations: 2 };
  return (state.folders || []).filter(f => (f.parent_id ?? null) === parentId).sort((a, b) => {
    const sa = a.system_key ? order[a.system_key] ?? 3 : 4, sb = b.system_key ? order[b.system_key] ?? 3 : 4;
    return sa - sb || folderName(a).localeCompare(folderName(b), undefined, { numeric: true });
  });
}

function collapsedFolders() {
  try { return new Set(JSON.parse(localStorage.getItem('verbaliox_folders_collapsed') || '[]')); } catch (e) { return new Set(); }
}

function toggleFolderCollapsed(id) {
  const set = collapsedFolders();
  if (set.has(id)) set.delete(id); else set.add(id);
  try { localStorage.setItem('verbaliox_folders_collapsed', JSON.stringify([...set])); } catch (e) {}
  renderMeetingsSidebar();
}

async function loadFolders() {
  try {
    const res = await fetch('/api/folders');
    if (res.ok) state.folders = await readJson(res);
  } catch (e) {
    console.error(e);
  }
}

async function createFolderPrompt(parentId) {
  hideFolderMenu();
  const name = (await askText(t('folderNamePrompt'), '') || '').trim();
  if (!name) return;
  const res = await fetch('/api/folders', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parent_id: parentId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { showError(data.detail); return; }
  if (parentId != null) {
    const set = collapsedFolders();
    if (set.delete(parentId)) try { localStorage.setItem('verbaliox_folders_collapsed', JSON.stringify([...set])); } catch (e) {}
  }
  await loadFolders();
  renderMeetingsSidebar();
}

async function patchFolder(id, body) {
  const res = await fetch(`/api/folders/${id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { showError(data.detail); return false; }
  await loadFolders();
  renderMeetingsSidebar();
  return true;
}

async function moveMeetingToFolder(meetingId, folderId) {
  const m = state.meetings.find(x => x.id === meetingId);
  if (!m || (m.folder_id ?? null) === folderId) return;
  // The row moves at once; the server confirms, or the row goes back with the reason
  const before = m.folder_id ?? null;
  const setFolder = (id) => {
    m.folder_id = id;
    if (state.activeMeeting && state.activeMeeting.id === meetingId) state.activeMeeting.folder_id = id;
    renderMeetingsSidebar();
  };
  setFolder(folderId);
  flashFolderRow(folderId);
  const res = await fetch(`/api/meetings/${meetingId}/folder`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folder_id: folderId }),
  }).catch(() => null);
  if (res && res.ok) return;
  const data = res ? await res.json().catch(() => ({})) : {};
  setFolder(before);
  showToast(data.detail || t('errorGeneric'));
}

// Folder menu (right click or •••)
function openFolderMenu(e, id) {
  e.preventDefault();
  e.stopPropagation();
  hideContextMenu();
  const f = folderById(id);
  if (!f) return;
  state.contextFolderId = id;
  const menu = document.getElementById('folder-context-menu');
  document.getElementById('fctx-title').textContent = folderName(f);
  document.getElementById('fctx-delete').classList.toggle('hidden', !!f.system_key);
  document.getElementById('fctx-move').classList.toggle('hidden', !!f.system_key);  // the program's own folders stay at the top
  menu.classList.remove('hidden');
  placeMenuAt(menu, e);
}

function hideFolderMenu() {
  const menu = document.getElementById('folder-context-menu');
  if (menu) hideWithExit(menu);
}

async function fctxRename() {
  hideFolderMenu();
  const f = folderById(state.contextFolderId);
  if (!f) return;
  const name = (await askText(t('folderRenamePrompt'), folderName(f)) || '').trim();
  if (!name || name === folderName(f)) return;
  await patchFolder(f.id, { name });
}

// «Переместить в…»: the folders it may go into (not itself or a folder inside it), and the top level
function fctxMove(e) {
  const f = folderById(state.contextFolderId);
  if (!f) return;
  const r = e.currentTarget.getBoundingClientRect();
  hideFolderMenu();
  const inside = folderSubtreeIds(f.id);
  const items = [{ label: `${f.parent_id == null ? '✓' : ' '}  ${t('folderTopLevel')}`, run: () => patchFolder(f.id, { parent_id: null }).then(() => renderLibTable()) }];
  const walk = (parentId, depth) => sortedFolders(parentId).forEach(x => {
    if (inside.has(x.id)) return;
    items.push({ label: `${f.parent_id === x.id ? '✓' : ' '}  ${'  '.repeat(depth)}${folderName(x)}`, run: () => patchFolder(f.id, { parent_id: x.id }).then(() => renderLibTable()) });
    walk(x.id, depth + 1);
  });
  walk(null, 0);
  openTextMenuAt(items, r.right + 4, r.top);
}

function fctxNewSubfolder() {
  createFolderPrompt(state.contextFolderId);
}

function fctxDigest() {
  hideFolderMenu();
  openLibraryAsk('', { type: 'folder', id: state.contextFolderId });
  makeDigest(null);
}

function fctxAsk() {
  hideFolderMenu();
  openLibraryAsk('', { type: 'folder', id: state.contextFolderId });
}

async function fctxDelete() {
  hideFolderMenu();
  const f = folderById(state.contextFolderId);
  if (!f || f.system_key) return;
  // Audit 6.1: the folder goes at once and what was in it moves up a level, as the server will do;
  // «Отменить» within 7 s brings it back as it was. A reload meanwhile keeps the folder hidden
  const parent = f.parent_id ?? null;
  const hideFolder = () => {
    state.folders = (state.folders || []).filter(x => x.id !== f.id);
    state.folders.forEach(x => { if ((x.parent_id ?? null) === f.id) x.parent_id = parent; });
    (state.meetings || []).forEach(m => { if ((m.folder_id ?? null) === f.id) m.folder_id = parent; });
  };
  const folders = (state.folders || []).map(x => ({ ...x }));
  const inside = (state.meetings || []).filter(m => (m.folder_id ?? null) === f.id).map(m => m.id);
  deleteWithUndo({
    message: t('folderDeletedToast').replace('{name}', () => folderName(f)),
    hide: () => { state.libPendingHides = [...(state.libPendingHides || []), hideFolder]; renderMeetingsSidebar(); },
    restore: () => {
      state.libPendingHides = (state.libPendingHides || []).filter(h => h !== hideFolder);
      state.folders = folders;
      (state.meetings || []).forEach(m => { if (inside.includes(m.id)) m.folder_id = f.id; });
      renderMeetingsSidebar();
    },
    commit: async (keepalive) => {
      const res = await fetch(`/api/folders/${f.id}`, { method: 'DELETE', keepalive });
      state.libPendingHides = (state.libPendingHides || []).filter(h => h !== hideFolder);
      if (!keepalive) { await Promise.all([loadFolders(), loadMeetingsList()]); renderMeetingsSidebar(); }
      return res.ok;
    },
  });
}

// Drag and drop inside the library: a recording or a folder onto a folder, or onto the list (top level)
let _libDrag = null;

function libraryDragStart(e, type, id) {
  _libDrag = { type, id };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', `${type}:${id}`);
  e.stopPropagation();
  requestAnimationFrame(() => document.getElementById('meetings-list').classList.add('lib-dragging'));
}

function libraryDropAllowed(folderId) {
  if (!_libDrag) return false;
  if (_libDrag.type === 'f') {
    if (folderId === _libDrag.id) return false;
    if (folderId != null && folderSubtreeIds(_libDrag.id).has(folderId)) return false;  // into itself
  }
  return true;
}

function libraryDragOver(e, folderId) {
  if (!libraryDropAllowed(folderId)) return;
  e.preventDefault();
  e.stopPropagation();
  e.dataTransfer.dropEffect = 'move';
  document.querySelectorAll('#meetings-list .drop-target').forEach(el => { if (el !== e.currentTarget) el.classList.remove('drop-target'); });
  e.currentTarget.classList.add('drop-target');
  // A collapsed folder held under the pointer for 0.6 s opens, to drop deeper into it
  if (folderId != null && collapsedFolders().has(folderId) && _libSpringFolder !== folderId) {
    clearTimeout(_libSpringTimer);
    _libSpringFolder = folderId;
    _libSpringTimer = setTimeout(() => { if (_libDrag && collapsedFolders().has(folderId)) toggleFolderCollapsed(folderId); }, 600);
  }
}
let _libSpringTimer = null, _libSpringFolder = null;

// The folder a recording went to lights up for a moment, so it is clear where it is now
function flashFolderRow(folderId) {
  const row = folderId == null ? null : document.querySelector(`[data-folder-row="${folderId}"]`);
  if (!row) return;
  row.classList.remove('lib-flash');
  void row.offsetWidth;
  row.classList.add('lib-flash');
}

function libraryDragLeave(e) {
  if (e.currentTarget.contains(e.relatedTarget)) return;
  e.currentTarget.classList.remove('drop-target');
  clearTimeout(_libSpringTimer);
  _libSpringFolder = null;
}

function clearLibraryDrag() {
  _libDrag = null;
  clearTimeout(_libSpringTimer);
  _libSpringFolder = null;
  document.querySelectorAll('#meetings-list .drop-target').forEach(el => el.classList.remove('drop-target'));
  document.getElementById('meetings-list')?.classList.remove('drop-target', 'lib-dragging');
}

async function libraryDrop(e, folderId) {
  if (!libraryDropAllowed(folderId)) return;
  e.preventDefault();
  e.stopPropagation();
  const d = _libDrag;
  clearLibraryDrag();
  if (d.type === 'm') await moveMeetingToFolder(d.id, folderId);
  else await patchFolder(d.id, { parent_id: folderId });
}

document.addEventListener('dragend', clearLibraryDrag);

// What a recording has been through, as small icons in the library: transcript, analysis,
// translations (with their languages) and dubs; the step running now pulses, a failed one is red
const REC_BADGE_ICONS = {
  transcript: '<path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 10h16M4 14h10M4 18h7"/>',
  summary: '<path stroke-linecap="round" stroke-linejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z"/>',
  translation: '<path stroke-linecap="round" stroke-linejoin="round" d="M10.5 21l5.25-11.25L21 21m-9-3h7.5M3 5.621a48.474 48.474 0 016-.371m0 0c1.12 0 2.233.038 3.334.114M9 5.25V3m3.334 2.364C11.176 10.658 7.69 15.08 3 17.502m9.334-12.138c.896.061 1.785.147 2.666.257m-4.589 8.495a18.023 18.023 0 01-3.827-5.802"/>',
  dub: '<path stroke-linecap="round" stroke-linejoin="round" d="M19.114 5.636a9 9 0 010 12.728M16.463 8.288a5.25 5.25 0 010 7.424M6.75 8.25l4.72-4.72a.75.75 0 011.28.53v15.88a.75.75 0 01-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.01 9.01 0 012.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75z"/>',
};
const REC_STEP_OF_STATUS = {
  queued: 'transcript', extracting_audio: 'transcript', transcribing: 'transcript', diarizing: 'transcript',
  summarizing: 'summary', translating: 'translation', dubbing: 'dub', rendering: 'dub', merging: 'transcript', splitting: 'transcript', mixing: 'transcript',
};

function recordingBadgesHtml(m) {
  const running = REC_STEP_OF_STATUS[m.status];
  const failedStep = m.status === 'failed' ? (m.has_transcript ? null : 'transcript') : null;
  // Always shown: what needs attention (a step running, a failure). What a recording has (analysis, translations, dubs) shows on hover and on the selected
  // row, or always with "Badges: all" in the view menu; having a transcript is the norm: no badge
  const badge = (kind, done, label, text = '') => {
    const busy = running === kind;
    const fail = failedStep === kind;
    if (kind === 'transcript' && !busy && !fail) return '';
    if (!done && !busy && !fail) return '';
    const extra = !busy && !fail ? 'rec-badge-extra' : '';
    const tip = busy ? `${label} · ${t('recBadgeRunning')}` : fail ? `${t('statusFailed')}${m.error_message ? ': ' + humanError(m.error_message).short : ''}` : label;
    return `<span class="rec-badge ${extra} ${busy ? 'rec-badge-busy' : ''} ${fail ? 'rec-badge-fail' : ''}" title="${escapeHtml(tip)}">`
      + `<svg class="w-3 h-3 shrink-0" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">${REC_BADGE_ICONS[kind]}</svg>`
      + (text ? `<span>${escapeHtml(text)}</span>` : '') + '</span>';
  };
  const trLangs = m.translations_langs || [];
  const dubLangs = m.dub_langs || [];
  return badge('transcript', m.has_transcript, t('recBadgeTranscript'))
    + badge('summary', m.has_summary, t('recBadgeSummary'))
    + badge('translation', trLangs.length > 0, `${t('recBadgeTranslation')}${trLangs.length ? ': ' + trLangs.map(langName).join(', ') : ''}`, trLangs.map(langCode).join(' '))
    + badge('dub', dubLangs.length > 0, `${t('recBadgeDub')}${dubLangs.length ? ': ' + dubLangs.map(langName).join(', ') : ''}`, dubLangs.map(langCode).join(' '));
}

// The feature of a recording beside its title (asked by the user): its colour and name, «+N» for more
function libFeatureChip(m) {
  const ids = m.features || [];
  const f = ids.length && typeof featureById === 'function' ? featureById(ids[0]) : null;
  if (!f) return '';
  const names = ids.map(featureById).filter(Boolean).map(x => x.name).join(', ');
  return `<span class="lib-ft" title="${escapeHtml(`${t('ftLabel')} ${names}`)}">${featureChipHtml(f, { title: names })}${ids.length > 1 ? `<span class="lib-ft-more">+${ids.length - 1}</span>` : ''}</span>`;
}

// In the compact list only the colour of the feature, on the same place in every row (an empty slot
// without one): the names are in the table on the whole window and in the tooltip
function libFeatureDot(m) {
  const ids = m.features || [];
  const f = ids.length && typeof featureById === 'function' ? featureById(ids[0]) : null;
  if (!f) return '<span class="lib-ft-dot" aria-hidden="true"></span>';
  const c = /^#[0-9A-Fa-f]{6}$/.test(f.color || '') ? f.color : '#8E8E93';
  const names = ids.map(featureById).filter(Boolean).map(x => x.name).join(', ');
  return `<span class="lib-ft-dot lib-ft-dot-on" style="--ft:${c}" title="${escapeHtml(`${t('ftLabel')} ${names}`)}"></span>`;
}

function meetingRowHtml(m, depth) {
  const picked = libIsSelected(m);
  const isSelected = picked && libSelectionShown();
  const soft = picked && !isSelected;
  const isBusy = !DONE_STATUSES.includes(m.status);
  const spkCount = Object.keys(m.speakers || {}).length;
  const thumb = m.is_video
    ? `<img src="/api/meetings/${m.id}/thumb" loading="lazy" alt="" draggable="false" data-error="removeElement" data-error-args='[{"$": "el"}]'
        class="w-12 h-[27px] rounded object-cover bg-black/60 shrink-0 border border-white/10" />`
    : '';
  const status = m.status === 'failed' ? t('statusFailed') : m.status === 'cancelled' ? t('statusCancelled') : m.status === 'cleared' ? t('statusClearedShort') : m.status === 'added' ? t('statusAddedShort')
    : [spkCount ? plural(spkCount, t('hmPeopleForms')) : '', m.language && m.language !== 'auto' ? m.language.toUpperCase() : ''].filter(Boolean).join(' · ');
  return `
    <div data-click="libRowClick" data-click-args='[{"$": "event"}, ${m.id}]' data-mid="${m.id}" tabindex="0" role="button"
         data-contextmenu="openRecordingContextMenu" data-contextmenu-args='[{"$": "event"}, ${m.id}]'
         draggable="true" data-dragstart="libraryDragStart" data-dragstart-args='[{"$": "event"}, "m", ${m.id}]'
         class="group cursor-pointer pr-2 py-1.5 rounded-lg transition relative flex items-center gap-2 ${
           isSelected ? 'bg-apple-blue text-white' : soft ? 'lib-row-soft text-apple-label' : 'text-apple-label hover:bg-white/5'
         }" style="padding-left:${10 + depth * 14}px">
      ${thumb}
      <div class="min-w-0 flex-1">
        <div class="flex items-center justify-between gap-2">
          <span title="${escapeHtml(libTitle(m))}" class="text-[12.5px] font-medium leading-snug line-clamp-2 break-words min-w-0${m.features && m.features.length ? ' lib-title' : ''}">${escapeHtml(libTitle(m))}</span>
          ${libFeatureChip(m)}
          <button data-click="openRecordingContextMenu" data-click-args='[{"$": "event"}, ${m.id}]' title="${escapeHtml(t('tipItemMenu'))}"
            class="row-more opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 px-1 rounded hover:bg-black/20 text-xs shrink-0 transition">•••</button>
        </div>
        <div class="flex items-center justify-between gap-2 text-[11.5px] mt-0.5 ${isSelected ? 'text-white' : 'text-apple-secondary'}">
          <span class="flex items-center gap-1.5 min-w-0">
            <span class="font-mono shrink-0">${isBusy ? libBusyLabel(m) : formatTime(m.duration)}</span>
            <span class="rec-badges">${recordingBadgesHtml(m)}</span>
          </span>
          <span class="truncate shrink-0 max-w-[55%]">${escapeHtml(libSortValue(m))} · ${escapeHtml(status)}</span>
        </div>
        ${isBusy ? `
          <div class="w-full h-1 bg-black/25 rounded-full overflow-hidden mt-1">
            <div class="h-full bg-white transition-all duration-300" style="width: ${m.progress}%"></div>
          </div>` : ''}
      </div>
    </div>`;
}

function shortDate(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  const thisYear = String(new Date().getFullYear()) === m[1];
  return thisYear ? `${m[3]}.${m[2]}` : `${m[3]}.${m[2]}.${m[1].slice(2)}`;
}

// --- Library view and sorting (kept per computer) ---
const LIB_VIEWS = ['details', 'compact', 'grid'];
const LIB_SORTS = ['recorded', 'added', 'name', 'duration', 'size'];

// Read once and kept: rendering asks for it for every row
let _libPrefsCache = null;

function libPrefs() {
  if (_libPrefsCache) return _libPrefsCache;
  let p = {};
  try { p = JSON.parse(localStorage.getItem('verbaliox_library_view') || '{}') || {}; } catch (e) {}
  return _libPrefsCache = {
    // By default a compact list grouped by day: dates, titles and many recordings at a glance
    view: LIB_VIEWS.includes(p.view) ? p.view : 'compact',
    sort: LIB_SORTS.includes(p.sort) ? p.sort : 'recorded',
    dir: p.dir === 'asc' ? 'asc' : 'desc',
    group: LIB_GROUPS.includes(p.group) ? p.group : 'day',
    names: p.names === 'file' ? 'file' : 'title',
    badges: p.badges === 'all' ? 'all' : 'smart',
  };
}

// Recordings grouped by the day (or month) they were recorded, like folders that can be folded
const LIB_GROUPS = ['none', 'day', 'month', 'feature'];

// The name shown in the library: the title, or the file name made from the template
function libTitle(m) {
  return libPrefs().names === 'file' ? formatFileName(m) : (m.title || '');
}

function libDateKey(m, group) {
  if (group === 'feature') return String((m.features || [])[0] || '');  // its first feature
  const d = String(m.recorded_at || m.created_at || '').slice(0, 10);
  return group === 'month' ? d.slice(0, 7) : d;
}

function libDateLabel(key, group) {
  if (group === 'feature') return key ? (featureById(key) || {}).name || '—' : t('ftNoFeature');
  const lang = state.uiLang === 'en' ? 'en-US' : 'ru-RU';
  const d = new Date(`${group === 'month' ? key + '-01' : key}T12:00:00`);
  if (isNaN(d)) return key || '—';
  if (group === 'month') {
    const s = d.toLocaleDateString(lang, { month: 'long', year: 'numeric' }).replace(/\s*г\.$/, '');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  const local = n => { const x = new Date(); x.setDate(x.getDate() - n); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
  const named = key === local(0) ? t('libToday') : key === local(1) ? t('libYesterday') : '';
  const full = d.toLocaleDateString(lang, { day: 'numeric', month: 'long', year: 'numeric', weekday: 'short' }).replace(/\s*г\.$/, '');
  return named ? `${named} · ${full}` : full;
}

// Where the open recording is: its folders (with their parents) and its day/month group, marked by a
// dot on their rows, so it is found even with the groups folded
function libHere() {
  const m = state.activeMeeting;
  const key = m ? `${m.id}:${m.folder_id}:${libPrefs().group}:${m.recorded_at || m.created_at}` : '';
  if (state._libHere && state._libHere.key === key) return state._libHere;
  const folders = new Set(), dates = new Set();
  if (m) {
    const byId = new Map((state.folders || []).map(f => [f.id, f]));
    for (let id = m.folder_id, guard = 0; id != null && byId.has(id) && guard < 50; id = byId.get(id).parent_id, guard++) folders.add(id);
    const group = libPrefs().group;
    if (group !== 'none') dates.add(`${byId.has(m.folder_id) ? m.folder_id : 'root'}:${libDateKey(m, group)}`);
  }
  return state._libHere = { key, folders, dates };
}

// "Fold all" / "Unfold all" in the library header: folders and day groups together
function libAnyOpen() {
  const folders = collapsedFolders();
  const dates = collapsedDates();
  return (state.folders || []).some(f => !folders.has(f.id)) || (state._libDateIds || []).some(id => !dates.has(id));
}

function toggleLibraryFold() {
  const fold = libAnyOpen();
  try {
    localStorage.setItem('verbaliox_folders_collapsed', JSON.stringify(fold ? (state.folders || []).map(f => f.id) : []));
    localStorage.setItem('verbaliox_dates_collapsed', JSON.stringify(fold ? (state._libDateIds || []).slice(-300) : []));
  } catch (e) {}
  renderMeetingsSidebar();
}

function renderLibFoldButton() {
  const btn = document.getElementById('lib-fold-btn');
  if (!btn) return;
  const fold = libAnyOpen();
  btn.title = t(fold ? 'tipLibFoldAll' : 'tipLibUnfoldAll');
  btn.innerHTML = fold ? ICON_FOLD_ALL : ICON_UNFOLD_ALL;
}

function collapsedDates() {
  try { return new Set(JSON.parse(localStorage.getItem('verbaliox_dates_collapsed') || '[]')); } catch (e) { return new Set(); }
}

function toggleDateCollapsed(key) {
  const set = collapsedDates();
  if (set.has(key)) set.delete(key); else set.add(key);
  try { localStorage.setItem('verbaliox_dates_collapsed', JSON.stringify([...set].slice(-300))); } catch (e) {}
  renderMeetingsSidebar();
}

// A day (or month) of the library reads as a divider, not as one more title: small capitals in a
// quieter colour and a line to the edge; today stands out
function dateRowHtml(id, label, count, depth, open) {
  const today = label.startsWith(t('libToday'));
  return `
    <div data-click="toggleDateCollapsed" data-click-args='[{"$": "data", "k": "id"}]' data-id="${escapeHtml(id)}" tabindex="0" role="button"
         class="lib-date-row${today ? ' lib-date-today' : ''} flex items-center gap-1.5 pr-2 rounded-lg cursor-pointer hover:bg-white/5 transition"
         style="padding-left:${6 + depth * 14}px" title="${escapeHtml(label)}">
      <span class="shrink-0 text-apple-tertiary ${open ? 'rotate-90' : ''}">${ICON_CHEVRON}</span>
      <span class="lib-date-label">${escapeHtml(label)}</span>
      <span class="lib-date-line" aria-hidden="true"></span>
      ${!open && libHere().dates.has(id) ? `<span class="lib-here-dot" title="${escapeHtml(t('tipLibHere'))}"></span>` : ''}
      <span class="text-[11px] font-mono text-apple-tertiary">${count}</span>
    </div>`;
}

function setLibPref(key, value) {
  const p = { ...libPrefs() };
  // Choosing the sort that is already on flips its direction
  if (key === 'sort' && p.sort === value) p.dir = p.dir === 'asc' ? 'desc' : 'asc';
  else if (key === 'sort') p.dir = value === 'name' ? 'asc' : 'desc';
  if (key !== 'dir') p[key] = value;
  try { localStorage.setItem('verbaliox_library_view', JSON.stringify(p)); } catch (e) {}
  _libPrefsCache = null;
  renderMeetingsSidebar();
}

const _libCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function libComparator(prefs) {
  const { sort, dir } = prefs;
  const byFile = prefs.names === 'file';
  const key = {
    recorded: m => m.recorded_at || m.created_at || '',
    added: m => m.created_at || '',
    name: m => byFile ? formatFileName(m) : (m.title || ''),
    duration: m => Number(m.duration) || 0,
    size: m => Number(m.size_bytes) || 0,
  }[sort];
  const sign = dir === 'asc' ? 1 : -1;
  // Dates are ISO strings: compared as strings; only names need the (slow) locale collation
  const cmp = sort === 'name' ? _libCollator.compare : (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  return (a, b) => {
    const x = key(a), y = key(b);
    const c = typeof x === 'string' ? cmp(x, y) : x - y;
    return (c || b.id - a.id) * sign;
  };
}

// The ⇅ menu: a pick applies at once and the menu stays open (several settings at a time); it
// closes on a click outside, on Esc or on ⇅ again
function libViewMenuHtml() {
  const p = libPrefs();
  const item = (key, value, label, on, extra = '') => `<button class="macos-menu-item" data-k="${key}" data-v="${value}">`
    + `<span>${escapeHtml(label)}</span><span class="text-[11px] opacity-70">${on ? (extra || '✓') : ''}</span></button>`;
  const arrow = p.dir === 'asc' ? '↑' : '↓';
  return `<div class="px-2.5 py-1 text-[11px] text-apple-tertiary">${escapeHtml(t('libView'))}</div>`
    + LIB_VIEWS.map(v => item('view', v, t(`libView_${v}`), p.view === v)).join('')
    + `<div class="my-1 h-px bg-white/10"></div><div class="px-2.5 py-1 text-[11px] text-apple-tertiary">${escapeHtml(t('libSort'))}</div>`
    + LIB_SORTS.map(v => item('sort', v, t(`libSort_${v}`), p.sort === v, arrow)).join('')
    + `<div class="my-1 h-px bg-white/10"></div><div class="px-2.5 py-1 text-[11px] text-apple-tertiary">${escapeHtml(t('libGroup'))}</div>`
    + LIB_GROUPS.map(v => item('group', v, t(`libGroup_${v}`), p.group === v)).join('')
    + `<div class="my-1 h-px bg-white/10"></div><div class="px-2.5 py-1 text-[11px] text-apple-tertiary">${escapeHtml(t('libNames'))}</div>`
    + item('names', 'title', t('libNames_title'), p.names === 'title')
    + item('names', 'file', t('libNames_file'), p.names === 'file')
    + `<div class="my-1 h-px bg-white/10"></div><div class="px-2.5 py-1 text-[11px] text-apple-tertiary">${escapeHtml(t('libBadges'))}</div>`
    + item('badges', 'smart', t('libBadges_smart'), p.badges === 'smart')
    + item('badges', 'all', t('libBadges_all'), p.badges === 'all');
}

function openLibViewMenu(e) {
  e.preventDefault();
  e.stopPropagation();
  const had = document.getElementById('lib-view-menu');
  closeLibViewMenu();
  if (had) return;
  const menu = document.createElement('div');
  menu.id = 'lib-view-menu';
  menu.className = 'fixed w-56 macos-menu z-50';
  menu.innerHTML = libViewMenuHtml();
  menu.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-k]');
    ev.stopPropagation();
    if (!b) return;
    setLibPref(b.dataset.k, b.dataset.v);
    menu.innerHTML = libViewMenuHtml();  // the ticks and the sort arrow move, the menu stays
  });
  document.body.appendChild(menu);
  const r = e.currentTarget.getBoundingClientRect();
  menu.style.left = `${Math.min(zpx(r.left), viewW() - 232)}px`;
  menu.style.top = `${zpx(r.bottom) + 4}px`;
}

function closeLibViewMenu() {
  document.getElementById('lib-view-menu')?.remove();
}

document.addEventListener('click', closeLibViewMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLibViewMenu(); });

// --- Filters of the library: within a group any ticked option fits (OR), every group with a tick
// has to fit (AND). They apply to the folders' list and to the search results, and are kept per
// viewer in localStorage. The language options are the languages the recordings have.
const LIB_FILTERS = {
  kind: { audio: m => !m.is_video, video: m => !!m.is_video },
  // A link import is stored as an import, so the list cannot tell it apart
  src: {
    rec: m => m.source === 'recording' && !m.is_video,
    screen: m => m.source === 'recording' && !!m.is_video,
    import: m => m.source === 'import' || m.source === 'local',
    dict: m => m.source === 'dictation',
  },
  state: {
    busy: m => !DONE_STATUSES.includes(m.status),
    failed: m => m.status === 'failed',
  },
  has: {
    summary: m => !!m.has_summary,
    translation: m => !!(m.translations_langs || []).length,
    dub: m => !!(m.dub_langs || []).length,
  },
};
const LIB_FILTER_GROUPS = [...Object.keys(LIB_FILTERS), 'lang', 'feature'];
const LIB_FILTER_KEY = 'verbaliox_library_filters';
let _libFilters = null;

function libFilters() {
  if (_libFilters) return _libFilters;
  let raw = {};
  try { raw = JSON.parse(localStorage.getItem(LIB_FILTER_KEY) || '{}') || {}; } catch (e) {}
  // a choice that is no longer offered (the former «только локально») is dropped, or it would hide every recording
  _libFilters = Object.fromEntries(LIB_FILTER_GROUPS.map(g => [g, new Set((Array.isArray(raw[g]) ? raw[g].map(String) : [])
    .filter(id => !LIB_FILTERS[g] || id in LIB_FILTERS[g]))]));
  return _libFilters;
}

function libFilterCount() {
  return Object.values(libFilters()).reduce((n, s) => n + s.size, 0);
}

function libFilterTest(group, id, m) {
  if (group === 'lang') return (m.language || '') === id;
  if (group === 'feature') return id === 'none' ? !(m.features || []).length : (m.features || []).map(String).includes(id);
  const test = LIB_FILTERS[group] && LIB_FILTERS[group][id];
  return !!(test && test(m));
}

function libFilterMatch(m) {
  for (const [g, ids] of Object.entries(libFilters())) {
    if (ids.size && ![...ids].some(id => libFilterTest(g, id, m))) return false;
  }
  return true;
}

function libLangOptions() {
  const langs = new Set(libFilters().lang);
  for (const m of state.meetings) if (m.language && m.language !== 'auto') langs.add(m.language);
  return [...langs].sort();
}

function libFilterLabel(group, id) {
  if (group === 'feature') return id === 'none' ? t('ftNoFeature') : (featureById(id) || {}).name || '—';
  if (group !== 'lang') return t(`libFlt_${group}_${id}`);
  return id === 'mixed' ? t('langMixed') : langName(id);
}

// which: 'feature' — the features' own menu (its button beside the funnel); else the funnel's: type,
// source, state, what is ready, language (the features were one more group there and the menu grew long)
function libFilterMenuHtml(which = 'rest') {
  const f = libFilters();
  const features = (state.features || []).length ? [...(state.features || []).map(x => String(x.id)), 'none'] : [];
  const groups = which === 'feature' ? [['feature', features]]
    : [...Object.keys(LIB_FILTERS).map(g => [g, Object.keys(LIB_FILTERS[g])]), ['lang', libLangOptions()]];
  let html = '';
  for (const [g, ids] of groups) {
    if (!ids.length) continue;
    if (html) html += '<div class="my-1 h-px bg-white/10"></div>';
    html += `<div class="px-2.5 py-1 text-[11px] text-apple-tertiary">${escapeHtml(t(`libFlt_${g}`))}</div>`;
    for (const id of ids) {
      const on = f[g].has(id);
      const n = state.meetings.filter(m => libFilterTest(g, id, m)).length;
      html += `<button class="macos-menu-item" role="menuitemcheckbox" aria-checked="${on}"${!n && !on ? ' aria-disabled="true"' : ''} data-g="${g}" data-v="${escapeHtml(id)}">`
        + `<span class="flex items-center gap-2"><span class="w-3">${on ? '✓' : ''}</span>${escapeHtml(libFilterLabel(g, id))}</span>`
        + `<span class="text-[11px] opacity-70 font-mono">${n}</span></button>`;
    }
  }
  if (which === 'feature' && !features.length) html = `<div class="px-2.5 py-2 text-[11.5px] text-apple-tertiary leading-snug">${escapeHtml(t('libFeatureNone'))}</div>`;
  if (which === 'feature') html += `<div class="my-1 h-px bg-white/10"></div><button class="macos-menu-item" data-manage="1"><span>${escapeHtml(t('ftManage'))}</span><span></span></button>`;
  if (libFilterCount()) {
    html += `<div class="my-1 h-px bg-white/10"></div><button class="macos-menu-item" data-reset="1"><span>${escapeHtml(t('libFilterResetAll'))}</span><span></span></button>`;
  }
  return html;
}

// The menu stays open while options are ticked: it closes on a click outside, Esc or the funnel
function openLibFilterMenu(e, which = 'rest') {
  e.preventDefault();
  e.stopPropagation();
  const had = document.getElementById('lib-filter-menu');
  closeLibFilterMenu();
  if (had && had.dataset.which === which) return;
  const menu = document.createElement('div');
  menu.id = 'lib-filter-menu';
  menu.setAttribute('role', 'menu');
  menu.className = 'fixed w-56 macos-menu z-50';
  menu.dataset.which = which;
  menu.innerHTML = libFilterMenuHtml(which);
  menu.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const b = ev.target.closest('button');
    if (!b) return;
    if (b.dataset.reset) { resetLibFilters(); return; }
    if (b.dataset.manage) { closeLibFilterMenu(); openFeatureDrawer(); return; }
    if (!b.dataset.g || b.getAttribute('aria-disabled') === 'true') return;
    const ids = libFilters()[b.dataset.g];
    if (ids.has(b.dataset.v)) ids.delete(b.dataset.v); else ids.add(b.dataset.v);
    applyLibFilters();
  });
  document.body.appendChild(menu);
  const btn = e.currentTarget;
  btn.setAttribute('aria-expanded', 'true');
  const r = btn.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(zpx(r.right) - 224, viewW() - 228))}px`;
  menu.style.top = `${zpx(r.bottom) + 4}px`;
  menu.style.maxHeight = `${viewH() - zpx(r.bottom) - 12}px`;
  menu.style.overflowY = 'auto';
}

function closeLibFilterMenu() {
  document.getElementById('lib-filter-menu')?.remove();
  document.getElementById('lib-filter-btn')?.setAttribute('aria-expanded', 'false');
  document.getElementById('lib-feature-btn')?.setAttribute('aria-expanded', 'false');
}

document.addEventListener('click', closeLibFilterMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLibFilterMenu(); });

function applyLibFilters() {
  const f = libFilters();
  try { localStorage.setItem(LIB_FILTER_KEY, JSON.stringify(Object.fromEntries(Object.entries(f).map(([g, s]) => [g, [...s]])))); } catch (e) {}
  const menu = document.getElementById('lib-filter-menu');
  if (menu) menu.innerHTML = libFilterMenuHtml(menu.dataset.which);
  renderLibFilterUi();
  renderMeetingsSidebar();
}

function removeLibFilter(group, id) {
  libFilters()[group]?.delete(id);
  applyLibFilters();
}

function resetLibFilters() {
  for (const s of Object.values(libFilters())) s.clear();
  applyLibFilters();
}

// The funnel's count and the active filters as chips under the search
function renderLibFilterUi() {
  const n = libFilterCount();
  const nf = libFilters().feature.size, nr = n - nf;  // each button counts its own
  document.getElementById('lib-filter-btn')?.classList.toggle('on', nr > 0);
  const count = document.getElementById('lib-filter-count');
  if (count) { count.textContent = nr; count.classList.toggle('hidden', !nr); }
  document.getElementById('lib-feature-btn')?.classList.toggle('on', nf > 0);
  const fcount = document.getElementById('lib-feature-count');
  if (fcount) { fcount.textContent = nf; fcount.classList.toggle('hidden', !nf); }
  const box = document.getElementById('lib-filter-chips');
  if (!box) return;
  box.classList.toggle('hidden', !n);
  if (!n) { box.innerHTML = ''; return; }
  const chips = [];
  for (const [g, ids] of Object.entries(libFilters())) {
    for (const id of ids) {
      chips.push(`<span class="lib-filter-chip">${escapeHtml(libFilterLabel(g, id))}<button ${pageCall('click', 'removeLibFilter', [g, id])}`
        + ` aria-label="${escapeHtml(t('libFilterRemove'))}" title="${escapeHtml(t('libFilterRemove'))}">×</button></span>`);
    }
  }
  box.innerHTML = chips.join('') + `<button class="lib-filter-reset" ${pageCall('click', 'resetLibFilters')}>${escapeHtml(t('libFilterReset'))}</button>`;
}

function formatSize(bytes) {
  return bytes ? formatBytes(bytes) : '';
}

// What the row shows on its right: the sorted-by value when it is not the date
function libSortValue(m) {
  const { sort } = libPrefs();
  if (sort === 'size') return formatSize(m.size_bytes);
  if (sort === 'added') return shortDate(m.created_at);
  return shortDate(m.recorded_at || m.created_at);
}

// --- Several recordings selected: Ctrl+click adds or removes one, Shift+click takes a range ---
state.multi = new Set();
let _libAnchor = null;

function libIsSelected(m) {
  if (state.multi.size) return state.multi.has(m.id);
  if (state.pendingMeetingId != null) return state.pendingMeetingId === m.id;  // clicked, still loading
  return !!(state.activeMeeting && state.activeMeeting.id === m.id);
}

// The recording open is blue only while it is what the main area shows. With the studio (the
// recording running) or another part open, the last one opened keeps a soft mark: blue there, it
// looked chosen while the studio was
function libSelectionShown() {
  return state.multi.size > 0 || !state.appView || state.appView === 'library';
}

// The recordings in the order on screen: the rows of «Записи», drawn or not yet (the list of the old sidebar is
// hidden); away from «Записи», in its order all the same
function libVisibleIds() {
  if (state.appView === 'libtable' && typeof LT !== 'undefined') return [...LT.ids];
  if (!sidebarShown() && typeof ltOrderIds === 'function') return ltOrderIds();
  return [...document.querySelectorAll('#meetings-list [data-mid]')].map(el => Number(el.dataset.mid));
}

// The open recording among the ones just renamed: its title is read again, the section on screen stays
function libRefreshActiveIn(ids) {
  if (state.activeMeeting && ids.has(state.activeMeeting.id)) selectMeeting(state.activeMeeting.id, false);
}

function libRowClick(e, id) {
  if (e.ctrlKey || e.metaKey) {
    if (!state.multi.size && state.activeMeeting) state.multi.add(state.activeMeeting.id);
    if (state.multi.has(id)) state.multi.delete(id); else state.multi.add(id);
    _libAnchor = id;
  } else if (e.shiftKey) {
    const ids = libVisibleIds();
    const from = ids.indexOf(_libAnchor ?? (state.activeMeeting && state.activeMeeting.id));
    const to = ids.indexOf(id);
    state.multi = new Set(from < 0 ? [id] : ids.slice(Math.min(from, to), Math.max(from, to) + 1));
    document.getSelection()?.removeAllRanges();
  } else {
    state.multi.clear();
    renderLibSelectionBar();  // a plain click leaves the selection: its bar goes too
    _libAnchor = id;
    openMeeting(id, true);
    return;
  }
  if (state.multi.size === 1 && state.multi.has(state.activeMeeting && state.activeMeeting.id)) state.multi.clear();
  renderMeetingsSidebar();
  renderLibSelectionBar();
}

function clearLibSelection() {
  const had = state.multi.size > 0;
  state.multi.clear();
  if (had) renderMeetingsSidebar();
  renderLibSelectionBar();  // also a bar left from a selection cleared elsewhere
}

// A bar over the list while several recordings are selected
function renderLibSelectionBar() {
  let bar = document.getElementById('lib-selection-bar');
  const n = state.multi.size;
  // «Записи» on screen: its own bar takes the place of the filters (libtable.js)
  if (state.appView === 'libtable' && typeof renderLibTableBar === 'function') {
    bar?.remove();
    renderLibTableBar();
    for (const el of document.querySelectorAll('#lt-body [data-mid]')) {
      const on = state.multi.has(Number(el.dataset.mid));
      el.classList.toggle('lt-on', on);
      el.querySelector('.lt-cbx')?.classList.toggle('on', on);
    }
    return;
  }
  if (!n) { bar?.remove(); return; }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'lib-selection-bar';
    bar.className = 'mx-1 mb-1.5 px-2 py-1.5 rounded-lg bg-apple-blue/15 border border-apple-blue/30 flex flex-wrap items-center gap-1.5 text-[11.5px] text-white';
  }
  // over the table while the library is a table on the whole window, over the list otherwise
  const under = state.appView === 'libtable' && document.getElementById('lt-scroll') || document.getElementById('meetings-list');
  if (bar.nextElementSibling !== under) under.parentNode.insertBefore(bar, under);
  bar.classList.toggle('lt-selbar', under.id === 'lt-scroll');
  bar.innerHTML = `<span class="flex-1 min-w-0 truncate">${escapeHtml(t('libSelected').replace('{n}', () => n))}</span>
    <button data-click="bulkRename" class="ui-btn ui-btn-subtle h-6 !px-2 text-[11.5px]" title="${escapeHtml(t('tipBulkRename'))}">${escapeHtml(t('bulkRename'))}</button>
    <button data-click="bulkAutoTitles" class="ui-btn ui-btn-subtle h-6 !px-2 text-[11.5px]" title="${escapeHtml(t('tipBulkAutoTitle'))}">${escapeHtml(t('bulkAutoTitle'))}</button>
    <button data-click="bulkDelete" class="ui-btn h-6 !px-2 text-[11.5px] bg-apple-red/80 text-white hover:bg-apple-red">${escapeHtml(t('ctxDelete'))}</button>
    <button data-click="clearLibSelection" class="ui-btn ui-btn-subtle h-6 !px-1.5 text-[11.5px]" title="${escapeHtml(t('cancel'))} (Esc)">✕</button>`;
}

// The open recording was deleted: its screen goes to «Записи», so another recording opened in its place by
// the list (loadMeetingsList) is not met there by a second «Удалить»
function leaveDeletedRecording() {
  // its sound goes with it: it played on from the loaded file, and the mini player showed a recording that was gone
  const p = document.getElementById('media-player');
  if (p && p.getAttribute('src')) { p.pause(); p.removeAttribute('src'); p.load(); }
  if (state.appView === 'library') switchAppView('libtable');
}

// The player lets go of a recording's file before the file is deleted: Windows does not delete a file being read
// (the source file of a recording deleted while it played stayed on the disk: an outside review). Returns how to
// load it back where it was, for a deletion the server refused
function releasePlayerOf(id) {
  const p = document.getElementById('media-player');
  const src = p && p.getAttribute('src');
  if (!src || !state.activeMeeting || state.activeMeeting.id !== id) return () => {};
  const at = p.currentTime;
  p.pause(); p.removeAttribute('src'); p.load();
  return () => {
    if (p.getAttribute('src') || !state.activeMeeting || state.activeMeeting.id !== id) return;
    p.addEventListener('loadedmetadata', () => { p.currentTime = at; }, { once: true });
    p.src = src;
  };
}

function libSelectedInOrder() {
  const ids = libVisibleIds().filter(id => state.multi.has(id));
  for (const id of state.multi) if (!ids.includes(id)) ids.push(id);
  return ids.map(id => state.meetings.find(m => m.id === id)).filter(Boolean);
}

async function bulkDelete() {
  const list = libSelectedInOrder();
  if (!list.length) return;
  const choice = await confirmDeleteDialog(list);
  if (!choice) return;
  let failed = 0, later = 0;
  const reasons = new Map();  // the server's reason → how many recordings it kept (reported by the user: only a guess was shown)
  for (const m of list) {
    const back = releasePlayerOf(m.id);
    const res = await fetch(`/api/meetings/${m.id}${deleteQuery(choice, m)}`, { method: 'DELETE' }).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    if (!res || !res.ok) {
      back();
      failed++;
      const why = (typeof data.detail === 'string' && serverText(data.detail)) || t('errorGeneric');
      reasons.set(why, (reasons.get(why) || 0) + 1);
      continue;
    }
    if (data.later) later++;  // its tracks are being mixed: deleted as soon as the mix is over
    if (state.activeMeeting && state.activeMeeting.id === m.id) {
      state.activeMeeting = null;
      document.getElementById('workspace-content').classList.add('hidden');
      document.getElementById('workspace-empty').classList.remove('hidden');
      leaveDeletedRecording();
    }
  }
  state.multi.clear();
  renderLibSelectionBar();
  await loadMeetingsList();
  if (failed) {
    // the most frequent reason, and how many recordings had another one
    const [why, n] = [...reasons].sort((a, b) => b[1] - a[1])[0];
    const rest = failed - n;
    showError(t('bulkSomeFailed').replace('{n}', () => failed).replace('{why}', () => why)
      + (rest ? ` ${t('bulkOtherReasons').replace('{n}', () => rest)}` : ''));
    return;
  }
  showToast([list.length > later ? t('bulkDeleted').replace('{n}', () => list.length - later) : '',
    later ? t('bulkDeleteLater').replace('{n}', () => later) : ''].filter(Boolean).join(' · '));
}

// One name for all, numbered: "Interview {n}" -> "Interview 1", "Interview 2"…; {title} and {date} too
async function bulkRename() {
  const list = libSelectedInOrder();
  if (!list.length) return;
  const tpl = await askText(t('bulkRenamePrompt'), `${list[0].title} {n}`);
  if (!tpl || !tpl.trim()) return;
  const width = String(list.length).length;
  let failed = 0, why = '';
  for (const [i, m] of list.entries()) {
    const d = meetingDate(m);
    const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const title = tpl.replaceAll('{n}', String(i + 1).padStart(width, '0')).replaceAll('{title}', m.title || '').replaceAll('{date}', ymd).trim();
    const res = await fetch(`/api/meetings/${m.id}/title`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
    }).catch(() => null);
    if (!res || !res.ok) { failed++; why = why || await bulkWhy(res); }
  }
  await loadMeetingsList();
  libRefreshActiveIn(state.multi);
  if (failed) showError(bulkFailedText(failed, why));
}

// Titles made by the analysis model from each transcript
async function bulkAutoTitles() {
  const list = libSelectedInOrder().filter(m => m.status === 'completed');
  if (!list.length) { showWarning(t('bulkNoTranscripts')); return; }
  let failed = 0, why = '';
  for (const [i, m] of list.entries()) {
    showToast(t('bulkAutoTitleWorking').replace('{i}', () => i + 1).replace('{n}', () => list.length));
    const res = await fetch(`/api/meetings/${m.id}/title/generate`, { method: 'POST' }).catch(() => null);
    if (!res || !res.ok) { failed++; why = why || await bulkWhy(res); }
    await loadMeetingsList();
  }
  libRefreshActiveIn(state.multi);
  if (failed) showError(bulkFailedText(failed, why));
  else showToast(t('bulkAutoTitleDone'));
}

// Titles of the calendar's meetings the recordings were made in (asked by the user: recordings named before the
// calendar title came first). The calendar is read once for all of them (Outlook: up to minutes for a long span)
async function bulkTitlesFromCalendar() {
  const ids = libSelectedInOrder().map(m => m.id);
  if (!ids.length) return;
  showToast(t('bulkCalTitleWorking'), null, 'status');
  const res = await fetch('/api/meetings/title/calendar', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
  }).catch(() => null);
  const data = res ? await readJson(res) : {};
  if (!res || !res.ok) { showError(res ? errorText(data, res) : t('errorGeneric')); return; }
  await loadMeetingsList();
  libRefreshActiveIn(state.multi);
  const named = (data.named || []).length, missing = (data.missing || []).length;
  // why the rest were not named (asked by a user: «0 named» said nothing of the reason)
  const whyKeys = { none: 'bulkCalWhyNone', voices: 'bulkCalWhyVoices', no_date: 'bulkCalWhyNoDate', dictation: 'bulkCalWhyDictation' };
  const why = Object.entries(data.reasons || {}).filter(([k, n]) => whyKeys[k] && n)
    .map(([k, n]) => t(whyKeys[k]).replace('{n}', () => n)).join('; ');
  showToast(t(missing ? 'bulkCalTitleSome' : 'bulkCalTitleDone').replace('{n}', () => named).replace('{m}', () => missing)
    + (missing && why ? ` (${why})` : ''), null, named ? (missing ? 'warning' : 'success') : 'warning');
}

// A bulk action (not a deletion) that failed for some recordings: how many, and the reason of the first one
// (they all said «Не удалось удалить записей», whatever the action was: found in the audit)
async function bulkWhy(res) {
  return res ? errorText(await readJson(res), res) : t('errorGeneric');
}
function bulkFailedText(n, why) {
  return t('bulkOpFailed').replace('{n}', () => n).replace('{why}', () => why || t('errorGeneric'));
}

// Ctrl+A selects recordings only after a click in the library (elsewhere it selects text as usual)
let _libHadClick = false;
document.addEventListener('mousedown', e => { _libHadClick = !!e.target.closest?.('#meetings-list'); }, true);
// ... or after moving into it with the keyboard (Tab onto a recording)
document.addEventListener('focusin', e => { if (e.target.closest?.('#meetings-list')) _libHadClick = true; });

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && (state.multi.size || document.getElementById('lib-selection-bar')) && !document.querySelector('.modal-backdrop:not(.hidden)')) clearLibSelection();
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '') || document.activeElement?.isContentEditable;
  if ((e.ctrlKey || e.metaKey) && e.code === 'KeyA' && !typing && _libHadClick
      && !document.querySelector('.modal-backdrop:not(.hidden)')) {
    e.preventDefault();
    state.multi = new Set(libVisibleIds());
    renderMeetingsSidebar();
    renderLibSelectionBar();
  }
  // ↑ / ↓ after a click in the library: the previous or next recording (Enter is not needed: it opens)
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && _libHadClick && !typing && !e.altKey
      && !document.querySelector('.modal-backdrop:not(.hidden)')) {
    const ids = libVisibleIds();
    if (!ids.length) return;
    e.preventDefault();
    const cur = ids.indexOf(state.activeMeeting ? state.activeMeeting.id : -1);
    const next = ids[Math.max(0, Math.min(ids.length - 1, cur + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next !== undefined && (!state.activeMeeting || next !== state.activeMeeting.id)) {
      state.multi.clear();
      renderLibSelectionBar();
      openMeeting(next, true);
      document.querySelector(`#meetings-list [data-mid="${next}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  }
  // only where the selection is seen: «Записи» (the old list of the sidebar is hidden)
  if (e.key === 'Delete' && state.multi.size && state.appView === 'libtable' && !anyModalOpen() && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '')
      && !document.activeElement?.isContentEditable) bulkDelete();
});

// "•••" on a row: the same menu as a right click (shown on hover and on keyboard focus)
function rowMoreButton(m) {
  return `<button data-click="stopThen" data-click-args='[{"$": "event"}, "openRecordingContextMenu", {"$": "event"}, ${Number(m.id) || 0}]' tabindex="-1" aria-label="${escapeHtml(t('tipRecordingMore'))}"
    title="${escapeHtml(t('tipRecordingMore'))}" class="row-more opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 px-1 rounded hover:bg-black/20 text-[11.5px] shrink-0 transition">•••</button>`;
}

// The place of a busy recording's percent: the time left while the mix of a stopped recording waits for the end
// of a meeting (workspace.js mixWaitLine), counted down every second
function libBusyLabel(m) {
  if (!mixWaiting(m)) return `${Number(m.progress) || 0}%`;
  return `<span${mixTickAttrs(m, 'slot')} title="${escapeHtml(mixWaitTip(m))}">${escapeHtml(mixWaitSlot(m))}</span>`;
}

function meetingCompactRowHtml(m, depth) {
  const picked = libIsSelected(m);
  const isSelected = picked && libSelectionShown();
  const soft = picked && !isSelected;
  const isBusy = !DONE_STATUSES.includes(m.status);
  return `
    <div data-click="libRowClick" data-click-args='[{"$": "event"}, ${m.id}]' data-mid="${m.id}" tabindex="0" role="button" data-contextmenu="openRecordingContextMenu" data-contextmenu-args='[{"$": "event"}, ${m.id}]'
         draggable="true" data-dragstart="libraryDragStart" data-dragstart-args='[{"$": "event"}, "m", ${m.id}]' title="${escapeHtml(m.title)}"
         class="group cursor-pointer pr-2 py-1 rounded-md transition flex items-center gap-2 text-[12px] ${
           isSelected ? 'bg-apple-blue text-white' : soft ? 'lib-row-soft text-apple-label' : 'text-apple-label hover:bg-white/5'
         }" style="padding-left:${10 + depth * 14}px">
      <span class="shrink-0 ${isSelected ? 'text-white' : 'text-apple-tertiary'}">${m.is_video ? ICON_FILE_VIDEO : ICON_FILE_AUDIO}</span>
      ${libFeatureDot(m)}
      <span class="truncate flex-1 min-w-0">${escapeHtml(libTitle(m))}</span>
      <span class="rec-badges shrink-0 ${isSelected ? 'text-white' : 'text-apple-secondary'}">${recordingBadgesHtml(m)}</span>
      <span class="font-mono text-[11px] shrink-0 ${isSelected ? 'text-white' : 'text-apple-tertiary'}">${isBusy ? libBusyLabel(m) : libPrefs().sort === 'size' ? formatSize(m.size_bytes) : formatTime(m.duration)}</span>
      ${rowMoreButton(m)}
    </div>`;
}

function meetingTileHtml(m) {
  const picked = libIsSelected(m);
  const isSelected = picked && libSelectionShown();
  const soft = picked && !isSelected;
  const isBusy = !DONE_STATUSES.includes(m.status);
  const cover = m.is_video
    ? `<img src="/api/meetings/${m.id}/thumb" loading="lazy" alt="" draggable="false" data-error="tileIconFallback" data-error-args='[{"$": "el"}]' class="w-full h-full object-cover" />`
    : `<span class="lib-tile-icon">${ICON_FILE_AUDIO}</span>`;
  return `
    <div data-click="libRowClick" data-click-args='[{"$": "event"}, ${m.id}]' data-mid="${m.id}" tabindex="0" role="button" data-contextmenu="openRecordingContextMenu" data-contextmenu-args='[{"$": "event"}, ${m.id}]'
         draggable="true" data-dragstart="libraryDragStart" data-dragstart-args='[{"$": "event"}, "m", ${m.id}]' title="${escapeHtml(m.title)}"
         class="lib-tile group ${isSelected ? 'lib-tile-on' : soft ? 'lib-row-soft' : ''}">
      <div class="lib-tile-cover">
        ${cover}
        <span class="lib-tile-time">${isBusy ? libBusyLabel(m) : formatTime(m.duration)}</span>
        ${isBusy ? `<span class="lib-tile-progress" style="width:${m.progress}%"></span>` : ''}
      </div>
      <div class="px-1.5 pt-1 pb-1.5 min-w-0">
        <div class="text-[11.5px] font-medium leading-tight line-clamp-2">${escapeHtml(libTitle(m))}</div>
        ${libFeatureChip(m) ? `<div class="mt-1 min-w-0">${libFeatureChip(m)}</div>` : ''}
        <div class="flex items-center justify-between gap-1 mt-1 text-[11px] ${isSelected ? 'text-white' : 'text-apple-secondary'}">
          <span class="rec-badges">${recordingBadgesHtml(m)}</span>
          <span class="shrink-0">${escapeHtml(libSortValue(m))}</span>
        </div>
      </div>
    </div>`;
}

const ICON_FILE_AUDIO = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.7" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 9l10.5-3m0 6.553v3.75a2.25 2.25 0 01-1.632 2.163l-1.32.377a1.803 1.803 0 11-.99-3.467l2.31-.66a2.25 2.25 0 001.632-2.163zm0 0V2.25L9 5.25v10.303m0 0v3.75a2.25 2.25 0 01-1.632 2.163l-1.32.377a1.803 1.803 0 01-.99-3.467l2.31-.66A2.25 2.25 0 009 15.553z"/></svg>';
const ICON_FILE_VIDEO = '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.7" viewBox="0 0 24 24"><path stroke-linecap="round" d="M15.75 10.5l4.72-4.72a.75.75 0 011.28.53v11.38a.75.75 0 01-1.28.53l-4.72-4.72M4.5 18.75h9a2.25 2.25 0 002.25-2.25v-9a2.25 2.25 0 00-2.25-2.25h-9A2.25 2.25 0 002.25 7.5v9a2.25 2.25 0 002.25 2.25z"/></svg>';

function folderRowHtml(f, depth, collapsed) {
  const count = meetingsInFolderTree(f.id).length;
  const open = !collapsed.has(f.id);
  return `
    <div data-click="toggleFolderCollapsed" data-click-args='[${f.id}]' tabindex="0" role="button" data-contextmenu="openFolderMenu" data-contextmenu-args='[{"$": "event"}, ${f.id}]'
         ${f.system_key ? '' : `draggable="true" data-dragstart="libraryDragStart" data-dragstart-args='[{"$": "event"}, "f", ${f.id}]'`}
         data-dragover="libraryDragOver" data-dragover-args='[{"$": "event"}, ${f.id}]' data-dragleave="libraryDragLeave" data-dragleave-args='[{"$": "event"}]' data-drop="libraryDrop" data-drop-args='[{"$": "event"}, ${f.id}]'
         data-folder-row="${f.id}" class="folder-row group flex items-center gap-1.5 pr-2 py-1.5 rounded-lg cursor-pointer text-apple-label hover:bg-white/5 transition"
         style="padding-left:${6 + depth * 14}px" title="${escapeHtml(folderName(f))}">
      <span class="shrink-0 text-apple-tertiary ${open ? 'rotate-90' : ''}">${ICON_CHEVRON}</span>
      <span class="shrink-0 ${f.system_key ? 'text-apple-blue' : 'text-apple-secondary'}">${folderIcon(f)}</span>
      <span class="text-[12px] font-semibold truncate flex-1">${escapeHtml(folderName(f))}</span>
      ${!open && libHere().folders.has(f.id) ? `<span class="lib-here-dot" title="${escapeHtml(t('tipLibHere'))}"></span>` : ''}
      <span class="text-[11px] font-mono text-apple-tertiary">${count}</span>
      <button data-click="openFolderMenu" data-click-args='[{"$": "event"}, ${f.id}]' title="${escapeHtml(t('tipFolderMenu'))}"
        class="row-more opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 px-1 rounded hover:bg-black/20 text-xs shrink-0 transition">•••</button>
    </div>`;
}

// A recording that is running has a row at the top of the library: its time, and a click opens the
// studio with its captions
function libLiveRowHtml() {
  // After «Стоп» the tracks are mixed and the echo is taken out (minutes for a long meeting): the row
  // stays, saying so, until the recording is in the list
  if (!isRecording() && state.recSaving) {
    return `
    <div data-click="openLiveStudio" tabindex="0" role="button" class="lib-live-row is-saving${state.appView === 'studio' ? ' is-current' : ''}" title="${escapeHtml(t('libSavingTip'))}">
      <span class="lib-live-dot" aria-hidden="true"></span>
      <span class="flex-1 min-w-0">
        <span class="lib-live-title">${escapeHtml(state.recSaving.title || t('studioRecording'))}</span>
        <span class="lib-live-sub">${escapeHtml(t('libSavingSub'))}</span>
      </span>
    </div>`;
  }
  const title = (document.getElementById('record-title-input')?.value || '').trim();
  const timer = document.getElementById('studio-timer')?.textContent || '';
  // In the studio it is what is open: lit; with another recording open it steps back
  const cur = state.appView === 'studio' ? ' is-current' : '';
  return `
    <div data-click="openLiveStudio" tabindex="0" role="button" class="lib-live-row${cur}" title="${escapeHtml(t('libLiveTip'))}">
      <span class="lib-live-dot" aria-hidden="true"></span>
      <span class="flex-1 min-w-0">
        <span class="lib-live-title">${escapeHtml(title || t('studioRecording'))}</span>
        <span class="lib-live-sub">${escapeHtml(title ? t('studioRecording') + ' · ' + t('libLiveSub') : t('libLiveSub'))}</span>
      </span>
      <span id="lib-live-time" class="lib-live-time">${escapeHtml(timer)}</span>
    </div>`;
}

function syncLibLiveRow() {
  const rec = isRecording() ? 'rec' : state.recSaving ? 'saving' : '';
  if (rec !== (state._libLive || '')) {
    state._libLive = rec;
    renderMeetingsSidebar();
  }
  const el = document.getElementById('lib-live-time');
  if (el) el.textContent = document.getElementById('studio-timer').textContent;
}

function openLiveStudio() {
  switchAppView('studio');
  studioTab('text');
}

// The old sidebar is hidden for good (styles.css, #app-sidebar): its list of recordings and its queue are not
// drawn. For a library of 1200 recordings the list was 22 000 elements, drawn at the start and again at each
// change of the selection, each progress and each second of the queue (audit K19)
function sidebarShown() {
  const aside = document.getElementById('app-sidebar');
  return !!aside && aside.getClientRects().length > 0;
}

function renderMeetingsSidebar() {
  (state.libPendingHides || []).forEach(hide => hide());  // removals still waiting on «Отменить»
  const listEl = document.getElementById('meetings-list');
  if (!sidebarShown()) {
    if (listEl && listEl.firstChild) { listEl._keyed = false; listEl.innerHTML = ''; }
    return;
  }
  renderLibFilterUi();

  const filtering = libFilterCount() > 0;
  const shownIds = filtering ? new Set(state.meetings.filter(libFilterMatch).map(m => m.id)) : null;
  const filterEmpty = () => `<div class="px-3 py-8 text-center text-xs text-apple-tertiary space-y-2">`
    + `<div>${escapeHtml(t('libFilterNone'))}</div><button class="lib-filter-reset" ${pageCall('click', 'resetLibFilters')}>${escapeHtml(t('libFilterResetAll'))}</button></div>`;

  if (state.globalSearchQuery && state.globalSearchResults) {
    const results = filtering ? state.globalSearchResults.filter(item => shownIds.has(item.meeting_id)) : state.globalSearchResults;
    const askHtml = `
      <button data-click="askLibraryAboutSearch" title="${escapeHtml(t('tipLibraryAsk'))}"
        class="w-full mb-1.5 px-2.5 py-2 rounded-lg border border-apple-blue/30 bg-apple-blue/10 hover:bg-apple-blue/20 text-left text-[11.5px] text-white transition flex items-center gap-2">
        ${SVG_SPARK}<span class="truncate">${escapeHtml(t('libraryAskFromSearch'))}</span>
      </button>`;
    if (results.length === 0) {
      listEl._keyed = false;
      listEl.innerHTML = askHtml + (filtering && state.globalSearchResults.length ? filterEmpty()
        : `<div class="px-3 py-8 text-center text-xs text-apple-tertiary">${escapeHtml(t('noMatches'))}</div>`);
      return;
    }
    listEl._keyed = false;
    listEl.innerHTML = askHtml + results.map(item => `
      <div class="rounded-lg bg-white/[0.03] border apple-border p-2.5 space-y-1.5 mb-1.5">
        <div data-click="openMeeting" data-click-args='[${item.meeting_id}, true]' tabindex="0" role="button"
             title="${escapeHtml(item.title)}"
             class="text-xs font-semibold text-white hover:text-apple-blue cursor-pointer truncate">
          ${escapeHtml(item.title)}
        </div>
        ${(item.hits || []).map(h => `
          <div data-click="openLibraryHit" data-click-args='[${Number(item.meeting_id) || 0}, ${Number(h.start) || 0}]' tabindex="0" role="button"
               title="${escapeHtml(t('tipSeekTimestamp'))}"
               class="px-2 py-1 rounded bg-black/30 hover:bg-apple-blue/20 cursor-pointer text-[11.5px] transition">
            <div class="flex items-center justify-between text-[11px] text-apple-blue font-mono">
              <span>${escapeHtml(h.speaker)}${h.semantic ? ` <span class="text-apple-tertiary" title="${escapeHtml(t('tipSemanticHit'))}">· ${escapeHtml(t('semanticHit'))}</span>` : ''}</span>
              <span>${formatTime(h.start)}</span>
            </div>
            <div class="text-apple-label/90 line-clamp-2 mt-0.5">${highlightSearch(escapeHtml(h.text), state.globalSearchQuery)}</div>
          </div>
        `).join('')}
      </div>
    `).join('');
    return;
  }

  const folders = state.folders || [];
  const live = isRecording() || state.recSaving ? libLiveRowHtml() : '';
  if (state.meetings.length === 0 && !folders.some(f => !f.system_key)) {
    listEl._keyed = false;
    listEl.innerHTML = live + (live ? '' : `<div class="px-3 py-8 text-center text-xs text-apple-tertiary">${t('noRecordings')}</div>`);
    return;
  }

  if (filtering && !shownIds.size) {
    listEl._keyed = false;
    listEl.innerHTML = live + filterEmpty();
    return;
  }
  const known = new Set(folders.map(f => f.id));
  const byFolder = new Map();
  for (const m of state.meetings) {
    if (filtering && !shownIds.has(m.id)) continue;
    const key = known.has(m.folder_id) ? m.folder_id : null;
    if (!byFolder.has(key)) byFolder.set(key, []);
    byFolder.get(key).push(m);
  }
  const prefs = libPrefs();
  for (const list of byFolder.values()) list.sort(libComparator(prefs));
  // Every row is a keyed part: a progress event then replaces only the row that changed
  const parts = live ? [['live', live]] : [];
  const datesCollapsed = collapsedDates();
  const dateIds = [];
  const rowDepth = new Map();  // for renderSidebarRow
  const items = (list, depth, groupKey, byDate = prefs.group !== 'none') => {
    if (!list || !list.length) return;
    if (byDate) {
      const buckets = new Map();
      for (const m of list) {
        const k = libDateKey(m, prefs.group);
        if (!buckets.has(k)) buckets.set(k, []);
        buckets.get(k).push(m);
      }
      // by feature: the features by name, the recordings without one last
      const entries = prefs.group === 'feature'
        ? [...buckets].sort(([a], [b]) => (!a) - (!b) || _libCollator.compare(libDateLabel(a, 'feature'), libDateLabel(b, 'feature')))
        : buckets;
      for (const [k, ms] of entries) {
        const id = `${groupKey}:${k}`;
        dateIds.push(id);
        const open = !datesCollapsed.has(id);
        parts.push([`d${id}`, dateRowHtml(id, libDateLabel(k, prefs.group), ms.length, depth, open)]);
        if (open) items(ms, depth + 1, `${groupKey}_${k}`, false);
      }
      return;
    }
    if (prefs.view === 'grid') {
      parts.push([`g${groupKey}`, `<div class="lib-grid" style="padding-left:${6 + depth * 14}px">${list.map(meetingTileHtml).join('')}</div>`]);
      return;
    }
    for (const m of list) {
      rowDepth.set(m.id, depth);
      parts.push([`m${m.id}`, prefs.view === 'compact' ? meetingCompactRowHtml(m, depth) : meetingRowHtml(m, depth)]);
    }
  };
  const collapsed = collapsedFolders();
  const walk = (parentId, depth) => {
    for (const f of sortedFolders(parentId)) {
      // An empty system folder only takes room
      if (f.system_key && !meetingsInFolderTree(f.id).length && !sortedFolders(f.id).length) continue;
      if (filtering && !meetingsInFolderTree(f.id).some(m => shownIds.has(m.id))) continue;
      parts.push([`f${f.id}`, folderRowHtml(f, depth, collapsed)]);
      if (collapsed.has(f.id)) continue;
      walk(f.id, depth + 1);
      items(byFolder.get(f.id), depth + 1, f.id);
    }
  };
  walk(null, 0);
  items(byFolder.get(null), 0, 'root');
  // The day groups of folded folders are not built: the ones seen so far count for "fold all"
  state._libDateIds = [...new Set([...(state._libDateIds || []), ...dateIds])];
  listEl.classList.toggle('lib-badges-all', prefs.badges === 'all');
  patchKeyedList(listEl, parts);
  listEl._rowDepth = rowDepth;
  renderLibFoldButton();
}

// One recording's row drawn again in place (its progress changed). false: the list must be drawn whole
// (not the keyed list of rows: the grid, a search, a list never drawn)
function renderSidebarRow(id) {
  const listEl = document.getElementById('meetings-list');
  const m = state.meetings.find(x => x.id === id);
  const view = libPrefs().view;
  if (!listEl || !listEl._keyed || !listEl._rowDepth || !m || view === 'grid') return false;
  const key = `m${id}`;
  const el = listEl.querySelector(`:scope > [data-key="${key}"]`);
  if (!el) return !listEl._rowDepth.has(id);  // folded or filtered out: nothing to draw
  const depth = listEl._rowDepth.get(id) ?? 0;
  const html = view === 'compact' ? meetingCompactRowHtml(m, depth) : meetingRowHtml(m, depth);
  if (listEl._html.get(key) === html) return true;
  const tpl = document.createElement('template');
  tpl.innerHTML = html.trim();
  const fresh = tpl.content.firstElementChild;
  fresh.dataset.key = key;
  el.replaceWith(fresh);
  listEl._html.set(key, html);
  return true;
}

// Updates a list from [key, html] parts, touching only the elements whose html changed and
// moving the rest into place: thumbnails are not reloaded and hover states survive an update
function patchKeyedList(box, parts) {
  if (!box._keyed) {
    box.innerHTML = '';
    box._keyed = true;
    box._html = new Map();
  }
  const old = new Map([...box.children].map(el => [el.dataset.key, el]));
  const make = (key, html) => {
    const tpl = document.createElement('template');
    tpl.innerHTML = html.trim();
    const el = tpl.content.firstElementChild;
    el.dataset.key = key;
    return el;
  };
  let prev = null;
  for (const [key, html] of parts) {
    let el = old.get(key);
    if (!el) {
      el = make(key, html);
    } else if (box._html.get(key) !== html) {
      const fresh = make(key, html);
      el.replaceWith(fresh);
      el = fresh;
    }
    old.delete(key);
    box._html.set(key, html);
    const want = prev ? prev.nextElementSibling : box.firstElementChild;
    if (el !== want) box.insertBefore(el, want);
    prev = el;
  }
  for (const [key, el] of old) {
    el.remove();
    box._html.delete(key);
  }
}

// --- Files dragged onto the window: a full-window overlay shows that they can be dropped ---
// The same list as MEDIA_EXTENSIONS of the server (app/paths.py)
const MEDIA_EXT = /\.(mp4|mkv|mov|webm|avi|m4v|mpg|mpeg|3gp|wmv|flv|mp3|wav|m4a|aac|flac|ogg|oga|opus|wma|amr|aiff?|mka)$/i;
let _dragDepth = 0;
let _dragSupported = true;

function isFileDrag(e) {
  return !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
}

function isMediaFile(file) {
  return /^(audio|video)\//.test(file.type || '') || MEDIA_EXT.test(file.name || '');
}

// While dragging only MIME types are known (no names); an empty type is given the benefit of the doubt
function dragLooksSupported(e) {
  const items = Array.from(e.dataTransfer.items || []).filter(i => i.kind === 'file');
  return !items.length || items.some(i => !i.type || /^(audio|video)\//.test(i.type));
}

function showDropOverlay(supported) {
  const el = document.getElementById('drop-overlay');
  el.classList.toggle('unsupported', !supported);
  document.getElementById('drop-overlay-title').textContent = t(supported ? 'dropOverlayTitle' : 'dropOverlayUnsupported');
  document.getElementById('drop-overlay-sub').textContent = t(supported ? 'dropOverlaySub' : 'dropOverlayFormats');
  el.classList.remove('hidden');
}

function hideDropOverlay() {
  _dragDepth = 0;
  document.getElementById('drop-overlay')?.classList.add('hidden');
}

document.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  _dragDepth++;
  if (_dragDepth === 1) {
    _dragSupported = dragLooksSupported(e);
    showDropOverlay(_dragSupported);
  }
});
document.addEventListener('dragleave', (e) => {
  if (!isFileDrag(e)) return;
  _dragDepth = Math.max(0, _dragDepth - 1);
  if (_dragDepth === 0) hideDropOverlay();
});
document.addEventListener('drop', hideDropOverlay, true);
document.addEventListener('dragend', hideDropOverlay);

function onWindowDragOver(e) {
  e.preventDefault();
  if (isFileDrag(e)) e.dataTransfer.dropEffect = _dragSupported ? 'copy' : 'none';
}

async function dropMediaFiles(e) {
  e.preventDefault();
  hideDropOverlay();
  const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
  if (!files.length) return;
  const media = files.filter(isMediaFile);
  if (media.length < files.length) {
    const skipped = files.filter(f => !isMediaFile(f)).map(f => f.name).slice(0, 3).join(', ');
    showToast(t('dropSkipped').replace('{names}', () => skipped));
  }
  if (!media.length) return;
  const paths = await nativeDropPaths(media);  // added where they are (importdlg.js)
  if (paths) importPaths(paths);
  else handleFileSelect(media);
}

function handleGlobalDrop(e) {
  dropMediaFiles(e);
}

function handleFileDrop(e) {
  dropMediaFiles(e);
}

function requireRecognitionModel() {
  if (document.getElementById('upload-model').value) return true;
  showToast(t('noModelInstalled'), { label: t('settings'), onClick: () => openModal('settings', 'recognition') });
  return false;
}

// Sends files to the server; `source` tells a recording made here from an imported file (they go to
// different folders on disk and in the library). The file dates are sent too: for an imported file
// the date it was last modified is the closest to when the meeting took place. The import window
// (importdlg.js) gives its model, language, speakers and processing; without them the defaults of
// the window's lists are used, and the server takes the processing from the settings.
async function uploadFiles(fileList, opts = {}) {
  if (opts.source !== 'recording' && !requireRecognitionModel()) return;
  const fd = new FormData();
  for (const f of fileList) {
    fd.append('files', f);
    fd.append('last_modified', String(f.lastModified || 0));
  }
  fd.append('model_name', opts.model ?? document.getElementById('upload-model').value);
  fd.append('language', opts.language ?? document.getElementById('upload-language').value);
  fd.append('num_speakers', opts.source === 'recording' ? '0' : String(opts.speakers ?? document.getElementById('upload-speakers').value));
  fd.append('source', opts.source || 'import');
  if (opts.processing) fd.append('processing', JSON.stringify(opts.processing));
  if (opts.title) fd.append('title', opts.title);
  if (opts.folderId != null) fd.append('folder_id', String(opts.folderId));
  // XMLHttpRequest, not fetch: it tells how much of the files went (opts.onProgress, 0…1)
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/meetings/upload');
    if (opts.onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable && e.total) opts.onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data.created || []);
      else reject(new Error(serverText(data.detail) || `HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error(t('uploadFailed')));
    xhr.send(fd);
  });
}

// Files go to the library in the background: the window that sent them is closed already, the drawer
// «Обработка» (queue.js) shows a row for each file at once, then how much of it went, then the steps of its
// recording; the list shows them, the first one opened if the library is still in view
async function uploadInBackground(files, opts, after) {
  const name = files.length === 1 ? files[0].name : plural(files.length, t('impItemsForms'));
  const rows = qdImportStart(files.map(f => ({ name: f.name, size: f.size || 0 })), 'check');
  const total = files.reduce((s, f) => s + (f.size || 0), 0) || 1;
  let last = -1;
  try {
    const created = await uploadFiles(files, { ...opts, onProgress: (r) => {
      const pct = Math.floor(r * 100);
      if (pct === last) return;
      last = pct;
      // one request for all the files: each file's share of the bytes sent, in the order they go;
      // all sent: the app is writing the files and putting them in the queue
      let before = 0;
      rows.forEach((row, i) => {
        const size = files[i].size || 0;
        const p = r >= 1 ? 100 : size ? Math.max(0, Math.min(100, Math.floor((r * total - before) / size * 100))) : 0;
        before += size;
        row.pct = p;
        row.phase = p >= 100 ? 'save' : p > 0 ? 'copy' : 'wait';
      });
      qdImportChanged();
    } });
    qdImportMade(rows, created || []);
    if (after) await after(created || []);
    return created || [];
  } catch (err) {
    const why = humanError(err.message || err).short;
    qdImportFailed(rows, why);
    showError(`${t('impUploadFailed').replace('{name}', () => name)}: ${why}`);
    return [];
  }
}

// Files chosen or dropped: into the open import window, into a new one (it asks the processing), or
// straight to the queue with the settings when the user said not to ask
async function handleFileSelect(fileList) {
  if (!fileList || fileList.length === 0) return;
  if (impIsOpen()) { impAddFiles(fileList); return; }
  if (askImportParams()) { openImportDialog({ files: fileList }); return; }
  if (!requireRecognitionModel()) return;
  const files = Array.from(fileList);
  document.getElementById('file-input').value = '';
  return uploadInBackground(files, { source: 'import' }, async (created) => {
    if (!created.length) return;
    switchAppView('library');
    await loadMeetingsList();
    await selectMeeting(created[0].id, true);
  });
}

// --- Sidebar width: dragged on its right edge, kept per computer ---
const SIDEBAR_MIN = 240, SIDEBAR_MAX = 560, SIDEBAR_DEFAULT = 312;
const MAIN_MIN = 800;  // the recording toolbar and the player need this much next to the sidebar

function setSidebarWidth(w, save) {
  const aside = document.getElementById('app-sidebar');
  if (!aside) return;
  w = Math.round(Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.min(w, viewW() - MAIN_MIN))));
  aside.style.width = `${w}px`;
  if (save) try { localStorage.setItem('verbaliox_sidebar_width', String(w)); } catch (e) {}
}

(function initSidebarResize() {
  // A smaller window takes the room from the sidebar first (the saved width comes back when it grows)
  window.addEventListener('resize', () => {
    let saved = SIDEBAR_DEFAULT;
    try { saved = Number(localStorage.getItem('verbaliox_sidebar_width')) || SIDEBAR_DEFAULT; } catch (e) {}
    setSidebarWidth(saved, false);
  });
  try { const w = Number(localStorage.getItem('verbaliox_sidebar_width')); if (w) setSidebarWidth(w, false); } catch (e) {}
  const handle = document.getElementById('sidebar-resizer');
  if (!handle) return;
  handle.addEventListener('dblclick', () => setSidebarWidth(SIDEBAR_DEFAULT, true));
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
    document.body.classList.add('sidebar-dragging');
    // The width follows the pointer from where it took the handle (no jump of a few pixels on the
    // press), and the drag ends also when the capture is lost (Alt+Tab), never leaving the page unselectable
    const sb = document.getElementById('app-sidebar').getBoundingClientRect();
    const grab = e.clientX - sb.right;
    const widthAt = (ev) => zpx(ev.clientX - grab - sb.left);
    const move = (ev) => setSidebarWidth(widthAt(ev), false);
    const up = (ev) => {
      setSidebarWidth(widthAt(ev), true);
      handle.classList.remove('dragging');
      document.body.classList.remove('sidebar-dragging');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('lostpointercapture', up);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('lostpointercapture', up);
  });
})();

// A thumbnail that could not be read gives way to the video icon
function tileIconFallback(el) {
  el.replaceWith(Object.assign(document.createElement('span'), { className: 'lib-tile-icon', innerHTML: ICON_FILE_VIDEO }));
}

// "Ask the assistant" from the search results: about everything found
function askLibraryAboutSearch() {
  openLibraryAsk(state.globalSearchQuery, { type: 'all' });
}

// A search hit: the library, the recording, the moment
function openLibraryHit(meetingId, sec) {
  switchAppView('library');
  selectMeetingAndSeek(meetingId, sec);
}
