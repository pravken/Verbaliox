// The assistant («Ассистент»): conversations about the recordings. Each conversation keeps its
// questions and answers (app/assistant_chats.py, on this computer only); an answer comes from
// /api/library/ask over the scope chosen under the question: the whole library, a folder, a period,
// a series, a person or chosen recordings. The scope helpers of library.js (askScopeLabel,
// askScopePayload) stay in use; the functions below replace the old view of library.js.

// saved: each conversation as the server has it (its id → its JSON), so the window closing sends only what changed
const ASSIST = { chats: [], loaded: false, chatId: null, query: '', saveTimer: null, aborts: new Map(), saved: new Map(), ready: false, howOpen: new Set() };

// --- Conversations: loaded once, saved a moment after each change ---
// (one load: a second call gets the promise of the first, which the card of a recording waits for)
function assistantLoad() {
  if (!ASSIST.loading) { ASSIST.loaded = true; ASSIST.loading = assistantLoadOnce(); }
  return ASSIST.loading;
}

async function assistantLoadOnce() {
  const data = await fetch('/api/assistant/chats').then(r => (r.ok ? r.json() : { chats: [] })).catch(() => ({ chats: [] }));
  ASSIST.chats = Array.isArray(data.chats) ? data.chats : [];
  for (const c of ASSIST.chats) if (c && c.model === 'cloud') c.model = '';  // the cloud model of earlier versions
  ASSIST.chatId = ASSIST.chats[0]?.id || null;
  ASSIST.saved = assistantSavedMap(assistantToSave());
  ASSIST.ready = true;  // the list is the server's: what changes from now on is compared with it
  renderAssistant();
  recAskRender();
}

// What is stored: only answers are kept (a question that failed or was stopped is not saved), nor a conversation of
// nothing else (an empty new one included)
function assistantToSave() {
  return ASSIST.chats.map(c => ({ ...c, items: c.items.filter(i => i.status === 'done') })).filter(c => c.items.length);
}

// A conversation as text to compare, without the page's own marks (keys starting with «_»)
function assistantJson(c) {
  return JSON.stringify(c, (k, v) => (k.startsWith('_') ? undefined : v));
}

function assistantSavedMap(chats) {
  return new Map(chats.map(c => [c.id, assistantJson(c)]));
}

function assistantSaveSoon() {
  clearTimeout(ASSIST.saveTimer);
  ASSIST.saveTimer = setTimeout(async () => {
    ASSIST.saveTimer = null;
    const chats = assistantToSave();
    const res = await fetch('/api/assistant/chats', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chats }),
    }).catch(() => null);
    if (res && res.ok) ASSIST.saved = assistantSavedMap(chats);
    else if (res) showToast(errorText(await readJson(res), res));
  }, 500);
}

// The window closing (found in the audit: an answer, a rename or a removal of the last half-second was lost with the
// window): what changed since the last save is sent at once with keepalive, which outlives the page. A keepalive
// request carries 64 KB at most (all of them together), so the whole list is not sent: only the conversations that
// changed, the newest first, as many as fit in 60 KB, and the ids of those removed; the server puts them into the
// stored list (POST /api/assistant/chats/merge). A larger change waits for the next save as before
const ASSIST_KEEPALIVE_MAX = 60 * 1024;
function assistantFlush() {
  if (!ASSIST.ready) return;
  const chats = assistantToSave(), ids = new Set(chats.map(c => c.id));
  const changed = chats.filter(c => ASSIST.saved.get(c.id) !== assistantJson(c))
    .sort((a, b) => String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || '')));
  const deleted = [...ASSIST.saved.keys()].filter(id => !ids.has(id));
  if (!changed.length && !deleted.length) return;
  const size = body => new TextEncoder().encode(body).length;
  const sent = [];
  for (const c of changed) {
    if (size(JSON.stringify({ chats: [...sent, c], deleted })) <= ASSIST_KEEPALIVE_MAX) sent.push(c);
  }
  const body = JSON.stringify({ chats: sent, deleted });
  if (size(body) > ASSIST_KEEPALIVE_MAX) return;
  clearTimeout(ASSIST.saveTimer);
  ASSIST.saveTimer = null;
  fetch('/api/assistant/chats/merge', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body }).catch(() => null);
  // a page kept in memory (back and forward) comes back with this as saved
  for (const c of sent) ASSIST.saved.set(c.id, assistantJson(c));
  for (const id of deleted) ASSIST.saved.delete(id);
  if (sent.length < changed.length) assistantSaveSoon();
}
window.addEventListener('pagehide', assistantFlush);

function currentChat() {
  return ASSIST.chats.find(c => c.id === ASSIST.chatId) || null;
}

function newChatObject() {
  const now = new Date().toISOString();
  return { id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, title: '', created: now, updated: now, model: '', items: [] };
}

function assistantNewChat() {
  const cur = currentChat();
  if (!cur || cur.items.length) {
    const chat = newChatObject();
    ASSIST.chats.unshift(chat);
    ASSIST.chatId = chat.id;
  }
  renderAssistant();
  document.getElementById('library-question')?.focus();
}

function chatTitle(c) {
  return c.title || c.items[0]?.question || t('rdSasNewChat');
}

function chatDay(iso) {
  const d = new Date(iso || 0);
  const start = new Date(); start.setHours(0, 0, 0, 0);
  if (d >= start) return 'today';
  if (d >= new Date(start.getTime() - 86400000)) return 'yesterday';
  return 'earlier';
}

function assistantFilterChats(value) {
  ASSIST.query = String(value || '').trim().toLowerCase();
  renderChatList();
}

function renderChatList() {
  const box = document.getElementById('as-chat-list');
  if (!box) return;
  const q = ASSIST.query;
  const chats = ASSIST.chats.filter(c => c.items.length || c.id === ASSIST.chatId)
    .filter(c => !q || `${chatTitle(c)} ${c.items.map(i => i.question).join(' ')}`.toLowerCase().includes(q));
  if (!chats.length) {
    box.innerHTML = `<div class="as-chat-empty">${escapeHtml(t(q ? 'rdSasNoChatsFound' : 'rdSasNoChats'))}</div>`;
    return;
  }
  const groups = { today: [], yesterday: [], earlier: [] };
  chats.forEach(c => groups[chatDay(c.updated || c.created)].push(c));
  const label = { today: t('rdSasToday'), yesterday: t('rdSasYesterday'), earlier: t('rdSasEarlier') };
  box.innerHTML = Object.entries(groups).filter(([, list]) => list.length).map(([k, list]) => `
    <div class="as-group">${escapeHtml(label[k])}</div>
    ${list.map(c => {
      const d = new Date(c.updated || c.created);
      const when = k === 'earlier' ? d.toLocaleDateString(state.uiLang === 'en' ? 'en-GB' : 'ru-RU', { day: 'numeric', month: 'short' })
        : d.toLocaleTimeString(state.uiLang === 'en' ? 'en-GB' : 'ru-RU', { hour: '2-digit', minute: '2-digit' });
      const n = c.items.length;
      return `<div class="as-chat ${c.id === ASSIST.chatId ? 'is-active' : ''}">
        <button data-click="assistantOpenChat" data-click-args='[${jsArg(c.id)}]' class="as-chat-main">
          <span class="as-chat-title">${escapeHtml(chatTitle(c))}</span>
          <span class="as-chat-meta">${escapeHtml(when)}${n ? ` · ${escapeHtml(t('rdSasQuestions').replace('{n}', () => n))}` : ''}</span>
        </button>
        <button data-click="assistantDeleteChat" data-click-args='[${jsArg(c.id)}]' class="as-chat-x" title="${escapeHtml(t('rdSasDeleteChat'))}" aria-label="${escapeHtml(t('rdSasDeleteChat'))}">${SVG_ICONS.closeX}</button>
      </div>`;
    }).join('')}`).join('');
}

function assistantOpenChat(id) {
  ASSIST.chatId = id;
  const chat = currentChat();
  const last = chat?.items[chat.items.length - 1];
  if (last?.scope && askScopeValidAny(last.scope)) state.askScope = last.scope;
  renderAssistant();
}

function assistantDeleteChat(id) {
  const at = ASSIST.chats.findIndex(c => c.id === id);
  if (at < 0) return;
  const [chat] = ASSIST.chats.splice(at, 1);
  for (const item of chat.items) ASSIST.aborts.get(item.id)?.abort();
  if (ASSIST.chatId === id) ASSIST.chatId = ASSIST.chats[0]?.id || null;
  renderAssistant();
  assistantSaveSoon();
  showToast(t('rdSasChatDeleted'), {
    label: t('rdSasUndo'),
    onClick: () => {
      ASSIST.chats.splice(Math.min(at, ASSIST.chats.length), 0, chat);
      ASSIST.chatId = chat.id;
      renderAssistant();
      assistantSaveSoon();
    },
  });
}

// --- The header: title (rename), the model that answers, where the text goes ---
function assistantRename() {
  const chat = currentChat();
  if (!chat || !chat.items.length) return;
  const input = document.getElementById('as-title-input');
  const title = document.getElementById('as-title');
  input.value = chatTitle(chat);
  title.classList.add('hidden');
  input.classList.remove('hidden');
  input.focus();
  input.select();
}

function assistantRenameDone(save = true) {
  const input = document.getElementById('as-title-input');
  if (!input || input.classList.contains('hidden')) return;
  const chat = currentChat();
  if (save && chat && input.value.trim()) {
    chat.title = input.value.trim().slice(0, 200);
    assistantSaveSoon();
  }
  input.classList.add('hidden');
  document.getElementById('as-title').classList.remove('hidden');
  renderAssistant();
}

function assistantTitleKey(e) {
  if (e.key === 'Enter') { e.preventDefault(); assistantRenameDone(true); }
  if (e.key === 'Escape') { e.preventDefault(); assistantRenameDone(false); }
}

function assistantSettings() {
  return state.system?.settings || {};
}

// '' — as in the settings; an Ollama tag — that local model
function assistantModelName(model) {
  const s = assistantSettings();
  const tag = model || s.ollama_model || '';
  if (!tag) return t('rdSasNoModel');
  const note = localLlmNote(tag);
  return note ? `${formatModelName(tag)} · ${note}` : formatModelName(tag);
}

// The local model of the conversation cannot answer now (not downloaded, or no Ollama)
function assistantModelOff(model) {
  const tag = model || assistantSettings().ollama_model || '';
  return !tag || localLlmState(tag) !== 'ready';
}

function renderAssistantHead() {
  const chat = currentChat();
  const title = document.getElementById('as-title');
  if (title) {
    // a conversation with questions is renamed by a click (the pencil on hover says so); a new one has no name to change
    const named = !!(chat && chat.items.length);
    document.getElementById('as-title-text').textContent = named ? chatTitle(chat) : t('rdSasNewChat');
    title.disabled = !named;
    if (named) title.title = t('rdSasTipRename'); else title.removeAttribute('title');
  }
  const model = chat?.model || '';
  const label = document.getElementById('as-model-label');
  // Nothing can answer: said once, by the bar under the head with its buttons; the model's chip only
  // names the model and the «где работает» pill is hidden (they said the same thing twice more)
  const offNow = assistantModelOff(model);
  const tag = model || assistantSettings().ollama_model || '';
  if (label) label.textContent = offNow ? (tag ? formatModelName(tag) : t('rdSasNoModel')) : assistantModelName(model);
  const pill = document.getElementById('as-privacy');
  document.getElementById('as-model-btn')?.classList.toggle('an-model-off', assistantModelOff(model));
  document.getElementById('as-noai')?.classList.toggle('hidden', !assistantModelOff(model));
  if (pill) {
    const off = assistantModelOff(model);
    // not «на этом компьютере» while nothing here can answer: the pill says so and leads to the models
    pill.className = `as-pill ${off ? 'as-pill-off' : 'as-pill-local'}`;
    pill.textContent = t(off ? 'rdSasPillOff' : 'rdSasPillLocal');
    pill.title = t(off ? 'anNeedModel' : 'rdSasPillLocalHint');
    if (off) { pill.dataset.click = 'openModal'; pill.dataset.clickArgs = '["settings", "analysis"]'; pill.setAttribute('role', 'button'); }
    else { delete pill.dataset.click; delete pill.dataset.clickArgs; pill.removeAttribute('role'); }
    pill.style.display = offNow ? 'none' : '';  // (.as-pill sets display, so not the hidden class)
  }
}

// A small menu at a button: [{label, note, on, onClick} | 'sep' | {head}]
function assistantMenu(e, items, width = 270) {
  e.stopPropagation();
  document.getElementById('as-menu')?.remove();
  const menu = document.createElement('div');
  menu.id = 'as-menu';
  menu.className = 'fixed macos-menu z-50 as-menu';
  menu.style.width = `${width}px`;
  menu.innerHTML = items.map((it, i) => {
    if (it === 'sep') return '<div class="my-1 h-px bg-white/10"></div>';
    if (it.head) return `<div class="px-2.5 pt-1.5 pb-1 text-[11px] text-apple-tertiary">${escapeHtml(it.head)}</div>`;
    if (it.html) return `<div data-i="${i}">${it.html}</div>`;
    // the name keeps its words; a long note (the model and its state) gives way and shows in full in the tip
    const full = it.note != null ? `${it.label} · ${it.note}` : it.label;
    return `<button class="macos-menu-item" data-i="${i}" ${it.disabled ? 'disabled' : ''} title="${escapeHtml(full)}">
      <span class="w-3.5 text-apple-blue shrink-0">${it.on ? '✓' : ''}</span><span class="as-mi-l">${escapeHtml(it.label)}</span>
      ${it.note != null ? `<span class="as-mi-n text-[11px] text-apple-tertiary">${escapeHtml(String(it.note))}</span>` : ''}</button>`;
  }).join('');
  menu.addEventListener('click', ev => {
    ev.stopPropagation();
    const b = ev.target.closest('button[data-i]');
    if (!b) return;
    const it = items[Number(b.dataset.i)];
    if (!it?.onClick) return;
    if (!it.keepOpen) menu.remove();
    it.onClick(ev);
  });
  document.body.appendChild(menu);
  const r = e.currentTarget.getBoundingClientRect();
  const h = menu.offsetHeight;  // layout pixels, like zpx()
  const left = Math.min(zpx(r.left), viewW() - width - 8);
  // under the button, or above it when the button is low in the window
  const top = zpx(r.bottom) + 4 + h > viewH() - 8 ? zpx(r.top) - 4 - h : zpx(r.bottom) + 4;
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${Math.max(8, top)}px`;
  return menu;
}
document.addEventListener('click', ev => {
  const menu = document.getElementById('as-menu');
  if (menu && !menu.contains(ev.target)) menu.remove();
});

function assistantModelMenu(e) {
  const chat = currentChat() || (() => { const c = newChatObject(); ASSIST.chats.unshift(c); ASSIST.chatId = c.id; return c; })();
  const local = ((state.system?.ollama?.catalog) || []).filter(m => m.installed).map(m => m.id);
  const pick = (model) => () => { chat.model = model; renderAssistantHead(); assistantSaveSoon(); };
  const items = [{ head: t('rdSasWhoAnswers') },
    { label: t('rdSasModelDefault'), note: assistantModelName(''), on: !chat.model, onClick: pick('') }];
  local.forEach(id => items.push({ label: formatModelName(id), note: localLlmNote(id) || t('rdSasLocal'), on: chat.model === id, onClick: pick(id) }));
  items.push('sep', { label: t('rdSasModelsKeys'), onClick: () => openModal('settings', 'analysis') });
  assistantMenu(e, items, 380);  // «Как в настройках» and the model with its state in one line
}

// The ⋯ of the conversation
function assistantChatMenu(e) {
  const chat = currentChat();
  const has = !!(chat && chat.items.length);
  assistantMenu(e, [
    { label: t('rdSasRename'), disabled: !has, onClick: () => assistantRename() },
    { label: t('rdSasCopyChat'), disabled: !has, onClick: () => assistantCopyChat() },
    { label: t('rdSasSaveChat'), note: '.md', disabled: !has, onClick: () => assistantSaveChat() },
    'sep',
    { label: t('rdSasNewChat'), note: 'Ctrl+N', onClick: () => assistantNewChat() },
    { label: t('rdSasDeleteChat'), disabled: !has, onClick: () => assistantDeleteChat(chat.id) },
  ], 260);
}

function assistantChatText(chat) {
  return [`# ${chatTitle(chat)}`, ...chat.items.filter(i => i.status === 'done').map(i => `\n## ${assistantAnswerText(i)}`)].join('\n');
}

async function assistantCopyChat() {
  const chat = currentChat();
  if (!chat) return;
  try {
    await navigator.clipboard.writeText(assistantChatText(chat));
    showToast(t('rdSasCopied'), null, 'success');
  } catch (e) {
    showError(t('rdSasCopyFailed'));
  }
}

async function assistantSaveChat() {
  const chat = currentChat();
  if (!chat) return;
  const blob = new Blob([assistantChatText(chat)], { type: 'text/markdown' });
  await assistantSaveBlob(blob, `${chatTitle(chat).replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').trim().slice(0, 80) || 'chat'}.md`);
}

// --- Where to look: the scopes of library.js and two more, a period and chosen recordings ---
// The day of the meeting (recorded_at, as everywhere else: the field read before does not exist, so the period
// took the day a file was imported, not the day of the meeting: audit)
function assistantMeetingDate(m) {
  return String(m.recorded_at || m.created_at || '').slice(0, 10);
}

function assistantScopeIds(scope) {
  if (scope.type === 'period') {
    const today = new Date();
    const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    let from = scope.from, to = scope.to;
    if (scope.days) { const d = new Date(today); d.setDate(d.getDate() - scope.days + 1); from = iso(d); to = iso(today); }
    return state.meetings.filter(m => { const d = assistantMeetingDate(m); return d && d >= from && d <= to; }).map(m => m.id);
  }
  if (scope.type === 'pick') return (scope.ids || []).filter(id => state.meetings.some(m => m.id === id));
  return null;
}

function askScopeValidAny(scope) {
  if (scope.type === 'period') return !!(scope.days || (scope.from && scope.to));
  if (scope.type === 'pick') return (scope.ids || []).length > 0;
  return askScopeValid(scope);
}

function assistantScopeCount(scope) {
  const ids = assistantScopeIds(scope);
  if (ids) return ids.length;
  if (scope.type === 'all') return state.meetings.length;
  if (scope.type === 'folder') return meetingsInFolderTree(scope.id).length;
  if (scope.type === 'meeting') return 1;
  const p = askScopePayload(scope);
  return p.meeting_ids ? p.meeting_ids.length : null;
}

function assistantScopeLabel(scope) {
  const n = assistantScopeCount(scope);
  const tail = n != null ? ` · ${n}` : '';
  if (scope.type === 'period') {
    if (scope.days === 7) return t('rdSasScopeWeek') + tail;
    if (scope.days === 30) return t('rdSasScopeMonth') + tail;
    const f = (d) => d.split('-').reverse().join('.');
    return `${f(scope.from)}–${f(scope.to)}${tail}`;
  }
  if (scope.type === 'pick') return t('rdSasScopePicked') + tail;
  if (scope.type === 'all') return t('rdSasScopeAll') + tail;
  return askScopeLabel(scope);
}

function assistantScopePayload(scope) {
  const ids = assistantScopeIds(scope);
  return ids ? { meeting_ids: ids } : askScopePayload(scope);
}

// The old view's entry points, now the assistant's
function renderAskScope() {
  if (!askScopeValidAny(state.askScope)) state.askScope = { type: 'all' };
  const label = document.getElementById('ask-scope-label');
  if (label) label.textContent = assistantScopeLabel(state.askScope);
  assistantSyncSend();
}

function setAskScope(scope) {
  state.askScope = scope;
  renderAskScope();
  document.getElementById('library-question')?.focus();
}

function openLibraryAsk(question, scope) {
  if (scope) state.askScope = scope;
  switchAppView('ask');
  const input = document.getElementById('library-question');
  if (question) input.value = question;
  assistantSyncSend();
  input.focus();
}

function assistantScopeMenu(e) {
  const sc = state.askScope;
  const same = (a) => JSON.stringify(a) === JSON.stringify(sc);
  const items = [{ head: t('rdSasWhereLook') },
    { label: t('rdSasScopeAll'), note: state.meetings.length, on: sc.type === 'all', onClick: () => setAskScope({ type: 'all' }) },
    'sep', { head: t('rdSasPeriod') },
    { label: t('rdSasScopeWeek'), note: assistantScopeCount({ type: 'period', days: 7 }), on: same({ type: 'period', days: 7 }), onClick: () => setAskScope({ type: 'period', days: 7 }) },
    { label: t('rdSasScopeMonth'), note: assistantScopeCount({ type: 'period', days: 30 }), on: same({ type: 'period', days: 30 }), onClick: () => setAskScope({ type: 'period', days: 30 }) },
    { label: t('rdSasScopeCustom'), on: sc.type === 'period' && !sc.days, onClick: (ev) => assistantPeriodPanel(ev) },
  ];
  const folders = [];
  const walk = (parentId, depth) => {
    for (const f of sortedFolders(parentId)) {
      folders.push({ label: `${'  '.repeat(depth)}${folderName(f)}`, note: meetingsInFolderTree(f.id).length,
        on: sc.type === 'folder' && sc.id === f.id, onClick: () => setAskScope({ type: 'folder', id: f.id }) });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  if (folders.length) items.push('sep', { head: t('rdSasFolders') }, ...folders);
  const series = state.series || [];
  if (series.length) {
    items.push('sep', { head: t('seriesTitle') }, ...series.slice(0, 8).map(s => ({ label: s.name, note: s.count,
      on: sc.type === 'series' && sc.id === s.id, onClick: () => setAskScope({ type: 'series', id: s.id }) })));
  }
  const people = state.people || [];
  if (people.length) {
    // the 8 with the most recordings, in alphabetical order
    items.push('sep', { head: t('peopleTitle') }, ...sortNames(people.slice(0, 8), 'name').map(p => ({ label: p.name, note: p.recordings.length,
      on: sc.type === 'person' && sc.name.toLowerCase() === p.name.toLowerCase(), onClick: () => setAskScope({ type: 'person', name: p.name }) })));
  }
  items.push('sep', { label: t('rdSasScopePickMenu'), note: sc.type === 'pick' ? sc.ids.length : null, on: sc.type === 'pick', onClick: (ev) => assistantPickPanel(ev) });
  const m = state.activeMeeting;
  if (m) items.push({ label: `${t('askScopeMeeting')}: ${m.title}`, on: sc.type === 'meeting' && sc.id === m.id, onClick: () => setAskScope({ type: 'meeting', id: m.id }) });
  const menu = assistantMenu(e, items, 300);
  menu.classList.add('as-menu-scroll');
}

// A period with two dates, inside the menu
function assistantPeriodPanel() {
  const btn = document.getElementById('as-scope-btn');
  const sc = state.askScope.type === 'period' && !state.askScope.days ? state.askScope : null;
  // Local dates: toISOString() is UTC, so in the evening (or east of UTC in the morning) «today» was off by a day
  const now = new Date();
  const today = calKey(now);
  const monthAgo = calKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30));
  const menu = assistantMenu({ stopPropagation() {}, currentTarget: btn }, [
    { head: t('rdSasScopeCustom') },
    { html: `<div class="flex items-center gap-2 px-2.5 py-1.5 text-xs text-apple-label">
        <input type="date" id="as-period-from" value="${escapeHtml(sc ? sc.from : monthAgo)}" class="sx-time" title="${escapeHtml(t('rdSasFrom'))}" aria-label="${escapeHtml(t('rdSasFrom'))}">
        <span>—</span>
        <input type="date" id="as-period-to" value="${escapeHtml(sc ? sc.to : today)}" class="sx-time" title="${escapeHtml(t('rdSasTo'))}" aria-label="${escapeHtml(t('rdSasTo'))}">
      </div>` },
    { label: t('rdSasApply'), onClick: () => {
      const from = document.getElementById('as-period-from')?.value, to = document.getElementById('as-period-to')?.value;
      if (from && to) setAskScope({ type: 'period', from: from <= to ? from : to, to: from <= to ? to : from });
    } },
  ], 300);
  menu.addEventListener('click', ev => ev.stopPropagation());
}

// Chosen recordings: a list with checkboxes
function assistantPickPanel() {
  const btn = document.getElementById('as-scope-btn');
  const chosen = new Set(state.askScope.type === 'pick' ? state.askScope.ids : []);
  const list = [...state.meetings].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 80);
  const rows = list.map(m => `<label class="flex items-center gap-2 px-2.5 py-1 text-xs text-apple-label cursor-pointer hover:bg-white/5 rounded">
      <input type="checkbox" data-mid="${m.id}" ${chosen.has(m.id) ? 'checked' : ''} class="rounded bg-apple-sidebar border-white/20 text-apple-blue">
      <span class="flex-1 truncate">${escapeHtml(m.title)}</span><span class="text-[11px] text-apple-tertiary">${escapeHtml(assistantMeetingDate(m).split('-').reverse().join('.'))}</span></label>`).join('');
  const menu = assistantMenu({ stopPropagation() {}, currentTarget: btn }, [
    { head: t('rdSasScopePickMenu') },
    { html: `<div class="max-h-[300px] overflow-y-auto">${rows || `<div class="px-2.5 py-2 text-xs text-apple-tertiary">${escapeHtml(t('rdSasNoRecordings'))}</div>`}</div>` },
    'sep',
    { label: t('rdSasApply'), onClick: () => {
      const ids = [...document.querySelectorAll('#as-menu input[data-mid]:checked')].map(x => Number(x.dataset.mid));
      setAskScope(ids.length ? { type: 'pick', ids } : { type: 'all' });
    } },
  ], 340);
  menu.addEventListener('click', ev => { if (ev.target.matches('input')) ev.stopPropagation(); });
}

// --- Asking ---
function assistantPending(chat = currentChat()) {
  return chat ? chat.items.find(i => i.status === 'pending') : null;
}

function assistantSyncSend() {
  const btn = document.getElementById('library-ask-btn');
  const input = document.getElementById('library-question');
  if (!btn || !input) return;
  const pending = assistantPending();
  const empty = assistantScopeCount(state.askScope) === 0;
  const label = pending ? t('rdSasStop') : t('asSendTip');
  btn.innerHTML = pultIcon(pending ? 'stop' : 'send');
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.classList.toggle('as-send-stop', !!pending);
  btn.disabled = !pending && (empty || !input.value.trim());
  input.disabled = empty && !pending;
  const hint = document.getElementById('as-compose-hint');
  if (hint) hint.textContent = empty ? t('rdSasScopeEmpty') : t('rdSasComposeHint');
}

function assistantKey(e) {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); assistantSend(); }
  if (e.key === 'Escape' && assistantPending()) { e.preventDefault(); assistantStop(assistantPending().id); }
}

function assistantSendOrStop() {
  const p = assistantPending();
  if (p) assistantStop(p.id);
  else assistantSend();
}

// The old entry point (search results, the selection menu): the assistant asks
function askLibrary() {
  return assistantSend();
}

// The conversation so far, for a follow-up («а подробнее?», «кто это предложил?»): the last answered
// questions before this one, their answers without the citations [n], [1, 3], [1-3] (asked by the user)
const CITE_STRIP = new RegExp(`\\s?${CITE_GROUP.source}`, 'g');
function assistantHistory(chat, item) {
  const before = chat.items.slice(0, Math.max(0, chat.items.indexOf(item)));
  return before.filter(x => x.status === 'done' && x.data && x.data.found && x.data.answer).slice(-3)
    .map(x => ({ question: String(x.question).slice(0, 1000), answer: String(x.data.answer).replace(CITE_STRIP, '').slice(0, 2000) }));
}

// `chatArg`: the conversation of a recording (the card «Спросить о записи», recAskSend), else the one shown
async function assistantSend(text, scopeArg, chatArg) {
  const input = document.getElementById(chatArg ? 'rec-ask-input' : 'library-question');
  const question = String(text ?? (input ? input.value : '')).trim();
  if (!question || assistantPending(chatArg || currentChat())) return;
  let chat = chatArg || currentChat();
  if (assistantModelOff(chat?.model || '')) { flashNoAiBanner(chatArg ? undefined : 'as-noai'); return; }
  if (!chat) { chat = newChatObject(); ASSIST.chats.unshift(chat); ASSIST.chatId = chat.id; }
  const scope = { ...(scopeArg || state.askScope) };
  const item = { id: newAskItemId(), question, scope, scopeLabel: assistantScopeLabel(scope), status: 'pending', data: null, error: '', at: new Date().toISOString() };
  // the server reports the stages of this answer over /api/events with this id (assistantStageEvent); not saved
  item.askId = `ask-${item.id}`;
  chat.items.push(item);
  if (!chat.title) chat.title = question.slice(0, 80);
  chat.updated = item.at;
  // the newest conversation goes first in the list
  ASSIST.chats.splice(ASSIST.chats.indexOf(chat), 1);
  ASSIST.chats.unshift(chat);
  if (text == null && input) { input.value = ''; if (chatArg) REC_ASK.draft = ''; }
  assistantRefresh(chat, true);
  const ctrl = new AbortController();
  ASSIST.aborts.set(item.id, ctrl);
  try {
    const res = await fetch('/api/library/ask', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
      body: JSON.stringify({ question, lang: state.uiLang === 'en' ? 'en' : 'ru', model: chat.model || null, history: assistantHistory(chat, item), ask_id: item.askId, ...assistantScopePayload(scope) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(errorText(data, res));
    item.data = data;
    item.status = 'done';
    item.doneAt = new Date().toISOString();
  } catch (e) {
    if (item.status === 'stopped') return;
    item.error = e.message || String(e);
    item.status = 'error';
  } finally {
    ASSIST.aborts.delete(item.id);
  }
  assistantRefresh(chat, true);
  assistantSaveSoon();
}

// A conversation changed: the assistant, and the card of the recording it is about when that recording is open
function assistantRefresh(chat, scrollDown) {
  renderAssistant(scrollDown);
  if (chat && chat.meeting != null && state.activeMeeting && state.activeMeeting.id === chat.meeting) recAskRender(scrollDown);
}

function assistantChatOf(itemId) {
  return ASSIST.chats.find(c => c.items.some(i => i.id === itemId)) || null;
}

function assistantStop(itemId) {
  const item = assistantFindItem(itemId);
  if (!item || item.status !== 'pending') return;
  item.status = 'stopped';
  ASSIST.aborts.get(itemId)?.abort();
  assistantRefresh(assistantChatOf(itemId));
  assistantSaveSoon();
}

function assistantFindItem(itemId) {
  for (const c of ASSIST.chats) {
    const it = c.items.find(i => i.id === itemId);
    if (it) return it;
  }
  return null;
}

function assistantRetry(itemId) {
  const item = assistantFindItem(itemId);
  const chat = assistantChatOf(itemId);
  // a question of a recording's conversation is asked again there, whichever conversation is shown
  if (item) assistantSend(item.question, item.scope, chat && chat.meeting != null ? chat : undefined);
}

// The question goes back to the field to be changed and asked again
function assistantEditQuestion(itemId) {
  const item = assistantFindItem(itemId);
  if (!item) return;
  if (item.scope && askScopeValidAny(item.scope)) state.askScope = item.scope;
  renderAskScope();
  const input = document.getElementById('library-question');
  input.value = item.question;
  assistantSyncSend();
  input.focus();
}

// A source of an answer opens the recording at its moment
function openLibrarySource(itemId, n) {
  const item = assistantFindItem(itemId) || (typeof askThread !== 'undefined' ? askThread.find(x => x.id === itemId) : null);
  const s = ((item && item.data && item.data.sources) || []).find(x => x.n === n);
  if (!s) return;
  switchAppView('library');
  selectMeetingAndSeek(s.meeting_id, s.start);
}

// --- Copy and save an answer ---
function assistantAnswerText(item) {
  const sources = (item.data?.sources || []).map(s => asWhole(s, item) ? `[${s.n}] ${s.title} · ${s.date}`
    : `[${s.n}] ${s.title} · ${s.date} · ${formatTime(s.start)} — ${s.speaker ? s.speaker + ': ' : ''}${s.text}`);
  return [item.question, '', item.data?.answer || '', ...(sources.length ? ['', t('libraryAskSources') + ':', ...sources] : [])].join('\n');
}

async function assistantCopy(itemId, btn) {
  const item = assistantFindItem(itemId);
  if (!item) return;
  try {
    await navigator.clipboard.writeText(assistantAnswerText(item));
    if (btn) { btn.textContent = t('rdSasCopied'); setTimeout(() => { btn.textContent = t('rdSasCopy'); }, 1600); }
  } catch (e) {
    showError(t('rdSasCopyFailed'));
  }
}

function assistantSaveMenu(e, itemId) {
  const item = assistantFindItem(itemId);
  if (!item) return;
  const ids = [...new Set((item.data?.sources || []).map(s => s.meeting_id))];
  const one = item.scope?.type === 'meeting' ? item.scope.id : ids.length === 1 ? ids[0] : null;
  const items = [{ head: t('rdSasSaveAs') },
    { label: 'Word', note: '.docx', onClick: () => assistantExport(item, 'docx') },
    { label: 'Markdown', note: '.md', onClick: () => assistantExport(item, 'md') },
    { label: t('rdSasPlainText'), note: '.txt', onClick: () => assistantExport(item, 'txt') }];
  if (one) items.push('sep', { label: t('rdSasToNotes'), onClick: () => assistantToNotes(item, one) });
  assistantMenu(e, items, 250);
}

async function assistantExport(item, fmt) {
  const res = await fetch('/api/assistant/export', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fmt, question: item.question, answer: item.data?.answer || '', sources: item.data?.sources || [], lang: state.uiLang === 'en' ? 'en' : 'ru' }),
  });
  if (!res.ok) { showToast(errorText(await readJson(res), res)); return; }
  await assistantSaveBlob(await res.blob(), `${item.question.replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').trim().slice(0, 80) || 'answer'}.${fmt}`);
}

// The Windows "Save as" window where the page has it, a download otherwise
async function assistantSaveBlob(blob, name) {
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: name });
      const w = await handle.createWritable();
      await w.write(blob);
      await w.close();
      showToast(`${t('exportSavedTo')} ${handle.name}`);
      return;
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.code === 20)) return;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 4000);
  showToast(`${t('exportSavedTo')} ${name}`);
}

// The answer is added to the end of the recording's own notes
async function assistantToNotes(item, meetingId) {
  const m = await fetch(`/api/meetings/${meetingId}`).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!m) return;
  const notes = `${(m.user_notes || '').trimEnd()}\n\n${item.question}\n${item.data?.answer || ''}`.trim();
  const res = await fetch(`/api/meetings/${meetingId}/notes`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ notes }),
  });
  if (!res.ok) { showToast(errorText(await readJson(res), res)); return; }
  if (state.activeMeeting?.id === meetingId) state.activeMeeting.user_notes = notes;
  showToast(t('rdSasSavedToNotes').replace('{title}', () => m.title || ''));
}

// --- The conversation ---
const ASSIST_SUGGEST = ['rdSasSuggest1', 'rdSasSuggest2', 'rdSasSuggest3', 'rdSasSuggest4', 'rdSasSuggest5', 'rdSasSuggest6'];
const ASSIST_FOLLOW = ['rdSasFollow1', 'rdSasFollow2', 'rdSasFollow3', 'rdSasFollow4'];

function assistantSuggest(i) {
  const key = ASSIST_SUGGEST[i];
  if (key === 'rdSasSuggest4') { makeDigest(30); return; }
  if (key === 'rdSasSuggest6') {
    const input = document.getElementById('library-question');
    input.value = t('rdSasSuggest6Start');
    assistantSyncSend();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    return;
  }
  assistantSend(t(key));
}

function assistantFollow(i) {
  assistantSend(t(ASSIST_FOLLOW[i]));
}

function renderAssistantEmpty() {
  const total = state.meetings.length;
  const hours = state.meetings.reduce((a, m) => a + (Number(m.duration) || 0), 0) / 3600;
  const amount = hours >= 1 ? `${hours >= 10 ? Math.round(hours) : hours.toFixed(1)} ${t('unitH')}` : `${Math.max(1, Math.round(hours * 60))} ${t('unitMin')}`;
  const lib = total ? t('rdSasLibrarySize').replace('{n}', () => total).replace('{amount}', () => amount) : t('rdSasLibraryEmpty');
  return `<div class="as-empty">
    <h3 class="as-empty-title">${escapeHtml(t('rdSasEmptyTitle'))}</h3>
    <p class="as-empty-sub">${escapeHtml(t('rdSasEmptySub'))} · ${escapeHtml(lib)}</p>
    <div class="as-cards">${ASSIST_SUGGEST.map((k, i) => `
      <button data-click="assistantSuggest" data-click-args='[${i}]' class="as-card">
        <span class="as-card-title">${escapeHtml(t(k))}</span><span class="as-card-sub">${escapeHtml(t(`${k}Hint`))}</span>
      </button>`).join('')}</div>
  </div>`;
}

// `rec`: in the card of a recording (its own field and follow-ups; the scope, the recording itself, not named)
function renderAssistantItem(item, isLast, rec = false) {
  // when it was asked and answered (asked by the user: the messages had no date or time); an answer kept from before
  // has only the time asked
  const q = `<div class="as-q">
      <div class="as-q-bubble">${escapeHtml(item.question)}</div>
      <div class="as-q-meta">${item.at ? `<time class="as-when" datetime="${escapeHtml(item.at)}">${escapeHtml(asWhen(item.at))}</time> · ` : ''}${rec ? '' : `${escapeHtml(item.scopeLabel || '')} · `}<button data-click="${rec ? 'recAskEdit' : 'assistantEditQuestion'}" data-click-args='[${Number(item.id) || 0}]' class="as-link">${escapeHtml(t('rdSasEdit'))}</button></div>
    </div>`;
  let body;
  if (item.status === 'pending') {
    // an answer of the assistant shows its stages as the server reports them; a digest or a brief (library.js) waits
    body = item.askId ? `<div class="as-a">${assistantStepsHtml(item)}</div>`
      : `<div class="as-a"><div class="as-wait"><span class="as-wait-dot"></span>${escapeHtml(t('rdSasSearching'))}</div></div>`;
  } else if (item.status === 'stopped' || item.status === 'error') {
    // an error in one line (its first sentence; the whole text in the tooltip), with «Повторить» and the settings
    const err = String(item.error || '');
    const short = err.split(/(?<=[.!?…])\s/)[0] || err;
    body = `<div class="as-a as-a-failed"><div class="text-xs ${item.status === 'error' ? 'text-apple-amber' : 'text-apple-secondary'}" title="${escapeHtml(err)}">${escapeHtml(item.status === 'error' ? short : t('rdSasStopped'))}</div>
      <div class="as-actions"><button data-click="assistantRetry" data-click-args='[${Number(item.id) || 0}]' class="as-act">${escapeHtml(t('rdSasAskAgain'))}</button>
      ${item.status === 'error' ? `<button data-click="openModal" data-click-args='["settings", "analysis"]' class="as-act">${escapeHtml(t('rdSasOpenAiSettings'))}</button>` : ''}</div></div>`;
  } else {
    const data = item.data || {};
    if (!data.found) {
      body = `<div class="as-a"><div class="text-xs text-apple-secondary">${escapeHtml(t('libraryAskNothing'))}</div></div>`;
    } else {
      const cited = citedNumbers(data.answer);  // [2], [1, 3] and the ranges [1-3] (library.js)
      const shown = (data.sources || []).filter(s => !cited.size || cited.has(s.n)).slice(0, 20);
      const recs = new Set(shown.map(s => s.meeting_id)).size;
      const sources = assistantSourcesHtml(item, shown);
      const model = data.model ? escapeHtml(formatModelName(data.model)) : '';
      body = `<div class="as-a">
        <div class="markdown-body text-[13.5px]" data-as-answer="${Number(item.id) || 0}"></div>
        ${data.mode === 'general' ? `<div class="as-srclist"><div class="as-srclist-h">${escapeHtml(t('rdSasGeneralNote'))}</div></div>` : ''}
        ${sources ? `<div class="as-srclist"><div class="as-srclist-h">${escapeHtml(t('rdSasSourcesCount').replace('{r}', () => recs).replace('{n}', () => shown.length))}</div>${sources}</div>` : ''}
        ${assistantHowHtml(item, shown)}
        <div class="as-actions">
          <button data-click="assistantCopy" data-click-args='[${Number(item.id) || 0}, {"$": "el"}]' class="as-act">${escapeHtml(t('rdSasCopy'))}</button>
          <button data-click="assistantSaveMenu" data-click-args='[{"$": "event"}, ${Number(item.id) || 0}]' class="as-act">${escapeHtml(t('rdSasSave'))}</button>
          <button data-click="assistantRetry" data-click-args='[${Number(item.id) || 0}]' class="as-act">${escapeHtml(t('rdSasRegenerate'))}</button>
          <span class="flex-1"></span>
          <span class="as-model">${model}${item.doneAt ? ` · <time class="as-when" datetime="${escapeHtml(item.doneAt)}">${escapeHtml(asWhen(item.doneAt))}</time>` : ''}</span>
        </div>
      </div>`;
    }
  }
  const follow = isLast && item.status === 'done' && item.data?.found && (item.data.sources || []).length
    ? `<div class="as-follow"><span>${escapeHtml(t('rdSasAskNext'))}</span>${ASSIST_FOLLOW.map((k, i) => `<button data-click="${rec ? 'recAskFollow' : 'assistantFollow'}" data-click-args='[${i}]' class="as-chip-q">${escapeHtml(t(k))}</button>`).join('')}</div>` : '';
  return q + body + follow;
}

// --- How an answer is made: its stages while it is prepared, and under the answer ---
// The server publishes them (app/library_qa.AskSteps, the event «ask_stage»): each event has the stages planned and
// the ones begun, the one under way without «ms»; the answer has them all with their times
const AS_STAGE = {
  search: { on: 'asStepSearch', done: 'asStepSearchDone' },
  read: { on: 'asStepRead', done: 'asStepReadDone' },
  write: { on: 'asStepWrite', done: 'asStepWriteDone' },
};

function assistantStageEvent(ev) {
  for (const c of ASSIST.chats) {
    const item = c.items.find(i => i.askId && i.askId === ev.ask_id);
    if (!item) continue;
    if (item.status !== 'pending') return;
    item.progress = { plan: Array.isArray(ev.plan) ? ev.plan : null, steps: Array.isArray(ev.steps) ? ev.steps : [] };
    document.querySelectorAll(`[data-as-steps="${Number(item.id) || 0}"]`).forEach(el => { el.outerHTML = assistantStepsHtml(item); });
    return;
  }
}

// «0,4 с», «7 с»
function asSeconds(ms) {
  const s = Math.max(0, Number(ms) || 0) / 1000;
  const v = s < 10 ? Math.max(0.1, Math.round(s * 10) / 10) : Math.round(s);
  return `${v.toLocaleString(state.uiLang === 'en' ? 'en-GB' : 'ru-RU')} ${t('unitSec')}`;
}

// What a stage has done: «найдено 5 записей», «5 из 8», «8 фрагментов»
function asStepNote(step, finished) {
  if (!step) return '';
  if (step.stage === 'search' && finished && step.records != null) return t('asStepFound').replace('{n}', () => plural(step.records, t('asRecForms')));
  if (step.stage === 'read' && step.total != null) {
    return finished ? plural(step.total, t('asFragForms')) : t('asStepOf').replace('{done}', () => step.done || 0).replace('{total}', () => step.total);
  }
  if (step.stage === 'write' && finished && step.cited != null) return t('asStepCited').replace('{n}', () => plural(step.cited, t('asPlaceForms')));
  return '';
}

// The chain of stages while the answer is prepared: done ones ticked, the one under way pulsing, the rest waiting
function assistantStepsHtml(item) {
  const plan = (item.progress?.plan || Object.keys(AS_STAGE)).filter(s => AS_STAGE[s]);
  const steps = item.progress?.steps || [];
  const lis = plan.map((stage, i) => {
    const step = steps.find(x => x.stage === stage);
    // before the first event the search is under way: the question has just been sent
    const st = step ? ('ms' in step ? 'done' : 'on') : (!steps.length && i === 0 ? 'on' : '');
    const note = st === 'done' ? asStepNote(step, true) : st === 'on' ? (asStepNote(step, false) || '…') : '';
    return `<li class="${st}"${st === 'on' ? ' aria-current="step"' : ''}><span class="as-step-dot">${st === 'done' ? '✓' : st === 'on' ? '<i></i>' : ''}</span>
      <span class="as-step-t">${escapeHtml(t(AS_STAGE[stage].on))}</span><small>${escapeHtml(note)}</small></li>`;
  }).join('');
  return `<ol class="as-steps" style="--as-steps:${plan.length}" data-as-steps="${Number(item.id) || 0}" aria-label="${escapeHtml(t('asStepsLabel'))}">${lis}</ol>`;
}

// Under an answer from the recordings: «Как получен ответ: 3 этапа · 7 с», opening to the stages, their times and
// the places of the recordings the answer cites
function assistantHowHtml(item, shown) {
  const data = item.data || {};
  const steps = (data.steps || []).filter(s => AS_STAGE[s.stage]);
  if (!steps.some(s => s.stage === 'search')) return '';
  const id = Number(item.id) || 0;
  const open = ASSIST.howOpen.has(id);
  const total = data.ms != null ? data.ms : steps.reduce((a, s) => a + (Number(s.ms) || 0), 0);
  const places = shown.length ? `<div class="as-how-places">${shown.slice().sort((a, b) => a.n - b.n).map(s => `<button data-click="openLibrarySource" data-click-args='[${id}, ${Number(s.n) || 0}]'
      class="as-ref as-how-ref" title="${escapeHtml(asRefTip(s, item))}">▶ <span class="as-how-ref-t">${escapeHtml(s.title)}</span> · ${escapeHtml(asRefLabel(s, item))}</button>`).join('')}</div>` : '';
  const rows = steps.map((s, i) => `<li><span class="as-how-n">${i + 1}</span><span class="as-how-t">${escapeHtml(t(AS_STAGE[s.stage].done))}</span>
      <span class="as-how-note">${escapeHtml(asStepNote(s, true))}</span><span class="as-how-ms">${escapeHtml(asSeconds(s.ms))}</span>
      ${s.stage === 'write' ? places : ''}</li>`).join('');
  return `<div class="as-how">
      <button data-click="assistantHowToggle" data-click-args='[${id}]' class="as-how-btn" aria-expanded="${open}">${escapeHtml(t('asHow')
        .replace('{n}', () => plural(steps.length, t('asStageForms'))).replace('{t}', () => asSeconds(total)))}<span class="as-how-chev" aria-hidden="true"></span></button>
      <ol class="as-how-list"${open ? '' : ' hidden'}>${rows}</ol>
    </div>`;
}

function assistantHowToggle(itemId) {
  const id = Number(itemId) || 0;
  if (ASSIST.howOpen.has(id)) ASSIST.howOpen.delete(id);
  else ASSIST.howOpen.add(id);
  document.querySelectorAll(`.as-how-btn[data-click-args='[${id}]']`).forEach(btn => {
    btn.setAttribute('aria-expanded', String(ASSIST.howOpen.has(id)));
    btn.nextElementSibling.hidden = !ASSIST.howOpen.has(id);
  });
}

// A source that is a whole recording (a brief, a digest, an overview: start 0 meant nothing, reported by the user:
// «▶ 00:00» everywhere in a brief) is named by its date; older saved answers of a brief or a digest too
function asWhole(s, item) {
  return !!(s && (s.whole || ['brief', 'digest'].includes(item?.data?.mode)));
}
function asRefLabel(s, item) {
  if (!asWhole(s, item)) return formatTime(s.start);
  const m = String(s.date || '').match(/^\d{4}-(\d{2})-(\d{2})/);
  return m ? `${m[2]}.${m[1]}` : t('asWholeRec');
}
function asRefTip(s, item) {
  return asWhole(s, item) ? `«${s.title}»${s.date ? `, ${s.date}` : ''} — ${t('asOpenRec')}` : `${s.title}, ${formatTime(s.start)} — ${t('asOpenAt')}\n«${s.text}»`;
}

// The sources of an answer: one line per recording, its full name and date, then its moments («06:12, 19:40»),
// each opening the recording there
function assistantSourcesHtml(item, shown) {
  const byRec = new Map();
  for (const s of shown) {
    if (!byRec.has(s.meeting_id)) byRec.set(s.meeting_id, []);
    byRec.get(s.meeting_id).push(s);
  }
  return [...byRec.values()].map(list => {
    const first = list[0];
    const moments = list.sort((a, b) => a.start - b.start).map(s => `<button data-click="openLibrarySource" data-click-args='[${Number(item.id) || 0}, ${Number(s.n) || 0}]'
        class="as-ref" title="${escapeHtml(asWhole(s, item) ? asRefTip(s, item) : `«${s.text}»`)}">▶ ${escapeHtml(asWhole(s, item) ? t('asOpenRecShort') : formatTime(s.start))}</button>`).join('');
    return `<div class="as-srcrow"><span class="as-srcrow-t">${escapeHtml(first.title)}${first.date ? `<span class="as-srcrow-d">, ${escapeHtml(first.date)}</span>` : ''}</span><span class="as-srcrow-m">${moments}</span></div>`;
  }).join('');
}

// «14:32» today, «2 дек., 14:32» this year, else with the year
function asWhen(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date(), loc = state.uiLang === 'en' ? 'en-GB' : 'ru-RU';
  const time = d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  const day = d.toLocaleDateString(loc, d.getFullYear() === now.getFullYear() ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
  return `${day}, ${time}`;
}

function renderAskThread() {
  // a digest or a brief made by library.js lands in the conversation shown
  if (typeof askThread !== 'undefined' && askThread.length) {
    let chat = currentChat();
    if (!chat) { chat = newChatObject(); ASSIST.chats.unshift(chat); ASSIST.chatId = chat.id; }
    for (const item of [...askThread].reverse()) {
      if (chat.items.includes(item)) continue;
      item.at = item.at || new Date().toISOString();
      chat.items.push(item);
      if (!chat.title) chat.title = item.question.slice(0, 80);
      chat.updated = item.at;
    }
    askThread.length = 0;
    // the digest itself fills the same object later: save once it has an answer
    chat.items.forEach(i => { if (i.status !== 'pending' && !i._saved) { i._saved = true; assistantSaveSoon(); } });
  }
  renderAssistant();
}

function renderAssistant(scrollDown) {
  if (!ASSIST.loaded) { assistantLoad(); return; }
  renderChatList();
  renderAssistantHead();
  renderAskScope();
  const box = document.getElementById('ask-thread');
  if (!box) return;
  const chat = currentChat();
  if (!chat || !chat.items.length) {
    box.innerHTML = renderAssistantEmpty();
    return;
  }
  box.innerHTML = chat.items.map((it, i) => renderAssistantItem(it, i === chat.items.length - 1)).join('');
  assistantFillAnswers(box, chat);
  if (scrollDown) {
    const scroller = document.getElementById('library-answer');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }
}

// The answers of a conversation in `box`: sanitized markdown, then "[2]" becomes a link with its quote
function assistantFillAnswers(box, chat) {
  for (const item of chat.items) {
    const el = box.querySelector(`[data-as-answer="${Number(item.id) || 0}"]`);
    if (!el) continue;
    el.innerHTML = sanitizedMarkdown(item.data?.answer || '');
    const byN = Object.fromEntries((item.data?.sources || []).map(s => [s.n, s]));
    linkifyCitations(el, byN, item.id);
    el.querySelectorAll('.lib-cite').forEach(b => {
      const s = byN[b.textContent];
      if (!s) return;
      b.title = asRefTip(s, item);
      b.className = 'as-ref';
      b.textContent = `▶ ${asRefLabel(s, item)}`;
    });
    // A time the model wrote itself («[00:34]») seeks there, as in «Итоги»: a source's link goes to the start of the
    // fragment found, which may be half a minute before the words cited (found on a PC). Only for an answer about one
    // recording, where a bare time has one place to go
    const recs = new Set((item.data?.sources || []).map(s => s.meeting_id));
    const mid = chat.meeting ?? (recs.size === 1 ? [...recs][0] : null);
    if (mid != null) linkifyTimestamps(el, 0, sec => { switchAppView('library'); selectMeetingAndSeek(mid, sec); });
    markAnswerNames(el, item);  // a person's name: a click puts another person in its place (app.js)
  }
}

// --- The questions about the open recording (asked by the user: the small «Вопрос об этой записи» opened a small
// field; the questions are now a conversation as in the assistant): the card «Спросить о записи» of «Итоги». Its
// conversation is one of the assistant's, tied to the recording (chat.meeting), its scope the recording; it is
// listed in the assistant too, where it goes on. The field keeps its text while «Итоги» are drawn again
const REC_ASK = { draft: '' };
const REC_ASK_SUGGEST = ['recAskS1', 'recAskS2', 'recAskS3'];

function recAskChat(m, create = false) {
  if (!m) return null;
  let chat = ASSIST.chats.find(c => c.meeting === m.id) || null;
  if (!chat && create) {
    chat = newChatObject();
    chat.meeting = m.id;
    chat.title = m.title || '';
    ASSIST.chats.unshift(chat);
  }
  return chat;
}

// The card's markup (renderSummaryPanel); its conversation is drawn by recAskRender
function recAskCardHtml(ai) {
  const tip = ai ? '' : ` aria-disabled="true" title="${escapeHtml(t('anNeedModel'))}"`;
  return `<section id="rec-ask" class="scard rec-ask">
      <h3 class="sc-h"><span class="sc-ic" aria-hidden="true">${recCardIcon('ask')}</span><span class="sc-name">${escapeHtml(t('recAskTitle'))}</span>
        <span class="flex-1"></span><button class="rec-ask-open" data-click="recAskOpenAssistant" title="${escapeHtml(t('recAskOpenTip'))}">${escapeHtml(t('recAskOpen'))}</button></h3>
      <div id="rec-ask-thread" class="rec-ask-thread"></div>
      <div class="rec-ask-box">
        <textarea id="rec-ask-input" rows="2" data-keydown="recAskKey" data-keydown-args='[{"$": "event"}]' data-input="recAskSync"
          placeholder="${escapeHtml(t('recAskPh'))}" aria-label="${escapeHtml(t('recAskPh'))}"></textarea>
        <button id="rec-ask-send" class="rec-ask-send" data-click="recAskSendOrStop"${tip}></button>
      </div>
    </section>`;
}

function recAskRender(scrollDown) {
  const box = document.getElementById('rec-ask-thread');
  const m = state.activeMeeting;
  if (!box || !m) return;
  if (!ASSIST.ready) { assistantLoad(); return; }  // drawn once the conversations are loaded
  const chat = recAskChat(m);
  const items = chat ? chat.items : [];
  box.innerHTML = items.length ? items.map((it, i) => renderAssistantItem(it, i === items.length - 1, true)).join('')
    : `<div class="rec-ask-sugg">${REC_ASK_SUGGEST.map((k, i) => `<button class="as-chip-q" data-click="recAskSuggest" data-click-args='[${i}]'>${escapeHtml(t(k))}</button>`).join('')}</div>`;
  if (chat) assistantFillAnswers(box, chat);
  if (scrollDown) box.scrollTop = box.scrollHeight;
  const input = document.getElementById('rec-ask-input');
  if (input && input.value !== REC_ASK.draft && document.activeElement !== input) input.value = REC_ASK.draft;
  recAskSync();
}

function recAskSync() {
  const input = document.getElementById('rec-ask-input');
  const btn = document.getElementById('rec-ask-send');
  if (!input || !btn) return;
  REC_ASK.draft = input.value;
  const pending = assistantPending(recAskChat(state.activeMeeting));
  const label = pending ? t('rdSasStop') : t('asSendTip');
  btn.innerHTML = pultIcon(pending ? 'stop' : 'send');
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.classList.toggle('as-send-stop', !!pending);
  btn.disabled = !pending && !input.value.trim();
}

function recAskSend(text) {
  const m = state.activeMeeting;
  if (!m) return;
  if (!aiAvailable()) { flashNoAiBanner(); return; }
  if (!ASSIST.ready) { assistantLoad().then(() => recAskSend(text)); return; }
  assistantSend(text, { type: 'meeting', id: m.id }, recAskChat(m, true));
}

function recAskSendOrStop() {
  const p = assistantPending(recAskChat(state.activeMeeting));
  if (p) assistantStop(p.id);
  else recAskSend();
}

function recAskKey(e) {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); recAskSendOrStop(); }
}

function recAskSuggest(i) { recAskSend(t(REC_ASK_SUGGEST[i])); }
function recAskFollow(i) { recAskSend(t(ASSIST_FOLLOW[i])); }

function recAskEdit(itemId) {
  const item = assistantFindItem(itemId);
  const input = document.getElementById('rec-ask-input');
  if (!item || !input) return;
  input.value = item.question;
  recAskSync();
  input.focus();
}

// The field from elsewhere (the menu of «Итоги»: «Задать вопрос…»)
function recAskFocus() {
  let input = document.getElementById('rec-ask-input');
  if (!input) {  // another section of the analysis is shown: the card is in «Итоги»
    state.activeSummaryTab = 'protocol';
    renderSummaryPanel();
    input = document.getElementById('rec-ask-input');
  }
  if (!input) return;
  input.scrollIntoView({ block: 'nearest', behavior: scrollMotion() });
  input.focus();
}

// The conversation goes on in the assistant, with the recording as its scope
function recAskOpenAssistant() {
  const m = state.activeMeeting;
  if (!m) return;
  const go = () => {
    const chat = recAskChat(m, true);
    ASSIST.chatId = chat.id;
    openLibraryAsk(REC_ASK.draft, { type: 'meeting', id: m.id });
    renderAssistant(true);
  };
  if (ASSIST.ready) go(); else assistantLoad().then(go);
}

// Ctrl+N in the assistant: a new conversation
document.addEventListener('keydown', e => {
  if (state.appView !== 'ask' || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'n' || e.altKey || e.shiftKey) return;
  e.preventDefault();
  assistantNewChat();
});

// Entering the section: its cards (the suggestions, or the questions and answers) rise one after another
registerView('ask', { show: () => pultRise(document.getElementById('ask-thread'), '.as-card, .as-q, .as-a') });
