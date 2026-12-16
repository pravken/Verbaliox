// Verbaliox page script: the work modes (app/work_modes.py). A mode is a saved scenario: when to record, what runs
// during a meeting, what follows it. One mode is in force for the whole program: the cards of the strip of «Сегодня»
// (static/parts/home.html) pick it, the strip under them says what the mode does and why it is on, the editor (the window
// «Режимы работы», static/parts/modals.html) saves each change at once. The tray's «Режим» submenu goes the same way.
// The server applies a mode by writing its settings; the page reads them again on the «work_mode» event.

const WM = { data: null, editing: null, seq: 0, changes: 0, screenSet: null };
const WM_ICONS = {
  off: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 9v2a3 3 0 0 0 5.1 2.1M15 10.5V5a3 3 0 0 0-5.7-1.3"/><path d="M19 11a7 7 0 0 1-1.2 3.9M5 11a7 7 0 0 0 11.3 5.5M12 18v3M3 3l18 18"/></svg>',
  rec: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.6" fill="currentColor" stroke="none"/></svg>',
  sum: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v3M12 18v3M4.6 6.6l2 2M17.4 15.4l2 2M3 12h3M18 12h3"/><circle cx="12" cy="12" r="3.2"/></svg>',
  sub: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 13h4M13 13h4M7 16h8"/></svg>',
  custom: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
};
const WM_RECORD = ['none', 'manual', 'calendar', 'calendar_calls', 'calls'];
const WM_EXTRA = ['tldr', 'followup', 'notes', 'decisions'];
// The parts of the note in the groups of Settings → «Экспорт» → «Содержимое заметки» (app/obsidian.PARTS), with its texts
const WM_NOTE_GROUPS = [
  ['obsGrpProps', [['props', 'obsIncProps'], ['participants_line', 'obsIncPeopleLine'], ['contents', 'obsIncContents']]],
  ['obsGrpResults', [['summary', 'obsIncSummary'], ['promises', 'obsIncPromises'], ['tasks', 'obsIncTasks'],
    ['tasks_checklist', 'obsIncChecklist'], ['chapters', 'obsIncChapters'], ['stats', 'obsIncStats'], ['decisions', 'obsIncDecisions'],
    ['followup', 'obsIncFollowup'], ['synopsis', 'obsIncSynopsis'], ['since_last', 'obsIncSinceLast'], ['answers', 'obsIncAnswers'],
    ['templates', 'obsIncTemplates']]],
  ['obsGrpText', [['notes', 'obsIncNotes'], ['transcript', 'obsIncTranscript'], ['transcript_times', 'obsIncTimes'],
    ['transcript_speakers', 'obsIncSpeakers']]],
];
// The rows of Settings a mode decides: [control, setting, kind] (the caption «Задаётся режимом» and their values)
const WM_SETTINGS_CONTROLS = [
  ['set-meetings-autorecord', 'meet_auto_all', 'check'], ['set-call-record', 'call_auto_record', 'check'],
  ['set-call-preset', 'call_preset', 'value'], ['set-live-captions-auto', 'live_captions_auto', 'check'],
  ['set-analysis-after-meetings', 'analysis_after_meetings', 'check'], ['set-auto-summary', 'auto_summary', 'check'],
  ['set-obsidian-auto', 'obsidian_auto', 'check'], ['set-record-preset', 'record_default_preset', 'value'],
  ...WM_NOTE_GROUPS.flatMap(([, parts]) => parts.map(([p]) => [`set-obsidian-${p}`, `obsidian_${p}`, 'check'])),
];

// --- Data ---
async function wmLoad() {
  const seq = ++WM.seq;
  const data = await fetch('/api/work-modes').then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (data && seq === WM.seq) wmTake(data);
}

// A change sent to the server (a pick, a field, a new mode, a deletion): a reading sent before it answers what is gone
// (WM.seq), and the answer to an earlier change coming after a later one's is not drawn (WM.changes; found in the audit)
function wmChange() {
  WM.seq++;
  return ++WM.changes;
}

// What the server answered: the modes, the one in force and the settings it wrote, shown everywhere at once
function wmTake(data) {
  WM.data = data;
  if ((data.governed || {}).record_screen === 'none' || !(data.governed || {}).record_screen) wmScreenBack();
  const s = state.system && state.system.settings;
  if (s) {
    const before = { ...s };
    Object.assign(s, data.governed || {});
    if (WM_SETTINGS_CONTROLS.some(([, k]) => before[k] !== s[k]) || before.record_transcribe !== s.record_transcribe) wmSettingsFormSync();
    // the studio's «Субтитры» and its language follow (not while recording: the switch is the recording's then)
    // the mode's «Набор записи»: the red button and the studio not recording take it too (audit G-10)
    if (before.record_default_preset !== s.record_default_preset && s.record_default_preset) {
      if (typeof renderRecordPresetSource === 'function') renderRecordPresetSource();
      if (!(typeof isRecording === 'function' && isRecording())) {
        state.recPresetId = s.record_default_preset;
        if (typeof _studioPrepared !== 'undefined' && _studioPrepared && typeof applyRecordPreset === 'function') applyRecordPreset(s.record_default_preset);
      }
    }
    if ((before.live_captions_auto !== s.live_captions_auto || before.live_translate_to !== s.live_translate_to)
      && typeof studioPrefsFromSettings === 'function') studioPrefsFromSettings();
  }
  renderModeSwitch();
  renderModeStrip();
  wmMarkSettings();
  if (!document.getElementById('modal-modes')?.classList.contains('hidden')) renderModesEditor();
  if (typeof hmShown === 'function' && hmShown() && typeof renderHomeMeetings === 'function' && home.events) {
    try { renderHomeMeetings(); } catch (e) { /* the day is drawn again at its next tick */ }
  }
  if (typeof renderStrip === 'function') renderStrip();
}

// The language of the interface changed (static/js/core.js setUILanguage): the switch, the strip, the captions of
// Settings and the editor are drawn by script, not by data-i18n
function wmRelabel() {
  if (!WM.data) return;
  renderModeSwitch();
  renderModeStrip();
  wmMarkSettings();
  if (!document.getElementById('modal-modes')?.classList.contains('hidden')) renderModesEditor();
}

function wmModes() { return (WM.data && WM.data.modes) || []; }
function wmMode(id) { return wmModes().find(m => m.id === id) || null; }
function wmInForce() { return WM.data ? wmMode(WM.data.effective.id) : null; }
// The mode the program made from the settings keeps the name of that day's language: shown in today's (the English
// page said «Мои настройки», found on a PC); a name the user typed stays as typed
function wmName(m) {
  if (!m) return '';
  if (m.id === 'mine' && (m.name === 'Мои настройки' || m.name === 'My settings')) return t('impPresetMine');
  return m.name || t(`wmName_${m.id}`);
}
function wmIcon(m) { return WM_ICONS[(m && m.icon) || 'custom'] || WM_ICONS.custom; }

// «Без записи»: the calls and the meetings the program notices pass silently (no «Записать?» in the strip)
function wmSilent() {
  const m = wmInForce();
  return !!m && m.record === 'none';
}

// A meeting with a mode of its own (a rule of a mode): whether that mode records it by itself (null: no mode of its own).
// A mode picked by hand while a rule is in force holds until its window ends (app/work_modes.py): a meeting that
// starts meanwhile goes by the mode picked by hand, as the server applies it
function wmMeetingRecords(ev) {
  const eff = WM.data && WM.data.effective;
  if (ev && eff && eff.reason === 'held' && (!ev.s || ev.s.getTime() < eff.until * 1000)) return null;
  const m = ev && ev.mode ? wmMode(ev.mode) : null;
  return m ? (m.record === 'calendar' || m.record === 'calendar_calls') : null;
}

// Why the mode is on, for the strip: «включён по расписанию до 15:00», «для встречи «…»», «выбран вручную до 15:00»
function wmReason(eff) {
  if (!eff) return '';
  const hm = eff.until ? (() => { const d = new Date(eff.until * 1000); return `${hmPad(d.getHours())}:${hmPad(d.getMinutes())}`; })() : '';
  if (eff.reason === 'schedule') return t('wmWhySchedule').replace('{t}', () => hm);
  if (eff.reason === 'meeting') return t('wmWhyMeeting').replace('{title}', () => eff.title || t('hmUntitled'));
  if (eff.reason === 'held') return t('wmWhyHeld').replace('{t}', () => hm);
  return t('wmWhyHand');
}

// --- The switch of «Сегодня»: a card for each mode (asked by the user: the segmented switch read as ordinary tabs) ---
// What a mode does, in one short line drawn from its fields (true for the user's own modes as well): the captions when it
// shows them, else what it records and what follows the recording
function wmDoes(m) {
  if (!m) return '';
  if (m.record === 'none') return t(m.captions ? 'wmDoCaptionsOnly' : 'wmDo_none');
  if (m.captions) return t(m.translate ? 'wmDoCaptionsTr' : 'wmDoCaptions');
  const after = m.transcribe === 'manual' ? 'manual' : m.transcribe === 'background' ? 'later' : m.summary ? 'sum' : 'now';
  return t('wmDoLine').replace('{what}', () => t(`wmDoWhat_${m.record}`)).replace('{after}', () => t(`wmDoAfter_${after}`));
}

const WM_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

// Every card keeps its size whichever is on: the check and the tag of a rule sit in the card's top row, which is there
// on every card (the icon's height), so nothing below them moves
function renderModeSwitch() {
  const box = document.getElementById('td-modes');
  if (!box) return;
  const eff = WM.data ? WM.data.effective : null, on = eff ? eff.id : '';
  const modes = wmModes();
  box.closest('.wm-head')?.classList.toggle('hidden', !modes.length);
  const tag = eff && (eff.reason === 'schedule' || eff.reason === 'meeting') ? t(eff.reason === 'schedule' ? 'wmTagSchedule' : 'wmTagMeeting') : '';
  const html = modes.map(m => {
    const sel = m.id === on, name = escapeHtml(wmName(m)), does = escapeHtml(wmDoes(m)), id = `wm-card-d-${escapeHtml(m.id)}`;
    return `<button type="button" role="radio" aria-checked="${sel}" tabindex="${sel ? 0 : -1}" class="wm-card wm-i-${escapeHtml(m.icon)}${sel ? ' on' : ''}"
      title="${name}. ${does}" aria-label="${name}" aria-describedby="${id}" data-mode="${escapeHtml(m.id)}" ${pageCall('click', 'wmPick', [m.id])}>
      <span class="wm-card-top"><span class="wm-card-ic">${wmIcon(m)}</span>${sel && tag ? `<span class="wm-card-tag" title="${escapeHtml(wmReason(eff))}">${escapeHtml(tag)}</span>` : ''}<span class="wm-card-mark">${sel ? WM_CHECK : ''}</span></span>
      <span class="wm-card-n">${name}</span><span class="wm-card-d" id="${id}">${does}</span></button>`;
  }).join('');
  if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
}

// The mode in force clicked: nothing to do when it is the one picked by hand (or held by hand); in force by a schedule
// or a meeting, the click makes it the mode picked by hand, kept once the rule ends (the test was the other way round)
async function wmPick(id) {
  const eff = WM.data && WM.data.effective;
  if (!eff || eff.id === id && (eff.reason === 'hand' || eff.reason === 'held')) return;
  const seq = wmChange();
  const r = await fetch('/api/work-modes/select', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }) }).catch(() => null);
  if (!r || !r.ok) { showError(r ? errorText(await readJson(r), r) : t('wmSaveFailed')); return; }
  const data = await r.json();
  if (seq === WM.changes) wmTake(data);
  // a recording going on keeps going: only what follows it changes (said once, the user may wonder)
  if (typeof isRecording === 'function' && isRecording()) showToast(t('wmChangedRecording'));
}

// Arrows move along the cards (a radiogroup), Home and End to its ends
function wmSegKey(e) {
  const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1, Home: 'first', End: 'last' };
  if (!(e.key in keys) || !WM.data) return;
  e.preventDefault();
  const modes = wmModes(), i = modes.findIndex(m => m.id === WM.data.effective.id);
  const k = keys[e.key];
  const n = k === 'first' ? 0 : k === 'last' ? modes.length - 1 : (i + k + modes.length) % modes.length;
  wmPick(modes[n].id).then(() => document.querySelector(`#td-modes [data-mode="${CSS.escape(modes[n].id)}"]`)?.focus());
}

// --- What the mode does: the strip under the head ---
// a line of the strip: on — the thing as it is set; off — the thing's own name, crossed (never «Без …» beside a mark)
function wmLi(on, text, offName = '') {
  return `<li class="${on ? 'wm-yes' : 'wm-no'}" title="${escapeHtml(t(on ? 'wmStateOn' : 'wmStateOff'))}">${escapeHtml(on || !offName ? text : t(offName))}</li>`;
}

function wmPresetName(id) {
  const p = typeof recordPresets === 'function' ? recordPresets().find(x => x.id === id) : null;
  return p ? presetLabel(p) : id;
}

function wmSummaryLabel(key) {
  if (!key) return t('wmSumNone');
  if (key === 'protocol') return t('wmSumProtocol');
  if (WM_EXTRA.includes(key)) return t(`wmSum_${key}`);
  const tpl = (state.summaryTemplates || []).find(x => `tpl:${x.id}` === key);
  return t('wmSumTemplate').replace('{name}', () => (tpl ? tpl.name : key));
}

function wmLangLabel(code) {
  if (!code) return t('liveNoTranslation');
  if (code === 'auto') return t('liveAutoPair').replace('{pair}', () => (typeof autoPairLabel === 'function' ? autoPairLabel() : ''));
  return langName(code);
}

// «Основное»: the mode in one line, what it does after a dash, «Изменить» opens the list of the modes (the cards and the
// strip of three steps are «Всё»'s)
function renderModeBasic() {
  const box = document.getElementById('td-basic-mode');
  if (!box) return;
  const m = wmInForce();
  const html = !m ? '' : `<span class="td-bl-k">${escapeHtml(t('tdModeLabel'))}</span><b>${escapeHtml(wmName(m))}</b>`
    + `<span class="td-bl-d">— ${escapeHtml(wmDoes(m).replace(/^\p{Lu}(?!\p{Lu})/u, c => c.toLocaleLowerCase()))}</span>`
    + `<button type="button" id="td-mode-change" class="hm-link td-bl-btn" aria-haspopup="menu" ${pageCall('click', 'wmBasicMenu', [{ $: 'el' }])}>${escapeHtml(t('tdModeChange'))}</button>`;
  if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
}

function wmBasicMenu(el) {
  const r = el.getBoundingClientRect();
  const on = WM.data ? WM.data.effective.id : '';
  const items = [...wmModes().map(m => ({ label: wmName(m), on: m.id === on, run: () => wmPick(m.id) })),
    { sep: true }, { label: t('wmSetup'), run: () => openModesEditor() }];
  setTimeout(() => openTextMenuAt(items, r.right, r.bottom + 6, { owner: el, right: true }), 0);
}

// The block of the modes in «Сегодня» folded to one row or unfolded with its cards and steps; the choice is kept in
// this browser (folded unless unfolded once)
const WM_FOLD_KEY = 'verbaliox_modes_open';
function wmFoldOpen() { try { return localStorage.getItem(WM_FOLD_KEY) === '1'; } catch (e) { return false; } }
function wmFoldApply() {
  const box = document.getElementById('td-mode'), btn = document.getElementById('td-mode-more');
  if (!box || !btn) return;
  const open = wmFoldOpen();
  box.classList.toggle('wm-min', !open);
  const fold = document.getElementById('td-mode-fold');
  if (fold) fold.inert = !open;  // folded away: its cards are not reached by Tab either
  btn.setAttribute('aria-expanded', String(open));  // the label is the CSS's: both words hold the place, the button keeps its width
}
function wmFoldToggle() {
  try { localStorage.setItem(WM_FOLD_KEY, wmFoldOpen() ? '0' : '1'); } catch (e) {}
  wmFoldApply();
}

function renderModeStrip() {
  renderModeBasic();
  const box = document.getElementById('td-mode');
  if (!box) return;
  const m = wmInForce();
  if (!m) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const eff = WM.data.effective;
  const screenOk = !!WM.data.screen_supported;
  const when = [wmLi(m.record !== 'none', t(`wmRec_${m.record}`), 'wmOff_record'), wmLi(m.record !== 'none', t('wmPresetLine').replace('{name}', () => wmPresetName(m.preset)))];
  if (m.screen === 'none') when.push(wmLi(false, '', 'wmOff_screen'));
  else when.push(screenOk ? wmLi(true, t(`wmScreenLine_${m.screen}`)) : `<li class="wm-no wm-warn">${escapeHtml(t('wmScreenUnsupported'))}</li>`);
  // «Тихо во время встречи» keeps the captions from starting by themselves in a meeting (static/js/studio.js captionsHeldAtStart)
  const during = [wmLi(m.captions, t(m.quiet ? 'wmCaptionsHeld' : 'wmCaptionsOn'), 'wmOff_captions')];
  if (m.captions) during.push(wmLi(!!m.translate, m.translate ? t('wmTranslateLine').replace('{lang}', () => wmLangLabel(m.translate)) : '', 'wmOff_translate'));
  // either way a fact, not a switch turned off: «Модели ждут конца встречи» or «Модели работают во время встречи»
  during.push(wmLi(true, t(m.quiet ? 'wmQuietOn' : 'wmQuietOff')));
  const tx = m.transcribe !== 'manual';
  const after = [wmLi(tx, t(`wmTx_${m.transcribe}`), 'wmOff_tx'), wmLi(tx && !!m.summary, wmSummaryLabel(m.summary), 'wmOff_summary'),
    wmLi(tx && m.note, t('wmNoteOn'), 'wmOff_note')];
  const why = eff.reason === 'hand' ? '' : `<span class="wm-why">${escapeHtml(wmReason(eff))}</span>`;
  // the title and why it is in force; what it does shows only folded, when the cards are out of sight (unfolded, its
  // card right below says it: a PC check, the line repeated it)
  const head = `<span class="wm-plan-ic">${wmIcon(m)}</span><b>${escapeHtml(t('wmModeTitle').replace('{name}', () => wmName(m)))}</b>`
    + `<span class="wm-plan-does">${escapeHtml(wmDoes(m))}</span>${why}`;
  wmFoldApply();
  const html = `<div class="wm-steps">
      <div class="wm-step"><h4>${escapeHtml(t('wmGrpWhen'))}</h4><ul>${when.join('')}</ul></div>
      <div class="wm-step"><h4>${escapeHtml(t('wmGrpDuring'))}</h4><ul>${during.join('')}</ul></div>
      <div class="wm-step"><h4>${escapeHtml(t('wmGrpAfter'))}</h4><ul>${after.join('')}</ul></div>
    </div>`;
  // the cards stay in their place above the title: only the title and the steps are drawn again
  const top = document.getElementById('td-mode-head'), steps = document.getElementById('td-mode-steps');
  if (top && top.dataset.html !== head) { top.innerHTML = head; top.dataset.html = head; }
  if (steps && steps.dataset.html !== html) { steps.innerHTML = html; steps.dataset.html = html; }
}

// The chip of a meeting's card in «Сегодня» whose own rule gives it a mode: always the same slot (empty without one)
function wmMeetingChip(e) {
  const m = e && e.mode ? wmMode(e.mode) : null;
  if (!m) return '<span class="hm-mt-mode" aria-hidden="true"></span>';
  const tip = t('wmMeetingChip').replace('{name}', () => wmName(m));
  return `<button type="button" class="hm-mt-mode wm-i-${escapeHtml(m.icon)}" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}" ${pageCall('click', 'openModesEditor', [m.id])}>${wmIcon(m)}</button>`;
}

// --- The screen with a recording: the mode's choice, without the screen picker (the app records it itself) ---
// auto: a recording the program starts (a calendar meeting, a call): «Без экрана» means the sound only. By the Record
// button «Без экрана» leaves the preset's own choice
async function wmApplyScreen(auto) {
  const sel = document.getElementById('record-video-select');
  const want = (hmSettings().record_screen || 'none');
  if (!sel) return;
  if (want === 'none') {
    if (auto) { sel.value = ''; WM.screenSet = ''; if (typeof syncRecordWindowSelect === 'function') syncRecordWindowSelect(); }
    else wmScreenBack();
    return;
  }
  const supported = WM.data ? !!WM.data.screen_supported : !!(state.screenCapture && state.screenCapture.supported);
  if (!supported) {
    if (auto || sel.value === 'screen') sel.value = '';  // never the picker for a mode's recording
    showWarning(t('wmScreenUnsupported'));
    return;
  }
  if (typeof loadScreenWindows === 'function') await loadScreenWindows();
  if (want === 'window') {
    const r = await fetch('/api/record/screen/meeting-window').then(x => (x.ok ? x.json() : null)).catch(() => null);
    const win = document.getElementById('record-window-select');
    if (r && r.title && win) {
      if (![...win.options].some(o => o.value === r.title)) win.insertAdjacentHTML('afterbegin', `<option value="${escapeHtml(r.title)}">${escapeHtml(r.title)}</option>`);
      sel.value = 'app_window';
      WM.screenSet = sel.value;
      win.value = r.title;
      win.classList.remove('hidden');
      return;
    }
    showToast(t('wmScreenNoWindow'));
  }
  sel.value = 'app_desktop';
  WM.screenSet = sel.value;
  document.getElementById('record-window-select')?.classList.add('hidden');
}

// The screen a mode chose for a recording is that mode's, not the user's: with a mode of «Без экрана» in force the
// list goes back to the user's own choice (the preset's, else the one saved in the Studio). Else the Record button
// and the Studio recorded the whole screen a mode had chosen earlier, without being asked
function wmScreenBack() {
  const sel = document.getElementById('record-video-select');
  if (!sel || WM.screenSet === null || (typeof isRecording === 'function' && isRecording())) return;
  if (sel.value === WM.screenSet) {
    const p = typeof recordPresets === 'function' ? recordPresets().find(x => x.id === state.recPresetId) : null;
    let own = '';
    if (p && p.video !== undefined) own = p.video || '';
    else { try { own = localStorage.getItem('verbaliox_record_video') || ''; } catch (e) { /* none saved */ } }
    sel.value = [...sel.options].some(o => o.value === own) ? own : '';
    if (typeof syncRecordWindowSelect === 'function') syncRecordWindowSelect();
    if (typeof renderStudioState === 'function') renderStudioState();
  }
  WM.screenSet = null;
}

// --- Settings: the rows a mode decides say so, and show what the mode wrote ---
function wmMarkSettings() {
  const m = wmInForce();
  for (const [id] of WM_SETTINGS_CONTROLS) {
    const el = document.getElementById(id);
    if (!el) continue;
    const row = el.closest('.sx-block') || el.closest('.sx-row');
    const text = row && row.querySelector('.sx-row-text');
    if (!text) continue;
    let cap = text.querySelector(':scope > .wm-gov');
    if (!m) { cap?.remove(); continue; }
    const html = `${escapeHtml(t('wmGoverned').replace('{name}', () => wmName(m)))} <button type="button" class="wm-gov-link" ${pageCall('click', 'openModesEditor', [m.id])}>${escapeHtml(t('wmGovernedLink'))}</button>`;
    if (!cap) { cap = document.createElement('span'); cap.className = 'wm-gov'; text.appendChild(cap); }
    if (cap.dataset.html !== html) { cap.innerHTML = html; cap.dataset.html = html; }
  }
}

// The values a mode wrote, in the controls of Settings and its baseline (else a later save there would send old ones)
function wmSettingsFormSync() {
  if (typeof _settingsBaseline === 'undefined' || !_settingsBaseline) return;
  const s = (state.system && state.system.settings) || {};
  for (const ctl of WM_SETTINGS_CONTROLS) {
    const [id, key, kind] = ctl;
    const el = document.getElementById(id);
    if (!el || s[key] === undefined) continue;
    if (kind === 'check') el.checked = s[key] === 'true';
    else if ([...el.options].some(o => o.value === s[key])) el.value = s[key];
    if (key in _settingsBaseline) _settingsBaseline[key] = settingsControlValue(ctl);
  }
  if (typeof syncSettingsFormFromState === 'function') syncSettingsFormFromState();
  if (typeof updateObsidianMdPreview === 'function') { try { updateObsidianMdPreview(); } catch (e) { /* not drawn yet */ } }
}

// --- The editor ---
function openModesEditor(id) {
  if (!WM.data) { wmLoad().then(() => WM.data && openModesEditor(id)); return; }
  WM.editing = (typeof id === 'string' && wmMode(id)) ? id : WM.data.effective.id;
  renderModesEditor();
  openModal('modes');
}

function wmEdit(id) { WM.editing = id; renderModesEditor(); }

// The controls of the editor as the user left them (a box ticked, a list changed): drawn again at the next render
// even when the mode came back the same (a refused change puts the control back)
function wmDirty() { document.getElementById('wm-body')?.removeAttribute('data-html'); }

// A change is applied to the mode here at once, and the changes are sent one after another: the rules are sent whole,
// so one built from the mode before the answer to the last one lost it (found in a review: words typed into «По
// названию», then «+ расписание» clicked, and the words were gone; two fast clicks added one row)
let _wmSaving = Promise.resolve();
let _wmPending = 0;  // changes not answered yet: an answer is drawn only when it is the last (it has them all)
function wmSave(fields) {
  const m = wmMode(WM.editing), id = WM.editing;
  if (m) {
    for (const [k, v] of Object.entries(fields)) {
      m[k] = k === 'parts' ? { ...(m.parts || {}), ...v } : JSON.parse(JSON.stringify(v));
    }
  }
  _wmPending++;
  _wmSaving = _wmSaving.then(() => wmPut(id, fields)).catch(() => {}).finally(() => { _wmPending--; });
  return _wmSaving;
}
async function wmPut(id, fields) {
  const seq = wmChange();
  wmDirty();
  const r = await fetch(`/api/work-modes/${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }) }).catch(() => null);
  if (!r || !r.ok) {
    showError(r ? errorText(await readJson(r), r) : t('wmSaveFailed'));
    if (_wmPending <= 1) await wmLoad(); else renderModesEditor();  // the modes as saved, not the change applied here
    return;
  }
  const data = await r.json();
  if (seq === WM.changes && _wmPending <= 1) wmTake(data);
  // a meeting's rule changed: the mode of each meeting of «Сегодня» is the server's, read again now (not in 5 minutes:
  // the chip and whether the meeting records by itself follow the rule)
  if (fields.rules && typeof hmLoadEvents === 'function') {
    hmLoadEvents(true).then(() => { if (typeof hmShown === 'function' && hmShown() && typeof renderHomeMeetings === 'function') renderHomeMeetings(); })
      .catch(() => {});
  }
}

function wmSet(field, value) { wmSave({ [field]: value }); }
function wmToggle(field) { const m = wmMode(WM.editing); if (m) wmSave({ [field]: !m[field] }); }
function wmSetPart(part, on) { wmSave({ parts: { [part]: !!on } }); }
function wmRename(value) {
  const m = wmMode(WM.editing);
  const name = String(value || '').trim();
  if (!m || name === wmName(m)) return;
  wmSave({ name: m.builtin && name === t(`wmName_${m.id}`) ? '' : name });
}

async function wmCreate(source) {
  const seq = wmChange();
  const r = await fetch('/api/work-modes', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: source || null }) }).catch(() => null);
  if (!r || !r.ok) { showError(r ? errorText(await readJson(r), r) : t('wmSaveFailed')); return; }
  const data = await r.json();
  WM.editing = data.made;
  if (seq === WM.changes) wmTake(data); else renderModesEditor();
  setTimeout(() => { const n = document.getElementById('wm-name'); if (n) { n.focus(); n.select(); } }, 30);
}
function wmDuplicate() { wmCreate(WM.editing); }

async function wmDelete() {
  const m = wmMode(WM.editing);
  if (!m || m.builtin) return;
  if (!await askConfirm(t('wmDeleteConfirm').replace('{name}', () => wmName(m)), true, t('wmDelete'))) return;
  const seq = wmChange();
  const r = await fetch(`/api/work-modes/${encodeURIComponent(m.id)}`, { method: 'DELETE' }).catch(() => null);
  if (!r || !r.ok) { showError(r ? errorText(await readJson(r), r) : t('wmSaveFailed')); return; }
  const data = await r.json();
  WM.editing = data.effective.id;
  if (seq === WM.changes) wmTake(data);
}

// «Включать сам»: the schedule's rules (weekdays and a time range) and the meeting's words
function wmRules() { const m = wmMode(WM.editing); return JSON.parse(JSON.stringify((m && m.rules) || { schedule: [], title: [], people: [] })); }
function wmAddSchedule() {
  const r = wmRules();
  r.schedule.push({ days: [0, 1, 2, 3, 4], from: '13:00', to: '15:00' });
  return wmSave({ rules: r });
}
function wmDelSchedule(i) { const r = wmRules(); r.schedule.splice(i, 1); return wmSave({ rules: r }); }
function wmScheduleDay(i, day) {
  const r = wmRules(), x = r.schedule[i];
  if (!x) return;
  x.days = x.days.includes(day) ? x.days.filter(d => d !== day) : [...x.days, day].sort();
  if (!x.days.length) { wmDirty(); renderModesEditor(); showToast(t('wmNeedDays')); return; }
  wmSave({ rules: r });
}
// Saved when the field is left (data-blur), not at «change»: Chromium (WebView2) fires it at each key, with no value
// while the hour is half typed, and the editor drawn again took the field being typed in (found in a review: «0930»
// typed saved «12:00»)
function wmScheduleTime(i, end, value) {
  const r = wmRules(), x = r.schedule[i];
  if (!x || !/^\d{2}:\d{2}$/.test(value || '')) { wmDirty(); renderModesEditor(); return; }
  if (x[end] === value) return;  // only passed through
  x[end] = value;
  wmSave({ rules: r });
}
function wmRuleWords(kind, value) {
  const r = wmRules();
  r[kind] = String(value || '').split(/[,;]/).map(w => w.trim()).filter(Boolean);
  return wmSave({ rules: r });
}

function wmSelect(id, field, value, options, label) {
  return `<select id="${id}" class="sx-select wm-sel" aria-label="${escapeHtml(label)}" ${pageCall('change', 'wmSet', [field, { $: 'value' }])}>${
    options.map(([v, l]) => `<option value="${escapeHtml(v)}"${v === value ? ' selected' : ''}>${escapeHtml(l)}</option>`).join('')}</select>`;
}

function wmSwitch(field, on, label) {
  return `<button type="button" role="switch" aria-checked="${!!on}" aria-label="${escapeHtml(label)}" class="vs-track" ${pageCall('click', 'wmToggle', [field])}></button>`;
}

function wmRow(label, cap, ctl, attrs = '') {
  return `<div class="wm-row"${attrs}><span class="wm-cap"><span class="wm-cap-l">${escapeHtml(label)}</span>${cap ? `<small>${escapeHtml(cap)}</small>` : ''}</span><span class="wm-ctl">${ctl}</span></div>`;
}

// A part of the editor drawn again (a save, the server's «work_mode» event) only when it changed, with the focus kept
// on the same control and the text being typed in a field kept (found in the audit: the focus went to the page and a
// name half typed was lost when another change was saved meanwhile).
// A time field being typed in is not drawn again until it is left: a half-typed time has no value to carry over, and
// the field removed saved what it had (found on a PC: «0930», Tab, «1745» — the answer to the first save came after
// the «1», and «01:00» was saved)
function wmDraw(box, html) {
  if (box.dataset.html === html) return;
  const all = () => [...box.querySelectorAll('input, select, button, textarea')];
  const a = document.activeElement, at = box.contains(a) ? all().indexOf(a) : -1;
  if (at >= 0 && a.type === 'time') {
    if (!a.dataset.later) {
      a.dataset.later = '1';
      a.addEventListener('blur', () => { delete a.dataset.later; setTimeout(renderModesEditor); }, { once: true });
    }
    return;
  }
  const typed = at >= 0 && a.tagName === 'INPUT' && a.value !== a.defaultValue ? { v: a.value, s: a.selectionStart, e: a.selectionEnd } : null;
  box.innerHTML = html;
  box.dataset.html = html;
  const el = at >= 0 ? all()[at] : null;
  if (!el || el.tagName !== a.tagName || el.type !== a.type) return;
  if (typed) { el.value = typed.v; try { el.setSelectionRange(typed.s, typed.e); } catch (e) { /* a field without a caret */ } }
  el.focus({ preventScroll: true });
}

function renderModesEditor() {
  const list = document.getElementById('wm-list'), body = document.getElementById('wm-body');
  if (!list || !body || !WM.data) return;
  const on = WM.data.effective.id;
  wmDraw(list, wmModes().map(m => `<button type="button" class="wm-item${m.id === WM.editing ? ' on' : ''}" aria-current="${m.id === WM.editing}"${m.id === WM.editing ? ' data-autofocus' : ''} data-mode="${escapeHtml(m.id)}" ${pageCall('click', 'wmEdit', [m.id])}>
      <span class="wm-item-ic wm-i-${escapeHtml(m.icon)}">${wmIcon(m)}</span><span class="wm-item-n">${escapeHtml(wmName(m))}</span>${m.id === on ? `<span class="wm-item-on" title="${escapeHtml(t('wmInForce'))}">${escapeHtml(t('wmInForceShort'))}</span>` : '<span class="wm-item-on" aria-hidden="true"></span>'}</button>`).join('')
    + `<button type="button" class="wm-item wm-add" ${pageCall('click', 'wmCreate', [])}><span class="wm-item-ic">${WM_ICONS.plus}</span><span class="wm-item-n">${escapeHtml(t('wmNew'))}</span><span class="wm-item-on" aria-hidden="true"></span></button>`);
  const m = wmMode(WM.editing);
  if (!m) { wmDraw(body, ''); return; }
  const presets = (typeof recordPresets === 'function' ? recordPresets() : []).map(p => [p.id, presetLabel(p)]);
  const calls = m.record === 'calendar_calls' || m.record === 'calls';
  const tx = m.transcribe !== 'manual';
  const codes = (typeof _textLangCache !== 'undefined' && _textLangCache) || [];
  const langs = [['', t('liveNoTranslation')], ['auto', wmLangLabel('auto')],
    ...[...new Set([...codes, ...(m.translate && m.translate !== 'auto' ? [m.translate] : [])])].map(c => [c, langName(c)]).sort((a, b) => a[1].localeCompare(b[1]))];
  const sums = [['', t('wmSumOptNone')], ['protocol', t('wmSumOptProtocol')], ...WM_EXTRA.map(k => [k, t(`wmSum_${k}`)]),
    ...(state.summaryTemplates || []).map(x => [`tpl:${x.id}`, t('wmSumTemplate').replace('{name}', () => x.name)])];
  if (m.summary && !sums.some(([v]) => v === m.summary)) sums.push([m.summary, wmSummaryLabel(m.summary)]);
  const dim = cond => (cond ? ' data-dim="1"' : '');
  const qw = hmSettings().queue_when || 'always';
  const txCap = m.transcribe === 'background' ? t(qw === 'always' ? 'wmTxBgAlways' : 'wmTxBgCap') : m.transcribe === 'now' ? t('wmTxNowCap') : t('wmTxManualCap');
  const days = (t('wmDays') || '').split(',');
  const rules = m.rules || { schedule: [], title: [], people: [] };
  const sched = rules.schedule.map((x, i) => `<div class="wm-sched">
      <span class="wm-days" role="group" aria-label="${escapeHtml(t('wmDaysLabel'))}">${days.map((d, k) => `<button type="button" class="wm-day${x.days.includes(k) ? ' on' : ''}" aria-pressed="${x.days.includes(k)}" ${pageCall('click', 'wmScheduleDay', [i, k])}>${escapeHtml(d)}</button>`).join('')}</span>
      <span class="wm-times"><span>${escapeHtml(t('hmFrom'))}</span><input type="time" class="wm-time" value="${escapeHtml(x.from)}" aria-label="${escapeHtml(t('wmFrom'))}" ${pageCall('blur', 'wmScheduleTime', [i, 'from', { $: 'value' }])} />
      <span>${escapeHtml(t('hmTo'))}</span><input type="time" class="wm-time" value="${escapeHtml(x.to)}" aria-label="${escapeHtml(t('wmTo'))}" ${pageCall('blur', 'wmScheduleTime', [i, 'to', { $: 'value' }])} /></span>
      <button type="button" class="vx-x wm-del" title="${escapeHtml(t('wmDelRule'))}" aria-label="${escapeHtml(t('wmDelRule'))}" ${pageCall('click', 'wmDelSchedule', [i])}>✕</button></div>`).join('');
  const parts = WM_NOTE_GROUPS.map(([g, items]) => `<div class="wm-parts-g"><div class="mdc-cap">${escapeHtml(t(g))}</div>${items.map(([p, key]) =>
    `<label class="mdc-item"><input type="checkbox" data-part="${p}"${m.parts[p] !== false ? ' checked' : ''} ${pageCall('change', 'wmSetPart', [p, { $: 'checked' }])} /><span>${escapeHtml(t(key))}</span></label>`).join('')}</div>`).join('');
  const load = m.captions && !m.quiet ? t('wmLoadBusy') : m.captions ? t('wmLoadCaptions') : m.quiet ? t('wmLoadQuiet') : t('wmLoadFree');
  wmDraw(body, `<div class="wm-top">
      <input id="wm-name" class="wm-name" value="${escapeHtml(wmName(m))}" maxlength="60" aria-label="${escapeHtml(t('wmNameLabel'))}" ${pageCall('change', 'wmRename', [{ $: 'value' }])} />
      ${m.id === on ? `<span class="wm-on-chip">${escapeHtml(t('wmInForce'))}</span>` : `<button type="button" class="ui-btn ui-btn-subtle" ${pageCall('click', 'wmPick', [m.id])}>${escapeHtml(t('wmTurnOn'))}</button>`}
      <button type="button" class="ui-btn ui-btn-subtle" ${pageCall('click', 'wmDuplicate', [])}>${escapeHtml(t('wmDuplicate'))}</button>
      ${m.builtin ? '' : `<button type="button" class="ui-btn ui-btn-subtle wm-danger" ${pageCall('click', 'wmDelete', [])}>${escapeHtml(t('wmDelete'))}</button>`}
    </div>
    <div class="wm-grp"><h4>${escapeHtml(t('wmGrpWhen'))}</h4>
      ${wmRow(t('wmRecord'), t('wmRecordCap'), wmSelect('wm-f-record', 'record', m.record, WM_RECORD.map(r => [r, t(`wmRec_${r}`)]), t('wmRecord')))}
      ${wmRow(t('wmPreset'), t('wmPresetCap'), wmSelect('wm-f-preset', 'preset', m.preset, presets, t('wmPreset')))}
      ${wmRow(t('wmCallPreset'), t('wmCallPresetCap'), wmSelect('wm-f-call-preset', 'call_preset', m.call_preset, presets, t('wmCallPreset')), dim(!calls))}
      ${wmRow(t('wmScreen'), WM.data.screen_supported ? t('wmScreenCap') : t('wmScreenUnsupported'),
        wmSelect('wm-f-screen', 'screen', m.screen, [['none', t('wmScreen_none')], ['desktop', t('wmScreen_desktop')], ['window', t('wmScreen_window')]], t('wmScreen')),
        dim(!WM.data.screen_supported && m.screen === 'none'))}
    </div>
    <div class="wm-grp"><h4>${escapeHtml(t('wmGrpDuring'))}</h4>
      ${wmRow(t('wmCaptions'), t('wmCaptionsCap'), wmSwitch('captions', m.captions, t('wmCaptions')))}
      ${wmRow(t('wmTranslate'), t('wmTranslateCap'), wmSelect('wm-f-translate', 'translate', m.translate, langs, t('wmTranslate')), dim(!m.captions))}
      ${wmRow(t('wmQuiet'), t('wmQuietCap'), wmSwitch('quiet', m.quiet, t('wmQuiet')))}
    </div>
    <div class="wm-grp"><h4>${escapeHtml(t('wmGrpAfter'))}</h4>
      ${wmRow(t('wmTranscribe'), txCap, wmSelect('wm-f-transcribe', 'transcribe', m.transcribe, [['now', t('wmTxOpt_now')], ['background', t('wmTxOpt_background')], ['manual', t('wmTxOpt_manual')]], t('wmTranscribe')))}
      ${wmRow(t('wmSummary'), t('wmSummaryCap'), wmSelect('wm-f-summary', 'summary', m.summary, sums, t('wmSummary')), dim(!tx))}
      ${wmRow(t('wmNote'), t('wmNoteCap'), wmSwitch('note', m.note, t('wmNote')), dim(!tx))}
      <div class="wm-row wm-row-block"${dim(!tx || !m.note)}><span class="wm-cap"><span class="wm-cap-l">${escapeHtml(t('obsContentTitle'))}</span><small>${escapeHtml(t('wmPartsCap'))}</small></span>
        <div class="wm-parts">${parts}</div></div>
    </div>
    <div class="wm-grp"><h4>${escapeHtml(t('wmGrpAuto'))}</h4>
      <div class="wm-row wm-row-block"><span class="wm-cap"><span class="wm-cap-l">${escapeHtml(t('wmBySchedule'))}</span><small>${escapeHtml(t('wmByScheduleCap'))}</small></span>
        <div class="wm-scheds">${sched}<button type="button" class="hm-link wm-add-rule" ${pageCall('click', 'wmAddSchedule', [])}>${escapeHtml(t('wmAddSchedule'))}</button></div></div>
      ${wmRow(t('wmByTitle'), t('wmByTitleCap'), `<input type="text" class="wm-words" value="${escapeHtml(rules.title.join(', '))}" aria-label="${escapeHtml(t('wmByTitle'))}" placeholder="${escapeHtml(t('wmByTitlePh'))}" ${pageCall('change', 'wmRuleWords', ['title', { $: 'value' }])} />`)}
      ${wmRow(t('wmByPeople'), t('wmByPeopleCap'), `<input type="text" class="wm-words" value="${escapeHtml(rules.people.join(', '))}" aria-label="${escapeHtml(t('wmByPeople'))}" placeholder="${escapeHtml(t('wmByPeoplePh'))}" ${pageCall('change', 'wmRuleWords', ['people', { $: 'value' }])} />`)}
      <p class="wm-note">${escapeHtml(t('wmOrder'))}</p>
    </div>
    <p class="wm-note">${escapeHtml(`${t('wmSavedAtOnce')} ${load}`)}</p>`);
}

// The languages of the translation, read once for the editor (the studio's list)
let _textLangCache = null;
async function wmLangs() {
  if (_textLangCache || typeof textLanguages !== 'function') return;
  try { _textLangCache = await textLanguages(); } catch (e) { _textLangCache = []; }
  if (!document.getElementById('modal-modes')?.classList.contains('hidden')) renderModesEditor();
}

window.addEventListener('load', () => { wmLoad(); setTimeout(wmLangs, 1500); });
