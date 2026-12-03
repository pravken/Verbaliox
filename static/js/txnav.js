// --- The margins beside the text of a recording ---
// Asked by the user: on a wide window the text column («Чат» or «Текст») leaves wide empty margins. The left one
// holds «Содержание»: the chapters of the analysis with their times (without chapters, the speakers with their share
// of the talk), the current one marked — the one playing, or, paused, the one in view; a click moves the player and
// the text there. The right one holds «К звучащей фразе» while the recording plays and the text was scrolled away
// from the phrase heard. Both are layers over #wview-transcript placed by measure: the text column never moves.
// A window too narrow for the margins hides the contents, and the button sits in the corner of the text area.
// Following the speech is switched by #autoscroll-btn beside «Чат | Текст» and by the item of «Оригинал ▾».

const TXNAV_PANEL_MIN = 168;   // px: a narrower contents panel cuts the titles to a word: hidden
const TXNAV_PANEL_MAX = 248;
const TXNAV_GAP = 40;          // px between the text column and a layer in its margin
const TXNAV_EDGE = 16;         // px from the edge of the text area (and of the window side)
const txNav = { mode: '', items: [], active: -1, raf: 0, dir: '', pin: null };

function txNavFollowSaved() {
  try { return localStorage.getItem('verbaliox_follow') !== '0'; } catch (e) { return true; }
}

// The switch and the item of the menu say the same (the menu is drawn again by renderTranslationControls)
function setAutoScroll(on) {
  state.autoScroll = !!on;
  try { localStorage.setItem('verbaliox_follow', on ? '1' : '0'); } catch (e) { /* this session only */ }
  const btn = document.getElementById('autoscroll-btn');
  if (btn) {
    btn.setAttribute('aria-checked', on ? 'true' : 'false');  // the switch inside shows it (styles.css .tx-follow)
  }
  txNavTick();
}

function toggleAutoScroll() {
  setAutoScroll(state.autoScroll === false);
  if (state.autoScroll) state.userScrollAt = 0;  // on again: the text goes to the phrase heard at once
  if (typeof renderTranslationControls === 'function' && state.activeMeeting) renderTranslationControls();
}

// What the margins list: the chapters, or the speakers
function txNavRender() {
  const toc = document.getElementById('tx-toc');
  if (!toc) return;
  const m = state.activeMeeting;
  const segs = (m && m.segments) || [];
  const btn = document.getElementById('autoscroll-btn');
  if (btn) btn.hidden = !segs.length;
  const chapters = typeof _chapters !== 'undefined' ? _chapters : [];
  txNav.active = -1;
  txNav.pin = null;
  if (!segs.length) {
    txNav.mode = '';
    txNav.items = [];
    toc.innerHTML = '';
    txNavLayout();
    return;
  }
  let rows;
  if (chapters.length) {
    txNav.mode = 'chapters';
    txNav.items = chapters.map(c => ({ start: Number(c.start) || 0 }));
    rows = chapters.map((c, i) => `<button type="button" class="txn-row" id="txn-${i}" data-click="txNavGo" data-click-args='[${i}]'
        title="${escapeHtml(c.desc ? `${c.title} — ${c.desc}` : c.title)}">
        <span class="txn-time">${formatTime(c.start)}</span><span class="txn-title">${escapeHtml(c.title)}</span></button>`).join('');
  } else {
    // the time each one speaks, the largest share first
    const talk = new Map();
    let total = 0;
    for (const s of segs) {
      const d = Math.max(0, (Number(s.end) || 0) - (Number(s.start) || 0));
      talk.set(s.speaker, (talk.get(s.speaker) || 0) + d);
      total += d;
    }
    txNav.mode = 'speakers';
    txNav.items = [...talk.entries()].sort((a, b) => b[1] - a[1]).map(([id, sec]) => ({ id, share: total ? sec / total : 0 }));
    rows = txNav.items.map((it, i) => {
      const sp = rpSpeaker(it.id);
      const pct = Math.round(it.share * 100);
      const tip = `${t('txTocShareTip').replace('{name}', () => sp.name).replace('{p}', () => pct)} ${t('txTocNextTip')}`;
      return `<button type="button" class="txn-row txn-spk" id="txn-${i}" data-click="txNavGo" data-click-args='[${i}]' title="${escapeHtml(tip)}"
          style="--pc:${escapeHtml(sp.color)}">
          <span class="txn-dot" aria-hidden="true"></span><span class="txn-title">${escapeHtml(sp.name)}</span><span class="txn-pct">${pct}%</span>
          <span class="txn-bar" aria-hidden="true"><i style="width:${Math.max(2, pct)}%"></i></span></button>`;
    }).join('');
  }
  const head = txNav.mode === 'chapters' ? t('txTocTitle') : t('txTocSpeakers');
  toc.innerHTML = `<div class="txn-head">${escapeHtml(head)}</div><div class="txn-list">${rows}</div>`
    + (txNav.mode === 'speakers' ? `<p class="txn-hint">${escapeHtml(t('txTocNoChapters'))}</p>` : '');
  txNavLayout();
  txNavTick();
}

// Places the layers in the margins of the text column, or hides them
function txNavLayout() {
  const pane = document.getElementById('wview-transcript');
  const box = document.getElementById('transcript-container');
  const inner = document.getElementById('transcript-inner');
  const toc = document.getElementById('tx-toc');
  const fab = document.getElementById('tx-fab');
  if (!pane || !box || !inner || !toc || !fab) return;
  const pr = pane.getBoundingClientRect(), cr = box.getBoundingClientRect(), ir = inner.getBoundingClientRect();
  if (!cr.width || !cr.height || !txNav.mode) {
    toc.hidden = true;
    txNav.wide = false;
    return;
  }
  const bar = cr.width - box.clientWidth;  // the scrollbar of the text
  const left = ir.left - cr.left, right = cr.right - bar - ir.right;
  const w = Math.min(TXNAV_PANEL_MAX, left - TXNAV_GAP - TXNAV_EDGE);
  toc.hidden = w < TXNAV_PANEL_MIN;
  if (!toc.hidden) {
    toc.style.width = `${w}px`;
    toc.style.left = `${ir.left - pr.left - TXNAV_GAP - w}px`;
    toc.style.top = `${cr.top - pr.top + 20}px`;
    toc.style.maxHeight = `${Math.max(120, cr.height - 40)}px`;
  }
  // the button: in the right margin when it fits there, else in the corner of the text area
  const fw = fab.offsetWidth || 168, fh = fab.offsetHeight || 32;
  const wide = right >= fw + TXNAV_GAP + TXNAV_EDGE;
  txNav.wide = wide;
  fab.classList.toggle('txn-fab-corner', !wide);
  fab.style.left = `${wide ? ir.right - pr.left + TXNAV_GAP : cr.left - pr.left + box.clientWidth - TXNAV_EDGE - fw}px`;
  fab.style.top = `${cr.bottom - pr.top - (wide ? 20 : TXNAV_EDGE) - fh}px`;
}

// The phrase in tx.items that started last at `t` (between phrases too: the one before the pause)
function txNavItemAt(t) {
  const list = _playbackIndex.segments;
  let lo = 0, hi = list.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].s <= t + 0.05) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found >= 0 ? list[found].i : (list.length ? list[0].i : -1);
}

// The element of a phrase, or the box of its part not drawn yet (a long text draws its parts as they come near)
function txNavItemBox(i) {
  const seg = tx.items[i];
  if (!seg) return null;
  return document.getElementById(`seg-${Number(seg.id) || 0}`)
    || document.querySelector(`#transcript-inner .tx-chunk[data-chunk="${Math.floor(i / TX_CHUNK)}"]`);
}

function txNavInView(el) {
  if (!el) return false;
  const c = document.getElementById('transcript-container').getBoundingClientRect(), r = el.getBoundingClientRect();
  return r.bottom > c.top + 8 && r.top < c.bottom - 8;
}

// The moment the contents mark: the one playing; paused, the phrase at the player if it is in view, else the
// phrase in the middle of the text in view (the top and the end of the text: the first and the last)
function txNavRefTime() {
  const p = document.getElementById('media-player');
  const cur = p ? p.currentTime || 0 : 0;
  if (!tx.items.length || (p && !p.paused)) return cur;
  const atPlayer = txNavItemAt(cur);
  if (atPlayer >= 0 && txNavInView(txNavItemBox(atPlayer))) return cur;
  const box = document.getElementById('transcript-container');
  if (box.scrollTop <= 4) return Number(tx.items[0].start) || 0;
  if (box.scrollTop + box.clientHeight >= box.scrollHeight - 4) return Number(tx.items[tx.items.length - 1].start) || 0;
  const y = box.getBoundingClientRect().top + box.clientHeight / 2;
  const chunks = document.querySelectorAll('#transcript-inner .tx-chunk');
  for (const ch of chunks) {
    const r = ch.getBoundingClientRect();
    if (r.bottom < y) continue;
    if (!ch.dataset.rendered) return Number((tx.items[Number(ch.dataset.chunk) * TX_CHUNK] || {}).start) || 0;
    let last = null;
    for (const el of ch.querySelectorAll('.segment-row')) {
      if (el.getBoundingClientRect().top > y) break;
      last = el;
    }
    return Number((last || ch.querySelector('.segment-row'))?.dataset.start) || 0;
  }
  return cur;
}

// The current item of the contents and the button back to the phrase heard
function txNavTick() {
  const toc = document.getElementById('tx-toc');
  if (!toc || !txNav.mode) { txNavFab(''); return; }
  let idx = -1;
  if (txNav.pin && Date.now() < txNav.pin.until) idx = txNav.pin.idx;
  else {
    txNav.pin = null;
    const ref = txNavRefTime();
    if (txNav.mode === 'chapters') {
      idx = 0;  // before the first one starts, the first is the current one
      txNav.items.forEach((c, i) => { if (c.start <= ref + 0.25) idx = i; });
    } else {
      const segs = rpSegments();
      const seg = segs[Math.max(0, rpSegIndexAt(ref))];
      idx = seg ? txNav.items.findIndex(it => it.id === seg.speaker) : -1;
    }
  }
  if (idx !== txNav.active) {
    const old = document.getElementById(`txn-${txNav.active}`);
    old?.classList.remove('txn-on');
    old?.removeAttribute('aria-current');
    const el = document.getElementById(`txn-${idx}`);
    el?.classList.add('txn-on');
    el?.setAttribute('aria-current', 'true');
    txNav.active = idx;
    // a long contents keeps the current item in its view
    const list = toc.querySelector('.txn-list');
    if (el && list && list.scrollHeight > list.clientHeight) {
      const top = el.offsetTop - list.offsetTop;
      if (top < list.scrollTop || top + el.offsetHeight > list.scrollTop + list.clientHeight) {
        list.scrollTo({ top: top - list.clientHeight / 2 + el.offsetHeight / 2, behavior: scrollMotion() });
      }
    }
  }
  txNavFab(txNavFabDir());
}

// Where the phrase heard is when the text was scrolled away from it while playing: 'up', 'down' or ''
function txNavFabDir() {
  const p = document.getElementById('media-player');
  if (!p || p.paused || !tx.items.length) return '';
  // following picks the phrase up by itself: no button that would flash for a moment
  if (state.autoScroll !== false && Date.now() - (state.userScrollAt || 0) > 4000) return '';
  const el = txNavItemBox(txNavItemAt(p.currentTime || 0));
  if (!el) return '';
  const c = document.getElementById('transcript-container').getBoundingClientRect(), r = el.getBoundingClientRect();
  if (!c.height) return '';
  return r.bottom < c.top + 8 ? 'up' : r.top > c.bottom - 8 ? 'down' : '';
}

function txNavFab(dir) {
  const fab = document.getElementById('tx-fab');
  if (!fab || dir === txNav.dir) return;
  txNav.dir = dir;
  fab.classList.toggle('txn-fab-on', !!dir);
  fab.classList.toggle('txn-fab-up', dir === 'up');
  fab.setAttribute('aria-hidden', dir ? 'false' : 'true');
  fab.tabIndex = dir ? 0 : -1;
}

// «К звучащей фразе»: the text goes back to the phrase heard, and follows the speech again
function txNavBack() {
  const p = document.getElementById('media-player');
  setAutoScroll(true);
  state.userScrollAt = 0;
  if (typeof renderTranslationControls === 'function' && state.activeMeeting) renderTranslationControls();
  const i = txNavItemAt(p ? p.currentTime || 0 : 0);
  const el = (p ? updatePlaybackHighlight(p.currentTime || 0, true) : null) || (i >= 0 ? transcriptSegmentElement(i, true) : null);
  el?.scrollIntoView({ behavior: scrollMotion(), block: 'center' });
  txNavFab('');
}

// A click in the contents: a chapter's start; a speaker's next phrase after the moment marked (then their first)
function txNavGo(i) {
  const it = txNav.items[i];
  if (!it) return;
  let at = it.start;
  if (txNav.mode === 'speakers') {
    const ref = txNavRefTime();
    const theirs = tx.items.filter(s => s.speaker === it.id);
    const next = theirs.find(s => (Number(s.start) || 0) > ref + 0.05) || theirs[0];
    if (!next) return;
    at = Number(next.start) || 0;
  }
  txNavJump(at);
  txNav.pin = { idx: i, until: Date.now() + 1200 };  // through the smooth scroll the item clicked stays marked
  txNavTick();
}

// The player and the text at a moment; playing goes on, paused stays paused
function txNavJump(at) {
  const p = document.getElementById('media-player');
  if (p) {
    if (p.readyState >= 1) p.currentTime = at;
    else p.addEventListener('loadedmetadata', () => { p.currentTime = at; }, { once: true });
  }
  state.userScrollAt = 0;
  const i = txNavItemAt(at);
  const el = i >= 0 ? transcriptSegmentElement(i, true) : null;
  if (el) {
    el.scrollIntoView({ behavior: scrollMotion(), block: 'center' });
    el.classList.remove('rp-jump');
    void el.offsetWidth;
    el.classList.add('rp-jump');
    setTimeout(() => el.classList.remove('rp-jump'), 1500);
  }
  updatePlaybackHighlight(at, false);
  if (typeof rpRender === 'function') rpRender();
}

(function txNavWire() {
  const box = document.getElementById('transcript-container');
  const toc = document.getElementById('tx-toc');
  const p = document.getElementById('media-player');
  if (!box || !toc) return;
  const soon = () => {
    if (txNav.raf) return;
    txNav.raf = requestAnimationFrame(() => { txNav.raf = 0; txNavTick(); });
  };
  box.addEventListener('scroll', soon, { passive: true });
  p?.addEventListener('play', soon);
  p?.addEventListener('pause', soon);
  p?.addEventListener('seeked', soon);
  // the wheel over the contents scrolls the text, unless the contents itself has more to scroll that way
  toc.addEventListener('wheel', (e) => {
    const list = toc.querySelector('.txn-list');
    const more = list && list.scrollHeight > list.clientHeight
      && (e.deltaY < 0 ? list.scrollTop > 0 : list.scrollTop + list.clientHeight < list.scrollHeight - 1);
    if (more) return;
    e.preventDefault();
    state.userScrollAt = Date.now();
    box.scrollBy({ top: e.deltaMode === 1 ? e.deltaY * 18 : e.deltaY });
  }, { passive: false });
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => txNavLayout());
    ro.observe(box);
    ro.observe(document.getElementById('transcript-inner'));
    ro.observe(document.getElementById('tx-fab'));
  }
  window.addEventListener('resize', txNavLayout);
})();
