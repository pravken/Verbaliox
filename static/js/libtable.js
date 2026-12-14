// Verbaliox page script: the section «Записи» (static/parts/libtable.html, docs/pult-plan.md, stage 4).
// Four views of the library: «Таблица» (the columns chosen in «Колонки», sorted by a click on a header,
// widths dragged at its edge), «Компактно», «Карточки» and «Папки» (the folder tree beside the list).
// One table under the bar of the column names: the groups (by day, feature or folder) are rows in it, a click on one
// folds it (as «Группировать» of a file manager); the search finds titles, people and features here and the
// words of the transcripts on the server (/api/meetings/search), whose places are shown under the title.
// A click opens a recording; the box at its left, Ctrl and Shift select, and the bar of the selection
// takes the place of the filters. Kept per computer in localStorage.
// The parts are classic scripts sharing one global scope, loaded in order by index.html.

// Every column: its default width (the name takes what is left) and the value it is sorted by
const LT_COLS = {
  name: { w: 0, key: m => libTitle(m) || m.filename || '' },
  feature: { w: 150, key: m => { const f = featureById((m.features || [])[0]); return f ? f.name : ''; } },
  date: { w: 96, key: m => m.recorded_at || m.created_at || '' },
  duration: { w: 92, key: m => Number(m.duration) || 0 },
  people: { w: 170, key: m => ltPeople(m).length },
  lang: { w: 48, key: m => ltLang(m) },
  status: { w: 140, key: m => ltStatus(m)[2] },
  added: { w: 96, key: m => m.created_at || '' },
  size: { w: 86, key: m => Number(m.size_bytes) || 0 },
  model: { w: 150, key: m => m.transcript_model || m.model_name || '' },
  tasks: { w: 72, key: m => ltTaskCount(m.id) },
  folder: { w: 150, key: m => ltFolder(m) },
};
// «Дата записи» (recorded_at: the file's metadata, its date or the start of a recording) and «Добавлено» (created_at)
const LT_DEFAULT_COLS = ['name', 'feature', 'date', 'added', 'duration', 'people', 'lang', 'status'];
const LT_MORE_COLS = ['size', 'model', 'tasks', 'folder'];
const LT_ORDER = [...LT_DEFAULT_COLS.slice(1), ...LT_MORE_COLS];  // the columns of «Колонки», the name always stays
const LT_GROUPS = ['day', 'added', 'feature', 'folder', 'none'];  // «day»: the day recorded, «added»: the day added
const LT_VIEWS = ['table', 'cards', 'folders'];
const LT_CHIPS = ['all', 'summary', 'untranscribed', 'video'];
const LT_KEY = 'verbaliox_library_table';
// The box and the kind of file before the name, in every view
const LT_LEAD = '22px 18px';

// ids: every recording shown (the search and the filters applied: the selection, Ctrl+A, «Выбрать все»); vis: those of
// them in the groups not folded, in their order (Shift, the arrows)
const LT = { prefs: null, cur: null, anchor: null, q: '', ids: [], vis: [], longDur: false, taskCounts: null, hits: null, hitsQ: '', chip: 'all', colsOpen: false, fltOpen: false,
  pressed: false, later: false,  // a press in the table (a click, a column dragged): the progress waits for its end
  rest: [], drawn: 0, row: null, endWatch: null };  // the rows and group rows not drawn yet (ltRenderMore), how many rows are drawn
// Rows drawn at a time: «Записи» of a library of 1200 recordings drew every row at once, 59 000 elements and a
// second before the page answered (audit K19); the next ones are drawn as the table is scrolled to its end
const LT_CHUNK = 150;  // a press in the table (a click, a column dragged): the progress waits for its end

const LT_SVG = (d, w = 14) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const LT_ICON = {
  day: '<rect x="4" y="5.5" width="16" height="14.5" rx="2"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>',
  feature: '<path d="M4 12V5a1 1 0 011-1h7l8 8-8 8z"/><circle cx="8.5" cy="8.5" r="1.3"/>',
  folder: '<path d="M3.5 7.5a2 2 0 012-2h4l2 2h7a2 2 0 012 2v8a2 2 0 01-2 2h-13a2 2 0 01-2-2z"/>',
  none: '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 10h8M8 14h5"/>',
  chev: '<path d="M9 6l6 6-6 6"/>',
  reset: '<path d="M4 12a8 8 0 108-8 8.3 8.3 0 00-6 2.6L4 9"/><path d="M4 4v5h5"/>',
  // «Колонки»: the sliders, as in «Задачи» (a gear here, sliders there)
  cols: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  filter: '<path d="M4 5h16l-6.2 7.4V18l-3.6 1.8v-7.4z"/>',
};

// The interface «Основное» (html[data-ui-level="basic"]): one table of the name, the date, the length and the state,
// without the bar of the filters, the views, the groups and «Колонки» (its sort and widths stay the user's). Nothing of
// it is saved: «Всё» shows the table as it was left
const LT_BASIC_COLS = ['name', 'date', 'duration', 'status'];
function ltBasic() { return document.documentElement.dataset.uiLevel === 'basic'; }

function ltPrefs() {
  const p = ltStoredPrefs();
  if (!ltBasic()) return p;
  return { ...p, cols: LT_BASIC_COLS, view: 'table', group: 'none', feature: '', folderFilter: '', dense: false,
    sort: LT_BASIC_COLS.includes(p.sort) ? p.sort : 'date', dir: LT_BASIC_COLS.includes(p.sort) ? p.dir : 'desc' };
}

function ltStoredPrefs() {
  if (LT.prefs) return LT.prefs;
  let p = {};
  try { p = JSON.parse(localStorage.getItem(LT_KEY) || '{}') || {}; } catch (e) {}
  const cols = Array.isArray(p.cols) ? p.cols.filter(c => LT_COLS[c]) : [];
  let order = Array.isArray(p.order) ? p.order.filter(c => LT_ORDER.includes(c)) : [];
  // «Добавлено» became a column of the default set beside «Дата записи»: once shown to those who chose their columns before
  if (!p.addedShown && cols.includes('name')) {
    if (!cols.includes('added')) cols.push('added');
    if (order.includes('date')) order = order.filter(c => c !== 'added').flatMap(c => (c === 'date' ? ['date', 'added'] : [c]));
  }
  return LT.prefs = {
    cols: cols.includes('name') ? cols : [...LT_DEFAULT_COLS],
    order: [...order, ...LT_ORDER.filter(c => !order.includes(c))],
    widths: p.widths && typeof p.widths === 'object' ? p.widths : {},
    sort: LT_COLS[p.sort] ? p.sort : 'date',
    dir: p.dir === 'asc' ? 'asc' : 'desc',
    // the days added were once the day groups of «Добавлено» sorted: kept for those who sorted so
    // no groups by default, one table as a file manager's (asked by the user: the date is in its column already);
    // those who had the days get no groups once, the menu brings them back
    group: !p.flatDefault ? 'none' : LT_GROUPS.includes(p.group) ? p.group : 'none',
    feature: typeof p.feature === 'string' ? p.feature : '',
    folderFilter: typeof p.folderFilter === 'string' ? p.folderFilter : '',
    view: LT_VIEWS.includes(p.view) ? p.view : 'table',
    dense: p.dense === true || p.view === 'compact',  // «Строки: Компактные» (the former view «Компактно»)
    folder: typeof p.folder === 'string' ? p.folder : '',  // the folder open in «Папки»: its id, or 'none'
    // the groups folded, per grouping: { day: ['2026-03-12', …], feature: ['4', ''] }
    collapsed: p.collapsed && typeof p.collapsed === 'object' && !Array.isArray(p.collapsed) ? p.collapsed : {},
    addedShown: true,
    addedGroup: true,
    flatDefault: true,
  };
}

function ltSave(changes) {
  LT.prefs = { ...ltStoredPrefs(), ...changes };
  try { localStorage.setItem(LT_KEY, JSON.stringify(LT.prefs)); } catch (e) {}
}

// The columns shown, in the order of «Колонки»: the name first
function ltShownCols() {
  const p = ltPrefs();
  return ['name', ...p.order.filter(c => p.cols.includes(c))];
}

// --- The values of a recording ---
function ltPeople(m) {
  // in alphabetical order (asked by the user: every list of people)
  return sortNames(Object.values(m.speakers || {}).filter(s => s && typeof s === 'object' && String(s.name || '').trim()), s => String(s.name).trim());
}

function ltLang(m) {
  return m.language && m.language !== 'auto' ? String(m.language).toUpperCase() : '';
}

function ltFolder(m) {
  const f = m.folder_id != null ? folderById(m.folder_id) : null;
  return f ? folderName(f) : '';
}

// [label, colour, order]: what is wrong first, then what is running, then the finished ones
function ltStatus(m) {
  if (m.status === 'failed') return [t('statusFailed'), '#FF453A', 0];
  if (m.status === 'queued') return [t('ltQueued'), '#FF9F0A', 1];
  if (mixWaiting(m)) return [mixWaitChip(m), '#FF9F0A', 2];  // its mix waits for the end of a meeting: the time left
  if (!DONE_STATUSES.includes(m.status)) return [`${t('ltBusy')} ${Number(m.progress) || 0}%`, '#FF9F0A', 2];
  if (m.status === 'cancelled') return [t('statusCancelled'), '#8E8E93', 3];
  if (m.status === 'cleared') return [t('statusClearedShort'), '#8E8E93', 4];
  if (m.status === 'added') return [t('statusAddedShort'), '#8E8E93', 5];
  if (m.has_summary) return [t('ltAnalysed'), '#30D158', 7];
  return [t('ltTranscribed'), 'var(--accent)', 6];  // the theme's accent
}

// Without a text that can be made again: the bar's «Расшифровать» and the chip «Не расшифрованы»
const LT_UNTRANSCRIBED = ['failed', 'cancelled', 'cleared', 'added'];

// Open tasks of each recording (the tasks page's list, loaded when the column is shown)
function ltTaskCount(id) {
  if (!LT.taskCounts) {
    if (!(typeof TK !== 'undefined' && TK.loaded)) return 0;
    LT.taskCounts = new Map();
    for (const x of TK.data.tasks || []) {
      if (x.meeting_id == null || (typeof tkIsDone === 'function' && tkIsDone(x))) continue;
      LT.taskCounts.set(x.meeting_id, (LT.taskCounts.get(x.meeting_id) || 0) + 1);
    }
  }
  return LT.taskCounts.get(id) || 0;
}

function ltParseDate(s) {
  const d = new Date(String(s || '').replace(' ', 'T'));
  return isNaN(d) ? null : d;
}

const ltPad = n => String(n).padStart(2, '0');

// Where the date of a recording came from (app/media_date.py): '' for those not gone through yet
function ltRecFrom(m) {
  const from = m.recorded_from || (['recording', 'dictation'].includes(m.source) ? 'recording' : '');
  return ['meta', 'file', 'recording', 'link', 'added'].includes(from) ? from : '';
}

// «Дата записи: 12.03.2026 10:15 — из метаданных файла»
function ltRecTip(m) {
  const at = m.recorded_at || m.created_at;
  const from = ltRecFrom(m);
  return `${t('ltCol_date')}: ${ltDate(at, true)}${from ? ` — ${t(`ltRecFrom_${from}`)}` : ''}`;
}

// «Дата записи» and «Добавлено» in one form down the column: the day and the time, under a day's group row too
// (asked by the user: a column named a date showed only the time)
function ltDate(s, fullYear = false) {
  const d = ltParseDate(s);
  if (!d) return '';
  const time = `${ltPad(d.getHours())}:${ltPad(d.getMinutes())}`;
  const year = fullYear ? `.${d.getFullYear()}` : d.getFullYear() === new Date().getFullYear() ? '' : `.${String(d.getFullYear()).slice(2)}`;
  return `${ltPad(d.getDate())}.${ltPad(d.getMonth() + 1)}${year} ${time}`;
}

// «Длительность» in one form for every row of the list (asked by the user: 00:03, 01:00:57 and 18:51 side by side):
// H:MM:SS for all once one recording shown lasts an hour or more (LT.longDur, renderLibTable), MM:SS otherwise
function ltDur(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return LT.longDur ? `${h}:${ltPad(m)}:${ltPad(s)}` : `${ltPad(m + h * 60)}:${ltPad(s)}`;
}

// --- The cells ---
const LT_DASH = '<span class="lt-dim">—</span>';

function ltKind(m) {
  return `<span class="lt-kind" title="${escapeHtml(t(m.is_video ? 'ltKindVideo' : 'ltKindAudio'))}">${m.is_video ? ICON_FILE_VIDEO : ICON_FILE_AUDIO}</span>`;
}

function ltBox(m) {
  return `<span class="lt-cbx${state.multi.has(m.id) ? ' on' : ''}" data-cbx="${m.id}" role="checkbox" aria-checked="${state.multi.has(m.id)}" title="${escapeHtml(t('ltSelectTip'))}"></span>`;
}

function ltFaces(m, max = 3) {
  const ps = ltPeople(m);
  if (!ps.length) return '';
  return `<span class="lt-avs" title="${escapeHtml(ps.map(s => s.name.trim()).join(', '))}">`
    + ps.slice(0, max).map((s, i) => `<span class="lt-av" style="--av:${/^#[0-9A-Fa-f]{6}$/.test(s.color || '') ? s.color : TK_COLORS[i % TK_COLORS.length]}">${escapeHtml(s.name.trim().charAt(0).toUpperCase())}</span>`).join('')
    + (ps.length > max ? `<span class="lt-av lt-av-more">+${ps.length - max}</span>` : '') + '</span>';
}

// What the status of a recording offers on hover: «Распознать» without a text, «Анализ» for a transcript
// without an analysis; nothing while it is processed or once analysed
function ltStatusAction(m) {
  if (LT_UNTRANSCRIBED.includes(m.status)) return 'transcribe';
  // waiting in the queue: «Параметры» changes what it is to be done with before it begins (asked by the user)
  // (begun meanwhile: the server says so)
  if (m.status === 'queued') return 'settings';
  if (m.status === 'completed' && m.has_transcript && !m.has_summary) return 'analyse';
  return '';
}

function ltStatusChip(m) {
  const [label, color] = ltStatus(m);
  const tip = m.status === 'failed' && m.error_message ? humanError(m.error_message).short : label;
  const tick = mixWaiting(m) ? mixTickAttrs(m, 'chip') : '';
  const act = ltStatusAction(m);
  if (!act) return `<span class="lt-st" style="--st:${color}" title="${escapeHtml(mixWaiting(m) ? mixWaitTip(m) : tip)}"><i></i><span class="lt-ell"${tick}>${escapeHtml(label)}</span></span>`;
  // a button with both texts in one cell of a grid: the wider one sets the width, so the hover changes no width
  const word = t(act === 'analyse' ? 'ltStAnalyse' : act === 'settings' ? 'ltStSettings' : 'ltStTranscribe');
  const what = t(act === 'analyse' ? 'ltStAnalyseTip' : act === 'settings' ? 'ltStSettingsTip' : 'ltStTranscribeTip');
  return `<button type="button" class="lt-st lt-st-act" data-st-act="${act}" data-st-id="${m.id}" style="--st:${color}" title="${escapeHtml(`${tip} · ${what}`)}" aria-label="${escapeHtml(`${label}. ${what}`)}">`
    + `<i></i><span class="lt-st-sw"><span class="lt-ell lt-st-l">${escapeHtml(label)}</span><span class="lt-ell lt-st-a" aria-hidden="true">${escapeHtml(word)}</span></span></button>`;
}

// The action of one recording's status: «Распознать» as «Повторить» of the recording, «Анализ» to the queue of
// the analysis (app/pending.py, as «Обработать всё» for this one)
async function ltStatusDo(kind, id) {
  if (kind === 'settings') { openRecogDialog(id, true); return; }
  if (kind === 'transcribe') {
    if (!requireRecognitionModel()) return;
    // what «Обработать всё» leaves alone on purpose (app/pending.py): results deleted by hand, or a failed or cancelled
    // run of a recording that has a text: the dialog «Распознать заново» (the model, the processing), as everywhere
    const m = (state.meetings || []).find(x => x.id === id);
    if (m && (m.status === 'cleared' || (['failed', 'cancelled'].includes(m.status) && m.transcript_model))) { openRecogDialog(id); return; }
    const res = await fetch(`/api/meetings/${id}/retry`, { method: 'POST' }).catch(() => null);
    if (!res || !res.ok) { showError(await bulkWhy(res)); return; }
    await loadMeetingsList();
    showToast(t('ltQueuedN').replace('{n}', () => plural(1, t('ltCountForms'))), null, 'success');
    return;
  }
  const out = await ltPost('/api/library/process-pending', { ids: [id], transcribe: false });
  if (!out) return;
  if (Number(out.analysis_waiting)) { showWarning(t('anNeedModel')); return; }
  await loadMeetingsList();
  // nothing queued and nothing waiting for a model: the analysis is queued or running already
  if (Number(out.analyse)) showToast(t('ltAnalysisQueued'), null, 'success');
  else showToast(t('ltAnalysisBusy'));
}

// «Фича»: the feature, or «—»; on hover and focus «Выбрать фичу» (or «Изменить фичу») in the same place opens the
// menu of the features, as «Фича» of the selection bar does for one recording. Both share one cell of a grid,
// so the wider sets the width and the hover moves nothing
function ltFeatureCell(m) {
  const chip = libFeatureChip(m);
  const word = t(chip ? 'ltFtChange' : 'ltFtChoose');
  return `<button type="button" class="lt-fpick" data-ft-pick="${m.id}" title="${escapeHtml(word)}" aria-haspopup="menu" aria-label="${escapeHtml(word)}">`
    + `<span class="lt-fpick-v">${chip ? `<span class="lt-ft">${chip}</span>` : LT_DASH}</span>`
    + `<span class="lt-fpick-a lt-ell" aria-hidden="true">${escapeHtml(word)}</span></button>`;
}

// The buttons of the rows (a status's action, the feature cell, a place found) are in the order of Tab for the current
// row only (LT.cur): ↑ ↓ move the row, Tab reaches its buttons (150 rows were 300 stops of Tab)
function ltRove() {
  const body = document.getElementById('lt-body');
  if (!body) return;
  for (const b of body.querySelectorAll('[data-mid] button')) b.tabIndex = -1;
  const row = LT.cur == null ? null : body.querySelector(`[data-mid="${LT.cur}"]`);
  if (row) for (const b of row.querySelectorAll('button')) b.tabIndex = 0;
}

// The focus on a button of a row before the row is drawn again (a progress, the list read after an action), and
// where it goes after: the same button of the same row, or the table, so the arrows still work (it fell to the page)
function ltFocusMark() {
  const a = document.activeElement;
  const row = a instanceof Element && a !== document.body ? a.closest('#lt-body [data-mid]') : null;
  if (!row) return null;
  const kind = ['[data-st-act]', '[data-ft-pick]', '.lt-snip'].find(k => a.matches(k)) || '';
  return { id: Number(row.dataset.mid), kind };
}
function ltFocusBack(mark) {
  if (!mark) return;
  const a = document.activeElement;
  if (a && a !== document.body && a.isConnected) return;  // the focus went elsewhere on purpose (a dialog)
  const row = document.querySelector(`#lt-body [data-mid="${mark.id}"]`);
  const el = (row && mark.kind && row.querySelector(mark.kind)) || document.getElementById('lt-scroll');
  el?.focus({ preventScroll: true });
}

const ICON_COPY_REF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>';

// The name, with the places the search found in the text under it
function ltNameCell(m) {
  const title = libTitle(m) || m.filename || '';
  const q = LT.q.trim();
  const tip = escapeHtml(t('tipCopyMeetingRef'));
  // the copy of the title, date and number (meetingRefText): at the end of the title, seen with the pointer on the row
  const copy = `<button type="button" class="lt-copy" data-copy-ref="${m.id}" tabindex="-1" title="${tip}" aria-label="${tip}">${ICON_COPY_REF}</button>`;
  return `<span class="lt-name"><span class="lt-name-line"><span class="lt-ell" title="${escapeHtml(title)}">${q ? highlightSearch(escapeHtml(title), q) : escapeHtml(title)}</span>${copy}</span>${ltSnips(m)}</span>`;
}

function ltSnips(m) {
  const hits = LT.q.trim() && LT.hits ? LT.hits.get(m.id) : null;
  if (!hits || !hits.length) return '';
  return hits.slice(0, 3).map(h => `<button type="button" class="lt-snip" data-hit="${m.id}" data-at="${Number(h.start) || 0}" title="${escapeHtml(t('tipSeekTimestamp'))}">`
    + `<span class="lt-snip-t">${escapeHtml(formatTime(h.start))}</span><span class="lt-ell">${h.speaker ? `${escapeHtml(h.speaker)}: ` : ''}${highlightSearch(escapeHtml(h.text || ''), LT.q)}</span></button>`).join('');
}

function ltCell(col, m) {
  switch (col) {
    case 'name': return ltNameCell(m);
    case 'feature': return ltFeatureCell(m);
    case 'date': return `<span class="lt-mono" title="${escapeHtml(ltRecTip(m))}">${escapeHtml(ltDate(m.recorded_at || m.created_at))}</span>`;
    case 'added': return `<span class="lt-mono" title="${escapeHtml(`${t('ltCol_added')}: ${ltDate(m.created_at, true)}`)}">${escapeHtml(ltDate(m.created_at))}</span>`;
    case 'duration': return m.duration ? `<span class="lt-mono">${escapeHtml(ltDur(m.duration))}</span>` : LT_DASH;
    case 'size': return m.size_bytes ? `<span class="lt-mono">${escapeHtml(formatSize(m.size_bytes))}</span>` : LT_DASH;
    case 'people': {
      const ps = ltPeople(m);
      if (!ps.length) return LT_DASH;
      const names = ps.map(s => s.name.trim());
      const shown = names.length > 3 ? `${names.slice(0, 2).join(', ')} +${names.length - 2}` : names.join(', ');
      return `<span class="lt-people">${ltFaces(m)}<span class="lt-ell">${escapeHtml(shown)}</span></span>`;
    }
    case 'lang': return ltLang(m) ? `<span class="lt-dim">${escapeHtml(ltLang(m))}</span>` : LT_DASH;
    case 'status': return ltStatusChip(m);
    case 'model': return (m.transcript_model || m.model_name) ? `<span class="lt-ell lt-dim">${escapeHtml(m.transcript_model || m.model_name)}</span>` : LT_DASH;
    case 'tasks': { const n = ltTaskCount(m.id); return n ? `<span class="lt-mono">${n}</span>` : LT_DASH; }
    case 'folder': return ltFolder(m) ? `<span class="lt-ell">${escapeHtml(ltFolder(m))}</span>` : LT_DASH;
  }
  return '';
}

// --- What is shown: the chips, the feature, the folder, the search, the sort and the groups ---
function ltChipMatch(m, chip = ltBasic() ? 'all' : LT.chip) {
  if (chip === 'summary') return !!m.has_summary;
  if (chip === 'untranscribed') return LT_UNTRANSCRIBED.includes(m.status);
  if (chip === 'video') return !!m.is_video;
  return true;
}

function ltTextMatch(m) {
  const q = LT.q.trim().toLocaleLowerCase();
  if (!q) return true;
  if (LT.hits && LT.hitsQ === LT.q.trim() && LT.hits.has(m.id)) return true;
  const hay = [libTitle(m), m.title, m.filename, ...ltPeople(m).map(s => s.name),
    ...(m.features || []).map(id => (featureById(id) || {}).name || ''), ltFolder(m)].join('\n').toLocaleLowerCase();
  return q.split(/\s+/).every(w => hay.includes(w));
}

function ltFolderMatch(m) {
  const p = ltPrefs();
  if (p.view === 'folders') {
    const fid = ltOpenFolder();
    return fid === 'none' ? !(m.folder_id != null && folderById(m.folder_id)) : m.folder_id === fid;
  }
  if (!p.folderFilter) return true;
  if (p.folderFilter === 'none') return !(m.folder_id != null && folderById(m.folder_id));
  const id = Number(p.folderFilter);
  return folderById(id) ? folderSubtreeIds(id).has(m.folder_id) : true;
}

function ltMatches(m, opts = {}) {
  const p = ltPrefs();
  if (p.feature === 'none' ? (m.features || []).length : p.feature && !(m.features || []).includes(Number(p.feature))) return false;
  if (!opts.anyChip && !ltChipMatch(m)) return false;
  return ltFolderMatch(m) && ltTextMatch(m);
}

function ltSorted(list) {
  const p = ltPrefs();
  const key = LT_COLS[p.sort].key;
  const sign = p.dir === 'asc' ? 1 : -1;
  const vals = new Map(list.map(m => [m.id, key(m)]));
  return list.slice().sort((a, b) => {
    const x = vals.get(a.id), y = vals.get(b.id);
    const c = typeof x === 'string' ? (p.sort === 'date' || p.sort === 'added' ? (x < y ? -1 : x > y ? 1 : 0) : _libCollator.compare(x, y)) : x - y;
    return (c || b.id - a.id) * sign;
  });
}

// [[kind, label, recordings, key]] in the order of the groups: days newest first (oldest first when the dates
// are sorted up), features and folders by name, the recordings without one last
function ltGroups(list) {
  const p = ltPrefs();
  if (p.group === 'none') return [['none', t('ltAllRecordings'), list, '']];
  const keyOf = {
    day: m => String(m.recorded_at || m.created_at || '').slice(0, 10),
    added: m => String(m.created_at || '').slice(0, 10),
    feature: m => String((m.features || [])[0] || ''),
    folder: m => (m.folder_id != null && folderById(m.folder_id) ? String(m.folder_id) : ''),
  }[p.group];
  const label = {
    day: k => libDateLabel(k, 'day'),
    added: k => libDateLabel(k, 'day'),
    feature: k => libDateLabel(k, 'feature'),
    folder: k => (k ? ltFolder({ folder_id: Number(k) }) : t('ltNoFolder')),
  }[p.group];
  const buckets = new Map();
  for (const m of list) {
    const k = keyOf(m);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(m);
  }
  const keys = [...buckets.keys()];
  if (p.group === 'day' || p.group === 'added') keys.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0) * ((p.sort === 'date' || p.sort === 'added') && p.dir === 'asc' ? -1 : 1));
  else keys.sort((a, b) => (!a) - (!b) || _libCollator.compare(label(a), label(b)));
  return keys.map(k => [p.group, label(k), buckets.get(k), k]);
}

// The recordings in the order «Записи» shows them (its search, filters, sort and groups), without drawing them
function ltOrderIds() {
  const shown = ltSorted((state.meetings || []).filter(m => ltMatches(m)));
  return (ltPrefs().view === 'table' ? ltGroups(shown).flatMap(g => g[2]) : shown).map(m => m.id);
}

// The groups folded in the grouping chosen (the prefs keep them per grouping)
function ltCollapsed() {
  return new Set((ltPrefs().collapsed[ltPrefs().group] || []).map(String));
}

function ltToggleGroup(key) {
  const p = ltPrefs(), shut = ltCollapsed();
  if (shut.has(key)) shut.delete(key); else shut.add(key);
  ltSave({ collapsed: { ...p.collapsed, [p.group]: [...shut] } });
  renderLibTable();
}

// A group's row inside the table (asked by the user: a card per day was a frame per day, and the day's name read as
// a recording's title): the chevron over the boxes, the name in the accent's smaller type, the count, a hairline
function ltGroupHead(x) {
  const tip = t(x.closed ? 'ltGroupExpand' : 'ltGroupCollapse');
  // out of the order of Tab, as the rows are: Tab from the table reaches the buttons of the current row (ltRove)
  return `<button type="button" class="lt-grp${x.closed ? ' lt-grp-shut' : ''}" tabindex="-1" data-grp="${escapeHtml(x.key)}" aria-expanded="${!x.closed}" title="${escapeHtml(tip)}">`
    + `<span class="lt-grp-chev">${LT_SVG(LT_ICON.chev, 12)}</span><span class="lt-grp-b"><span class="lt-grp-l lt-ell">${escapeHtml(x.label)}</span>`
    + `<span class="lt-grp-n">${x.n}</span><span class="lt-grp-line" aria-hidden="true"></span></span></button>`;
}

// The box over the boxes of the rows: none, all («Снять выбор» on a click) or some of the recordings shown selected;
// out of the order of Tab (Ctrl+A in the table selects all from the keyboard)
function ltAllState() {
  const n = state.multi.size;
  return !n || !LT.ids.length ? 'none' : n >= LT.ids.length ? 'all' : 'some';
}

function ltAllBox() {
  const s = ltAllState();
  const tip = escapeHtml(t(s === 'all' ? 'ltClearSel' : 'ltSelectAll'));
  return `<button type="button" tabindex="-1" class="lt-cbx lt-cbx-all${s === 'all' ? ' on' : s === 'some' ? ' mixed' : ''}" data-cbx-all role="checkbox"`
    + ` aria-checked="${s === 'all' ? 'true' : s === 'some' ? 'mixed' : 'false'}" title="${tip}" aria-label="${tip}"></button>`;
}

function ltPaintAll() {
  const old = document.querySelector('#lt-body [data-cbx-all]');
  if (old) old.outerHTML = ltAllBox();
}

// Every recording shown selected (the search and the filters applied), or none when all of them are
function ltSelectAll() {
  if (ltAllState() === 'all') { clearLibSelection(); return; }
  state.multi = new Set(LT.ids);
  ltPaintPick();
}

// --- Drawing ---
function ltWidth(col) {
  const w = Number(ltPrefs().widths[col]);
  return w >= 40 ? Math.min(w, 900) : LT_COLS[col].w;
}

// The narrowest a column gets in a narrow window: the wide ones (the people, the feature) give a third of their width,
// the state a quarter (its chip stays whole), before the table needs a scroll (at 1100 px the default columns,
// «Добавлено» among them, fit the card)
const LT_NAME_MIN = 140;
function ltMinWidth(col) {
  const w = ltWidth(col);
  return w >= 120 ? Math.round(w * (col === 'status' ? 0.75 : 0.65)) : w;
}

function ltTableTpl(cols) {
  const track = (c) => {
    const w = ltWidth(c), min = ltMinWidth(c);
    return min < w ? 'minmax(' + min + 'px, ' + w + 'px)' : w + 'px';
  };
  return [LT_LEAD, 'minmax(' + LT_NAME_MIN + 'px, 1fr)', ...cols.filter(c => c !== 'name').map(track)].join(' ');
}

// The table's least width: the lead columns, the name, the others at their least, the gaps (12 px) and the
// padding and border of the head row (2 × 24 + 2)
function ltTableMinW(cols) {
  const others = cols.filter(c => c !== 'name');
  return 22 + 18 + LT_NAME_MIN + others.reduce((s, c) => s + ltMinWidth(c), 0) + 12 * (others.length + 2) + 50;
}

function ltRowAttrs(m, extra = '') {
  const on = state.multi.has(m.id);
  const open = state.activeMeeting && state.activeMeeting.id === m.id;
  return `class="lt-row${extra}${on ? ' lt-on' : ''}${LT.cur === m.id ? ' lt-cur' : ''}${open ? ' lt-open' : ''}" data-mid="${m.id}" draggable="true"`;
}

// «Таблица» and «Папки» are one table: the columns of «Колонки» in their order, the groups as rows in it. In «Папки»
// the folder column is left out and there is no group row (the tree says it)
function ltTableHtml(groups, inFolders = false, budget = Infinity) {
  const p = ltPrefs();
  const cols = ltShownCols().filter(c => !(inFolders && c === 'folder'));
  const arrow = p.dir === 'asc' ? '▴' : '▾';
  const head = `<span>${ltAllBox()}</span><span></span>` + cols.map(c => `<span data-col="${c}" class="lt-hc${p.sort === c ? ' lt-sorted' : ''}" title="${escapeHtml(t('ltSortTip'))}">`
    + `<span class="lt-th">${escapeHtml(t(`ltCol_${c}`))}${p.sort === c ? `<span class="lt-arrow">${arrow}</span>` : ''}</span>`
    + (c === 'name' ? '' : `<span class="lt-rs" data-rs="${c}" title="${escapeHtml(t('ltResizeTip'))}"></span>`) + '</span>').join('');
  LT.row = m => `<div ${ltRowAttrs(m)}>${ltBox(m)}${ltKind(m)}` + cols.map(c => `<span class="lt-c lt-c-${c}">${ltCell(c, m)}</span>`).join('') + '</div>';
  // every recording is in LT.ids (the selection, Ctrl+A), those of the groups not folded in LT.vis (Shift, the keys);
  // the group rows and the rows in one list, of which the first `budget` rows are drawn (ltRenderMore the rest)
  const heads = !inFolders && p.group !== 'none';
  const shut = heads ? ltCollapsed() : new Set();
  const items = [];
  for (const [, label, ms, key] of groups) {
    for (const m of ms) LT.ids.push(m.id);
    const closed = heads && shut.has(String(key));
    if (heads) items.push({ key: String(key), label, n: ms.length, closed });
    if (closed) continue;
    for (const m of ms) { LT.vis.push(m.id); items.push({ m }); }
  }
  let cut = 0, rows = 0;
  while (cut < items.length && !(items[cut].m && rows >= budget)) { if (items[cut].m) rows++; cut++; }
  LT.rest = items.slice(cut);
  const drawn = items.slice(0, cut).map(x => (x.m ? LT.row(x.m) : ltGroupHead(x))).join('');
  const empty = inFolders && !items.length ? `<div class="lt-none">${escapeHtml(t('ltFolderEmpty'))}</div>` : '';
  const body = drawn || empty ? `<div class="lt-tbl">${drawn}${empty}</div>` : '';
  const minW = ltTableMinW(cols);
  return { html: `<div class="lt-hrow">${head}</div>${body}`, tpl: ltTableTpl(cols), minW };
}

// A card of «Карточки»: a frame of the video or the bars of the voices, the title, and the details ticked
// in «Колонки» (one setting for every view). A detail a recording lacks keeps its place on its card
function ltTile(m) {
  const on = c => ltPrefs().cols.includes(c);
  const ps = ltPeople(m);
  const colors = ps.length ? ps.map((s, i) => (/^#[0-9A-Fa-f]{6}$/.test(s.color || '') ? s.color : TK_COLORS[i % TK_COLORS.length])) : ['#8E8E93'];
  const pre = m.is_video
    ? `<div class="lt-tile-pre lt-vid"><img src="/api/meetings/${m.id}/thumb" loading="lazy" alt="" draggable="false" data-error="removeElement" data-error-args='[{"$": "el"}]'><span class="lt-play">▶</span></div>`
    : `<div class="lt-tile-pre">${Array.from({ length: 34 }, (_, k) => `<i style="height:${18 + Math.round(70 * Math.abs(Math.sin(k * 0.6 + m.id) * Math.cos(k * 0.2)))}%;background:${colors[k % colors.length]}"></i>`).join('')}</div>`;
  const when = [on('date') ? ltDate(m.recorded_at || m.created_at) : '', on('duration') && m.duration ? ltDur(m.duration) : ''].filter(Boolean).join(' · ');
  const chip = libFeatureChip(m);
  const more = [['added', () => `${t('ltCol_added')} ${ltDate(m.created_at)}`], ['folder', () => ltFolder(m)], ['tasks', () => { const n = ltTaskCount(m.id); return n ? `${t('ltCol_tasks')}: ${n}` : ''; }],
    ['lang', () => ltLang(m)], ['model', () => m.transcript_model || m.model_name || ''], ['size', () => (m.size_bytes ? formatSize(m.size_bytes) : '')]]
    .filter(([c]) => on(c));
  const moreText = more.map(([, f]) => f()).filter(Boolean).join(' · ');
  return `<div ${ltRowAttrs(m, ' lt-tile')}>${pre}<div class="lt-tile-b">`
    + `<div class="lt-tile-t">${ltKind(m)}${ltNameCell(m)}</div>`
    + (on('date') || on('duration') ? `<div class="lt-tile-m"${on('date') ? ` title="${escapeHtml(ltRecTip(m))}"` : ''}>${escapeHtml(when) || '&nbsp;'}</div>` : '')
    + (on('people') || on('status') ? `<div class="lt-tile-f">${on('people') ? ltFaces(m, 4) || `<span class="lt-dim">${escapeHtml(t('ltNoPeople'))}</span>` : '<span></span>'}${on('status') ? ltStatusChip(m) : ''}</div>` : '')
    + (on('feature') ? `<div class="lt-tile-ft">${chip ? `<span class="lt-ft">${chip}</span>` : `<span class="lt-dim">${escapeHtml(t('ftNoFeature'))}</span>`}</div>` : '')
    + (more.length ? `<div class="lt-tile-m lt-tile-more">${escapeHtml(moreText) || '&nbsp;'}</div>` : '')
    + `</div>${ltBox(m)}</div>`;
}

// «Папки»: the folder open, or the first one; 'none' is the recordings without a folder
function ltOpenFolder() {
  const v = ltPrefs().folder;
  if (v === 'none') return 'none';
  const id = Number(v);
  if (v && folderById(id)) return id;
  const first = ltFolderList().map(([f]) => f).find(f => (state.meetings || []).some(m => m.folder_id === f.id)) || sortedFolders(null)[0];
  return first ? first.id : 'none';
}

function ltFolderTree() {
  const open = ltOpenFolder();
  const count = new Map();
  let loose = 0;
  for (const m of state.meetings || []) {
    if (!ltChipMatch(m)) continue;
    if (m.folder_id != null && folderById(m.folder_id)) count.set(m.folder_id, (count.get(m.folder_id) || 0) + 1);
    else loose++;
  }
  // a folder of the user's is dragged onto another folder, or onto «Без папки» for the top level (libraryDrop)
  const row = (f, depth) => `<button type="button" class="lt-frow${open === f.id ? ' on' : ''}" data-folder="${f.id}" style="--d:${depth}"`
    + (f.system_key ? '' : ` draggable="true" data-dragstart="libraryDragStart" data-dragstart-args='[{"$": "event"}, "f", ${f.id}]'`)
    + ` data-dragover="libraryDragOver" data-dragover-args='[{"$": "event"}, ${f.id}]' data-dragleave="libraryDragLeave" data-dragleave-args='[{"$": "event"}]' data-drop="ltDropOnFolder" data-drop-args='[{"$": "event"}, ${f.id}]'>`
    + `<span class="lt-fname">${folderIcon(f)}<span class="lt-ell">${escapeHtml(folderName(f))}</span></span><span class="lt-dim">${count.get(f.id) || 0}</span></button>`
    + sortedFolders(f.id).map(c => row(c, depth + 1)).join('');
  return `<nav class="lt-ftree" aria-label="${escapeHtml(t('ltView_folders'))}">${sortedFolders(null).map(f => row(f, 0)).join('')}`
    + `<button type="button" class="lt-frow${open === 'none' ? ' on' : ''}" data-folder="none" style="--d:0"`
    + ` data-dragover="libraryDragOver" data-dragover-args='[{"$": "event"}, null]' data-dragleave="libraryDragLeave" data-dragleave-args='[{"$": "event"}]' data-drop="ltDropOnFolder" data-drop-args='[{"$": "event"}, null]'>`
    + `<span class="lt-fname">${ICON_FILE}<span class="lt-ell">${escapeHtml(t('ltNoFolder'))}</span></span><span class="lt-dim">${loose}</span></button>`
    + `<button type="button" class="lt-frow lt-fadd" data-click="createFolderPrompt" data-click-args='[null]'>＋ ${escapeHtml(t('ltNewFolder'))}</button></nav>`;
}

async function ltDropOnFolder(e, folderId) {
  e.currentTarget.classList.remove('drop-target');
  await libraryDrop(e, folderId);
  renderLibTable();
}

// The progress of the recordings being processed (live events, library.js): only the state of a row
// changes, so only that is drawn again; the whole table waits for a press to end (a click between the down
// and the up of a row, or a column being dragged, would lose its element), and the open «Колонки» panel is
// not made again under the pointer
function renderLibTableLive(rows) {
  if (state.appView !== 'libtable') return;
  syncLibProcessButton();
  if (LT.pressed) { LT.later = true; return; }
  if (rows && [...rows].every(ltRenderRowState)) return;
  renderLibTable({ live: true });
}

function ltRenderRowState(id) {
  const m = (state.meetings || []).find(x => x.id === id);
  if (!m) return false;
  const row = document.querySelector(`#lt-body [data-mid="${id}"]`);
  if (!row) return true;
  const mark = ltFocusMark();
  row.querySelectorAll('.lt-st').forEach(el => { el.outerHTML = ltStatusChip(m); });
  if (LT.cur !== id) row.querySelectorAll('.lt-st-act').forEach(b => { b.tabIndex = -1; });
  ltFocusBack(mark);
  return true;  // a row not shown: its progress does not change what is shown
}

// the press ends with the up, and also when the browser takes the pointer over (a native drag of a row or of a
// link: pointercancel and dragend, no up), or the progress waited for good
function ltPressEnd() {
  if (!LT.pressed) return;
  LT.pressed = false;
  // after the click that follows this up: the row clicked is still the one under it
  if (LT.later) setTimeout(() => { if (LT.later && !LT.pressed) { LT.later = false; renderLibTable({ live: true }); } }, 0);
}
['pointerup', 'pointercancel', 'dragend'].forEach(type => window.addEventListener(type, ltPressEnd, true));

function renderLibTable(opts = {}) {
  if (state.appView !== 'libtable') return;
  const p = ltPrefs();
  const box = document.getElementById('lt-body');
  if (!box) return;
  const all = state.meetings || [];
  const shown = ltSorted(all.filter(m => ltMatches(m)));
  // once per showing: a failed load must not ask again at every drawing
  if (ltShownCols().includes('tasks') && typeof TK !== 'undefined' && !TK.loaded && !LT.tasksAsked) {
    LT.tasksAsked = true;
    loadTasks().catch(() => {}).finally(() => { if (TK.loaded) renderLibTable(); });
  }
  LT.taskCounts = null;
  LT.ids = [];
  LT.vis = [];
  LT.rest = [];
  LT.longDur = shown.some(m => Number(m.duration) >= 3600);
  // drawn again (a progress, a change of the selection's features) with as many rows as were scrolled to
  const budget = Math.max(LT_CHUNK, LT.drawn || 0);
  renderLibTableCount(all, shown);
  let html = '', tpl = '', minW = 0;
  if (p.view === 'table') {
    ({ html, tpl, minW } = ltTableHtml(ltGroups(shown), false, budget));
  } else if (p.view === 'cards') {
    // one grid, the newest first: a day's group would leave a hole at the end of its row (the date is on each card)
    for (const m of shown) { LT.ids.push(m.id); LT.vis.push(m.id); }
    LT.row = ltTile;
    LT.rest = shown.slice(budget).map(m => ({ tile: true, m }));
    html = `<div class="lt-tiles">${shown.slice(0, budget).map(ltTile).join('')}</div>`;
  } else {
    const fid = ltOpenFolder();
    const f = fid === 'none' ? null : folderById(fid);
    const table = ltTableHtml([['folder', f ? folderName(f) : t('ltNoFolder'), shown]], true, budget);
    html = `<div class="lt-fview">${ltFolderTree()}<div class="lt-fmain" style="min-width:${table.minW}px">${table.html}</div></div>`;
    tpl = table.tpl;
  }
  // the selection is of the rows on screen: a search or a filter that hides a selected one takes it out, so
  // «Выбрано» and the actions of the selection never count or touch a recording that is not seen
  if (state.multi.size) {
    const seen = new Set(LT.ids);
    const kept = [...state.multi].filter(id => seen.has(id));
    if (kept.length !== state.multi.size) {
      state.multi = new Set(kept);
      renderMeetingsSidebar();
    }
  }
  box.className = `lt-body lt-v-${p.view}${p.dense ? ' lt-dense' : ''}`;
  box.style.setProperty('--lt-tpl', tpl || 'none');
  box.style.minWidth = minW ? `${minW}px` : '';
  const mark = ltFocusMark();
  box.innerHTML = html + (LT.rest.length ? '<div id="lt-more" class="lt-more" aria-hidden="true"></div>' : '');
  // after the table is made: the bar's «Выбрать все» counts the recordings shown, the box over the rows follows
  if (!(opts.live && (LT.colsOpen || LT.fltOpen))) renderLibTableBar();
  ltRove();
  ltFocusBack(mark);
  LT.drawn = LT.vis.length - LT.rest.filter(x => x.m).length;
  ltWatchEnd();
  const empty = document.getElementById('lt-empty');
  const none = !shown.length && p.view !== 'folders';
  empty.classList.toggle('hidden', !none);
  if (none) {
    empty.innerHTML = all.length
      ? `<div>${escapeHtml(t(LT.q.trim() ? 'noMatches' : 'libFilterNone'))}</div><button class="tk-btn tk-btn-sm" data-click="resetLibTableFilters">${escapeHtml(t('libFilterResetAll'))}</button>`
      : `<div>${escapeHtml(t('noRecordings'))}</div>`;
  }
}

// The next rows (LT_CHUNK, or up to the recording `until`) drawn under the last ones, with the group rows between
// them, in the table (or the grid of «Карточки»)
function ltRenderMore(until) {
  const box = document.getElementById('lt-body');
  if (!box || !LT.rest.length) return false;
  let n = LT_CHUNK;
  if (until != null) {
    const i = LT.rest.findIndex(x => x.m && x.m.id === until);
    if (i < 0) return false;
    n = Math.max(n, LT.rest.slice(0, i + 1).filter(x => x.m).length);
  }
  let cut = 0, rows = 0;
  while (cut < LT.rest.length && !(LT.rest[cut].m && rows >= n)) { if (LT.rest[cut].m) rows++; cut++; }
  const take = LT.rest.splice(0, cut);
  const html = take.map(x => (x.m ? LT.row(x.m) : ltGroupHead(x))).join('');
  box.querySelector(take[0].tile ? '.lt-tiles' : '.lt-tbl')?.insertAdjacentHTML('beforeend', html);
  LT.drawn += rows;
  ltRove();
  ltWatchEnd();
  return true;
}

// The mark after the last row drawn: within 800 px of the table's bottom edge, the next rows are drawn
function ltWatchEnd() {
  const end = document.getElementById('lt-more');
  if (!end) return;
  if (!LT.rest.length) { end.remove(); return; }
  const box = document.getElementById('lt-body');
  if (end !== box.lastElementChild) box.appendChild(end);  // after the table
  if (!LT.endWatch && typeof IntersectionObserver === 'function') {
    LT.endWatch = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) ltRenderMore(); },
      { root: document.getElementById('lt-scroll'), rootMargin: '0px 0px 800px 0px' });
  }
  if (!LT.endWatch) { while (LT.rest.length) ltRenderMore(); return; }
  LT.endWatch.disconnect();
  LT.endWatch.observe(end);  // observed again: it tells at once whether the mark is still in reach
}

// Beside the title: how many recordings, or what the search found in the texts
function renderLibTableCount(all, shown) {
  syncLibProcessButton();
  const el = document.getElementById('lt-count');
  if (!el) return;
  const q = LT.q.trim();
  if (q && LT.hits && LT.hitsQ === q) {
    const ids = new Set(shown.map(m => m.id));
    let places = 0, recs = 0;
    for (const [id, hits] of LT.hits) if (ids.has(id) && hits.length) { places += hits.length; recs++; }
    if (places) {
      el.textContent = t('ltFound').replace('{places}', () => plural(places, t('ltPlacesForms'))).replace('{recs}', () => plural(recs, t('ltInRecForms')));
      return;
    }
  }
  el.textContent = shown.length === all.length
    ? plural(all.length, t('ltCountForms'))
    : t('ltCountOf').replace('{n}', () => shown.length).replace('{all}', () => all.length);
}

// «Обработать всё» in the head: on while a recording has no text or a transcribed one has no analysis (the server
// counts exactly, app/pending.py: the files that are there, the jobs already queued)
function ltPendingCounts() {
  let tr = 0, an = 0;
  for (const m of state.meetings || []) {
    if (m.status === 'added' || (['failed', 'cancelled'].includes(m.status) && !m.transcript_model)) tr++;
    else if (m.status === 'completed' && m.has_transcript && !m.has_summary) an++;
  }
  return { tr, an };
}

function syncLibProcessButton() {
  const b = document.getElementById('lt-process');
  if (!b) return;
  const { tr, an } = ltPendingCounts();
  b.disabled = !(tr || an) || !!LT.processing;
  b.title = tr || an ? t('ltProcessTip') : t('ltProcessNone');
}

async function ltPost(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  const data = res ? await readJson(res) : {};
  if (!res || !res.ok) { showError(res ? errorText(data, res) : t('errorGeneric')); return null; }
  return data;
}

async function ltProcessPending() {
  if (LT.processing) return;
  LT.processing = true;
  syncLibProcessButton();
  try {
    const plan = await ltPost('/api/library/process-pending', { dry_run: true });
    if (!plan) return;
    const tr = Number(plan.transcribe) || 0, an = Number(plan.analyse) || 0;
    if (!tr && !an) { showWarning(t('ltProcessNone')); return; }
    const asr = !!document.getElementById('upload-model')?.value;  // a recognition model is downloaded
    const ai = !!plan.analysis_ready;
    if ((!tr || !asr) && (!an || !ai)) { showWarning(tr && !asr ? t('noModelInstalled') : t('anNeedModel')); return; }
    const lines = [];
    if (tr) lines.push(`${t('ltProcessTr')}: ${tr}${asr ? '' : ` (${t('ltProcessNoAsr')})`}`);
    if (an) lines.push(`${t('ltProcessAn')}: ${an}${ai ? '' : ` (${t('ltProcessNoAi')})`}`);
    if (!await confirmDialog(t('ltProcessQ'), lines.join('\n'), t('ltProcessGo'), false)) return;
    const out = await ltPost('/api/library/process-pending', { transcribe: asr, analyse: ai });
    if (!out) return;
    await loadMeetingsList();
    const done = t('ltProcessDone').replace('{tr}', () => Number(out.transcribe) || 0).replace('{an}', () => Number(out.analyse) || 0);
    const left = Number(out.analysis_waiting) || 0;
    showToast(left ? `${done}. ${t('anNeedModel')}` : done, null, left ? 'warning' : 'success');
  } finally {
    LT.processing = false;
    syncLibProcessButton();
  }
}

// --- The bar under the title: the filters and the views, or the selection in their place (one height:
// the list does not move when a recording is selected) ---
function ltChipCount(chip) {
  return (state.meetings || []).filter(m => ltMatches(m, { anyChip: true }) && ltChipMatch(m, chip)).length;
}

function renderLibTableBar() {
  const bar = document.getElementById('lt-bar');
  if (!bar) return;
  const p = ltPrefs();
  const n = state.multi.size;
  bar.classList.toggle('lt-selbar', n > 0);
  ltPaintAll();
  if (n) {
    // quiet actions with their icons on the tint of the selection (asked by the user: a row of framed buttons
    // looked crude); ✕ with the count clears it, «Удалить» stands apart at the end
    const act = (fn, ic, label, { args = '', tip = '', cls = '' } = {}) => `<button type="button" class="lt-sa${cls}" data-click="${fn}"`
      + (args ? ` data-click-args='${args}'` : '') + (tip ? ` title="${escapeHtml(tip)}"` : '') + `>${pultIcon(ic)}<span>${escapeHtml(label)}</span></button>`;
    const ev = '[{"$": "event"}]';
    bar.innerHTML = `<button type="button" class="lt-sa-x" data-click="clearLibSelection" title="${escapeHtml(t('ltClearSel'))} (Esc)" aria-label="${escapeHtml(t('ltClearSel'))}">✕</button>`
      + `<span class="lt-sel-n">${escapeHtml(t('libSelected').replace('{n}', () => n))}</span>`
      // the rest of the recordings shown, as the box over the rows does
      + (n < LT.ids.length ? `<button type="button" class="lt-sa lt-sa-all" data-click="ltSelectAll">${escapeHtml(t('ltSelectAllN').replace('{n}', () => LT.ids.length))}</button>` : '')
      + '<span class="tk-grow"></span>'
      + act('ltBulkFolder', 'folder', t('ltToFolder'), { args: ev })
      + act('ltBulkFeature', 'tag', t('ltToFeature'), { args: ev })
      + act('ltBulkExport', 'down', t('export'), { args: ev })
      + act('ltBulkTranscribe', 'wave', t('ltTranscribe'), { tip: t('ltTranscribeTip') })
      + `<button type="button" class="lt-sa lt-sa-more" data-click="ltBulkMore" data-click-args='${ev}' title="${escapeHtml(t('ltMoreTip'))}" aria-label="${escapeHtml(t('ltMoreTip'))}" aria-haspopup="menu">⋯</button>`
      + '<span class="lt-sa-sep" aria-hidden="true"></span>'
      // «Удалить» in sight (asked by the user: it was only in «⋯»); bulkDelete asks before anything goes
      + act('bulkDelete', 'trash', t('ltDelete'), { tip: 'Delete', cls: ' lt-sa-danger' });
    return;
  }
  // One «Фильтры ▾» with one panel for what were six buttons (asked by the user): the kind of recordings, the feature,
  // the folder and the grouping are its columns; what is in force stands beside it as a chip with ✕
  const fName = p.feature === 'none' ? t('ftNoFeature') : p.feature ? (featureById(p.feature) || {}).name : '';
  const ff = p.view === 'folders' ? '' : p.folderFilter === 'none' ? t('ltNoFolder') : p.folderFilter && folderById(Number(p.folderFilter)) ? folderName(folderById(Number(p.folderFilter))) : '';
  const grouped = !(p.view === 'cards' || p.view === 'folders') && p.group !== 'none';
  const views = LT_VIEWS.map(v => `<button type="button" class="lt-seg-b${p.view === v ? ' on' : ''}" data-click="ltSetView" data-click-args='["${v}"]' aria-pressed="${p.view === v}">${escapeHtml(t(`ltView_${v}`))}</button>`).join('');
  const on = [LT.chip !== 'all' && [t(`ltChip_${LT.chip}`), 'chip'], fName && [`${t('ltFeature')}: ${fName}`, 'feature'],
    ff && [`${t('ltCol_folder')}: ${ff}`, 'folder'], grouped && [`${t('ltGrouping')}: ${t(`ltGroup_${p.group}`)}`, 'group']].filter(Boolean);
  const nf = on.filter(x => x[1] !== 'group').length;  // the filters in force: the grouping hides no recording
  const off = ([label, what]) => `<button type="button" class="lt-chip on lt-fchip" data-click="ltClearFilter" data-click-args='["${what}"]' title="${escapeHtml(t('ltFilterClearTip'))}">`
    + `<span class="lt-ell">${escapeHtml(label)}</span><span class="lt-fx" aria-hidden="true">✕</span></button>`;
  bar.innerHTML = `<span class="lt-fl"><button type="button" id="lt-filter-btn" class="lt-chip${nf ? ' on' : ''}" data-lt-flt data-click="toggleLibTableFilter" aria-haspopup="dialog" aria-expanded="${LT.fltOpen}">`
    + `${LT_SVG(LT_ICON.filter, 13)}<span>${escapeHtml(t('ltFilter'))}</span>${nf ? `<b>${nf}</b>` : ''}${VX_CARET}</button>`
    + on.map(off).join('') + '</span>'
    + `<span class="lt-fr"><span class="lt-seg" role="group" title="${escapeHtml(t('ltViewTip'))}">${views}</span>`
    + `<span class="lt-cols-wrap"><button type="button" class="lt-btn" data-lt-cols data-click="toggleLibTableColumns" aria-haspopup="dialog" aria-expanded="${LT.colsOpen}" title="${escapeHtml(t(p.view === 'cards' ? 'ltColumnsCardsTip' : 'ltColumnsTip'))}">${LT_SVG(LT_ICON.cols, 14)}<span>${escapeHtml(t('ltColumns'))}</span></button>`
    + (LT.colsOpen ? ltColumnsPopHtml() : '') + '</span></span>'
    // the panel of «Фильтры» in the bar itself: the filters' line clips what leaves it (overflow), so it is placed
    // under its button from here
    + (LT.fltOpen ? ltFilterPopHtml() : '');
  if (LT.fltOpen) ltPlaceFilterPop();
}

function ltPlaceFilterPop() {
  const bar = document.getElementById('lt-bar'), btn = document.getElementById('lt-filter-btn'), pop = document.getElementById('lt-flt-pop');
  if (!bar || !btn || !pop) return;
  const b = bar.getBoundingClientRect(), r = btn.getBoundingClientRect();
  pop.style.maxWidth = `${Math.round(b.width)}px`;  // a narrow window: the columns wrap inside the bar's width
  pop.style.left = `${Math.max(0, Math.min(r.left - b.left, b.width - pop.offsetWidth))}px`;
  pop.style.top = `${r.bottom - b.top + 6}px`;
}

function ltSetChip(c) {
  LT.chip = LT_CHIPS.includes(c) ? c : 'all';
  renderLibTable();
}

// ✕ of a filter in force: that one goes, the others stay
function ltClearFilter(what) {
  if (what === 'chip') LT.chip = 'all';
  else if (what === 'feature') ltSave({ feature: '' });
  else if (what === 'folder') ltSave({ folderFilter: '' });
  else if (what === 'group') ltSave({ group: 'none' });
  renderLibTable();
}

function ltSetView(v) {
  LT.colsOpen = false;
  ltSave({ view: LT_VIEWS.includes(v) ? v : 'table' });
  renderLibTable();
}

// --- The search: here by title, people and features at once, on the server by the words of the texts ---
function onLibTableSearch(value) {
  LT.q = value || '';
  const q = LT.q.trim();
  clearTimeout(LT.searchTimer);
  if (!q) { LT.hits = null; LT.hitsQ = ''; renderLibTable(); return; }
  renderLibTable();
  LT.searchTimer = setTimeout(() => runLibTableSearch(q), 220);
}

async function runLibTableSearch(q) {
  const res = await fetch(`/api/meetings/search?q=${encodeURIComponent(q)}`).catch(() => null);
  const data = res && res.ok ? await readJson(res) : [];
  if (q !== LT.q.trim()) return;  // an older search answered late
  LT.hits = new Map((Array.isArray(data) ? data : []).map(r => [Number(r.meeting_id), r.hits || []]));
  LT.hitsQ = q;
  renderLibTable();
}

function resetLibTableFilters() {
  LT.q = '';
  LT.hits = null;
  LT.chip = 'all';
  const q = document.getElementById('lt-q');
  if (q) q.value = '';
  ltSave({ feature: '', folderFilter: '' });
  renderLibTable();
}

// The table button in the library header of the sidebar: the section, or back to what the main area showed
function toggleLibTable() {
  if (state.appView === 'libtable') switchAppView(state.prevView && state.prevView !== 'libtable' ? state.prevView : state.activeMeeting ? 'library' : 'home');
  else switchAppView('libtable');
}

function syncLibTableButton() {
  const on = state.appView === 'libtable';
  const btn = document.getElementById('lib-table-btn');
  if (!btn) return;
  btn.classList.toggle('lib-table-on', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
}

// --- Menus ---
function ltMenuUnder(e, items, opts) {
  e.preventDefault();
  e.stopPropagation();
  const r = e.currentTarget.getBoundingClientRect();
  openTextMenuAt(items, r.left, r.bottom + 4, opts);
}

const ltTick = (on, label) => `${on ? '✓' : ' '}  ${label}`;

// The folders with their depth, as in the tree of «Папки»
function ltFolderList(parentId = null, depth = 0) {
  return sortedFolders(parentId).flatMap(f => [[f, depth], ...ltFolderList(f.id, depth + 1)]);
}

// --- «Фильтры»: one panel under its button, a column each for the kind, the feature, the folder and the grouping. A
// choice applies at once and the panel stays (several in a row); a click outside, Esc or «Готово» closes it ---
function ltFilterPopHtml() {
  const p = ltPrefs();
  const used = new Set((state.meetings || []).flatMap(m => m.features || []));
  const feats = (state.features || []).filter(f => used.has(f.id)).sort((a, b) => _libCollator.compare(a.name, b.name));
  const opt = (k, v, label, on, n = '') => `<button type="button" class="lt-fo${on ? ' on' : ''}" data-fk="${k}" data-fv="${escapeHtml(v)}" aria-pressed="${on}">`
    + `<span class="lt-ell">${escapeHtml(label)}</span>${n === '' ? '' : `<span class="lt-fo-n">${n}</span>`}</button>`;
  const col = (title, body) => `<div class="lt-fcol"><div class="lt-fcol-t">${escapeHtml(title)}</div><div class="lt-fcol-l">${body}</div></div>`;
  const note = key => `<div class="lt-fcol-off">${escapeHtml(t(key))}</div>`;
  const any = LT.chip !== 'all' || !!p.feature || (p.view !== 'folders' && !!p.folderFilter);  // the grouping stays
  return `<div id="lt-flt-pop" class="lt-fltpop" role="dialog" aria-label="${escapeHtml(t('ltFilter'))}"><div class="lt-fcols">`
    + col(t('ltFilterKind'), LT_CHIPS.map(c => opt('chip', c, t(c === 'all' ? 'ltFeatureAll' : `ltChip_${c}`), LT.chip === c, c === 'all' ? '' : ltChipCount(c))).join(''))
    + col(t('ltFeature'), opt('feature', '', t('ltFilterAnyFeature'), !p.feature)
      + feats.map(f => opt('feature', String(f.id), f.name, p.feature === String(f.id))).join('')
      + opt('feature', 'none', t('ftNoFeature'), p.feature === 'none'))
    + col(t('ltCol_folder'), p.view === 'folders' ? note('ltFolderOffTip') : opt('folder', '', t('ltFolderAll'), !p.folderFilter)
      + ltFolderList().map(([f, d]) => opt('folder', String(f.id), `${'\u2003'.repeat(d)}${folderName(f)}`, p.folderFilter === String(f.id))).join('')
      + opt('folder', 'none', t('ltNoFolder'), p.folderFilter === 'none'))
    + col(t('ltGrouping'), p.view === 'cards' || p.view === 'folders' ? note('ltGroupOffTip')
      : LT_GROUPS.map(g => opt('group', g, t(`ltGroupOpt_${g}`), p.group === g)).join(''))
    + '</div><div class="lt-colpop-f">'
    + `<span class="lt-flt-fl"><button type="button" class="lt-btn lt-ghost" data-flt-reset${any ? '' : ' disabled'}>${LT_SVG(LT_ICON.reset, 13)}${escapeHtml(t('ltFilterReset'))}</button>`
    + `<button type="button" class="lt-btn lt-ghost" data-flt-features>${escapeHtml(t('ftManage'))}</button></span>`
    + `<button type="button" class="lt-btn lt-go" data-flt-close>${escapeHtml(t('ltDone'))}</button></div></div>`;
}

function toggleLibTableFilter() {
  LT.fltOpen = !LT.fltOpen;
  LT.colsOpen = false;
  renderLibTableBar();
  if (LT.fltOpen) document.getElementById('lt-flt-pop')?.classList.add('vx-pop-in');
}

function closeLibTableFilter() {
  if (!LT.fltOpen) return;
  LT.fltOpen = false;
  renderLibTableBar();
}

document.addEventListener('click', (e) => {
  if (LT.fltOpen && e.target.isConnected && !e.target.closest?.('#lt-flt-pop, [data-lt-flt]')) closeLibTableFilter();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLibTableFilter(); });

// --- «Колонки»: a panel under its button; a box shows a column, a drag changes the order ---
function ltColumnsPopHtml() {
  const p = ltPrefs();
  return `<div id="lt-cols-pop" class="lt-colpop" role="dialog" aria-label="${escapeHtml(t('ltColumns'))}">`
    + `<div class="lt-colpop-t">${escapeHtml(t('ltColumns'))}</div>`
    // the cards show the details ticked here; the table and the folders their columns, in rows of one density
    + (p.view === 'cards' ? `<div class="lt-colpop-s">${escapeHtml(t('ltColumnsCards'))}</div>`
      : `<div class="lt-colpop-dn"><span>${escapeHtml(t('ltRows'))}</span><span class="lt-seg">${[[false, 'ltRowsNormal'], [true, 'ltRowsDense']]
        .map(([d, k]) => `<button type="button" class="lt-seg-b${!!p.dense === d ? ' on' : ''}" data-dense="${d ? 1 : 0}" aria-pressed="${!!p.dense === d}">${escapeHtml(t(k))}</button>`).join('')}</span></div>`)
    + `<div class="lt-colpop-s">${escapeHtml(t('ltColumnsDrag'))}</div>`
    + p.order.map(c => `<label class="lt-colrow" draggable="true" data-colrow="${c}"><span class="lt-grip" aria-hidden="true">⋮⋮</span>`
      + `<input type="checkbox" data-col="${c}"${p.cols.includes(c) ? ' checked' : ''}><span>${escapeHtml(t(`ltColFull_${c}`))}</span></label>`).join('')
    + `<div class="lt-colpop-f"><button type="button" class="lt-btn lt-ghost" data-col-reset title="${escapeHtml(t('ltColumnsResetTip'))}">${LT_SVG(LT_ICON.reset, 13)}${escapeHtml(t('ltColumnsReset'))}</button>`
    + `<button type="button" class="lt-btn lt-go" data-cols-close>${escapeHtml(t('ltDone'))}</button></div></div>`;
}

function toggleLibTableColumns() {
  LT.colsOpen = !LT.colsOpen;
  LT.fltOpen = false;
  renderLibTableBar();
  // the motion only on opening: the panel redrawn by a tick inside it comes without it
  if (LT.colsOpen) document.getElementById('lt-cols-pop')?.classList.add('vx-pop-in');
}

function closeLibTableColumnsMenu() {
  if (!LT.colsOpen) return;
  LT.colsOpen = false;
  renderLibTableBar();
}

document.addEventListener('click', (e) => {
  if (LT.colsOpen && e.target.isConnected && !e.target.closest?.('#lt-cols-pop, [data-lt-cols]')) closeLibTableColumnsMenu();  // a click that redrew the panel is inside it
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLibTableColumnsMenu(); });

(function wireLibTableBar() {
  const bar = document.getElementById('lt-bar');
  if (!bar) return;
  bar.addEventListener('change', (e) => {
    const box = e.target.closest('input[data-col]');
    if (!box) return;
    const c = box.dataset.col, cols = ltPrefs().cols;
    ltSave({ cols: box.checked ? [...cols.filter(x => x !== c), c] : cols.filter(x => x !== c) });
    renderLibTable();
  });
  bar.addEventListener('click', (e) => {
    const dense = e.target.closest('[data-dense]');
    if (dense) { ltSave({ dense: dense.dataset.dense === '1' }); renderLibTable(); }
    else if (e.target.closest('[data-col-reset]')) { ltSave({ cols: [...LT_DEFAULT_COLS], order: [...LT_ORDER], widths: {}, dense: false }); renderLibTable(); }
    else if (e.target.closest('[data-cols-close]')) closeLibTableColumnsMenu();
    const fo = e.target.closest('[data-fk]');
    if (fo) {
      const k = fo.dataset.fk, v = fo.dataset.fv;
      if (k === 'chip') LT.chip = LT_CHIPS.includes(v) ? v : 'all';
      else if (k === 'feature') ltSave({ feature: v });
      else if (k === 'folder') ltSave({ folderFilter: v });
      else if (k === 'group') ltSave({ group: LT_GROUPS.includes(v) ? v : 'none' });
      renderLibTable();
    } else if (e.target.closest('[data-flt-reset]')) {
      LT.chip = 'all';
      ltSave({ feature: '', folderFilter: '' });
      renderLibTable();
    } else if (e.target.closest('[data-flt-features]')) {
      const id = Number(ltPrefs().feature) || 0;
      closeLibTableFilter();
      openFeatureDrawer(id);
    } else if (e.target.closest('[data-flt-close]')) closeLibTableFilter();
  });
  let dragCol = null;
  bar.addEventListener('dragstart', (e) => {
    const row = e.target.closest?.('[data-colrow]');
    if (!row) return;
    dragCol = row.dataset.colrow;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', dragCol);
    e.stopPropagation();
  });
  bar.addEventListener('dragover', (e) => {
    const row = e.target.closest?.('[data-colrow]');
    if (!dragCol || !row) return;
    e.preventDefault();
    e.stopPropagation();
    bar.querySelectorAll('.lt-colrow-over').forEach(x => x.classList.remove('lt-colrow-over'));
    row.classList.add('lt-colrow-over');
  });
  bar.addEventListener('drop', (e) => {
    const row = e.target.closest?.('[data-colrow]');
    if (!dragCol || !row) return;
    e.preventDefault();
    e.stopPropagation();
    const to = row.dataset.colrow;
    // dropped on itself: it stays (it went one place before the last: audit)
    if (to === dragCol) { dragCol = null; bar.querySelectorAll('.lt-colrow-over').forEach(x => x.classList.remove('lt-colrow-over')); return; }
    const order = ltPrefs().order.filter(c => c !== dragCol);
    order.splice(order.indexOf(to) + (ltPrefs().order.indexOf(dragCol) < ltPrefs().order.indexOf(to) ? 1 : 0), 0, dragCol);
    dragCol = null;
    ltSave({ order });
    renderLibTable();
  });
  bar.addEventListener('dragend', () => { dragCol = null; });
})();

// --- The selection: the box, Ctrl and Shift; a plain click opens the recording ---
function ltToggle(id) {
  if (state.multi.has(id)) state.multi.delete(id); else state.multi.add(id);
  LT.anchor = id;
  LT.cur = id;
}

function ltPick(e, id) {
  if (e.shiftKey) {
    // the rows on screen between the two: a folded group's rows are not taken
    const from = LT.vis.indexOf(LT.anchor ?? LT.cur);
    const to = LT.vis.indexOf(id);
    state.multi = new Set(from < 0 || to < 0 ? [id] : LT.vis.slice(Math.min(from, to), Math.max(from, to) + 1));
    LT.cur = id;
    document.getSelection()?.removeAllRanges();
  } else {
    ltToggle(id);
  }
  ltPaintPick();
}

// The pick is repainted on the rows in place, and the bar follows
function ltPaintPick() {
  for (const el of document.querySelectorAll('#lt-body [data-mid]')) {
    const id = Number(el.dataset.mid), on = state.multi.has(id);
    el.classList.toggle('lt-on', on);
    el.classList.toggle('lt-cur', LT.cur === id);
    const box = el.querySelector('.lt-cbx');
    if (box) { box.classList.toggle('on', on); box.setAttribute('aria-checked', String(on)); }
  }
  ltRove();
  renderMeetingsSidebar();
  renderLibTableBar();
}

function ltMove(step) {
  if (!LT.vis.length) return;
  const i = LT.vis.indexOf(LT.cur);
  LT.cur = LT.vis[Math.max(0, Math.min(LT.vis.length - 1, i < 0 ? 0 : i + step))];
  if (!document.querySelector(`#lt-body [data-mid="${LT.cur}"]`)) ltRenderMore(LT.cur);  // a row not drawn yet
  // the focus on a button of the row left: back to the table, so Tab reaches the buttons of the new current row
  if (document.activeElement?.closest?.('#lt-body [data-mid]')) document.getElementById('lt-scroll')?.focus({ preventScroll: true });
  ltPaintPick();
  document.querySelector(`#lt-body [data-mid="${LT.cur}"]`)?.scrollIntoView({ block: 'nearest' });
}

function ltOpen(id) {
  state.multi.clear();
  LT.cur = id;
  renderLibSelectionBar();
  openMeeting(id);
}

(function wireLibTable() {
  const body = document.getElementById('lt-body');
  const scroll = document.getElementById('lt-scroll');
  if (!body || !scroll) return;
  const rowOf = e => e.target.closest && e.target.closest('[data-mid]');
  body.addEventListener('click', (e) => {
    if (e.target.closest('.lt-rs')) return;
    const folder = e.target.closest('[data-folder]');
    if (folder) { ltSave({ folder: folder.dataset.folder }); renderLibTable(); return; }
    if (e.target.closest('[data-cbx-all]')) { ltSelectAll(); return; }
    const grp = e.target.closest('[data-grp]');
    if (grp) { ltToggleGroup(grp.dataset.grp); return; }
    const hc = e.target.closest('.lt-hc[data-col]');
    if (hc) {
      const c = hc.dataset.col, p = ltPrefs();
      // the column always saved with its direction: in «Основное» the stored sort may be a column it does not show,
      // and the direction alone changed only the sort of «Всё» (found in a review: the click did nothing)
      const next = p.sort === c ? { sort: c, dir: p.dir === 'asc' ? 'desc' : 'asc' } : { sort: c, dir: ['name', 'feature', 'people', 'lang', 'model', 'folder'].includes(c) ? 'asc' : 'desc' };
      // the day groups follow the date sorted by: «Добавлено» — the days added, «Дата записи» — the days recorded
      if (p.group === 'day' && c === 'added') next.group = 'added';
      if (p.group === 'added' && c === 'date') next.group = 'day';
      ltSave(next);
      renderLibTable();
      return;
    }
    // the feature cell and the status's action; with Shift, Ctrl or ⌘ they are a click on their row (the selection).
    // The menus left open close first (the click goes no further: the document's click would close the feature menu)
    const cp = e.target.closest('[data-copy-ref]');
    if (cp) {
      e.stopPropagation();
      const m = state.meetings.find(x => x.id === Number(cp.dataset.copyRef));
      if (m) copyText(meetingRefText(m));
      return;
    }
    const fp = e.target.closest('[data-ft-pick]');
    const act = e.target.closest('[data-st-act]');
    if ((fp || act) && !(e.ctrlKey || e.metaKey || e.shiftKey)) {
      e.stopPropagation();
      closeAllMenus(fp ? VX_LAYERS.find(l => l.name === 'text-menu') : null);
      if (fp) {
        // a selected row while several are selected: the feature for all of them, as «Фича» of the selection bar
        const id = Number(fp.dataset.ftPick);
        ltFeaturePick(fp, id, state.multi.size > 1 && state.multi.has(id) ? ltSelected() : null);
      } else {
        ltStatusDo(act.dataset.stAct, Number(act.dataset.stId));  // this recording only; the selection stays
      }
      return;
    }
    const hit = e.target.closest('.lt-snip');
    if (hit) { e.stopPropagation(); openLibraryHit(Number(hit.dataset.hit), Number(hit.dataset.at) || 0); return; }
    const row = rowOf(e);
    if (!row) return;
    const id = Number(row.dataset.mid);
    if (e.target.closest('.lt-cbx') || e.ctrlKey || e.metaKey || e.shiftKey) ltPick(e, id);
    else if (state.multi.size) ltPick(e, id);  // while recordings are selected a click adds or takes away
    else ltOpen(id);
  });
  body.addEventListener('contextmenu', (e) => {
    const folder = e.target.closest('[data-folder]');
    if (folder && folder.dataset.folder !== 'none' && !folder.classList.contains('lt-fadd')) { openFolderMenu(e, Number(folder.dataset.folder)); return; }
    const row = rowOf(e);
    if (!row) return;
    const id = Number(row.dataset.mid);
    if (!state.multi.has(id)) { state.multi.clear(); LT.cur = id; ltPaintPick(); }
    openRecordingContextMenu(e, id);
  });
  body.addEventListener('dragstart', (e) => {
    const row = rowOf(e);
    if (row) libraryDragStart(e, 'm', Number(row.dataset.mid));
  });
  body.addEventListener('dragend', () => {
    clearLibraryDrag();
    body.querySelectorAll('.drop-target').forEach(x => x.classList.remove('drop-target'));
  });
  // the cursor's frame on a row only once the keyboard is used in the table, not on opening it or after a click
  scroll.addEventListener('pointerdown', () => scroll.classList.remove('lt-kbd'));
  scroll.addEventListener('keydown', (e) => {
    if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '')) return;
    // Enter and Space on a button of a row (a status's action, a place found) press that button, not the row
    if ((e.key === 'Enter' || e.key === ' ') && e.target !== scroll && e.target.closest?.('button')) return;
    if (['ArrowDown', 'ArrowUp', 'Enter', ' ', 'Home', 'End'].includes(e.key)) scroll.classList.add('lt-kbd');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); ltMove(e.key === 'ArrowDown' ? 1 : -1); }
    else if (e.key === 'Enter' && LT.cur != null) { e.preventDefault(); ltOpen(LT.cur); }
    else if (e.key === ' ' && LT.cur != null) { e.preventDefault(); ltToggle(LT.cur); ltPaintPick(); }
    else if (e.key === 'Escape' && state.multi.size) { e.preventDefault(); clearLibSelection(); }
    else if ((e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) && LT.cur != null) {
      // the recording's menu from the keyboard: under the current row, the focus in it and back here after
      e.preventDefault();
      const row = document.querySelector(`#lt-body [data-mid="${LT.cur}"]`);
      if (!row) return;
      const at = row.querySelector('.lt-c-name') || row, r = at.getBoundingClientRect();
      openRecordingContextMenu({ type: 'keydown', vxKeys: true, vxOpener: document.activeElement, vxAnchor: at, target: row,
        clientX: r.left, clientY: r.bottom, preventDefault() {}, stopPropagation() {} }, LT.cur);
    }
    else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyA') {
      e.preventDefault();
      state.multi = new Set(LT.ids);
      ltPaintPick();
    }
  });
  // The width of a column: dragged at the right edge of its header
  body.addEventListener('pointerdown', () => { LT.pressed = true; }, true);  // ends on the window (above)
  body.addEventListener('pointerdown', (e) => {
    const rs = e.target.closest && e.target.closest('.lt-rs');
    if (!rs) return;
    e.preventDefault();
    e.stopPropagation();
    const c = rs.dataset.rs;
    const start = ltWidth(c), x0 = e.clientX;
    try { rs.setPointerCapture(e.pointerId); } catch (err) { /* the pointer is already gone */ }
    document.body.classList.add('lt-resizing');
    let w = start, done = false;
    const move = (ev) => {
      w = Math.max(40, Math.min(900, Math.round(start + zpx(ev.clientX - x0))));
      const widths = { ...ltPrefs().widths, [c]: w };
      body.style.setProperty('--lt-tpl', `${LT_LEAD} minmax(${LT_NAME_MIN}px, 1fr) ${ltShownCols().filter(x => x !== 'name').map(x => `${x === c ? w : (Number(widths[x]) >= 40 ? Math.min(widths[x], 900) : LT_COLS[x].w)}px`).join(' ')}`);
    };
    // the end is heard on the window and when the capture is lost (the handle redrawn, the window left):
    // the cursor «col-resize» and the selection off must never stay behind
    const up = () => {
      if (done) return;
      done = true;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      rs.removeEventListener('lostpointercapture', up);
      document.body.classList.remove('lt-resizing');
      LT.pressed = false;
      LT.later = false;
      ltSave({ widths: { ...ltPrefs().widths, [c]: w } });
      renderLibTable();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    rs.addEventListener('lostpointercapture', up);
  });
})();

// --- The actions of the selection bar ---
function ltSelected() {
  return libSelectedInOrder();
}

function ltBulkFolder(e) {
  const list = ltSelected();
  const move = id => async () => {
    for (const m of list) await moveMeetingToFolder(m.id, id);
    renderLibTable();
  };
  ltMenuUnder(e, [
    ...ltFolderList().map(([f, d]) => ({ label: `${'   '.repeat(d)}${folderName(f)}`, on: list.every(m => m.folder_id === f.id), run: move(f.id) })),
    { sep: true },
    { label: t('ltNoFolder'), run: move(null) },
    { label: `${t('ltNewFolder')}…`, run: async () => {
      const name = (await askText(t('folderNamePrompt'), '') || '').trim();
      if (!name) return;
      const res = await fetch('/api/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parent_id: null }) });
      const data = await readJson(res);
      if (!res.ok) { showError(data.detail); return; }
      await loadFolders();
      await move(data.id)();
    } },
  ]);
}

// mode: "add" or "remove" the feature fid, or "clear" all of them
async function ltSetFeatures(list, mode, fid) {
  let failed = 0, why = '';
  for (const m of list) {
    const had = m.features || [];
    const ids = mode === 'clear' ? [] : mode === 'remove' ? had.filter(x => x !== fid) : [...new Set([...had, fid])];
    const res = await fetch(`/api/meetings/${m.id}/features`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, for_series: false }) }).catch(() => null);
    const data = res ? await readJson(res) : {};
    if (!res || !res.ok) { failed++; why = why || (res ? errorText(data, res) : t('errorGeneric')); continue; }
    m.features = data.features || [];
    m.feature_suggestions = data.feature_suggestions || [];
    if (state.activeMeeting && state.activeMeeting.id === m.id) applyMeetingFeatures(state.activeMeeting, data);
  }
  scheduleSidebarRender();
  renderLibTable();
  if (failed) showError(bulkFailedText(failed, why));
}

// A feature on all of them, or off all of them when they all have it already
function ltBulkFeature(e) {
  ltMenuUnder(e, ltFeatureItems(ltSelected()));
}

// The same menu for one recording (or the selection it is in), under its «Фича» cell
function ltFeaturePick(el, id, list) {
  const m = (state.meetings || []).find(x => x.id === id);
  if (!m) return;
  const r = el.getBoundingClientRect();
  openTextMenuAt(ltFeatureItems(list && list.length ? list : [m]), r.left, r.bottom + 4);
}

function ltFeatureItems(list) {
  const feats = (state.features || []).slice().sort((a, b) => _libCollator.compare(a.name, b.name));
  return [
    ...feats.map(f => {
      const all = list.every(m => (m.features || []).includes(f.id));
      return { label: f.name, on: all, run: () => ltSetFeatures(list, all ? 'remove' : 'add', f.id) };
    }),
    ...(feats.length ? [{ sep: true }] : []),
    { label: `${t('ltNewFeature')}…`, run: async () => {
      const name = (await askText(t('ltNewFeature'), '') || '').trim();
      if (!name) return;
      const res = await fetch('/api/features', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      const data = await readJson(res);
      if (!res.ok) { showError(data.detail); return; }
      await loadFeatures();
      await ltSetFeatures(list, 'add', data.id);
    } },
    { label: t('ltFeatureClear'), disabled: !list.some(m => (m.features || []).length), run: () => ltSetFeatures(list, 'clear') },
  ];
}

function ltBulkExport(e) {
  ltMenuUnder(e, [['docx', 'Word (.docx)'], ['md', 'Markdown (.md)'], ['txt', t('ltExportTxt')], ['srt', t('ltExportSrt')]]
    .map(([fmt, label]) => ({ label, run: () => ltExportMany(fmt) })));
}

function ltExportName(res, m, fmt) {
  const disp = res.headers.get('content-disposition') || '';
  const utf = disp.match(/filename\*=UTF-8''([^;]+)/i), plain = disp.match(/filename="?([^";]+)"?/i);
  if (utf) { try { return decodeURIComponent(utf[1]); } catch (e) { return utf[1]; } }
  if (plain) return plain[1];
  return `${(m.title || 'meeting').replace(/[^a-zA-Z0-9а-яА-ЯёЁ _-]/g, '_').trim() || 'meeting'}.${fmt}`;
}

// Recordings of the same name get «Name (2).docx», «Name (3).docx»… in one export (the second one wrote over the
// first: audit)
function ltUniqueName(name, used) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
  let out = name;
  for (let n = 2; used.has(out.toLocaleLowerCase()); n++) out = `${stem} (${n})${ext}`;
  used.add(out.toLocaleLowerCase());
  return out;
}

// The texts of the selected recordings: into one folder chosen once (the page's folder picker), or each
// with its own «Сохранить как» where that picker is not there
async function ltExportMany(fmt) {
  const list = ltSelected().filter(m => m.status === 'completed');
  if (!list.length) { showWarning(t('bulkNoTranscripts')); return; }
  if (typeof window.showDirectoryPicker !== 'function') {
    for (const m of list) await exportMeetingById(m.id, fmt);
    return;
  }
  let dir;
  try { dir = await window.showDirectoryPicker({ mode: 'readwrite' }); } catch (err) { return; }  // cancelled
  let saved = 0, failed = 0, why = '';
  const used = new Set();
  for (const m of list) {
    try {
      const res = await fetch(`/api/meetings/${m.id}/export/${fmt}`);
      if (!res.ok) { failed++; why = why || await bulkWhy(res); continue; }
      const blob = await res.blob();
      const file = await dir.getFileHandle(ltUniqueName(ltExportName(res, m, fmt), used), { create: true });
      const w = await file.createWritable();
      await w.write(blob);
      await w.close();
      saved++;
    } catch (err) {
      failed++;
      why = why || err.message || t('errorGeneric');
    }
  }
  showToast(failed ? bulkFailedText(failed, why) : t('ltExported').replace('{n}', () => saved).replace('{dir}', () => dir.name), null, failed ? 'warning' : 'success');
}

// Recognition again for the selected ones that have no text (added only, failed, cancelled, cleared)
async function ltBulkTranscribe() {
  const list = ltSelected().filter(m => LT_UNTRANSCRIBED.includes(m.status));
  if (!list.length) { showWarning(t('ltNothingToTranscribe')); return; }
  if (!requireRecognitionModel()) return;
  let queued = 0, failed = 0, why = '';
  for (const m of list) {
    const res = await fetch(`/api/meetings/${m.id}/retry`, { method: 'POST' }).catch(() => null);
    if (res && res.ok) queued++; else { failed++; why = why || await bulkWhy(res); }
  }
  await loadMeetingsList();
  showToast(failed ? bulkFailedText(failed, why) : t('ltQueuedN').replace('{n}', () => plural(queued, t('ltCountForms'))), null, failed ? 'warning' : 'success');
}

// The rest of what the old bar of the selection did: one name for all, titles from the texts, delete
function ltBulkMore(e) {
  ltMenuUnder(e, [
    { label: `${t('bulkRename')}…`, run: () => bulkRename() },
    { label: t('bulkAutoTitle'), run: () => bulkAutoTitles() },
    ...(state.system?.settings?.calendar_ics ? [{ label: t('ctxCalendarTitle'), run: () => bulkTitlesFromCalendar() }] : []),
    { sep: true },
    { label: t('ctxDelete'), danger: true, run: () => bulkDelete() },
  ]);
}

registerView('libtable', {
  show: () => {
    if (LT.cur == null && state.activeMeeting) LT.cur = state.activeMeeting.id;
    LT.tasksAsked = false;
    LT.drawn = 0;  // a new visit starts with the first rows
    syncLibTableButton();
    renderLibTable();
    renderLibSelectionBar();
    document.getElementById('lt-scroll')?.classList.remove('lt-kbd');
    nextFrame(() => document.getElementById('lt-scroll')?.focus({ preventScroll: true }));
  },
  // the selection belongs to the table on screen: it does not stay behind, unseen, for Delete in another section
  hide: () => { syncLibTableButton(); LT.colsOpen = false; LT.fltOpen = false; state.multi.clear(); nextFrame(renderLibSelectionBar); },
  refresh: renderLibTable,
});
// «Основное» / «Всё» changed: the columns and the bar of that interface (renderLibTable draws only while it is seen)
window.addEventListener('vx-ui-level', () => { LT.colsOpen = false; LT.fltOpen = false; renderLibTable(); });
