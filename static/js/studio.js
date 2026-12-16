// Verbaliox page script, part 7 of 9: Recording: sources, presets, screen capture, live captions, the studio.
// The parts are classic scripts sharing one global scope, loaded in order by index.html.

// =========================================================================
// AUDIO SOURCE SELECTION, SETTINGS SIGNAL TESTER & SOUNDCLOUD LIVE RECORDER
// =========================================================================
let _mediaRecorder = null;
let _recStreams = [];
let _recAudioCtx = null;
let _recStartTime = 0;
let _recBeatTimer = null;
let _recTimerInterval = null;
let _recAnimFrame = null;
let _recWaveHistory = [];
// System audio recorded by the app itself (no screen-share prompt); see app/system_audio.py
let _recCaptureId = null;
let _recSysLevel = 0;
let _recSysTimer = null;
let _recSignalAt = 0;
let _recSources = { mic: null, sys: null };

let _settingsTestStreams = [];
let _settingsTestCtx = null;
let _settingsTestAnim = null;
let _settingsWaveHistory = [];

async function populateAudioInputDevices() {
  const settingsSelect = document.getElementById('set-record-mic');
  const modalSelect = document.getElementById('record-mic-select');
  const savedMic = (state.system && state.system.settings && state.system.settings.record_mic_device) || '';

  try {
    const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const devices = await navigator.mediaDevices.enumerateDevices();
    tempStream.getTracks().forEach(tr => tr.stop());

    const mics = devices.filter(d => d.kind === 'audioinput');
    const optionsHtml = mics.map((m, i) => {
      const label = m.label || t('micNumbered').replace('{n}', () => i + 1);
      const sel = m.deviceId === savedMic ? 'selected' : '';
      return `<option value="${escapeHtml(m.deviceId)}" ${sel}>${escapeHtml(label)}</option>`;
    }).join('');

    const none = `<option value="">${escapeHtml(t('uiDefaultSystemMicrophone'))}</option>`;
    if (settingsSelect) settingsSelect.innerHTML = optionsHtml || none;
    if (modalSelect) modalSelect.innerHTML = optionsHtml || none;
    // The saved microphone not plugged in: the list shows the first one, which is not a change to save
    // (the settings page sends only what changed, settings.js saveAllSettings)
    if (settingsSelect && _settingsBaseline) _settingsBaseline.record_mic_device = settingsSelect.value;
  } catch (e) {
    const fallback = `<option value="">${t('uiDefaultSystemMicrophone')}</option>`;
    if (settingsSelect) settingsSelect.innerHTML = fallback;
    if (modalSelect) modalSelect.innerHTML = fallback;
  }
}

function onSettingsRecordMicChange() {
  const val = document.getElementById('set-record-mic').value;
  const recMic = document.getElementById('record-mic-select');
  if (recMic) recMic.value = val;
  if (_settingsTestCtx) {
    stopSettingsAudioTest();
    toggleSettingsAudioTest();
  }
}

// The microphone chosen in the studio is the one of Settings too. The source is the preset's (a new recording
// starts from the default preset: applyRecordPreset), not a setting of its own
function syncRecordModalToSettings() {
  const mic = document.getElementById('record-mic-select').value;
  if (document.getElementById('set-record-mic')) {
    document.getElementById('set-record-mic').value = mic;
  }
  fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { record_mic_device: mic } })
  });
}

async function buildCaptureStream(sourceMode, micDeviceId, systemByApp = false) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();
  const dest = ctx.createMediaStreamDestination();
  const acquiredStreams = [];
  const sources = { mic: null, sys: null };  // a meter of each, so the page shows which one is heard

  const needMic = sourceMode === 'mic' || sourceMode === 'both';
  // When the app records system audio itself, the page does not ask for a screen share
  const needSystem = !systemByApp && (sourceMode === 'system' || sourceMode === 'both');

  try {
    await captureInto(ctx, dest, acquiredStreams, sources, needMic, needSystem, micDeviceId);
  } catch (e) {
    // the screen share cancelled (or no sound in it) after the microphone was opened: it is closed again, not left in
    // use until the page reloads (found in a review)
    acquiredStreams.forEach(s => s.getTracks().forEach(tr => tr.stop()));
    ctx.close().catch(() => {});
    throw e;
  }
  return { ctx, mixedStream: dest.stream, acquiredStreams, sources };
}

async function captureInto(ctx, dest, acquiredStreams, sources, needMic, needSystem, micDeviceId) {
  if (needMic) {
    const micConstraints = {
      audio: micDeviceId
        ? { deviceId: { exact: micDeviceId }, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        : { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    };
    const micStream = await navigator.mediaDevices.getUserMedia(micConstraints);
    acquiredStreams.push(micStream);
    // the microphone gone while recording (a Bluetooth or USB headset dropped): said at once, not found after «Стоп» —
    // the recording went on with silence (found in a review). A track stopped by the page fires no «ended»
    micStream.getAudioTracks().forEach(tr => tr.addEventListener('ended', () => {
      if (isRecording()) showError(t('recMicLost'));
    }));
    const micNode = ctx.createMediaStreamSource(micStream);
    micNode.connect(dest);
    sources.mic = recSourceMeter(ctx, micNode);
  }

  if (needSystem) {
    const sysStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }
    }).catch(e => { e.capture = 'screen'; throw e; });  // its refusal was shown as one of the microphone (found on a PC)
    acquiredStreams.push(sysStream);
    sysStream.getVideoTracks().forEach(vt => vt.stop());
    if (sysStream.getAudioTracks().length === 0) {
      throw new Error(
        t('uiPleaseEnableShareSystem')
      );
    }
    const sysNode = ctx.createMediaStreamSource(new MediaStream(sysStream.getAudioTracks()));
    sysNode.connect(dest);
    sources.sys = recSourceMeter(ctx, sysNode);
  }
}

function recSourceMeter(ctx, node) {
  const an = ctx.createAnalyser();
  an.fftSize = 512;
  node.connect(an);
  return { an, buf: new Uint8Array(an.fftSize) };
}

// --- While recording: the microphone and the system sound each with its own icon and bars, in the
// red button of the top bar (seen on every page) and by the studio's meter ---
const REC_SRC_ICONS = {
  mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>',
  sys: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/></svg>',
};
const recSrc = { mic: { on: false, lv: 0, at: 0, seen: 0, used: false }, sys: { on: false, lv: 0, at: 0, seen: 0, used: false } };

function recSourcesStart(mic, sys) {
  for (const [k, used] of [['mic', mic], ['sys', sys]]) Object.assign(recSrc[k], { used, on: false, lv: 0, at: performance.now(), seen: 0 });
  recSrc.sys.warned = false;
  recSrc.sys.heard = false;
  document.querySelectorAll('[data-rec-src]').forEach(box => {
    box.innerHTML = ['mic', 'sys'].filter(k => recSrc[k].used).map(k =>
      `<span class="rec-src-item" data-vx-live data-src="${k}">${REC_SRC_ICONS[k]}<span class="rec-src-bars"><i></i><i></i><i></i></span></span>`).join('');
    box.classList.toggle('hidden', !mic && !sys);
  });
  recSourcesRender();
}

function recSourcesStop() {
  recSrc.mic.used = recSrc.sys.used = false;
  document.querySelectorAll('[data-rec-src]').forEach(box => { box.innerHTML = ''; box.classList.add('hidden'); });
}

// db of each source this frame (null: not recorded); the bars rise at once and fall slowly, and the
// "sound" state holds for a moment, so pauses between words do not make it blink
function recSourcesUpdate(levels) {
  const now = performance.now();
  for (const k of ['mic', 'sys']) {
    const s = recSrc[k], db = levels[k];
    if (!s.used || db == null) continue;
    // the window was hidden (another app in front, Teams): its levels were not looked at, so that time is not
    // silence (a false «the computer's sound is not heard» came after a call watched in Teams)
    if (s.seen && now - s.seen > 3000) s.at = now;
    s.seen = now;
    const amp = Math.max(0, Math.min(1, (db + 54) / 42));
    s.lv = Math.max(amp, s.lv * 0.86);
    if (db > -44) { s.at = now; s.heard = true; }
    s.on = now - s.at < 700;
  }
  recSilenceWatch(now);
  recSourcesRender();
}

// A call is on, and the computer's sound stays silent: the call plays on another device than the one
// recorded, or the sound is off. Said at once, not found out after the meeting (once a recording)
// Not a word from the others yet a minute into the call (the sound plays elsewhere), or five minutes of
// silence later (a talk of one's own lasts that long only rarely): a long monologue is not an alarm
const REC_SYS_SILENT_MS = 60000;
const REC_SYS_SILENT_LATER_MS = 5 * 60000;
function recSilenceWatch(now) {
  const s = recSrc.sys;
  if (!s.used || s.warned || !isRecording()) return;
  const inCall = !!(state.callRecording || (typeof meetingFollow !== 'undefined' && meetingFollow.base));
  if (inCall && now - s.at > (s.heard ? REC_SYS_SILENT_LATER_MS : REC_SYS_SILENT_MS)) {
    s.warned = true;
    showError(t('recSysSilent'));
  }
}

// the items as the page keeps them (20 times a second for a whole meeting: a selector went over every element)
const recSrcItems = document.getElementsByClassName('rec-src-item');
function recSourcesRender() {
  [...recSrcItems].forEach(el => {
    const s = recSrc[el.dataset.src];
    el.style.setProperty('--lv', s.lv.toFixed(3));
    if (el.classList.contains('rec-src-on') !== s.on || !el.title) {
      el.classList.toggle('rec-src-on', s.on);
      const name = t(el.dataset.src === 'mic' ? 'recSrcMic' : 'recSrcSys');
      el.title = `${name}: ${t(s.on ? 'recSrcSound' : 'recSrcSilence')}`;
      el.setAttribute('aria-label', el.title);
    }
  });
}

function drawIdleSoundCloudBars(canvasId) {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(220, rect.width || 400);
  const h = Math.max(40, rect.height || 64);
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const numBars = 68;
  const gap = 2.5;
  const barW = Math.max(2, (w - gap * (numBars - 1)) / numBars);
  const midY = h / 2;

  ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
  for (let i = 0; i < numBars; i++) {
    const x = i * (barW + gap);
    ctx.beginPath();
    ctx.roundRect(x, midY - 2, barW, 4, 1);
    ctx.fill();
  }
  ctx.restore();
}

function drawLiveSoundCloudBars(canvasId, historyArr, activeColor = '#FF453A') {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(220, rect.width || 400);
  const h = Math.max(40, rect.height || 64);

  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const numBars = 68;
  const gap = 2.5;
  const barW = Math.max(2, (w - gap * (numBars - 1)) / numBars);
  const midY = h * 0.56;
  const maxTop = h * 0.48;
  const maxBot = h * 0.30;

  for (let i = 0; i < numBars; i++) {
    const val = historyArr[i] || 0.04;
    const isSignal = val > 0.09;
    const topH = Math.max(2, val * maxTop);
    const botH = Math.max(1.5, val * maxBot * 0.65);
    const x = i * (barW + gap);

    ctx.fillStyle = isSignal ? activeColor : 'rgba(255, 255, 255, 0.22)';
    ctx.beginPath();
    ctx.roundRect(x, midY - topH, barW, topH, 1.5);
    ctx.fill();

    ctx.fillStyle = isSignal ? 'rgba(255, 69, 58, 0.38)' : 'rgba(255, 255, 255, 0.10)';
    if (activeColor === accentColor() && isSignal) {  // the theme's accent, its reflection a shade lighter
      ctx.globalAlpha = 0.38;
      ctx.fillStyle = activeColor;
    }
    ctx.beginPath();
    ctx.roundRect(x, midY + 1.5, barW, botH, 1);
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  ctx.restore();
}

function computeRmsAndDb(analyser, timeBuf) {
  analyser.getByteTimeDomainData(timeBuf);
  let sumSq = 0;
  for (let i = 0; i < timeBuf.length; i++) {
    const norm = (timeBuf[i] - 128) / 128.0;
    sumSq += norm * norm;
  }
  const rms = Math.sqrt(sumSq / timeBuf.length);
  const db = rms > 0.0001 ? Math.max(-60, Math.round(20 * Math.log10(rms))) : -60;
  const visualAmp = Math.min(1.0, Math.max(0.04, Math.pow(rms * 4.2, 0.65)));
  return { rms, db, visualAmp };
}

async function toggleSettingsAudioTest() {
  if (_settingsTestCtx) {
    stopSettingsAudioTest();
    return;
  }
  try {
    // the source of the default preset chosen above (Settings → Запись → «Набор записи по умолчанию»)
    const presetId = document.getElementById('set-record-preset')?.value || defaultRecordPresetId();
    const sourceMode = (recordPresets().find(p => p.id === presetId) || {}).source || 'both';
    const micId = document.getElementById('set-record-mic').value || '';
    // the system sound is the app's own capture when it records (systemByApp): a check of the sound never asks for a
    // screen share, which a recording does not do either (found in a review)
    const { ctx, mixedStream, acquiredStreams } = await buildCaptureStream(sourceMode === 'system' ? 'mic' : sourceMode, micId, true);
    _settingsTestCtx = ctx;
    _settingsTestStreams = acquiredStreams;

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    const srcNode = ctx.createMediaStreamSource(mixedStream);
    srcNode.connect(analyser);
    const timeBuf = new Uint8Array(analyser.fftSize);
    _settingsWaveHistory = new Array(68).fill(0.04);

    document.getElementById('btn-test-settings-audio-label').textContent = t('stopTestAudioBtn');
    document.getElementById('btn-test-settings-audio').className = 'ui-btn ui-btn-active h-6 px-2.5 text-[11.5px]';

    function step() {
      if (!_settingsTestCtx) return;
      const { db, visualAmp } = computeRmsAndDb(analyser, timeBuf);
      _settingsWaveHistory.push(visualAmp);
      if (_settingsWaveHistory.length > 68) _settingsWaveHistory.shift();

      drawLiveSoundCloudBars('settings-waveform-canvas', _settingsWaveHistory, accentColor());
      document.getElementById('settings-db-readout').textContent = `${db} dB`;

      const hasSound = db > -44;
      document.getElementById('settings-audio-dot').className = hasSound
        ? 'w-2 h-2 rounded-full bg-apple-green animate-pulse'
        : 'w-2 h-2 rounded-full bg-apple-amber';
      document.getElementById('settings-audio-status').textContent = hasSound
        ? t('uiSignalDetectedAudioIs')
        : t('uiListeningSpeakToTest');

      _settingsTestAnim = requestAnimationFrame(step);
    }
    step();
  } catch (err) {
    stopSettingsAudioTest();
    showMediaError(err);
  }
}

function stopSettingsAudioTest() {
  if (_settingsTestAnim) cancelAnimationFrame(_settingsTestAnim);
  _settingsTestAnim = null;
  if (_settingsTestStreams) {
    _settingsTestStreams.forEach(s => s.getTracks().forEach(tr => tr.stop()));
    _settingsTestStreams = [];
  }
  if (_settingsTestCtx) {
    try { _settingsTestCtx.close(); } catch (e) {}
    _settingsTestCtx = null;
  }
  const btnLabel = document.getElementById('btn-test-settings-audio-label');
  if (btnLabel) btnLabel.textContent = t('testAudioBtn');
  const btn = document.getElementById('btn-test-settings-audio');
  if (btn) btn.className = 'ui-btn ui-btn-subtle h-6 px-2.5 text-[11.5px]';
  const dot = document.getElementById('settings-audio-dot');
  if (dot) dot.className = 'w-2 h-2 rounded-full bg-apple-tertiary';
  const st = document.getElementById('settings-audio-status');
  if (st) st.textContent = t('audioMeterIdle');
  const dbEl = document.getElementById('settings-db-readout');
  if (dbEl) dbEl.textContent = '-60 dB';
}

// --- Recording presets (like scenes in OBS): one click records from the chosen sources ---
// Built-in presets plus the user's own, kept in the settings (record_presets, record_default_preset)
const BUILTIN_PRESETS = [
  { id: 'call', builtin: true, source: 'both', mic: '' },
  { id: 'note', builtin: true, source: 'mic', mic: '' },
  { id: 'system', builtin: true, source: 'system', mic: '' },
];

function recordPresets() {
  let own = [];
  try { own = JSON.parse((state.system && state.system.settings && state.system.settings.record_presets) || '[]'); } catch (e) {}
  return BUILTIN_PRESETS.concat(Array.isArray(own) ? own : []);
}

function defaultRecordPresetId() {
  const id = state.system && state.system.settings && state.system.settings.record_default_preset;
  return recordPresets().some(p => p.id === id) ? id : 'call';
}

function presetLabel(p) {
  return p.builtin ? t(`preset_${p.id}`) : p.name;
}

async function saveRecordPresetSettings(own, defaultId) {
  const settings = { record_presets: JSON.stringify(own) };
  if (defaultId) settings.record_default_preset = defaultId;
  const res = await fetch('/api/settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.settings && state.system) state.system.settings = uiSettingsOverlay(data.settings);
  // the lists of Settings show the same presets and the same default
  if (typeof fillRecordPresetSettings === 'function') fillRecordPresetSettings();
}

function renderRecordPresetSelect(selectedId) {
  const sel = document.getElementById('record-preset-select');
  const def = defaultRecordPresetId();
  sel.innerHTML = recordPresets().map(p =>
    `<option value="${escapeHtml(p.id)}">${p.id === def ? '★ ' : ''}${escapeHtml(presetLabel(p))}</option>`).join('');
  sel.value = selectedId || def;
  const p = recordPresets().find(x => x.id === sel.value);
  document.getElementById('rec-preset-update-btn').classList.toggle('hidden', !p || !!p.builtin);
  document.getElementById('rec-preset-delete-btn').classList.toggle('hidden', !p || !!p.builtin);
  document.getElementById('rec-preset-default-btn').classList.toggle('is-on', !!p && p.id === def);
  renderStudioPresetChips();  // its name and ★ in the studio
}

function applyRecordPreset(id) {
  const p = recordPresets().find(x => x.id === id) || recordPresets()[0];
  state.recPresetId = p.id;
  document.getElementById('record-source-select').value = p.source;
  const micSel = document.getElementById('record-mic-select');
  if (p.mic && [...micSel.options].some(o => o.value === p.mic)) micSel.value = p.mic;
  // the captions and their translation are not a preset's: one setting each, as the studio's switch and language
  // left them (asked by the user: a preset applied at every «Запись» turned them back)
  if (p.video !== undefined) document.getElementById('record-video-select').value = p.video || '';
  renderRecordPresetSelect(p.id);
  renderStudioExtras();
}

function presetFromForm(base) {
  return {
    ...base,
    source: document.getElementById('record-source-select').value,
    mic: document.getElementById('record-mic-select').value || '',
    video: document.getElementById('record-video-select').value || '',
  };
}

async function saveRecordPresetAs() {
  const name = (await askText(t('presetNamePrompt'), '', { title: t('presetNewTitle'), ok: t('save') }) || '').trim();
  if (!name) return;
  const own = recordPresets().filter(p => !p.builtin);
  const preset = presetFromForm({ id: `p${Date.now().toString(36)}`, name: name.slice(0, 60) });
  own.push(preset);
  await saveRecordPresetSettings(own);
  state.recPresetId = preset.id;
  renderRecordPresetSelect(preset.id);
  showToast(t('presetSaved').replace('{name}', () => preset.name));
}

async function updateRecordPreset() {
  const id = document.getElementById('record-preset-select').value;
  const own = recordPresets().filter(p => !p.builtin).map(p => (p.id === id ? presetFromForm(p) : p));
  await saveRecordPresetSettings(own);
  renderRecordPresetSelect(id);
  showToast(t('presetSaved').replace('{name}', () => presetLabel(own.find(p => p.id === id) || {})));
}

async function deleteRecordPreset() {
  const id = document.getElementById('record-preset-select').value;
  const p = recordPresets().find(x => x.id === id);
  if (!p || p.builtin) return;
  // Audit 6.1: removed at once; «Отменить» puts the same preset back (and the default with it)
  const before = recordPresets().filter(x => !x.builtin);
  const wasDefault = defaultRecordPresetId() === id;
  await saveRecordPresetSettings(before.filter(x => x.id !== id), wasDefault ? 'call' : null);
  applyRecordPreset(defaultRecordPresetId());
  showToast(t('presetDeletedToast').replace('{name}', () => presetLabel(p)), { label: t('rdSasUndo'), onClick: async () => {
    await saveRecordPresetSettings(before, wasDefault ? id : null);
    applyRecordPreset(id);
  } });
}

async function setDefaultRecordPreset() {
  const id = document.getElementById('record-preset-select').value;
  await saveRecordPresetSettings(recordPresets().filter(p => !p.builtin), id);
  renderRecordPresetSelect(id);
  showToast(t('presetDefaultSet').replace('{name}', () => presetLabel(recordPresets().find(p => p.id === id) || {})));
}

function toggleRecordPresetMenu(e) {
  e.stopPropagation();
  const menu = document.getElementById('record-preset-menu');
  const def = defaultRecordPresetId();
  const item = (calls, mark, label, hint) =>
    `<button ${pageCall('click', 'runAll', calls)} class="macos-menu-item gap-2" style="justify-content:flex-start">`
    + `<span class="w-3 shrink-0 text-center text-apple-amber">${mark}</span>`
    + `<span class="min-w-0"><span class="block truncate">${escapeHtml(label)}</span>`
    + (hint ? `<span class="block text-[11px] text-apple-tertiary truncate">${escapeHtml(hint)}</span>` : '') + `</span></button>`;
  const sourceName = { mic: t('sourceMic'), system: t('sourceSystem'), both: t('sourceBoth') };
  menu.innerHTML = recordPresets().map(p => item(
    [['hideRecordPresetMenu'], ['quickRecord', p.id]], p.id === def ? '★' : '', presetLabel(p),
    sourceName[p.source])).join('')
    + '<div class="h-px bg-white/10 my-1"></div>'
    + item([['hideRecordPresetMenu'], ['openRecordModal']], '', t('presetOpenSettings'), '');
  menu.classList.toggle('hidden');
}

function hideRecordPresetMenu() {
  document.getElementById('record-preset-menu')?.classList.add('hidden');
}

// Record at once with a preset (the default one without an argument)
function isRecording() {
  return !!(_mediaRecorder && _mediaRecorder.state === 'recording') || !!_recCaptureId || !!_recScreenId;
}

// --- The screen or a window recorded by the app (FFmpeg), when the window's picker cannot be used ---
let _recScreenId = null;
state.screenCapture = { supported: false, windows: [] };

// Only the last read fills the list: the studio's first read, answered after the work mode's own (wmApplyScreen),
// replaced its choice of the meeting's window by the first window of an older list (found in review)
let _screenWindowsSeq = 0;
async function loadScreenWindows() {
  const seq = ++_screenWindowsSeq;
  let data = null;
  try { data = await fetch('/api/record/screen/windows').then(r => r.json()); } catch (e) {}
  if (seq !== _screenWindowsSeq) return;
  if (data) state.screenCapture = { supported: !!data.supported, windows: data.windows || [] };
  document.querySelectorAll('.rec-app-video').forEach(o => o.classList.toggle('hidden', !state.screenCapture.supported));
  const sel = document.getElementById('record-window-select');
  const keep = sel.value;
  sel.innerHTML = state.screenCapture.windows.length
    ? state.screenCapture.windows.map(w => `<option value="${escapeHtml(w.title)}">${escapeHtml(w.title)}${w.minimized ? ' · ' + escapeHtml(t('recWindowMinimized')) : ''}</option>`).join('')
    : `<option value="">${escapeHtml(t('recNoWindows'))}</option>`;
  if ([...sel.options].some(o => o.value === keep)) sel.value = keep;
}

function syncRecordWindowSelect() {
  const v = document.getElementById('record-video-select').value;
  const sel = document.getElementById('record-window-select');
  sel.classList.toggle('hidden', v !== 'app_window');
  if (v === 'app_window') loadScreenWindows();
}

async function startAppScreenCapture(target) {
  const res = await fetch('/api/record/screen/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || t('recVideoFailed'));
  _recScreenId = data.screen_id;
}

// The screen recorded by the app did not start (FFmpeg missing, the window closed, renamed or minimized: gdigrab
// finds no picture): the sound is recorded all the same, and the user is told. The whole screen does not stand in
// for a window: what else is on it was not chosen to be recorded (found in review: a failed screen took the whole
// recording of the meeting with it)
async function startAppScreenOrSound(target) {
  try {
    await startAppScreenCapture(target);
  } catch (e) {
    _recScreenId = null;
    showWarning(t('recScreenSoundOnly').replace('{why}', () => serverText((e && e.message) || '') || t('recVideoFailed')));
  }
}

// A recording the app started or stopped by itself gets a Windows notification (the tray shows it)
function autoRecordNotice(started, source, name) {
  fetch('/api/ui/auto-record', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ started, source, name: name || '' }),
  }).catch(() => {});
}

// --- Calls recorded by themselves (app/call_watch.py): a watched app took or let go of the microphone ---
state.callRecording = null;

async function handleCallEvent(ev) {
  if (ev.state === 'started') {
    // already recording, or a recording starting (by hand, by the calendar): that recording is left alone (found in
    // review: the call's start ran into the calendar's, which applied the call's preset half way through it)
    if (isRecording() || _recStarting || _quickRecBusy) return;
    const s = (state.system && state.system.settings) || {};
    state.callRecording = ev.app;
    showToast(t('callRecordStarted').replace('{app}', () => ev.name || ev.app));
    try {
      state.recByMode = true;  // the work mode's screen, without the screen picker
      await quickRecord(s.call_preset || defaultRecordPresetId());
    } catch (e) {
      showToast(`${t('callRecordFailed')}: ${mediaErrorText(e)}`);
    }
    // The recording starts asynchronously: wait for it before deciding it did not start
    state.recByMode = false;
    for (let i = 0; i < 40 && !isRecording(); i++) await new Promise(r => setTimeout(r, 250));
    if (!isRecording()) state.callRecording = null;
    else autoRecordNotice(true, 'call', ev.name || ev.app);
  } else if (ev.state === 'ended' && state.callRecording) {
    if (isRecording()) state.recCallApp = state.callRecording;  // the recording saved next was this call (app/calendar_match.py)
    state.callRecording = null;
    if (!isRecording()) return;
    showToast(t('callRecordEnded').replace('{app}', () => ev.name || ev.app));
    autoRecordNotice(false, 'call', ev.name || ev.app);
    stopAndTranscribeRecording();
  }
}

// --- Following the Teams meeting while recording (app/meeting_watch.py): going into another meeting
// starts a new recording (the one before is saved and transcribed), the meeting's window closed for
// MEETING_GONE_MS stops it. Teams keeps the microphone from one meeting to the next: the call watcher
// saw one long call and the first recording went on through the second meeting ---
const MEETING_SWITCH_MS = 8000;   // the new meeting's window has stayed this long: not a glance at it
const MEETING_GONE_MS = 30000;    // no meeting window this long: the meeting is over
const MEETING_ADOPT_MS = 15000;   // a recording follows the meeting whose window is there this soon after its start
const meetingFollow = { base: '', cand: '', candSince: 0, goneSince: 0, busy: false, since: 0, off: false };

function meetingFollowOn() {
  return String(((state.system && state.system.settings) || {}).meeting_follow || 'true') !== 'false';
}

async function meetingFollowTick() {
  const mf = meetingFollow;
  if (!isRecording()) {
    if (!mf.busy) Object.assign(mf, { base: '', cand: '', goneSince: 0, since: 0, off: false });
    return;
  }
  if (mf.busy || mf.off || !meetingFollowOn()) return;
  if (!mf.since) mf.since = Date.now();
  const st = await fetch('/api/teams/meeting').then(r => (r.ok ? r.json() : null)).catch(() => null);
  // Not sure it is a meeting (no UI Automation to look for its «Leave» button): nothing is done by itself
  if (!st || st.verified === false || !isRecording() || mf.busy) return;
  const title = String(st.title || '');
  const now = Date.now();
  if (!mf.base) {
    // Only a recording of a Teams meeting follows it: one started by the call, or with the meeting's window
    // open as it began. A recording of a meeting in the room or in another app is never stopped or cut
    // because a Teams call came and went meanwhile
    // a call of another app (Zoom) started it: a Teams window coming and going is not its meeting
    const byTeams = /teams/i.test(String(state.callRecording || ''));
    if (state.callRecording && !byTeams) { mf.off = true; return; }
    if (!title) {
      if (!byTeams && now - mf.since >= MEETING_ADOPT_MS) mf.off = true;
      return;
    }
    if (!byTeams && now - mf.since >= MEETING_ADOPT_MS) { mf.off = true; return; }
    mf.base = title;
    const input = document.getElementById('record-title-input');
    if (input && !input.value.trim()) input.value = title;  // named after the meeting
    reportRecordingState(true);  // a recording of the meeting now: the queue waits for its end
    studioHoldCaptionsForMeeting();
    return;
  }
  if (!title) {
    mf.cand = '';
    if (!mf.goneSince) mf.goneSince = now;
    else if (now - mf.goneSince >= MEETING_GONE_MS) {
      mf.busy = true;
      try {
        showToast(t('meetingEndedStop').replace('{name}', () => mf.base));
        autoRecordNotice(false, 'meeting', mf.base);
        state.recCallApp = state.callRecording || state.recCallApp;
        state.callRecording = null;
        // ended with its meeting, not by the user; Teams may still hold the microphone: not started again by the call
        if (typeof hmAutoRecEnded === 'function') hmAutoRecEnded(true);
        await stopAndTranscribeRecording();
      } finally {
        Object.assign(mf, { base: '', cand: '', goneSince: 0, busy: false, since: 0, off: false });
      }
    }
    return;
  }
  mf.goneSince = 0;
  if (title === mf.base) { mf.cand = ''; return; }
  if (title !== mf.cand) { mf.cand = title; mf.candSince = now; return; }
  if (now - mf.candSince < MEETING_SWITCH_MS) return;
  await meetingSwitchTo(title);
}

// A recording found to be of a meeting after its start: captions that started by themselves stop, as they would have
// been held at the start («Не мешать на встречах»); ones turned on by hand go on. The setting stays as it is
function studioHoldCaptionsForMeeting() {
  if (!liveCap.autoStarted || !captionsHeldAtStart(liveSettings(), true)) return;
  liveCap.autoStarted = false;
  stopLiveCaptions();
  document.getElementById('live-captions-toggle').checked = false;
  liveCap.autoOff = true;
  syncStudioCaptions();
}

async function meetingSwitchTo(title) {
  const mf = meetingFollow;
  mf.busy = true;
  const preset = state.recPresetId || defaultRecordPresetId();
  const byCall = state.callRecording;
  try {
    showToast(t('meetingSwitched').replace('{name}', () => title));
    // the calendar's meeting of the first recording is done: its end in the calendar must not stop the next one
    if (typeof hmAutoRecEnded === 'function') hmAutoRecEnded(true);
    await stopAndTranscribeRecording();
    for (let i = 0; i < 240 && isRecording(); i++) await new Promise(r => setTimeout(r, 250));
    if (isRecording()) return;
    await openRecordModal(preset);
    const input = document.getElementById('record-title-input');
    if (input) input.value = title;
    await startLiveRecording();
    for (let i = 0; i < 40 && !isRecording(); i++) await new Promise(r => setTimeout(r, 250));
    if (isRecording()) {
      state.callRecording = byCall;  // the call's end still stops it
      autoRecordNotice(true, 'meeting', title);
    }
  } catch (e) {
    showToast(`${t('callRecordFailed')}: ${mediaErrorText(e)}`);
  } finally {
    Object.assign(mf, { base: isRecording() ? title : '', cand: '', goneSince: 0, busy: false, since: Date.now(), off: false });
  }
}

document.addEventListener('DOMContentLoaded', () => { setInterval(meetingFollowTick, 3000); });

// --- Questions during a call: answered from the live captions so far ---
async function studioAsk() {
  const input = document.getElementById('studio-ask-input');
  const q = input.value.trim();
  if (!q || !liveCap.session) return;
  const box = document.getElementById('studio-ask-answer');
  const btn = document.getElementById('studio-ask-btn');
  btn.disabled = true;
  box.classList.remove('hidden');
  box.innerHTML = `<div class="text-apple-tertiary animate-pulse">${escapeHtml(t('libraryAskWorking'))}</div>`;
  try {
    const res = await fetch(`/api/live/${liveCap.session}/ask`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      // Lines of the sessions before a restart of the captions: the server has only the current one
      body: JSON.stringify({
        question: q, lang: state.uiLang === 'en' ? 'en' : 'ru', offset: liveCap.offset || 0,
        earlier: [...(liveCap.gone || []), ...liveCap.lines.values()].filter(ln => ln.id <= (liveCap.idBase || 0) && ln.text)
          .sort((a, b) => a.id - b.id).slice(-3000).map(ln => ({ at: ln.at || 0, text: ln.text })),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || t('errorGeneric'));
    box.innerHTML = `<div class="text-[11.5px] text-apple-tertiary mb-1">${escapeHtml(q)}</div>${sanitizedMarkdown(data.answer)}`;
    input.value = '';
  } catch (e) {
    box.innerHTML = `<div class="text-apple-amber">${escapeHtml(e.message)}</div>`;
  } finally {
    btn.disabled = false;
  }
}

function syncStudioAsk() {
  const el = document.getElementById('studio-ask');
  if (el) el.classList.toggle('hidden', !liveCap.session);
  document.getElementById('studio-notes')?.classList.toggle('hidden', !isRecording());
}

// --- My notes while recording: Enter starts a new line with the recording time ---
function studioNotesStamp() {
  const sec = _recStartTime ? Math.floor((Date.now() - _recStartTime) / 1000) : 0;
  return `[${formatTime(sec)}] `;
}

function studioNotesKey(e) {
  const ta = e.target;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    const pos = ta.selectionStart;
    const ins = (pos > 0 ? '\n' : '') + studioNotesStamp();
    ta.value = ta.value.slice(0, pos) + ins + ta.value.slice(ta.selectionEnd);
    ta.selectionStart = ta.selectionEnd = pos + ins.length;
    saveStudioNotesDraft();
  } else if (!ta.value && e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
    ta.value = studioNotesStamp();  // the first note gets its time too
  }
}

// The draft says whether it was typed during a recording: those notes go to the server every 10 s and its watchdog saves
// them with that recording if the window is closed; they are not put into the next recording too (found in a review:
// the notes of meeting A were saved and analysed again with meeting B)
function saveStudioNotesDraft() {
  const notes = document.getElementById('studio-notes-input').value;
  try { localStorage.setItem('verbaliox_studio_notes', JSON.stringify({ notes, recording: isRecording() })); } catch (e) {}
}

function studioNotesDraft() {
  let raw = null;
  try { raw = localStorage.getItem('verbaliox_studio_notes'); } catch (e) { return ''; }
  if (!raw) return '';
  try {
    const d = JSON.parse(raw);
    if (d && typeof d === 'object') return d.recording ? '' : String(d.notes || '');
  } catch (e) { /* a draft kept as plain text by an earlier version */ }
  return raw;
}

function takeStudioNotes() {
  const ta = document.getElementById('studio-notes-input');
  const v = ta ? ta.value : '';
  if (ta) ta.value = '';
  try { localStorage.removeItem('verbaliox_studio_notes'); } catch (e) {}
  return v;
}

async function quickRecord(presetId) {
  if (isRecording()) {
    switchAppView('studio');  // already recording: back to the studio
    return;
  }
  // busy from the first await: a start by the calendar or the red button meanwhile mixed its preset into this one
  // (found in a review: the window before startLiveRecording set _recStarting was open)
  if (recordingBusy()) return;
  _quickRecBusy = true;
  updateRecordButtonState();
  try {
    await openRecordModal(presetId || defaultRecordPresetId());
    await wmApplyScreen(!!state.recByMode);  // the work mode's screen (static/js/modes.js)
    await startLiveRecording();
  } finally {
    _quickRecBusy = false;
    updateRecordButtonState();
  }
}

// The recording controls live in the studio tab (they used to be a separate window)
async function openRecordModal(presetId) {
  switchAppView('studio');
  await prepareStudio(presetId);
}

let _studioPrepared = false;

async function prepareStudio(presetId) {
  if (isRecording()) { renderStudioState(); return; }
  await initLiveCaptionControls();
  await populateAudioInputDevices();
  if (!_studioPrepared) {
    try { document.getElementById('record-video-select').value = localStorage.getItem('verbaliox_record_video') || ''; } catch (e) {}
    if (!document.getElementById('record-video-select').value) document.getElementById('record-video-select').value = '';
    loadScreenWindows().then(syncRecordWindowSelect);
  }
  if (!_studioPrepared || presetId) applyRecordPreset(presetId || state.recPresetId || defaultRecordPresetId());
  else renderRecordPresetSelect(state.recPresetId || defaultRecordPresetId());
  renderRecordSaveHint();

  const titleInput = document.getElementById('record-title-input');
  if (!titleInput.value.trim()) {
    const now = new Date();  // 24-hour HH-MM in any language: the title becomes a file name
    const nowStr = `${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
    titleInput.value = `${t('recordDefaultTitle')} ${nowStr}`;
  }
  document.getElementById('record-timer-display').textContent = '00:00';
  document.getElementById('record-level-bar').style.width = '2%';
  document.getElementById('record-db-display').textContent = '-60 dB';
  document.getElementById('record-signal-dot').classList.remove('on');
  _studioPrepared = true;
  renderStudioState();
  nextFrame(() => drawIdleSoundCloudBars('record-waveform-canvas'));
  loadUpcomingMeetings();
  studioRenderDisk();
  studioFillAuto();
}

// --- The next meetings of the user's calendar (app/calendar_ics.py), shown while the studio is idle ---
let _upcoming = [];

async function loadUpcomingMeetings() {
  const st = await fetch('/api/calendar/upcoming').then(r => r.json()).catch(() => null);
  _upcoming = st && st.configured ? st.events || [] : [];
  renderUpcomingMeetings();
}

function renderUpcomingMeetings() {
  const box = document.getElementById('studio-upcoming');
  if (!box) return;
  // the card «Встреча» of the studio: the meetings of the calendar, one click takes the title
  const show = _upcoming.length && !isRecording();
  box.classList.toggle('hidden', !show);
  if (!show) { renderStudioPeople(); return; }
  const now = new Date();
  const today = now.toDateString();
  const loc = state.uiLang === 'en' ? 'en-GB' : 'ru-RU';
  const title = (document.getElementById('record-title-input')?.value || '').trim();
  const rows = _upcoming.slice(0, 5).map((e, i) => {
    const start = new Date(e.start), end = new Date(e.end);
    const time = `${start.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' })}–${end.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' })}`;
    const day = start.toDateString() === today ? '' : `${start.toLocaleDateString(loc, { weekday: 'short', day: 'numeric', month: 'short' })} · `;
    const live = start <= now && now < end;
    const on = !!e.title && e.title === title;
    const people = e.attendees.length ? `${escapeHtml(sortNames(e.attendees).slice(0, 4).join(', '))}${e.attendees.length > 4 ? ` +${e.attendees.length - 4}` : ''}` : '';
    const brief = e.series_id || e.person
      ? `<button data-click="upcomingBrief" data-click-args='[${i}]' class="st-link" title="${escapeHtml(t('tipUpcomingBrief'))}">${escapeHtml(t('briefBtn'))}</button>` : '';
    return `<div class="st-meet ${on ? 'is-on' : ''} ${live ? 'is-live' : ''}">
      <button data-click="upcomingUseTitle" data-click-args='[${i}]' class="st-meet-main" title="${escapeHtml(t('tipUpcomingTitle'))}">
        <span class="st-meet-time">${escapeHtml(day + time)}${live ? ` · ${escapeHtml(t('rdSasNow'))}` : ''}</span>
        <span class="st-meet-title">${escapeHtml(e.title || '—')}</span>
        ${people ? `<span class="st-meet-people">${people}</span>` : ''}
      </button>${brief}
    </div>`;
  }).join('');
  box.innerHTML = `<div class="st-sub-title mt-1">${escapeHtml(t('upcomingTitle'))}</div>${rows}`;
  renderStudioPeople();
}

// --- Who is at the meeting: the people of the calendar meeting (the one picked by its title, or the
// one going on), how many (for splitting by voices) and «Сейчас говорит» while recording: a click on
// a name marks the moment, and after transcription the voice heard then gets the name ---
const stPeople = { names: [], marks: [], count: 0, manual: false, eventKey: '' };

function stPeopleEvent() {
  const title = (document.getElementById('record-title-input')?.value || '').trim();
  const now = new Date();
  return _upcoming.find(e => title && e.title === title)
    || _upcoming.find(e => new Date(e.start) - 10 * 60e3 <= now && now < new Date(e.end)) || null;
}

function stPeopleSync() {
  const ev = stPeopleEvent();
  const key = ev ? `${ev.title}|${ev.start}` : '';
  if (key === stPeople.eventKey) return;
  stPeople.eventKey = key;
  const invited = ((ev && ev.attendees) || []).map(a => String(a).replace(/<[^>]*>/g, '').trim()).filter(Boolean);
  const own = stPeople.names.filter(n => !invited.includes(n) && stPeople.marks.some(m => m.name === n));
  stPeople.names = [...new Set([...invited, ...own])].slice(0, 20);
  if (!stPeople.manual) stPeople.count = invited.length > 1 ? Math.min(invited.length, 10) : 0;
}

function stTeamsLine() {
  const st = stPeople.teams;
  if (!isRecording() || !st) return t('teamsIdle');
  if (st.state === 'reading') return t('teamsReading').replace('{n}', () => st.lines || 0).replace('{p}', () => (st.names || []).length);
  return t(`teams_${st.state}`) || t('teamsIdle');
}

function renderStudioPeople() {
  const box = document.getElementById('studio-people');
  if (!box) return;
  stPeopleSync();
  const rec = isRecording();
  // the marks of each person: the clicks here and the caption lines read from Teams
  const counts = { ...((stPeople.teams && stPeople.teams.counts) || {}) };
  stPeople.marks.forEach(m => { counts[m.name] = (counts[m.name] || 0) + 1; });
  const options = [`<option value="0">${escapeHtml(t('stPeopleAuto'))}</option>`,
    ...Array.from({ length: 10 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`)].join('');
  const html = `<div class="st-people-head"><span class="st-sub-title" title="${escapeHtml(t('stPeopleHint'))}">${escapeHtml(t('stPeopleTitle'))}</span>
      <label class="st-people-count">${escapeHtml(t('stPeopleCount'))}
        <select class="st-field" data-change="stPeopleSetCount" data-change-args='[{"$": "value"}]' title="${escapeHtml(t('tipStPeopleCount'))}">${options}</select></label></div>
    <div class="st-people-chips">${sortNames(stPeople.names.map((n, i) => ({ n, i })), 'n').map(({ n, i }) => `<button type="button" class="lt-chip st-person${counts[n] ? ' is-marked' : ''}"
        ${rec ? '' : 'disabled'} data-click="stPeopleMark" data-click-args='[${i}]'
        title="${escapeHtml(rec ? t('tipStPersonMark') : t('tipStPersonIdle'))}">${escapeHtml(n)}${counts[n] ? `<span class="st-person-n">${counts[n]}</span>` : ''}</button>`).join('')}
      <button type="button" class="lt-chip st-person-add" data-click="stPeopleAdd">${VX_PLUS}${escapeHtml(t('stPeopleAdd'))}</button></div>
    ${rec ? `<p class="st-people-hint">${escapeHtml(t('stPeopleHintRec'))}</p>` : ''}
    ${stTeamsOn() ? `<p class="st-people-teams">${escapeHtml(stTeamsLine())}
      <button type="button" class="st-link" data-click="showTeamsHelp">${escapeHtml(t('teamsHelpLink'))}</button></p>` : ''}`;
  renderStudioRail();
  // Drawn again only when something changed: the captions call this every second, and a list being
  // opened (how many) closed under the pointer
  if (box._html === html) return;
  box._html = html;
  box.innerHTML = html;
  box.querySelector('select').value = String(stPeople.count);
}

// Who speaks, read from the Teams captions while recording (Settings → Recording, app/teams_captions.py):
// its names join the participants, its marks go with the recording on the server
let _stTeamsTimer = null;

function stTeamsOn() {
  return String(((state.system && state.system.settings) || {}).teams_captions) === 'true';
}

async function stTeamsStart() {
  clearInterval(_stTeamsTimer);
  stPeople.teams = null;
  if (!stTeamsOn()) return;
  await fetch('/api/teams/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ started_at: _recStartTime / 1000, names: stPeople.names }),
  }).catch(() => null);
  _stTeamsTimer = setInterval(stTeamsPoll, 4000);
}

async function stTeamsPoll() {
  if (!isRecording()) { clearInterval(_stTeamsTimer); return; }
  const st = await fetch('/api/teams/status').then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!st) return;
  stPeople.teams = st;
  for (const n of st.names || []) if (!stPeople.names.includes(n)) stPeople.names.push(n);
  // more people speak in the captions than counted: the count follows (unless chosen by hand)
  const speaking = (st.names || []).length;
  if (!stPeople.manual && speaking > stPeople.count && speaking >= 2) stPeople.count = Math.min(speaking, 10);
  renderStudioPeople();
  if (capView.rows.size) syncStudioCaptions();  // the names of lines said before these captions came
}

function stTeamsStop() {
  clearInterval(_stTeamsTimer);
  if (stTeamsOn()) fetch('/api/teams/stop', { method: 'POST' }).catch(() => {});
}

// «Проверить» in Settings → Recording: what is seen in Teams right now, without a recording
async function teamsCheck() {
  const btn = document.getElementById('teams-check-btn');
  if (btn) { btn.disabled = true; btn.textContent = t('teamsChecking'); }
  try {
    const res = await fetch('/api/teams/check', { method: 'POST' });
    const st = await res.json().catch(() => ({}));
    if (!res.ok) { showError(st.detail); return; }
    let text = t(`teamsCheck_${st.state}`) || t('teamsCheck_error');
    if (st.state === 'reading' && st.sample && st.sample.length) {
      text += '\n\n' + st.sample.map(l => `${l.name}: ${l.text}`).join('\n');
    }
    if (st.error) text += `\n\n${serverText(st.error)}`;
    confirmDialog(t('teamsCheckTitle'), text, t('gotIt'), false, { single: true });
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('teamsCheck'); }
  }
}

// How to turn on the live captions in Teams (docs/teams-captions.md), in the app
function showTeamsHelp() {
  confirmDialog(t('teamsHelpTitle'), t('teamsHelpText'), t('gotIt'), false, { single: true });
}

function stPeopleSetCount(v) {
  stPeople.count = Number(v) || 0;
  stPeople.manual = true;
  renderStudioRail();
}

async function stPeopleAdd() {
  const name = (await askText(t('stPeopleAddAsk'), '', { title: t('stPeopleTitle') }) || '').trim();
  if (!name) return;
  if (!stPeople.names.includes(name)) stPeople.names.push(name);
  renderStudioPeople();
}

function stPeopleMark(i) {
  const name = stPeople.names[i];
  if (!name || !isRecording() || !_recStartTime) return;
  const at = Math.max(0, (Date.now() - _recStartTime) / 1000);
  stPeople.marks.push({ at, name });
  renderStudioPeople();
  showToast(t('stPeopleMarked').replace('{name}', () => name).replace('{time}', () => formatTime(Math.floor(at))));
}

function upcomingUseTitle(i) {
  const e = _upcoming[i];
  if (!e) return;
  document.getElementById('record-title-input').value = e.title || '';
  renderUpcomingMeetings();
  showToast(t('upcomingTitleSet'));
}

function upcomingBrief(i) {
  const e = _upcoming[i];
  if (!e) return;
  state.askScope = e.series_id ? { type: 'series', id: e.series_id } : { type: 'person', name: e.person };
  switchAppView('ask');
  if (typeof renderAskScope === 'function') renderAskScope();
  makeBrief();
}

function saveRecordVideoPref() {
  try { localStorage.setItem('verbaliox_record_video', document.getElementById('record-video-select').value); } catch (e) {}
  syncRecordWindowSelect();
  renderStudioState();
}

// «Папка записей…» of the panel «Встреча»: the folder itself in its tooltip, changed in Settings → Recording
function renderRecordSaveHint() {
  const dir = state.system && state.system.paths && state.system.paths.recordings;
  const link = document.getElementById('st-folder-link');
  if (link) link.title = dir ? t('recordSaveHint').replace('{dir}', () => dir) : '';
}

// --- Live captions while recording ---
// The same mixed stream that is recorded is tapped by an AudioWorklet, resampled to 16 kHz mono
// 16-bit PCM and posted every LIVE_SEND_MS (each block of the worklet, about 0.25 s): the draft line then follows
// the speech within a fraction of a second. One post at a time; each answer carries new final lines, their
// translations and the current draft line.
const LIVE_SEND_MS = 250;
const liveCap = { session: null, node: null, pcm: [], pcmLen: 0, inFlight: false, timer: null, lines: new Map(), partial: '', lastId: 0 };

function liveCaptionPrefs() {
  try { return JSON.parse(localStorage.getItem('verbaliox_live_captions') || '{}'); } catch (e) { return {}; }
}

// The studio's choices are settings kept on the server (localStorage is per port, see syncUiPrefsFromServer):
// «Субтитры» is «Включать субтитры при начале записи», the caption model is «Модель субтитров», the translation
// model is the one of «Качество» or «Быстро» in «Модели перевода»; the language and the mode are live_translate_to
// and live_speed. Settings shows the same values
function liveSettings() {
  return (state.system && state.system.settings) || {};
}

function studioTrSettingKey(speed) {
  return speed === 'fast' ? 'live_translate_model_fast' : 'live_translate_model_quality';
}

function studioCapChoice() {
  return (liveCap.session ? liveCap.captionChoice : (liveSettings().live_whisper_model || state.liveModelSetting)) || 'auto';
}

function studioTrChoice() {
  return (liveCap.session ? liveCap.translateChoice : liveSettings()[studioTrSettingKey(studio.speed)]) || '';
}

const STUDIO_SETTING_CONTROLS = {
  live_captions_auto: 'set-live-captions-auto', live_whisper_model: 'set-live-model',
  live_translate_model_quality: 'set-live-tr-quality', live_translate_model_fast: 'set-live-tr-fast',
};

// A choice of the studio saved as its setting (`post`: by the page; else the captions' session saved it), and
// shown by the control of the Settings window
function studioKeepSetting(key, value, post = true) {
  if (post) saveUiSetting(key, value);
  else if (state.system && state.system.settings) state.system.settings[key] = value;
  if (key === 'live_whisper_model') state.liveModelSetting = value;
  const el = document.getElementById(STUDIO_SETTING_CONTROLS[key] || '');
  if (!el) return;
  if (el.type === 'checkbox') el.checked = value === 'true';
  else if ([...el.options].some(o => o.value === value)) el.value = value;
}

// The settings arrived or were changed in Settings: the studio shows them (not while recording: the switch is the
// recording's then). An earlier version kept the language and the mode in localStorage only: taken once
function studioPrefsFromSettings() {
  const s = liveSettings();
  if (!state.system || isRecording()) return;
  if (s.live_speed === 'quality' || s.live_speed === 'fast') studio.speed = s.live_speed;
  else saveUiSetting('live_speed', studio.speed);
  const sel = document.getElementById('live-translate-select');
  if (s.live_translate_to === undefined) {
    const old = liveCaptionPrefs().translate;
    if (old) saveUiSetting('live_translate_to', old);
  } else if (sel && sel.options.length && sel.value !== s.live_translate_to && [...sel.options].some(o => o.value === s.live_translate_to)) {
    sel.value = s.live_translate_to;
    studio.lastTarget = sel.value || null;
  }
  const box = document.getElementById('live-captions-toggle');
  if (box) box.checked = s.live_captions_auto === 'true';
  if (document.getElementById('studio-speed-quality')) renderStudioControls();
}

// The model pickers above the captions: "Auto · <model in use>" and the downloaded models, then the ones not
// downloaded in a group of their own (`toGet`: [value, label])
function fillModelSelect(sel, options, value, toGet = []) {
  const opt = ([v, label]) => `<option value="${escapeHtml(v)}">${escapeHtml(label)}</option>`;
  const html = options.map(opt).join('')
    + (toGet.length ? `<optgroup label="${escapeHtml(t('capDlGroup'))}">${toGet.map(opt).join('')}</optgroup>` : '');
  if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
  if (document.activeElement !== sel) sel.value = [...options, ...toGet].some(o => o[0] === value) ? value : options[0][0];
}

// The Ollama models the translation can use, and the ones «Качество» and «Быстро» take (asked once)
function studioLoadLlmModels() {
  if (studio.llmModels) return;
  studio.llmModels = [];
  fetch('/api/live/models').then(r => r.json()).then(d => {
    studio.llmModels = d.installed || [];
    studio.llmChoices = d.auto || {};  // what «Авто» takes for each mode
    syncStudioCaptions();
  }).catch(() => {});
}

// The caption model the captions use, or would use when they start: the one chosen, or the one «Авто» takes
// (the same rule as app/live.py caption_onnx_model and caption_model). '' when it cannot be told
function studioCapModelId() {
  const cat = state.whisperCatalog || [];
  if (liveCap.session && liveCap.captionModel) {
    const m = cat.find(x => x.name === liveCap.captionModel || formatModelName(x.id) === liveCap.captionModel);
    if (m) return m.id;
  }
  const installed = id => cat.some(x => x.id === id && x.installed);
  const onnx = cat.filter(x => x.engine === 'onnx');
  const isOnnx = id => onnx.some(x => x.id === id);
  const lang = studio.speech && studio.speech !== 'auto' ? studio.speech.slice(0, 2) : '';
  const fits = x => !!x && x.installed && (!lang || (x.languages || []).includes(lang));
  const chosen = studioCapChoice();
  if (isOnnx(chosen) && fits(onnx.find(x => x.id === chosen))) return chosen;
  if (chosen === 'auto') {
    const m = (lang === 'ru' ? ['gigaam-v4', 'parakeet-v3'] : ['parakeet-v3']).map(id => onnx.find(x => x.id === id)).find(fits);
    if (m) return m.id;
  }
  if (!cat.length) return '';
  let main = (((state.system || {}).models || {}).active_whisper) || 'large-v3-turbo';
  if (isOnnx(main)) main = ['large-v3-turbo', 'large-v3'].find(installed) || 'large-v3-turbo';
  const whisper = isOnnx(chosen) ? 'auto' : chosen;
  if (whisper !== 'auto') return installed(whisper) ? whisper : main;
  return installed('large-v3-turbo') ? 'large-v3-turbo' : main;
}

// The translation model: the one chosen, the one at work, or the one «Качество / Скорость» takes
function studioTrModelId() {
  const choice = studioTrChoice();
  if (choice) return choice;
  const llm = studio.llmModels || [];
  if (liveCap.session && liveCap.translateModel) {
    const m = llm.find(x => formatModelName(x) === liveCap.translateModel);
    if (m) return m;
  }
  const ch = studio.llmChoices || {};
  return (studio.speed === 'fast' && ch.fast) || ch.quality || '';
}

// «1.5 GB», «900 MB» of a catalog → gigabytes; null for anything else («Локальная»)
function studioSizeGb(text) {
  const m = /([\d.,]+)\s*(GB|MB)/i.exec(String(text || ''));
  if (!m) return null;
  const n = parseFloat(m[1].replace(',', '.'));
  return Number.isFinite(n) ? (/MB/i.test(m[2]) ? n / 1024 : n) : null;
}

// What a caption model takes and where: {gb, where ('gpu' | 'cpu'), state ('loaded' | 'ready' | 'missing')}.
// The size is the one /api/vram measured for a loaded Ollama model, else the catalog's; unknown stays null
function studioModelInfo(kind, id) {
  if (!id) return null;
  const chips = (vram.data && vram.data.chips) || [];
  const gpu = !!(vram.data && vram.data.gpu);
  if (kind === 'cap') {
    const item = (state.whisperCatalog || []).find(x => x.id === id);
    if (item && item.engine === 'onnx') {
      // the captions run GigaAM / Parakeet on the processor (app/live.py caption_onnx_model)
      const chip = chips.find(c => c.kind === 'onnx' && c.name === id);
      return { gb: item.size_mb ? item.size_mb / 1024 : null, where: 'cpu',
        state: chip && chip.loaded ? 'loaded' : item.installed ? 'ready' : 'missing' };
    }
    const chip = chips.find(c => c.kind === 'live' && c.name === id && c.loaded);
    const onGpu = gpu && ((state.system && state.system.settings && state.system.settings.device) || 'cuda') === 'cuda';
    return { gb: item ? studioSizeGb(item.size) : null, where: chip && chip.where ? chip.where : onGpu ? 'gpu' : 'cpu',
      state: chip ? 'loaded' : item && item.installed ? 'ready' : 'missing' };
  }
  const chip = chips.find(c => c.kind === 'ollama' && c.name === id);
  const ollama = state.lastOllama || (state.system || {}).ollama || {};
  // the analysis models and the translators (Hy-MT3) have their sizes in the catalogs
  const cat = [...(ollama.catalog || []), ...(ollama.translate_catalog || [])].find(x => x.id === id || x.installed_as === id);
  const loaded = !!(chip && chip.loaded);
  return { gb: loaded && chip.size_gb ? Number(chip.size_gb) : (cat ? studioSizeGb(cat.size) : null),
    where: chip && chip.where ? chip.where : gpu ? 'gpu' : 'cpu',
    state: loaded ? 'loaded' : (studio.llmModels || []).includes(id) || (chip && !chip.loaded) ? 'ready' : 'missing' };
}

// The models of the captions now: the recognition one, and the translation one while translating
function studioCapModels() {
  const target = document.getElementById('live-translate-select').value;
  const out = [{ kind: 'cap', id: studioCapModelId() }];
  if (target) out.push({ kind: 'tr', id: studioTrModelId() });
  return out.map(m => ({ ...m, info: studioModelInfo(m.kind, m.id) }));
}

function studioGb(x) {
  return `${(Math.round(Number(x || 0) * 10) / 10).toLocaleString(state.uiLang === 'en' ? 'en-GB' : 'ru-RU')} ${t('unitGB')}`;
}

// The chip of the models: the memory the captions' models take (all of them known, else «—»), and its popover
function renderStudioModels(target) {
  const on = document.getElementById('live-captions-toggle').checked;
  const models = studioCapModels();
  const known = models.every(m => m.info && m.info.gb != null);
  const pillText = on && known ? studioGb(models.reduce((s, m) => s + m.info.gb, 0)) : '—';
  if (target) studioLoadLlmModels();
  const pill = document.getElementById('st-models-gb');
  if (pill.textContent !== pillText) pill.textContent = pillText;
  studioRenderNeed(target);
  const pop = document.getElementById('st-models-pop');
  if (pop.classList.contains('hidden')) return;
  const auto = t('liveAutoShort');
  const capSel = document.getElementById('studio-cap-model');
  const capId = models[0].id;
  const capChoice = studioCapChoice();
  // a model not downloaded chosen here: its download takes the row (capDlChoose, settings.js)
  const capPending = capDlPending('live_whisper_model');
  fillModelSelect(capSel, [
    ['auto', capChoice === 'auto' && capId ? `${auto} · ${formatModelName(capId)}` : auto],
    ...(state.onnxInstalled || []).map(id => [id, formatModelName(id)]),
    ...(state.whisperInstalled || []).map(id => [id, formatModelName(id)]),
  ], capPending ? CAP_DL + capPending.id : capChoice, capDownloadables().map(m => [CAP_DL + m.id, capDlLabel(m)]));
  // chosen before the captions start too: saved, they start with it
  const row = (kind, m, pending) => {
    const info = m && m.info;
    const gb = document.getElementById(`st-${kind}-model-gb`);
    // downloading: the size of the model coming and its percent in the state slot
    const dlItem = pending && capDlItem(pending.kind, pending.id);
    const dlGb = dlItem ? studioSizeGb(dlItem.size) ?? (dlItem.size_mb ? dlItem.size_mb / 1024 : null) : null;
    const gbLabel = pending ? (dlGb != null ? studioGb(dlGb) : '')
      : info && info.gb != null ? studioGb(info.gb) + (info.where === 'cpu' ? ` · ${t('stModelRam')}` : '') : '';
    if (gb.textContent !== gbLabel) gb.textContent = gbLabel;
    gb.title = !pending && info && info.gb != null && info.where === 'cpu' ? t('tipStModelRam') : '';
    const st = document.getElementById(`st-${kind}-model-state`);
    const s = pending ? 'dl' : info && m.id ? info.state : '';
    const label = pending ? `${capDlPct(pending)}%`
      : s ? t({ loaded: 'stModelInMemory', ready: 'stModelWillLoad', missing: 'stModelNotDownloaded' }[s]) : '';
    if (st.textContent !== label) st.textContent = label;
    st.className = `st-mstate${s ? ` is-${s}` : ''}`;
    st.title = pending ? t('stModelDownloading') : '';
  };
  row('cap', models[0], capPending);
  document.getElementById('studio-tr-model-wrap').classList.toggle('hidden', !target);
  document.getElementById('st-speed-row').classList.toggle('hidden', !target);
  if (target) {
    const trSel = document.getElementById('studio-tr-model');
    const trChoice = studioTrChoice();
    const trId = models[1] && models[1].id;
    const trPending = capDlPending(studioTrSettingKey(studio.speed));
    fillModelSelect(trSel, [
      ['', !trChoice && trId ? `${auto} · ${formatModelName(trId)}` : auto],
      ...(studio.llmModels || []).map(m => [m, formatModelName(m)]),
    ], trPending ? CAP_DL + trPending.id : trChoice, trDownloadables(studio.llmModels || []).map(m => [CAP_DL + m.id, capDlLabel(m)]));
    row('tr', models[1], trPending);
  }
  studioRenderTrOffer(target);
  // the video memory once the models not loaded yet are in it, when there is a video card
  const gpu = vram.data && vram.data.gpu;
  const lines = [];
  if (gpu && known) {
    const add = models.reduce((s, m) => s + (m.info.where === 'gpu' && m.info.state !== 'loaded' ? m.info.gb : 0), 0);
    lines.push(t('stModelsVram').replace('{used}', () => studioGb(Math.min(gpu.total_gb, Number(gpu.used_gb || 0) + add)).replace(` ${t('unitGB')}`, ''))
      .replace('{total}', () => studioGb(gpu.total_gb)));
  }
  if (!liveCap.session) lines.push(t('stModelsSaved'));  // chosen before the captions start: kept for them
  const note = document.getElementById('st-models-note');
  const text = lines.join('\n');
  if (note.textContent !== text) note.textContent = text;
}

// Is an Ollama model among the ones the captions can use now (any tag, the 1.8B under either name)
function studioLlmInstalled(id) {
  const name = formatModelName(id);
  return (studio.llmModels || []).some(m => formatModelName(m) === name);
}

// The model a mode of the translation is meant to run (app/live_translate.choose_models): «Быстро» — Hy-MT3 1.8B,
// «Качество» — the translator for this computer (recommendedTranslateModel: the 7B on a card from 9.5 GB, else the
// 1.8B). Its catalog entry while it is not downloaded and the mode takes «Авто» (or a chosen model that is not
// installed); null when the mode has its model, or chose another installed one
function studioTrNeed(speed = studio.speed) {
  if (typeof recommendedTranslateModel !== 'function') return null;
  const ollama = state.lastOllama || (state.system || {}).ollama || {};
  const id = speed === 'fast' ? TR_FAST_MODEL : (recommendedTranslateModel(ollama) || {}).id;
  const item = (ollama.translate_catalog || []).find(m => m.id === id);
  if (!item || item.installed || studioLlmInstalled(item.id)) return null;
  const choice = speed === studio.speed ? studioTrChoice() : (liveSettings()[studioTrSettingKey(speed)] || '');
  if (choice && studioLlmInstalled(choice)) return null;
  return item;
}

// The words of the notice: «Для режима «Быстро» нужна модель Hy-MT3 1.8B»; when «Быстро» has no small model at all and
// takes the model of «Качество»: «Режим «Быстро» использует Hy-MT3 7B: модель Hy-MT3 1.8B не скачана». `used`: the model
// the mode runs now (its display name), '' when not known
// (`always`: the second form whenever `used` is known, for the notice of running captions)
function studioTrNeedText(need, speed = studio.speed, used = '', always = false) {
  const mode = t(speed === 'fast' ? 'studioSpeedFast' : 'studioSpeedQuality');
  const fallback = !!used && (always || (speed === 'fast' && !studioLlmInstalled('gemma4:e2b')));
  return t(fallback ? 'stTrNeedFallback' : 'stTrNeed').replace('{mode}', () => mode)
    .replace('{name}', () => formatModelName(need.id)).replace('{used}', () => used);
}

// The model the mode runs now, by name: the session's, else the one «Авто» takes for the mode
function studioTrUsedName(speed = studio.speed) {
  if (liveCap.session && liveCap.translateModel) return liveCap.translateModel;
  const ch = studio.llmChoices || {};
  const id = speed === 'fast' ? ch.fast : ch.quality;
  return id ? formatModelName(id) : '';
}

// The mode's model missing, while the captions translate: an orange «!» on the chip of the models (seen with the
// popover closed, named in its tooltip), the line in the popover with «Скачать», a callout under the chip until ✕,
// «Скачать» or the download (✕: not again for that mode in this run), and once per mode and run a notice when the
// captions translate without it
const studioNeedSeen = { dismissed: {}, toasted: {} };
function studioRenderNeed(target) {
  const need = target ? studioTrNeed() : null;
  const pill = document.getElementById('st-models-pill');
  const badge = document.getElementById('st-models-need');
  badge.classList.toggle('hidden', !need);
  pill.classList.toggle('has-need', !!need);
  const tip = need ? t('tipStModelsNeed').replace('{name}', () => formatModelName(need.id)) : t('tipStModelsPill');
  if (pill.title !== tip) { pill.title = tip; pill.setAttribute('aria-label', tip); }
  const pull = state.ollamaPullState || {};
  const pulling = !!need && !!pull.active && pull.model === need.id;
  const hint = document.getElementById('st-need-hint');
  const popOpen = !document.getElementById('st-models-pop').classList.contains('hidden')
    || !document.getElementById('st-cap-more').classList.contains('hidden');
  const showHint = !!need && !pulling && !studioNeedSeen.dismissed[studio.speed] && !popOpen;
  hint.classList.toggle('hidden', !showHint);
  if (showHint) {
    const text = `${studioTrNeedText(need, studio.speed, studioTrUsedName())} (${uiSizeText(need.size)})`;
    const el = document.getElementById('st-need-hint-text');
    if (el.textContent !== text) el.textContent = text;
    studioPlaceNeedHint();
  }
  // the notice: the captions translate now in a mode without its model
  if (need && !pulling && liveCap.session && !studioNeedSeen.toasted[studio.speed] && liveCap.translateModel) {
    studioNeedSeen.toasted[studio.speed] = true;
    showToast(studioTrNeedText(need, studio.speed, liveCap.translateModel, true), { label: t('uiDownload'), onClick: () => studioPullNeed() }, 'warning');
  }
}

// The callout's arrow points at the chip; the callout stays inside the window (its right edge at the chip's, moved
// left when the window is narrow)
function studioPlaceNeedHint() {
  const hint = document.getElementById('st-need-hint');
  const pill = document.getElementById('st-models-pill');
  hint.style.right = '0px';
  const r = hint.getBoundingClientRect();
  const over = r.left < 8 ? 8 - r.left : 0;
  if (over) hint.style.right = `${-over}px`;
  const p = pill.getBoundingClientRect();
  const h = hint.getBoundingClientRect();
  hint.style.setProperty('--arrow-r', `${Math.max(16, Math.round(h.right - (p.left + p.width / 2)))}px`);
}

function studioNeedHintClose() {
  studioNeedSeen.dismissed[studio.speed] = true;
  document.getElementById('st-need-hint').classList.add('hidden');
}

// The line under the translation list while the mode's model is missing: what the mode needs (or uses instead), the
// model's size in the size column and «Скачать» in the state column, like the rows above
function studioRenderTrOffer(target) {
  const need = target ? studioTrNeed() : null;
  document.getElementById('st-tr-offer').classList.toggle('hidden', !need);
  if (!need) return;
  const text = studioTrNeedText(need, studio.speed, studioTrUsedName());
  const el = document.getElementById('st-tr-offer-text');
  if (el.textContent !== text) el.textContent = text;
  const gb = studioSizeGb(need.size);
  document.getElementById('st-tr-offer-gb').textContent = gb != null ? studioGb(gb) : '';
  const pull = state.ollamaPullState || {};
  const busy = !!pull.active;
  const btn = document.getElementById('st-tr-offer-btn');
  const label = busy && pull.model === need.id ? `${pull.progress || 1}%` : t('uiDownload');
  const lab = document.getElementById('st-tr-offer-btn-t');
  if (lab.textContent !== label) lab.textContent = label;
  btn.disabled = busy;  // one Ollama download at a time
}

// «Скачать» of the line, the callout and the notice: the mode's model is downloaded; «Авто» takes it when it is there
async function studioPullNeed() {
  const need = studioTrNeed();
  studioNeedSeen.dismissed[studio.speed] = true;
  document.getElementById('st-need-hint').classList.add('hidden');
  if (!need) return;
  const pull = state.ollamaPullState || {};
  if (pull.active) {
    if (pull.model !== need.id) showWarning(t('capDlBusy').replace('{name}', () => formatModelName(pull.model)));
    return;
  }
  await pullTranslateModel(need.id);
  studioPullProgress();
}
function studioPullTranslateModel() { return studioPullNeed(); }

// The percent of a download in the popover (the settings' download loops call it); a model chosen while not
// downloaded becomes the choice when it is there
function studioPullProgress() {
  if (capDl.pending.length) capDlTick();
  else renderStudioCapBar();
}

// A model downloaded into Ollama: the captions' list of translation models is asked again
function studioTranslateModelsChanged() {
  studio.llmModels = null;
  renderStudioCapBar();
}

// The chips of the captions follow the hidden switch and list: the recording, the ready-made settings and the
// economy mode set those
function renderStudioCapBar() {
  const box = document.getElementById('live-captions-toggle');
  const sel = document.getElementById('live-translate-select');
  if (!box || !sel) return;
  const on = box.checked;
  const capPill = document.getElementById('st-cap-pill');
  capPill.setAttribute('aria-checked', String(on));
  capPill.classList.toggle('is-on', on);
  // off: the chip is outlined and glows softly, so the captions are easy to find and turn on
  capPill.classList.toggle('is-call', !on);
  const opt = sel.selectedOptions[0];
  const label = opt ? opt.textContent : t('liveNoTranslation');
  const lab = document.getElementById('st-tr-pill-label');
  if (lab.textContent !== label) lab.textContent = label;
  const trPill = document.getElementById('st-tr-pill');
  trPill.classList.toggle('is-on', on && !!sel.value);
  trPill.classList.toggle('is-dim', !on);
  document.getElementById('st-models-pill').classList.toggle('is-dim', !on);
  renderStudioModels(sel.value);
  studioBasicSync();
}

// «Основное» (html[data-ui-level="basic"]) has no «Студия» button: the captions and their translation are a switch and a
// list in the recording's screen (#live-cap-sw, #live-tr-sel) and on «Сегодня» (#td-cap-sw, #td-tr-sel). They are the
// same hidden switch and list as the studio's chips: a click goes through studioCaptionsPill and studioConfigure (the
// setting, and the captions of a recording going on), and they show what those hold
function studioBasicSync() {
  const box = document.getElementById('live-captions-toggle');
  const sel = document.getElementById('live-translate-select');
  if (!box || !sel) return;
  for (const id of ['live-cap-sw', 'td-cap-sw']) {
    const b = document.getElementById(id);
    if (!b) continue;
    b.setAttribute('aria-checked', String(box.checked));
    b.classList.toggle('is-on', box.checked);
  }
  const html = sel.innerHTML;
  for (const id of ['live-tr-sel', 'td-tr-sel']) {
    const s = document.getElementById(id);
    if (!s) continue;
    if (s.dataset.html !== html) { s.innerHTML = html; s.dataset.html = html; }
    s.value = sel.value;
    s.classList.toggle('is-dim', !box.checked);
  }
}

// The languages are put in the list once, when the studio has not been opened yet (initLiveCaptionControls fills it there)
async function studioBasicFill() {
  const sel = document.getElementById('live-translate-select');
  if (sel && !sel.options.length && !liveCap.session) {
    fillTranslateSelect(await textLanguages(), liveSettings().live_translate_to || '');
    studio.lastTarget = sel.value || null;
  }
  studioBasicSync();
}

function studioBasicTranslate(value) {
  const sel = document.getElementById('live-translate-select');
  if (!sel || ![...sel.options].some(o => o.value === value)) return;
  sel.value = value;
  studioConfigure();
}

// «Субтитры»: the switch inside the chip turns the captions on or off
function studioCaptionsPill() {
  const box = document.getElementById('live-captions-toggle');
  box.checked = !box.checked;
  renderStudioCapBar();
  studioToggleCaptions(box.checked);
}

// The language chip: the app's menu with «Без перевода» first, then what the list of languages offers
function openStudioTranslateMenu(el) {
  const sel = document.getElementById('live-translate-select');
  const r = el.getBoundingClientRect();
  const items = [...sel.options].map(o => ({ label: o.textContent, on: o.value === sel.value,
    run: () => { sel.value = o.value; studioConfigure(); } }));
  if (items.length > 1) items.splice(1, 0, { sep: true });
  setTimeout(() => {
    openTextMenuAt(items, r.right, r.bottom + 6, { owner: el, right: true, maxWidth: 320, maxHeight: 420 });
    document.querySelector('#text-menu .tm-on')?.scrollIntoView({ block: 'nearest' });  // the language chosen now
  }, 0);
}

// The popovers of the models and of the gear: one at a time, closed by Esc, a second click or a click elsewhere
function studioPopToggle(popId, btnId) {
  const pop = document.getElementById(popId);
  const open = pop.classList.contains('hidden');
  closeStudioModelsPop();
  closeStudioCapMore();
  pop.classList.toggle('hidden', !open);
  document.getElementById(btnId).setAttribute('aria-expanded', String(open));
  studioNeedFollowPops();
  return open;
}

// The callout of a missing model hides while a popover of the captions is open, and comes back when it closes
function studioNeedFollowPops() {
  if (document.getElementById('st-need-hint')) studioRenderNeed(document.getElementById('live-translate-select')?.value);
}

function toggleStudioModelsPop() {
  if (studioPopToggle('st-models-pop', 'st-models-pill')) {
    renderStudioCapBar();
    if (typeof scheduleVramRefresh === 'function') scheduleVramRefresh(50);  // the memory of now
  }
}

function closeStudioModelsPop() {
  document.getElementById('st-models-pop')?.classList.add('hidden');
  document.getElementById('st-models-pill')?.setAttribute('aria-expanded', 'false');
  studioNeedFollowPops();
}

function toggleStudioCapMore() {
  studioPopToggle('st-cap-more', 'st-cap-more-btn');
}

function closeStudioCapMore() {
  document.getElementById('st-cap-more')?.classList.add('hidden');
  document.getElementById('st-cap-more-btn')?.setAttribute('aria-expanded', 'false');
  studioNeedFollowPops();
}

// A model not downloaded chosen in a list: asked, downloaded, and taken once it is there (capDlChoose); the list shows
// the choice it had until then (cancelled: that choice stays)
async function studioSetCaptionModel(value) {
  if (String(value || '').startsWith(CAP_DL)) {
    renderStudioCapBar();
    await capDlChoose('cap', value.slice(CAP_DL.length), 'live_whisper_model');
    renderStudioCapBar();
    return;
  }
  return studioSetModels({ caption_model: value });
}
async function studioSetTranslateModel(value) {
  if (String(value || '').startsWith(CAP_DL)) {
    renderStudioCapBar();
    await capDlChoose('tr', value.slice(CAP_DL.length), studioTrSettingKey(studio.speed));
    renderStudioCapBar();
    return;
  }
  return studioSetModels({ translate_model: value });
}

// The models chosen in the studio are the settings (Settings → «Модель субтитров», «Модели перевода» for the mode in
// use): saved for the next captions, and applied to the running ones by their session, which saves them too
async function studioSetModels(change) {
  const session = !!liveCap.session;
  if ('caption_model' in change) {
    change.caption_model = change.caption_model || 'auto';
    liveCap.captionChoice = change.caption_model;
    studioKeepSetting('live_whisper_model', change.caption_model, !session);
  }
  if ('translate_model' in change) {
    change.translate_model = change.translate_model || '';
    liveCap.translateChoice = change.translate_model;
    studioKeepSetting(studioTrSettingKey(studio.speed), change.translate_model, !session);
  }
  if (!session) { syncStudioCaptions(); return; }
  try {
    const res = await fetch(`/api/live/${liveCap.session}/config`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ translate_to: document.getElementById('live-translate-select').value || null, pair: quickLangs(), speed: studio.speed, ...change }),
    });
    if (!res.ok) showError((await res.json().catch(() => ({}))).detail);
  } catch (e) { console.error(e); }
  syncStudioCaptions();
}

function liveDraftOn() {
  return !!document.getElementById('live-draft-toggle')?.checked;
}

function liveDraftTrOn() {
  return !!document.getElementById('live-draft-tr-toggle')?.checked;
}

// The draft switches of this window; the language is the setting live_translate_to, kept here as its cache
function saveLiveCaptionPrefs() {
  const prefs = {
    translate: document.getElementById('live-translate-select').value,
    draft: document.getElementById('live-draft-toggle').checked,
    draftTr: document.getElementById('live-draft-tr-toggle').checked,
  };
  try { localStorage.setItem('verbaliox_live_captions', JSON.stringify(prefs)); } catch (e) {}
}

async function initLiveCaptionControls() {
  if (liveCap.session) return;
  const prefs = liveCaptionPrefs();
  const codes = await textLanguages();
  const s = liveSettings();
  fillTranslateSelect(codes, (s.live_translate_to !== undefined ? s.live_translate_to : prefs.translate) || '');
  studio.lastTarget = document.getElementById('live-translate-select').value || null;
  // Speech: Whisper language codes (no script variants)
  const speech = document.getElementById('studio-speech');
  speech.innerHTML = `<option value="auto">${escapeHtml(t('studioSpeechAuto'))}</option>` + textLangOptions(codes, true);
  speech.value = studio.speech;
  document.getElementById('live-captions-toggle').checked = s.live_captions_auto === 'true';
  // on unless turned off: the text and its translation follow the speech, not the end of the phrase
  document.getElementById('live-draft-toggle').checked = prefs.draft !== false;
  document.getElementById('live-draft-tr-toggle').checked = prefs.draftTr !== false;
  renderStudioControls();
}

// --- Quick translation languages: two buttons (right-click changes the language) and "auto",
// which translates each phrase into the other language of the two (Russian speech into English,
// English speech into Russian) ---
const QUICK_LANGS_DEFAULT = ['ru', 'en'];

function quickLangs() {
  try {
    const v = JSON.parse(localStorage.getItem('verbaliox_quick_langs') || 'null');
    if (Array.isArray(v) && v.length === 2 && v[0] !== v[1]) return v;
  } catch (e) {}
  return [...QUICK_LANGS_DEFAULT];
}

function autoPairLabel() {
  const [a, b] = quickLangs();
  return `${langCode(a)} ⇄ ${langCode(b)}`;
}

// The interface language changed: the language lists are written in it
function relabelStudioLanguages() {
  const tr = document.getElementById('live-translate-select');
  const speech = document.getElementById('studio-speech');
  if (!tr || !tr.options.length) return;
  const codes = _textLangs || TEXT_LANG_FALLBACK;
  fillTranslateSelect(codes, tr.value);
  const value = speech.value;
  speech.innerHTML = `<option value="auto">${escapeHtml(t('studioSpeechAuto'))}</option>` + textLangOptions(codes, true);
  speech.value = value;
  renderQuickLangs();
  renderStudioCapBar();
}

function fillTranslateSelect(codes, value) {
  const sel = document.getElementById('live-translate-select');
  sel.innerHTML = `<option value="">${escapeHtml(t('liveNoTranslation'))}</option>`
    + `<option value="auto">${escapeHtml(t('liveAutoPair').replace('{pair}', () => autoPairLabel()))}</option>`
    + textLangOptions(codes, false);
  sel.value = [...sel.options].some(o => o.value === value) ? value : '';
}

function renderQuickLangs() {
  const box = document.getElementById('studio-quick-langs');
  if (!box) return;
  const current = document.getElementById('live-translate-select').value;
  const [a, b] = quickLangs();
  const btn = (value, label, title, menuIndex) =>
    `<button data-click="setQuickTranslate" data-click-args='[${jsArg(value)}]' ${menuIndex != null ? `data-contextmenu="openQuickLangMenu" data-contextmenu-args='[{"$": "event"}, ${Number(menuIndex) || 0}]'` : ''}
      class="quick-lang ${current === value ? 'on' : ''}" title="${escapeHtml(title)}">${escapeHtml(label)}</button>`;
  const html = btn(a, langCode(a), t('tipQuickLang').replace('{lang}', () => langName(a)), 0)
    + btn(b, langCode(b), t('tipQuickLang').replace('{lang}', () => langName(b)), 1)
    + btn('auto', `⇄ ${t('liveAutoShort')}`, t('tipQuickAuto').replace('{a}', () => langName(a)).replace('{b}', () => langName(b)), null);
  // drawn on every caption update (renderStudioControls): written only when it changed
  if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
}

function setQuickTranslate(value) {
  const sel = document.getElementById('live-translate-select');
  sel.value = sel.value === value ? '' : value;  // a second click turns translation off
  studioConfigure();
}

function openQuickLangMenu(e, index) {
  e.preventDefault();
  e.stopPropagation();
  closeQuickLangMenu();
  const codes = (_textLangs || TEXT_LANG_FALLBACK).map(c => ({ c, n: langName(c) })).sort((x, y) => x.n.localeCompare(y.n));
  const langs = quickLangs();
  const menu = document.createElement('div');
  menu.id = 'quick-lang-menu';
  menu.className = 'fixed w-56 max-h-80 overflow-y-auto macos-menu z-50';
  menu.innerHTML = `<div class="px-2.5 py-1 text-[11px] text-apple-tertiary">${escapeHtml(t('quickLangPick'))}</div>`
    + codes.map(({ c, n }) => `<button class="macos-menu-item" data-code="${c}" ${langs.includes(c) && c !== langs[index] ? 'disabled style="opacity:.4"' : ''}>`
      + `<span>${escapeHtml(n)}</span><span class="text-[11px] opacity-80">${c === langs[index] ? '✓' : escapeHtml(langCode(c))}</span></button>`).join('');
  menu.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-code]');
    ev.stopPropagation();
    if (!b || b.disabled) return;
    setQuickLang(index, b.dataset.code);
    closeQuickLangMenu();
  });
  document.body.appendChild(menu);
  placeMenuAt(menu, e);
}

function closeQuickLangMenu() {
  document.getElementById('quick-lang-menu')?.remove();
}

function setQuickLang(index, code) {
  const langs = quickLangs();
  const old = langs[index];
  langs[index] = code;
  try { localStorage.setItem('verbaliox_quick_langs', JSON.stringify(langs)); } catch (e) {}
  const sel = document.getElementById('live-translate-select');
  const value = sel.value === old ? code : sel.value;
  fillTranslateSelect(_textLangs || TEXT_LANG_FALLBACK, value);
  studioConfigure();
}

document.addEventListener('click', closeQuickLangMenu);

function downsampleTo16k(input, rate) {
  if (rate === 16000) return input;
  const ratio = rate / 16000;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const a = Math.floor(i * ratio), b = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = a; j < b; j++) sum += input[j];
    out[i] = sum / Math.max(1, b - a);
  }
  return out;
}

async function startLiveCaptions(ctx, stream) {
  // Captions switched off and on again in the same recording keep the lines shown so far: the new
  // server session numbers its lines from 1, they go after the old ones (a new recording clears
  // liveCap.lines before it starts the captions)
  liveCap.idBase = Math.max(0, ...liveCap.lines.keys());
  // Where this session begins in the recording: the times of a session after a restart count from it
  liveCap.offset = liveCap.idBase && _recStartTime ? Math.max(0, (Date.now() - _recStartTime) / 1000) : 0;
  liveCap.partial = '';
  liveCap.partialTranslation = '';
  liveCap.lastId = 0;
  liveCap.pcm = [];
  liveCap.pcmLen = 0;
  liveCap.error = '';
  liveCap.starting = true;
  // A stop while this start waits (the captions switched off, the recording stopped) ends this run: what it
  // started after that is stopped at once (it left a server session, its worklet and its timer running: audit)
  const run = liveCap.run = (liveCap.run || 0) + 1;
  syncStudioCaptions();
  let session = null;
  try {
    const res = await fetch('/api/live/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lang: studio.speech || 'auto',
        translate_to: document.getElementById('live-translate-select').value || null,
        pair: quickLangs(),
        capture_id: _recCaptureId,
        speed: studio.speed,
        draft: liveDraftTrOn(),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || t('errorGeneric'));
    session = data.session;
  } catch (e) {
    if (run !== liveCap.run) return;  // stopped meanwhile: nothing to report
    throw e;
  } finally {
    if (run === liveCap.run) liveCap.starting = false;
  }
  if (run !== liveCap.run) { liveStopSession(session); return; }
  liveCap.session = session;
  await ctx.audioWorklet.addModule('/static/live-capture-worklet.js');
  if (run !== liveCap.run) return;  // stopped meanwhile: stopLiveCaptions has ended the session
  liveCap.node = new AudioWorkletNode(ctx, 'pcm-capture');
  ctx.createMediaStreamSource(stream).connect(liveCap.node);
  // The worklet must be pulled by the graph; a silent gain keeps it out of the speakers
  const mute = ctx.createGain();
  mute.gain.value = 0;
  liveCap.node.connect(mute).connect(ctx.destination);
  liveCap.node.port.onmessage = (e) => {
    const pcm = downsampleTo16k(e.data, ctx.sampleRate);
    liveCap.pcm.push(pcm);
    liveCap.pcmLen += pcm.length;
    // Sent from here too: with the window minimized the page's timers fire about once a minute, the
    // audio then reached the server in minute-long lumps and the captions came in batches. The audio
    // thread keeps its pace in the background
    // (a little under the block's length, so a block that comes early is not left for the next one)
    if (Date.now() - (liveCap.sentAt || 0) >= LIVE_SEND_MS - 50) sendLiveAudio();
  };
  liveCap.timer = setInterval(sendLiveAudio, LIVE_SEND_MS);
  liveCap.wall0 = Date.now();  // the session's times count from here: its lines are put on the clock
  syncStudioCaptions();
}

async function sendLiveAudio() {
  if (!liveCap.session || liveCap.inFlight || !liveCap.pcmLen) return;
  const buf = new Int16Array(liveCap.pcmLen);
  let pos = 0;
  for (const chunk of liveCap.pcm) {
    for (let i = 0; i < chunk.length; i++) buf[pos++] = Math.max(-32768, Math.min(32767, Math.round(chunk[i] * 32767)));
  }
  liveCap.pcm = [];
  liveCap.pcmLen = 0;
  liveCap.inFlight = true;
  liveCap.sentAt = Date.now();
  const session = liveCap.session;
  // the version of the last answer of this session: the server sends only the lines changed since
  const version = liveCap.versionOf === session ? liveCap.version : 0;
  try {
    const res = await fetch(`/api/live/${session}/audio?since=${liveCap.lastId}&v=${version}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: buf.buffer,
    });
    const data = await res.json().catch(() => ({}));
    if (session !== liveCap.session) return;
    if (!res.ok) throw new Error(data.detail || t('errorGeneric'));
    const base = liveCap.idBase || 0;
    for (const ln of data.lines || []) {
      const key = base + ln.id;
      liveCap.lines.set(key, { ...(liveCap.lines.get(key) || {}), ...ln, id: key, at: (Number(ln.start) || 0) + (liveCap.offset || 0),
        wall: (liveCap.wall0 || Date.now()) + (Number(ln.start) || 0) * 1000, wallEnd: (liveCap.wall0 || Date.now()) + (Number(ln.end) || 0) * 1000 });
      liveCap.lastId = Math.max(liveCap.lastId, ln.id);
    }
    for (const [id, tr] of Object.entries(data.translations || {})) {
      const ln = liveCap.lines.get(base + Number(id));
      if (ln) ln.translation = tr;
    }
    for (const [id, tg] of Object.entries(data.targets || {})) {
      const ln = liveCap.lines.get(base + Number(id));
      if (ln) ln.target = tg;
    }
    liveCap.partialTarget = data.partial_target || '';
    liveCap.partial = data.partial || '';
    liveCap.partialTranslation = data.partial_translation || '';
    liveCap.captionModel = data.caption_model || '';
    liveCap.translateModel = data.translate_model || '';
    liveCap.captionChoice = data.caption_choice || 'auto';
    liveCap.translateChoice = data.translate_choice || '';
    liveCap.translationReady = !!data.translation_ready;
    liveCap.lang = data.lang || liveCap.lang;
    liveCap.error = data.error || '';
    if (Number.isInteger(data.version)) Object.assign(liveCap, { version: data.version, versionOf: session });
    syncStudioCaptions();
  } catch (e) {
    renderLiveCaptionsError(e.message);
  } finally {
    liveCap.inFlight = false;
  }
}

function renderLiveCaptionsError(msg) {
  liveCap.error = `${t('liveFailed')}: ${msg || ''}`;
  syncStudioCaptions();
}

function stopLiveCaptions() {
  liveCap.run = (liveCap.run || 0) + 1;  // a start still waiting stops what it gets
  liveCap.starting = false;
  clearInterval(liveCap.timer);
  liveCap.timer = null;
  try { liveCap.node && liveCap.node.disconnect(); } catch (e) {}
  liveCap.node = null;
  liveStopSession(liveCap.session);
  liveCap.session = null;
}

function liveStopSession(session) {
  if (session) fetch(`/api/live/${session}/stop`, { method: 'POST' }).catch(() => {});
}

// Whether the recording is of a meeting: a call or the calendar's meeting started it, or it follows a Teams meeting.
// Only such a recording holds the queue («Не мешать на встречах»): a voice note recorded by hand does not (reported
// by the user: a recording of a minute waited «до конца встречи»)
function recordingIsMeeting() {
  return !!(state.callRecording || (typeof hmAutoRec !== 'undefined' && hmAutoRec) || meetingFollow.base || meetingFollow.busy);
}

// The tray icon shows "recording" while the page records (app/app_status.py)
function reportRecordingState(active) {
  fetch('/api/ui/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recording: !!active, meeting: !!active && recordingIsMeeting() }),
  }).catch(() => {});
}

// Commands from the tray menu (run.py TrayController); the window is already shown
window.trayCommand = function (cmd, arg) {
  if (cmd === 'record') {
    if (isRecording()) {
      stopAndTranscribeRecording();
      return;
    }
    // System audio is recorded by the app, so recording can start without a click in the window
    quickRecord(arg);
  } else if (cmd === 'import') {
    switchAppView('library');
    openModal('import');
  } else if (cmd === 'ask') {
    openLibraryAsk('');
  } else if (cmd === 'settings') {
    openModal('settings');
  }
};

// --- Recording studio: large captions and their translation ---
// One size of the captions' text in every window (asked by the user): the studio, «На всё окно» and the chat of a
// recording's transcript; A−/A+ of the studio change it everywhere. The text of a transcript by default (26 px of the
// former full-screen captions looked huge in the chat)
const STUDIO_FONT = 14;
const studio = { view: 'under', speed: 'quality', font: STUDIO_FONT, speech: 'auto', focus: false };
try {
  const saved = JSON.parse(localStorage.getItem('verbaliox_studio') || '{}');
  Object.assign(studio, {
    view: ['under', 'side', 'tr'].includes(saved.view) ? saved.view : 'under',
    // a size saved by an earlier version (16–56 px) is kept within the range of A−/A+ (12–40 px): the chat of a
    // transcript reads it too
    speed: saved.speed || 'quality', font: (Number(saved.font) && saved.font !== 26) ? Math.max(12, Math.min(40, Number(saved.font))) : STUDIO_FONT, speech: saved.speech || 'auto',
  });
} catch (e) {}
document.documentElement.style.setProperty('--cap-size', `${studio.font}px`);  // the transcript reads it too, from the start

function saveStudioPrefs() {
  try {
    localStorage.setItem('verbaliox_studio', JSON.stringify({ view: studio.view, speed: studio.speed, font: studio.font, speech: studio.speech }));
  } catch (e) {}
}

function langCode(code) {
  return (code || '').toUpperCase();
}

// Buttons, heading and locked inputs follow whether a recording is running
function renderStudioState() {
  const rec = isRecording();
  syncLibLiveRow();
  renderStudioPeople();
  syncStudioAsk();
  const sourceName = { mic: t('sourceMic'), system: t('sourceSystem'), both: t('sourceBoth') };
  const p = recordPresets().find(x => x.id === state.recPresetId);
  const withVideo = !!document.getElementById('record-video-select').value;
  document.getElementById('studio-source').textContent =
    [p ? presetLabel(p) : '', sourceName[document.getElementById('record-source-select').value] || '', withVideo ? t('recVideoShort') : '']
      .filter(Boolean).join(' · ');
  document.getElementById('studio-heading').textContent = t(rec ? 'studioRecording' : 'studioIdle');
  document.getElementById('studio-rec-dot').classList.toggle('studio-idle', !rec);
  document.getElementById('studio-start-btn').classList.toggle('hidden', rec);
  for (const id of ['studio-stop-btn', 'studio-cancel-btn']) document.getElementById(id).classList.toggle('hidden', !rec);
  // What is recorded cannot change mid-recording; how captions look can
  for (const id of ['record-preset-select', 'record-source-select', 'record-mic-select', 'record-video-select', 'record-window-select', 'record-title-input']) {
    document.getElementById(id).disabled = rec;
  }
  updateRecordButtonState();
  renderStudioExtras();
}

function toggleStudioFocus(on) {
  studio.focus = on === undefined ? !studio.focus : !!on;
  document.getElementById('studio-view').classList.toggle('studio-focus', studio.focus);
  document.getElementById('studio-focus-label').textContent = t(studio.focus ? 'studioFocusExit' : 'studioFocus');
  if (studio.focus) {
    // the window «Фичи» (z 45) stayed over the captions covering the whole window (z 40)
    if (featureDrawerOpen()) closeFeatureDrawer();
    document.getElementById('studio-vram-chips').innerHTML = vram.html || '';
    scheduleVramRefresh(300);
  }
}

// While recording, the red button of the top bar and the Studio tab show the time:
// updateRecordButtonState in static/js/shell.js

function renderStudioControls() {
  ['quality', 'fast'].forEach(k => {
    document.getElementById(`studio-speed-${k}`).className = `tk-seg-btn${studio.speed === k ? ' tk-on' : ''}`;
  });
  document.getElementById('studio-tr-options').classList.toggle('hidden', !document.getElementById('live-translate-select').value);
  renderQuickLangs();
  // "Auto" shows the language heard last
  const autoOpt = document.querySelector('#studio-speech option[value="auto"]');
  if (autoOpt) autoOpt.textContent = t('studioSpeechAuto') + (liveCap.lang && studio.speech === 'auto' ? ` · ${langCode(liveCap.lang)}` : '');
  ['under', 'side', 'tr'].forEach(k => {
    document.getElementById(`studio-view-${k}`).className = `tk-seg-btn${studio.view === k ? ' tk-on' : ''}`;
  });
  document.documentElement.style.setProperty('--cap-size', `${studio.font}px`);
  renderStudioCapBar();
}

function studioSetView(v) { studio.view = v; saveStudioPrefs(); renderStudioControls(); syncStudioCaptions(); }
function studioFont(d) { studio.font = Math.max(12, Math.min(40, studio.font + d)); saveStudioPrefs(); renderStudioControls(); capReleaseSizes(); }
function studioSetSpeed(s) {
  studio.speed = s;
  saveUiSetting('live_speed', s);
  saveStudioPrefs();
  // the translation model is the one saved for this mode
  if (liveCap.session) liveCap.translateChoice = liveSettings()[studioTrSettingKey(s)] || '';
  renderStudioControls();
  studioConfigure();
}

// Language or model changed while recording: the session translates the last lines again
async function studioConfigure(speechChanged) {
  const target = document.getElementById('live-translate-select').value || null;
  const targetChanged = target !== (studio.lastTarget ?? target);
  studio.lastTarget = target;
  studio.speech = document.getElementById('studio-speech').value || 'auto';
  saveStudioPrefs();
  saveLiveCaptionPrefs();
  saveUiSetting('live_translate_to', target || '');
  renderStudioControls();
  if (targetChanged) capResetTranslations();
  if (!liveCap.session) { syncStudioCaptions(); return; }
  try {
    await fetch(`/api/live/${liveCap.session}/config`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ translate_to: target, pair: quickLangs(), speed: studio.speed, speech_lang: speechChanged ? studio.speech : null, draft: liveDraftTrOn() }),
    });
  } catch (e) { console.error(e); }
  syncStudioCaptions();
}

async function studioToggleCaptions(on) {
  liveCap.autoOff = false;  // the user's own choice now: it is the setting, for this recording and the next ones
  liveCap.autoStarted = false;
  studioKeepSetting('live_captions_auto', String(!!on));
  if (on && !liveCap.session && !liveCap.starting && _recAudioCtx && window._recMixedStream) {
    try { await startLiveCaptions(_recAudioCtx, window._recMixedStream); } catch (e) { renderLiveCaptionsError(e.message); }
  } else if (!on) {
    stopLiveCaptions();
  }
  syncStudioCaptions();
}

// --- Studio captions without flicker ---
// The phrase being spoken («Текст по ходу речи») comes again and again, revised. Replacing its whole
// text made it flicker, jump and change size (reported by the user). A line is a row of word spans
// instead: on each update the words it shares with the shown text from the start stay the same nodes,
// a word the model revised changes in place with a short cross-fade, and the new words come one by one,
// spread over the time the last update took to come (at most half a second, so the text does not lag
// behind the speech; updates every 0.4 s or sooner show their words at once, with a short fade only).
// The draft row becomes the final row in place, and its bubble does not shrink while the phrase is
// revised. A line shown at once (final, never a draft) fades in whole. Every line keeps its own
// element while it is shown.
const CAP_MAX_ROWS = 150;
const CAP_KEEP_LINES = 300;     // the lines the page keeps (liveCap.lines): twice those shown
const CAP_SPREAD_MAX_MS = 500;  // the new words of an update come within this time at most: no lag behind the speech
const CAP_SPREAD_FAST_MS = 400; // updates this often or more: their words at once
const CAP_WORD_FADE_MS = 120;
const CAP_QUEUE_MAX = 6;        // more words waiting than this: shown at once (the text keeps up with the speech)
const capView = { rows: new Map(), draftKey: null, draftSeq: 0, stick: true };

// No fades and no pace: catching up after the window was hidden, or motion reduced in the system
function capCalm() {
  return !!capView.instant || !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function capSplit(text) { return String(text || '').split(/\s+/).filter(Boolean); }

function capFade(el, from, ms) {
  if (el.animate) el.animate([{ opacity: from }, { opacity: 1 }], { duration: ms, easing: 'ease-out' });
}

class CapTyper {
  constructor(el, onChange) {
    this.el = el;
    this.target = '';
    this.words = [];   // the words of the target
    this.spans = [];   // the words shown: a prefix of this.words, one span each ({ w, el })
    this.timer = null;
    this.onChange = onChange || (() => {});
  }

  // live: the phrase being spoken (its new words come one by one, within spreadMs); else the text is shown at once
  set(text, live = false, spreadMs = CAP_SPREAD_MAX_MS) {
    text = text || '';
    if (text === this.target) { if (!live && this.spans.length < this.words.length) this.flush(capCalm()); return; }
    this.target = text;
    const words = capSplit(text);
    const calm = capCalm();
    if (!this.spans.length && !live) {  // a line shown at once: it fades in whole
      this.words = words;
      this.flush(true);
      if (text && !calm) {
        this.el.classList.remove('cap-in');
        void this.el.offsetWidth;  // restarts the fade
        this.el.classList.add('cap-in');
      }
      return;
    }
    this.diff(words, calm);
    const waiting = this.words.length - this.spans.length;
    if (!live || calm || spreadMs <= CAP_SPREAD_FAST_MS || waiting > CAP_QUEUE_MAX) { this.flush(calm); return; }
    this.stepMs = Math.min(CAP_SPREAD_MAX_MS, spreadMs) / Math.max(1, waiting);  // the last word within that time
    this.pace();
  }

  // The shown words against the new ones: the same from the start stay untouched, the revised ones
  // change in place, the ones no longer said go
  diff(words, calm) {
    let k = 0;
    while (k < this.spans.length && k < words.length && this.spans[k].w === words[k]) k++;
    const keep = Math.min(this.spans.length, words.length);
    for (let i = k; i < keep; i++) {
      const sp = this.spans[i];
      const grown = words[i].startsWith(sp.w);  // «план» → «план.»: the word goes on, no fade
      sp.w = words[i];
      sp.el.textContent = (i ? ' ' : '') + words[i];
      if (!calm && !grown) capFade(sp.el, 0.25, 180);
    }
    let gone = false;
    while (this.spans.length > words.length) { this.spans.pop().el.remove(); gone = true; }
    this.words = words;
    if (k < keep || gone) this.onChange();
  }

  reveal(fade) {
    const i = this.spans.length;
    const el = document.createElement('span');
    el.className = 'cap-w';
    el.textContent = (i ? ' ' : '') + this.words[i];
    this.el.appendChild(el);
    this.spans.push({ w: this.words[i], el });
    if (fade) capFade(el, 0, CAP_WORD_FADE_MS);
  }

  flush(calm) {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.spans.length >= this.words.length) return;
    while (this.spans.length < this.words.length) this.reveal(!calm);
    this.onChange();
  }

  // the words waiting come one by one, spread over the time the last update took to come
  pace() {
    if (this.timer || this.spans.length >= this.words.length) return;
    const step = () => {
      this.timer = null;
      if (this.spans.length >= this.words.length) return;
      this.reveal(true);
      this.onChange();
      const left = this.words.length - this.spans.length;
      if (left) this.timer = setTimeout(step, this.stepMs);
    };
    step();  // the first word at once: the line is never empty while its words wait
  }

  stop() { clearTimeout(this.timer); this.timer = null; }

  // the target at once, without fades (the stable start still kept)
  jump() {
    this.diff(capSplit(this.target), true);
    this.flush(true);
  }
}

// The bubble of the phrase being spoken keeps the largest size it had: a revision that is shorter does not
// pull it in and push it out again a second later (only the draft's: a final line keeps the sizes it had as the
// draft). A new line that grows the captions scrolls them, if the user is at the bottom.
// The layout is read and written once a frame (capLayout), not at every word: a size read right after the
// words were written made the browser lay the page out each time (found in review: up to 4 updates a second,
// each with a reflow per word and per row)
const capFrame = { id: 0, hold: new Set(), follow: false };
function capHold(row) {
  if (row.key === capView.draftKey) capFrame.hold.add(row);
  capGrow();
}

function capGrow() {
  capFrame.follow = true;
  if (!capFrame.id) capFrame.id = requestAnimationFrame(capLayout);
}

// The frame's work: the reads first (the held bubbles, the scroll of the box), then the writes. An update of the
// captions runs a frame still waiting before it writes (capDrawLines), so a revision never measures a bubble
// already pulled in by it
function capLayout() {
  if (capFrame.id) cancelAnimationFrame(capFrame.id);
  capFrame.id = 0;
  const held = [...capFrame.hold].map(row => [row, row.el.querySelector('.cap-bub')]).filter(([row, bub]) => bub && row.el.isConnected)
    .map(([row, bub]) => [row, bub, bub.getBoundingClientRect()]);
  capFrame.hold.clear();
  const follow = capFrame.follow;
  capFrame.follow = false;
  const box = document.getElementById('studio-captions');
  const gap = follow && box ? box.scrollHeight - box.scrollTop - box.clientHeight : 0;
  for (const [row, bub, r] of held) {
    if (!r.width) continue;  // «Рядом»: no bubble of its own
    if (r.width > (row.minW || 0)) { row.minW = r.width; bub.style.minWidth = `min(${Math.ceil(r.width)}px, 100%)`; }
    if (r.height > (row.minH || 0)) { row.minH = r.height; bub.style.minHeight = `${Math.ceil(r.height)}px`; }
  }
  if (!follow || !box) return;
  if (capView.stick) { if (gap > 1 || held.length) box.scrollTop = box.scrollHeight; }
  else if (gap > 1) document.getElementById('studio-cap-jump')?.classList.remove('hidden');  // new lines below
}

// The size or the layout of the text changed (A−/A+, the view): the held sizes are measured anew
function capReleaseSizes() {
  for (const row of capView.rows.values()) {
    row.minW = 0;
    row.minH = 0;
    const bub = row.el.querySelector('.cap-bub');
    bub.style.minWidth = '';
    bub.style.minHeight = '';
  }
}



// Scrolled up to read: the new lines no longer pull the text down (it jumped to the end at every
// line); back at the bottom, or «К новым», it follows again. Only a move up lets go of the bottom: a scroll
// on the way down (the page's own, the lines trimmed above) never does (reported by the user: «К новым»
// scrolled smoothly, its first step down read as reading above, and the text went up and down at each click)
// Only a move the user made: the browser shifts the scroll by itself when the oldest row above is let go (and
// the new line below is not followed yet), and that read as reading above (found by the browser scenario)
let capLastTop = 0, capUserAt = 0, capPointer = false;
const capBox = document.getElementById('studio-captions');
const capUser = () => { capUserAt = performance.now(); };
['wheel', 'touchmove', 'keydown'].forEach(ev => capBox?.addEventListener(ev, capUser, { passive: true }));
capBox?.addEventListener('pointerdown', () => { capPointer = true; capUser(); }, { passive: true });
window.addEventListener('pointerup', () => { if (capPointer) { capPointer = false; capUser(); } }, { passive: true });
capBox?.addEventListener('scroll', e => {
  const box = e.currentTarget, top = box.scrollTop, up = top < capLastTop - 2;
  capLastTop = top;
  const byUser = capPointer || performance.now() - capUserAt < 1000;
  if (box.scrollHeight - top - box.clientHeight < 48) capView.stick = true;
  else if (up && byUser) capView.stick = false;
  if (capView.stick) document.getElementById('studio-cap-jump')?.classList.add('hidden');
}, { passive: true });

// At once, not smoothly: the lines keep coming while a smooth scroll runs, and its end is no longer the end
function capJumpToNew() {
  capView.stick = true;
  capUserAt = 0;  // the click on it was the user's: the shifts of the browser after it are not a move up
  capPointer = false;
  const box = document.getElementById('studio-captions');
  box.scrollTop = box.scrollHeight;
  document.getElementById('studio-cap-jump').classList.add('hidden');
}

function capReset() {
  for (const row of capView.rows.values()) { row.orig.stop(); row.tr.stop(); }
  capView.rows.clear();
  capView.hadWho = false;
  capView.draftKey = null;
  capView.partialAt = 0;
  capView.partialText = '';
  document.getElementById('studio-cap-rows').innerHTML = '';
  capFrame.hold.clear();
  capView.stick = true;
  document.getElementById('studio-cap-jump')?.classList.add('hidden');
}

function capResetTranslations() {
  for (const row of capView.rows.values()) {
    row.tr.target = '';
    row.tr.jump();
  }
}

// Who said a caption line: the Teams caption whose time and words fit it best (app/teams_captions.py),
// else the last «Сейчас говорит» clicked before it ended. A Teams line lasts from when it appeared
// until the next one (a monologue is one line Teams keeps rewriting for half a minute): the caption
// line takes the Teams line it overlaps most, the words they share count too. Matched by the start of
// the Teams line alone, the later lines of a monologue were too far from it and got no name.
// Settled 30 s after it ended when found, after 90 s when not (Teams captions come with a lag).
function capWords(s) { return new Set(String(s || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []); }

function capSpeaker(ln) {
  if (ln.who !== undefined || !ln.wall || !_recStartTime) return ln.who || '';
  const start = ln.wall, end = Math.max(ln.wallEnd || ln.wall, start + 500);
  const marks = [...((stPeople.teams && stPeople.teams.recent) || [])].sort((x, y) => x.at - y.at);
  let best = '', bestScore = 0;
  const words = capWords(ln.text);
  marks.forEach((m, i) => {
    const t0 = _recStartTime + m.at * 1000;  // when the Teams line began (its lag taken off)
    const t1 = i + 1 < marks.length ? _recStartTime + marks[i + 1].at * 1000 : Date.now();
    const overlap = Math.min(end, t1) - Math.max(start, t0);  // ms, below 0: apart by that much
    let common = 0;
    for (const w of capWords(m.text)) if (words.has(w)) common++;
    if (overlap < -4e3 && common < 2) return;
    const score = common * 3 + Math.max(0, overlap) / 1000 + (overlap > -4e3 ? 1 : 0);
    if (score > bestScore) { best = m.name; bestScore = score; }
  });
  if (!best) {
    const before = stPeople.marks.filter(m => _recStartTime + m.at * 1000 <= end + 1e3);
    const last = before[before.length - 1];
    if (last && end - (_recStartTime + last.at * 1000) < 60e3) best = last.name;
  }
  // a name once found stays while the line is not settled (reported by the user: the names came and went and the
  // lines jumped — Teams' recent lines slide on, and the one a line matched drops out of them)
  if (best) ln.whoSeen = best;
  else if (ln.whoSeen) best = ln.whoSeen;
  if (Date.now() - end > (best ? 30e3 : 90e3)) ln.who = best;
  return best;
}

function capInitials(name) {
  const words = String(name || '').replace(/[()[\]{}"«»]/g, ' ').split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w));
  return ((words[0] || '?')[0] + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
}

function capWhoColor(name) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `cap-who-c${h % 6}`;
}

function createCapRow(key) {
  const el = document.createElement('div');
  el.className = 'cap-row';
  // the line as a bubble of the chat (the same look as the transcript's «Чат»)
  el.innerHTML = '<span class="cap-av hidden" aria-hidden="true"></span><span class="cap-who hidden"></span><div class="cap-bub"><div class="cap-o"><span class="lang-tag cap-o-tag"></span><span class="cap-orig"></span></div>'
    + '<div class="cap-t"><span class="lang-tag cap-t-tag"></span><span class="cap-tr"></span></div></div>';
  document.getElementById('studio-cap-rows').appendChild(el);
  const row = { key, el, who: '' };
  el._capRow = row;  // capMarkRuns reads the row's state, not its elements
  row.orig = new CapTyper(el.querySelector('.cap-orig'), () => capHold(row));
  row.tr = new CapTyper(el.querySelector('.cap-tr'), () => capHold(row));
  capView.rows.set(key, row);
  return row;
}

function setCapTags(row, lang, target) {
  const o = row.el.querySelector('.cap-o-tag');
  const tt = row.el.querySelector('.cap-t-tag');
  if (o.textContent !== langCode(lang)) o.textContent = langCode(lang);
  if (tt.textContent !== langCode(target)) tt.textContent = langCode(target);
}

// With the window minimized the lines are only kept: drawn and faded in while hidden, they all
// played out at once when it came back and the captions jumped. Back in sight, they are drawn once,
// without the fade, at the bottom.
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !capView.dirty) return;
  capView.dirty = false;
  capView.instant = true;
  try { syncStudioCaptions(); } finally { capView.instant = false; }
});

// The page keeps the last CAP_KEEP_LINES lines (found in review: two hours made 2–3 thousand, all sorted at each
// update; the document shows CAP_MAX_ROWS). The text of a line let go stays for «Спросить» (the lines of the
// sessions before a restart of the captions, studioAsk), 3000 at most as before
function capTrimLines() {
  if (liveCap.lines.size <= CAP_KEEP_LINES) return;
  const gone = liveCap.gone || (liveCap.gone = []);
  for (const [id, ln] of liveCap.lines) {
    if (liveCap.lines.size <= CAP_KEEP_LINES) break;
    if (ln.text) gone.push({ id, at: ln.at || 0, text: ln.text });
    liveCap.lines.delete(id);
  }
  if (gone.length > 3000) gone.splice(0, gone.length - 3000);
}

function syncStudioCaptions() {
  capTrimLines();
  if (document.hidden) { capView.dirty = true; return; }
  syncStudioAsk();
  const target = document.getElementById('live-translate-select').value;
  const view = target ? studio.view : 'orig';
  const rowsBox = document.getElementById('studio-cap-rows');
  const viewCls = `cap-rows cap-view-${view}`;
  if (rowsBox.className.replace(' cap-has-who', '') !== viewCls) {
    rowsBox.className = viewCls + (capView.hadWho ? ' cap-has-who' : '');
    capReleaseSizes();
  }

  // The document shows the last CAP_MAX_ROWS lines; a line is new to it only when it is newer than every line
  // shown. A line let go above (the page keeps twice as many) is never drawn again: it was taken for new at each
  // update, added at the bottom and the oldest row cut, so the rows went round and the text jumped up and down
  // (reported by the user after an hour of captions)
  const lines = [...liveCap.lines.values()].sort((a, b) => a.id - b.id).slice(-CAP_MAX_ROWS);
  let newest = -Infinity;
  for (const k of capView.rows.keys()) if (typeof k === 'number' && k > newest) newest = k;
  const fresh = lines.filter(ln => !capView.rows.has(ln.id) && ln.id > newest);
  // Many lines at once (the window came back and the page did not say it was hidden): drawn without
  // the fade too
  const wasInstant = capView.instant;
  if (fresh.length > 3) capView.instant = true;
  try { capDrawLines(lines, fresh, target, view); } finally { capView.instant = wasInstant; }
}

function capDrawLines(lines, fresh, target, view) {
  if (capFrame.id) capLayout();  // what the last words changed is measured before this update writes
  fresh.forEach((ln, i) => {
    const draftRow = i === 0 && capView.draftKey ? capView.rows.get(capView.draftKey) : null;
    if (draftRow) {
      capView.rows.delete(capView.draftKey);
      capView.draftKey = null;
      draftRow.key = ln.id;
      capView.rows.set(ln.id, draftRow);
      draftRow.el.classList.remove('cap-draft');
    } else {
      createCapRow(ln.id);
    }
  });
  let anyWho = false;
  for (const ln of lines) {
    const row = capView.rows.get(ln.id);
    if (!row) continue;
    row.orig.set(ln.text);
    row.el.classList.toggle('cap-same', !!ln.translation && ln.translation === ln.text);
    row.tr.set(ln.translation || '');
    setCapTags(row, ln.lang, ln.target || (target === 'auto' ? '' : target));
    // who said it, on every line as in Teams: a round mark with the initials and the name above the
    // text, both in the speaker's colour (a long talk reads at a glance)
    const who = capSpeaker(ln);
    row.who = who;
    anyWho = anyWho || !!who;
    const whoEl = row.el.querySelector('.cap-who');
    const avEl = row.el.querySelector('.cap-av');
    const face = who ? personPhotoUrl(who) : '';  // the person's own photo (people.js), else the initials
    if (whoEl.textContent !== who || avEl.dataset.face !== face) {
      whoEl.textContent = who;
      whoEl.className = `cap-who ${who ? capWhoColor(who) : ''}`;
      avEl.innerHTML = face ? `<img class="sp-photo" src="${escapeHtml(face)}" alt="">` : escapeHtml(who ? capInitials(who) : '');
      avEl.dataset.face = face;
      avEl.className = `cap-av ${who ? capWhoColor(who) : ''}`;
      avEl.title = who;
    }
    whoEl.classList.toggle('hidden', !who);
    avEl.classList.toggle('hidden', !who);
  }
  // the lines make room for the marks once someone is named (the text of all lines starts at one place)
  // once on, the room stays: the whole list does not shift back and forth with the names
  capView.hadWho = capView.hadWho || anyWho;
  document.getElementById('studio-cap-rows').classList.toggle('cap-has-who', capView.hadWho);

  if (liveCap.partial) {
    let row = capView.draftKey ? capView.rows.get(capView.draftKey) : null;
    if (!row) {
      capView.draftKey = `d${++capView.draftSeq}`;
      row = createCapRow(capView.draftKey);
      row.el.classList.add('cap-draft');  // its bubble keeps its size while the phrase is revised (capHold), and as it becomes final
    }
    // How often the phrase comes: its new words are spread over that time, no longer (unknown at first: the most)
    const draftText = liveCap.partial + '\n' + (liveCap.partialTranslation || '');
    if (draftText !== capView.partialText) {
      const now = performance.now();
      capView.spread = capView.partialAt ? now - capView.partialAt : CAP_SPREAD_MAX_MS;
      capView.partialAt = now;
      capView.partialText = draftText;
    }
    // Optional: the phrase as it is spoken (otherwise only "…" until it is final)
    row.orig.set(liveDraftOn() ? liveCap.partial : '', true, capView.spread);
    row.tr.set(liveDraftTrOn() ? (liveCap.partialTranslation || '') : '', true, capView.spread);
    row.el.classList.toggle('cap-draft-live', liveDraftTrOn());
    setCapTags(row, liveCap.lang, liveCap.partialTarget || (target === 'auto' ? '' : target));
  } else if (capView.draftKey) {
    // The draft ended without becoming a line (noise taken for speech)
    const gone = capView.rows.get(capView.draftKey);
    if (gone) { gone.orig.stop(); gone.tr.stop(); gone.el.remove(); }
    capView.rows.delete(capView.draftKey);
    capView.draftKey = null;
  }

  // Only the most recent lines stay in the document
  for (const [key, row] of capView.rows) {
    if (capView.rows.size <= CAP_MAX_ROWS) break;
    if (key === capView.draftKey) continue;
    row.orig.stop();
    row.tr.stop();
    row.el.remove();
    capView.rows.delete(key);
  }

  const has = capView.rows.size > 0;
  const head = document.getElementById('studio-cap-head');
  head.classList.toggle('hidden', !(view === 'side' && has));
  if (view === 'side') {
    document.getElementById('studio-cap-head-orig').textContent = t('studioOriginalCol') + (liveCap.lang ? ` · ${langName(liveCap.lang)}` : '');
    document.getElementById('studio-cap-head-tr').textContent = target === 'auto' ? `${t('studioTranslationCol')} · ${autoPairLabel()}` : langName(target);
  }
  const empty = document.getElementById('studio-cap-empty');
  empty.classList.toggle('hidden', has);
  if (!has) {
    empty.textContent = liveCap.starting ? t('liveStarting')
      : liveCap.session ? t('liveListening')
      : isRecording() ? t('studioCaptionsOff')
      : t('studioIdleHint');
  }
  capMarkRuns();
  renderUpcomingMeetings();
  capGrow();
  renderStudioControls();
  const status = document.getElementById('studio-status');
  const msg = liveCap.error ? liveCap.error
    : target && liveCap.session && !liveCap.translationReady ? t('studioLoadingTranslator') : '';
  if (status.textContent !== msg) status.textContent = msg;
  status.classList.toggle('hidden', !msg);
  status.classList.toggle('is-warn', !!liveCap.error);
}

// The captions as a chat: the face and the name once for a run of one speaker's lines (a line of the same
// speaker, or of nobody named, goes on the run), the last line with text lit as the one being said. The phrase
// not shown yet (only «…») is no bubble of its own: it sits under the last one without a gap
function capMarkRuns() {
  // from the rows' own state (their words shown, their speaker), not by querying each row's elements
  const rows = [...document.getElementById('studio-cap-rows').children].filter(el => el._capRow);
  const said = (el) => el._capRow.orig.spans.length > 0 || el._capRow.tr.spans.length > 0;
  const now = rows.filter(said).pop();
  let prev = null;
  rows.forEach((el) => {
    const who = el._capRow.who || '';
    const waiting = el.classList.contains('cap-draft') && !said(el);
    el.classList.toggle('cap-cont', !!prev && (!who || who === prev));
    el.classList.toggle('cap-pending', waiting);
    el.classList.toggle('cap-now', el === now);
    if (who) prev = who;
  });
}

// Stop pressed while a recording is still starting (the screen picker, the microphone, the server): the
// start finished after it and recorded on. It is noted, and the start stops at its next step instead
let _recStarting = false;
let _recStopWanted = false;
function recStartGoesOn() {
  if (_recStopWanted) throw Object.assign(new Error('stopped while starting'), { startAborted: true });
}

// --- Sounds of the recording (asked by the user): a chime a minute before a meeting is recorded by itself,
// before a recording starts and after it stops. Made here (Web Audio): no sound files. The start one plays
// before the capture begins and the stop one after it ended, so neither is in the recording
let _recSoundCtx = null;
function recordSoundsOn() {
  return (((state.system || {}).settings || {}).rec_sounds) !== 'false';
}

function recordSound(kind) {
  if (!recordSoundsOn()) return Promise.resolve();
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    _recSoundCtx = _recSoundCtx || new Ctx();
    const ctx = _recSoundCtx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const notes = { soon: [[880, 0], [880, 0.22]], start: [[523.25, 0], [783.99, 0.14]], stop: [[783.99, 0], [523.25, 0.14]] }[kind] || [];
    const t0 = ctx.currentTime + 0.02;
    for (const [freq, at] of notes) {
      const osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + at);
      gain.gain.exponentialRampToValueAtTime(0.18, t0 + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0 + at);
      osc.stop(t0 + at + 0.18);
    }
    const len = notes.length ? notes[notes.length - 1][1] + 0.2 : 0;
    return new Promise(resolve => setTimeout(resolve, len * 1000 + 60));
  } catch (e) {
    return Promise.resolve();
  }
}

// Whether captions wait for the user's switch as a recording starts: «Включать субтитры при начале записи» off
// (the default), «Не мешать на встречах» on (a recording is a meeting), or «Только запись»
function captionsHeldAtStart(settings, meeting) {
  const s = settings || {};
  return s.live_captions_auto !== 'true' || (!!meeting && s.analysis_after_meetings !== 'false') || economyOn();
}

async function startLiveRecording() {
  if (isRecording() || _recStarting) return;
  // the recording before it is still being saved (its upload, then the server's finish): a new one started then lost its
  // notes to the old one's finish, and the server's finish stopped its Teams captions (found in a review)
  if (state.recSaving) { showToast(t('recStatusSaving')); return; }
  _recStarting = true;
  _recStopWanted = false;
  try {
    const sourceMode = document.getElementById('record-source-select').value || 'mic';
    const micId = document.getElementById('record-mic-select').value || '';
    syncRecordModalToSettings();

    // Video first: the screen picker must open right after the click, before anything is awaited
    _recVideoStream = null;
    _recScreenId = null;
    const videoMode = document.getElementById('record-video-select').value;
    // The screen recorded by the app: chosen, or when the window cannot show its own picker
    let appTarget = videoMode === 'app_desktop' ? 'desktop'
      : videoMode === 'app_window' ? document.getElementById('record-window-select').value : null;
    if (videoMode === 'app_window' && !appTarget) throw new Error(t('recNoWindows'));
    if (videoMode === 'screen') {
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) throw new Error('getDisplayMedia');
        _recVideoStream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 30, max: 30 }, width: { max: 1920 }, height: { max: 1080 } },
          audio: false,
        });
      } catch (e) {
        if (e && e.name === 'NotAllowedError') return;  // the picker was closed: nothing starts
        if (!state.screenCapture.supported) throw new Error(mediaErrorText(e, 'screen'));
        appTarget = 'desktop';
        showWarning(t('recVideoFallback'));
      }
    }
    if (_recVideoStream) {
      const preview = document.getElementById('record-video-preview');
      preview.srcObject = _recVideoStream;
      preview.classList.remove('hidden');
      // Sharing stopped from the system bar: the sound keeps recording, the picture ends there
      _recVideoStream.getVideoTracks()[0].addEventListener('ended', () => {
        preview.classList.add('hidden');
        showToast(t('recVideoEnded'));
      });
    }

    // Free space: a recording that fills the disk can lose the file it was writing
    const disk = await fetch('/api/disk').then(r => r.json()).catch(() => null);
    if (disk && disk.critical) {
      _recVideoStream?.getTracks().forEach(tr => tr.stop());
      throw new Error(t('diskFullError').replace('{free}', () => formatSize(Math.max(0, disk.free_bytes))));
    }
    if (disk && disk.low && !await askConfirm(t('diskLowConfirm')
      .replace('{free}', () => formatSize(disk.free_bytes))
      .replace('{min}', () => recMinutesLeft(disk.free_bytes, !!_recVideoStream || !!appTarget)), false, t('cfStartRecording'))) {
      _recVideoStream?.getTracks().forEach(tr => tr.stop());
      document.getElementById('record-video-preview').classList.add('hidden');
      return;
    }
    _recDiskWarned = false;
    await recordSound('start');  // before the capture: not in the recording
    recStartGoesOn();
    if (appTarget) await startAppScreenOrSound(appTarget);
    recStartGoesOn();

    // System audio: recorded by the app (no prompt); the browser's screen share is only a fallback
    _recCaptureId = null;
    _recSysLevel = 0;
    if (sourceMode === 'system' || sourceMode === 'both') {
      try {
        const res = await fetch('/api/record/start', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ system: true }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.capture_id) _recCaptureId = data.capture_id;
        else console.warn('System audio by the app is unavailable:', data.detail);
      } catch (e) {
        console.warn(e);
      }
    }
    recStartGoesOn();
    const { ctx, mixedStream, acquiredStreams, sources } = await buildCaptureStream(sourceMode, micId, !!_recCaptureId);
    _recStreams = acquiredStreams;  // known at once: a stop now releases the microphone too
    recStartGoesOn();
    _recAudioCtx = ctx;
    _recSources = sources;
    recSourcesStart(!!sources.mic, !!(sources.sys || _recCaptureId));
    _recStreams = acquiredStreams;

    // The page records the microphone and the video; with system audio from the app, no
    // microphone and no video there is nothing for it to record
    _mediaRecorder = null;
    _recPage = null;
    const pageAudio = !(_recCaptureId && sourceMode === 'system');
    if (pageAudio || _recVideoStream) {
      const tracks = [...(_recVideoStream ? _recVideoStream.getVideoTracks() : []), ...(pageAudio ? mixedStream.getAudioTracks() : [])];
      const { mimeType, options } = recorderFormat(!!_recVideoStream, pageAudio);
      const res = await fetch('/api/record/page/start', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || t('errorGeneric'));
      if (_recStopWanted) {  // the part just made on the server goes too
        fetch(`/api/record/page/${data.page_id}/cancel`, { method: 'POST' }).catch(() => {});
        recStartGoesOn();
      }
      _recPage = { id: data.page_id, upload: Promise.resolve(), failed: '', hasVideo: !!_recVideoStream, hasMic: pageAudio };
      _mediaRecorder = new MediaRecorder(new MediaStream(tracks), mimeType ? { mimeType, ...options } : options);
      _mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) sendRecordingChunk(_recPage, e.data);
      };
      _mediaRecorder.onstart = () => { if (_recPage) _recPage.startedAt = Date.now() / 1000; };  // lines up the system audio
      _mediaRecorder.start(1000);
    }
    if (_recCaptureId) {
      clearInterval(_recSysTimer);
      let polling = false, warned = false;
      _recSysTimer = setInterval(async () => {
        if (polling || !_recCaptureId) return;  // one request at a time
        polling = true;
        try {
          const r = await fetch(`/api/record/${_recCaptureId}/level`);
          if (r.ok) {
            const st = await r.json();
            _recSysLevel = st.level || 0;
            // the capture of the computer's sound ended (a headset unplugged): said at once, not after Stop
            if (st.error && !warned) { warned = true; showError(t('recSysLost') + ' ' + serverText(st.error)); }
          }
        } catch (e) {} finally { polling = false; }
      }, 250);
    }
    liveCap.lines = new Map();
    liveCap.gone = [];  // the text let go by capTrimLines: of this recording only
    liveCap.partial = '';
    liveCap.error = '';
    capReset();
    // «Включать субтитры при начале записи» off (the default), a recording of a meeting with «Не мешать на встречах»
    // on (asked by the user: nothing heavy starts by itself during a meeting; a voice note recorded by hand is no
    // meeting), or the economy mode: the recording starts without them. The switch turns them on; the Teams
    // captions are read either way (stTeamsStart below). The switch shows them off for this recording; the
    // setting stays as it is (liveCap.autoOff) and the switch shows it again when this one ends
    const capSettings = liveSettings();
    const capToggle = document.getElementById('live-captions-toggle');
    capToggle.checked = capSettings.live_captions_auto === 'true';
    if (capToggle.checked && captionsHeldAtStart(capSettings, recordingIsMeeting())) {
      capToggle.checked = false;
      liveCap.autoOff = true;
    }
    liveCap.autoStarted = capToggle.checked;
    if (capToggle.checked) {
      startLiveCaptions(ctx, mixedStream).catch(err => {
        console.error(err);
        renderLiveCaptionsError(err.message);
      });
    }

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    const srcNode = ctx.createMediaStreamSource(mixedStream);
    srcNode.connect(analyser);
    const timeBuf = new Uint8Array(analyser.fftSize);
    _recWaveHistory = new Array(68).fill(0.04);

    let meterAt = 0;
    function updateMeter() {
      if (!_recAudioCtx) return;
      // ~20 times a second, enough for a level: every frame (60 a second) rewrote the meters for hours
      const t0 = performance.now();
      if (t0 - meterAt < 50) { _recAnimFrame = requestAnimationFrame(updateMeter); return; }
      meterAt = t0;
      let { db, visualAmp } = computeRmsAndDb(analyser, timeBuf);
      if (_recCaptureId && _recSysLevel > 0.0001) {
        // The louder of the microphone (page) and the system audio (app)
        const sysDb = Math.max(-60, Math.round(20 * Math.log10(_recSysLevel)));
        if (sysDb > db) {
          db = sysDb;
          visualAmp = Math.min(1.0, Math.max(0.04, Math.pow(_recSysLevel * 4.2, 0.65)));
        }
      }
      recSourcesUpdate({
        mic: _recSources.mic ? computeRmsAndDb(_recSources.mic.an, _recSources.mic.buf).db : null,
        sys: _recSources.sys ? computeRmsAndDb(_recSources.sys.an, _recSources.sys.buf).db
          : _recCaptureId ? (_recSysLevel > 0.0001 ? Math.max(-60, 20 * Math.log10(_recSysLevel)) : -60) : null,
      });
      _recWaveHistory.push(visualAmp);
      if (_recWaveHistory.length > 68) _recWaveHistory.shift();

      if (state.appView === 'studio') drawLiveSoundCloudBars('record-waveform-canvas', _recWaveHistory, '#FF453A');

      const pct = Math.min(100, Math.max(2, Math.round(((db + 60) / 60) * 100)));
      const levelCls = db > -6
        ? 'h-full bg-apple-red transition-all duration-75'
        : (db > -42 ? 'h-full bg-apple-green transition-all duration-75' : 'h-full bg-apple-secondary transition-all duration-75');
      for (const id of ['record-level-bar', 'studio-level']) {
        const bar = document.getElementById(id);
        if (bar.style.width !== `${pct}%`) bar.style.width = `${pct}%`;
        if (bar.className !== levelCls) bar.className = levelCls;
      }
      for (const id of ['record-db-display', 'studio-db']) {
        const el = document.getElementById(id);
        if (el.textContent !== `${db} dB`) el.textContent = `${db} dB`;
      }

      // A plain on/off dot with a short hold, so speech pauses do not make it blink
      const now = performance.now();
      if (db > -44) _recSignalAt = now;
      const on = now - _recSignalAt < 600;
      const dot = document.getElementById('record-signal-dot');
      if (dot.classList.contains('on') !== on) dot.classList.toggle('on', on);

      _recAnimFrame = requestAnimationFrame(updateMeter);
    }
    updateMeter();

    _recStartTime = Date.now();
    stPeople.marks = [];  // «Сейчас говорит» of this recording
    stTeamsStart();
    // Notes typed before a recording and left when the window was closed are kept (those of a recording are saved
    // with it by the server's watchdog: studioNotesDraft)
    const draft = studioNotesDraft();
    const notesBox = document.getElementById('studio-notes-input');
    if (notesBox && draft && !notesBox.value) notesBox.value = draft;
    renderStudioState();
    clearInterval(_recDiskTimer);
    _recDiskTimer = setInterval(checkRecordingDisk, 15000);
    _recBeatTimer = setInterval(recordHeartbeat, 10000);
    setTimeout(recordHeartbeat, 1500);
    clearInterval(_recTimerInterval);
    _recTimerInterval = setInterval(() => {
      const elapsed = Math.floor((Date.now() - _recStartTime) / 1000);
      document.getElementById('record-timer-display').textContent = formatTime(elapsed);
      document.getElementById('studio-timer').textContent = formatTime(elapsed);
      updateRecordButtonState();
    }, 400);

    reportRecordingState(true);
    window._recMixedStream = mixedStream;
    if (!state.quickRecStay) switchAppView('studio');  // the red button of the top bar records in place
    renderStudioState();
    syncStudioCaptions();
    document.getElementById('record-status-hint').textContent = t('recStatusRecording');
  } catch (err) {
    // A start that failed half way (the microphone refused, a device unplugged): what was already
    // started on the server stops too — the app's system audio would record on, and the studio would
    // stay «recording» with nothing to stop
    stTeamsStop();
    if (_mediaRecorder && _mediaRecorder.state !== 'inactive') {
      _mediaRecorder.ondataavailable = null;
      try { _mediaRecorder.stop(); } catch (e) {}
    }
    if (_recPage) {
      const page = _recPage;
      page.upload.then(() => fetch(`/api/record/page/${page.id}/cancel`, { method: 'POST' })).catch(() => {});
      _recPage = null;
    }
    if (_recCaptureId) {
      fetch(`/api/record/${_recCaptureId}/cancel`, { method: 'POST' }).catch(() => {});
      _recCaptureId = null;
    }
    _cleanupRecordingResources();
    if (!err || !err.startAborted) showMediaError(err);
  } finally {
    _recStarting = false;
    _recStopWanted = false;
  }
}

// The page's recording goes to the server every second, in order (see /api/record/page)
let _recPage = null;
let _recVideoStream = null;

function recorderFormat(video, audio) {
  const candidates = video
    ? (audio ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'] : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'])
    : ['audio/webm;codecs=opus', 'audio/webm'];
  const mimeType = candidates.find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
  return { mimeType, options: video ? { videoBitsPerSecond: 2_500_000, audioBitsPerSecond: 128_000 } : { audioBitsPerSecond: 128_000 } };
}

// Each chunk carries its number: the server writes them in order and takes one sent again (its answer
// lost) only once. A chunk that does not get through is tried again for about two minutes (the server
// busy finishing another recording), and the studio says so at once, not after Stop.
function sendRecordingChunk(page, blob) {
  if (!page) return;
  const seq = page.nextSeq = (page.nextSeq ?? -1) + 1;
  page.upload = page.upload.then(async () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        // after a chunk given up on, the next ones say so: the server writes them past the gap (a hole
        // of a few seconds plays on; the rest of the meeting was thrown away)
        const headers = { 'Content-Type': 'application/octet-stream', 'X-Chunk-Seq': String(seq) };
        if (page.gap) headers['X-Chunk-After-Gap'] = '1';
        const r = await fetch(`/api/record/page/${page.id}/chunk`, { method: 'POST', headers, body: blob });
        if (r.ok) {
          page.gap = false;
          if (page.retrying) { page.retrying = false; showToast(t('recChunkBack')); }
          return;
        }
        if (r.status === 404) break;  // the recording is gone on the server (cancelled): nothing to retry
      } catch (e) {}
      if (attempt === 1 && !page.retrying) { page.retrying = true; showWarning(t('recChunkRetrying')); }
      await new Promise(res => setTimeout(res, Math.min(15000, 1000 * 2 ** attempt)));
    }
    page.gap = true;
    if (!page.failed) { page.failed = t('recChunkFailed'); showError(page.failed); }
  });
}

// About how many minutes of recording fit into this much space (video ~25 MB/min with the system
// audio capture, sound only ~12 MB/min: the system audio is captured uncompressed)
function recMinutesLeft(bytes, video) {
  return Math.max(0, Math.floor((bytes - 300 * 1048576) / ((video ? 25 : 12) * 1048576)));
}

let _recDiskTimer = null;
let _recDiskWarned = false;

async function checkRecordingDisk() {
  if (!isRecording()) return;
  const disk = await fetch('/api/disk').then(r => r.json()).catch(() => null);
  if (!disk || disk.free_bytes < 0) return;
  if (disk.critical) {
    // Stopped while there is still room to finish the file and save it
    showWarning(t('diskStopped'));
    stopAndTranscribeRecording();
  } else if (disk.low && !_recDiskWarned) {
    _recDiskWarned = true;
    showWarning(t('diskLowWarn').replace('{free}', () => formatSize(disk.free_bytes))
      .replace('{min}', () => recMinutesLeft(disk.free_bytes, !!_recVideoStream)));
  }
}

function _cleanupRecordingResources() {
  if (liveCap.autoOff) {  // captions held off for the recording (a meeting, economy mode): the switch shows the setting
    liveCap.autoOff = false;
    const capToggle = document.getElementById('live-captions-toggle');
    if (capToggle) capToggle.checked = liveSettings().live_captions_auto === 'true';
  }
  if (_recScreenId) {  // a start that failed half way: the screen capture must not keep running
    fetch(`/api/record/screen/${_recScreenId}/cancel`, { method: 'POST' }).catch(() => {});
    _recScreenId = null;
  }
  clearInterval(_recDiskTimer);
  _recDiskTimer = null;
  clearInterval(_recBeatTimer);
  _recBeatTimer = null;
  reportRecordingState(false);
  window._recMixedStream = null;
  clearInterval(_recSysTimer);
  _recSysTimer = null;
  stopLiveCaptions();
  clearInterval(_recTimerInterval);
  if (_recAnimFrame) cancelAnimationFrame(_recAnimFrame);
  _recAnimFrame = null;
  _recSources = { mic: null, sys: null };
  recSourcesStop();
  if (_recStreams) {
    _recStreams.forEach(s => s.getTracks().forEach(tr => tr.stop()));
    _recStreams = [];
  }
  if (_recVideoStream) {
    _recVideoStream.getTracks().forEach(tr => tr.stop());
    _recVideoStream = null;
  }
  const preview = document.getElementById('record-video-preview');
  preview.srcObject = null;
  preview.classList.add('hidden');
  if (_recAudioCtx) {
    try { _recAudioCtx.close(); } catch (e) {}
    _recAudioCtx = null;
  }
  _mediaRecorder = null;
  document.getElementById('studio-timer').textContent = '00:00';
  document.getElementById('studio-level').style.width = '2%';
  document.getElementById('record-status-hint').textContent = t('recordWaveHint');
  // The next recording gets a fresh default title; the captions stay readable until then
  document.getElementById('record-title-input').value = '';
  if (studio.focus) toggleStudioFocus(false);
  renderStudioState();
  syncStudioCaptions();
  setTimeout(() => drawIdleSoundCloudBars('record-waveform-canvas'), 0);
}

async function cancelLiveRecording() {
  if (!isRecording()) return;
  if (!await askConfirm(t('recCancelConfirm'), true, t('cfDiscardRecording'))) return;
  stTeamsStop();
  if (_mediaRecorder && _mediaRecorder.state !== 'inactive') {
    _mediaRecorder.ondataavailable = null;
    _mediaRecorder.onstop = null;
    _mediaRecorder.stop();
  }
  if (_recPage) {
    const page = _recPage;
    page.upload.then(() => fetch(`/api/record/page/${page.id}/cancel`, { method: 'POST' })).catch(() => {});
    _recPage = null;
  }
  if (_recCaptureId) {
    fetch(`/api/record/${_recCaptureId}/cancel`, { method: 'POST' }).catch(() => {});
    _recCaptureId = null;
  }
  if (_recScreenId) {
    fetch(`/api/record/screen/${_recScreenId}/cancel`, { method: 'POST' }).catch(() => {});
    _recScreenId = null;
  }
  _cleanupRecordingResources();
  prepareStudio();
}

// quiet: no toast (the top bar shows its own); returns the first new recording, null when there is none,
// undefined when nothing was recording or saving failed
async function stopAndTranscribeRecording(opts) {
  const quiet = !!(opts && opts.quiet);
  // the app of the call that started it, for the calendar's check (a messenger call is not the meeting)
  const callApp = String(state.callRecording || state.recCallApp || '');
  state.callRecording = null;
  state.recCallApp = null;
  if (_recStarting) { _recStopWanted = true; return undefined; }  // the start stops itself (recStartGoesOn)
  if (!_mediaRecorder && !_recCaptureId && !_recScreenId) return undefined;
  document.getElementById('record-status-hint').textContent = t('recStatusSaving');

  const recorder = _mediaRecorder;
  if (recorder && recorder.state !== 'inactive') {
    await new Promise(resolve => {
      recorder.onstop = resolve;
      recorder.stop();  // the last chunk arrives before onstop
    });
  }
  const page = _recPage;
  _recPage = null;
  const captureId = _recCaptureId;
  _recCaptureId = null;
  const screenId = _recScreenId;
  _recScreenId = null;
  const rawTitle = (document.getElementById('record-title-input').value || t('recordDefaultTitle')).trim();
  const startedAt = _recStartTime ? _recStartTime / 1000 : 0;
  state.recSaving = { title: rawTitle };
  try {
    return await _finishRecording({ quiet, page, captureId, screenId, rawTitle, startedAt, callApp });
  } finally {
    state.recSaving = null;
    syncLibLiveRow();
    if (typeof updateRecordButtonState === 'function') updateRecordButtonState();
  }
}

// What the server is told of the recording: at «Стоп», and every 10 s while it goes on (the watchdog of
// app/api/recording.py saves it with these notes if the page is gone before «Стоп»)
function recordingInfo({ page, captureId, screenId, rawTitle, startedAt, callApp }) {
  const ta = document.getElementById('studio-notes-input');
  return {
    title: rawTitle, page_id: page ? page.id : null, capture_id: captureId, screen_id: screenId,
    has_video: !!(page && page.hasVideo), has_mic: !!(page && page.hasMic),
    notes: ta ? ta.value : '', started_at: startedAt, page_started_at: (page && page.startedAt) || 0,
    speakers_hint: stPeople.count || 0, speaker_marks: stPeople.marks,
    call_app: String(callApp ?? state.callRecording ?? ''),  // the calendar's meeting or a call meanwhile (app/calendar_match.py)
  };
}

function recordHeartbeat() {
  if (!isRecording() || (!_recPage && !_recCaptureId && !_recScreenId)) return;
  const rawTitle = (document.getElementById('record-title-input').value || t('recordDefaultTitle')).trim();
  const body = recordingInfo({ page: _recPage, captureId: _recCaptureId, screenId: _recScreenId, rawTitle,
    startedAt: _recStartTime ? _recStartTime / 1000 : 0 });
  fetch('/api/record/heartbeat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .catch(() => {});
}

async function _finishRecording({ quiet, page, captureId, screenId, rawTitle, startedAt, callApp }) {
  _cleanupRecordingResources();

  // every chunk is on the server (waited for, but not for ever: a request that hangs)
  if (page) await Promise.race([page.upload, new Promise(res => setTimeout(res, 180000))]);
  if (page && page.failed) showToast(page.failed);
  const body = JSON.stringify(recordingInfo({ page, captureId, screenId, rawTitle, startedAt, callApp }));
  // The notes go when the server has the recording: a failed answer keeps them, and «Сохранить ещё раз»
  // sends the same again (the parts wait on the server; its watchdog saves them in 3 minutes otherwise)
  const send = async () => {
    const res = await fetch('/api/record/finish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
      .catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    if (!res || !res.ok) {
      showError(errorText(data, res), { label: t('recSaveAgain'), onClick: () => send().then(r => r && afterSaved(r)) });
      return null;
    }
    takeStudioNotes();
    return data;
  };
  const data = await send();
  if (!data) return undefined;
  recordSound('stop');  // the server has ended the capture of the computer's sound: not in the recording
  return afterSaved(data, quiet);
}

// What happens to a saved recording now: recognized, or waiting for «Только запись» to end or the queue to go on
// (it said «отправлена на распознавание» in both: audit)
function recordSavedKey() {
  if (typeof economyOn === 'function' && economyOn()) return 'recordSavedEconomy';
  if (state.queuePaused) return 'recordSavedPaused';
  return 'recordSavedQueued';
}

async function afterSaved(data, quiet = false) {
  const created = data.created;
  await loadMeetingsList();
  prepareStudio();
  const first = created && created[0];
  if (quiet) return first || null;
  showToast(
    t(recordSavedKey()),
    first ? { label: t('recordOpen'), title: first.media_path || '', onClick: () => { switchAppView('library'); selectMeeting(first.id, true); } } : undefined
  );
  return first || null;
}

// --- The studio of the redesign: ready-made settings as chips, the sources as one switch, the video
// as chips, a test of the microphone, the disk, marks, the tabs of the recording ---
function renderStudioPresetChips() {
  const box = document.getElementById('st-preset-chips');
  if (!box) return;
  // one choice «★ Созвон ▾» (asked by the user: a chip for each preset and ★, ＋, ✓, ✕ beside them); the presets and
  // what is done with them are its menu
  const cur = state.recPresetId || defaultRecordPresetId();
  const p = recordPresets().find(x => x.id === cur) || recordPresets()[0];
  const def = defaultRecordPresetId();
  box.innerHTML = p ? `<button type="button" id="st-preset-btn" class="lt-chip on" data-click="openStudioPresetMenu" data-click-args='[{"$": "el"}]' aria-haspopup="menu"`
    + `${isRecording() ? ' disabled' : ''} title="${escapeHtml(p.id === def ? t('rdSasPresetDefault') : t('recPresetLabel'))}">`
    + `<span class="lt-ell">${p.id === def ? '★ ' : ''}${escapeHtml(presetLabel(p))}</span>${VX_CARET}</button>` : '';
}

function openStudioPresetMenu(el) {
  const cur = state.recPresetId || defaultRecordPresetId();
  const def = defaultRecordPresetId();
  const p = recordPresets().find(x => x.id === cur);
  const items = recordPresets().map(x => ({ label: `${x.id === def ? '★ ' : ''}${presetLabel(x)}`, on: x.id === cur,
    key: x.id === def ? t('presetDefaultKey') : '', run: () => { applyRecordPreset(x.id); renderStudioPresetChips(); } }));
  items.push({ sep: true });
  if (p && !p.builtin) items.push({ label: t('presetUpdateItem').replace('{name}', () => presetLabel(p)), run: () => updateRecordPreset() });
  items.push({ label: t('presetSaveAsItem'), run: () => saveRecordPresetAs() });
  if (p && p.id !== def) items.push({ label: t('presetDefaultItem'), run: async () => { await setDefaultRecordPreset(); renderStudioPresetChips(); } });
  if (p && !p.builtin) items.push({ sep: true }, { label: t('tipPresetDelete'), danger: true, run: () => deleteRecordPreset() });
  const r = el.getBoundingClientRect();
  setTimeout(() => openTextMenuAt(items, r.left, r.bottom + 4), 0);
}

function studioSetSource(value) {
  if (isRecording()) return;
  document.getElementById('record-source-select').value = value;
  syncRecordModalToSettings();
  renderStudioSourceSeg();
  renderStudioState();
}

function renderStudioSourceSeg() {
  const v = document.getElementById('record-source-select')?.value || 'both';
  const rec = isRecording();
  ['both', 'mic', 'system'].forEach(k => {
    const b = document.getElementById(`st-src-${k}`);
    if (!b) return;
    b.className = `tk-seg-btn${k === v ? ' tk-on' : ''}`;
    b.setAttribute('aria-checked', String(k === v));
    b.disabled = rec;
  });
  // the microphone is not asked for when only the sound of the computer is recorded
  document.getElementById('record-mic-select').closest('.st-sub')?.classList.toggle('st-dim', v === 'system');
}

// The choices of the video list that this computer has (the app's own capture is shown only where it works)
function renderStudioVideoChips() {
  const sel = document.getElementById('record-video-select');
  const box = document.getElementById('st-video-chips');
  if (!sel || !box) return;
  const short = { '': 'rdSasVideoNone', screen: 'rdSasVideoScreen', app_desktop: 'rdSasVideoDesktop', app_window: 'rdSasVideoWindow' };
  const rec = isRecording();
  box.innerHTML = [...sel.options].filter(o => !o.classList.contains('hidden')).map(o =>
    `<button data-click="studioSetVideo" data-click-args='[${jsArg(o.value)}]' ${rec ? 'disabled' : ''} title="${escapeHtml(o.textContent.trim())}"
      class="lt-chip ${o.value === sel.value ? 'on' : ''}">${escapeHtml(short[o.value] ? t(short[o.value]) : o.textContent.trim())}</button>`).join('');
}

function studioSetVideo(value) {
  if (isRecording()) return;
  document.getElementById('record-video-select').value = value;
  saveRecordVideoPref();
}

function renderStudioExtras() {
  renderStudioPresetChips();
  renderStudioSourceSeg();
  renderStudioVideoChips();
  const rec = isRecording();
  document.getElementById('st-mark-btn')?.classList.toggle('hidden', !rec);
  document.getElementById('st-notes-idle')?.classList.toggle('hidden', rec);
  document.getElementById('st-ask-idle')?.classList.toggle('hidden', !!liveCap.session);
  const hk = document.getElementById('st-hotkey');
  const key = state.system?.settings?.record_hotkey;
  if (hk) {
    hk.textContent = key || '—';
    hk.parentElement.classList.toggle('hidden', !key);
  }
  renderStudioTab();
  renderStudioCapBar();
  renderStudioRail();
}

// --- The rail of the recording's options: four buttons that show their state, each opening its panel beside the
// rail (asked by the user: the column of cards was hardly used and scrolled). One panel at a time; Esc, a second click
// or a click elsewhere closes it (the layers of static/js/core.js), the focus goes into it and back to its button ---
const ST_RAIL = ['source', 'video', 'meet', 'after'];

function studioRailToggle(key) {
  const fly = document.getElementById(`st-fly-${key}`);
  if (!fly) return;
  const open = fly.classList.contains('hidden');
  closeStudioRail();
  if (!open) return;
  if (key === 'meet') renderUpcomingMeetings();
  fly.classList.remove('hidden');
  document.getElementById(`st-rail-${key}`).setAttribute('aria-expanded', 'true');
  studioRailPlace(key);
  // the first control seen: one inside a hidden block has no offsetParent (:not(.hidden) sees only its own class)
  const first = [...fly.querySelectorAll('button:not([disabled]), select:not([disabled]), input:not([disabled])')]
    .find(el => el.offsetParent !== null);
  if (first) first.focus({ preventScroll: true });
  else { fly.tabIndex = -1; fly.focus({ preventScroll: true }); }
}

// level with its button, kept inside the rail's height (the panel never scrolls)
function studioRailPlace(key) {
  const rail = document.getElementById('side-studio');
  const fly = document.getElementById(`st-fly-${key}`);
  const btn = document.getElementById(`st-rail-${key}`);
  if (!rail || !fly || !btn || fly.classList.contains('hidden')) return;
  const max = rail.clientHeight - fly.offsetHeight - 8;
  fly.style.top = `${Math.max(8, Math.min(btn.offsetTop, max))}px`;
}

function closeStudioRail() {
  for (const k of ST_RAIL) {
    document.getElementById(`st-fly-${k}`)?.classList.add('hidden');
    document.getElementById(`st-rail-${k}`)?.setAttribute('aria-expanded', 'false');
  }
}

// What each button shows without opening: a short state under its name, the whole of it in the tooltip, a dot for
// the video being recorded (red) and for anything on after the recording (blue). Called each second with the captions:
// it writes only what changed (a write of a class, even the same one, has the page look over its menus)
function renderStudioRail() {
  const put = (el, prop, value) => { if (el && el[prop] !== value) el[prop] = value; };
  const set = (key, text, tip, dot) => {
    const btn = document.getElementById(`st-rail-${key}`);
    if (!btn) return;
    put(document.getElementById(`st-rail-${key}-state`), 'textContent', text);
    const label = `${btn.querySelector('.st-rail-name').textContent}: ${tip}`;
    put(btn, 'title', label);
    if (btn.getAttribute('aria-label') !== label) btn.setAttribute('aria-label', label);
    put(btn.querySelector('.st-rail-dot'), 'className', `st-rail-dot${dot ? ` ${dot}` : ''}`);
  };
  const src = document.getElementById('record-source-select')?.value || 'both';
  const micSel = document.getElementById('record-mic-select');
  const mic = src !== 'system' && micSel && micSel.selectedIndex >= 0 ? micSel.options[micSel.selectedIndex].textContent.trim() : '';
  const srcFull = { mic: t('sourceMic'), system: t('sourceSystem'), both: t('sourceBoth') }[src] || '';
  set('source', t({ mic: 'rdSasSrcMic', system: 'rdSasSrcSystem' }[src] || 'rdSasSrcBoth'), mic ? `${srcFull} (${mic})` : srcFull, '');
  const vSel = document.getElementById('record-video-select');
  const v = vSel?.value || '';
  const vShort = { screen: 'stRailVideoScreen', app_desktop: 'rdSasVideoDesktop', app_window: 'stRailVideoWindow' }[v] || 'rdSasVideoNone';
  const vFull = vSel && vSel.selectedIndex >= 0 ? vSel.options[vSel.selectedIndex].textContent.trim() : t('rdSasVideoNone');
  set('video', t(vShort), vFull, v ? 'is-rec' : '');
  const n = stPeople.count || stPeople.names.length;
  const people = n ? t('stRailPeopleN').replace('{n}', () => String(n)) : t('stRailPeopleAuto');
  set('meet', people, people, '');
  const s = state.system?.settings || {};
  const on = [
    s.auto_summary !== 'false' && 'rdSasAutoAnalysis', s.call_auto_record === 'true' && 'rdSasAutoCall', s.meeting_follow !== 'false' && 'rdSasMeetingFollow',
  ].filter(Boolean).map(k => t(k).replace(/^✦\s*/, ''));
  set('after', on.length ? t('stRailOnN').replace('{n}', () => String(on.length)) : t('stRailOff'),
    on.length ? on.join('; ') : t('stRailOff'), on.length ? 'is-on' : '');
}

// --- The tabs under the recording: the text, the user's notes, questions ---
function studioTab(name) {
  studio.tab = ['text', 'notes', 'ask'].includes(name) ? name : 'text';
  try { localStorage.setItem('verbaliox_studio_tab', studio.tab); } catch (e) {}
  renderStudioTab();
  if (studio.tab === 'notes' && isRecording()) document.getElementById('studio-notes-input')?.focus();
  if (studio.tab === 'ask') document.getElementById('studio-ask-input')?.focus();
}

function renderStudioTab() {
  if (!studio.tab) {
    try { studio.tab = localStorage.getItem('verbaliox_studio_tab') || 'text'; } catch (e) { studio.tab = 'text'; }
  }
  ['text', 'notes', 'ask'].forEach(k => {
    document.getElementById(`st-pane-${k}`)?.classList.toggle('hidden', k !== studio.tab);
    const b = document.getElementById(`st-tab-${k}`);
    if (b) { b.classList.toggle('tk-on', k === studio.tab); b.setAttribute('aria-selected', String(k === studio.tab)); }
  });
}

// --- A mark: a line of the notes with the time of the recording and ⚑ (saved and analysed with them) ---
function studioMark() {
  if (!isRecording()) return;
  const ta = document.getElementById('studio-notes-input');
  if (!ta) return;
  const stamp = studioNotesStamp();
  ta.value = `${ta.value.replace(/\s+$/, '')}${ta.value.trim() ? '\n' : ''}${stamp}⚑ `;
  saveStudioNotesDraft();
  showToast(t('rdSasMarked').replace('{t}', () => stamp.replace(/[[\]\s]/g, '')));
}

// M — a mark, N — the notes, while recording in the studio and not typing
document.addEventListener('keydown', e => {
  if (state.appView !== 'studio' || !isRecording() || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  const k = e.key.toLowerCase();
  if (k === 'm' || k === 'ь') { e.preventDefault(); studioMark(); }
  if (k === 'n' || k === 'т') { e.preventDefault(); studioTab('notes'); }
});

// --- The disk: how long the free space lasts, where the recording goes ---
async function studioRenderDisk() {
  const el = document.getElementById('st-disk');
  if (!el) return;
  const disk = await fetch('/api/disk').then(r => r.json()).catch(() => null);
  const parts = [];
  if (disk && disk.free_bytes >= 0) {
    const min = recMinutesLeft(disk.free_bytes, !!document.getElementById('record-video-select')?.value);
    parts.push(t('rdSasDiskLeft').replace('{time}', () => (min >= 120 ? `${Math.floor(min / 60)} ${t('unitH')}` : `${min} ${t('unitMin')}`)));
  }
  const dir = state.system?.paths?.recordings;
  if (dir) parts.push(t('rdSasSavedTo').replace('{dir}', () => dir.split(/[\\/]/).filter(Boolean).pop() || dir));
  el.textContent = parts.join(' · ');
  el.title = dir || '';
  el.classList.toggle('text-apple-amber', !!(disk && disk.low));
}

// --- «Автоматически»: switches that are settings of the whole program ---
function studioFillAuto() {
  const s = state.system?.settings || {};
  const a = document.getElementById('st-auto-summary');
  if (a) a.checked = s.auto_summary !== 'false';
  const c = document.getElementById('st-call-record');
  if (c) c.checked = s.call_auto_record === 'true';
  const f = document.getElementById('st-meeting-follow');
  if (f) f.checked = s.meeting_follow !== 'false';
  const v = document.getElementById('st-voice-filter');
  if (v) v.checked = s.rec_voice_filter !== 'false';
  studioVoiceFilterState();
  renderStudioRail();
}

// The voice filter (app/voice_filter.py): not downloaded yet, the switch says so and offers the download
async function studioVoiceFilterState(st) {
  st = st || await fetch('/api/voice-filter/status').then(r => (r.ok ? r.json() : null)).catch(() => null);
  const note = document.getElementById('st-voice-filter-note');
  const btn = document.getElementById('st-voice-filter-download');
  if (!st || !note || !btn) return;
  const dl = st.download || {};
  note.textContent = dl.active ? t('voiceFilterDownloading').replace('{p}', () => String(dl.progress || 0))
    : !st.installed ? t('voiceFilterMissing').replace('{size}', () => String(st.size_mb))
    : ((state.system && state.system.settings) || {}).rec_voice_filter === 'false' ? t('stVoiceFilterOff') : t('stVoiceFilterHint');
  btn.classList.toggle('hidden', !!st.installed || !!dl.active || !st.can_download);
}

async function studioInstallVoiceFilter() {
  let st = await fetch('/api/voice-filter/install', { method: 'POST' }).then(r => r.json()).catch(() => null);
  studioVoiceFilterState(st);
  while (st && st.download && st.download.active) {
    await new Promise(r => setTimeout(r, 1000));
    st = await fetch('/api/voice-filter/status').then(r => r.json()).catch(() => null);
    studioVoiceFilterState(st);
  }
  if (typeof refreshVoiceFilterStatus === 'function') refreshVoiceFilterStatus();
}

async function studioSetAuto(key, on) {
  const value = on ? 'true' : 'false';
  const res = await fetch('/api/settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { [key]: value } }),
  }).catch(() => null);
  if (!res || !res.ok) {
    showToast(res ? errorText(await readJson(res), res) : t('settingsSaveFailed').replace('{why}', () => ''));
    studioFillAuto();
    return;
  }
  const data = await readJson(res);
  if (data?.settings && state.system) state.system.settings = uiSettingsOverlay(data.settings);
  // the same switch on the settings page
  const mirror = { auto_summary: 'set-auto-summary', call_auto_record: 'set-call-record', meeting_follow: 'set-meeting-follow',
    rec_voice_filter: 'set-voice-filter' }[key];
  const el = mirror && document.getElementById(mirror);
  if (el) el.checked = on;
  if (key === 'call_auto_record' && typeof renderCallSettings === 'function') renderCallSettings();
  if (key === 'auto_summary' && typeof syncAutoSummaryDeps === 'function') syncAutoSummaryDeps();
  renderStudioRail();
}

// --- A test of the microphone: three seconds recorded, then played back ---
let _micTest = null;

async function studioMicTest() {
  if (isRecording() || _micTest) return;
  const label = document.getElementById('st-mic-test-label');
  const btn = document.getElementById('st-mic-test');
  const setLabel = (key) => { if (label) label.textContent = t(key); };
  let streams = [];
  try {
    const micId = document.getElementById('record-mic-select').value || '';
    const { ctx, mixedStream, acquiredStreams } = await buildCaptureStream('mic', micId);
    streams = acquiredStreams;
    _micTest = { ctx };
    btn.disabled = true;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    ctx.createMediaStreamSource(mixedStream).connect(analyser);
    const buf = new Uint8Array(analyser.fftSize);
    const history = new Array(68).fill(0.04);
    let loudest = -60;
    const chunks = [];
    const rec = new MediaRecorder(mixedStream);
    rec.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data); };
    setLabel('rdSasMicSpeak');
    const draw = () => {
      if (!_micTest) return;
      const { db, visualAmp } = computeRmsAndDb(analyser, buf);
      loudest = Math.max(loudest, db);
      history.push(visualAmp); history.shift();
      drawLiveSoundCloudBars('record-waveform-canvas', history, accentColor());
      document.getElementById('record-level-bar').style.width = `${Math.min(100, Math.max(2, Math.round(((db + 60) / 60) * 100)))}%`;
      document.getElementById('record-db-display').textContent = `${db} dB`;
      document.getElementById('record-signal-dot').classList.toggle('on', db > -44);
      _micTest.anim = requestAnimationFrame(draw);
    };
    draw();
    rec.start();
    await new Promise(r => setTimeout(r, 3000));
    await new Promise(r => { rec.onstop = r; rec.stop(); });
    cancelAnimationFrame(_micTest.anim);
    streams.forEach(s => s.getTracks().forEach(tr => tr.stop()));
    try { ctx.close(); } catch (e) {}
    setLabel('rdSasMicListen');
    const url = URL.createObjectURL(new Blob(chunks, { type: rec.mimeType || 'audio/webm' }));
    await new Promise(r => {
      const audio = new Audio(url);
      audio.onended = r;
      audio.onerror = r;
      audio.play().catch(r);
    });
    URL.revokeObjectURL(url);
    setLabel(loudest > -44 ? 'rdSasMicOk' : 'rdSasMicQuiet');
  } catch (err) {
    streams.forEach(s => s.getTracks().forEach(tr => tr.stop()));
    showMediaError(err);
    setLabel('rdSasMicTest');
  } finally {
    _micTest = null;
    if (btn) btn.disabled = false;
    document.getElementById('record-level-bar').style.width = '2%';
    document.getElementById('record-db-display').textContent = '-60 dB';
    document.getElementById('record-signal-dot').classList.remove('on');
    nextFrame(() => drawIdleSoundCloudBars('record-waveform-canvas'));
    setTimeout(() => { if (!_micTest && label) label.textContent = t('rdSasMicTest'); }, 4000);
  }
}

// The popovers of the captions' chips close on a click elsewhere, as a menu does
document.addEventListener('click', (e) => {
  const inside = e.target instanceof Element && e.target.closest('.st-pop-wrap');
  // a click on something drawn again under it (no longer in the page: the model lists are refilled every second
  // while the popover is open) is not a click elsewhere
  // nor is an answer in a question window opened from it (a model to download: its percent shows in the popover)
  const gone = e.target instanceof Element && (!e.target.isConnected || !!e.target.closest('.modal-backdrop[role="dialog"]'));
  if (!gone && (!inside || !inside.querySelector('#st-models-pop'))) closeStudioModelsPop();
  if (!gone && (!inside || !inside.querySelector('#st-cap-more'))) closeStudioCapMore();
  // the rail's panels: not by a click in a panel, on a rail button (its own toggle), in a window opened from a panel,
  // or on a chip drawn again under the click (it is no longer in the page)
  const el = e.target instanceof Element ? e.target : null;
  if (el && (!el.isConnected || el.closest('.st-fly, .st-rail-btn, .modal-backdrop, [id^="modal-"]'))) return;
  closeStudioRail();
});
document.getElementById('record-mic-select')?.addEventListener('change', renderStudioRail);
