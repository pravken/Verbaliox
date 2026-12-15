// Verbaliox page script: the shell. The top bar (record at once, the parts of the app, the open
// recording), the views of the main area, the status bar. docs/redesign-plan.md tells how a view plugs in.
// The parts are classic scripts sharing one global scope, loaded in order by index.html.

// --- Views of the main area ---
// "library" is the open recording (its transcript, analysis and speakers); its name stays for the
// many places that open a recording. Ctrl+1…5 follow the top bar (video.js).
const APP_VIEWS = ['home', 'library', 'tasks', 'studio', 'ask', 'settings', 'libtable', 'dashboard', 'dict', 'people'];
const VIEW_HOOKS = {};

// A view of a package: show() runs each time it comes on screen, hide() when another one does,
// refresh() when the list of recordings changed while it is on screen
function registerView(name, hooks) {
  VIEW_HOOKS[name] = hooks || {};
}

// What the views refresh for: a recording added, removed, renamed, finished or analysed — not the
// progress of one being processed, which the list is polled for every 2 s
function librarySignature() {
  return (state.meetings || []).map(m => `${m.id}:${m.status}:${m.title || ''}:${m.completed_at || ''}:${m.has_summary ? 1 : 0}`).join('|');
}

// The list of recordings was loaded again (loadMeetingsList): the bar and the view on screen follow;
// refresh(changed) says whether anything but the progress changed
function onLibraryChanged() {
  renderTopbar();
  refreshTasksCount();
  const sig = librarySignature(), changed = sig !== state.librarySig;
  state.librarySig = sig;
  VIEW_HOOKS[state.appView]?.refresh?.(changed);
}

function switchAppView(view) {
  if (!APP_VIEWS.includes(view)) view = 'library';
  const prev = state.appView;
  if (state.theatre && view !== 'library') exitTheatre();
  if (prev && prev !== view) {
    if (prev !== 'settings') state.prevView = prev;  // where the settings page goes back to
    if (prev === 'settings') leaveSettingsPage();
    VIEW_HOOKS[prev]?.hide?.();
  }
  state.appView = view;
  // the library marks what the main area shows (library.js libSelectionShown, the running recording)
  if (prev !== view && typeof renderMeetingsSidebar === 'function' && state.meetings) renderMeetingsSidebar();
  // audit 8.8: the open settings page is marked on its button, like the current tab
  document.getElementById('sb-settings-btn')?.classList.toggle('sb-on', view === 'settings');
  // The sidebar always shows the library; the main area shows the chosen part
  for (const v of APP_VIEWS) document.getElementById(`${v}-view`)?.classList.toggle('hidden', v !== view);
  if (prev && prev !== view) animateIn(document.getElementById(`${view}-view`));  // it fades in
  if (view === 'ask') loadPeople();
  hideContextMenu();
  hideFolderMenu();
  if (view === 'studio') {
    prepareStudio();
    syncStudioCaptions();
  } else if (studio.focus) {
    toggleStudioFocus(false);
  }
  if (view === 'ask') {
    renderAskScope();
    renderAskThread();
    nextFrame(() => document.getElementById('library-question').focus());
  }
  // Reached without openModal (another script switching to it): the page needs its content
  if (view === 'settings' && document.getElementById('modal-settings')?.classList.contains('hidden')) openModal('settings');
  VIEW_HOOKS[view]?.show?.();
  updateRecordButtonState();
  renderTopbar();
  navRecord();
  if (typeof playerDockSync === 'function') playerDockSync();  // the player of what plays is docked away from its recording
  if (document.getElementById('toast')?.children.length) liftToasts();  // a notice shown stays clear of the new view
}

// --- «Назад» / «Вперёд» of the mouse (and Alt+← / Alt+→) inside the app (reported by the user: the window
// went back to its loading page). The places visited: the page, the recording open and its tab ---
const NAV = { back: [], fwd: [], last: null, moving: false, at: 0 };

function navPlace() {
  return { view: state.appView || 'dashboard', meeting: state.activeMeeting ? state.activeMeeting.id : 0,
    tab: state.activeWorkspaceTab || 'transcript' };
}

function navSame(a, b) {
  if (!a || !b || a.view !== b.view) return false;
  return a.view !== 'library' || (a.meeting === b.meeting && a.tab === b.tab);
}

function navRecord() {
  if (NAV.moving) return;
  const p = navPlace();
  p.t = Date.now();
  if (navSame(NAV.last, p)) { NAV.last = p; return; }
  // a step on the way (the library shown, then the recording opened in it a moment later): one place
  if (NAV.last && NAV.last.view === p.view && p.t - NAV.last.t < 600) { NAV.last = p; return; }
  if (NAV.last) {
    NAV.back.push(NAV.last);
    if (NAV.back.length > 50) NAV.back.shift();
    NAV.fwd = [];
  }
  NAV.last = p;
  navButtons();
}

// The strip's ‹ › follow the steps there are
function navButtons() {
  const b = document.getElementById('nav-back'), f = document.getElementById('nav-fwd');
  if (b) b.disabled = !NAV.back.length;
  if (f) f.disabled = !NAV.fwd.length;
}

async function navGo(dir) {
  const from = dir < 0 ? NAV.back : NAV.fwd, to = dir < 0 ? NAV.fwd : NAV.back;
  // an open menu or window goes first («Назад» closes it), the page after
  if (dir < 0 && document.getElementById('tk-pop')) { tkClosePop(); return; }
  const modal = document.querySelector('[id^="modal-"]:not(#modal-settings):not(.hidden)');
  if (dir < 0 && modal) { closeModal(modal.id.slice(6)); return; }
  const p = from.pop();
  if (!p) return;
  if (NAV.last) to.push(NAV.last);
  NAV.moving = true;
  try {
    if (p.view === 'library' && p.meeting && (!state.activeMeeting || state.activeMeeting.id !== p.meeting)
        && (state.meetings || []).some(m => m.id === p.meeting)) {
      await selectMeeting(p.meeting, true);
    }
    switchAppView(p.view);
    if (p.view === 'library' && p.tab && state.activeWorkspaceTab !== p.tab) switchWorkspaceTab(p.tab);
  } finally {
    NAV.moving = false;
    NAV.last = Object.assign(navPlace(), { t: 0 });
    navButtons();
  }
}

// The mouse's side buttons: 3 back, 4 forward. Their default (the WebView's history) is stopped.
for (const type of ['mousedown', 'mouseup', 'auxclick']) {
  document.addEventListener(type, e => {
    if (e.button !== 3 && e.button !== 4) return;
    e.preventDefault();
    if (type === 'mouseup') { NAV.at = Date.now(); navGo(e.button === 3 ? -1 : 1); }
  });
}
document.addEventListener('keydown', e => {
  if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
  e.preventDefault();
  NAV.at = Date.now();
  navGo(e.key === 'ArrowLeft' ? -1 : 1);
});
// Should the WebView go back in its history all the same, it stays on this page: an entry of its own is
// kept on top, and a «back» to it is taken as the app's «Назад»
history.pushState({ vx: 1 }, '', location.href);
window.addEventListener('popstate', () => {
  history.pushState({ vx: 1 }, '', location.href);
  if (Date.now() - NAV.at > 400) navGo(-1);  // not when the mouse handler did it already
});

// The tabs of the open recording, in the top bar: transcript | summary (analysis) | speakers | info
function openRecordTab(tab) {
  if (!state.activeMeeting) { switchAppView('home'); return; }
  switchAppView('library');
  switchWorkspaceTab(tab);
}

// --- The top bar ---
function renderTopbar() {
  const view = state.appView || 'home';
  const tab = state.activeWorkspaceTab || 'transcript';
  const set = (id, on) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle('tb-active', on);
    if (on) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  };
  set('nav-tasks', view === 'dashboard' || view === 'tasks');  // the tasks' page opens from the dashboard
  set('nav-studio', view === 'studio');
  updateRecordButtonState();  // the recording's tab: shown while it records or its settings are open
  set('nav-ask', view === 'ask');
  const m = state.activeMeeting;
  // Audit 8.5: the tabs of a recording appear once you have opened one, not for the one picked at start
  if (view === 'library') state.recordSeen = true;
  document.getElementById('tb-record')?.classList.toggle('hidden', !m || !state.recordSeen);
  set('nav-transcript', view === 'library' && tab === 'transcript');
  set('nav-summary', view === 'library' && tab === 'summary');
  set('nav-speakers', view === 'library' && tab === 'speakers');
  set('nav-info', view === 'library' && tab === 'info');
  syncAnalysisMark();
  if (m) {
    // the sections made (summaries["error"] is the last failure, not a section)
    const ready = Object.entries(m.summaries || {}).filter(([k, v]) => k !== 'error' && typeof v === 'string' && v.trim()).length;
    badge('nav-summary-n', ready);
    badge('nav-speakers-n', Object.keys(m.speakers || {}).length);
  }
  scheduleFitTopbar();
  placeTabIndicators();
  renderRail();
  if (typeof renderStrip === 'function') renderStrip();  // the strip of the meeting (pult.js)
}

// --- The rail of the sections (parts/rail.html) ---
// The section on screen is marked, and the bar at the edge moves to it from the one left; an open recording
// belongs to «Записи», the settings page to «Настройки»
const RAIL_OF_VIEW = { home: 'rail-home', dashboard: 'rail-dashboard', libtable: 'rail-libtable', library: 'rail-libtable',
  tasks: 'rail-tasks', ask: 'rail-ask', settings: 'sb-settings-btn', dict: 'rail-dict', people: 'rail-people' };
let _railOn = '';
function renderRail() {
  const rail = document.getElementById('app-rail');
  if (!rail) return;
  const id = RAIL_OF_VIEW[state.appView] || '';
  if (id === _railOn) return;
  const was = _railOn;
  _railOn = id;
  for (const b of rail.querySelectorAll('.rail-btn')) {
    const on = b.id === id;
    b.classList.toggle('rail-on', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  const on = id && document.getElementById(id);
  if (id) requestAnimationFrame(() => animateHeadIcon(state.appView));
  if (!placeRailIndicator(!was)) return;
  if (was && was !== id) {  // the icon of the section chosen gives a small press
    on.classList.remove('rail-pick'); void on.offsetWidth; on.classList.add('rail-pick');
  }
}

// The icon in the section's head is the rail button's own, with its motion (asked by the user): under the pointer, and
// once as the section opens
const HEAD_TILE_OF_VIEW = { dashboard: '#dashboard-view .vx-stile', libtable: '#libtable-view .vx-stile', library: '#libtable-view .vx-stile',
  tasks: '#tasks-view .vx-stile', people: '#people-view .vx-stile', dict: '#dict-view .vx-stile', settings: '.settings-page .sx-head-ic' };
function animateHeadIcon(view) {
  const sel = HEAD_TILE_OF_VIEW[view];
  if (!sel) return;  // «Сегодня» has its date tile, «Ассистент» no head tile
  const tile = document.querySelector(sel);
  const src = document.getElementById(RAIL_OF_VIEW[view] || '')?.querySelector('svg');
  if (!tile || !src) return;
  if (!tile.classList.contains('ri-host')) {  // the rail's drawing, its parts named for their motion
    const svg = src.cloneNode(true);
    svg.removeAttribute('id');
    svg.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
    tile.replaceChildren(svg);
    tile.classList.add('ri-host');
  }
  tile.classList.remove('ri-play'); void tile.offsetWidth; tile.classList.add('ri-play');
  clearTimeout(tile._riTimer);
  tile._riTimer = setTimeout(() => tile.classList.remove('ri-play'), 900);
}

// The bar at the rail's edge on the section's button; still: placed at once, not moved (the first one, a resize: the
// buttons change height at 1180 px, and the bar stayed where the button had been)
function placeRailIndicator(still) {
  const rail = document.getElementById('app-rail');
  const ind = rail && rail.querySelector('.rail-ind');
  let on = _railOn && document.getElementById(_railOn);
  if (on && !on.offsetParent) on = document.getElementById('rail-more');  // «Основное»: a section of «Ещё»
  if (!ind) return false;
  if (!on) { ind.style.opacity = '0'; return false; }
  ind.classList.toggle('rail-ind-still', !!still);
  Object.assign(ind.style, { top: `${on.offsetTop + 8}px`, height: `${on.offsetHeight - 16}px`, opacity: '1' });
  return true;
}
window.addEventListener('resize', () => placeRailIndicator(true));

// The interface: «Всё» (every tool) or «Основное» (the main ones: no «Обзор», «Задачи», «Люди», «Словарь» in the rail,
// they are under «Ещё»; no «Студия» beside «Запись»). The setting ui_level; remembered here too so the window
// does not show the other interface for a moment while the settings load
function applyUiLevel(level) {
  const basic = level === 'basic';
  document.documentElement.dataset.uiLevel = basic ? 'basic' : 'full';
  try { localStorage.setItem('verbaliox_ui_level', basic ? 'basic' : 'full'); } catch (e) {}
  const b = document.getElementById('rail-level');
  if (b) {
    b.setAttribute('aria-checked', String(basic));
    b.title = t(basic ? 'rlTipLevelOn' : 'rlTipLevelOff');
  }
  placeRailIndicator(true);
  if (typeof impPlaceLevel === 'function') impPlaceLevel();  // the import window: the language where the level shows it
  // the sections drawn by script (the table of «Записи», «Сегодня», the open recording) draw themselves again
  window.dispatchEvent(new CustomEvent('vx-ui-level', { detail: basic ? 'basic' : 'full' }));
}
(() => { let v = null; try { v = localStorage.getItem('verbaliox_ui_level'); } catch (e) {} if (v) applyUiLevel(v); })();

async function toggleUiLevel() {
  const s = (state.system && state.system.settings) || {};
  const next = s.ui_level === 'basic' ? 'full' : 'basic';
  applyUiLevel(next);
  if (state.system) state.system.settings = { ...s, ui_level: next };
  const res = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { ui_level: next } }) }).catch(() => null);
  if (!res || !res.ok) showError(t('errorGeneric'));
}

// «Ещё» of «Основное»: the sections it does not show in the rail
function openRailMore() {
  const btn = document.getElementById('rail-more');
  const r = btn.getBoundingClientRect();
  setTimeout(() => openTextMenuAt([
    { label: t('rlOverview'), key: 'Ctrl+2', run: () => switchAppView('dashboard') },
    { label: t('rlTasks'), key: 'Ctrl+4', run: () => switchAppView('tasks') },
    { label: t('rlPeople'), key: 'Ctrl+5', run: () => openContacts() },
    { label: t('dictionary'), run: () => openDictionary() },
  ], r.right + 6, r.top, { owner: btn }), 0);
}

// The highlight of the chosen tab in a group moves to it (chosen with the user): one element under the
// tabs, placed on the chosen one; none chosen in the group (a recording open, under the app's views), it fades
function placeTabIndicators() {
  requestAnimationFrame(() => {
    for (const g of document.querySelectorAll('#tb-main, #tb-record')) {
      let ind = g.querySelector(':scope > .tb-ind');
      if (!ind) { ind = document.createElement('i'); ind.className = 'tb-ind'; ind.setAttribute('aria-hidden', 'true'); g.prepend(ind); g.classList.add('has-ind'); }
      const on = g.querySelector(':scope > .tb-active');
      if (!on || !on.offsetWidth) { ind.style.opacity = '0'; continue; }
      const first = ind.style.opacity !== '1';  // appearing: in place at once, no ride from where it was
      if (first) ind.classList.add('tb-ind-still');
      Object.assign(ind.style, { left: `${on.offsetLeft}px`, top: `${on.offsetTop}px`, width: `${on.offsetWidth}px`, height: `${on.offsetHeight}px`, opacity: '1' });
      if (first) requestAnimationFrame(() => ind.classList.remove('tb-ind-still'));
    }
  });
}
window.addEventListener('resize', placeTabIndicators);

// While the analysis of the open recording runs (a section asked for here, or the analysis after the
// transcription), the mark of «Анализ» in the bar turns and a dot pulses beside it (asked by the user)
function analysisRunning(m) {
  if (!m) return false;
  if (m.status === 'summarizing') return true;
  const own = `${m.id}:`;
  return !!state.anBusy && [...state.anBusy].some(k => k.startsWith(own));
}
function syncAnalysisMark() {
  const el = document.getElementById('nav-summary');
  if (!el) return;
  const on = analysisRunning(state.activeMeeting);
  if (el.classList.contains('tb-analysing') === on) return;
  el.classList.toggle('tb-analysing', on);
  el.title = on ? t('tipAnalysisRunning') : t('tipTabSummary');
}

// The bar fits the window at any width and interface scale: the steps of styles.css (tb-c1…tb-c6) are
// tried in turn until nothing sticks out
const TOPBAR_STEPS = ['tb-c1', 'tb-c2', 'tb-c3', 'tb-c4', 'tb-c5', 'tb-c6'];
let _topbarFitFor = '';
function fitTopbar() {
  const bar = document.getElementById('app-bar');
  if (!bar || !bar.offsetParent) return;
  // the same text in the same width: already fitted (renderTopbar runs every 1.5 s, and each fit makes
  // the browser lay the page out several times)
  const sig = `${window.innerWidth}|${devicePixelRatio}|${document.documentElement.style.zoom}|${bar.textContent}|${bar.querySelectorAll('.hidden').length}`;
  if (sig === _topbarFitFor) return;
  _topbarFitFor = sig;
  bar.classList.remove(...TOPBAR_STEPS);
  for (const step of TOPBAR_STEPS) {
    if (bar.scrollWidth <= bar.clientWidth + 1) break;
    bar.classList.add(step);
  }
}
let _fitTopbarFrame = 0;
function scheduleFitTopbar() {
  cancelAnimationFrame(_fitTopbarFrame);
  _fitTopbarFrame = requestAnimationFrame(fitTopbar);
}
window.addEventListener('resize', scheduleFitTopbar);

function badge(id, n) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = n ? String(n) : '';
  el.classList.toggle('hidden', !n);
  if (el.closest('#app-bar')) scheduleFitTopbar();
}

// The open tasks of the whole library, on the "Tasks" tab (refreshed with the list, at most every 10 s)
let _tasksCountAt = 0;
async function refreshTasksCount(force) {
  if (!force && Date.now() - _tasksCountAt < 10000) return;
  _tasksCountAt = Date.now();
  const data = await fetch('/api/tasks').then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!data || !Array.isArray(data.tasks)) return;
  // the user's own open tasks, by the same rule as «Мои» of «Задачи» (the server's «me»: the user's names and the
  // variants merged into them); everyone's while «Это я» is not set
  const items = data.tasks.filter(x => x.status === 'open');
  const me = (data.me || []).map(n => String(n).trim().toLocaleLowerCase()).filter(Boolean);
  const mine = me.length ? items.filter(x => me.includes(String(x.who || '').trim().toLocaleLowerCase())) : items;
  badge('nav-tasks-n', mine.length);
  // what needs the user today stands out (asked by the user: the count was barely seen): overdue or due
  // today, the badge turns orange and says how many
  const today = new Date().toLocaleDateString('sv');
  const hot = mine.filter(x => x.status !== 'done' && x.due_date && String(x.due_date) <= today).length;
  const el = document.getElementById('nav-tasks-n');
  if (el) {
    el.classList.toggle('tb-badge-hot', hot > 0);
    el.title = hot ? t('tbTasksHot').replace('{n}', () => hot) : t('tbTasksOpen').replace('{n}', () => mine.length);
  }
}

// The open recording changes in many places; the bar follows it without each of them calling it
setInterval(() => { if (!document.hidden) renderTopbar(); }, 1500);

// The ⋯ of the open recording: its details, rename, move, show the file, delete
// Audit 7.1. The ⋯ of the top bar opens the same full menu of the recording as the ⋯ at its title
function openRecordBarMenu(e) {
  e.stopPropagation();
  const m = state.activeMeeting;
  if (!m) return;
  const r = e.currentTarget.getBoundingClientRect();
  openRecordingContextMenu({ clientX: r.right, clientY: r.bottom + 4, preventDefault() {}, stopPropagation() {} }, m.id);
}

function openMoveRecordMenu(m, r) {
  const folders = [...(state.folders || [])].sort((a, b) => folderName(a).localeCompare(folderName(b), state.uiLang));
  openTextMenuAt(folders.map(f => ({
    label: folderName(f), on: (m.folder_id ?? null) === f.id,
    run: () => moveMeetingToFolder(m.id, f.id),
  })), r.right, r.bottom + 4, { right: true });
}

// --- Record at once: the red button of the top bar, with the last studio settings, in any view ---
let _quickRecResult = null;
let _quickRecHideTimer = null;

let _quickRecBusy = false;  // starting or saving: a second press waits for it

// The red button and «Стоп» of the top bar: one press starts or stops
async function shellQuickRecord() {
  if (_quickRecBusy) return;
  if (isRecording()) await shellRecordStop();
  else await shellRecordStart();
}

// A recording going on, starting (by any way: a call, the studio, the calendar) or saving
function recordingBusy() {
  return isRecording() || _recStarting || _quickRecBusy || !!state.recSaving;
}

// The calendar and the strip start and stop their recordings by these two, never by the toggle: a start pressed by
// the program while a call's recording was still starting stopped that recording (found in review). A start does
// nothing while another recording is going on or starting; it returns whether a recording goes on after it
async function shellRecordStart() {
  if (recordingBusy()) return false;
  _quickRecBusy = true;
  hideQuickRecDone();
  updateRecordButtonState();  // «Запуск…» at once: the microphone can take seconds to answer
  try {
    state.quickRecStay = true;  // startLiveRecording leaves the view as it is
    // In the open Studio it records what the Studio shows; from another view, with the chosen preset. A recording
    // the program starts by the work mode takes the mode's preset (record_default_preset), not the one the studio
    // was left with (found in review: the preset of a mode was ignored once the studio had been opened)
    if (state.appView === 'studio' && !state.recByMode) await prepareStudio();
    else {
      await prepareStudio(state.recByMode ? defaultRecordPresetId() : state.recPresetId || defaultRecordPresetId());
      await wmApplyScreen(!!state.recByMode);  // the work mode's screen: the whole screen, the call's window or none
    }
    await startLiveRecording();
  } finally {
    state.quickRecStay = false;
    _quickRecBusy = false;
    updateRecordButtonState();
  }
  return isRecording();
}

// Stops the recording going on (nothing while none is, or while another press is starting or saving one)
async function shellRecordStop() {
  if (_quickRecBusy || !isRecording()) return;
  _quickRecBusy = true;
  hideQuickRecDone();
  updateRecordButtonState();
  try {
    const clock = document.getElementById('studio-timer').textContent;
    const first = await stopAndTranscribeRecording({ quiet: true });
    if (first !== undefined) showQuickRecDone(first, clock);
  } finally {
    _quickRecBusy = false;
    updateRecordButtonState();
  }
}

function showQuickRecDone(first, clock) {
  // in the studio the capsule gives way (hidden, inert) and the studio shows the recording itself: the bubble under
  // the capsule would be invisible there and appear later out of place (a review)
  if (state.appView === 'studio') return;
  _quickRecResult = first || null;
  document.getElementById('tb-rec-saved-time').textContent = clock || '';
  document.getElementById('tb-rec-open').classList.toggle('hidden', !first);
  document.getElementById('tb-rec-done').classList.remove('hidden');
  clearTimeout(_quickRecHideTimer);
  _quickRecHideTimer = setTimeout(hideQuickRecDone, 9000);
}

function hideQuickRecDone() {
  clearTimeout(_quickRecHideTimer);
  document.getElementById('tb-rec-done')?.classList.add('hidden');
}

function openQuickRecResult() {
  hideQuickRecDone();
  if (_quickRecResult) openMeeting(_quickRecResult.id);
}

// The red button and the studio tab while recording: the time on both (called every 400 ms)
function updateRecordButtonState() {
  const btn = document.getElementById('tb-rec');
  if (!btn) return;
  const recording = isRecording();
  const timer = document.getElementById('studio-timer').textContent;
  btn.classList.toggle('tb-rec-on', recording);
  const starting = _quickRecBusy && !recording;
  btn.classList.toggle('tb-rec-busy', starting);
  btn.setAttribute('aria-busy', String(starting));
  document.getElementById('tb-rec-label').textContent = starting ? t('tbRecStarting') : t('tbRecord');
  const clock = document.getElementById('tb-rec-clock');
  document.getElementById('tb-rec-clock-t').textContent = recording ? timer : '';
  clock.classList.toggle('hidden', !recording);
  syncLibLiveRow();
  if (!recording && recSrc.mic.used + recSrc.sys.used) recSourcesStop();  // a recording that ended another way
  // While recording the capsule is three buttons (asked by the user: the way to the studio was not obvious): the dot,
  // the time and the sources open the studio, «Студия ›» says so, «Стоп» stops. In the studio itself the first two
  // stay in place, inert, so the capsule keeps its width
  const inStudio = state.appView === 'studio';
  const here = recording && inStudio;
  const wrap = document.getElementById('tb-rec-wrap');
  wrap.classList.toggle('tb-rec-live', recording);
  wrap.classList.toggle('tb-rec-here', here);
  // in the studio its own «Начать запись» / «Остановить» and timer are right below: the capsule leaves the top bar there
  // (a PC check: two start buttons on one screen); not an empty slot of its width (asked by the user: the hole looked odd)
  wrap.classList.toggle('tb-rec-away', inStudio);
  wrap.toggleAttribute('inert', inStudio);
  const tip = recording ? t('tbRecOpenStudio') : t('tipTbRecord');
  btn.title = here ? '' : tip;
  btn.setAttribute('aria-label', tip);  // in its idle state the button is a dot without words
  const chip = document.getElementById('tb-rec-studio');
  for (const el of [btn, chip]) { if (here) el.setAttribute('aria-disabled', 'true'); else el.removeAttribute('aria-disabled'); }
  // «Студия» stays in the capsule when it does not record too (asked by the user: no quick way to the studio
  // without starting a recording); in the studio it is the current place, inert, and keeps its width
  chip.classList.toggle('hidden', starting);
  chip.classList.toggle('is-here', inStudio);
  if (inStudio) chip.setAttribute('aria-current', 'page'); else chip.removeAttribute('aria-current');
  chip.title = inStudio ? '' : t(recording ? 'tbRecOpenStudio' : 'tbRecOpenStudioIdle');
  chip.setAttribute('aria-label', t(recording ? 'tbRecOpenStudio' : 'tbRecOpenStudioIdle'));
  // the chip tells whether the captions are on: the accent when they are, a green outline that invites to them when not
  const captions = !!document.getElementById('live-captions-toggle')?.checked;
  chip.classList.toggle('is-on', recording && captions);
  chip.classList.toggle('is-call', recording && !captions && !here);
  document.getElementById('tb-rec-stop').classList.toggle('hidden', !recording);
  // The recording's settings are in ▾ when it does not record
  document.getElementById('tb-rec-more').classList.toggle('hidden', recording || starting);
  recStudioHintSync(recording && !here);
  // While it records, its screen is the text, the notes and the people: the presets and the sources fold away
  document.getElementById('studio-view')?.classList.toggle('st-live', recording);
  if (recording && typeof hmAskExpire === 'function') hmAskExpire();  // «Через минуту: …» has no point now
  // the strip says «Идёт запись» with «Субтитры и текст» at once, not at its next look (asked by the user)
  if (recording !== state._stripRec) { state._stripRec = recording; if (typeof renderStrip === 'function') renderStrip(); }
}

// The hint under «Студия ›», once, on the first recording (asked by the user: the way to the studio was not obvious).
// Also in «Только запись»: the studio holds the notes and the marks, and the captions can be turned on there by hand.
// A setting, not localStorage: the page on another port or after an update keeps it
function recStudioHintSync(may) {
  const hint = document.getElementById('tb-rec-hint');
  const s = state.system && state.system.settings;
  const show = may && !!s && s.hint_studio_entry_seen !== 'true';
  hint.classList.toggle('hidden', !show);
  if (!show) return;
  // the arrow points at the chip's middle (narrower when the window is: the chip loses its word); the bubble keeps
  // to the capsule's right end
  const chip = document.getElementById('tb-rec-studio');
  const wrap = document.getElementById('tb-rec-wrap');
  // «Студия» stands left of the capsule: the arrow is measured from the capsule's right edge to the button's middle
  const cr = chip.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
  const r = `${Math.round((wr.right - (cr.left + cr.width / 2)) / (typeof uiZoom === 'function' ? uiZoom() : 1))}px`;
  if (hint.style.getPropertyValue('--arrow-r') !== r) hint.style.setProperty('--arrow-r', r);
}

function recStudioHintDone() {
  saveUiSetting('hint_studio_entry_seen', 'true');
  recStudioHintSync(false);
}

function recStudioHintClose(e) {
  if (e) e.stopPropagation();
  recStudioHintDone();
}

// «Студия ›» of the capsule: the studio of the running recording
function recStudioChip() {
  if (state.appView === 'studio') return;
  if (!isRecording()) { switchAppView('studio'); return; }  // its presets, sources and captions, before a recording
  recStudioHintDone();
  openRecordStudio();
}

// The red button's menu (asked by the user: one place for recording instead of a «Студия» tab, its card on
// the dashboard and the dictation card): record with a preset, with the captions, dictate, the settings
function openRecMenu(e) {
  e.stopPropagation();
  // a second click on ▾ closes the menu it opened (reported by the user: it stayed open)
  const open = document.getElementById('rec-menu');
  if (open) { open.remove(); return; }
  const menu = document.createElement('div');
  menu.id = 'rec-menu';
  menu.className = 'fixed w-80 macos-menu z-50';
  menu.setAttribute('role', 'menu');
  const def = defaultRecordPresetId();
  const key = state.system?.settings?.record_hotkey ?? 'Ctrl+Alt+R';  // empty: the hotkey is off
  const dkey = state.system?.settings?.dictation_hotkey ?? 'Ctrl+Alt+D';
  // no marks before the items (they were a tick, ◉, an emoji and ⚙, one of each kind): the default preset is told by
  // the accent, as in the other menus
  const item = (fn, args, label, on = false, hint = '') => `<button class="macos-menu-item rec-mi${on ? ' tm-on' : ''}" role="menuitem" data-fn="${fn}" data-args='${escapeHtml(JSON.stringify(args))}'${on ? ' aria-current="true"' : ''}>`
    + `<span class="flex-1 min-w-0 truncate">${escapeHtml(label)}</span>${hint ? `<kbd class="rec-mi-key">${escapeHtml(hint)}</kbd>` : ''}</button>`;
  menu.innerHTML = `<div class="rec-mh">${escapeHtml(t('recMenuHead'))}</div>`
    + recordPresets().map(p => item('recMenuPreset', [p.id], presetLabel(p), p.id === def, p.id === def ? key : '')).join('')
    + '<div class="my-1 h-px bg-white/10"></div>'
    + item('recMenuLive', [], t('recMenuLive'))
    + item('recMenuDictate', [], t('hmDict'), false, dkey)
    + '<div class="my-1 h-px bg-white/10"></div>'
    + item('recMenuSettings', [], t('tbRecSettings') + '…');
  menu.addEventListener('click', ev => {
    const b = ev.target.closest('button[data-fn]');
    if (!b) return;
    menu.remove();
    callPage(b.dataset.fn, ...JSON.parse(b.dataset.args || '[]'));
  });
  document.body.appendChild(menu);
  const r = e.currentTarget.getBoundingClientRect();
  placeMenuAt(menu, { clientX: r.right, clientY: r.bottom + 6 });
  setTimeout(() => document.addEventListener('click', () => menu.remove(), { once: true }), 0);
}

// The studio of the running recording (asked by the user): the time on the red button leads there
function openRecordStudio(e) {
  if (e) e.stopPropagation();
  if (state.appView !== 'studio') switchAppView('studio');
}

// The red button: while recording it opens the studio (its «Стоп» is a button of its own: asked by the user, a click on
// the microphone stopped the recording). Not recording: it starts
function recButtonClick() {
  if (isRecording()) {
    if (state.appView === 'studio') return;
    recStudioHintDone();
    openRecordStudio();
    return;
  }
  return shellQuickRecord();
}

// A preset of the menu: recorded at once, where the user is (as the red button)
async function recMenuPreset(id) {
  state.recPresetId = id;
  await shellQuickRecord();
}

// With the captions and the translation: the recording's screen opens
async function recMenuLive() {
  await quickRecord(state.recPresetId || defaultRecordPresetId());
}

async function recMenuDictate() {
  switchAppView('home');  // its text shows there
  await hmDictToggle();
}

async function recMenuSettings() {
  await openRecordModal(state.recPresetId || defaultRecordPresetId());
}

// --- The settings: a page of the main area. The settings window moves into it the first time ---
function mountSettingsPage() {
  const modal = document.getElementById('modal-settings');
  const view = document.getElementById('settings-view');
  if (!modal || !view || modal.parentElement === view) return;
  view.appendChild(modal);
  modal.classList.remove('fixed', 'inset-0', 'modal-backdrop', 'z-50', 'p-4', 'items-center', 'justify-center');
  modal.classList.add('settings-page');
  modal.removeAttribute('data-click');  // no backdrop to click: it is the page
}

function leaveSettingsPage() {
  const modal = document.getElementById('modal-settings');
  if (!modal || modal.classList.contains('hidden')) return;
  modal.classList.add('hidden');
  stopSettingsAudioTest();
}

// --- The status bar: the queue; the load of the computer and its window are in pult.js ---
// The economy mode (app/economy.py): recording only; set in Settings → Общие or the tray icon's menu
function economyOn() {
  const s = (state.system && state.system.settings) || {};
  const end = Number(s.economy_until || 0);
  return String(s.economy_mode) === 'true' && !(end && Date.now() / 1000 >= end);
}

async function economyOff() {
  const res = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { economy_mode: 'false' } }) }).catch(() => null);
  if (!res || !res.ok) { showError(t('errorGeneric')); return; }
  onEconomyEvent({ on: false });
}

function onEconomyEvent(ev) {
  if (state.system && state.system.settings) {
    state.system.settings.economy_mode = ev.on ? 'true' : 'false';
    state.system.settings.economy_until = ev.until ? String(ev.until) : '';
  }
  // Settings → Общие: the list of «Только запись» follows the tray menu
  const sel = document.getElementById('set-economy-for');
  if (sel && !ev.on) sel.value = 'off';
  else if (sel && sel.value === 'off') sel.value = ((state.system && state.system.settings) || {}).economy_for || '0';
  if (ev.on && typeof stopLiveCaptions === 'function' && liveCap.session) {
    stopLiveCaptions();  // the server ended its session: the recording goes on without them
    const capToggle = document.getElementById('live-captions-toggle');
    if (capToggle && capToggle.checked) { capToggle.checked = false; liveCap.autoOff = true; }  // back after it
    if (typeof renderLiveCaptionsError === 'function') renderLiveCaptionsError(t('economyNoCaptions'));
  }
  renderStatusbar();
}

function renderStatusbar() {
  const eco = document.getElementById('sb-economy');
  if (eco) {
    eco.classList.toggle('hidden', !economyOn());
    // for a time: when it ends (the server turns it off then)
    const end = Number(((state.system && state.system.settings) || {}).economy_until || 0);
    const label = t('sbEconomy') + (end ? ` · ${t('sbEconomyUntil').replace('{time}', () => new Date(end * 1000).toLocaleTimeString(state.uiLang === 'en' ? 'en-GB' : 'ru-RU', { hour: '2-digit', minute: '2-digit' }))}` : '');
    if (eco.textContent !== label) eco.textContent = label;
  }
  // Audit 6.4: a model downloading in the background is seen from every page
  const dl = document.getElementById('sb-dl');
  const downloads = typeof modelDownloadsNow === 'function' ? modelDownloadsNow() : [];
  if (dl) {
    dl.classList.toggle('hidden', !downloads.length);
    if (downloads.length) {
      const d = downloads[0];
      const label = `↓ ${d.name} · ${d.pct || 0}%${downloads.length > 1 ? ` · ${t('sbQueueMore').replace('{n}', () => downloads.length - 1)}` : ''}`;
      if (dl.textContent !== label) dl.textContent = label;
    }
  }
  const text = (id) => (document.getElementById(id)?.textContent || '').trim();
  const put = (id, v) => { const el = document.getElementById(id); if (el && el.textContent !== v) el.textContent = v || '—'; };
  const items = state.queue || [];
  if (typeof renderQueueChip === 'function') { renderQueueChip(); renderQueueDrawer(); }  // the strip's «Обработка» and its drawer
  const q = document.getElementById('sb-queue');
  if (!q) return;
  const run = items.find(x => x.state === 'running');
  if (!items.length) {
    q.textContent = t('sbQueueEmpty');
    q.classList.remove('sb-queue-busy');
    return;
  }
  const m = run ? (state.meetings.find(x => x.id === run.id) || {}) : {};
  const pct = run ? (m.progress ?? run.progress ?? 0) : 0;
  const more = items.length - (run ? 1 : 0);
  q.textContent = run
    ? `${queueKindLabel(run)}${run.hand ? '' : ` · ${pct}%`} — «${run.title}»${more ? ` · ${t('sbQueueMore').replace('{n}', () => more)}` : ''}`
    : state.queuePaused ? t('sbQueuePaused').replace('{n}', () => items.length)
    : holdPause() ? t('sbQueuePause').replace('{time}', () => holdClock()).replace('{n}', () => items.length)
    : state.queueMeeting ? t('sbQueueMeeting').replace('{n}', () => items.length)
    : typeof windowHeld === 'function' && windowHeld() ? `${windowText('islandHold')}: ${items.length}`
    : t('sbQueueWaiting').replace('{n}', () => items.length);
  q.classList.add('sb-queue-busy');
}

// The downloads of the status bar open the drawer «Модели» (models_drawer.js)
function openStatusbarDownloads(e) {
  if (e) e.stopPropagation();
  if (typeof toggleModelsDrawer === 'function') toggleModelsDrawer();
}

// The queue of the status bar opens the same drawer as the strip's «Обработка» (queue.js)
function openStatusbarQueue() {
  toggleQueueDrawer();
}
setInterval(() => { if (!document.hidden) renderStatusbar(); }, 2000);

// The first view: the home page
document.addEventListener('DOMContentLoaded', () => {
  if (!state.appView) switchAppView('home');
  refreshTasksCount(true);
  renderStatusbar();
});


// «Выйти» (asked by the user, like the power button of Windows): a menu with «Свернуть в трей» (the window hides, the
// program goes on) and «Выйти полностью» (the whole program closes, after a question). Only in the app's window
// (window.pywebview): a browser has no such button.
function quitApp() {
  const api = window.pywebview && window.pywebview.api;
  if (!api || !api.quit_app) return;
  const btn = document.getElementById('rail-quit');
  const r = btn.getBoundingClientRect();
  // after this click, which closes the menus
  setTimeout(() => openTextMenuAt([
    { label: t('quitToTray'), run: () => { try { api.hide_to_tray && api.hide_to_tray(); } catch (e) {} } },
    { label: t('quitFully'), key: 'Ctrl+Q', danger: true, run: () => quitFully() },
  ], r.right + 6, r.top, { owner: btn }), 0);
}
let quitAsking = false;  // one question at a time: Ctrl+Q pressed twice opened two
async function quitFully() {
  const api = window.pywebview && window.pywebview.api;
  if (!api || !api.quit_app || quitAsking) return;
  quitAsking = true;
  try {
    let st = 'idle';
    try { st = await api.app_state(); } catch (e) {}
    // always asked; while something runs it says what is lost
    const ok = await confirmDialog(t('quitBusyTitle'), t(st === 'recording' ? 'quitBusyRecording' : st === 'idle' ? 'quitIdle' : 'quitBusyWork'), t('quitOk'), true);
    if (!ok) return;
    try { await api.quit_app(); } catch (e) {}
  } finally { quitAsking = false; }
}
function showQuitButton() {
  const api = window.pywebview && window.pywebview.api;
  document.getElementById('rail-quit')?.classList.toggle('hidden', !(api && api.quit_app));
}
window.addEventListener('pywebviewready', showQuitButton);
showQuitButton();
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.code === 'KeyQ') && window.pywebview && window.pywebview.api) {
    e.preventDefault();
    if (!e.repeat) quitFully();
  }
});
