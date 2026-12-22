// Verbaliox page script, part 3 of 9: Settings: system info, FFmpeg, models in VRAM, Whisper and Ollama models, search by meaning, dictionary.
// The parts are classic scripts sharing one global scope, loaded in order by index.html.

// --- System & Settings ---
// --- FFmpeg status / optional download ---
function renderFfmpegStatus(st) {
  const row = document.getElementById('ffmpeg-row');
  if (!row || !st) return;
  row.classList.remove('hidden');
  const textEl = document.getElementById('ffmpeg-status-text');
  const btn = document.getElementById('ffmpeg-download-btn');
  const dl = st.download || {};
  if (dl.active) {
    textEl.textContent = `${t('ffmpegDownloading')}: ${dl.progress}% (${dl.downloaded_mb} MB)`;
  } else if (st.available) {
    textEl.textContent = `${st.source === 'downloaded' ? t('ffmpegDownloaded') : t('ffmpegSystem')} · ${st.ffmpeg}`;
  } else {
    textEl.textContent = dl.error ? `${t('ffmpegMissing')} · ${serverText(dl.error)}` : t('ffmpegMissing');
  }
  textEl.title = textEl.textContent;
  btn.classList.toggle('hidden', st.available || dl.active || !st.can_download);
  const info = st.download_info || {};
  btn.title = t('tipFfmpegDownload').replace('{version}', () => info.version || '').replace('{size}', () => info.size_mb || '');
}

async function installFfmpeg() {
  // a refused download is said (the button looked pressed and nothing happened: audit)
  const res = await fetch('/api/ffmpeg/install', { method: 'POST' }).catch(() => null);
  if (!res || !res.ok) { showError(res ? errorText(await readJson(res), res) : t('errorGeneric')); return; }
  let st = await readJson(res);
  renderFfmpegStatus(st);
  while (st.download && st.download.active) {
    await new Promise(r => setTimeout(r, 1000));
    st = await (await fetch('/api/ffmpeg/status')).json();
    renderFfmpegStatus(st);
  }
}

// --- An option that only matters while the one above is on (sx-dep): dimmed and locked while that one is off ---
function syncDepRows(parentId, rowIds) {
  const on = document.getElementById(parentId)?.checked !== false;
  for (const id of rowIds) {
    const row = document.getElementById(id);
    if (!row) continue;
    row.classList.toggle('is-off', !on);
    row.querySelectorAll('input, select').forEach(el => { el.disabled = !on; });  // «Удалить историю» stays
  }
}

// the reminder and the programs count nothing while the worked time is not counted (app/worktime.check)
function syncWorktimeRows() { syncDepRows('set-worktime-track', ['work-remind-row', 'apps-track-row']); }
// an update is installed only once a check found it
function syncUpdateRows() { syncDepRows('set-update-check', ['update-auto-row']); }

// --- «Хранить звук записей»: one choice held in two settings, as app/settings_schema.audio_keep_choice reads them:
// «До расшифровки» deletes the sound once transcribed (delete_media_after), the days delete it after them ---
const AUDIO_KEEP_DAYS = ['7', '30', '90', '365'];

function audioKeepChoice(s) {
  if (s.delete_media_after === 'true') return 'transcribed';
  const days = parseInt(s.media_retention_days, 10) || 0;
  if (days <= 0) return '0';
  return AUDIO_KEEP_DAYS.find(d => Number(d) >= days) || '0';  // never sooner than before
}

function audioKeepSettings(choice) {
  return choice === 'transcribed' ? { delete_media_after: 'true', media_retention_days: '0' }
    : { delete_media_after: 'false', media_retention_days: AUDIO_KEEP_DAYS.includes(choice) ? choice : '0' };
}

// --- The voice filter (app/voice_filter.py, DeepFilterNet): downloaded on request, its state under the switch ---
function renderVoiceFilterStatus(st) {
  const text = document.getElementById('voice-filter-status');
  const btn = document.getElementById('voice-filter-download');
  if (!text || !st) return;
  const dl = st.download || {};
  text.textContent = dl.active ? t('voiceFilterDownloading').replace('{p}', () => String(dl.progress || 0))
    : st.installed ? t('voiceFilterReady')
    : dl.error ? `${t('voiceFilterMissing').replace('{size}', () => String(st.size_mb))} · ${serverText(dl.error)}`
    : t('voiceFilterMissing').replace('{size}', () => String(st.size_mb));
  btn.classList.toggle('hidden', !!st.installed || !!dl.active || !st.can_download);
}

async function refreshVoiceFilterStatus() {
  const st = await fetch('/api/voice-filter/status').then(r => (r.ok ? r.json() : null)).catch(() => null);
  renderVoiceFilterStatus(st);
}

async function installVoiceFilter() {
  const res = await fetch('/api/voice-filter/install', { method: 'POST' }).catch(() => null);
  if (!res || !res.ok) { showError(res ? errorText(await readJson(res), res) : t('errorGeneric')); return; }
  let st = await readJson(res);
  renderVoiceFilterStatus(st);
  while (st && st.download && st.download.active) {
    await new Promise(r => setTimeout(r, 1000));
    st = await fetch('/api/voice-filter/status').then(r => r.json()).catch(() => null);
    renderVoiceFilterStatus(st);
  }
}

// Settings → General → «Цвет выделения»: the colour of the picked-out buttons and marks, applied at once and saved
// (ui_accent); the background stays one
function renderAccentChoices() {
  const el = document.getElementById('theme-accents');
  if (!el) return;
  const on = themeKey(((state.system && state.system.settings) || {}).ui_accent, THEME_ACCENTS, 'steel');
  el.innerHTML = Object.keys(THEME_ACCENTS).map(k => {
    const name = escapeHtml(t(`theme_accent_${k}`));
    return `<button role="radio" aria-checked="${k === on}" class="theme-sw${k === on ? ' on' : ''}" data-click="setAccent" `
      + `data-click-args='["${k}"]' title="${name}" aria-label="${name}"><i style="background:${THEME_ACCENTS[k]}"></i></button>`;
  }).join('');
}

async function setAccent(key) {
  applyTheme(key, 'slate', 'soft');
  if (state.system) state.system.settings = { ...(state.system.settings || {}), ui_accent: key };
  renderAccentChoices();
  const res = await fetch('/api/settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { ui_accent: key } }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { showError(data.detail); return; }
  if (state.system) state.system.settings = uiSettingsOverlay(data.settings);
}

// Settings → General: the interface scale, applied at once and saved (ui_scale)
function renderUiScaleButtons() {
  const cur = String(Math.round(uiZoom() * 100));
  UI_SCALES.forEach(v => {
    const b = document.getElementById(`scale-btn-${v}`);
    if (!b) return;
    b.className = `apple-segment-btn ${v === cur ? 'apple-segment-active' : 'text-apple-secondary hover:text-white'}`;
    b.setAttribute('aria-checked', String(v === cur));
  });
}

async function setUiScale(v) {
  applyUiScale(v);
  renderUiScaleButtons();
  const res = await fetch('/api/settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { ui_scale: String(v) } }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { showError(data.detail); return; }
  if (state.system) state.system.settings = uiSettingsOverlay(data.settings);
}

// The computer's device in the interface language: the server names the processor in Russian
function hwDeviceLabel(hw) {
  return hw && hw.cuda_available ? (hw.device_name || '—') : t('hwCpuName');
}

// The form is filled again from the server (after a download, a save...): a field being typed in keeps
// what is typed (found in the audit: a model download ended and the calendar path typed went back)
async function loadSystemInfo() {
  const el = document.activeElement;
  const typing = el && el.closest && el.closest('#modal-settings') && el.matches('input:not([type="checkbox"]):not([type="radio"]), textarea')
    ? { el, value: el.value, start: el.selectionStart, end: el.selectionEnd } : null;
  try {
    await fillSystemInfo();
  } finally {
    if (typing && document.activeElement === typing.el && typing.el.value !== typing.value) {
      typing.el.value = typing.value;
      try { typing.el.setSelectionRange(typing.start, typing.end); } catch (e) {}
    }
  }
}

async function fillSystemInfo() {
  // a change of the last 450 ms is saved before the form is filled again from the server
  if (_settingsSaveTimer) { clearTimeout(_settingsSaveTimer); _settingsSaveTimer = null; await saveAllSettings(); }
  try {
    const mark = uiSettingsMark();
    const res = await fetch('/api/system');
    const data = await readJson(res);
    uiSettingsOverlay(data.settings, mark);  // a choice of the page still on its way to the server stays
    state.system = data;
    syncUiPrefsFromServer(data.settings);
    // Audit 5.5: with no scale chosen yet, the first one follows «Text size» of Windows
    const ownScale = (data.settings || {}).ui_scale;
    let asked = true;
    try { asked = !!localStorage.getItem('verbaliox_ui_scale_windows'); localStorage.setItem('verbaliox_ui_scale_windows', '1'); } catch (e) {}
    if (!asked && (!ownScale || ownScale === '100') && Number(data.text_scale) >= 110) {
      const near = UI_SCALES.reduce((a, b) => Math.abs(b - data.text_scale) < Math.abs(a - data.text_scale) ? b : a);
      setUiScale(near);
    } else applyUiScale(ownScale);
    renderUiScaleButtons();
    applyTheme((data.settings || {}).ui_accent, 'slate', 'soft');
    applyUiLevel((data.settings || {}).ui_level);
    renderAccentChoices();

    const hw = data.hardware;
    document.getElementById('hw-text').textContent = hw.cuda_available
      ? hw.device_name.replace(/^NVIDIA (GeForce )?/, '')
      : t('hwNoGpu');
    document.getElementById('hw-dot').className = hw.cuda_available
      ? 'w-1.5 h-1.5 rounded-full bg-apple-green shrink-0'
      : 'w-1.5 h-1.5 rounded-full bg-apple-amber shrink-0';

    renderFfmpegStatus(data.ffmpeg);
    if (data.paths) {
      const dirEl = document.getElementById('settings-data-dir');
      dirEl.textContent = data.paths.data;  // the row's name says what it is
      dirEl.title = `${t('dataFolder')}: ${data.paths.data}
${t('modelsFolder')}: ${data.paths.models}`;
      const conflict = data.paths.legacy_conflict;
      document.getElementById('legacy-conflict-banner').classList.toggle('hidden', !conflict);
      if (conflict) {
        document.getElementById('legacy-conflict-text').textContent = t('legacyConflictText')
          .replace('{legacy}', () => conflict.legacy)
          .replace('{count}', () => conflict.legacy_recordings)
          .replace('{current}', () => conflict.current);
      }
    }

    document.getElementById('settings-hw-name').textContent = hw.cuda_available
      ? `${hw.device_name} · ${hw.vram_total_gb} GB VRAM`
      : hwDeviceLabel(hw);

    const s = data.settings;
    document.getElementById('set-whisper-model').value = s.whisper_model || 'large-v3-turbo';
    state.speechModelRu = s.speech_model_ru || '';
    document.getElementById('upload-model').value = speechRoutingOn() ? 'auto' : (s.whisper_model || 'large-v3-turbo');
    document.getElementById('set-compute-type').value = s.compute_type || 'float16';
    // «Автоматически» is an option of the device list (device_auto); with no choice saved yet it is chosen when
    // the values are the recommended ones
    const devAuto = s.device_auto ? s.device_auto !== 'false'
      : (s.device || '') === (hw.recommended_device || '') && (s.compute_type || '') === (hw.recommended_compute_type || '');
    document.getElementById('set-device').value = devAuto ? 'auto' : (s.device || 'cuda');
    syncDeviceAuto(false);
    document.getElementById('set-diarization').checked = s.diarization_enabled !== 'false';
    document.getElementById('set-voice-profiles').checked = s.voice_profiles !== 'false';
    syncVoiceProfilesToggle();
    document.getElementById('set-update-check').checked = s.update_check !== 'false';
    document.getElementById('set-media-retention').value = audioKeepChoice(s);
    document.getElementById('set-update-auto').checked = s.update_auto !== 'false';
    syncUpdateRows();
    document.getElementById('set-update-beta').checked = s.update_beta === 'true';
    document.getElementById('set-start-with-windows').checked = s.start_with_windows === 'true';
    document.getElementById('set-close-to-tray').checked = s.close_to_tray === 'true';
    document.getElementById('set-vad').checked = s.vad_filter !== 'false';
    document.getElementById('set-language-guard').checked = s.language_guard !== 'false';
    // proc_*: one switch each (shared with the import window); before they were saved, both follow audio_enhance
    const sound = (key) => (s[key] ? s[key] !== 'false' : s.audio_enhance !== 'false');
    document.getElementById('set-proc-denoise').checked = sound('proc_denoise');
    document.getElementById('set-proc-loudnorm').checked = sound('proc_loudnorm');
    document.getElementById('set-proc-leveling').checked = s.proc_leveling !== 'false';
    document.getElementById('set-ask-import').checked = s.ask_import_params !== 'false';
    document.getElementById('set-asr-ensemble').checked = s.asr_ensemble === 'true';
    document.getElementById('set-echo-cancel').checked = s.rec_echo_cancel !== 'false';
    document.getElementById('set-teams-captions').checked = s.teams_captions === 'true';
    document.getElementById('set-rec-sounds').checked = s.rec_sounds !== 'false';
    renderEnsembleModels(s);
    if (document.getElementById('set-clean-fillers')) {
      document.getElementById('set-clean-fillers').checked = s.clean_fillers !== 'false';
    }
    document.getElementById('set-ollama-model').value = s.ollama_model || 'gemma4:e2b';
    document.getElementById('set-auto-summary').checked = s.auto_summary !== 'false';
    document.getElementById('set-analysis-after-meetings').checked = s.analysis_after_meetings !== 'false';
    document.getElementById('set-auto-title').checked = s.auto_title !== 'false';
    fillAnalysisLangSelect(document.getElementById('set-analysis-lang'), s.analysis_lang || 'auto');
    document.getElementById('set-summary-grounding').checked = s.summary_grounding !== 'false';
    document.getElementById('set-analysis-chain').checked = s.analysis_chain !== 'false';
    document.getElementById('set-auto-commitments').checked = s.auto_commitments !== 'false';
    document.getElementById('set-auto-chapters').checked = s.auto_chapters !== 'false';
    syncAutoSummaryDeps();
    document.getElementById('set-dict-fuzzy').checked = s.dictionary_fuzzy !== 'false';
    document.getElementById('set-feature-suggest').checked = s.feature_suggest !== 'false';
    document.getElementById('set-quiet-mode').checked = s.quiet_mode === 'true';
    // «Только запись»: one list, «Выключен» or for how long it is on (economy_mode + economy_for)
    document.getElementById('set-economy-for').value = s.economy_mode === 'true' ? (s.economy_for || '0') : 'off';
    document.getElementById('set-live-captions-auto').checked = s.live_captions_auto === 'true';
    document.getElementById('set-cpu-threads').value = s.cpu_threads || 'auto';
    fillQueueWhen(s);
    loadWatchFolder();
    document.getElementById('set-semantic').checked = s.semantic_search === 'true';
    document.getElementById('set-semantic-model').value = s.semantic_model || 'bge-m3';
    loadSemanticStatus();
    const idleSel = document.getElementById('set-idle-unload');
    idleSel.value = [...idleSel.options].some(o => o.value === String(s.idle_unload_minutes)) ? String(s.idle_unload_minutes) : '10';
    fillMemReserve(s);
    fillObsidianSettings(s);
    document.getElementById('set-mcp-local-only').checked = s.mcp_local_only === 'true';
    document.getElementById('set-show-disputed').checked = s.show_disputed !== 'false';
    applyDisputedMarks(s.show_disputed !== 'false');
    loadMcpConfig();
    fillDubSettings(s);
    renderRecordSaveHint();
    state.liveModelSetting = s.live_whisper_model || 'auto';
    document.getElementById('set-record-hotkey').value = s.record_hotkey ?? 'Ctrl+Alt+R';
    document.getElementById('set-dictation-hotkey').value = s.dictation_hotkey ?? 'Ctrl+Alt+D';
    document.getElementById('set-dictation-language').value = s.dictation_language || 'auto';
    document.getElementById('set-translate-hotkey').value = s.dictation_translate_hotkey ?? 'Ctrl+Alt+T';
    document.getElementById('set-dictation-save').checked = s.dictation_save !== 'false';
    fillDictationTranslateLangs(s.dictation_translate_to || 'en');
    // the translation models of the captions: read again from the settings
    for (const kind of ['quality', 'fast']) {
      const sel = document.getElementById(`set-live-tr-${kind}`);
      if (sel) delete sel.dataset.ready;
    }
    if (state.lastOllama) renderTranslateChoices(state.lastOllama);
    document.getElementById('set-calendar-ics').value = s.calendar_ics || '';
    loadCalendarSource();
    // GigaAM / Parakeet on the video card: a list each, «Всегда процессор» for both is the former switch off (onnx_gpu)
    for (const f of ['gigaam', 'parakeet']) {
      const sel = document.getElementById(`set-onnx-${f}-device`);
      if (sel) sel.value = s.onnx_gpu === 'false' || s[`onnx_${f}_device`] === 'cpu' ? 'cpu' : 'auto';
    }
    loadBackupInfo();
    loadOrphans();
    loadOnnxGpu();
    loadNemotron();
    document.getElementById('calendar-status').textContent = '';
    await fillCallSettings(s);  // before the baseline: its lists are filled after a request
    fillWorkdaySettings(s);
    fillSettingsVersion();
    loadHotkeyStatus();
    renderLiveModelSelect();
    _settingsBaseline = settingsFormValues();
    // a model list shows «Всегда процессор» while onnx_gpu is off, whatever its own device: against the stored
    // values, the next save writes what the lists show
    for (const f of ['gigaam', 'parakeet']) _settingsBaseline[`onnx_${f}_device`] = s[`onnx_${f}_device`] || 'auto';

    updateOllamaUI(data.ollama);
    if (data.models) {
      updateWhisperModelsUI(data.models);
      if (data.models.needs_first_run_setup && !window._firstRunShown) {
        window._firstRunShown = true;
        openFirstRunWizard(data);
      } else if (!data.models.needs_first_run_setup && !window._setupStepsShown) {
        window._setupStepsShown = true;
        openSetupSteps(s);
      }
    }
    syncSidebarDownloadWidget();

    // Automatically attach background pollers if a download is already running on the backend
    if (data.models && data.models.setup_state && data.models.setup_state.active && !window._whisperPollTimer) {
      startWhisperPollingLoop(data.models.setup_state.model_id || 'Whisper');
    }
    if (data.ollama && data.ollama.pull_state && data.ollama.pull_state.active && !window._ollamaPollTimer) {
      startOllamaPollingLoop(data.ollama.pull_state.model || 'LLM');
    }
  } catch (e) {
    console.error(e);
  }
}

// --- Models in VRAM: chips under the GPU badge (unload on click, or load in advance) ---
const vram = { timer: null, busy: false, data: null };
const VRAM_POLL_MS = 5000;

function scheduleVramRefresh(delay = VRAM_POLL_MS) {
  clearTimeout(vram.timer);
  vram.timer = setTimeout(loadVram, delay);
}

async function loadVram() {
  try {
    const res = await fetch('/api/vram');
    if (res.ok) renderVram(await readJson(res));
  } catch (e) {
    // the server may be restarting; try again later
  } finally {
    // Without a video card only the models in memory change: asked less often
    const noGpu = state.system && state.system.hardware && !state.system.hardware.cuda_available;
    // «Нагрузка системы и моделей» on «Обзор» follows at the pace of a video card (dbSysloadLive, dashboard.js)
    const live = typeof dbSysloadLive === 'function' && dbSysloadLive();
    scheduleVramRefresh(VRAM_POLL_MS * (document.hidden ? 4 : 1) * (noGpu && !live ? 3 : 1));
  }
}

function vramChipLabel(c) {
  if (c.kind === 'dub') return `${t('vramChipDub')}${c.count > 1 ? ' ×' + c.count : ''}`;
  if (c.kind === 'speakers') return t('vramChipSpeakers');
  if (c.kind === 'live') return `${t('vramChipLive')} · ${c.label || c.name}`;
  if (c.kind === 'onnx') return `${c.label || c.name}${c.live ? ' · ' + t('vramChipLive') : ''}`;  // the device: its section
  if (c.kind === 'ollama' && c.embedding) return `${t('vramChipSearch')} · ${c.label || c.name}`;
  if (c.kind === 'ollama') return `${c.label || c.name}${c.size_gb ? ' · ' + c.size_gb + ' ' + t('unitGB') : ''}`;
  return c.label || c.name;
}

function vramChipTitle(c) {
  if (c.kind === 'dub') return t('tipVramDub');
  if (c.loading) return t('tipVramLoading').replace('{name}', () => vramChipLabel(c));
  if (c.kind === 'live') return c.can_unload ? t('tipVramUnload').replace('{name}', () => vramChipLabel(c)) : t('tipVramInUse');
  if (c.loaded) return c.can_unload ? t('tipVramUnload').replace('{name}', () => vramChipLabel(c)) : t('tipVramInUse');
  return c.can_preload ? t('tipVramPreload').replace('{name}', () => vramChipLabel(c)) : t('tipVramNotLoaded');
}

function renderSystemLoad(sys) {
  const row = document.getElementById('sys-row');
  if (!row) return;
  const cpu = sys && sys.cpu_percent;
  const ram = sys && sys.ram;
  row.classList.toggle('hidden', cpu == null && !ram);
  const nameEl = document.getElementById('cpu-name');
  if (sys && sys.cpu_name && nameEl.textContent !== sys.cpu_name) {
    nameEl.textContent = sys.cpu_name;
    document.getElementById('cpu-cell').title = `${sys.cpu_name}${sys.cores ? ` · ${t('hwThreads').replace('{n}', () => sys.cores)}` : ''}\n${t('tipCpuUsage')}`;
  }
  if (cpu != null) {
    document.getElementById('cpu-text').textContent = `${Math.round(cpu)}%`;
    document.getElementById('cpu-bar').style.setProperty('--fill', Math.min(100, cpu) / 100);
    document.getElementById('cpu-bar').className = `${cpu > 85 ? 'bg-apple-red/80' : 'bg-apple-green/70'}`;
  }
  if (ram) {
    const pct = (100 * ram.used_gb) / Math.max(0.1, ram.total_gb);
    document.getElementById('ram-text').textContent = `${ram.used_gb}/${ram.total_gb} ${t('unitGB')}`;
    document.getElementById('ram-name').textContent = t('hwRamName').replace('{gb}', () => Math.round(ram.total_gb));
    document.getElementById('ram-bar').style.setProperty('--fill', Math.min(100, pct) / 100);
    document.getElementById('ram-bar').className = `${pct > 90 ? 'bg-apple-red/80' : 'bg-apple-amber/70'}`;
    document.getElementById('ram-cell').title = t('tipRamUsage').replace('{free}', () => ram.free_gb);
  }
}

function renderIdleStatus(idle) {
  const el = document.getElementById('idle-unload-status');
  if (!el || !idle) return;
  const loaded = (vram.chips || []).some(c => c.loaded && c.kind !== 'dub');
  el.textContent = idle.minutes && loaded && idle.unload_in_sec != null
    ? t('idleUnloadIn').replace('{min}', () => Math.max(1, Math.ceil(idle.unload_in_sec / 60))) : '';
}

function renderVram(data) {
  vram.data = data;
  renderSystemLoad(data.system);
  const row = document.getElementById('vram-row');
  const gpu = data.gpu;
  const chips = data.chips || [];  // every model: loaded, loading or ready to load
  row.classList.toggle('hidden', !chips.length);
  document.querySelector('#hw-block .hw-row-btn .hw-bar').classList.toggle('invisible', !gpu);
  if (gpu) {
    document.getElementById('vram-text').textContent = `${gpu.used_gb}/${gpu.total_gb} ${t('unitGB')}`;
    document.getElementById('vram-bar').style.setProperty('--fill', Math.min(1, gpu.used_gb / Math.max(1, gpu.total_gb)));
    document.querySelector('#hw-block .hw-row-btn').title = `${t('tipVramUsage').replace('{free}', () => gpu.free_gb)}\n${t('tipHwStatus')}`;
  } else {
    document.getElementById('vram-text').textContent = '';
  }

  const idle = data.idle || {};
  const unloadMin = idle.minutes && idle.unload_in_sec != null ? Math.max(1, Math.ceil(idle.unload_in_sec / 60)) : 0;
  const chipHtml = (c, i) => {
    const actionable = vram.busy || c.loading ? false : (c.loaded ? c.can_unload : c.can_preload);
    const cls = c.loading
      ? 'bg-apple-blue/10 text-apple-blue border-apple-blue/40 animate-pulse'
      : c.loaded
      ? (c.kind === 'dub' ? 'bg-apple-amber/15 text-apple-amber border-apple-amber/30' : 'bg-apple-green/15 text-apple-green border-apple-green/30')
      : 'bg-transparent text-apple-tertiary border-white/15 border-dashed';
    // what a click does, said on hover over the name, the chip keeping its width: «Выгрузить ×» (the chip
    // turns red) or «Запустить ▷» (it widened on hover, the chips moved under the cursor and flickered)
    const icon = c.loaded
      ? (actionable ? `<span class="vr-act">${escapeHtml(t('mpActUnload'))}</span><span class="opacity-60 group-hover:opacity-100">×</span>` : '')
      : (actionable ? `<span class="vr-act">${escapeHtml(t('mpActStart'))}</span><span class="opacity-70 group-hover:opacity-100">${MODEL_START_ICON}</span>` : '');
    // when the app frees it by itself (Settings → General, «выгружать через N минут»)
    const timer = c.loaded && c.kind !== 'dub' && unloadMin
      ? `<span class="vr-timer" title="${escapeHtml(t('tipUnloadsIn').replace('{min}', () => unloadMin))}">${MODEL_TIMER_ICON}${unloadMin} ${escapeHtml(t('unitMinShort'))}</span>` : '';
    return `<button data-i="${i}" data-click="vramChipClick" data-click-args='[{"$": "data", "k": "i"}]' ${actionable || c.kind === 'dub' ? '' : 'disabled'}
      title="${escapeHtml(vramChipTitle(c))}"
      class="group vr-chip ${actionable ? (c.loaded ? 'vr-chip-unload' : 'vr-chip-start') : ''} max-w-full inline-flex items-center gap-1 px-1.5 h-5 rounded-full border text-[11px] font-medium transition ${cls} ${actionable ? 'hover:bg-white/10' : 'cursor-default'}">
      <span class="w-1.5 h-1.5 rounded-full shrink-0 ${c.loaded || c.loading ? 'bg-current' : 'border border-current'}"></span>
      <span class="truncate vr-label">${c.default ? '★ ' : ''}${escapeHtml(vramChipLabel(c))}</span>${timer}${icon}</button>`;
  };
  // Split by where each model runs (or will), then by what it is for; the ones at work first.
  // Without a video card all are on the processor
  const at = where => chips.map((c, i) => [c, i]).filter(([c]) => (c.where || 'gpu') === where)
    .sort(([a], [b]) => (b.loaded || b.loading ? 1 : 0) - (a.loaded || a.loading ? 1 : 0));
  const parts = { gpu: gpu ? at('gpu') : [], cpu: at('cpu') };
  const working = chips.filter(c => c.loaded || c.loading).length;
  // The tile in the sidebar: how many work, and the ones that do
  row.title = t('tipModelsTile');
  document.getElementById('hw-models-count').textContent = t('hwModelsLoaded').replace('{n}', () => working).replace('{total}', () => chips.length);
  // One line per device: its CPU / GPU mark, lit while a model runs there and pulsing while one is
  // at work on a job, then the models that run there
  const mini = c => `<span class="mp-mini ${c.loading ? 'mp-mini-loading' : c.kind === 'dub' ? 'mp-mini-dub' : ''}"><span class="mp-mini-dot"></span><span class="truncate">${escapeHtml(vramChipLabel(c))}</span></span>`;
  const runningHtml = ['gpu', 'cpu'].map(where => {
    const on = parts[where].filter(([c]) => c.loaded || c.loading);
    const none = where === 'gpu' && !gpu ? t('mpNoGpu') : t('mpDevIdle');  // both lines always, so the two can be compared
    const busy = on.some(([c]) => c.loading || (c.loaded && !c.can_unload));
    const tip = `${t(where === 'gpu' ? 'hwModelsGpu' : 'hwModelsCpu')}: ${on.length ? on.map(([c]) => vramChipLabel(c)).join(', ') : none}`;
    return `<span class="mp-dev-row"><span class="mp-dev ${on.length ? 'mp-dev-on' : ''} ${busy ? 'mp-dev-busy' : ''}" title="${escapeHtml(tip)}">${where.toUpperCase()}</span>${
      on.length ? on.map(([c]) => mini(c)).join('') : `<span class="mp-dev-none">${escapeHtml(none)}</span>`}</span>`;
  }).join('');
  const running = document.getElementById('hw-models-running');
  if (running.innerHTML !== runningHtml) running.innerHTML = runningHtml;
  running.classList.toggle('hidden', !runningHtml);
  // Unchanged chips are left alone, so a refresh never swallows a click
  const html = parts.gpu.map(([c, i]) => chipHtml(c, i)).join('') + parts.cpu.map(([c, i]) => chipHtml(c, i)).join('');
  if (html !== vram.html) {
    vram.parts = parts;
    vram.chipHtml = chipHtml;
    // The recording studio covers the sidebar: it shows the same chips in its header
    const studioBox = document.getElementById('studio-vram-chips');
    if (studioBox) studioBox.innerHTML = html;
    vram.html = html;
    if (modelsPop.open) renderModelsPop();
  }
  vram.chips = chips;
  renderIdleStatus(data.idle);
  if (typeof onVramData === 'function') onVramData();  // the load of the status bar (pult.js)
  if (typeof dbOnVramData === 'function') dbOnVramData();  // «Нагрузка системы и моделей» on «Обзор» (dashboard.js)
  if (typeof renderStudioCapBar === 'function') renderStudioCapBar();  // the memory of the captions' models (studio.js)
}

const MODEL_TIMER_ICON = '<svg class="vr-timer-ico" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6.5" r="4.3" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M6 4.3v2.4l1.5 1" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
const MODEL_START_ICON = '<svg class="mp-start" viewBox="0 0 10 10" aria-hidden="true"><path d="M2.5 1.6 8.2 5 2.5 8.4z"/></svg>';
const AI_MARK = '<svg class="tb-ai" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 2l1.9 5.6 5.6 1.9-5.6 1.9L10 17l-1.9-5.6-5.6-1.9 5.6-1.9z"/><path d="M18.5 13l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9z"/></svg>';

// --- All the models, beside the sidebar: the tile under the hardware opens it, so the library keeps
// its room. Where each runs, what it is for, and the ones that can still be downloaded ---
const modelsPop = { open: false, dlOpen: true };
try { modelsPop.dlOpen = localStorage.getItem('verbaliox_models_dl_open') !== '0'; } catch (e) {}

function toggleModelsPop(e) {
  if (e) e.stopPropagation();
  if (modelsPop.open) { closeModelsPop(); return; }
  modelsPop.open = true;
  // the button that opened it, when it is on screen (the downloads of the status bar); else the load there
  const from = e && e.currentTarget && e.currentTarget.getClientRects && e.currentTarget.getClientRects().length ? e.currentTarget : null;
  modelsPop.anchor = from || document.getElementById('sb-load');
  modelsPop.anchor?.setAttribute('aria-expanded', 'true');
  renderModelsPop();
  const pop = document.getElementById('models-pop');
  pop.classList.remove('hidden');
  placeModelsPop();
  pop.querySelector('button')?.focus();
}

function closeModelsPop() {
  if (!modelsPop.open) return;
  modelsPop.open = false;
  document.getElementById('models-pop').classList.add('hidden');
  modelsPop.anchor?.setAttribute('aria-expanded', 'false');
}

// Above the status bar, at the button that opened it; kept inside the window
function placeModelsPop() {
  const pop = document.getElementById('models-pop');
  const at = (modelsPop.anchor || document.getElementById('app-statusbar')).getBoundingClientRect();
  const bar = document.getElementById('app-statusbar').getBoundingClientRect();
  const bottom = Math.min(zpx(at.top), zpx(bar.top)) - 8;
  pop.style.maxHeight = `${bottom - 8}px`;
  pop.style.left = `${Math.max(8, Math.min(zpx(at.left), viewW() - pop.offsetWidth - 8))}px`;
  pop.style.top = `${Math.max(8, bottom - pop.offsetHeight)}px`;
}

// What a model is for: speech (recognition, voices, live captions, dubbing) or analysis and search
const MODEL_GROUP = { ollama: 'ai' };

// Audit 6.4. What is downloading now, from any of the three sources (a Whisper model, a GigaAM or
// Parakeet model, a model for the analysis), with its percent: the status bar, the models window
// and the sidebar widget all read it
function modelDownloadsNow() {
  const out = [];
  const w = state.whisperPullState || ((state.system || {}).models || {}).setup_state || {};
  if (w.active) out.push({ id: w.model_id, name: formatModelName(w.model_id || 'Whisper'), pct: w.progress || 0 });
  for (const m of state.whisperCatalog || []) {
    if (m.engine === 'onnx' && m.downloading) out.push({ id: m.id, name: formatModelName(m.id), pct: m.progress || 0 });
  }
  const o = state.ollamaPullState || {};
  if (o.active) out.push({ id: o.model, name: formatModelName(o.model || 'LLM'), pct: o.progress || 0 });
  return out;
}

function modelsDownloadable() {
  const out = [];
  const hw = (state.system || {}).hardware || {};
  const vramGb = hw.cuda_available ? Number(hw.vram_total_gb || 0) : 0;
  for (const m of state.whisperCatalog || []) {
    if (m.installed) continue;
    const setup = ((state.system || {}).models || {}).setup_state || {};
    const downloading = (setup.active && setup.model_id === m.id) || m.downloading;
    out.push({ id: m.id, label: formatModelName(m.id), size: modelSizeLabel(m), need: '', downloading,
      fn: m.engine === 'onnx' ? 'startOnnxModelDownload' : 'startWhisperModelDownload' });
  }
  const pull = state.ollamaPullState || {};
  for (const m of ((state.system || {}).ollama || {}).catalog || []) {
    if (m.installed || !m.good_ru) continue;
    const short = vramGb && m.min_vram_gb > vramGb;
    out.push({ id: m.id, label: formatModelName(m.id), size: uiSizeText(m.size), ai: true, downloading: pull.active && pull.model === m.id,
      need: m.min_vram_gb ? t('mpNeedVram').replace('{n}', () => m.min_vram_gb) : '', short, fn: 'modelsPopPullLlm' });
  }
  return out;
}

function modelsPopPullLlm(id) {
  pullOllamaModel(id, false);
}

function toggleModelsDownloads() {
  modelsPop.dlOpen = !modelsPop.dlOpen;
  try { localStorage.setItem('verbaliox_models_dl_open', modelsPop.dlOpen ? '1' : '0'); } catch (e) {}
  renderModelsPop();
}

// The legend of the marks, under «i» (it took the bottom of the panel each time: asked by the user)
function toggleModelsLegend() {
  modelsPop.legend = !modelsPop.legend;
  renderModelsPop();
}

function renderModelsPop() {
  const pop = document.getElementById('models-pop');
  if (!pop || !modelsPop.open) return;
  const parts = vram.parts || { gpu: [], cpu: [] };
  const chipHtml = vram.chipHtml || (() => '');
  const groups = list => ['speech', 'ai'].map(g => {
    const items = list.filter(([c]) => (MODEL_GROUP[c.kind] || 'speech') === g);
    if (!items.length) return '';
    return `<div class="mp-group"><div class="mp-group-title">${AI_MARK}${escapeHtml(t(g === 'ai' ? 'mpGroupAi' : 'mpGroupSpeech'))}</div>
      <div class="mp-chip-list">${items.map(([c, i]) => chipHtml(c, i)).join('')}</div></div>`;
  }).join('');
  const section = (where, list) => {
    const on = list.filter(([c]) => c.loaded || c.loading).length;
    return `<section class="mp-sec"><div class="mp-sec-head"><span>${escapeHtml(t(where === 'gpu' ? 'hwModelsGpu' : 'hwModelsCpu'))}</span>
      <span class="hw-models-count">${escapeHtml(t('hwModelsLoaded').replace('{n}', () => on).replace('{total}', () => list.length))}</span></div>
      ${list.length ? groups(list) : `<p class="mp-empty">${escapeHtml(t(vram.data?.gpu ? 'mpCpuEmpty' : 'mpNone'))}</p>`}</section>`;
  };
  const dl = modelsDownloadable();
  const dlRows = dl.map(m => `<div class="mp-dl-row"><span class="mp-dl-name">${m.ai ? AI_MARK : ''}<span class="truncate">${escapeHtml(m.label)}</span></span>
      ${m.need ? `<span class="mp-dl-need ${m.short ? 'mp-dl-short' : ''}" title="${escapeHtml(m.short ? t('mpNeedMore') : '')}">${escapeHtml(m.need)}</span>` : ''}
      ${m.downloading ? `<span class="mp-dl-btn mp-dl-busy">${escapeHtml(t('mpDownloading'))}${(() => { const d = modelDownloadsNow().find(x => x.id === m.id); return d && d.pct ? ` · ${d.pct}%` : ''; })()}</span>`
        : `<button data-click="${m.fn}" data-click-args='[${jsArg(m.id)}]' class="mp-dl-btn" title="${escapeHtml(t('tipDownloadModel'))}">↓ ${escapeHtml(m.size)}</button>`}</div>`).join('');
  const anyLoaded = (vram.chips || []).some(c => c.loaded && c.kind !== 'dub');
  pop.innerHTML = `<div class="mp-head vx-panel-h"><span class="vx-panel-ic" aria-hidden="true">${pultIcon('wave')}</span><span class="mp-title">${escapeHtml(t('mpTitle'))}</span>
      ${anyLoaded ? `<button data-click="unloadAllModelsNow" class="mp-unload" title="${escapeHtml(t('tipUnloadAll'))}" ${vram.busy ? 'disabled' : ''}>${escapeHtml(t('mpUnloadAll'))}</button>` : ''}
      <button data-click="toggleModelsLegend" class="mp-close mp-info${modelsPop.legend ? ' is-on' : ''}" aria-expanded="${!!modelsPop.legend}"
        aria-label="${escapeHtml(t('mpLegendTip'))}" title="${escapeHtml(t('mpLegendTip'))}">i</button>
      <button data-click="closeModelsPop" class="vx-x" aria-label="${escapeHtml(t('close'))}" title="${escapeHtml(t('close'))}">✕</button></div>
    ${modelsPop.legend ? `<div class="mp-legend">
      <span><i class="mp-lg-dot mp-lg-on"></i>${escapeHtml(t('mpLgOn'))}</span>
      <span><i class="mp-lg-dot mp-lg-loading"></i>${escapeHtml(t('mpLgLoading'))}</span>
      <span><i class="mp-lg-dot mp-lg-idle"></i>${escapeHtml(t('mpLgIdle'))}</span>
      <span>${MODEL_START_ICON}${escapeHtml(t('mpLgStart'))}</span>
      <span><b class="mp-lg-x">×</b>${escapeHtml(t('mpLgStop'))}</span>
      <span>${MODEL_TIMER_ICON}${escapeHtml(t('mpLgTimer'))}</span>
    </div>` : ''}
    ${vram.data?.gpu ? section('gpu', parts.gpu) : ''}${section('cpu', parts.cpu)}
    ${dl.length ? `<section class="mp-dl"><button data-click="toggleModelsDownloads" class="mp-dl-head" aria-expanded="${modelsPop.dlOpen}">
        <span class="mp-dl-title">${AI_MARK}${escapeHtml(t('mpDownloadable').replace('{n}', () => dl.length))}</span>
        <span class="mp-dl-toggle">${escapeHtml(t(modelsPop.dlOpen ? 'mpHide' : 'mpShow'))}</span></button>
      ${modelsPop.dlOpen ? `<div class="mp-dl-list">${dlRows}</div>` : ''}</section>` : ''}
    <div class="mp-idle"><span>${escapeHtml(t('mpIdleLabel'))}</span>
      <button data-click="openIdleUnloadMenu" data-click-args='[{"$": "el"}]' class="mp-idle-btn" title="${escapeHtml(t('a11yIdleUnload'))}">${MODEL_TIMER_ICON}${escapeHtml(idleUnloadText(((state.system || {}).settings || {}).idle_unload_minutes ?? vram.data?.idle?.minutes ?? 10))}</button></div>`;
  placeModelsPop();
}

// After how long an idle model is unloaded, chosen in the panel too (asked by the user; the same setting as
// Settings → General). A menu, not a list: the panel is redrawn every few seconds and would close a list
const IDLE_CHOICES = [[0, 'idleUnloadNever'], [1, 'idleMin1'], [5, 'idleMin5'], [10, 'idleMin10'], [15, 'idleMin15'], [30, 'idleMin30'], [60, 'idleMin60']];
function idleUnloadText(min) {
  const found = IDLE_CHOICES.find(([m]) => m === Number(min || 0));
  return found ? t(found[1]) : `${min} ${t('unitMinShort')}`;
}

function openIdleUnloadMenu(el) {
  const r = el.getBoundingClientRect();
  const cur = Number(((state.system || {}).settings || {}).idle_unload_minutes ?? 10);
  setTimeout(() => openTextMenuAt(IDLE_CHOICES.map(([m, key]) => ({ label: `${m === cur ? '✓ ' : ''}${t(key)}`, run: () => setIdleUnload(m) })),
    r.left, r.bottom + 4), 0);
}

async function setIdleUnload(min) {
  const res = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { idle_unload_minutes: String(min) } }) }).catch(() => null);
  if (!res || !res.ok) { showError(t('errorGeneric')); return; }
  if (state.system && state.system.settings) state.system.settings.idle_unload_minutes = String(min);
  const sel = document.getElementById('set-idle-unload');
  if (sel) sel.value = String(min);
  if (typeof _settingsBaseline === 'object' && _settingsBaseline) _settingsBaseline.idle_unload_minutes = String(min);
  if (modelsPop.open) renderModelsPop();
  loadVram();
}

document.addEventListener('pointerdown', (e) => {
  if (modelsPop.open && !e.target.closest('#models-pop, #vram-row, #sb-dl, #text-menu')) closeModelsPop();  // its menu (unload delay) too
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && modelsPop.open) { closeModelsPop(); modelsPop.anchor?.focus(); }
});
window.addEventListener('resize', () => { if (modelsPop.open) placeModelsPop(); });

async function vramChipClick(index) {
  const c = (vram.chips || [])[Number(index)];
  if (!c || vram.busy) return;
  if (c.kind === 'dub') { showWarning(t('tipVramDub')); return; }
  const action = c.loaded ? 'unload' : 'preload';
  // A model in use: a switch — asked, then the work using it stops and the model goes
  let stop = false;
  if (action === 'unload' && !c.can_unload) {
    if (!c.in_use || !(await askConfirm(t('unloadModelStopAsk').replace('{name}', () => vramChipLabel(c)), true, t('unloadStopOk')))) return;
    stop = true;
  }
  if (action === 'preload' && !c.can_preload) return;
  vram.busy = true;
  renderVram(vram.data);
  showToast(t(action === 'unload' ? 'vramUnloading' : 'vramPreloading').replace('{name}', () => vramChipLabel(c)));
  try {
    const res = await fetch(`/api/vram/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: c.kind, name: c.name || '', stop }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) showError(data.detail);
    else renderVram(data);
  } catch (e) {
    console.error(e);
  } finally {
    vram.busy = false;
    // Whisper is loaded by the job worker in the background: look again shortly
    scheduleVramRefresh(action === 'preload' ? 1500 : 300);
  }
}

const MODEL_DISPLAY_NAMES = {
  'gigaam-v4': 'GigaAM v4',
  'gigaam-v3': 'GigaAM v3',  // replaced by v4, named still for the recordings it transcribed
  'parakeet-v3': 'Parakeet TDT v3',
  'large-v3-turbo': 'Whisper Turbo',
  'large-v3': 'Whisper Pro',
  'gemma4:e4b': 'Gemma 4 E4B',
  'gemma4:e2b': 'Gemma 4 E2B',
  'qwen3:8b': 'Qwen3 8B',
  'qwen3:14b': 'Qwen3 14B',
  'qwen3.5:4b': 'Qwen3.5 4B',
  'qwen3:4b': 'Qwen3 4B',
  // no longer offered (bench-report/report.md), named still for those who have them
  'qwen2.5:7b': 'Qwen 7B Standard',
  'qwen2.5:14b': 'Qwen 14B Pro',
  'mistral:7b': 'Mistral 7B',
  'qwen2.5:1.5b': 'Qwen Lite',
  // the translators of live captions (app/ollama_client.TRANSLATE_MODELS): any tag; the 1.8B by its downloaded
  // name and by the one the program re-creates it under
  'hf.co/tencent/hy-mt3-7b-gguf': 'Hy-MT3 7B',
  'hf.co/tencent/hy-mt3-1.8b-gguf': 'Hy-MT3 1.8B',
  'hy-mt3-1.8b': 'Hy-MT3 1.8B',
      };

// GigaAM / Parakeet (app/asr_onnx.py): downloaded by the server, progress shown as a pulsing label
async function startOnnxModelDownload(id) {
  const res = await fetch(`/api/onnx-models/${encodeURIComponent(id)}/download`, { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { showError(data.detail); return; }
  showToast(t('onnxDownloading'));
  const poll = async () => {
    const models = await fetch('/api/models/status').then(r => r.json()).catch(() => null);
    if (models) updateWhisperModelsUI(models);
    const item = models && (models.whisper_catalog || []).find(x => x.id === id);
    if (item && item.downloading) setTimeout(poll, 2000);
    else if (item && item.error) showToast(item.error);
    else if (item && item.installed) showToast(t('onnxReady'), null, 'success');
  };
  setTimeout(poll, 1500);
}

async function deleteOnnxModel(id) {
  const item = (state.whisperCatalog || []).find(i => i.id === id) || {};
  if (!(await confirmModelDelete(formatModelName(id), item.path))) return;
  // Audit 6.7: the answer is checked and said, as for Whisper
  const res = await fetch(`/api/onnx-models/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => null);
  if (!res || !res.ok) { showError(res ? (await readJson(res)).detail : ''); return; }
  const models = await fetch('/api/models/status').then(r => r.json()).catch(() => null);
  if (models) updateWhisperModelsUI(models);
  showToast(t('modelDeletedToast').replace('{name}', () => formatModelName(id)), null, 'success');
}

function formatModelName(modelId) {
  const raw = String(modelId || '').trim();
  if (!raw) return 'AI';
  if (raw === 'merged') return t('mergedVersion');
  if (raw === 'teams') return t('teamsVersion');  // the Teams captions read while recording
  if (raw === 'auto') return t('modelAutoByLang');  // the Russian model or the main one (app/speech_route.py)  // one text from several models (app/transcript_merge.py)
  const lower = raw.toLowerCase();
  if (MODEL_DISPLAY_NAMES[lower]) return MODEL_DISPLAY_NAMES[lower];
  for (const [k, v] of Object.entries(MODEL_DISPLAY_NAMES)) {
    if (lower.startsWith(k)) return v;
  }
  const parts = raw.split(':');
  const family = parts[0].replace(/[-_]/g, ' ').replace(/[\d.]+$/, '').trim() || parts[0];
  const familyTitle = family.charAt(0).toUpperCase() + family.slice(1);
  if (parts.length > 1 && parts[1].toLowerCase() !== 'latest') {
    return `${familyTitle} ${parts[1].toUpperCase().replace(/\./g, ' ')}`;
  }
  return familyTitle;
}

function toggleSidebarDownloadLogs() {
  const box = document.getElementById('sidebar-dl-logs');
  if (box) box.classList.toggle('hidden');
}

function syncSidebarDownloadWidget() {
  const widget = document.getElementById('sidebar-download-widget');
  if (!widget) return;

  const wState = state.whisperPullState;
  const oState = state.ollamaPullState;

  let activeTitle = '';
  let pct = 0;
  let statusText = '';
  let logs = [];

  if (wState && wState.active) {
    activeTitle = formatModelName(wState.model_id || 'Whisper');
    pct = wState.progress || 1;
    statusText = wState.status || '';
    logs = wState.logs || [];
  } else if (oState && oState.active) {
    activeTitle = formatModelName(oState.model || 'Ollama');
    pct = oState.progress || 1;
    statusText = oState.status || '';
    logs = oState.logs || [];
  } else {
    const onnx = (state.whisperCatalog || []).find(m => m.engine === 'onnx' && m.downloading);
    if (!onnx) {
      widget.classList.add('hidden');
      return;
    }
    activeTitle = formatModelName(onnx.id);
    pct = onnx.progress || 1;
    statusText = t('mpDownloading');
  }

  widget.classList.remove('hidden');
  const dlTitleEl = document.getElementById('sidebar-dl-title');
  const dlStatusEl = document.getElementById('sidebar-dl-status');
  dlTitleEl.textContent = activeTitle;
  dlTitleEl.title = activeTitle;
  document.getElementById('sidebar-dl-pct').textContent = `${pct}%`;
  document.getElementById('sidebar-dl-bar').style.width = `${Math.max(2, pct)}%`;
  dlStatusEl.textContent = statusText;
  dlStatusEl.title = statusText;

  const logsEl = document.getElementById('sidebar-dl-logs');
  if (logsEl && logs.length > 0) {
    logsEl.innerHTML = logs.map(l => `<div>${escapeHtml(l)}</div>`).join('');
    logsEl.scrollTop = logsEl.scrollHeight;
  }
}

function updateWhisperModelsUI(models) {
  setTimeout(() => renderEnsembleModels(), 0);  // the precise mode lists the downloaded models
  if (!models) return;
  const st = models.setup_state || {};
  state.whisperPullState = st;

  const banner = document.getElementById('first-run-banner');
  if (banner) {
    banner.classList.toggle('hidden', !models.needs_first_run_setup);
  }

  const diarPill = document.getElementById('diarizer-status-pill');
  const diarInstalled = models.diarizer_installed || (models.diarizer && models.diarizer.installed);
  if (diarPill) {
    if (diarInstalled) {
      diarPill.textContent = t('uiSpeakerModelReady');
      diarPill.className = 'text-[11px] font-mono px-2.5 py-0.5 rounded-full bg-apple-green/15 text-apple-green shrink-0';
    } else {
      diarPill.textContent = t('uiDownloadsWithWhisper');
      diarPill.className = 'text-[11px] font-mono px-2.5 py-0.5 rounded-full bg-white/5 text-apple-secondary shrink-0';
    }
  }

  const activeModel = document.getElementById('set-whisper-model').value || models.active_whisper || 'large-v3-turbo';
  const catalogBox = document.getElementById('whisper-catalog-list');
  const whisperList = models.whisper_catalog || models.whisper || [];
  state.whisperInstalled = whisperList.filter(i => i.installed && i.engine !== 'onnx').map(i => i.id);
  state.onnxInstalled = whisperList.filter(i => i.installed && i.engine === 'onnx').map(i => i.id);
  state.whisperCatalog = whisperList;
  if (capDl.pending.length) setTimeout(capDlTick, 0);  // a caption model chosen while not downloaded: done yet?
  fillRecognitionSelects(whisperList, activeModel);
  renderLiveModelSelect();
  renderTxModelBar();

  if (catalogBox && whisperList.length > 0) {
    catalogBox.innerHTML = whisperList.map(item => {
      const isSelected = item.id === activeModel;
      const desc = state.uiLang === 'en' ? item.desc_en : item.desc_ru;
      const isDownloadingThis = (st.active && st.model_id === item.id) || (item.engine === 'onnx' && item.downloading);
      const sizeLabel = modelSizeLabel(item);
      const badgeLabel = item.badge || sizeLabel;

      let actionHtml = '';
      if (isDownloadingThis) {
        actionHtml = `<span class="ui-btn bg-apple-blue/20 text-apple-blue font-mono animate-pulse">${(item.engine === 'onnx' ? item.progress : st.progress) || 1}%</span>`;
      } else if (item.installed && isSelected) {
        actionHtml = `
          <div class="flex items-center gap-1.5">
            <span class="ui-btn ui-btn-state bg-apple-green/20 text-apple-green">${SVG_ICONS.check}<span>${t(speechRoutingOn() ? 'mmMainExceptRu' : 'mmMain')}</span></span>
            <button data-id="${escapeHtml(item.id)}" data-click="${item.engine === 'onnx' ? 'deleteOnnxModel' : 'deleteWhisperModel'}" data-click-args='[{"$": "data", "k": "id"}]' title="${escapeHtml(t('tipDeleteModel'))}"
              class="ui-btn ui-btn-subtle ui-btn-sq hover:text-apple-red" aria-label="${escapeHtml(t('tipDeleteModel'))}">${SVG_ICONS.trash}</button>
          </div>
        `;
      } else if (item.installed) {
        actionHtml = `
          <div class="flex items-center gap-1.5">
            <button data-id="${escapeHtml(item.id)}" data-click="selectActiveWhisperModel" data-click-args='[{"$": "data", "k": "id"}]' title="${escapeHtml(t('tipSelectModel'))}"
              class="ui-btn ui-btn-subtle text-white hover:bg-apple-blue">
              ${t('uiSelect')}
            </button>
            <button data-id="${escapeHtml(item.id)}" data-click="${item.engine === 'onnx' ? 'deleteOnnxModel' : 'deleteWhisperModel'}" data-click-args='[{"$": "data", "k": "id"}]' title="${escapeHtml(t('tipDeleteModel'))}"
              class="ui-btn ui-btn-subtle ui-btn-sq hover:text-apple-red" aria-label="${escapeHtml(t('tipDeleteModel'))}">${SVG_ICONS.trash}</button>
          </div>
        `;
      } else {
        actionHtml = `
          <button data-id="${escapeHtml(item.id)}" data-click="${item.engine === 'onnx' ? 'startOnnxModelDownload' : 'startWhisperModelDownload'}" data-click-args='[{"$": "data", "k": "id"}]' title="${escapeHtml(item.error || t('tipDownloadModel'))}"
            class="ui-btn ui-btn-primary">
            ${SVG_ICONS.download}
            <span>${t('uiDownload')} (${escapeHtml(sizeLabel)})</span>
          </button>
        `;
      }

      return `
        <div class="mc-card sx-model-card p-3 rounded-xl border transition ${
          'bg-apple-sidebar border-white/10'
        }">
          <div class="flex items-center justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div class="flex items-center flex-wrap gap-2">
                <span class="text-xs font-semibold text-white">${escapeHtml(formatModelName(item.id))}</span>
                <span class="text-[11px] font-mono px-1.5 py-0.5 rounded bg-white/5 text-apple-secondary">${escapeHtml(badgeLabel)}</span>
                <span class="text-[11px] text-apple-tertiary">${escapeHtml(item.vram)}</span>
                ${item.id === state.speechModelRu && speechRoutingOn() ? `<span class="text-[11px] px-1.5 py-0.5 rounded bg-apple-green/15 text-apple-green">${escapeHtml(t('routeTagRu'))}</span>` : ''}
                ${modelInfoButton(item.id)}
              </div>
              ${modelMetersLine(item.id)}
            </div>
            <div class="shrink-0">${actionHtml}</div>
          </div>
          ${modelInfoBlock(item.id, `${modelPurpose(item.id) ? `<p class="text-[11.5px] text-apple-label">${escapeHtml(modelPurpose(item.id))}</p>` : ''}
            <p class="text-[11.5px] text-apple-secondary leading-snug">${escapeHtml(desc)}</p>
            ${item.installed ? modelLocationHtml(item.path, item.disk_mb) : ''}`)}
        </div>
      `;
    }).join('');
  }

  const dlPanel = document.getElementById('whisper-download-panel');
  if (dlPanel && (st.active || (st.logs && st.logs.length > 0))) {
    dlPanel.classList.remove('hidden');
    const wPullStatusEl = document.getElementById('whisper-pull-status');
    wPullStatusEl.textContent = serverText(st.status || '');  // in English too (found in the audit)
    wPullStatusEl.title = serverText(st.status || '');
    document.getElementById('whisper-pull-pct').textContent = `${st.progress || 0}%`;
    document.getElementById('whisper-pull-bar').style.width = `${st.progress || 0}%`;

    const logsBox = document.getElementById('whisper-pull-logs');
    if (logsBox && st.logs) {
      logsBox.innerHTML = st.logs.map(l => `<div>${escapeHtml(l)}</div>`).join('');
      logsBox.scrollTop = logsBox.scrollHeight;
    }
  }
  syncSidebarDownloadWidget();
}

// --- First run: a ready set of models for how the app will be used, chosen for this computer ---
function firstRunPicks(data, lang) {
  const hw = data.hardware || {};
  const gpu = !!(hw.cuda_available && Number(hw.vram_total_gb || 0) >= 4);
  const vram = Number(hw.vram_total_gb || 0);
  const llm = gpu && vram >= 7.5 ? 'gemma4:e4b' : 'gemma4:e2b';  // bench-report/llm-profiles.md
  // Outside Russian: Whisper Turbo with a GPU (99 languages), Parakeet without one (fast on the CPU)
  const other = gpu ? 'large-v3-turbo' : 'parakeet-v3';
  const presets = [
    { id: 'ru', models: ['gigaam-v4'], lang: 'ru' },
    { id: 'ruen', models: ['gigaam-v4', other], lang: 'auto' },
    { id: 'multi', models: [other], lang: 'auto' },
    { id: 'custom', models: null, lang: 'auto' },
  ];
  return { presets, rec: lang === 'en' ? 'multi' : 'ruen', llm, gpu, speech: [{ id: other }] };
}

function wizardSizeMb(item) {
  if (!item) return 0;
  if (item.size_mb) return Number(item.size_mb);
  const n = parseFloat(item.size || '0');
  return /GB/i.test(item.size || '') ? n * 1024 : n;
}

function wizardSizeText(mb) {
  return mb >= 1000 ? `${(mb / 1024).toFixed(1)} ${t('unitGB')}` : `${Math.round(mb)} ${t('unitMB')}`;
}

// The Russian model and the main one of a chosen set: GigaAM takes Russian, the other model the rest.
// pick: the main one the user chose when the set has several besides GigaAM (else the first of them)
function wizardRoles(models, pick) {
  const ru = models.includes('gigaam-v4') ? 'gigaam-v4' : '';
  const others = models.filter(m => m !== 'gigaam-v4');
  const main = (pick && others.includes(pick) ? pick : others[0]) || ru;
  return { main, ru: ru && main !== ru ? ru : '' };
}

// «Выбрать модель» where nothing can analyse yet: the local analysis models with what each is good at
// and where it is weaker, the one for this computer marked, the ones too heavy for it said so
function llmFits(item, hw) {
  const gpu = hw.cuda_available ? Number(hw.vram_total_gb || 0) : 0;
  return gpu ? gpu >= Number(item.min_vram_gb || 0) : !!item.cpu_ok;
}

function openLlmPicker() {
  const data = state.system || {};
  const hw = data.hardware || {};
  const catalog = ((data.ollama || {}).catalog || []).filter(m => m.good_ru);
  if (!catalog.length) { pullFirstRunLlm(); return; }
  const rec = firstRunPicks(data, state.uiLang).llm;
  const en = state.uiLang === 'en';
  const rank = m => (m.id === rec ? 0 : llmFits(m, hw) ? 1 : 2);
  const list = catalog.slice().sort((a, b) => rank(a) - rank(b));
  let pick = (list.find(m => m.installed && llmFits(m, hw)) || list[0]).id;
  let showInfo = false;  // ⓘ: why a model needs more video memory than its file size
  document.getElementById('llm-picker')?.remove();
  const wrap = document.createElement('div');
  wrap.id = 'llm-picker';
  wrap.className = 'fixed inset-0 modal-backdrop z-[70] flex items-center justify-center p-4';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  const gpuText = hw.cuda_available && hw.vram_total_gb ? `${hwDeviceLabel(hw)} · ${hw.vram_total_gb} ${t('unitGB')}` : t('llmPickNoGpu');
  const draw = () => {
    const cur = list.find(m => m.id === pick);
    const cards = list.map(m => {
      const on = m.id === pick;
      const need = hw.cuda_available ? t('llmPickNeedVram').replace('{n}', () => m.min_vram_gb) : t('llmPickNeedGpu');
      const tag = m.id === rec ? `<span class="llm-tag llm-tag-rec">${escapeHtml(t('llmPickRecommended'))}</span>`
        : llmFits(m, hw) ? '' : `<span class="llm-tag llm-tag-heavy">${escapeHtml(need)}</span>`;
      return `<button data-pick="${escapeHtml(m.id)}" role="radio" aria-checked="${on}" class="llm-card${on ? ' llm-card-on' : ''}">
        <span class="flex items-center flex-wrap gap-1.5">
          <span class="text-xs font-semibold text-white">${escapeHtml(formatModelName(m.id))}</span>
          <span class="text-[11px] font-mono text-apple-tertiary">${escapeHtml(m.size || '')}</span>
          ${tag}${m.installed ? `<span class="llm-tag">${escapeHtml(t('llmPickInstalled'))}</span>` : ''}
        </span>
        <span class="llm-line"><b>${escapeHtml(t('llmPickGood'))}</b> ${escapeHtml(en ? m.good_en : m.good_ru)}</span>
        <span class="llm-line"><b>${escapeHtml(t('llmPickWeak'))}</b> ${escapeHtml(en ? m.weak_en : m.weak_ru)}</span>
      </button>`;
    }).join('');
    vxRedraw(wrap);
    wrap.innerHTML = `<div class="w-full max-w-lg bg-apple-card border apple-border rounded-2xl shadow-2xl p-5 space-y-3 modal-card llm-dialog">
      ${vxHead('spark', t('llmPickTitle'), { sub: t('llmPickIntro') })}
      <div class="flex items-center gap-1.5 text-[11.5px] text-apple-tertiary">${escapeHtml(t('frHardware'))}: <span class="text-apple-label">${escapeHtml(gpuText)}</span>
        <button data-a="info" class="llm-info-btn${showInfo ? ' llm-info-btn-on' : ''}" aria-expanded="${showInfo}" title="${escapeHtml(t('llmMemTitle'))}" aria-label="${escapeHtml(t('llmMemTitle'))}">i</button></div>
      ${showInfo ? `<div class="llm-info"><div class="font-medium text-apple-label">${escapeHtml(t('llmMemTitle'))}</div>
        <p>${escapeHtml(t('llmMemIntro'))}</p>
        <ul><li>${escapeHtml(t('llmMemContext'))}</li><li>${escapeHtml(t('llmMemBuffers'))}</li><li>${escapeHtml(t('llmMemOthers'))}</li></ul>
        <p>${escapeHtml(t('llmMemExample'))}</p><p>${escapeHtml(t('llmMemLess'))}</p></div>` : ''}
      ${modelCompareTable(list, { mark: pick })}
      <div class="llm-list" role="radiogroup">${cards}</div>
      <p class="text-[11px] text-apple-tertiary leading-snug">${escapeHtml(t('mmNoteLlm'))}</p>
      <div class="flex items-center gap-2 pt-1">
        <span class="flex-1"></span>
        <button data-a="no" class="ui-btn ui-btn-subtle">${escapeHtml(t('cancel'))}</button>
        <button data-a="yes" class="ui-btn ui-btn-primary">${escapeHtml(cur.installed ? t('uiSelect') : t('llmPickDownload').replace('{size}', () => cur.size || ''))}</button>
      </div></div>`;
    wrap.querySelector('.llm-dialog').style.maxHeight = `${Math.round(viewH() - 32)}px`;  // the page is zoomed: vh would not fit
    wrap.querySelector('button[data-a="yes"]').focus();
  };
  const done = () => { wrap.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); done(); } };
  wrap.addEventListener('click', e => {
    const card = e.target.closest('button[data-pick]');
    if (card) { pick = card.dataset.pick; draw(); return; }
    const a = e.target.closest('button[data-a]');
    if (e.target === wrap || (a && a.dataset.a === 'no')) { done(); return; }
    if (!a) return;
    if (a.dataset.a === 'info') { showInfo = !showInfo; draw(); wrap.querySelector('button[data-a="info"]').focus(); return; }
    done();
    const m = list.find(x => x.id === pick);
    if (m.installed) selectActiveOllamaModel(m.id); else pullOllamaModel(m.id, true);
  });
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(wrap);
  draw();
}

// The first start in short steps, one topic each (the old window had the sets, the models, their purposes
// and a comparison table on one screen: too much text, reported by the user): the AI analysis; the sound
// (the source, the microphone with a level check, the noise filter); calls (recorded by themselves, Teams
// captions; Windows only); the calendar; then what downloads, with the precise mode (every speech model)
// and the start with Windows as switches. Asked by the user to be offered here, not only in Settings. The language is not asked: the
// recommended set detects it (Russian by GigaAM, the rest by the other model); «Настроить вручную» opens
// Settings → Recognition to choose the models
// the icon of each step of the first-run window, in its head
const FRW_IC = { ai: 'spark', sound: 'mic', calls: 'people', cal: 'cal', ui: 'set', sum: 'dec' };
const ENSEMBLE_ALL = ['gigaam-v4', 'large-v3-turbo', 'large-v3', 'parakeet-v3'];
function openFirstRunWizard(data) {
  document.getElementById('first-run-wizard')?.remove();
  const wrap = document.createElement('div');
  wrap.id = 'first-run-wizard';
  wrap.className = 'fixed inset-0 modal-backdrop z-[60] flex items-center justify-center p-4';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  const hw = data.hardware || {};
  const catalog = ((data.models || {}).whisper_catalog) || state.whisperCatalog || [];
  const llmCatalog = ((data.ollama || {}).catalog) || [];
  const picks = firstRunPicks(data, state.uiLang);
  const st = { page: 'ai', ui: 'full', preset: picks.rec, ai: picks.gpu ? 'local' : 'none', ensemble: false,
    calls: false, apps: new Set(['zoom', 'teams', 'telegram']), cal: false, calSource: '', allMeet: false,
    startup: false, startupTouched: false, filter: true, teams: false, source: 'both', mic: '', country: null, subdiv: '' };
  // the country of the public holidays: the one of this computer's region, offered on the calendar step
  holidayCountries().then(() => { if (st.country === null) st.country = holidayHomeCountry(); if (document.body.contains(wrap) && st.page === 'cal') draw(); });
  // the pages in order; «calls» only where the program can watch for calls (Windows)
  // the interface asked last but one: «Всё» chosen already (the default; «Основное» is one click later in the rail too)
  const pages = () => ['ai', 'sound', env.calls && 'calls', 'cal', 'ui', 'sum'].filter(Boolean);
  // The microphones, asked when the sound step opens (the names come with the permission to listen)
  let mics = null;
  const loadMics = async () => {
    try {
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
      probe.getTracks().forEach(tr => tr.stop());
      mics = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
    } catch (e) { mics = []; }
    if (document.body.contains(wrap) && st.page === 'sound') draw();
  };
  // The microphone's level while the check runs: the bar is looked up each frame (a redraw replaces it)
  const meter = { stream: null, ctx: null, raf: 0, run: 0 };
  const stopMeter = () => {
    meter.run++;  // a start still waiting for the microphone is no longer wanted
    cancelAnimationFrame(meter.raf);
    meter.stream?.getTracks().forEach(tr => tr.stop());
    meter.ctx?.close().catch(() => null);
    meter.stream = meter.ctx = null;
  };
  const startMeter = async () => {
    stopMeter();
    const run = meter.run;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: st.mic ? { deviceId: { exact: st.mic } } : true });
    } catch (e) { if (run === meter.run) { showError(t('frwMicFailed')); draw(); } return; }
    // another start or a stop came while this one waited (a microphone picked right after «Проверить», a double
    // click, the wizard closed): its stream is closed, not left in use (found in a review)
    if (run !== meter.run) { stream.getTracks().forEach(tr => tr.stop()); return; }
    meter.stream = stream;
    meter.ctx = new AudioContext();
    const an = meter.ctx.createAnalyser();
    an.fftSize = 1024;
    meter.ctx.createMediaStreamSource(meter.stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    const tick = () => {
      an.getFloatTimeDomainData(buf);
      const peak = buf.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      const db = peak > 0 ? Math.max(-60, 20 * Math.log10(peak)) : -60;
      const bar = wrap.querySelector('.frw-level-bar');
      if (bar) bar.style.width = `${Math.round((db + 60) / 60 * 100)}%`;
      const num = wrap.querySelector('.frw-level-db');
      if (num) num.textContent = `${Math.round(db)} dB`;
      meter.raf = requestAnimationFrame(tick);
    };
    tick();
    draw();
  };
  // What this computer offers (Windows only: calls, Outlook; the filter may be there already), asked once
  const env = { calls: false, outlook: false, filter: null };
  // the calls on their own (Outlook can take its time): the head counts their step from the first step on, written in
  // place on that step so its focus stays (found in the audit: «1 из 4», then «2 из 5» on Windows)
  fetch('/api/calls/status').then(r => r.json()).catch(() => null).then(calls => {
    env.calls = !!(calls && calls.supported);
    if (!document.body.contains(wrap) || !env.calls) return;
    const head = wrap.querySelector('.frw-dots');
    if (st.page === 'ai' && head) head.innerHTML = stepHead();
    else draw();
  });
  Promise.all([
    fetch('/api/calendar/upcoming').then(r => r.json()).catch(() => null),
    fetch('/api/voice-filter/status').then(r => (r.ok ? r.json() : null)).catch(() => null),
  ]).then(([cal, filter]) => {
    env.outlook = !!(cal && cal.outlook);
    if (env.outlook && !st.calSource) st.calSource = 'outlook';
    env.filter = filter && (filter.installed || filter.can_download) ? filter : null;
    if (document.body.contains(wrap) && st.page !== 'ai') draw();
  });
  const filterMb = () => (st.filter && env.filter && !env.filter.installed ? Number(env.filter.size_mb || 0) : 0);
  const item = id => catalog.find(i => i.id === id);
  const allSpeech = ENSEMBLE_ALL.filter(id => item(id));
  const models = () => picks.presets.find(p => p.id === st.preset).models;
  const speech = () => (st.ensemble ? [...new Set([...models(), ...allSpeech])] : models());
  const llmItem = llmCatalog.find(m => m.id === picks.llm) || { size: '' };
  const badge = text => `<span class="frw-badge">${escapeHtml(text)}</span>`;
  const option = (key, on, icon, title, desc, rec) => `<button data-pick="${escapeHtml(key)}" role="radio" aria-checked="${on}" class="frw-opt${on ? ' is-on' : ''}">
      <span class="frw-ico" aria-hidden="true">${icon}</span>
      <span class="frw-opt-text"><span class="frw-opt-title">${escapeHtml(title)}${rec ? badge(t('frRecommended')) : ''}</span>
        <span class="frw-opt-desc">${escapeHtml(desc)}</span></span>
      <span class="frw-radio" aria-hidden="true"></span></button>`;
  const ICON_PC = '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>';
  const ICON_PAUSE = '<svg viewBox="0 0 24 24"><path d="M9 6v12M15 6v12"/></svg>';
  const sizeOf = ids => ids.filter(id => !item(id)?.installed).reduce((a, id) => a + wizardSizeMb(item(id)), 0);
  const ffmpegMb = () => ((data.ffmpeg || {}).available ? 0 : (((data.ffmpeg || {}).download_info || {}).size_mb || 0));
  const llmMb = () => (st.ai === 'local' ? wizardSizeMb(llmItem) : 0);
  const sw = (key, on, title, desc, more = '') => `<div class="frw-toggle">
      <label class="frw-auto-row"><span class="frw-opt-text"><span class="frw-opt-title">${escapeHtml(title)}</span>
        <span class="frw-opt-desc">${escapeHtml(desc)}</span></span>
      <input type="checkbox" role="switch" class="vs-switch" data-auto="${key}" ${on ? 'checked' : ''} /></label>${more}</div>`;
  const autoNames = () => [st.calls && env.calls && t('frwShortCalls'), st.cal && st.calSource.trim() && t('frwShortCal'),
    st.cal && st.calSource.trim() && st.allMeet && t('frwShortAll'), st.teams && env.calls && t('frwShortTeams')].filter(Boolean);
  const SOURCES = [['both', 'sourceBoth'], ['mic', 'sourceMic'], ['system', 'sourceSystem']];
  // «Шаг 2 из 5» and a dot a step
  const stepHead = () => {
    const list = pages(), at = list.indexOf(st.page);
    return `<span class="frw-step">${escapeHtml(t('frwStepOf').replace('{n}', () => at + 1).replace('{m}', () => list.length))}</span>`
      + `<span class="frw-dots-row" aria-hidden="true">${list.map((_, i) => `<span class="frw-dot${i === at ? ' is-on' : ''}"></span>`).join('')}</span>`;
  };
  const draw = () => {
    let title, sub, body, extra = '';
    if (st.page === 'sound') {
      title = t('frwSoundQ');
      sub = t('frwSoundSub');
      const usesMic = st.source !== 'system';
      const micOptions = (mics || []).map((m, i) => `<option value="${escapeHtml(m.deviceId)}" ${m.deviceId === st.mic ? 'selected' : ''}>${
        escapeHtml(m.label || t('micNumbered').replace('{n}', () => i + 1))}</option>`).join('');
      body = `<div class="frw-seg" role="radiogroup" aria-label="${escapeHtml(t('recSourceModeLabel'))}">${SOURCES.map(([id, key]) =>
          `<button data-src="${id}" role="radio" aria-checked="${st.source === id}" class="frw-seg-btn${st.source === id ? ' is-on' : ''}">${escapeHtml(t(key))}</button>`).join('')}</div>
        <p class="frw-note frw-after">${escapeHtml(t({ both: 'frwSrcBothD', mic: 'frwSrcMicD', system: 'frwSrcSysD' }[st.source]))}</p>
        ${usesMic ? `<div class="frw-toggle frw-mic">
          <label class="frw-k" for="frw-mic">${escapeHtml(t('recMicDeviceLabel'))}</label>
          <select id="frw-mic" class="frw-input frw-select" data-mic>${mics === null ? `<option value="">${escapeHtml(t('frwMicLoading'))}</option>`
            : `<option value="" ${st.mic ? '' : 'selected'}>${escapeHtml(t('uiDefaultSystemMicrophone'))}</option>${micOptions}`}</select>
          <div class="frw-level"><span class="frw-level-track"><span class="frw-level-bar"></span></span>
            <span class="frw-level-db">${meter.stream ? '' : '−60 dB'}</span>
            <button data-a="meter" class="ui-btn ui-btn-subtle">${escapeHtml(t(meter.stream ? 'frwMicStop' : 'frwMicCheck'))}</button></div>
          ${meter.stream ? `<span class="frw-note">${escapeHtml(t('frwMicSay'))}</span>` : ''}
        </div>` : ''}
        ${usesMic && env.filter ? `<div class="frw-autos frw-after">${sw('filter', st.filter, t('frwFilter'), env.filter.installed ? t('frwFilterReady')
          : t('frwFilterD').replace('{size}', () => wizardSizeText(Number(env.filter.size_mb || 0))))}</div>` : ''}`;
    } else if (st.page === 'calls') {
      title = t('frwCallsQ');
      sub = t('frwCallsSub');
      const apps = st.calls ? `<div class="frw-apps">${Object.entries(CALL_APP_NAMES).map(([id, name]) =>
        `<label class="frw-app"><input type="checkbox" data-app="${id}" ${st.apps.has(id) ? 'checked' : ''} />${escapeHtml(name)}</label>`).join('')}</div>` : '';
      body = `<div class="frw-autos">
          ${sw('calls', st.calls, t('frwCalls'), t('frwCallsD'), apps)}
          ${sw('teams', st.teams, t('teamsToggle'), t('frwTeamsD'))}
        </div>`;
    } else if (st.page === 'cal') {
      title = t('frwCalQ');
      sub = t('frwCalSub');
      const cal = st.cal ? `<div class="frw-more">
          <input type="text" spellcheck="false" class="frw-input" data-cal-src value="${escapeHtml(st.calSource)}" placeholder="${escapeHtml(t('frwCalPh'))}" aria-label="${escapeHtml(t('frwCal'))}" />
          <label class="frw-auto-row frw-sub-row"><span class="frw-opt-text"><span class="frw-opt-title">${escapeHtml(t('frwCalAll'))}</span>
            <span class="frw-opt-desc">${escapeHtml(t('frwCalAllD'))}</span></span>
          <input type="checkbox" role="switch" class="vs-switch" data-auto="allMeet" ${st.allMeet ? 'checked' : ''} /></label></div>` : '';
      body = `<div class="frw-autos">${sw('cal', st.cal, t('frwCal'), t(env.outlook ? 'frwCalDOutlook' : 'frwCalD'), cal)}</div>
        <div class="frw-autos frw-after">${holidayPickHtml(st.country || '', st.subdiv)}</div>`;
    } else if (st.page === 'ui') {
      title = t('frwUiQ');
      sub = t('frwUiSub');
      const ICON_ALL = '<svg viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="4.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/></svg>';
      const ICON_MAIN = '<svg viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M3.5 9h17M8 9v10.5"/></svg>';
      body = `<div class="frw-opts" role="radiogroup">
          ${option('ui:full', st.ui === 'full', ICON_ALL, t('frwUiFull'), t('frwUiFullD'), false)}
          ${option('ui:basic', st.ui === 'basic', ICON_MAIN, t('frwUiBasic'), t('frwUiBasicD'), false)}
        </div>`;
    } else if (st.page === 'ai') {
      title = t('frwAiQ');
      sub = t('frwAiSub');
      extra = `<div class="frw-hw">${escapeHtml(t('frHardware'))}: ${escapeHtml(hwDeviceLabel(hw))}${hw.vram_total_gb ? ` · ${hw.vram_total_gb} ${t('unitGB')}` : ''}</div>`;
      const local = t('frwAiLocalD').replace('{model}', () => formatModelName(picks.llm)).replace('{size}', () => (wizardSizeMb(llmItem) ? wizardSizeText(wizardSizeMb(llmItem)) : ''));
      body = `<div class="frw-opts" role="radiogroup">
          ${option('ai:local', st.ai === 'local', ICON_PC, t('frwAiLocal'), (data.ollama || {}).installed ? local : `${local} · ${t('frwWithOllama')}`, picks.gpu)}
          ${option('ai:none', st.ai === 'none', ICON_PAUSE, t('frwAiNone'), t('frwAiNoneD'), !picks.gpu)}
        </div>`;
    } else {
      title = t('frwSumQ');
      sub = t('frwSumSub');
      const ids = speech();
      const total = sizeOf(ids) + ffmpegMb() + llmMb() + filterMb();
      const aiTitle = { local: t('frwAiLocal'), none: t('frwAiNone') }[st.ai];
      const row = (k, v, d, size, strong) => `<div class="frw-row"><span class="frw-k">${escapeHtml(k)}</span>
          <span class="frw-v">${escapeHtml(v)}${d ? `<span class="frw-d">${escapeHtml(d)}</span>` : ''}</span>
          <span class="frw-size${strong ? ' is-total' : ''}">${escapeHtml(size)}</span></div>`;
      const speechSize = sizeOf(ids) + ffmpegMb();
      body = `<div class="frw-sum">
          ${row(t('frwSpeech'), t(st.preset === 'multi' ? 'frwMulti' : 'frwRuen'),
            ids.map(formatModelName).concat(ffmpegMb() ? ['FFmpeg'] : []).join(' · '), speechSize ? wizardSizeText(speechSize) : t('llmPickInstalled'))}
          ${row(t('frwAi'), aiTitle, st.ai === 'local' ? formatModelName(picks.llm) : '', llmMb() ? wizardSizeText(llmMb()) : '')}
          ${row(t('frwAuto'), autoNames().join(' · ') || t('frwAutoNone'), filterMb() ? t('frwFilter') : '', filterMb() ? wizardSizeText(filterMb()) : '')}
          ${row(t('frwTotal'), '', '', total ? wizardSizeText(total) : t('frwNothing'), true)}
        </div>
        ${allSpeech.length > 1 ? `<label class="frw-toggle">
          <span class="frw-opt-text"><span class="frw-opt-title">${escapeHtml(t('frwPrecise'))}${badge(t('frwPreciseBadge'))}</span>
            <span class="frw-opt-desc">${escapeHtml(t('frwPreciseD').replace('{n}', () => String(allSpeech.length)))}</span></span>
          <input type="checkbox" role="switch" class="vs-switch" data-ens ${st.ensemble ? 'checked' : ''} /></label>` : ''}
        <div class="frw-autos frw-after">${sw('startup', st.startup, t('frwStartup'), t('frwStartupD'))}</div>
        <p class="frw-after frw-note">${escapeHtml(t('frwProgress'))}</p>`;
    }
    const at = pages().indexOf(st.page);
    vxRedraw(wrap);
    wrap.innerHTML = `<div class="frw" id="first-run-dialog">
      <div class="frw-head"><span class="vx-head-ic" aria-hidden="true">${pultIcon(FRW_IC[st.page] || 'set')}</span><h2 class="frw-title">${escapeHtml(title)}</h2><span class="frw-dots">${stepHead()}</span></div>
      <p class="frw-sub">${escapeHtml(sub)}</p>${extra}
      <div class="frw-body">${body}</div>
      <div class="frw-foot">
        <button data-a="later" class="frw-later">${escapeHtml(t('frLater'))}</button>
        ${at > 0 ? `<button data-a="back" class="ui-btn ui-btn-subtle">${escapeHtml(t('frBack'))}</button>` : ''}
        <button data-a="next" class="ui-btn ui-btn-primary">${escapeHtml(st.page !== 'sum' ? t('frNext') : t('frStart'))}</button>
      </div></div>`;
    wrap.querySelector('#first-run-dialog').style.maxHeight = `${Math.round(viewH() - 32)}px`;  // the page is zoomed: vh would not fit
  };
  draw();
  // The calendar address is typed: kept as it is, without a redraw that would take the focus away
  wrap.addEventListener('input', e => {
    if (e.target.matches('input[data-cal-src]')) st.calSource = e.target.value;
  });
  wrap.addEventListener('change', e => {
    if (e.target.matches('select[data-hol-country]')) { st.country = e.target.value; st.subdiv = ''; draw(); return; }
    if (e.target.matches('select[data-hol-subdiv]')) { st.subdiv = e.target.value; return; }
    if (!e.target.matches('select[data-mic]')) return;
    st.mic = e.target.value;
    if (meter.stream) startMeter();  // the check follows the chosen microphone
  });
  wrap.addEventListener('click', async e => {
    const ens = e.target.closest('input[data-ens]');
    if (ens) { st.ensemble = ens.checked; draw(); return; }  // every speech model joins the list to download
    const auto = e.target.closest('input[data-auto]');
    if (auto) {
      const key = auto.dataset.auto;
      st[key] = auto.checked;
      if (key === 'startup') st.startupTouched = true;
      // a recording that starts by itself needs the program running: it starts with Windows (the switch
      // is on the last page), unless the user has already said otherwise there
      if ((key === 'calls' || key === 'allMeet') && auto.checked && !st.startupTouched) st.startup = true;
      if (key === 'calls' || key === 'cal' || key === 'allMeet' || key === 'startup') draw();
      return;
    }
    const app = e.target.closest('input[data-app]');
    if (app) { if (app.checked) st.apps.add(app.dataset.app); else st.apps.delete(app.dataset.app); return; }
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.pick) {
      const [kind, value] = b.dataset.pick.split(':');
      if (kind === 'ui') { st.ui = value; applyUiLevel(value); } else st.ai = value;  // the interface shows at once, behind the wizard
      draw();
      return;
    }
    if (b.dataset.src) {
      st.source = b.dataset.src;
      if (st.source === 'system') stopMeter();
      draw();
      return;
    }
    if (b.dataset.a === 'meter') { if (meter.stream) { stopMeter(); draw(); } else startMeter(); return; }
    if (b.dataset.a === 'later') {
      stopMeter(); wrap.remove();
      // a new install: what earlier versions did not have is no news (the settings among them stay to ask)
      const news = SETUP_STEPS.filter(x => x.kind === 'news').map(x => x.id);
      fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { setup_done: JSON.stringify(news), ui_level: st.ui } }) }).catch(() => null);
      openModal('settings', 'recognition');
      return;
    }
    if (b.dataset.a === 'back' || (b.dataset.a === 'next' && st.page !== 'sum')) {
      stopMeter();
      const list = pages();
      st.page = list[Math.max(0, list.indexOf(st.page) + (b.dataset.a === 'back' ? -1 : 1))];
      if (st.page === 'sound' && mics === null) loadMics();
      draw();
      return;
    }
    if (b.dataset.a === 'next') {
      stopMeter();
      wrap.remove();
      const calSource = st.cal ? st.calSource.trim() : '';
      // only what was turned on (or the filter, on by default, turned off): the rest stays as it was
      const automation = {
        ...(st.calls && env.calls && st.apps.size ? { call_auto_record: 'true', call_apps: [...st.apps].join(',') } : {}),
        ...(calSource ? { calendar_ics: calSource, meet_auto_all: String(st.allMeet) } : {}),
        ...(st.startup ? { start_with_windows: 'true', close_to_tray: 'true' } : {}),
        ...(st.teams && env.calls ? { teams_captions: 'true' } : {}),
        // the source is the default recording preset's (the studio's ★): the red button, the hotkey and the tray
        record_default_preset: { both: 'call', mic: 'note', system: 'system' }[st.source] || 'call',
        ...(st.mic && st.source !== 'system' ? { record_mic_device: st.mic } : {}),
        ...(env.filter && !st.filter ? { rec_voice_filter: 'false' } : {}),
        ...(st.country ? { holiday_country: st.country, holiday_subdiv: st.subdiv } : {}),
        ui_level: st.ui,
        // the steps of the setup after an update are this wizard's already: not asked again
        setup_done: JSON.stringify(SETUP_STEPS.map(x => x.id)),
      };
      await runFirstRunSetup(data, models(), st.ai, picks, '', st.ensemble, speech(), automation, !!filterMb());
    }
  });
  document.body.appendChild(wrap);
}

// What the wizard chose: the settings, then FFmpeg, the speech models (Whisper ones one after another:
// the app downloads one at a time) and the analysis model, all in the background
async function runFirstRunSetup(data, chosen, ai, picks, mainPick, ensemble = false, toDownload = null, automation = {}, getFilter = false) {
  const roles = wizardRoles(chosen, mainPick);
  const preset = picks.presets.find(p => p.models && p.models.join() === chosen.join());
  const settings = { whisper_model: roles.main, speech_model_ru: roles.ru,
    language: preset ? preset.lang : (chosen.length === 1 && chosen[0] === 'gigaam-v4' ? 'ru' : 'auto') };
  if (ensemble === true) {  // the precise mode for every new recording, with every speech model downloaded
    settings.asr_ensemble = 'true';
    settings.asr_ensemble_models = (Array.isArray(toDownload) ? toDownload : chosen).filter(id => ENSEMBLE_ALL.includes(id)).join(',');
  }
  // calls, the start with Windows, the noise filter; the calendar goes on its own below: an address the
  // server refuses would lose every other choice of the wizard with it
  const { calendar_ics: calSource, meet_auto_all: allMeet, ...rest } = automation;
  Object.assign(settings, rest);
  const saved = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings }) }).catch(() => null);
  if (!saved || !saved.ok) {
    const err = saved ? await saved.json().catch(() => ({})) : {};
    showError(serverText(err.detail) || t('errorGeneric'));
  }
  if (calSource) {
    const cal = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { calendar_ics: calSource, meet_auto_all: allMeet || 'false' } }) }).catch(() => null);
    if (!cal || !cal.ok) {
      const err = cal ? await cal.json().catch(() => ({})) : {};
      showError(`${t('frwCalFailed')} ${serverText(err.detail) || t('errorGeneric')}`);
    }
  }
  state.speechModelRu = roles.ru;
  document.getElementById('set-whisper-model').value = roles.main;
  if (!(data.ffmpeg || {}).available && (data.ffmpeg || {}).can_download) fetch('/api/ffmpeg/install', { method: 'POST' }).catch(() => null);
  const catalog = ((data.models || {}).whisper_catalog) || state.whisperCatalog || [];
  // what the wizard downloads: the chosen models, and Whisper Pro for the precise mode
  const todo = (Array.isArray(toDownload) ? toDownload : chosen).map(id => catalog.find(i => i.id === id)).filter(i => i && !i.installed);
  todo.filter(i => i.engine === 'onnx').forEach(i => startOnnxModelDownload(i.id));
  const whisperQueue = todo.filter(i => i.engine !== 'onnx').map(i => i.id);
  const nextWhisper = () => {
    const id = whisperQueue.shift();
    if (!id) return;
    startWhisperModelDownload(id, id !== roles.main);
    // the next one when this download ends (the app downloads one Whisper model at a time)
    // One question at a time: two slow answers would both see the end and skip a queued model
    let busy = false, done = false;
    const wait = setInterval(async () => {
      if (busy || done) return;
      busy = true;
      const m = await fetch('/api/models/status').then(r => r.json()).catch(() => null);
      busy = false;
      if (!done && m && !(m.setup_state || {}).active) { done = true; clearInterval(wait); nextWhisper(); }
    }, 3000);
  };
  nextWhisper();
  if (ai === 'local') pullOllamaModel(picks.llm, true);
  if (getFilter) installVoiceFilter();
  showToast(t('frDownloading'));
  await loadSystemInfo();
}

async function selectActiveWhisperModel(modelId) {
  document.getElementById('set-whisper-model').value = modelId;
  document.getElementById('upload-model').value = modelId;
  const res = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { whisper_model: modelId } })
  }).catch(() => null);
  await loadSystemInfo();  // the lists show the model kept either way
  if (!res || !res.ok) { showError(res ? errorText(await readJson(res), res) : t('errorGeneric')); return; }
  const pretty = formatModelName(modelId);
  showToast(t('modelSpeechPicked').replace('{name}', () => pretty));
}

// Where a downloaded model is on the disk, with its size and a button to show it in Explorer
function modelLocationHtml(path, mb, label) {
  if (!path) return '';
  const size = mb ? ` · ${mb >= 1024 ? (mb / 1024).toFixed(1) + ' ' + t('unitGB') : mb + ' ' + t('unitMB')}` : '';
  return `<div class="mt-1.5 flex items-center gap-1.5 min-w-0 text-[11px] text-apple-tertiary">
      <span class="shrink-0">${escapeHtml(label || t('modelLocation'))}${size}:</span>
      <span class="font-mono truncate" title="${escapeHtml(path)}">${escapeHtml(path)}</span>
      <button data-path="${escapeHtml(path)}" data-click="revealPath" data-click-args='[{"$": "data", "k": "path"}]' class="shrink-0 text-apple-blue hover:underline">${escapeHtml(t('modelReveal'))}</button>
    </div>`;
}

async function confirmModelDelete(name, path) {
  return confirmDialog(t('modelDeleteTitle'), t('modelDeleteText').replace('{name}', () => name) + (path ? `\n${path}` : ''), t('modelDeleteBtn'));
}

async function deleteWhisperModel(modelId) {
  const pretty = formatModelName(modelId);
  const item = (state.whisperCatalog || []).find(i => i.id === modelId) || {};
  if (!(await confirmModelDelete(pretty, item.path))) return;
  const res = await fetch(`/api/models/${encodeURIComponent(modelId)}`, { method: 'DELETE' });
  if (!res.ok) { showError((await readJson(res)).detail); return; }
  await loadSystemInfo();
  showToast(t('modelDeletedToast').replace('{name}', () => pretty), null, 'success');
}

async function deleteOllamaModel(name) {
  if (!(await confirmModelDelete(formatModelName(name), ''))) return;
  const res = await fetch(`/api/ollama/models/${encodeURIComponent(name)}`, { method: 'DELETE' });
  if (!res.ok) { showError((await readJson(res)).detail); return; }
  updateOllamaUI(await readJson(res));
  showToast(t('modelDeleted').replace('{name}', () => formatModelName(name)));
}

function startWhisperPollingLoop(modelId) {
  clearInterval(window._whisperPollTimer);
  // One request at a time, and only for the current loop: a slow answer must not toast twice or
  // stop a loop started after it
  let busy = false;
  const timer = window._whisperPollTimer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const res = await fetch('/api/models/status');
      const data = await readJson(res);
      if (window._whisperPollTimer !== timer) return;
      updateWhisperModelsUI(data);
      if (!data.setup_state || !data.setup_state.active) {
        clearInterval(timer);
        window._whisperPollTimer = null;
        await loadSystemInfo();
        if (data.setup_state && data.setup_state.progress === 100) {
          const pretty = formatModelName(modelId);
          showToast(t('modelReadyToast').replace('{name}', () => pretty));
        }
      }
    } catch (e) {} finally { busy = false; }
  }, 800);
}

// keepMain: downloaded as the Russian model (or for later), the main model stays as it is
async function startWhisperModelDownload(modelId, keepMain = false) {
  // another Whisper model downloading: this one waits in «Дальше» of the drawer «Модели» (models_drawer.js); the
  // server would have answered with the download running and never started this one
  if (typeof mdEnqueue === 'function' && mdEnqueue('whisper', modelId, { keepMain })) return;
  if (!keepMain) {
    document.getElementById('set-whisper-model').value = modelId;
    document.getElementById('upload-model').value = modelId;
  }
  const pretty = formatModelName(modelId);

  state.whisperPullState = {
    active: true,
    model_id: modelId,
    progress: 1,
    status: t('modelDownloadStarting').replace('{name}', () => pretty),
    logs: []
  };
  syncSidebarDownloadWidget();

  const dlPanel = document.getElementById('whisper-download-panel');
  if (dlPanel) dlPanel.classList.remove('hidden');
  document.getElementById('whisper-pull-status').textContent = state.whisperPullState.status;
  document.getElementById('whisper-pull-pct').textContent = '1%';
  document.getElementById('whisper-pull-bar').style.width = '2%';

  const res = await fetch('/api/models/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      whisper_model: modelId,
      install_diarizer: true,
      select: !keepMain
    })
  }).catch(() => null);
  // refused (another download runs, no space): said, and the panel of the download goes (it showed 1 % for ever)
  if (!res || !res.ok) {
    showError(res ? errorText(await readJson(res), res) : t('errorGeneric'));
    state.whisperPullState = { active: false, logs: [] };
    syncSidebarDownloadWidget();
    if (dlPanel) dlPanel.classList.add('hidden');
    await loadSystemInfo();
    return;
  }

  if (!keepMain) {
    fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { whisper_model: modelId } })
    });
  }

  startWhisperPollingLoop(modelId);
}

function updateOllamaUI(ollama) {
  if (!ollama) return;
  const ps = ollama.pull_state || {};
  state.ollamaPullState = ps;

  const pill = document.getElementById('settings-ollama-pill');
  const catalogBox = document.getElementById('ollama-catalog-list');
  const activeModel = document.getElementById('set-ollama-model').value || ollama.active_model || 'gemma4:e2b';

  if (ollama.running) {
    pill.textContent = t('uiOllamaActive');
    pill.className = 'text-[11.5px] font-mono px-2.5 py-0.5 rounded-full bg-apple-green/15 text-apple-green shrink-0';
  } else {
    pill.textContent = ollama.installed
      ? t('uiOllamaNotRunning')
      : t('uiOllamaNotInstalled');
    pill.className = 'text-[11.5px] font-mono px-2.5 py-0.5 rounded-full bg-apple-amber/15 text-apple-amber shrink-0';
  }

  state.lastOllama = ollama;
  renderSummaryModelSelect();
  renderSemanticModelCard();

  if (catalogBox && ollama.catalog) {
    catalogBox.innerHTML = ollama.catalog.map(item => {
      const isSelected = item.id === activeModel;
      const desc = state.uiLang === 'en' ? item.desc_en : item.desc_ru;
      const isPullingThis = ps && ps.active && ps.model === item.id;
      const pretty = formatModelName(item.id);
      const badgeLabel = item.badge || item.size || '';

      let actionHtml = '';
      if (isPullingThis) {
        actionHtml = `<span class="ui-btn bg-apple-blue/20 text-apple-blue font-mono animate-pulse">${ps.progress || 1}%</span>`;
      } else if (item.installed) {
        const del = `<button data-id="${escapeHtml(item.installed_as || item.id)}" data-click="deleteOllamaModel" data-click-args='[{"$": "data", "k": "id"}]' title="${escapeHtml(t('tipDeleteModel'))}"
              class="ui-btn ui-btn-subtle ui-btn-sq hover:text-apple-red" aria-label="${escapeHtml(t('tipDeleteModel'))}">${SVG_ICONS.trash}</button>`;
        actionHtml = isSelected
          ? `<div class="flex items-center gap-1.5"><span class="ui-btn ui-btn-state bg-apple-green/20 text-apple-green">${SVG_ICONS.check}<span>${t('uiActive')}</span></span>${del}</div>`
          : `<div class="flex items-center gap-1.5">
          <button data-id="${escapeHtml(item.id)}" data-click="selectActiveOllamaModel" data-click-args='[{"$": "data", "k": "id"}]' title="${escapeHtml(t('tipSelectModel'))}"
            class="ui-btn ui-btn-subtle text-white hover:bg-apple-blue">
            ${t('uiSelect')}
          </button>${del}</div>`;
      } else {
        actionHtml = `
          <button data-id="${escapeHtml(item.id)}" data-click="pullOllamaModel" data-click-args='[{"$": "data", "k": "id"}]' title="${escapeHtml(t('tipDownloadModel'))}"
            class="ui-btn ui-btn-primary">
            ${SVG_ICONS.download}
            <span>${t('uiDownload')} (${escapeHtml(item.size)})</span>
          </button>
        `;
      }

      return `
        <div class="mc-card p-3 rounded-xl border transition ${
          'bg-apple-sidebar border-white/10'
        }">
          <div class="flex items-center justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div class="flex items-center flex-wrap gap-2">
                <span class="text-xs font-semibold text-white">${escapeHtml(pretty)}</span>
                <span class="text-[11px] font-mono px-1.5 py-0.5 rounded bg-white/5 text-apple-secondary">${escapeHtml(badgeLabel)}</span>
                <span class="text-[11px] text-apple-tertiary">${escapeHtml(item.vram)}</span>
                ${modelInfoButton(item.id)}
              </div>
              ${modelMetersLine(item.id)}
            </div>
            <div class="shrink-0">${actionHtml}</div>
          </div>
          ${modelInfoBlock(item.id, `<p class="text-[11.5px] text-apple-secondary leading-snug">${escapeHtml(desc)}</p>
            ${item.installed ? modelLocationHtml(ollama.models_dir, 0, t('modelLocationOllama')) : ''}`)}
        </div>
      `;
    }).join('');
  }
  const trBox = document.getElementById('translate-catalog-list');
  if (trBox && ollama.translate_catalog) trBox.innerHTML = translateModelCards(ollama, ps);
  renderTranslateChoices(ollama);

  const dlPanel = document.getElementById('ollama-download-panel');
  if (dlPanel && ps && (ps.active || (ps.logs && ps.logs.length > 0))) {
    dlPanel.classList.remove('hidden');
    const oPullStatusEl = document.getElementById('ollama-pull-status');
    // the server's Russian status and log lines get their English in server_text.js
    const pullStatus = serverText(ps.status || '');
    oPullStatusEl.textContent = pullStatus;
    oPullStatusEl.title = pullStatus;
    document.getElementById('ollama-pull-pct').textContent = `${ps.progress || 0}%`;
    document.getElementById('ollama-pull-bar').style.width = `${ps.progress || 0}%`;

    const logsBox = document.getElementById('ollama-pull-logs');
    if (logsBox && ps.logs) {
      logsBox.innerHTML = ps.logs.map(l => `<div>${escapeHtml(serverText(l))}</div>`).join('');
      logsBox.scrollTop = logsBox.scrollHeight;
    }
  }
  syncSidebarDownloadWidget();
}

// --- Auto-import folder (app/watch_folder.py) ---
function renderWatchFolder(st) {
  document.getElementById('watch-folder-path').textContent = st.folder || t('watchOff');
  const box = document.getElementById('watch-folder-status');
  box.textContent = st.error ? st.error : st.folder ? t('watchOn').replace('{n}', () => st.imported || 0) + (st.last_import ? ` · ${st.last_import}` : '') : '';
  box.className = 'text-[11.5px] ' + (st.error ? 'text-apple-amber' : 'text-apple-tertiary');
}

async function loadWatchFolder() {
  const st = await fetch('/api/watch-folder').then(r => r.json()).catch(() => null);
  if (st) renderWatchFolder(st);
}

async function pickWatchFolder() {
  const st = await fetch('/api/watch-folder/pick', { method: 'POST' }).then(r => r.json()).catch(() => null);
  if (st && st.ok) { renderWatchFolder(st); showToast(t('watchSet')); }
}

async function watchFolderOff() {
  const st = await fetch('/api/watch-folder/off', { method: 'POST' }).then(r => r.json()).catch(() => null);
  if (st) renderWatchFolder(st);
}

// --- Backup of the library (app/backup.py) ---
async function loadBackupInfo() {
  const st = await fetch('/api/backup').then(r => r.json()).catch(() => null);
  const el = document.getElementById('backup-media-size');
  if (st && el) el.textContent = st.media_files ? `(${st.media_files} · ${st.media_mb} MB)` : '';
}

// Files in the data folder that no recording uses any more: shown with their size, removed on request
async function loadOrphans() {
  const st = await fetch('/api/storage/orphans').then(r => r.json()).catch(() => null);
  const row = document.getElementById('orphans-row');
  if (!row) return;
  row.classList.toggle('hidden', !st || !st.files);
  if (st && st.files) {
    document.getElementById('orphans-text').textContent =
      t('orphansFound').replace('{n}', () => st.files).replace('{size}', () => formatBytes(st.bytes));
  }
}

async function deleteOrphans() {
  if (!(await askConfirm(t('orphansConfirm'), true, t('cfDeleteFiles')))) return;
  const btn = document.getElementById('orphans-btn');
  btn.disabled = true;
  try {
    const res = await fetch('/api/storage/orphans/delete', { method: 'POST' });
    const data = await readJson(res);
    if (!res.ok) throw new Error(data.detail || t('errorGeneric'));
    showToast(t('orphansDeleted').replace('{n}', () => data.files).replace('{size}', () => formatBytes(data.bytes)));
  } catch (e) {
    showError(e.message);
  } finally {
    btn.disabled = false;
    loadOrphans();
  }
}

async function makeBackup() {
  const box = document.getElementById('backup-status');
  const btn = document.getElementById('backup-make-btn');
  btn.disabled = true;
  box.className = 'text-[11.5px] text-apple-tertiary';
  box.textContent = t('backupMaking');
  try {
    const res = await fetch('/api/backup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ with_media: document.getElementById('backup-with-media').checked }) });
    const data = await readJson(res);
    if (!res.ok) throw new Error(data.detail || t('errorGeneric'));
    box.textContent = data.cancelled ? '' : t('backupMade').replace('{path}', () => data.path).replace('{mb}', () => data.size_mb);
  } catch (e) {
    box.className = 'text-[11.5px] text-apple-amber';
    box.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

async function restoreBackup() {
  if (!(await confirmDialog(t('backupRestoreTitle'), t('backupRestoreText'), t('backupRestore').replace('…', '')))) return;
  const box = document.getElementById('backup-status');
  box.className = 'text-[11.5px] text-apple-tertiary';
  box.textContent = t('backupReading');
  const res = await fetch('/api/backup/restore', { method: 'POST' });
  const data = await readJson(res);
  if (!res.ok) { box.className = 'text-[11.5px] text-apple-amber'; box.textContent = data.detail || t('errorGeneric'); return; }
  if (data.cancelled) { box.textContent = ''; return; }
  box.className = 'text-[11.5px] text-apple-green';
  box.textContent = t('backupRestored').replace('{n}', () => data.recordings).replace('{m}', () => data.media_restored);
}

// --- GigaAM / Parakeet on the NVIDIA GPU (app/onnx_gpu.py) ---
let _onnxGpuTimer = null;

function renderOnnxGpu(st) {
  const box = document.getElementById('onnx-gpu-box');
  box.classList.toggle('hidden', !st.nvidia);
  if (!st.nvidia) return;
  const label = document.getElementById('onnx-gpu-status');
  label.className = 'text-[11.5px] ' + (st.error ? 'text-apple-amber' : st.active ? 'text-apple-green' : 'text-apple-secondary');
  label.textContent = st.installing ? t('onnxGpuInstalling')
    : st.error ? st.error
    : st.removal_pending ? t('onnxGpuRemovePending')
    : st.active ? t('onnxGpuActive')
    : st.restart_needed ? t('onnxGpuRestart')
    : st.installed ? t('onnxGpuNoCuda')
    : t('onnxGpuMissing');
  document.getElementById('onnx-gpu-install').classList.toggle('hidden', st.installed || st.installing);
  document.getElementById('onnx-gpu-remove').classList.toggle('hidden', !st.installed || st.installing);
  clearTimeout(_onnxGpuTimer);
  if (st.installing) _onnxGpuTimer = setTimeout(loadOnnxGpu, 2000);
}

function setOnnxDevices(value, onlyWhenAllCpu = false) {
  const sels = ['gigaam', 'parakeet'].map(f => document.getElementById(`set-onnx-${f}-device`)).filter(Boolean);
  if (onlyWhenAllCpu && sels.some(x => x.value !== 'cpu')) return;
  sels.forEach(x => { x.value = value; });
  scheduleSettingsSave();
}

function onnxGpuSetting() {
  return ['gigaam', 'parakeet'].some(f => document.getElementById(`set-onnx-${f}-device`)?.value !== 'cpu') ? 'true' : 'false';
}

async function loadOnnxGpu() {
  const st = await fetch('/api/onnx-gpu').then(r => r.json()).catch(() => null);
  if (st) renderOnnxGpu(st);
}

async function installOnnxGpu() {
  const res = await fetch('/api/onnx-gpu/install', { method: 'POST' });
  const data = await readJson(res);
  if (!res.ok) { showError(data.detail); return; }
  setOnnxDevices('auto', true);  // installed to be used: on the video card, unless one of them was kept on the processor
  renderOnnxGpu(data);
}

async function removeOnnxGpu() {
  if (!await askConfirm(t('onnxGpuRemoveConfirm'), true, t('cfDeleteBuild'))) return;
  const data = await fetch('/api/onnx-gpu/remove', { method: 'POST' }).then(r => r.json()).catch(() => null);
  setOnnxDevices('cpu');  // the server turned onnx_gpu off with the build: both on the processor
  if (data) renderOnnxGpu(data);
}

// --- Nemotron 3 Diarization (app/nemotron_diar.py): who speaks when, downloaded on request ---
let _nemotronTimer = null;

function renderNemotron(st) {
  const label = document.getElementById('nemotron-status');
  if (!label) return;
  document.getElementById('set-nemotron').checked = !!st.chosen;
  document.getElementById('set-nemotron').dataset.noRun = !st.library && !st.chosen ? '1' : '';  // nothing to run it with
  syncVoiceProfilesToggle();  // and locked while the speakers are not separated
  label.className = 'text-[11.5px] ' + (st.error ? 'text-apple-amber' : st.installed && st.chosen ? 'text-apple-green' : 'text-apple-secondary');
  label.textContent = st.installing ? t('nemotronInstalling')
    : st.error ? serverText(st.error)
    : !st.library ? t('nemotronNoLibrary')
    : st.installed ? (st.chosen ? t('nemotronActive') : t('nemotronInstalled')).replace('{mb}', () => st.disk_mb)
    : t('nemotronMissing');
  document.getElementById('nemotron-install').classList.toggle('hidden', st.installed || st.installing || !st.library);
  document.getElementById('nemotron-remove').classList.toggle('hidden', !st.installed || st.installing);
  clearTimeout(_nemotronTimer);
  if (st.installing) _nemotronTimer = setTimeout(loadNemotron, 2000);
}

async function loadNemotron() {
  const st = await fetch('/api/nemotron').then(r => r.json()).catch(() => null);
  if (st) renderNemotron(st);
}

async function installNemotron() {
  const res = await fetch('/api/nemotron/install', { method: 'POST' });
  const data = await readJson(res);
  if (!res.ok) { showError(data.detail); return; }
  renderNemotron(data);
}

// The switch: on downloads the model when it is not there yet, off goes back to ECAPA (the model stays)
async function toggleNemotron() {
  const on = document.getElementById('set-nemotron').checked;
  const st = await fetch('/api/nemotron').then(r => r.json()).catch(() => null);
  if (on && st && !st.installed && st.library) { installNemotron(); return; }
  const res = await fetch('/api/nemotron/choose', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ on }) });
  const data = await readJson(res);
  if (!res.ok) { showError(data.detail); return; }
  renderNemotron(data);
}

async function removeNemotron() {
  if (!await askConfirm(t('nemotronRemoveConfirm'), true, t('cfDeleteFiles'))) return;
  const data = await fetch('/api/nemotron/remove', { method: 'POST' }).then(r => r.json()).catch(() => null);
  if (data) renderNemotron(data);
}

// --- The user's calendar (app/calendar_ics.py; "outlook": app/calendar_outlook.py) ---
async function loadCalendarSource() {
  const st = await fetch('/api/calendar/upcoming').then(r => r.json()).catch(() => null);
  document.getElementById('calendar-outlook-btn')?.classList.toggle('hidden', !(st && st.outlook));
}

function useOutlookCalendar() {
  document.getElementById('set-calendar-ics').value = 'outlook';
  checkCalendar();
}

async function checkCalendar() {
  const box = document.getElementById('calendar-status');
  const source = document.getElementById('set-calendar-ics').value.trim();
  box.className = 'text-[11.5px] text-apple-tertiary';
  box.textContent = t('calendarChecking');
  await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { calendar_ics: source } }) }).catch(() => null);
  const st = await fetch('/api/calendar/upcoming?refresh=true').then(r => r.json()).catch(() => null);
  if (!st || !st.configured) { box.textContent = source ? t('errorGeneric') : t('watchOff'); return; }
  if (st.error) { box.className = 'text-[11.5px] text-apple-amber'; box.textContent = st.error; return; }
  box.textContent = t('calendarOk').replace('{n}', () => st.count).replace('{next}', () => st.events.length);
}

// --- Calls recorded by themselves (app/call_watch.py) ---
const CALL_APP_NAMES = { zoom: 'Zoom', teams: 'Microsoft Teams', telegram: 'Telegram', discord: 'Discord', skype: 'Skype', whatsapp: 'WhatsApp' };

async function fillCallSettings(s) {
  const st = await fetch('/api/calls/status').then(r => r.json()).catch(() => ({ supported: false }));
  // the automatic recording of calls only where it works; the Teams captions of the same card stay
  document.querySelectorAll('#modal-settings [data-call-row]').forEach(el => el.classList.toggle('hidden', !st.supported));
  document.getElementById('set-call-record').checked = s.call_auto_record === 'true';
  document.getElementById('set-meeting-follow').checked = s.meeting_follow !== 'false';
  document.getElementById('set-import-copy').checked = s.import_copy === 'true';
  document.getElementById('set-voice-filter').checked = s.rec_voice_filter !== 'false';
  refreshVoiceFilterStatus();
  const chosen = new Set((s.call_apps || 'zoom,teams,telegram').split(','));
  document.getElementById('call-apps').innerHTML = Object.entries(CALL_APP_NAMES).map(([id, name]) =>
    `<label class="flex items-center gap-1.5 text-[11.5px] text-apple-label cursor-pointer"><input type="checkbox" data-call-app="${id}" ${chosen.has(id) ? 'checked' : ''} class="rounded bg-apple-sidebar border-white/20 text-apple-blue" />${escapeHtml(name)}</label>`).join('');
  fillRecordPresetSettings(s);
  renderCallSettings();
}

// The recording presets of the studio in the lists of Settings: «Набор записи по умолчанию» is the studio's ★
// (record_default_preset: the red button, the hotkey, the tray), «Набор записи для звонков» the one of calls
// (`s`: the settings just read, their call preset shown; without it the list keeps its choice)
function fillRecordPresetSettings(s = null) {
  const options = recordPresets().map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(presetLabel(p))}</option>`).join('');
  const def = document.getElementById('set-record-preset');
  if (def) {
    def.innerHTML = options;
    def.value = defaultRecordPresetId();
    renderRecordPresetSource();
  }
  const call = document.getElementById('set-call-preset');
  if (call) {
    const keep = s ? s.call_preset : call.value;
    call.innerHTML = options;
    call.value = [...call.options].some(o => o.value === keep) ? keep : (call.options[0] || {}).value || '';
  }
}

// The source is a part of the preset: shown under its name
function renderRecordPresetSource() {
  const p = recordPresets().find(x => x.id === document.getElementById('set-record-preset')?.value);
  const cap = document.getElementById('record-preset-src');
  if (cap) cap.textContent = p ? t('presetSourceCap').replace('{src}', () => t(`presetSrc_${p.source}`)) : '';
}

// Written as the studio's ★ writes it; the studio not recording takes it at once
async function onSettingsDefaultPresetChange() {
  const id = document.getElementById('set-record-preset').value;
  renderRecordPresetSource();
  await saveRecordPresetSettings(recordPresets().filter(p => !p.builtin), id);
  if (_studioPrepared && !isRecording()) applyRecordPreset(id);
  if (_settingsTestCtx) {
    stopSettingsAudioTest();
    toggleSettingsAudioTest();
  }
}

// What uses the microphone now, refreshed while the settings are open: during a call it shows
// whether Windows reports the app at all (if not, it cannot be detected)
async function refreshCallMicNow() {
  const box = document.getElementById('call-mic-now');
  const modal = document.getElementById('modal-settings');
  const block = document.getElementById('call-record-block');
  // Only while the recording settings are on screen
  if (document.hidden || !box || !modal || modal.classList.contains('hidden') || !block || block.classList.contains('hidden') || !block.offsetParent) return;
  const st = await fetch('/api/calls/status').then(r => r.json()).catch(() => null);
  if (st) {
    // Program names as people know them: "chrome.exe" -> "chrome", no store package suffixes
    const names = [...new Set((st.mic_now || []).map(n => n.replace(/_[a-z0-9]{13}$/, '').replace(/\.exe$/i, '')))];
    box.textContent = `${t('callMicNow')}: ${names.length ? names.join(', ') : t('callMicNobody')}`
      + (st.active ? ` · ${t('callActive').replace('{app}', () => st.active)}` : '')
      + (st.running ? '' : ` · ${t('callWatcherOff')}`);
  }
}

setInterval(refreshCallMicNow, 3000);

// the programs and the preset of calls matter only while calls are recorded: dimmed and locked, as the other sx-dep rows
function renderCallSettings() {
  syncDepRows('set-call-record', ['call-record-options', 'call-preset-row']);
  document.getElementById('call-record-options')?.classList.toggle('opacity-50', !document.getElementById('set-call-record').checked);
}

function callSettingsPayload() {
  const box = document.getElementById('call-apps');
  if (!box || !box.children.length) return {};
  return {
    call_auto_record: String(document.getElementById('set-call-record').checked),
    import_copy: String(document.getElementById('set-import-copy').checked),
    rec_voice_filter: String(document.getElementById('set-voice-filter').checked),
    call_apps: [...box.querySelectorAll('input[data-call-app]:checked')].map(i => i.dataset.callApp).join(','),
    call_preset: document.getElementById('set-call-preset').value || 'call',
  };
}

// --- Recording hotkey: pressed in the field, registered system-wide by the tray (app/tray.py) ---
function captureHotkey(e) {
  e.preventDefault();
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
  if (e.key === 'Escape') { e.target.blur(); return; }
  if (e.key === 'Backspace' || e.key === 'Delete') { e.target.value = ''; scheduleSettingsSave(); return; }
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Win'].filter(Boolean);
  if (!mods.some(m => m !== 'Shift')) {
    document.getElementById('hotkey-status').textContent = t('hotkeyNeedsMod');
    return;
  }
  // Codes, not letters: the same keys work in any keyboard layout
  const code = e.code.startsWith('Key') ? e.code.slice(3) : e.code.startsWith('Digit') ? e.code.slice(5)
    : /^F\d{1,2}$/.test(e.code) ? e.code : { Space: 'Space', Pause: 'Pause', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown' }[e.code];
  if (!code) return;
  const combo = [...mods, code].join('+');
  // One combination for one action: another field already holding it says which
  const other = ['set-record-hotkey', 'set-dictation-hotkey', 'set-translate-hotkey']
    .map(id => document.getElementById(id)).find(el => el && el !== e.target && el.value === combo);
  if (other) {
    const what = document.querySelector(`label[for="${other.id}"]`)?.textContent.trim() || other.title || '';
    document.getElementById('hotkey-status').textContent = t('rdSasHotkeyTaken').replace('{what}', () => what);
    return;
  }
  e.target.value = combo;
  document.getElementById('hotkey-status').textContent = t('rdSasHotkeySaved');
  scheduleSettingsSave();
}

// «Отключить» of a hotkey: the empty value is saved like a new combination
function clearHotkey(inputId = 'set-record-hotkey') {
  document.getElementById(inputId).value = '';
  const status = { 'set-record-hotkey': 'hotkey-status', 'set-dictation-hotkey': 'dictation-hotkey-status',
                   'set-translate-hotkey': 'translate-hotkey-status' }[inputId];
  const box = status && document.getElementById(status);
  if (box) { box.textContent = t('rdSasHotkeySaved'); box.className = 'text-[11.5px] text-apple-tertiary'; }
  scheduleSettingsSave();
}

async function loadHotkeyStatus() {
  const st = await fetch('/api/hotkey').then(r => r.json()).catch(() => null);
  // The recording hotkey and the two of the dictation (registered by the tray, app/tray.py)
  for (const [id, one] of [['hotkey-status', st], ['dictation-hotkey-status', st && st.dictation],
                           ['translate-hotkey-status', st && st.translate]]) {
    const box = document.getElementById(id);
    if (!box) continue;
    if (!one || one.ok === null || one.ok === undefined) { box.textContent = ''; continue; }
    box.textContent = one.ok ? t('hotkeyActive') : (one.error ? serverText(one.error) : t('hotkeyFailed'));
    box.className = 'text-[11.5px] ' + (one.ok ? 'text-apple-green' : 'text-apple-amber');
  }
}

// The languages a dictation can be translated into: the same as for text translation
async function fillDictationTranslateLangs(value) {
  const sel = document.getElementById('set-dictation-translate-to');
  if (!sel) return;
  sel.innerHTML = textLangOptions(await textLanguages(), false);
  sel.value = value;
  if (sel.value !== value) sel.value = 'en';
}

// Captions while recording: "auto" or one of the downloaded Whisper models
// Upload and re-transcribe dialogs: every model (Whisper, GigaAM, Parakeet). One not downloaded yet
// has ↓ and its size: the job downloads it first (app/transcriber.py), the hint under the list says so
function modelSizeLabel(item) {
  return uiSizeText(item.size || (item.size_mb >= 1000 ? (item.size_mb / 1024).toFixed(1) + ' GB' : (item.size_mb || '') + ' MB'));
}

// A size the server writes «6.6 GB» / «900 MB» in the units and the decimal sign of the page («6,6 ГБ»), so it
// reads the same as the sizes written here (the «Модели» window had «8 ГБ» beside «6.6 GB»)
function uiSizeText(text) {
  const m = /^\s*([\d.,]+)\s*(GB|MB|ГБ|МБ)\s*$/i.exec(String(text || ''));
  if (!m) return String(text || '');
  const unit = /^(GB|ГБ)$/i.test(m[2]) ? t('unitGB') : t('unitMB');
  const num = m[1].replace(',', '.');
  return `${state.uiLang === 'en' ? num : num.replace('.', ',')} ${unit}`;
}

// --- Model meters: accuracy (or quality), speed and load in dots, half a dot a step, so that no two models
// share a score in one list: a tie hid what one model gains over another. Speech (bench-report/gpu-report.md,
// FLEURS after loudness normalization, RTX 3090): the order follows the word error rate per language, shown
// beside the dots as accuracy; speed follows this computer (the GPU figures with an NVIDIA card, else the CPU
// ones). Analysis (bench-report/llm-profiles.md, 9 recordings with a checked task list): the order of the
// tasks found and of the time for an hour-long meeting; numbers are not shown (a share of tasks reads as
// a pass mark). A model left out of those measurements is placed by its size. Memory: ram on the
// processor, vram on the card.
const MODEL_METERS = {
  // GigaAM v4: not in gpu-report; v3's 3.53 % there times v4/v3 on the same 100 FLEURS phrases (3.64 / 5.03), its
  // speed on the processor v3's times 1.3 (bench-report/models-2026-12.md); on the card not measured, as v3. vram: the
  // peak of a job at 8 phrases per batch, as app/asr_onnx ONNX_MODELS vram_gb (Parakeet too)
  'gigaam-v4': { wer: { ru: 2.6 }, acc: { ru: 5 }, speed: { cpu: [5, '40'], gpu: [4, '50'] }, load: [1], ram: 1.4, vram: 3.6 },
  'large-v3': { wer: { ru: 3.84, en: 5.65 }, acc: { ru: 4.5, en: 5 }, speed: { cpu: [1, ''], gpu: [2.5, '14–21'] }, load: [3], ram: 3.1, vram: 3.9 },
  'large-v3-turbo': { wer: { ru: 3.97, en: 5.82 }, acc: { ru: 4, en: 4.5 }, speed: { cpu: [1.5, ''], gpu: [4.5, '48–59'] }, load: [2], ram: 1.6, vram: 2.2 },
  'parakeet-v3': { wer: { ru: 5.48, en: 7.78 }, acc: { ru: 2.5, en: 3 }, speed: { cpu: [4, '23'], gpu: [5, '56–72'] }, load: [2], ram: 3.4, vram: 5.5 },
  'gemma4:e4b': { quality: 5, speed: { cpu: [2, ''], gpu: [3.5, ''] }, load: [3], ram: 6, vram: 5 },
  'gemma4:e2b': { quality: 3, speed: { cpu: [4, ''], gpu: [4.5, ''] }, load: [2], ram: 4, vram: 3 },
  // no longer offered (a gemma4 is better on every count), still rated for those who have them
  'qwen3:14b': { quality: 4, est: true, speed: { cpu: [1, ''], gpu: [1, ''] }, load: [5], ram: 12, vram: 12 },
  'qwen3:8b': { quality: 3.5, speed: { cpu: [1.5, ''], gpu: [2, ''] }, load: [3], ram: 10, vram: 10 },
  'qwen3.5:4b': { quality: 2, speed: { cpu: [3, ''], gpu: [4, ''] }, load: [2], ram: 5, vram: 5 },
  'qwen2.5:1.5b': { quality: 1, est: true, speed: { cpu: [5, ''], gpu: [5, ''] }, load: [1], ram: 2, vram: 2 },
};

function meterDots(n, cls) {
  return `<span class="mm-dots ${cls || ''}" aria-hidden="true">${[1, 2, 3, 4, 5].map(i => `<i class="${i <= n ? 'on' : i - 0.5 <= n ? 'half' : ''}"></i>`).join('')}</span>`;
}

function hasFastGpu() {
  const hw = (state.system || {}).hardware || {};
  return !!(hw.cuda_available && Number(hw.vram_total_gb || 0) >= 4);
}

function meterNum(x) { return String(x).replace('.', state.uiLang === 'en' ? '.' : ','); }
function meterVal(text, cls) { return `<span class="mc-sub mm-val ${cls || ''}">${escapeHtml(text)}</span>`; }

// One cell of the comparison: accuracy in a language (or a red cross where the model does not know it)
function meterAccCell(m, lang) {
  const name = t(lang === 'ru' ? 'mmRu' : 'mmEn');
  const wer = m.wer && m.wer[lang];
  if (!wer) {
    const tip = t('mmNoLangTip').replace('{lang}', () => name);
    return `<td class="mc-no" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}"><span class="mm-x" aria-hidden="true">✕</span></td>`;
  }
  const n = m.acc[lang];
  const acc = meterNum((100 - wer).toFixed(1));
  const tip = t('mmWerTip').replace('{lang}', () => name).replace('{wer}', () => meterNum(wer.toFixed(1)));
  return `<td title="${escapeHtml(tip)}" aria-label="${escapeHtml(`${meterNum(n)}/5, ${acc}%. ${tip}`)}">${meterDots(n)}${meterVal(acc + '%')}</td>`;
}

// Analysis quality: the order of the models in the comparison on real recordings
function meterQualityCell(m) {
  const tip = t(m.est ? 'mmQualityEstTip' : 'mmQualityTip');
  return `<td title="${escapeHtml(tip)}" aria-label="${escapeHtml(`${meterNum(m.quality)}/5. ${tip}`)}">${meterDots(m.quality)}</td>`;
}

function meterSpeedCell(m) {
  const gpu = hasFastGpu();
  const [n, x] = m.speed[gpu ? 'gpu' : 'cpu'];
  const where = t(gpu ? 'mmOnGpu' : 'mmOnCpu');
  const tip = x ? t('mmSpeedTip').replace('{x}', () => x).replace('{where}', () => where)
    : n < 2 && !m.quality ? t('mmCpuSlow') : m.quality ? t(m.est ? 'mmSpeedEstTip' : 'mmSpeedLlmTip').replace('{where}', () => where) : where;
  const val = x ? meterVal('×' + x.split('–')[0]) : n < 2 ? meterVal(t('mcSlow'), 'mm-warn') : '';
  return `<td title="${escapeHtml(tip)}" aria-label="${escapeHtml(`${meterNum(n)}/5. ${tip}`)}">${meterDots(n)}${val}</td>`;
}

function meterLoadCell(m) {
  const ram = m.ram && (!hasFastGpu() || !m.vram);
  const mem = ram ? t('mmRam').replace('{n}', () => meterNum(m.ram)) : t('mmVram').replace('{n}', () => meterNum(m.vram));
  const short = (ram ? t('mcRam') : t('mcVram')).replace('{n}', () => meterNum(ram ? m.ram : m.vram));
  return `<td title="${escapeHtml(`${mem}. ${t('mmLoadTip')}`)}" aria-label="${escapeHtml(`${m.load[0]}/5, ${mem}`)}">${meterDots(m.load[0], 'mm-load')}<span class="mc-sub">${escapeHtml(short)}</span></td>`;
}

// Models side by side: a row per model, a column per measure, so each measure reads down its column.
// items: [{id, size, installed}]; opts.check: a Set of ticked ids (a column of checkboxes, the wizard's
// own choice); opts.mark: the id to highlight (the chosen one)
function modelCompareTable(items, opts = {}) {
  const rows = items.filter(i => MODEL_METERS[i.id]);
  if (!rows.length) return '';
  const llm = !!MODEL_METERS[rows[0].id].quality;
  // Speech: «Accuracy» over its two languages (a second header row), the rest span both rows
  const span = llm ? '' : ' rowspan="2"';
  const head = [opts.check ? `<th class="mc-check"${span}></th>` : '', `<th class="mc-name"${span}>${escapeHtml(t('mcModel'))}</th>`,
    llm ? `<th>${escapeHtml(t('mmQuality'))}</th>` : `<th colspan="2" class="mc-group">${escapeHtml(t('mmAccuracy'))}</th>`,
    `<th${span}>${escapeHtml(t('mmSpeed'))}</th>`, `<th${span}>${escapeHtml(t('mmLoad'))}</th>`, `<th class="mc-size"${span}>${escapeHtml(t('mcSize'))}</th>`].join('')
    + (llm ? '' : `</tr><tr><th class="mc-lang">${escapeHtml(t('mmRu'))}</th><th class="mc-lang">${escapeHtml(t('mmEn'))}</th>`);
  const body = rows.map(i => {
    const m = MODEL_METERS[i.id];
    const cells = llm
      ? meterQualityCell(m)
      : meterAccCell(m, 'ru') + meterAccCell(m, 'en');
    const check = opts.check ? `<td class="mc-check"><input type="checkbox" class="tk-check" data-model="${escapeHtml(i.id)}" aria-label="${escapeHtml(formatModelName(i.id))}" ${opts.check.has(i.id) ? 'checked' : ''}></td>` : '';
    return `<tr class="${i.id === opts.mark ? 'mc-on' : ''}">${check}<td class="mc-name">${escapeHtml(formatModelName(i.id))}</td>${cells}${meterSpeedCell(m)}${meterLoadCell(m)}
      <td class="mc-size">${i.installed ? escapeHtml(t('llmPickInstalled')) : escapeHtml(i.size || '')}</td></tr>`;
  }).join('');
  return `<div class="mc-wrap"><table class="mc-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

// A model card's measures on one line, the same dots and numbers as the comparison (accuracy or quality,
// speed, load); how each was measured is in the tooltips
function modelMetersLine(id) {
  const m = MODEL_METERS[id];
  if (!m) return '';
  const cell = html => html.replace(/^<td/, '<span').replace(/<\/td>$/, '</span>');
  const part = (label, html) => `<span class="mm-part"><span class="mm-lbl">${escapeHtml(label)}</span>${cell(html)}</span>`;
  const quality = !m.quality
    ? part(`${t('mmAccuracy')}: ${t('mmRu')}`, meterAccCell(m, 'ru')) + part(t('mmEn'), meterAccCell(m, 'en'))
    : part(t('mmQuality'), meterQualityCell(m));
  return `<div class="mm-line">${quality}${part(t('mmSpeed'), meterSpeedCell(m))}${part(t('mmLoad'), meterLoadCell(m))}</div>`;
}

// What a model is, under «i» of its card (the cards showed long texts and folders: asked by the user to
// keep only the badges and the measures in sight)
const modelInfoOpen = new Set();
function modelInfoButton(id) {
  const on = modelInfoOpen.has(id);
  return `<button type="button" class="mc-info${on ? ' is-on' : ''}" data-click="toggleModelInfo" data-click-args='${escapeHtml(JSON.stringify([id, { $: 'el' }]))}'
    aria-expanded="${on}" title="${escapeHtml(t('mcInfoTip'))}" aria-label="${escapeHtml(t('mcInfoTip'))}">i</button>`;
}
function modelInfoBlock(id, html) {
  return html ? `<div class="mc-more${modelInfoOpen.has(id) ? '' : ' hidden'}">${html}</div>` : '';
}
// A click on the card itself (not on its buttons, links or fields) opens and closes the same block;
// a click that ends a text selection in the description does nothing
document.addEventListener('click', (ev) => {
  const card = ev.target.closest && ev.target.closest('.mc-card');
  if (!card || ev.target.closest('button, a, input, select, textarea, label, [data-click]')) return;
  if (String(window.getSelection && window.getSelection()).trim()) return;
  card.querySelector('.mc-info')?.click();
});
function toggleModelInfo(id, el) {
  if (modelInfoOpen.has(id)) modelInfoOpen.delete(id); else modelInfoOpen.add(id);
  const card = el && el.closest('.mc-card');
  const more = card?.querySelector('.mc-more');
  if (more) {
    more.classList.toggle('hidden', !modelInfoOpen.has(id));
    // only on a click: a list redrawn with the block already open does not play it again
    more.classList.remove('mc-opening');
    if (modelInfoOpen.has(id)) { void more.offsetWidth; more.classList.add('mc-opening'); }
  }
  el?.classList.toggle('is-on', modelInfoOpen.has(id));
  el?.setAttribute('aria-expanded', String(modelInfoOpen.has(id)));
}

// What each speech model is for, said where a model is chosen
function modelPurpose(id) {
  return { 'gigaam-v4': t('mpGigaam'), 'parakeet-v3': t('mpParakeet'), 'large-v3-turbo': t('mpTurbo'),
    'large-v3': t('mpPro') }[id] || '';
}

// A model of its own for Russian speech, other than the main one (app/speech_route.py)
function speechRoutingOn() {
  const ru = state.speechModelRu || '';
  return !!ru && ru !== (document.getElementById('set-whisper-model')?.value || '');
}

function fillRecognitionSelects(list, active) {
  if (!list.length) return;
  const installed = list.filter(i => i.installed);
  const routing = speechRoutingOn();
  ['upload-model'].forEach(id => {
    const sel = document.getElementById(id);
    if (!sel) return;
    const value = sel.value;
    const auto = routing ? `<option value="auto">${escapeHtml(t('modelAutoByLang'))} · ${escapeHtml(formatModelName(state.speechModelRu))} / ${escapeHtml(formatModelName(active))}</option>` : '';
    sel.innerHTML = auto + list.map(i => `<option value="${escapeHtml(i.id)}">${escapeHtml(formatModelName(i.id))}${
      i.installed ? '' : `  ↓ ${escapeHtml(modelSizeLabel(i))}`}</option>`).join('');
    sel.value = (value === 'auto' && routing) || list.some(i => i.id === value) ? value
      : routing ? 'auto' : list.some(i => i.id === active) ? active : (installed[0] || list[0]).id;
  });
  renderModelHints();
  renderSpeechRouteSelect(list);
}

function renderSpeechRouteSelect(list) {
  const sel = document.getElementById('set-speech-model-ru');
  if (!sel) return;
  const forRu = list.filter(i => !i.languages || i.languages.includes('ru'));
  sel.innerHTML = `<option value="">${escapeHtml(t('routeSame'))}</option>` + forRu.map(i =>
    `<option value="${escapeHtml(i.id)}">${escapeHtml(formatModelName(i.id))}${i.installed ? '' : `  ↓ ${escapeHtml(modelSizeLabel(i))}`}</option>`).join('');
  sel.value = forRu.some(i => i.id === state.speechModelRu) ? state.speechModelRu : '';
}

async function setSpeechModelRu() {
  const value = document.getElementById('set-speech-model-ru').value;
  const res = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { speech_model_ru: value } }) }).catch(() => null);
  if (!res || !res.ok) { showError(res ? (await readJson(res)).detail : ''); return; }
  state.speechModelRu = value;
  const item = (state.whisperCatalog || []).find(i => i.id === value);
  if (item && !item.installed) {
    if (item.engine === 'onnx') startOnnxModelDownload(value); else startWhisperModelDownload(value, true);
  }
  await loadSystemInfo();
  showToast(value ? t('routeSaved').replace('{name}', () => formatModelName(value)) : t('routeOff'));
}

// Under the model lists: "not downloaded: downloads before the processing (1.5 GB)"
function renderModelHints() {
  ['upload-model'].forEach(id => {
    const sel = document.getElementById(id);
    const hint = document.getElementById(`${id}-hint`);
    if (!sel || !hint) return;
    const item = (state.whisperCatalog || []).find(i => i.id === sel.value);
    hint.classList.toggle('hidden', !item || item.installed);
    if (item && !item.installed) hint.textContent = t('modelDownloadsFirst').replace('{size}', () => modelSizeLabel(item));
  });
}

function renderLiveModelSelect() {
  const sel = document.getElementById('set-live-model');
  if (!sel) return;
  const value = sel.dataset.touched ? sel.value : (state.liveModelSetting || 'auto');
  const ids = [...(state.onnxInstalled || []), ...(state.whisperInstalled || [])];
  sel.innerHTML = `<option value="auto">${escapeHtml(t('liveModelAuto'))}</option>`
    + ids.map(id => `<option value="${escapeHtml(id)}">${escapeHtml(formatModelName(id))}</option>`).join('');
  sel.value = [...sel.options].some(o => o.value === value) ? value : 'auto';
  sel.onchange = () => { sel.dataset.touched = '1'; };
}

// --- Search by meaning: status of the index, model download, building the index ---
async function loadSemanticStatus() {
  const box = document.getElementById('semantic-status');
  if (!box) return;
  const st = await fetch('/api/semantic/status').then(r => r.json()).catch(() => null);
  if (!st) return;
  const parts = [t('semanticIndexed').replace('{n}', () => st.indexed).replace('{total}', () => st.total)];
  if (st.running) parts.push(t('semanticRunning'));
  box.textContent = parts.join(' · ');
  box.className = 'pl-6 text-[11.5px] ' + (st.error ? 'text-apple-amber' : 'text-apple-secondary');
  if (st.error) box.textContent += ` · ${st.error}`;
  clearTimeout(window._semanticTimer);
  const modal = document.getElementById('modal-settings');
  if (st.running && modal && !modal.classList.contains('hidden')) window._semanticTimer = setTimeout(loadSemanticStatus, 3000);
}

// The embedding model as a card like the other models: size, what it is, download or build
function renderSemanticModelCard() {
  const box = document.getElementById('semantic-model-card');
  const ollama = state.lastOllama;
  if (!box) return;
  const model = document.getElementById('set-semantic-model').value || 'bge-m3';
  const installed = !!ollama && (ollama.models || []).some(n => n === model || n.startsWith(model + ':'));
  const ps = (ollama && ollama.pull_state) || {};
  const pulling = ps.active && ps.model === model;
  const action = pulling
    ? `<span class="ui-btn bg-apple-blue/20 text-apple-blue font-mono animate-pulse">${ps.progress || 1}%</span>`
    : installed
      ? `<div class="flex items-center gap-1.5"><button data-click="buildSemanticIndex" class="ui-btn ui-btn-subtle text-white hover:bg-apple-blue">${escapeHtml(t('semanticBuild'))}</button>
          <button data-id="${escapeHtml((ollama.models || []).find(n => n === model || n.startsWith(model + ':')) || model)}" data-click="deleteOllamaModel" data-click-args='[{"$": "data", "k": "id"}]' title="${escapeHtml(t('tipDeleteModel'))}"
            class="ui-btn ui-btn-subtle ui-btn-sq hover:text-apple-red" aria-label="${escapeHtml(t('tipDeleteModel'))}">${SVG_ICONS.trash}</button></div>`
      : `<button data-click="pullSemanticModel" class="ui-btn ui-btn-primary">${SVG_ICONS.download}<span>${escapeHtml(t('semanticDownload'))} (1.2 GB)</span></button>`;
  box.innerHTML = `<div class="mc-card p-3 rounded-xl border transition bg-apple-sidebar border-white/10">
    <div class="flex items-center justify-between gap-3">
      <div class="min-w-0 flex-1">
        <div class="flex items-center flex-wrap gap-2">
          <span class="text-xs font-semibold text-white">BGE-M3</span>
          <span class="text-[11px] font-mono px-1.5 py-0.5 rounded bg-white/5 text-apple-secondary">1.2 GB · MIT</span>
          <span class="text-[11px] text-apple-tertiary">${installed ? '✓ ' + escapeHtml(t('semanticInstalled')) : '1+ GB VRAM / CPU'}</span>
          ${modelInfoButton('bge-m3')}
        </div>
      </div>
      <div class="shrink-0">${action}</div>
    </div>
    ${modelInfoBlock('bge-m3', `<p class="text-[11.5px] text-apple-secondary leading-snug">${escapeHtml(t('semanticModelDesc'))}</p>
      ${installed ? modelLocationHtml(ollama.models_dir, 0, t('modelLocationOllama')) : ''}`)}
  </div>`;
}

async function pullSemanticModel() {
  await pullOllamaModel(document.getElementById('set-semantic-model').value.trim() || 'bge-m3', false);
  renderSemanticModelCard();
}

async function buildSemanticIndex() {
  const enabled = document.getElementById('set-semantic');
  if (!enabled.checked) enabled.checked = true;
  await fetch('/api/settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { semantic_search: 'true', semantic_model: document.getElementById('set-semantic-model').value.trim() || 'bge-m3' } }),
  });
  const res = await fetch('/api/semantic/index', { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) showError(data.detail);
  setTimeout(loadSemanticStatus, 800);
}

// The translator of live captions the computer is offered (app/hardware.py by the card), with its catalog entry
function recommendedTranslateModel(ollama) {
  const id = ((state.system || {}).hardware || {}).recommended_translate_model;
  return ((ollama || state.lastOllama || (state.system || {}).ollama || {}).translate_catalog || []).find(m => m.id === id) || null;
}

// «Модели перевода»: the card of its own under the analysis models, the same row as theirs (name, badge, video
// memory, info; the action on the right). Every Hy-MT3 (the one for this computer marked, the other size can be
// downloaded too), and any other translator installed by hand (TranslateGemma: never offered, its license to check)
function translateModelCards(ollama, ps) {
  const rec = recommendedTranslateModel(ollama);
  return (ollama.translate_catalog || []).filter(m => m.offered !== false || m.installed).map(item => {
    const desc = state.uiLang === 'en' ? item.desc_en : item.desc_ru;
    let action;
    if (ps && ps.active && ps.model === item.id) {
      action = `<span class="ui-btn bg-apple-blue/20 text-apple-blue font-mono animate-pulse">${ps.progress || 1}%</span>`;
    } else if (item.installed) {
      // the trash at the place of the analysis models' one; the choice is the lists under the card
      action = `<div class="flex items-center gap-1.5">
        <button data-id="${escapeHtml(item.installed_as || item.id)}" data-click="deleteOllamaModel" data-click-args='[{"$": "data", "k": "id"}]' title="${escapeHtml(t('tipDeleteModel'))}"
          class="ui-btn ui-btn-subtle ui-btn-sq hover:text-apple-red" aria-label="${escapeHtml(t('tipDeleteModel'))}">${SVG_ICONS.trash}</button></div>`;
    } else {
      action = `<button data-id="${escapeHtml(item.id)}" data-click="pullTranslateModel" data-click-args='[{"$": "data", "k": "id"}]' title="${escapeHtml(t('tipStTrOffer'))}"
        class="ui-btn ${item === rec ? 'ui-btn-primary' : 'ui-btn-subtle text-white'}">${SVG_ICONS.download}<span>${t('uiDownload')} (${escapeHtml(item.size)})</span></button>`;
    }
    // a model installed by hand: «Локальная» and its license in orange (to check before commercial use)
    const badge = item.offered === false
      ? `<span class="text-[11px] font-mono px-1.5 py-0.5 rounded bg-apple-amber/15 text-apple-amber" title="${escapeHtml(t('trLicenseCheck'))}">${escapeHtml(t('trLocal'))}${item.license ? ` · ${escapeHtml(item.license)}` : ''} ⚠</span>`
      : `<span class="text-[11px] font-mono px-1.5 py-0.5 rounded bg-white/5 text-apple-secondary">${escapeHtml(item.badge)}</span>`;
    const recChip = item === rec
      ? `<span class="text-[11px] px-1.5 py-0.5 rounded bg-apple-blue/15 text-apple-blue" title="${escapeHtml(t('tipTrRecommended'))}">${escapeHtml(t('trRecommended'))}</span>` : '';
    return `
      <div class="mc-card p-3 rounded-xl border transition bg-apple-sidebar border-white/10" data-tr-model="${escapeHtml(item.id)}">
        <div class="flex items-center justify-between gap-3">
          <div class="min-w-0 flex-1">
            <div class="flex items-center flex-wrap gap-2">
              <span class="text-xs font-semibold text-white">${escapeHtml(formatModelName(item.id))}</span>
              ${badge}
              <span class="text-[11px] text-apple-tertiary">${escapeHtml(item.vram)}</span>
              ${modelInfoButton(item.id)}
              ${recChip}
            </div>
            ${translateMetersLine(item)}
          </div>
          <div class="shrink-0">${action}</div>
        </div>
        ${modelInfoBlock(item.id, `<p class="text-[11.5px] text-apple-secondary leading-snug">${escapeHtml(desc)}</p>
          ${item.installed ? modelLocationHtml(ollama.models_dir, 0, t('modelLocationOllama')) : ''}`)}
      </div>`;
  }).join('');
}

// The line under the name, at the place of the analysis models' measures: the measured time of a phrase and the
// video memory beside speech recognition; a model installed by hand has its license to check there instead
function translateMetersLine(item) {
  const part = (label, value) => `<span class="mm-part"><span class="mm-lbl">${escapeHtml(label)}</span>${meterVal(value)}</span>`;
  if (item.offered === false) {
    return `<div class="mm-line"><span class="mm-part"><span class="mm-lbl mm-warn">${escapeHtml(t('trLicenseCheck'))}</span></span></div>`;
  }
  const sec = item.phrase_sec || [];
  const parts = [];
  if (sec.length === 2) parts.push(part(t('trMmPhrase'), `${meterNum(sec[0])}–${meterNum(sec[1])} ${t('unitSec')}`));
  if (item.card_gb) parts.push(part(t('trMmCard'), `${meterNum(item.card_gb)} ${t('unitGB')}`));
  // the downloaded file is not the one the program checked (app/ollama_client.check_translator_files)
  if (item.file_differs) parts.push(`<span class="mm-part"><span class="mm-lbl mm-warn" data-tr-file-differs title="${escapeHtml(t('tipTrFileDiffers'))}">${escapeHtml(t('trFileDiffers'))}</span></span>`);
  return `<div class="mm-line">${parts.join('')}</div>`;
}

// The lists «Качество» and «Быстро» of the captions: «Авто · <the model it takes now>», the installed
// translators, the installed analysis models, then the models not downloaded yet that fit this computer (chosen:
// asked, downloaded, then taken for that mode; capDlChoose). A chosen model that is not installed (deleted) stays in
// its list marked so; the server takes «Авто» for it (app/live_translate.choose_models)
function renderTranslateChoices(ollama) {
  ollama = ollama || state.lastOllama || (state.system || {}).ollama || {};
  const s = (state.system && state.system.settings) || {};
  const trs = (ollama.translate_catalog || []).filter(m => m.installed).map(m => m.installed_as || m.id);
  const general = ollama.chat_models || [];
  const auto = (ollama.live_translate || {}).auto || {};
  const toGet = trDownloadables([...trs, ...general]);
  for (const [kind, key] of [['quality', 'live_translate_model_quality'], ['fast', 'live_translate_model_fast']]) {
    const sel = document.getElementById(`set-live-tr-${kind}`);
    if (!sel) continue;
    const pending = capDlPending(key);
    const shown = sel.dataset.ready && !sel.value.startsWith(CAP_DL) ? sel.value : (s[key] || '');
    const value = pending ? CAP_DL + pending.id : shown;
    const opt = (v, label) => `<option value="${escapeHtml(v)}">${escapeHtml(label)}</option>`;
    const group = (label, list) => list.length ? `<optgroup label="${escapeHtml(label)}">${list.map(m => opt(m, formatModelName(m))).join('')}</optgroup>` : '';
    const known = [...trs, ...general];
    const dlGroup = toGet.length ? `<optgroup label="${escapeHtml(t('capDlGroup'))}">${toGet.map(m => opt(CAP_DL + m.id, capDlLabel(m, pending))).join('')}</optgroup>` : '';
    const html = opt('', auto[kind] ? `${t('liveAutoShort')} · ${formatModelName(auto[kind])}` : t('liveAutoShort'))
      + group(t('trGroupTranslators'), trs) + group(t('trGroupGeneral'), general)
      + (shown && !known.includes(shown) ? opt(shown, t('trNotInstalled').replace('{name}', () => formatModelName(shown))) : '')
      + dlGroup;
    if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
    sel.value = value;
    sel.dataset.ready = '1';
  }
}

// A choice of «Качество» / «Быстро» saved: the studio asks for its models again («Авто · …» follows it). A model not
// downloaded: the list keeps the value it had while the question is asked (never saved as a setting), then shows
// the download
document.addEventListener('change', async (e) => {
  const m = /^set-live-tr-(quality|fast)$/.exec(e.target?.id || '');
  if (!m) return;
  const sel = e.target;
  if (sel.value.startsWith(CAP_DL)) {
    const id = sel.value.slice(CAP_DL.length);
    const key = m[1] === 'fast' ? 'live_translate_model_fast' : 'live_translate_model_quality';
    sel.value = ((state.system && state.system.settings) || {})[key] || '';
    await capDlChoose('tr', id, key);
    renderTranslateChoices();
    return;
  }
  if (typeof studioTranslateModelsChanged === 'function') setTimeout(studioTranslateModelsChanged, 600);
});

// --- The caption models not downloaded yet: offered in the studio's lists and in «Модели перевода» ---
// Chosen there: a question with the size, the download by the same calls as «Скачать» of the settings, its percent
// in the list, and once it is downloaded it becomes the choice it was picked for (a mode of the translation, or the
// recognition of the captions)
const CAP_DL = 'dl:';  // the value of a list's option for a model not downloaded
const TR_FAST_MODEL = 'hf.co/tencent/Hy-MT3-1.8B-GGUF:Q4_K_M';  // app/ollama_client.HYMT_1_8B: the model «Быстро» takes first
const capDl = { pending: [], timer: null };

// Does a model of a catalog fit this computer: the analysis models and translators as the settings' cards tell
// (llmFits; one without a minimum fits any); the speech models: GigaAM and Parakeet always, Whisper on a video card
// with the memory its card asks («4+ GB VRAM»)
function capModelFits(item, kind) {
  const hw = (state.system || {}).hardware || {};
  if (kind === 'cap') {
    if (item.engine === 'onnx') return true;
    const vram = hw.cuda_available ? Number(hw.vram_total_gb || 0) : 0;
    return vram > 0 && vram >= (parseFloat(item.vram) || 0);
  }
  return !Number(item.min_vram_gb || 0) || llmFits(item, hw);
}

// The translators and analysis models the program offers (commercial use allowed: the catalogs' own entries, never
// a model installed by hand) that are not among `installed` (the names of the installed ones) and fit this computer
function trDownloadables(installed) {
  const ollama = state.lastOllama || (state.system || {}).ollama || {};
  const names = new Set((installed || []).map(m => formatModelName(m)));
  return [...(ollama.translate_catalog || []).filter(m => m.offered !== false), ...(ollama.catalog || []).filter(m => m.good_ru)]
    .filter(m => !m.installed && !names.has(formatModelName(m.id)) && capModelFits(m, 'tr'));
}

// The speech models of the catalog not downloaded that fit this computer (state.onnxInstalled / whisperInstalled:
// the installed ones)
function capDownloadables() {
  const have = new Set([...(state.onnxInstalled || []), ...(state.whisperInstalled || [])]);
  return (state.whisperCatalog || []).filter(m => !m.installed && !have.has(m.id) && capModelFits(m, 'cap'));
}

// «Hy-MT3 1.8B · 1,3 ГБ»; while it downloads for this list, its percent after
function capDlLabel(item, pending) {
  const base = `${formatModelName(item.id)} · ${modelSizeLabel(item)}`;
  return pending && pending.id === item.id ? `${base} · ${capDlPct(pending)}%` : base;
}

function capDlItem(kind, id) {
  const ollama = state.lastOllama || (state.system || {}).ollama || {};
  const list = kind === 'cap' ? (state.whisperCatalog || []) : [...(ollama.translate_catalog || []), ...(ollama.catalog || [])];
  return list.find(m => m.id === id) || null;
}

function capDlPending(key) {
  return capDl.pending.find(p => p.key === key) || null;
}

function capDlPct(p) {
  const now = modelDownloadsNow().find(d => d.id === p.id);
  return Math.max(1, (now && now.pct) || p.pct || 1);
}

// The mode a translation setting is for, as the studio names it
function capDlModeName(key) {
  return t(key === 'live_translate_model_fast' ? 'studioSpeedFast' : 'studioSpeedQuality');
}

// A model not downloaded chosen for `key` (live_translate_model_quality / _fast, live_whisper_model): asked with its
// size, then downloaded; one already downloading is not downloaded twice (its percent is shown). False: not started
async function capDlChoose(kind, id, key) {
  const item = capDlItem(kind, id);
  if (!item) return false;
  const name = formatModelName(id);
  const running = modelDownloadsNow().some(d => d.id === id);
  if (!running) {
    // one download at a time in Ollama, and one Whisper model at a time
    const busy = kind === 'tr' ? (state.ollamaPullState || {}).active && state.ollamaPullState.model
      : item.engine !== 'onnx' && (state.whisperPullState || {}).active && state.whisperPullState.model_id;
    if (busy) {
      showWarning(t('capDlBusy').replace('{name}', () => formatModelName(busy)));
      return false;
    }
    const ask = (kind === 'tr' ? t('capDlAskTr').replace('{mode}', () => capDlModeName(key)) : t('capDlAskCap'))
      .replace('{name}', () => name).replace('{size}', () => modelSizeLabel(item));
    if (!(await askConfirm(ask, false, t('uiDownload')))) return false;
    if (kind === 'tr') {
      // false: Ollama not installed and its install declined (a status read meanwhile may say «not downloading»
      // before the download's own poll does: not asked of the state)
      if (!(await pullTranslateModel(id))) return false;
    } else if (item.engine === 'onnx') {
      await startOnnxModelDownload(id);
    } else {
      await startWhisperModelDownload(id, true);  // the main model of the recordings stays as it is
    }
  }
  capDl.pending = capDl.pending.filter(p => p.key !== key);
  capDl.pending.push({ kind, id, key, pct: 1, goneSince: 0 });
  if (!capDl.timer) capDl.timer = setInterval(capDlTick, 1000);
  capDlTick();
  return true;
}

// Installed now: the name it is installed under, else ''
function capDlInstalledAs(p) {
  const item = capDlItem(p.kind, p.id) || {};
  if (p.kind === 'cap') {
    const have = item.installed || [...(state.onnxInstalled || []), ...(state.whisperInstalled || [])].includes(p.id);
    return have ? p.id : '';
  }
  if (item.installed) return item.installed_as || p.id;
  const llm = (typeof studio !== 'undefined' && studio.llmModels) || [];
  return llm.find(m => formatModelName(m) === formatModelName(p.id)) || '';
}

// The downloads chosen from the lists: the percent, and at the end the model becomes the choice it was picked for.
// A download that ended without the model (an error, said by the download itself) leaves the choice as it was.
// One reading without the download is not its end: the status read with the settings (/api/system) can be older
// than the download's own poll and say «not downloading» for a moment (the choice was lost so); the download is
// taken as gone (ended with an error, said by the download itself) once it stays away for CAP_DL_GONE_MS
const CAP_DL_GONE_MS = 8000;
function capDlTick() {
  const now = Date.now();
  for (const p of [...capDl.pending]) {
    const dl = modelDownloadsNow().find(d => d.id === p.id);
    if (dl) { p.pct = dl.pct || p.pct; p.goneSince = 0; continue; }
    const as = capDlInstalledAs(p);
    if (as) {
      capDl.pending = capDl.pending.filter(x => x !== p);
      capDlApply(p, as);
      continue;
    }
    if (!p.goneSince) p.goneSince = now;
    if (now - p.goneSince > CAP_DL_GONE_MS) capDl.pending = capDl.pending.filter(x => x !== p);
  }
  if (!capDl.pending.length && capDl.timer) { clearInterval(capDl.timer); capDl.timer = null; }
  renderTranslateChoices();
  if (typeof renderStudioCapBar === 'function') renderStudioCapBar();
}

function capDlApply(p, value) {
  if (p.kind === 'cap') {
    if (typeof studioSetModels === 'function') studioSetModels({ caption_model: value });
    else saveUiSetting(p.key, value);
  } else {
    const sel = document.getElementById(p.key === 'live_translate_model_fast' ? 'set-live-tr-fast' : 'set-live-tr-quality');
    if (sel) delete sel.dataset.ready;  // the list shows the setting again
    if (typeof liveCap !== 'undefined' && liveCap.session && typeof studio !== 'undefined' && p.key === studioTrSettingKey(studio.speed)) {
      studioSetModels({ translate_model: value });
    } else if (typeof studioKeepSetting === 'function') studioKeepSetting(p.key, value);
    else saveUiSetting(p.key, value);
    if (typeof studioTranslateModelsChanged === 'function') studioTranslateModelsChanged();
  }
  showToast(t('capDlChosen').replace('{name}', () => formatModelName(p.id)), null, 'success');
}

// A translator is downloaded without becoming the analysis model (the server does not select it either)
function pullTranslateModel(id) {
  return pullOllamaModel(id, false);
}

// Can this local model answer: 'ready', 'missing' (not downloaded) or 'off' (Ollama is not installed).
// A stopped Ollama is ready: analysis starts it, and its models are read from its folder. Before the
// first status arrives it is taken as ready.
function localLlmState(id) {
  const o = state.lastOllama || state.system?.ollama;
  if (!o) return 'ready';
  if (!o.running && !o.installed) return 'off';
  const item = (o.catalog || []).find(m => m.id === id);
  return (item && item.installed) || (o.models || []).includes(id) ? 'ready' : 'missing';
}
function localLlmNote(id) {
  const s = localLlmState(id);
  return s === 'ready' ? '' : t(s === 'off' ? 'llmStateOff' : 'llmStateMissing');
}

function renderSummaryModelSelect() {
  const summarySelect = document.getElementById('summary-llm-select');
  const ollama = state.lastOllama;
  if (!summarySelect || !ollama || !ollama.catalog) return;
  const activeModel = document.getElementById('set-ollama-model').value || ollama.active_model || 'gemma4:e2b';
  summarySelect.innerHTML = ollama.catalog.map(item => {
      const pretty = formatModelName(item.id);
      // Audit 7.6: «Ollama не запущен» is said once, by the banner above with its action; a model
      // that is not downloaded is still marked here, it is a fact of that model
      const note = localLlmState(item.id) === 'missing' ? localLlmNote(item.id) : '';
      return `<option value="${escapeHtml(item.id)}" data-off="${localLlmState(item.id) === 'ready' ? 0 : 1}" ${item.id === activeModel ? 'selected' : ''}>${escapeHtml(pretty)}${note ? ` · ${escapeHtml(note)}` : ''}</option>`;
    }).join('');
  summarySelect.title = t('tipSelectLlm');
}

// Web links never open inside the app window: they go to the default browser
const SUPPORT_URL = 'https://ko-fi.com/pravken';

// mailto: links go to the mail app (the window itself never navigates away)
function openExternalMail(url) {
  fetch('/api/open-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) })
    .then(r => { if (!r.ok) location.href = url; }).catch(() => { location.href = url; });
}

async function openExternal(url) {
  if (!url) return;
  try {
    const res = await fetch('/api/open-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
    if (!res.ok) throw new Error();
    showToast(t('linkOpened'));
  } catch (e) {
    copyText(url);
  }
}

document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href]');
  if (!a) return;
  const href = (a.getAttribute('href') || '').trim();
  if (href.startsWith('#') || a.hasAttribute('download')) return;  // the page's own anchors and file saves
  // Every other link opens in the browser or nowhere: the window itself never leaves the app
  e.preventDefault();
  if (/^https?:\/\//i.test(href)) openExternal(href);
  else if (/^\/\/[^/]/.test(href)) openExternal('https:' + href);
}, true);

async function selectActiveOllamaModel(modelId) {
  document.getElementById('set-ollama-model').value = modelId;
  const summarySelect = document.getElementById('summary-llm-select');
  if (summarySelect) summarySelect.value = modelId;

  const res = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { ollama_model: modelId } })
  }).catch(() => null);
  await loadSystemInfo();
  if (!res || !res.ok) { showError(res ? errorText(await readJson(res), res) : t('errorGeneric')); return; }
  const pretty = formatModelName(modelId);
  showToast(t('llmPickedToast').replace('{name}', () => pretty));
}

// A program started with Windows lives in the tray: closing its window should keep it there too
function syncStartupToggles(el) {
  if (el.checked) document.getElementById('set-close-to-tray').checked = true;
}

// The page sends only what changed on it since it was filled (or last saved): a setting changed
// elsewhere since (the import window's «Запомнить», the working day on the home page) is not
// overwritten by the older value the form still shows
// Audit 8.2. «Подбирать автоматически»: the device and precision the hardware calls for, shown in words;
// off, the two lists of «Дополнительно» are yours
function syncDeviceAuto(save = true) {
  const dev = document.getElementById('set-device'), prec = document.getElementById('set-compute-type');
  const auto = dev.value === 'auto';
  const hw = (state.system || {}).hardware || {};
  if (auto && hw.recommended_compute_type) prec.value = hw.recommended_compute_type;
  prec.disabled = auto;
  const devName = [...dev.options].find(o => o.value === (hw.recommended_device || 'cpu'))?.textContent || '';
  const precName = prec.options[prec.selectedIndex] ? prec.options[prec.selectedIndex].textContent : '';
  document.getElementById('device-auto-hint').textContent = auto
    ? t('deviceAutoNow').replace('{dev}', () => devName).replace('{prec}', () => precName.split(' — ')[0].toLowerCase()) : '';
  if (save) { scheduleSettingsSave(); }
}

// The device the list stands for: «Автоматически» is the one the hardware calls for
function deviceSettingValue() {
  const v = document.getElementById('set-device').value;
  if (v !== 'auto') return v;
  const hw = (state.system || {}).hardware || {};
  return hw.recommended_device || (((state.system || {}).settings || {}).device) || 'cpu';
}

let _settingsBaseline = null;

function economyForValue() {
  const v = document.getElementById('set-economy-for').value;
  return v && v !== 'off' ? v : (((state.system || {}).settings || {}).economy_for || '0');
}

function settingsFormValues() {
  return {
    whisper_model: document.getElementById('set-whisper-model').value,
    device_auto: String(document.getElementById('set-device').value === 'auto'),
    device: deviceSettingValue(),
    compute_type: document.getElementById('set-compute-type').value,
    diarization_enabled: String(document.getElementById('set-diarization').checked),
    voice_profiles: String(document.getElementById('set-voice-profiles').checked),
    update_check: String(document.getElementById('set-update-check').checked),
    ...audioKeepSettings(document.getElementById('set-media-retention').value),
    update_auto: String(document.getElementById('set-update-auto').checked),
    update_beta: String(document.getElementById('set-update-beta').checked),
    start_with_windows: String(document.getElementById('set-start-with-windows').checked),
    close_to_tray: String(document.getElementById('set-close-to-tray').checked),
    quiet_mode: String(document.getElementById('set-quiet-mode').checked),
    economy_mode: String(document.getElementById('set-economy-for').value !== 'off'),
    mcp_local_only: String(document.getElementById('set-mcp-local-only').checked),
    show_disputed: String(document.getElementById('set-show-disputed').checked),
    // «Выключен» keeps the duration chosen before: the tray menu turns the mode on for it
    economy_for: economyForValue(),
    live_captions_auto: String(document.getElementById('set-live-captions-auto').checked),
    cpu_threads: document.getElementById('set-cpu-threads').value || 'auto',
    ...queueWhenPayload(),
    vad_filter: String(document.getElementById('set-vad').checked),
    language_guard: String(document.getElementById('set-language-guard').checked),
    proc_denoise: String(document.getElementById('set-proc-denoise').checked),
    proc_loudnorm: String(document.getElementById('set-proc-loudnorm').checked),
    proc_leveling: String(document.getElementById('set-proc-leveling').checked),
    audio_enhance: String(document.getElementById('set-proc-denoise').checked || document.getElementById('set-proc-loudnorm').checked),
    ask_import_params: String(document.getElementById('set-ask-import').checked),
    clean_fillers: String(document.getElementById('set-clean-fillers')?.checked !== false),
    asr_ensemble: String(document.getElementById('set-asr-ensemble').checked),
    rec_echo_cancel: String(document.getElementById('set-echo-cancel').checked),
    teams_captions: String(document.getElementById('set-teams-captions').checked),
    rec_sounds: String(document.getElementById('set-rec-sounds').checked),
    asr_ensemble_models: [...document.querySelectorAll('#set-ensemble-models input:checked')].map(x => x.value).join(','),
    ollama_model: document.getElementById('set-ollama-model').value.trim(),
    auto_summary: String(document.getElementById('set-auto-summary').checked),
    analysis_after_meetings: String(document.getElementById('set-analysis-after-meetings').checked),
    auto_title: String(document.getElementById('set-auto-title').checked),
    analysis_lang: document.getElementById('set-analysis-lang').value || 'auto',
    summary_grounding: String(document.getElementById('set-summary-grounding').checked),
    analysis_chain: String(document.getElementById('set-analysis-chain').checked),
    auto_commitments: String(document.getElementById('set-auto-commitments').checked),
    auto_chapters: String(document.getElementById('set-auto-chapters').checked),
    dictionary_fuzzy: String(document.getElementById('set-dict-fuzzy').checked),
    feature_suggest: String(document.getElementById('set-feature-suggest').checked),
    semantic_search: String(document.getElementById('set-semantic').checked),
    semantic_model: document.getElementById('set-semantic-model').value.trim() || 'bge-m3',
    idle_unload_minutes: document.getElementById('set-idle-unload').value,
    mem_reserve_ram: document.getElementById('set-mem-reserve-ram')?.value || 'auto',
    mem_reserve_vram: document.getElementById('set-mem-reserve-vram')?.value || 'auto',
    ...obsidianSettingsPayload(),
    record_mic_device: document.getElementById('set-record-mic')?.value || '',
    live_whisper_model: document.getElementById('set-live-model')?.value || 'auto',
    record_hotkey: document.getElementById('set-record-hotkey')?.value.trim() || '',
    dictation_hotkey: document.getElementById('set-dictation-hotkey')?.value.trim() || '',
    dictation_language: document.getElementById('set-dictation-language')?.value || 'auto',
    dictation_translate_hotkey: document.getElementById('set-translate-hotkey')?.value.trim() || '',
    dictation_translate_to: document.getElementById('set-dictation-translate-to')?.value || 'en',
    live_translate_model_quality: trChoiceValue('set-live-tr-quality', 'live_translate_model_quality'),
    live_translate_model_fast: trChoiceValue('set-live-tr-fast', 'live_translate_model_fast'),
    dictation_save: document.getElementById('set-dictation-save')?.checked ? 'true' : 'false',
    calendar_ics: document.getElementById('set-calendar-ics')?.value.trim() || '',
    onnx_gpu: onnxGpuSetting(),
    onnx_gigaam_device: document.getElementById('set-onnx-gigaam-device')?.value || 'auto',
    onnx_parakeet_device: document.getElementById('set-onnx-parakeet-device')?.value || 'auto',
    ...callSettingsPayload(),
    meeting_follow: String(document.getElementById('set-meeting-follow')?.checked !== false),
    ...dubSettingsPayload(),
    ...workdaySettingsPayload(),
  };
}

// The settings the import window («Запомнить») and the home page (the working day, recording every
// meeting) change: the page shows them as they are now when it opens
const SETTINGS_SET_ELSEWHERE = ['whisper_model', 'diarization_enabled', 'vad_filter', 'proc_denoise', 'proc_loudnorm',
  'proc_leveling', 'audio_enhance', 'ask_import_params', 'auto_summary', 'work_day_start', 'work_day_end', 'meet_auto_all',
  'meet_ask_inperson', 'call_auto_record', 'meeting_follow'];
function syncSettingsFormFromState() {
  const s = (state.system && state.system.settings) || {};
  if (!_settingsBaseline) return;
  const model = document.getElementById('set-whisper-model');
  if (model && s.whisper_model && (!model.options || [...model.options].some(o => o.value === s.whisper_model))) model.value = s.whisper_model;
  const check = (id, on) => { const el = document.getElementById(id); if (el) el.checked = on; };
  check('set-diarization', s.diarization_enabled !== 'false');
  syncVoiceProfilesToggle();
  check('set-vad', s.vad_filter !== 'false');
  const sound = (key) => (s[key] ? s[key] !== 'false' : s.audio_enhance !== 'false');
  check('set-proc-denoise', sound('proc_denoise'));
  check('set-proc-loudnorm', sound('proc_loudnorm'));
  check('set-proc-leveling', s.proc_leveling !== 'false');
  check('set-ask-import', s.ask_import_params !== 'false');
  check('set-auto-summary', s.auto_summary !== 'false');
  check('set-call-record', s.call_auto_record === 'true');  // the studio's «После записи» has the same switches
  check('set-meeting-follow', s.meeting_follow !== 'false');
  if (typeof renderCallSettings === 'function') renderCallSettings();
  syncAutoSummaryDeps();
  fillWorkdaySettings(s);
  const now = settingsFormValues();
  SETTINGS_SET_ELSEWHERE.forEach(k => { if (k in now) _settingsBaseline[k] = now[k]; });
}

async function saveAllSettings() {
  const values = settingsFormValues();
  const changed = _settingsBaseline
    ? Object.fromEntries(Object.entries(values).filter(([k, v]) => _settingsBaseline[k] !== v))
    : values;
  if (!Object.keys(changed).length) { setSettingsSaveState('saved'); return; }
  const payload = { settings: changed };
  // "Saved" only once the server has the settings: on an error the window stays open with them
  let res;
  try {
    res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    setSettingsSaveState('failed');
    showError(t('settingsSaveFailed').replace('{why}', () => String(e.message || e)));
    return;
  }
  if (!res.ok) {
    const why = errorText(await readJson(res), res);
    setSettingsSaveState('failed');
    showError(t('settingsSaveFailed').replace('{why}', () => why));
    return;
  }
  // The settings page saves each change at once and stays open
  setSettingsSaveState('saved');
  _settingsBaseline = { ...(_settingsBaseline || values), ...changed };
  const saved = await readJson(res);
  if (saved?.settings && state.system) state.system.settings = uiSettingsOverlay({ ...(state.system.settings || {}), ...saved.settings });
  if ('live_captions_auto' in changed && typeof studioPrefsFromSettings === 'function') studioPrefsFromSettings();
  // «Язык анализа»: the open recording's «Язык» chip shows the language its next analysis is made in (read anew)
  if ('analysis_lang' in changed && state.activeMeeting) selectMeeting(state.activeMeeting.id, false);
}

function pullCustomOllamaModel() {
  const input = document.getElementById('custom-ollama-model-input');
  const val = input.value.trim();
  if (!val) return;
  input.value = '';
  pullOllamaModel(val);
}

function startOllamaPollingLoop(model) {
  clearInterval(window._ollamaPollTimer);
  // One request at a time, and only for the current loop: a slow answer must not toast twice or
  // stop a loop started after it
  let busy = false;
  const timer = window._ollamaPollTimer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const res = await fetch('/api/ollama/status');
      const data = await readJson(res);
      if (window._ollamaPollTimer !== timer) return;
      updateOllamaUI(data);
      if (typeof studioPullProgress === 'function') studioPullProgress();  // «Скачать» of the captions' models
      if (!data.pull_state || !data.pull_state.active) {
        clearInterval(timer);
        window._ollamaPollTimer = null;
        await loadSystemInfo();
        if (typeof studioTranslateModelsChanged === 'function') studioTranslateModelsChanged();  // a translator downloaded
        if (data.pull_state && data.pull_state.progress === 100) {
          const pretty = formatModelName(model);
          showToast(t('llmReadyToast').replace('{name}', () => pretty));
        }
      }
    } catch (e) {} finally { busy = false; }
  }, 900);
}

async function pullOllamaModel(modelArg, makeActive = true) {
  const model = (modelArg || document.getElementById('set-ollama-model').value || 'gemma4:e2b').trim();
  if (typeof mdEnqueue === 'function' && mdEnqueue('ollama', model, { makeActive })) return true;  // after the one running
  let allowInstall = false;
  if (state.system && state.system.ollama && !state.system.ollama.installed) {
    allowInstall = await askConfirm(t('uiOllamaIsNotInstalled'), false, t('cfInstall'));
    if (!allowInstall) return false;
  }
  if (makeActive) document.getElementById('set-ollama-model').value = model;  // not for the embedding model
  const pretty = formatModelName(model);

  state.ollamaPullState = {
    active: true,
    model: model,
    progress: 1,
    status: t('llmInstallStarting').replace('{name}', () => pretty),
    logs: []
  };
  syncSidebarDownloadWidget();

  const dlPanel = document.getElementById('ollama-download-panel');
  if (dlPanel) dlPanel.classList.remove('hidden');
  document.getElementById('ollama-pull-status').textContent = state.ollamaPullState.status;
  document.getElementById('ollama-pull-pct').textContent = '1%';
  document.getElementById('ollama-pull-bar').style.width = '2%';

  const res = await fetch('/api/ollama/pull', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, allow_install: allowInstall })
  }).catch(() => null);
  if (!res || !res.ok) {
    showError(res ? errorText(await readJson(res), res) : t('errorGeneric'));
    state.ollamaPullState = { active: false, logs: [] };
    syncSidebarDownloadWidget();
    if (dlPanel) dlPanel.classList.add('hidden');
    return false;
  }

  startOllamaPollingLoop(model);
  return true;  // started (false: Ollama is not installed and its install was declined)
}

// The models of the precise mode (app/transcriber.ensemble_models): the speech models of the catalog; one not
// downloaded has its «Скачать» right there (it was only marked «не скачана»: asked by the user) and is ticked
// once it is downloaded
const ensPending = new Set();
function renderEnsembleModels(s = (state.system && state.system.settings) || {}) {
  const box = document.getElementById('set-ensemble-models');
  if (!box) return;
  const picked = new Set(String(s.asr_ensemble_models || '').split(',').map(x => x.trim()).filter(Boolean));
  const list = ((state.system && state.system.models && state.system.models.whisper_catalog) || []);
  const downloading = new Map(modelDownloadsNow().map(d => [d.id, d.pct]));
  let ticked = false;
  for (const m of list) {
    if (m.installed && ensPending.has(m.id)) { ensPending.delete(m.id); picked.add(m.id); ticked = true; }
  }
  box.innerHTML = list.map(m => {
    const tail = m.installed ? ''
      : downloading.has(m.id) || ensPending.has(m.id)
        ? `<span class="ens-dl is-busy">${escapeHtml(t('ensDownloading'))}${downloading.get(m.id) ? ` · ${downloading.get(m.id)}%` : ''}</span>`
        : `<button type="button" class="ens-dl" data-click="downloadEnsembleModel" data-click-args='${escapeHtml(JSON.stringify([m.id]))}'
            title="${escapeHtml(t('tipDownloadModel'))}">↓ ${escapeHtml(t('ensDownload'))}${m.size ? ` · ${escapeHtml(wizardSizeText(wizardSizeMb(m)))}` : ''}</button>`;
    return `<span class="ens-item"><label class="flex items-center gap-1.5 text-xs ${m.installed ? 'text-apple-label cursor-pointer' : 'text-apple-tertiary'}">
      <input type="checkbox" id="set-ens-${escapeHtml(m.id)}" value="${escapeHtml(m.id)}" ${picked.has(m.id) ? 'checked' : ''} ${m.installed ? '' : 'disabled'}
        class="rounded bg-apple-sidebar border-white/20 text-apple-blue" />
      <span>${escapeHtml(m.name || m.id)}</span></label>${tail || '<span></span>'}</span>`;
  }).join('');
  syncEnsembleBox();
  if (ticked) scheduleSettingsSave();  // a model downloaded from here joins the precise mode
}

// «Скачать» beside a model of the precise mode: downloaded in the background, without changing the main model
async function downloadEnsembleModel(id) {
  const m = ((state.system && state.system.models && state.system.models.whisper_catalog) || []).find(x => x.id === id);
  if (!m) return;
  ensPending.add(id);
  renderEnsembleModels();
  if (m.engine === 'onnx') await startOnnxModelDownload(id); else await startWhisperModelDownload(id, true);
}

function syncEnsembleBox() {
  const on = document.getElementById('set-asr-ensemble')?.checked;
  document.getElementById('set-ensemble-box')?.classList.toggle('hidden', !on);
}
// Turned on with nothing ticked: every speech model is ticked (the downloaded ones), so the choice is in
// sight; the settings save right after (the change handler below)
const ENSEMBLE_DEFAULT = ENSEMBLE_ALL;
document.addEventListener('change', (e) => {
  if (e.target?.id !== 'set-asr-ensemble') return;
  const boxes = [...document.querySelectorAll('#set-ensemble-models input')];
  if (e.target.checked && !boxes.some(b => b.checked)) {
    boxes.forEach(b => { if (ENSEMBLE_DEFAULT.includes(b.value) && !b.disabled) b.checked = true; });
  }
  syncEnsembleBox();
});

// --- Dictionary ---
// The dictionary is a section of its own at the bottom of the rail (static/js/dictionary.js); the settings
// keep a card leading there. Its two switches are settings (dictionary_fuzzy, feature_suggest), loaded and
// saved with the others, and saved at once when changed in the section or in the window «Фичи»
const DICT_SWITCHES = { 'set-dict-fuzzy': 'dictionary_fuzzy', 'set-feature-suggest': 'feature_suggest', 'ft-dr-suggest': 'feature_suggest' };

function openDictionary() {
  switchAppView('dict');
}

async function loadDictionary() {
  const res = await fetch('/api/dictionary');
  const terms = await readJson(res);
  if (!res.ok || !Array.isArray(terms)) return;
  state.dictionary = terms;
  const dictN = document.getElementById('dict-count-badge');
  if (dictN) dictN.textContent = state.dictionary.filter(d => d.active).length;
  document.getElementById('settings-dict-clear')?.classList.toggle('hidden', state.dictionary.length === 0);
  renderSettingsDictionary();
  if (typeof renderDictPage === 'function') renderDictPage();
}

// Audit 6.1: cleared at once; «Отменить» adds the same words back, switched off ones stay off
async function clearDictionary() {
  const words = (state.dictionary || []).map(d => ({ term: d.term, category: d.category, active: d.active, variants: d.variants || '' }));
  if (!words.length) return;
  const res = await fetch('/api/dictionary', { method: 'DELETE' }).catch(() => null);
  if (!res || !res.ok) { showError(); return; }
  await loadDictionary();
  showToast(t('dictClearedToast').replace('{n}', () => words.length), { label: t('rdSasUndo'), onClick: async () => {
    for (const w of words) {
      await fetch('/api/dictionary', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ term: w.term, category: w.category, variants: w.variants }) });
    }
    await loadDictionary();
    const off = new Set(words.filter(w => !w.active).map(w => w.term));
    for (const d of state.dictionary.filter(x => off.has(x.term) && x.active)) {
      await fetch(`/api/dictionary/${d.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: false }) });
    }
    if (off.size) await loadDictionary();
  } });
}

async function toggleDictItem(id, active) {
  await fetch(`/api/dictionary/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ active })
  });
  await loadDictionary();
}

async function deleteDictItem(id) {
  await fetch(`/api/dictionary/${id}`, { method: 'DELETE' });
  await loadDictionary();
}

// --- Model comparison on the user's recordings (app/bench.py) ---
const bench = { kind: 'asr', data: null, timer: null, picked: {} };

async function loadBench() {
  const data = await fetch('/api/bench?choices=true').then(r => r.json()).catch(() => null);
  if (!data) return;
  bench.data = data;
  if (data.running) bench.kind = data.kind;
  const sel = document.getElementById('bench-meeting');
  const keep = sel.value;
  const rows = (state.meetings || []).filter(m => m.status === 'completed');
  sel.innerHTML = rows.length
    ? rows.map(m => `<option value="${m.id}">${escapeHtml(m.title || '')}${m.duration ? ` · ${formatDurationShort(m.duration)}` : ''}</option>`).join('')
    : `<option value="">${escapeHtml(t('benchNoRecordings'))}</option>`;
  if (data.running && data.meeting_id) sel.value = String(data.meeting_id);
  else if (keep && rows.some(m => String(m.id) === keep)) sel.value = keep;
  renderBench();
  if (data.running) pollBench();
}

function benchSetKind(kind) {
  if (bench.data && bench.data.running) return;
  bench.kind = kind;
  renderBench();
}

function benchModels() {
  const d = bench.data || {};
  return (bench.kind === 'asr' ? d.asr_models : d.llm_models) || [];
}

function renderBench() {
  const d = bench.data || {};
  ['asr', 'llm'].forEach(k => {
    document.getElementById(`bench-kind-${k}`).className = `apple-segment-btn text-[11.5px] ${bench.kind === k ? 'apple-segment-active' : 'text-apple-secondary hover:text-white'}`;
  });
  document.getElementById('bench-clip').classList.toggle('hidden', bench.kind !== 'asr');
  const models = benchModels();
  const picked = bench.picked[bench.kind] || (bench.picked[bench.kind] = new Set(models.map(m => m.id)));
  const box = document.getElementById('bench-models');
  box.innerHTML = models.length
    ? models.map(m => `<label class="flex items-center gap-1.5 cursor-pointer text-xs text-apple-label">
        <input type="checkbox" ${picked.has(m.id) ? 'checked' : ''} ${d.running ? 'disabled' : ''} data-change="benchPick" data-change-args='[${jsArg(m.id)}, {"$": "checked"}]'
          class="rounded bg-apple-sidebar border-white/20 text-apple-blue" />
        <span>${escapeHtml(m.name || m.id)}</span>${m.engine === 'onnx' ? '<span class="text-[11px] text-apple-tertiary">CPU</span>' : ''}</label>`).join('')
    : `<span class="text-[11.5px] text-apple-tertiary">${escapeHtml(t(bench.kind === 'asr' ? 'benchNoAsr' : 'benchNoLlm'))}</span>`;
  document.getElementById('bench-start').classList.toggle('hidden', !!d.running);
  document.getElementById('bench-cancel').classList.toggle('hidden', !d.running);
  const st = document.getElementById('bench-status');
  st.className = 'text-[11.5px] ' + (d.error && !d.running ? 'text-apple-amber' : 'text-apple-tertiary');
  st.textContent = d.running
    ? `${d.done + 1}/${d.total} · ${benchModelName(d.model)} · ${d.stage || ''}`
    : d.error || d.busy || '';
  const live = d.running || (d.results && d.results.length && d.kind === bench.kind)
    ? { kind: d.kind, results: d.results || [], title: d.title } : null;
  document.getElementById('bench-results').innerHTML = live && live.results.length ? benchTable(live) : '';
  const hist = (d.history || []).filter(h => h.kind === bench.kind);
  document.getElementById('bench-history').innerHTML = hist.length
    ? `<div class="flex items-center justify-between pt-2"><span class="text-[11.5px] uppercase tracking-wider text-apple-tertiary">${escapeHtml(t('benchHistory'))}</span>
         <button data-click="clearBenchHistory" class="text-[11.5px] text-apple-tertiary hover:text-white">${escapeHtml(t('benchClear'))}</button></div>`
      + hist.map((h, i) => `<details class="rounded-lg border apple-border px-3 py-1.5" ${i === 0 && !live ? 'open' : ''}>
          <summary class="cursor-pointer text-[12px] text-apple-label">${escapeHtml(h.at)} · ${escapeHtml(h.title)}${h.clip_sec ? ` · ${formatDurationShort(h.clip_sec)}` : ''}${h.ref_words ? ` · ${h.ref_words} ${escapeHtml(t('benchWords'))}` : ''}</summary>
          <div class="pt-2">${benchTable(h)}</div></details>`).join('')
    : '';
}

function benchPick(id, on) {
  const set = bench.picked[bench.kind];
  if (on) set.add(id); else set.delete(id);
}

function benchModelName(id) {
  const all = [...((bench.data || {}).asr_models || []), ...((bench.data || {}).llm_models || [])];
  const m = all.find(x => x.id === id);
  return m ? (m.name || id) : (id || '');
}

function benchTable(run) {
  const ok = run.results.filter(r => !r.error);
  const best = key => ok.length > 1 ? Math.min(...ok.map(r => r[key])) : null;
  const cell = (v, isBest) => `<td class="px-2 py-1 text-right font-mono ${isBest ? 'text-apple-green' : ''}">${v}</td>`;
  // The work, and under it the loading of the model (timed apart, each model from an empty memory)
  const timeCell = (r, isBest) => `<td class="px-2 py-1 text-right font-mono ${isBest ? 'text-apple-green' : ''}">${r.sec} s${r.load_sec != null
    ? `<div class="text-[11px] text-apple-tertiary font-sans">${escapeHtml(t('benchLoad'))} ${r.load_sec} s</div>` : ''}</td>`;
  const useBtn = r => r.error ? '' : `<button data-click="benchUse" data-click-args='[${jsArg(run.kind)}, ${jsArg(r.model)}]' class="text-[11.5px] text-apple-blue hover:underline">${escapeHtml(t('benchUse'))}</button>`;
  const mem = r => [r.vram_mb ? `${(r.vram_mb / 1024).toFixed(1)} GB VRAM` : '', r.ram_mb ? `${(r.ram_mb / 1024).toFixed(1)} GB RAM` : ''].filter(Boolean).join(' · ') || '—';
  const text = r => r.text ? `<details><summary class="cursor-pointer text-[11.5px] text-apple-tertiary">${escapeHtml(t('benchShowText'))}</summary>
      <div class="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap text-[11.5px] text-apple-secondary">${escapeHtml(r.text)}</div></details>` : '';
  let head, rows;
  if (run.kind === 'asr') {
    const bw = best('wer'), bs = best('sec');
    head = ['benchColModel', 'benchColWer', 'benchColTime', 'benchColSpeed', 'benchColMemory', ''];
    rows = run.results.map(r => r.error
      ? `<tr><td class="px-2 py-1">${escapeHtml(r.name || benchModelName(r.model))}</td><td colspan="5" class="px-2 py-1 text-apple-amber">${escapeHtml(r.error)}</td></tr>`
      : `<tr class="align-top"><td class="px-2 py-1">${escapeHtml(r.name || benchModelName(r.model))}${text(r)}</td>
          ${cell(`${(r.wer * 100).toFixed(1)}%`, r.wer === bw)}${timeCell(r, r.sec === bs)}${cell(`×${r.speed}`, false)}
          <td class="px-2 py-1 text-right text-[11.5px] text-apple-secondary">${escapeHtml(mem(r))}<div class="text-apple-tertiary">${escapeHtml(r.device || '')}</div></td>
          <td class="px-2 py-1 text-right">${useBtn(r)}</td></tr>`);
  } else {
    const bu = best('unverified_share'), bs = best('sec');
    head = ['benchColModel', 'benchColUnverified', 'benchColTime', 'benchColPoints', ''];
    rows = run.results.map(r => r.error
      ? `<tr><td class="px-2 py-1">${escapeHtml(r.name || benchModelName(r.model))}</td><td colspan="4" class="px-2 py-1 text-apple-amber">${escapeHtml(r.error)}</td></tr>`
      : `<tr class="align-top"><td class="px-2 py-1">${escapeHtml(r.name || benchModelName(r.model))}${text(r)}</td>
          ${cell(`${(r.unverified_share * 100).toFixed(0)}% (${r.unverified})`, r.unverified_share === bu)}${timeCell(r, r.sec === bs)}${cell(r.points, false)}
          <td class="px-2 py-1 text-right">${useBtn(r)}</td></tr>`);
  }
  return `<div class="overflow-x-auto"><table class="w-full text-[12px] text-apple-label">
    <thead><tr class="text-[11px] uppercase tracking-wider text-apple-tertiary">${head.map((h, i) => `<th class="px-2 py-1 font-normal ${i ? 'text-right' : 'text-left'}">${h ? escapeHtml(t(h)) : ''}</th>`).join('')}</tr></thead>
    <tbody class="divide-y divide-white/5">${rows.join('')}</tbody></table></div>`
    + `<p class="text-[11px] text-apple-tertiary mt-1">${escapeHtml(t(run.kind === 'asr' ? 'benchAsrNote' : 'benchLlmNote'))}</p>`;
}

async function startBench() {
  const meetingId = Number(document.getElementById('bench-meeting').value);
  const models = [...(bench.picked[bench.kind] || [])].filter(id => benchModels().some(m => m.id === id));
  const res = await fetch('/api/bench/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: bench.kind, meeting_id: meetingId, models, clip_sec: Number(document.getElementById('bench-clip').value) }),
  });
  const data = await readJson(res);
  if (!res.ok) { showError(data.detail); return; }
  bench.data = { ...bench.data, ...data };
  renderBench();
  pollBench();
}

function pollBench() {
  clearTimeout(bench.timer);
  bench.timer = setTimeout(async () => {
    const data = await fetch('/api/bench').then(r => r.json()).catch(() => null);
    if (data) { bench.data = { ...bench.data, ...data }; renderBench(); }
    if (data && data.running && !document.getElementById('modal-settings').classList.contains('hidden')) pollBench();
  }, 1500);
}

async function cancelBench() {
  const data = await fetch('/api/bench/cancel', { method: 'POST' }).then(r => r.json()).catch(() => null);
  if (data) { bench.data = { ...bench.data, ...data }; renderBench(); }
}

async function clearBenchHistory() {
  const data = await fetch('/api/bench/history', { method: 'DELETE' }).then(r => r.json()).catch(() => null);
  if (data) { bench.data = { ...bench.data, ...data }; renderBench(); }
}

async function benchUse(kind, model) {
  if (kind === 'asr') await selectActiveWhisperModel(model);
  else await selectActiveOllamaModel(model);
}

// The memory left to the system (app/mem_reserve.py): «Авто (4 ГБ)» names what auto means on this computer
const MEM_RESERVE_RAM = ['auto', '2', '3', '4', '6', '8', '12', '16'];
const MEM_RESERVE_VRAM = ['auto', '0.5', '1', '1.5', '2', '3', '4'];
async function fillMemReserve(s) {
  const ram = document.getElementById('set-mem-reserve-ram'), vram = document.getElementById('set-mem-reserve-vram');
  if (!ram || !vram) return;
  const st = await fetch('/api/memory/reserve').then(r => (r.ok ? r.json() : null)).catch(() => null) || {};
  const gb = v => `${String(v).replace('.', state.uiLang === 'en' ? '.' : ',')} ${t('unitGB')}`;
  const fill = (sel, list, cur, autoGb, total) => {
    sel.innerHTML = list.filter(v => v === 'auto' || !total || Number(v) < total)
      .map(v => `<option value="${v}">${escapeHtml(v === 'auto' ? `${t('memReserveAuto')}${autoGb != null ? ` (${gb(autoGb)})` : ''}` : gb(v))}</option>`).join('');
    sel.value = list.includes(cur) ? cur : 'auto';
  };
  fill(ram, MEM_RESERVE_RAM, String(s.mem_reserve_ram || 'auto'), st.ram_auto_gb, st.ram_total_gb);
  fill(vram, MEM_RESERVE_VRAM, String(s.mem_reserve_vram || 'auto'), st.vram_total_gb ? st.vram_auto_gb : null, st.vram_total_gb);
  vram.disabled = !st.vram_total_gb;
  vram.closest('label')?.classList.toggle('opacity-50', !st.vram_total_gb);
}

// --- The settings page of the redesign: sections, a search, changes saved at once, a reset per section ---

// What "Сбросить раздел" puts back: [element id, setting key, 'check' | 'value']. The default values
// are those of app/database.init_db (tests/test_settings_page.py keeps them the same)
const SETTINGS_RESET = {
  general: [['set-start-with-windows', 'start_with_windows', 'check'], ['set-close-to-tray', 'close_to_tray', 'check'],
    ['set-idle-unload', 'idle_unload_minutes', 'value'], ['set-mem-reserve-ram', 'mem_reserve_ram', 'value'],
    ['set-mem-reserve-vram', 'mem_reserve_vram', 'value'], ['set-quiet-mode', 'quiet_mode', 'check'],
    ['set-economy-for', 'economy_for', 'value'], ['set-analysis-after-meetings', 'analysis_after_meetings', 'check'],
    ['set-queue-when', 'queue_when', 'value'],
    ['set-queue-cpu-max', 'queue_cpu_max', 'value'],
    ['set-queue-gpu-max', 'queue_gpu_max', 'value'], ['set-queue-from', 'queue_from', 'value'], ['set-queue-to', 'queue_to', 'value']],
  record: [['set-live-model', 'live_whisper_model', 'value'], ['set-live-tr-quality', 'live_translate_model_quality', 'value'],
    ['set-live-tr-fast', 'live_translate_model_fast', 'value'],
    ['set-call-record', 'call_auto_record', 'check'], ['set-meeting-follow', 'meeting_follow', 'check'],
    ['set-meetings-autorecord', 'meet_auto_all', 'check'], ['set-meetings-ask-inperson', 'meet_ask_inperson', 'check'], ['set-echo-cancel', 'rec_echo_cancel', 'check'], ['set-teams-captions', 'teams_captions', 'check'], ['set-rec-sounds', 'rec_sounds', 'check'],
    ['set-import-copy', 'import_copy', 'check'], ['set-ask-import', 'ask_import_params', 'check'], ['set-voice-filter', 'rec_voice_filter', 'check'],
    ['set-file-name-template', 'file_name_template', 'value'], ['set-date-folders', 'date_folders', 'value']],
  recognition: [['set-diarization', 'diarization_enabled', 'check'], ['set-voice-profiles', 'voice_profiles', 'check'],
    ['set-vad', 'vad_filter', 'check'], ['set-language-guard', 'language_guard', 'check'], ['set-proc-denoise', 'proc_denoise', 'check'], ['set-proc-loudnorm', 'proc_loudnorm', 'check'],
    ['set-proc-leveling', 'proc_leveling', 'check'], ['set-clean-fillers', 'clean_fillers', 'check'],
    ['set-onnx-gigaam-device', 'onnx_gigaam_device', 'value'],
    ['set-onnx-parakeet-device', 'onnx_parakeet_device', 'value'], ['set-asr-ensemble', 'asr_ensemble', 'check']],
  analysis: [['set-auto-summary', 'auto_summary', 'check'], ['set-auto-title', 'auto_title', 'check'],
    ['set-analysis-lang', 'analysis_lang', 'value'],
    ['set-summary-grounding', 'summary_grounding', 'check'], ['set-analysis-chain', 'analysis_chain', 'check'], ['set-auto-commitments', 'auto_commitments', 'check'],
    ['set-auto-chapters', 'auto_chapters', 'check'],
    ['set-semantic', 'semantic_search', 'check']],
  calendar: [['set-workday-start', 'work_day_start', 'value'], ['set-workday-end', 'work_day_end', 'value'],
    ['set-meet-notify-before', 'meet_notify_before', 'value'], ['set-calendar-title', 'calendar_title', 'check'], ['set-worktime-track', 'worktime_track', 'check'], ['set-apps-track', 'apps_track', 'check'], ['set-work-remind', 'work_remind_hours', 'value'], ['set-holiday-country', 'holiday_country', 'value'], ['set-holiday-subdiv', 'holiday_subdiv', 'value']],
  hotkeys: [['set-record-hotkey', 'record_hotkey', 'value'], ['set-dictation-hotkey', 'dictation_hotkey', 'value'],
    ['set-translate-hotkey', 'dictation_translate_hotkey', 'value'], ['set-dictation-language', 'dictation_language', 'value'],
    ['set-dictation-save', 'dictation_save', 'check']],
  privacy: [['set-media-retention', 'media_retention_days', 'value']],
  updates: [['set-update-check', 'update_check', 'check'], ['set-update-auto', 'update_auto', 'check'], ['set-update-beta', 'update_beta', 'check']],
};
const SETTINGS_DEFAULTS = {
  start_with_windows: 'false', close_to_tray: 'false', idle_unload_minutes: '10', quiet_mode: 'false', economy_mode: 'false', economy_for: '0', mcp_local_only: 'false', live_captions_auto: 'false', cpu_threads: 'auto',
  mem_reserve_ram: 'auto', mem_reserve_vram: 'auto',
  queue_when: 'always', queue_cpu_max: '30', queue_gpu_max: '30', queue_from: '19:00', queue_to: '08:00',
  live_whisper_model: 'auto', call_auto_record: 'false', meeting_follow: 'true', rec_echo_cancel: 'true', teams_captions: 'false', rec_sounds: 'true', import_copy: 'false', rec_voice_filter: 'true',
  diarization_enabled: 'true', voice_profiles: 'true', vad_filter: 'true', language_guard: 'true', proc_denoise: 'true', proc_loudnorm: 'true', proc_leveling: 'true', ask_import_params: 'true', clean_fillers: 'true', onnx_gpu: 'true', onnx_gigaam_device: 'auto', onnx_parakeet_device: 'auto', asr_ensemble: 'false',
  auto_summary: 'true', analysis_after_meetings: 'true', auto_title: 'true', analysis_lang: 'auto', summary_grounding: 'true', analysis_chain: 'true', auto_commitments: 'true', auto_chapters: 'true', semantic_search: 'false', dictionary_fuzzy: 'true', feature_suggest: 'true',
  live_translate_model_quality: '', live_translate_model_fast: '',
  work_day_start: '09:00', work_day_end: '18:00', meet_auto_all: 'false', meet_ask_inperson: 'true',  // as the controls show them
  holiday_country: '', holiday_subdiv: '', meet_notify: 'true', meet_notify_before: '300', calendar_title: 'true', worktime_track: 'true', apps_track: 'false', work_remind_hours: '8',
  record_hotkey: 'Ctrl+Alt+R', dictation_hotkey: 'Ctrl+Alt+D', dictation_translate_hotkey: 'Ctrl+Alt+T', dictation_language: 'auto',
  dictation_save: 'true',
  file_name_template: '{date} {title}', date_folders: 'off',
  delete_media_after: 'false', media_retention_days: '0',
  update_check: 'true', update_auto: 'true', update_beta: 'false',
};

function settingsControlValue([id, , kind]) {
  const el = document.getElementById(id);
  if (!el) return null;
  return kind === 'check' ? String(el.checked) : String(el.value);
}

function setSettingsControl([id, , kind], value) {
  const el = document.getElementById(id);
  if (!el) return;
  if (kind === 'check') el.checked = value === 'true';
  else el.value = value;
}

function onSettingsTabShown(name) {
  if (state.settingsQuery) clearSettingsSearch(true);
  if (name === settingsTabOf('dictionary')) renderDictFeatures();  // the dictionary is a section of its tab
  const main = document.getElementById('settings-main');
  if (main) main.scrollTop = 0;
  pultRise(main, '.sx-section:not(.hidden) .settings-card');  // a section shown: its cards rise
}

// --- Saved at once: a change of a control of the page is sent a moment later (several at a time) ---
let _settingsSaveTimer = null;
function scheduleSettingsSave(delay = 450) {
  clearTimeout(_settingsSaveTimer);
  _settingsSaveTimer = setTimeout(() => { _settingsSaveTimer = null; saveAllSettings(); }, delay);
}

function setSettingsSaveState(kind) {
  const el = document.getElementById('settings-save-state');
  if (!el) return;
  clearTimeout(setSettingsSaveState.timer);
  el.classList.toggle('sx-saved', kind === 'saved');
  el.classList.toggle('sx-failed', kind === 'failed');
  el.textContent = t(kind === 'saved' ? 'rdSasSaved' : kind === 'failed' ? 'rdSasSaveFailed' : 'rdSasAutoNote');
  if (kind === 'saved') setSettingsSaveState.timer = setTimeout(() => setSettingsSaveState(''), 1800);
}

// A list of «Модели перевода»: a model not downloaded is never the setting (the saved one stays while it downloads)
function trChoiceValue(id, key) {
  const v = document.getElementById(id)?.value ?? '';
  return v.startsWith(CAP_DL) ? (((state.system && state.system.settings) || {})[key] || '') : v;
}

// The controls of the payload of saveAllSettings: their ids start with "set-", and the boxes of the call apps
// (no id: found in the audit, a tick there was never saved)
document.addEventListener('change', (e) => {
  const el = e.target;
  if (!el?.closest?.('#modal-settings')) return;
  if (!el.id?.startsWith('set-') && !el.matches?.('#call-apps input[data-call-app]')) return;
  if (el.id === 'set-workday-start' || el.id === 'set-workday-end') syncWorkdayHint();
  scheduleSettingsSave();
});

// --- «Фоновая обработка» (app/queue_window.py): when the automatic work of the queue may start ---
const QUEUE_WHEN_DEFAULTS = { queue_when: 'always', queue_cpu_max: '30', queue_gpu_max: '30',
  queue_from: '19:00', queue_to: '08:00' };
function fillQueueWhen(s) {
  // every half hour of the day; a time saved elsewhere, not on the list, is added to it
  const times = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`);
  const put = (id, key) => {
    const el = document.getElementById(id);
    if (!el) return;
    let v = String(s[key] || QUEUE_WHEN_DEFAULTS[key]);
    if (id === 'set-queue-from' || id === 'set-queue-to') {
      if (!/^\d{2}:\d{2}$/.test(v)) v = QUEUE_WHEN_DEFAULTS[key];
      const list = times.includes(v) ? times : [...times, v].sort();
      if (el.options.length !== list.length) el.innerHTML = list.map(x => `<option value="${x}">${x}</option>`).join('');
    } else if (![...el.options].some(o => o.value === v)) {
      v = QUEUE_WHEN_DEFAULTS[key];
    }
    el.value = v;
  };
  put('set-queue-when', 'queue_when');
  put('set-queue-cpu-max', 'queue_cpu_max');
  put('set-queue-gpu-max', 'queue_gpu_max');
  put('set-queue-from', 'queue_from');
  put('set-queue-to', 'queue_to');
  syncQueueWhen(false);
}

// the rows of the condition chosen: «Компьютер свободен» (the load only) and/or «Расписание»
function syncQueueWhen(save = true) {
  const v = document.getElementById('set-queue-when')?.value || 'always';
  for (const id of ['queue-load-row']) document.getElementById(id)?.classList.toggle('hidden', !['idle', 'idle_or_schedule'].includes(v));
  document.getElementById('queue-schedule-row')?.classList.toggle('hidden', !['schedule', 'idle_or_schedule'].includes(v));
  if (save) scheduleSettingsSave();
}

function queueWhenPayload() {
  const v = (id, key) => document.getElementById(id)?.value || QUEUE_WHEN_DEFAULTS[key];
  return { queue_when: v('set-queue-when', 'queue_when'),
    queue_cpu_max: v('set-queue-cpu-max', 'queue_cpu_max'), queue_gpu_max: v('set-queue-gpu-max', 'queue_gpu_max'),
    queue_from: v('set-queue-from', 'queue_from'), queue_to: v('set-queue-to', 'queue_to') };
}

// --- The working day (the home page shows these hours) and the recording of every meeting ---
function fillWorkdaySettings(s) {
  // every half hour of the day; a value not on the list (set elsewhere) is added to it
  const times = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, '0')}:00`);  // whole hours, as the home page keeps them
  const put = (id, v) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (!/^\d{2}:\d{2}$/.test(v)) v = id.endsWith('start') ? '09:00' : '18:00';
    const list = times.includes(v) ? times : [...times, v].sort();
    if (el.options.length !== list.length) el.innerHTML = list.map(x => `<option value="${x}">${x}</option>`).join('');
    el.value = v;
  };
  // the working day is kept in whole hours (work_day_start / work_day_end, shared with the home page)
  const hh = (h, d) => String(Number.isFinite(parseInt(h, 10)) ? parseInt(h, 10) : d).padStart(2, '0') + ':00';
  put('set-workday-start', hh(s.work_day_start, 9));
  put('set-workday-end', hh(s.work_day_end, 18));
  const a = document.getElementById('set-meetings-autorecord');
  if (a) a.checked = s.meet_auto_all === 'true';
  const b = document.getElementById('set-meetings-ask-inperson');
  if (b) b.checked = s.meet_ask_inperson !== 'false';
  syncAskInPerson();
  // the notifications of meetings: one list, «Выключены» (meet_notify) or how long before (meet_notify_before)
  const nb = document.getElementById('set-meet-notify-before');
  if (nb) nb.value = s.meet_notify === 'false' ? 'off'
    : [...nb.options].some(o => o.value === String(s.meet_notify_before)) ? String(s.meet_notify_before) : '300';
  const ct = document.getElementById('set-calendar-title');
  if (ct) ct.checked = s.calendar_title !== 'false';
  const wt = document.getElementById('set-worktime-track');
  if (wt) wt.checked = s.worktime_track !== 'false';
  const at = document.getElementById('set-apps-track');
  if (at) at.checked = s.apps_track === 'true';
  const wr = document.getElementById('set-work-remind');
  if (wr) {
    const h = String(Math.round(Number(s.work_remind_hours ?? 8)));
    if (![...wr.options].some(o => o.value === h)) wr.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(h)}">${escapeHtml(h)} ${escapeHtml(t('dbHoursShort'))}</option>`);
    wr.value = h;
  }
  syncWorktimeRows();
  syncWorkdayHint();
  fillHolidaySettings(s);
  renderDaysOff(s.days_off);
}

// --- The user's own days off and vacations (days_off): days off like holidays, saved at once ---
let daysOff = [];
let daysOffSaved = 0;  // when the list was last saved here: a fill of the form asked for before keeps it
function renderDaysOff(raw) {
  // the settings filled again from an answer older than the last save would bring back what was just
  // removed (seen on a slow computer): the list saved here wins for a few seconds
  if (raw !== undefined && Date.now() - daysOffSaved > 5000) {
    try { daysOff = JSON.parse(raw || '[]'); } catch (e) { daysOff = []; }
    if (!Array.isArray(daysOff)) daysOff = [];
  }
  const box = document.getElementById('dayoff-list');
  if (!box) return;
  const today = calKey(new Date());
  const fmt = d => uiDateText(d);
  box.innerHTML = daysOff.length ? daysOff.map((x, i) => `<div class="dayoff-row${x.to < today ? ' past' : ''}">
      <span class="dayoff-dates">${escapeHtml(x.from === x.to ? fmt(x.from) : `${fmt(x.from)} – ${fmt(x.to)}`)}</span>
      <span class="dayoff-t">${escapeHtml(x.title || t('dayOffDefault'))}</span>
      <button class="dayoff-x" data-click="removeDayOff" data-click-args='[${i}]' title="${escapeHtml(t('dayOffRemove'))}" aria-label="${escapeHtml(t('dayOffRemove'))}">×</button></div>`).join('')
    : `<div class="text-[11.5px] text-apple-tertiary">${escapeHtml(t('dayOffNone'))}</div>`;
}

async function saveDaysOff(list) {
  const r = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { days_off: JSON.stringify(list) } }) }).catch(() => null);
  if (!r || !r.ok) { const err = r ? await r.json().catch(() => ({})) : {}; showError(serverText(err.detail) || t('errorGeneric')); return false; }
  daysOff = list.slice().sort((a, b) => a.from.localeCompare(b.from));
  daysOffSaved = Date.now();
  if (state.system && state.system.settings) state.system.settings.days_off = JSON.stringify(daysOff);
  renderDaysOff();
  if (typeof loadDashboard === 'function') loadDashboard();
  return true;
}

async function addDayOff() {
  const a = document.getElementById('dayoff-from'), b = document.getElementById('dayoff-to'), n = document.getElementById('dayoff-title');
  const from = a.value, to = b.value || a.value;
  if (!from) { showError(t('dayOffNeedDate')); return; }
  if (to < from) { showError(t('dayOffOrder')); return; }
  if ((new Date(`${to}T12:00:00`) - new Date(`${from}T12:00:00`)) / 864e5 > 366) { showError(t('dayOffTooLong')); return; }
  // without a name: «Выходной» in the language of the page, the same in the list and on the week
  if (await saveDaysOff([...daysOff, { from, to, title: n.value.trim() || t('dayOffDefault') }])) {
    a.value = b.value = n.value = '';
    syncDateField(a); syncDateField(b);
  }
}

function removeDayOff(i) {
  saveDaysOff(daysOff.filter((_, k) => k !== i));
}

// --- Public holidays: the country and its region (app/holidays_cal.py) ---
const HOLIDAYS = { list: null, want: { country: '', subdiv: '' } };

// The countries the app knows the holidays of, asked once
async function holidayCountries() {
  if (!HOLIDAYS.list) {
    const data = await fetch('/api/holidays/countries').then(r => (r.ok ? r.json() : null)).catch(() => null);
    if (!data) return HOLIDAYS.list || [];  // asked again next time; the saved choice is kept meanwhile
    HOLIDAYS.list = data.countries || [];
    HOLIDAYS.available = !!(data && data.available);
    HOLIDAYS.home = (data && data.home) || '';
  }
  return HOLIDAYS.list;
}

// The country of this computer's region (Windows: «Регион», told by the server), else of the browser's
// language, if the app knows it
function holidayHomeCountry() {
  let mine = HOLIDAYS.home || '';
  if (!mine) try { mine = (new Intl.Locale(navigator.language).region || '').toUpperCase(); } catch (e) {}
  return (HOLIDAYS.list || []).some(c => c.code === mine) ? mine : '';
}

// <option>s of the countries: in the language of the page (the browser knows the names by the code),
// the country of this computer's region first
function holidayCountryOptions() {
  let names = null;
  try { names = new Intl.DisplayNames([state.uiLang === 'en' ? 'en' : 'ru'], { type: 'region' }); } catch (e) {}
  const name = c => { try { return (names && names.of(c.code)) || c.name; } catch (e) { return c.name; } };
  const mine = holidayHomeCountry();
  const list = (HOLIDAYS.list || []).map(c => ({ ...c, label: name(c) })).sort((a, b) => a.label.localeCompare(b.label, state.uiLang === 'en' ? 'en' : 'ru'));
  const top = list.filter(c => c.code === mine);
  const opt = c => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.label)}</option>`;
  return `<option value="">${escapeHtml(t('holNone'))}</option>` + (top.length ? top.map(opt).join('') + '<option disabled>──────</option>' : '') + list.map(opt).join('');
}

function holidaySubdivs(code) {
  const c = (HOLIDAYS.list || []).find(x => x.code === code);
  return (c && c.subdivs) || [];
}

function holidaySubdivOptions(code) {
  return `<option value="">${escapeHtml(t('holWholeCountry'))}</option>`
    + holidaySubdivs(code).map(x => `<option value="${escapeHtml(x.code)}">${escapeHtml(x.name === x.code ? x.code : `${x.name} (${x.code})`)}</option>`).join('');
}

async function fillHolidaySettings(s) {
  HOLIDAYS.want = { country: String(s.holiday_country || '').toUpperCase(), subdiv: String(s.holiday_subdiv || '') };
  await holidayCountries();
  const sel = document.getElementById('set-holiday-country');
  if (!sel) return;
  sel.innerHTML = holidayCountryOptions();
  sel.value = HOLIDAYS.list.some(c => c.code === HOLIDAYS.want.country) ? HOLIDAYS.want.country : '';
  syncHolidaySubdivs(true);
}

function syncHolidaySubdivs(keep) {
  const sel = document.getElementById('set-holiday-country'), sub = document.getElementById('set-holiday-subdiv');
  if (!sel || !sub) return;
  const subs = holidaySubdivs(sel.value);
  sub.innerHTML = holidaySubdivOptions(sel.value);
  sub.value = keep === true && subs.some(x => x.code === HOLIDAYS.want.subdiv) ? HOLIDAYS.want.subdiv : '';
  sub.classList.toggle('hidden', !subs.length);
  document.getElementById('holiday-subdiv-label')?.classList.toggle('hidden', !subs.length);
  const st = document.getElementById('holiday-status');
  if (st) st.textContent = HOLIDAYS.list && !HOLIDAYS.available ? t('holUnavailable') : '';
}

// The country (and region) of the public holidays, as a wizard shows it: select[data-hol-country],
// select[data-hol-subdiv]
function holidayPickHtml(country, subdiv, plain = false) {
  const subs = holidaySubdivs(country);
  const pick = (html, value) => html.replace(`value="${escapeHtml(value)}"`, `value="${escapeHtml(value)}" selected`);
  // plain: the step already says what it is (after an update), only the choice
  return `<div class="frw-toggle">${plain ? '' : `<span class="frw-opt-text"><span class="frw-opt-title">${escapeHtml(t('holTitle'))}</span>
      <span class="frw-opt-desc">${escapeHtml(t('frwHolD'))}</span></span>`}
    <div class="frw-hol${plain ? ' frw-hol-plain' : ''}">
      <select class="frw-input frw-select" data-hol-country aria-label="${escapeHtml(t('holCountry'))}">${HOLIDAYS.list ? pick(holidayCountryOptions(), country) : '<option value="">…</option>'}</select>
      ${subs.length ? `<select class="frw-input frw-select" data-hol-subdiv aria-label="${escapeHtml(t('holRegion'))}">${pick(holidaySubdivOptions(country), subdiv)}</select>` : ''}
    </div></div>`;
}

// --- After an update: «Новое после обновления», one small wizard for what a new version brings ---
// Two kinds of step: «setup» asks a setting (body() draws it, apply() gives the settings to save, and
// «Не нужно» skips it), «news» tells a new feature (its points, and a button to where it lives). A step is
// shown once: Позже leaves it for the next start, the other buttons put its id in setup_done. A new
// install answers them in the first-run wizard. Add a version's steps at the end of the list.
const SETUP_STEPS = [
  { id: 'holidays', kind: 'setup', since: '0.8.25', needed: s => !String(s.holiday_country || '').trim() && HOLIDAYS.available,
    title: 'setupHolQ', text: 'setupHolSub',
    body: st => `<div class="frw-autos">${holidayPickHtml(st.country, st.subdiv, true)}</div>`,
    apply: st => (st.country ? { holiday_country: st.country, holiday_subdiv: st.subdiv } : {}) },
  { id: 'days-off', kind: 'news', since: '0.8.25', title: 'newsDaysOffT', text: 'newsDaysOffD',
    points: ['newsDaysOffP1', 'newsDaysOffP2'], open: { label: 'newsOpenSettings', run: () => { openModal('settings', 'general'); selectSettingsTab('calendar'); } } },
  { id: 'worktime', kind: 'news', since: '0.8.25', title: 'newsWorkT', text: 'newsWorkD',
    points: ['newsWorkP1', 'newsWorkP2', 'newsWorkP3'], open: { label: 'newsOpenSettings', run: () => openWorkSettings() } },
  { id: 'join-call', kind: 'news', since: '0.8.25', title: 'newsJoinT', text: 'newsJoinD',
    points: ['newsJoinP1', 'newsJoinP2'], open: { label: 'newsOpenSettings', run: () => { openModal('settings', 'general'); selectSettingsTab('calendar'); } } },
];

function setupDoneList(s) {
  try { const v = JSON.parse(s.setup_done || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}

// --- After an update: ONE window (asked by the user: two windows came one after another, the release notes and
// the steps). On top what needs an answer («Настройка новых функций»: a setting asked in place, amber «Нужен
// ответ» until saved, then green «Сохранено»), then the new features as cards with «Открыть», and all the
// changes of the version folded at the bottom, as «Новое» and «Исправлено». «Позже» (and ✕, Esc) answers nothing:
// the steps are asked again at the next start; the release notes are shown once per version (app.js
// maybeShowWhatsNew); «Готово» saves the choices shown and marks every step as answered (setup_done).
const NEWS_IC = { 'days-off': 'meet', worktime: 'clock', 'join-call': 'link' };
const AU = { s: null, steps: [], notes: '', version: '', url: '', st: null, answered: {}, all: null, busy: false };  // all: null — by default

async function openSetupSteps(s) {
  if (document.getElementById('first-run-wizard')) return;
  const done = setupDoneList(s);
  if (!SETUP_STEPS.some(x => !done.includes(x.id))) return;
  await holidayCountries();
  const steps = SETUP_STEPS.filter(x => !done.includes(x.id) && (!x.needed || x.needed(s)));
  if (!steps.length) return;
  AU.s = s;
  AU.steps = steps;
  AU.st = AU.st || { country: holidayHomeCountry(), subdiv: '' };
  openAfterUpdate();
}

// The release notes of the version just installed (from app.js, once per version)
function openAfterUpdateNotes(notes, version, url) {
  if (document.getElementById('first-run-wizard')) return;
  AU.notes = notes || '';
  AU.version = version || '';
  AU.url = url || '';
  openAfterUpdate();
}

// The notes as lists: «### …» headings when the notes have them, otherwise «Новое» and «Исправлено» told apart by
// their words; each point keeps its bold and links (sanitized Markdown)
function auNotesGroups(md) {
  const groups = [];
  const FIX = /(исправ|больше не|снова|fix|no longer|again)/i;
  let head = null, last = null;
  const groupOf = text => {
    if (head) return head;
    const key = !/^\*\*/.test(text) && FIX.test(text) ? 'fix' : 'new';
    let g = groups.find(x => x.key === key);
    if (!g) { g = { key, title: t(key === 'fix' ? 'auFixed' : 'auNew'), items: [] }; groups.push(g); }
    return g;
  };
  for (const raw of String(md || '').split('\n')) {
    const line = raw.trimEnd();
    const h = /^#{2,4}\s+(.*)$/.exec(line);
    if (h) { head = { key: `h${groups.length}`, title: h[1], items: [] }; groups.push(head); last = null; continue; }
    const b = /^\s*[-*]\s+(.*)$/.exec(line);
    if (b) { last = groupOf(b[1]); last.items.push(b[1]); continue; }
    if (line.trim() && last) last.items[last.items.length - 1] += ` ${line.trim()}`;  // a point continued on the next line
  }
  // the «Новое» first, then «Исправлено»
  return groups.filter(g => g.items.length).sort((x, y) => (x.key === 'fix') - (y.key === 'fix'));
}

function auInline(md) { return sanitizedMarkdown(md).replace(/^\s*<p>/, '').replace(/<\/p>\s*$/, ''); }

function openAfterUpdate() {
  let wrap = document.getElementById('upd-after');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'upd-after';
    wrap.className = 'fixed inset-0 modal-backdrop z-[60] flex items-center justify-center p-4';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.addEventListener('click', auClick);
    wrap.addEventListener('change', e => {
      if (e.target.matches('select[data-hol-country]')) { AU.st.country = e.target.value; AU.st.subdiv = ''; drawAfterUpdate(); }
      else if (e.target.matches('select[data-hol-subdiv]')) AU.st.subdiv = e.target.value;
    });
    document.addEventListener('keydown', auKey, true);
    document.body.appendChild(wrap);
  }
  drawAfterUpdate();
}

function drawAfterUpdate() {
  const wrap = document.getElementById('upd-after');
  if (!wrap) return;
  // the focus is kept across the redraw on the same button, or put into the window (it stayed on the page under it)
  const had = document.activeElement && wrap.contains(document.activeElement) ? document.activeElement.closest('button[data-a]') : null;
  const again = had ? `button[data-a="${had.dataset.a}"]${had.dataset.id ? `[data-id="${CSS.escape(had.dataset.id)}"]` : ''}` : '';
  const version = AU.version || (typeof updateState !== 'undefined' && updateState.info && updateState.info.current) || '';
  const setups = AU.steps.filter(x => x.kind === 'setup');
  const news = AU.steps.filter(x => x.kind === 'news');
  const groups = auNotesGroups(AU.notes);
  const total = groups.reduce((n, g) => n + g.items.length, 0);
  // open by default when there is nothing else to show; the button folds it either way (it could not without steps)
  const allOpen = AU.all ?? (!setups.length && !news.length);
  const ask = step => {
    const a = AU.answered[step.id];
    const chip = a === 'saved' ? `<span class="upd-chip upd-chip-ok">${escapeHtml(t('auSaved'))}</span>`
      : a === 'skipped' ? `<span class="upd-chip">${escapeHtml(t('setupSkip'))}</span>` : `<span class="upd-chip upd-chip-warn">${escapeHtml(t('auNeedAnswer'))}</span>`;
    return `<section class="upd-ask${a ? ' upd-ask-done' : ''}" data-step="${escapeHtml(step.id)}"><span class="upd-ic">${pultIcon('globe')}</span>
      <div class="upd-ask-b"><div class="upd-ask-h"><b>${escapeHtml(t(step.title))}</b>${chip}</div>
        <div class="upd-faint">${escapeHtml(t(step.text))}</div>
        ${a ? '' : `<div class="upd-ask-row">${step.body(AU.st)}<span class="tk-grow"></span>
          <button class="tk-btn" data-a="skip" data-id="${escapeHtml(step.id)}">${escapeHtml(t('setupSkip'))}</button>
          <button class="tk-btn tk-btn-primary" data-a="save" data-id="${escapeHtml(step.id)}">${escapeHtml(t('save'))}</button></div>`}</div></section>`;
  };
  const card = step => `<div class="upd-card"><span class="upd-ic">${pultIcon(NEWS_IC[step.id] || 'spark')}</span>
      <div><b>${escapeHtml(t(step.title))}</b><div class="upd-faint">${escapeHtml(t(step.text))}</div></div>
      ${step.open ? `<button class="tk-btn tk-btn-sm" data-a="open" data-id="${escapeHtml(step.id)}" title="${escapeHtml(t(step.open.label))}">${escapeHtml(t('auOpen'))}</button>` : '<span></span>'}</div>`;
  const all = groups.length ? `<button class="upd-more" data-a="all" aria-expanded="${allOpen}">${allOpen ? '▾' : '▸'} ${escapeHtml(t('auAllChanges'))}<span class="upd-faint">${total}</span></button>
      ${allOpen ? `<div class="upd-all">${groups.map(g => `<div class="upd-all-h">${escapeHtml(g.title)}</div><ul>${g.items.map(x => `<li>${auInline(x)}</li>`).join('')}</ul>`).join('')}</div>` : ''}` : '';
  vxRedraw(wrap);
  wrap.innerHTML = `<div class="upd-win modal-card" id="upd-after-win">
    <div class="upd-head"><span class="upd-logo" aria-hidden="true">V</span>
      <div><div class="upd-kicker">${escapeHtml(t('auInstalled'))}</div><h2>${escapeHtml(t('updWhatsNew').replace('{v}', () => version))}</h2></div>
      <span class="tk-grow"></span><button class="tk-x" data-a="later" title="${escapeHtml(t('setupLaterTip'))}" aria-label="${escapeHtml(t('close'))}">✕</button></div>
    <div class="upd-body">
      ${setups.length ? `<div class="upd-sec">${escapeHtml(t('auSetupNew'))}</div>${setups.map(ask).join('')}` : ''}
      ${news.length ? `<div class="upd-sec">${escapeHtml(t('auNewFeatures'))}<b class="pcd-n">${news.length}</b></div><div class="upd-cards">${news.map(card).join('')}</div>` : ''}
      ${all}
    </div>
    <div class="upd-foot">${AU.url ? `<button class="tk-btn" data-a="page">${escapeHtml(t('updOnGithub'))}</button>` : ''}<span class="tk-grow"></span>
      <button class="tk-btn" data-a="later" title="${escapeHtml(t('setupLaterTip'))}">${escapeHtml(t('setupLater'))}</button>
      <button class="tk-btn tk-btn-primary" data-a="done">${escapeHtml(t('setupDone'))}</button></div>
  </div>`;
  const win = wrap.querySelector('#upd-after-win');
  win.style.maxHeight = `${Math.round(viewH() - 32)}px`;
  win.tabIndex = -1;
  ((again && wrap.querySelector(again)) || win).focus({ preventScroll: true });
}

async function auSave(ids, extra = {}) {
  const s = AU.s || (state.system && state.system.settings) || {};
  const settings = { ...extra, setup_done: JSON.stringify([...new Set([...setupDoneList(s), ...ids])]) };
  const r = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings }) }).catch(() => null);
  if (!r || !r.ok) { showError(t('errorGeneric')); return false; }
  Object.assign(s, settings);
  if (state.system && state.system.settings && state.system.settings !== s) Object.assign(state.system.settings, settings);
  if (Object.keys(extra).length && typeof loadDashboard === 'function' && state.appView === 'dashboard') loadDashboard();
  return true;
}

function closeAfterUpdate() {
  document.getElementById('upd-after')?.remove();
  document.removeEventListener('keydown', auKey, true);
  AU.steps = []; AU.notes = ''; AU.answered = {}; AU.all = null;
}

function auKey(e) {
  const wrap = document.getElementById('upd-after');
  if (!wrap) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeAfterUpdate(); return; }
  if (e.key !== 'Tab') return;
  // Tab goes round inside the window, never to the page under it
  const list = [...wrap.querySelectorAll('button:not([disabled]), select, input, a[href], [tabindex="0"]')].filter(x => x.offsetParent);
  if (!list.length) return;
  const i = list.indexOf(document.activeElement);
  if (e.shiftKey ? i <= 0 : i === list.length - 1 || i < 0) {
    e.preventDefault();
    (e.shiftKey ? list[list.length - 1] : list[0]).focus();
  }
}

async function auClick(e) {
  const b = e.target.closest('button[data-a]');
  if (!b || AU.busy) return;
  const a = b.dataset.a, step = AU.steps.find(x => x.id === b.dataset.id);
  if (a === 'later') { closeAfterUpdate(); return; }  // asked again at the next start
  if (a === 'all') { AU.all = b.getAttribute('aria-expanded') !== 'true'; drawAfterUpdate(); return; }
  if (a === 'page') { openExternal(AU.url); return; }
  AU.busy = true;  // a double click does not save twice
  document.querySelectorAll('#upd-after button').forEach(x => { x.disabled = true; });
  try {
    if ((a === 'save' || a === 'skip') && step) {
      if (await auSave([step.id], a === 'save' && step.apply ? step.apply(AU.st) : {})) AU.answered[step.id] = a === 'save' ? 'saved' : 'skipped';
    } else if (a === 'open' && step) {
      if (await auSave([step.id])) { closeAfterUpdate(); step.open.run(); return; }
    } else if (a === 'done') {
      // the choices shown are saved as they stand; every step shown counts as answered
      const extra = AU.steps.filter(x => x.kind === 'setup' && !AU.answered[x.id] && x.apply).reduce((o, x) => ({ ...o, ...x.apply(AU.st) }), {});
      if (!AU.steps.length || await auSave(AU.steps.map(x => x.id), extra)) { closeAfterUpdate(); return; }
    }
  } finally {
    AU.busy = false;
  }
  drawAfterUpdate();
}

// The country and region chosen; the saved ones as they are while the list is not there or does not hold them
// (a request failed, a region renamed by an update of the holidays package): a save never erases them
function holidayPayload() {
  const known = code => (HOLIDAYS.list || []).some(c => c.code === code);
  const sel = document.getElementById('set-holiday-country'), sub = document.getElementById('set-holiday-subdiv');
  if (!HOLIDAYS.list || !HOLIDAYS.list.length || !sel || (HOLIDAYS.want.country && !known(HOLIDAYS.want.country) && !sel.value)) {
    return { holiday_country: HOLIDAYS.want.country, holiday_subdiv: HOLIDAYS.want.subdiv };
  }
  const subs = holidaySubdivs(sel.value);
  const keepSub = sel.value === HOLIDAYS.want.country && HOLIDAYS.want.subdiv && !subs.some(x => x.code === HOLIDAYS.want.subdiv);
  return { holiday_country: sel.value || '', holiday_subdiv: keepSub ? HOLIDAYS.want.subdiv : (sub?.value || '') };
}

function meetNotifyBefore() {
  const v = document.getElementById('set-meet-notify-before')?.value;
  return v && v !== 'off' ? v : String((((state.system || {}).settings || {}).meet_notify_before) || '300');
}

function workdaySettingsPayload() {
  const v = (id, d) => document.getElementById(id)?.value || d;
  return {
    work_day_start: String(parseInt(v('set-workday-start', '09:00'), 10)),
    work_day_end: String(parseInt(v('set-workday-end', '18:00'), 10)),
    meet_auto_all: String(!!document.getElementById('set-meetings-autorecord')?.checked),
    meet_ask_inperson: String(document.getElementById('set-meetings-ask-inperson')?.checked !== false),
    meet_notify: String(document.getElementById('set-meet-notify-before')?.value !== 'off'),
    // «Выключены» keeps the time chosen before
    meet_notify_before: meetNotifyBefore(),
    calendar_title: String(document.getElementById('set-calendar-title')?.checked !== false),
    worktime_track: String(document.getElementById('set-worktime-track')?.checked !== false),
    // only from the switch itself: turned on from «Главная», it is not turned off by a page without the switch
    ...(document.getElementById('set-apps-track') ? { apps_track: String(document.getElementById('set-apps-track').checked) } : {}),
    work_remind_hours: document.getElementById('set-work-remind')?.value || '8',
    // before the list of countries came, the saved choice stays as it is
    ...holidayPayload(),
  };
}

function syncWorkdayHint() {
  const a = document.getElementById('set-workday-start')?.value || '09:00';
  const b = document.getElementById('set-workday-end')?.value || '18:00';
  // the same start and end is the whole day, as on the home page; an end before the start runs past midnight
  const note = document.getElementById('workday-overnight');
  if (note) {
    note.classList.toggle('hidden', !(b <= a));
    note.dataset.i18n = a === b ? 'hmAllDayNote' : 'rdSasWorkdayOvernight';
    note.textContent = t(note.dataset.i18n);
  }
}

// «Перед очными встречами спрашивать» depends on «Записывать все встречи из календаря»: off with it, as the
// other dependent rows of the settings (asked by the user: one card «Автоматическая запись»)
function syncAskInPerson() {
  const ask = document.getElementById('set-meetings-ask-inperson');
  const all = document.getElementById('set-meetings-autorecord');
  if (!ask || !all) return;
  ask.disabled = !all.checked;
  document.getElementById('ask-inperson-row')?.classList.toggle('opacity-50', !all.checked);
}

// A link to a card of another tab (the settings that moved): the tab opens on the card, the card lights up
function showSettingsCard(tab, id) {
  if (state.settingsQuery) clearSettingsSearch(true);
  selectSettingsTab(tab);
  const card = document.getElementById(id);
  if (!card) return;
  card.scrollIntoView({ block: 'center' });
  requestAnimationFrame(() => card.scrollIntoView({ block: 'center' }));
  card.classList.add('sx-hit');
  setTimeout(() => card.classList.remove('sx-hit'), 1600);
}

// The tasks and the chapters are made with the summary after a transcription (app/transcriber._auto_analysis):
// without «Делать итоги после расшифровки» their switches do nothing, so they are locked under it (asked by the user)
function syncAutoSummaryDeps() {
  const on = document.getElementById('set-auto-summary')?.checked !== false;
  ['set-auto-commitments', 'set-auto-chapters'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.disabled = !on;
  });
}

// --- The search: every card of every section with the words, the sections without them dimmed ---
function settingsCards(section) {
  return [...section.children].filter(el => !el.classList.contains('sx-section-head'));
}

// the card's text, its fields' hints and its search words (data-sx-keys: the former names of its options and words
// in both languages, so «эхо», «CFG» or «vault» still find the card after the options were renamed)
function settingsCardText(card) {
  const extra = [...card.querySelectorAll('[placeholder],[title]')].map(el => `${el.placeholder || ''} ${el.title || ''}`).join(' ');
  return `${card.textContent} ${extra} ${card.dataset.sxKeys || ''}`.toLowerCase().replace(/\s+/g, ' ');
}

function settingsSearch(value) {
  vxQuiet();
  const q = String(value || '').trim().toLowerCase();
  state.settingsQuery = q;
  const main = document.getElementById('settings-main');
  const sections = [...document.querySelectorAll('#modal-settings [data-stab]')];
  if (!q) { clearSettingsSearch(); return; }
  main.classList.add('sx-searching');
  let any = 0;
  const tabHits = {};
  sections.forEach(sec => {
    let hits = 0;
    settingsCards(sec).forEach(card => {
      // a card the page hides itself (FFmpeg when it is installed) stays hidden; the search marks its own
      const hit = settingsCardText(card).includes(q);
      if (!hit && !card.classList.contains('hidden')) { card.classList.add('hidden'); card.dataset.sxHid = '1'; }
      if (hit && card.dataset.sxHid === '1') { card.classList.remove('hidden'); delete card.dataset.sxHid; }
      if (hit && !card.classList.contains('hidden')) hits++;
    });
    sec.classList.toggle('hidden', !hits);
    const tab = settingsTabOf(sec.dataset.stab);
    tabHits[tab] = (tabHits[tab] || 0) + hits;
    any += hits;
  });
  SETTINGS_TABS.forEach(tab => document.getElementById(`stab-${tab}`)?.classList.toggle('sx-dim', !tabHits[tab]));
  document.getElementById('settings-search-empty').classList.toggle('hidden', any > 0);
  main.scrollTop = 0;
}

function clearSettingsSearch(keepTab) {
  vxQuiet();
  state.settingsQuery = '';
  const input = document.getElementById('settings-search');
  if (input) input.value = '';
  document.getElementById('settings-main')?.classList.remove('sx-searching');
  document.getElementById('settings-search-empty')?.classList.add('hidden');
  document.querySelectorAll('#modal-settings [data-stab]').forEach(sec => {
    settingsCards(sec).forEach(card => {
      if (card.dataset.sxHid === '1') { card.classList.remove('hidden'); delete card.dataset.sxHid; }
    });
  });
  document.querySelectorAll('.sx-nav-btn').forEach(b => b.classList.remove('sx-dim'));
  if (!keepTab) selectSettingsTab(document.getElementById('modal-settings').dataset.tab || 'general');
}

function settingsSearchKey(e) {
  if (e.key === 'Escape') { if (!e.target.value) return; e.preventDefault(); clearSettingsSearch(); return; }  // empty: Esc closes the settings
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const card = [...document.querySelectorAll('#modal-settings [data-stab]:not(.hidden) > :not(.sx-section-head):not(.hidden)')][0];
  if (!card) return;
  const sec = card.closest('[data-stab]').dataset.stab;
  clearSettingsSearch(true);
  selectSettingsTab(settingsTabOf(sec));  // the tab only: the card itself is scrolled to below
  card.scrollIntoView({ block: 'center' });
  card.classList.add('sx-hit');
  setTimeout(() => card.classList.remove('sx-hit'), 1600);
}

// --- A link to a section: #settings/models (and the like) opens the page on it ---
function openSettingsFromHash() {
  const m = /^#settings(?:\/([a-z]+))?$/.exec(location.hash || '');
  if (!m) return;
  openModal('settings', m[1] || undefined);
  history.replaceState(null, '', location.pathname + location.search);
}
window.addEventListener('hashchange', openSettingsFromHash);
document.addEventListener('DOMContentLoaded', () => setTimeout(openSettingsFromHash, 0));

// --- The dictionary inside the settings (the same terms as the window «Словарь») ---
function renderSettingsDictionary() {
  const box = document.getElementById('settings-dict-list');
  if (!box) return;
  const terms = state.dictionary || [];
  const count = document.getElementById('settings-dict-count');
  if (count) count.textContent = terms.length ? t('rdSasDictCount').replace('{n}', () => terms.filter(d => d.active).length).replace('{all}', () => terms.length) : '';
  if (!terms.length) {
    box.innerHTML = `<div class="p-5 text-center text-xs text-apple-tertiary">${escapeHtml(t('rdSasDictEmpty'))}</div>`;
    return;
  }
  box.innerHTML = terms.map(item => `
    <div class="flex items-center justify-between gap-2 px-3 py-1.5 text-xs">
      <label class="flex items-center gap-2.5 min-w-0 cursor-pointer">
        <input type="checkbox" ${item.active ? 'checked' : ''} data-change="toggleDictItem" data-change-args='[${item.id}, {"$": "checked"}]'
          class="rounded bg-apple-bg border-white/20 text-apple-blue" />
        <span class="truncate ${item.active ? 'text-white' : 'text-apple-tertiary line-through'}" data-dblclick="editDictItem" data-dblclick-args='[${item.id}]'>${escapeHtml(item.term)}</span>
        ${item.variants ? `<span class="dict-variants text-apple-tertiary truncate" title="${escapeHtml(t('dictVariantsTip'))}">← ${escapeHtml(item.variants)}</span>` : ''}
        <span class="text-[11px] px-1.5 py-0.5 rounded bg-white/5 text-apple-secondary shrink-0">${escapeHtml(item.category)}</span>
      </label>
      <button data-click="editDictItem" data-click-args='[${item.id}]' title="${escapeHtml(t('dictEditTip'))}" aria-label="${escapeHtml(t('dictEditTip'))}" class="dict-edit-btn shrink-0 ml-auto">${SVG_ICONS.pencil}<span>${escapeHtml(t('editBtn'))}</span></button>
      <button data-click="deleteSettingsDictItem" data-click-args='[${item.id}]' title="${escapeHtml(t('tipDeleteDictTerm'))}" class="text-apple-tertiary hover:text-apple-red transition p-1">${SVG_ICONS.closeX}</button>
    </div>`).join('');
}

// Audit 6.5. A word already in the dictionary is said at the field while typing, and «Добавить» waits
function settingsDictHas(term) {
  const v = String(term || '').trim().toLowerCase();
  return !!v && (state.dictionary || []).some(d => d.term.toLowerCase() === v);
}
function checkSettingsDictTerm() {
  const dup = settingsDictHas(document.getElementById('settings-dict-term').value);
  document.getElementById('settings-dict-dup').classList.toggle('hidden', !dup);
  document.getElementById('settings-dict-add').disabled = dup;
}

async function addSettingsDictItem() {
  const input = document.getElementById('settings-dict-term');
  const term = input.value.trim();
  if (!term || settingsDictHas(term)) { checkSettingsDictTerm(); return; }
  const category = document.getElementById('settings-dict-cat').value.trim() || t('rdSasDictCatDefault');
  const varInput = document.getElementById('settings-dict-variants');
  const variants = varInput.value.trim();
  await fetch('/api/dictionary', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ term, category, variants }),
  });
  input.value = '';
  varInput.value = '';
  input.focus();
  await loadDictionary();
  checkSettingsDictTerm();
}

// A word of the dictionary changed in one window (asked by the user: a word written wrong could not be put
// right): the word, how it may be recognized ("клод, klot" for Claude) and its category
function editDictItem(id) {
  const item = (state.dictionary || []).find(d => d.id === id);
  if (!item) return;
  const wrap = document.createElement('div');
  wrap.className = 'fixed inset-0 modal-backdrop z-[70] flex items-center justify-center p-4';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  const field = (key, label, value, hint = '') => `<label class="block space-y-1"><span class="text-xs text-apple-label">${escapeHtml(label)}</span>
    <input data-k="${key}" type="text" value="${escapeHtml(value || '')}" class="vx-field" />
    ${hint ? `<span class="block text-[11.5px] text-apple-tertiary leading-snug">${escapeHtml(hint)}</span>` : ''}</label>`;
  wrap.innerHTML = `<form class="vx-dlg vx-dlg-sm modal-card">
      ${vxHead('book', t('dictEditTitle'), { close: 'data-a="no"' })}
      ${field('term', t('dictEditWord'), item.term)}
      ${field('variants', t('dictVariantsEdit'), item.variants, t('dictEditVariantsHint'))}
      ${field('category', t('dictEditCategory'), item.category)}
      <div class="dict-edit-err hidden text-xs text-apple-red"></div>
      <div class="flex justify-end gap-2 pt-1">
        <button type="button" data-a="no" class="ui-btn ui-btn-subtle">${escapeHtml(t('cancel'))}</button>
        <button type="submit" class="ui-btn ui-btn-primary">${escapeHtml(t('save'))}</button>
      </div></form>`;
  const val = k => wrap.querySelector(`[data-k="${k}"]`).value.trim();
  const close = () => { removeWithExit(wrap); document.removeEventListener('keydown', onKey, true); };
  const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  wrap.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = { term: val('term'), variants: val('variants'), category: val('category') || item.category };
    const err = wrap.querySelector('.dict-edit-err');
    if (!body.term) { err.textContent = serverText('Пустое слово'); err.classList.remove('hidden'); return; }
    const res = await fetch(`/api/dictionary/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    if (!res || !res.ok) {
      err.textContent = res ? errorText(await readJson(res), res) : t('errorGeneric');
      err.classList.remove('hidden');
      return;
    }
    close();
    await loadDictionary();
  });
  wrap.addEventListener('click', e => { if (e.target === wrap || e.target.closest('[data-a="no"]')) close(); });
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(wrap);
  const first = wrap.querySelector('[data-k="term"]');
  first.focus();
  first.select();
}

// Deleted at once, with a way back
async function deleteSettingsDictItem(id) {
  const item = (state.dictionary || []).find(d => d.id === id);
  await deleteDictItem(id);
  if (!item) return;
  showToast(t('rdSasDictDeleted').replace('{term}', () => item.term), {
    label: t('rdSasUndo'),
    onClick: async () => {
      await fetch('/api/dictionary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ term: item.term, category: item.category, variants: item.variants || '' }),
      });
      await loadDictionary();
    },
  });
}

// --- The data folder and what to tell when asking for help ---
async function openDataFolder() {
  const path = state.system?.paths?.data;
  if (!path) return;
  const res = await fetch('/api/reveal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }) });
  if (!res.ok) showToast(errorText(await readJson(res), res));
}

async function copySystemInfo() {
  const sys = state.system || {};
  const hw = sys.hardware || {};
  const about = await fetch('/api/about').then(r => r.json()).catch(() => ({}));
  const lines = [
    `Verbaliox ${about.version || ''}`.trim(),
    `${t('rdSasInfoDevice')}: ${hwDeviceLabel(hw)}${hw.cuda_available ? ` · ${hw.vram_total_gb} GB VRAM` : ''}`,
    `${t('rdSasInfoModel')}: ${document.getElementById('set-whisper-model')?.value || '—'}`,
    `${t('dataFolder')}: ${sys.paths?.data || '—'}`,
    `${t('modelsFolder')}: ${sys.paths?.models || '—'}`,
  ];
  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    const btn = document.getElementById('settings-copy-info');
    if (btn) { btn.textContent = t('rdSasCopied'); setTimeout(() => { btn.textContent = t('rdSasCopyInfo'); }, 1800); }
  } catch (e) {
    showError(t('rdSasCopyFailed'));
  }
}

async function fillSettingsVersion() {
  const el = document.getElementById('settings-version');
  if (!el || el.textContent) return;
  const d = await fetch('/api/about').then(r => r.json()).catch(() => null);
  if (d?.version) el.textContent = d.version;
}

// Esc closes the settings, back to the screen they were opened from. A dialog over them (a question,
// a picker) handles its own Esc first and stops it; the search field clears itself first.
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  const modal = document.getElementById('modal-settings');
  if (!modal || modal.classList.contains('hidden')) return;
  if (document.querySelector('#llm-picker, #first-run-wizard')) return;
  // a window opened over them («Режимы работы» from «Настроить режим»): its own Esc closes it, Settings stay
  if ([...document.querySelectorAll('[id^="modal-"].modal-backdrop')].some(m => m !== modal && !m.classList.contains('hidden'))) return;
  e.preventDefault();
  closeModal('settings');
});


// --- The agent's access (Settings → Экспорт, app/mcp_server.py): the lines to paste into its client ---
const mcpConfig = { desktop: '', code: '' };

async function loadMcpConfig() {
  const data = await fetch('/api/mcp/config').then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!data) return;
  mcpConfig.desktop = data.claude_desktop || '';
  mcpConfig.code = data.claude_code || '';
  const a = document.getElementById('mcp-desktop'), b = document.getElementById('mcp-code');
  if (a) a.textContent = mcpConfig.desktop;
  if (b) b.textContent = mcpConfig.code;
}

function copyMcpConfig(which) {
  const text = mcpConfig[which] || '';
  if (!text) return;
  copyPlain(text);
  showToast(t('copied'), null, 'success');
}

// --- One card everywhere («Пульт встреч»): each card of the settings gets the icon of its section before its
// title, the same line icons as the list of the sections on the left ---
const SETTINGS_CARD_IC = { general: 'set', updates: 'spark', about: 'text', record: 'rec', hotkeys: 'key', recognition: 'wave',
  models: 'wave', dictionary: 'book', analysis: 'spark', calendar: 'meet', export: 'link', privacy: 'lock', advanced: 'flask',
  bench: 'chart', dub: 'globe' };
// each card its own icon (found in a review: «Интерфейс», «Запуск и трей», «Память» and «Фоновая обработка» had the
// same one, the cards ran together); a card not named here takes its section's
const SETTINGS_CARD_OWN_IC = {
  sxInterfaceTitle: 'screen', startupTitle: 'power', idleUnloadTitle: 'mem', queueWhenTitle: 'clock',
  recSettingsTitle: 'mic', micAutoTitle: 'wave', liveCapTitle: 'text', autoRecTitle: 'rec', fileNameTitle: 'folder', importCardTitle: 'down',
  deviceTitle: 'chip', processingTitle: 'people', impSound: 'dub', sxTranscriptTitle: 'note',
  whisperSectionTitle: 'wave',
  ollamaSectionTitle: 'spark', afterTitle: 'task', anQualityTitle: 'mark', trSectionTitle: 'globe',
  calendarTitle: 'cal', rdSasWorkdayTitle: 'clock', holTitle: 'tag', rdSasWorktimeTitle: 'chart',
  obsTitle: 'book', mcpTitle: 'link', privacyTitle: 'lock', backupTitle: 'redo', sdubTitle: 'dub',
};
function decorateSettingsCards() {
  document.querySelectorAll('#modal-settings [data-stab] .settings-card').forEach(card => {
    const h = card.querySelector('h4');
    if (!h || h.previousElementSibling?.classList.contains('pcd-ic')) return;
    const ic = SETTINGS_CARD_OWN_IC[h.dataset.i18n] || SETTINGS_CARD_IC[card.closest('[data-stab]').dataset.stab] || 'set';
    // beside the title, not in it: the title's text is put anew when the language changes
    h.parentElement.classList.add('sx-card-hd');
    h.insertAdjacentHTML('beforebegin', `<span class="pcd-ic">${pultIcon(ic)}</span>`);
  });
}
decorateSettingsCards();

// «Подчёркивать места, услышанные моделями по-разному» (show_disputed): off, the dotted underline of a merged
// transcript goes (asked by the user); the variants still open by a click on the word
function applyDisputedMarks(on) { document.documentElement.classList.toggle('no-disputed', !on); }
document.getElementById('set-show-disputed')?.addEventListener('change', e => applyDisputedMarks(e.target.checked));
