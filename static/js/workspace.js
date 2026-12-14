// Verbaliox page script, part 5 of 9: The open recording: audio tracks, dubbing, translation, the transcript.
// The parts are classic scripts sharing one global scope, loaded in order by index.html.

// --- Active Meeting Workspace ---
let _selectSeq = 0;

// While another recording loads, the title already names it, so the text, the tabs and the player of the
// previous one are hidden and take no input (an edit or a play would have gone to the previous recording)
function setRecPending(on) {
  const box = document.getElementById('workspace-content');
  if (!box) return;
  box.classList.toggle('rec-pending', on);
  box.inert = on;
}

async function selectMeeting(id, reloadPlayer = true) {
  // A refresh of the recording open (new lines, a status change) while another one is being opened by
  // a click: skipped — it took the place of the click, whose answer was then dropped as older, and the
  // clicked row stayed «opening» over the old recording
  // (a click passes reloadPlayer = true: a click back on the open recording is the user's last word)
  if (!reloadPlayer && state.pendingMeetingId != null && state.pendingMeetingId !== id && state.activeMeeting && state.activeMeeting.id === id) return;
  // Only the last request wins: a slow answer for an earlier click must not replace the open recording
  const seq = ++_selectSeq;
  // Audit 3.2. The click answers at once: the row lights up and the title shows the recording,
  // the rest comes with the server's answer
  // Another recording opens on «Расшифровка» (asked by the user); done before the answer, so a caller that
  // opens another tab right after (the dashboard: «Анализ») has the last word
  if (reloadPlayer && (!state.activeMeeting || state.activeMeeting.id !== id) && state.activeWorkspaceTab && state.activeWorkspaceTab !== 'transcript') {
    switchWorkspaceTab('transcript');
  }
  const known = (state.meetings || []).find(x => x.id === id);
  if (known && (!state.activeMeeting || state.activeMeeting.id !== id)) {
    state.pendingMeetingId = id;
    renderMeetingsSidebar();
    document.getElementById('meeting-title-input').value = known.title || '';
    setRecPending(true);
  }
  const res = await fetch(`/api/meetings/${id}`).catch(() => null);
  if (seq !== _selectSeq) return;
  // the last request answered: nothing else is opening any more. Cleared whatever recording was pending (a click on
  // A, then back on the open C before A's answer: C wins, and A's pending state stayed with the screen inert)
  if (state.pendingMeetingId != null) {
    state.pendingMeetingId = null;
    if (!res || !res.ok) {
      renderMeetingsSidebar();
      if (state.activeMeeting) document.getElementById('meeting-title-input').value = state.activeMeeting.title || '';
    }
  }
  setRecPending(false);
  if (!res || !res.ok) return;
  const m = await readJson(res);
  const prevId = state.activeMeeting ? state.activeMeeting.id : null;
  state.activeMeeting = m;
  if (prevId !== m.id) state.speakerFilter = null;
  if (prevId !== m.id && typeof navRecord === 'function') navRecord();  // «Назад» of the mouse comes back here

  document.getElementById('workspace-empty').classList.add('hidden');
  document.getElementById('workspace-content').classList.remove('hidden');
  renderTopbar();

  document.getElementById('meeting-title-input').value = m.title;
  document.getElementById('meeting-meta-badge').textContent =
    `${formatTime(m.duration)} · ${(m.language || 'ru').toUpperCase()} · ${formatModelName(m.transcript_model || m.model_name)}${m.media_removed ? ' · ' + t('mediaRemovedBadge') : ''}`;
  document.getElementById('meeting-meta-badge').title = document.getElementById('meeting-meta-badge').textContent;

  updateProcessingBanner(m);
  renderTxModelBar();
  renderAudioTrackSwitch();
  renderFillerButton();
  renderSeriesUi();
  renderMeetingFeatures();

  if (reloadPlayer || prevId !== m.id) {
    const player = document.getElementById('media-player');
    state.audioTrack = 'orig';
    // The sound may have been deleted for privacy: the transcript and the analysis stay
    if (m.media_removed) player.removeAttribute('src'); else player.src = `/api/meetings/${m.id}/media`;
    player.volume = state.muted ? 0 : (state.volume / 100);
    document.getElementById('player-total-time').textContent = formatTime(m.duration);
    document.getElementById('player-current-time').textContent = '00:00';
    buildPlayerWaveformEnvelope(m);
  }

  renderSpeakerPillsBar();
  renderSpeakersPanel();
  renderTranslationControls();
  renderChaptersBar();
  renderTranscript();
  rpRender();  // the speaker under the player and the colours of the wave follow the text (deleted, a new model)
  renderSummaryPanel();
  renderMeetingsSidebar();
  if (state.activeWorkspaceTab === 'info' && (prevId !== m.id || reloadPlayer)) loadMeetingInfo();
  if (state.appView === 'ask') renderAskScope();
  if (typeof playerDockSync === 'function') playerDockSync();  // the title of what plays (renamed) in the dock
}

// --- «Распознавание»: the versions of the text and what is done to it. Each model's transcript is kept
// (app/database.py transcript_versions): a version picked is shown; «Распознать заново…» opens one dialog
// (openRecogDialog) for one model or several merged; the head says which version the text below is ---
function txModelChoices(m) {
  const done = new Set([m.transcript_model, m.__txOwn && m.__txOwn.transcript_model, ...(m.transcript_versions || []).map(v => v.model)].filter(Boolean));
  const list = (state.whisperCatalog || []).map(i => ({ id: i.id, installed: i.installed, size: modelSizeLabel(i), languages: i.languages }));
  for (const id of done) if (!list.some(i => i.id === id)) list.push({ id, installed: true, size: '' });  // a removed model
  return { list, done };
}

function toggleTxModelBar(open) {
  state.txBarOpen = typeof open === 'boolean' ? open : !state.txBarOpen;
  renderTxModelBar();
}

// The stage the server names, apart from its own percent: «Сведение дорожек: удаление эха колонок… 36%» is the
// stage «Сведение дорожек», its step «удаление эха колонок…» and 36% of that step, while m.progress is the whole job
function txStageParts(m) {
  // the mix of a stopped recording waiting for the end of a meeting, or deleted once mixed: why, not «1 %»
  if (m.status === 'mixing' && (m.mix_deleting || m.mix_wait != null)) {
    const name = t('status_mixing');
    const detail = m.mix_deleting ? t('mixDeleting') : mixWaitLine(m);
    return { text: `${name}: ${detail}`, name, detail, stage: null };
  }
  let s = serverText(m.stage_text || '') || t('processingShort');
  const pm = s.match(/\s*(\d{1,3})\s*%/);
  const stage = pm ? Number(pm[1]) : null;
  if (pm) s = s.slice(0, pm.index) + s.slice(pm.index + pm[0].length);
  s = s.replace(/(…|\.\.\.)\s+·/, '$1 ·').replace(/[\s:·]+$/, '').replace(/^[\s·]+/, '').trim();
  const i = s.indexOf(': ');
  let detail = i > 0 ? s.slice(i + 2) : '';
  // the recognition names no step: the model at work is the line under the stage
  if (!detail && !['mixing', 'merging', 'splitting'].includes(m.status) && (m.asr_now || m.model_name)) detail = formatModelName(m.asr_now || m.model_name);
  return { text: s, name: (i > 0 ? s.slice(0, i) : s).replace(/(…|\.\.\.)$/, ''), detail: detail.charAt(0).toUpperCase() + detail.slice(1), stage };
}

// The mix of a stopped recording waits for the end of a meeting («Не мешать на встречах», app/api/recording.py):
// m.mix_wait is when it begins (unix seconds; 0 — after the meeting going on), counted down on the card, the rows
// and the strip. Reported by the user: «после встречи» and 1 % for two minutes looked like a hang.
function mixWaiting(m) {
  return !!m && m.status === 'mixing' && m.mix_wait != null && !m.mix_deleting;
}

function mixWaitLeft(until) {
  return Math.max(0, Math.ceil(Number(until) - Date.now() / 1000));
}

function mixWaitClock(until) {
  const left = mixWaitLeft(until);
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}

// «Начнётся через 1:40 — пауза…», «Начнётся после встречи»; at zero, until the server says it began: «Начинается»
function mixWaitLine(m) {
  if (!Number(m.mix_wait)) return mixWaitWhy(m) || t('mixWaitMeeting');
  return mixWaitLeft(m.mix_wait) ? t('mixWaitIn').replace('{t}', () => mixWaitClock(m.mix_wait)) : t('mixWaitStarting');
}

// which meeting holds the mix (asked by the user: «откуда эта пауза»): the calendar's one with its end, or a recording
function mixWaitWhy(m) {
  const w = m.mix_why || {};
  if (w.kind === 'recording') return t('mixWaitRecording');
  if (w.kind === 'call') return t('mixWaitCall');
  if (w.kind === 'calendar' && w.title) return t('mixWaitCalendar').replace('{title}', () => w.title).replace('{end}', () => w.end || '');
  // «Фоновая обработка»: until the computer is free, or the schedule (app/queue_window.py)
  if (w.kind === 'schedule') return t('mixWaitSchedule').replace('{time}', () => w.from || '');
  if (w.kind === 'idle') return t(w.from ? 'mixWaitIdleOr' : 'mixWaitIdle').replace('{time}', () => w.from || '');
  return '';
}

// The mix waits for «Фоновая обработка», not for a meeting
function mixWaitWindow(m) {
  const k = (m.mix_why || {}).kind;
  return k === 'idle' || k === 'schedule';
}

// in the place of a row's percent: the time left, or a word while a meeting goes on
function mixWaitSlot(m) {
  return Number(m.mix_wait) ? mixWaitClock(m.mix_wait) : t('mixWaitSlot');
}

// «Сведение дорожек · 1:40» in the strip's pill; «Сведение · 1:40» in the narrow status chip of «Записи»
function mixWaitPill(m) {
  return `${t('status_mixing')} · ${Number(m.mix_wait) ? mixWaitClock(m.mix_wait) : mixWaitWindow(m) ? t('mixWaitSlot') : t('mixWaitAfterShort')}`;
}

function mixWaitChip(m) {
  return Number(m.mix_wait) ? `${t('mixShort')} · ${mixWaitClock(m.mix_wait)}`
    : mixWaitWindow(m) ? `${t('mixShort')} · ${t('mixWaitSlot')}` : t('mixWaitChipMeeting');
}

function mixWaitTip(m) {
  return Number(m.mix_wait) ? t('mixWaitTip') : `${mixWaitWhy(m) || t('mixWaitTipMeeting')}. ${t(mixWaitWindow(m) ? 'mixWaitWindowTip' : 'mixWaitWhyTip')}`;
}

// The attributes of an element that counts down (form: line, slot or chip): mixTick redraws its text every second
function mixTickAttrs(m, form) {
  if (!mixWaiting(m) || !Number(m.mix_wait)) return '';
  startMixTicker();
  return ` data-mix-until="${Number(m.mix_wait)}" data-mix-form="${form}"`;
}

function mixTickOn(el, m, form) {
  if (mixWaiting(m) && Number(m.mix_wait)) {
    el.dataset.mixUntil = String(Number(m.mix_wait));
    el.dataset.mixForm = form;
    startMixTicker();
  } else {
    delete el.dataset.mixUntil;
    delete el.dataset.mixForm;
  }
}

const MIX_FORMS = { line: mixWaitLine, slot: mixWaitSlot, chip: mixWaitChip };
let mixTicker = null;

function startMixTicker() {
  if (!mixTicker) mixTicker = setInterval(mixTick, 1000);
}

function mixTick() {
  const els = document.querySelectorAll('[data-mix-until]');
  for (const el of els) {
    const m = { status: 'mixing', mix_wait: Number(el.dataset.mixUntil) };
    el.textContent = (MIX_FORMS[el.dataset.mixForm] || mixWaitLine)(m);
  }
  const counting = (state.meetings || []).some(m => mixWaiting(m) && Number(m.mix_wait));
  if (counting && typeof renderStrip === 'function') renderStrip();
  if (!els.length && !counting) {
    clearInterval(mixTicker);
    mixTicker = null;
  }
}

// One percent, or both labelled when the stage's own differs from the whole job's («Этап 36% · Всего 28%»)
function txPctLabel(m, parts) {
  if (mixWaiting(m)) return '';  // nothing is done yet: the time left is in the line above
  const total = Number(m.progress) || 0;
  if (parts.stage == null || Math.abs(parts.stage - total) <= 1) return `${total}%`;
  return `${t('txRcStage').replace('{n}', () => parts.stage)} · ${t('txRcTotal').replace('{n}', () => total)}`;
}

// The versions of the text there: the models' ones in the order of the catalog, the merged one last; a model at work on
// a new version is among them with its spinner
function txVersionItems(m, list, done, working, waiting = []) {
  const ids = [...done].filter(x => x !== 'merged');
  if (working && working !== 'merged' && !ids.includes(working)) ids.push(working);
  for (const id of waiting) if (id !== 'merged' && !ids.includes(id)) ids.push(id);
  const order = id => { const k = list.findIndex(i => i.id === id); return k < 0 ? 999 : k; };
  ids.sort((a, b) => order(a) - order(b));
  if (done.has('merged') || working === 'merged' || waiting.includes('merged')) ids.push('merged');
  return ids;
}

// The versions still to come of a recognition by several models (asked by the user: of three models chosen only the
// two begun were shown): the models the precise mode runs (app/api/library.py precise-models) not made nor at work,
// and the merge after them. Asked once per recording; drawn again when the answer comes
function txWaitingVersions(m, done, working) {
  if (DONE_STATUSES.includes(m.status) || !(m.processing && m.processing.ensemble) || ['splitting', 'mixing', 'merging'].includes(m.status)) {
    if (state.txPlan && state.txPlan.id === m.id && DONE_STATUSES.includes(m.status)) state.txPlan = null;  // a next run asks anew
    return [];
  }
  const plan = state.txPlan;
  // asked once per run (dropped when it ends, above); a failed answer is asked again after a while
  if (!plan || plan.id !== m.id || (plan.failed && Date.now() - plan.failed > 10000)) {
    state.txPlan = { id: m.id, models: null };
    fetch(`/api/meetings/${m.id}/precise-models`).then(r => (r.ok ? r.json() : null)).catch(() => null).then(data => {
      if (state.txPlan && state.txPlan.id === m.id) Object.assign(state.txPlan, { models: (data && data.models) || [], failed: data ? 0 : Date.now() });
      if (state.activeMeeting && state.activeMeeting.id === m.id) renderTxModelBar();
    });
    return [];
  }
  const models = (plan.models || []).filter(id => id !== working && !done.has(id));
  return models.length || (plan.models || []).length > 1 ? [...models, 'merged'] : [];
}

// When a version was made: the one shown by the recording, the others by their row ("YYYY-MM-DD HH:MM:SS")
function txVersionAt(m, id) {
  if (id === m.transcript_model) return m.transcript_at || '';
  const v = (m.transcript_versions || []).find(x => x.model === id);
  return (v && v.at) || '';
}

// The models a merged version was made from: the one shown says it, a stored one too (app/database.py _version_row)
function txMergedModels(m) {
  if (m.transcript_model === 'merged') return m.merged_models || [];
  const v = (m.transcript_versions || []).find(x => x.model === 'merged');
  return (v && v.models) || [];
}

// «Свести версии»: two versions of models or more, and no merged one made after the newest of them
function txCanMerge(m, done) {
  const models = [...done].filter(x => x !== 'merged');
  if (models.length < 2) return false;
  if (!done.has('merged')) return true;
  const mergedAt = txVersionAt(m, 'merged');
  return !mergedAt || models.some(id => txVersionAt(m, id) > mergedAt);
}

// Why an action of «Распознавание» is unavailable now ('' — available). Never the version shown: the actions are the
// same for every version (asked by the user: «Параметры» were off on the merged text)
function txActionWhy(kind, m) {
  if (!m) return t('errorGeneric');
  if (!DONE_STATUSES.includes(m.status)) return t('txWhyBusy');
  if (kind === 'recog') return m.media_removed ? t('txWhyNoSound') : '';
  if (kind === 'resplit') return m.media_removed ? t('txWhyNoSound') : m.transcript_model === 'teams' ? t('txWhyTeams') : '';
  return '';
}

// An action of the panel: available or not (aria-disabled keeps its tooltip, which says why)
function txSetAction(el, why, tip) {
  el.setAttribute('aria-disabled', why ? 'true' : 'false');
  el.title = why || tip;
}

function renderTxModelBar() {
  const m = state.activeMeeting;
  const bar = document.getElementById('tx-model-bar');
  if (!bar) return;
  const chip = document.getElementById('tx-model-chip');
  const subbar = document.getElementById('tx-subbar');
  if (!m) { bar.classList.add('hidden'); document.getElementById('tx-quick').classList.add('hidden'); return; }
  if (state.txModelFor !== m.id) { state.txModelFor = m.id; state.txBarOpen = false; }
  const { list, done } = txModelChoices(m);
  const hasText = !!(m.segments || []).length;
  const shown = hasText ? (m.transcript_model || '') : '';
  const busy = !DONE_STATUSES.includes(m.status);
  // Without a text the card stands in its place (the toolbar of the text has nothing to act on: hidden);
  // with a text it opens above it on request («⋯ → Показать панель распознавания»)
  const noText = !hasText;
  const open = noText ? !m.media_removed : state.txBarOpen;
  bar.classList.toggle('hidden', !open);
  bar.classList.toggle('tx-rc-alone', noText);
  if (subbar) subbar.classList.toggle('hidden', noText);
  const progress = noText && busy;  // the mix or the recognition of a recording without a text: its progress
  const working = busy ? (m.status === 'merging' ? 'merged' : m.status === 'splitting' || m.status === 'mixing' ? '' : m.asr_now || m.model_name) : '';
  const waiting = busy ? txWaitingVersions(m, done, working) : [];
  const versions = txVersionItems(m, list, done, working, waiting);
  document.getElementById('tx-rc-close').classList.toggle('hidden', noText);
  document.getElementById('tx-rc-pick').classList.toggle('hidden', progress || !versions.length);
  document.getElementById('tx-rc-foot').classList.toggle('hidden', progress);
  document.getElementById('tx-rc-prog').classList.toggle('hidden', !progress);
  document.getElementById('tx-quick').classList.toggle('hidden', !shown);
  txSetAction(document.getElementById('tx-redo-basic'), txActionWhy('recog', m), t('tipCtxReconfigure'));
  const pb = document.getElementById('tx-panel-btn');
  if (pb) {
    if (!pb.firstElementChild) pb.innerHTML = pultIcon('text');
    const label = t(open ? 'txHideModels' : 'txShowModels');
    pb.setAttribute('aria-pressed', String(!!open));
    if (pb.title !== label) { pb.title = label; pb.setAttribute('aria-label', label); }
  }
  chip.innerHTML = `<span class="tx-model-chip-more">${escapeHtml(t('txVersion'))}</span><span>${escapeHtml(formatModelName(shown))}</span><svg class="vx-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>`;
  renderTxModelChips(m, versions, shown, busy, working, waiting);
  // the head: what the card is about now
  const parts = progress ? txStageParts(m) : null;
  document.getElementById('tx-rc-ic').innerHTML = pultIcon(progress ? (m.status === 'mixing' ? 'wave' : 'spark') : 'text');
  const why = m.status === 'cleared' ? (Object.keys(m.summaries || {}).length ? 'txRcHintAnalysisKept' : 'txRcHintCleared')
    : ['failed', 'cancelled'].includes(m.status) ? 'txRcHintFailed' : m.status === 'completed' ? 'txRcHintNoSpeech' : 'txRcHint';
  document.getElementById('tx-rc-title').textContent = progress ? parts.name : noText ? t('txRcEmptyTitle') : t('txSectionRecognition');
  const subEl = document.getElementById('tx-rc-sub');
  if (progress) { subEl.className = 'vx-head-sub'; renderTxCardProgress(m, parts); }
  // with a text: which version the text below is, when it was made (and what a merged one was made from)
  let text = noText ? t(why) : '', cls = '';
  if (!noText && busy) [text, cls] = [m.status === 'merging' ? t('txMergingBusy') : m.status === 'splitting' ? t('txSplittingBusy')
    : m.status === 'mixing' ? t('txMixingBusy') : t('txModelBusy').replace('{model}', () => formatModelName(m.asr_now || m.model_name)), 'text-apple-secondary'];
  else if (!noText) {
    const at = m.transcript_at ? ` · ${formatDateTime(m.transcript_at)}` : '';
    const disputes = (m.segments || []).reduce((n, s) => n + (s.words || []).filter(w => w.alts && w.alts.length).length, 0);
    const from = txMergedModels(m);
    text = shown === 'merged'
      ? `✓ ${from.length ? t('txMergedFrom').replace('{models}', () => from.map(formatModelName).join(', ')) : t('txMergedDone')}${at}${disputes ? ' · ' + t('txDisputes').replace('{n}', () => disputes) : ''}`
      : `✓ ${t('txShownVersion').replace('{model}', () => formatModelName(shown))}${at}`;
    cls = 'text-apple-green';
  }
  if (!progress) {
    mixTickOn(subEl, null);
    subEl.textContent = text;
    subEl.title = text;
    subEl.className = `vx-head-sub ${cls}${text ? '' : ' hidden'}`;
  }
  // The actions: the same set in the same places for every version. Without a text: «Распознать…» alone
  const recog = document.getElementById('tx-recog-btn');
  document.getElementById('tx-recog-label').textContent = t(noText && !done.size ? 'recFirst' : 'recRedo');
  txSetAction(recog, txActionWhy('recog', m), t('recRedoTip'));
  const resplit = document.getElementById('tx-resplit-btn');
  resplit.classList.toggle('hidden', noText);
  txSetAction(resplit, txActionWhy('resplit', m), t('spResplitTip'));
  const del = document.getElementById('tx-delete-version-btn');
  del.classList.toggle('hidden', noText);
  txSetAction(del, txActionWhy('delete', m), t('tipTxDeleteVersion'));
  const merge = document.getElementById('tx-merge-btn');
  merge.classList.toggle('hidden', !txCanMerge(m, done));
  txSetAction(merge, txActionWhy('merge', m), t('tipTxMerge'));
}
function noTextCard(m) {
  return !(m.segments || []).length && !m.media_removed && !DONE_STATUSES.includes(m.status);
}

// The progress of the card: one bar of the whole job, its percent (the stage's own labelled beside it), the time
// and «Отменить» (not for the mix of a stopped recording: it is not a job that can be cancelled)
function renderTxCardProgress(m, parts) {
  document.getElementById('tx-rc-title').textContent = parts.name;
  const sub = document.getElementById('tx-rc-sub');
  sub.textContent = parts.detail;
  sub.classList.toggle('hidden', !parts.detail);
  mixTickOn(sub, m, 'line');
  const q = (state.queue || []).find(x => x.id === m.id);
  const running = !!(q && q.state === 'running');
  const fill = document.getElementById('tx-rc-fill');
  fill.style.width = `${Math.max(running || m.status === 'mixing' ? 3 : 0, Number(m.progress) || 0)}%`;
  fill.classList.toggle('progress-live', running || m.status === 'mixing');
  document.getElementById('tx-rc-pct').textContent = txPctLabel(m, parts);
  document.getElementById('tx-rc-time').textContent = running ? formatTiming(jobTiming(q, m.progress || 0)) : '';
  document.getElementById('tx-rc-cancel').classList.toggle('hidden', m.status === 'mixing');
  document.getElementById('tx-rc-mixnow').classList.toggle('hidden', !mixWaiting(m));
}

// «Свести сейчас»: the mix that waits for the end of a meeting begins at once (app/api/recording.py mix_now)
async function mixNowActive() {
  const m = state.activeMeeting;
  if (!m) return;
  const r = await fetch(`/api/meetings/${m.id}/mix-now`, { method: 'POST' }).catch(() => null);
  if (!r) { showError(t('errNoNetwork')); return; }
  if (!r.ok) { showError(serverText((await readJson(r)).detail)); return; }
  // the mix starts now: the page's copy no longer waits either, else a redraw before the next poll offered it again
  m.mix_wait = null;
  m.mix_why = null;
  const row = (state.meetings || []).find(x => x.id === m.id);
  if (row) row.mix_wait = null;
  document.getElementById('tx-rc-mixnow').classList.add('hidden');
  showToast(t('mixNowStarted'), null, 'status');
}

function txShortDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const loc = state.uiLang === 'en' ? 'en-US' : 'ru-RU';
  return `${d.toLocaleDateString(loc, { day: 'numeric', month: 'short' }).replace('.', '')}, ${d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' })}`;
}

// «Текст: … ▾»: the versions there; one picked is shown (nothing is recognized from here)
function openTxVersionMenu(el) {
  const m = state.activeMeeting;
  if (!m) return;
  const { list, done } = txModelChoices(m);
  const shown = m.transcript_model || '';
  const busy = !DONE_STATUSES.includes(m.status);
  const items = [{ info: true, label: t('txVersionsHead') }];
  for (const id of txVersionItems(m, list, done, '')) {
    const at = txVersionAt(m, id);
    items.push({ label: formatModelName(id), on: id === shown, key: at ? txShortDate(at) : '', disabled: busy && id !== shown,
      run: () => showTxVersion(id) });
  }
  const r = el.getBoundingClientRect();
  setTimeout(() => openTextMenuAt(items, r.left, r.bottom + 6, { maxWidth: 380 }), 0);
}

// «⋯»: the actions of the panel «Распознавание», in its order, and the panel itself
// «Основное»: «Распознать заново…» of the toolbar of the text (in «Всё» it is in «⋯»); unavailable while the recording
// is processed or without its sound (the tooltip says why)
function txRedoBasic() {
  const why = txActionWhy('recog', state.activeMeeting);
  if (why) { showToast(why); return; }
  openRecogDialog();
}

function openTxMoreMenu(el) {
  const m = state.activeMeeting;
  if (!m) return;
  const { done } = txModelChoices(m);
  const act = (kind, label, run) => { const why = txActionWhy(kind, m); return { label: t(label), disabled: !!why, title: why, run }; };
  const items = [act('recog', 'recRedo', () => openRecogDialog()), act('resplit', 'txResplit', () => openResplitDialog())];
  if (txCanMerge(m, done)) items.push(act('merge', 'txMerge', () => mergeTranscripts()));
  items.push({ sep: true }, { ...act('delete', 'txDeleteVersion', () => deleteShownVersion()), danger: true });
  const r = el.getBoundingClientRect();
  setTimeout(() => openTextMenuAt(items, r.left, r.bottom + 6), 0);
}

function txModelFits(i, m) {
  const lang = String(m.language || '').slice(0, 2);
  return !i.languages || !lang || i.languages.includes(lang);
}

// The versions as one segmented control: the one shown (filled), the others (✓), one being made (a spinner); a click
// shows another version. On the merged text the models it was made from are marked
function renderTxModelChips(m, versions, shown, busy, working = '', waiting = []) {
  const box = document.getElementById('tx-model-chips');
  if (!box) return;
  let inMerge = new Set(shown === 'merged' ? txMergedModels(m) : []);
  // a merge of an older version did not keep its models: the variants of its disputed words name them
  if (shown === 'merged' && !inMerge.size) for (const seg of m.segments || []) for (const w of seg.words || []) for (const a of w.alts || []) (a.models || []).forEach(x => inMerge.add(x));
  box.innerHTML = versions.map(id => {
    const st = working === id ? 'busy' : id === shown ? 'shown' : waiting.includes(id) && !(id === 'merged' && txVersionAt(m, id)) ? 'wait' : 'done';
    const at = txVersionAt(m, id);
    const tip = (id === 'teams' && st !== 'busy' ? t('txChipTeams') : t(`txChip_${st}`)) + (at && st !== 'busy' ? ` · ${formatDateTime(at)}` : '')
      + (inMerge.has(id) ? ` · ${t('txChipInMerge')}` : '');
    // while the recording is processed the versions made already are open to read (txPreviewVersion)
    return `<button type="button" role="radio" aria-checked="${id === shown}" class="tx-seg-btn is-${st}${id === shown ? ' is-picked' : ''}${inMerge.has(id) ? ' is-in-merge' : ''}"
      ${busy && (st === 'busy' || st === 'wait' || !txPreviewOk(m)) ? 'disabled' : ''} title="${escapeHtml(tip)}" data-click="showTxVersion" data-click-args='[${jsArg(id)}]'>${
      st === 'busy' ? '<span class="tx-chip-spin" aria-hidden="true"></span>' : st === 'wait' ? '<span class="tx-chip-wait" aria-hidden="true"></span>'
        : '<span class="tx-seg-ok" aria-hidden="true">✓</span>'}<span>${escapeHtml(formatModelName(id))}</span></button>`;
  }).join('');
}

// A version chip, or the version menu: that text is shown (the one shown before is kept among the versions)
async function showTxVersion(id) {
  const m = state.activeMeeting;
  if (m && !DONE_STATUSES.includes(m.status)) return txPreviewOk(m) ? txPreviewVersion(id) : undefined;
  if (!m || id === m.transcript_model) return;
  const res = await fetch(`/api/meetings/${m.id}/transcript-version`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: id }),
  }).catch(() => null);
  if (!res) { showError(t('errNoNetwork')); return; }
  const data = await readJson(res);
  if (!res.ok) { showToast(errorText(data, res)); renderTxModelBar(); return; }
  await selectMeeting(m.id, false);
  loadMeetingsList();
}

// A version made already, read while the recording is processed by its other models (asked by the user: two of three
// ready and not one could be opened). Only the page shows it: nothing is changed on the server (it refuses edits
// while the recording is processed), and the text shown by the recording comes back with its own chip or at the end
async function txPreviewVersion(id) {
  const m = state.activeMeeting;
  if (!m) return;
  const own = m.__txOwn ? m.__txOwn.transcript_model : m.transcript_model;
  if (id === own) { state.txPreview = null; txDropPreview(m); return txPreviewDrawn(); }
  if (id === m.transcript_model) return;
  const data = await fetch(`/api/meetings/${m.id}/transcript-versions/${encodeURIComponent(id)}`).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!data || state.activeMeeting !== m) { if (!data) showError(t('errorGeneric')); return; }
  state.txPreview = { id: m.id, model: id, segments: data.segments || [], speakers: data.speakers || {}, at: data.at || '' };
  txDropPreview(m);  // from one version read to another: the recording's own text kept, not the version left
  txApplyPreview(m);
  txPreviewDrawn();
}
// Only while the text is recognized (merged, split): the server refuses edits of the text then. During the analysis
// it takes them, and an edit of the version read went to the line of the same number of the text shown (found in a
// review): no preview there
const TX_PREVIEW_STATUSES = ['queued', 'extracting_audio', 'transcribing', 'diarizing', 'merging', 'splitting'];
function txPreviewOk(m) {
  return !!m && TX_PREVIEW_STATUSES.includes(m.status);
}
// the preview put on the recording each time the page reads it again (any of its places: the setter below); dropped
// once the recognition is over, or another recording is opened
function txApplyPreview(m) {
  const p = state.txPreview;
  if (!p || !m || m.__txOwn) return;
  if (p.id !== m.id || !txPreviewOk(m)) { state.txPreview = null; return; }
  if (!m.__txOwn) m.__txOwn = { segments: m.segments, speakers: m.speakers, transcript_model: m.transcript_model, transcript_at: m.transcript_at };
  Object.assign(m, { segments: p.segments, speakers: p.speakers, transcript_model: p.model, transcript_at: p.at });
}
{
  let open = state.activeMeeting;
  Object.defineProperty(state, 'activeMeeting', {
    configurable: true, enumerable: true,
    get: () => open,
    set: v => { open = v; txApplyPreview(v); },
  });
}
function txDropPreview(m) {
  if (m && m.__txOwn) { Object.assign(m, m.__txOwn); delete m.__txOwn; }
}
function txPreviewDrawn() {
  renderTxModelBar();
  renderTranscript();
  if (typeof renderSpeakerPillsBar === 'function') renderSpeakerPillsBar();
  if (typeof renderSpeakersPanel === 'function') renderSpeakersPanel();
}

// The buttons of the panel: unavailable ones only say why (their tooltip)
function txRecogAction() {
  if (!txActionWhy('recog', state.activeMeeting)) openRecogDialog();
}

function txResplitAction() {
  if (!txActionWhy('resplit', state.activeMeeting)) openResplitDialog();
}

function mergeShownVersions() {
  if (!txActionWhy('merge', state.activeMeeting)) mergeTranscripts();
}

function disputeTitle(w) {
  // Who picked the variant shown: the analysis model by meaning, or the most accurate model (made by
  // a merge of this version; an older one does not say)
  const by = w.by === 'llm' ? t('altByLlm')
    : w.by === 'rank' ? t('altByRank').replace('{model}', () => formatModelName(w.by_model || '')) : '';
  return [t('tipDisputed'), ...w.alts.map(a => `${a.text ? '«' + a.text + '»' : t('altNothing')} — ${a.models.map(formatModelName).join(', ')}`),
    ...(by ? [by] : [])].join('\n');
}

function openWordAlts(e, segId, wi) {
  e.stopPropagation();  // the click would close the menu it opens
  const seg = ((state.activeMeeting && state.activeMeeting.segments) || []).find(s => s.id === segId);
  const w = seg && (seg.words || [])[wi];
  if (!w || !w.alts) return;
  const shown = seg.words.slice(wi, wi + Number(w.span || 1)).map(x => String(x.word).trim()).join(' ');
  const items = w.alts.map(a => ({
    label: a.text ? '«' + a.text + '»' : t('altNothing'),
    on: a.text === shown,
    key: a.models.map(formatModelName).join(', '),
    run: () => chooseWordAlt(segId, wi, a.text),
  }));
  items.push({ sep: true }, { label: t('ctxPlayFromHere'), key: formatTime(Number(w.start)), run: () => seekPlayer(Number(w.start)) });
  // who picked the variant shown: the analysis model by meaning, or the most accurate model
  const by = w.by === 'llm' ? t('altByLlm')
    : w.by === 'rank' ? t('altByRank').replace('{model}', () => formatModelName(w.by_model || '')) : '';
  if (by) items.unshift({ info: true, label: by }, { sep: true });
  const r = e.target.getBoundingClientRect();
  openTextMenuAt(items, r.left, r.bottom + 4, { maxWidth: 360 });
}

async function chooseWordAlt(segId, wi, text) {
  const m = state.activeMeeting;
  if (!m) return;
  const res = await fetch(`/api/meetings/${m.id}/segments/${segId}/alternative`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ word: wi, text }),
  });
  const data = await readJson(res);
  if (!res.ok) { showToast(errorText(data, res)); return; }
  if (state.activeMeeting !== m) return;
  m.segments = data.segments;
  renderTranscript();
  renderTxModelBar();
}

// «Удалить версию»: the text shown; another version opens in its place (the last one asks it plainly)
async function deleteShownVersion() {
  const m = state.activeMeeting;
  if (!m || !m.transcript_model || txActionWhy('delete', m)) return;
  const model = m.transcript_model;
  const others = (m.transcript_versions || []).filter(v => v.model !== model).length;
  if (!(await confirmDialog(t('txDeleteVersionTitle').replace('{model}', () => formatModelName(model)),
    t(others ? 'txDeleteVersionText' : 'txDeleteVersionLast'), t('txDeleteVersion')))) return;
  const res = await fetch(`/api/meetings/${m.id}/transcript-versions/${encodeURIComponent(model)}`, { method: 'DELETE' });
  const data = await readJson(res);
  if (!res.ok) { showToast(errorText(data, res)); return; }
  await loadMeetingsList();
  await selectMeeting(m.id, false);
  showToast(t('txVersionDeleted').replace('{model}', () => formatModelName(model)));
}

async function mergeTranscripts() {
  const m = state.activeMeeting;
  if (!m) return;
  const hasMerged = m.transcript_model === 'merged' || (m.transcript_versions || []).some(v => v.model === 'merged');
  if (hasMerged && !(await confirmDialog(t('txMergeAgainTitle'), t('txMergeAgainText'), t('txMerge'), false))) return;
  const res = await fetch(`/api/meetings/${m.id}/merge-transcripts`, { method: 'POST' });
  const data = await readJson(res);
  if (!res.ok) { showToast(errorText(data, res)); return; }
  await loadMeetingsList();
  await selectMeeting(m.id, false);
  showToast(t('txMergeStarted'));
}

// --- «Распознать заново»: the one dialog of recognition (the panel, «⋯», the recording's menu, «Записи» and
// «Сведения о записи» open it). How: one model, or several whose versions are merged (the precise mode with the
// models chosen here, app/api/library.py _ensemble_models_for); the language and the number of speakers; what is done
// to the sound and the text — the recording's own values (database.effective_processing), the rows that do not apply
// to the models chosen dimmed with the reason. Sent as one /reconfigure; the values are kept for the recording
const RG_PROC = [
  ['denoise', 'txProcDenoise', 'txProcDenoiseHint'], ['loudnorm', 'txProcLoudnorm', 'txProcLoudnormHint'],
  ['leveling', 'txProcLeveling', 'txProcLevelingHint', 'onnx'], ['vad', 'txProcVad', 'txProcVadHint', 'whisper'],
  ['diarization', 'txProcDiarization', 'txProcDiarizationHint'], ['summary', 'txProcSummary', 'txProcSummaryHint'],
];
let rg = null;

// GigaAM and Parakeet run on ONNX Runtime, the rest are Whisper; «Авто: по языку» may be either
function rgEngines(ids) {
  const out = new Set();
  for (const id of ids) {
    if (id === 'auto') { out.add('onnx'); out.add('whisper'); continue; }
    const i = (state.whisperCatalog || []).find(x => x.id === id);
    out.add(i && i.engine === 'onnx' ? 'onnx' : 'whisper');
  }
  return out;
}

// The speech models of the catalog that know the language chosen («Несколько языков»: the ones of many languages)
function rgFits(i, lang) {
  if (!i.languages || !lang || lang === 'auto') return true;
  if (lang === 'mixed') return i.languages.length > 1;
  return i.languages.includes(lang.slice(0, 2));
}

function rgCatalog() {
  return (state.whisperCatalog || []).filter(i => i.id !== 'merged' && i.id !== 'teams');
}

// queued: the recording waits in the queue, the dialog changes what it is to be done with (saved, not run again)
async function openRecogDialog(id, queued = false) {
  let m = state.activeMeeting;
  if (queued || (id && (!m || m.id !== id))) {
    const r = await fetch(`/api/meetings/${id}`).catch(() => null);
    m = r && r.ok ? await r.json() : null;
  }
  if (!m) return;
  if (queued && m.status !== 'queued') { showWarning(t('rgQueuedGone')); return; }
  if (!queued && !DONE_STATUSES.includes(m.status)) { showWarning(t('txWhyBusy')); return; }
  const shown = (m.segments || []).length ? (m.transcript_model || '') : '';
  const settings = (state.system && state.system.settings) || {};
  const installed = rgCatalog().filter(i => i.installed).map(i => i.id);
  // one model: the version shown, else the recording's model, else the first of a merged text, else the one of the
  // settings — a downloaded one first
  const mine = [shown, m.model_name, ...txMergedModels(m), settings.whisper_model].filter(x => x && x !== 'merged' && x !== 'teams');
  const own = mine.find(x => installed.includes(x) || x === 'auto') || mine[0] || installed[0] || 'large-v3-turbo';
  // several: the models of the merged version there, else the ones the precise mode would run (the settings' choice)
  // in the queue: what the job waits with (its model, one or several), not the text shown (found in a review: a save
  // that only changed the language turned a run by several models into one)
  const proc0 = m.processing || {};
  let several = (queued && proc0.ensemble ? [m.model_name, ...(proc0.ensemble_models || [])] : txMergedModels(m)).filter(x => installed.includes(x));
  several = [...new Set(several)];
  if (several.length < 2) {
    const data = await fetch(`/api/meetings/${m.id}/precise-models`).then(r => (r.ok ? r.json() : null)).catch(() => null);
    several = ((data && data.models) || []).filter(x => installed.includes(x));
  }
  if (several.length < 2) several = installed.slice(0, 2);
  const proc = m.processing || {};
  rg = {
    m, queued, how: (queued ? proc.ensemble === true : shown === 'merged' || (!shown && proc.ensemble === true)) ? 'several' : 'one',
    one: queued && m.model_name && m.model_name !== 'merged' ? m.model_name : own, several: new Set(several),
    language: m.language_choice || m.language || 'auto', speakers: Number(m.num_speakers_hint || 0),
    values: Object.fromEntries(RG_PROC.map(([k]) => [k, proc[k] !== false])),
  };
  drawRecogDialog();
}

function drawRecogDialog() {
  const m = rg.m;
  document.getElementById('recog-dlg')?.remove();
  const again = (m.segments || []).length || (m.transcript_versions || []).length;
  const wrap = document.createElement('div');
  wrap.id = 'recog-dlg';
  wrap.className = 'fixed inset-0 modal-backdrop z-[60] flex items-center justify-center p-4';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  wrap.setAttribute('aria-labelledby', 'recog-dlg-title');
  const langs = [['auto', t('impLangAuto')], ['mixed', t('langMixed')], ['ru', 'Русский (RU)'], ['en', 'English (EN)']];
  if (!langs.some(([v]) => v === rg.language)) langs.push([rg.language, langName(rg.language)]);
  const opt = (v, label, on) => `<option value="${escapeHtml(v)}"${on ? ' selected' : ''}>${escapeHtml(label)}</option>`;
  const speakers = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  if (!speakers.includes(rg.speakers)) speakers.push(rg.speakers);
  wrap.innerHTML = `<div class="an-dlg rg-dlg modal-card">
      ${vxHead('wave', t(rg.queued ? 'rgTitleQueued' : again ? 'rgTitle' : 'rgTitleFirst'), { sub: m.title || '', close: 'data-a="no"', id: 'recog-dlg-title' })}
      <section class="rg-sec">
        <h3 class="rg-h">${escapeHtml(t('rgHow'))}</h3>
        <label class="rg-how"><input type="radio" name="recog-how" value="one" data-rg="how"${rg.how === 'one' ? ' checked' : ''}>
          <span class="rg-how-t">${escapeHtml(t('rgOne'))}</span>
          <select class="an-fld rg-sel" data-rg="one" aria-label="${escapeHtml(t('rgOne'))}"></select></label>
        <p class="rg-hint" data-hint="one"></p>
        <label class="rg-how"><input type="radio" name="recog-how" value="several" data-rg="how"${rg.how === 'several' ? ' checked' : ''}>
          <span class="rg-how-t">${escapeHtml(t('rgSeveral'))}</span></label>
        <div class="rg-models" role="group" aria-label="${escapeHtml(t('rgSeveral'))}"></div>
        <p class="rg-hint" data-hint="several"></p>
        <div class="rg-two">
          <label class="an-fld-label">${escapeHtml(t('speechLangLabel'))}
            <select class="an-fld" data-rg="language">${langs.map(([v, l]) => opt(v, l, v === rg.language)).join('')}</select></label>
          <label class="an-fld-label">${escapeHtml(t('speakersCountLabel'))}
            <select class="an-fld" data-rg="speakers">${speakers.map(n => opt(String(n), n ? String(n) : t('impLangAuto'), n === rg.speakers)).join('')}</select></label>
        </div>
      </section>
      <section class="rg-sec">
        <h3 class="rg-h">${escapeHtml(t('rgProc'))}</h3>
        <div class="rg-proc">${RG_PROC.map(([k, label, hint]) => `<label class="rg-row" data-row="${k}" title="${escapeHtml(t(hint))}">
            <input type="checkbox" data-rg="proc" data-k="${k}"${rg.values[k] ? ' checked' : ''}>
            <span class="min-w-0"><span class="rg-row-t">${escapeHtml(t(label))}</span><span class="rg-row-h"></span></span></label>`).join('')}</div>
      </section>
      <p class="rg-note"></p>
      <div class="an-dlg-foot">
        <button type="button" data-a="models" class="rg-link">${escapeHtml(t('txRcModelsSettings'))}</button>
        <span class="flex-1"></span>
        <button type="button" data-a="no" class="an-btn">${escapeHtml(t('cancel'))}</button>
        <button type="button" data-a="ok" class="an-btn an-btn-primary">${escapeHtml(t(rg.queued ? 'rgSave' : 'rgRun'))}</button>
      </div></div>`;
  const close = () => { removeWithExit(wrap); document.removeEventListener('keydown', onKey, true); rg = null; };
  const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  wrap.addEventListener('click', e => {
    const a = e.target.closest('button[data-a]');
    if (e.target === wrap || (a && a.dataset.a === 'no')) { close(); return; }
    if (a && a.dataset.a === 'models') { close(); openModal('settings', 'recognition'); selectSettingsTab('models'); return; }
    if (a && a.dataset.a === 'ok' && a.getAttribute('aria-disabled') !== 'true') submitRecogDialog(a, close);
  });
  wrap.addEventListener('change', e => {
    const el = e.target.closest('[data-rg]');
    if (!el) return;
    const kind = el.dataset.rg;
    if (kind === 'how') rg.how = el.value;
    else if (kind === 'one') { rg.one = el.value; rg.how = 'one'; }
    else if (kind === 'model') { if (el.checked) rg.several.add(el.value); else rg.several.delete(el.value); rg.how = 'several'; }
    else if (kind === 'language') rg.language = el.value;
    else if (kind === 'speakers') rg.speakers = Number(el.value) || 0;
    else if (kind === 'proc') rg.values[el.dataset.k] = el.checked;
    syncRecogDialog();
  });
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(wrap);
  syncRecogDialog();
  wrap.querySelector('[data-a="ok"]').focus();
}

// What depends on the choices: the models that know the language, the rows that apply, the line under them
function syncRecogDialog() {
  const box = document.getElementById('recog-dlg');
  if (!box || !rg) return;
  const m = rg.m;
  const cat = rgCatalog();
  const versions = new Set([m.transcript_model, ...(m.transcript_versions || []).map(v => v.model)].filter(Boolean));
  // one model: the downloaded ones and the ones to download first, «Авто: по языку» when the settings route by language
  const sel = box.querySelector('[data-rg="one"]');
  const routing = typeof speechRoutingOn === 'function' && speechRoutingOn();
  const items = [...(routing || rg.one === 'auto' ? [{ id: 'auto', installed: true }] : []), ...cat];
  const usable = cat.filter(i => i.installed && rgFits(i, rg.language));
  for (const id of [...rg.several]) if (!usable.some(i => i.id === id)) rg.several.delete(id);
  const severalOk = usable.length >= 2;  // several: the downloaded models that know the language, at least two
  if (!severalOk) rg.how = 'one';
  box.querySelector('input[value="one"]').checked = rg.how === 'one';
  box.querySelector('input[value="several"]').checked = rg.how === 'several';
  const models = box.querySelector('.rg-models');
  // the lists are drawn anew only for another language (a redraw on every click lost the keyboard's place)
  if (rg.drawnFor !== rg.language) {
    rg.drawnFor = rg.language;
    sel.innerHTML = items.map(i => {
      const fits = i.id === 'auto' || rgFits(i, rg.language);
      return `<option value="${escapeHtml(i.id)}"${fits ? '' : ' disabled'}>${escapeHtml(i.id === 'auto' ? t('modelAutoByLang') : formatModelName(i.id))}${
        versions.has(i.id) ? '  ✓' : ''}${i.installed ? '' : `  ↓ ${escapeHtml(modelSizeLabel(i))}`}${fits ? '' : ` (${escapeHtml(t('txModelOtherLang'))})`}</option>`;
    }).join('');
    models.innerHTML = usable.map(i => `<label class="rg-chk"><input type="checkbox" data-rg="model" value="${escapeHtml(i.id)}">
        <span>${escapeHtml(formatModelName(i.id))}</span>${versions.has(i.id) ? `<span class="rg-ok" title="${escapeHtml(t('rgHasVersion'))}">✓</span>` : ''}</label>`).join('');
  }
  if (!items.some(i => i.id === rg.one)) rg.one = (items.find(i => i.installed) || items[0] || {}).id || '';
  sel.value = rg.one;
  models.querySelectorAll('input').forEach(x => { x.checked = rg.several.has(x.value); });
  const pick = cat.find(i => i.id === rg.one);
  const oneHint = box.querySelector('[data-hint="one"]');
  oneHint.textContent = rg.how === 'one' && pick && !pick.installed ? t('modelDownloadsFirst').replace('{size}', () => modelSizeLabel(pick)) : '';
  const radio = box.querySelector('input[value="several"]');
  radio.disabled = !severalOk;
  radio.closest('.rg-how').classList.toggle('is-off', !severalOk);
  models.classList.toggle('is-off', rg.how !== 'several' || !severalOk);
  const sevHint = box.querySelector('[data-hint="several"]');
  sevHint.textContent = !severalOk ? t('rgNeedTwo') : rg.how !== 'several' ? '' : rg.several.size < 2 ? t('rgPickTwo') : t('rgSeveralHint');
  sevHint.classList.toggle('is-warn', severalOk && rg.how === 'several' && rg.several.size < 2);
  sel.classList.toggle('is-off', rg.how !== 'one');
  // the rows that do not apply to the models chosen: dimmed, the reason under them (what a row does: its tooltip)
  const engines = rgEngines(rg.how === 'several' ? [...rg.several] : [rg.one]);
  for (const [k, , , only] of RG_PROC) {
    const row = box.querySelector(`[data-row="${k}"]`);
    const off = !!only && engines.size > 0 && !engines.has(only);
    row.classList.toggle('is-off', off);
    row.querySelector('input').disabled = off;
    row.querySelector('.rg-row-h').textContent = off ? t(only === 'onnx' ? 'rgOnlyOnnx' : 'rgOnlyWhisper') : '';
  }
  // the line under: what is kept and what is replaced
  const note = box.querySelector('.rg-note');
  note.textContent = rg.queued ? t('rgQueuedNote') : rg.how === 'several' ? t('rgReuse')
    : versions.has(rg.one) ? t('rgReplaceOne').replace('{model}', () => formatModelName(rg.one)) : versions.size ? t('rgKeepOthers') : '';
  const ok = box.querySelector('[data-a="ok"]');
  const blocked = rg.how === 'several' && (!severalOk || rg.several.size < 2);
  ok.setAttribute('aria-disabled', blocked ? 'true' : 'false');
  ok.title = blocked ? sevHint.textContent : '';
}

async function submitRecogDialog(btn, close) {
  if (!rg) return;
  const m = rg.m;
  const several = rg.how === 'several';
  // the models in the order of the catalog; the recording's own one leads when it is among them
  const order = rgCatalog().map(i => i.id);
  const models = [...rg.several].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const model = several ? (models.includes(m.model_name) ? m.model_name : models[0]) : rg.one;
  if (!model) return;
  btn.disabled = true;
  const res = await fetch(`/api/meetings/${m.id}/${rg.queued ? 'queued-settings' : 'reconfigure'}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model_name: model, language: rg.language || 'auto', num_speakers_hint: rg.speakers,
      processing: { ...rg.values, ensemble: several }, ...(several ? { ensemble_models: models } : {}) }),
  }).catch(() => null);
  // refused (the recording is busy, a model not downloaded): said, and the dialog stays with its choices
  if (!res || !res.ok) { btn.disabled = false; showError(res ? errorText(await readJson(res), res) : t('errNoNetwork')); return; }
  const queued = rg.queued;
  close();
  if (queued) {  // saved for the job waiting: nothing starts now
    await loadMeetingsList();
    if (typeof loadQueue === 'function') loadQueue().catch(() => {});
    showToast(t('rgQueuedSaved'), null, 'success');
    return;
  }
  await loadMeetingsList();
  if (state.activeMeeting && state.activeMeeting.id === m.id) await selectMeeting(m.id, false);
  // During a meeting a transcription waits for its end; it starts now only on the user's «Да» (asked by the user)
  const held = await fetch('/api/queue/paused').then(r => (r.ok ? r.json() : {})).catch(() => ({}));
  if (held.meeting) {
    if (await confirmDialog(t('txMeetingNowTitle'), t('txMeetingNowText'), t('txMeetingNowYes'), false)) {
      const r = await fetch(`/api/queue/${m.id}/run-now`, { method: 'POST' }).catch(() => null);
      if (r && r.ok) { showToast(t('txMeetingNowStarted')); return; }
      // refused: why, as «Начать сейчас» of the queue says it (not «начнётся после встречи»)
      showToast(r ? errorText(await readJson(r), r) : t('errorGeneric'));
      return;
    }
    showToast(t('txMeetingLater'));
    return;
  }
  showToast(several ? t('txPreciseStarted') : t('txTranscribeStarted').replace('{model}', () => formatModelName(model)));
}

function updateProcessingBanner(m) {
  if (noTextCard(m)) renderTxCardProgress(m, txStageParts(m));
  const isBusy = !DONE_STATUSES.includes(m.status);
  const banner = document.getElementById('workspace-processing-banner');
  // A recording without a text: its card in the text's place shows the progress, and «Расшифровать» of one
  // added without recognition; the band stays for a text being made anew and for what went wrong
  const noText = !(m.segments || []).length && !m.media_removed;
  banner.classList.toggle('hidden', (!isBusy && !['failed', 'cancelled', 'cleared', 'added'].includes(m.status))
    || (noText && (isBusy || m.status === 'added')));
  // added without recognition: the button starts it, it does not «repeat» it
  document.getElementById('workspace-retry-btn').textContent = t(m.status === 'added' ? 'impGo' : 'retryBtn');
  // the mix of a stopped recording is not a job that can be cancelled
  document.getElementById('workspace-cancel-btn').classList.toggle('hidden', !isBusy || m.status === 'mixing');
  document.getElementById('workspace-retry-btn').classList.toggle('hidden', isBusy);
  const bar = document.getElementById('workspace-progress-bar');
  const q = (state.queue || []).find(x => x.id === m.id);
  const running = isBusy && q && q.state === 'running' && !state.queuePaused;  // on «Пауза» it stands still
  bar.classList.toggle('progress-live', !!running);
  document.getElementById('workspace-live-dot').classList.toggle('hidden', !running);
  document.getElementById('workspace-progress-time').textContent = running ? formatTiming(jobTiming(q, m.progress || 0)) : '';
  if (isBusy) {
    document.getElementById('workspace-stage-text').classList.add('truncate');
    // the stage without its own percent; one percent, or both labelled (txPctLabel)
    const parts = txStageParts(m);
    document.getElementById('workspace-stage-text').textContent = parts.text;
    document.getElementById('workspace-progress-pct').textContent = txPctLabel(m, parts);
    bar.style.background = '';
    bar.style.width = `${Math.max(running ? 3 : 0, m.progress || 0)}%`;
  } else {
    // Failed or cancelled: the reason, a red (or grey) bar and Retry, not a "finished" blue bar
    const failed = m.status === 'failed';
    // the reason in words; the server's technical text (an exception, a path) only behind «Подробнее»
    const err = humanError(m.error_message || '');
    document.getElementById('workspace-stage-text').textContent = m.status === 'added' ? t('statusAdded') : m.status === 'cleared' ? t(Object.keys(m.summaries || {}).length ? 'statusNoText' : 'statusCleared')
      : (failed ? t('statusFailed') : t('statusCancelled')) + (m.error_message ? `: ${err.short}` : m.stage_text ? `: ${serverText(m.stage_text)}` : '');
    document.getElementById('workspace-stage-text').title = m.error_message ? err.short : '';
    document.getElementById('workspace-stage-text').classList.toggle('truncate', !failed);  // a reason is read in full
    document.getElementById('workspace-error-more').classList.toggle('hidden', !(failed && err.tech));
    document.getElementById('workspace-progress-pct').textContent = '';
    bar.style.width = '100%';
    bar.style.background = failed ? 'rgba(255, 69, 58, 0.7)' : 'rgba(255, 255, 255, 0.2)';
  }
  // The recording's file was moved or its disk is not there: where it is now, instead of a Retry that
  // fails the same way
  const missing = !isBusy && !!m.media_missing;
  document.getElementById('workspace-relink-btn').classList.toggle('hidden', !missing);
  if (missing) {
    banner.classList.remove('hidden');
    document.getElementById('workspace-retry-btn').classList.add('hidden');
    const st = document.getElementById('workspace-stage-text');
    st.textContent = t('mediaMissingText');
    st.title = m.media_path || '';
    bar.style.width = '100%';
    bar.style.background = 'rgba(255, 159, 10, 0.6)';
  }
}

// «Указать файл…»: the Windows picker (or a path typed in a browser), checked against the recording's length
async function relinkActiveMedia(force = false, path = '') {
  const m = state.activeMeeting;
  if (!m) return;
  if (!path && !(window.pywebview && window.pywebview.api)) {  // a browser: no picker that gives a path
    path = await askText(t('relinkPrompt'), m.media_path || '');
    if (!path) return;
  }
  const res = await fetch(`/api/meetings/${m.id}/relink`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path, force }),
  });
  const data = await readJson(res);
  if (res.status === 409 && !force) {
    if (await confirmDialog(t('relinkCheckTitle'), serverText(data.detail), t('relinkUseAnyway'), false)) {
      relinkActiveMedia(true, path || data.path || '');
    }
    return;
  }
  if (!res.ok) { showError(serverText(data.detail)); return; }
  if (data.cancelled) return;
  await loadMeetingsList();
  await selectMeeting(m.id, false);
  showToast(t('relinkDone'), null, 'success');
}

function showProcessingErrorDetails() {
  const m = state.activeMeeting;
  if (!m || !m.error_message) return;
  const err = humanError(m.error_message);
  confirmDialog(t('errDetailsTitle'), `${err.short}\n\n${err.tech}`, t('copy'), false, { cancel: t('close') })
    .then(ok => { if (ok) copyPlain(err.tech); });
}

async function retryActiveMeeting() {
  const m = state.activeMeeting;
  if (!m) return;
  const res = await fetch(`/api/meetings/${m.id}/retry`, { method: 'POST' });
  if (!res.ok) { showError((await readJson(res)).detail); return; }
  await loadMeetingsList();
  await selectMeeting(m.id, false);
}

// --- Audio track switch (original / AI dubs) and dub export ---
function availableDubs(m) {
  return ((m && m.dubs) || []).filter(d => d && d.lang);
}

function renderAudioTrackSwitch() {
  const box = document.getElementById('audio-track-switch');
  if (!box) return;
  const m = state.activeMeeting;
  const dubs = availableDubs(m);
  if (state.audioTrack !== 'orig' && !dubs.some(d => d.lang === state.audioTrack)) state.audioTrack = 'orig';
  box.classList.toggle('hidden', !dubs.length);
  if (!dubs.length) { box.innerHTML = ''; renderDubExportMenu(); return; }
  const onDub = state.audioTrack !== 'orig';
  const option = (key, label) =>
    `<option value="${escapeHtml(key)}" ${state.audioTrack === key ? 'selected' : ''} class="bg-apple-card text-white">${escapeHtml(label)}</option>`;
  box.innerHTML = `
    <label class="ui-btn ${onDub ? 'ui-btn-active' : 'ui-btn-subtle'} pr-1 cursor-pointer" title="${escapeHtml(t('tipAudioTrack'))}">
      <svg class="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.75" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19.114 5.636a9 9 0 010 12.728M16.463 8.288a5.25 5.25 0 010 7.424M6.75 8.25l4.72-4.72a.75.75 0 011.28.53v15.88a.75.75 0 01-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.01 9.01 0 012.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75z"/></svg>
      <select data-change="setAudioTrack" data-change-args='[{"$": "value"}]' class="bg-transparent focus:outline-none cursor-pointer text-[11.5px]">
        ${option('orig', t('trackOriginal'))}
        ${dubs.map(d => option(d.lang, `${t('trackDub')} ${d.lang.toUpperCase()}`)).join('')}
      </select>
    </label>${onDub ? `
    <button data-click="deleteActiveDub" class="ui-btn ui-btn-subtle px-2" title="${escapeHtml(t('dubDelete'))}">✕</button>` : ''}`;
  renderDubExportMenu();
}

// Switches the player between the original file and a dubbed file, keeping position and play state
function setAudioTrack(key) {
  const m = state.activeMeeting;
  if (!m || key === state.audioTrack) return;
  const player = document.getElementById('media-player');
  const pos = player.currentTime || 0;
  const wasPlaying = !player.paused;
  state.audioTrack = key;
  player.src = key === 'orig' ? `/api/meetings/${m.id}/media` : `/api/meetings/${m.id}/dub/${encodeURIComponent(key)}/file`;
  player.addEventListener('loadedmetadata', () => {
    player.currentTime = Math.min(pos, player.duration || pos);
    if (wasPlaying) player.play().catch(() => {});
  }, { once: true });
  renderAudioTrackSwitch();
  showToast(key === 'orig' ? t('trackOriginalOn') : t('trackDubOn').replace('{lang}', () => dubLangName(key)));
}

function renderDubExportMenu() {
  if (!document.getElementById('export-menu').classList.contains('hidden')) renderExportMenu();
}

async function saveDubFile(lang, kind) {
  document.getElementById('export-menu')?.classList.add('hidden');
  const m = state.activeMeeting;
  if (!m) return;
  try {
    const res = await fetch(`/api/meetings/${m.id}/dub/${encodeURIComponent(lang)}/save/${kind}`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { showToast(data.detail || t('exportFailed')); return; }
    if (data.cancelled) return;
    showToast(`${t('exportSavedTo')} ${data.filename}`, { label: t('showInFolder'), title: t('tipShowInFolder'), onClick: () => revealPath(data.path) });
  } catch (e) {
    console.error(e);
    showError(t('exportFailed'));
  }
}

// --- Translate & Dub (prototype) ---
function dubLangName(code) {
  const names = t('dubLangNames');
  return (names && names[code]) || String(code).toUpperCase();
}

async function openDubModal(preferLang) {
  const m = state.activeMeeting;
  if (!m) return;
  // Opened from the export menu: the file is saved after the dub; from the Translate menu: nothing pending
  if (!preferLang) state.pendingDubExport = null;
  document.getElementById('dub-consent').checked = false;
  const ds = (state.system && state.system.settings) || {};
  document.getElementById('dub-denoise').checked = ds.dub_denoise === 'true';
  document.getElementById('dub-roomtone').checked = ds.dub_room_tone !== 'false';
  syncDubNoiseControls('dub');

  let env = { installed: false, languages: Object.keys(I18N.ru.dubLangNames) };
  try { env = await (await fetch('/api/dub/status')).json(); } catch (e) { console.error(e); }
  renderDubSetup(env, 'dub');
  if (env.setup && env.setup.active) pollDubSetup();

  const srcLang = m.language || '';
  const preferred = srcLang === 'en' ? 'ru' : 'en';
  document.getElementById('dub-lang').innerHTML = env.languages
    .filter(c => c !== srcLang)
    .map(c => ({ c, n: dubLangName(c) }))
    .sort((a, b) => (a.c === preferred ? -1 : b.c === preferred ? 1 : a.n.localeCompare(b.n)))
    .map(({ c, n }) => `<option value="${c}">${escapeHtml(n)} (${c.toUpperCase()})</option>`).join('');
  if (preferLang) document.getElementById('dub-lang').value = preferLang;

  // The server reports a failed dub in stage_text and puts the recording back to "completed"
  const st = m.stage_text || '';
  const isDubError = m.status === 'completed' && st.startsWith('Ошибка дубляжа');
  const errBox = document.getElementById('dub-last-error');
  errBox.classList.toggle('hidden', !isDubError);
  errBox.textContent = isDubError ? st : '';

  renderDubResults();
  updateDubStartButton();
  openModal('dub');
}

// Optional dubbing environment (.venv-dub): installed on request from the Dub window ('dub') or
// from Settings → Speech synthesis ('sdub'); both show the same setup state
function renderDubSetup(env, prefix = 'dub') {
  const el = (id) => document.getElementById(`${prefix}-${id}`);
  if (!el('setup-btn')) return;
  const st = env.setup || {};
  state.dubSetup = st;
  state.dubEnvInstalled = !!env.installed;
  if (prefix === 'dub') {
    document.getElementById('dub-env-panel').classList.toggle('hidden', !!env.installed);
    if (env.installed) return;
  }

  const meta = st.outdated && !st.active ? [t('dubSetupOutdated')] : [];
  meta.push(t('dubSetupSize').replace('{gb}', () => st.download_gb ?? 6));
  if (st.free_gb != null) meta.push(t('dubSetupFree').replace('{gb}', () => st.free_gb));
  el('setup-meta').textContent = env.installed && !st.active ? '' : meta.join(' · ');

  const logs = st.logs || [];
  el('setup-progress').classList.toggle('hidden', !st.active && !logs.length);
  el('setup-step').textContent =
    st.active ? (t('dubSetupStep_' + st.step) || '') : (st.error ? t('dubSetupFailed') : (st.done ? t('dubSetupDone') : ''));
  el('setup-pct').textContent = `${st.progress || 0}%`;
  el('setup-bar').style.width = `${st.progress || 0}%`;
  const logsBox = el('setup-logs');
  logsBox.innerHTML = logs.map(l => `<div>${escapeHtml(l)}</div>`).join('');
  logsBox.scrollTop = logsBox.scrollHeight;

  const errBox = el('setup-error');
  errBox.textContent = st.error || '';
  errBox.classList.toggle('hidden', !st.error);

  const btn = el('setup-btn');
  btn.textContent = env.installed ? t('sdubRepairBtn') : (st.error ? t('dubSetupRetry') : t('dubSetupBtn'));
  btn.title = env.installed ? t('tipSdubRepair') : '';
  btn.className = `ui-btn ${env.installed ? 'ui-btn-subtle' : 'ui-btn-primary'} h-7 px-3 text-[11.5px]`;
  btn.classList.toggle('hidden', !!st.active);
  el('setup-cancel-btn').classList.toggle('hidden', !st.active);
  el('setup-logs-btn').classList.toggle('hidden', !logs.length);
}

function toggleDubSetupLogs(prefix = 'dub') {
  document.getElementById(`${prefix}-setup-logs`).classList.toggle('hidden');
}

async function startDubSetup() {
  const st = state.dubSetup || {};
  const question = (state.dubEnvInstalled ? t('sdubRepairConfirm') : t('dubSetupConfirm'))
    .replace('{gb}', () => st.download_gb ?? 6)
    .replace('{dir}', () => st.venv || '.venv-dub');
  if (!await askConfirm(question, false, t(state.dubEnvInstalled ? 'cfReinstall' : 'cfDownloadInstall'))) return;
  let res = null;
  try { res = await fetch('/api/dub/setup', { method: 'POST' }); } catch (e) { console.error(e); }
  const setup = res ? await res.json().catch(() => ({})) : {};
  if (!res || !res.ok) {
    // e.g. an older server process is still running behind this window
    const code = res ? res.status : 0;
    const failed = { installed: false, setup: { ...st, active: false, error: t('dubSetupRequestFailed').replace('{code}', () => code || '—') } };
    renderDubSetup(failed, 'dub');
    renderDubSetup(failed, 'sdub');
    return;
  }
  const env = { installed: false, setup };
  renderDubSetup(env, 'dub');
  renderDubSetup(env, 'sdub');
  if (setup.active) pollDubSetup();
}

async function cancelDubSetup() {
  await fetch('/api/dub/setup/cancel', { method: 'POST' });
}

async function pollDubSetup() {
  if (state.dubSetupPolling) return;
  state.dubSetupPolling = true;
  try {
    for (;;) {
      await new Promise(r => setTimeout(r, 1500));
      const env = await (await fetch('/api/dub/status')).json();
      renderDubSetup(env, 'dub');
      renderDubSetup(env, 'sdub');
      updateDubStartButton();
      if (!env.setup || !env.setup.active) {
        if (env.installed) showToast(t('dubSetupDone'), null, 'success');
        loadDubInfo();
        break;
      }
    }
  } catch (e) {
    console.error(e);
  } finally {
    state.dubSetupPolling = false;
  }
}

// --- Settings → Speech synthesis (dub): environment, weights, disk usage, options ---
// File sizes in the units Windows Explorer uses (1 KB = 1024 bytes), so the numbers match it
function formatBytes(n) {
  if (n == null) return '…';
  if (n >= 2 ** 30) return `${(n / 2 ** 30).toFixed(1)} ${t('unitGB')}`;
  if (n >= 10 * 2 ** 20) return `${Math.round(n / 2 ** 20)} ${t('unitMB')}`;
  if (n >= 2 ** 20) return `${(n / 2 ** 20).toFixed(1)} ${t('unitMB')}`;
  return `${Math.round(n / 1024)} ${t('unitKB')}`;
}

// One weight file of the dub models, from its row
function downloadDubWeight(id) {
  downloadDubWeights([id]);
}

async function loadDubInfo() {
  try {
    const res = await fetch('/api/dub/info');
    if (!res.ok) return;
    renderDubInfo(await readJson(res));
  } catch (e) {
    console.error(e);
  }
}

function renderDubInfo(info) {
  state.dubInfo = info;
  const st = info.setup || {};
  const pill = document.getElementById('sdub-env-pill');
  const [pillText, pillCls] = st.active ? [t('sdubPillInstalling'), 'bg-apple-blue/15 text-apple-blue']
    : info.installed ? [t('sdubPillReady'), 'bg-apple-green/15 text-apple-green']
    : info.venv_exists ? [t('sdubPillBroken'), 'bg-apple-amber/15 text-apple-amber']
    : [t('sdubPillMissing'), 'bg-white/5 text-apple-secondary'];
  pill.textContent = pillText;
  pill.className = `text-[11px] font-mono px-2.5 py-0.5 rounded-full shrink-0 ${pillCls}`;

  const detail = [info.venv];
  if (info.verified) detail.push(info.verified.replace(/^Verified/, t('sdubVerifiedAt')));
  else if (info.venv_exists) detail.push(t('sdubNotVerified'));
  else detail.push(t('sdubNotInstalled'));
  document.getElementById('sdub-env-detail').textContent = detail.join(' · ');
  document.getElementById('sdub-verify-btn').classList.toggle('hidden', !info.venv_exists || !!st.active);
  renderDubSetup(info, 'sdub');

  // Model weights
  const w = info.weights || { items: [], download: {} };
  const dl = w.download || {};
  const busy = !!dl.active || !!info.dub_running;
  document.getElementById('sdub-weights-list').innerHTML = w.items.map(item => {
    const downloading = dl.active && (dl.models || []).includes(item.id);
    let action;
    if (downloading) {
      action = `<span class="ui-btn bg-apple-blue/20 text-apple-blue font-mono animate-pulse">${dl.progress || 1}%</span>`;
    } else if (item.installed || item.legacy) {
      // An old model (Chatterbox before 0.6.0) is only ever deleted
      action = (item.legacy ? `<span class="ui-btn bg-white/5 text-apple-secondary">${escapeHtml(t('sdubWeightsOld'))}</span>`
        : `<span class="ui-btn bg-apple-green/20 text-apple-green">${SVG_ICONS.check}<span>${escapeHtml(t('sdubWeightsReady'))}</span></span>`) + `
        <button data-id="${escapeHtml(item.id)}" data-click="deleteDubWeights" data-click-args='[{"$": "data", "k": "id"}]' ${busy ? 'disabled style="opacity:.4"' : ''}
          title="${escapeHtml(t('tipDeleteModel'))}" class="ui-btn ui-btn-subtle px-2 hover:text-apple-red">${SVG_ICONS.trash}</button>`;
    } else {
      action = `<button data-id="${escapeHtml(item.id)}" data-click="downloadDubWeight" data-click-args='[{"$": "data", "k": "id"}]' ${busy || !info.installed ? 'disabled style="opacity:.4"' : ''}
          title="${escapeHtml(info.installed ? t('tipDownloadModel') : t('sdubNeedEnv'))}" class="ui-btn ui-btn-primary">${SVG_ICONS.download}<span>${escapeHtml(t('downloadBtn'))} (${escapeHtml(formatBytes(item.expected_bytes))})</span></button>`;
    }
    const size = item.size_bytes ? formatBytes(item.size_bytes) : t('sdubNotDownloaded');
    return `<div class="p-3 rounded-xl border bg-apple-sidebar border-white/10 flex items-center justify-between gap-3">
      <div class="min-w-0">
        <div class="flex items-center flex-wrap gap-2">
          <span class="text-xs font-semibold text-white">${escapeHtml(item.name)}</span>
          <span class="text-[11px] font-mono px-1.5 py-0.5 rounded bg-white/5 text-apple-secondary">${escapeHtml(item.license)}</span>
          <span class="text-[11px] text-apple-tertiary">${escapeHtml(size)}</span>
        </div>
        <p class="text-[11.5px] text-apple-secondary mt-1 leading-snug">${escapeHtml(t('sdubWeightDesc_' + item.id))}</p>
      </div>
      <div class="shrink-0 flex items-center gap-1.5">${action}</div>
    </div>`;
  }).join('');
  document.getElementById('sdub-weights-progress').classList.toggle('hidden', !dl.active);
  if (dl.active) {
    document.getElementById('sdub-weights-step').textContent = t('sdubWeightsDownloading');
    document.getElementById('sdub-weights-pct').textContent = `${dl.progress || 0}%`;
    document.getElementById('sdub-weights-bar').style.width = `${dl.progress || 0}%`;
  }
  const err = document.getElementById('sdub-weights-error');
  err.textContent = info.error || dl.error || '';
  err.classList.toggle('hidden', !(info.error || dl.error));

  const d = info.disk || {};
  document.getElementById('sdub-disk').textContent = t('sdubDisk')
    .replace('{env}', () => formatBytes(d.env_bytes))
    .replace('{weights}', () => formatBytes(d.weights_bytes))
    .replace('{outputs}', () => formatBytes(d.outputs_bytes))
    .replace('{free}', () => formatBytes(d.free_bytes));

  // Rubber Band is only offered when this FFmpeg build has the filter
  const rb = document.querySelector('#set-dub-stretch option[value="rubberband"]');
  rb.disabled = !info.rubberband;
  rb.textContent = info.rubberband ? 'Rubber Band' : `Rubber Band — ${t('sdubNoRubberband')}`;
  clearTimeout(state.dubInfoTimer);
  const modalOpen = !document.getElementById('modal-settings').classList.contains('hidden');
  if (dl.active && modalOpen) state.dubInfoTimer = setTimeout(loadDubInfo, 1500);
}

async function downloadDubWeights(ids) {
  const items = ((state.dubInfo && state.dubInfo.weights && state.dubInfo.weights.items) || [])
    .filter(i => !i.installed && !i.legacy && (!ids || ids.includes(i.id)));
  if (!items.length) return;
  const total = items.reduce((a, i) => a + (i.expected_bytes || 0), 0);
  const question = t('sdubDownloadConfirm')
    .replace('{names}', () => items.map(i => i.name).join(', '))
    .replace('{size}', () => formatBytes(total))
    .replace('{dir}', () => state.dubInfo.weights.dir);
  // Audit 6.6: the size is on the button, so it just downloads; it asks only when the disk is short
  const disk = await fetch('/api/disk').then(r => r.json()).catch(() => null);
  const short = !disk || disk.free_bytes < 0 || disk.free_bytes < total * 1.2;
  if (short && !await askConfirm(`${question}\n\n${t('sdubDiskShort').replace('{free}', () => formatBytes(Math.max(0, (disk && disk.free_bytes) || 0)))}`, false, t('cfDownload'))) return;
  const res = await fetch('/api/dub/weights/download', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ models: items.map(i => i.id) }),
  });
  const data = await res.json().catch(() => ({}));
  if (data.error) showToast(data.error);
  loadDubInfo();
}

async function cancelDubWeights() {
  await fetch('/api/dub/weights/cancel', { method: 'POST' });
  loadDubInfo();
}

async function deleteDubWeights(id) {
  const item = ((state.dubInfo && state.dubInfo.weights.items) || []).find(i => i.id === id);
  if (!item || !await askConfirm(t('sdubDeleteConfirm').replace('{name}', () => item.name).replace('{size}', () => formatBytes(item.size_bytes)), true, t('cfDeleteWeights'))) return;
  const res = await fetch(`/api/dub/weights/${encodeURIComponent(id)}`, { method: 'DELETE' });
  const data = await res.json().catch(() => ({}));
  if (data.error) showToast(data.error);
  loadDubInfo();
}

async function verifyDubEnv() {
  const btn = document.getElementById('sdub-verify-btn');
  btn.disabled = true;
  btn.textContent = t('sdubVerifying');
  try {
    const res = await fetch('/api/dub/verify', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    // a working environment is good news: a green notice, not the red one of an error
    if (res.ok && data.ok) showToast(t('sdubVerifyOk'), null, 'success');
    else showError(res.ok ? t('sdubVerifyFailed') : serverText(data.detail));
  } finally {
    btn.disabled = false;
    btn.textContent = t('sdubVerifyBtn');
    loadDubInfo();
  }
}

// "Remove noise" makes room tone pointless (it would add the noise back), so it is disabled then
function syncDubNoiseControls(prefix) {
  const denoise = document.getElementById(prefix === 'set' ? 'set-dub-denoise' : 'dub-denoise');
  const room = document.getElementById(prefix === 'set' ? 'set-dub-roomtone' : 'dub-roomtone');
  if (!denoise || !room) return;
  room.disabled = denoise.checked;
  room.closest('label').style.opacity = denoise.checked ? '0.45' : '';
}

function fillDubSettings(s) {
  const val = (k, d) => (s[k] == null || s[k] === '' ? d : s[k]);
  document.getElementById('set-dub-workers').value = val('dub_tts_workers', 'auto');
  document.getElementById('set-dub-stretch').value = val('dub_stretch', 'atempo');
  const cfg = Number(val('dub_voice_cfg', '2'));
  document.getElementById('set-dub-cfg').value = cfg;
  document.getElementById('set-dub-cfg-val').textContent = cfg.toFixed(2);
  document.getElementById('set-dub-denoise').checked = val('dub_denoise', 'false') === 'true';
  document.getElementById('set-dub-roomtone').checked = val('dub_room_tone', 'true') === 'true';
  syncDubNoiseControls('set');
}

function dubSettingsPayload() {
  return {
    dub_tts_workers: document.getElementById('set-dub-workers').value,
    dub_stretch: document.getElementById('set-dub-stretch').value,
    dub_voice_cfg: String(document.getElementById('set-dub-cfg').value),
    dub_denoise: String(document.getElementById('set-dub-denoise').checked),
    dub_room_tone: String(document.getElementById('set-dub-roomtone').checked),
  };
}

function updateDubStartButton() {
  const m = state.activeMeeting;
  const ok = !!m && m.status === 'completed' && state.dubEnvInstalled && document.getElementById('dub-consent').checked;
  const btn = document.getElementById('dub-start-btn');
  btn.disabled = !ok;
  btn.style.opacity = ok ? '' : '0.4';
  btn.style.cursor = ok ? '' : 'not-allowed';
}

function renderDubResults() {
  const m = state.activeMeeting;
  const box = document.getElementById('dub-results');
  const dubs = (m && m.dubs) || [];
  if (!dubs.length) {
    box.innerHTML = `<div class="text-[11.5px] text-apple-tertiary">${escapeHtml(t('dubNone'))}</div>`;
    return;
  }
  box.innerHTML = dubs.map(d => {
    const name = String(d.path || '').split(/[\\/]/).pop();
    const isVideo = /\.(mp4|mkv)$/i.test(name);
    const lang = encodeURIComponent(d.lang);
    const src = `/api/meetings/${m.id}/dub/${lang}/file`;
    const s = d.stats || {};
    const meta = [d.created_at, s.units ? `${s.units} ${t('dubPhrases')}` : '', s.elapsed_sec ? `${Math.round(s.elapsed_sec)} ${t('dubSec')}` : '',
      s.denoise ? t('dubMetaDenoised') : (s.room_tone_db != null ? t('dubMetaRoomTone') : '')]
      .filter(Boolean).join(' · ');
    return `<div class="rounded-lg bg-white/[0.03] border apple-border p-2.5 space-y-2">
      <div class="flex items-center justify-between gap-2">
        <div class="min-w-0">
          <div class="text-xs font-semibold text-white">${escapeHtml(dubLangName(d.lang))} · <span class="text-apple-amber">AI dub</span></div>
          <div class="text-[11px] text-apple-secondary truncate" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
          <div class="text-[11px] text-apple-tertiary">${escapeHtml(meta)}</div>
        </div>
        <button data-click="revealDub" data-click-args='[${jsArg(lang)}]' class="ui-btn ui-btn-subtle h-6 px-2 text-[11.5px] shrink-0">${escapeHtml(t('dubReveal'))}</button>
      </div>
      ${isVideo
        ? `<video controls preload="none" class="w-full rounded-md bg-black max-h-56" src="${src}"></video>`
        : `<audio controls preload="none" class="w-full" src="${src}"></audio>`}
    </div>`;
  }).join('');
}

async function startDub() {
  const m = state.activeMeeting;
  if (!m) return;
  // The noise options are remembered as settings (also editable in Settings → Speech synthesis)
  const noise = {
    dub_denoise: String(document.getElementById('dub-denoise').checked),
    dub_room_tone: String(document.getElementById('dub-roomtone').checked),
  };
  try {
    await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: noise }) });
    if (state.system && state.system.settings) Object.assign(state.system.settings, noise);
  } catch (e) { console.error(e); }
  const res = await fetch(`/api/meetings/${m.id}/dub`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target_lang: document.getElementById('dub-lang').value, consent: document.getElementById('dub-consent').checked }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showError(data.detail);
    return;
  }
  closeModal('dub');
  const pending = state.pendingDubExport;
  state.pendingDubExport = null;
  if (pending) {
    // The export that asked for this dub is saved when the dub is ready, in the language the window
    // ended with (it may have been changed there)
    try {
      const r = await fetch(`/api/meetings/${m.id}/export-request`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...pending, lang: document.getElementById('dub-lang').value }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.status === 'queued') exportQueuedToast('dub', d.folder); else showToast(t('dubQueued'));
    } catch (e) {
      showToast(t('dubQueued'));
    }
  } else {
    showToast(t('dubQueued'));
  }
  await loadMeetingsList();
}

async function revealDub(lang) {
  const m = state.activeMeeting;
  if (!m) return;
  const res = await fetch(`/api/meetings/${m.id}/dub/${lang}/reveal`, { method: 'POST' });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    showError(data.detail);
  }
}

// --- Translate text ---
const VIDEO_EXT_RE = /\.(mp4|m4v|mov|mkv|webm|avi)$/i;

// Languages for text and live translation (app/translation.py TEXT_LANGUAGES), loaded once
const TEXT_LANG_FALLBACK = ['ar', 'bg', 'cs', 'da', 'de', 'el', 'en', 'es', 'et', 'fa', 'fi', 'fr', 'he', 'hi', 'hu',
  'hy', 'id', 'it', 'ja', 'ka', 'kk', 'ko', 'lt', 'lv', 'ms', 'nl', 'no', 'pl', 'pt', 'ro', 'ru', 'sk', 'sr', 'sr-latn',
  'sv', 'sw', 'th', 'tr', 'uk', 'uz', 'vi', 'zh'];
let _textLangs = null;

async function textLanguages() {
  if (_textLangs) return _textLangs;
  try {
    const r = await fetch('/api/translate/languages');
    if (r.ok) _textLangs = (await r.json()).languages;
  } catch (e) {}
  return _textLangs || TEXT_LANG_FALLBACK;
}

function textLangOptions(codes, excludeScripts) {
  return codes.filter(c => !(excludeScripts && c.includes('-')))
    .map(c => ({ c, n: langName(c) }))
    .sort((a, b) => a.n.localeCompare(b.n))
    .map(({ c, n }) => `<option value="${c}">${escapeHtml(n)}</option>`).join('');
}

function langName(code) {
  // Serbian is written in two scripts: say which one
  if (code === 'sr') code = 'sr-Cyrl';
  if (code === 'sr-latn') code = 'sr-Latn';
  // Without ICU data for a language the browser returns the code itself: then the dub list's own names
  const own = () => ((I18N[state.uiLang] || I18N.ru).dubLangNames || {})[code] || String(code).toUpperCase();
  try {
    const n = new Intl.DisplayNames([state.uiLang], { type: 'language' }).of(code);
    return n && n.toLowerCase() !== String(code).toLowerCase() ? n.charAt(0).toUpperCase() + n.slice(1) : own();
  } catch (e) {
    return own();
  }
}

function meetingTranslations(m) {
  return (m && m.translations) || {};
}

async function openTranslateModal() {
  const m = state.activeMeeting;
  if (!m) return;
  // Show the window at once; languages and models are filled in when the server answers
  renderTranslateResults();
  renderSubsControls();
  openModal('translate');
  let langs = [];
  let ollama = { running: false, models: [], active_model: '' };
  try {
    const [l, o] = await Promise.all([fetch('/api/translate/languages'), fetch('/api/ollama/status')]);
    langs = (await l.json()).languages || [];
    ollama = await o.json();
  } catch (e) { console.error(e); }

  const srcLang = m.language || '';
  const have = Object.keys(meetingTranslations(m));
  const preferred = srcLang === 'en' ? 'ru' : 'en';
  document.getElementById('translate-lang').innerHTML = langs
    .filter(c => c !== srcLang)
    .map(c => ({ c, n: langName(c) }))
    .sort((a, b) => (a.c === preferred ? -1 : b.c === preferred ? 1 : a.n.localeCompare(b.n)))
    .map(({ c, n }) => `<option value="${c}">${escapeHtml(n)} (${c.toUpperCase()})${have.includes(c) ? ' ✓' : ''}</option>`).join('');

  // the models that write text: not the search model, not a caption translator (Hy-MT)
  const models = ollama.chat_models || ollama.models || [];
  const active = (state.system && state.system.settings && state.system.settings.ollama_model) || ollama.active_model || '';
  document.getElementById('translate-model').innerHTML = models.length
    ? models.map(x => `<option value="${escapeHtml(x)}" ${x === active ? 'selected' : ''}>${escapeHtml(x)}</option>`).join('')
    : `<option value="">${escapeHtml(active || '—')}</option>`;
  // Ollama is started on demand by the job, so a stopped Ollama is only a hint, not a blocker
  document.getElementById('translate-no-ollama').classList.toggle('hidden', !!(ollama.running && models.length));

  const st = m.stage_text || '';
  const isErr = m.status === 'completed' && st.startsWith('Ошибка (перевод)');
  const errBox = document.getElementById('translate-last-error');
  errBox.classList.toggle('hidden', !isErr);
  errBox.textContent = isErr ? st : '';

  const ok = m.status === 'completed' && (m.segments || []).length > 0;
  const btn = document.getElementById('translate-start-btn');
  btn.disabled = !ok;
  btn.style.opacity = ok ? '' : '0.4';

}

function renderTranslateResults() {
  const m = state.activeMeeting;
  const box = document.getElementById('translate-results');
  const trs = meetingTranslations(m);
  const langs = Object.keys(trs);
  if (!langs.length) {
    box.innerHTML = `<div class="text-[11.5px] text-apple-tertiary">${escapeHtml(t('translateNone'))}</div>`;
    return;
  }
  box.innerHTML = langs.map(lang => {
    const r = trs[lang];
    const outdated = (r.stale || 0) + (r.missing || 0);
    const meta = [`${r.translated}/${r.count} ${t('translateSegments')}`, r.model, r.updated_at].filter(Boolean).join(' · ');
    return `<div class="rounded-lg bg-white/[0.03] border apple-border p-2.5 space-y-1.5">
      <div class="flex items-center justify-between gap-2">
        <div class="min-w-0">
          <div class="text-xs font-semibold text-white">${escapeHtml(langName(lang))} (${escapeHtml(lang.toUpperCase())})</div>
          <div class="text-[11px] text-apple-tertiary truncate">${escapeHtml(meta)}</div>
          ${outdated ? `<div class="text-[11px] text-apple-amber">${escapeHtml(t('translateOutdated').replace('{stale}', () => r.stale || 0).replace('{missing}', () => r.missing || 0))}</div>` : ''}
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button data-click="showTranslation" data-click-args='[${jsArg(lang)}]' class="ui-btn ui-btn-subtle h-6 px-2 text-[11.5px]">${escapeHtml(t('translateShow'))}</button>
          ${outdated ? `<button data-click="startTranslation" data-click-args='[true, ${jsArg(lang)}]' class="ui-btn ui-btn-primary h-6 px-2 text-[11.5px]" title="${escapeHtml(t('tipTranslateUpdate'))}">${escapeHtml(t('translateUpdate'))}</button>` : ''}
          <button data-click="startTranslation" data-click-args='[false, ${jsArg(lang)}]' class="ui-btn ui-btn-subtle h-6 px-2 text-[11.5px]" title="${escapeHtml(t('tipTranslateRedo'))}">${escapeHtml(t('translateRedo'))}</button>
          <button data-click="deleteTranslation" data-click-args='[${jsArg(lang)}]' class="ui-btn ui-btn-subtle h-6 px-1.5 text-[11.5px] hover:text-apple-red" title="${escapeHtml(t('tipTranslateDelete'))}">${SVG_ICONS.trash}</button>
        </div>
      </div>
    </div>`;
  }).join('');
}

function renderSubsControls() {
  const m = state.activeMeeting;
  const langs = Object.keys(meetingTranslations(m));
  const sel = document.getElementById('subs-lang');
  const prev = sel.value;
  sel.innerHTML = langs.map(c => `<option value="${c}">${escapeHtml(t('subsLangTranslation').replace('{lang}', () => langName(c)))}</option>`).join('')
    + `<option value="">${escapeHtml(t('subsLangOriginal'))}</option>`;
  if (prev && [...sel.options].some(o => o.value === prev)) sel.value = prev;
  updateSubsControls();
}

function updateSubsControls() {
  const m = state.activeMeeting;
  const isVideo = !!m && VIDEO_EXT_RE.test(m.filename || m.media_path || '');
  const lang = document.getElementById('subs-lang').value;
  const variant = document.getElementById('subs-variant');
  variant.disabled = !lang;
  variant.style.opacity = lang ? '' : '0.4';
  for (const id of ['subs-soft-btn', 'subs-burn-btn']) {
    const b = document.getElementById(id);
    b.disabled = !isVideo;
    b.style.opacity = isVideo ? '' : '0.4';
  }
  document.getElementById('subs-no-video').classList.toggle('hidden', isVideo);
}

async function startTranslation(onlyChanged, lang) {
  const m = state.activeMeeting;
  if (!m) return;
  const target = lang || document.getElementById('translate-lang').value;
  const res = await fetch(`/api/meetings/${m.id}/translate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target_lang: target, model: document.getElementById('translate-model').value || null, only_changed: !!onlyChanged }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showError(data.detail);
    return;
  }
  state.txLang = target;
  closeModal('translate');
  showToast(t('translateQueued'));
  await loadMeetingsList();
}

// Audit 6.1. A translation goes at once and «Отменить» brings it back for 7 s; the server forgets it
// only after that (or when the window closes)
function removeTranslationWithUndo(lang) {
  const m = state.activeMeeting;
  if (!m || !meetingTranslations(m)[lang]) return;
  const kept = meetingTranslations(m)[lang];
  const wasView = state.txView, wasLang = state.txLang;
  const redraw = () => {
    if (!state.activeMeeting || state.activeMeeting.id !== m.id) return;
    renderTranslateResults();
    renderSubsControls();
    renderTranslationControls();
    renderTranscript();
  };
  deleteWithUndo({
    message: t('translationDeletedToast').replace('{lang}', () => langName(lang)),
    hide: () => {
      const rest = { ...meetingTranslations(m) };
      delete rest[lang];
      m.translations = rest;
      if (state.txLang === lang) state.txView = 'orig';
      redraw();
    },
    restore: () => {
      m.translations = { ...meetingTranslations(m), [lang]: kept };
      state.txView = wasView;
      state.txLang = wasLang;
      redraw();
    },
    commit: async (keepalive) => {
      const res = await fetch(`/api/meetings/${m.id}/translations/${encodeURIComponent(lang)}`, { method: 'DELETE', keepalive });
      if (res.ok && !keepalive && state.activeMeeting && state.activeMeeting.id === m.id) {
        const data = await res.json().catch(() => null);
        if (data) { state.activeMeeting = data; redraw(); }
      }
      return res.ok;
    },
  });
}

function deleteTranslation(lang) {
  removeTranslationWithUndo(lang);
}

function showTranslation(lang) {
  state.txLang = lang;
  closeModal('translate');
  switchWorkspaceTab('transcript');
  setTranscriptView(state.txView === 'orig' ? 'both' : state.txView);
}

async function makeSubtitles(mode) {
  const m = state.activeMeeting;
  if (!m) return;
  const lang = document.getElementById('subs-lang').value;
  const variant = lang ? document.getElementById('subs-variant').value : 'translated';
  if (mode === 'srt') {
    if (!lang) { await exportMeetingById(m.id, 'srt'); return; }
    await exportMeetingById(m.id, 'srt', { lang, variant });
    return;
  }
  const done = await requestVideoSubtitles(lang, variant, mode, document.getElementById('subs-ask-path').checked);
  if (done) closeModal('translate');
}

// A copy of the video with subtitles: "soft" adds a subtitle track at once, "burn" re-encodes in the queue
async function requestVideoSubtitles(lang, variant, mode, askPath) {
  const m = state.activeMeeting;
  if (!m) return false;
  if (mode === 'burn' && !await askConfirm(t('subsBurnConfirm'), false, t('cfBurnSubs'))) return false;
  showToast(mode === 'soft' ? t('subsSoftWorking') : t('subsBurnWorking'));
  const res = await fetch(`/api/meetings/${m.id}/subtitles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lang: lang || null, variant, mode, ask_path: !!askPath }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showError(data.detail);
    return false;
  }
  if (data.cancelled) return false;
  if (data.queued) {
    showToast(t('subsBurnQueued').replace('{name}', () => data.filename));
    await loadMeetingsList();
    return true;
  }
  showToast(`${t('exportSavedTo')} ${data.filename}`, { label: t('dubReveal'), onClick: () => revealPath(data.path) });
  return true;
}

// The translation icon of the studio's chip («Перевод» of the captions): on the quick buttons of the transcript too,
// so «EN» reads as a translation, not as the language of the program (found in the audit)
const TX_TR_IC = '<svg class="quick-lang-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m10.5 21 5.25-11.25L21 21m-9-3h7.5M3 5.621a48.474 48.474 0 0 1 6-.371m0 0c1.12 0 2.233.038 3.334.114M9 5.25V3m3.334 2.364C11.176 10.658 7.69 15.08 3 17.502m9.334-12.138c.896.061 1.785.147 2.666.257m-4.589 8.495a18.023 18.023 0 0 1-3.827-5.802"/></svg>';

// Transcript view: original / translation / both
function renderTxQuickLangs() {
  const m = state.activeMeeting;
  const box = document.getElementById('tx-quick-langs');
  if (!box) return;
  if (!m || !(m.segments || []).length) { box.innerHTML = ''; return; }
  const have = meetingTranslations(m);
  const src = String(m.language || '').slice(0, 2);
  const showing = state.txView && state.txView !== 'orig' ? state.txLang : null;
  box.innerHTML = quickLangs().filter(c => c !== src).map(c => {
    const ready = !!have[c];
    const on = ready && showing === c;
    return `<button ${on ? pageCall('click', 'setTranscriptView', ['orig']) : pageCall('click', 'quickTranslate', [c])}
      title="${escapeHtml(on ? t('subsLangOriginal') : ready ? t('translateQuickShow').replace('{lang}', () => langName(c)) : t('translateQuickMake').replace('{lang}', () => langName(c)))}"
      class="quick-lang quick-lang-tr ${on ? 'on' : ''}">${TX_TR_IC}${ready && !on ? '✓ ' : ''}${escapeHtml(langCode(c))}</button>`;
  }).join('');
}

function renderTranslationControls() {
  renderTxQuickLangs();
  const m = state.activeMeeting;
  const langs = Object.keys(meetingTranslations(m));
  // Always offered for finished recordings: the language list also starts a new translation
  const canTranslate = !!m && m.status === 'completed' && (m.segments || []).length > 0;
  const hasText = !!m && (m.segments || []).length > 0;
  document.getElementById('tx-view-controls').classList.toggle('hidden', !hasText && !langs.length);
  if (langs.length && !langs.includes(state.txLang)) state.txLang = langs[0];
  if (!langs.length && state.txView && state.txView !== 'orig') state.txView = 'orig';
  const view = state.txView || 'orig';
  const src = ((m && m.language) || '').toUpperCase();
  const tr = (state.txLang || '').toUpperCase();
  document.getElementById('tx-view-label').textContent =
    view === 'tr' ? tr : view === 'both' ? `${src || t('txViewOrig')} + ${tr}` : t('txViewOrig');
  document.getElementById('tx-view-btn').className = `ui-btn ${view === 'orig' ? 'ui-btn-subtle' : 'ui-btn-active'}`;

  const item = (args, mark, label) =>
    `<button ${pageCall('click', args[0], args.slice(1))} class="macos-menu-item gap-2" style="justify-content:flex-start">`
    + `<span class="w-3 shrink-0 text-center">${mark}</span><span class="truncate">${escapeHtml(label)}</span></button>`;
  const sep = '<div class="h-px bg-white/10 my-1"></div>';
  let html = item(['setTxViewChoice', 'orig'], view === 'orig' ? '✓' : '', src ? `${t('txViewOrig')} (${src})` : t('txViewOrig'));
  for (const c of langs) {
    const on = c === state.txLang;
    html += sep;
    html += item(['setTxViewChoice', 'tr', c], view === 'tr' && on ? '✓' : '', `${t('txViewTr')}: ${langName(c)}`);
    html += item(['setTxViewChoice', 'both', c], view === 'both' && on ? '✓' : '', `${t('txViewBothWith')} ${langName(c)}`);
  }
  if (canTranslate) html += sep + item(['setTxViewChoice', '__new'], '＋', t('txTranslateNew').replace(/^＋\s*/, ''));
  // Clearing: one translation, or everything the processing made
  if (langs.length) html += sep + langs.map(c => item(['deleteTranslationFromMenu', c], '✕', `${t('txDeleteTr')}: ${langName(c)}`)).join('');
  // How the text is shown (they were two buttons of the bar that did not show they were on or off)
  const f = typeof rp !== 'undefined' && rp.fillers;
  const fillers = state.noFillers && f && f.count ? `${t('rdPlyrNoFillers')} · ${t('rdPlyrHiddenN').replace('{n}', () => f.count)}` : t('rdPlyrNoFillers');
  if (hasText) {
    html += sep + item(['txViewToggle', 'fillers'], state.noFillers ? '✓' : '', fillers)
      + item(['txViewToggle', 'scroll'], state.autoScroll !== false ? '✓' : '', t('txAutoScroll'));
  }
  document.getElementById('tx-view-menu').innerHTML = html;
  renderExportTranslatedMenu();
}

// From the "Text language" menu of the transcript (deleteTranslation above is the Translate window's)
function deleteTranslationFromMenu(lang) {
  hideTxViewMenu();
  removeTranslationWithUndo(lang);
}


async function deleteActiveDub() {
  const m = state.activeMeeting;
  const lang = state.audioTrack;
  if (!m || !lang || lang === 'orig') return;
  if (!(await confirmDialog(t('dubDeleteTitle').replace('{lang}', () => lang.toUpperCase()), t('dubDeleteText'), t('dubDelete')))) return;
  const res = await fetch(`/api/meetings/${m.id}/dubs/${encodeURIComponent(lang)}`, { method: 'DELETE' });
  if (!res.ok) { showError((await readJson(res)).detail); return; }
  setAudioTrack('orig');
  await selectMeeting(m.id, true);
}

function toggleTxViewMenu(e) {
  e.stopPropagation();
  hideContextMenu();
  hideTranslateMenu();
  document.getElementById('export-menu')?.classList.add('hidden');
  document.getElementById('tx-view-menu').classList.toggle('hidden');
}

function txViewToggle(which) {
  hideTxViewMenu();
  if (which === 'fillers') rpToggleNoFillers(); else toggleAutoScroll();
  renderTranslationControls();
}

function hideTxViewMenu() {
  document.getElementById('tx-view-menu')?.classList.add('hidden');
}

function setTxViewChoice(view, lang) {
  hideTxViewMenu();
  if (view === '__new') {
    openTranslateModal();
    return;
  }
  if (lang) state.txLang = lang;
  setTranscriptView(view);
}

function setTranscriptView(view) {
  state.txView = view;
  try { localStorage.setItem('verbaliox_tx_view', view); } catch (e) {}
  renderTranslationControls();
  renderTranscript();
  updateTheatreCaption(document.getElementById('media-player').currentTime || 0, true);
}

// Translation of a segment for the current view, or null in "original" view
function activeSegmentTranslation(seg) {
  if (!state.txView || state.txView === 'orig') return null;
  const tr = meetingTranslations(state.activeMeeting)[state.txLang];
  if (!tr) return null;
  return tr.segments[String(seg.id)] || { text: '', stale: false, missing: true };
}

function renderExportTranslatedMenu() {
  renderDubExportMenu();
}

async function cancelActiveProcessing() {
  if (!state.activeMeeting) return;
  await cancelProcessing(state.activeMeeting.id);
}

async function cancelProcessing(id) {
  const res = await fetch(`/api/meetings/${id}/cancel`, { method: 'POST' });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    showError(data.detail);
    return;
  }
  // its last job cancelled: the queue ends without «Готово»
  const left = (state.queue || []).filter(q => q.id !== id);
  if (!left.length && typeof queueCancelled === 'function') queueCancelled();
  showToast(t('uiCancelling'));
  await loadMeetingsList();
}

async function saveMeetingTitle() {
  if (!state.activeMeeting) return;
  const newTitle = document.getElementById('meeting-title-input').value.trim();
  if (!newTitle || newTitle === state.activeMeeting.title) return;
  const m = state.activeMeeting;
  const res = await fetch(`/api/meetings/${m.id}/title`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: newTitle })
  }).catch(() => null);
  // refused: said, and the title shown is the one kept (it took the new one whatever the answer: audit)
  if (!res || !res.ok) {
    showError(res ? errorText(await readJson(res), res) : t('errorGeneric'));
    if (state.activeMeeting === m) document.getElementById('meeting-title-input').value = m.title || '';
    return;
  }
  m.title = newTitle;
  await loadMeetingsList();
}

// Inline Speaker Pills Bar inside Transcript Sub-Toolbar
function renderSpeakerPillsBar() {
  const container = document.getElementById('speaker-pills-container');
  const speakers = (state.activeMeeting && state.activeMeeting.speakers) || {};
  const keys = Object.keys(speakers);

  if (keys.length === 0) {
    container.innerHTML = '';
    fitTranscriptToolbar();
    return;
  }

  // Compact: a speaker icon for "everyone" and a numbered circle in each speaker's colour; the
  // name is in the tooltip, right-click plays a sample of the voice
  const allActive = !state.speakerFilter;
  let html = `<button data-click="filterBySpeaker" data-click-args='[null]' title="${escapeHtml(t('tipFilterAllSpeakers'))}"
      class="spk-chip ${allActive ? 'spk-chip-on' : ''}">${ICON_SPEAKERS}</button>`;
  html += keys.map((spkId, i) => {
    const s = speakers[spkId];
    const active = state.speakerFilter === spkId;
    const named = !/^(Участник|Speaker|SPEAKER)[ _]?\d+$/i.test(s.name || '');
    const label = named ? (s.name || '?').trim().slice(0, 1).toUpperCase() : String(i + 1);
    return `<button data-click="filterBySpeaker" data-click-args='[${jsArg(spkId)}]' data-contextmenu="openSpeakerChipMenu" data-contextmenu-args='[{"$": "event"}, ${jsArg(spkId)}]'
      title="${escapeHtml(`${s.name}\n${t('tipFilterSpeaker')} · ${t('tipSpeakerChipVoice')}`)}"
      class="spk-chip ${active ? 'spk-chip-on' : ''}" style="--spk:${escapeHtml(s.color)}">${escapeHtml(label)}</button>`;
  }).join('');

  container.innerHTML = html;
  fitTranscriptToolbar();
}

// The tools on the right keep only their icons (their titles explain them) when the speaker
// circles would not fit on one line beside them; a ResizeObserver repeats the check when the
// window, the sidebar or a button's label changes
let txToolbarObserver = null;
function fitTranscriptToolbar() {
  const bar = document.querySelector('#wview-transcript .tx-toolbar');
  const pills = document.getElementById('speaker-pills-container');
  if (!bar || !pills) return;
  if (!txToolbarObserver && window.ResizeObserver) {
    txToolbarObserver = new ResizeObserver(() => fitTranscriptToolbar());
    [bar.parentElement, document.getElementById('tx-tools'), pills].forEach(el => el && txToolbarObserver.observe(el));
  }
  bar.classList.remove('tx-compact');
  // the bar wraps as a whole (the speakers stay in one row): the labels go first, before a second line
  const tools = document.getElementById('tx-tools');
  // (in «Основное» the speakers are not shown: nothing to wrap beside)
  const wrapped = tools && pills.offsetParent && Math.abs(tools.getBoundingClientRect().top - pills.getBoundingClientRect().top) > 4;
  const crowded = pills.children.length && (pills.scrollWidth > pills.clientWidth + 1 || pills.offsetHeight > 34);
  if (wrapped || crowded || bar.scrollWidth > bar.clientWidth + 1) bar.classList.add('tx-compact');
}

// The speakers tab (cards, how the talk went): people.js, renderSpeakersPanel and renderTalkAnalytics

async function dismissVoiceSuggestion(speakerId) {
  const m = state.activeMeeting;
  const s = (m.speakers || {})[speakerId];
  if (!s) return;
  const res = await fetch(`/api/meetings/${m.id}/speakers`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ speaker_id: speakerId, name: s.name, dismiss_suggestion: true }),
  });
  if (res.ok) { state.activeMeeting = await readJson(res); renderSpeakersPanel(); }
}

function previewSpeakerVoice(startSec, endSec) {
  const player = document.getElementById('media-player');
  if (!player) return;
  clearTimeout(state.voicePreviewTimer);
  player.currentTime = startSec;
  player.play();
  const durationMs = Math.max(2500, Math.min(6000, (endSec - startSec) * 1000));
  state.voicePreviewTimer = setTimeout(() => player.pause(), durationMs);
}

// «Показать все реплики»: the speaker filter and the search both cleared
function showAllTxLines() {
  state.speakerFilter = null;
  document.getElementById('transcript-search').value = '';
  renderSpeakerPillsBar();
  renderTranscript();
}

function filterBySpeaker(spkId) {
  state.speakerFilter = (state.speakerFilter === spkId) ? null : spkId;
  renderSpeakerPillsBar();
  renderTranscript();
}

// Right click on a speaker circle: rename, hear the voice, show only their lines
function openSpeakerChipMenu(e, spkId) {
  e.preventDefault();
  e.stopPropagation();
  const s = ((state.activeMeeting && state.activeMeeting.speakers) || {})[spkId];
  if (!s) return;
  openTextMenuAt([
    { label: t('spkRename'), run: () => renameSpeakerPrompt(spkId) },
    { label: t('listenBtn'), run: () => previewSpeakerVoice(Number(s.sample_start) || 0, Number(s.sample_end) || 5) },
    { label: state.speakerFilter === spkId ? t('spkShowAll') : t('spkShowOnly'), run: () => filterBySpeaker(state.speakerFilter === spkId ? null : spkId) },
  ], e.clientX, e.clientY);
}

// The speaker's name in every line, the speakers tab and exports (one name per speaker of a recording)
async function renameSpeakerPrompt(spkId) {
  if (spOfferNamesList()) return;  // recognized now: the voices are split at its end, the names are listed meanwhile
  const m = state.activeMeeting;
  const s = ((m && m.speakers) || {})[spkId];
  if (!s) return;
  // in place at the first shown line of this speaker, as from the line itself
  const seg = (m.segments || []).find(x => x.speaker === spkId && document.getElementById(`seg-${x.id}`));
  if (seg) {
    document.getElementById(`seg-${Number(seg.id) || 0}`).scrollIntoView({ block: 'center' });
    startInlineSpeakerRename(seg.id);
    return;
  }
  const name = await askText(t('spkRenameLabel').replace('{name}', () => s.name || spkId), s.name || '');
  if (name === null || !name.trim() || name.trim() === s.name) return;
  await renameSpeaker(spkId, name);
}

// One rename for every place a speaker is renamed: the new name in this recording, then — when the
// old name still speaks in other recordings — «the same person?»: yes makes the old name a variant
// of the new one in «Все люди» (one row, its recordings and tasks together); the toast undoes it here
async function renameSpeaker(spkId, value) {
  const m = state.activeMeeting;
  const s = ((m && m.speakers) || {})[spkId];
  const name = String(value || '').trim();
  if (!s || !name || name === s.name) return;
  const old = s.name || spkId;
  await updateSpeaker(spkId, name, null);
  const now = state.activeMeeting;  // updateSpeaker puts the saved recording in its place
  if (!now || now.id !== m.id || ((now.speakers || {})[spkId] || {}).name !== name) return;
  const elsewhere = await fetch('/api/people/directory').then(r => r.ok ? r.json() : []).catch(() => [])
    .then(list => list.find(p => p.name.toLowerCase() === old.toLowerCase() && p.recordings > 0));
  if (elsewhere && old.toLowerCase() !== name.toLowerCase()) {
    const same = await confirmDialog(t('spSameTitle').replace('{old}', () => old),
      t('spSameText').replaceAll('{old}', () => old).replace('{name}', () => name).replace('{n}', () => String(elsewhere.recordings)),
      t('spSameYes'), false, { cancel: t('spSameNo') });
    if (same) {
      const res = await fetch('/api/people/merge', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ names: [name, old] }) });
      if (!res.ok) showToast(errorText(await readJson(res), res));
      if (typeof spCtx !== 'undefined') spCtx.data = null;
    }
  }
  showToast(t('spRenamed').replace('{name}', () => name), { label: t('spUndo'), onClick: () => updateSpeaker(spkId, old, null) });
}

async function updateSpeaker(speakerId, newName, newColor) {
  if (!state.activeMeeting || spOfferNamesList()) return;
  const current = state.activeMeeting.speakers[speakerId] || {};
  const nameToSave = newName !== null ? newName.trim() : current.name;
  const colorToSave = newColor !== null ? newColor : current.color;

  const res = await fetch(`/api/meetings/${state.activeMeeting.id}/speakers`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      speaker_id: speakerId,
      name: nameToSave || speakerId,
      color: colorToSave
    })
  });
  const data = await readJson(res);
  // the recognition began meanwhile (app/main._ensure_not_transcribing): the list of names instead
  if (res.status === 409 && /^Запись распознаётся/.test(String(data.detail || '')) && state.activeMeeting) {
    state.activeMeeting.transcribing = true;
    spOfferNamesList();
    return;
  }
  if (!res.ok) { showToast(errorText(data, res)); renderSpeakersPanel(); return; }
  state.activeMeeting = data;
  renderSpeakerPillsBar();
  renderSpeakersPanel();
  renderTranscript();
  renderAnalysisNames();
}

// The analysis names the speakers by reference (app/speaker_refs): the server sends their current names,
// so the open analysis is drawn again after a rename or a merge
function renderAnalysisNames() {
  if (typeof renderSummaryPanel === 'function') renderSummaryPanel();
  if (typeof renderChaptersBar === 'function' && document.getElementById('chapters-bar')) renderChaptersBar();
}

// --- Transcript rendering with lazy blocks ---
// Long recordings have thousands of segments and tens of thousands of word spans. The transcript
// is split into blocks of TX_CHUNK segments; a block gets its DOM only while it is near the
// visible area (IntersectionObserver) and is replaced by an empty box of the same height when it
// scrolls far away. Short transcripts are rendered in one go.
const TX_CHUNK = 40;
const TX_EAGER_LIMIT = 150;
const TX_PARA_PAUSE = 3;   // s of silence that start a new paragraph in one person's block
const TX_PARA_LONG = 45;   // s a paragraph runs before the next phrase starts a new one
const tx = { items: [], query: '', speakers: {}, observer: null };

// A line being edited stays open, with what was typed, when the transcript is drawn again for another
// reason (a status change of the recording, new lines, a speaker renamed): it was wiped with the typing.
// It closes on «Отмена», Esc, a save, or when another recording is opened.
function renderTranscript() {
  const area = state._closeEdit ? null : document.querySelector('textarea[id^="seg-edit-area-"]');
  // an editor whose line a search hid in the last drawing: still open, drawn again when it is shown
  const hidden = state._closeEdit ? null : state._editHidden;
  state._closeEdit = false;
  state._editHidden = null;
  const m = state.activeMeeting;
  const ed = state._editFor;
  const segId = area ? Number(area.id.slice('seg-edit-area-'.length)) : hidden ? hidden.segId : null;
  const seg = m && segId != null ? (m.segments || []).find(x => x.id === segId) : null;
  // kept only over the same line of the same text: another version shown, or the line changed under it
  // (a transcription, a merge), and the typing would be saved over a different line
  const keep = segId != null && ed && m && ed.id === m.id && ed.model === (m.transcript_model || '') && seg && seg.text === ed.text
    ? (area ? { segId, value: area.value, a: area.selectionStart, b: area.selectionEnd, focused: document.activeElement === area }
      : { ...hidden, focused: false })
    : null;
  renderTranscriptNow();
  if (!keep) return;
  openInlineSegmentEditor(keep.segId, keep.focused);  // focus stays where it is (the search box being typed in)
  const again = document.getElementById(`seg-edit-area-${keep.segId}`);
  if (!again) { state._editHidden = keep; return; }
  again.value = keep.value;
  if (keep.focused) again.setSelectionRange(keep.a, keep.b);
}

function closeSegmentEdit() {
  state._closeEdit = true;
  renderTranscript();
}

// --- «Основное» (ui_level basic): the summary above the text and «Кто это?» at an unnamed voice ---
function txBasic() { return document.documentElement.dataset.uiLevel === 'basic'; }

// The summary of the recording above its text: the short summary, or the protocol when there is none; hidden
// without an analysis (the card is .ui-basic-only, «Всё» shows it on «Анализ» alone)
function renderTxSum() {
  const box = document.getElementById('tx-sum');
  const m = state.activeMeeting;
  if (!box) return;
  const sums = (m && m.summaries) || {};
  const md = String(sums.tldr || sums.protocol || '').trim();
  box.classList.toggle('hidden', !md);
  const body = document.getElementById('tx-sum-body');
  if (!md) { body.innerHTML = ''; body.dataset.md = ''; return; }
  if (body.dataset.md === `${m.id}:${md}`) return;
  body.dataset.md = `${m.id}:${md}`;
  renderMarkdownWithTimestamps(body, md, m.duration);
}

// «Копировать итоги»: the whole summary of «Анализ» (the short one, the protocol, the chapters), as its own button does
function txSumCopy() {
  const text = anSectionText('protocol').replaceAll('[?]', `(${t('unverifiedBadge')})`).trim();
  if (!text) return;
  navigator.clipboard.writeText(text);
  showToast(t('uiCopied'), null, 'success');
}

// «Кто это?» after the name of the first block of a voice without a name: the names of «Кто был на встрече» still
// free (spMatchState, people.js), one click names the voice; «Другое имя…» names it in place. In «Всё» the
// element is hidden (.ui-basic-only): «Участники» does it there
function txSpkAskHtml(first) {
  const sp = tx.speakers[first.speaker];
  if (!sp || !spIsDefault(sp.name)) return '';
  const head = tx.items.find(seg => seg.speaker === first.speaker);
  if (!head || head.id !== first.id) return '';
  return `<span class="spk-ask ui-basic-only" data-spk="${escapeHtml(first.speaker)}">${txSpkAskInner(first.speaker)}</span>`;
}

function txSpkAskInner(spkId) {
  const m = state.activeMeeting;
  const match = m && spCtx.id === m.id ? spMatchState(m, spCtx.data) : null;
  const names = match ? match.left.slice(0, 4) : [];
  const arg = v => escapeHtml(JSON.stringify(v));
  return `<span class="spk-ask-q">${escapeHtml(t('spkAskWho'))}</span>`
    + names.map(n => `<button type="button" class="spk-ask-chip" data-click="txSpkAskPick" data-click-args='${arg([spkId, n])}'>${escapeHtml(n)}</button>`).join('')
    + `<button type="button" class="spk-ask-chip spk-ask-other" data-click="renameSpeakerPrompt" data-click-args='${arg([spkId])}'>${escapeHtml(t(names.length ? 'spMatchOther' : 'spkAskName'))}</button>`;
}

function txSpkAskPick(spkId, name) { spRename(spkId, name); }

// The names of the list come with the context of the speakers: read once a voice asks for one, then the chips are drawn
function txSpkAskLoad() {
  const m = state.activeMeeting;
  if (!m || !txBasic() || !document.querySelector('#transcript-inner .spk-ask')) return;
  if (spCtx.id === m.id && spCtx.data) return;
  loadSpeakersContext().then(() => {
    if (state.activeMeeting !== m) return;
    document.querySelectorAll('#transcript-inner .spk-ask[data-spk]').forEach(el => { el.innerHTML = txSpkAskInner(el.dataset.spk); });
  });
}

window.addEventListener('vx-ui-level', () => {
  if (!state.activeMeeting) return;
  renderTxSum();
  txSpkAskLoad();
  fitTranscriptToolbar();
});

function renderTranscriptNow() {
  const container = document.getElementById('transcript-inner');
  const m = state.activeMeeting;
  if (!m) return;
  renderTxSum();

  const segments = m.segments || [];
  const speakers = m.speakers || {};
  const query = (document.getElementById('transcript-search').value || '').trim().toLowerCase();
  // A speaker shown alone who has no line any more (reported by the user: «Разделить по голосам» names the
  // voices anew, and the old id hid the whole text): the filter goes
  if (state.speakerFilter && !segments.some(seg => seg.speaker === state.speakerFilter)) {
    state.speakerFilter = null;
    renderSpeakerPillsBar();
  }

  const filtered = segments.filter(seg => {
    if (state.speakerFilter && seg.speaker !== state.speakerFilter) return false;
    if (query) {
      const spkName = (speakers[seg.speaker]?.name || seg.speaker || '').toLowerCase();
      const tr = activeSegmentTranslation(seg);
      return seg.text.toLowerCase().includes(query) || spkName.includes(query)
        || (!!tr && (tr.text || '').toLowerCase().includes(query));
    }
    return true;
  });

  tx.observer?.disconnect();
  tx.observer = null;
  tx.items = filtered;
  tx.query = query;
  tx.speakers = speakers;
  tx.order = new Map(segments.map((seg, i) => [seg.id, i]));

  if (filtered.length === 0) {
    const m = state.activeMeeting || {};
    const why = segments.length ? 'emptyTxFiltered'
      // the only transcript deleted with «Очистить»: the analysis made from it stays
      : m.status === 'added' ? 'emptyTxAdded'
      : m.status === 'cleared' ? (Object.keys(m.summaries || {}).length ? 'emptyTxAnalysisKept' : 'emptyTxCleared')
      : ['failed', 'cancelled'].includes(m.status) ? 'emptyTxFailed'
      : DONE_STATUSES.includes(m.status) ? 'emptyTxNoSpeech' : 'emptyTxProcessing';
    // no text at all: the card of the recognition (renderTxModelBar) stands here and says it
    container.innerHTML = !segments.length && !m.media_removed ? ''
      // a filter or a search hides every line: one button shows them all again
      : segments.length ? `<div class="vx-empty tx-empty-filtered"><span class="vx-empty-ic">${pultIcon('text')}</span><span>${escapeHtml(t(why))}</span>
          <button type="button" id="tx-show-all" class="ui-btn ui-btn-subtle" data-click="showAllTxLines">${escapeHtml(t('txShowAllLines'))}</button></div>`
      : `<div class="py-20 text-center text-xs text-apple-tertiary">${escapeHtml(t(why))}</div>`;
    rebuildPlaybackIndex();
    txNavRender();
    return;
  }

  container.classList.toggle('tx-chat', state.txLayout === 'chat');
  const chunkCount = Math.ceil(filtered.length / TX_CHUNK);
  const eager = filtered.length <= TX_EAGER_LIMIT;
  container.innerHTML = Array.from({ length: chunkCount }, (_, k) =>
    `<div class="tx-chunk space-y-1.5" data-chunk="${k}"${eager ? '' : ` style="height:${estimateChunkHeight(k)}px"`}></div>`
  ).join('');

  const chunkEls = container.querySelectorAll('.tx-chunk');
  if (eager) {
    chunkEls.forEach(renderTranscriptChunk);
  } else {
    tx.observer = new IntersectionObserver(onTranscriptChunkVisibility, {
      root: document.getElementById('transcript-container'),
      rootMargin: '1500px 0px',
    });
    chunkEls.forEach(el => tx.observer.observe(el));
  }
  rebuildPlaybackIndex();
  rpOnTranscript();
  txNavRender();  // the margins beside the text (txnav.js)
  txSpkAskLoad();
}

function estimateChunkHeight(k) {
  let h = 0;
  for (const g of transcriptGroups(tx.items.slice(k * TX_CHUNK, (k + 1) * TX_CHUNK), k * TX_CHUNK)) {
    const len = g.segs.reduce((n, seg) => n + (seg.text || '').length + 1, 0);
    h += 52 + 22 * Math.ceil(len / 95) + 6;
    if (state.txLayout === 'chat') h += 26 * g.segs.length;  // a bubble for each phrase
    if (state.txView === 'both') h += 20 * Math.ceil(len / 95) + 6 * g.segs.length;
  }
  return h;
}

function onTranscriptChunkVisibility(entries) {
  for (const entry of entries) {
    const el = entry.target;
    if (entry.isIntersecting) {
      if (!el.dataset.rendered) renderTranscriptChunk(el);
    } else if (el.dataset.rendered && !el.contains(document.activeElement) && !el.querySelector('textarea')) {
      // Far away and not being edited: keep only an empty box of the measured height
      el.style.height = `${el.offsetHeight}px`;
      if (_playbackIndex.activeSeg && el.contains(_playbackIndex.activeSeg)) {
        _playbackIndex.activeSeg = null;
        _playbackIndex.activeWord = null;
        _playbackIndex.activeTrWord = null;
      }
      el.innerHTML = '';
      delete el.dataset.rendered;
    }
  }
}

function renderTranscriptChunk(el) {
  const k = Number(el.dataset.chunk);
  const start = k * TX_CHUNK;
  el.innerHTML = transcriptGroups(tx.items.slice(start, start + TX_CHUNK), start).map(transcriptGroupHtml).join('');
  el.style.height = '';
  el.dataset.rendered = '1';
  // a line being edited that this part holds (a long transcript draws its parts as they scroll in)
  const ed = state._editHidden;
  if (ed && tx.items.slice(start, start + TX_CHUNK).some(seg => seg.id === ed.segId)) {
    state._editHidden = null;
    openInlineSegmentEditor(ed.segId, false);
    const area = document.getElementById(`seg-edit-area-${ed.segId}`);
    if (area) area.value = ed.value;
  }
}

// Replies of one person in a row are one block: the name and the time once, the phrases one after
// another as a paragraph. Each phrase stays its own element (#seg-<id>, .segment-row): playback lights
// it, a click on a word seeks, its pencil (on hover), a double click or the right-click menu edits it.
// A block breaks where the person changes, or where a search or a speaker filter left out lines between.
function transcriptGroups(items, start) {
  const order = tx.order || new Map();
  const groups = [];
  items.forEach((seg, j) => {
    const last = groups[groups.length - 1];
    const prev = last && last.segs[last.segs.length - 1];
    const next = prev && order.get(seg.id) === order.get(prev.id) + 1;
    if (last && next && prev.speaker === seg.speaker) last.segs.push(seg);
    else groups.push({ segs: [seg], idx: start + j });
  });
  return groups;
}

function segBodyHtml(seg) {
  const query = tx.query;
  const words = seg.words || [];
  const quiet = rpHiddenWords(seg);  // «Без запинок»: the words it hides, or the text it shows
  const hidden = new Set((quiet && quiet.drop) || []);
  let bodyHtml = '';
  const tr = activeSegmentTranslation(seg);
  if (tr && state.txView === 'tr') {
    // Translation has no word timings: the whole segment is highlighted and seeks to its start
    bodyHtml = translationHtml(seg, tr, query, false);
  } else {
    if (words.length > 0 && !query) {
      // the first word shown after hidden ones starts the phrase: a capital letter, as the text has it
      const lead = hidden.has(0) && /^\s*\p{Lu}/u.test(seg.text || '') ? words.findIndex((_, wi) => !hidden.has(wi)) : -1;
      const cap = (wi, word) => (wi === lead ? String(word).replace(/^(\s*)(\p{Ll})/u, (_, sp, c) => sp + c.toUpperCase()) : word);
      bodyHtml = words.map((w, wi) => hidden.has(wi) ? '' : (w.alts && w.alts.length)
        // A place the models heard differently (a merged transcript): a click shows the variants
        ? `<span class="word-token word-disputed cursor-pointer" data-wi="${wi}" data-start="${Number(w.start) || 0}" data-end="${Number(w.end) || 0}" title="${escapeHtml(disputeTitle(w))}" data-click="openWordAlts" data-click-args='[{"$": "event"}, ${Number(seg.id)}, ${wi}]'>${escapeHtml(cap(wi, w.word))}</span>`
        : `<span class="word-token cursor-pointer" data-wi="${wi}" data-start="${Number(w.start) || 0}" data-end="${Number(w.end) || 0}" data-click="seekPlayer" data-click-args='[${Number(w.start) || 0}]'>${escapeHtml(cap(wi, w.word))}</span>`
      ).join('');
    } else {
      const shown = quiet && !(words.length && !query) && typeof quiet.text === 'string' ? quiet.text : seg.text;
      bodyHtml = `<span class="cursor-pointer" data-click="seekPlayer" data-click-args='[${Number(seg.start) || 0}]'>${highlightSearch(escapeHtml(shown), query)}</span>`;
    }
    if (tr) bodyHtml += translationHtml(seg, tr, query, true);
  }
  return bodyHtml;
}

function transcriptGroupHtml(group) {
  if (state.txLayout === 'chat') return transcriptChatGroupHtml(group);  // «Чат»: each phrase its own bubble
  const speakers = tx.speakers;
  const first = group.segs[0];
  const ids = group.segs.map(x => Number(x.id) || 0);
  const spk = speakers[first.speaker] || { name: first.speaker || 'Speaker', color: '#0A84FF' };
  const options = sortNames(Object.keys(speakers), k => speakers[k].name).map(k =>
    `<option value="${escapeHtml(k)}" ${k === first.speaker ? 'selected' : ''} class="bg-apple-card text-white">${escapeHtml(speakers[k].name)}</option>`).join('');
  const lang = state.activeMeeting && state.activeMeeting.language;
  const piece = seg => {
    const id = Number(seg.id) || 0;
    const badge = seg.lang && seg.lang !== lang
      ? `<span class="seg-lang" title="${escapeHtml(t('tipSegLang'))}">${escapeHtml(String(seg.lang).toUpperCase())}</span>` : '';
    return `<span id="seg-${id}" data-start="${Number(seg.start) || 0}" data-end="${Number(seg.end) || 0}" class="segment-row seg-piece" data-dblclick="openInlineSegmentEditor" data-dblclick-args='[${id}]'>`
      + `${badge}<span id="seg-text-${id}" class="seg-piece-text">${segBodyHtml(seg)}</span>`
      + `<button data-click="openInlineSegmentEditor" data-click-args='[${id}]' class="seg-piece-edit" title="${escapeHtml(t('tipEditSegment'))}" aria-label="${escapeHtml(t('tipEditSegment'))}">${SVG_ICONS.pencil}</button>`
      + '</span>';
  };
  // A long block reads in paragraphs: a new one after a pause in the speech, or once one runs long;
  // each after the first has its time on the left (the name is not repeated)
  const paras = [];
  for (const seg of group.segs) {
    const cur = paras[paras.length - 1];
    const prev = cur && cur[cur.length - 1];
    const pause = prev ? (Number(seg.start) || 0) - (Number(prev.end) || 0) : 0;
    const long = cur ? (Number(seg.start) || 0) - (Number(cur[0].start) || 0) : 0;
    if (!cur || pause >= TX_PARA_PAUSE || long >= TX_PARA_LONG) paras.push([seg]); else cur.push(seg);
  }
  const pieces = paras.map((segs, i) => {
    const s0 = Number(segs[0].start) || 0;
    const time = i ? `<button data-click="seekPlayer" data-click-args='[${s0}]' title="${escapeHtml(t('tipSeekTimestamp'))}" class="seg-time seg-para-time">${formatTime(s0)}</button>` : '';
    return `<p class="seg-para">${time}${segs.map(piece).join(' ')}</p>`;
  }).join('');
  return `
    <div class="segment-group group px-3.5 py-2.5 flex items-baseline gap-4 hover:bg-white/[0.02]" data-start="${Number(first.start) || 0}">
      <button data-click="seekPlayer" data-click-args='[${Number(first.start) || 0}]'
        title="${escapeHtml(t('tipSeekTimestamp'))}"
        class="seg-time text-[11.5px] font-mono text-apple-tertiary hover:text-apple-blue shrink-0 w-12 text-right transition">
        ${formatTime(first.start)}
      </button>
      <div class="flex-1 min-w-0">
        <div class="flex items-center min-w-0 mb-0.5">
          <select data-change="changeBlockSpeaker" data-change-args='[${JSON.stringify(ids)}, {"$": "value"}]'
            title="${escapeHtml(t(ids.length > 1 ? 'tipChangeBlockSpeaker' : 'tipChangeSegSpeaker'))}"
            style="color: ${cssColor(spk.color, '#0A84FF')}"
            class="seg-spk bg-transparent text-xs font-semibold focus:outline-none cursor-pointer">
            ${options}
          </select>
          ${speakers[first.speaker] ? `<button data-click="startInlineSpeakerRename" data-click-args='[${ids[0]}]' class="seg-icon-btn"
            title="${escapeHtml(t('spkRenameOption').replace('{name}', () => speakers[first.speaker].name))}" aria-label="${escapeHtml(t('spkRenameOption').replace('{name}', () => speakers[first.speaker].name))}">${SVG_ICONS.pencil}</button>` : ''}${txSpkAskHtml(first)}
        </div>
        <div class="seg-block text-[13.5px] text-apple-label/90 leading-relaxed">${pieces}</div>
      </div>
    </div>
  `;
}

// A translation has no word timings of its own. Each translated word gets an estimated time: the
// sentences of the translation are matched to the sentences of the original (whose words are
// timed), and inside a sentence the time runs in proportion to the length of the words. When the
// sentence counts differ, the whole phrase is spread the same way over the spoken time.
const _SENT_END = /[.!?…]["»”)]*$/;

function translationWordTimes(seg, words) {
  const start = Number(seg.start) || 0;
  const end = Math.max(start + 0.01, Number(seg.end) || start);
  const timed = (seg.words || []).filter(w => String(w.word || '').trim());
  const spread = (list, from, to) => {
    const lens = list.map(w => w.length + 1);
    const total = lens.reduce((a, b) => a + b, 0) || 1;
    let acc = 0;
    return lens.map(l => { const t0 = from + (to - from) * (acc / total); acc += l; return t0; });
  };
  const sentences = (list, text) => {
    const out = [[]];
    list.forEach((w, i) => {
      out[out.length - 1].push(i);
      if (_SENT_END.test(text(w).trim()) && i < list.length - 1) out.push([]);
    });
    return out;
  };
  if (timed.length) {
    const src = sentences(timed, w => String(w.word));
    const dst = sentences(words, w => w);
    if (src.length === dst.length && src.length > 1) {
      const times = new Array(words.length);
      dst.forEach((idx, k) => {
        const from = Number(timed[src[k][0]].start);
        const last = timed[src[k][src[k].length - 1]];
        spread(idx.map(i => words[i]), from, Math.max(from + 0.01, Number(last.end))).forEach((t0, j) => { times[idx[j]] = t0; });
      });
      return times;
    }
    return spread(words, Number(timed[0].start), Number(timed[timed.length - 1].end));
  }
  return spread(words, start, end);
}

function translationWordsHtml(seg, text) {
  const parts = text.split(/(\s+)/);
  const words = parts.filter(w => w.trim());
  const times = translationWordTimes(seg, words);
  let i = 0;
  return parts.map(w => {
    if (!w.trim()) return w;
    const t0 = Math.round(times[i++] * 100) / 100;
    return `<span class="tr-word" data-start="${Number(t0) || 0}" data-click="stopThen" data-click-args='[{"$": "event"}, "seekPlayer", ${Number(t0) || 0}]'>${escapeHtml(w)}</span>`;
  }).join('');
}

function translationHtml(seg, tr, query, secondary) {
  const staleBadge = tr.stale
    ? ` <span class="text-[11px] text-apple-amber align-middle" title="${escapeHtml(t('tipTranslationStale'))}">${escapeHtml(t('translationStale'))}</span>`
    : '';
  // Without a search the words are separate spans, so playback can follow them (see updatePlaybackHighlight)
  const body = !tr.text
    ? `<span class="italic text-apple-tertiary">${escapeHtml(t('translationMissing'))}</span>`
    : query
      ? highlightSearch(escapeHtml(tr.text), query)
      : translationWordsHtml(seg, tr.text);
  const cls = secondary ? 'block mt-1 text-[13px] text-apple-secondary' : '';
  return `<span class="tr-text cursor-pointer ${cls} ${tr.stale ? 'opacity-70' : ''}" data-click="seekPlayer" data-click-args='[${Number(seg.start) || 0}]'>${body}${staleBadge}</span>`;
}

// Sorted segment list for O(log n) lookup of the playing segment; words are looked up inside it.
const _playbackIndex = { segments: [], activeSeg: null, activeWord: null, activeTrWord: null };

function rebuildPlaybackIndex() {
  _playbackIndex.segments = tx.items
    .map((seg, i) => ({ s: Number(seg.start), e: Number(seg.end), i }))
    .sort((a, b) => a.s - b.s);
  _playbackIndex.activeSeg = null;
  _playbackIndex.activeWord = null;
  _playbackIndex.activeTrWord = null;
}

function findActiveItem(items, t, pad, startOf = x => x.s, endOf = x => x.e) {
  let lo = 0, hi = items.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (startOf(items[mid]) <= t) { found = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  if (found >= 0 && t <= endOf(items[found]) + pad) return found;
  // a short phrase said over a longer one (a «да» inside a long answer) ends before it: the longer one, a few
  // phrases back, is still under the playhead (the highlight went off until the next phrase: audit)
  for (let i = found - 1; i >= 0 && i >= found - 8; i--) if (t <= endOf(items[i]) + pad) return i;
  return -1;
}

// DOM element of a transcript segment; renders its block first if asked to.
function transcriptSegmentElement(i, renderIfNeeded) {
  const seg = tx.items[i];
  if (!seg) return null;
  let el = document.getElementById(`seg-${Number(seg.id) || 0}`);
  if (!el && renderIfNeeded) {
    const chunk = document.querySelector(`#transcript-inner .tx-chunk[data-chunk="${Math.floor(i / TX_CHUNK)}"]`);
    if (chunk) {
      renderTranscriptChunk(chunk);
      el = document.getElementById(`seg-${Number(seg.id) || 0}`);
    }
  }
  return el;
}

function updatePlaybackHighlight(cur, followPlayback) {
  const hit = findActiveItem(_playbackIndex.segments, cur, 0);
  const segIdx = hit >= 0 ? _playbackIndex.segments[hit].i : -1;
  const segEl = segIdx >= 0 ? transcriptSegmentElement(segIdx, followPlayback) : null;
  if (segEl !== _playbackIndex.activeSeg) {
    _playbackIndex.activeSeg?.classList.remove('segment-active');
    segEl?.classList.add('segment-active');
    _playbackIndex.activeSeg = segEl;
  }

  let wordEl = null;
  if (segEl && !tx.query) {
    const words = tx.items[segIdx].words || [];
    const wi = findActiveItem(words, cur, 0.08, w => Number(w.start), w => Number(w.end));
    // by its number, not its place: with «Без запинок» the hidden fillers are not drawn and the place
    // shifted the highlight onto the next words
    if (wi >= 0) wordEl = segEl.querySelector(`.word-token[data-wi="${wi}"]`);
  }
  if (wordEl !== _playbackIndex.activeWord) {
    _playbackIndex.activeWord?.classList.remove('word-active');
    wordEl?.classList.add('word-active');
    _playbackIndex.activeWord = wordEl;
  }

  // Translated words carry estimated times (see translationWordTimes): the last one started is lit
  let trWordEl = null;
  const trWords = segEl ? segEl.querySelectorAll('.tr-word') : [];
  for (const w of trWords) {
    if (Number(w.dataset.start) > cur + 0.05) break;
    trWordEl = w;
  }
  if (trWordEl !== _playbackIndex.activeTrWord) {
    _playbackIndex.activeTrWord?.classList.remove('word-active');
    trWordEl?.classList.add('word-active');
    _playbackIndex.activeTrWord = trWordEl;
  }
  return segEl;
}

// Highlights the whole query where it occurs as typed; otherwise each word of it (the global
// search matches words in any order, "борщ капуст" -> "борщ с капустой"). Works on escaped HTML
// and never touches entities such as &amp;.
function highlightSearch(safeText, query) {
  const q = (query || '').trim();
  if (!q) return safeText;
  const esc = (x) => escapeHtml(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const plain = safeText.replace(/&(#\d+|[a-z]+);/gi, (m) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }[m] || m));
  let terms;
  if (plain.toLowerCase().includes(q.toLowerCase())) {
    terms = [q];
  } else {
    const words = q.match(/[\p{L}\p{N}]+/gu) || [];
    terms = words.length > 1 ? words.filter(w => w.length > 1) : words;
  }
  if (!terms.length) return safeText;
  terms.sort((a, b) => b.length - a.length);
  const regex = new RegExp(`(${terms.map(esc).join('|')})`, 'giu');
  return safeText
    .split(/(&(?:#\d+|[a-z]+);)/gi)
    .map((part, i) => (i % 2 ? part : part.replace(regex, '<mark class="bg-apple-blue/40 text-white rounded px-0.5">$1</mark>')))
    .join('');
}

async function mergeSegmentWithPrevious(segId) {
  const m = state.activeMeeting;
  if (!m) return;
  // the two lines as they were, for «Отменить»
  const segs = m.segments || [];
  const i = segs.findIndex(s => s.id === segId);
  const pair = i > 0 ? [JSON.parse(JSON.stringify(segs[i - 1])), JSON.parse(JSON.stringify(segs[i]))] : null;
  const res = await fetch(`/api/meetings/${m.id}/segments/${segId}/merge`, {
    method: 'POST'
  });
  if (!res.ok) { showToast(errorText(await readJson(res), res)); return; }
  state.activeMeeting = await readJson(res);
  renderSpeakerPillsBar();
  renderSpeakersPanel();
  renderTranscript();
  showToast(t('uiSegmentsMerged'), pair ? { label: t('spUndo'), onClick: () => unmergeSegments(m.id, pair) } : undefined);
}

async function unmergeSegments(meetingId, [first, second]) {
  const res = await fetch(`/api/meetings/${meetingId}/segments/${first.id}/unmerge`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ first, second }),
  });
  const data = await readJson(res);
  if (!res.ok) { showToast(errorText(data, res)); return; }
  if (state.activeMeeting && state.activeMeeting.id === meetingId) {
    state.activeMeeting = data;
    renderSpeakerPillsBar();
    renderSpeakersPanel();
    renderTranscript();
  }
}

// The speaker's name of a line, changed in place (as on the Participants page): Enter saves for every
// line of the recording, Esc puts the name back; the toast offers «Отменить»
function startInlineSpeakerRename(segId) {
  if (spOfferNamesList()) return;
  const m = state.activeMeeting;
  const seg = m && (m.segments || []).find(s => s.id === segId);
  const spk = seg && (m.speakers || {})[seg.speaker];
  const row = document.getElementById(`seg-${segId}`)?.closest('.segment-group');  // the block's header
  const sel = row && row.querySelector('select');
  if (!spk || !sel) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.value = spk.name || seg.speaker;
  input.className = 'seg-name-input';
  input.style.color = spk.color || '';
  input.setAttribute('aria-label', t('spkRenameOption').replace('{name}', () => spk.name || seg.speaker));
  sel.replaceWith(input);
  row.querySelector('[data-click="startInlineSpeakerRename"]')?.classList.add('hidden');
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (!save || !name || name === (spk.name || seg.speaker)) { renderTranscript(); return; }
    await renameSpeaker(seg.speaker, name);
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

// Filler words: one button that removes them or brings them back. After a cleanup (made
// automatically after transcription, or by hand) it shows what was cut: "−12 words · −8 s"
// «Без запинок» hides fillers only when the text is shown (redesign_player.js): the button follows
// the open recording
function renderFillerButton() {
  rpRenderFillerButton();
}

function openInlineSegmentEditor(segId, focus = true) {
  const m = state.activeMeeting;
  if (!m) return;
  const seg = (m.segments || []).find(s => s.id === segId);
  if (!seg) return;

  const textBox = document.getElementById(`seg-text-${segId}`);
  if (!textBox || document.getElementById(`seg-edit-area-${segId}`)) return;
  state._editFor = { id: m.id, model: m.transcript_model || '', text: seg.text };
  textBox.innerHTML = `
    <textarea id="seg-edit-area-${segId}" rows="2" data-keydown="segEditKey" data-keydown-args='[{"$": "event"}, ${Number(segId)}]'
      class="w-full bg-apple-sidebar border border-apple-blue rounded-lg p-2 text-[13px] text-white focus:outline-none mt-1">${escapeHtml(seg.text)}</textarea>
    <div class="flex items-center justify-end gap-2 mt-1.5">
      <span class="mr-auto text-[11.5px] text-apple-secondary">${escapeHtml(t('segEditHint'))}</span>
      <button data-click="closeSegmentEdit" title="${escapeHtml(t('tipCancelBtn'))}" class="ui-btn ui-btn-subtle">${t('cancel')}</button>
      <button data-click="saveSegmentEdit" data-click-args='[${segId}]' title="${escapeHtml(t('tipSaveSettingsBtn'))}" class="ui-btn ui-btn-primary">${t('save')}</button>
    </div>
  `;
  const area = document.getElementById(`seg-edit-area-${segId}`);
  if (!focus) return;  // opened again by a redraw while typing elsewhere (the search): focus stays there
  area.focus({ preventScroll: true });
  area.setSelectionRange(area.value.length, area.value.length);
}

function segEditKey(e, segId) {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveSegmentEdit(segId); }
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSegmentEdit(); }
}

async function saveSegmentEdit(segId) {
  const m = state.activeMeeting;
  const oldText = ((m && m.segments) || []).find(s => s.id === segId)?.text || '';
  const newText = document.getElementById(`seg-edit-area-${segId}`).value.trim();
  const res = await fetch(`/api/meetings/${m.id}/segments/${segId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: newText })
  });
  const data = await readJson(res);
  if (!res.ok) { showToast(errorText(data, res)); return; }  // the edit box stays open with the text
  // another recording opened meanwhile: the answer is not put in its place
  if (!state.activeMeeting || state.activeMeeting.id !== m.id) return;
  state.activeMeeting = data;
  closeSegmentEdit();
  if (newText !== oldText.trim()) showToast(t('segSaved'), { label: t('spUndo'), onClick: () => restoreSegmentText(m.id, segId, oldText) });
}

async function restoreSegmentText(meetingId, segId, text) {
  const res = await fetch(`/api/meetings/${meetingId}/segments/${segId}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
  });
  const data = await readJson(res);
  if (!res.ok) { showToast(errorText(data, res)); return; }
  if (state.activeMeeting && state.activeMeeting.id === meetingId) { state.activeMeeting = data; renderTranscript(); }
}

// The person of a whole block (its phrases one by one; the transcript is drawn once at the end)
async function changeBlockSpeaker(ids, newSpeaker) {
  const id = state.activeMeeting && state.activeMeeting.id;
  if (!id || !ids.length) return;
  let data = null;
  for (const segId of ids) {
    const res = await fetch(`/api/meetings/${id}/segments/${segId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ speaker: newSpeaker }),
    });
    const got = await readJson(res);
    if (!res.ok) { showToast(errorText(got, res)); break; }
    data = got;
  }
  if (!state.activeMeeting || state.activeMeeting.id !== id) return;  // another recording is open now
  if (data) state.activeMeeting = data;
  renderSpeakerPillsBar();
  renderSpeakersPanel();
  renderTranscript();
}

async function changeSegmentSpeaker(segId, newSpeaker) {
  const id = state.activeMeeting.id;
  const res = await fetch(`/api/meetings/${id}/segments/${segId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ speaker: newSpeaker })
  });
  const data = await readJson(res);
  if (!state.activeMeeting || state.activeMeeting.id !== id) return;  // another recording is open now
  if (!res.ok) { showToast(errorText(data, res)); renderTranscript(); return; }
  state.activeMeeting = data;
  renderSpeakerPillsBar();
  renderSpeakersPanel();
  renderTranscript();
}

// =====================================================================================================
// The recording screen (docs/pult-plan.md, stage 5)
// =====================================================================================================

// «Записи» in the header of a recording: the list of all recordings (the records section)
function recOpenRecords() {
  switchAppView(APP_VIEWS.includes('libtable') ? 'libtable' : 'library');
}


// --- «Итоги» in cards (renderAnalysisOverview in app.js) ---
// The icon of a card's kind, drawn in its square (the same set as the cards of the other screens)
const REC_CARD_ICONS = {
  sum: '<path d="M4 6h16M4 10h16M4 14h10"/>',
  dec: '<path d="M5 12.5l4 4L19 7"/>',
  task: '<path d="M4.5 7.5l2 2 3-3.5M4.5 15.5l2 2 3-3.5M13 8h7M13 16h7"/>',
  mark: '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z"/>',
  note: '<path d="M5 4h10l4 4v12H5z"/><path d="M15 4v4h4M8.5 12h7M8.5 16h5"/>',
  topic: '<path d="M4 6h3M4 12h3M4 18h3M10 6h10M10 12h10M10 18h10"/>',
  folder: '<path d="M3.5 7.5a2 2 0 012-2h4l2 2h7a2 2 0 012 2v8a2 2 0 01-2 2h-13a2 2 0 01-2-2z"/>',
  mail: '<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="M4 7l8 6 8-6"/>',
  doc: '<path d="M6 3.5h8l4 4v13H6z"/><path d="M14 3.5v4h4M9 12h6M9 16h4"/>',
  ask: '<path d="M4 5.5h16v10H9l-5 4z"/><path d="M9.5 9.2a2.5 2.5 0 114 2c-.9.5-1.5 1-1.5 2"/>',
};
function recCardIcon(kind) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${REC_CARD_ICONS[kind] || REC_CARD_ICONS.doc}</svg>`;
}

// The headings of the protocol's result sections (app/analysis_chain.py writes «## Решения» and
// «## Следующие шаги», «## Decisions» and «## Next steps»; a model may write them in bold)
const REC_DECISION_HEADS = /^(решения|принятые решения|договор[её]нности|decisions|agreements)(?!\p{L})/iu;
const REC_NEXT_HEADS = /^(следующие шаги|задачи|поручения|next steps|action items|tasks)(?!\p{L})/iu;
// «Решений не принималось», «No next steps were named»: a section that says there is nothing
const REC_NONE_RE = /^(решений не принималось|следующие шаги не назывались|задач нет|no decisions were made|no next steps were named|none)\.?$/i;

// One section of a Markdown text: its top-level points (the text and the first moment named in it) and
// the text without it. A heading is «## Name» or a line of bold «**Name**»
function recMdSection(md, heads) {
  const lines = String(md || '').split('\n');
  const headOf = (line) => {
    const h = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/) || line.match(/^\s{0,3}(?:\*\*|__)(.+?)(?:\*\*|__):?\s*$/);
    return h ? h[1].replace(/[*_:]/g, '').trim() : null;
  };
  let from = -1, to = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const h = headOf(lines[i]);
    if (h === null) continue;
    if (from < 0 && heads.test(h)) from = i;
    else if (from >= 0) { to = i; break; }
  }
  if (from < 0) return { found: false, items: [], rest: String(md || '') };
  const items = [];
  for (const line of lines.slice(from + 1, to)) {
    const it = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(.+)$/);
    if (!it || it[1].length > 1) continue;  // only the top-level points
    let at = null;
    const text = it[2].replace(/\[(\d{1,2}):([0-5]\d)(?::([0-5]\d))?(?:\s*[-–—]\s*\d{1,2}:[0-5]\d(?::[0-5]\d)?)?\]|\((\d{1,2}):([0-5]\d)\)/g, (x, a, b, c, d, e) => {
      if (at === null) at = a !== undefined ? tsSeconds(a, b, c) : tsSeconds(d, e);
      return '';
    }).replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\s+([.,;:])/g, '$1').replace(/\s{2,}/g, ' ').trim();
    if (text && !REC_NONE_RE.test(text)) items.push({ text, at });
  }
  return { found: true, items, rest: [...lines.slice(0, from), ...lines.slice(to)].join('\n') };
}

// The user's notes of a recording (the studio writes «[12:03] text», a mark «[12:03] ⚑ text»): the
// marks apart from the other lines, each with its moment
function recNotes(text) {
  const marks = [], lines = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^\[(\d{1,2}):([0-5]\d)(?::([0-5]\d))?\]\s*(.*)$/);
    const at = m ? tsSeconds(m[1], m[2], m[3]) : null;
    const body = m ? m[4] : line;
    if (/^⚑/.test(body)) marks.push({ text: body.replace(/^⚑\s*/, ''), at });
    else lines.push({ text: body, at });
  }
  return { marks, lines };
}

// «Задачи»: the tasks of the recording, the protocol's «Следующие шаги» while there are none. Each row
// has its places for the box, the text, who, the due date and the moment, filled or empty
function recTaskRowHtml(c) {
  const done = c.status === 'done';
  const due = c.due_date ? tkDueText(c) : c.due || t('tkNoDue');
  const at = c.at != null
    ? `<button class="sc-at" ${pageCall('click', 'seekPlayer', [Number(c.at) || 0])} title="${escapeHtml(t('recListenFrom'))}">▶ ${formatTime(c.at)}</button>`
    : '<span class="sc-at" aria-hidden="true"></span>';
  return `<div class="sc-row task-r${done ? ' sc-done' : ''}">
      <input type="checkbox" ${done ? 'checked' : ''} data-cid="${Number(c.id) || 0}" data-change="toggleCommitment" data-change-args='[{"$": "el"}]' class="tk-check" aria-label="${escapeHtml(t('tkDone'))}" />
      <span class="sc-t">${escapeHtml(c.what || '')}</span>
      <span class="sc-who">${c.who ? `${tkAvatar(c.who, c.who_kind, 18)}<span>${escapeHtml(c.who)}</span>` : ''}</span>
      <span class="sc-due ${c.due_date ? tkDueTone(c).replace('tk-', 'sc-') : ''}">${escapeHtml(due)}</span>${at}
    </div>`;
}
function recTasksBody(next) {
  const m = state.activeMeeting;
  const got = state.recTasks && m && state.recTasks.id === m.id ? state.recTasks.items : null;
  if (got && got.length) return got.map(recTaskRowHtml).join('');
  if (next && next.length) {
    return next.map(x => `<div class="sc-row"><span class="sc-dot sc-dot-task"></span><span class="sc-t">${escapeHtml(x.text)}</span>`
      + `${x.at != null ? `<button class="sc-at" ${pageCall('click', 'seekPlayer', [Number(x.at) || 0])} title="${escapeHtml(t('recListenFrom'))}">▶ ${formatTime(x.at)}</button>` : '<span class="sc-at" aria-hidden="true"></span>'}</div>`).join('');
  }
  return `<div class="sc-quiet">${escapeHtml(t(anHasContent('protocol') ? 'recNoTasks' : 'recAfterAnalysis'))}</div>`;
}
function recTasksCount(next) {
  const m = state.activeMeeting;
  const got = state.recTasks && m && state.recTasks.id === m.id ? state.recTasks.items : null;
  return (got && got.length) ? got.length : (next || []).length;
}
// The tasks come from the server: the card is drawn with what is known and filled again when they differ
async function recFillTasks(box, next) {
  const m = state.activeMeeting;
  const paint = () => {
    const cardEl = box.querySelector('[data-card="rec-tasks"]');
    if (!cardEl) return;
    cardEl.querySelector('.an-cardb').innerHTML = recTasksBody(next);
    cardEl.querySelector('.sc-n').textContent = recTasksCount(next) || '';
  };
  paint();
  if (!m) return;
  const items = await fetch(`/api/meetings/${m.id}/commitments`).then(r => (r.ok ? r.json() : [])).catch(() => []);
  if (state.activeMeeting !== m) return;
  const list = Array.isArray(items) ? items : [];
  const before = state.recTasks && state.recTasks.id === m.id ? JSON.stringify(state.recTasks.items) : '';
  state.recTasks = { id: m.id, items: list };
  if (JSON.stringify(list) !== before) paint();
}

// --- The transcript as a chat («Чат») or as text («Текст»): chosen above the text, kept in this browser ---
state.txLayout = (() => { try { return localStorage.getItem('verbaliox_tx_layout') === 'text' ? 'text' : 'chat'; } catch (e) { return 'chat'; } })();

function setTxLayout(layout) {
  state.txLayout = layout === 'text' ? 'text' : 'chat';
  try { localStorage.setItem('verbaliox_tx_layout', state.txLayout); } catch (e) { /* this session only */ }
  syncTxLayoutButtons();
  renderTranscript();
  // the phrase playing is lit again in the new drawing, and kept in sight
  const p = document.getElementById('media-player');
  if (p) updatePlaybackHighlight(p.currentTime || 0, true)?.scrollIntoView({ block: 'center' });
}

function syncTxLayoutButtons() {
  for (const k of ['chat', 'text']) {
    const b = document.getElementById(`tx-layout-${k}`);
    if (b) b.setAttribute('aria-checked', String(state.txLayout === k));
  }
}
document.addEventListener('DOMContentLoaded', syncTxLayoutButtons);

// The face of a speaker in the chat: the person's photo, else the initials on the speaker's colour
function txChatAvatar(spk) {
  const name = String(spk.name || '');
  const face = typeof personPhotoUrl === 'function' ? personPhotoUrl(name) : '';
  const color = cssColor(spk.color, '#0A84FF');
  return face
    ? `<span class="ch-av"><img class="sp-photo" src="${escapeHtml(face)}" alt=""></span>`
    : `<span class="ch-av" style="background:${escapeHtml(rpHexA(color, 0.22))};color:${escapeHtml(color)}">${escapeHtml(capInitials(name))}</span>`;
}

// One run of a speaker's phrases as a chat: the face and the name once, each phrase a bubble with its time.
// The bubble is the phrase's element (#seg-<id>, .segment-row): playback lights it, a click on a word plays
// from there, the pencil, a double click or the right-click menu edit it, as in «Текст»
function transcriptChatGroupHtml(group) {
  const speakers = tx.speakers;
  const first = group.segs[0];
  const ids = group.segs.map(x => Number(x.id) || 0);
  const spk = speakers[first.speaker] || { name: first.speaker || 'Speaker', color: '#0A84FF' };
  const options = sortNames(Object.keys(speakers), k => speakers[k].name).map(k =>
    `<option value="${escapeHtml(k)}" ${k === first.speaker ? 'selected' : ''} class="bg-apple-card text-white">${escapeHtml(speakers[k].name)}</option>`).join('');
  const lang = state.activeMeeting && state.activeMeeting.language;
  const bubble = seg => {
    const id = Number(seg.id) || 0;
    const s0 = Number(seg.start) || 0;
    const badge = seg.lang && seg.lang !== lang
      ? `<span class="seg-lang" title="${escapeHtml(t('tipSegLang'))}">${escapeHtml(String(seg.lang).toUpperCase())}</span>` : '';
    return `<div id="seg-${id}" data-start="${s0}" data-end="${Number(seg.end) || 0}" class="segment-row seg-piece ch-bub" data-dblclick="openInlineSegmentEditor" data-dblclick-args='[${id}]'>`
      + `${badge}<span id="seg-text-${id}" class="seg-piece-text">${segBodyHtml(seg)}</span>`
      + `<button data-click="seekPlayer" data-click-args='[${s0}]' class="ch-tm" title="${escapeHtml(t('recListenFrom'))}">${formatTime(s0)}</button>`
      + `<button data-click="openInlineSegmentEditor" data-click-args='[${id}]' class="seg-piece-edit" title="${escapeHtml(t('tipEditSegment'))}" aria-label="${escapeHtml(t('tipEditSegment'))}">${SVG_ICONS.pencil}</button>`
      + '</div>';
  };
  return `
    <div class="segment-group ch-group" data-start="${Number(first.start) || 0}" style="--pc:${cssColor(spk.color, '#0A84FF')}">
      ${txChatAvatar(spk)}
      <div class="ch-body">
        <div class="ch-h">
          <select data-change="changeBlockSpeaker" data-change-args='[${JSON.stringify(ids)}, {"$": "value"}]'
            title="${escapeHtml(t(ids.length > 1 ? 'tipChangeBlockSpeaker' : 'tipChangeSegSpeaker'))}"
            style="color: ${cssColor(spk.color, '#0A84FF')}"
            class="seg-spk bg-transparent text-xs font-semibold focus:outline-none cursor-pointer">${options}</select>
          ${speakers[first.speaker] ? `<button data-click="startInlineSpeakerRename" data-click-args='[${ids[0]}]' class="seg-icon-btn"
            title="${escapeHtml(t('spkRenameOption').replace('{name}', () => speakers[first.speaker].name))}" aria-label="${escapeHtml(t('spkRenameOption').replace('{name}', () => speakers[first.speaker].name))}">${SVG_ICONS.pencil}</button>` : ''}${txSpkAskHtml(first)}
        </div>
        <div class="ch-bubs">${group.segs.map(bubble).join('')}</div>
      </div>
    </div>`;
}

// «↻ Распознать заново…» of «Сведения»: the one dialog of recognition, for the recording shown
function recReconfigure() {
  if (state.activeMeeting) openRecogDialog();
}

// --- «Анализ»: the bar above the cards — the template, the model, «Настроить», «Пересоздать анализ» ---
// (the program keeps no time of an analysis, so the bar does not say when it was made)
function recAnalysisBar() {
  const ai = aiAvailable();
  const sel = document.getElementById('summary-llm-select');
  const opt = sel && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex] : null;
  const busy = anIsBusy('protocol');
  const pending = anLangPending();
  return `<div class="an-sumbar">
      <span class="an-sumbar-k">${escapeHtml(t('recTemplate'))}</span>
      <button class="an-chip" data-click="recTemplateMenu" data-click-args='[{"$": "el"}]' aria-haspopup="menu" title="${escapeHtml(t('recTemplateTip'))}">${escapeHtml(t('sumProtocol'))}${VX_CARET}</button>
      <span class="an-sumbar-k">${escapeHtml(t('recModel'))}</span>
      <button class="an-chip${opt && opt.dataset.off === '1' ? ' an-model-off' : ''}" data-click="openAnalysisMenu" data-click-args='["model", {"$": "el"}]' aria-haspopup="menu" title="${escapeHtml(t('anModelTip'))}">${escapeHtml(opt ? opt.textContent : '—')}${VX_CARET}</button>
      <span class="an-sumbar-k">${escapeHtml(t('recAnLang'))}</span>
      <button class="an-chip" id="an-lang-chip" data-click="recAnalysisLangMenu" data-click-args='[{"$": "el"}]' aria-haspopup="menu" title="${escapeHtml(t('recAnLangTip'))}">${escapeHtml(anLangLabel(anLangShown()))}${VX_CARET}</button>
      <span class="flex-1"></span>
      <button class="an-btn" data-click="openAnalysisMenu" data-click-args='["cfg", {"$": "el"}]' title="${escapeHtml(t('anCfgTip'))}">${escapeHtml(t('anCfg'))}</button>
      <button id="an-regen-btn" class="an-btn${pending && !busy ? ' an-btn-primary' : ''}" data-click="generateSummaryForActiveTab" ${busy ? 'disabled' : ''} ${ai ? '' : 'aria-disabled="true"'} title="${escapeHtml(ai ? t('tipGenerateSummary') : t('anNeedModel'))}">${AI_MARK} ${escapeHtml(busy ? t('anMaking') : pending ? anRegenInLabel(pending) : t('recRegenAnalysis'))}</button>
    </div>`;
}

// The languages an analysis can be asked in: the ones the prompts name (app/ollama_client._LANG_PHRASES;
// tests/test_analysis_lang.py keeps the two lists the same)
const ANALYSIS_LANGS = ['ru', 'en', 'uk', 'be', 'kk', 'de', 'fr', 'es', 'it', 'pt', 'zh', 'ja'];

// The list of the setting «Язык анализа»: «Как в записи», then the languages by name
function fillAnalysisLangSelect(sel, value) {
  if (!sel) return;
  sel.innerHTML = `<option value="auto">${escapeHtml(t('recAnLangAuto'))}</option>`
    + ANALYSIS_LANGS.map(c => `<option value="${c}">${escapeHtml(langName(c))}</option>`).join('');
  sel.value = ANALYSIS_LANGS.includes(value) ? value : 'auto';
}

// A language by name in the interface's language; a recording in several languages (app/analysis_lang.MIXED)
// is analysed in the language of the recording
function anLangLabel(code) {
  return code === 'mixed' ? t('recAnLangAuto') : langName(code);
}

// The language the «Язык» chip shows: the one chosen for the recording, else the summary's when one is made
// (app/analysis_lang.py keeps it), else the one the next analysis is made in
function anLangShown() {
  const m = state.activeMeeting || {};
  if (m.analysis_lang) return m.analysis_lang;
  if (anHasContent('protocol') && m.summary_lang) return m.summary_lang;
  return m.analysis_lang_next || 'ru';
}

// The language the next analysis is made in when it differs from the summary's ('' — none): «Пересоздать анализ»
// then says it («Пересоздать на английском») and is lit, the user presses it (asked by the user: a choice in the
// chip does not make the summary again by itself)
function anLangPending() {
  const m = state.activeMeeting || {};
  if (!anHasContent('protocol')) return '';
  if (!m.summary_lang) return m.analysis_lang || '';  // a summary made before its language was kept
  const next = m.analysis_lang || m.analysis_lang_next || '';
  return next && next !== m.summary_lang ? next : '';
}

// «Пересоздать на английском»: the language in the form the phrase needs (recRegenLangs), else by its name
function anRegenInLabel(code) {
  if (code === 'mixed') return t('recRegenMixed');
  const names = (I18N[state.uiLang] || I18N.ru).recRegenLangs || {};
  return t('recRegenIn').replace('{lang}', () => names[code] || langName(code));
}

// The languages, the summary's marked. A choice is kept for the recording and lights «Пересоздать на …»; the
// summary is made again only by that button. «По умолчанию» gives the choice back to the setting «Язык анализа»
async function recAnalysisLangMenu(el) {
  const m = state.activeMeeting;
  if (!m) return;
  const r = el.getBoundingClientRect();
  // Only the recording's own read gives analysis_lang_next: an answer of another route (a speaker renamed) put in
  // place of the recording has none, and «По умолчанию» lost its language (found by a CI run)
  if (!m.analysis_lang && typeof m.analysis_lang_next !== 'string') {
    try {
      const res = await fetch(`/api/meetings/${m.id}`);
      const data = res.ok ? await readJson(res) : null;
      if (data && typeof data.analysis_lang_next === 'string') m.analysis_lang_next = data.analysis_lang_next;
    } catch (e) { /* the menu goes on without it */ }
    if (state.activeMeeting !== m) return;
  }
  const has = anHasContent('protocol');
  const made = has ? (m.summary_lang || '') : '';  // '' — a summary made before its language was kept
  const pick = async (code) => {
    const res = await fetch(`/api/meetings/${m.id}/analysis-lang`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lang: code }) });
    const data = await readJson(res);
    if (!res.ok) { showError(serverText(data.detail)); return; }
    Object.assign(m, { analysis_lang: data.analysis_lang, analysis_lang_next: data.analysis_lang_next });
    if (state.activeMeeting !== m) return;
    renderSummaryPanel();
  };
  // «По умолчанию · English»: the language the setting gives it now (as in the recording, or a fixed one)
  const auto = m.analysis_lang ? '' : (m.analysis_lang_next || '');
  const items = [{ label: `${t('recAnLangDefault')}${auto ? ` · ${anLangLabel(auto)}` : ''}`, on: !m.analysis_lang, run: () => pick('') },
    { sep: true },
    ...ANALYSIS_LANGS.map(c => ({ label: langName(c), on: m.analysis_lang === c, key: c === made ? t('recAnLangMade') : '', run: () => pick(c) }))];
  setTimeout(() => openTextMenuAt(items, r.left, r.bottom + 6, { maxHeight: 420 }), 0);
}

// «Шаблон ▾»: the overview and the user's own templates (each opens its section), the editor of the templates
function recTemplateMenu(el) {
  const r = el.getBoundingClientRect();
  const tpls = state.summaryTemplates || [];
  const items = [{ label: t('sumProtocol'), on: true, run: () => selectSummaryTab('protocol') },
    ...tpls.map(x => ({ label: x.name, run: () => selectSummaryTab(`tpl:${x.id}`) })),
    { sep: true }, { label: t('anNewTemplate'), run: () => openTemplateDialog(null) },
    { label: t('anAllTemplates'), run: () => openTemplatesEditor() }];
  setTimeout(() => openTextMenuAt(items, r.left, r.bottom + 6), 0);
}

// «Сведения»: «Пересоздать анализ…» opens «Анализ» and makes the overview again (the model chosen there);
// «В другую папку…» is the folder menu of the recording's own menu
function recRegenFromInfo() {
  state.activeSummaryTab = 'protocol';
  openRecordTab('summary');
  generateSummaryForActiveTab();
}
function recMoveFromInfo(el) {
  const m = (state.meetings || []).find(x => state.activeMeeting && x.id === state.activeMeeting.id) || state.activeMeeting;
  if (!m) return;
  const r = el.getBoundingClientRect();
  setTimeout(() => openMoveRecordMenu(m, { right: r.right, bottom: r.bottom }), 0);
}
