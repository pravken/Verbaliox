// «Обработка»: the chip of the top strip (#q-btn, static/parts/workspace.html) and its drawer on the right (#q-pop,
// static/parts/statusbar.html). The chip stands left of «Импорт» in both interface levels: the ring of the job running
// with its step, percent and time left, «+N» for the jobs after it; nothing while nothing runs (Импорт and Запись
// stay where they are: they hang from the right edge). The drawer: «Сейчас» (the job running with its steps
// Звук → Текст → Голоса → Итоги, «Без итогов» and «Остановить»), «Импорт» (each file from the first second: its check,
// its copy, then the steps of its recording), «Дальше» (the waiting jobs), «Готово сегодня» and «Пауза обработки».
// The reasons the queue waits (a meeting, the pause after it, «Фоновая обработка») are jobsHold in static/js/pult.js.
const qd = { open: false, html: '', chip: '', chipHtml: '', doneTimer: null, cancelAt: 0, seq: 0, imports: [], scrollImport: false,
  seen: new Set(), importFailed: false };  // the recordings of the queue since it was last empty: «Готово» only when none of them failed

const QD_STEPS = ['qdStepAudio', 'qdStepText', 'qdStepVoices', 'qdStepSummary'];
const QD_STEP_OF = { queued: 0, downloading: 0, extracting_audio: 0, transcribing: 1, diarizing: 2, summarizing: 3 };
const QD_CHAIN_KINDS = ['transcribe', 'complete', 'analysis'];
const QD_ICON_FILE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
const QD_ICON_WAIT = '<svg class="q-wait-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9" opacity=".45"/><path d="M10 9v6M14 9v6"/></svg>';
const QD_ICON_IDLE = '<svg class="q-wait-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h9"/></svg>';
const QD_ICON_DONE = '<svg class="q-wait-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.6 2.6L16 9.8"/></svg>';

function qdMeeting(id) { return (state.meetings || []).find(m => m.id === id) || {}; }
function qdRunning() { return (state.queue || []).find(q => q.state === 'running'); }
function qdPct(q) {
  const m = qdMeeting(q.id);
  return Math.max(0, Math.min(100, Math.round(Number(m.progress ?? q.progress ?? 0) || 0)));
}
// The step of a job of a recording: by the recording's status (the server's stages), the analysis is «Итоги»
function qdStep(q) {
  if (q.kind === 'analysis') return 3;
  const s = QD_STEP_OF[qdMeeting(q.id).status];
  return s ?? (qdPct(q) > 0 ? 1 : 0);
}
// The analysis waiting after the transcription running: «Без итогов» cancels it, so it is no row of «Дальше»
function qdFollower(run) {
  return run ? (state.queue || []).find(x => x !== run && x.id === run.id && x.kind === 'analysis' && x.state !== 'running') : null;
}
function qdNextItems(run) {
  const follow = qdFollower(run);
  return (state.queue || []).filter(x => x !== run && x !== follow);
}
// Minutes left of the job running (jobTiming in static/js/library.js), or null while it cannot be told
function qdLeftMin(q, pct) {
  const tm = typeof jobTiming === 'function' && q.started_at ? jobTiming(q, pct) : null;
  return tm && tm.remaining != null ? Math.round(tm.remaining / 60) : null;
}
// A section, the tasks, a title or a check made by hand (app/transcriber.run_section_job): not a step of a
// transcription, and with no percent of its own — its stage says how far it is
function qdHand(q) { return !!(q && q.hand); }
function qdLabel(q) {
  return QD_CHAIN_KINDS.includes(q.kind) && !qdHand(q) ? t(QD_STEPS[qdStep(q)]) : queueKindLabel(q);
}
// The state of a waiting job, as the queue's window said it
function qdWaitText(q) {
  if (q.cancelling) return t('queueCancelling');
  if (q.follows) return t('queueAfterTranscribe');
  if (state.queuePaused) return t('queuePausedItem');
  return holdItemText(q, 'jobsWaitMeeting') || t('queueWaiting').replace('{n}', () => q.position);
}
function qdRing(pct) { return `<span class="q-ring" style="--p:${Math.max(0, Math.min(100, pct || 0))}" aria-hidden="true"></span>`; }

// --- Import: a row for each file at once, then its copy and the steps of its recording ---
// phase: check (the file is looked at), wait (its turn to be copied), copy (pct), save (sent, the program writes it),
// made (a recording: mids), error (text)
function qdImportStart(list, phase) {
  const rows = list.map(x => ({ id: ++qd.seq, name: x.name || '', size: x.size || 0, phase, pct: 0, mids: [], error: '', at: Date.now() }));
  qd.imports.push(...rows);
  // at most 30 rows: the settled ones go first (found in a review: more than 30 files at once lost the first rows,
  // still being copied)
  while (qd.imports.length > 30) {
    const i = qd.imports.findIndex(qdImportSettled);
    if (i < 0) break;
    qd.imports.splice(i, 1);
  }
  openQueueDrawer(true);
  renderQueueChip();  // the import at once, over a «Готово» of the job before that was still shown
  return rows;
}
function qdImportChanged() {
  renderQueueChip();
  renderQueueDrawer();
}
function qdImportMade(rows, created) {
  const ids = (created || []).map(c => c.id).filter(id => id != null);
  rows.forEach((row, i) => {
    row.phase = 'made';
    row.pct = 100;
    row.mids = ids.length === rows.length ? [ids[i]] : i === 0 ? ids : [];
  });
  qdImportChanged();
}
function qdImportFailed(rows, text) {
  rows.forEach(row => { row.phase = 'error'; row.error = text || t('errorGeneric'); });
  qd.importFailed = true;
  qdImportChanged();
}
function qdImportDrop(rows) {
  const gone = new Set(rows.map(r => r.id));
  qd.imports = qd.imports.filter(r => !gone.has(r.id));
  qdImportChanged();
}
function qdImportRemove(id) { qdImportDrop(qd.imports.filter(r => r.id === id)); }
// What is still being checked or copied (the chip tells about it when no job runs)
function qdImportBusy() { return qd.imports.filter(r => ['check', 'wait', 'copy', 'save'].includes(r.phase)); }
// A row whose recording is finished (or that failed) leaves the list when the drawer closes
function qdImportSettled(row) {
  if (row.phase === 'error') return true;
  if (row.phase !== 'made') return false;
  return !row.mids.length || row.mids.every(id => DONE_STATUSES.includes(qdMeeting(id).status));
}

// The steps of a file in a line; the last step done carries «✓» (the others done are green), so it stays one line
function qdChain(steps) {
  const last = steps.map(([, st]) => st).lastIndexOf('done');
  return `<div class="qd-chain">${steps.map(([key, st], i) => `<span class="${st}">${i === last ? '✓ ' : ''}${escapeHtml(t(key))}</span>`).join('')}</div>`;
}
function qdImportRow(row) {
  const keys = ['qdStepCopy', 'qdStepAudio', 'qdStepText', 'qdStepSummary'];
  let chain = '', pct = '', mini = '', x = false;
  const steps = (on, done) => keys.map((k, i) => [k, i < done ? 'done' : i === on ? 'on' : '']);
  if (row.phase === 'check') {
    chain = `<div class="qd-chain"><span class="qd-chk"><span class="qd-spin" aria-hidden="true"></span>${escapeHtml(t('qdCheck'))}</span></div>`;
  } else if (row.phase === 'wait') {
    chain = qdChain(steps(-1, 0));
    pct = `<span class="qd-dim">${escapeHtml(t('qdWaits'))}</span>`;
  } else if (row.phase === 'copy' || row.phase === 'save') {
    const p = row.phase === 'save' ? 100 : row.pct;
    chain = qdChain(steps(0, 0));
    pct = `${p}%`;
    mini = `<div class="qd-mini"><i style="width:${Math.max(2, p)}%"></i></div>`;
  } else if (row.phase === 'error') {
    chain = `<div class="qd-chain"><span class="qd-err">${escapeHtml(row.error)}</span></div>`;
    x = true;
  } else {
    x = true;
    const id = row.mids[0];
    const m = id != null ? qdMeeting(id) : {};
    const q = (state.queue || []).find(j => j.id === id && j.state === 'running');
    if (m.status === 'completed') {
      chain = qdChain(steps(-1, 4));
      pct = `<span class="qd-okt">${escapeHtml(t('qdDoneShort'))}</span>`;
    } else if (m.status === 'added') {
      chain = qdChain(steps(-1, 1));
      pct = `<span class="qd-dim">${escapeHtml(t('qdAdded'))}</span>`;
    } else if (m.status === 'failed' || m.status === 'cancelled') {
      chain = qdChain(steps(-1, 1));
      pct = `<span class="${m.status === 'failed' ? 'qd-err' : 'qd-dim'}">${escapeHtml(t(m.status === 'failed' ? 'qdFailed' : 'qdCancelled'))}</span>`;
    } else if (q) {
      // Звук, Текст (with the voices), Итоги
      const s = qdStep(q), on = s === 0 ? 1 : s === 3 ? 3 : 2;
      const p = qdPct(q);
      chain = qdChain(steps(on, on));
      pct = `${p}%`;
      mini = `<div class="qd-mini"><i style="width:${Math.max(2, p)}%"></i></div>`;
    } else {
      chain = qdChain(steps(-1, 1));
      pct = `<span class="qd-dim">${escapeHtml(t(id != null ? 'qdQueued' : 'qdDoneShort'))}</span>`;
    }
  }
  const more = row.mids.length > 1 ? ` <span class="qd-dim">${escapeHtml(plural(row.mids.length, t('impItemsForms')))}</span>` : '';
  const open = row.phase === 'made' && row.mids.length ? pageCall('click', 'queueOpen', [row.mids[0]]) + ' role="button" tabindex="0"' : '';
  const tip = t('qdRemoveRow');
  return `<div class="qd-row qd-imp-row${open ? ' qd-link' : ''}" ${open}><span class="qd-ic">${QD_ICON_FILE}</span>`
    + `<span class="qd-rn"><span class="qd-name">${escapeHtml(row.name)}${more}</span>${chain}${mini}</span>`
    + `<span class="qd-pct">${pct}</span>`
    + `<button type="button" ${pageCall('click', 'stopThen', [{ $: 'event' }, 'qdImportRemove', row.id])} class="q-x${x ? '' : ' invisible'}" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}">✕</button></div>`;
}

// --- The chip ---
function renderQueueChip() {
  const btn = document.getElementById('q-btn');
  if (!btn) return;
  const items = state.queue || [];
  const run = qdRunning();
  const busy = qdImportBusy();
  const more = qdNextItems(run).length;
  let kind = '', lead = '', long = '', short = '', tip = '';
  if (items.length || busy.length) {
    clearTimeout(qd.doneTimer);
    qd.doneTimer = null;
    items.forEach(q => qd.seen.add(q.id));
  }
  // «Готово» only when what was done went well: not after a failed job, a failed import or a file already there
  const wentWrong = () => [...qd.seen].some(id => ['failed', 'cancelled'].includes(qdMeeting(id).status))
    || qd.importFailed;
  if (run) {
    const pct = qdPct(run), mins = run.cancelling ? null : qdLeftMin(run, pct);
    const left = mins == null ? '' : mins < 1 ? t('qChipLeftUnder') : t('qChipLeft').replace('{n}', () => mins);
    kind = 'run';
    lead = qdHand(run) ? '<span class="q-ring q-spin" aria-hidden="true"></span>' : qdRing(pct);
    long = run.cancelling ? t('queueCancelling') : qdHand(run) ? qdLabel(run) : `${qdLabel(run)} ${pct}%${left ? ` · ${left}` : ''}`;
    short = qdHand(run) ? '…' : `${pct}%`;
    tip = `${run.title || ''} · ${long}`;
  } else if (busy.length) {
    const row = busy.find(r => r.phase === 'copy' || r.phase === 'save') || busy[0];
    const pct = row.phase === 'save' ? 100 : row.phase === 'copy' ? row.pct : 0;
    kind = 'run';
    lead = qdRing(pct);
    long = row.phase === 'check' ? t('qdCheck') : `${t('qdStepCopy')} ${pct}%`;
    short = `${pct}%`;
    tip = `${row.name} · ${long}`;
  } else if (items.length) {
    kind = 'wait';
    lead = QD_ICON_WAIT;
    long = jobsHoldShort() || t('islandWaiting');
    short = String(items.length);
    tip = jobsHold() || long;
  } else if (qd.chip && qd.chip !== 'done' && qd.chip !== 'idle' && !qd.doneTimer && Date.now() - qd.cancelAt > 20000
             && !wentWrong()) {
    // the last job ended while the chip was in sight: «Готово» for a moment
    kind = 'done';
    lead = QD_ICON_DONE;
    long = short = t('islandDone');
    tip = long;
    qd.doneTimer = setTimeout(() => { qd.doneTimer = null; qd.chip = ''; renderQueueChip(); }, 2600);
    qd.seen.clear();
    qd.importFailed = false;
  } else if (qd.doneTimer) {
    return;  // «Готово» is shown
  } else {
    // nothing in work: the chip stays, so the queue opens at any time (its pause, what was done today; asked by the user)
    const paused = !!state.queuePaused;
    kind = 'idle';
    qd.seen.clear();
    qd.importFailed = false;
    lead = paused ? QD_ICON_WAIT : QD_ICON_IDLE;
    long = short = t(paused ? 'qChipPaused' : 'qChipIdle');
    tip = t(paused ? 'qChipPausedTip' : 'qChipIdleTip');
  }
  const moreN = kind === 'run' ? more : 0;
  const html = kind ? `${lead}<span class="q-long">${escapeHtml(long)}</span><span class="q-short">${escapeHtml(short)}</span>`
    + (moreN ? `<span class="q-more">${escapeHtml(t('islandMore').replace('{n}', () => moreN))}</span>` : '') : '';
  const sig = kind + html;
  if (sig === qd.chip + (qd.chipHtml || '')) return;
  const appear = btn.classList.contains('hidden') && !!kind;
  qd.chip = kind;
  qd.chipHtml = html;
  btn.innerHTML = html;
  btn.className = `qchip${kind ? ` q-${kind}` : ' hidden'}`;
  const label = [t('qdTitle'), tip, moreN ? t('islandMoreSolo').replace('{n}', () => moreN) : ''].filter(Boolean).join(' · ');
  btn.title = label;
  btn.setAttribute('aria-label', label);
  if (appear && typeof animateIn === 'function') animateIn(btn);
}
// A job or the whole queue cancelled: it ends without «Готово» (the jobs may still be listed a moment while they stop)
function queueCancelled() { qd.cancelAt = Date.now(); }

// --- The drawer ---
function qdNowHtml(run) {
  const m = qdMeeting(run.id);
  const pct = qdPct(run);
  const hand = qdHand(run);
  const chain = QD_CHAIN_KINDS.includes(run.kind) && !hand;
  const follow = qdFollower(run);
  const step = chain ? qdStep(run) : -1;
  // «Итоги» comes only when an analysis follows (or runs)
  const summary = run.kind === 'analysis' || !!follow;
  // «Голоса» and «Итоги» of a transcription, not begun yet, turn off and on by a click (asked by the user: what to
  // prepare chosen right here); off: struck out (set_queue_step in app/transcriber.py)
  const voices = run.voices !== false;
  const steps = chain ? `<ol class="qd-steps">${QD_STEPS.map((k, i) => {
    const off = (i === 2 && !voices) || (i === 3 && !summary);
    const cls = i < step ? 'done' : i === step ? 'on' : off ? 'skip' : '';
    const dot = cls === 'done' ? '✓' : cls === 'on' ? '<i></i>' : '';
    const inner = `<span class="qd-dot">${dot}</span>${escapeHtml(t(k))}`;
    const can = run.kind === 'transcribe' && !run.cancelling && i > step && i >= 2;
    if (!can) return `<li class="${cls}">${inner}</li>`;
    const key = i === 2 ? 'voices' : 'summary';
    const tip = t(`qdStep_${key}_${off ? 'on' : 'off'}`);
    return `<li class="${[cls, 'qd-can'].filter(Boolean).join(' ')}"><button type="button" class="qd-st-btn" aria-pressed="${!off}" title="${escapeHtml(tip)}" `
      + `${pageCall('click', 'qdToggleStep', [Number(run.id) || 0, key, off])}>${inner}</button></li>`;
  }).join('')}</ol>` : '';
  const mins = run.cancelling ? null : qdLeftMin(run, pct);
  const left = mins == null ? '' : mins < 1 ? t('qdLeftUnder') : t('qdLeft').replace('{n}', () => mins);
  const stage = run.cancelling ? t('queueCancelling') : serverText(m.stage_text || run.stage_text || '') || queueKindLabel(run);
  const cancel = queueCancelCall(run);
  return `<div class="qd-sec">${escapeHtml(t('qdNow'))}</div>`
    + `<div class="qd-now" data-kind="${escapeHtml(run.kind || '')}">`
    + `<div class="qd-title"><button type="button" class="qd-n" ${pageCall('click', 'queueOpen', [run.id])} title="${escapeHtml(t('jobsOpenTip').replace('{title}', () => run.title || ''))}">${escapeHtml(run.title || '')}</button>`
    + `<span class="qd-kind">${escapeHtml(queueKindLabel(run))}</span></div>`
    + steps
    + (hand ? '<div class="qd-prog qd-busy"><i></i></div>' : `<div class="qd-prog"><i style="width:${Math.max(2, pct)}%"></i></div>`)
    + `<div class="qd-meta"><span class="qd-stage">${escapeHtml(stage)}${hand ? '' : ` · ${pct}%`}</span><span class="qd-left">${escapeHtml(hand ? '' : left)}</span></div>`
    + `<div class="qd-acts">`
    // «Пауза» of the whole queue next to «Остановить» (reported by the user: only a switch at the foot of the drawer,
    // out of sight); «Без итогов» left: the step «Итоги» turns the analysis off, «Остановить» breaks one running off
    + `<button type="button" class="st-btn st-btn-sm qd-pause-btn" aria-pressed="${!!state.queuePaused}" ${run.cancelling ? 'disabled' : 'data-click="toggleQueuePause"'} `
    + `title="${escapeHtml(t(state.queuePaused ? 'qdResumeHint' : 'qdPauseHint'))}">${escapeHtml(t(state.queuePaused ? 'qdResumeBtn' : 'qdPauseBtn'))}</button>`
    + `<button type="button" class="st-btn st-btn-sm qd-stop" ${run.cancelling ? 'disabled' : pageCall('click', cancel.fn, [Number(run.id) || 0])} title="${escapeHtml(cancel.tip)}">${escapeHtml(t('qdStop'))}</button>`
    + `</div></div>`;
}

// A step of the transcription running turned off or on: shown at once, the queue read again after
async function qdToggleStep(id, step, on) {
  const run = (state.queue || []).find(q => q.id === id && q.kind === 'transcribe');
  if (run && step === 'voices') run.voices = on;
  if (step === 'summary' && !on) state.queue = (state.queue || []).filter(q => !(q.id === id && q.kind === 'analysis' && q.state !== 'running'));
  if (step === 'summary' && on && run) state.queue = [...(state.queue || []), { ...run, kind: 'analysis', follows: true, state: 'waiting', key: `${id}:analysis` }];
  renderQueueDrawer();
  const res = await fetch(`/api/queue/${Number(id) || 0}/step`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ step, on: !!on }) }).catch(() => null);
  if (!res || !res.ok) showError(res ? errorText(await readJson(res), res) : t('errorGeneric'));
  if (typeof loadQueue === 'function') await loadQueue().catch(() => {});
  renderQueueDrawer();
}

function qdNextRow(q) {
  const held = !q.cancelling && !state.queuePaused && !(typeof economyOn === 'function' && economyOn()) && !!holdItemText(q, 'jobsWaitMeeting');
  const cancel = queueCancelCall(q);
  const tipGo = t(q.kind === 'transcribe' && state.queueMeeting && !q.forced ? 'jobsRunNowTip' : q.window && !q.forced ? 'jobsRunNowWindowTip' : 'jobsRunNowCaptionsTip');
  const tip = t('jobsOpenTip').replace('{title}', () => q.title || '');
  return `<div class="qd-row qd-link" data-kind="${escapeHtml(q.kind || '')}" ${pageCall('click', 'queueOpen', [q.id])} role="button" tabindex="0" title="${escapeHtml(tip)}">`
    + `<span class="qd-pos">${q.follows ? '' : escapeHtml(String(q.position || ''))}</span>`
    + `<span class="qd-rn"><span class="qd-name">${escapeHtml(q.title || '')}</span><small><b>${escapeHtml(queueKindLabel(q))}</b> · <span class="qd-val">${escapeHtml(qdWaitText(q))}</span></small></span>`
    + (held ? `<button type="button" class="st-btn st-btn-sm qd-go" ${pageCall('click', 'stopThen', [{ $: 'event' }, 'jobsRunNow', Number(q.id) || 0])} title="${escapeHtml(tipGo)}">${escapeHtml(t('jobsRunNow'))}</button>` : '')
    + `<button type="button" ${pageCall('click', 'stopThen', [{ $: 'event' }, cancel.fn, Number(q.id) || 0])} class="q-x${q.cancelling ? ' invisible' : ''}" title="${escapeHtml(cancel.tip)}" aria-label="${escapeHtml(cancel.tip)}">✕</button>`
    + '</div>';
}

// Finished today: the newest first, a click opens the recording
function qdDoneToday() {
  const day = new Date();
  const ymd = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  return (state.meetings || []).filter(m => m.status === 'completed' && String(m.completed_at || '').startsWith(ymd))
    .sort((a, b) => String(b.completed_at).localeCompare(String(a.completed_at))).slice(0, 5);
}
function qdDoneRow(m) {
  const time = String(m.completed_at || '').slice(11, 16);
  const what = t(m.has_summary ? 'qdDoneSummary' : 'qdDoneText');
  return `<div class="qd-row qd-link" ${pageCall('click', 'queueOpen', [m.id])} role="button" tabindex="0" title="${escapeHtml(t('jobsOpenTip').replace('{title}', () => m.title || ''))}">`
    + `<span class="qd-ok" aria-hidden="true">✓</span><span class="qd-rn"><span class="qd-name">${escapeHtml(m.title || '')}</span><small>${escapeHtml(what)}${time ? ` · ${escapeHtml(time)}` : ''}</small></span>`
    + `<span class="qd-open">${escapeHtml(t('qdOpen'))}</span></div>`;
}

// A model downloading (the drawer «Модели», models_drawer.js): one row with its percent, a click opens that drawer
const QD_ICON_DOWN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10.5l5 5 5-5M5 20h14"/></svg>';
function qdModelsRow(list) {
  const d = list[0];
  const pct = Math.max(0, Math.min(100, Math.round(Number(d.pct) || 0)));
  const more = list.length > 1 ? ` <span class="qd-dim">${escapeHtml(t('islandMore').replace('{n}', () => list.length - 1))}</span>` : '';
  return `<div class="qd-sec">${escapeHtml(t('qdModels'))}</div>`
    + `<div class="qd-list" id="qd-models"><div class="qd-row qd-link" data-click="openModelsDrawer" role="button" tabindex="0" title="${escapeHtml(t('qdModelsTip'))}">`
    + `<span class="qd-ic">${QD_ICON_DOWN}</span><span class="qd-rn"><span class="qd-name">${escapeHtml(d.name)}${more}</span>`
    + `<div class="qd-mini"><i style="width:${Math.max(2, pct)}%"></i></div></span><span class="qd-pct">${pct}%</span></div></div>`;
}

function renderQueueDrawer() {
  const pop = document.getElementById('q-pop');
  if (!pop || !qd.open) return;
  const items = state.queue || [];
  const run = qdRunning();
  const next = qdNextItems(run);
  const hold = jobsHold();
  const done = qdDoneToday();
  const sub = items.length || qdImportBusy().length ? t('qdSubBusy') : '';
  let html = `<div class="qd-head"><h4 id="q-pop-title">${escapeHtml(t('qdTitle'))}</h4><span class="qd-sub">${escapeHtml(sub)}</span>`
    + `<button type="button" class="q-close" data-click="closeQueueDrawer" title="${escapeHtml(t('close'))}" aria-label="${escapeHtml(t('close'))}">✕</button></div>`;
  if (hold) html += `<div class="qd-note qd-hold">${escapeHtml(hold)}</div>`;
  if (run) html += qdNowHtml(run);
  if (qd.imports.length) {
    html += `<div class="qd-sec" id="qd-imp-sec">${escapeHtml(t('qdImport'))} <span class="qd-dim">${escapeHtml(plural(qd.imports.length, t('impItemsForms')))}</span></div>`
      + `<div class="qd-list qd-imp">${qd.imports.map(qdImportRow).join('')}</div>`;
  }
  const models = typeof modelDownloadsNow === 'function' ? modelDownloadsNow() : [];
  if (models.length) html += qdModelsRow(models);
  if (next.length) {
    html += `<div class="qd-sec">${escapeHtml(t('qdNext'))} <span class="qd-dim">${next.length}</span></div>`
      + `<div class="qd-list qd-next">${next.map(qdNextRow).join('')}</div>`;
  }
  if (!run && !next.length && !qd.imports.length && !models.length) {
    html += `<div class="qd-empty"><b>${escapeHtml(t('qdIdle'))}</b><span>${escapeHtml(t(state.queuePaused ? 'qdIdlePaused' : 'qdIdleHint'))}</span></div>`;
  }
  if (done.length) {
    html += `<div class="qd-sec">${escapeHtml(t('qdDone'))} <span class="qd-dim">${done.length}</span></div>`
      + `<div class="qd-list qd-done">${done.map(qdDoneRow).join('')}</div>`;
  }
  const paused = !!state.queuePaused;
  // the switch of the pause while nothing runs (a job running has «Пауза» / «Продолжить» on its card)
  if (!run) html += `<div class="qd-foot"><label class="qd-pause"><input type="checkbox" role="switch" class="vs-switch" id="qd-pause" data-change="toggleQueuePause"${paused ? ' checked' : ''}>`
    + `<span>${escapeHtml(t('qdPause'))}<small>${escapeHtml(t('qdPauseHint'))}</small></span></label>`
    + (items.length ? `<button type="button" data-click="cancelWholeQueue" class="st-btn st-btn-sm st-btn-ghost qd-cancel-all">${escapeHtml(t('queueCancelAllOk'))}</button>` : '')
    + '</div>';
  else if (items.length > 1) html += `<div class="qd-foot"><span class="flex-1"></span><button type="button" data-click="cancelWholeQueue" class="st-btn st-btn-sm st-btn-ghost qd-cancel-all">${escapeHtml(t('queueCancelAllOk'))}</button></div>`;
  if (html === qd.html) return;
  qd.html = html;
  const keep = pop.scrollTop;
  pop.innerHTML = html;
  pop.scrollTop = keep;
  if (qd.scrollImport) {
    qd.scrollImport = false;
    // the import in sight: scrolled to only when it begins below the fold
    const sec = document.getElementById('qd-imp-sec');
    if (sec && sec.offsetTop + 120 > pop.scrollTop + pop.clientHeight) pop.scrollTop = Math.max(0, sec.offsetTop - 60);
  }
}

// Under the strip, down to the status bar, at the right edge of the window: «Обработка», «Модели» (models_drawer.js)
// and «Уведомления» (notices.js), one of them at a time
function placeQueueDrawer() { placeDrawer(document.getElementById('q-pop')); }
function closeOtherDrawers(keep) {
  if (keep !== 'q-pop') closeQueueDrawer();
  if (keep !== 'md-pop' && typeof closeModelsDrawer === 'function') closeModelsDrawer();
  if (keep !== 'nt-pop' && typeof closeNoticeDrawer === 'function') closeNoticeDrawer();
}
function placeDrawer(pop) {
  if (!pop) return;
  const strip = document.getElementById('app-strip');
  const bar = document.getElementById('app-statusbar');
  const top = strip && strip.getClientRects().length ? zpx(strip.getBoundingClientRect().bottom) : 0;
  const bottom = bar && bar.getClientRects().length ? Math.max(0, viewH() - zpx(bar.getBoundingClientRect().top)) : 0;
  pop.style.top = `${Math.round(top)}px`;
  pop.style.bottom = `${Math.round(bottom)}px`;
}

function openQueueDrawer(toImport) {
  const pop = document.getElementById('q-pop');
  if (!pop) return;
  if (toImport) qd.scrollImport = true;
  if (qd.open) { renderQueueDrawer(); return; }
  if (typeof closeLoadPop === 'function') closeLoadPop();
  closeOtherDrawers('q-pop');
  qd.open = true;
  qd.html = '';
  pop.classList.remove('hidden');
  document.getElementById('q-btn')?.setAttribute('aria-expanded', 'true');
  placeQueueDrawer();
  renderQueueDrawer();
  if (typeof loadQueue === 'function') loadQueue().catch(() => {});
}
function closeQueueDrawer() {
  if (!qd.open) return;
  qd.open = false;
  document.getElementById('q-pop')?.classList.add('hidden');
  document.getElementById('q-btn')?.setAttribute('aria-expanded', 'false');
  qd.imports = qd.imports.filter(r => !qdImportSettled(r));
}
function toggleQueueDrawer() {
  if (qd.open) closeQueueDrawer();
  else openQueueDrawer();
}
function queueOpen(id) {
  closeQueueDrawer();
  openMeeting(id);
}

// A click outside (not in a question the drawer asked) closes the drawer; Escape is the registry's (VX_LAYERS, core.js)
document.addEventListener('pointerdown', e => {
  if (qd.open && !e.target.closest('#q-pop, #q-btn, #sb-queue, .macos-menu, .modal-backdrop')) closeQueueDrawer();
});
window.addEventListener('resize', () => { if (qd.open) placeQueueDrawer(); });
