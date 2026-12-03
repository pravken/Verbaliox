// «Модели»: the drawer at the right edge in the look of «Обработка» (static/js/queue.js), opened by the downloads of
// the status bar (#sb-dl), by «Загрузки и установленные» of Settings → Модели речи and by the row «Загрузка моделей»
// of «Обработка». «Сейчас»: the model downloading with its steps Место → Загрузка → Проверка → Готово, the bar, the
// size done and the time left, «Отменить» (the downloads have no pause: a cancelled one goes on from the files
// already fetched next time; a model of GigaAM/Parakeet cannot be stopped). «Дальше»: the models asked for while
// another of the same source was downloading (the server downloads one Whisper model and one Ollama model at a time):
// each starts when its source is free. «Установлены»: the models on the disk with their size and «Удалить».
// The drawer reads /api/models/status and /api/ollama/status while it is open or a download runs, and tells the
// notifications (notices.js) when a model is installed or its download failed.
const md = { open: false, html: '', queue: [], seq: 0, rate: {}, prev: new Map(), busy: false, ollamaAt: 0 };

const MD_STEPS = ['mdStepPlace', 'mdStepLoad', 'mdStepCheck', 'mdStepDone'];
const MD_ICON_SPEECH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2"/></svg>';
const MD_ICON_AI = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M10 3l1.7 5.1 5.1 1.7-5.1 1.7L10 16.6l-1.7-5.1-5.1-1.7 5.1-1.7z"/><path d="M18 14l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/></svg>';

function mdOllama() { return state.lastOllama || (state.system || {}).ollama || {}; }
function mdIsTranslator(id) { return (mdOllama().translate_catalog || []).some(m => m.id === id || m.installed_as === id); }
function mdWhat(src, id) {
  if (src !== 'ollama') return t('mdForSpeech');
  return t(mdIsTranslator(id) ? 'mdForTranslate' : 'mdForSummary');
}
// Megabytes as the page writes sizes («1,4 ГБ», «310 МБ»)
function mdSize(mb) {
  mb = Number(mb) || 0;
  if (mb <= 0) return '';
  return uiSizeText(mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(mb))} MB`);
}

// What downloads now, from the three sources: a Whisper model (with the model of the voices), a GigaAM or Parakeet
// model (no size done: its percent is the size of its folder), a model of Ollama
function mdNow() {
  const out = [];
  const w = state.whisperPullState || {};
  if (w.active && w.model_id) {
    out.push({ src: 'whisper', id: w.model_id, pct: Number(w.progress) || 0, done: Number(w.downloaded_mb) || 0,
      total: Number(w.total_mb) || 0, status: w.status || '', cancel: w.for_job ? 'job' : 'yes' });
  }
  const o = state.ollamaPullState || {};
  if (o.active && o.model) {
    out.push({ src: 'ollama', id: o.model, pct: Number(o.progress) || 0, done: Number(o.downloaded_mb) || 0,
      total: Number(o.total_mb) || 0, status: o.status || '', cancel: 'yes' });
  }
  for (const m of state.whisperCatalog || []) {
    if (m.engine !== 'onnx' || !m.downloading) continue;
    const pct = Number(m.progress) || 0;
    out.push({ src: 'onnx', id: m.id, pct, done: (Number(m.size_mb) || 0) * pct / 100, total: Number(m.size_mb) || 0, status: '', cancel: 'no' });
  }
  return out;
}
function mdKey(d) { return `${d.src}:${d.id}`; }

// The step of a download: the space and the list of files first, then the bytes, then the check of what came
function mdStep(d) {
  const s = String(d.status || '').toLowerCase();
  if (d.pct >= 99 || /verifying|writing manifest|success|настройка шаблона|проверка/.test(s)) return 2;
  if (d.done > 0 || d.pct > (d.src === 'ollama' ? 8 : 2)) return 1;
  return 0;
}

// Minutes left by the pace since the drawer first saw this download (null until it can be told)
function mdLeftMin(d) {
  const key = mdKey(d), now = Date.now();
  let r = md.rate[key];
  if (!r || d.pct < r.p0) r = md.rate[key] = { t0: now, p0: d.pct };
  const sec = (now - r.t0) / 1000, gone = d.pct - r.p0;
  if (sec < 5 || gone < 1 || d.pct >= 99) return null;
  return (100 - d.pct) * sec / gone / 60;
}

function mdNowHtml(d) {
  const step = mdStep(d);
  const pct = Math.max(0, Math.min(100, Math.round(d.pct)));
  const steps = `<ol class="qd-steps">${MD_STEPS.map((k, i) => {
    const cls = i < step ? 'done' : i === step ? 'on' : '';
    return `<li class="${cls}"><span class="qd-dot">${cls === 'done' ? '✓' : cls === 'on' ? '<i></i>' : ''}</span>${escapeHtml(t(k))}</li>`;
  }).join('')}</ol>`;
  const size = d.total ? `${t('mdOf').replace('{done}', () => mdSize(d.done) || '0').replace('{total}', () => mdSize(d.total))} · ` : '';
  const mins = mdLeftMin(d);
  const left = mins == null ? '' : mins < 1 ? t('qdLeftUnder') : t('qdLeft').replace('{n}', () => Math.max(1, Math.round(mins)));
  const tip = t(d.cancel === 'yes' ? 'mdCancelTip' : d.cancel === 'job' ? 'mdCancelJob' : 'mdCancelNone');
  return `<div class="qd-now" data-src="${escapeHtml(d.src)}">`
    + `<div class="qd-title"><span class="qd-n md-n">${escapeHtml(formatModelName(d.id))} <span class="qd-dim">${escapeHtml(mdWhat(d.src, d.id))}</span></span>`
    + `<span class="qd-kind">${escapeHtml(mdSize(d.total))}</span></div>`
    + steps
    + `<div class="qd-prog"><i style="width:${Math.max(2, pct)}%"></i></div>`
    + `<div class="qd-meta"><span class="qd-stage">${escapeHtml(size)}${pct}%</span><span class="qd-left">${escapeHtml(left)}</span></div>`
    + `<div class="qd-acts md-acts"><button type="button" class="st-btn st-btn-sm qd-stop" ${d.cancel === 'yes' ? pageCall('click', 'mdCancel', [d.src, d.id]) : 'disabled'} title="${escapeHtml(tip)}">${escapeHtml(t('mdCancel'))}</button></div>`
    + `</div>`;
}

function mdQueueRow(q, i) {
  const tip = t('mdRemoveQueued');
  return `<div class="qd-row md-row" data-src="${escapeHtml(q.src)}"><span class="qd-pos">${i + 1}</span>`
    + `<span class="qd-rn"><span class="qd-name">${escapeHtml(formatModelName(q.id))}</span><small>${escapeHtml(mdWhat(q.src, q.id))} · ${escapeHtml(t('mdQueued'))}</small></span>`
    + `<span class="md-size">${escapeHtml(q.size || '')}</span>`
    + `<button type="button" ${pageCall('click', 'mdUnqueue', [q.n])} class="q-x" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}">✕</button></div>`;
}

// The models on the disk: the speech models (Whisper, GigaAM, Parakeet), then the models of Ollama
function mdInstalled() {
  const out = [];
  for (const m of state.whisperCatalog || []) {
    if (!m.installed) continue;
    out.push({ src: m.engine === 'onnx' ? 'onnx' : 'whisper', id: m.id, size: mdSize(m.disk_mb || m.size_mb) || uiSizeText(m.size || ''),
      del: m.engine === 'onnx' ? 'deleteOnnxModel' : 'deleteWhisperModel' });
  }
  const ol = mdOllama();
  const local = text => (/^(Локальная|Local)$/i.test(String(text || '')) ? '' : uiSizeText(text || ''));
  for (const m of [...(ol.catalog || []), ...(ol.translate_catalog || [])]) {
    if (!m.installed) continue;
    const id = m.installed_as || m.id;
    if (out.some(x => x.src === 'ollama' && x.id === id)) continue;
    out.push({ src: 'ollama', id, size: local(m.size), del: 'deleteOllamaModel' });
  }
  return out;
}
function mdInstalledRow(m) {
  return `<div class="qd-row md-row" data-src="${escapeHtml(m.src)}"><span class="qd-ok" aria-hidden="true">✓</span>`
    + `<span class="qd-rn"><span class="qd-name">${escapeHtml(formatModelName(m.id))}</span><small>${escapeHtml(mdWhat(m.src, m.id))}</small></span>`
    + `<span class="md-size">${escapeHtml(m.size)}</span>`
    + `<button type="button" class="md-del" ${pageCall('click', 'mdDelete', [m.del, m.id])} title="${escapeHtml(t('tipDeleteModel'))}">${escapeHtml(t('mdDelete'))}</button></div>`;
}

function renderModelsDrawer() {
  const pop = document.getElementById('md-pop');
  if (!pop || !md.open) return;
  const now = mdNow();
  const inst = mdInstalled();
  let html = `<div class="qd-head"><h4 id="md-pop-title">${escapeHtml(t('mdTitle'))}</h4><span class="qd-sub">${escapeHtml(now.length ? t('mdSub') : '')}</span>`
    + `<button type="button" class="q-close" data-click="closeModelsDrawer" title="${escapeHtml(t('close'))}" aria-label="${escapeHtml(t('close'))}">✕</button></div>`;
  html += `<div class="qd-sec">${escapeHtml(t('qdNow'))}</div>`;
  html += now.length ? now.map(mdNowHtml).join('') : `<div class="qd-note qd-empty">${escapeHtml(t('mdNothingNow'))}</div>`;
  if (md.queue.length) {
    html += `<div class="qd-sec">${escapeHtml(t('qdNext'))} <span class="qd-dim">${md.queue.length}</span></div>`
      + `<div class="qd-list" id="md-next">${md.queue.map(mdQueueRow).join('')}</div>`;
  }
  html += `<div class="qd-sec">${escapeHtml(t('mdInstalled'))} <span class="qd-dim">${inst.length}</span></div>`
    + (inst.length ? `<div class="qd-list" id="md-inst">${inst.map(mdInstalledRow).join('')}</div>`
      : `<div class="qd-note qd-empty">${escapeHtml(t('mdNoneInstalled'))}</div>`);
  html += `<div class="qd-foot md-foot"><button type="button" class="st-btn st-btn-sm st-btn-ghost" data-click="mdOpenSettings">${escapeHtml(t('mdAllModels'))}</button></div>`;
  if (html === md.html) return;
  md.html = html;
  const keep = pop.scrollTop;
  pop.innerHTML = html;
  pop.scrollTop = keep;
}

function openModelsDrawer() {
  const pop = document.getElementById('md-pop');
  if (!pop) return;
  if (md.open) { renderModelsDrawer(); return; }
  closeOtherDrawers('md-pop');
  if (typeof closeModelsPop === 'function') closeModelsPop();
  md.open = true;
  md.html = '';
  pop.classList.remove('hidden');
  document.getElementById('sb-dl')?.setAttribute('aria-expanded', 'true');
  placeDrawer(pop);
  renderModelsDrawer();
  mdRefresh(true);
}
function closeModelsDrawer() {
  if (!md.open) return;
  md.open = false;
  document.getElementById('md-pop')?.classList.add('hidden');
  document.getElementById('sb-dl')?.setAttribute('aria-expanded', 'false');
}
function toggleModelsDrawer() {
  if (md.open) closeModelsDrawer();
  else openModelsDrawer();
}
function mdOpenSettings() {
  closeModelsDrawer();
  openModal('settings', 'models');
}

// --- The queue of the downloads: a model asked for while its source downloads another one ---
// true: queued (the caller does not start it); keepMain / makeActive are what the caller would have passed
function mdEnqueue(src, id, opt = {}) {
  const busy = src === 'whisper' ? (state.whisperPullState || {}).active && (state.whisperPullState || {}).model_id !== id
    : src === 'ollama' ? (state.ollamaPullState || {}).active && (state.ollamaPullState || {}).model !== id : false;
  if (!busy) return false;
  if (!md.queue.some(q => q.src === src && q.id === id)) {
    const item = src === 'ollama'
      ? [...(mdOllama().catalog || []), ...(mdOllama().translate_catalog || [])].find(m => m.id === id) || {}
      : (state.whisperCatalog || []).find(m => m.id === id) || {};
    const size = src === 'ollama' ? (/^(Локальная|Local)$/i.test(String(item.size || '')) ? '' : uiSizeText(item.size || '')) : modelSizeLabel(item);
    md.queue.push({ n: ++md.seq, src, id, opt, size });
  }
  showToast(t('mdQueuedToast').replace('{name}', () => formatModelName(id)));
  renderModelsDrawer();
  return true;
}
function mdUnqueue(n) {
  md.queue = md.queue.filter(q => q.n !== Number(n));
  renderModelsDrawer();
}
function mdStartNext() {
  const free = { whisper: !(state.whisperPullState || {}).active, ollama: !(state.ollamaPullState || {}).active };
  const i = md.queue.findIndex(q => free[q.src]);
  if (i < 0) return;
  const [q] = md.queue.splice(i, 1);
  if (q.src === 'whisper') startWhisperModelDownload(q.id, q.opt.keepMain !== false);
  else pullOllamaModel(q.id, !!q.opt.makeActive);
}

async function mdCancel(src, id) {
  const url = src === 'ollama' ? '/api/ollama/pull/cancel' : '/api/models/setup/cancel';
  const res = await fetch(url, { method: 'POST' }).catch(() => null);
  if (!res || !res.ok) { showError(res ? serverText((await readJson(res)).detail) : t('errorGeneric')); return; }
  md.cancelled = `${src}:${id}`;
  showToast(t('mdCancelled').replace('{name}', () => formatModelName(id)));
  mdRefresh(true);
}

async function mdDelete(fn, id) {
  if (!['deleteWhisperModel', 'deleteOnnxModel', 'deleteOllamaModel'].includes(fn) || typeof window[fn] !== 'function') return;
  await window[fn](id);
  mdRefresh(true);
}

// Again the download that failed (a notification's «Повторить»)
function mdRetry(src, id) {
  if (src === 'ollama') pullOllamaModel(id, false);
  else if (src === 'onnx') startOnnxModelDownload(id);
  else startWhisperModelDownload(id, true);
}

// --- What the server says: read while the drawer is open, a download runs or one waits in the queue ---
async function mdRefresh(all = false) {
  if (md.busy) return;
  md.busy = true;
  const before = mdNow();
  try {
    const wantSpeech = all || before.some(d => d.src !== 'ollama') || md.queue.some(q => q.src === 'whisper');
    const wantOllama = all || before.some(d => d.src === 'ollama') || md.queue.some(q => q.src === 'ollama');
    const [models, ollama] = await Promise.all([
      wantSpeech ? fetch('/api/models/status').then(r => (r.ok ? r.json() : null)).catch(() => null) : null,
      wantOllama ? fetch('/api/ollama/status').then(r => (r.ok ? r.json() : null)).catch(() => null) : null,
    ]);
    if (models) updateWhisperModelsUI(models);
    if (ollama) updateOllamaUI(ollama);
  } finally { md.busy = false; }
  mdObserve();
  mdStartNext();
  renderModelsDrawer();
  if (typeof renderStatusbar === 'function') renderStatusbar();
}

// A download that ended: installed or failed, said in the notifications (a cancelled one is not)
function mdObserve() {
  const now = new Map(mdNow().map(d => [mdKey(d), d]));
  for (const [key, d] of md.prev) {
    if (now.has(key)) continue;
    delete md.rate[key];
    if (md.cancelled === key) { md.cancelled = ''; continue; }
    let ok = false, err = '';
    if (d.src === 'whisper') {
      const st = state.whisperPullState || {};
      if (st.cancelled) continue;
      ok = st.progress === 100 && !st.error;
      err = st.error || '';
    } else if (d.src === 'ollama') {
      const st = state.ollamaPullState || {};
      if (st.cancelled) continue;
      ok = st.progress === 100 && !st.error;
      err = st.error || '';
    } else {
      const m = (state.whisperCatalog || []).find(x => x.id === d.id) || {};
      ok = !!m.installed;
      err = m.error || '';
    }
    if (typeof ntAdd !== 'function') continue;
    if (ok) ntAdd({ key: 'ntModelReady', vars: { name: formatModelName(d.id) }, textKey: 'ntModelReadyText', kind: 'inf', dedupe: `model:${key}` });
    else if (err) ntAdd({ key: 'ntModelFailed', vars: { name: formatModelName(d.id) }, text: err, kind: 'err', dedupe: `model-err:${key}`, act: { fn: 'mdRetry', args: [d.src, d.id], label: 'ntRetry' } });
  }
  md.prev = now;
}

setInterval(() => {
  if (document.hidden) return;
  if (md.open || md.queue.length || mdNow().length) mdRefresh(false);
  else if (md.prev.size) mdObserve();
}, 1500);

// A click outside (not in a question the drawer asked: «Удалить модель?») closes the drawer; Escape is the registry's
// (VX_LAYERS, core.js)
document.addEventListener('pointerdown', e => {
  if (md.open && !e.target.closest('#md-pop, #sb-dl, [data-click="openModelsDrawer"], .modal-backdrop')) closeModelsDrawer();
});
window.addEventListener('resize', () => { if (md.open) placeDrawer(document.getElementById('md-pop')); });
