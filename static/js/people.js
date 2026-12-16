// Verbaliox page script: the speakers of a recording and the people of all recordings (package C,
// docs/redesign-plan.md). The parts are classic scripts sharing one global scope, loaded in order by index.html.
//
// «Участники»: a card per speaker (name with the directory's names to pick from, role, «Это я», a
// sample to hear, ⋯: «это один человек с…», «здесь два человека»), the voice the library knows, the
// people the calendar invited; who was mentioned; how the talk went. «Все люди»: the directory
// (app/people.py) with merging of spellings and people or departments added by hand.

// What the server knows around the open recording: calendar guests, mentions, the directory's names
// busy: whether the recording was being recognized when it was read (its voices to match change at the end)
const spCtx = { id: null, data: null, loading: null, busy: null };

async function loadSpeakersContext(force) {
  const m = state.activeMeeting;
  if (!m) return null;
  if (!force && spCtx.id === m.id && spCtx.data) return spCtx.data;
  if (!force && spCtx.id === m.id && spCtx.loading) return spCtx.loading;
  // another recording: what was read for the previous one is not this one's (its names were saved into this one)
  if (spCtx.id !== m.id) spCtx.data = null;
  spCtx.id = m.id;
  spCtx.busy = spTranscribing(m);
  const ver = spAttQ.ver;
  spCtx.loading = fetch(`/api/meetings/${m.id}/people`).then(r => r.ok ? r.json() : null).catch(() => null);
  const data = await spCtx.loading;
  spCtx.loading = null;
  if (spCtx.id === m.id) {
    let d = data || { calendar: [], mentions: [], names: [], attendees: [], matching: null };
    // the list of names changed while this was read (a save on its way or done since): the list typed stays
    if ((spAttQ.busy || spAttQ.next.has(m.id) || spAttQ.ver !== ver) && spCtx.data && spCtx.data.attendees) {
      d = { ...d, attendees: spCtx.data.attendees, attendees_saved: true };
    }
    spCtx.data = d;
  }
  return spCtx.data;
}

// The recording is being recognized (or waits for it): its speakers are not split by voice yet, a rename is
// refused by the server. The server says so (app/main.api_get_meeting); a recording read elsewhere: by its status
const SP_RECOGNIZING = ['queued', 'extracting_audio', 'transcribing', 'diarizing', 'merging', 'splitting'];
function spTranscribing(m) {
  if (!m) return false;
  return typeof m.transcribing === 'boolean' ? m.transcribing : SP_RECOGNIZING.includes(m.status);
}

// --- «Кто был на встрече»: the names typed while the recording is recognized (the calendar's invitees until
// the list is changed); after it the voices left unnamed are matched to them, one click per voice ---
function spAttendees(ctx) { return (ctx && ctx.attendees) || []; }

// The voices to name and the names of the list still free; null when there is nothing to match
function spMatchState(m, ctx) {
  if (!m || !ctx || spTranscribing(m)) return null;
  const sp = m.speakers || {};
  const used = new Set(Object.values(sp).filter(s => !spIsDefault(s.name)).map(s => String(s.name).trim().toLowerCase()));
  // the server's choice (variants of a name merged in «Все люди» count as used), less the names given since
  const free = (ctx.matching && Array.isArray(ctx.matching.left)) ? ctx.matching.left : spAttendees(ctx);
  const left = sortNames(free.filter(n => !used.has(String(n).trim().toLowerCase())));
  const unnamed = Object.keys(sp).filter(k => spIsDefault(sp[k].name));
  return left.length && unnamed.length ? { left, unnamed } : null;
}

function spRenderAttendees(m, ctx) {
  spRenderVoicesHint(m, ctx);
  const box = document.getElementById('sp-attendees');
  if (!box) return null;
  const match = spMatchState(m, ctx);
  const mode = !m ? '' : spTranscribing(m) ? 'list' : match ? 'match' : '';
  // while it is recognized the voices are not split yet: «Разделить заново» would only be refused
  document.getElementById('sp-resplit-btn')?.classList.toggle('hidden', !!m && spTranscribing(m));
  box.classList.toggle('hidden', !mode);
  if (!mode) { box.innerHTML = ''; box.dataset.mode = ''; return null; }
  if (mode === 'list') {
    // the field stays as it is (what is typed in it, the focus): only the names are drawn anew
    if (box.dataset.mode !== 'list' || box.dataset.mid !== String(m.id)) {
      box.innerHTML = `<div class="sp-att">
          <div class="sp-att-head"><h3 class="sp-h3">${escapeHtml(t('spAttTitle'))}</h3>
            <span class="sp-note">${escapeHtml(t('spAttWhy'))}</span></div>
          <div class="sp-att-chips" id="sp-att-chips"></div>
          <div class="sp-att-add">
            <input id="sp-att-input" class="an-fld sp-att-input" list="sp-names" autocomplete="off" placeholder="${escapeHtml(t('spAttPh'))}"
              aria-label="${escapeHtml(t('spAttPh'))}" ${pageCall('keydown', 'spAttKey', [{ $: 'event' }])}>
            <button class="an-btn" ${pageCall('click', 'spAttAdd')}>${escapeHtml(t('spAttAdd'))}</button>
          </div>
        </div>`;
    }
    const names = spAttendees(ctx);
    const chips = sortNames(names.map((n, i) => ({ n, i })), 'n').map(({ n, i }) => `<span class="sp-att-chip">${escapeHtml(n)}<button class="sp-att-x"
        aria-label="${escapeHtml(t('spAttRemove').replace('{name}', () => n))}" title="${escapeHtml(t('spAttRemove').replace('{name}', () => n))}"
        ${pageCall('click', 'spAttRemove', [i])}>×</button></span>`).join('');
    const from = ctx && names.length && !ctx.attendees_saved ? `<span class="sp-note">${escapeHtml(t('spAttFromCalendar'))}</span>` : '';
    document.getElementById('sp-att-chips').innerHTML = (chips || (ctx ? `<span class="sp-note">${escapeHtml(t('spAttEmpty'))}</span>` : '')) + from;
  } else {
    const sp = m.speakers || {};
    box.innerHTML = `<div class="sp-att">
        <div class="sp-att-head"><h3 class="sp-h3">${escapeHtml(t('spMatchTitle'))}</h3>
          <span class="sp-note">${escapeHtml(t('spMatchNote'))}</span></div>
        ${match.unnamed.map(id => {
          const s = sp[id];
          const color = /^#[0-9a-f]{6}$/i.test(s.color || '') ? s.color : '#0A84FF';
          return `<div class="sp-match-row" data-spk="${escapeHtml(id)}">
            <span class="sp-match-av" style="background:${spTint(color)};color:${color}">${escapeHtml(spInitial(s.name))}</span>
            <span class="sp-match-name" title="${escapeHtml(s.name || id)}">${escapeHtml(s.name || id)}</span>
            <button class="sp-match-play" title="${escapeHtml(t('tipPlayVoiceSample'))}" aria-label="${escapeHtml(t('tipPlayVoiceSample'))}"
              ${pageCall('click', 'previewSpeakerVoice', [Number(s.sample_start) || 0, Number(s.sample_end) || 5])}>${SVG_ICONS.playMini}</button>
            <div class="sp-guests">${match.left.map(n => `<button class="sp-chip" ${pageCall('click', 'spRename', [id, n])}>${escapeHtml(n)}</button>`).join('')}
              <button class="sp-chip sp-chip-other" ${pageCall('click', 'spFocusName', [id])}>${escapeHtml(t('spMatchOther'))}</button></div>
          </div>`;
        }).join('')}
      </div>`;
  }
  box.dataset.mode = mode;
  box.dataset.mid = String(m.id);
  return mode;
}

// «Расшифровка» of a finished recording: «2 голоса без имени — Сопоставить» while names of «Кто был на встрече» are
// free (asked by the user: the matching was found only on «Участники»)
function spRenderVoicesHint(m, ctx) {
  const bar = document.getElementById('tx-voices-hint');
  if (!bar) return;
  const match = m && m.status === 'completed' && m === state.activeMeeting ? spMatchState(m, ctx) : null;
  bar.classList.toggle('hidden', !match);
  if (match) document.getElementById('tx-voices-text').textContent = plural(match.unnamed.length, t('txVoicesUnnamedForms'));
}

// «Сопоставить» of that line: «Участники», at «Сопоставить голоса»
function spOpenVoiceMatch() {
  openRecordTab('speakers');
  requestAnimationFrame(() => document.getElementById('sp-attendees')?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
}

function spAttKey(ev) {
  if (ev.key === 'Enter') { ev.preventDefault(); spAttAdd(); }
}

// The list of the open recording as the server has it (and the changes since): read first when it is not yet
// (a name typed at once after the recording was opened is added to its own list, not to the previous one's)
async function spAttCurrent(m) {
  if (!(spCtx.id === m.id && spCtx.data)) await loadSpeakersContext();
  // by its id: a refresh of the recording (its progress) meanwhile is the same recording
  return state.activeMeeting?.id === m.id && spCtx.id === m.id && spCtx.data ? [...spAttendees(spCtx.data)] : null;
}

async function spAttAdd() {
  const input = document.getElementById('sp-att-input');
  const m = state.activeMeeting;
  if (!input || !m) return;
  // a few at once: «Анна, Борис» pasted from a letter
  const typed = String(input.value || '').split(/[,;\n]/).map(x => x.trim().replace(/\s+/g, ' ')).filter(Boolean);
  input.value = '';
  input.focus();
  if (!typed.length) return;
  const names = await spAttCurrent(m);
  if (!names) return;
  for (const n of typed) if (!names.some(x => x.toLowerCase() === n.toLowerCase())) names.push(n);
  spAttSave(names, m);
}

async function spAttRemove(i) {
  const m = state.activeMeeting;
  if (!m) return;
  const names = await spAttCurrent(m);
  if (!names) return;
  names.splice(i, 1);
  spAttSave(names, m);
}

// The saves go one after another and only the latest list is sent (found by a scenario: two names added quickly, the
// answer to the first came after the second and put the list back to one name; the server could keep the older one too).
// next: the latest list waiting per recording (a change of one recording does not take the place of another's)
const spAttQ = { busy: false, next: new Map(), ver: 0 };
async function spAttSave(names, m = state.activeMeeting) {
  if (!m) return;
  if (spCtx.id === m.id && spCtx.data) {  // shown at once; the server's list (cleaned) comes after
    spCtx.data = { ...spCtx.data, attendees: names, attendees_saved: true };
    if (state.activeMeeting?.id === m.id) spRenderAttendees(state.activeMeeting, spCtx.data);
  }
  spAttQ.ver++;
  spAttQ.next.delete(m.id);  // the latest list goes last
  spAttQ.next.set(m.id, names);
  if (spAttQ.busy) return;
  spAttQ.busy = true;
  try {
    while (spAttQ.next.size) {
      const [id, list] = spAttQ.next.entries().next().value;
      spAttQ.next.delete(id);
      await spAttSend(id, list);
    }
  } finally { spAttQ.busy = false; }
}

async function spAttSend(id, names) {
  const res = await fetch(`/api/meetings/${id}/attendees`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ names }),
  }).catch(() => null);
  const data = res ? await readJson(res) : {};
  if (!res || !res.ok) {
    showError(serverText(data.detail) || t('tkSaveFailed'));
    // the names shown at once were not saved: the list the server keeps instead (unless a newer one is on its way)
    if (!spAttQ.next.has(id)) spAttReload(id);
    return;
  }
  if (spAttQ.next.has(id)) return;  // a newer list is on its way: this answer is not shown
  const m = state.activeMeeting;
  if (m && m.id === id) {
    spCtx.id = m.id;
    spCtx.data = data;
    spRenderAttendees(state.activeMeeting, data);
  }
}

async function spAttReload(id) {
  const ver = spAttQ.ver;
  const data = await fetch(`/api/meetings/${id}/people`).then(r => r.ok ? r.json() : null).catch(() => null);
  const m = state.activeMeeting;
  if (!data || !m || m.id !== id || spCtx.id !== id || spAttQ.ver !== ver || spAttQ.next.has(id)) return;
  spCtx.data = data;
  spRenderAttendees(m, data);
}

// A rename tried while the recording is recognized (the server refuses it): the list of names instead
function spOfferNamesList() {
  const m = state.activeMeeting;
  if (!spTranscribing(m)) return false;
  openRecordTab('speakers');
  renderSpeakersPanel();
  setTimeout(() => document.getElementById('sp-att-input')?.focus(), 0);
  showToast(t('spAttWhy'));
  return true;
}

function spInitial(name) {
  const s = String(name || '').trim();
  const digits = s.match(/\d+$/);
  return digits && /^(Участник|Speaker)/i.test(s) ? digits[0] : (s[0] || '?').toUpperCase();
}

// --- A person's own photo (app/people.py): instead of the initials on the cards, in «Все люди» and on
// the studio's captions. Known by name (variants too), loaded once and after a change ---
const personPhotos = { map: {}, at: 0, loading: null };

async function loadPersonPhotos(force = false) {
  if (!force && personPhotos.at && Date.now() - personPhotos.at < 60e3) return personPhotos.map;
  if (!personPhotos.loading) {
    personPhotos.loading = fetch('/api/people/photos').then(r => (r.ok ? r.json() : {})).catch(() => ({}))
      .then(map => { personPhotos.map = map || {}; personPhotos.at = Date.now(); personPhotos.loading = null; return personPhotos.map; });
  }
  return personPhotos.loading;
}

function personPhotoUrl(name) {
  const n = String(name || '').trim();
  const v = n && personPhotos.map[n.toLowerCase()];
  return v ? `/api/people/photo?name=${encodeURIComponent(n)}&v=${v}` : '';
}

// The initials, or the photo when the person has one
function spFaceHtml(name, initials) {
  const url = personPhotoUrl(name);
  return url ? `<img class="sp-photo" src="${escapeHtml(url)}" alt="">` : escapeHtml(initials);
}

// A picture chosen on the computer: cut to a square from its middle, 256 px, sent as JPEG
function pickPersonPhoto(name) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    let data;
    try {
      const img = await createImageBitmap(file);
      const side = Math.min(img.width, img.height);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 256;
      canvas.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 256, 256);
      data = canvas.toDataURL('image/jpeg', 0.88);
    } catch (e) {
      showError(t('spPhotoBad'));
      return;
    }
    const res = await fetch('/api/people/photo', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, data }),
    });
    const out = await readJson(res);
    if (!res.ok) { showError(serverText(out.detail)); return; }
    personPhotosChanged(out);
    showToast(t('spPhotoSaved').replace('{name}', () => name), null, 'success');
  });
  input.click();
}

async function removePersonPhoto(name) {
  const res = await fetch(`/api/people/photo?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
  const out = await readJson(res);
  if (!res.ok) { showError(serverText(out.detail)); return; }
  personPhotosChanged(out);
}

function personPhotosChanged(map) {
  personPhotos.map = map || {};
  personPhotos.at = Date.now();
  if (state.activeMeeting) renderSpeakersPanel();
  if (document.getElementById('sp-dir-dlg')) drawDirectory();
  if (typeof capView !== 'undefined' && capView.rows.size) syncStudioCaptions();
  // «Люди» shows the new photo at once (reported by the user: it showed only after another person was opened)
  if (state.appView === 'people') { drawPeopleView(); drawPeopleCard(); }
}

document.addEventListener('DOMContentLoaded', () => { loadPersonPhotos(); });

function spTint(color) {
  const c = /^#[0-9a-f]{6}$/i.test(color || '') ? color : '#0A84FF';
  return `${c}2E`;
}

function spIsDefault(name) { return !String(name || '').trim() || /^(Участник|Speaker|SPEAKER)[ _]?\d+$/i.test(String(name).trim()); }

// Seconds and lines of every speaker, read from the transcript
function spTalk(m) {
  const out = {};
  for (const seg of m.segments || []) {
    const r = out[seg.speaker] || (out[seg.speaker] = { lines: 0, seconds: 0 });
    r.lines += 1;
    r.seconds += Math.max(0, (Number(seg.end) || 0) - (Number(seg.start) || 0));
  }
  return out;
}

function spMinutes(sec) {
  const s = Math.round(sec || 0);
  return s >= 60 ? `${Math.floor(s / 60)} ${t('unitMin')}${s % 60 ? ` ${s % 60} ${t('unitSec')}` : ''}` : `${s} ${t('unitSec')}`;
}

// Typing a name or a role: a card rebuilt now would take the input away (and what was typed)
function spTyping(box) {
  const a = document.activeElement;
  return !!a && box.contains(a) && a.tagName === 'INPUT' && a.type !== 'color';
}

// background: a refresh nobody asked for (the context arrived); it waits while a card is being typed in
function renderSpeakersPanel(opts = {}) {
  renderTalkAnalytics();
  const box = document.getElementById('speakers-list');
  const m = state.activeMeeting;
  if (!box) return;
  const speakers = (m && m.speakers) || {};
  const keys = Object.keys(speakers);
  // read anew when the recognition began or ended since: the list of names, the voices left to match
  const fresh = !!m && spCtx.id === m.id && spCtx.busy === spTranscribing(m);
  const ctx = fresh ? spCtx.data : null;
  if (m && !ctx && !(fresh && spCtx.loading)) {
    // the same recording by its id: read again while it is recognized, the object is replaced meanwhile, and the
    // list of names stayed empty (found on a PC)
    loadSpeakersContext(spCtx.id === m.id).then(() => { if (state.activeMeeting?.id === m.id) renderSpeakersPanel({ background: true }); });
  }
  const mode = spRenderAttendees(m, ctx);
  // While it is recognized every line is «Участник 1» (the voices are split at the end): no cards to rename
  box.classList.toggle('hidden', mode === 'list');
  if (mode === 'list') {
    box.innerHTML = '';
    document.getElementById('sp-mentions').innerHTML = '';
    return;
  }
  if (!keys.length) {
    box.innerHTML = `<div class="sp-empty">${escapeHtml(t('emptySpeakers'))}</div>`;
    document.getElementById('sp-mentions').innerHTML = '';
    return;
  }
  const talk = spTalk(m);
  const total = Object.values(talk).reduce((a, r) => a + r.seconds, 0) || 1;
  const names = new Set(keys.map(k => String(speakers[k].name || '').trim().toLowerCase()));
  // A name a speaker already has stays offered (one person split into two speakers): it merges them.
  // The names of «Кто был на встрече» (the calendar's invitees until it is changed); not while «Сопоставить
  // голоса» above offers them
  const guests = mode === 'match' ? [] : sortNames(spAttendees(ctx).slice(0, 10));
  const list = document.getElementById('sp-names');
  if (list && ctx) list.innerHTML = sortNames(ctx.names || [], 'name').map(p => `<option value="${escapeHtml(p.name)}"></option>`).join('');
  if (opts.background && spTyping(box)) {
    renderMentions(ctx);
    if (!box._spWait) {
      box._spWait = true;
      box.addEventListener('focusout', () => setTimeout(() => {
        box._spWait = false;
        if (state.activeMeeting === m) renderSpeakersPanel({ background: true });
      }, 0), { once: true });
    }
    return;
  }

  box.innerHTML = keys.map(id => {
    const s = speakers[id];
    const r = talk[id] || { lines: 0, seconds: 0 };
    const share = Math.round((r.seconds / total) * 100);
    const color = /^#[0-9a-f]{6}$/i.test(s.color || '') ? s.color : '#0A84FF';
    const stats = [plural(r.lines, t('turnsForms')), spMinutes(r.seconds), `${share}%`].join(' · ');
    const hints = [];
    if (s.voice_profile) hints.push(`<div class="sp-hint"><span class="sp-ok">✓</span>${escapeHtml(t('spKnownVoice'))}</div>`);
    if (s.voice_suggest) {
      const pct = s.voice_suggest.score ? ` · ${escapeHtml(t('spMatch'))} ${Math.round(s.voice_suggest.score * 100)}%` : '';
      hints.push(`<div class="sp-ask">
          <span class="flex-1">${escapeHtml(t('spLooksLike'))} <b>${escapeHtml(s.voice_suggest.name)}</b>${pct}</span>
          <button class="sp-ask-yes" ${pageCall('click', 'spRename', [id, s.voice_suggest.name])}>${escapeHtml(t('spYesThem'))}</button>
          <button class="an-btn an-btn-sm" ${pageCall('click', 'dismissVoiceSuggestion', [id])}>${escapeHtml(t('voiceSuggestNo'))}</button>
        </div>`);
    }
    if (spIsDefault(s.name) && guests.length) {
      hints.push(`<div class="sp-guests"><span class="sp-note">${escapeHtml(t('spInvited'))}</span>
          ${guests.map(g => names.has(g.toLowerCase())
            ? `<button class="sp-chip sp-chip-used" title="${escapeHtml(t('spNameUsedTip'))}" ${pageCall('click', 'spRename', [id, g])}>${escapeHtml(g)} <span aria-hidden="true">·</span> <span class="sp-chip-note">${escapeHtml(t('spNameUsed'))}</span></button>`
            : `<button class="sp-chip" ${pageCall('click', 'spRename', [id, g])}>${escapeHtml(g)}</button>`).join('')}
          <button class="sp-chip sp-chip-other" ${pageCall('click', 'spFocusName', [id])}>${escapeHtml(t('spOtherName'))}</button></div>`);
    }
    return `<div class="sp-card" data-spk="${escapeHtml(id)}">
      <div class="sp-top">
        <label class="sp-av" style="background:${spTint(color)};color:${color}" title="${escapeHtml(t('tipSpeakerColor'))}">${spFaceHtml(s.name, spInitial(s.name))}
          <input type="color" value="${escapeHtml(color)}" ${pageCall('change', 'updateSpeaker', [id, null, { $: 'value' }])} class="sp-color"></label>
        <div class="sp-main">
          <div class="sp-line">
            <input class="sp-name" value="${escapeHtml(s.name || '')}" list="sp-names" aria-label="${escapeHtml(t('spNameAria'))}"
              title="${escapeHtml(t('tipSpeakerNameInput'))}" data-spk-name="${escapeHtml(id)}"
              ${pageCall('blur', 'spRename', [id, { $: 'value' }])} ${pageCall('keydown', 'blurOnEnter', [{ $: 'event' }, { $: 'el' }])}>
            <button class="sp-me${s.is_me ? ' sp-me-on' : ''}" aria-pressed="${s.is_me ? 'true' : 'false'}" title="${escapeHtml(t('spMeTip'))}"
              ${pageCall('click', 'spToggleMe', [id])}>${escapeHtml(t('spMe'))}</button>
          </div>
          <input class="sp-role" value="${escapeHtml(s.role || '')}" placeholder="${escapeHtml(t('spRoleAdd'))}" aria-label="${escapeHtml(t('spRolePh'))}"
            ${pageCall('blur', 'spSetRole', [id, { $: 'value' }])} ${pageCall('keydown', 'blurOnEnter', [{ $: 'event' }, { $: 'el' }])}>
          <span class="sp-stats">${escapeHtml(stats)}</span>
        </div>
        <button class="an-btn" title="${escapeHtml(t('tipPlayVoiceSample'))}"
          ${pageCall('click', 'previewSpeakerVoice', [Number(s.sample_start) || 0, Number(s.sample_end) || 5])}>${SVG_ICONS.playMini}<span>${escapeHtml(t('listenBtn'))}</span></button>
        <button class="an-dots" aria-label="${escapeHtml(t('spMoreTip'))}" title="${escapeHtml(t('spMoreTip'))}" ${pageCall('click', 'openSpeakerCardMenu', [id, { $: 'el' }])}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg></button>
      </div>
      ${hints.join('')}
    </div>`;
  }).join('');
  renderMentions(ctx);
}

// People and departments named in the text who do not speak in it
function renderMentions(ctx) {
  const box = document.getElementById('sp-mentions');
  if (!box) return;
  const items = (ctx && ctx.mentions) || [];
  if (!items.length) { box.innerHTML = ''; return; }
  box.innerHTML = `<div class="sp-head sp-head-sm"><h3 class="sp-h3">${escapeHtml(t('spMentioned'))}</h3>
      <span class="sp-note">${escapeHtml(t('spMentionedNote'))}</span></div>
    <div class="sp-mgrid">${items.map(x => `<button class="sp-mrow" ${pageCall('click', 'findInTranscript', [x.name])} title="${escapeHtml(t('spFindInText'))}">
        <span class="sp-mav${x.kind === 'dept' ? ' sp-mav-dept' : ''}">${x.kind === 'dept' ? '▦' : spFaceHtml(x.name, spInitial(x.name))}</span>
        <span class="sp-mtext"><b>${escapeHtml(x.name)}</b><span>${escapeHtml(t(x.kind === 'dept' ? 'spDept' : 'spPerson'))} · ${escapeHtml(t('spTimes').replace('{n}', () => String(x.count)))}</span></span>
        <span class="sp-mtime">${formatTime(x.first_at)}</span>
      </button>`).join('')}</div>`;
}

// A new name everywhere in the recording; the old one can be brought back from the toast
async function spRename(id, value) {
  const m = state.activeMeeting;
  const s = m && (m.speakers || {})[id];
  const name = String(value || '').trim();
  if (!s || !name || name === s.name) return;
  // The name of another speaker of this recording: most likely one person split into two
  const other = Object.keys(m.speakers || {}).find(k => k !== id && String(m.speakers[k].name || '').trim().toLowerCase() === name.toLowerCase());
  if (other) {
    const merge = await confirmDialog(t('spSameNameTitle').replace('{name}', () => name), t('spSameNameText').replace('{name}', () => name),
      t('spMergeBtn'), false, { cancel: t('spSameNameKeep') });
    if (merge) { await spMerge(id, other, true); return; }
  }
  await renameSpeaker(id, name);
  loadSpeakersContext(true).then(() => { if (state.activeMeeting === m) renderSpeakersPanel({ background: true }); });
}

function spFocusName(id) {
  const el = document.querySelector(`[data-spk-name="${CSS.escape(id)}"]`);
  if (el) { el.focus(); el.select(); }
}

async function spMeta(id, body) {
  const m = state.activeMeeting;
  if (!m) return null;
  const res = await fetch(`/api/meetings/${m.id}/speakers/meta`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ speaker_id: id, ...body }),
  });
  const data = await readJson(res);
  if (!res.ok) { showError(serverText(data.detail)); return null; }
  if (body.is_me !== undefined) await spRefreshSettings();
  if (state.activeMeeting && state.activeMeeting.id === m.id) {  // the same recording, even refreshed meanwhile
    state.activeMeeting = data;
    renderSpeakersPanel();
  }
  return data;
}

function spSetRole(id, value) {
  const s = ((state.activeMeeting && state.activeMeeting.speakers) || {})[id];
  if (!s || String(value || '').trim() === String(s.role || '')) return;
  spMeta(id, { role: String(value || '').trim() });
}

// «Это я». One speaker of a recording is the user: a second one marked so is the user's voice split
// in two by the speaker detection, so it is offered to be merged into the user's card. A speaker still
// named «Участник N» takes the user's name when the app knows it (Settings «my_name»)
async function spToggleMe(id) {
  const speakers = (state.activeMeeting && state.activeMeeting.speakers) || {};
  const s = speakers[id];
  if (!s) return;
  if (!s.is_me) {
    const me = Object.keys(speakers).find(k => k !== id && speakers[k].is_me);
    if (me) { await spMerge(id, me); return; }
    if (spIsDefault(s.name)) {
      const known = String(((state.system && state.system.settings) || {}).my_name || '').split(',').map(x => x.trim()).filter(Boolean)[0];
      if (!known) { showWarning(t('spMeNeedsName')); spFocusName(id); return; }
      await updateSpeaker(id, known, null);  // not renameSpeaker: «Участник N» is no person to ask about
    }
  }
  const now = ((state.activeMeeting && state.activeMeeting.speakers) || {})[id] || s;
  if (await spMeta(id, { is_me: !s.is_me }) && !s.is_me) showToast(t('spMeSet').replace('{name}', () => now.name));
}

// ⋯ of a card: one person counted as two (merge), two counted as one (split), their lines in the text
function openSpeakerCardMenu(id, el) {
  const m = state.activeMeeting;
  const speakers = (m && m.speakers) || {};
  const s = speakers[id];
  if (!s) return;
  const others = sortNames(Object.keys(speakers).filter(k => k !== id), k => speakers[k].name || k);
  const r = el.getBoundingClientRect();
  const items = [];
  if (others.length) {
    items.push({ label: t('spSameAs'), disabled: true });
    others.forEach(k => items.push({ label: `   ${speakers[k].name || k}`, run: () => spMerge(id, k) }));
    items.push({ sep: true });
  }
  if (!spIsDefault(s.name)) {  // a photo belongs to a person, not to «Участник 2»
    items.push({ label: t(personPhotoUrl(s.name) ? 'spPhotoChange' : 'spPhoto'), run: () => pickPersonPhoto(s.name) });
    if (personPhotoUrl(s.name)) items.push({ label: t('spPhotoRemove'), run: () => removePersonPhoto(s.name) });
    items.push({ sep: true });
  }
  items.push({ label: t('spSplit'), run: () => openSplitDialog(id) },
    { label: t('spShowLines'), run: () => { openRecordTab('transcript'); state.speakerFilter = null; filterBySpeaker(id); } },
    { label: t('listenBtn'), run: () => previewSpeakerVoice(Number(s.sample_start) || 0, Number(s.sample_end) || 5) });
  setTimeout(() => openTextMenuAt(items, r.right, r.bottom + 6, { right: true }), 0);
}

async function spMerge(source, target, asked = false) {
  const m = state.activeMeeting;
  const sp = (m && m.speakers) || {};
  if (!sp[source] || !sp[target]) return;
  const ok = asked === true || await confirmDialog(t('spMergeTitle').replace('{a}', () => sp[source].name).replace('{b}', () => sp[target].name),
    t('spMergeText').replace('{b}', () => sp[target].name), t('spMergeBtn'), false);
  if (!ok) return;
  const res = await fetch(`/api/meetings/${m.id}/speakers/merge`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source, target }),
  });
  const data = await readJson(res);
  if (!res.ok) { showError(serverText(data.detail)); return; }
  spAfterTranscriptEdit(m, data);
  showToast(t('spMerged').replace('{name}', () => data.speakers[target].name));
}

function spAfterTranscriptEdit(m, data) {
  if (!state.activeMeeting || state.activeMeeting.id !== m.id) return;  // the same recording, even refreshed meanwhile
  state.activeMeeting = data;
  if (state.speakerFilter && !(data.speakers || {})[state.speakerFilter]) state.speakerFilter = null;
  renderSpeakerPillsBar();
  renderTranscript();
  renderSpeakersPanel();
  renderAnalysisNames();
}

// «Разделить заново»: the voices split again on the text there is (nothing is recognized again);
// the number said is the most there are, «Сами» lets the voices decide
function openResplitDialog() {
  const m = state.activeMeeting;
  if (!m || !(m.segments || []).length) return;
  if (!DONE_STATUSES.includes(m.status)) { showWarning(t('spResplitBusy')); return; }
  document.getElementById('sp-resplit-dlg')?.remove();
  const now = Number(m.num_speakers_hint || 0);
  const wrap = document.createElement('div');
  wrap.id = 'sp-resplit-dlg';
  wrap.className = 'fixed inset-0 modal-backdrop z-[60] flex items-center justify-center p-4';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  const opts = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => `<option value="${n}"${n === now ? ' selected' : ''}>${escapeHtml(n ? t('spResplitUpTo').replace('{n}', () => String(n)) : t('spResplitAuto'))}</option>`).join('');
  wrap.innerHTML = `<div class="an-dlg modal-card">
      ${vxHead('people', t('spResplitTitle'), { close: 'data-a="no"' })}
      <p class="an-dlg-text">${escapeHtml(t('spResplitText'))}</p>
      <label class="sp-split-name"><span>${escapeHtml(t('spResplitCount'))}</span>
        <select data-f="n" class="an-fld">${opts}</select></label>
      <div class="an-dlg-foot">
        <span class="flex-1"></span>
        <button data-a="no" class="an-btn">${escapeHtml(t('cancel'))}</button>
        <button data-a="ok" class="an-btn an-btn-primary">${escapeHtml(t('spResplitBtn'))}</button>
      </div></div>`;
  const close = () => { removeWithExit(wrap); document.removeEventListener('keydown', onKey, true); };
  const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  wrap.addEventListener('click', async e => {
    const a = e.target.closest('button[data-a]');
    if (e.target === wrap || (a && a.dataset.a === 'no')) { close(); return; }
    if (!a || a.dataset.a !== 'ok') return;
    a.disabled = true;
    const n = Number(wrap.querySelector('[data-f="n"]').value || 0);
    const res = await fetch(`/api/meetings/${m.id}/speakers/resplit`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ num_speakers: n }),
    });
    const data = await readJson(res);
    if (!res.ok) { a.disabled = false; showError(serverText(data.detail)); return; }
    close();
    await loadMeetingsList();
    if (state.activeMeeting && state.activeMeeting.id === m.id) await selectMeeting(m.id, false);
    showToast(t('spResplitStarted'));
  });
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(wrap);
  wrap.querySelector('[data-f="n"]').focus();
}

// «Здесь два человека»: the lines the other person said go to a new speaker
function openSplitDialog(id) {
  const m = state.activeMeeting;
  const s = m && (m.speakers || {})[id];
  if (!s) return;
  const lines = (m.segments || []).map((seg, i) => ({ seg, i })).filter(x => x.seg.speaker === id);
  if (lines.length < 2) { showWarning(t('spSplitFew')); return; }
  document.getElementById('sp-split-dlg')?.remove();
  const wrap = document.createElement('div');
  wrap.id = 'sp-split-dlg';
  wrap.className = 'fixed inset-0 modal-backdrop z-[60] flex items-center justify-center p-4';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  wrap.innerHTML = `<div class="an-dlg sp-dlg-split modal-card">
      ${vxHead('people', t('spSplitTitle'), { close: 'data-a="no"' })}
      <p class="an-dlg-text">${escapeHtml(t('spSplitText').replace('{name}', () => s.name))}</p>
      <div class="sp-lines">${lines.map(x => `<label class="sp-lrow">
          <input type="checkbox" data-pos="${x.i}">
          <span class="sp-ltime">${formatTime(x.seg.start)}</span>
          <span class="sp-ltext">${escapeHtml(x.seg.text || '')}</span>
          <button type="button" class="sp-lplay" data-play="${Number(x.seg.start) || 0}" title="${escapeHtml(t('listenBtn'))}">▶</button>
        </label>`).join('')}</div>
      <label class="sp-split-name"><span>${escapeHtml(t('spSecondPerson'))}</span>
        <input data-f="name" class="an-fld" list="sp-names" placeholder="${escapeHtml(t('spNamePh'))}"></label>
      <div class="an-dlg-foot">
        <span class="sp-note" data-f="count"></span><span class="flex-1"></span>
        <button data-a="no" class="an-btn">${escapeHtml(t('cancel'))}</button>
        <button data-a="ok" class="an-btn an-btn-primary" disabled>${escapeHtml(t('spSplitBtn'))}</button>
      </div></div>`;
  const count = () => {
    const n = wrap.querySelectorAll('input[data-pos]:checked').length;
    wrap.querySelector('[data-f="count"]').textContent = t('spPicked').replace('{n}', () => String(n)).replace('{total}', () => String(lines.length));
    wrap.querySelector('[data-a="ok"]').disabled = n === 0 || n === lines.length;
  };
  wrap.addEventListener('change', count);
  wrap.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (e.target === wrap || (b && b.dataset.a === 'no')) { wrap.remove(); return; }
    if (b && b.dataset.play !== undefined) { e.preventDefault(); previewSpeakerVoice(Number(b.dataset.play), Number(b.dataset.play) + 6); return; }
    if (!b || b.dataset.a !== 'ok') return;
    const positions = [...wrap.querySelectorAll('input[data-pos]:checked')].map(x => Number(x.dataset.pos));
    const res = await fetch(`/api/meetings/${m.id}/speakers/split`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speaker_id: id, positions, new_name: wrap.querySelector('[data-f="name"]').value }),
    });
    const data = await readJson(res);
    if (!res.ok) { showError(serverText(data.detail)); return; }
    wrap.remove();
    spAfterTranscriptEdit(m, data);
    showToast(t('spSplitDone').replace('{n}', () => String(positions.length)));
  });
  document.body.appendChild(wrap);
  count();
}

// --- How the talk went: numbers, the share of time, who spoke when (click: hear it), interruptions ---
async function renderTalkAnalytics() {
  const box = document.getElementById('talk-analytics');
  const m = state.activeMeeting;
  if (!box || !m || !(m.segments || []).length) { if (box) box.innerHTML = ''; return; }
  // drawn when the tab is shown (switchWorkspaceTab): each opening of a recording asked for its analytics and drew a
  // bar for each of its phrases, 2700 for a three-hour meeting, into the hidden tab (audit В22)
  if (state.activeWorkspaceTab !== 'speakers') {
    if (box.dataset.mid !== String(m.id)) box.innerHTML = '';
    box.dataset.stale = '1';
    return;
  }
  box.dataset.stale = '';
  box.dataset.mid = String(m.id);
  const a = await fetch(`/api/meetings/${m.id}/analytics`).then(r => r.ok ? r.json() : null).catch(() => null);
  if (!a || state.activeMeeting !== m) return;
  const segs = m.segments || [];
  const dur = Number(m.duration) || Math.max(...segs.map(s => Number(s.end) || 0), 1);
  const speakers = m.speakers || {};
  const color = (id) => (speakers[id] && /^#[0-9a-f]{6}$/i.test(speakers[id].color || '') ? speakers[id].color : '#8E8E93');
  const name = (id) => (speakers[id] && speakers[id].name) || id;
  // Who cut in on whom: a line that starts before the other's line ends
  const pairs = {};
  for (let i = 1; i < segs.length; i++) {
    const p = segs[i - 1], c = segs[i];
    if (p.speaker !== c.speaker && (Number(c.start) || 0) < (Number(p.end) || 0) - 0.2) {
      const k = `${c.speaker}→${p.speaker}`;
      pairs[k] = (pairs[k] || 0) + 1;
    }
  }
  const metric = (value, label) => `<div class="sp-metric"><b>${escapeHtml(value)}</b><span>${escapeHtml(label)}</span></div>`;
  const questions = a.speakers.reduce((x, r) => x + (r.questions || 0), 0);
  const longest = a.longest_monologues && a.longest_monologues[0];
  const ids = Object.keys(speakers);
  const lanes = ids.map(id => {
    const bars = segs.filter(s => s.speaker === id).map(s => {
      const left = ((Number(s.start) || 0) / dur) * 100, w = Math.max(0.25, (((Number(s.end) || 0) - (Number(s.start) || 0)) / dur) * 100);
      return `<span style="left:${left.toFixed(2)}%;width:${w.toFixed(2)}%;background:${color(id)}"></span>`;
    }).join('');
    return `<div class="sp-lane-row"><span class="sp-lane-name" style="color:${color(id)}">${escapeHtml(name(id))}</span>
      <button class="sp-lane" aria-label="${escapeHtml(t('spLaneAria'))}" ${pageCall('click', 'spSeekLane', [{ $: 'event' }])}>${bars}</button></div>`;
  }).join('');
  const ticks = [0, 1 / 3, 2 / 3, 1].map(f => `<span>${formatTime(dur * f)}</span>`).join('');
  const pairRows = Object.entries(pairs).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([k, n]) => {
    const [from, to] = k.split('→');
    return `<div class="sp-int"><span style="color:${color(from)}">${escapeHtml(name(from))}</span><span class="sp-arrow">→</span>
      <span style="color:${color(to)}">${escapeHtml(name(to))}</span><span class="sp-fill"></span><span class="sp-num">${n}</span></div>`;
  }).join('');
  box.innerHTML = `<h2 class="sp-h2">${escapeHtml(t('spHowTalk'))}</h2>
    <div class="sp-metrics">
      ${metric(spMinutes(a.talk_seconds), t('analyticsTalk'))}${metric(`${a.silence_share}%`, t('analyticsSilence'))}
      ${metric(String(a.turns), t('spTurnsLabel'))}${metric(spMinutes(a.avg_turn), t('spAvgTurn'))}
      ${metric(String(questions), t('spQuestions'))}${metric(longest ? spMinutes(longest.seconds) : '—', t('spLongest'))}
    </div>
    <div class="sp-card2"><span class="sp-cap">${escapeHtml(t('spShare'))}</span>
      <div class="sp-sharebar">${a.speakers.map(r => `<span style="width:${Number(r.share) || 0}%;background:${cssColor(r.color, '#8E8E93')}" title="${escapeHtml(r.name)} ${Number(r.share) || 0}%"></span>`).join('')}</div>
      <div class="sp-legend">${a.speakers.map(r => `<span><i style="background:${cssColor(r.color, '#8E8E93')}"></i>${escapeHtml(r.name)} <em>${Number(r.share) || 0}%</em></span>`).join('')}</div>
    </div>
    <div class="sp-card2"><span class="sp-cap">${escapeHtml(t('spWhoWhen'))} <em>· ${escapeHtml(t('spWhoWhenHint'))}</em></span>
      ${lanes}<div class="sp-lane-row sp-ticks"><span></span><span class="sp-tickline">${ticks}</span></div>
    </div>
    ${pairRows ? `<div class="sp-card2"><span class="sp-cap">${escapeHtml(t('spInterrupts'))}</span>${pairRows}</div>` : ''}
    ${a.longest_monologues.length ? `<div class="sp-card2"><span class="sp-cap">${escapeHtml(t('analyticsMonologues'))}</span>${a.longest_monologues.map(x =>
      `<div class="sp-int"><button class="an-tc" ${pageCall('click', 'seekPlayer', [Number(x.start) || 0])}>${formatTime(x.start)}</button>
        <span>${escapeHtml(x.name)}</span><span class="sp-fill"></span><span class="sp-num">${escapeHtml(spMinutes(x.seconds))}</span></div>`).join('')}</div>` : ''}`;
}

// A click on a lane: the player goes to that moment
function spSeekLane(ev) {
  const m = state.activeMeeting;
  const el = ev.currentTarget;
  if (!m || !el) return;
  const r = el.getBoundingClientRect();
  const segs = m.segments || [];
  const dur = Number(m.duration) || Math.max(...segs.map(s => Number(s.end) || 0), 1);
  const ratio = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width)));
  seekPlayer(ratio * dur);
}

// --- «Все люди»: everyone the library knows, people and departments, with merging ---
const dir = { items: [], tab: 'person', q: '', picked: [], adding: false };

async function openPeopleDirectory() {
  document.getElementById('sp-dir-dlg')?.remove();
  dir.picked = [];
  dir.q = '';
  dir.adding = false;
  const wrap = document.createElement('div');
  wrap.id = 'sp-dir-dlg';
  wrap.className = 'fixed inset-0 modal-backdrop z-[60] flex items-center justify-center p-4';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  wrap.innerHTML = `<div class="an-dlg sp-dir modal-card">
      ${vxHead('people', t('spAllPeople'), { close: 'data-a="close"' })}
      <p class="an-dlg-text">${escapeHtml(t('spDirText'))}</p>
      <div class="sp-dir-bar">
        <div class="sp-seg" role="radiogroup" aria-label="${escapeHtml(t('spDirWho'))}" data-f="tabs"></div>
        <label class="sp-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg>
          <input data-f="q" placeholder="${escapeHtml(t('spFind'))}" aria-label="${escapeHtml(t('spFind'))}"></label>
        <button data-a="merge" class="an-btn an-btn-primary" disabled></button>
      </div>
      <div class="sp-dir-head"><span></span><span></span><span>${escapeHtml(t('spColName'))}</span><span>${escapeHtml(t('spColWhere'))}</span><span>${escapeHtml(t('spColVoice'))}</span><span>${escapeHtml(t('spColTasks'))}</span><span></span></div>
      <div class="sp-dir-list" data-f="list"></div>
      <div class="an-dlg-foot" data-f="foot"></div></div>`;
  document.body.appendChild(wrap);
  wrap.addEventListener('input', e => {
    if (e.target.dataset.f === 'q') { dir.q = e.target.value; drawDirectory(); }
  });
  wrap.addEventListener('change', e => {
    const k = e.target.dataset.pick;
    if (k === undefined) return;
    dir.picked = e.target.checked ? dir.picked.concat(k) : dir.picked.filter(x => x !== k);
    drawDirectory();
  });
  wrap.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.stopPropagation(); wrap.remove(); }
    if (e.key === 'Enter' && e.target.dataset.f === 'new') wrap.querySelector('[data-a="add-ok"]')?.click();
  });
  wrap.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (e.target === wrap || (b && b.dataset.a === 'close')) { wrap.remove(); return; }
    const name = e.target.closest('[data-card]');
    if (name) { e.preventDefault(); openPersonCard(name.dataset.card); return; }  // the row is a label: no tick
    if (!b) return;
    if (b.dataset.tab) { dir.tab = b.dataset.tab; dir.picked = []; drawDirectory(); return; }
    if (b.dataset.a === 'merge') { await dirMerge(); return; }
    if (b.dataset.a === 'add') { dir.adding = true; drawDirectory(); wrap.querySelector('[data-f="new"]')?.focus(); return; }
    if (b.dataset.a === 'add-no') { dir.adding = false; drawDirectory(); return; }
    if (b.dataset.a === 'add-ok') { await dirAdd(wrap.querySelector('[data-f="new"]').value); return; }
    if (b.dataset.me !== undefined) { await dirUpdate({ name: b.dataset.me, is_me: b.dataset.on !== '1' }); return; }
    if (b.dataset.photo !== undefined) {
      e.preventDefault();  // the row is a label: its checkbox stays as it is
      const name = b.dataset.photo;
      if (!personPhotoUrl(name)) { pickPersonPhoto(name); return; }
      const r = b.getBoundingClientRect();
      openTextMenuAt([{ label: t('spPhotoChange'), run: () => pickPersonPhoto(name) },
        { label: t('spPhotoRemove'), run: () => removePersonPhoto(name) }], r.right, r.bottom + 4, { right: true });
      return;
    }
    if (b.dataset.edit !== undefined) {
      const p = dir.items.find(x => x.name === b.dataset.edit);
      const name = await askText(t('spDirRename').replace('{name}', () => p.name), p.name);
      if (name === null || !name.trim() || name.trim() === p.name) return;
      const role = await askText(t('spDirRole').replace('{name}', () => name.trim()), p.role || '');
      await dirUpdate({ name: p.name, new_name: name.trim(), ...(role !== null ? { role } : {}) });
    }
  });
  await loadDirectory();
}

async function loadDirectory() {
  const res = await fetch('/api/people/directory');
  dir.items = res.ok ? await res.json() : [];
  contacts.list = dir.items;  // the names the analysis links (app.js markPeople)
  contacts.at = Date.now();
  drawDirectory();
}

// --- «Контакты»: the directory from the sidebar, a person's card, the names of the analysis as links
// (asked by the user: a person named in a summary opens their card, with their recordings and tasks) ---
// openContacts: the section «Люди» (below)

const contacts = { list: null, at: 0, loading: null };

async function loadContacts(force = false) {
  if (!force && contacts.list && Date.now() - contacts.at < 60e3) return contacts.list;
  if (!contacts.loading) {
    contacts.loading = fetch('/api/people/directory').then(r => (r.ok ? r.json() : [])).catch(() => [])
      .then(list => { contacts.list = list || []; contacts.at = Date.now(); contacts.loading = null; return contacts.list; });
  }
  return contacts.loading;
}

function pcDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(state.uiLang === 'en' ? 'en-GB' : 'ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
}

let pcShown = '';  // the person whose card is open (tasks.js assignTask draws it again after a change)
async function openPersonCard(name) {
  const res = await fetch(`/api/people/card?name=${encodeURIComponent(name)}`);
  const data = await readJson(res);
  if (!res.ok) { showError(serverText(data.detail)); return; }
  await loadPersonPhotos();
  document.getElementById('pc-dlg')?.remove();
  const p = data.person;
  pcShown = p.name;
  const wrap = document.createElement('div');
  wrap.id = 'pc-dlg';
  wrap.className = 'fixed inset-0 modal-backdrop z-[62] flex items-center justify-center p-4';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  const rec = (r, extra = '') => `<button class="pc-rec" data-open="${Number(r.meeting_id)}" data-at="${Number(r.first_at || 0)}">
      <span class="pc-rec-date">${escapeHtml(pcDate(r.date))}</span><span class="pc-rec-title">${escapeHtml(r.title || '')}</span>${extra}</button>`;
  const group = (key, rows, fmt) => (rows.length ? `<section class="pc-sec"><h3>${escapeHtml(t(key))} <span>${rows.length}</span></h3>
      <div class="pc-list">${rows.map(fmt).join('')}</div></section>` : '');
  const open = data.tasks.filter(x => x.status !== 'done');
  const done = data.tasks.length - open.length;
  // a task: its words open the recording at its moment; «Передать…» gives it to someone else (the same
  // list of people as on the Tasks page)
  const task = x => `<div class="pc-task-row"><button class="pc-task" data-task-meeting="${Number(x.meeting_id || 0)}" data-at="${Number(x.at || 0)}" ${x.meeting_id ? '' : 'disabled'}>
      <span class="pc-task-what">${escapeHtml(x.what)}</span>
      <span class="pc-task-meta">${escapeHtml([x.due_date ? pcDate(x.due_date) : '', x.meeting_title || ''].filter(Boolean).join(' · '))}</span></button>
      <button class="pc-reassign" data-reassign="${Number(x.id)}" title="${escapeHtml(t('tkAssignTitle'))}" aria-haspopup="true">${escapeHtml(t('pcReassign'))}</button></div>`;
  const sub = [p.role, (p.aliases || []).length ? `${t('spAlso')}: ${p.aliases.join(', ')}` : ''].filter(Boolean).join(' · ');
  const nothing = !data.spoke.length && !data.invited.length && !data.mentioned.length;
  wrap.innerHTML = `<div class="an-dlg pc-card modal-card">
      <div class="pc-head">
        <span class="sp-mav pc-ava">${spFaceHtml(p.name, spInitial(p.name))}</span>
        <div class="pc-who"><h2>${escapeHtml(p.name)}${p.is_me ? ` <em>${escapeHtml(t('spMe'))}</em>` : ''}</h2>${sub ? `<span>${escapeHtml(sub)}</span>` : ''}</div>
        <button data-a="close" class="vx-x" title="${escapeHtml(t('close'))}" aria-label="${escapeHtml(t('close'))}">✕</button>
      </div>
      <div class="pc-actions">
        <button data-a="task" class="an-btn an-btn-primary">${VX_PLUS}${escapeHtml(t('pcTask'))}</button>
        <button data-a="edit" class="an-btn">${escapeHtml(t('pcEdit'))}</button>
        <button data-a="photo" class="an-btn">${escapeHtml(t(personPhotoUrl(p.name) ? 'spPhotoChange' : 'spPhoto'))}</button>
      </div>
      <div class="pc-body">
        <section class="pc-sec"><h3>${escapeHtml(t('pcTasks'))} <span>${open.length}${done ? ` · ${escapeHtml(t('pcDoneN').replace('{n}', () => String(done)))}` : ''}</span></h3>
          ${open.length ? `<div class="pc-list">${open.map(task).join('')}</div>` : `<p class="pc-empty">${escapeHtml(t('pcNoTasks'))}</p>`}</section>
        ${group('pcSpoke', data.spoke, r => rec(r))}
        ${group('pcMentioned', data.mentioned, r => rec(r, `<span class="pc-rec-n">${escapeHtml(t('pcTimes').replace('{n}', () => String(r.count)))}</span>`))}
        ${group('pcInvited', data.invited, r => rec(r))}
        ${nothing ? `<p class="pc-empty">${escapeHtml(t('pcNothing'))}</p>` : ''}
      </div></div>`;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  const closeAll = () => { close(); document.getElementById('sp-dir-dlg')?.remove(); };
  wrap.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  wrap.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (e.target === wrap || (b && b.dataset.a === 'close')) { close(); return; }
    if (!b) return;
    if (b.dataset.reassign) { e.stopPropagation(); await tkPickerFor(Number(b.dataset.reassign), { stopPropagation() {}, currentTarget: b }, openTaskAssign); return; }
    if (b.dataset.open) { closeAll(); switchAppView('library'); await selectMeetingAndSeek(Number(b.dataset.open), Number(b.dataset.at) || 0); return; }
    if (b.dataset.taskMeeting && Number(b.dataset.taskMeeting)) {
      closeAll(); switchAppView('library'); await selectMeetingAndSeek(Number(b.dataset.taskMeeting), Number(b.dataset.at) || 0); return;
    }
    if (b.dataset.a === 'task') {
      const what = await askText(t('pcTaskAsk').replace('{name}', () => p.name), '');
      if (!what || !what.trim()) return;
      const r = await fetch('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ what: what.trim(), who: p.name }) });
      const made = await readJson(r);
      if (!r.ok) { showError(serverText(made.detail)); return; }
      showToast(t('pcTaskMade'), null, 'success');
      if (typeof loadTasks === 'function' && state.appView === 'tasks') loadTasks();
      openPersonCard(p.name);
      return;
    }
    if (b.dataset.a === 'edit') {
      const newName = await askText(t('spDirRename').replace('{name}', () => p.name), p.name);
      if (newName === null || !newName.trim()) return;
      const role = await askText(t('spDirRole').replace('{name}', () => newName.trim()), p.role || '');
      if (!(await dirUpdate({ name: p.name, ...(newName.trim() !== p.name ? { new_name: newName.trim() } : {}), ...(role !== null ? { role } : {}) }))) return;
      openPersonCard(newName.trim());
      return;
    }
    if (b.dataset.a === 'photo') { pickPersonPhoto(p.name); }
  });
  wrap.querySelector('[data-a="task"]').focus();
}

function drawDirectory() {
  const wrap = document.getElementById('sp-dir-dlg');
  if (!wrap) return;
  const n = (kind) => dir.items.filter(p => p.kind === kind).length;
  wrap.querySelector('[data-f="tabs"]').innerHTML = [['person', t('spPeople')], ['dept', t('spDepts')]].map(([k, label]) =>
    `<button role="radio" aria-checked="${dir.tab === k}" data-tab="${k}" class="sp-seg-btn${dir.tab === k ? ' sp-seg-on' : ''}">${escapeHtml(label)} <span>${n(k)}</span></button>`).join('');
  const q = dir.q.trim().toLowerCase();
  const rows = dirSorted(dir.items.filter(p => p.kind === dir.tab && (!q || p.name.toLowerCase().includes(q) || (p.aliases || []).some(a => a.toLowerCase().includes(q)) || (p.role || '').toLowerCase().includes(q))));
  const where = (p) => [p.recordings ? t('spInRecords').replace('{n}', () => String(p.recordings)) : '', p.calendar ? t('spInCalendar') : '', p.tasks && !p.recordings ? t('spInTasks') : '']
    .filter(Boolean).join(' · ') || t('spAddedByHand');
  wrap.querySelector('[data-f="list"]').innerHTML = rows.map(p => {
    const on = dir.picked.includes(p.name);
    const sub = [p.role, (p.aliases || []).length ? `${t('spAlso')}: ${p.aliases.join(', ')}` : ''].filter(Boolean).join(' · ');
    return `<label class="sp-drow${on ? ' sp-drow-on' : ''}">
        <input type="checkbox" data-pick="${escapeHtml(p.name)}" ${on ? 'checked' : ''} aria-label="${escapeHtml(t('spPick'))}">
        <span class="sp-mav${p.kind === 'dept' ? ' sp-mav-dept' : ''}">${p.kind === 'dept' ? '▦' : spFaceHtml(p.name, spInitial(p.name))}</span>
        <span class="sp-dname"><b class="sp-dlink" data-card="${escapeHtml(p.name)}" title="${escapeHtml(t('pcOpenTip'))}">${escapeHtml(p.name)}${p.is_me ? ` <em>${escapeHtml(t('spMe'))}</em>` : ''}</b><span>${escapeHtml(sub)}</span></span>
        <span class="sp-dcell">${escapeHtml(where(p))}</span>
        <span class="sp-dcell${p.voice ? ' sp-voice' : ''}">${escapeHtml(p.voice ? `● ${t('spSample')}` : '—')}</span>
        <span class="sp-dcell sp-dtasks">${p.tasks || '—'}</span>
        <span class="sp-dact">
          ${p.kind === 'person' ? `<button class="sp-dbtn" data-me="${escapeHtml(p.name)}" data-on="${p.is_me ? '1' : ''}" title="${escapeHtml(t('spMeTip'))}">${escapeHtml(t(p.is_me ? 'spNotMe' : 'spMe'))}</button>` : ''}
          ${p.kind === 'person' ? `<button class="sp-dbtn" data-photo="${escapeHtml(p.name)}" title="${escapeHtml(t(personPhotoUrl(p.name) ? 'spPhotoChange' : 'spPhoto'))}">📷</button>` : ''}
          <button class="sp-dbtn" data-edit="${escapeHtml(p.name)}" title="${escapeHtml(t('spDirEditTip'))}">✎</button>
        </span>
      </label>`;
  }).join('') || `<div class="sp-empty">${escapeHtml(t(q ? 'spNothingFound' : 'spDirEmpty'))}</div>`;
  const merge = wrap.querySelector('[data-a="merge"]');
  merge.disabled = dir.picked.length < 2;
  merge.textContent = dir.picked.length >= 2 ? t('spMergeN').replace('{n}', () => String(dir.picked.length)) : t('spMergeBtn');
  merge.title = t('spMergeTip');
  wrap.querySelector('[data-f="foot"]').innerHTML = dir.adding
    ? `<input data-f="new" class="an-fld sp-new" maxlength="120" placeholder="${escapeHtml(t(dir.tab === 'dept' ? 'spNewDeptPh' : 'spNamePh'))}">
       <button data-a="add-ok" class="an-btn an-btn-primary">${escapeHtml(t('spAdd'))}</button><button data-a="add-no" class="an-btn">${escapeHtml(t('cancel'))}</button>`
    : `<button data-a="add" class="an-btn">${VX_PLUS}${escapeHtml(t(dir.tab === 'dept' ? 'spAddDept' : 'spAddPerson'))}</button>
       <span class="flex-1"></span><span class="sp-note">${escapeHtml(t('spVoiceLocal'))}</span>`;
}

async function dirAdd(name) {
  if (!String(name || '').trim()) return;
  const res = await fetch('/api/people/directory', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, kind: dir.tab }),
  });
  const data = await readJson(res);
  if (!res.ok) { showError(serverText(data.detail)); return false; }
  dir.adding = false;
  await loadDirectory();
  spCtx.data = null;
  return true;
}

async function dirUpdate(body) {
  const res = await fetch('/api/people/directory', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await readJson(res);
  if (!res.ok) { showError(serverText(data.detail)); return false; }
  if (body.is_me !== undefined || body.new_name) await spRefreshSettings();
  await loadDirectory();
  spCtx.data = null;
  return true;
}

// «Это я» writes the setting my_name on the server (the home page and the tasks read it): fetch it back
async function spRefreshSettings() {
  const res = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: {} }) });
  const data = await readJson(res);
  if (res.ok && state.system) state.system.settings = uiSettingsOverlay(data.settings);
}

async function dirMerge() {
  if (dir.picked.length < 2) return;
  const [keep, ...rest] = dir.picked;
  const ok = await confirmDialog(t('spDirMergeTitle').replace('{name}', () => keep),
    t('spDirMergeText').replace('{names}', () => rest.join(', ')).replace('{name}', () => keep), t('spMergeBtn'), false);
  if (!ok) return;
  // The button says the merge is on its way (with a large library it takes a moment)
  const btn = document.querySelector('#sp-dir-dlg [data-a="merge"]');
  if (btn) { btn.disabled = true; btn.textContent = t('spDirMerging'); }
  let res, data;
  try {
    res = await fetch('/api/people/merge', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ names: dir.picked }),
    });
    data = await readJson(res);
  } finally {
    if (btn) btn.disabled = false;
  }
  if (!res.ok) { showError(serverText(data.detail)); drawDirectory(); return; }
  dir.picked = [];
  await loadDirectory();
  spCtx.data = null;
  showToast(t('spDirMerged').replace('{name}', () => data.name));
}

// --- «Люди»: a section of the rail («Пульт встреч», stage 6). The directory on the left (the same list as the
// window «Контакты», dir.items), the card of the one chosen on the right in cards with the icon of their kind ---
const PV = { sel: '', card: null, q: '' };

async function renderPeopleView(rise = false) {
  await loadPersonPhotos();
  await loadDirectory();
  const shown = pvRows();
  if (!PV.sel || !dir.items.some(p => p.name === PV.sel)) PV.sel = (shown[0] || {}).name || '';
  drawPeopleView();
  await pvLoadCard();
  // the list comes in with the section itself (the rows rising again after the section's own motion jerked the list
  // twice: reported by the user); pultRise keeps the rule for every section
  if (rise) pultRise(document.getElementById('people-view'), '#pv-card .pcard');
}

function pvRows() {
  const q = PV.q.trim().toLowerCase();
  return dirSorted(dir.items.filter(p => p.kind === dir.tab && (!q || p.name.toLowerCase().includes(q)
    || (p.aliases || []).some(a => a.toLowerCase().includes(q)) || (p.role || '').toLowerCase().includes(q))));
}

// The directory as «Люди» and «Контакты» list it: the user («Я») first, then everyone in alphabetical order (asked by
// the user; the server sends the ones met most often first, the order the menus pick their few from)
function dirSorted(rows) {
  return [...rows.filter(p => p.is_me), ...sortNames(rows.filter(p => !p.is_me), 'name')];
}

function drawPeopleView() {
  if (state.appView !== 'people') return;
  const n = kind => dir.items.filter(p => p.kind === kind).length;
  document.getElementById('pv-sub').textContent = plural(n('person'), t('pvPeopleForms'));
  document.getElementById('pv-tabs').innerHTML = [['person', t('spPeople')], ['dept', t('spDepts')]].map(([k, label]) =>
    `<button role="radio" aria-checked="${dir.tab === k}" class="tk-seg-btn${dir.tab === k ? ' tk-on' : ''}" ${pageCall('click', 'setPeopleTab', [k])}>${escapeHtml(label)} <span class="tk-chip-n">${n(k)}</span></button>`).join('');
  // «＋ Человек» or «＋ Отдел»: the button adds what the tab lists
  const add = document.getElementById('pv-add-label');
  if (add) add.textContent = t(dir.tab === 'dept' ? 'pvAddDept' : 'pvAdd');
  const rows = pvRows();
  const where = p => (p.recordings ? plural(p.recordings, t('dcRecForms')) : p.calendar ? t('spInCalendar') : t('spAddedByHand'));
  document.getElementById('pv-list').innerHTML = rows.map(p => {
    const on = dir.picked.includes(p.name);
    return `<div class="pv-row${p.name === PV.sel ? ' pv-sel' : ''}" role="button" tabindex="0"${p.name === PV.sel ? ' aria-current="true"' : ''} ${pageCall('click', 'selectPerson', [p.name])}>
      <input type="checkbox" class="tk-check" ${on ? 'checked' : ''} ${pageCall('click', 'stopEvent', [{ $: 'event' }])} ${pageCall('change', 'pickPerson', [p.name, { $: 'checked' }])} aria-label="${escapeHtml(t('spPick'))}" title="${escapeHtml(t('spMergeTip'))}">
      <span class="sp-mav${p.kind === 'dept' ? ' sp-mav-dept' : ''}">${p.kind === 'dept' ? '▦' : spFaceHtml(p.name, spInitial(p.name))}</span>
      <span class="pv-row-t"><b>${escapeHtml(p.name)}${p.is_me ? ` <em>${escapeHtml(t('spMe'))}</em>` : ''}</b><span>${escapeHtml(p.role || (p.aliases || []).join(', ') || '')}</span></span>
      <span class="pv-row-n">${escapeHtml(where(p))}</span>
    </div>`;
  }).join('') || `<div class="sp-empty">${escapeHtml(t(PV.q ? 'spNothingFound' : 'spDirEmpty'))}</div>`;
  const merge = document.getElementById('pv-merge');
  merge.classList.toggle('hidden', dir.picked.length < 2);
  merge.textContent = t('spMergeN').replace('{n}', () => String(dir.picked.length));
}

async function pvLoadCard() {
  const box = document.getElementById('pv-card');
  if (!PV.sel) { PV.card = null; box.innerHTML = `<div class="sp-empty">${escapeHtml(t('spDirEmpty'))}</div>`; return; }
  const name = PV.sel;
  PV.card = null;  // while the next one loads, the card's actions must not reach the previous person
  const res = await fetch(`/api/people/card?name=${encodeURIComponent(name)}`).catch(() => null);
  const data = res ? await readJson(res) : null;
  if (PV.sel !== name) return;  // another person chosen meanwhile: this late answer is not theirs
  if (!res || !res.ok) { box.innerHTML = `<div class="sp-empty">${escapeHtml(serverText(data && data.detail) || t('errorGeneric'))}</div>`; return; }
  PV.card = data;
  drawPeopleCard();
}

// The card: the face, the name and role, the actions; the open tasks, then the recordings by how the person is in them
function drawPeopleCard() {
  const data = PV.card;
  if (!data) return;
  const p = data.person;
  const open = data.tasks.filter(x => x.status !== 'done');
  const done = data.tasks.length - open.length;
  const rec = (r, extra = '') => `<button class="pv-rec" ${pageCall('click', 'openPersonRecord', [Number(r.meeting_id), Number(r.first_at || 0)])}>
      <span class="pv-rec-t">${escapeHtml(r.title || '')}</span>${extra}<span class="pv-rec-d">${escapeHtml(pcDate(r.date))}</span></button>`;
  const task = x => `<div class="pv-task">
      <button class="pv-task-t" ${x.meeting_id ? pageCall('click', 'openPersonRecord', [Number(x.meeting_id), Number(x.at || 0)]) : 'disabled'}>${escapeHtml(x.what)}
        <span>${escapeHtml(x.meeting_title || '')}</span></button>
      <span class="pv-task-due">${escapeHtml(x.due_date ? pcDate(x.due_date) : t('tkNoDue'))}</span></div>`;
  const group = (key, rows, ic, fmt) => (rows.length ? pultCard(t(key), rows.length, ic, `<div class="pv-list-in">${rows.map(fmt).join('')}</div>`) : '');
  const sub = [p.role, (p.aliases || []).length ? `${t('spAlso')}: ${p.aliases.join(', ')}` : ''].filter(Boolean).join(' · ');
  const nothing = !data.spoke.length && !data.invited.length && !data.mentioned.length;
  document.getElementById('pv-card').innerHTML = `
    <div class="pv-card-head">
      <span class="sp-mav pv-ava">${spFaceHtml(p.name, spInitial(p.name))}</span>
      <div class="pv-who"><h2>${escapeHtml(p.name)}${p.is_me ? ` <em>${escapeHtml(t('spMe'))}</em>` : ''}</h2><span>${escapeHtml(sub || t('pvSpokeIn').replace('{n}', () => String(data.spoke.length)))}</span></div>
      <span class="tk-grow"></span>
      <button class="tk-btn tk-btn-primary" data-click="peopleCardTask">${VX_PLUS}${escapeHtml(t('pcTask'))}</button>
      <button class="tk-btn" data-click="peopleCardEdit">${escapeHtml(t('pcEdit'))}</button>
      <button class="tk-btn" data-click="peopleCardPhoto">${escapeHtml(t(personPhotoUrl(p.name) ? 'spPhotoChange' : 'spPhoto'))}</button>
      ${p.kind === 'dept' ? '' : `<button class="tk-btn" data-click="peopleCardMe" title="${escapeHtml(t('spMeTip'))}">${escapeHtml(t(p.is_me ? 'spNotMe' : 'spMe'))}</button>`}
    </div>
    <div class="pv-grid">
      ${pvTalkCard(data)}
      ${pultCard(t('pcTasks'), done ? `${open.length} · ${t('pcDoneN').replace('{n}', () => String(done))}` : open.length, 'task',
        open.length ? `<div class="pv-list-in">${open.map(task).join('')}</div>` : `<p class="pv-empty">${escapeHtml(t('pcNoTasks'))}</p>`)}
      ${group('pcSpoke', data.spoke, 'meet', r => rec(r))}
      ${group('pcMentioned', data.mentioned, 'text', r => rec(r, `<span class="pv-rec-n">${escapeHtml(t('pcTimes').replace('{n}', () => String(r.count)))}</span>`))}
      ${group('pcInvited', data.invited, 'people', r => rec(r))}
      ${nothing ? pultCard(t('pcSpoke'), 0, 'meet', `<p class="pv-empty">${escapeHtml(t('pcNothing'))}</p>`) : ''}
    </div>`;
}

// How the person takes part: recordings, time spoken, the average share of the talk and the last meeting,
// with the minutes spoken in the last recordings as small bars (oldest left)
function pvTalkCard(data) {
  const tk = data.talk;
  if (!tk || !tk.recordings) return '';
  const stat = (v, k) => `<div class="pv-talk-s"><b>${escapeHtml(v)}</b><span>${escapeHtml(t(k))}</span></div>`;
  const rows = data.spoke.slice(0, 12).reverse();
  const top = Math.max(...rows.map(r => r.seconds || 0), 1);
  const bars = rows.map(r => {
    const h = Math.max(4, Math.round(100 * (r.seconds || 0) / top));
    const tip = `${pcDate(r.date)} · ${r.title || ''} · ${hmDuration(r.seconds) || t('pvTalkUnderMin')}`;
    return `<button class="pv-talk-b" style="height:${h}%" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}" ${pageCall('click', 'openPersonRecord', [Number(r.meeting_id), Number(r.first_at || 0)])}></button>`;
  }).join('');
  return pultCard(t('pvTalk'), '', 'meet', `<div class="pv-talk">
      <div class="pv-talk-stats">
        ${stat(String(tk.recordings), 'pvTalkRecs')}
        ${stat(hmDuration(tk.seconds) || t('pvTalkUnderMin'), 'pvTalkTime')}
        ${stat(tk.share != null ? `${Math.round(tk.share * 100)} %` : '—', 'pvTalkShare')}
        ${stat(tk.last ? pcDate(tk.last) : '—', 'pvTalkLast')}
      </div>
      <div class="pv-talk-bars" role="group" aria-label="${escapeHtml(t('pvTalkBars'))}">${bars}</div>
    </div>`, 'pv-talk-card');
}

function openContacts() { switchAppView('people'); }
function setPeopleTab(k) { dir.tab = k; dir.picked = []; PV.sel = ''; renderPeopleView(); }
function onPeopleSearch(v) { PV.q = v; drawPeopleView(); }
async function selectPerson(name) {
  const kbd = document.activeElement && document.activeElement.classList.contains('pv-row');
  PV.sel = name;
  drawPeopleView();
  if (kbd) document.querySelector('#pv-list .pv-row.pv-sel')?.focus();  // the list redrawn: the focus stays on the row chosen
  await pvLoadCard();
}
function pickPerson(name, on) { dir.picked = on ? dir.picked.concat(name) : dir.picked.filter(x => x !== name); drawPeopleView(); }
async function peopleMergePicked() { await dirMerge(); renderPeopleView(); }
async function openPersonRecord(id, at) { switchAppView('library'); await selectMeetingAndSeek(id, at || 0); }

async function peopleAdd() {
  const name = await askText(t(dir.tab === 'dept' ? 'spNewDeptPh' : 'spNamePh'), '');
  if (!name || !name.trim()) return;
  if (!(await dirAdd(name.trim()))) return;  // refused: the selection stays where it was
  PV.sel = name.trim();
  renderPeopleView();
}

async function peopleCardTask() {
  const p = PV.card?.person;
  if (!p) return;
  const what = await askText(t('pcTaskAsk').replace('{name}', () => p.name), '');
  if (!what || !what.trim()) return;
  const r = await fetch('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ what: what.trim(), who: p.name }) });
  const made = await readJson(r);
  if (!r.ok) { showError(serverText(made.detail)); return; }
  showToast(t('pcTaskMade'), null, 'success');
  pvLoadCard();
}

async function peopleCardEdit() {
  const p = PV.card?.person;
  if (!p) return;
  const newName = await askText(t('spDirRename').replace('{name}', () => p.name), p.name);
  if (newName === null || !newName.trim()) return;
  const role = await askText(t('spDirRole').replace('{name}', () => newName.trim()), p.role || '');
  if (!(await dirUpdate({ name: p.name, ...(newName.trim() !== p.name ? { new_name: newName.trim() } : {}), ...(role !== null ? { role } : {}) }))) return;
  PV.sel = newName.trim();
  renderPeopleView();
}

function peopleCardPhoto() { if (PV.card) pickPersonPhoto(PV.card.person.name); }
async function peopleCardMe() {
  const p = PV.card?.person;
  if (!p) return;
  await dirUpdate({ name: p.name, is_me: !p.is_me });
  renderPeopleView();
}

registerView('people', { show: () => renderPeopleView(true), refresh: (changed) => { if (changed) renderPeopleView(); } });
