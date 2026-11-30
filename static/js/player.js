// Verbaliox page script, part 6 of 9: The player: transport, volume and voice enhancer (the wave: redesign_player.js).
// The parts are classic scripts sharing one global scope, loaded in order by index.html.

// The wave of the player is drawn by redesign_player.js (rpRender): these two names stay for the
// places that call them (opening a recording, its processing finishing, the video layout)
async function buildPlayerWaveformEnvelope(meeting) {
  await rpLoadMeeting(meeting);
}

function renderPlayerWaveform() {
  rpRender();
}

// --- Player Transport, Volume Control & Studio Voice Enhancer ---
function togglePlayPause() {
  const player = document.getElementById('media-player');
  if (!player) return;
  if (player.paused) player.play();
  else player.pause();
}

function skipPlayer(deltaSec) {
  const player = document.getElementById('media-player');
  if (!player) return;
  player.currentTime = Math.max(0, player.currentTime + deltaSec);
}

function seekPlayer(seconds) {
  const player = document.getElementById('media-player');
  if (!player) return;
  clearTimeout(state.voicePreviewTimer);
  const target = Math.max(0, Number(seconds) || 0);
  // Until the file's metadata is loaded (just opened, or the audio track was switched) a seek
  // can be dropped and playback starts from 0: apply it once the player knows the duration
  if (player.readyState < 1) {
    player.addEventListener('loadedmetadata', () => { player.currentTime = target; player.play(); }, { once: true });
    return;
  }
  player.currentTime = target;
  player.play();
}

function changePlayerVolume(val) {
  const v = Math.max(0, Math.min(100, Number(val)));
  state.volume = v;
  state.muted = (v === 0);
  try { localStorage.setItem('verbaliox_volume', String(v)); } catch (e) { /* this session only */ }

  const player = document.getElementById('media-player');
  if (player) {
    player.muted = state.muted;
    player.volume = v / 100;
  }
  updateVolumeUI();
}

function toggleMutePlayer() {
  state.muted = !state.muted;
  const player = document.getElementById('media-player');
  if (player) {
    player.muted = state.muted;
    if (!state.muted && state.volume === 0) {
      state.volume = 80;
      player.volume = 0.8;
    }
  }
  updateVolumeUI();
}

function updateVolumeUI() {
  const slider = document.getElementById('player-volume-slider');
  const label = document.getElementById('player-volume-label');
  const iconOn = document.getElementById('icon-vol-on');
  const iconMuted = document.getElementById('icon-vol-muted');

  const effectiveVol = state.muted ? 0 : state.volume;
  if (slider) { slider.value = effectiveVol; slider.style.setProperty('--v', `${effectiveVol}%`); }
  if (label) label.textContent = `${effectiveVol}%`;
  if (iconOn && iconMuted) {
    iconOn.classList.toggle('hidden', effectiveVol === 0);
    iconMuted.classList.toggle('hidden', effectiveVol > 0);
  }
}

function cyclePlaybackSpeed() {
  state.speedIndex = (state.speedIndex + 1) % state.playbackSpeeds.length;
  rpSetSpeed(state.playbackSpeeds[state.speedIndex]);
}

// «Студийный голос» in «Звук»: the sound while listening only; the file is not changed
function toggleStudioVoiceEnhancer(quiet) {
  const player = document.getElementById('media-player');
  if (!player) return;

  if (!window._audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    const source = ctx.createMediaElementSource(player);

    // 1. High-pass filter at 85 Hz (removes low rumble & mic hum)
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 85;

    // 2. Presence boost around 3.1 kHz (speech clarity & intelligibility)
    const presence = ctx.createBiquadFilter();
    presence.type = 'peaking';
    presence.frequency.value = 3100;
    presence.Q.value = 1.0;
    presence.gain.value = 4.5;

    // 3. Low-pass filter at 7.8 kHz (removes high hiss)
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 7800;

    // 4. Broadcast compressor (levels quiet and loud voices)
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -26;
    comp.knee.value = 18;
    comp.ratio.value = 4.5;
    comp.attack.value = 0.005;
    comp.release.value = 0.18;

    const makeupGain = ctx.createGain();
    makeupGain.gain.value = 1.45;

    window._audioCtx = ctx;
    window._audioNodes = { source, hp, presence, lp, comp, makeupGain };
  }

  state.studioVoiceActive = !state.studioVoiceActive;
  const { source, hp, presence, lp, comp, makeupGain } = window._audioNodes;
  const ctx = window._audioCtx;
  if (ctx.state === 'suspended') ctx.resume();

  source.disconnect();
  hp.disconnect();
  presence.disconnect();
  lp.disconnect();
  comp.disconnect();
  makeupGain.disconnect();

  if (state.studioVoiceActive) {
    source.connect(hp);
    hp.connect(presence);
    presence.connect(lp);
    lp.connect(comp);
    comp.connect(makeupGain);
    makeupGain.connect(ctx.destination);
  } else {
    source.connect(ctx.destination);
  }

  rpRenderSoundChip();
  if (quiet !== true) showToast(state.studioVoiceActive ? t('uiStudioVoiceEnabled') : t('uiOriginalAudio'));
}

// --- The mini player of the status bar (reported by the user: a recording played on after another section was
// opened, and nothing said what was playing or where). In sight while the recording's media has been played in
// this session and its own player is not on screen; the title leads back to it at the same moment ---
const MINI = { armed: false, shown: false, drag: false };

function miniEl(id) { return document.getElementById(id); }

// The recording the media element holds (its source names it), or null
function miniLoadedId() {
  const p = miniEl('media-player');
  const m = p && (p.currentSrc || p.getAttribute('src') || '').match(/\/api\/meetings\/(\d+)\//);
  return m ? Number(m[1]) : null;
}

function miniTitle(id) {
  const a = state.activeMeeting;
  const m = (a && a.id === id) ? a : (state.meetings || []).find(x => x.id === id);
  return (m && m.title) || t('tkUntitled');
}

// The recording's own player is on screen: its view is open (the theatre keeps the player in its own frame)
function miniOwnShown() {
  if (state.theatre) return true;
  const f = miniEl('player-footer');
  if (state.appView !== 'library' || !f) return false;
  return f.checkVisibility ? f.checkVisibility() : !!f.getClientRects().length;
}

function miniDuration(p) {
  const a = state.activeMeeting;
  return (isFinite(p.duration) && p.duration) || (a && a.id === miniLoadedId() && a.duration) || 0;
}

// Shows, hides and fills the mini player. Cheap when it stays hidden: it returns before touching the page
function miniPlayerSync(force) {
  const p = miniEl('media-player'), box = miniEl('sb-mini');
  if (!p || !box) return;
  const id = MINI.armed ? miniLoadedId() : null;
  const show = id != null && !miniOwnShown();
  if (show !== MINI.shown) {
    MINI.shown = show;
    box.classList.toggle('hidden', !show);
    force = true;
  }
  if (!show) return;
  const title = miniTitle(id);
  const tb = miniEl('sb-mini-title');
  if (force || tb.textContent !== title) {
    tb.textContent = title;
    const tip = t('miniOpen').replace('{title}', () => title);
    tb.title = tip;
    tb.setAttribute('aria-label', tip);
  }
  const playing = !p.paused && !p.ended;
  const pb = miniEl('sb-mini-play');
  if (force || pb.dataset.on !== String(playing)) {
    pb.dataset.on = String(playing);
    miniEl('sb-mini-ic-play').classList.toggle('hidden', playing);
    miniEl('sb-mini-ic-pause').classList.toggle('hidden', !playing);
    const label = t(playing ? 'miniPause' : 'miniPlay');
    pb.title = label;
    pb.setAttribute('aria-label', label);
  }
  const dur = miniDuration(p), cur = Math.min(p.currentTime || 0, dur || Infinity);
  const time = `${formatTime(cur)} / ${formatTime(dur)}`;
  const te = miniEl('sb-mini-time');
  if (te.textContent !== time) te.textContent = time;
  const tr = miniEl('sb-mini-track');
  tr.style.setProperty('--mini-pos', dur ? String(Math.max(0, Math.min(1, cur / dur))) : '0');
  tr.setAttribute('aria-valuemax', String(Math.round(dur)));
  tr.setAttribute('aria-valuenow', String(Math.round(cur)));
  tr.setAttribute('aria-valuetext', time);
  const rate = p.playbackRate || 1, sp = miniEl('sb-mini-speed');
  const normal = Math.abs(rate - 1) < 0.01;
  sp.classList.toggle('hidden', normal);
  if (!normal) {
    const label = typeof rpSpeedLabel === 'function' ? rpSpeedLabel(rate) : `${rate}×`;
    if (sp.textContent !== label) sp.textContent = label;
  }
}

// ✕: the sound stops and the mini player goes; the recording stays loaded where it was
function miniPlayerClose() {
  MINI.armed = false;
  miniEl('media-player')?.pause();
  miniPlayerSync();
}

// The title: back to the recording, on its transcript, at the moment it has reached
async function miniPlayerOpen() {
  const p = miniEl('media-player'), id = miniLoadedId();
  if (!p || id == null) return;
  if (state.activeMeeting && state.activeMeeting.id === id) {
    switchAppView('library');
    if (state.activeWorkspaceTab !== 'transcript') switchWorkspaceTab('transcript');
  } else {
    // the media of a recording that is not the open one (not expected): opened again at the same moment
    const pos = p.currentTime || 0, playing = !p.paused;
    await openMeeting(id);
    switchWorkspaceTab('transcript');
    const go = () => { p.currentTime = pos; if (playing) p.play().catch(() => {}); };
    if (p.readyState >= 1) go(); else p.addEventListener('loadedmetadata', go, { once: true });
  }
  miniPlayerSync();
  // the focus goes with it to the recording's own play button, not to the start of the page
  nextFrame(() => document.getElementById('play-pause-btn')?.focus({ preventScroll: true }));
}

function miniSeekTo(sec) {
  const p = miniEl('media-player');
  if (!p || p.readyState < 1) return;
  p.currentTime = Math.max(0, Math.min(miniDuration(p) || 0, sec));
  miniPlayerSync();
}

// The line from the keyboard: arrows 5 seconds (Shift — 15), Home / End the start and the end
function miniPlayerKey(e) {
  const p = miniEl('media-player');
  if (!p) return;
  const step = e.shiftKey ? 15 : 5;
  const to = { ArrowLeft: p.currentTime - step, ArrowDown: p.currentTime - step, ArrowRight: p.currentTime + step,
    ArrowUp: p.currentTime + step, Home: 0, End: miniDuration(p) }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  e.stopPropagation();
  miniSeekTo(to);
}

document.addEventListener('DOMContentLoaded', () => {
  const p = miniEl('media-player'), tr = miniEl('sb-mini-track');
  if (!p || !tr) return;
  p.addEventListener('play', () => { MINI.armed = true; miniPlayerSync(); });
  // another source (another recording, another track) or the end: what was played is no longer playing
  p.addEventListener('emptied', () => { MINI.armed = false; miniPlayerSync(); });
  p.addEventListener('ended', () => { MINI.armed = false; miniPlayerSync(); });
  // timeupdate comes about four times a second while it plays, and not at all while it does not
  for (const ev of ['pause', 'timeupdate', 'ratechange', 'durationchange']) p.addEventListener(ev, () => { if (MINI.armed) miniPlayerSync(); });
  // a click or a drag on the line
  const at = (e) => {
    const r = tr.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / (r.width || 1))) * miniDuration(p);
  };
  tr.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    MINI.drag = true;
    tr.setPointerCapture(e.pointerId);
    tr.classList.add('sb-mini-drag');
    miniSeekTo(at(e));
  });
  tr.addEventListener('pointermove', (e) => { if (MINI.drag) miniSeekTo(at(e)); });
  const end = () => { MINI.drag = false; tr.classList.remove('sb-mini-drag'); };
  tr.addEventListener('pointerup', end);
  tr.addEventListener('pointercancel', end);
});
