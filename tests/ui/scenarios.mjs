// Browser scenarios (audit 8.12): the smoke test only catches script errors, these walk the usual paths
// and check what the user would see at each step: first run, import, reading, export, undo, the Studio.
// Needs a running server over the demo data of tests/ui/seed.py (CI: .github/workflows/ci.yml):
//   node tests/ui/scenarios.mjs        (BASE=http://127.0.0.1:8799 TOKEN=smoke; SHOTS=<folder> saves a
//                                       screenshot after each step)
import { mkdirSync } from 'node:fs';

const pw = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.BASE || 'http://127.0.0.1:8799';
const token = process.env.TOKEN || 'smoke';
const shots = process.env.SHOTS || '';
if (shots) mkdirSync(shots, { recursive: true });

const browser = await pw.chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
const page = await browser.newPage({ viewport: { width: 1300, height: 860 } });
// the steps after an update open by themselves after each reload of the page, in the middle of an unrelated step
// (CI: «#upd-after intercepts pointer events» in «own days off»); the step «window after an update» opens them itself
await page.addInitScript(() => { window._setupStepsShown = true; });
page.setDefaultTimeout(8000);
// FAKE_NOW=2026-11-22T21:30:00Z: the page lives at that moment (a weekend evening, the last day of a month…)
if (process.env.FAKE_NOW) await page.clock.install({ time: new Date(process.env.FAKE_NOW) });
// CPU_SLOW=6: the page runs as on a slow computer (CI), to bring out what only fails there
if (process.env.CPU_SLOW) await (await page.context().newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.CPU_SLOW) });
const errors = [];
page.on('pageerror', e => errors.push(`page: ${e.message}`));
page.on('response', r => { if (r.status() >= 500) errors.push(`HTTP ${r.status()} ${r.url().replace(/\?.*/, '')}`); });

let n = 0;
// the window after an update opens by itself once the page has read the settings (after a reload of an earlier
// step) and stood over the next steps (CI: «#upd-after intercepts pointer events»): closed before and after each
// step but its own, with a note naming where it was found
const closeUpdAfter = async (name, when) => {
  if (name === 'window after an update') return;
  const upd = await page.evaluate(() => { const w = document.getElementById('upd-after'); if (!w) return false;
    if (typeof closeAfterUpdate === 'function') closeAfterUpdate(); else w.remove(); return true; }).catch(() => false);
  if (upd) console.log(`note: the window after an update was open ${when} «${name}»`);
};
const step = async (name, fn) => {
  await closeUpdAfter(name, 'before');
  try { await fn(); } catch (e) {
    // the first line, and for a click that timed out what stood in its way (CI shows nothing else)
    const why = e.message.split('\n').filter(l => /intercepts pointer|not visible|not stable|not enabled|outside of the viewport|waiting for/.test(l)).slice(-3).map(l => l.trim());
    errors.push(`${name}: ${e.message.split('\n')[0]}${why.length ? ` [${why.join(' | ')}]` : ''}`);
  }
  if (shots) await page.screenshot({ path: `${shots}/${String(++n).padStart(2, '0')}-${name.replace(/\W+/g, '-')}.png` });
  // a question window a step left open (a confirmation, a dialog drawn by a script such as the templates editor, whose
  // question can come a moment after its step) would stand over the next steps:
  // it is closed, and its title is printed with the step's name so the step can be fixed
  await closeUpdAfter(name, 'after');
  const left = await page.evaluate(() => [...document.querySelectorAll('div.modal-backdrop[role="dialog"]:not([id]), #templates-editor, #recog-dlg')]
    .filter(d => !d.classList.contains('hidden')).map(d => { const h = (d.querySelector('h2, h3, .font-semibold') || d).textContent.trim().slice(0, 60); d.remove(); return h; }))
    .catch(() => []);
  if (left.length) console.log(`note: «${name}» left a window open: ${left.join(' | ')}`);
};
const expect = (ok, what) => { if (!ok) throw new Error(what); };
const sleep = (ms) => page.waitForTimeout(ms);
// waits until fn (run in the page, with arg) is true: a condition, not a fixed pause that a slow runner outlasts
// waits until what matches sel is hidden: a part of the page hidden fades out in 140 ms (core.js vxFadeWatch)
const gone = (sel, what, ms = 3000) => page.waitForSelector(sel, { state: 'hidden', timeout: ms }).then(() => true, () => { throw new Error(what); });
// hidden by the page's state: also while it is still fading out (core.js vxFadeWatch)
const hid = (sel) => page.evaluate((s) => {
  const el = document.querySelector(s);
  if (!el) return true;
  for (let e = el; e; e = e.parentElement) if (e._vxOut || e.classList.contains('hidden')) return true;
  return !el.getClientRects().length || getComputedStyle(el).visibility === 'hidden';
}, sel);
const until = async (fn, what, ms = 5000, arg) => {
  const end = Date.now() + ms;
  for (;;) {
    if (await page.evaluate(fn, arg).catch(() => false)) return;
    if (Date.now() > end) throw new Error(what);
    await sleep(100);
  }
};

// The Windows pickers of the import answer as on CI's Linux, «none here»: on Windows the scenarios opened a real folder
// picker on the desktop, waited for it and failed (found on a PC). On the context: the steps' page.unrouteAll() keeps them
await page.context().route('**/api/import/pick-folder', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{"available": false, "path": ""}' }));
await page.context().route('**/api/import/pick-files', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{"available": false, "paths": []}' }));
await page.goto(`${base}/?token=${token}`);
await sleep(2000);
await page.evaluate(() => document.getElementById('first-run-wizard')?.remove());

// First run: the banner of the settings leads to the models, not «below» (1.6)
await step('first run banner', async () => {
  await page.evaluate(() => { openModal('settings', 'recognition'); document.getElementById('first-run-banner').classList.remove('hidden'); });
  await sleep(400);
  await page.click('#first-run-banner button');
  await sleep(300);
  expect(await page.evaluate(() => !document.querySelector('[data-stab="models"]').classList.contains('hidden')), 'the models tab did not open');
  await page.evaluate(() => closeModal('settings'));
});

// Import (asked by the user: simpler in «Основное», the processing in sight in «Всё»): one drop zone with its three
// ways to add, the work modes of «Сегодня» as the ways to process; «Основное» shows the language only, «Всё» the chain
// Звук → Текст → Голоса → Итоги with each stage's switches. The window keeps its size and its two buttons their place
// whatever the level and the list; a mode fills the stages, a switch changed by hand makes them «Мои настройки»; what
// does not apply to the model stays in sight, greyed, with the reason; impSubmit sends what is in sight
await step('import window', async () => {
  const level0 = await page.evaluate(() => document.documentElement.dataset.uiLevel || 'full');
  const vis = (sel) => page.evaluate(s => { const el = document.querySelector(s); return !!el && el.getClientRects().length > 0; }, sel);
  const boxes = () => page.evaluate(() => Object.fromEntries(['#modal-import .imp-card', '#imp-cancel', '#imp-go'].map(s => {
    const b = document.querySelector(s).getBoundingClientRect(); return [s, [b.x, b.y, b.width, b.height].map(Math.round).join()];
  })));
  try {
    await page.evaluate(() => applyUiLevel('basic'));
    await page.evaluate(() => openImportDialog({ mode: 'files' }));
    await sleep(400);
    expect(await vis('#imp-drop') && await vis('#imp-add-files') && await vis('#imp-add-folder') && await vis('#imp-add-link'), '«Основное»: the drop zone and its three buttons are not shown');
    expect(!(await vis('#imp-link-row')) && !(await vis('#imp-path-row')), '«Основное»: the link and path fields are open from the start');
    const cards = await page.$$eval('#imp-presets .wm-card', els => els.map(e => [e.dataset.preset, !!e.querySelector('.wm-card-ic svg'), e.querySelector('.wm-card-n').textContent]));
    expect(cards.map(c => c[0]).join() === 'rec,sum,sub,mine' && cards.every(c => c[1]), `the work modes: ${JSON.stringify(cards)}`);
    expect(cards.map(c => c[2]).join() === 'Только запись,Запись и итоги,Субтитры и перевод,Мои настройки', `the work modes' names: ${cards.map(c => c[2])}`);
    expect(await page.$$eval('#imp-presets [aria-checked="true"]', els => els.length) === 1, 'not one work mode is chosen');
    expect(await vis('#upload-language') && !(await vis('#upload-model')) && !(await vis('#imp-chain')), '«Основное»: the language alone is not what is shown');
    expect(!(await vis('#imp-modes')) && !(await vis('#imp-more-btn')), 'the old tabs or «Изменить» are still there');
    const empty = await boxes();
    // files added: the window keeps its size, the buttons their place
    await page.evaluate(() => {
      window.__impProbe = impProbeDuration;  // the lengths the browser would read from the files' headers
      window.impProbeDuration = (f) => Promise.resolve({ 'Планёрка.mp4': 3725, 'Заметка.m4a': 250 }[f.name] ?? null);
      impAddFiles([new File(['x'], 'Планёрка.mp4', { type: 'video/mp4' }), new File(['y'], 'Заметка.m4a', { type: 'audio/mp4' })]);
    });
    await sleep(200);
    expect(await page.$$eval('#imp-list .imp-row', els => els.length) === 2 && !(await vis('#imp-empty')), 'the files are not listed');
    expect(/01:02:05|1:02:05/.test(await page.textContent('#imp-list')), `no length in the list: ${await page.textContent('#imp-list')}`);
    const basic = await boxes();
    expect(JSON.stringify(basic) === JSON.stringify(empty), `the window moved when files were added: ${JSON.stringify([empty, basic])}`);
    // «Вставить ссылку»: the link field opens with the cursor in it
    await page.click('#imp-add-link');
    await sleep(200);
    expect(await vis('#imp-link-row') && await page.evaluate(() => document.activeElement?.id) === 'url-import-input', '«Вставить ссылку» did not open the link field');
    expect(/YouTube/.test(await page.textContent('#imp-link-note')), 'no hint of what a link can be');
    // «Всё»: the same window, the chain in sight
    await page.evaluate(() => applyUiLevel('full'));
    await sleep(200);
    const full = await boxes();
    expect(JSON.stringify(full) === JSON.stringify(basic), `the window changed with the level: ${JSON.stringify([basic, full])}`);
    expect(await vis('#imp-chain') && await vis('#upload-model') && await vis('#upload-speakers') && await vis('#imp-sound'), '«Всё»: the chain is not in sight');
    const stages = await page.$$eval('#imp-chain .imp-stg', els => els.map(e => e.querySelector('.imp-stg-n').textContent));
    expect(stages.join() === 'Звук,Текст,Голоса,Итоги', `the stages: ${stages}`);
    expect(await page.evaluate(() => !!document.getElementById('upload-language').closest('.imp-stg[data-stage="text"]')), 'the language is not in the stage «Текст»');
    expect(await page.$$eval('#imp-sound .imp-sw', els => els.map(e => e.dataset.key).join()) === 'denoise,loudnorm,leveling,vad', 'the switches of «Звук»');
    // the estimate in the narrow stage «Текст» wraps to two lines, and stays inside its frame (reported by the user: a
    // fixed height let the lines out)
    const eta = await page.evaluate(() => {
      const e = document.getElementById('imp-eta'), was = [e.className, document.getElementById('imp-eta-text').innerHTML];
      e.classList.remove('hidden');
      document.getElementById('imp-eta-text').innerHTML = 'Займёт около <b>12 мин</b> · <span class="imp-eta-dev">NVIDIA GeForce RTX 3090</span>';
      const b = e.getBoundingClientRect(), tx = document.getElementById('imp-eta-text').getBoundingClientRect();
      const out = { inStage: !!e.closest('.imp-stg[data-stage="text"]'), box: [b.top, b.bottom].map(Math.round), text: [tx.top, tx.bottom].map(Math.round), lines: Math.round(tx.height / 15) };
      [e.className, document.getElementById('imp-eta-text').innerHTML] = was;
      return out;
    });
    expect(eta.inStage && eta.lines >= 2 && eta.text[0] >= eta.box[0] && eta.text[1] <= eta.box[1], `the estimate is out of its frame: ${JSON.stringify(eta)}`);
    // a mode fills the stages
    await page.click('#imp-presets [data-preset="sub"]');
    await sleep(150);
    let st = await page.evaluate(() => ({ d: document.getElementById('imp-sw-diarization').checked, s: document.getElementById('imp-sw-summary').checked,
      t: document.getElementById('imp-sw-transcribe').checked, on: document.querySelector('#imp-presets [aria-checked="true"]').dataset.preset }));
    expect(!st.d && !st.s && st.t && st.on === 'sub', `«Субтитры и перевод» did not fill the stages: ${JSON.stringify(st)}`);
    await page.click('#imp-presets [data-preset="rec"]');
    await sleep(150);
    expect(/^Добавить/.test(await page.textContent('#imp-go')) && !(await page.isChecked('#imp-sw-transcribe')), '«Только запись» does not only add');
    expect(await page.isDisabled('#imp-sw-summary') && await page.isDisabled('#upload-model'), '«Только запись»: the recognition stays to be chosen');
    await page.click('#imp-presets [data-preset="sum"]');
    await sleep(150);
    // a switch by hand: «Мои настройки»
    await page.click('#imp-sw-summary');
    await sleep(150);
    st = await page.evaluate(() => ({ on: document.querySelector('#imp-presets [aria-checked="true"]').dataset.preset, d: document.querySelector('#imp-presets [data-preset="mine"] .wm-card-d').textContent }));
    expect(st.on === 'mine' && /вручную/.test(st.d), `a switch by hand did not make «Мои настройки»: ${JSON.stringify(st)}`);
    // what does not apply to the model: greyed with the reason (leveling not for Whisper, the silence skip only for it)
    await page.evaluate(() => { window.__impModel = document.getElementById('upload-model').value; window.__impAdded = []; });
    const na = async (model) => page.evaluate((m) => {
      const sel = document.getElementById('upload-model');
      if (![...sel.options].some(o => o.value === m)) { sel.add(new Option(m, m)); window.__impAdded.push(m); }
      sel.value = m;
      impOnModel();
      return [...document.querySelectorAll('#imp-sound .imp-sw')].filter(e => e.classList.contains('is-na'))
        .map(e => [e.dataset.key, e.querySelector('input').disabled, !!e.querySelector('.imp-sw-why')?.textContent]);
    }, model);
    const w = await na('large-v3'), g = await na('gigaam-v4-e2e-rnnt');
    expect(JSON.stringify(w) === '[["leveling",true,true]]', `Whisper: ${JSON.stringify(w)}`);
    expect(JSON.stringify(g) === '[["vad",true,true]]', `GigaAM: ${JSON.stringify(g)}`);
    // the start sends what the stages say (a path, answered here)
    const sent = [];
    await page.route('**/api/meetings/local-path', r => { sent.push(JSON.parse(r.request().postData() || '{}')); r.fulfill({ status: 200, contentType: 'application/json', body: '{"created": []}' }); });
    await page.route('**/api/import/folder-files', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{"is_dir": false}' }));
    await page.evaluate(() => {
      state.imp.items = [];
      impAddPaths(['D:\\Записи\\встреча.mp4']);
      impPreset('sub');
      impToggle('leveling', true);
      impSubmit();
    });
    await until(() => document.getElementById('modal-import').classList.contains('hidden'), 'the window did not close after the start');
    await page.unroute('**/api/meetings/local-path');
    await page.unroute('**/api/import/folder-files');
    const pr = sent[0] && sent[0].processing;
    expect(pr && pr.transcribe === true && pr.diarization === false && pr.summary === false && pr.leveling === true && pr.vad === false
      && sent[0].model_name === 'gigaam-v4-e2e-rnnt', `what was sent: ${JSON.stringify(sent)}`);
  } finally {
    await page.evaluate((l) => {
      if (typeof impIsOpen === 'function' && impIsOpen()) closeModal('import');
      if (window.__impProbe) window.impProbeDuration = window.__impProbe;
      const sel = document.getElementById('upload-model');
      for (const m of window.__impAdded || []) sel.querySelector(`option[value="${m}"]`)?.remove();
      if (window.__impModel != null) sel.value = window.__impModel;
      applyUiLevel(l);
    }, level0);
  }
});

// Reading: a recording opens with its text; the recognition is one button that says it opens («версии и
// действия ▾», asked by the user: two rows always in sight for what is done once); it opens the row, with
// the precise mode among its choices. «Без запинок» is in «Язык ▾», «Следовать» a switch of its own
await step('read a recording', async () => {
  await page.evaluate(() => openMeeting(1));
  await until(() => document.querySelectorAll('#transcript-container .segment-row').length > 0, 'no transcript lines', 8000);
  await gone('#tx-model-bar', 'the recognition row is not folded');
  // one control: «Текст: … ▾» with the versions, the panel «Распознавание» and its actions (they were «≡» and «⋯»
  // beside it, asked by the user: one menu)
  expect(/Текст:/.test(await page.textContent('#tx-model-chip')), 'no version button');
  expect(!(await page.$('#tx-more-btn')) && !(await page.$('#tx-panel-btn')), '«⋯» or «≡» is still in the bar');
  await page.click('#tx-model-chip');
  await sleep(200);
  const versions = await page.$$eval('#text-menu button', els => els.map(e => e.textContent));
  // the version shown is told by the accent (aria-current), not by a «✓»
  expect(await page.locator('#text-menu button.tm-on[aria-current="true"]').count() === 1, `the version shown is not marked: ${versions.join(' | ')}`);
  expect(!versions.some(x => x.includes('✓')), `a tick is left in the menu: ${versions.join(' | ')}`);
  expect(versions.some(x => /Панель распознавания/.test(x)) && versions.some(x => /Распознать заново…/.test(x)) && versions.some(x => /Удалить версию/.test(x)),
    `the menu lacks the panel or the actions: ${versions.join(' | ')}`);
  await page.click('#text-menu button:has-text("Панель распознавания")');
  expect(await page.isVisible('#tx-model-bar'), '«Панель распознавания» does not open the panel');
  await page.click('#tx-model-chip'); await sleep(200);
  expect(await page.locator('#text-menu button.tm-on:has-text("Панель распознавания")').count() === 1, 'the open panel is not marked in the menu');
  await page.click('#text-menu button:has-text("Панель распознавания")');
  await gone('#tx-model-bar', 'the row does not fold back');
  await gone('#chapters-bar', 'the chapters are shown twice');
  // «Язык ▾»: what is shown, what to translate and «Без запинок» in one panel («EN» and «Оригинал ▾» were two buttons);
  // «Следовать» is a button of the bar, not in it
  expect(/^Язык: /.test((await page.textContent('#tx-view-btn')).trim()) && !(await page.$('#tx-quick-langs')), 'no «Язык ▾», or the quick «EN» is left');
  await page.click('#tx-view-btn');
  const items = await page.$$eval('#tx-view-menu button', els => els.map(e => e.textContent.trim()));
  const heads = await page.$$eval('#tx-view-menu .lt-fcol-t', els => els.map(e => e.textContent.trim()));
  expect(heads.includes('Показать') && heads.includes('Текст') && items.some(x => /Без запинок/.test(x)) && !items.some(x => /Следовать/.test(x)),
    `the panel «Язык»: ${heads} / ${items.join(' | ')}`);
  const before = await page.evaluate(() => !!state.noFillers);
  await page.click('#tx-view-menu button:has-text("Без запинок")');
  expect(await page.evaluate(() => !!state.noFillers) !== before, '«Без запинок» did not switch');
  await page.evaluate(() => txViewToggle('fillers'));
});

// Recognized by three models (reported by the user: only the two begun were shown): the one still to come and the
// merge after them are among the versions, waiting
await step('recognition by several models: the versions to come are shown', async () => {
  // the recording's own model leads, Whisper Pro runs, a third model waits (GigaAM, or Turbo if GigaAM is its own)
  const [id, own] = await page.evaluate(() => [state.activeMeeting.id, state.activeMeeting.transcript_model]);
  const third = own === 'gigaam-v4' ? 'large-v3-turbo' : 'gigaam-v4';
  await page.route(`**/api/meetings/${id}/precise-models`, r => r.fulfill({ json: { models: [own, 'large-v3', third] } }));
  await page.route(`**/api/meetings/${id}/transcript-versions/large-v3`, r => r.request().method() === 'GET'
    ? r.fulfill({ json: { model: 'large-v3', at: '2026-12-08 10:00:00', language: 'ru', speakers: { SPEAKER_00: { name: 'Анна' } },
      segments: [{ id: 1, start: 0, end: 2, speaker: 'SPEAKER_00', text: 'Версия второй модели' }] } }) : r.fallback());
  const chips = () => page.evaluate(() => [...document.querySelectorAll('#tx-model-chips .tx-seg-btn')]
    .map(b => [b.textContent.trim().replace(/^✓/, ''), b.className.match(/is-(busy|wait|done|shown)/)[1], b.disabled, b.getAttribute('aria-checked')]));
  try {
    // Whisper Pro at work: GigaAM and the merge wait their turn
    await page.evaluate(async () => {
      const m = state.activeMeeting;
      window.__txWas = { ...m };
      Object.assign(m, { status: 'transcribing', asr_now: 'large-v3', processing: { ...(m.processing || {}), ensemble: true } });
      state.txPlan = null; state.txBarOpen = true;
      renderTxModelBar();
      for (let i = 0; i < 40 && !(state.txPlan && state.txPlan.models); i++) await new Promise(r => setTimeout(r, 50));
      await new Promise(r => setTimeout(r, 50));
    });
    let c = await chips();
    const st = Object.fromEntries(c.map(([n, s]) => [n, s]));
    const thirdName = await page.evaluate(x => formatModelName(x), third);
    expect(st['Whisper Pro'] === 'busy' && st[thirdName] === 'wait' && c.filter(x => x[1] === 'wait').length === 2,
      `the versions while three models run: ${JSON.stringify(c)}`);
    // the third at work, Whisper Pro made: it opens to read (asked by the user: the ones ready could not be clicked)
    await page.evaluate(x => { window.__txThird = x; }, third);
    await page.evaluate(() => {
      const m = state.activeMeeting;
      Object.assign(m, { asr_now: window.__txThird, transcript_versions: [...(m.transcript_versions || []), { model: 'large-v3', at: '2026-12-08 10:00:00', lines: 1 }] });
      renderTxModelBar();
    });
    c = await chips();
    const pro = c.find(x => x[0] === 'Whisper Pro'), giga = c.find(x => x[0] === thirdName);
    expect(pro && pro[2] === false && giga && giga[1] === 'busy' && giga[2] === true, `ready versions are not open while the next runs: ${JSON.stringify(c)}`);
    await page.click('#tx-model-chips .tx-seg-btn:has-text("Whisper Pro")');
    await until(() => document.getElementById('transcript-container').textContent.includes('Версия второй модели'), 'the ready version did not open');
    c = await chips();
    expect(c.find(x => x[0] === 'Whisper Pro')[3] === 'true', `the version read is not marked: ${JSON.stringify(c)}`);
    // the recording read again (any place of the page): the version read stays
    await page.evaluate(() => { const m = state.activeMeeting; state.activeMeeting = { ...m.__txOwn, ...Object.fromEntries(Object.entries(m).filter(([k]) => !['segments', 'speakers', 'transcript_model', 'transcript_at', '__txOwn'].includes(k))) }; renderTranscript(); });
    expect(await page.evaluate(() => state.activeMeeting.transcript_model === 'large-v3' && !!state.activeMeeting.__txOwn), 'the version read was lost on a reload of the recording');
    // the recording's own text comes back with its chip
    const own = await page.evaluate(() => formatModelName(state.activeMeeting.__txOwn.transcript_model));
    await page.click(`#tx-model-chips .tx-seg-btn:has-text("${own}")`);
    await until(() => !document.getElementById('transcript-container').textContent.includes('Версия второй модели') && !state.activeMeeting.__txOwn,
      'the own text did not come back');
    // during the analysis the server takes edits of the text: no version is opened then (found in a review)
    const during = await page.evaluate(() => {
      const m = state.activeMeeting; m.status = 'summarizing'; renderTxModelBar();
      const pro = [...document.querySelectorAll('#tx-model-chips .tx-seg-btn')].find(b => b.textContent.includes('Whisper Pro'));
      const out = !pro || pro.disabled; m.status = 'transcribing'; renderTxModelBar(); return out;
    });
    expect(during, 'a version opens to read during the analysis');
  } finally {
    await page.unroute(`**/api/meetings/${id}/precise-models`);
    await page.unroute(`**/api/meetings/${id}/transcript-versions/large-v3`);
    await page.evaluate(() => {
      const m = state.activeMeeting, was = window.__txWas;
      txDropPreview(m); state.txPreview = null;
      Object.keys(m).forEach(k => { if (!(k in was)) delete m[k]; });
      Object.assign(m, was); state.txPlan = null; state.txBarOpen = false; renderTxModelBar(); renderTranscript();
    });
  }
});

// A recording without a text (reported by the user: the old «РАСПОЗНАВАНИЕ» panel and a band with two percents):
// one card in the content column; while the tracks are mixed it shows the stage and one labelled percent, never
// «Идёт расшифровка»; the tools of a text are not shown; idle, it offers the model and «Расшифровать» (32px)
await step('recording without a text', async () => {
  await page.evaluate(() => {
    const m = state.activeMeeting;
    Object.assign(m, { segments: [], status: 'mixing', progress: 28, stage_text: 'Сведение дорожек: удаление эха колонок… 36%' });
    renderTxModelBar(); updateProcessingBanner(m); renderTranscript();
  });
  expect(await page.isVisible('#tx-model-bar') && await page.isVisible('#tx-rc-prog'), 'no progress card');
  expect((await hid('#tx-subbar')) && (await hid('#workspace-processing-banner')), 'the toolbar or the old band is shown');
  const card = await page.textContent('#tx-model-bar');
  expect(/Сведение дорожек/.test(card) && !/Идёт расшифровка/.test(card), `the card while mixing: ${card.replace(/\s+/g, ' ')}`);
  expect((await page.textContent('#tx-rc-pct')).trim() === 'Этап 36% · Всего 28%', 'the percents are not labelled');
  await page.evaluate(() => { Object.assign(state.activeMeeting, { status: 'added', progress: 0, stage_text: '' }); renderTxModelBar(); updateProcessingBanner(state.activeMeeting); });
  // idle: the versions there and «Распознать заново…», which opens the one dialog
  expect(await page.isVisible('#tx-rc-pick') && await page.isVisible('#tx-recog-btn'), 'no versions or «Распознать заново…»');
  const geo = await page.evaluate(() => {
    const r = id => document.getElementById(id).getBoundingClientRect();
    return { card: [r('tx-model-bar').left, r('tx-model-bar').right], col: [r('transcript-inner').left, r('transcript-inner').right],
      btns: ['tx-recog-btn'].map(id => r(id).height), seg: r('tx-model-chips').height };
  });
  expect(geo.card.every((x, i) => Math.abs(x - geo.col[i]) < 1), `the card is off the content column: ${JSON.stringify(geo)}`);
  expect(geo.btns.every(h => h === 32) && geo.seg === 32, `not 32px: ${JSON.stringify(geo)}`);
  await page.click('#tx-recog-btn');
  await until(() => !!document.getElementById('recog-dlg'), '«Распознать заново…» did not open the dialog');
  await page.click('#recog-dlg button[data-a="no"]');
  await until(() => !document.getElementById('recog-dlg'), 'the dialog did not close');
  await page.evaluate(() => selectMeeting(state.activeMeeting.id, false));
  await sleep(500);
  expect(await page.isVisible('#tx-subbar') && (await hid('#tx-model-bar')), 'the text does not come back');
});

// A speaker filter left from before «Разделить по голосам» (its speakers named anew) does not hide the whole text;
// a filter or a search that hides every line offers «Показать все реплики», which clears both
await step('stale speaker filter', async () => {
  await page.evaluate(() => { state.speakerFilter = 'SPEAKER_99'; renderTranscript(); });
  expect(await page.locator('#transcript-container .segment-row').count() > 0, 'a stale speaker filter hides the text');
  expect(await page.evaluate(() => state.speakerFilter) === null, 'the stale filter is kept');
  await page.fill('#transcript-search', 'нет-такого-слова');
  await sleep(300);
  expect(await page.isVisible('#tx-show-all'), 'no «Показать все реплики»');
  await page.evaluate(() => { state.speakerFilter = 'SPEAKER_00'; });
  await page.click('#tx-show-all');
  await sleep(200);
  expect(await page.locator('#transcript-container .segment-row').count() > 0 && await page.inputValue('#transcript-search') === ''
    && await page.evaluate(() => state.speakerFilter) === null, '«Показать все реплики» did not clear the filter and the search');
});

// The transcript as a chat (docs/pult-plan.md, stage 5): each phrase a bubble with its time, the face and the
// name once for a run of one speaker; the phrase playing is lit; «Текст» brings the running text back, kept
await step('transcript as a chat', async () => {
  // the tabs in the order the user chose; another recording opens on «Расшифровка»
  const order = await page.$$eval('#tb-record > button', els => els.map(e => e.id));
  expect(order.join() === 'nav-transcript,nav-summary,nav-speakers,nav-info', `the tabs: ${order}`);
  await page.evaluate(() => openRecordTab('summary'));
  await page.evaluate(() => openMeeting(2));
  await sleep(800);
  expect(await page.evaluate(() => state.activeWorkspaceTab) === 'transcript', 'another recording did not open on «Расшифровка»');
  await page.evaluate(() => openMeeting(1));
  await until(() => state.activeMeeting?.id === 1 && document.querySelectorAll('#transcript-container .segment-row').length > 0,
    'the recording did not open again', 8000);
  await page.evaluate(() => { openRecordTab('transcript'); setTxLayout('chat'); });
  await until(() => document.querySelectorAll('#transcript-inner .ch-bub.segment-row').length > 0, 'no bubbles in «Чат»');
  const bubbles = await page.locator('#transcript-inner .ch-bub.segment-row').count();
  expect(bubbles > 0, 'no bubbles in «Чат»');
  expect(await page.locator('#transcript-inner .ch-bub .ch-tm').count() === bubbles, 'a bubble without its time');
  const runs = await page.locator('#transcript-inner .ch-group').count();
  expect(await page.locator('#transcript-inner .ch-group > .ch-av').count() === runs, 'the face is not once per run');
  await page.evaluate(() => updatePlaybackHighlight(1, true));
  // the bubbles may be drawn again by the recording's refresh a moment later: lit again, waited for
  await until(() => { updatePlaybackHighlight(1, true); return document.querySelectorAll('#transcript-inner .ch-bub.segment-active').length === 1; },
    'the phrase playing is not lit', 3000);
  await page.click('#tx-layout-text');
  await sleep(200);
  expect(await page.locator('#transcript-inner .ch-bub').count() === 0 && await page.locator('#transcript-inner .segment-row').count() > 0, '«Текст» did not bring the text back');
  expect(await page.evaluate(() => localStorage.getItem('verbaliox_tx_layout')) === 'text', 'the choice is not kept');
  await page.click('#tx-layout-chat');
});

// The unloaded player (stage 5): three buttons in the middle, the phrase's repeat and loop in «⋯»; J goes back
// 10 s; the play button is the same element while it plays (a hover on it is not restarted)
await step('unloaded player', async () => {
  expect(await page.locator('.rp-center button').count() === 3, 'more than three buttons in the middle of the player');
  expect(await page.locator('#rp-chapters .rp-chapter').count() === 0, 'chapter titles over the wave');
  const tall = await page.evaluate(() => document.getElementById('player-footer').getBoundingClientRect().height);
  expect(tall <= 135, `the player is ${tall}px tall`);
  const items = await page.evaluate(() => { rpTogglePop('more'); const x = [...document.querySelectorAll('#rp-pop-more .rp-item')].map(b => b.textContent.trim()); rpClosePop(); return x; });
  expect(items.some(x => /Повторить реплику/.test(x)) && items.some(x => /по кругу/.test(x)), `«⋯» lacks the phrase's repeat: ${items.join(' | ')}`);
  const res = await page.evaluate(async () => {
    const p = document.getElementById('media-player');
    p.muted = true;
    const btn = document.getElementById('play-pause-btn');
    p.currentTime = 30;
    await new Promise(r => setTimeout(r, 200));
    document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyJ', key: 'j', bubbles: true }));
    await new Promise(r => setTimeout(r, 200));
    return { at: p.currentTime, same: document.getElementById('play-pause-btn') === btn };
  });
  expect(res.at > 15 && res.at < 25, `J did not go back 10 s: ${res.at}`);
  expect(res.same, 'the play button was drawn again');
});

// Scrubbing (asked by the user): hold the button on the wave and move — the time follows, the bubble over the
// playhead shows it and grows while dragging; a click without moving seeks too
await step('scrub the wave', async () => {
  await page.evaluate(() => { const p = document.getElementById('media-player'); p.muted = true; p.pause(); });
  const box = await page.locator('#player-waveform-wrapper').boundingBox();
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.1, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, y, { steps: 8 });
  const during = await page.evaluate(() => ({
    on: document.getElementById('player-waveform-wrapper').classList.contains('rp-scrubbing'),
    bubble: document.getElementById('rp-head-bubble').textContent,
  }));
  await page.mouse.up();
  await sleep(200);
  const at = await page.evaluate(() => document.getElementById('media-player').currentTime);
  expect(during.on, 'no dragging state while the button is held');
  expect(/^00:(2[7-9]|3[0-3])\b/.test(during.bubble), `the bubble shows ${during.bubble} in the middle of a minute`);
  expect(at > 27 && at < 33, `the drag left the time at ${at}`);
  expect(!(await page.evaluate(() => document.getElementById('player-waveform-wrapper').classList.contains('rp-scrubbing'))), 'the dragging state stays');
  await page.mouse.click(box.x + box.width * 0.25, y);
  await sleep(200);
  const click = await page.evaluate(() => document.getElementById('media-player').currentTime);
  expect(click > 12 && click < 18, `a click left the time at ${click}`);
  await page.evaluate(() => document.getElementById('media-player').pause());
});

// While the recording plays a frame copies the bars and the ribbon drawn once and asks no layout of the page (audit
// K20: every frame drew every phrase and read the canvas's box); a change of the speakers' filter draws them again
await step('player frames reuse their layers', async () => {
  const r = await page.evaluate(() => {
    rpRender();
    const drawn = rp.layersDrawn;
    let rects = 0;
    const orig = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () { rects++; return orig.call(this); };
    rp.drag = true;
    try { for (let i = 0; i < 30; i++) { rp.dragTime = i; rpRender(); } } finally { rp.drag = false; rp.dragTime = null; Element.prototype.getBoundingClientRect = orig; }
    const same = rp.layersDrawn - drawn;
    const spk = Object.keys(state.activeMeeting.speakers || {})[0];
    state.speakerFilter = spk;
    rpRender();
    const filtered = rp.layersDrawn - drawn - same;
    state.speakerFilter = null;
    rpRender();
    return { same, rects, filtered };
  });
  expect(r.same === 0, `the layers were drawn again ${r.same} times in 30 frames`);
  expect(r.rects === 0, `the frames read the layout ${r.rects} times`);
  expect(r.filtered === 1, `the speakers' filter did not draw the layers again: ${r.filtered}`);
});

// «Как прошёл разговор» (a bar per phrase) is drawn when the speakers' tab is shown, not into the hidden tab at
// each opening of a recording (audit В22)
await step('talk analytics wait for their tab', async () => {
  await page.evaluate(() => openRecordTab('transcript'));
  const asked = [];
  const seen = r => { if (/\/analytics$/.test(r.url())) asked.push(r.url()); };
  page.on('request', seen);
  await page.evaluate(() => renderSpeakersPanel());
  await sleep(300);
  const hidden = await page.evaluate(() => document.querySelectorAll('#talk-analytics .sp-lane').length);
  await page.evaluate(() => openRecordTab('speakers'));
  await until(() => document.querySelectorAll('#talk-analytics .sp-lane').length > 0, 'the speakers tab has no lanes');
  page.off('request', seen);
  await page.evaluate(() => openRecordTab('transcript'));
  expect(hidden === 0, `the hidden tab was drawn: ${hidden} lanes`);
  expect(asked.length === 1, `the analytics were asked ${asked.length} times`);
});

// «Сведения»: four cards of «key — value» rows, the actions of each under a line (only the program's own)
await step('recording details', async () => {
  await page.evaluate(() => openRecordTab('info'));
  // by its state, not by a time: on a busy PC the cards came later than 1.2 s
  await until(() => document.querySelectorAll('#info-content [data-info]').length >= 4, 'the cards of the details are not drawn', 15000);
  const cards = await page.$$eval('#info-content [data-info]', els => els.map(e => e.dataset.info));
  expect(cards.join() === 'file,transcript,analysis,storage', `the cards: ${cards}`);
  const acts = await page.$$eval('#info-content .kv-acts button', els => els.map(e => e.dataset.click));
  for (const fn of ['recReconfigure', 'openResplitDialog', 'recRegenFromInfo', 'recMoveFromInfo']) expect(acts.includes(fn), `no ${fn} in «Сведения»`);
  await page.evaluate(() => openRecordTab('transcript'));
});

// The margins of the text (asked by the user: wide empty margins beside the column): «Содержание» on the left lists
// the chapters, the current one marked, a click moves the player; «К звучащей фразе» comes while it plays and the text
// was scrolled away, and brings the phrase back with following on. The switch «Следовать» beside «Чат | Текст» and the
// item of «Оригинал ▾» say the same. A narrow window hides the contents; the button sits in the corner; nothing
// covers the player or the bars above the text
await step('margins of the text: contents and back to the phrase', async () => {
  const rect = (sel) => page.evaluate(s => { const b = document.querySelector(s).getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; }, sel);
  const playAway = () => page.evaluate(async () => {
    const p = document.getElementById('media-player');
    p.muted = true;
    p.currentTime = 50;
    await p.play().catch(() => {});
    document.getElementById('transcript-inner').style.paddingBottom = '1400px';  // ten demo lines: room to scroll away
    document.getElementById('transcript-container').scrollTop = 0;
  });
  const stop = () => page.evaluate(() => {
    document.getElementById('media-player').pause();
    document.getElementById('transcript-inner').style.paddingBottom = '';
    setAutoScroll(true);
  });
  try {
    await page.setViewportSize({ width: 1680, height: 900 });
    await page.evaluate(async () => { switchAppView('library'); await openMeeting(1); openRecordTab('transcript'); setTxLayout('chat'); });
    await until(() => !document.getElementById('tx-toc').hidden && document.querySelectorAll('#tx-toc .txn-row').length === 3,
      'the contents is not shown beside the text');
    const titles = await page.$$eval('#tx-toc .txn-title', els => els.map(e => e.textContent));
    expect(titles.join() === 'Начало,Сроки,Итоги', `the contents lists: ${titles}`);
    const [toc, inner, box] = [await rect('#tx-toc'), await rect('#transcript-inner'), await rect('#transcript-container')];
    expect(toc.r <= inner.l - 8 && toc.t >= box.t && toc.b <= box.b, `the contents overlaps the text or leaves its area: ${JSON.stringify({ toc, inner, box })}`);
    // a click moves the player to the chapter and marks it; the text column stays where it was
    await page.evaluate(() => document.getElementById('media-player').pause());
    await page.click('#txn-1');
    await until(() => Math.abs(document.getElementById('media-player').currentTime - 18) < 0.6, 'a chapter did not move the player');
    await until(() => document.getElementById('txn-1').classList.contains('txn-on'), 'the chapter clicked is not marked');
    expect((await rect('#transcript-inner')).l === inner.l, 'the text column moved');

    // the switch: on at first, off and on again by itself (the panel «Язык» no longer repeats it)
    expect(await page.isVisible('#autoscroll-btn'), 'no visible switch to follow the speech');
    expect(await page.getAttribute('#autoscroll-btn', 'aria-checked') === 'true', 'following is not on at first');
    await page.click('#autoscroll-btn');
    expect(await page.getAttribute('#autoscroll-btn', 'aria-checked') === 'false', 'the switch did not turn off');
    await page.click('#autoscroll-btn');
    expect(await page.getAttribute('#autoscroll-btn', 'aria-checked') === 'true', 'the switch did not turn on again');

    // following off, playing, the text scrolled to the top: the button points down to the phrase heard
    await page.evaluate(() => setAutoScroll(false));
    await playAway();
    await until(() => document.getElementById('tx-fab').classList.contains('txn-fab-on') && txNav.dir === 'down', 'no «К звучащей фразе» after scrolling away');
    const [fab, inner2, footer] = [await rect('#tx-fab'), await rect('#transcript-inner'), await rect('#player-footer')];
    expect(fab.l >= inner2.r && fab.b <= footer.t, `the button is not in the right margin above the player: ${JSON.stringify({ fab, inner2, footer })}`);
    await page.click('#tx-fab');
    await until(() => { const el = document.querySelector('#transcript-inner .segment-active'); const c = document.getElementById('transcript-container').getBoundingClientRect();
      if (!el) return false; const r = el.getBoundingClientRect(); return r.top >= c.top && r.bottom <= c.bottom; }, 'the phrase heard did not come back into view');
    expect(await page.evaluate(() => state.autoScroll === true && document.getElementById('autoscroll-btn').getAttribute('aria-checked') === 'true'), 'the button did not turn following on');
    await until(() => !document.getElementById('tx-fab').classList.contains('txn-fab-on'), 'the button stayed after the phrase came back');
    await stop();

    // no chapters: the speakers with their share; a click goes to that speaker's next phrase
    const saved = await page.evaluate(() => { const c = state.activeMeeting.summaries.chapters; state.activeMeeting.summaries.chapters = ''; renderChaptersBar(); return c; });
    try {
      expect(await page.locator('#tx-toc .txn-spk').count() === 3, 'without chapters the speakers are not listed');
      await page.evaluate(() => { document.getElementById('media-player').currentTime = 0; document.getElementById('transcript-container').scrollTop = 0; });
      const who = await page.evaluate(() => txNav.items[0].id);
      await page.click('#txn-0');
      await until((id) => { const at = document.getElementById('media-player').currentTime;
        return state.activeMeeting.segments.some(s => s.speaker === id && Math.abs(s.start - at) < 0.3 && s.start > 0.1); }, 'a speaker did not lead to their next phrase', 3000, who);
    } finally {
      await page.evaluate((c) => { state.activeMeeting.summaries.chapters = c; renderChaptersBar(); }, saved);
    }

    // a narrow window: no contents, the button in the corner of the text, over neither the player nor the bars
    await page.setViewportSize({ width: 1100, height: 800 });
    await until(() => document.getElementById('tx-toc').hidden, 'the contents stays in a narrow window');
    await page.evaluate(() => setAutoScroll(false));
    await playAway();
    await until(() => document.getElementById('tx-fab').classList.contains('txn-fab-on'), 'no «К звучащей фразе» in a narrow window');
    const [fab2, box2, footer2, bar2] = [await rect('#tx-fab'), await rect('#transcript-container'), await rect('#player-footer'), await rect('#tx-subbar')];
    expect(fab2.r <= box2.r && fab2.t >= box2.t && fab2.b <= footer2.t && fab2.t >= bar2.b, `the button in a narrow window: ${JSON.stringify({ fab2, box2, footer2, bar2 })}`);
    expect(await page.evaluate(() => document.getElementById('tx-fab').classList.contains('txn-fab-corner')), 'the button is not in the corner');
  } finally {
    await stop().catch(() => {});
    await page.setViewportSize({ width: 1300, height: 860 });
  }
});

// The player minimized to one line and back; the choice is kept; the thin track still seeks
await step('minimized player', async () => {
  await page.click('#rp-min-btn');
  await sleep(300);
  const h = await page.evaluate(() => document.getElementById('player-footer').getBoundingClientRect().height);
  expect(h < 60, `the minimized player is ${h}px tall`);
  expect(await page.evaluate(() => localStorage.getItem('verbaliox_player_mini')) === '1', 'the choice is not kept');
  const box = await page.locator('#player-waveform-wrapper').boundingBox();
  await page.mouse.click(box.x + box.width * 0.75, box.y + box.height / 2);
  await sleep(200);
  const at = await page.evaluate(() => { const p = document.getElementById('media-player'); p.pause(); return p.currentTime; });
  expect(at > 42 && at < 48, `a click on the thin track left the time at ${at}`);
  await page.click('#rp-min-btn');
  await sleep(300);
  expect(await page.evaluate(() => document.getElementById('player-footer').getBoundingClientRect().height) > 100, 'the player did not expand');
});

// «Прослушать, как слышит модель» in «Звук»: a minute processed as before recognition plays in a row of the menu,
// the row says what was applied, and the fragment stops when the main player plays
await step('listen as the model hears it', async () => {
  await page.route('**/model-hearing*', async route => {
    const real = await route.fetch().catch(() => null);
    if (real && real.ok()) return route.fulfill({ response: real });
    // no FFmpeg on the runner: a second of silence with the answer's header
    const n = 16000;
    const wav = Buffer.alloc(44 + n * 2);
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + n * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(n * 2, 40);
    const info = { start: 0, seconds: 60, model: 'large-v3-turbo', engine: 'whisper', denoise: true, loudnorm: true,
      leveling: false, vad: true, vad_note: '', kept: 18, dropped: 42 };
    return route.fulfill({ status: 200, contentType: 'audio/wav', headers: { 'X-Model-Hearing': JSON.stringify(info) }, body: wav });
  });
  try {
    await page.click('#rp-sound-btn');
    const item = page.locator('#rp-pop-sound .rp-hear-item');
    await item.waitFor();
    const text = await item.textContent();
    expect(/Прослушать, как слышит модель/.test(text) && /Минута с текущего места/.test(text), `the item says: ${text.trim()}`);
    await item.click();
    await until(() => rp.hear && rp.hear.playing, 'the fragment does not play', 8000);
    const label = (await page.textContent('#rp-hear-row .rp-hear-label')).trim();
    expect(/^Шумоподавление · Нормализация громкости/.test(label), `the row says: ${label}`);
    expect(await page.getAttribute('#rp-hear-row .rp-hear-play', 'aria-pressed') === 'true', 'the row shows no «Остановить»');
    if (shots) await page.screenshot({ path: `${shots}/listen-as-the-model-playing.png` });
    // the main player plays: the fragment stops
    await page.evaluate(() => { const p = document.getElementById('media-player'); p.muted = true; return p.play().catch(() => {}); });
    await until(() => rp.hear && !rp.hear.playing, 'the fragment kept playing beside the main player');
  } finally {
    await page.evaluate(() => { document.getElementById('media-player').pause(); rpClosePop(); });
    await page.unroute('**/model-hearing*');
  }
});

// The menu of a recording at the bottom of the window stays inside it, «Удалить» reachable (1.2)
await step('menu at the bottom', async () => {
  const box = await page.evaluate(() => {
    openRecordingContextMenu({ clientX: 300, clientY: innerHeight - 10, preventDefault() {}, stopPropagation() {} }, 1);
    const r = document.getElementById('recording-context-menu').getBoundingClientRect();
    return { bottom: r.bottom, vh: innerHeight };
  });
  expect(box.bottom <= box.vh, 'the menu leaves the window');
  expect(await page.isVisible('#recording-context-menu [data-submenu="ctx-sub-export"]'), 'no export in the menu');
  await page.evaluate(() => hideContextMenu());
  await sleep(250);
  // the same menu in a low window scrolls inside it; opened again in a tall one it has its whole height back
  const ctxAt = () => page.evaluate(() => {
    openRecordingContextMenu({ clientX: 300, clientY: 40, preventDefault() {}, stopPropagation() {} }, 1);
    return new Promise(ok => setTimeout(() => { const e = document.getElementById('recording-context-menu'), r = e.getBoundingClientRect();
      ok({ bottom: r.bottom, vh: innerHeight, max: e.style.maxHeight }); }, 250));
  });
  await page.setViewportSize({ width: 1300, height: 280 });
  const low = await ctxAt();
  expect(low.bottom <= low.vh && !!low.max, `the menu in a low window: ${JSON.stringify(low)}`);
  await page.evaluate(() => hideContextMenu());
  await sleep(250);
  await page.setViewportSize({ width: 1300, height: 860 });
  const tall = await ctxAt();
  expect(!tall.max, `the menu kept the limit of the low window: ${JSON.stringify(tall)}`);
  await page.evaluate(() => hideContextMenu());
  await sleep(250);
});

// The menus are looked for after a change that can open one, not after the level meter and the timer of a recording
// (20 times a second for a whole meeting, each look going over the whole page)
// The recording's menu in four groups with submenus «Экспорт ›», «Нарезка ›», «Ещё ›» (asked by the user: the menu held
// too much): a hover opens a submenu, → ← Esc work from the keyboard, the menu fits a 1100×700 window opened at its bottom
await step('recording menu submenus', async () => {
  await page.setViewportSize({ width: 1100, height: 700 });
  const open = (x, y) => page.evaluate(([cx, cy]) => {
    hideContextMenu();
    openRecordingContextMenu({ clientX: cx, clientY: cy, preventDefault() {}, stopPropagation() {} }, 1);
  }, [x, y]);
  await open(300, 120); await sleep(300);
  // «Назвать по календарю» only with a calendar connected (or a recording that keeps its meeting)
  expect(await page.evaluate(() => document.getElementById('ctx-cal-title-item').classList.contains('hidden')), '«Назвать по календарю» without a calendar');
  await page.evaluate(() => { state.system = { ...(state.system || {}), settings: { ...(state.system?.settings || {}), calendar_ics: 'cal.ics' } }; });
  await open(300, 120); await sleep(150);
  expect(await page.evaluate(() => !document.getElementById('ctx-cal-title-item').classList.contains('hidden')), 'no «Назвать по календарю» with a calendar');
  // the same for several selected recordings (asked by the user: recordings named before, renamed at once)
  const bulk = () => page.evaluate(() => {
    openBulkMenu({ clientX: 300, clientY: 120, preventDefault() {}, stopPropagation() {} });
    const fns = [...document.querySelectorAll('#bulk-menu button[data-fn]')].map(b => b.dataset.fn);
    document.getElementById('bulk-menu').remove();
    return fns;
  });
  expect((await bulk()).includes('bulkTitlesFromCalendar'), 'no «Назвать по календарю» for the selection with a calendar');
  await page.evaluate(() => { delete state.system.settings.calendar_ics; });
  expect(!(await bulk()).includes('bulkTitlesFromCalendar'), '«Назвать по календарю» for the selection without a calendar');
  await open(300, 120); await sleep(300);
  const rows = await page.evaluate(() => [...document.querySelectorAll('#recording-context-menu > button')]
    .filter(b => !b.classList.contains('hidden')).map(b => b.dataset.click || b.dataset.submenu));
  expect(JSON.stringify(rows) === JSON.stringify(['ctxOpenInfo', 'ctxRenameRecording', 'ctxCopyMeetingRef', 'ctxMoveToFolder', 'openSeriesMenu',
    'ctxOpenReconfigureModal', 'ctx-sub-export', 'ctx-sub-cut', 'ctx-sub-more', 'ctxDeleteRecording']), `the rows: ${rows}`);
  // the «›» of the submenu rows and the shortcuts at the same right edge
  const edges = await page.evaluate(() => [...document.querySelectorAll('#recording-context-menu .tm-key, #recording-context-menu .vx-sub-chev')]
    .map(e => Math.round(e.getBoundingClientRect().right)));
  expect(new Set(edges).size === 1, `the right edges of the keys and «›»: ${edges}`);
  // a hover on «Экспорт ›»: DOCX beside the menu, to its right
  await page.hover('#ctx-sub-export-btn');
  await until(() => !document.getElementById('ctx-sub-export').classList.contains('hidden'), 'hover did not open «Экспорт ›»', 2000);
  expect(await page.isVisible('#ctx-sub-export button:has-text("DOCX")'), 'no DOCX');
  const side = await page.evaluate(() => [document.getElementById('recording-context-menu').getBoundingClientRect().right,
    document.getElementById('ctx-sub-export').getBoundingClientRect().left, document.getElementById('ctx-sub-export-btn').getAttribute('aria-expanded')]);
  expect(side[1] >= side[0] - 4 && side[2] === 'true', `«Экспорт ›» not beside the menu: ${side}`);
  // over another row the submenu closes; over «Ещё ›» its four items
  await page.hover('#recording-context-menu button[data-click="ctxRenameRecording"]');
  await until(() => document.getElementById('ctx-sub-export').classList.contains('hidden'), '«Экспорт ›» stayed open over another row', 2000);
  await page.hover('#ctx-sub-more-btn');
  await until(() => !document.getElementById('ctx-sub-more').classList.contains('hidden'), 'hover did not open «Ещё ›»', 2000);
  const more = await page.evaluate(() => [...document.querySelectorAll('#ctx-sub-more button')].filter(b => b.offsetParent).map(b => b.dataset.click));
  expect(JSON.stringify(more) === JSON.stringify(['ctxImportTeamsVtt', 'ctxRevealInExplorer', 'ctxClearResults', 'ctxRemoveMedia']), `«Ещё ›»: ${more}`);
  // the keyboard: → opens «Нарезка ›» with the focus in it, ← goes back, Esc closes the submenu and then the menu
  await page.mouse.move(5, 5);
  await page.evaluate(() => { closeSubmenus(); document.getElementById('ctx-sub-cut-btn').focus(); });
  await page.keyboard.press('ArrowRight');
  await until(() => document.getElementById('ctx-sub-cut').contains(document.activeElement), '→ did not move the focus into «Нарезка ›»', 2000);
  expect(await page.evaluate(() => document.activeElement.dataset.clickArgs) === '["clean"]', 'the first item of «Нарезка ›» is not «Без пауз»');
  await page.keyboard.press('ArrowDown');
  expect(await page.evaluate(() => document.activeElement.dataset.clickArgs) === '["highlights"]', '↓ did not move to «Ключевые моменты»');
  await page.keyboard.press('ArrowLeft');
  await until(() => document.getElementById('ctx-sub-cut').classList.contains('hidden') && document.activeElement.id === 'ctx-sub-cut-btn', '← did not go back to the row', 2000);
  await page.keyboard.press('Enter');
  await until(() => document.getElementById('ctx-sub-cut').contains(document.activeElement), 'Enter did not open «Нарезка ›»', 2000);
  await page.keyboard.press('Escape'); await sleep(300);
  expect(await page.evaluate(() => document.getElementById('ctx-sub-cut').classList.contains('hidden') && vxShown('recording-context-menu')),
    'Esc did not close only the submenu');
  await page.keyboard.press('Escape'); await sleep(350);
  await gone('#recording-context-menu', 'the second Esc did not close the menu');
  // at the bottom right of a 1100×700 window: the menu and its submenu inside the window, the submenu to the left
  await open(1090, 690); await sleep(300);
  await page.hover('#ctx-sub-more-btn');
  await until(() => !document.getElementById('ctx-sub-more').classList.contains('hidden'), 'hover did not open «Ещё ›» at the bottom', 2000);
  const fit = await page.evaluate(() => {
    const a = document.getElementById('recording-context-menu').getBoundingClientRect(), b = document.getElementById('ctx-sub-more').getBoundingClientRect();
    return { a: [a.left, a.top, a.right, a.bottom], b: [b.left, b.top, b.right, b.bottom], scroll: document.getElementById('recording-context-menu').style.maxHeight };
  });
  expect(fit.a[1] >= 0 && fit.a[3] <= 700 && fit.a[2] <= 1100 && !fit.scroll, `the menu at the bottom: ${JSON.stringify(fit)}`);
  expect(fit.b[1] >= 0 && fit.b[3] <= 700 && fit.b[2] <= fit.a[0] + 4 && fit.b[0] >= 0, `«Ещё ›» at the bottom: ${JSON.stringify(fit)}`);
  await page.evaluate(() => hideContextMenu()); await sleep(250);
  await page.setViewportSize({ width: 1300, height: 860 });
});

// The recording's menu: a submenu does not stay behind when the menu opens again for another recording or scrolls in
// a low window; the way from «Экспорт ›» to its items over «Нарезка ›» keeps «Экспорт ›» (review); opened from the
// keyboard on «⋯» it stands under the button with the focus on its first item, and the focus goes back to «⋯» after
await step('recording menu keyboard and aim', async () => {
  await page.setViewportSize({ width: 1100, height: 700 });
  const shown = (id) => page.evaluate(i => !document.getElementById(i).classList.contains('hidden'), id);
  // opened again (a right click on another recording) while «Нарезка ›» is open from the keyboard
  await page.evaluate(() => { hideContextMenu(); openRecordingContextMenu({ clientX: 300, clientY: 120, preventDefault() {}, stopPropagation() {} }, 1); });
  await sleep(300);
  await page.focus('#ctx-sub-cut-btn');
  await page.keyboard.press('ArrowRight');
  await until(() => document.getElementById('ctx-sub-cut').contains(document.activeElement), '→ did not open «Нарезка ›»', 2000);
  await page.evaluate(() => openRecordingContextMenu({ clientX: 620, clientY: 260, preventDefault() {}, stopPropagation() {} }, 1));
  await sleep(150);
  expect(!(await shown('ctx-sub-cut')), '«Нарезка ›» stayed at its old place when the menu opened again');
  // the way to the items of «Экспорт ›» over «Нарезка ›» (about half a second): «Экспорт ›» stays
  await page.evaluate(() => hideContextMenu()); await sleep(300);
  await page.evaluate(() => openRecordingContextMenu({ clientX: 300, clientY: 120, preventDefault() {}, stopPropagation() {} }, 1));
  await sleep(300);
  await page.hover('#ctx-sub-export-btn');
  await until(() => !document.getElementById('ctx-sub-export').classList.contains('hidden'), 'hover did not open «Экспорт ›»', 2000);
  await sleep(250);
  const way = await page.evaluate(() => {
    const r = document.getElementById('ctx-sub-export-btn').getBoundingClientRect();
    const md = document.querySelector('#ctx-sub-export button[data-click-args=\'["srt"]\']').getBoundingClientRect();
    const cut = document.getElementById('ctx-sub-cut-btn').getBoundingClientRect();
    return { x0: r.left + 24, y0: r.top + r.height / 2, x1: md.left + 20, y1: md.top + md.height / 2, cutTop: cut.top, cutBottom: cut.bottom };
  });
  await page.mouse.move(way.x0, way.y0);
  let overCut = false;
  for (let i = 1; i <= 18; i++) {
    const x = way.x0 + (way.x1 - way.x0) * i / 18, y = way.y0 + (way.y1 - way.y0) * i / 18;
    await page.mouse.move(x, y);
    if (y > way.cutTop && y < way.cutBottom) overCut = true;
    await sleep(30);
  }
  expect(overCut, `the way did not cross «Нарезка ›»: ${JSON.stringify(way)}`);
  await sleep(600);
  expect(await shown('ctx-sub-export') && !(await shown('ctx-sub-cut')), 'the way to «Экспорт ›» over «Нарезка ›» switched to «Нарезка ›»');
  // resting on «Нарезка ›» switches to it
  await page.hover('#ctx-sub-cut-btn');
  await until(() => !document.getElementById('ctx-sub-cut').classList.contains('hidden'), 'resting on «Нарезка ›» did not open it', 2000);
  await page.mouse.move(5, 5);
  await page.evaluate(() => hideContextMenu()); await sleep(300);
  // a low window: the menu scrolls, and its open submenu follows its row or closes
  await page.setViewportSize({ width: 1100, height: 300 });
  await page.evaluate(() => openRecordingContextMenu({ clientX: 300, clientY: 20, preventDefault() {}, stopPropagation() {} }, 1));
  await until(() => !!document.getElementById('recording-context-menu').style.maxHeight, 'the menu does not scroll in a low window', 2000);
  await page.focus('#ctx-sub-export-btn');
  await page.keyboard.press('ArrowRight');
  await until(() => !document.getElementById('ctx-sub-export').classList.contains('hidden'), '→ did not open «Экспорт ›» in a low window', 2000);
  const moved = await page.evaluate(() => { const m = document.getElementById('recording-context-menu'), t0 = m.scrollTop; m.scrollTop = m.scrollHeight; return m.scrollHeight - m.clientHeight - t0; });
  expect(moved > 10, `the menu did not scroll: ${moved}`);
  // the scroll may be smooth: the submenu is looked at until it is by its row (or closed)
  await until(() => {
    const sub = document.getElementById('ctx-sub-export');
    if (sub.classList.contains('hidden')) return true;
    const r = document.getElementById('ctx-sub-export-btn').getBoundingClientRect();
    const first = sub.querySelector('.macos-menu-item').getBoundingClientRect(), s = sub.getBoundingClientRect();
    window.__subAt = { row: r.top, first: first.top, top: s.top, bottom: s.bottom, h: innerHeight };
    return Math.abs(first.top - r.top) < 3;
  }, '«Экспорт ›» stayed where it was when the menu scrolled', 2000).catch(async (e) => { throw new Error(`${e.message}: ${JSON.stringify(await page.evaluate(() => window.__subAt))}`); });
  await page.evaluate(() => hideContextMenu()); await sleep(300);
  await page.setViewportSize({ width: 1100, height: 700 });
  // from the keyboard: Enter on «⋯» of the open recording
  await page.evaluate(() => { switchAppView('library'); if (!state.activeMeeting) openMeeting(1); });
  const dots = 'button[data-click="openActiveRecordingMenu"]';
  await until(s => { const b = document.querySelector(s); return !!b && b.getClientRects().length > 0; }, 'no «⋯» of the recording', 5000, dots);
  await page.focus(dots);
  await page.keyboard.press('Enter');
  await until(() => vxShown('recording-context-menu'), 'Enter on «⋯» did not open the menu', 2000);
  await sleep(250);
  const place = await page.evaluate(s => {
    const b = document.querySelector(s).getBoundingClientRect(), m = document.getElementById('recording-context-menu').getBoundingClientRect();
    return { b: [b.left, b.top, b.bottom], m: [m.left, m.top], focus: document.activeElement?.dataset.click || document.activeElement?.tagName };
  }, dots);
  expect(Math.abs(place.m[0] - place.b[0]) < 6 && (place.m[1] >= place.b[2] - 1 || place.m[1] + 10 < place.b[1]), `the menu is not at «⋯»: ${JSON.stringify(place)}`);
  expect(place.focus === 'ctxOpenInfo', `the focus is not on the first item: ${place.focus}`);
  await page.keyboard.press('ArrowDown');
  expect(await page.evaluate(() => document.activeElement?.dataset.click) === 'ctxRenameRecording', '↓ did not move to «Переименовать»');
  await page.keyboard.press('Escape');
  await until(s => !vxShown('recording-context-menu') && document.activeElement === document.querySelector(s), 'Esc did not take the focus back to «⋯»', 2000, dots);
  // an action from a submenu (every action closes the menu first): the focus goes back to «⋯», not to the page
  await page.keyboard.press('Enter');
  await until(() => document.activeElement?.dataset.click === 'ctxOpenInfo', 'Enter on «⋯» again: no focus in the menu', 2000);
  await page.focus('#ctx-sub-cut-btn');
  await page.keyboard.press('ArrowRight');
  await until(() => document.getElementById('ctx-sub-cut').contains(document.activeElement), '→ did not open «Нарезка ›» from «⋯»', 2000);
  await page.evaluate(() => hideContextMenu());
  await until(s => document.activeElement === document.querySelector(s), 'the focus did not go back to «⋯» after an action', 2000, dots);
  await sleep(300);
});

await step('menus not looked for on a meter tick', async () => {
  const r = await page.evaluate(async () => {
    const real = window.vxSyncLayers;
    let looks = 0;
    window.vxSyncLayers = () => { looks++; real(); };
    const wait = () => new Promise(res => setTimeout(res, 50));
    try {
      // the records of the tick alone, judged by the page's own rule: other changes of the page meanwhile (a poll
      // redrawing a list) made the count of looks flaky
      const seen = [];
      const mo = new MutationObserver(rs => seen.push(...rs));
      mo.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'id'] });
      document.getElementById('studio-db').textContent = '-12 dB';
      document.getElementById('studio-level').className = 'h-full bg-apple-red transition-all duration-75';
      await wait();
      mo.disconnect();
      const mine = seen.filter(r => ['studio-db', 'studio-level'].includes((r.target.nodeType === 1 ? r.target : r.target.parentElement)?.id));
      const tick = mine.length && vxMattersFor(mine) ? 1 : 0;
      openRecordingContextMenu({ clientX: 300, clientY: 300, preventDefault() {}, stopPropagation() {} }, 1);
      await wait();
      const menu = looks;
      hideContextMenu();
      return { tick, menu };
    } finally {
      window.vxSyncLayers = real;
    }
  });
  expect(r.tick === 0, `a meter tick made ${r.tick} looks`);
  expect(r.menu > 0, 'an opened menu was not seen');
  await sleep(250);
});

// Undo instead of a question: a task goes at once and comes back with «Отменить» (6.1)
await step('undo a removal', async () => {
  await page.evaluate(() => switchAppView('tasks'));
  await until(() => typeof TK !== 'undefined' && TK.data && TK.data.tasks.length > 0, 'the tasks did not load', 8000);
  const before = await page.evaluate(() => TK.data.tasks.length);
  await page.evaluate(() => deleteTask(TK.data.tasks[0].id));
  await until(n => TK.data.tasks.length === n - 1, 'the task did not go', 5000, before);
  await page.click('#toast .toast-action');
  await until(n => TK.data.tasks.length === n, '«Отменить» did not bring it back', 5000, before);
});

// The tasks as a calendar of due dates: the grouping greys (its place kept), today framed, a task with its
// whole text, «Без срока» with its empty slot; the week view has seven tall days
await step('task calendar', async () => {
  // the full list («Все задачи»): with no name chosen the tab opens on the summary by person
  await page.evaluate(() => { TK.scope = 'all'; switchAppView('tasks'); setTasksView('cal'); setTasksCalMode('month'); });
  await sleep(500);
  const r = await page.evaluate(() => ({
    off: tkFilterPopHtml().includes(t('tkGroupInList')),
    today: document.querySelectorAll('#tk-cal .tk-day.tk-today').length,
    chips: [...document.querySelectorAll('#tk-cal .tk-grid .tk-cchip .tk-ctext')].map(e => e.scrollWidth <= e.clientWidth + 1),
    weekdays: document.querySelectorAll('#tk-cal .tk-week span').length,
    none: !!document.querySelector('#tk-cal .tk-nodue .pcd-h'),
  }));
  expect(r.off, 'the grouping is not greyed in the calendar');
  expect(r.today === 1, 'today is not framed');
  expect(r.chips.length > 0 && r.chips.every(Boolean), 'a task of the calendar is cut');
  expect(r.weekdays === 7 && r.none, 'no weekdays or no «Без срока»');
  await page.evaluate(() => setTasksCalMode('week'));
  await sleep(300);
  expect(await page.evaluate(() => document.querySelectorAll('#tk-cal .tk-day.tk-tall').length) === 7, 'the week has not seven days');
  await page.evaluate(() => { setTasksCalMode('month'); setTasksView('list'); });
  await sleep(300);
  expect(await page.evaluate(() => !tkFilterPopHtml().includes(t('tkGroupInList'))
    && !!document.querySelector('#tk-list .tk-group.pcard .pcd-ic, #tk-list .tk-group.pcard .tk-ava')), 'the list has no group cards');
  // the names of the columns: one bar above all the cards, each name over its column (the summary folded:
  // room for the grid); «Колонки» adds a column to the bar and the rows alike; the cards have no bar
  const cols = await page.evaluate(() => {
    TK.rep = false; TK.cols = ['who', 'due', 'src']; renderTasks();
    const bar = document.querySelectorAll('#tk-list > .tk-colbar > span');
    const x = el => Math.round(el.getBoundingClientRect().left);
    return [bar.length === 7, ...[...document.querySelectorAll('#tk-list .tk-group .tk-row')].map(row => {
      const c = row.children;
      return [x(bar[2]) === x(c[2]), x(bar[3]) === x(c[3]), x(bar[4]) === x(c[4]), x(bar[5]) === x(c[5])];
    }).flat()];
  });
  expect(cols.length > 1 && cols.every(Boolean), `the column names are off their columns: ${cols}`);
  await page.evaluate(() => setTasksView('cards'));
  await sleep(300);
  expect(await page.evaluate(() => !document.querySelector('#tk-list .tk-colbar') && document.querySelectorAll('#tk-list .tk-tcard').length > 0), 'the cards view is not cards');
  await page.evaluate(() => { setTasksView('list'); TK.rep = true; TK.scope = null; resetTasksCols(); });
});

// «Словарь» is a section of the rail: a word added with its variants and group shows in its group with the
// number of recordings that hold it; the old entry in the settings leads here
await step('dictionary section', async () => {
  await page.click('#rail-dict');
  await sleep(600);
  expect(await page.isVisible('#dict-view') && await page.evaluate(() => document.getElementById('rail-dict').classList.contains('rail-on')), 'the section did not open');
  await page.fill('#settings-dict-term', 'Пиксель-Студио');
  await page.fill('#settings-dict-variants', 'пиксель студия');
  await page.fill('#settings-dict-cat', 'Компании');
  // the word is saved and the list read again (two requests): waited for, not a fixed pause. On the CI runner the
  // save has taken over 8 s at times (the request finished later in the server log): its answer is waited for
  const t0 = Date.now();
  const saved = page.waitForResponse(r => r.url().endsWith('/api/dictionary') && r.request().method() === 'POST',
    { timeout: 30000 }).then(r => r.status()).catch(() => 'no answer in 30 s');
  await page.click('#settings-dict-add');
  const status = await saved;
  const saveMs = Date.now() - t0;
  await page.waitForFunction(() => [...document.querySelectorAll('#dc-words .dc-row:not(.dc-thead)')]
    .some(x => x.textContent.includes('Пиксель-Студио')), null, { timeout: 8000 }).catch(() => {});
  if (saveMs > 3000) console.log(`dictionary section: the word was saved in ${saveMs} ms (${status})`);
  const r = await page.evaluate(() => ({
    row: [...document.querySelectorAll('#dc-words .dc-row:not(.dc-thead)')].some(x => x.textContent.includes('Пиксель-Студио') && x.textContent.includes('пиксель студия')),
    group: [...document.querySelectorAll('#dc-words .dc-filters button')].some(b => b.textContent.includes('Компании')),
    used: document.querySelectorAll('#dc-words .dc-row:not(.dc-thead) .dc-used').length > 0,
  }));
  if (!(r.row && r.group && r.used)) {  // what the page holds, for a run that fails on CI only
    r.save = { status, ms: saveMs };
    r.page = await page.evaluate(() => ({ view: state.appView, terms: (state.dictionary || []).map(d => d.term),
      q: DC.q, group: DC.group, term: document.getElementById('settings-dict-term').value,
      words: document.getElementById('dc-words').textContent.replace(/\s+/g, ' ').slice(0, 200) }));
  }
  expect(r.row && r.group && r.used, `the word is not in its group: ${JSON.stringify(r)}`);
  await page.evaluate(() => { const d = state.dictionary.find(x => x.term === 'Пиксель-Студио'); return deleteDictItem(d.id); });
  await page.evaluate(() => { openModal('settings', 'dictionary'); });
  await sleep(500);
  await page.click('#modal-settings [data-stab="dictionary"] button[data-click="openDictionary"]');
  await sleep(500);
  expect(await page.isVisible('#dict-view'), 'the settings entry does not lead to the section');
});

// «Люди» is a section of the rail: the people on the left, the card of the one chosen on the right in cards
await step('people section', async () => {
  await page.click('#rail-people');
  await sleep(800);
  const r = await page.evaluate(() => ({
    view: !document.getElementById('people-view').classList.contains('hidden'),
    rows: document.querySelectorAll('#pv-list .pv-row').length,
    cards: document.querySelectorAll('#pv-card .pcard .pcd-ic').length,
    on: document.getElementById('rail-people').classList.contains('rail-on'),
  }));
  expect(r.view && r.rows >= 3 && r.cards >= 2 && r.on, `people: ${JSON.stringify(r)}`);
});

// A person's card: a full-width summary of their part in the talk (recordings, time, share, last), a bar per
// recording that opens it
await step('person card: part in the talk', async () => {
  const r = await page.evaluate(async () => {
    for (const row of document.querySelectorAll('#pv-list .pv-row')) {
      row.click();
      for (let i = 0; i < 20 && !document.querySelector('.pv-talk-card'); i++) await new Promise(res => setTimeout(res, 100));
      if (document.querySelector('.pv-talk-card')) break;
    }
    const card = document.querySelector('.pv-talk-card'), grid = document.querySelector('#pv-card .pv-grid');
    if (!card) return { card: false };
    return { card: true, stats: card.querySelectorAll('.pv-talk-s').length, bars: card.querySelectorAll('.pv-talk-b').length,
      recs: Number(card.querySelector('.pv-talk-s b').textContent), full: Math.abs(card.getBoundingClientRect().width - grid.getBoundingClientRect().width) < 2 };
  });
  expect(r.card && r.stats === 4 && r.bars === Math.min(12, r.recs) && r.full, `person talk: ${JSON.stringify(r)}`);
});

// Ассистент: the field has a send button; an answer's sources are moments «▶ 00:24» in the text, and under it
// each recording by its full name with its moments
await step('assistant sources', async () => {
  await page.evaluate(() => switchAppView('ask'));
  await sleep(500);
  const r = await page.evaluate(async () => {
    for (let i = 0; i < 30 && !ASSIST.loaded; i++) await new Promise(res => setTimeout(res, 100));
    assistantNewChat();
    currentChat().items.push({ id: 991, question: 'Что решили по срокам?', scope: state.askScope, scopeLabel: '', status: 'done', at: new Date().toISOString(),
      data: { found: true, answer: 'Сроки уточнят до среды [1], список будет к пятнице [2].', sources: [
        { n: 1, meeting_id: 1, title: 'Планёрка отдела', date: '21 ноября', start: 24, text: 'По срокам нужно уточнить.' },
        { n: 2, meeting_id: 1, title: 'Планёрка отдела', date: '21 ноября', start: 12, text: 'Я подготовлю список к пятнице.' }] } });
    renderAssistant();
    return { refs: [...document.querySelectorAll('#ask-thread .markdown-body .as-ref')].map(b => b.textContent),
      rows: document.querySelectorAll('#ask-thread .as-srcrow').length, send: !!document.querySelector('#library-ask-btn svg') };
  });
  expect(r.refs.join() === '▶ 00:24,▶ 00:12' && r.rows === 1 && r.send, `assistant: ${JSON.stringify(r)}`);
});

// Настройки in one column of a fixed width in the middle (asked by the user: in two columns the cards moved from
// one column to the other and stretched on a wide screen): every card of a section at one left edge and one width
await step('settings: one column in the middle', async () => {
  await page.evaluate(() => switchAppView('settings'));
  await sleep(500);
  const r = await page.evaluate(() => {
    const inner = document.querySelector('.settings-page .sx-inner'), main = document.querySelector('.settings-page .sx-main');
    const sec = [...document.querySelectorAll('.settings-page .sx-section')].find(x => !x.classList.contains('hidden'));
    const cards = [...sec.children].filter(c => !c.classList.contains('sx-section-head') && c.getClientRects().length)
      .map(c => c.getBoundingClientRect()).map(b => [Math.round(b.left), Math.round(b.width)]);
    const a = inner.getBoundingClientRect(), m = main.getBoundingClientRect();
    return { cards, width: Math.round(a.width), off: Math.round(Math.abs((a.left + a.right) / 2 - (m.left + m.left + main.clientWidth) / 2)) };
  });
  expect(r.cards.length > 1 && r.cards.every(c => c[0] === r.cards[0][0] && c[1] === r.cards[0][1]) && r.width <= 860 && r.off <= 2,
    `settings not in one column in the middle: ${JSON.stringify(r)}`);
  await page.evaluate(() => switchAppView('home'));
});

// Настройки: eight sections with their line icons, «Календарь» one of them; the cards with the icon of their section
await step('settings sections', async () => {
  await page.evaluate(() => openModal('settings', 'calendar'));
  await sleep(500);
  const r = await page.evaluate(() => ({
    nav: document.querySelectorAll('#settings-nav .sx-nav-btn svg').length,
    on: document.getElementById('stab-calendar').classList.contains('is-active'),
    icons: [...document.querySelectorAll('#modal-settings [data-stab="calendar"] .settings-card')].every(c => !c.querySelector('h4') || c.querySelector('.sx-card-hd > .pcd-ic')),
    // each card of a section its own icon (found in a review: the cards of «Общие» had one and the same)
    alike: [...document.querySelectorAll('#modal-settings [data-stab]')].filter(sec => {
      const ics = [...sec.querySelectorAll('.sx-card-hd > .pcd-ic')].map(x => x.innerHTML);
      return new Set(ics).size !== ics.length;
    }).map(sec => sec.dataset.stab),
  }));
  expect(r.nav === 8 && r.on && r.icons && !r.alike.length, `settings sections: ${JSON.stringify(r)}`);
  await page.evaluate(() => closeModal('settings'));
  await sleep(300);
});

// Settings, one row in every section (asked by the user: the settings were overloaded): nothing folded away, the
// name of every option at one left edge and its control at one right edge, measured in every section
await step('settings rows line up', async () => {
  await page.evaluate(() => openModal('settings', 'general'));
  const tabs = ['general', 'record', 'recognition', 'analysis', 'calendar', 'export', 'privacy', 'advanced'];
  const lefts = new Set(), rights = new Set(), bad = [];
  let folded = 0, rows = 0;
  for (const tab of tabs) {
    await page.evaluate(t => selectSettingsTab(t), tab);
    await sleep(500);
    const r = await page.evaluate(() => {
      const out = { lefts: [], rights: [], folded: document.querySelectorAll('#modal-settings .sx-more, #modal-settings details > summary[data-i18n]').length };
      document.querySelectorAll('#modal-settings [data-stab]:not(.hidden) .sx-row:not(.sx-dep)').forEach(row => {
        if (!row.offsetParent) return;
        const label = row.querySelector('.sx-row-label');
        const ctl = row.querySelector(':scope > .sx-row-ctl, :scope > .vs-switch');
        const card = row.closest('.settings-card').getBoundingClientRect();
        if (label) out.lefts.push(Math.round(label.getBoundingClientRect().left - card.left));
        if (ctl) out.rights.push(Math.round(card.right - ctl.getBoundingClientRect().right));
      });
      return out;
    });
    folded += r.folded;
    rows += r.lefts.length;
    r.lefts.forEach(x => lefts.add(x));
    r.rights.forEach(x => rights.add(x));
    if (r.lefts.some(x => x !== r.lefts[0])) bad.push(tab);
  }
  await page.evaluate(() => closeModal('settings'));
  expect(!folded && rows > 40 && lefts.size === 1 && rights.size === 1,
    `settings rows: folded ${folded}, rows ${rows}, label edges ${[...lefts]}, control edges ${[...rights]} (${bad})`);
});

// The settings search finds an option by its new name and by its former one (the options were renamed)
await step('settings search finds renamed options', async () => {
  await page.evaluate(() => openModal('settings', 'general'));
  const found = await page.evaluate(() => Object.fromEntries([['эхо', 'set-echo-cancel'], ['шум', 'set-voice-filter'],
    ['MCP', 'set-mcp-local-only'], ['Obsidian', 'set-obsidian-auto'], ['CFG', 'set-dub-cfg'], ['vault', 'set-obsidian-auto'],
    ['потоки', 'set-cpu-threads'], ['Резерв памяти', 'set-mem-reserve-ram'], ['Подготовка звука', 'set-proc-denoise'],
    ['Эксперименты', 'set-dub-workers'], ['Шумоподавление микрофона', 'set-voice-filter'], ['Очистка голоса', 'set-voice-filter'],
    ['Шумоподавление перед распознаванием', 'set-proc-denoise'], ['Шумоподавление фона дубляжа', 'set-dub-denoise'],
    ['Удалять звук после расшифровки', 'set-media-retention'], ['До расшифровки', 'set-media-retention'],
    ['Участники', 'set-diarization'], ['Разделение по говорящим', 'set-diarization'],
    ['Точность (Whisper)', 'set-compute-type'], ['Проверять обновления', 'set-update-check'],
    ['Эксперименты', 'set-dub-workers'], ['Не мешать на встречах', 'set-analysis-after-meetings'],
    ['Откладывать расшифровку', 'set-analysis-after-meetings'], ['Только запись', 'set-economy-for'],
    ['Создавать обзор', 'set-auto-summary'], ['Делать итоги', 'set-auto-summary'], ['Главы', 'set-auto-chapters'],
    ['Качество анализа', 'set-analysis-chain'], ['Проверять обзор', 'set-summary-grounding']].map(([q, id]) => {
    settingsSearch(q);
    const card = document.getElementById(id).closest('.settings-card');
    return [q, !card.classList.contains('hidden') && !card.closest('[data-stab]').classList.contains('hidden')];
  })));
  await page.evaluate(() => { clearSettingsSearch(); closeModal('settings'); });
  expect(Object.values(found).every(Boolean), `settings search: ${JSON.stringify(found)}`);
  // the three settings of when the background work runs share one card on «Общие», in order: «Только запись» holds
  // everything, then the meetings, then «Обрабатывать очередь»
  const bg = await page.evaluate(() => {
    const ids = ['set-economy-for', 'set-analysis-after-meetings', 'set-queue-when'];
    const cards = ids.map(id => document.getElementById(id).closest('.settings-card'));
    const rows = ids.map(id => document.getElementById(id).closest('.sx-row'));
    return { one: cards.every(c => c === cards[0]), tab: settingsTabOf(cards[0].closest('[data-stab]').dataset.stab),
      order: rows.every((r, i) => !i || !!(rows[i - 1].compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING)) };
  });
  expect(bg.one && bg.tab === 'general' && bg.order, `the background card: ${JSON.stringify(bg)}`);
});

// «Находить задачи автоматически» and «Главы» are made with the summary after a transcription: under «Делать итоги
// после расшифровки», locked while it is off; «Согласованный анализ» and «Проверять итоги» apply to any analysis,
// in a card of their own
await step('settings rows that follow the summary', async () => {
  await page.evaluate(() => { openModal('settings', 'general'); selectSettingsTab('analysis'); });
  await sleep(500);
  const deps = () => page.evaluate(() => ['set-auto-commitments', 'set-auto-chapters'].map(id => {
    const el = document.getElementById(id);
    return { off: el.disabled, dep: el.closest('.sx-row').classList.contains('sx-dep') };
  }));
  const saved = () => page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => d.settings.auto_summary));
  try {
    let d = await deps();
    expect(d.every(x => x.dep && !x.off), `with the summary on: ${JSON.stringify(d)}`);
    await page.click('#set-auto-summary');
    d = await deps();
    expect(d.every(x => x.off), `with the summary off: ${JSON.stringify(d)}`);
    let v = '';
    for (let i = 0; i < 40 && v !== 'false'; i++) { await sleep(150); v = await saved(); }
    expect(v === 'false', `auto_summary not saved: ${v}`);
    const split = await page.evaluate(() => {
      const c = id => document.getElementById(id).closest('.settings-card');
      return c('set-analysis-chain') === c('set-summary-grounding') && c('set-analysis-chain') !== c('set-auto-summary');
    });
    expect(split, 'the quality switches are not in a card of their own');
  } finally {
    if (await page.evaluate(() => !document.getElementById('set-auto-summary').checked)) await page.click('#set-auto-summary');
    let v = '';
    for (let i = 0; i < 40 && v !== 'true'; i++) { await sleep(150); v = await saved(); }
    await page.evaluate(() => closeModal('settings'));
  }
  const back = await page.evaluate(() => document.getElementById('set-auto-commitments').disabled);
  expect(!back, 'the tasks switch stayed locked with the summary on again');
});

// An option that does nothing without the one above is locked while that one is off (the worked time: the
// reminder and the programs; the updates: the automatic installation), and opens again with it
await step('dependent settings rows lock with their parent', async () => {
  const state = () => page.evaluate(() => Object.fromEntries(['set-work-remind', 'set-apps-track', 'set-update-auto']
    .map(id => [id, document.getElementById(id).disabled])));
  const saved = () => page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => d.settings));
  await page.evaluate(() => { openModal('settings', 'general'); selectSettingsTab('calendar'); });
  await sleep(400);
  let s = await state();
  expect(!s['set-work-remind'] && !s['set-apps-track'] && !s['set-update-auto'], `locked with the parents on: ${JSON.stringify(s)}`);
  await page.click('#set-worktime-track');
  await page.evaluate(() => selectSettingsTab('updates'));
  await sleep(300);
  await page.click('#set-update-check');
  await sleep(1200);
  s = await state();
  const v = await saved();
  expect(s['set-work-remind'] && s['set-apps-track'] && s['set-update-auto'], `not locked with the parents off: ${JSON.stringify(s)}`);
  expect(v.worktime_track === 'false' && v.update_check === 'false', `parents not saved: ${v.worktime_track}, ${v.update_check}`);
  const dim = await page.evaluate(() => getComputedStyle(document.querySelector('#update-auto-row .sx-row-text')).opacity);
  expect(Number(dim) < 1, `the locked row is not dimmed: ${dim}`);
  await page.click('#set-update-check');
  await page.evaluate(() => selectSettingsTab('calendar'));
  await sleep(300);
  await page.click('#set-worktime-track');
  await sleep(1200);
  s = await state();
  expect(!s['set-work-remind'] && !s['set-apps-track'] && !s['set-update-auto'], `still locked: ${JSON.stringify(s)}`);
  await page.evaluate(() => closeModal('settings'));
});

// «Хранить звук записей» is one list for the two settings of before: «До расшифровки» deletes the sound once a
// recording is transcribed (delete_media_after), the periods after their days (media_retention_days)
await step('audio storage writes both settings', async () => {
  const saved = () => page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => d.settings));
  const pick = v => page.evaluate(v => {
    const sel = document.getElementById('set-media-retention');
    sel.value = v;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, v);
  await page.evaluate(() => { openModal('settings', 'general'); selectSettingsTab('privacy'); });
  await sleep(400);
  const got = {};
  for (const v of ['transcribed', '30', '0']) {
    await pick(v);
    await sleep(1200);
    const s = await saved();
    got[v] = `${s.delete_media_after}/${s.media_retention_days}`;
  }
  expect(got.transcribed === 'true/0' && got['30'] === 'false/30' && got['0'] === 'false/0', `audio storage: ${JSON.stringify(got)}`);
  // an older page saving the switch alone: the list shows «До расшифровки»
  await page.evaluate(() => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { delete_media_after: 'true' } }) }));
  await page.evaluate(() => loadSystemInfo());
  const shown = await page.evaluate(() => document.getElementById('set-media-retention').value);
  await pick('0');
  await sleep(1200);
  expect(shown === 'transcribed', `the list shows ${shown} for the sound deleted once transcribed`);
  await page.evaluate(() => closeModal('settings'));
});

// The settings moved to «Запись» (asked by the user: the presets, the automatic recording, the translators of the
// captions, the import and the file names were spread over other tabs) are found there by their new words and
// by their old ones
await step('settings search finds moved options', async () => {
  await page.evaluate(() => openModal('settings', 'general'));
  const found = await page.evaluate(() => Object.fromEntries([
    ['Записывать', 'set-record-preset'], ['Набор записи по умолчанию', 'set-record-preset'], ['Готовые настройки', 'set-record-preset'],
    ['Настройки для звонков', 'set-call-preset'], ['Набор записи для звонков', 'set-call-preset'],
    ['Автоматическая запись', 'set-meetings-autorecord'], ['все встречи из календаря', 'set-meetings-autorecord'],
    ['очными встречами', 'set-meetings-ask-inperson'], ['Новая встреча Teams', 'set-meeting-follow'],
    ['Субтитры: «Качество»', 'set-live-tr-quality'], ['Субтитры: «Быстро»', 'set-live-tr-fast'], ['Перевод субтитров', 'set-live-tr-quality'],
    ['Спрашивать параметры при импорте', 'set-ask-import'], ['Папка автоимпорта', 'watch-folder-path'], ['автоимпорт', 'watch-folder-path'],
    ['Копировать импортированные', 'set-import-copy'], ['Имена файлов', 'set-file-name-template'], ['Папки по дате', 'set-date-folders'],
  ].map(([q, id]) => {
    settingsSearch(q);
    const card = document.getElementById(id).closest('.settings-card');
    const sec = card.closest('[data-stab]');
    return [q, !card.classList.contains('hidden') && !sec.classList.contains('hidden') && sec.dataset.stab === 'record'];
  })));
  await page.evaluate(() => { clearSettingsSearch(); closeModal('settings'); });
  expect(Object.values(found).every(Boolean), `moved settings: ${JSON.stringify(found)}`);
});

// «Набор записи по умолчанию» (the former «Записывать» decided nothing: a recording took the source of the studio's ★
// preset): the list writes the studio's ★, the studio opens with that preset, its source is shown under its name
await step('default recording preset', async () => {
  await page.evaluate(() => openModal('settings', 'record'));
  await sleep(500);
  await page.selectOption('#set-record-preset', 'note');
  await sleep(900);
  const r = await page.evaluate(async () => {
    const s = await fetch('/api/system').then(x => x.json()).then(d => d.settings);
    const cap = document.getElementById('record-preset-src').textContent;
    closeModal('settings');
    await openRecordModal();
    return { saved: s.record_default_preset, cap, src: document.getElementById('record-source-select').value,
      studio: document.getElementById('record-preset-select').value,
      star: document.getElementById('rec-preset-default-btn').classList.contains('is-on') };
  });
  await page.evaluate(async () => { await saveRecordPresetSettings(recordPresets().filter(p => !p.builtin), 'call'); applyRecordPreset('call'); });
  expect(r.saved === 'note' && r.src === 'mic' && r.studio === 'note' && r.star && /микрофон/.test(r.cap) && !/компьютер/.test(r.cap),
    `the default preset: ${JSON.stringify(r)}`);
});

// The studio's presets: one choice «★ Созвон ▾» with the presets and their actions in its menu (asked by the user: a chip
// for each preset and ★ ＋ ✓ beside them)
await step('studio presets in one menu', async () => {
  await page.evaluate(() => { switchAppView('studio'); applyRecordPreset('call'); });
  await sleep(500);
  const r = await page.evaluate(() => ({ btns: [...document.querySelectorAll('#st-preset-chips button')].map(b => b.textContent.trim()),
    tools: !!document.querySelector('.st-preset-tools:not(.hidden)') }));
  expect(r.btns.length === 1 && r.btns[0].startsWith('★') && !r.tools, `the studio's presets: ${JSON.stringify(r)}`);
  await page.click('#st-preset-btn'); await sleep(200);
  const items = await page.$$eval('#text-menu .macos-menu-item', els => els.map(e => e.textContent.trim()));
  expect(items.length >= 4 && items.some(x => /Сохранить как новый набор/.test(x)) && items.some(x => x.startsWith('★')), `the menu: ${items.join(' | ')}`);
  const other = items.find(x => !x.startsWith('★') && !/Сохранить|Записать|Сделать|Удалить/.test(x));
  await page.click(`#text-menu .macos-menu-item >> text="${other}"`); await sleep(300);
  const after = await page.evaluate(() => ({ btn: document.getElementById('st-preset-btn').textContent.trim(), id: state.recPresetId }));
  expect(after.btn === other && after.id !== 'call', `another preset chosen: ${JSON.stringify(after)} / ${other}`);
  await page.evaluate(() => applyRecordPreset('call'));
});

// «Автоматическая запись» (asked by the user: the recordings that start by themselves were on three tabs and in the
// studio): one card of «Запись», reached by the link left on «Календарь»; «Перед очными встречами спрашивать» is off
// while the recording of all meetings is; the studio's switches say the same words
await step('automatic recording in one card', async () => {
  await page.evaluate(() => openModal('settings', 'calendar'));
  await sleep(500);
  await page.click('#modal-settings [data-stab="calendar"] [data-click="showSettingsCard"]');
  await sleep(600);
  const r = await page.evaluate(() => {
    const card = document.getElementById('auto-record-card');
    const box = card.getBoundingClientRect(), main = document.getElementById('settings-main').getBoundingClientRect();
    const words = k => document.querySelector(`#st-fly-after [data-i18n="${k}"]`).textContent === card.querySelector(`[data-i18n="${k}"]`).textContent;
    return { tab: document.getElementById('modal-settings').dataset.tab, seen: box.top >= main.top - 2 && box.top < main.bottom,
      rows: ['set-call-record', 'set-meeting-follow', 'set-meetings-autorecord', 'set-meetings-ask-inperson'].every(id => card.contains(document.getElementById(id))),
      same: words('rdSasAutoCall') && words('rdSasMeetingFollow'),
      off: !document.getElementById('set-meetings-autorecord').checked && document.getElementById('set-meetings-ask-inperson').disabled };
  });
  await page.click('#set-meetings-autorecord');
  await sleep(900);
  const on = await page.evaluate(async () => ({ enabled: !document.getElementById('set-meetings-ask-inperson').disabled,
    saved: (await fetch('/api/system').then(x => x.json())).settings.meet_auto_all }));
  await page.click('#set-meetings-autorecord');
  await sleep(900);
  const off = await page.evaluate(() => document.getElementById('set-meetings-ask-inperson').disabled);
  await page.evaluate(() => closeModal('settings'));
  expect(r.tab === 'record' && r.seen && r.rows && r.same && r.off && on.enabled && on.saved === 'true' && off,
    `automatic recording: ${JSON.stringify({ ...r, on, off })}`);
});

// «Содержимое заметки» (asked by the user: what the Markdown note holds): a box taken off leaves its heading out of the
// example at once and is saved; the boxes of each group line up in two columns
await step('note content boxes', async () => {
  await page.evaluate(() => { openModal('settings', 'general'); selectSettingsTab('export'); });
  await sleep(500);
  const has = h => page.evaluate(h => document.getElementById('obs-md-preview').textContent.includes(h), h);
  expect(await has('## Решения') && await has('## Расшифровка'), 'the example lacks the parts switched on');
  await page.click('#set-obsidian-decisions');
  await page.click('#set-obsidian-transcript');
  await sleep(1200);
  expect(!(await has('## Решения')) && !(await has('## Расшифровка')), 'the example kept the parts switched off');
  const dep = await page.evaluate(() => document.getElementById('set-obsidian-transcript_times').disabled);
  expect(dep, 'the timestamps box is on without the transcript');
  const v = await page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => d.settings));
  expect(v.obsidian_decisions === 'false' && v.obsidian_transcript === 'false', `not saved: ${v.obsidian_decisions}, ${v.obsidian_transcript}`);
  const cols = await page.evaluate(() => [...document.querySelectorAll('.mdc-list')].map(l =>
    new Set([...l.querySelectorAll('.mdc-item:not(.mdc-dep)')].map(x => Math.round(x.getBoundingClientRect().left))).size));
  expect(cols.every(n => n <= 2), `the boxes are not in two columns: ${cols}`);
  await page.click('#set-obsidian-decisions');
  await page.click('#set-obsidian-transcript');
  await sleep(1200);
  expect(await has('## Решения'), 'the example did not come back');
  await page.evaluate(() => closeModal('settings'));
});

// A press in a dialog's field released over the backdrop keeps the dialog (1.1)
await step('dialog keeps a selection', async () => {
  await page.evaluate(() => { askText('Название', 'текст'); });
  await sleep(300);
  const input = await page.$('div.modal-backdrop:not(.hidden) form input');
  const b = await input.boundingBox();
  await page.mouse.move(b.x + 5, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(4, 4, { steps: 4 });
  await page.mouse.up();
  await sleep(200);
  expect(!!(await page.$('div.modal-backdrop:not(.hidden) form input')), 'the dialog closed');
  await page.keyboard.press('Escape');
  await sleep(250);
});

// The Studio: what it shows is what the red button records with (1.5)
await step('studio source', async () => {
  await page.evaluate(() => switchAppView('studio'));
  await sleep(800);
  await page.evaluate(() => { document.getElementById('record-source-select').value = 'mic'; });
  await page.evaluate(() => prepareStudio());
  await sleep(300);
  expect(await page.evaluate(() => document.getElementById('record-source-select').value) === 'mic', 'the Studio source was reset');
});

// The studio's options as a rail of four buttons (asked by the user: the column of cards was hardly used and scrolled):
// the buttons of one size in one column, each opens its panel beside it with the focus inside, Esc closes it and gives
// the focus back, a second click closes it, the choice of the source shows under its button; nothing scrolls at 1280×800
await step('studio options rail', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => { document.getElementById('first-run-wizard')?.remove(); switchAppView('studio'); });
  await sleep(600);
  const keys = ['source', 'video', 'meet', 'after'];
  const boxes = await page.evaluate(ks => ks.map(k => { const r = document.getElementById(`st-rail-${k}`).getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }), keys);
  expect(boxes.every(b => Math.abs(b[0] - boxes[0][0]) < 0.5 && Math.abs(b[2] - boxes[0][2]) < 0.5 && Math.abs(b[3] - boxes[0][3]) < 0.5 && b[2] > 0),
    `the rail's buttons are not of one size in one column: ${JSON.stringify(boxes)}`);
  expect(boxes.every((b, i) => !i || Math.abs((b[1] - boxes[i - 1][1]) - (boxes[1][1] - boxes[0][1])) < 0.5), `the rail's buttons are not evenly spaced: ${JSON.stringify(boxes)}`);
  const noScroll = (id) => page.evaluate(i => { const e = document.getElementById(i); return e.scrollHeight <= e.clientHeight + 1; }, id);
  expect(await noScroll('side-studio'), 'the rail scrolls');
  for (const k of keys) {
    await page.click(`#st-rail-${k}`);
    await sleep(150);
    const s = await page.evaluate(key => {
      const fly = document.getElementById(`st-fly-${key}`), btn = document.getElementById(`st-rail-${key}`);
      const f = fly.getBoundingClientRect(), b = btn.getBoundingClientRect();
      return { shown: !fly.classList.contains('hidden'), exp: btn.getAttribute('aria-expanded'), focus: fly.contains(document.activeElement),
        beside: f.left >= b.right, inView: f.bottom <= innerHeight, others: document.querySelectorAll('.st-fly:not(.hidden)').length };
    }, k);
    expect(s.shown && s.exp === 'true' && s.focus && s.beside && s.inView && s.others === 1, `the panel «${k}» did not open beside its button: ${JSON.stringify(s)}`);
    expect(await noScroll(`st-fly-${k}`), `the panel «${k}» scrolls`);
    await page.keyboard.press('Escape');
    await sleep(150);
    const c = await page.evaluate(key => [document.getElementById(`st-fly-${key}`).classList.contains('hidden'),
      document.getElementById(`st-rail-${key}`).getAttribute('aria-expanded'), document.activeElement?.id], k);
    expect(c[0] && c[1] === 'false' && c[2] === `st-rail-${k}`, `Esc did not close the panel «${k}» or the focus did not come back: ${c}`);
  }
  // a second click closes; a click elsewhere closes
  await page.click('#st-rail-source');
  await sleep(150);
  await page.click('#st-rail-source');
  await sleep(150);
  expect(await page.evaluate(() => document.getElementById('st-fly-source').classList.contains('hidden')), 'a second click did not close the panel');
  await page.click('#st-rail-source');
  await sleep(150);
  await page.mouse.click(1200, 700);  // the empty captions' pane, away from the panel
  await sleep(150);
  expect(await page.evaluate(() => document.getElementById('st-fly-source').classList.contains('hidden')), 'a click elsewhere did not close the panel');
  // the source chosen in the panel: under the rail's button, and the recording reads it with the panel closed
  const before = await page.evaluate(() => document.getElementById('record-source-select').value);
  await page.click('#st-rail-source');
  await sleep(150);
  await page.click('#st-src-system');
  await sleep(150);
  const label = await page.evaluate(() => [document.getElementById('st-rail-source-state').textContent, t('rdSasSrcSystem')]);
  expect(label[0] === label[1], `the rail did not show the source: ${label}`);
  await page.keyboard.press('Escape');
  await sleep(150);
  expect(await page.evaluate(() => document.getElementById('record-source-select').value) === 'system', 'the source was lost as the panel closed');
  await page.click('#st-rail-source');
  await sleep(150);
  await page.click(`#st-src-${before}`);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1300, height: 860 });
  await sleep(150);
});

// First-run wizard: a set is chosen and its settings are written; nothing is really downloaded here
// the calls (Windows only) asked as the computer answers: a step of their own in the wizard. Said here, so the steps
// are the same on every computer (found in the audit: the scenario failed on Windows)
const callsStatus = supported => page.route('**/api/calls/status', r => r.fulfill({ status: 200, contentType: 'application/json',
  body: JSON.stringify({ supported, running: supported, mic_now: [] }) }));
// what a wizard step routed and left open is undone even when it failed (it stood over the later steps)
// «Фильтры» opened and waited for: a click right after a redraw of the bar (✕ of a filter) could land on the button drawn
// before it on a slow CPU, and the panel did not open
const openFilters = async (btn, pop) => {
  for (let i = 0; i < 3 && !(await page.$(pop)); i++) {
    await page.click(btn);
    await until(s => !!document.querySelector(s), `${pop} did not open`, 1500, pop).catch(() => {});
  }
  expect(!!(await page.$(pop)), `${btn} did not open ${pop}`);
};

// What the page knows of the queue, for a failure's message (what holds it, what fills the drawer)
const queueState = () => page.evaluate(() => JSON.stringify({ open: typeof qd !== 'undefined' && qd.open, queue: (state.queue || []).length,
  paused: state.queuePaused, meeting: state.queueMeeting, hold: state.queueHold, window: state.queueWindow,
  economy: typeof economyOn === 'function' && economyOn(), models: typeof modelDownloadsNow === 'function' ? modelDownloadsNow() : null,
  imports: typeof qd !== 'undefined' ? qd.imports.length : null, text: (document.getElementById('q-pop')?.textContent || '').slice(0, 200) })).catch(e => String(e));

// «Задачи»: a choice in the panel of «Фильтры» (it stays open after a choice: Esc closes it, so the list is not covered)
const tkPick = async (k, v) => {
  await openFilters('#tk-filter-btn', '#tk-flt-pop');
  await page.click(`#tk-flt-pop [data-fk="${k}"][data-fv="${v}"]`);
  await sleep(150);
  await page.keyboard.press('Escape');
  await sleep(150);
};

const wizardDone = async () => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.evaluate(() => document.getElementById('first-run-wizard')?.remove()).catch(() => {});
};

// The check of the microphone in the wizard pressed twice while the microphone answers (or a microphone picked right after
// «Проверить»): no stream is left in use once the wizard closes (found in a review)
await step('first run wizard leaves no microphone open', async () => {
  try {
    await callsStatus(false);
    await page.route('**/api/settings', r => (r.request().method() === 'POST' ? r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }) : r.continue()));
    await page.evaluate(() => {
      const md = navigator.mediaDevices;
      window.__gum = md.getUserMedia;
      window.__streams = [];
      window.__wait = [];
      md.getUserMedia = () => new Promise(res => window.__wait.push(() => {
        const s = new AudioContext().createMediaStreamDestination().stream;
        window.__streams.push(s);
        res(s);
      }));
      openFirstRunWizard(state.system);
    });
    await page.click('#first-run-wizard button[data-pick="ai:none"]');
    for (let i = 0; i < 6 && !(await page.isVisible('#first-run-wizard button[data-a="meter"]')); i++) {
      await page.evaluate(() => window.__wait.splice(0).forEach(go => go()));  // the list of microphones asked on the way
      await page.click('#first-run-wizard button[data-a="next"]');
    }
    expect(await page.isVisible('#first-run-wizard button[data-a="meter"]'), 'no check of the microphone in the wizard');
    await page.evaluate(() => window.__wait.splice(0).forEach(go => go()));
    await page.evaluate(() => { window.__streams = []; });
    await page.click('#first-run-wizard button[data-a="meter"]');
    await page.evaluate(() => document.querySelector('#first-run-wizard button[data-a="meter"]').click());  // pressed again while waiting
    await page.evaluate(() => window.__wait.splice(0).forEach(go => go()));
    await sleep(200);
    // the check stopped: no microphone stream in use any more
    await page.click('#first-run-wizard button[data-a="meter"]');
    await sleep(200);
    const live = await page.evaluate(() => window.__streams.flatMap(s => s.getTracks()).filter(tr => tr.readyState === 'live').length);
    expect(live === 0, `microphone streams left in use after the check stopped: ${live}`);
  } finally {
    await page.evaluate(() => { if (window.__gum) navigator.mediaDevices.getUserMedia = window.__gum; });
    await wizardDone();
  }
});

// Windows: the step of the calls is counted in the head from the first step on, not added on the second
await step('first run wizard counts the calls step', async () => {
  try {
    await callsStatus(true);
    await page.route('**/api/settings', r => (r.request().method() === 'POST' ? r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }) : r.continue()));
    await page.evaluate(() => openFirstRunWizard(state.system));
    const stepOf = () => page.evaluate(() => {
      const m = document.querySelector('#first-run-wizard .frw-step')?.textContent.match(/(\d+)\D+(\d+)/);
      return m ? [+m[1], +m[2], document.querySelectorAll('#first-run-wizard .frw-dot').length] : null;
    });
    await until(() => /\D6\D*$/.test(document.querySelector('#first-run-wizard .frw-step')?.textContent || ''), 'the first step does not count six steps');
    const s1 = await stepOf();
    await page.click('#first-run-wizard button[data-pick="ai:none"]');
    await page.click('#first-run-wizard button[data-a="next"]');
    await page.click('#first-run-wizard button[data-a="next"]');
    const s3 = await stepOf();
    expect(JSON.stringify([s1, s3]) === '[[1,6,6],[3,6,6]]', `the steps with the calls: ${JSON.stringify([s1, s3])}`);
    expect(await page.isVisible('#first-run-wizard input[data-auto="calls"]'), 'the third step is not the one of the calls');
  } finally {
    await wizardDone();
  }
});

await step('first run wizard', async () => {
  try {
  await callsStatus(false);
  const sent = [];
  const stub = r => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  await page.route('**/api/settings', r => {
    if (r.request().method() !== 'POST') return r.continue();
    sent.push(r.request().postDataJSON().settings);
    return stub(r);
  });
  for (const url of ['**/api/models/setup', '**/api/onnx-models/**', '**/api/ffmpeg/install', '**/api/ollama/**']) await page.route(url, stub);
  await page.evaluate(() => { document.querySelectorAll('.modal-backdrop').forEach(m => m.id === 'first-run-wizard' && m.remove()); openFirstRunWizard(state.system); });
  await sleep(300);
  // One topic a step: the AI analysis, the sound, (calls: Windows only), the calendar, then what downloads (the language is not asked:
  // the recommended set). The head says which step of how many (found in the audit: the dots alone did not)
  const stepOf = () => page.evaluate(() => {
    const m = document.querySelector('#first-run-wizard .frw-step')?.textContent.match(/(\d+)\D+(\d+)/);
    return m ? [+m[1], +m[2], document.querySelectorAll('#first-run-wizard .frw-dot').length] : null;
  });
  const s1 = await stepOf();
  await page.click('#first-run-wizard button[data-pick="ai:none"]');
  await page.click('#first-run-wizard button[data-a="next"]');
  const s2 = await stepOf();
  expect(s1 && s2 && s1[0] === 1 && s2[0] === 2 && s1[1] === s1[2] && s2[1] === s1[1], `the step in the head: ${JSON.stringify([s1, s2])}`);
  // Where the sound comes from: the microphone only
  await page.click('#first-run-wizard button[data-src="mic"]');
  await page.click('#first-run-wizard button[data-a="next"]');
  // The calendar with every meeting recorded: that turns the start with Windows on as well
  await page.click('#first-run-wizard label:has(input[data-auto="cal"])');
  await page.fill('#first-run-wizard input[data-cal-src]', 'https://example.com/basic.ics');
  await page.click('#first-run-wizard label:has(input[data-auto="allMeet"])');
  expect(await page.inputValue('#first-run-wizard input[data-cal-src]') === 'https://example.com/basic.ics', 'the calendar address was lost on a redraw');
  // The country of the public holidays on the same step (asked by the user: chosen at the first start); a region where it has them
  await page.waitForSelector('#first-run-wizard select[data-hol-country] option[value="DE"]', { state: 'attached' });
  await page.selectOption('#first-run-wizard select[data-hol-country]', 'DE');
  await page.selectOption('#first-run-wizard select[data-hol-subdiv]', 'BY');
  expect(await page.inputValue('#first-run-wizard input[data-cal-src]') === 'https://example.com/basic.ics', 'the calendar address was lost when the country changed');
  await page.click('#first-run-wizard button[data-a="next"]');
  // The interface: «Всё» chosen already; «Основное» shows at once behind the wizard
  expect(await page.getAttribute('#first-run-wizard button[data-pick="ui:full"]', 'aria-checked') === 'true', 'the interface «Всё» is not chosen already');
  await page.click('#first-run-wizard button[data-pick="ui:basic"]');
  expect(await page.evaluate(() => document.documentElement.dataset.uiLevel) === 'basic', 'the interface did not change behind the wizard');
  await page.click('#first-run-wizard button[data-a="next"]');
  expect(await page.isChecked('#first-run-wizard input[data-auto="startup"]'), 'the start with Windows did not follow the recording of meetings');
  expect((await page.textContent('#first-run-dialog')).includes(await page.evaluate(() => t('frwShortAll'))), 'the summary does not list the automation');
  // The precise mode on the last step: every speech model joins the models to download
  await page.click('#first-run-wizard label:has(input[data-ens])');
  await sleep(200);
  const listed = await page.textContent('#first-run-dialog');
  expect(listed.includes('Whisper Pro') && listed.includes('Parakeet'), 'not every speech model among the downloads');
  await page.click('#first-run-wizard button[data-a="next"]');
  await sleep(600);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const first = sent[0] || {};
  expect(first.asr_ensemble === 'true', `precise mode not saved: ${JSON.stringify(first)}`);
  expect((first.asr_ensemble_models || '').split(',').length === 4, `not every model in the precise mode: ${JSON.stringify(first)}`);
  expect(!(await page.$('#first-run-wizard')), 'the wizard stayed open');
  expect(first.speech_model_ru === 'gigaam-v4', `Russian model not set: ${JSON.stringify(first)}`);
  expect(['parakeet-v3', 'large-v3-turbo'].includes(first.whisper_model), `main model not set: ${JSON.stringify(first)}`);
  expect(first.language === 'auto', `language not left to detection: ${JSON.stringify(first)}`);
  expect(first.record_default_preset === 'note', `the sound source not saved as the default preset: ${JSON.stringify(first)}`);
  expect(first.start_with_windows === 'true' && first.close_to_tray === 'true', `the start with Windows not saved: ${JSON.stringify(first)}`);
  expect(first.holiday_country === 'DE' && first.holiday_subdiv === 'BY', `the country of the holidays not saved: ${JSON.stringify(first)}`);
  expect(JSON.parse(first.setup_done || '[]').includes('holidays'), `the steps after an update would ask again: ${JSON.stringify(first)}`);
  expect(first.ui_level === 'basic', `the interface not saved: ${JSON.stringify(first)}`);
  await page.evaluate(() => applyUiLevel(state.system.settings.ui_level));  // the settings were not stored here
  expect(!('calendar_ics' in first), 'the calendar went with the other settings: a refused address would lose them all');
  const cal = sent.find(x => 'calendar_ics' in x) || {};
  expect(cal.calendar_ics === 'https://example.com/basic.ics' && cal.meet_auto_all === 'true', `the calendar not saved: ${JSON.stringify(sent)}`);
  } finally {
    await wizardDone();
  }
});

// After an update: ONE window — the settings a new version asks answered in place (amber «Нужен ответ», then
// green «Сохранено»), the new features as cards, all the changes folded as «Новое» and «Исправлено»; «Готово»
// marks every step answered, and they are not asked again
await step('window after an update', async () => {
  // what the step changes is put back as it was: leaving the steps unanswered opened this window again over the
  // later steps after a reload (CI: «#upd-after intercepts pointer events» in the calendar steps)
  const before = await page.evaluate(() => fetch('/api/system').then(r => r.json())
    .then(d => ({ holiday_country: d.settings.holiday_country || '', holiday_subdiv: d.settings.holiday_subdiv || '', setup_done: d.settings.setup_done || '[]' })));
  await page.evaluate(() => document.querySelectorAll('.modal-backdrop').forEach(m => m.id === 'first-run-wizard' && m.remove()));
  await page.evaluate(() => openSetupSteps({ holiday_country: '', setup_done: '[]' }));
  await page.waitForSelector('#upd-after select[data-hol-country] option[value="RS"]', { state: 'attached' });
  await page.selectOption('#upd-after select[data-hol-country]', 'RS');
  expect(!(await page.$('#upd-after select[data-hol-subdiv]')), 'a region offered for a country without them');
  expect(await page.$('#upd-after .upd-chip-warn'), 'the step does not say it needs an answer');
  await page.click('#upd-after button[data-a="save"]');
  for (let i = 0; i < 50 && !(await page.$('#upd-after .upd-chip-ok')); i++) await sleep(100);
  expect(await page.$('#upd-after .upd-chip-ok'), 'the step is not marked saved');
  expect(await page.evaluate(() => document.querySelectorAll('#upd-after .upd-card').length) >= 1, 'no new features');
  // the notes of the version join the same window: «Новое» and «Исправлено» as lists
  await page.evaluate(() => openAfterUpdateNotes('- **Подключение к звонку**: кнопка в карточке встречи.\n- Субтитры больше не пропадают после переключения окна.\n', '0.8.27', ''));
  expect(await page.evaluate(() => document.querySelectorAll('#upd-after').length) === 1, 'two windows after an update');
  await page.click('#upd-after button[data-a="all"]');
  const notes = await page.evaluate(() => ({ heads: [...document.querySelectorAll('#upd-after .upd-all-h')].map(h => h.textContent),
    items: document.querySelectorAll('#upd-after .upd-all li').length, bold: !!document.querySelector('#upd-after .upd-all li strong') }));
  expect(notes.heads.join() === 'Новое,Исправлено' && notes.items === 2 && notes.bold, `the changes are not lists: ${JSON.stringify(notes)}`);
  await page.click('#upd-after button[data-a="done"]');
  for (let i = 0; i < 50 && await page.$('#upd-after'); i++) await sleep(100);
  expect(!(await page.$('#upd-after')), 'the window stayed open');
  const set = await page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => d.settings));
  expect(set.holiday_country === 'RS', `the country not saved: ${set.holiday_country}`);
  // answered: not asked again
  await page.evaluate(sv => openSetupSteps(sv), set);
  await sleep(400);
  expect(!(await page.$('#upd-after')), 'asked again after it was answered');
  await page.evaluate(b => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: b }) }), before);
});

// A calendar meeting about to start with a Teams link: «Подключиться» on its card joins the call (asked by the user)
await step('join a meeting call', async () => {
  const sent = [];
  await page.route('**/api/meeting/join', r => { sent.push(r.request().postDataJSON()); r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }); });
  await page.evaluate(() => {
    switchAppView('home');
    Object.assign(state.system.settings, { work_day_start: '0', work_day_end: '24' });  // the meeting is in the day shown, whatever the time
    const s = new Date(Date.now() + 5 * 60e3), e = new Date(s.getTime() + 30 * 60e3);
    home.calConfigured = true;
    home.events = [{ key: 'j|1', title: 'Синк с командой', start: s.toISOString(), end: e.toISOString(), s, e, attendees: [], online: true,
      join: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_x%40thread.v2/0' }];
    home.eventsAt = Date.now();
    renderHomeNow();
  });
  await sleep(300);
  await page.click('.hm-mt-join');
  await sleep(300);
  await page.unroute('**/api/meeting/join');
  expect(sent.length === 1 && sent[0].url.startsWith('https://teams.microsoft.com/'), `the call was not opened: ${JSON.stringify(sent)}`);
});

// The card of a feature: its weeks, its people (asked by the user)
await step('feature card', async () => {
  const fid = await page.evaluate(async () => {
    const f = await fetch('/api/features', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Карточка' }) }).then(r => r.json());
    await fetch('/api/meetings/1/features', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [f.id] }) });
    return f.id;
  });
  await page.evaluate(id => openFeaturePage(id), fid);
  await sleep(800);
  expect(await page.locator('#feature-page .fp-week').count() === 12, 'no 12 weeks on the card');
  expect(await page.locator('#feature-page .fp-now .fp-box').count() === 3, 'no «Сейчас» on the card');
  expect(await page.locator('#feature-page .fp-stats3 .fp-stat').count() === 3, 'not three numbers');
  expect(await page.locator('#feature-page .fp-person').count() > 0, 'no people on the card');
  // «Главная»'s widget «Фичи» opens the card (asked by the user)
  await page.evaluate(() => { document.getElementById('feature-page')?.remove(); switchAppView('dashboard'); });
  await page.evaluate(() => { const l = dbPrefs().layout.filter(w => w.id !== 'features'); dbSave({ layout: [{ id: 'features', size: 'L' }, ...l] }); return loadDashboard(); });
  await sleep(800);
  await page.click(`#db-grid .db-ft-row[data-click-args='[${fid}]']`);
  await sleep(800);
  expect(await page.$('#feature-page'), 'the widget does not open the card');
  await page.evaluate(id => { document.getElementById('feature-page')?.remove(); return fetch('/api/features/' + id, { method: 'DELETE' }); }, fid);
});

// The calendar window: a day marked a day off from its «⋯», then taken back (asked by the user)
await step('day off from the calendar', async () => {
  await page.evaluate(() => { calView.mode = 'month'; openCalendarView(); });
  await sleep(800);
  const day = await page.evaluate(() => calKey(new Date()));
  await page.hover(`#cal-view [data-daykey="${day}"]`);
  await page.click(`#cal-view [data-daykey="${day}"] .cal-day-more`);
  await sleep(200);
  await page.click('#text-menu button:has-text("Отметить выходным")');
  await until(d => !!document.querySelector(`#cal-view [data-daykey="${d}"].cal-holday`), 'the day is not marked', 5000, day);
  await page.click(`#cal-view [data-daykey="${day}"]`, { button: 'right' });
  await sleep(200);
  await page.click('#text-menu button:has-text("Убрать выходной")');
  await until(d => !document.querySelector(`#cal-view [data-daykey="${d}"].cal-holday`), 'the day off is not taken back', 5000, day);
  await page.evaluate(() => closeCalendarView());
});

// Settings → Календарь: a vacation marked by hand is saved at once and listed (asked by the user)
await step('own days off', async () => {
  await page.evaluate(() => { openModal('settings', 'general'); selectSettingsTab('calendar'); });
  // another tab of Settings fades in, like the views (asked by the user: it changed abruptly)
  expect(await page.evaluate(() => [...document.querySelectorAll('#modal-settings [data-stab]:not(.hidden)')].some(el => el.classList.contains('vx-in'))),
    'the settings tab did not fade in');
  await sleep(400);
  await page.evaluate(() => {
    document.getElementById('dayoff-from').value = '2026-03-02';
    document.getElementById('dayoff-to').value = '2026-03-04';
    document.getElementById('dayoff-title').value = 'Отпуск';
  });
  // waited for, not timed: a slow computer (CI) saves later
  const listed = async want => {
    for (let i = 0; i < 50; i++) {
      if ((await page.textContent('#dayoff-list')).includes('Отпуск') === want) return true;
      await sleep(100);
    }
    return false;
  };
  await page.click('button[data-click="addDayOff"]');
  expect(await listed(true), 'the vacation is not listed');
  const set = await page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => d.settings));
  expect(JSON.parse(set.days_off)[0].to === '2026-03-04', `not saved: ${set.days_off}`);
  await page.click('#dayoff-list button[data-click="removeDayOff"]');
  expect(await listed(false), 'the vacation was not removed');
  await sleep(1500);  // a fill of the settings asked for before must not bring it back
  expect(!(await page.textContent('#dayoff-list')).includes('Отпуск'), 'the vacation came back');
  await page.evaluate(() => closeModal('settings'));
});

// The choice without analysis keeps the speech settings (no stub here: the real server must accept the
// request); there is no cloud choice any more
await step('first run wizard, no analysis', async () => {
  let status = 0;
  const watch = r => { if (r.url().endsWith('/api/settings') && r.request().method() === 'POST' && !status) status = r.status(); };
  try {
    await callsStatus(false);
    for (const url of ['**/api/models/setup', '**/api/onnx-models/**', '**/api/ffmpeg/install', '**/api/ollama/**']) {
      await page.route(url, r => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    }
    page.on('response', watch);
    await page.evaluate(() => openFirstRunWizard(state.system));
    await sleep(300);
    expect(!(await page.$('#first-run-wizard button[data-pick="ai:cloud"]')), 'the cloud choice is still offered');
    await page.click('#first-run-wizard button[data-pick="ai:none"]');
    for (let i = 0; i < 5; i++) await page.click('#first-run-wizard button[data-a="next"]');
    // the answer, not a fixed pause: on a loaded CI runner it came after 0.8 s and read as «HTTP 0»
    for (let i = 0; i < 100 && !status; i++) await sleep(100);
  } finally {
    page.off('response', watch);
    await wizardDone();
  }
  expect(status === 200, `the settings were refused (HTTP ${status})`);
  const v = await page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => d.settings));
  expect(v.speech_model_ru === 'gigaam-v4', `Russian model not saved: ${v.speech_model_ru}`);
  expect(!('llm_provider' in v), 'a cloud setting is stored');
  expect(v.ui_level === 'full', `the interface chosen already is not «Всё»: ${v.ui_level}`);
  await page.evaluate(() => closeModal('settings'));
});

// «Сегодня»: «Календарь» День · Неделя · Месяц — the week and the month over the width, the cards under them,
// ‹ › move by a week, the day comes back with its meetings (docs/pult-plan.md, stage 3)
await step('today calendar', async () => {
  await page.evaluate(() => { dbSave({ span: 'day' }); switchAppView('home'); });
  await sleep(500);
  expect(await page.isVisible('#rail-home.rail-on'), '«Сегодня» is not marked on the rail');
  expect(await page.isVisible('#td-day') && await page.locator('#td-cards .td-card').count() >= 3, 'the day or its cards are missing');
  await page.click('#td-spans button >> nth=1');
  await sleep(700);
  expect(await page.isVisible('#td-cal .cal-week') && (await hid('#td-day')), 'the week did not show');
  expect(await page.evaluate(() => document.getElementById('td-body').classList.contains('td-row')), 'the cards are not under the week');
  const label = await page.textContent('#td-sub');
  await page.click('#td-nav button >> nth=2');
  await sleep(500);
  expect((await page.textContent('#td-sub')) !== label, '› did not move to the next week');
  await page.click('#td-nav button >> nth=1');
  await page.click('#td-spans button >> nth=2');
  await sleep(700);
  expect(await page.isVisible('#td-cal .cal-month .cal-cell.cal-today'), 'the month or its today did not show');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/today-month.png` });
  await page.click('#td-spans button >> nth=0');
  await sleep(300);
  expect(await page.isVisible('#td-day') && (await hid('#td-cal')), 'the day did not come back');
  // Ctrl+2 opens «Обзор», Ctrl+1 «Сегодня»
  await page.keyboard.press('Control+2');
  await sleep(300);
  expect(await page.evaluate(() => state.appView) === 'dashboard', 'Ctrl+2 did not open «Обзор»');
  await page.keyboard.press('Control+1');
  await sleep(300);
  expect(await page.evaluate(() => state.appView) === 'home', 'Ctrl+1 did not open «Сегодня»');
});

// «Сегодня»: a day of the week opens in «День» with its date and its meetings; ‹ steps back a day, «Сегодня» returns
// (asked by the user). The calendar of tests/ui/seed.py has a meeting every day around today
await step('today open a day', async () => {
  await page.evaluate(async () => {
    await hmSave({ calendar_ics: `${state.system.paths.data}/demo-calendar.ics`, work_day_start: '9', work_day_end: '18' });
    home.eventsAt = 0; home.days = {};
    TD.cal.anchor = null; dbSave({ span: 'day' }); switchAppView('home');
  });
  await sleep(600);
  await page.click('#td-spans button >> nth=1');
  await page.waitForSelector('#td-cal .cal-week .cal-col.cal-open');
  // a day of this week other than today, by a click on an empty part of its column
  const key = await page.evaluate(() => [...document.querySelectorAll('#td-cal .cal-col')].map(c => c.dataset.daykey).find(k => k !== calKey(new Date())));
  const col = page.locator(`#td-cal .cal-col[data-daykey="${key}"]`);
  expect(await col.getAttribute('title') === await page.evaluate(() => t('calOpenDay')), 'the day has no «Открыть день» hint');
  // the week is drawn again once the calendar just saved is read: the column of that drawing is waited for
  await until(k => { const el = document.querySelector(`#td-cal .cal-col[data-daykey="${k}"]`);
    return !!el && getComputedStyle(el).cursor === 'pointer'; }, 'no hand over the day', 5000, key);
  // the week may be drawn once more meanwhile: the column of that drawing is measured
  // (a click on a drawing replaced right under it is lost: measured and clicked again, at most three times)
  for (let attempt = 0; attempt < 3 && (await hid('#td-day')); attempt++) {
    let box = null;
    for (let i = 0; i < 30 && !box; i++) { box = await col.boundingBox().catch(() => null); if (!box) await sleep(100); }
    expect(!!box, 'the column of the day is gone');
    // an empty spot of the column that is in sight, from its foot up: the docked player (or the window's edge) may cover
    // the foot, and the demo recordings sit at times relative to now, so a fixed spot could land on one of them
    const y = await page.evaluate(([k, x, top, bottom]) => {
      const d = document.getElementById('player-dock');
      const r = d && d.offsetParent ? d.getBoundingClientRect() : null;
      for (let y = Math.min(bottom, r && r.height ? r.top : innerHeight) - 12; y > top; y -= 6) {
        const e = document.elementFromPoint(x, y);
        if (e && !e.closest('.cal-item') && e.closest('.cal-col')?.dataset.daykey === k) return y;
      }
      return null;
    }, [key, box.x + box.width / 2, box.y, box.y + box.height]);
    expect(y != null, 'no empty spot in the column of the day');
    await page.mouse.click(box.x + box.width / 2, y);
    await sleep(900);
  }
  expect(await page.isVisible('#td-day') && (await hid('#td-cal')), 'the click on a day did not open «День»');
  const shown = await page.evaluate(() => ({ title: document.getElementById('td-title').textContent, card: document.getElementById('hm-mt-title').textContent,
    view: hmViewDate() && calKey(hmViewDate()), meetings: [...document.querySelectorAll('#hm-timeline .hm-mt')].map(x => x.textContent),
    now: !!document.querySelector('#hm-timeline .hm-now'), nav: !document.getElementById('td-nav').classList.contains('hidden') }));
  const date = await page.evaluate(k => new Date(`${k}T12:00`).toLocaleDateString(hmLocale(), { day: 'numeric', month: 'long' }), key);
  expect(shown.view === key, `«День» shows ${shown.view}, not ${key}`);
  expect(shown.title.includes(date) && shown.card.includes(date), `the head or the card does not name the day: ${shown.title} / ${shown.card}`);
  // the day's meetings are read after it opens (home.days): waited for, a loaded machine reads them later
  await until(() => [...document.querySelectorAll('#hm-timeline .hm-mt')].some(x => x.textContent.includes('Ежедневная встреча')),
    `the meetings of the day are missing: ${shown.meetings}`, 8000);
  expect(!shown.now && shown.nav, 'the line of now on another day, or no ‹ Сегодня ›');
  // ‹: the day before
  await page.click('#td-nav button >> nth=0');
  await sleep(900);
  const prev = await page.evaluate(k => { const d = new Date(`${k}T12:00`); d.setDate(d.getDate() - 1); return calKey(d); }, key);
  const back = await page.evaluate(() => hmViewDate() ? calKey(hmViewDate()) : calKey(hmDay().from));
  expect(back === prev, `‹ went to ${back}, not ${prev}`);
  // Неделя keeps the day: the week of the day shown
  await page.click('#td-spans button >> nth=1');
  await sleep(700);
  expect(await page.locator(`#td-cal .cal-col[data-daykey="${prev}"]`).count() === 1, 'the week is not the one of the day shown');
  await page.click('#td-spans button >> nth=0');
  await sleep(500);
  // «Сегодня»: today again, its line of now (the working day of the whole day, whatever the time)
  await page.evaluate(() => hmSave({ work_day_start: '0', work_day_end: '0' }));
  await page.click('#td-nav button >> nth=1');
  await sleep(900);
  const today = await page.evaluate(() => ({ view: hmViewDate(), title: document.getElementById('td-title').textContent, card: document.getElementById('hm-mt-title').textContent,
    now: !!document.querySelector('#hm-timeline .hm-now') }));
  expect(!today.view && today.title === await page.evaluate(() => t('tdToday')) && today.card === await page.evaluate(() => t('hmMeetings')), `«Сегодня» did not return: ${JSON.stringify(today)}`);
  expect(today.now, 'no line of now on today');
  await page.evaluate(async () => {
    await hmSave({ calendar_ics: '', work_day_start: '9', work_day_end: '18' });
    home.eventsAt = 0; home.days = {}; home.events = [];
    await hmLoad(true);
  });
});

// The calendar window of a week or a month opens and closes with Esc
await step('calendar view', async () => {
  await page.evaluate(() => switchAppView('home'));
  await sleep(500);
  await page.evaluate(() => openCalendarView());
  await sleep(600);
  expect(await page.isVisible('#cal-view .cal-week, #cal-view .cal-month'), 'the calendar did not open');
  await page.click('#cal-view button[data-cal="month"]');
  await sleep(500);
  expect(await page.isVisible('#cal-view .cal-month'), 'the month did not show');
  // today stands out in the month too (its cell rule once hid the mark)
  const marked = await page.evaluate(() => {
    const today = document.querySelector('#cal-view .cal-cell.cal-today');
    const other = [...document.querySelectorAll('#cal-view .cal-cell:not(.cal-today):not(.cal-out)')][0];
    return !!today && !!other && getComputedStyle(today).borderTopColor !== getComputedStyle(other).borderTopColor;
  });
  expect(marked, 'today is not marked in the month');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/cal-month.png` });
  await page.click('#cal-view button[data-cal="week"]');
  await sleep(400);
  await page.keyboard.press('Escape');
  await sleep(200);
  expect(!(await page.$('#cal-view')), 'Esc did not close the calendar');
});

// «Записи»: one table with a row per day, sorted by a header, a column added in «Колонки» (the view switch stays
// where it was), the other views, the box selects and the bar of the selection takes the filters' place at
// their height, the search shows the places found in the texts, a click opens the recording
await step('records section', async () => {
  await page.click('#rail-libtable');  // the rail's «Записи» (the old sidebar's button is gone)
  await sleep(500);
  expect(await page.isVisible('#libtable-view'), 'the section did not open');
  // no groups by default: the date is in its column (asked by the user); the days come back from the menu
  expect(await page.evaluate(() => ltPrefs().group === 'none' && !document.querySelector('#lt-body .lt-grp')), 'the list is grouped by default');
  await page.evaluate(() => { ltSave({ group: 'day' }); renderLibTable(); });
  await until(() => !!document.querySelector('#lt-body .lt-grp'), 'no day rows with «По дням записи»');
  const rows = await page.$$eval('#lt-body .lt-tbl [data-mid]', els => els.length);
  expect(rows > 0, 'the table has no rows');
  expect(await page.locator('#lt-body .lt-tbl').count() === 1 && await page.locator('#lt-body .lt-card').count() === 0, 'the recordings are not one table');
  // a day is a row of the table read as a section's label: its name and count, smaller than a recording's title and
  // in another colour (asked by the user: the day's heading read as a file's name)
  const grp = await page.$eval('#lt-body .lt-grp', h => {
    const l = h.querySelector('.lt-grp-l'), name = document.querySelector('#lt-body .lt-row .lt-name');
    const a = getComputedStyle(l), b = getComputedStyle(name);
    return { n: !!h.querySelector('.lt-grp-n'), size: [parseFloat(a.fontSize), parseFloat(b.fontSize)], color: [a.color, b.color] };
  });
  expect(grp.n && grp.size[0] < grp.size[1] && grp.color[0] !== grp.color[1], `a day's row is not a label: ${JSON.stringify(grp)}`);
  expect(await page.$eval('#lt-body .lt-row', r => getComputedStyle(r).cursor) === 'pointer', 'a row has no hand cursor');
  await page.click('#lt-body .lt-hc[data-col="name"]');
  await sleep(200);
  expect(await page.isVisible('#lt-body .lt-hc.lt-sorted[data-col="name"]'), 'the name header did not sort');
  // the names of the columns: one bar above the cards, each name over its column
  expect(await page.locator('#lt-body .lt-hrow').count() === 1, 'the column names are not one bar');
  const offs = await page.$$eval('#lt-body .lt-hc[data-col]', hs => hs.map(h => {
    const cell = document.querySelector(`#lt-body .lt-row .lt-c-${h.dataset.col}`);
    return cell ? Math.abs(h.getBoundingClientRect().left - cell.getBoundingClientRect().left) : 99;
  }));
  expect(offs.every(d => d < 1), `a column name is off its column: ${offs.join(', ')}`);
  const segAt = () => page.$eval('#lt-bar .lt-seg', el => Math.round(el.getBoundingClientRect().left));
  const before = await segAt();
  await page.click('[data-lt-cols]');
  await page.click('#lt-cols-pop input[data-col="size"]');
  await sleep(200);
  expect(await page.isVisible('#lt-body .lt-hc[data-col="size"]'), 'the size column did not appear');
  expect(await segAt() === before, 'the view switch moved with the columns');
  // «Строки: Компактные» in «Колонки» makes the rows lower
  const rowH = () => page.$eval('#lt-body .lt-row', r => r.getBoundingClientRect().height);
  const h1 = await rowH();
  await page.click('#lt-cols-pop [data-dense="1"]');
  await sleep(200);
  expect(await rowH() < h1, 'compact rows are not lower');
  await page.click('#lt-cols-pop [data-col-reset]');
  await page.keyboard.press('Escape');
  for (const v of ['cards', 'folders']) {
    await page.click(`#lt-bar .lt-seg-b[data-click-args='["${v}"]']`);
    await sleep(200);
    expect(await page.locator('#lt-body [data-mid]').count() > 0, `no recordings in the view ${v}`);
    expect(await segAt() === before, `the view switch moved in the view ${v}`);
    expect(await page.isEnabled('[data-lt-cols]'), `«Колонки» is off in the view ${v}`);
  }
  // in «Карточки» «Колонки» chooses the details of the cards
  await page.click(`#lt-bar .lt-seg-b[data-click-args='["cards"]']`);
  await sleep(200);
  await page.click('[data-lt-cols]');
  await page.click('#lt-cols-pop input[data-col="status"]');
  await sleep(200);
  expect(await page.locator('#lt-body .lt-tile .lt-st').count() === 0, 'the state stays on the cards after it was unticked');
  await page.click('#lt-cols-pop [data-col-reset]');
  await page.keyboard.press('Escape');
  await page.click(`#lt-bar .lt-seg-b[data-click-args='["table"]']`);
  await sleep(200);
  const barH = () => page.$eval('#lt-bar', el => Math.round(el.getBoundingClientRect().height + parseFloat(getComputedStyle(el).marginBottom)));
  const h0 = await barH();
  await page.click('#lt-body .lt-row .lt-cbx');
  await sleep(200);
  expect(await page.isVisible('#lt-bar.lt-selbar'), 'the selection bar did not show');
  expect(/В папку/.test(await page.textContent('#lt-bar')) && /Расшифровать/.test(await page.textContent('#lt-bar')), 'the selection bar lacks its actions');
  expect(await barH() === h0, 'the list moved when a recording was selected');
  await page.click('#lt-bar button[data-click="clearLibSelection"]');
  await page.fill('#lt-q', 'тема');
  await page.waitForSelector('#lt-body .lt-snip', { timeout: 6000 }).catch(() => {});
  expect(await page.locator('#lt-body .lt-snip').count() > 0, 'the search shows no places in the text');
  expect(/мест/.test(await page.textContent('#lt-count')), 'the count does not say how many places were found');
  await page.fill('#lt-q', '');
  await sleep(300);
  await page.click('#lt-body .lt-row .lt-c-name');
  await sleep(600);
  expect(await page.evaluate(() => state.appView) === 'library', 'a click did not open the recording');
});

// «Записи»: «Дата записи» (the file's metadata, its date or the start of a recording, said on hover) and «Добавлено»
// side by side by default, their names in the one bar at the height of the others; «Добавлено» sorts by the date added;
// «Сведения» say where the date came from. The demo's last recording was recorded the day before it was added (seed.py)
await step('records: recording date and date added', async () => {
  await page.evaluate(() => { switchAppView('libtable'); ltSave({ sort: 'date', dir: 'desc', group: 'day', view: 'table' }); renderLibTable(); });
  await until(() => !!document.querySelector('#lt-body .lt-hc[data-col="added"]'), '«Добавлено» is not shown by default');
  const r = await page.evaluate(() => {
    const hs = [...document.querySelectorAll('#lt-body .lt-hc[data-col]')].map(h => h.getBoundingClientRect());
    const m = state.meetings.find(x => x.recorded_from === 'meta');
    const row = document.querySelector(`#lt-body .lt-row[data-mid="${m.id}"]`);
    const date = row.querySelector('.lt-c-date span');
    return { names: ['date', 'added'].map(c => document.querySelector(`#lt-body .lt-hc[data-col="${c}"] .lt-th`).textContent),
      heights: hs.map(b => Math.round(b.height)), tops: hs.map(b => Math.round(b.top)), date: date.textContent, tip: date.title,
      added: row.querySelector('.lt-c-added').textContent, want: ltDate(m.created_at), byDate: ltOrderIds() };
  });
  expect(r.names[0].startsWith('Дата записи') && r.names[1] === 'Добавлено', `the names: ${r.names}`);
  expect(new Set(r.heights).size === 1 && new Set(r.tops).size === 1, `the names are not in one line: ${JSON.stringify(r)}`);
  // the full date under a day's row too (asked by the user: «Дата записи» showed the time only)
  expect(/^\d\d\.\d\d(\.\d\d)? 16:30$/.test(r.date) && r.tip.includes('из метаданных файла') && r.added === r.want, `the dates of the row: ${JSON.stringify(r)}`);
  await page.click('#lt-body .lt-hc[data-col="added"]');
  await sleep(200);
  const byAdded = await page.evaluate(() => ({ sort: ltPrefs().sort, ids: ltOrderIds(),
    want: state.meetings.slice().sort((a, b) => (b.created_at > a.created_at) - (b.created_at < a.created_at) || a.id - b.id).map(m => m.id) }));
  expect(byAdded.sort === 'added' && JSON.stringify(byAdded.ids) === JSON.stringify(byAdded.want), `sorted by the date added: ${JSON.stringify(byAdded)}`);
  expect(JSON.stringify(byAdded.ids) !== JSON.stringify(r.byDate), `«Добавлено» sorts as «Дата записи»: ${JSON.stringify([byAdded.ids, r.byDate])}`);
  // the day groups: «По дням добавления» after «Добавлено» sorted, said on the chip; a recording added on a later day
  // than recorded is under the day added there and under the day recorded with «По дням записи» (a batch added today
  // stays together under today)
  const groupOf = () => page.evaluate(() => {
    const m = state.meetings.find(x => x.recorded_from === 'meta');
    return { chip: ([...document.querySelectorAll('#lt-bar .lt-fchip')].find(b => b.textContent.startsWith('Группировка')) || { textContent: '' }).textContent.replace('✕', '').trim(), group: ltPrefs().group,
      title: (ltGroups(ltSorted(state.meetings.filter(x => ltMatches(x)))).find(g => g[2].some(x => x.id === m.id)) || [])[1],
      added: libDateLabel(m.created_at.slice(0, 10), 'day'), recorded: libDateLabel(m.recorded_at.slice(0, 10), 'day') };
  });
  const ga = await groupOf();
  expect(ga.group === 'added' && ga.chip === 'Группировка: по дням добавления' && ga.title === ga.added && ga.added !== ga.recorded, `grouped by the day added: ${JSON.stringify(ga)}`);
  await page.click('#lt-body .lt-hc[data-col="date"]');
  await sleep(200);
  const gd = await groupOf();
  expect(gd.group === 'day' && gd.chip === 'Группировка: по дням записи' && gd.title === gd.recorded, `grouped by the day recorded: ${JSON.stringify(gd)}`);
  await page.evaluate(() => { ltSave({ sort: 'date', dir: 'desc', group: 'day' }); renderLibTable(); });
  // «Сведения» of that recording
  const info = await page.evaluate(async () => {
    const m = state.meetings.find(x => x.recorded_from === 'meta');
    await selectMeeting(m.id);
    await rpOpenInfo();
    const text = document.getElementById('recinfo-body').innerText;
    closeModal('recinfo');
    return text;
  });
  expect(/Источник даты\s+Из метаданных файла/.test(info) && /Добавлено в программу/.test(info), `«Сведения»: ${info.slice(0, 300)}`);
  await page.evaluate(() => switchAppView('libtable'));
});

// «Обработать всё» in the head of «Записи», the status's «Распознать» / «Анализ» and the feature cell's «Выбрать
// фичу» on hover and focus, in the same place (no width changes). CI has no models: the routes are answered here,
// and the recordings without a text or an analysis are made in the page only
await step('records: one «Фильтры» panel for the kind, the feature, the folder and the grouping', async () => {
  // asked by the user: «С итогами», «Не расшифрованы», «Видео», «Фича», «Папка» and «Без групп» were six buttons of the
  // bar, and «Без групп» did not say what it was
  await page.evaluate(() => { switchAppView('libtable'); LT.chip = 'all'; ltSave({ view: 'table', feature: '', folderFilter: '', group: 'none' }); renderLibTable(); });
  await sleep(300);
  const bar = () => page.evaluate(() => ({ chips: [...document.querySelectorAll('#lt-bar .lt-fl .lt-chip')].map(b => b.id || b.textContent.replace('✕', '').trim()),
    tops: [...document.querySelectorAll('#lt-bar .lt-fl .lt-chip')].map(b => Math.round(b.getBoundingClientRect().top)), shown: LT.ids.length,
    open: !!document.getElementById('lt-flt-pop') }));
  const b0 = await bar();
  expect(JSON.stringify(b0.chips) === '["lt-filter-btn"]', `the bar without a filter: ${JSON.stringify(b0)}`);
  await openFilters('#lt-filter-btn', '#lt-flt-pop');
  const pop = await page.evaluate(() => {
    const el = document.getElementById('lt-flt-pop'), r = el.getBoundingClientRect(), b = document.getElementById('lt-filter-btn').getBoundingClientRect();
    return { titles: [...el.querySelectorAll('.lt-fcol-t')].map(x => x.textContent.trim()), left: Math.round(r.left - b.left), below: Math.round(r.top - b.bottom),
      inside: r.right <= innerWidth && r.bottom <= innerHeight };
  });
  expect(JSON.stringify(pop.titles) === '["Записи","Фича","Папка","Группировка"]' && pop.left === 0 && pop.below > 0 && pop.below < 12 && pop.inside,
    `the panel: ${JSON.stringify(pop)}`);
  await page.click('#lt-flt-pop [data-fk="chip"][data-fv="summary"]'); await sleep(250);
  await page.click('#lt-flt-pop [data-fk="group"][data-fv="folder"]'); await sleep(250);
  const b1 = await bar();
  const want = await page.evaluate(() => state.meetings.filter(m => m.has_summary).length);
  expect(b1.open && JSON.stringify(b1.chips) === '["lt-filter-btn","С итогами","Группировка: по папкам"]' && b1.shown === want && new Set(b1.tops).size === 1,
    `two choices in a row, the panel open: ${JSON.stringify(b1)}, ${want} with a summary`);
  expect((await page.textContent('#lt-filter-btn')).includes('1'), 'the button does not count the filter in force (the grouping is no filter)');
  const gap = await page.evaluate(() => { const r = document.getElementById('lt-bar').getBoundingClientRect(); return [r.left + r.width * 0.6, r.top + r.height / 2]; });
  await page.mouse.click(gap[0], gap[1]); await sleep(250);  // the empty middle of the bar
  expect(!(await bar()).open, 'a click outside did not close the panel');
  await page.click('#lt-bar .lt-fchip'); await sleep(250);
  const b2 = await bar();
  expect(JSON.stringify(b2.chips) === '["lt-filter-btn","Группировка: по папкам"]' && b2.shown === b0.shown, `✕ of «С итогами»: ${JSON.stringify(b2)}`);
  await openFilters('#lt-filter-btn', '#lt-flt-pop');
  await page.click('#lt-flt-pop [data-fk="chip"][data-fv="video"]'); await sleep(250);
  await page.click('#lt-flt-pop [data-flt-reset]'); await sleep(250);
  await page.keyboard.press('Escape'); await sleep(200);
  const b3 = await bar();
  expect(JSON.stringify(b3.chips) === '["lt-filter-btn","Группировка: по папкам"]' && !b3.open, `«Сбросить фильтры» (the grouping stays) and Esc: ${JSON.stringify(b3)}`);
  await page.click('#lt-bar .lt-fchip'); await sleep(250);
  expect(JSON.stringify((await bar()).chips) === '["lt-filter-btn"]', '✕ of the grouping did not take it away');
  await page.evaluate(() => { ltSave({ group: 'day' }); renderLibTable(); });
});

await step('tasks: the same «Фильтры» as in «Записи», at the same place', async () => {
  await page.evaluate(() => { switchAppView('libtable'); LT.chip = 'all'; ltSave({ feature: '', folderFilter: '', group: 'none' }); renderLibTable(); });
  await sleep(400);
  const rec = await page.evaluate(() => { const r = document.getElementById('lt-filter-btn').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.height)]; });
  await page.evaluate(() => { TK.scope = null; TK.filter = 'open'; TK.people = []; TK.by = 'due'; switchAppView('tasks'); setTasksView('list'); });
  await sleep(600);
  const r = await page.evaluate(() => ({ btn: (r => [Math.round(r.left), Math.round(r.top), Math.round(r.height)])(document.getElementById('tk-filter-btn').getBoundingClientRect()),
    chips: [...document.querySelectorAll('#tk-fl .lt-chip')].map(b => b.id || b.textContent.replace('✕', '').trim()) }));
  expect(JSON.stringify(r.btn) === JSON.stringify(rec), `«Фильтры» of «Задачи» ${JSON.stringify(r.btn)} is not where «Записи» has it ${JSON.stringify(rec)}`);
  expect(JSON.stringify(r.chips) === '["tk-filter-btn"]', `the bar of «Задачи» with nothing chosen: ${JSON.stringify(r.chips)}`);
  await openFilters('#tk-filter-btn', '#tk-flt-pop');
  const titles = await page.$$eval('#tk-flt-pop .lt-fcol-t', els => els.map(e => e.textContent.trim()));
  expect(JSON.stringify(titles) === '["Чьи задачи","Состояние","Люди","Группировка"]', `the columns: ${titles}`);
  await page.click('#tk-flt-pop [data-fk="scope"][data-fv="all"]'); await sleep(200);
  await page.click('#tk-flt-pop [data-fk="group"][data-fv="person"]'); await sleep(200);
  const after = await page.evaluate(() => ({ open: !!document.getElementById('tk-flt-pop'), scope: TK.scope, by: TK.by,
    chips: [...document.querySelectorAll('#tk-fl .lt-chip')].map(b => b.id || b.textContent.replace('✕', '').trim()) }));
  expect(after.open && after.scope === 'all' && after.by === 'person' && JSON.stringify(after.chips) === '["tk-filter-btn","Все задачи","Группировка: по людям"]',
    `two choices in a row: ${JSON.stringify(after)}`);
  await page.keyboard.press('Escape'); await sleep(200);
  await page.click('#tk-fl .lt-fchip'); await sleep(200);
  expect(await page.evaluate(() => TK.scope === null && !document.getElementById('tk-flt-pop')), '✕ of «Все задачи» or Esc');
  await page.evaluate(() => { TK.by = 'due'; renderTasks(); });
});

await step('records process pending', async () => {
  await page.evaluate(() => switchAppView('libtable'));
  await until(() => !document.getElementById('libtable-view').classList.contains('hidden') && document.querySelector('#lt-body .lt-row'), 'records did not open');
  await until(() => document.getElementById('lt-process')?.disabled === true, 'the button is on while every recording is analysed');
  const sent = [];
  await page.route('**/api/library/process-pending', r => {
    const b = r.request().postDataJSON();
    sent.push(b);
    r.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify(b.dry_run ? { transcribe: 1, analyse: 1, analysis_ready: true } : { transcribe: b.transcribe ? 1 : 0, analyse: 1, analysis_waiting: 0, analysis_ready: true }) });
  });
  await page.route('**/api/meetings/*/retry', r => { sent.push({ retry: r.request().url() }); r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
  const ids = await page.evaluate(() => {
    const [a, b] = state.meetings;
    Object.assign(a, { status: 'added', has_transcript: false, has_summary: false, features: [] });
    Object.assign(b, { has_summary: false });
    // a recognition model «downloaded» for «Распознать» (requireRecognitionModel)
    const sel = document.getElementById('upload-model');
    if (sel && !sel.value) { sel.add(new Option('test', 'test-model')); sel.value = 'test-model'; window.__ltOpt = true; }
    window.__ltList = JSON.parse(JSON.stringify(state.meetings));
    renderLibTable();
    return { a: a.id, b: b.id };
  });
  // the list read again after an action would bring the analysed recordings back: the one made here is answered
  const list = await page.evaluate(() => window.__ltList);
  await page.route('**/api/meetings', r => (r.request().method() === 'GET'
    ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(list) }) : r.continue()));
  try {
    await until(() => document.getElementById('lt-process')?.disabled === false, 'the button is off with work left');
    // the search stays the last control, at the right edge
    expect(await page.evaluate(() => document.getElementById('lt-process').getBoundingClientRect().right
      <= document.querySelector('#libtable-view .tk-search').getBoundingClientRect().left), 'the button is not before the search');
    await page.click('#lt-process');
    await until(() => document.querySelector('div.modal-backdrop[role="dialog"]:not([id]) button[data-a="yes"]'), 'no confirmation with the counts');
    const text = await page.textContent('div.modal-backdrop[role="dialog"]:not([id])');
    const words = await page.evaluate(() => [t('ltProcessTr'), t('ltProcessAn')]);
    expect(text.includes(`${words[0]}: 1`) && text.includes(`${words[1]}: 1`), `the confirmation does not show the counts: ${text}`);
    await page.click('div.modal-backdrop[role="dialog"]:not([id]) button[data-a="yes"]');
    await until(() => document.getElementById('toast')?.textContent.includes(t('ltProcessDone').split(':')[0]), 'no toast with the result');
    expect(sent.some(b => b.dry_run) && sent.some(b => !b.dry_run && b.transcribe && b.analyse && !b.ids), `the batch was not sent: ${JSON.stringify(sent)}`);
    // the status: «Распознать» and «Анализ» in the place of the status, the same width
    const hoverSwap = async (sel, word) => {
      // laid out, not only there: on a slow CPU (CPU_SLOW=4) the row was in the page with no width yet and the step read 0
      await until(s => document.querySelector(s)?.getBoundingClientRect().width > 0, `no ${sel}`, 5000, sel);
      const w0 = await page.$eval(sel, e => e.getBoundingClientRect().width);
      await page.hover(sel);
      await until(([s, w]) => [...document.querySelector(s).querySelectorAll('span')].some(x => !x.children.length && x.textContent === w
        && getComputedStyle(x).visibility === 'visible'), `${sel} does not show «${word}» on hover`, 3000, [sel, word]);
      const w1 = await page.$eval(sel, e => e.getBoundingClientRect().width);
      expect(Math.abs(w1 - w0) < 0.5, `${sel} changed its width on hover: ${w0} -> ${w1}`);
    };
    await hoverSwap(`#lt-body [data-st-act="transcribe"][data-st-id="${ids.a}"]`, await page.evaluate(() => t('ltStTranscribe')));
    await page.click(`#lt-body [data-st-act="transcribe"][data-st-id="${ids.a}"]`);
    await until(() => !document.getElementById('libtable-view').classList.contains('hidden'), 'a click on the status left the section');
    await sleep(300);
    expect(sent.some(b => b.retry && b.retry.includes(`/api/meetings/${ids.a}/retry`)), '«Распознать» did not queue the recording');
    expect(await page.evaluate(() => state.appView) === 'libtable', 'a click on the status opened the recording');
    await hoverSwap(`#lt-body [data-st-act="analyse"][data-st-id="${ids.b}"]`, await page.evaluate(() => t('ltStAnalyse')));
    await page.click(`#lt-body [data-st-act="analyse"][data-st-id="${ids.b}"]`);
    await until(() => document.getElementById('toast')?.textContent.includes(t('ltAnalysisQueued')), '«Анализ» said nothing');
    expect(sent.some(b => !b.dry_run && JSON.stringify(b.ids) === `[${ids.b}]` && b.transcribe === false), `«Анализ» did not queue this recording: ${JSON.stringify(sent)}`);
    // the feature cell: «Выбрать фичу» in the place of «—», and the keyboard opens the menu of the features
    await page.mouse.move(2, 2);
    await hoverSwap(`#lt-body [data-ft-pick="${ids.a}"]`, await page.evaluate(() => t('ltFtChoose')));
    await page.mouse.move(2, 2);
    await page.focus(`#lt-body [data-ft-pick="${ids.a}"]`);
    await page.keyboard.press('Enter');
    await until(() => document.getElementById('text-menu'), 'Enter on «Выбрать фичу» opened no menu');
    expect(await page.evaluate(() => state.appView) === 'libtable', 'Enter on «Выбрать фичу» opened the recording');
    await page.evaluate(() => closeTextMenu());
  } finally {  // a failed check leaves no answered route and no model behind for the next steps
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.evaluate(async () => {
      if (window.__ltOpt) { const sel = document.getElementById('upload-model'); sel.querySelector('option[value="test-model"]')?.remove(); sel.value = sel.options[0]?.value || ''; }
      await loadMeetingsList();
    });
  }
});

// The buttons of a row of «Записи» (review): Shift, Ctrl or ⌘ on the status's action or the feature cell change the
// selection and run nothing; with several selected the feature cell is for all of them and the status's action for its
// row only; a click there closes the menus left open; «Распознать» of a recording with a text asks first; «Анализ»
// already queued says so; after Enter on «Распознать» the focus stays in the table; Tab stops at the current row only;
// the ring of the focus is drawn inside the button (the cell cut it)
await step('records row buttons', async () => {
  await page.evaluate(() => switchAppView('libtable'));
  await until(() => !document.getElementById('libtable-view').classList.contains('hidden') && document.querySelector('#lt-body .lt-row'), 'records did not open');
  const sent = [];
  let analyse = 1;
  await page.route('**/api/library/process-pending', r => {
    const b = r.request().postDataJSON();
    sent.push(b);
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ transcribe: 0, analyse, analysis_waiting: 0, analysis_ready: true }) });
  });
  await page.route('**/api/meetings/*/retry', r => { sent.push({ retry: r.request().url() }); r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
  const ids = await page.evaluate(() => {
    const [a, b, c] = state.meetings;
    Object.assign(a, { status: 'failed', transcript_model: null, has_transcript: false, has_summary: false });
    Object.assign(b, { status: 'completed', has_transcript: true, has_summary: false });
    Object.assign(c, { status: 'cleared', has_transcript: false, has_summary: false });
    const sel = document.getElementById('upload-model');
    if (sel && !sel.value) { sel.add(new Option('test', 'test-model')); sel.value = 'test-model'; window.__ltOpt = true; }
    window.__ltList = JSON.parse(JSON.stringify(state.meetings));
    state.multi.clear();
    LT.cur = null;
    renderLibTable();
    return { a: a.id, b: b.id, c: c.id };
  });
  const list = await page.evaluate(() => window.__ltList);
  await page.route('**/api/meetings', r => (r.request().method() === 'GET'
    ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(list) }) : r.continue()));
  const st = (id) => `#lt-body [data-st-id="${id}"]`, ft = (id) => `#lt-body [data-ft-pick="${id}"]`;
  const dialog = 'div.modal-backdrop[role="dialog"]:not([id])';
  try {
    await until(s => document.querySelector(s), 'no «Распознать» of the failed recording', 5000, st(ids.a));
    // Shift and Ctrl: the selection, no action
    await page.click(st(ids.a), { modifiers: ['Shift'] });
    await sleep(300);
    expect(!sent.some(b => b.retry), `Shift+click on «Распознать» queued the recording: ${JSON.stringify(sent)}`);
    expect(await page.evaluate(id => state.multi.has(id), ids.a), 'Shift+click on the status did not select the row');
    await page.click(ft(ids.b), { modifiers: ['Control'] });
    await sleep(200);
    expect(!(await page.evaluate(() => !!document.getElementById('text-menu'))), 'Ctrl+click on the feature cell opened its menu');
    expect(await page.evaluate(id => state.multi.has(id), ids.b), 'Ctrl+click on the feature cell did not select the row');
    // several selected: the feature cell of a selected row is for all of them, the status's action for its row only
    await page.evaluate(([a, b]) => {
      state.multi = new Set([a, b]); ltPaintPick();
      window.__ltFtReal = window.ltFeatureItems;
      window.ltFeatureItems = (l) => { window.__ltFtList = l.map(m => m.id); return window.__ltFtReal(l); };
    }, [ids.a, ids.b]);
    await page.click(ft(ids.a));
    await until(() => document.getElementById('text-menu'), 'the feature cell opened no menu with a selection');
    const forList = await page.evaluate(() => { window.ltFeatureItems = window.__ltFtReal; closeTextMenu(); return window.__ltFtList; });
    expect(JSON.stringify((forList || []).slice().sort()) === JSON.stringify([ids.a, ids.b].sort()), `the feature menu is not for the selection: ${forList}`);
    await page.click(st(ids.b));
    await until(() => document.getElementById('toast')?.textContent.includes(t('ltAnalysisQueued')), '«Анализ» said nothing');
    expect(sent.some(b => JSON.stringify(b.ids) === `[${ids.b}]`), `«Анализ» was not for its row only: ${JSON.stringify(sent)}`);
    expect(await page.evaluate(() => state.multi.size) === 2, 'the status\'s action changed the selection');
    await page.evaluate(() => clearLibSelection());
    // «Анализ» queued already: said
    analyse = 0;
    await page.click(st(ids.b));
    await until(() => document.getElementById('toast')?.textContent.includes(t('ltAnalysisBusy')), '«Анализ» queued already said nothing');
    analyse = 1;
    // a menu left open closes on a click on the status or the feature cell
    // the menu below the row, not over its buttons
    const ctx = (id) => page.evaluate(i => {
      const r = document.querySelector(`#lt-body [data-mid="${i}"]`).getBoundingClientRect();
      openRecordingContextMenu({ clientX: r.left + 30, clientY: r.bottom + 40, preventDefault() {}, stopPropagation() {} }, i);
    }, id);
    await ctx(ids.b);
    await until(() => vxShown('recording-context-menu'), 'the recording menu did not open');
    await page.click(ft(ids.b));
    await until(() => !vxShown('recording-context-menu') && document.getElementById('text-menu'), 'the recording menu stayed open over the feature menu');
    await page.evaluate(() => closeTextMenu());
    await ctx(ids.b);
    await until(() => vxShown('recording-context-menu'), 'the recording menu did not open again');
    await page.click(st(ids.b));
    await until(() => !vxShown('recording-context-menu'), 'the recording menu stayed open after the status\'s action');
    // a recording whose results were deleted: the dialog «Распознать заново» first, «Отмена» queues nothing
    const before = sent.filter(b => b.retry).length;
    await page.click(st(ids.c));
    await until(() => document.querySelector('#recog-dlg button[data-a="no"]'), '«Распознать» of a cleared recording did not open the dialog', 5000);
    await page.click('#recog-dlg button[data-a="no"]');
    await sleep(300);
    expect(sent.filter(b => b.retry).length === before, '«Распознать» of a cleared recording queued it without asking');
    // Tab: the buttons of the current row only
    await page.evaluate(id => { LT.cur = id; ltPaintPick(); document.getElementById('lt-scroll').focus(); }, ids.a);
    const tabs = await page.evaluate(id => {
      const all = [...document.querySelectorAll('#lt-body [data-mid] button')].filter(b => b.tabIndex >= 0);
      return { n: all.length, rows: new Set(all.map(b => b.closest('[data-mid]').dataset.mid)).size, mine: all.every(b => b.closest('[data-mid]').dataset.mid === String(id)) };
    }, ids.a);
    expect(tabs.n > 0 && tabs.rows === 1 && tabs.mine, `Tab stops at the buttons of many rows: ${JSON.stringify(tabs)}`);
    await page.keyboard.press('Tab');
    await until(id => document.activeElement?.closest('[data-mid]')?.dataset.mid === String(id), 'Tab from the table did not reach the current row', 2000, ids.a);
    // the ring inside the button: the cell (overflow hidden) cut the one drawn outside
    await page.focus(ft(ids.a));
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    const ring = await page.evaluate(s => { const e = document.querySelector(s); return e.matches(':focus-visible') ? getComputedStyle(e).outlineOffset : 'no focus'; }, ft(ids.a));
    expect(ring === '-2px', `the ring of the feature cell is drawn outside: ${ring}`);
    // Enter on «Распознать»: the list is read again and drawn, the focus stays in the table and ↓ moves the row
    await page.focus(st(ids.a));
    await page.keyboard.press('Enter');
    await until(() => document.getElementById('toast')?.textContent.includes(t('ltQueuedN').split(':')[0]), '«Распознать» said nothing');
    await sleep(200);
    const where = await page.evaluate(() => [document.activeElement?.tagName, document.activeElement?.id, !!document.activeElement?.closest('#lt-scroll')]);
    expect(where[2], `the focus fell out of the table after «Распознать»: ${where}`);
    const cur0 = await page.evaluate(() => LT.cur);
    // ↑ on the last row (the demo's newest recording was recorded the day before: last by «Дата записи»)
    await page.keyboard.press(await page.evaluate(() => (LT.ids.indexOf(LT.cur) === LT.ids.length - 1 ? 'ArrowUp' : 'ArrowDown')));
    expect(await page.evaluate(() => LT.cur) !== cur0, '↓ after «Распознать» did not move the row');
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.evaluate(async () => {
      if (window.__ltFtReal) window.ltFeatureItems = window.__ltFtReal;
      if (window.__ltOpt) { const sel = document.getElementById('upload-model'); sel.querySelector('option[value="test-model"]')?.remove(); sel.value = sel.options[0]?.value || ''; }
      closeTextMenu();
      hideContextMenu();
      state.multi.clear();
      await loadMeetingsList();
    });
  }
});

// A recording waiting in the queue: its status offers «Параметры» (asked by the user: the language, the model, the
// steps changed while it waits); the dialog of «Распознать заново» saves them for the job, nothing is queued again
await step('library: a recording in the queue gets its settings changed', async () => {
  await page.evaluate(() => { switchAppView('libtable'); ltSave({ view: 'table' }); });
  const id = await page.evaluate(() => {
    const m = state.meetings[state.meetings.length - 1];
    m.status = 'queued';
    renderLibTable();
    return m.id;
  });
  const saved = [], again = [];
  await page.route(`**/api/meetings/${id}`, async r => {
    if (r.request().method() !== 'GET') return r.continue();
    const real = await (await r.fetch()).json();
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...real, status: 'queued', model_name: 'large-v3' }) });
  });
  await page.route(`**/api/meetings/${id}/queued-settings`, r => { saved.push(r.request().postDataJSON()); return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
  await page.route(`**/api/meetings/${id}/reconfigure`, r => { again.push(1); return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
  const st = `#lt-body [data-st-id="${id}"]`;
  try {
    await until(s => document.querySelector(s), 'the status «В очереди» offers no «Параметры»', 5000, st);
    const chip = await page.evaluate(s => { const b = document.querySelector(s); return [b.dataset.stAct, b.querySelector('.lt-st-l').textContent, b.querySelector('.lt-st-a').textContent]; }, st);
    expect(chip.join() === 'settings,В очереди,Параметры', `the chip: ${chip}`);
    // its menu offers the settings, not «Распознать заново» (refused while it waits); being processed, neither
    const menu = await page.evaluate(id => {
      const m = state.meetings.find(x => x.id === id), item = () => document.getElementById('ctx-reconfigure-item');
      const ev = () => new MouseEvent('contextmenu', { clientX: 200, clientY: 200 });
      openRecordingContextMenu(ev(), id);
      const queued = [item().classList.contains('hidden'), document.getElementById('ctx-reconfigure-label').textContent];
      hideContextMenu();
      m.status = 'transcribing'; openRecordingContextMenu(ev(), id);
      const busy = item().classList.contains('hidden');
      hideContextMenu(); m.status = 'queued';
      return { queued, busy };
    }, id);
    expect(menu.queued.join() === 'false,Параметры обработки…' && menu.busy, `the menu: ${JSON.stringify(menu)}`);
    await page.click(st);
    await until(() => document.querySelector('#recog-dlg [data-a="ok"]'), '«Параметры» did not open the dialog', 5000);
    // it starts from what the job waits with, not from the text shown (found in a review)
    const from = await page.evaluate(() => ({ how: rg.how, one: rg.one, model: rg.m.model_name, ens: !!(rg.m.processing || {}).ensemble }));
    expect(from.how === (from.ens ? 'several' : 'one') && (from.ens || from.one === 'large-v3'), `the dialog starts from: ${JSON.stringify(from)}`);
    const dlg = await page.evaluate(() => ({ title: document.getElementById('recog-dlg-title').textContent.trim(), ok: document.querySelector('#recog-dlg [data-a="ok"]').textContent.trim(),
      note: document.querySelector('#recog-dlg .rg-note').textContent }));
    expect(dlg.title === 'Параметры обработки' && dlg.ok === 'Сохранить' && /ждёт в очереди/.test(dlg.note), `the dialog: ${JSON.stringify(dlg)}`);
    await page.selectOption('#recog-dlg [data-rg="language"]', 'en');
    await page.uncheck('#recog-dlg [data-rg="proc"][data-k="summary"]');
    await page.click('#recog-dlg [data-a="ok"]');
    await until(() => !document.getElementById('recog-dlg'), 'the dialog did not close after «Сохранить»');
    await until(() => document.getElementById('toast')?.textContent.includes('Параметры обработки сохранены'), '«Сохранить» said nothing');
    expect(saved.length === 1 && saved[0].language === 'en' && saved[0].processing.summary === false && again.length === 0,
      `the settings sent: ${JSON.stringify(saved)}, queued again: ${again.length}`);
  } finally {
    await page.unroute(`**/api/meetings/${id}`);
    await page.unroute(`**/api/meetings/${id}/queued-settings`);
    await page.unroute(`**/api/meetings/${id}/reconfigure`);
    await page.evaluate(async id => { document.getElementById('recog-dlg')?.remove(); await loadMeetingsList(); }, id);
  }
});

// Import: «＋ Импорт ▾» in the strip on top is a split button; its ▾ is a menu with an icon at each way to add;
// Ctrl+O and files dragged over the window work from any screen, with the veil «Отпустите, чтобы добавить файлы»
await step('import menu and drop veil', async () => {
  await page.evaluate(() => switchAppView('libtable'));
  await sleep(300);
  await page.click('#strip-import-more');
  await sleep(200);
  const rows = await page.$$eval('#imp-menu .imp-menu-row', els => els.map(e => [e.dataset.imp, !!e.querySelector('.imp-menu-ic svg')]));
  expect(rows.map(r => r[0]).join() === 'files,folder,link,all' && rows.every(r => r[1]), `the import menu: ${JSON.stringify(rows)}`);
  expect(/Ctrl\+O/.test(await page.textContent('#imp-menu')), 'the menu does not name Ctrl+O');
  await page.click('#imp-menu [data-imp="link"]');
  await sleep(400);
  expect(await page.isVisible('#modal-import') && await page.evaluate(() => document.activeElement?.id) === 'url-import-input', '«Ссылка» did not open the window at the link');
  await page.evaluate(() => closeModal('import'));
  await sleep(250);
  await gone('#btn-new-recording', 'the old import button of the sidebar is still there');
  await page.evaluate(() => switchAppView('dashboard'));
  await sleep(300);
  await page.keyboard.press('Control+o');
  await sleep(400);
  expect(await page.isVisible('#modal-import'), 'Ctrl+O did not open the import from «Главная»');
  await page.evaluate(() => closeModal('import'));
  await sleep(250);
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'call.mp3', { type: 'audio/mpeg' }));
    document.body.dispatchEvent(new DragEvent('dragenter', { bubbles: true, dataTransfer: dt }));
  });
  await sleep(200);
  expect(await page.isVisible('#drop-overlay') && /Отпустите/.test(await page.textContent('#drop-overlay-title')), 'no veil while files are dragged over «Главная»');
  await page.evaluate(() => hideDropOverlay());
});

// The ▾ menu's items open the one window (no tabs any more): «＋ Импорт» and «Файлы» with the drop zone, «Ссылка» at
// the link field, «Папка» with the folder picker (without it, here in a browser, the path field opens with the cursor in
// it); a second click on ▾ closes its menu; the split button stands as «● Запись ▾» (same height, radius and ▾)
await step('import window modes', async () => {
  await page.evaluate(() => switchAppView('libtable'));
  await sleep(300);
  const vis = (sel) => page.evaluate(s => { const el = document.querySelector(s); return !!el && el.getClientRects().length > 0; }, sel);
  const head = () => page.textContent('#imp-title');
  await page.click('#strip-import');
  await sleep(400);
  expect(await page.isVisible('#modal-import'), '«＋ Импорт» did not open the window');
  expect(await head() === 'Импорт' && await vis('#imp-drop') && await vis('#imp-presets'), '«＋ Импорт» does not show the drop zone and the modes');
  expect(!(await vis('#imp-modes')), 'the tabs of the window are still there');
  await page.evaluate(() => closeModal('import'));
  await sleep(250);
  const own = { files: null, folder: ['#imp-path-row', 'local-path-input'], link: ['#imp-link-row', 'url-import-input'] };
  for (const [mode, field] of Object.entries(own)) {
    await page.click('#strip-import-more');
    await sleep(200);
    await page.click(`#imp-menu [data-imp="${mode}"]`);
    try {
      await until(() => !document.getElementById('modal-import').classList.contains('hidden'), `${mode}: the window did not open`);
      // «Папка»: the path field once the server has said there is no folder picker here
      if (field) await until((id) => document.activeElement?.id === id, `${mode}: the cursor is not in its field`, 5000, field[1]);
      else await sleep(300);
      expect(await head() === 'Импорт' && await vis('#imp-drop'), `${mode}: not the one window («${await head()}»)`);
      for (const row of ['#imp-link-row', '#imp-path-row']) {
        const want = !!field && field[0] === row;
        expect(await vis(row) === want, `${mode}: ${row} is ${want ? 'hidden' : 'shown'}`);
      }
    } finally {
      await page.evaluate(() => closeModal('import'));
      await sleep(250);
    }
  }
  // «Папка…» in the window: the same path field without the Windows picker
  await page.evaluate(() => openImportDialog({}));
  await sleep(300);
  try {
    await page.click('#imp-add-folder');
    await until(() => !document.getElementById('imp-path-row').classList.contains('hidden'), '«Папка…» did not open the path field');
  } finally {
    await page.evaluate(() => closeModal('import'));
    await sleep(250);
  }
  // Ctrl+O: the window
  await page.keyboard.press('Control+o');
  await sleep(400);
  expect(await page.isVisible('#modal-import') && await vis('#imp-drop'), 'Ctrl+O did not open the window');
  await page.evaluate(() => closeModal('import'));
  await sleep(250);
  // a second click on ▾ closes its menu
  await page.click('#strip-import-more');
  await sleep(200);
  expect(await page.isVisible('#imp-menu'), 'the ▾ did not open its menu');
  await page.click('#strip-import-more');
  await sleep(200);
  await gone('#imp-menu', 'a second click on ▾ left its menu open');
  // the split button as «● Запись ▾»
  const box = await page.evaluate(() => {
    const r = (s) => { const b = document.querySelector(s).getBoundingClientRect(); return { top: Math.round(b.top), h: Math.round(b.height), w: Math.round(b.width) }; };
    const rad = (s) => getComputedStyle(document.querySelector(s)).borderTopLeftRadius;
    return { imp: r('.imp-split'), rec: r('.tb-rec-wrap'), impMore: r('#strip-import-more'), recMore: r('#tb-rec-more'), ri: rad('.imp-split'), rr: rad('.tb-rec-wrap') };
  });
  expect(box.imp.h === 32 && box.rec.h === 32 && box.imp.top === box.rec.top, `the split buttons differ: ${JSON.stringify(box)}`);
  expect(box.ri === box.rr && box.impMore.w === box.recMore.w && box.impMore.h === box.recMore.h, `the ▾ parts differ: ${JSON.stringify(box)}`);
});

// «Через минуту: …» goes by itself once a recording is going on (reported by the user: it stayed)
await step('meeting question expires', async () => {
  await page.evaluate(() => switchAppView('dashboard'));
  await sleep(500);
  await page.evaluate(() => hmShowAsk({ key: 'x', title: 'Синк', s: new Date(Date.now() + 60e3), e: new Date(Date.now() + 3600e3) }));
  expect(await page.isVisible('#hm-ask'), 'the question did not show');
  await page.evaluate(() => { window._realIsRecording = isRecording; window.isRecording = () => true; updateRecordButtonState(); });
  await gone('#hm-ask', 'the question stays while recording');
  await page.evaluate(() => { window.isRecording = window._realIsRecording; updateRecordButtonState(); });
});

// Главная opens with its widgets rising once: the fresh numbers drawn a moment later do not start the rise
// over (reported by the user: every card jerked twice)
await step('dashboard rises once', async () => {
  await page.evaluate(() => switchAppView('home'));
  await sleep(400);
  const dips = await page.evaluate(() => new Promise(done => {
    switchAppView('dashboard');
    setTimeout(() => renderDashboard(), 150);  // as the fresh numbers do
    const seen = [];
    const t0 = performance.now();
    (function look() {
      const w = document.querySelector('#db-grid > .db-w');
      if (w) seen.push(Number(getComputedStyle(w).opacity));
      if (performance.now() - t0 < 900) requestAnimationFrame(look); else done(seen);
    })();
  }));
  let top = 0, dip = 0;
  for (const o of dips) { top = Math.max(top, o); dip = Math.max(dip, top - o); }
  expect(dip < 0.2, `a widget faded out again while rising (by ${dip.toFixed(2)})`);
});

// Captions wait for the switch as a recording starts unless asked for, and never by themselves with «Не мешать
// на встречах» (asked by the user: they loaded a model during a meeting)
// Live captions in the look of the transcript's «Чат» (stage 5): a bubble for each line, the face and the name
// once for a run of one speaker, the last line with text lit; the phrase not shown yet adds no bubble
await step('live captions as a chat', async () => {
  const rows = await page.evaluate(() => {
    switchAppView('studio');
    // «Текст по ходу речи» off (on by default): the phrase still being spoken waits as a pending bubble
    const draftBox = document.getElementById('live-draft-toggle');
    const draftWas = draftBox.checked;
    draftBox.checked = false;
    [[1, 'Начнём с плана.', 'Мария'], [2, 'Я посмотрю сроки.', 'Анна'], [3, 'И проверю оценку.', 'Анна']]
      .forEach(([id, text, who]) => liveCap.lines.set(id, { id, text, who, lang: 'ru', translation: '' }));
    liveCap.partial = 'ещё говорит';
    syncStudioCaptions();
    const out = [...document.querySelectorAll('#studio-cap-rows > .cap-row')].map(e => ({ cls: e.className, bub: !!e.querySelector('.cap-bub') }));
    liveCap.lines.clear();
    liveCap.partial = '';
    capReset();
    draftBox.checked = draftWas;
    return out;
  });
  expect(rows.length === 4 && rows.every(r => r.bub), `the lines are not bubbles: ${JSON.stringify(rows)}`);
  expect(!/cap-cont/.test(rows[1].cls) && /cap-cont/.test(rows[2].cls), 'the face and the name are not once per run');
  expect(/cap-now/.test(rows[2].cls) && /cap-pending/.test(rows[3].cls) && !/cap-now/.test(rows[3].cls), `the last line is not lit: ${rows.map(r => r.cls).join(' | ')}`);
  await page.evaluate(() => switchAppView('library'));
});

// «Текст по ходу речи» (asked by the user: the phrase being spoken flickered, jumped and changed size as it was
// replaced each second): the words it keeps stay the same nodes, the new ones come one by one, the bubble never
// shrinks, the draft becomes the final line in place, and a draft has the metrics of a final line
await step('live draft grows word by word without jumps', async () => {
  // the studio fills the languages and reads the saved choices as it opens: a language set before that was undone
  // in the middle of the phrase (the view went from «Под фразой» to the original only, and the held size with it)
  await page.evaluate(() => switchAppView('studio'));
  for (let i = 0; i < 50 && !(await page.evaluate(() => [...document.getElementById('live-translate-select').options].some(o => o.value === 'en'))); i++) await sleep(100);
  await sleep(300);
  const run = () => page.evaluate(async () => {
    const box = (id) => document.getElementById(id);
    const was = { draft: box('live-draft-toggle').checked, tr: box('live-draft-tr-toggle').checked, lang: box('live-translate-select').value, view: studio.view };
    box('live-draft-toggle').checked = true;
    box('live-draft-tr-toggle').checked = true;
    const hasEn = [...box('live-translate-select').options].some(o => o.value === 'en');
    if (hasEn) box('live-translate-select').value = 'en';
    studio.view = 'under';
    liveCap.lines.clear();
    capReset();
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const rowEl = () => document.querySelector('#studio-cap-rows > .cap-row');
    const view = () => document.getElementById('studio-cap-rows').className.replace(' cap-has-who', '');
    const metrics = (el) => { const cs = getComputedStyle(el); return [cs.fontSize, cs.lineHeight, cs.fontWeight, cs.fontStyle].join(' '); };
    const steps = [['Сегодня мы', 'Today we'], ['Сегодня мы обсудим', 'Today we will discuss'], ['Сегодня мы обсуждаем план', 'Today we discuss the plan']];
    const out = { firstAfterSet: [], sizes: [], same: true, row: true, text: [], tr: [] };
    let first = null, row = null, draftMetrics = '', trFirst = null;
    for (const [text, tr] of steps) {
      liveCap.partial = text;
      liveCap.partialTranslation = tr;
      syncStudioCaptions();
      out.firstAfterSet.push(rowEl().querySelectorAll('.cap-orig .cap-w').length);
      for (let i = 0; i < 40 && rowEl().querySelector('.cap-orig').textContent.trim() !== text; i++) {
        await wait(50);
        const r = rowEl().querySelector('.cap-bub').getBoundingClientRect();
        out.sizes.push([r.width, r.height, view()]);
      }
      const el = rowEl();
      const r = el.querySelector('.cap-bub').getBoundingClientRect();
      out.sizes.push([r.width, r.height, view()]);
      const w0 = el.querySelector('.cap-orig .cap-w');
      first = first || w0;
      out.same = out.same && w0 === first;
      row = row || el;
      out.row = out.row && el === row;
      if (hasEn) { const t0 = el.querySelector('.cap-tr .cap-w'); trFirst = trFirst || t0; out.same = out.same && t0 === trFirst; }
      out.text.push(el.querySelector('.cap-orig').textContent.trim());
      draftMetrics = metrics(el.querySelector('.cap-o'));
    }
    // final: the line comes and the phrase ends
    liveCap.lines.set(1, { id: 1, text: 'Сегодня мы обсуждаем план.', lang: 'ru', translation: hasEn ? 'Today we discuss the plan.' : '' });
    liveCap.partial = '';
    liveCap.partialTranslation = '';
    syncStudioCaptions();
    const fin = rowEl();
    const r = fin.querySelector('.cap-bub').getBoundingClientRect();
    out.sizes.push([r.width, r.height, view()]);
    out.finalSame = fin === row && document.querySelectorAll('#studio-cap-rows > .cap-row').length === 1 && !fin.classList.contains('cap-draft');
    out.finalFirst = fin.querySelector('.cap-orig .cap-w') === first;
    out.finalText = fin.querySelector('.cap-orig').textContent.trim();
    out.metrics = [draftMetrics, metrics(fin.querySelector('.cap-o'))];
    // with motion reduced the words come at once (the stable start still kept)
    liveCap.lines.clear();
    capReset();
    liveCap.partial = 'Один два три четыре';
    syncStudioCaptions();
    out.calm = rowEl().querySelectorAll('.cap-orig .cap-w').length;
    liveCap.partial = '';
    capReset();
    box('live-draft-toggle').checked = was.draft;
    box('live-draft-tr-toggle').checked = was.tr;
    box('live-translate-select').value = was.lang;
    studio.view = was.view;
    return out;
  });
  const out = await run();
  expect(JSON.stringify(out.firstAfterSet) === '[1,3,4]', `the new words did not come one by one: ${JSON.stringify(out.firstAfterSet)}`);
  expect(out.text.join('|') === 'Сегодня мы|Сегодня мы обсудим|Сегодня мы обсуждаем план', `the draft text: ${out.text.join('|')}`);
  expect(out.same && out.row, 'the words kept by an update are new nodes, or the draft row was replaced');
  expect(out.finalSame && out.finalFirst && out.finalText === 'Сегодня мы обсуждаем план.', `the final line is not the draft in place: ${JSON.stringify(out)}`);
  // a change of the view lets the held size go by design (capReleaseSizes): it is not expected here
  expect(out.sizes.every(s => s[2] === out.sizes[0][2]), `the view changed during the phrase: ${JSON.stringify(out.sizes)}`);
  const shrunk = out.sizes.findIndex((s, i) => i && (s[0] < out.sizes[i - 1][0] - 0.5 || s[1] < out.sizes[i - 1][1] - 0.5));
  expect(shrunk < 0, `the bubble shrank: ${JSON.stringify(out.sizes)}`);
  expect(out.metrics[0] === out.metrics[1], `a draft and a final line differ in size: ${out.metrics.join(' / ')}`);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    const calm = await run();
    expect(calm.calm === 4 && JSON.stringify(calm.firstAfterSet) === '[2,3,4]', `with motion reduced the words still wait: ${JSON.stringify(calm)}`);
  } finally { await page.emulateMedia({ reducedMotion: null }); }
  await page.evaluate(() => { liveCap.lines.clear(); capReset(); syncStudioCaptions(); switchAppView('library'); });
});

// Two hours of captions: the page keeps the last 300 lines (found in review: thousands, all sorted at each
// update), the document shows 150, the text let go stays for «Спросить» of a restarted session
await step('captions keep the last lines', async () => {
  const got = await page.evaluate(() => {
    liveCap.lines.clear();
    capReset();
    for (let id = 1; id <= 420; id++) liveCap.lines.set(id, { id, text: `Строка ${id}`, lang: 'ru', translation: '', at: id });
    syncStudioCaptions();
    const out = { kept: liveCap.lines.size, first: Math.min(...liveCap.lines.keys()), rows: document.querySelectorAll('#studio-cap-rows > .cap-row').length,
      gone: (liveCap.gone || []).length, goneFirst: ((liveCap.gone || [])[0] || {}).text };
    liveCap.lines.clear();
    liveCap.gone = [];
    capReset();
    syncStudioCaptions();
    return out;
  });
  expect(got.kept === 300 && got.first === 121 && got.rows === 150, `the lines kept: ${JSON.stringify(got)}`);
  expect(got.gone === 120 && got.goneFirst === 'Строка 1', `the text let go is lost: ${JSON.stringify(got)}`);
});

// An hour of captions: more lines than the document shows. The rows stay in order as lines come (found by the
// user: the lines let go above were drawn again at the bottom, the text jumped up and down), and «К новым репликам»
// brings the end into view and follows the next lines (it scrolled smoothly, and its first step read as reading above)
await step('captions: past the rows shown, the order holds and «К новым» follows', async () => {
  await page.evaluate(() => switchAppView('studio'));
  const got = await page.evaluate(async () => {
    const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    liveCap.lines.clear();
    capReset();
    capView.instant = true;
    const add = id => liveCap.lines.set(id, { id, text: `Line ${id} with a few words`, lang: 'en', translation: `Строка ${id}`, at: id });
    for (let id = 1; id <= 200; id++) add(id);
    syncStudioCaptions();
    for (let id = 201; id <= 205; id++) { add(id); syncStudioCaptions(); await frame(); }
    const ids = [...document.querySelectorAll('#studio-cap-rows > .cap-row')].map(x => +x.querySelector('.cap-orig').textContent.match(/\d+/)[0]);
    const ordered = ids.every((v, i) => !i || v === ids[i - 1] + 1);
    const box = document.getElementById('studio-captions');
    box.dispatchEvent(new WheelEvent('wheel', { deltaY: -400 }));
    box.scrollTop = 0;
    await frame();
    add(206); syncStudioCaptions(); await frame();
    const shown = !document.getElementById('studio-cap-jump').classList.contains('hidden');
    capJumpToNew();
    await frame();
    for (let id = 207; id <= 209; id++) { add(id); syncStudioCaptions(); await frame(); }
    const gap = box.scrollHeight - box.scrollTop - box.clientHeight;
    const out = { n: ids.length, first: ids[0], last: ids[ids.length - 1], ordered, shown, stick: capView.stick, gap: Math.round(gap),
      hidden: document.getElementById('studio-cap-jump').classList.contains('hidden') };
    capView.instant = false;
    liveCap.lines.clear();
    capReset();
    syncStudioCaptions();
    return out;
  });
  await page.evaluate(() => switchAppView('library'));
  expect(got.n === 150 && got.first === 56 && got.last === 205 && got.ordered, `the rows shown are the last ones, in order: ${JSON.stringify(got)}`);
  expect(got.shown && got.stick && got.gap < 2 && got.hidden, `«К новым» reaches the end and follows it: ${JSON.stringify(got)}`);
});

await step('captions do not start by themselves', async () => {
  // «Не мешать на встречах» holds them on a meeting only: a voice note recorded by hand starts with them
  const held = await page.evaluate(() => [
    captionsHeldAtStart({}, false),
    captionsHeldAtStart({ live_captions_auto: 'true', analysis_after_meetings: 'true' }, true),
    captionsHeldAtStart({ live_captions_auto: 'true', analysis_after_meetings: 'true' }, false),
    captionsHeldAtStart({ live_captions_auto: 'true', analysis_after_meetings: 'false' }, true),
    captionsHeldAtStart({ live_captions_auto: 'false', analysis_after_meetings: 'false' }, false),
  ]);
  expect(JSON.stringify(held) === '[true,true,false,false,true]', `the captions rule: ${held}`);
  await page.evaluate(() => openModal('settings', 'recording'));
  // the form is filled from the server (settings.js fillSystemInfo): read once it has been
  await until(() => !!(state.system && state.system.settings), 'the settings did not load', 8000);
  expect(!(await page.isChecked('#set-live-captions-auto')), 'captions are on by default');
  await page.evaluate(() => closeModal('settings'));
});

// The studio's row (asked by the user: the tabs and the captions' choices were two rows of the same buttons): the
// tabs and four chips of one height on one centre line; «Субтитры» switches, the language comes from a menu, the
// models and the gear open their popovers, Esc and a second click close them
await step('studio captions row', async () => {
  await page.evaluate(() => switchAppView('studio'));
  await sleep(600);  // the studio reads the saved choices of the captions as it opens
  await page.evaluate(() => {
    document.getElementById('live-captions-toggle').checked = false;
    document.getElementById('live-translate-select').value = '';
    studioConfigure();
  });
  await sleep(300);
  const boxes = await page.evaluate(() => ['st-cap-pill', 'st-tr-pill', 'st-models-pill', 'st-cap-more-btn'].map(id => {
    const r = document.getElementById(id).getBoundingClientRect();
    return [Math.round(r.height), Math.round(r.top + r.height / 2)];
  }));
  expect(boxes.every(b => b[0] === boxes[0][0] && Math.abs(b[1] - boxes[0][1]) <= 1), `the chips are not in line: ${JSON.stringify(boxes)}`);
  expect(await page.evaluate(() => document.querySelectorAll('#st-tab-text, #st-tab-notes, #st-tab-ask').length === 3
    && !document.querySelector('.st-cap-bar:not(.st-focus-bar)')), 'the tabs are missing or the old row of the captions is back');
  await page.click('#st-cap-pill');
  expect(await page.evaluate(() => document.getElementById('live-captions-toggle').checked
    && document.getElementById('st-cap-pill').getAttribute('aria-checked') === 'true'), '«Субтитры» did not turn the captions on');
  await page.click('#st-tr-pill');
  let item = -1;
  for (let i = 0; i < 20 && item < 0; i++) {
    await sleep(100);
    item = await page.evaluate(() => [...document.querySelectorAll('#text-menu button[data-i]')]
      .findIndex(b => b.textContent.trim() === langName('en')));
  }
  expect(item >= 0, 'the language menu did not open');
  expect(await page.evaluate(() => document.querySelector('#text-menu button[data-i]').textContent.trim() === t('liveNoTranslation')),
    '«Без перевода» is not first');
  await page.evaluate((i) => document.querySelectorAll('#text-menu button[data-i]')[i].click(), item);
  await sleep(200);
  expect(await page.evaluate(() => document.getElementById('live-translate-select').value === 'en'
    && document.getElementById('st-tr-pill-label').textContent === langName('en')), 'the language was not chosen');
  await page.click('#st-models-pill');
  await sleep(200);
  expect(await page.isVisible('#st-models-pop') && await page.isVisible('#studio-cap-model') && await page.isVisible('#studio-tr-model'),
    'the models popover did not open with its lists');
  await page.click('#st-models-pill');
  await sleep(200);
  await gone('#st-models-pop', 'a second click did not close the models popover');
  await page.click('#st-cap-more-btn');
  await sleep(200);
  expect(await page.isVisible('#studio-speech') && await page.isVisible('#live-draft-toggle'), 'the gear did not open its settings');
  await page.keyboard.press('Escape');
  await sleep(200);
  await gone('#st-cap-more', 'Esc did not close the gear');
  await page.evaluate(() => {
    document.getElementById('live-captions-toggle').checked = false;
    studioToggleCaptions(false);
    document.getElementById('live-translate-select').value = '';
    studioConfigure();
    switchAppView('library');
  });
});

// The studio's choices stay (asked by the user): «Субтитры», the language, «Качество / Скорость» and the models of the
// popover are settings on the server, chosen before a recording too; a reload on an empty localStorage (another
// port) shows them again, and Settings shows the same values
await step('studio choices kept', async () => {
  await page.route('**/api/live/models', r => r.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ installed: ['qwen3:8b', 'gemma4:e2b'], quality: 'qwen3:8b', fast: 'gemma4:e2b', auto: { quality: 'qwen3:8b', fast: 'gemma4:e2b' } }) }));
  const parakeet = () => { state.onnxInstalled = ['parakeet-v3']; };  // no model is downloaded in the test data
  await page.evaluate(() => switchAppView('studio'));
  await sleep(600);
  await page.evaluate(parakeet);
  // the studio fills the languages and reads the saved choices as it opens: setting the language before that is done
  // was undone by it (CI: the translation model list stayed hidden)
  for (let i = 0; i < 50 && !(await page.evaluate(() => [...document.getElementById('live-translate-select').options].some(o => o.value === 'en'))); i++) await sleep(100);
  await sleep(300);
  if (!(await page.evaluate(() => document.getElementById('live-captions-toggle').checked))) await page.click('#st-cap-pill');
  await page.evaluate(() => {
    document.getElementById('live-translate-select').value = 'en';
    studioConfigure();
    studioSetSpeed('fast');
    studioTranslateModelsChanged();
  });
  const openModels = async () => {
    if ((await hid('#st-models-pop'))) await page.click('#st-models-pill');
    await sleep(200);
  };
  await openModels();
  let ready = false;
  for (let i = 0; i < 30 && !ready; i++) {
    await sleep(100);
    ready = await page.evaluate(() => [...document.getElementById('studio-tr-model').options].some(o => o.value === 'gemma4:e2b'));
  }
  expect(ready, 'the translation models are not listed');
  expect(await page.evaluate(() => !document.getElementById('studio-cap-model').disabled && !document.getElementById('studio-tr-model').disabled),
    'the model lists are locked before a recording');
  // the popover is opened right before each choice: a re-render of the studio may close it in between (CI timed
  // out «waiting for element to be visible» here)
  const choose = async (sel, value) => {
    for (let i = 0; i < 3; i++) {
      // the status poll refills the installed models from the server, which has none: put Parakeet back and draw the
      // lists at once (it was drawn only at the next tick, after the choice timed out)
      await page.evaluate(() => { state.onnxInstalled = ['parakeet-v3']; if (typeof renderStudioCapBar === 'function') renderStudioCapBar(); });
      await page.evaluate(() => {  // the translation language as the step set it: its model list shows only with one
        const sel = document.getElementById('live-translate-select');
        if (sel.value !== 'en') { sel.value = 'en'; studioConfigure(); }
      });
      await openModels();
      try { await page.selectOption(sel, value, { timeout: 2500 }); return; } catch (e) { if (i === 2) throw e; }
    }
  };
  await choose('#studio-cap-model', 'parakeet-v3');
  await choose('#studio-tr-model', 'gemma4:e2b');
  const keys = ['live_captions_auto', 'live_translate_to', 'live_speed', 'live_whisper_model', 'live_translate_model_fast', 'live_translate_model_quality'];
  const want = JSON.stringify(['true', 'en', 'fast', 'parakeet-v3', 'gemma4:e2b', '']);
  let saved = '';
  for (let i = 0; i < 30 && saved !== want; i++) {
    await sleep(100);
    saved = await page.evaluate((k) => fetch('/api/system').then(r => r.json()).then(d => JSON.stringify(k.map(x => d.settings[x] ?? null))), keys);
  }
  expect(saved === want, `the choices were not saved: ${saved}`);

  await page.evaluate(() => localStorage.clear());  // a launch on another port
  await page.reload();
  for (let i = 0; i < 30 && !(await page.evaluate(() => !!document.getElementById('first-run-wizard'))); i++) await sleep(100);
  await page.evaluate(() => { document.getElementById('first-run-wizard')?.remove(); switchAppView('studio'); });
  let shown = null;
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    shown = await page.evaluate(() => ({ on: document.getElementById('live-captions-toggle').checked,
      pill: document.getElementById('st-cap-pill').getAttribute('aria-checked'),
      lang: document.getElementById('live-translate-select').value, speed: studio.speed,
      fast: document.getElementById('studio-speed-fast').classList.contains('tk-on') }));
    if (shown.on && shown.lang === 'en' && shown.fast) break;
  }
  expect(shown.on && shown.pill === 'true' && shown.lang === 'en' && shown.speed === 'fast' && shown.fast,
    `the studio did not show the saved choices after a reload: ${JSON.stringify(shown)}`);
  await openModels();
  let models = null;
  for (let i = 0; i < 30; i++) {
    await sleep(100);
    models = await page.evaluate(() => {
      state.onnxInstalled = ['parakeet-v3'];
      renderStudioCapBar();
      return [document.getElementById('studio-cap-model').value, document.getElementById('studio-tr-model').value];
    });
    if (models[0] === 'parakeet-v3' && models[1] === 'gemma4:e2b') break;
  }
  expect(models[0] === 'parakeet-v3' && models[1] === 'gemma4:e2b', `the models were not kept: ${models}`);
  if (process.env.PERSIST_SHOT) await page.locator('#st-models-pop').screenshot({ path: process.env.PERSIST_SHOT });
  await page.evaluate(() => closeStudioModelsPop());

  await page.evaluate(() => openModal('settings', 'recording'));
  // the studio's choices reach the form of Settings once saved (studio.js): waited for, not a fixed pause
  await until(() => {
    state.onnxInstalled = ['parakeet-v3'];
    renderLiveModelSelect();
    return document.getElementById('set-live-captions-auto').checked && document.getElementById('set-live-model').value === 'parakeet-v3';
  }, 'Settings did not take the choices', 5000).catch(() => {});  // the expect below says what it shows
  const inSettings = await page.evaluate(() => {
    state.onnxInstalled = ['parakeet-v3'];
    renderLiveModelSelect();
    return [document.getElementById('set-live-captions-auto').checked, document.getElementById('set-live-model').value];
  });
  expect(inSettings[0] === true && inSettings[1] === 'parakeet-v3', `Settings shows other values: ${inSettings}`);
  // Settings → the studio: the switch turned off there is off in the studio
  await page.evaluate(() => document.getElementById('set-live-captions-auto').click());  // the row may be folded
  let off = false;
  for (let i = 0; i < 30 && !off; i++) { await sleep(100); off = await page.evaluate(() => !document.getElementById('live-captions-toggle').checked); }
  expect(off, 'the switch of Settings did not reach the studio');
  await page.evaluate(() => closeModal('settings'));
  await page.evaluate(() => {
    studioSetModels({ caption_model: 'auto', translate_model: '' });
    document.getElementById('live-translate-select').value = '';
    studioConfigure();
    studioSetSpeed('quality');
    switchAppView('library');
  });
  await sleep(500);
  await page.unroute('**/api/live/models');
});

// The caption models not downloaded (asked by the user): the lists offer every model that fits the computer, the ones
// not downloaded in their own group with the size; choosing one asks, downloads (Ollama's pull) with its percent in the
// row, and the mode takes it when it is there; «Отмена» leaves the choice as it was. The mode's model missing: the line
// of the popover names it for «Быстро», the chip has an orange «!», a callout under it until ✕, its «Скачать» downloads
await step('caption models not downloaded', async () => {
  const FAST = 'hf.co/tencent/Hy-MT3-1.8B-GGUF:Q4_K_M';
  const BIG = 'hf.co/tencent/Hy-MT3-7B-GGUF:Q4_K_M';
  const fake = { installed: [BIG], pulls: [], progress: 0, done: false };
  await page.route('**/api/live/models', r => r.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ installed: fake.installed, quality: BIG, fast: fake.installed.includes('hy-mt3-1.8b') ? 'hy-mt3-1.8b' : BIG,
      auto: { quality: BIG, fast: fake.installed.includes('hy-mt3-1.8b') ? 'hy-mt3-1.8b' : BIG } }) }));
  await page.route('**/api/ollama/pull', r => { fake.pulls.push(JSON.parse(r.request().postData() || '{}').model); fake.progress = 1;
    return r.fulfill({ status: 200, contentType: 'application/json', body: '{"active": true}' }); });
  await page.route('**/api/ollama/status', async r => {
    const res = await r.fetch();
    const d = await res.json().catch(() => ({}));
    d.installed = true;
    d.pull_state = fake.done ? { active: false, model: FAST, progress: 100, logs: [] }
      : { active: fake.progress > 0, model: FAST, progress: fake.progress, logs: [] };
    // the fast model downloaded only when this step says so: the Ollama of a PC that has it gave «installed» (found on a PC)
    d.translate_catalog = (d.translate_catalog || []).map(m => m.id !== FAST ? m
      : fake.done ? { ...m, installed: true, installed_as: 'hy-mt3-1.8b' } : { ...m, installed: false, installed_as: '' });
    await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(d) });
  });
  // a settings read replaces state.system: Ollama stays «installed» in it too, or «Скачать» asks to install it
  await page.route('**/api/system', async r => {
    const res = await r.fetch();
    const d = await res.json().catch(() => ({}));
    if (d.ollama) d.ollama.installed = true;
    if (d.ollama?.translate_catalog) d.ollama.translate_catalog = d.ollama.translate_catalog.map(m => m.id !== FAST ? m
      : fake.done ? { ...m, installed: true, installed_as: 'hy-mt3-1.8b' } : { ...m, installed: false, installed_as: '' });
    await r.fulfill({ status: res.status(), contentType: 'application/json', body: JSON.stringify(d) });
  });
  try {
    await page.evaluate((fast) => {
      state.system.ollama.installed = true;  // no question about installing Ollama
      // the catalog read before the routes above: the fast model is not downloaded in it either
      for (const o of [state.lastOllama, state.system.ollama]) {
        if (o?.translate_catalog) o.translate_catalog = o.translate_catalog.map(m => m.id !== fast ? m : { ...m, installed: false, installed_as: '' });
      }
      saveUiSetting('live_translate_model_fast', '');
      switchAppView('studio');
    }, FAST);
    await sleep(600);
    await page.evaluate(() => {
      document.getElementById('live-translate-select').value = 'en';
      studioConfigure();
      studioSetSpeed('fast');
      studioNeedSeen.dismissed = {};
      studioTranslateModelsChanged();
    });
    // the callout, the chip's mark and its tooltip as they settle: the list of the models (routed above) may answer after
    // the first drawing, which used the one read before (failed once on CI: the mark read in between)
    const hintNow = () => page.evaluate(() => [document.getElementById('st-need-hint-text').textContent,
      !document.getElementById('st-models-need').classList.contains('hidden'), document.getElementById('st-models-pill').title,
      !document.getElementById('st-need-hint').classList.contains('hidden')]);
    await until(() => !document.getElementById('st-need-hint').classList.contains('hidden')
      && !document.getElementById('st-models-need').classList.contains('hidden')
      && document.getElementById('st-models-pill').title.includes('Hy-MT3 1.8B'), 'the callout of the missing model is not shown')
      .catch(async e => { throw new Error(`${e.message}: ${await hintNow()}`); });
    const hint = await hintNow();
    expect(hint[0].includes('Hy-MT3 1.8B') && hint[1] && hint[2].includes('Hy-MT3 1.8B') && hint[3], `the callout or the chip's mark is wrong: ${hint}`);
    await page.click('#st-need-hint .tb-rec-hint-x');
    await gone('#st-need-hint', '✕ did not hide the callout');
    expect(await page.isVisible('#st-models-need'), 'the mark went with the callout');

    await page.click('#st-models-pill');
    await until(() => [...document.getElementById('studio-tr-model').options].some(o => o.value === `dl:${'hf.co/tencent/Hy-MT3-1.8B-GGUF:Q4_K_M'}`),
      'the translation list does not offer the 1.8B not downloaded');
    const listed = await page.evaluate((id) => {
      const o = [...document.getElementById('studio-tr-model').options].find(x => x.value === `dl:${id}`);
      return [o.textContent, o.parentElement.label, document.getElementById('st-tr-offer-text').textContent,
        !document.getElementById('st-tr-offer').classList.contains('hidden'), t('capDlGroup'), t('studioSpeedFast')];
    }, FAST);
    expect(listed[0].includes('Hy-MT3 1.8B') && /1[,.]3/.test(listed[0]) && listed[1] === listed[4], `the 1.8B is listed without its size or group: ${listed}`);
    expect(listed[3] && listed[2].includes(listed[5]) && listed[2].includes('Hy-MT3 1.8B'), `the offer line does not name the model of «Быстро»: ${listed}`);

    // cancelled: the choice stays, nothing is downloaded
    await page.selectOption('#studio-tr-model', `dl:${FAST}`);
    await until(() => !!document.querySelector('.vx-dlg-foot button[data-a="yes"]'), 'choosing a model not downloaded asked nothing');
    const ask = await page.evaluate(() => [document.querySelector('.vx-dlg').textContent, t('studioSpeedFast')]);
    expect(ask[0].includes('Hy-MT3 1.8B') && ask[0].includes(ask[1]), `the question does not name the model and the mode: ${ask[0]}`);
    await page.click('.vx-dlg-foot button[data-a="no"]');
    await until(() => document.getElementById('studio-tr-model').value === '', 'cancel did not restore the choice');
    expect(fake.pulls.length === 0, 'cancel started a download');

    // confirmed: the pull, the percent in the row, then the mode takes the model
    if ((await hid('#st-models-pop'))) await page.click('#st-models-pill');
    await page.selectOption('#studio-tr-model', `dl:${FAST}`);
    await until(() => !!document.querySelector('.vx-dlg-foot button[data-a="yes"]'), 'the question did not come again');
    await page.click('.vx-dlg-foot button[data-a="yes"]');
    for (let i = 0; i < 80 && !fake.pulls.length; i++) await sleep(100);
    expect(fake.pulls[0] === FAST, `the pull was not asked for the 1.8B: ${fake.pulls}`);
    // a status read older than the download (the settings' /api/system) says «not downloading» for a moment: the
    // choice waits for the download, it is not dropped (it was: the model would never have become the mode's)
    await until(() => capDl.pending.length === 1, 'the chosen download is not followed');
    const kept = await page.evaluate(() => {
      updateOllamaUI({ ...(state.system.ollama || {}), pull_state: { active: false, progress: 0, logs: [] } });
      capDlTick();
      return capDl.pending.map(p => p.key).join();
    });
    expect(kept === 'live_translate_model_fast', `a stale status read dropped the chosen download: «${kept}»`);
    fake.progress = 37;
    let row = null;
    for (let i = 0; i < 50 && !(row && row[0] === '37%' && row[1] === `dl:${FAST}`); i++) {
      await sleep(150);
      // the popover may be closed by a redraw of the studio meanwhile: the row is read with it open
      row = await page.evaluate(() => {
        if (document.getElementById('st-models-pop').classList.contains('hidden')) toggleStudioModelsPop();
        return [document.getElementById('st-tr-model-state').textContent, document.getElementById('studio-tr-model').value,
          JSON.stringify(capDl.pending.map(p => [p.key, p.id, p.pct])), JSON.stringify(state.ollamaPullState || {})];
      });
    }
    expect(row[0] === '37%' && row[1] === `dl:${FAST}`, `the row does not show the download: ${row}`);
    const slots = await page.evaluate(() => ['st-cap-model-gb', 'st-tr-model-gb', 'st-tr-offer-gb'].map(id => {
      const r = document.getElementById(id).getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)]; }));
    expect(slots.every(s => s[0] === slots[0][0] && s[1] === slots[0][1]), `the size slots moved: ${JSON.stringify(slots)}`);
    if (shots) await page.locator('#st-models-pop').screenshot({ path: `${shots}/capmodels-download.png` });
    fake.installed = [BIG, 'hy-mt3-1.8b'];
    fake.done = true;
    let saved = '';
    for (let i = 0; i < 60 && saved !== 'hy-mt3-1.8b'; i++) {
      await sleep(150);
      saved = await page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => d.settings.live_translate_model_fast || ''));
    }
    expect(saved === 'hy-mt3-1.8b', `the downloaded model did not become the choice of «Быстро»: «${saved}»`);

    // the callout's «Скачать» downloads the mode's model
    fake.installed = [BIG];
    fake.done = false;
    fake.progress = 0;
    await page.evaluate((fast) => {
      closeStudioModelsPop(); state.system.ollama.installed = true; saveUiSetting('live_translate_model_fast', '');
      for (const o of [state.lastOllama, state.system.ollama]) {  // the catalog read while it was downloaded
        if (o?.translate_catalog) o.translate_catalog = o.translate_catalog.map(m => m.id !== fast ? m : { ...m, installed: false, installed_as: '' });
      }
      studioNeedSeen.dismissed = {}; studioTranslateModelsChanged();
    }, FAST);
    await until(() => !document.getElementById('st-need-hint').classList.contains('hidden'), 'the callout did not come back');
    await page.click('#st-need-hint .st-attn-btn');
    for (let i = 0; i < 80 && fake.pulls.length < 2; i++) await sleep(100);
    expect(fake.pulls.length === 2 && fake.pulls[1] === FAST, `the callout's «Скачать» did not download: ${fake.pulls}`);
    await gone('#st-need-hint', 'the callout stays after «Скачать»');
    fake.done = true;
    await sleep(1500);
  } finally {
    await page.unroute('**/api/ollama/pull');
    await page.unroute('**/api/ollama/status');
    await page.unroute('**/api/live/models');
    await page.unroute('**/api/system');
    await page.evaluate(() => {
      closeStudioModelsPop();
      saveUiSetting('live_translate_model_fast', '');
      document.getElementById('live-translate-select').value = '';
      studioConfigure();
      studioSetSpeed('quality');
      studioTranslateModelsChanged();
      switchAppView('library');
    });
    await sleep(300);
  }
});

// An online meeting of the calendar is recorded only once its call holds the microphone (reported by the user: the
// computer woke from sleep at the time of a meeting nobody joined and the recording started by the clock)
await step('an online meeting waits for its call', async () => {
  const mic = { app: null };
  await page.route('**/api/calls/status', r => r.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ supported: true, active: false, running: true, meeting_app: mic.app, mic_now: mic.app ? ['ms-teams.exe'] : [] }) }));
  await page.evaluate(() => {
    window.__hmSaved = { start: shellRecordStart, stop: shellRecordStop, rec: isRecording, load: hmLoadEvents, st: hmMeetingState,
      note: autoRecordNotice, events: home.events, started: new Set(home.started), warned: new Set(home.warned) };
    window.__hmRec = { starts: 0, on: false };  // starts: the starts and the stops asked for
    shellRecordStart = async () => { window.__hmRec.starts++; window.__hmRec.on = true; return true; };
    shellRecordStop = async () => { window.__hmRec.starts++; window.__hmRec.on = false; };
    isRecording = () => window.__hmRec.on;
    hmLoadEvents = async () => {};
    hmMeetingState = () => 'on';
    autoRecordNotice = () => {};
    const now = Date.now();
    home.events = [{ key: 'scenario|call', title: 'Планёрка', online: true, attendees: [], s: new Date(now - 30e3), e: new Date(now + 30 * 60e3) }];
    hmAutoRec = null; hmJoin = null; hmCallWatch = null;
  });
  try {
    const idle = await page.evaluate(async () => { await hmJoinTick(); await hmAutoTick(); await hmJoinTick(); return [window.__hmRec.starts, hmCallWatch]; });
    expect(idle[0] === 0 && idle[1] === true, `the meeting was recorded by the clock without a call: ${idle}`);
    mic.app = 'teams';
    const first = await page.evaluate(async () => { await hmJoinTick(); return [window.__hmRec.starts, !!hmJoin]; });
    expect(first[0] === 0 && first[1], `a moment of the microphone started the recording: ${first}`);
    const joined = await page.evaluate(async () => {
      hmJoin.since -= 9e3;
      await hmJoinTick();
      return [window.__hmRec.starts, hmAutoRec && hmAutoRec.app, hmAutoRec && hmAutoRec.key];
    });
    expect(joined[0] === 1 && joined[1] === 'teams' && joined[2] === 'scenario|call', `the joined call was not recorded: ${joined}`);
    // the call goes on past the meeting's end in the calendar: the recording goes on, the next meeting does not start
    const over = await page.evaluate(async () => {
      const now = Date.now();
      home.events.push({ key: 'scenario|next', title: 'Следующая', online: true, attendees: [], s: new Date(now - 60e3), e: new Date(now + 30 * 60e3) });
      hmAutoRec.end = now - 5 * 60e3;
      await hmAutoTick(); await hmJoinTick();
      return [window.__hmRec.starts, window.__hmRec.on, !!hmAutoRec, hmAutoRec && hmAutoRec.overrun];
    });
    expect(over[0] === 1 && over[1] && over[2] && over[3], `the recording stopped at the calendar end while the call went on: ${over}`);
    // the call not seen for a while (let go, or the status unanswered): it stops by the clock
    const ended = await page.evaluate(async () => {
      hmAutoRec.seenAt = Date.now() - 60e3;
      await hmAutoTick();
      return [window.__hmRec.starts, window.__hmRec.on, !!hmAutoRec];
    });
    expect(ended[0] === 2 && !ended[1] && !ended[2], `the recording did not stop once the call let go: ${ended}`);
    // a recording made by hand during a meeting and stopped: the call still on does not start a new one
    const byHand = await page.evaluate(async () => {
      window.__hmRec.on = true; hmAutoRec = null;
      await hmJoinTick();
      window.__hmRec.on = false;
      hmJoin = { key: 'scenario|next', since: Date.now() - 60e3 };
      await hmJoinTick(); await hmJoinTick();
      return [window.__hmRec.starts, !!hmAutoRec, hmUserStopped().has('scenario|next')];
    });
    expect(byHand[0] === 2 && !byHand[1] && byHand[2], `a stop by hand was followed by a recording of the call: ${byHand}`);
  } finally {
    await page.unroute('**/api/calls/status');
    await page.evaluate(() => {
      const s = window.__hmSaved;
      shellRecordStart = s.start; shellRecordStop = s.stop; isRecording = s.rec; hmLoadEvents = s.load; hmMeetingState = s.st;
      autoRecordNotice = s.note; home.events = s.events; home.started = s.started; home.warned = s.warned;
      hmAutoRec = null; hmJoin = null; hmCallWatch = null; home.userStopped = new Set();
    });
  }
});

// The calendar starts its recording by a start of its own, never by the toggle of the red button (found in review: a
// call's recording still starting was stopped or taken over by the calendar's start a moment later); a start that did
// not take says nothing; «Записать» keeps an online meeting online and is not held by a recording stopped a moment ago;
// a Teams meeting followed into the next one leaves the first meeting's end out of the next recording
await step('an automatic start leaves a starting recording alone', async () => {
  await page.route('**/api/calls/status', r => r.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ supported: true, active: false, running: true, meeting_app: 'teams', mic_now: ['ms-teams.exe'] }) }));
  await page.evaluate(() => {
    window.__ar = { saved: { rec: isRecording, load: hmLoadEvents, st: hmMeetingState, note: autoRecordNotice, prep: prepareStudio,
      scr: wmApplyScreen, live: startLiveRecording, stop: stopAndTranscribeRecording, toast: showToast, quick: quickRecord,
      modal: openRecordModal, events: home.events, started: new Set(home.started), warned: new Set(home.warned),
      title: document.getElementById('record-title-input').value, preset: state.recPresetId },
      on: false, prepared: 0, starts: 0, stops: 0, quick: 0, toasts: [] };
    const ar = window.__ar;
    isRecording = () => ar.on;
    hmLoadEvents = async () => {};
    hmMeetingState = () => 'on';
    autoRecordNotice = () => {};
    prepareStudio = async (id) => { ar.prepared++; ar.preset = id; };
    wmApplyScreen = async () => {};
    openRecordModal = async () => {};
    startLiveRecording = async () => { ar.starts++; if (!_recStarting) ar.on = !ar.fail; };
    stopAndTranscribeRecording = async () => { ar.stops++; ar.on = false; };
    quickRecord = async () => { ar.quick++; };
    showToast = (text) => { ar.toasts.push(String(text)); };
    const now = Date.now();
    home.events = [{ key: 'scenario|race', title: 'Планёрка', online: true, attendees: [], s: new Date(now - 30e3), e: new Date(now + 30 * 60e3) }];
    hmAutoRec = null; hmJoin = null; hmCallWatch = null; home.userStopped = new Set(); home.started = new Set();
  });
  try {
    // a call's recording is starting (its microphone not answered yet): the joined call does not start another
    const race = await page.evaluate(async () => {
      const ar = window.__ar;
      _recStarting = true;
      hmJoin = { key: 'scenario|race', since: Date.now() - 60e3 };
      await hmJoinTick();
      const started = await shellRecordStart();
      await handleCallEvent({ state: 'started', app: 'teams', name: 'Teams' });
      _recStarting = false;
      return [ar.prepared, ar.stops, ar.quick, !!hmAutoRec, home.started.has('scenario|race'), started];
    });
    expect(race.join() === '0,0,0,false,false,false', `a start ran into the recording starting: ${race}`);
    // the start did not take (the microphone refused): no «Запись началась», nothing kept for the meeting. It was
    // asked with the work mode's preset, not the one the studio was left with
    const failed = await page.evaluate(async () => {
      const ar = window.__ar;
      ar.fail = true; ar.toasts = [];
      state.recPresetId = defaultRecordPresetId() === 'note' ? 'system' : 'note';
      await hmStartAuto(home.events[0], 'teams');
      ar.fail = false;
      return [ar.starts, ar.toasts.length, !!hmAutoRec, ar.preset === defaultRecordPresetId()];
    });
    expect(failed.join() === '1,0,false,true', `a start that did not take was reported or kept, or not with the mode's preset: ${failed}`);
    // «Записать» on an online meeting: kept online; a recording stopped by hand a moment ago does not hold it
    const now = await page.evaluate(async () => {
      const ar = window.__ar;
      hmAutoRec = hmRecOf({ key: 'scenario|before', e: new Date(), title: '' }, '');  // stopped by hand, the tick not come yet
      await hmRecordNow('scenario|race');
      return [ar.on, hmAutoRec && hmAutoRec.key, hmAutoRec && hmAutoRec.online, hmUserStopped().has('scenario|before')];
    });
    expect(now.join() === 'true,scenario|race,true,true', `«Записать» lost the online meeting or was held: ${now}`);
    // Teams went on to the next meeting: the first meeting's recording is done, its end no longer stops the next one
    const next = await page.evaluate(async () => {
      await meetingSwitchTo('Следующая');
      return [hmAutoRec === null, home.started.has('scenario|race'), hmUserStopped().has('scenario|race')];
    });
    expect(next.join() === 'true,true,false', `the next meeting kept the first one's recording state: ${next}`);
  } finally {
    await page.unroute('**/api/calls/status');
    await page.evaluate(() => {
      const s = window.__ar.saved;
      isRecording = s.rec; hmLoadEvents = s.load; hmMeetingState = s.st; autoRecordNotice = s.note; prepareStudio = s.prep;
      wmApplyScreen = s.scr; startLiveRecording = s.live; stopAndTranscribeRecording = s.stop; showToast = s.toast;
      quickRecord = s.quick; openRecordModal = s.modal;
      home.events = s.events; home.started = s.started; home.warned = s.warned;
      hmAutoRec = null; hmJoin = null; hmCallWatch = null; home.userStopped = new Set(); _recStarting = false;
      Object.assign(meetingFollow, { base: '', cand: '', goneSince: 0, busy: false, since: 0, off: false });
      state.callRecording = null;
      document.getElementById('record-title-input').value = s.title;
      state.recPresetId = s.preset;
    });
  }
});

// The screen of a recording (G-23 of the review): the list of windows is filled by its last read only (an older read
// answered later put another window in place of the meeting's), and a screen that does not start leaves the sound
// recording with a word to the user instead of ending the whole recording
await step('the screen of a recording: the last list of windows, the sound without a screen', async () => {
  let n = 0;
  await page.route('**/api/record/screen/windows', async r => {
    const first = ++n === 1;
    if (first) await sleep(600);  // the older read answers last
    await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ supported: true,
      windows: first ? [{ title: 'Блокнот' }] : [{ title: 'Блокнот' }, { title: 'Планёрка | Microsoft Teams' }] }) });
  });
  try {
    const picked = await page.evaluate(async () => {
      const older = loadScreenWindows();
      await loadScreenWindows();
      document.getElementById('record-window-select').value = 'Планёрка | Microsoft Teams';
      await older;
      return document.getElementById('record-window-select').value;
    });
    expect(picked === 'Планёрка | Microsoft Teams', `an older list of windows replaced the meeting's window: «${picked}»`);
    const sound = await page.evaluate(async () => {
      const saved = { cap: startAppScreenCapture, warn: showWarning };
      const said = [];
      startAppScreenCapture = async () => { throw new Error('Не удалось начать запись экрана: Could not find window'); };
      showWarning = text => said.push(String(text));
      let threw = false;
      try { await startAppScreenOrSound('Планёрка | Microsoft Teams'); } catch (e) { threw = true; } finally {
        startAppScreenCapture = saved.cap; showWarning = saved.warn;
      }
      return [threw, _recScreenId, said.join(' / ')];
    });
    expect(!sound[0] && !sound[1] && /только звук|only the sound/.test(sound[2]), `a screen that did not start ended the recording: ${sound}`);
  } finally {
    await page.unroute('**/api/record/screen/windows');
    await page.evaluate(() => loadScreenWindows());
  }
});

// A studio choice still on its way to the server is not undone by the settings read meanwhile (found in review:
// fillSystemInfo replaced the settings with the server's, the old «Качество» came back)
await step('a choice in flight survives a settings read', async () => {
  const cur = await page.evaluate(() => liveSettings().live_speed || 'quality');
  const other = cur === 'fast' ? 'quality' : 'fast';
  let release, held = 0, passed = 0;
  const gate = new Promise(r => { release = r; });
  await page.route('**/api/settings', async route => {
    if (route.request().method() === 'POST' && /live_speed/.test(route.request().postData() || '')) { held++; await gate; }
    await route.continue().catch(() => {});  // the held one may be reported handled already: it reaches the server all the same
    passed++;
  });
  try {
    await page.evaluate(s => studioSetSpeed(s), other);
    for (let i = 0; i < 30 && !held; i++) await sleep(100);
    expect(held === 1, 'the save was not held');
    await page.evaluate(() => fillSystemInfo());
    const mid = await page.evaluate(() => [liveSettings().live_speed, studio.speed]);
    expect(mid.every(v => v === other), `the settings read put the old choice back: ${mid}`);
  } finally {
    release();
    for (let i = 0; i < 30 && passed < held; i++) await sleep(100);
    await page.unroute('**/api/settings');
  }
  let saved = '';
  for (let i = 0; i < 30 && saved !== other; i++) {
    await sleep(100);
    saved = await page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => d.settings.live_speed));
  }
  expect(saved === other, `the choice did not reach the server: ${saved}`);
  await page.evaluate(() => fillSystemInfo());
  expect(await page.evaluate(() => liveSettings().live_speed) === other, 'a later read lost the choice');
  await page.evaluate(s => studioSetSpeed(s), cur);
});

// The dashboard: the first page, its widgets, «Настроить» adds and removes one, a period changes the numbers
await step('dashboard', async () => {
  await page.evaluate(() => { resetDashboard(); switchAppView('dashboard'); });  // the default layout, whatever was arranged before
  await sleep(1200);
  expect(await page.isVisible('#dashboard-view'), 'the dashboard did not open');
  expect(await page.locator('#db-grid .db-w').count() >= 8, 'the widgets are missing');
  // «Статистика»: its tiles; «Показатели» turns one on, keeps the list where it was scrolled, says the limit at 8
  expect(await page.locator('#db-grid .db-kts .db-kt').count() >= 2, 'no tiles in «Статистика»');
  await page.click('#db-grid .db-kc-btn');
  await sleep(200);
  expect(await page.isVisible('#db-grid .db-kc'), '«Показатели» did not open');
  const kpi0 = await page.evaluate(() => dbPrefs().kpis.length);
  await page.evaluate(() => { const l = document.querySelector('#db-grid .kc-list'); l.scrollTop = 60; });
  await page.click('#db-grid .kc-row:not(.on) .kc-cb >> nth=0');
  await sleep(200);
  expect(await page.evaluate(() => dbPrefs().kpis.length) === kpi0 + 1, 'a metric was not turned on');
  expect(await page.locator('#db-grid .db-kts .db-kt').count() === kpi0 + 1, 'its tile did not come');
  expect(await page.evaluate(() => document.querySelector('#db-grid .kc-list').scrollTop) > 0, 'the list jumped to its top');
  await page.evaluate(() => dbSave({ kpis: Object.keys(DB_KPI).slice(0, 8) }));
  await page.evaluate(() => dbKpiRedraw());
  expect(await page.isVisible('#db-grid .kc-lim'), 'no note at 8 of 8');
  await page.click('#db-grid .kc-row.full .kc-cb >> nth=0', { force: true });
  expect(await page.evaluate(() => document.querySelector('#db-grid .kc-lim').classList.contains('hit')), 'the note did not flash');
  expect(await page.evaluate(() => dbPrefs().kpis.length) === 8, 'a ninth metric was turned on');
  await page.click('#db-grid .kc-f .tk-btn >> nth=0');  // «По умолчанию»
  await page.click('#db-grid .kc-f .tk-btn-primary');
  // the look of a chart, kept, and the page stays where it is
  const scroll0 = await page.evaluate(() => { const g = document.getElementById('db-grid'); g.scrollTop = 120; return g.scrollTop; });
  // in the «⋯» of the card (asked by the user: four icons on every card), the look chosen said in the tooltip
  expect(!(await page.$('#db-grid .db-chsw')), 'the four icons of the look are left on a card');
  await page.click('#db-grid .db-w-time .db-chmore');
  await sleep(200);
  const looks = await page.$$eval('#text-menu .macos-menu-item', els => els.map(e => e.textContent.trim()));
  expect(JSON.stringify(looks) === '["Столбцы","Полосы","Круговая","Линия"]', `the looks of the card: ${looks}`);
  await page.click('#text-menu .macos-menu-item:has-text("Круговая")');
  await sleep(200);
  expect(await page.evaluate(() => dbPrefs().charts.time === 'ring' && /Круговая/.test(document.querySelector('#db-grid .db-w-time .db-chmore').title)), 'the look of «Время во встречах» was not kept');
  expect(await page.evaluate(() => document.getElementById('db-grid').scrollTop) === scroll0, 'the switch moved the page');
  await page.evaluate(() => dbSave({ charts: {} }));
  await page.click('#db-edit-btn');
  await sleep(200);
  const before = await page.locator('#db-grid .db-w').count();
  await page.click('#db-grid .db-w .db-x >> nth=0');
  expect(await page.locator('#db-grid .db-w').count() === before - 1, 'a widget was not removed');
  await page.click('#db-drawer .db-lib-add >> nth=0');
  expect(await page.locator('#db-grid .db-w').count() === before, 'a widget was not added');
  await page.click('#db-drawer button:has-text("Сбросить")');
  // dragged, a widget lifts and a slot of its size shows where it lands, live; the drop keeps that order
  const ids = () => page.evaluate(() => dbPrefs().layout.map(w => w.id));
  const order0 = await ids();
  const box = async k => page.locator('#db-grid > .db-w').nth(k).boundingBox();
  const toTop = async () => {  // «Добавить» scrolled to the new widget, smoothly: wait until the grid is back at its top
    for (let k = 0, still = 0; k < 40 && still < 3; k++) {
      still = (await page.evaluate(() => { const g = document.getElementById('db-grid'); const was = g.scrollTop; g.scrollTop = 0; return was === 0; })) ? still + 1 : 0;
      await sleep(100);
    }
  };
  await toTop();
  const a = await box(0), b = await box(2);
  await page.mouse.move(a.x + 30, a.y + 12);
  await page.mouse.down();
  await page.mouse.move(a.x + 40, a.y + 30, { steps: 3 });
  await page.mouse.move(b.x + b.width - 20, b.y + b.height / 2, { steps: 12 });
  await sleep(300);
  expect(await page.locator('#db-grid > .db-slot').count() === 1, 'no slot while dragging');
  expect(await page.evaluate(() => [...document.querySelectorAll('#db-grid > .db-w:not(.db-lifted), #db-grid > .db-slot')]
    .findIndex(x => x.classList.contains('db-slot'))) === 2, 'the slot did not move to the third place');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/db-drag.png` });
  await page.mouse.up();
  await sleep(400);
  const order1 = await ids();
  expect(order1[2] === order0[0] && order1[0] === order0[1] && order1[1] === order0[2], `the drop did not keep the slot's place: ${order1.slice(0, 3)}`);
  expect(await page.locator('#db-grid > .db-slot, #db-grid > .db-lifted').count() === 0, 'the slot stayed after the drop');
  // Esc while dragging puts it back
  await toTop();
  const c = await box(0);
  await page.mouse.move(c.x + 30, c.y + 12);
  await page.mouse.down();
  await page.mouse.move(c.x + 300, c.y + 200, { steps: 10 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await sleep(300);
  expect(JSON.stringify(await ids()) === JSON.stringify(order1), 'Esc did not cancel the drag');
  expect(await page.isVisible('#dashboard-view'), 'Esc while dragging left the dashboard');
  await page.click('#db-drawer button:has-text("Сбросить")');
  await page.click('#db-edit-btn');
  await page.click('#db-periods button >> nth=1');
  await until(() => DB.data && DB.data.period === 'month', 'the month did not come');
  expect(await page.evaluate(() => DB.data && DB.data.period === 'month' && document.querySelector('#db-periods button[aria-checked="true"]').textContent === 'Месяц'), 'the period did not change');
  await page.click('#db-periods button >> nth=0');
  await sleep(300);
});

// «Обзор» of a year and of any past period (asked by the user): ‹ goes back, the name says which one, «Текущий
// период» returns; the figures compared with the period before or the same days a year earlier. A year with no
// data has no time without meetings («—», found in review: 2088 h made up); «Нагрузка недели» and «Рабочий
// день» of a past period show its last week, named, not the current one (found in review)
await step('dashboard: a past year, the comparison', async () => {
  const year = new Date().getFullYear();
  const name = () => page.evaluate(() => document.querySelector('#db-nav .db-nav-name').textContent);
  await page.click('#db-periods button >> nth=3');
  await until(() => DB.data && DB.data.period === 'year', 'the year did not come');
  expect(await name() === String(year), `the current year is not named: ${await name()}`);
  expect(await page.locator('#db-now button[data-click="dbToCurrent"]').count() === 0, '«Текущий период» on the current period');
  expect(await page.isDisabled('#db-nav button[data-click="dbShiftPeriod"] >> nth=1'), '› is open on the current period');
  expect(await page.evaluate(() => DB.data.buckets.length === 12 && DB.data.buckets[0].kind === 'month'), 'the year is not by month');
  await page.click('#db-nav button[data-click="dbShiftPeriod"] >> nth=0');
  await until(() => DB.data && DB.data.past && DB.data.start.endsWith('-01-01'), 'the year before did not come');
  expect(await name() === String(year - 1), `the year before is not named: ${await name()}`);
  expect(await page.evaluate(() => DB.data.start) === `${year - 1}-01-01`, 'not the year before');
  expect(!(await page.isDisabled('#db-nav button[data-click="dbShiftPeriod"] >> nth=1')), '› is shut on a past period');
  expect(await page.textContent('#db-now button[data-click="dbToCurrent"]') === 'Текущий период', 'the way back is not «Текущий период»');
  // the seed has nothing in the year before: «Время без встреч» is «—» with no comparison under it
  const focus = () => page.evaluate(() => {
    const i = dbPrefs().kpis.indexOf('focus'), el = document.querySelectorAll('#db-grid .db-kts .db-kt')[i];
    return el ? [el.querySelector('.db-kt-n').textContent, el.querySelector('.db-kt-d').textContent] : null;
  });
  await until(() => document.querySelectorAll('#db-grid .db-kts .db-kt').length > 0, 'no tiles on the year before');
  expect(JSON.stringify(await focus()) === JSON.stringify(['—', '']), `the time without meetings of a year with no data: ${JSON.stringify(await focus())}`);
  // the week widgets: the last week of that year, named; nothing ahead in it
  const weeks = await page.evaluate(y => [calKey(dbWeekMonday()), calKey(dbMonday(new Date(y, 11, 31)))], year - 1);
  expect(weeks[0] === weeks[1], `not the last week of the year: ${weeks}`);
  await until(() => DB.past && DB.past.week && document.querySelector('#db-grid .db-w-load .db-week-name'), 'the week of «Нагрузка недели» is not named');
  expect(await page.evaluate(() => document.querySelector('#db-grid .db-w-load .db-week-name').textContent === dbWeekName(dbWeekMonday())), 'another week named');
  expect(await page.locator('#db-grid .db-w-load .k-plan').count() === 0, '«план» in the key of a past week');
  if (shots) await page.screenshot({ path: `${shots}/db-year-before.png` });
  // the period only redrawn (another comparison, the same week): the week is not asked again
  let asked = 0;
  const count = r => { if (/\/api\/(calendar\/range|worktime\?)/.test(r.url())) asked++; };
  page.on('request', count);
  await page.evaluate(() => dbReload());
  await sleep(500);
  page.off('request', count);
  expect(asked === 0, `the same week asked again: ${asked}`);
  await page.click('#db-now button[data-click="dbToCurrent"]');
  await until(() => DB.data && !DB.data.past && DB.data.period === 'year', '«Текущий период» did not return');
  expect(await name() === String(year), '«Текущий период» did not name the current year');
  expect(await page.locator('#db-now button[data-click="dbToCurrent"]').count() === 0, '«Текущий период» stayed');
  expect(await page.locator('#db-grid .db-w-load .db-week-name').count() === 0, 'the current week is named as a past one');
  // the week: «год назад» says so under the figures, «С предыдущим» back to the week before
  await page.click('#db-periods button >> nth=0');
  await until(() => DB.data && DB.data.period === 'week', 'the week did not come');
  const lines = () => page.evaluate(() => [...document.querySelectorAll('#db-grid .db-kt-d')].map(x => x.textContent).join(' | '));
  await page.click('#db-grid .db-w-kpis button[data-click="setDashCompare"] >> nth=1');
  await until(() => DB.data && DB.data.compare === 'year' && [...document.querySelectorAll('#db-grid .db-kt-d')].some(x => /год назад/.test(x.textContent)),
    'the figures are not compared with a year ago');
  expect(await page.evaluate(() => dbPrefs().compare) === 'year', 'the comparison was not kept');
  await page.click('#db-grid .db-w-kpis button[data-click="setDashCompare"] >> nth=0');
  await until(() => DB.data && DB.data.compare === 'prev', 'the comparison did not return');
  await sleep(200);
  expect(!/год назад/.test(await lines()), `still a year ago: ${await lines()}`);
  // the week before: «Нагрузка недели» of that week, named
  await page.click('#db-nav button[data-click="dbShiftPeriod"] >> nth=0');
  await until(() => DB.data && DB.data.past && DB.data.period === 'week', 'the week before did not come');
  await until(() => DB.past && DB.past.week && document.querySelector('#db-grid .db-w-load .db-week-name'), 'the week before is not named in «Нагрузка недели»');
  expect(await page.evaluate(() => DB.past.monday === DB.data.start && document.querySelector('#db-grid .db-w-load .db-week-name').textContent === dbSpanName()),
    '«Нагрузка недели» is not of the week shown');
  if (shots) await page.screenshot({ path: `${shots}/db-load-past-week.png` });
  await page.click('#db-now button[data-click="dbToCurrent"]');
  await until(() => DB.data && !DB.data.past, 'the current week did not return');
});

// The templates editor: a click beside it asks before dropping unsaved edits, and closes at once when
// nothing changed (audit: edits were lost to a stray click)
await step('templates editor keeps edits', async () => {
  await page.evaluate(() => openTemplatesEditor());
  await sleep(300);
  await page.click('#templates-editor button[data-add]');
  await page.mouse.click(5, 5);
  await sleep(300);
  const asked = () => page.evaluate(() => [...document.querySelectorAll('[role="dialog"]')].some(d => d.id !== 'templates-editor' && /без сохранения/.test(d.textContent)));
  expect(await asked(), 'no question before dropping the edits');
  expect(await page.isVisible('#templates-editor'), 'the editor closed without asking');
  await page.keyboard.press('Escape');
  await sleep(300);
  expect(await page.isVisible('#templates-editor'), '«Отмена» in the question closed the editor');
  await page.evaluate(() => document.getElementById('templates-editor').remove());
  await page.evaluate(() => openTemplatesEditor());
  await sleep(300);
  await page.mouse.click(5, 5);
  await sleep(300);
  expect((await hid('#templates-editor')) && !(await asked()), 'an unchanged editor did not just close');
});

// A feature page closed while its redraw is on the way stays closed (audit: closed with Esc, it came back)
await step('feature page stays closed', async () => {
  const id = await page.evaluate(() => fetch('/api/features', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Сценарий' }) }).then(r => r.json()).then(d => d.id));
  await page.evaluate(id => openFeaturePage(id), id);
  await sleep(500);
  expect(await page.isVisible('#feature-page'), 'the feature page did not open');
  await page.evaluate(() => { refreshFeaturePage(); document.getElementById('feature-page').remove(); });
  await sleep(600);
  await gone('#feature-page', 'the closed page came back');
  await page.evaluate(id => fetch(`/api/features/${id}`, { method: 'DELETE' }), id);
});

// The background poll of the library sends the list's ETag back and an unchanged list answers 304, not
// the whole JSON again (audit: megabytes every 30 s)
await step('library poll is cheap', async () => {
  expect(await page.evaluate(() => !!live.listEtag), 'the list came without an ETag');
  const statuses = [];
  const seen = r => { if (/\/api\/meetings$/.test(r.url())) statuses.push(r.status()); };
  page.on('response', seen);
  await page.evaluate(() => loadMeetingsList({ poll: true }));
  await page.evaluate(() => loadMeetingsList());
  await sleep(300);
  page.off('response', seen);
  expect(statuses[0] === 304 && statuses[1] === 200, `poll ${statuses[0]}, full ${statuses[1]}`);
  expect(await page.evaluate(() => state.meetings.length) > 0, 'the list is empty after the poll');
});

// A large library (audit K19): «Записи» draws its rows in parts as it is scrolled, every recording still selectable
// (Ctrl+A, the keys); the hidden list of the old sidebar is not drawn at all
await step('a large library is drawn in parts', async () => {
  const r = await page.evaluate(async () => {
    const wait = (ms) => new Promise(res => setTimeout(res, ms));
    const real = state.meetings;
    const base = real[0];
    state.meetings = [...real, ...Array.from({ length: 400 }, (_, i) => ({ ...base, id: 50000 + i, title: `Демо ${i}`,
      recorded_at: `2025-0${1 + (i % 9)}-1${i % 10} 10:00:00`, created_at: `2025-0${1 + (i % 9)}-1${i % 10} 10:00:00` }))];
    try {
      switchAppView('libtable');
      renderLibTable();
      await wait(100);
      const rows = () => document.querySelectorAll('#lt-body [data-mid]').length;
      const first = rows(), ids = LT.ids.length;
      const sidebar = document.querySelectorAll('#meetings-list [data-mid]').length;
      const order = libVisibleIds().length;
      // the keys reach a row not drawn yet
      const scroll = document.getElementById('lt-scroll');
      LT.cur = LT.ids[first - 1];
      scroll.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await wait(50);
      const next = LT.ids[first];
      const keyed = !!document.querySelector(`#lt-body [data-mid="${next}"].lt-cur`);
      scroll.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true }));
      const picked = state.multi.size;
      state.multi.clear();
      ltPaintPick();
      for (let i = 0; i < 30 && LT.rest.length; i++) { scroll.scrollTop = scroll.scrollHeight; await wait(80); }
      return { first, ids, sidebar, order, keyed, picked, all: rows(), more: !!document.getElementById('lt-more') };
    } finally {
      state.meetings = real;
      renderLibTable();
    }
  });
  expect(r.ids === r.order && r.ids > 400, `not every recording is in the table's order: ${JSON.stringify(r)}`);
  expect(r.first <= 160, `the first drawing drew ${r.first} rows`);
  expect(r.sidebar === 0, `the hidden sidebar drew ${r.sidebar} rows`);
  expect(r.keyed, 'the arrow key did not reach the next row, not drawn yet');
  expect(r.picked === r.ids, `Ctrl+A picked ${r.picked} of ${r.ids}`);
  expect(r.all === r.ids && !r.more, `scrolled to the end, ${r.all} of ${r.ids} rows drawn`);
});

// «Записи» as a file manager's list (asked by the user): a group's row folds its rows and keeps its count, the folded
// groups are kept per grouping and their rows are out of the order of Shift and the arrows; the box over the rows'
// boxes selects all shown, shows a dash for some and clears all; the bar offers «Выбрать все (N)»
await step('records: group rows and select all', async () => {
  await page.evaluate(() => { switchAppView('libtable'); state.multi.clear(); LT.chip = 'all'; ltSave({ sort: 'date', dir: 'desc', group: 'day', view: 'table', collapsed: {}, feature: '', folderFilter: '' }); renderLibTable(); });
  await until(() => document.querySelectorAll('#lt-body .lt-grp').length >= 2, 'no group rows');
  const look = () => page.evaluate(() => {
    const g = document.querySelector('#lt-body .lt-grp');
    const key = g.dataset.grp;
    const mine = state.meetings.filter(m => String(m.recorded_at || m.created_at).slice(0, 10) === key).map(m => m.id);
    return { key, open: g.getAttribute('aria-expanded'), n: g.querySelector('.lt-grp-n').textContent, mine,
      drawn: mine.filter(id => document.querySelector(`#lt-body [data-mid="${id}"]`)).length,
      vis: mine.filter(id => LT.vis.includes(id)).length, ids: mine.filter(id => LT.ids.includes(id)).length,
      kept: (ltPrefs().collapsed.day || []).includes(key) };
  });
  const a = await look();
  expect(a.open === 'true' && a.n === String(a.mine.length) && a.drawn === a.mine.length && a.vis === a.mine.length, `the group open: ${JSON.stringify(a)}`);
  await page.click('#lt-body .lt-grp');
  await until(() => document.querySelector('#lt-body .lt-grp')?.getAttribute('aria-expanded') === 'false', 'the group did not fold');
  const b = await look();
  expect(b.n === a.n && b.drawn === 0 && b.vis === 0 && b.ids === a.mine.length && b.kept, `the group folded: ${JSON.stringify(b)}`);
  // the arrows skip the folded rows
  const skip = await page.evaluate(ids => { LT.cur = null; ltMove(1); return !ids.includes(LT.cur); }, a.mine);
  expect(skip, 'an arrow went to a folded row');
  await page.click('#lt-body .lt-grp');
  await until(() => document.querySelector('#lt-body .lt-grp')?.getAttribute('aria-expanded') === 'true', 'the group did not open');
  const c = await look();
  expect(c.n === a.n && c.drawn === a.mine.length && !c.kept, `the group opened again: ${JSON.stringify(c)}`);

  // «Выбрать все»: the box in the bar of the column names stands over the rows' boxes
  const allBox = () => page.$eval('#lt-body [data-cbx-all]', el => el.getAttribute('aria-checked'));
  const xs = await page.evaluate(() => [document.querySelector('#lt-body [data-cbx-all]'), document.querySelector('#lt-body .lt-row .lt-cbx')]
    .map(el => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)]; }));
  expect(Math.abs(xs[0][0] - xs[1][0]) <= 1 && xs[0][1] === xs[1][1], `the box over the boxes: ${JSON.stringify(xs)}`);
  expect(await allBox() === 'false', 'the box is ticked with nothing selected');
  await page.click('#lt-body [data-cbx-all]');
  await until(() => state.multi.size === LT.ids.length && document.querySelector('#lt-body [data-cbx-all]').getAttribute('aria-checked') === 'true', '«Выбрать все» did not select every recording');
  expect(await page.locator('#lt-bar .lt-sa-all').count() === 0, '«Выбрать все» is offered with all selected');
  await page.click('#lt-body .lt-row .lt-cbx');
  await until(() => document.querySelector('#lt-body [data-cbx-all]').getAttribute('aria-checked') === 'mixed', 'the box is not mixed with some selected');
  expect(await page.$eval('#lt-body [data-cbx-all]', el => el.classList.contains('mixed')), 'the mixed box has no dash');
  const offer = await page.evaluate(() => [document.querySelector('#lt-bar .lt-sa-all')?.textContent, t('ltSelectAllN').replace('{n}', LT.ids.length)]);
  expect(offer[0] === offer[1], `the bar's «Выбрать все»: ${JSON.stringify(offer)}`);
  await page.click('#lt-bar .lt-sa-all');
  await until(() => state.multi.size === LT.ids.length && document.querySelector('#lt-body [data-cbx-all]').getAttribute('aria-checked') === 'true', 'the bar\'s «Выбрать все» did not select all');
  await page.click('#lt-body [data-cbx-all]');
  await until(() => !state.multi.size && document.querySelector('#lt-body [data-cbx-all]').getAttribute('aria-checked') === 'false'
    && !document.getElementById('lt-bar').classList.contains('lt-selbar'), 'the box did not clear the selection');
});

// «Записи»: the dates are full dates under a day's row too; the durations of the list share one form (H:MM:SS for all
// once one lasts an hour, MM:SS otherwise) and one right edge (asked by the user: 00:03, 01:00:57 and 18:51 side by side)
await step('records: full dates and one form of the durations', async () => {
  await page.evaluate(() => { switchAppView('libtable'); state.multi.clear(); LT.chip = 'all'; ltSave({ sort: 'date', dir: 'desc', group: 'day', view: 'table', collapsed: {}, feature: '', folderFilter: '' }); renderLibTable(); });
  await until(() => document.querySelectorAll('#lt-body .lt-row').length > 0, 'no rows');
  // the dates: the day and the time under a day's row, in both date columns
  const dates = await page.$$eval('#lt-body .lt-row :is(.lt-c-date, .lt-c-added) span', els => els.map(e => e.textContent));
  expect(dates.length && dates.every(d => /^\d\d\.\d\d(\.\d\d)? \d\d:\d\d$/.test(d)), `a date column without its date: ${JSON.stringify(dates)}`);

  // the durations: MM:SS for all while none lasts an hour, H:MM:SS for all once one does, one right edge
  const durs = () => page.evaluate(() => [...document.querySelectorAll('#lt-body .lt-row .lt-c-duration .lt-mono')]
    .map(e => ({ text: e.textContent, right: Math.round(e.getBoundingClientRect().right * 10) / 10 })));
  const short = await durs();
  const longNow = await page.evaluate(() => LT.longDur);
  expect(short.length && short.every(d => (longNow ? /^\d+:\d\d:\d\d$/ : /^\d\d:\d\d$/).test(d.text)), `the short durations: ${JSON.stringify(short)}`);
  const real = await page.evaluate(() => {
    const was = state.meetings.map(m => m.duration);
    [3, 3657, 1131].forEach((d, i) => { if (state.meetings[i]) state.meetings[i].duration = d; });
    renderLibTable();
    return was;
  });
  try {
    const long = await durs();
    const texts = long.map(d => d.text);
    expect(['0:00:03', '0:18:51', '1:00:57'].every(x => texts.includes(x)) && texts.every(x => /^\d+:\d\d:\d\d$/.test(x)), `the durations are not in one form: ${JSON.stringify(long)}`);
    expect(new Set(long.map(d => d.right)).size === 1, `the durations do not end at one edge: ${JSON.stringify(long)}`);
    const head = await page.evaluate(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector('#lt-body .lt-hc[data-col="duration"] .lt-th')); return Math.round(r.getBoundingClientRect().right * 10) / 10; });
    expect(Math.abs(head - long[0].right) <= 1, `the duration's name is not over its right edge: ${head} / ${long[0].right}`);
  } finally {
    await page.evaluate(was => { state.meetings.forEach((m, i) => { m.duration = was[i]; }); renderLibTable(); }, real);
  }
});

// A progress event redraws only that recording's row of «Записи», not the sorted table of every recording
// (audit: each event rebuilt all rows); a change of its status still draws the whole table
await step('progress redraws one row', async () => {
  await page.evaluate(() => switchAppView('libtable'));
  await sleep(300);
  const r = await page.evaluate(async () => {
    const frame = () => new Promise(res => requestAnimationFrame(() => setTimeout(res, 0)));
    const m = state.meetings[0];
    const was = m.status;
    m.status = 'transcribing';
    m.progress = 10;
    renderLibTable();
    let full = 0;
    const real = window.renderLibTable;
    window.renderLibTable = (...a) => { full++; return real(...a); };
    handleLiveEvent({ type: 'progress', id: m.id, progress: 37, stage_text: 'x' });
    await frame();
    const row = document.querySelector(`#lt-body [data-mid="${m.id}"]`);
    const shown = row ? row.textContent.includes('37%') : false;
    const afterRow = full;
    handleLiveEvent({ type: 'progress', id: m.id, status: was, progress: 100 });
    await frame();
    window.renderLibTable = real;
    return { shown, afterRow, afterStatus: full };
  });
  expect(r.shown, 'the row does not show the new progress');
  expect(r.afterRow === 0, 'a progress event drew the whole list');
  expect(r.afterStatus === 1, 'a status change did not draw the list');
});

// The strip of the meeting («Пульт встреч»): a meeting within 15 minutes, one going on without a recording
// (its «Подключиться» joins the call), and the recording just made with its summary ready
await step('meeting strip', async () => {
  const sent = [];
  await page.route('**/api/meeting/join', r => { sent.push(r.request().postDataJSON()); r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }); });
  const setEvents = list => page.evaluate(list => {
    strip.events = list.map(([title, a, b]) => ({ key: `s|${title}`, title, s: new Date(Date.now() + a * 60e3), e: new Date(Date.now() + b * 60e3),
      attendees: [], online: true, join: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_s%40thread.v2/0' }));
    strip.configured = true; strip.at = Date.now(); strip.html = ''; renderStrip();
  }, list);
  const pill = () => page.textContent('#strip-pill-t');
  await setEvents([['Планёрка отдела', 4, 34]]);
  expect((await pill()).startsWith('Через'), `soon: ${await pill()}`);
  expect((await page.textContent('#strip-lead')) === 'Планёрка отдела', 'the meeting is not named');
  await setEvents([['Планёрка отдела', -6, 24]]);
  expect(await pill() === 'Идёт без записи', `going on: ${await pill()}`);
  await page.click('#strip-acts button:has-text("Подключиться")');
  await sleep(300);
  expect(sent.length === 1, 'the call was not joined');
  await page.click('#strip-acts button[aria-label^="Не записывать"]');
  expect(await pill() !== 'Идёт без записи', '«Не записывать» did not leave the meeting');
  await page.unroute('**/api/meeting/join');
  await setEvents([]);
  await page.evaluate(() => {
    const at = new Date().toISOString();
    state.meetings.unshift({ id: 9901, title: 'Созвон с подрядчиком', source: 'recording', status: 'completed', has_summary: 1, duration: 600, created_at: at, completed_at: at });
    strip.html = ''; renderStrip();
  });
  expect(await pill() === 'Итоги готовы', `ready: ${await pill()}`);
  await page.click('#strip-acts button:has-text("Скрыть")');
  expect(await pill() !== 'Итоги готовы', 'the summary was not hidden');
  await page.evaluate(() => { state.meetings = state.meetings.filter(m => m.id !== 9901); stripSeen.delete(9901); strip.at = 0; strip.html = ''; });
});

// «Назад» / «Вперёд» of the strip walk the sections visited, and are off where there is no step (asked by the user)
await step('back and forward buttons', async () => {
  await page.click('#rail-libtable'); await sleep(700);
  await page.click('#rail-tasks'); await sleep(700);
  expect(!(await page.isDisabled('#nav-back')), '«Назад» is off after two steps');
  await page.click('#nav-back'); await sleep(600);
  expect(await page.evaluate(() => state.appView) === 'libtable', '«Назад» did not go to «Записи»');
  expect(!(await page.isDisabled('#nav-fwd')), '«Вперёд» is off after a step back');
  await page.click('#nav-fwd'); await sleep(600);
  expect(await page.evaluate(() => state.appView) === 'tasks', '«Вперёд» did not come back to «Задачи»');
});

// While recording the capsule shows the way to the studio (asked by the user: it was not obvious): «Студия ›» between the
// sources and «Стоп», with the green outline while the captions are off; the time opens the studio, never stops; a hint
// under the chip once, kept closed as a setting across a reload
await step('recording capsule leads to the studio', async () => {
  const fake = () => page.evaluate(() => {
    window.__recOrig = window.__recOrig || [window.isRecording, window.shellQuickRecord]; window.__stops = 0;
    window.isRecording = () => true; window.shellQuickRecord = () => { window.__stops++; };
    document.getElementById('live-captions-toggle').checked = false;
    document.getElementById('studio-timer').textContent = '00:07'; switchAppView('home'); updateRecordButtonState(); });
  await fake();
  expect(await page.isVisible('#tb-rec-studio'), 'no «Студия» chip while recording');
  const boxes = await page.evaluate(() => ['tb-rec', 'tb-rec-studio', 'tb-rec-stop', 'tb-rec-wrap'].map(id => {
    const r = document.getElementById(id).getBoundingClientRect(); return [r.left, r.right, r.top + r.height / 2];
  }));
  // «Студия» is a button of its own left of the capsule (asked by the user), at the height of its middle
  expect(boxes[1][1] <= boxes[3][0] && boxes[2][0] >= boxes[0][1] && boxes[2][1] <= boxes[3][1] && Math.abs(boxes[1][2] - boxes[3][2]) < 2,
    `«Студия» is not beside the capsule, or «Стоп» not after the time: ${JSON.stringify(boxes)}`);
  expect(await page.evaluate(() => document.getElementById('tb-rec-studio').classList.contains('is-call')), 'captions off: the chip has no green outline');
  await page.evaluate(() => { document.getElementById('live-captions-toggle').checked = true; updateRecordButtonState(); });
  expect(await page.evaluate(() => { const c = document.getElementById('tb-rec-studio').classList; return c.contains('is-on') && !c.contains('is-call'); }),
    'captions on: the chip is not in the accent');
  await page.evaluate(() => { document.getElementById('live-captions-toggle').checked = false; updateRecordButtonState(); });
  // the hint: shown on the first recording, closed by ✕, not shown again after a reload
  expect(await page.isVisible('#tb-rec-hint'), 'no hint on the first recording');
  expect(/Субтитры и текст записи/.test(await page.textContent('#tb-rec-hint')), 'the hint says something else');
  await page.click('#tb-rec-hint .tb-rec-hint-x');
  await gone('#tb-rec-hint', '✕ did not close the hint');
  let seen = '';
  for (let i = 0; i < 30 && seen !== 'true'; i++) { await sleep(100); seen = await page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => d.settings.hint_studio_entry_seen)); }
  expect(seen === 'true', `the closed hint was not saved: ${seen}`);
  await page.reload();
  for (let i = 0; i < 40 && !(await page.evaluate(() => !!(state.system && state.system.settings))); i++) await sleep(100);
  for (let i = 0; i < 30 && !(await page.evaluate(() => !!document.getElementById('first-run-wizard'))); i++) await sleep(100);
  await page.evaluate(() => document.getElementById('first-run-wizard')?.remove());
  await fake();
  await sleep(200);
  expect(await page.isVisible('#tb-rec-studio') && (await hid('#tb-rec-hint')), 'the hint came back after a reload');
  // the time opens the studio and does not stop; there the capsule leaves the top bar, the way to the studio inert
  const wHome = await page.evaluate(() => document.getElementById('tb-rec-wrap').getBoundingClientRect().width);
  await page.click('#tb-rec-clock');
  await sleep(300);
  const r = await page.evaluate(() => [state.appView, window.__stops, document.getElementById('tb-rec-studio').getAttribute('aria-disabled'),
    document.getElementById('tb-rec-wrap').getBoundingClientRect().width]);
  expect(r[0] === 'studio' && r[1] === 0, `the time did not open the studio alone: ${r}`);
  expect(r[2] === 'true' && r[3] === 0 && wHome > 0, `in the studio the chip is not inert or the capsule is still there: ${r} / ${wHome}`);
  await page.evaluate(() => switchAppView('libtable'));
  await page.click('#tb-rec-studio');
  await sleep(300);
  expect(await page.evaluate(() => state.appView) === 'studio', '«Студия ›» did not open the studio');
  await page.evaluate(() => { [window.isRecording, window.shellQuickRecord] = window.__recOrig; window.__recOrig = undefined;
    document.getElementById('live-captions-toggle').checked = false; updateRecordButtonState(); switchAppView('home'); });
});

// While recording, only «Стоп» of the red button stops; the time and the sources open the studio (asked by the user:
// a click on the microphone stopped the recording)
await step('recording time opens the studio', async () => {
  await page.evaluate(() => { window.__recOrig = [window.isRecording, window.shellQuickRecord]; window.__stops = 0;
    window.isRecording = () => true; window.shellQuickRecord = () => { window.__stops++; };
    document.getElementById('studio-timer').textContent = '01:23'; updateRecordButtonState(); switchAppView('home'); });
  await page.click('#tb-rec-clock');
  await sleep(300);
  let r = await page.evaluate(() => [state.appView, window.__stops]);
  expect(r[0] === 'studio' && r[1] === 0, `the time did not open the studio alone: ${r}`);
  await page.evaluate(() => { switchAppView('home'); updateRecordButtonState(); });
  await page.click('#tb-rec-dot', { force: true });
  await sleep(300);
  r = await page.evaluate(() => [state.appView, window.__stops]);
  expect(r[0] === 'studio' && r[1] === 0, `the dot stopped the recording: ${r}`);
  // in the studio the capsule leaves the top bar for the studio's own buttons; elsewhere
  // «Стоп», a button of its own, stops
  await page.evaluate(() => recButtonClick());
  const away = await page.evaluate(() => { const w = document.getElementById('tb-rec-wrap'); return w.hasAttribute('inert') && getComputedStyle(w).display === 'none'; });
  expect(away, 'the capsule still shows in the studio');
  await page.evaluate(() => switchAppView('home'));
  await page.click('#tb-rec-stop');
  await sleep(200);
  expect(await page.evaluate(() => window.__stops) === 1, 'only «Стоп» must stop the recording');
  // the way to the studio from any section is the chip of the recording button; the strip no longer repeats it
  await page.evaluate(() => { switchAppView('libtable'); strip.html = ''; renderStrip(); });
  await gone('#strip-acts button[data-click="openRecordStudio"]', 'the strip still repeats the way to the studio');
  await page.click('#tb-rec-studio');
  await sleep(300);
  expect(await page.evaluate(() => state.appView) === 'studio', 'the «Студия» chip did not open the studio');
  await page.evaluate(() => { [window.isRecording, window.shellQuickRecord] = window.__recOrig; updateRecordButtonState(); switchAppView('home'); });
});

// Not recording, «Студия» stays in the capsule (asked by the user: no quick way to the studio without a recording): it
// opens the studio, where it is the current place, inert; the capsule leaves the top bar there
await step('studio entry without a recording', async () => {
  await page.evaluate(() => { switchAppView('libtable'); updateRecordButtonState(); });
  expect(await page.isVisible('#tb-rec-studio'), 'no «Студия» in the capsule while not recording');
  const w0 = await page.evaluate(() => document.getElementById('tb-rec-wrap').getBoundingClientRect().width);
  await page.click('#tb-rec-studio');
  await until(() => state.appView === 'studio', '«Студия» did not open the studio without a recording');
  await until(() => document.getElementById('tb-rec-wrap').getBoundingClientRect().width === 0, 'the capsule stays in the studio', 2000).catch(() => {});
  const r = await page.evaluate(() => [isRecording(), document.getElementById('tb-rec-studio').getAttribute('aria-current'),
    document.getElementById('tb-rec-wrap').getBoundingClientRect().width]);
  expect(!r[0] && r[1] === 'page' && r[2] === 0 && w0 > 0, `in the studio: recording, not current or the capsule still there: ${r} / ${w0}`);
  await page.evaluate(() => switchAppView('home'));
});

// The recording open: the red button of the player and the key Delete ask to delete it (asked by the user); not while typing
await step('delete from the open recording', async () => {
  await page.evaluate(async () => { switchAppView('library'); await openMeeting(1); });
  await until(() => !!state.activeMeeting && !document.getElementById('workspace-content').classList.contains('hidden'), 'the recording did not open');
  const ask = async (how) => {
    await how();
    await until(() => !!document.getElementById('del-dlg-title'), 'no question to delete');
    const r = await page.evaluate(() => document.getElementById('del-dlg-title').closest('[role=dialog]').textContent);
    await page.click('[role=dialog] button[data-a="no"]');
    await until(() => !document.getElementById('del-dlg-title'), 'the question did not close');
    return r;
  };
  // a second Delete over the question opens no other one (found in the audit: two questions, one over the other)
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('Delete');
  await until(() => !!document.getElementById('del-dlg-title'), 'no question to delete');
  await page.keyboard.press('Delete');
  await sleep(300);
  const stacked = await page.evaluate(() => document.querySelectorAll('#del-dlg-title').length);
  expect(stacked === 1, `Delete over the question opened another one: ${stacked}`);  // the step closes what is left
  await page.click('[role=dialog] button[data-a="no"]');
  await until(() => !document.getElementById('del-dlg-title'), 'the question did not close');
  const viaButton = await ask(() => page.click('#rp-delete-btn'));
  expect(viaButton.includes(await page.evaluate(() => state.activeMeeting.title)), `the button asked about another recording: ${viaButton}`);
  await page.evaluate(() => document.activeElement?.blur());
  await ask(() => page.keyboard.press('Delete'));
  // typing in the search of the text: Delete is the field's
  await page.focus('#transcript-search, input[type=search]').catch(() => {});
  const typing = await page.evaluate(() => /INPUT|TEXTAREA/.test(document.activeElement?.tagName || ''));
  if (typing) {
    await page.keyboard.press('Delete');
    await sleep(300);
    expect(!(await page.evaluate(() => !!document.getElementById('del-dlg-title'))), 'Delete in a text field asked to delete the recording');
  }
  expect(await page.evaluate(() => state.meetings.some(m => m.id === 1)), 'the recording was deleted by a cancel');
});

// «Показать в тексте» of the player docked under another page goes back to the text of the recording (found in the
// audit: with the tab of the text open behind, the page stayed)
await step('show in the text from the docked player', async () => {
  await page.evaluate(async () => { switchAppView('library'); await openMeeting(1); openRecordTab('transcript'); switchAppView('home'); });
  await until(() => state.appView === 'home', '«Сегодня» did not open');
  await page.evaluate(() => rpJumpToText((rpSegments()[1] || rpSegments()[0] || { start: 0 }).start));
  await until(() => state.appView === 'library' && state.activeWorkspaceTab === 'transcript', 'the text of the recording did not open');
  await page.evaluate(() => switchAppView('home'));
});

// Settings, «Автоматическая запись»: a tick of a call program is saved at once (found in the audit: never saved); the
// programs and the preset of calls are locked while calls are not recorded, Nemotron and the voices while the
// speakers are not separated. The answers of the server are stubbed: its settings stay as they are
await step('call programs saved, dependent rows locked', async () => {
  const sent = [];
  try {
    await page.route('**/api/calls/status', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ supported: true, running: true, mic_now: [] }) }));
    await page.route('**/api/settings', r => {
      if (r.request().method() !== 'POST') return r.continue();
      sent.push(r.request().postDataJSON().settings);
      return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.evaluate(() => openModal('settings'));
    await page.evaluate(() => fillCallSettings({ ...state.system.settings, call_auto_record: 'true', call_apps: 'zoom' }));
    await until(() => document.querySelectorAll('#call-apps input[data-call-app]').length > 0, 'no call programs in the settings');
    await page.evaluate(() => document.querySelector('#call-apps input[data-call-app="discord"]').click());
    for (let i = 0; i < 30 && !sent.some(x => 'call_apps' in x); i++) await sleep(100);
    const apps = (sent.find(x => 'call_apps' in x) || {}).call_apps;
    expect(apps === 'zoom,discord', `the tick of a call program was not saved: ${JSON.stringify(sent)}`);
    const locked = () => page.evaluate(() => [document.querySelector('#call-apps input').disabled, document.getElementById('set-call-preset').disabled,
      document.getElementById('set-voice-profiles').disabled, document.getElementById('nemotron-box').classList.contains('is-off')]);
    const on = await locked();
    await page.evaluate(() => ['set-call-record', 'set-diarization'].forEach(id => document.getElementById(id).click()));
    const off = await locked();
    await page.evaluate(() => ['set-call-record', 'set-diarization'].forEach(id => document.getElementById(id).click()));
    const back = await locked();
    expect(JSON.stringify([on, off, back]) === JSON.stringify([[false, false, false, false], [true, true, true, true], [false, false, false, false]]),
      `the rows under a switch turned off: ${JSON.stringify([on, off, back])}`);
    await page.evaluate(() => document.querySelector('#call-apps input[data-call-app="discord"]').click());
    await sleep(700);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.evaluate(() => closeModal('settings')).catch(() => {});
  }
});

// «Сегодня» counts the time in meetings so far (asked by the user): the calendar's meetings and the day's recordings,
// overlaps once, only the time gone by
await step('today counts the time in meetings', async () => {
  const r = await page.evaluate(() => {
    const p2 = n => String(n).padStart(2, '0'), at = d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:00`;
    const keep = state.meetings, now = Date.now();
    // 30 min from 50 min ago, and 30 min from 40 min ago (overlapping: 40 min together), and one still running (10 min gone)
    state.meetings = [{ id: 9921, duration: 1800, recorded_at: at(new Date(now - 50 * 60e3)) }, { id: 9922, duration: 1800, recorded_at: at(new Date(now - 40 * 60e3)) },
      { id: 9923, duration: 3600, recorded_at: at(new Date(now - 10 * 60e3)) }];
    const keepEv = home.events; home.events = [];
    const min = Math.round(tdMeetingMinutesToday());
    state.meetings = keep; home.events = keepEv;
    // today's day view, whatever an earlier step left (another day, the week)
    TD.cal.anchor = null; dbSave({ span: 'day' });
    switchAppView('home'); renderHomeNow();
    // only today counts: a check run just after midnight has less of the 50 minutes in today
    const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
    // a recording counts for the day it began on: after midnight the two begun yesterday drop out
    const since = (now - midnight) / 60e3;
    return [min, since >= 50 ? 50 : since >= 40 ? 40 : since >= 10 ? 10 : 0];
  });
  expect(Math.abs(r[0] - r[1]) <= 1, `the minutes in meetings: ${r[0]} (${Math.round(r[1])} expected: 40 overlapping, 10 of the running one, today's part)`);
  await until(() => [...document.querySelectorAll('.td-pill')].some(x => /на встречах/.test(x.textContent)), 'no «на встречах» in the head of «Сегодня»');
  // with a meeting of the calendar today: still the one pill of the time in meetings
  const pills = await page.evaluate(() => {
    const keep = [home.events, home.calConfigured], now = Date.now();
    home.events = [{ id: 'g32', title: 'Планёрка', s: new Date(now - 30 * 60e3), e: new Date(now + 15 * 60e3) }];
    home.calConfigured = true;
    const html = tdPillsHtml('day');
    [home.events, home.calConfigured] = keep;
    const box = document.createElement('div');
    box.innerHTML = html;
    return [...box.querySelectorAll('.td-pill')].map(x => [x.textContent, x.title]);
  });
  // today's head: the time actually spent in meetings, nothing else (asked by the user: no plan of the day, no hours
  // worked — they are in «Рабочий день»)
  expect(pills.length === 1 && /^на встречах/.test(pills[0][0]) && !pills[0][1], `the head of today: ${JSON.stringify(pills)}`);
});

// «Это другой человек» lists the names in alphabetical order (asked by the user): the speakers of the recording, then
// the other contacts, without the default names
// A capture that fails after the microphone was opened (the screen share cancelled) closes the microphone again, and
// the check of the sound in Settings never asks for a screen share (found in a review: the microphone stayed in use)
await step('a failed capture start frees the microphone', async () => {
  const r = await page.evaluate(async () => {
    const md = navigator.mediaDevices;
    const keep = [md.getUserMedia, md.getDisplayMedia];
    const opened = [];
    let shared = 0;
    md.getUserMedia = async () => {
      const c = new AudioContext();
      const s = c.createMediaStreamDestination().stream;
      opened.push(s);
      return s;
    };
    md.getDisplayMedia = async () => { shared++; throw new DOMException('cancelled', 'NotAllowedError'); };
    try {
      let failed = false;
      let said = '';
      try { await buildCaptureStream('both', ''); } catch (e) {
        failed = true;
        // the refusal is the screen's, not «no access to the microphone» (found on a PC)
        showMediaError(e);
        await new Promise(r => setTimeout(r, 300));
        const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(d => d.innerText.includes(t('recErrTitle'))).pop();
        said = dlg ? dlg.innerText : '';
        [...(dlg ? dlg.querySelectorAll('button') : [])].find(x => x.textContent.trim() === t('close'))?.click();
        for (let i = 0; i < 30 && dlg && dlg.isConnected; i++) await new Promise(r => setTimeout(r, 100));  // it leaves with a transition
      }
      const live = opened.flatMap(s => s.getTracks()).filter(tr => tr.readyState === 'live').length;
      // the check of the sound with the default preset («Звонок»: both sources)
      const before = shared;
      const got = await buildCaptureStream('both', '', true);
      got.acquiredStreams.forEach(s => s.getTracks().forEach(tr => tr.stop()));
      got.ctx.close();
      return { failed, live, shared: shared - before, screen: said.includes(t('recErrScreenDenied')), said };
    } finally {
      [md.getUserMedia, md.getDisplayMedia] = keep;
    }
  });
  expect(r.failed && r.live === 0, `the microphone after a failed start: ${JSON.stringify(r)}`);
  expect(r.shared === 0, `a screen share was asked: ${JSON.stringify(r)}`);
  expect(r.screen, `the refused screen share is told as: ${r.said}`);
});

// No new recording starts while the one before is still being saved (by any way: the studio, the bar, a call, the
// calendar): it lost its notes to the old one's finish (found in a review)
await step('no recording starts while the last one is saved', async () => {
  const r = await page.evaluate(async () => {
    state.recSaving = { title: 'Сохраняется' };
    const md = navigator.mediaDevices, keep = md.getUserMedia;
    let asked = 0;
    md.getUserMedia = async () => { asked++; throw new DOMException('no', 'NotAllowedError'); };
    try {
      const busy = recordingBusy();
      const bar = await shellRecordStart();
      await startLiveRecording();
      return { busy, bar, asked, recording: isRecording() };
    } finally {
      md.getUserMedia = keep;
      state.recSaving = null;
      document.querySelectorAll('.toast').forEach(t => t.remove());
    }
  });
  expect(r.busy && !r.bar && r.asked === 0 && !r.recording, `a start while saving: ${JSON.stringify(r)}`);
});

// The title being typed stays when the open recording is drawn again (its status changes while it is processed or analysed:
// found in a review, the input was reset and the rename lost)
await step('the title being typed survives a refresh', async () => {
  const r = await page.evaluate(async () => {
    switchAppView('library');
    await openMeeting(1);
    const input = document.getElementById('meeting-title-input');
    const old = input.value;
    input.focus();
    input.value = 'Новое название встречи';
    await selectMeeting(1, false);  // as the list does when the status changed
    const kept = input.value;
    input.value = old;
    input.blur();
    return { kept };
  });
  expect(r.kept === 'Новое название встречи', `the title typed after a refresh: ${JSON.stringify(r)}`);
});

// A moment asked before the player knew its file (a chapter, a dub track switched) is not applied to the next recording
// opened meanwhile: it started at the first one's moment and played by itself (found in a review)
await step('a pending seek stays with its file', async () => {
  const r = await page.evaluate(async () => {
    const a = document.createElement('audio');  // a player of its own: the page's one is left as it is
    const make = (sec) => { const ctx = new OfflineAudioContext(1, 8000 * sec, 8000); return ctx.startRendering(); };
    const wav = (buf) => {
      const d = buf.getChannelData(0), n = d.length, b = new ArrayBuffer(44 + n * 2), v = new DataView(b);
      const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
      w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
      v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
      w(36, 'data'); v.setUint32(40, n * 2, true);
      return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
    };
    const first = wav(await make(30)), second = wav(await make(30));
    a.src = first;
    whenMediaReady(a, () => { a.currentTime = 20; });  // asked for the first file
    a.src = second;  // another opened before it loaded
    await new Promise(res => a.addEventListener('loadedmetadata', res, { once: true }));
    await new Promise(res => setTimeout(res, 200));
    return { at: a.currentTime };
  });
  expect(r.at < 1, `the second file was moved to the first one's moment: ${JSON.stringify(r)}`);
});

// A server message is shown in the interface's language wherever it comes from (found in a review: answers read with
// res.json() showed their Russian detail in the English interface), and a check's list of errors as its messages
await step('server errors in the interface language', async () => {
  const r = await page.evaluate(() => {
    const keep = state.uiLang;
    state.uiLang = 'en';
    try {
      const shown = [];
      for (const msg of ['Запись уже обрабатывается', [{ msg: 'Field required' }], undefined]) {
        showError(msg);
        const texts = document.querySelectorAll('#toast .toast-error .toast-text');
        shown.push(texts[texts.length - 1].textContent);
      }
      return shown;
    } finally {
      state.uiLang = keep;
      document.querySelectorAll('#toast .toast').forEach(t => t.remove());
    }
  });
  expect(r[0] === 'The recording is already being processed' && r[1] === 'Field required' && r[2].length > 0,
    `the messages shown: ${JSON.stringify(r)}`);
});

// The microphone gone while recording (a headset dropped) is said at once: the recording went on with silence and the user
// found out after «Стоп» (found in a review); a check of the sound (not a recording) says nothing
await step('a microphone lost while recording is said', async () => {
  const r = await page.evaluate(async () => {
    const md = navigator.mediaDevices, keep = [md.getUserMedia, window.isRecording];
    md.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream;
    const said = () => [...document.querySelectorAll('#toast .toast-error .toast-text')].map(x => x.textContent);
    try {
      const got = await buildCaptureStream('mic', '');
      const track = got.acquiredStreams[0].getAudioTracks()[0];
      window.isRecording = () => false;
      track.dispatchEvent(new Event('ended'));
      const checking = said().length;
      window.isRecording = () => true;
      track.dispatchEvent(new Event('ended'));
      got.acquiredStreams.forEach(s => s.getTracks().forEach(tr => tr.stop()));
      got.ctx.close();
      return { checking, recording: said() };
    } finally {
      [md.getUserMedia, window.isRecording] = keep;
      document.querySelectorAll('#toast .toast').forEach(t => t.remove());
    }
  });
  expect(r.checking === 0 && r.recording.length === 1 && /Микрофон отключился/.test(r.recording[0]), `the warnings: ${JSON.stringify(r)}`);
});

// Notes typed during a recording that did not finish are saved with it by the server: the next recording does not get them
// too (found in a review); notes typed with no recording going on are kept for the next one
await step('notes of an unfinished recording stay with it', async () => {
  const r = await page.evaluate(() => {
    const keep = window.isRecording, ta = document.getElementById('studio-notes-input'), was = ta.value;
    try {
      ta.value = 'Заметка встречи А';
      window.isRecording = () => true;
      saveStudioNotesDraft();
      const during = studioNotesDraft();
      window.isRecording = () => false;
      ta.value = 'Подготовка к встрече';
      saveStudioNotesDraft();
      const before = studioNotesDraft();
      localStorage.setItem('verbaliox_studio_notes', 'Старый черновик');
      const plain = studioNotesDraft();
      return { during, before, plain };
    } finally {
      window.isRecording = keep;
      ta.value = was;
      localStorage.removeItem('verbaliox_studio_notes');
    }
  });
  expect(r.during === '' && r.before === 'Подготовка к встрече' && r.plain === 'Старый черновик', `the drafts: ${JSON.stringify(r)}`);
});

// The undo of a rename changes the recording it was made in (found in a review: «Отменить» pressed after another
// recording was opened renamed SPEAKER_00 there), and an answer arriving after a switch is not drawn as the open one
await step('rename undo stays with its recording', async () => {
  const meetings = await page.evaluate(async () => {
    const list = await fetch('/api/meetings').then(r => r.json());
    const out = [];
    for (const it of (list.items || list)) {
      const m = await fetch(`/api/meetings/${it.id}`).then(r => r.json());
      if ((m.speakers || {}).SPEAKER_00 && !m.transcribing) out.push(m);
      if (out.length === 2) break;
    }
    return out;
  });
  expect(meetings.length === 2, `two recordings with SPEAKER_00 are needed: ${meetings.length}`);
  const [a, b] = meetings.map(m => m.id);
  const sent = [];
  // the old name speaks in no other recording: no «the same person?» question
  await page.route('**/api/people/directory', r => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  const speakers = /\/api\/meetings\/\d+\/speakers$/;
  await page.route(speakers, r => {
    const id = Number(r.request().url().match(/meetings\/(\d+)\//)[1]);
    const name = r.request().postDataJSON().name;
    sent.push([id, name]);
    const m = meetings.find(x => x.id === id);
    const body = { ...m, speakers: { ...m.speakers, SPEAKER_00: { ...m.speakers.SPEAKER_00, name } } };
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  try {
    await page.evaluate(id => openMeeting(id), a);
    await until(id => state.activeMeeting && state.activeMeeting.id === id, 'recording A did not open', 5000, a);
    await page.evaluate(() => renameSpeaker('SPEAKER_00', 'Ника Тестова'));
    await until(() => document.querySelectorAll('.toast .toast-action').length > 0, 'no undo after the rename');
    await page.evaluate(id => openMeeting(id), b);
    await until(id => state.activeMeeting && state.activeMeeting.id === id, 'recording B did not open', 5000, b);
    await page.evaluate(() => [...document.querySelectorAll('.toast .toast-action')].pop().click());
    await sleep(600);
    expect(JSON.stringify(sent.map(x => x[0])) === JSON.stringify([a, a]), `the rename and its undo went to ${JSON.stringify(sent)} (A ${a}, B ${b})`);
    expect(await page.evaluate(id => state.activeMeeting.id === id, b), 'the undo put recording A in place of the open B');
  } finally {
    await page.unroute(speakers);
    await page.unroute('**/api/people/directory');
    await page.evaluate(() => document.querySelectorAll('.toast').forEach(t => t.remove()));
  }
});

await step('replace person names in alphabetical order', async () => {
  const r = await page.evaluate(async () => {
    switchAppView('library'); await openMeeting(1);
    const keep = [state.activeMeeting.speakers, contacts.list, window.loadContacts];
    state.activeMeeting.speakers = { A: { name: 'Олег' }, B: { name: 'Анна' }, C: { name: 'Участник 3' } };
    contacts.list = [{ kind: 'person', name: 'Яна' }, { kind: 'person', name: 'Борис' }, { kind: 'person', name: 'анна' }, { kind: 'team', name: 'Отдел' }];
    window.loadContacts = async () => {};
    await openReplacePersonMenu('Мария', { left: 100, bottom: 100 });
    const rows = [...document.querySelectorAll('#text-menu > *')].map(el => el.tagName === 'BUTTON' ? el.textContent.trim() : (el.classList.contains('tm-info') ? 'INFO' : '|'));
    closeTextMenu();
    [state.activeMeeting.speakers, contacts.list, window.loadContacts] = keep;
    return rows;
  });
  const names = r.slice(2, -2).join(',');
  expect(names === 'Анна,Олег,|,Борис,Яна', `the names are not in alphabetical groups: ${JSON.stringify(r)}`);
});

// Every list of people to pick from is in alphabetical order (asked by the user: «везде по алфавиту»): the case and
// «ё»/«е» do not separate names, in a Russian interface Cyrillic names come first, then Latin ones (as Intl orders
// them for ru-RU); the user («Я») stays first where pinned
await step('people lists in alphabetical order', async () => {
  const mixed = ['Яна Орлова', 'ёлкин Пётр', 'Zoe Kim', 'Борис Ким', 'Елкин Иван', 'алла Смирнова', 'Anna Lee', 'Ежов Олег'];
  const abc = 'алла Смирнова,Борис Ким,Ежов Олег,Елкин Иван,ёлкин Пётр,Яна Орлова,Anna Lee,Zoe Kim';
  // the assignee picker of a task: the people of its recording, then the others, each group in order
  const pick = await page.evaluate(names => {
    const keep = TK.data;
    TK.data = { ...keep, tasks: [{ id: 99001, meeting_id: 99, text: 'Проверка', who: '' }],
      meetings: { 99: { participants: ['Яна Орлова', 'Борис Ким', 'алла Смирнова'] } },
      people: names.map((name, i) => ({ name, kind: i % 3 ? 'part' : 'ext', open: i })), directory: [] };
    try {
      openTaskAssign(99001, { stopPropagation() {}, currentTarget: document.body });
      return [...document.querySelectorAll('#tk-pop .tk-pop-group')].map(g => [...g.querySelectorAll('.tk-grow')].map(x => x.textContent.trim()).join(','));
    } finally { tkClosePop(); TK.data = keep; }
  }, mixed);
  expect(pick.join('|') === 'алла Смирнова,Борис Ким,Яна Орлова|Ежов Олег,Елкин Иван,ёлкин Пётр,Anna Lee,Zoe Kim',
    `the assignee picker: ${JSON.stringify(pick)}`);
  // «Люди»: the user first, then everyone in order
  await page.evaluate(() => switchAppView('people'));
  await until(() => document.querySelectorAll('#pv-list .pv-row').length > 0, '«Люди» did not open');
  const people = await page.evaluate(names => {
    const keep = dir.items;
    dir.items = [...names.map(name => ({ name, kind: 'person', recordings: 1 })), { name: 'Мария Тест', kind: 'person', is_me: true }];
    try {
      drawPeopleView();
      return [...document.querySelectorAll('#pv-list .pv-row-t b')].map(b => b.firstChild.textContent.trim()).join(',');
    } finally { dir.items = keep; drawPeopleView(); }
  }, mixed);
  expect(people === `Мария Тест,${abc}`, `«Люди»: ${people}`);
  // «Участники» of a recording: the names of the datalist, «Кто был на встрече» and «Сопоставить голоса»
  await page.evaluate(() => { switchAppView('library'); openRecordTab('speakers'); return selectMeeting(1); });
  await until(() => spCtx.id === 1 && spCtx.data, 'the people of the recording were not read');
  const sp = await page.evaluate(names => {
    const keep = spCtx.data, m = state.activeMeeting;
    const ctx = { ...keep, names: names.map(name => ({ name, kind: 'person' })), attendees: names, attendees_saved: true, matching: null };
    try {
      spCtx.data = ctx;
      renderSpeakersPanel();
      const list = [...document.querySelectorAll('#sp-names option')].map(o => o.value).join(',');
      const fake = { id: m.id, status: 'completed', transcribing: false, speakers: { S1: { name: 'Участник 1' } } };
      spRenderAttendees(fake, ctx);
      const match = [...document.querySelectorAll('#sp-attendees .sp-match-row .sp-chip:not(.sp-chip-other)')].map(c => c.textContent.trim()).join(',');
      spRenderAttendees({ ...fake, transcribing: true }, ctx);
      // each chip removes its own name: the index it carries is of the list as it was typed
      const chips = [...document.querySelectorAll('#sp-att-chips .sp-att-chip')].map(c => {
        const i = JSON.parse(c.querySelector('.sp-att-x').getAttribute('data-click-args'))[0];
        return c.firstChild.textContent.trim() === names[i] ? c.firstChild.textContent.trim() : `!${i}`;
      }).join(',');
      return { list, match, chips };
    } finally { spCtx.data = keep; renderSpeakersPanel(); }
  }, mixed);
  expect(sp.list === abc && sp.match === abc && sp.chips === abc, `«Участники»: ${JSON.stringify(sp)}`);
});

// «Обработка» as the chip of the top strip and the load of the status bar: the chip opens its drawer at the right edge
// under the strip, the load its window next to it; Escape and a click outside close them
await step('queue and load windows', async () => {
  expect(await page.locator('#rail-jobs').count() === 0, 'the rail still has its «Очередь»');
  await page.evaluate(() => { state.queue = [{ id: 9902, state: 'running', kind: 'transcribe', title: 'Тест', progress: 40, position: 0 }]; renderQueueChip(); });
  expect(await page.isVisible('#q-btn'), 'no chip while a job runs');
  await page.click('#q-btn');
  await sleep(300);
  expect(await page.isVisible('#q-pop'), 'the drawer did not open');
  const r = await page.evaluate(() => [document.getElementById('q-pop').getBoundingClientRect(), document.getElementById('app-strip').getBoundingClientRect()].map(x => [x.top, x.right, x.bottom]));
  expect(Math.abs(r[0][0] - r[1][2]) < 2 && Math.abs(r[0][1] - page.viewportSize().width) < 2, `the drawer is not under the strip at the right edge: ${JSON.stringify(r)}`);
  await page.keyboard.press('Escape');
  await gone('#q-pop', 'Escape did not close the drawer');
  await page.evaluate(() => { state.queue = []; clearTimeout(qd.doneTimer); qd.doneTimer = null; qd.chip = ''; renderQueueChip(); });
  await page.click('#sb-load');
  await sleep(500);
  expect(await page.isVisible('#load-pop'), 'the load window did not open');
  expect((await page.textContent('#load-pop')).includes('CPU'), 'the load window has no processor');
  await page.mouse.click(700, 26);
  await gone('#load-pop', 'a click outside did not close the load window');
});

// The language and the dashboard follow the server, not only this origin's localStorage: when 8765 is
// busy the app starts on another port, whose storage is empty (audit: an English user got Russian)
await step('language from the server', async () => {
  await page.evaluate(() => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { ui_lang: 'en', ui_dashboard: JSON.stringify({ period: 'month' }) } }) }));
  await page.evaluate(() => localStorage.clear());  // a launch on another port
  await page.reload();
  let lang = '';
  for (let i = 0; i < 40 && lang !== 'en'; i++) { await sleep(150); lang = await page.evaluate(() => state.uiLang); }
  expect(lang === 'en', 'the language of the server was not taken');
  expect(await page.evaluate(() => dbPrefs().period) === 'month', 'the dashboard layout of the server was not taken');
  // the first-run wizard of the fresh data folder opens a moment after the language: waited for, then removed
  // (removed before it opened, it covered the page for the steps after this one)
  for (let i = 0; i < 30 && !(await page.evaluate(() => !!document.getElementById('first-run-wizard'))); i++) await sleep(100);
  await page.evaluate(() => { document.getElementById('first-run-wizard')?.remove(); setUILanguage('ru'); dbSave({ period: 'week' }); });
  // the layout is saved 0.8 s after the last change: waited for, up to 5 s on a busy machine
  let kept = [];
  for (let i = 0; i < 25 && !(kept[0] === 'ru' && kept[1] === 'week'); i++) {
    await sleep(200);
    kept = await page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => [d.settings.ui_lang, JSON.parse(d.settings.ui_dashboard).period]));
  }
  expect(kept[0] === 'ru' && kept[1] === 'week', `a choice on the page was not kept on the server: ${kept}`);
});

// The strip: a failed calendar answer is not asked again at once (its redraw asked again: a request loop)
await step('strip back-off', async () => {
  let calls = 0;
  await page.route('**/api/calendar/range*', r => { calls++; return r.fulfill({ status: 404, body: '{}' }); });
  await page.evaluate(() => { strip.at = 0; strip.failAt = 0; renderStrip(); });
  await sleep(2000);
  await page.evaluate(() => { renderStrip(); renderStrip(); });
  await sleep(300);
  await page.unroute('**/api/calendar/range*');
  expect(calls >= 1 && calls <= 2, `the strip asked the calendar ${calls} times in 2 s after a failure`);
  await page.evaluate(() => { strip.failAt = 0; });
});

// Opening a recording, then back on the open one before the answer: the open one wins and the screen takes input
// again (the pending state of the first stayed: the text hidden and the screen inert)
await step('pending race', async () => {
  await page.evaluate(() => openMeeting(1));
  await sleep(1200);
  await page.route(/\/api\/meetings\/2$/, async r => { await new Promise(f => setTimeout(f, 1200)); await r.continue(); });
  await page.evaluate(() => { selectMeeting(2); selectMeeting(1); });
  await sleep(1300);  // the late answer for recording 2 has come
  await until(() => state.pendingMeetingId == null && !document.getElementById('workspace-content').classList.contains('rec-pending'),
    'the screen stayed pending', 5000).catch(() => {});  // the expect below says how it stayed
  await page.unroute(/\/api\/meetings\/2$/);
  const st = await page.evaluate(() => {
    const box = document.getElementById('workspace-content');
    return { pending: state.pendingMeetingId, cls: box.classList.contains('rec-pending'), inert: box.inert, id: state.activeMeeting && state.activeMeeting.id };
  });
  expect(st.pending == null && !st.cls && !st.inert && st.id === 1, `the screen stayed pending: ${JSON.stringify(st)}`);
});

const queueChipStep = async () => {
  const r = await page.evaluate(() => {
    const m = state.meetings[0];
    state.queue = [{ id: 9951, state: 'running', kind: 'transcribe', title: m.title, progress: 30, position: 1 }];  // not a recording of the list: its own percent
    renderQueueChip();
    const el = document.getElementById('q-btn');
    return { hidden: el.classList.contains('hidden'), ring: !!el.querySelector('.q-ring'), text: el.querySelector('.q-long')?.textContent || '' };
  });
  expect(!r.hidden && r.ring && /\b30%/.test(r.text), `the chip of a job running: ${JSON.stringify(r)}`);
  await page.evaluate(() => document.getElementById('q-btn').click());
  await sleep(300);
  expect(await page.isVisible('#q-pop'), 'the chip does not open the drawer');
  // the job ends: «Готово» for a moment, then the chip says nothing is in work (it stays: the queue opens at any time,
  // asked by the user); the drawer stays, saying so, with its pause
  await page.evaluate(() => { state.queue = []; renderQueueChip(); renderQueueDrawer(); });
  expect(/q-done/.test(await page.getAttribute('#q-btn', 'class')), 'no «Готово»');
  // «Готово» stays 2.6 s (queue.js doneTimer): up to 5 s on a slow runner
  await until(() => document.getElementById('q-btn').classList.contains('q-idle'), 'the chip stayed at «Готово»', 5000);
  expect(await page.isVisible('#q-btn'), 'no chip with nothing in work');
  expect(await page.isVisible('#q-pop .qd-empty'), `the drawer does not say the queue is empty: ${await queueState()}`);
  const idle = await page.evaluate(() => ({ chip: document.querySelector('#q-btn .q-long').textContent.trim(),
    empty: document.querySelector('#q-pop .qd-empty b').textContent.trim(), pause: !!document.querySelector('#q-pop #qd-pause') }));
  expect(idle.chip === 'Очередь пуста' && idle.empty === 'Ничего нет в работе' && idle.pause, `nothing in work: ${JSON.stringify(idle)}`);
  await page.evaluate(() => closeQueueDrawer());
  await page.click('#q-btn');
  await sleep(300);
  expect(await page.isVisible('#q-pop .qd-empty'), 'the chip with nothing in work does not open the queue');
  await page.evaluate(() => { state.queuePaused = true; renderQueueChip(); renderQueueDrawer(); });
  const paused = await page.evaluate(() => [document.querySelector('#q-btn .q-long').textContent.trim(), document.getElementById('qd-pause').checked]);
  expect(paused[0] === 'Пауза' && paused[1], `paused with nothing in work: ${JSON.stringify(paused)}`);
  await page.evaluate(() => { state.queuePaused = false; renderQueueChip(); closeQueueDrawer(); });
  // what a job made by hand makes is its row's name (app/transcriber.run_section_job)
  const names = await page.evaluate(() => ['analysis', 'tasks', 'title', 'check', undefined].map(what => queueKindLabel({ kind: 'analysis', hand: !!what, what })));
  expect(JSON.stringify(names) === JSON.stringify(['Анализ', 'Поиск задач', 'Название по содержанию', 'Проверка анализа', 'Анализ после встречи']), `the names of the analysis rows: ${names}`);
  // cancelled: no «Готово»
  await page.evaluate(() => { const m = state.meetings[0]; state.queue = [{ id: m.id, state: 'running', kind: 'analysis', title: m.title, progress: 3, position: 1 }]; renderQueueChip(); queueCancelled(); renderQueueChip(); state.queue = []; renderQueueChip(); });
  expect(/q-idle/.test(await page.getAttribute('#q-btn', 'class')), '«Готово» after a cancel');
  // never visible: no «Готово»
  await page.evaluate(() => { state.queue = []; renderQueueChip(); });
  expect(/q-idle/.test(await page.getAttribute('#q-btn', 'class')), '«Готово» with nothing before');
};

// The chip «Обработка»: the ring, the step and the percent of the job running; «Готово» only after a chip in sight and
// not after a cancel; the drawer stays open with the queue empty
await step('queue chip', async () => {
  // the server's own queue stays out: a real job of an earlier step (waiting for a model on a slow network) filled the
  // drawer, and the empty state was not there (found by CI runs at one hour of an evening)
  const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/queue', r => json(r, []));
  await page.route('**/api/queue/paused', r => json(r, { paused: false, meeting: false, hold: {} }));
  try { await queueChipStep(); } finally {
    await page.unroute('**/api/queue');
    await page.unroute('**/api/queue/paused');
  }
});

// «Не мешать на встречах»: the queue's window tells a meeting going on from the pause after it, the pause counts
// down; a held transcription starts now after the question «Расшифровать» asks during a meeting (reported by the
// user: «ждёт конца встречи» under a voice note with no meeting going on)
// Two asks of the queue at once, the older answered last: the newer one stays (the window said «Идёт встреча» in the
// pause after the meeting when a poll begun during it came back late)
await step('queue: an older answer does not win', async () => {
  const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  let n = 0;
  await page.route('**/api/queue', r => json(r, []));
  await page.route('**/api/queue/paused', async r => {
    const first = ++n === 1;
    if (first) await new Promise(f => setTimeout(f, 800));
    return json(r, first ? { paused: false, meeting: true, hold: { kind: 'meeting' } }
      : { paused: false, meeting: true, hold: { kind: 'pause', left: 100, until: Date.now() / 1000 + 100 } });
  });
  try {
    await page.evaluate(() => { loadQueue(); return new Promise(f => setTimeout(f, 100)).then(() => loadQueue()); });
    await sleep(1200);
    expect(await page.evaluate(() => holdPause()), 'the older answer (a meeting) came last and was taken over the pause');
  } finally {
    await page.unroute('**/api/queue');
    await page.unroute('**/api/queue/paused');
    await page.evaluate(() => loadQueue());
  }
});

await step('queue window meeting states', async () => {
  let hold = { kind: 'meeting', reason: 'recording' };
  const ran = [];
  const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/queue', r => json(r, [{ id: 9911, state: 'waiting', kind: 'transcribe', title: 'Заметка к планёрке', progress: 0, position: 1 },
    { id: 9912, state: 'waiting', kind: 'translate', lang: 'en', title: 'Обзор квартала', progress: 0, position: 2 }]));
  await page.route('**/api/queue/paused', r => json(r, { paused: false, meeting: true, hold }));
  await page.route('**/api/queue/*/run-now', r => { ran.push(r.request().url()); return json(r, { ok: true }); });
  try {
    await page.evaluate(() => { strip.kind = 'free'; return loadQueue(); });
    expect((await page.textContent('#q-btn .q-long')).includes('Ждут конца встречи'), 'the chip does not say a meeting goes on');
    await page.click('#q-btn');
    await sleep(300);
    let sub = await page.textContent('#q-pop .qd-hold');
    expect(sub.startsWith('Идёт встреча'), `the window during a meeting: ${sub}`);
    // only the transcription waits for the meeting: «Начать сейчас» under it alone
    expect(await page.locator('#q-pop .qd-go').count() === 1, 'no «Начать сейчас» on the transcription alone');
    expect((await page.textContent('#q-pop .qd-go')).trim() === 'Начать сейчас', 'the button text');
    // the pause after the meeting: its time left, counting down
    hold = { kind: 'pause', reason: 'recording', until: Date.now() / 1000 + 100, left: 100 };
    await page.evaluate(() => loadQueue());
    sub = await page.textContent('#q-pop .qd-hold');
    expect(/^Пауза после встречи · 1:(40|39)/.test(sub), `the window during the pause: ${sub} / ${await queueState()}`);
    expect(/^Пауза после встречи 1:(40|39)/.test((await page.textContent('#q-btn .q-long')).trim()), 'the chip does not count the pause');
    expect(/начнётся через 1:(40|39)/.test(await page.textContent('#q-pop .qd-next .qd-row')), 'the item does not count the pause');
    await sleep(2100);
    sub = await page.textContent('#q-pop .qd-hold');
    expect(/^Пауза после встречи · 1:3\d/.test(sub), `the pause does not count down: ${sub}`);
    // «Начать сейчас»: the question first; «Отмена» starts nothing, «Да, начать сейчас» starts it
    await page.click('#q-pop .qd-go');
    await sleep(300);
    expect((await page.textContent('[role="dialog"] .vx-dlg')).includes('Пауза после встречи'), 'no question before the start');
    await page.click('[role="dialog"] button[data-a="no"]');
    await sleep(300);
    expect(ran.length === 0, 'started without «Да»');
    hold = { kind: 'meeting', reason: 'call' };
    await page.evaluate(() => loadQueue());
    if ((await hid('#q-pop'))) await page.click('#q-btn');  // a click in the question closes it, as «Отменить всё»
    await sleep(300);
    await page.click('#q-pop .qd-go');
    await sleep(300);
    expect((await page.textContent('[role="dialog"] .vx-dlg')).includes('Идёт встреча'), 'the question during a meeting');
    await page.click('[role="dialog"] button[data-a="yes"]');
    await sleep(400);
    expect(ran.length === 1 && /\/api\/queue\/9911\/run-now$/.test(ran[0]), `run-now: ${ran}`);
    await page.evaluate(() => closeQueueDrawer());
  } finally {
    await page.unroute('**/api/queue');
    await page.unroute('**/api/queue/paused');
    await page.unroute('**/api/queue/*/run-now');
    await page.evaluate(() => loadQueue().catch(() => {}));
  }
});

// «Фоновая обработка» (app/queue_window.py): the automatic jobs wait until the computer is free or for the schedule;
// the chip, the drawer and its item say which, and «Начать сейчас» lets one go after the question
await step('queue window background reason', async () => {
  let win = { kind: 'schedule', from: '19:00' };
  const ran = [];
  const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/queue', r => json(r, [{ id: 9921, state: 'waiting', kind: 'transcribe', title: 'Обзор квартала', progress: 0, position: 1, window: true },
    { id: 9922, state: 'waiting', kind: 'translate', lang: 'en', title: 'Планёрка отдела', progress: 0, position: 2, window: false }]));
  await page.route('**/api/queue/paused', r => json(r, { paused: false, meeting: false, hold: {}, window: win }));
  await page.route('**/api/queue/*/run-now', r => { ran.push(r.request().url()); return json(r, { ok: true }); });
  try {
    await page.evaluate(() => { strip.kind = 'free'; return loadQueue(); });
    expect((await page.textContent('#q-btn .q-long')).includes('Ждут расписания: с 19:00'), `the chip: ${await page.textContent('#q-btn .q-long')}`);
    await page.click('#q-btn');
    await sleep(300);
    const sub = await page.textContent('#q-pop .qd-hold');
    expect(sub.startsWith('Расшифровка и анализ ждут расписания: с 19:00'), `the window: ${sub}`);
    const rows = await page.$$eval('#q-pop .qd-next .qd-val', els => els.map(e => e.textContent.trim()));
    expect(rows[0] === 'ждёт расписания: с 19:00', `the held item: ${rows}`);
    expect(rows[1] !== rows[0], `the translation does not wait for the schedule: ${rows}`);
    expect(await page.locator('#q-pop .qd-go').count() === 1, '«Начать сейчас» on the held item alone');
    if (process.env.SHOTS) await page.locator('#q-pop').screenshot({ path: `${process.env.SHOTS}/queue-when-window-schedule.png` });
    await page.click('#q-pop .qd-go');
    await sleep(300);
    const dlg = await page.textContent('[role="dialog"] .vx-dlg');
    expect(dlg.includes('Фоновая обработка') && dlg.includes('Ждёт расписания'), `the question: ${dlg}`);
    await page.click('[role="dialog"] button[data-a="yes"]');
    await sleep(400);
    expect(ran.length === 1 && /\/api\/queue\/9921\/run-now$/.test(ran[0]), `run-now: ${ran}`);
    win = { kind: 'idle' };
    await page.evaluate(() => loadQueue());
    expect((await page.textContent('#q-btn .q-long')).includes('Ждут свободного компьютера'), 'the chip while the computer is busy');
    if ((await hid('#q-pop'))) await page.click('#q-btn');
    await sleep(300);
    expect((await page.textContent('#q-pop .qd-next .qd-val')).trim() === 'ждёт, пока компьютер свободен', 'the item while the computer is busy');
    if (process.env.SHOTS) await page.locator('#q-pop').screenshot({ path: `${process.env.SHOTS}/queue-when-window-idle.png` });
    await page.evaluate(() => closeQueueDrawer());
  } finally {
    await page.unroute('**/api/queue');
    await page.unroute('**/api/queue/paused');
    await page.unroute('**/api/queue/*/run-now');
    await page.evaluate(() => loadQueue().catch(() => {}));
  }
});

// «Настройки → Общие → Фоновая обработка»: the rows of the condition chosen, saved at once; its list sits where the
// other lists of the tab sit
await step('background processing settings', async () => {
  await page.evaluate(() => openModal('settings', 'general'));
  await sleep(400);
  const shown = id => page.evaluate(x => { const el = document.getElementById(x); return !!el && !el.classList.contains('hidden') && !!el.offsetParent; }, id);
  try {
    await page.selectOption('#set-queue-when', 'always');
    await sleep(200);
    expect(!(await shown('queue-load-row')) && !(await shown('queue-schedule-row')), '«Сразу» shows no condition');
    await page.selectOption('#set-queue-when', 'schedule');
    await sleep(200);
    expect(await shown('queue-schedule-row') && !(await shown('queue-load-row')), '«По расписанию» shows the schedule alone');
    await page.selectOption('#set-queue-from', '20:00');
    await page.selectOption('#set-queue-to', '07:30');
    let saved = {};
    for (let i = 0; i < 40 && !(saved.queue_when === 'schedule' && saved.queue_from === '20:00' && saved.queue_to === '07:30'); i++) {
      await sleep(150);
      saved = await page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => d.settings));
    }
    expect(saved.queue_when === 'schedule' && saved.queue_from === '20:00' && saved.queue_to === '07:30',
      `not saved: ${saved.queue_when} ${saved.queue_from} ${saved.queue_to}`);
    await page.selectOption('#set-queue-when', 'idle_or_schedule');
    await sleep(200);
    expect(await shown('queue-schedule-row') && await shown('queue-load-row'), 'either shows both conditions');
    // the list at the right edge as the other lists of the tab (measured, not by eye)
    const edges = await page.evaluate(() => ['set-queue-when', 'set-economy-for', 'set-queue-to', 'set-queue-gpu-max']
      .map(id => Math.round(document.getElementById(id).getBoundingClientRect().right)));
    expect(edges.every(x => Math.abs(x - edges[0]) <= 1), `the right edges: ${edges}`);
    // the time and the percent lists of one width, the label column of the load row not squeezed
    const w = await page.evaluate(() => ['set-queue-from', 'set-queue-to', 'set-queue-cpu-max', 'set-queue-gpu-max']
      .map(id => Math.round(document.getElementById(id).getBoundingClientRect().width)));
    expect(w.every(x => x === w[0]), `the widths: ${w}`);
    const text = await page.evaluate(() => Math.round(document.querySelector('#queue-load-row .sx-row-text').getBoundingClientRect().width));
    expect(text >= 200, `the text of the load row is squeezed to ${text}px`);
    if (process.env.SHOTS) {
      await page.evaluate(() => document.getElementById('set-queue-when').closest('.settings-card').scrollIntoView({ block: 'center' }));
      await sleep(200);
      await page.locator('#set-queue-when >> xpath=ancestor::div[contains(@class,"settings-card")]').screenshot({ path: `${process.env.SHOTS}/queue-when-settings.png` });
    }
  } finally {
    await page.selectOption('#set-queue-when', 'always').catch(() => {});
    await sleep(600);
    await page.evaluate(() => closeModal('settings')).catch(() => {});
  }
});

// Menus: one open at a time, a second press of the button closes its menu, Esc closes the menu on top only (one
// Esc closed «Нагрузка» and left the settings; «Показатели» and the drawer at once)
await step('one menu at a time', async () => {
  await page.evaluate(() => switchAppView('libtable')); await sleep(500);
  await page.click('#tb-rec-more'); await sleep(200);
  expect(await page.isVisible('#rec-menu'), 'rec menu did not open');
  await page.click('#strip-import-more'); await sleep(250);
  expect(await page.isVisible('#imp-menu'), 'import menu did not open');
  await gone('#rec-menu', '«● Запись ▾» stayed open with «Импорт ▾»');
  await page.click('#strip-import-more'); await sleep(250);
  await gone('#imp-menu', 'a second click did not close «Импорт ▾»');
  await page.click('#tb-rec-more'); await sleep(200);
  await page.click('#tb-rec-more'); await sleep(250);
  await gone('#rec-menu', 'a second click did not close «● Запись ▾»');
  await page.click('#tb-rec-more'); await sleep(200);
  await page.keyboard.press('Escape'); await sleep(200);
  await gone('#rec-menu', 'Esc did not close «● Запись ▾»');
});
await step('esc closes the top layer only', async () => {
  await page.evaluate(() => switchAppView('settings')); await sleep(600);
  const view = await page.evaluate(() => state.appView);
  await page.click('#sb-load'); await sleep(300);
  expect(await page.isVisible('#load-pop'), 'no load window');
  await page.keyboard.press('Escape'); await sleep(300);
  const after = await page.evaluate(() => state.appView);
  expect((await hid('#load-pop')) && after === view, `Esc: load ${await page.isVisible('#load-pop')}, view ${view} → ${after}`);
  // the recording's menus: Esc and a second click
  await page.evaluate(() => openMeeting(1)); await sleep(1200);
  await page.click('[data-click="openActiveRecordingMenu"]'); await sleep(250);
  expect(await page.isVisible('#recording-context-menu'), 'no ⋯ menu');
  await page.click('[data-click="openActiveRecordingMenu"]'); await sleep(350);
  await gone('#recording-context-menu', 'a second click did not close ⋯');
  await page.click('[data-click="openActiveRecordingMenu"]'); await sleep(250);
  await page.keyboard.press('Escape'); await sleep(350);
  await gone('#recording-context-menu', 'Esc did not close ⋯');
  // «Обзор»: «Показатели» over the drawer, one Esc each
  await page.evaluate(() => switchAppView('dashboard')); await sleep(1200);
  await page.evaluate(() => dbOpenDetail('meetings')); await sleep(600);
  await page.evaluate(() => dbKpiPanel()); await sleep(300);
  const st = () => page.evaluate(() => [DB.kpiCfg, !!DB_DETAIL.kind]);
  const s0 = await st();
  await page.keyboard.press('Escape'); await sleep(300);
  const s1 = await st();
  expect(s0[0] && s0[1] && !s1[0] && s1[1], `one Esc: ${JSON.stringify([s0, s1])}`);
  await page.keyboard.press('Escape'); await sleep(300);
  expect(!(await st())[1], 'the second Esc did not close the drawer');
  await page.evaluate(() => toggleDashEdit()); await sleep(300);
  await page.keyboard.press('Escape'); await sleep(300);
  expect(!(await page.evaluate(() => DB.edit)), 'Esc did not leave «Настроить»');
});

// The window «Фичи» (asked by the user): a drawer at the right edge over any section, opened from «Все фичи ▾» of
// «Обзор», «Фича ▾» of «Записи», the chip «Фича:» of a recording and the card «Фичи» of «Словарь»; a feature is
// made and renamed in it, Esc and a second click on its opener close it
await step('features drawer', async () => {
  const poll = async (f, what, ms = 4000) => {
    for (let t = 0; t < ms; t += 100) { if (await page.evaluate(f)) return; await sleep(100); }
    throw new Error(what);
  };
  const open = () => page.evaluate(() => featureDrawerOpen());
  await page.evaluate(() => switchAppView('dashboard')); await sleep(1200);
  await page.click('#db-feature-btn'); await sleep(250);
  await page.click('#text-menu button:has-text("Управлять фичами")');
  await poll(() => featureDrawerOpen(), '«Управлять фичами…» of «Обзор» did not open the drawer');
  await poll(() => document.getElementById('ft-drawer').getAnimations().every(a => a.playState === 'finished'), 'the drawer did not settle');
  const box = await page.evaluate(() => {
    const r = document.getElementById('ft-drawer').getBoundingClientRect(), s = document.getElementById('app-strip').getBoundingClientRect();
    return { w: Math.round(r.width), right: Math.round(window.innerWidth - r.right), top: Math.round(r.top - s.bottom), z: +getComputedStyle(document.getElementById('ft-drawer')).zIndex };
  });
  expect(box.w >= 370 && box.w <= 390 && box.right === 0 && box.top === 0 && box.z > 30 && box.z < 50, `the drawer's place: ${JSON.stringify(box)}`);
  await page.fill('#ft-dr-new', 'Окно фич');
  await page.click('#ft-dr-add');
  await poll(() => document.querySelector('#ft-dr-list .ft-dr-on')?.textContent.includes('Окно фич'), 'the new feature is not chosen in the list');
  const rows = await page.evaluate(() => [...document.querySelectorAll('#ft-dr-list .ft-dr-row')].map(r => Math.round(r.getBoundingClientRect().height)));
  expect(rows.every(h => h === 36), `rows not 36 px: ${rows}`);
  const fields = await page.evaluate(() => [...document.querySelectorAll('#ft-dr-form input.ft-dr-in')].map(i => Math.round(i.getBoundingClientRect().height)));
  expect(fields.length === 3 && fields.every(h => h === 32), `fields not 32 px: ${fields}`);
  await page.fill('#ft-dr-form [data-key="name"]', 'Окно фич 2');
  await page.keyboard.press('Tab');
  await poll(() => (state.features || []).some(f => f.name === 'Окно фич 2') && document.querySelector('#ft-dr-list .ft-dr-on')?.textContent.includes('Окно фич 2'), 'the rename did not reach the list');
  await page.keyboard.press('Escape');
  await poll(() => document.getElementById('ft-drawer').classList.contains('hidden'), 'Esc did not close the drawer');
  // «Записи»: «Фича ▾»
  await page.evaluate(() => switchAppView('libtable')); await sleep(600);
  await openFilters('#lt-filter-btn', '#lt-flt-pop');
  await page.click('#lt-flt-pop [data-flt-features]');
  await poll(() => featureDrawerOpen(), '«Управлять фичами…» of «Записи» did not open the drawer');
  expect(await page.evaluate(() => document.querySelector('#ft-dr-list .ft-dr-on')?.textContent.includes('Окно фич 2')), 'the chosen feature was lost');
  // «Словарь»: the card stays, «В отдельном окне» opens and a second press closes (the drawer covers the button:
  // pressed from the keyboard)
  await page.evaluate(() => switchAppView('dict')); await sleep(700);
  expect(await page.isVisible('#ft-dict-list') && await page.evaluate(() => document.querySelector('#ft-dict-list').textContent.includes('Окно фич 2')), 'the card «Фичи» of «Словарь» lacks the feature');
  await page.focus('#dc-ft-open');
  await page.keyboard.press('Enter');
  await poll(() => document.getElementById('ft-drawer').classList.contains('hidden'), 'a second click on the opener did not close the drawer');
  await page.click('#dc-ft-open');
  await poll(() => featureDrawerOpen(), '«В отдельном окне» did not open the drawer');
  await page.keyboard.press('Escape');
  await poll(() => document.getElementById('ft-drawer').classList.contains('hidden'), 'Esc did not close the drawer in «Словарь»');
  // the chip «Фича:» of a recording: «Изменить фичу…» chooses its feature
  const fid = await page.evaluate(() => state.features.find(f => f.name === 'Окно фич 2').id);
  await page.evaluate(id => fetch('/api/meetings/2/features', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [id] }) }), fid);
  await page.evaluate(() => { switchAppView('library'); return openMeeting(2); }); await sleep(1500);
  await page.click(`#meeting-features [data-ft="${fid}"]`); await sleep(400);
  await page.click('#tk-pop button:has-text("Изменить фичу")');
  await poll(() => featureDrawerOpen(), '«Изменить фичу…» did not open the drawer');
  expect(await page.evaluate(id => document.querySelector('#ft-dr-list .ft-dr-on')?.dataset.fid === String(id), fid), 'the feature of the recording is not chosen');
  await page.keyboard.press('Escape');
  await poll(() => document.getElementById('ft-drawer').classList.contains('hidden'), 'Esc did not close the drawer over a recording');
  expect(!(await open()), 'the drawer is still open');
  // the captions on the whole window go over everything: the drawer does not stay above them
  await page.evaluate(() => { switchAppView('studio'); openFeatureDrawer(); });
  await poll(() => featureDrawerOpen(), 'the drawer did not open over the studio');
  await page.evaluate(() => toggleStudioFocus(true));
  await poll(() => document.getElementById('ft-drawer').classList.contains('hidden'), 'the drawer stayed over the captions on the whole window');
  await page.evaluate(() => { toggleStudioFocus(false); switchAppView('home'); });
  await sleep(300);
  await page.evaluate(id => fetch(`/api/features/${id}`, { method: 'DELETE' }).then(() => loadFeatures()), fid);
});

// A stopped recording whose mix waits for the end of a meeting: the card says why and counts down, not 1 %
// «после встречи» for two minutes (reported by the user); the row shows the time left in place of the percent
await step('mix wait countdown', async () => {
  const meeting = await page.evaluate(() => fetch('/api/meetings/3').then(r => r.json()));
  const waitEnd = Date.now() / 1000 + 100;
  Object.assign(meeting, { id: 9902, title: 'Запись 14-05', status: 'mixing', progress: 1, mix_wait: waitEnd, mix_deleting: false,
    stage_text: 'Сведение дорожек: пауза на случай следующей встречи', segments: [], summaries: {}, transcript_versions: [], duration: 0 });
  await page.route(/\/api\/meetings\/9902(\/|\?|$)/, r => /\/api\/meetings\/9902(\?|$)/.test(r.request().url())
    ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(meeting) }) : r.fulfill({ status: 404, body: '{}' }));
  // the list the page polls (library.js pollMeetingsLoop) holds the row too: else a redraw drops it mid-step
  await page.route(/\/api\/meetings(\?.*)?$/, async r => {
    const headers = { ...r.request().headers() };
    delete headers['if-none-match'];  // always the whole list, so the row is added to it
    const res = await r.fetch({ headers });
    const list = await res.json().catch(() => null);
    if (!Array.isArray(list)) return r.fulfill({ response: res });
    const { segments, ...row } = meeting;
    if (!list.some(x => x.id === 9902)) list.unshift({ ...row, mix_wait: meeting.mix_wait });
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(list) });
  });
  await page.evaluate(m => {
    const row = { ...m };
    delete row.segments;
    state.meetings.unshift(row);
    renderMeetingsSidebar();
    return openMeeting(9902);
  }, meeting);
  const sub = () => page.textContent('#tx-rc-sub');
  await until(() => /^Начнётся через 1:[34]\d — пауза/.test(document.getElementById('tx-rc-sub')?.textContent || ''),
    'the card does not count down', 6000).catch(() => {});  // the expect below says what it shows
  const first = await sub();
  expect(/^Начнётся через 1:[34]\d — пауза/.test(first), `the card does not count down: «${first}»`);
  expect((await page.textContent('#tx-rc-title')) === 'Сведение дорожек', 'the card is not the mix');
  expect(!(await page.textContent('#tx-rc-pct')), 'the card still shows a percent');
  await until(f => (document.getElementById('tx-rc-sub')?.textContent || '') !== f, 'the countdown does not move', 5000, first);
  // the row of «Записи» counts down too (the old sidebar's list is not drawn: audit K19)
  const slot = await page.evaluate(async () => {
    const back = state.appView;
    switchAppView('libtable');
    await new Promise(r => setTimeout(r, 300));
    const text = document.querySelector('#lt-body [data-mid="9902"] [data-mix-until]')?.textContent || '';
    switchAppView(back);
    await new Promise(r => setTimeout(r, 300));
    return text;
  });
  expect(/^Сведение · 1:[34]\d$/.test(slot), `the row shows no time left: «${slot}»`);
  // a meeting going on: no countdown, the reason
  await page.evaluate(() => {
    for (const m of [state.activeMeeting, state.meetings.find(x => x.id === 9902)]) m.mix_wait = 0;
    renderMeetingsSidebar();
    renderTxModelBar();
  });
  expect((await sub()) === 'Начнётся после встречи', `during a meeting: «${await sub()}»`);
  expect(await page.isVisible('#tx-rc-mixnow'), '«Свести сейчас» is not offered while the mix waits');
  // which meeting holds it, and «Свести сейчас» lets it go (asked by the user: «откуда эта пауза»)
  await page.evaluate(() => { state.activeMeeting.mix_why = { kind: 'calendar', title: 'Планёрка', end: '11:30' }; renderTxModelBar(); });
  expect((await sub()) === 'Начнётся после встречи «Планёрка» (до 11:30)', `the meeting is not named: «${await sub()}»`);
  if (shots) await page.screenshot({ path: `${shots}/mix-wait-why.png` });
  let asked = '';
  await page.route('**/api/meetings/9902/mix-now', r => {
    asked = r.request().method();
    meeting.mix_wait = null;  // as the server: the mix starts, so the page's next poll no longer shows the wait
    r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.click('#tx-rc-mixnow');
  for (let i = 0; i < 30 && (asked !== 'POST' || await page.isVisible('#tx-rc-mixnow')); i++) await sleep(100);
  expect(asked === 'POST', '«Свести сейчас» did not ask the server');
  await gone('#tx-rc-mixnow', '«Свести сейчас» is still offered after the mix started');
  await page.evaluate(() => { delete state.activeMeeting.mix_why; });
  await page.evaluate(() => {
    state.activeMeeting.mix_wait = Date.now() / 1000 + 100;
    renderTxModelBar();
  });
});

await step('mix wait cleanup', async () => {
  await page.evaluate(() => {
    state.meetings = state.meetings.filter(m => m.id !== 9902);
    state.activeMeeting = null;
    renderMeetingsSidebar();
    return openMeeting(1);
  });
  await page.unroute(/\/api\/meetings\/9902(\/|\?|$)/);
  await page.unroute(/\/api\/meetings(\?.*)?$/);
  await sleep(800);
});

// A bulk delete that fails says why, in the server's words (reported by the user: only «возможно, они сейчас
// обрабатываются» was shown, for recordings whose mix waited)
await step('bulk delete reason', async () => {
  const why = 'Запись обрабатывается: обработка отменяется, удалите её через несколько секунд.';
  await page.route(/\/api\/meetings\/[12](\?|$)/, r => r.request().method() === 'DELETE'
    ? r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ detail: why }) }) : r.continue());
  const toast = await page.evaluate(async () => {
    const ask = window.confirmDeleteDialog;
    window.confirmDeleteDialog = async () => ({});
    state.multi = new Set([1, 2]);
    try { await bulkDelete(); } finally { window.confirmDeleteDialog = ask; }
    return document.getElementById('toast').textContent;
  });
  await page.unroute(/\/api\/meetings\/[12](\?|$)/);
  expect(toast.includes(`Не удалось удалить записей: 2. ${why}`), `the reason is not shown: «${toast}»`);
  expect(!toast.includes('возможно'), 'the guess is still shown');
  expect(await page.evaluate(() => [1, 2].every(id => state.meetings.some(m => m.id === id))), 'a recording went');
});

// The citations of an answer as the server reads them (app/library_qa.cited_numbers): the ranges [1-3] / [5–6] /
// [2, 4-5] give a link for each source, count in the list of the sources and leave the history sent with a follow-up
await step('citation ranges', async () => {
  const r = await page.evaluate(() => {
    const src = k => ({ n: k, meeting_id: 1, title: `Встреча ${k}`, start: 10 * k, text: `фрагмент ${k}` });
    const byN = Object.fromEntries([1, 2, 3, 4, 5, 6].map(k => [k, src(k)]));
    const box = document.createElement('div');
    box.textContent = 'Итог [1-3], сроки [5–6] и [2, 4-5]; ещё [9].';
    linkifyCitations(box, byN, 0);
    const chat = { items: [{ question: 'q', status: 'done', data: { found: true, answer: 'Итог [1-3] и [2, 4-5].' } }, {}] };
    return { links: [...box.querySelectorAll('.lib-cite')].map(b => b.textContent).join(','), rest: box.textContent.includes('[9]'),
      cited: [...citedNumbers('Итог [1-3], сроки [5–6] и [2, 4-5].')].sort().join(','), history: assistantHistory(chat, chat.items[1])[0].answer };
  });
  expect(r.links === '1,2,3,5,6,2,4,5' && r.rest, `the ranges are not links: ${JSON.stringify(r)}`);
  expect(r.cited === '1,2,3,4,5,6', `the ranges are not counted: ${r.cited}`);
  expect(r.history === 'Итог и.', `the history keeps the citations: ${r.history}`);
});

// A brief cites whole meetings: its marks name the meeting's date, not «▶ 00:00» (reported by the user)
await step('brief cites whole meetings', async () => {
  const r = await page.evaluate(() => {
    const item = { data: { mode: 'brief', sources: [{ n: 1, meeting_id: 1, title: 'Планёрка', date: '2026-11-12', start: 0, whole: true, text: '' }] } };
    const moment = { data: { sources: [{ n: 1, meeting_id: 1, title: 'Планёрка', date: '2026-11-12', start: 75, text: 'фраза' }] } };
    return [asRefLabel(item.data.sources[0], item), asRefLabel(moment.data.sources[0], moment), asRefTip(item.data.sources[0], item),
      asRefLabel({ n: 1, date: '2026-11-12', start: 0 }, { data: { mode: 'digest' } })];
  });
  expect(r[0] === '12.11' && r[1] === '01:15' && r[3] === '12.11', `the marks: ${JSON.stringify(r)}`);
  expect(r[2].includes('Планёрка') && !r[2].includes('00:00'), `the tooltip: ${r[2]}`);
});

// A speaker's name in the analysis is a button (asked by the user: «not that Дмитрий»): its menu renames the
// speaker or puts another person in its place, and the analysis shows the new name at once
await step('name chip in the analysis', async () => {
  await page.evaluate(() => { switchAppView('library'); openMeeting(1); });
  await sleep(1200);
  await page.evaluate(() => { switchWorkspaceTab('summary'); selectSummaryTab('protocol'); });
  await sleep(600);
  const chip = page.locator('#summary-content .name-ref', { hasText: 'Олег' }).first();
  await chip.click();
  await sleep(300);
  const items = await page.$$eval('#text-menu button', els => els.map(e => e.textContent.trim()));
  expect(items.includes('Переименовать участника…') && items.includes('Это другой человек…'), `the menu: ${items.join(' | ')}`);
  await page.locator('#text-menu button', { hasText: 'Это другой человек…' }).click();
  for (let i = 0; i < 30 && !(await page.locator('#text-menu button', { hasText: 'Другое имя…' }).count()); i++) await sleep(100);
  await page.locator('#text-menu button', { hasText: /^Мария$/ }).click();
  let text = '';
  for (let i = 0; i < 30 && !/готовит Мария/.test(text); i++) { await sleep(100); text = await page.textContent('#summary-content'); }
  expect(/готовит Мария/.test(text), 'the analysis does not show the other person');
  const back = await page.evaluate(async () => { await updateSpeaker('SPEAKER_01', 'Олег', null); return document.querySelector('#summary-content').textContent; });
  expect(/готовит Олег/.test(back), 'the name did not come back');
});

// The language of the analysis (found by the user: an English recording got its summary in English after the
// transcription and in Russian when made again from the page): the «Язык» chip of «Анализ» shows the summary's
// language. Choosing another one keeps it for the recording and lights «Пересоздать на английском» without making
// anything (asked by the user); that button makes the summary in it (the request names it; app/analysis_lang.py)
await step('analysis language chip', async () => {
  await page.evaluate(() => { switchAppView('library'); openMeeting(1); });
  await until(() => state.activeMeeting && state.activeMeeting.id === 1 && (state.activeMeeting.segments || []).length > 0, 'the recording did not open', 8000);
  await page.evaluate(() => { switchWorkspaceTab('summary'); selectSummaryTab('protocol'); });
  await until(() => !!document.getElementById('an-lang-chip'), 'no language chip');
  const shown = await page.textContent('#an-lang-chip');
  expect(/Русский/.test(shown), `the chip: ${shown}`);
  const en = await page.evaluate(() => langName('en'));  // the name in the interface's language
  const sums = await page.evaluate(() => state.activeMeeting.summaries);
  const sent = [];
  const route = '**/api/meetings/1/summary';
  await page.route(route, r => {
    const b = r.request().postDataJSON();
    sent.push(b);
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ key: 'protocol', summary: sums.protocol, summaries: sums,
      lang: b.lang, analysis_lang: b.lang, analysis_lang_next: b.lang, summary_lang: b.lang }) });
  });
  await page.evaluate(() => { window.__aiAvailable = aiAvailable; window.aiAvailable = () => true; });  // no Ollama here
  try {
    // as after an answer of another route put in place of the recording: no analysis_lang_next in it
    await page.evaluate(() => { delete state.activeMeeting.analysis_lang_next; });
    await page.click('#an-lang-chip');
    await until(() => !!document.querySelector('#text-menu'), 'the list of languages did not open');
    const items = await page.$$eval('#text-menu button', els => els.map(e => e.textContent.trim()));
    expect(items[0] === 'По умолчанию · Русский' && items.includes(en) && items.includes('Русский'), `the list: ${items.join(' | ')}`);
    await page.locator('#text-menu button', { hasText: new RegExp(`^${en}$`) }).click();
    await until(x => (document.getElementById('an-lang-chip')?.textContent || '').includes(x), 'the chip does not show English', 5000, en);
    await sleep(800);
    expect(!sent.length, `the choice made the summary by itself: ${JSON.stringify(sent)}`);
    const kept = await page.evaluate(() => fetch('/api/meetings/1').then(r => r.json()).then(m => m.analysis_lang));
    expect(kept === 'en', `the recording's choice: ${kept}`);
    const btn = () => page.evaluate(() => { const b = document.getElementById('an-regen-btn'); return { text: b.textContent.trim(), lit: b.classList.contains('an-btn-primary') }; });
    let b = await btn();
    expect(b.lit && b.text.endsWith('Пересоздать на английском'), `the button after the choice: ${JSON.stringify(b)}`);
    // the list again: the choice lit, the summary's language marked
    await page.click('#an-lang-chip');
    await until(() => !!document.querySelector('#text-menu'), 'the list did not open again');
    const marked = await page.$$eval('#text-menu button.tm-on', els => els.map(e => e.textContent.trim()));
    expect(marked.length === 1 && marked[0] === en, `the list after the choice: ${marked.join(' | ')}`);
    await page.evaluate(() => closeTextMenu());
    // the button makes it, in the language chosen
    await page.click('#an-regen-btn');
    for (let i = 0; i < 50 && !sent.length; i++) await sleep(100);
    expect(sent.length === 1 && sent[0].lang === 'en' && sent[0].template === 'protocol', `the request: ${JSON.stringify(sent)}`);
    await until(() => /Пересоздать анализ$/.test((document.getElementById('an-regen-btn')?.textContent || '').trim()), 'the button did not come back after the summary was made', 8000);
    b = await btn();
    expect(!b.lit, `the button after the summary: ${JSON.stringify(b)}`);
  } finally {
    await page.unroute(route);
    await page.evaluate(async () => {
      window.aiAvailable = window.__aiAvailable;
      await fetch('/api/meetings/1/analysis-lang', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lang: '' }) });
      Object.assign(state.activeMeeting, { analysis_lang: '', summary_lang: 'ru' });
    });
  }
});

// A section made while the list refreshes the recording (its status changes as the section is made: a new copy of it
// is put in place): the answer goes into the copy open now and is drawn (found in a review: it went into the old copy)
await step('section made during a refresh is shown', async () => {
  await page.evaluate(() => { switchAppView('library'); openMeeting(1); });
  await until(() => state.activeMeeting && state.activeMeeting.id === 1 && (state.activeMeeting.segments || []).length > 0, 'the recording did not open', 8000);
  await page.evaluate(() => { switchWorkspaceTab('summary'); selectSummaryTab('protocol'); });
  const sums = await page.evaluate(() => state.activeMeeting.summaries);
  const fresh = 'Протокол, сделанный заново для проверки обновления.';
  let release;
  const held = new Promise(r => { release = r; });
  const route = '**/api/meetings/1/summary';
  await page.route(route, async r => {
    await held;
    await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ key: 'protocol', summaries: { ...sums, protocol: fresh } }) });
  });
  await page.evaluate(() => { window.__aiAvailable = aiAvailable; window.aiAvailable = () => true; });
  try {
    await page.evaluate(() => { createAnalysisSection('protocol'); });
    await until(() => state.anBusy && state.anBusy.has('1:protocol'), 'the section did not start');
    // the list's refresh: a new copy of the same recording in place
    await page.evaluate(() => { state.activeMeeting = JSON.parse(JSON.stringify(state.activeMeeting)); });
    release();
    await until(x => (state.activeMeeting.summaries || {}).protocol === x, 'the answer did not reach the recording open now', 5000, fresh);
    await until(x => (document.getElementById('summary-content')?.textContent || document.body.textContent).includes(x), 'the new section is not drawn', 5000, fresh);
  } finally {
    release();
    await page.unroute(route);
    await page.evaluate(m => { window.aiAvailable = window.__aiAvailable; state.activeMeeting.summaries = m; renderSummaryPanel(); }, sums);
  }
});

// The names in a brief: the speakers of the recordings it cites are buttons; «Это другой человек…» renames the
// speaker there and in the answer's text
await step('name chip in a brief', async () => {
  await page.evaluate(() => switchAppView('ask'));
  await sleep(500);
  await page.evaluate(async () => {
    for (let i = 0; i < 30 && !ASSIST.loaded; i++) await new Promise(res => setTimeout(res, 100));
    assistantNewChat();
    currentChat().items.push({ id: 993, question: 'Бриф', scope: state.askScope, scopeLabel: '', status: 'done', at: new Date().toISOString(),
      data: { found: true, mode: 'brief', answer: '- **Олег** готовит список [1]\n- Анна посмотрит сроки [2], Анна Петрова в копии',
        sources: [{ n: 1, meeting_id: 2, title: 'Созвон по проекту', date: '2026-11-20', start: 0, whole: true, text: '' },
          { n: 2, meeting_id: 3, title: 'Разбор итогов недели', date: '2026-11-21', start: 0, whole: true, text: '' }] } });
    renderAssistant();
  });
  await sleep(300);
  const chips = await page.$$eval('#ask-thread [data-as-answer="993"] .name-ref', els => els.map(e => e.textContent));
  expect(chips.join() === 'Олег,Анна', `the chips: ${chips.join()}`);  // «Анна Петрова» is someone else
  await page.locator('#ask-thread .name-ref', { hasText: 'Анна' }).click();
  await sleep(300);
  const items = await page.$$eval('#text-menu > *', els => els.map(e => e.textContent.trim()));
  expect(items.some(x => x.startsWith('Созвон по проекту')) && items.some(x => x.startsWith('Разбор итогов недели')), `the menu: ${items.join(' | ')}`);
  await page.locator('#text-menu button', { hasText: 'Это другой человек…' }).click();
  for (let i = 0; i < 30 && !(await page.locator('#text-menu button', { hasText: 'Другое имя…' }).count()); i++) await sleep(100);
  await page.locator('#text-menu button', { hasText: /^Мария$/ }).click();
  let r = null;
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    r = await page.evaluate(async () => ({ answer: assistantFindItem(993).data.answer,
      spk: (await fetch('/api/meetings/3').then(x => x.json())).speakers.SPEAKER_02.name }));
    if (r.answer.includes('Мария посмотрит') && r.spk === 'Мария') break;
  }
  expect(r.answer === '- **Олег** готовит список [1]\n- Мария посмотрит сроки [2], Анна Петрова в копии' && r.spk === 'Мария', `after: ${JSON.stringify(r)}`);
  await page.evaluate(async () => {
    for (const id of [2, 3]) await fetch(`/api/meetings/${id}/speakers`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ speaker_id: 'SPEAKER_02', name: 'Анна' }) });
    const chat = currentChat();
    chat.items = chat.items.filter(i => i.id !== 993);
    renderAssistant();
  });
});

// A caption line keeps the name it was given while Teams' recent lines slide on (reported by the user: names came
// and went and the captions jumped)
await step('caption names stay', async () => {
  const r = await page.evaluate(() => {
    const keep = [_recStartTime, stPeople.teams];
    try {
      _recStartTime = Date.now() - 20e3;
      const ln = { text: 'давайте посмотрим план', wall: Date.now() - 10e3, wallEnd: Date.now() - 8e3 };
      stPeople.teams = { recent: [{ at: 9, name: 'Анна Смирнова', text: 'давайте посмотрим план' }] };
      const first = capSpeaker(ln);
      stPeople.teams = { recent: [] };  // the line Teams matched slid out of its recent ones
      return [first, capSpeaker(ln)];
    } finally { [_recStartTime, stPeople.teams] = keep; }
  });
  expect(r[0] === 'Анна Смирнова' && r[1] === 'Анна Смирнова', `the name did not stay: ${JSON.stringify(r)}`);
});

// «Нагрузка недели» on a Wednesday at noon: the hours passed and the hours ahead apart in the head, the days to
// come and the rest of today drawn as planned (grey, not hatched), «по плану» in their hints, the days above the
// norm by fact and by plan (reported by the user: the meetings still ahead of the week read as hours already spent).
// The week before: a tick at its hours of each day, in place, and the difference beside the day's hours
// The load window: Verbaliox's share of the GPU, «≈» apart from the number (glued to «0» it read as «8»)
await step('load window: the GPU share of Verbaliox reads plainly', async () => {
  const v = await page.evaluate(() => [0.31, 0.01, 0, null].map(g => {
    const box = document.createElement('div');
    box.innerHTML = ldRowsHtml({ cpu_percent: 5 }, { gpu_gb: g, gpu_exact: false }, { used_gb: 2, total_gb: 8 }, null, null, null);
    return box.querySelectorAll('.ld-mine')[1].textContent;
  }));
  expect(v[0] === '≈\u00A00,3 ГБ' && v[1] === '< 0,1 ГБ' && v[2] === '0 ГБ' && v[3] === '—', `the GPU share: ${JSON.stringify(v)}`);
});

await step('load of the week: plan', async () => {
  const p2 = await browser.newPage({ viewport: { width: 1300, height: 860 }, timezoneId: 'Europe/Berlin' });
  try {
    await p2.clock.install({ time: new Date('2026-11-25T12:00:00+01:00') });
    const ev = (d, a, b) => ({ title: 'Встреча', start: `2026-11-${d}T${a}:00`, end: `2026-11-${d}T${b}:00`, all_day: false });
    const week = { configured: true, recordings: [], holidays: {}, events: [
      ev(23, '10:00', '12:00'), ev(23, '14:00', '15:30'),  // Monday: 3.5 h
      ev(24, '09:00', '14:00'),                            // Tuesday: 5 h, above the norm of 4
      ev(25, '10:00', '11:00'), ev(25, '14:00', '16:00'),  // today: 1 h passed, 2 h ahead
      ev(26, '10:00', '11:00'),                            // Thursday: 1 h planned
      ev(27, '09:00', '14:00'),                            // Friday: 5 h planned, above the norm by plan
    ] };
    const last = { configured: true, recordings: [], holidays: {}, events: [
      ev(16, '10:00', '12:00'),                            // Monday: 2 h
      ev(17, '08:00', '11:00'), ev(17, '12:00', '15:00'),  // Tuesday: 6 h
      ev(18, '10:00', '13:00'),                            // Wednesday: 3 h, as this one
      ev(20, '09:00', '13:00'),                            // Friday: 4 h
    ] };
    // the answer by the range asked: this week, or the one before
    await p2.route('**/api/calendar/range*', r => {
      const start = new URL(r.request().url()).searchParams.get('start') || '';
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(start.startsWith('2026-11-16') ? last : week) });
    });
    await p2.goto(`${base}/?token=${token}`);
    await p2.waitForTimeout(1500);
    await p2.evaluate(() => { document.getElementById('first-run-wizard')?.remove(); setUILanguage('ru'); dbSave({ norm: 4, charts: { ...(dbPrefs().charts || {}), load: 'col' } }); resetDashboard(); switchAppView('dashboard'); });
    let got = null;
    for (let i = 0; i < 40 && !(got && got.cols === 5); i++) {
      await p2.waitForTimeout(150);
      got = await p2.evaluate(() => {
        const w = document.querySelector('#db-grid .db-w-load');
        if (!w) return null;
        const cols = [...w.querySelectorAll('.dbc-col')];
        return { head: (w.querySelector('.db-load-sum') || {}).textContent, cols: cols.length,
          plan: cols.map(c => c.querySelector('i').classList.contains('plan')), done: cols.map(c => !!c.querySelector('.dbc-done')),
          tips: cols.map(c => c.title), note: (w.querySelector('.db-load-over') || {}).textContent };
      });
    }
    expect(got && got.cols === 5, `the widget did not draw the week: ${JSON.stringify(got)}`);
    expect(got.head === 'Во встречах: 9,5 ч · впереди 8 ч', `the head: «${got.head}»`);
    expect(JSON.stringify(got.plan) === '[false,false,true,true,true]', `the planned columns: ${got.plan}`);
    expect(JSON.stringify(got.done) === '[false,false,true,false,false]', `today's hours passed are not solid: ${got.done}`);
    expect(/по плану/.test(got.tips[4]) && !/по плану/.test(got.tips[0]) && /впереди 2 ч/.test(got.tips[2]), `the hints: ${got.tips.join(' | ')}`);
    expect(got.note === 'Сверх нормы: вт; по плану: пт', `the note: «${got.note}»`);
    // the week before: in the hints, the differences beside the hours, the ticks at their hours (the scale is the
    // largest of the norm, the days and the days before: 6 h), the plan a solid grey and Friday's part above the
    // norm framed apart
    const cmp = async () => {
      for (let i = 0; i < 40; i++) {
        const r = await p2.evaluate(() => {
          const w = document.querySelector('#db-grid .db-w-load');
          const cols = [...w.querySelectorAll('.dbc-col')];
          const tick = c => { const s = c.querySelector('.dbc-prev'); if (!s) return null; const a = c.getBoundingClientRect(), b = s.getBoundingClientRect(); return (a.bottom - (b.top + b.bottom) / 2) / a.height; };
          const plan = w.querySelector('.dbc-col i.plan'), cs = plan && getComputedStyle(plan);
          return { tips: cols.map(c => c.title), dx: [...w.querySelectorAll('.dbc-dxs .dbc-dx')].map(x => x.textContent), ticks: cols.map(tick),
            planBg: cs && cs.backgroundColor, planImg: cs && cs.backgroundImage, ovp: cols.map(c => !!c.querySelector('.dbc-ovp')),
            key: [...w.querySelectorAll('.dbc-key span')].map(x => x.textContent) };
        });
        if (r.dx.length) return r;
        await p2.waitForTimeout(150);
      }
      return null;
    };
    const c = await cmp();
    expect(c && JSON.stringify(c.dx) === '["+1,5","−1","","+1","+1"]', `the differences: ${JSON.stringify(c && c.dx)}`);
    expect(c.tips[1] === 'вт, 24 нояб.: 5 ч · прошлая неделя 6 ч (−1)', `the hint with the week before: «${c.tips[1]}»`);
    const want = [2, 6, 3, null, 4].map(h => h && h / 6);
    expect(c.ticks.every((v, i) => (want[i] == null ? v == null : Math.abs(v - want[i]) < 0.03)), `the ticks of the week before: ${JSON.stringify(c.ticks)}`);
    expect(c.planBg === 'rgb(99, 99, 102)' && c.planImg === 'none', `the plan is not a solid grey: ${c.planBg} ${c.planImg}`);
    expect(JSON.stringify(c.ovp) === '[false,false,false,false,true]', `the planned part above the norm: ${c.ovp}`);
    expect(JSON.stringify(c.key) === '["прошло","по плану","прошлая неделя"]', `the key: ${c.key}`);
    // the other looks: the planned bars, the grey parts of the ring, the dashed line; in the bars the ticks in place,
    // the hours in one column and the differences in another
    const looks = {};
    for (const k of ['bar', 'ring', 'line']) {
      await p2.evaluate(kind => setDashChart('load', kind), k);
      looks[k] = await p2.evaluate(() => {
        const w = document.querySelector('#db-grid .db-w-load');
        return w.querySelectorAll('.dbc-hb-t b.plan, .dbc-ring-plan, .dbc-lg-bar u.plan, .dbc-plot i.plan, .dbc-l-line.plan').length;
      });
      if (k === 'bar') {
        const b = await p2.evaluate(() => {
          const w = document.querySelector('#db-grid .db-w-load');
          const rows = [...w.querySelectorAll('.dbc-hb')];
          const right = sel => rows.map(r => Math.round(r.querySelector(sel).getBoundingClientRect().right));
          const ticks = rows.map(r => { const t = r.querySelector('.dbc-hb-t'), s = t.querySelector('.dbc-prev'); if (!s) return null; const a = t.getBoundingClientRect(), x = s.getBoundingClientRect(); return ((x.left + x.right) / 2 - a.left) / a.width; });
          return { v: right('.dbc-hb-v'), dx: right('.dbc-dx'), ticks, text: rows.map(r => r.querySelector('.dbc-dx').textContent) };
        });
        expect(new Set(b.v).size === 1 && new Set(b.dx).size === 1 && b.dx[0] > b.v[0], `the hours and the differences out of their columns: ${JSON.stringify(b)}`);
        expect(b.ticks.every((v, i) => (want[i] == null ? v == null : Math.abs(v - want[i]) < 0.03)), `the ticks of the bars: ${JSON.stringify(b.ticks)}`);
        expect(JSON.stringify(b.text) === '["+1,5","−1","","+1","+1"]', `the differences of the bars: ${b.text}`);
      }
    }
    expect(looks.bar === 3 && looks.ring >= 6 && looks.line >= 4, `the other looks: ${JSON.stringify(looks)}`);
    await p2.evaluate(() => { setUILanguage('en'); dbRedrawWidget('load'); });
    const en = await p2.evaluate(() => document.querySelector('#db-grid .db-w-load .db-load-sum').textContent);
    expect(en === 'In meetings: 9.5 h · ahead 8 h', `the head in English: «${en}»`);
    await p2.evaluate(() => { setDashChart('load', 'col'); setUILanguage('ru'); });
    await p2.waitForTimeout(800);  // the language is kept on the server before the page closes
  } finally { await p2.close(); }
});

// Stored markup (the dashboard's saved summary, a translation's language from a restored backup) cannot run
// a page function: the summary is sanitized again when shown, and a failed image may only call its fallback;
// a stored colour goes into a style only as a colour
await step('stored markup runs nothing', async () => {
  const r = await page.evaluate(async () => {
    window.vxProbeHit = 0;
    window.vxProbe = function vxProbe() { window.vxProbeHit += 1; };
    const html = sanitizedHtml('<p>ok</p><img src="/nope.png" data-error="vxProbe"><button data-click="vxProbe">x</button>');
    const box = document.createElement('div');
    box.innerHTML = '<img src="/nope-2.png" data-error="vxProbe"><img class="vx-fb" src="/nope-3.png" data-error="removeElement" data-error-args=\'[{"$": "el"}]\'>';
    document.body.appendChild(box);
    await new Promise(res => setTimeout(res, 800));
    const left = box.querySelectorAll('img').length, fallback = !box.querySelector('.vx-fb');
    box.remove();
    const colors = [cssColor('#0A84FF'), cssColor('red;background:url(//x)', '#8E8E93'), cssColor('#abc')];
    return { html, hit: window.vxProbeHit, left, fallback, colors };
  });
  expect(JSON.stringify(r.colors) === '["#0A84FF","#8E8E93","#abc"]', `a stored colour went into a style as it was: ${r.colors}`);
  expect(!/data-|<img|<button/.test(r.html) && r.html.includes('<p>ok</p>'), `the saved summary keeps markup: ${r.html}`);
  expect(r.hit === 0, 'a failed image ran a page function that is no fallback');
  expect(r.fallback && r.left === 1, 'the fallback of a failed image did not run');
});

// --- The audit of the page (a review by another assistant): each finding fixed is held here ---

// A brief or a digest is kept with its conversation: it was never saved and was gone after a reload
await step('digest is saved with its conversation', async () => {
  let saved = '';
  const digest = /\/api\/library\/digest$/, chats = /\/api\/assistant\/chats$/;
  await page.route(digest, r => r.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ found: true, mode: 'digest', answer: 'Итог недели: решения приняты.', sources: [] }) }));
  await page.route(chats, r => {
    if (r.request().method() !== 'PUT') return r.continue();
    saved = r.request().postData() || '';
    return r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok": true}' });
  });
  try {
    await page.evaluate(async () => {
      switchAppView('ask');
      await assistantLoad();
      const off = window.assistantModelOff;
      window.assistantModelOff = () => false;
      try { await makeDigest(7); } finally { window.assistantModelOff = off; }
    });
    const end = Date.now() + 4000;
    while (!saved.includes('Итог недели') && Date.now() < end) await sleep(100);
  } finally { await page.unroute(digest); await page.unroute(chats); }
  expect(saved.includes('Итог недели: решения приняты.'), 'the digest was not saved');
});

// A bulk action that is not a deletion says what failed, not «Не удалось удалить записей»
await step('bulk action errors name no deletion', async () => {
  const route = /\/api\/meetings\/1\/title$/;
  await page.route(route, r => r.request().method() === 'PATCH'
    ? r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ detail: 'Название слишком длинное' }) }) : r.continue());
  let toast = '';
  try {
    toast = await page.evaluate(async () => {
      const ask = window.askText, sel = window.libSelectedInOrder;
      window.askText = async () => 'Итоги {n}';
      window.libSelectedInOrder = () => state.meetings.filter(m => m.id === 1);
      document.getElementById('toast').innerHTML = '';
      try { await bulkRename(); } finally { window.askText = ask; window.libSelectedInOrder = sel; }
      return document.getElementById('toast').textContent;
    });
  } finally { await page.unroute(route); }
  expect(toast.includes('Не выполнено для записей: 1. Название слишком длинное') && !toast.includes('удалить'), `the message: «${toast}»`);
});

// The models popover before the setting of unloading is read: it threw «idle is not defined»
await step('models popover without the unload setting', async () => {
  const r = await page.evaluate(() => {
    const s = (state.system && state.system.settings) || {};
    const had = s.idle_unload_minutes;
    delete s.idle_unload_minutes;
    let err = '';
    try { toggleModelsPop(); } catch (e) { err = e.message; } finally { s.idle_unload_minutes = had; }
    const text = document.querySelector('#models-pop .mp-idle-btn')?.textContent || '';
    closeModelsPop();
    return { err, text };
  });
  expect(!r.err && r.text, `the popover: ${JSON.stringify(r)}`);
});

// Captions switched off while they start: what the start gets is stopped (a server session, a worklet and a timer
// went on for the rest of the recording)
await step('captions stopped while they start', async () => {
  const calls = [];
  const start = /\/api\/live\/start$/, sess = /\/api\/live\/audit-race\//;
  await page.route(start, async r => {
    await new Promise(res => setTimeout(res, 700));
    await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ session: 'audit-race' }) });
  });
  await page.route(sess, r => { calls.push(r.request().url()); return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); });
  let r;
  try {
    r = await page.evaluate(async () => {
      const ctx = new AudioContext();
      const stream = ctx.createMediaStreamDestination().stream;
      const run = startLiveCaptions(ctx, stream).catch(e => e.message);
      stopLiveCaptions();
      const err = await run;
      await new Promise(res => setTimeout(res, 300));
      const out = { err: err || '', session: liveCap.session, timer: liveCap.timer, node: !!liveCap.node, starting: !!liveCap.starting };
      ctx.close();
      return out;
    });
  } finally { await page.unroute(start); await page.unroute(sess); }
  expect(!r.session && !r.timer && !r.node && !r.starting && !r.err, `the captions after the stop: ${JSON.stringify(r)}`);
  expect(calls.some(u => u.endsWith('/audit-race/stop')), `the server session was not stopped: ${calls.join(', ')}`);
});

// A refusal is said: «Расшифровать заново…» and a new title showed success whatever the server answered
await step('refusals are not shown as success', async () => {
  const re = /\/api\/meetings\/1\/(reconfigure|title)$/;
  await page.route(re, r => ['POST', 'PATCH'].includes(r.request().method())
    ? r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ detail: 'Запись обрабатывается' }) }) : r.continue());
  let r;
  try {
    r = await page.evaluate(async () => {
      switchAppView('library');
      await openMeeting(1);
      document.getElementById('toast').innerHTML = '';
      state.contextMeetingId = 1;
      ctxOpenReconfigureModal();
      for (let i = 0; i < 50 && !document.getElementById('recog-dlg'); i++) await new Promise(res => setTimeout(res, 100));
      document.querySelector('#recog-dlg input[value="one"]').click();
      document.querySelector('#recog-dlg button[data-a="ok"]').click();
      for (let i = 0; i < 50 && !document.getElementById('toast').textContent; i++) await new Promise(res => setTimeout(res, 100));
      const open = !!document.getElementById('recog-dlg');
      const toast1 = document.getElementById('toast').textContent;
      document.querySelector('#recog-dlg button[data-a="no"]')?.click();
      // the window leaves with its closing animation: waited for, so it stands over no later step
      for (let i = 0; i < 30 && document.getElementById('recog-dlg'); i++) await new Promise(res => setTimeout(res, 100));
      const before = state.activeMeeting.title;
      document.getElementById('meeting-title-input').value = `${before} (правка)`;
      await saveMeetingTitle();
      return { open, toast1, kept: state.activeMeeting.title === before, input: document.getElementById('meeting-title-input').value === before,
        toast2: document.getElementById('toast').textContent };
    });
  } finally { await page.unroute(re); }
  expect(r.open && r.toast1.includes('Запись обрабатывается') && !r.toast1.includes('Запущена'), `reprocessing: ${JSON.stringify(r)}`);
  expect(r.kept && r.input, `the title: ${JSON.stringify(r)}`);
});

// The period of the assistant is read by the day of the meeting (it read a field that does not exist, then the import)
await step('assistant period by the meeting day', async () => {
  const r = await page.evaluate(() => {
    const m0 = state.meetings[0], was = [m0.recorded_at, m0.created_at];
    m0.recorded_at = '2020-01-02 10:00:00'; m0.created_at = '2026-11-20 10:00:00';
    const found = assistantScopeIds({ type: 'period', from: '2020-01-01', to: '2020-01-03' }).includes(m0.id);
    [m0.recorded_at, m0.created_at] = was;
    return found;
  });
  expect(r, 'the period of the assistant reads the day of the import');
});

// The phrase under the playhead stays lit when a short one said inside it has ended
await step('phrase under the playhead over a short one', async () => {
  const r = await page.evaluate(() => {
    const items = [{ s: 0, e: 10 }, { s: 5, e: 6 }, { s: 20, e: 25 }];
    return [findActiveItem(items, 7, 0), findActiveItem(items, 5.5, 0), findActiveItem(items, 15, 0)];
  });
  expect(JSON.stringify(r) === '[0,1,-1]', `the phrase under the playhead: ${JSON.stringify(r)}`);
});

// Recordings of one name in one export do not write over each other
await step('export names of one export', async () => {
  const r = await page.evaluate(() => { const used = new Set(); return ['Итоги.docx', 'итоги.docx', 'Итоги.docx', 'План'].map(n => ltUniqueName(n, used)); });
  expect(JSON.stringify(r) === '["Итоги.docx","итоги (2).docx","Итоги (3).docx","План"]', `the names: ${JSON.stringify(r)}`);
});

// The toast of a saved recording says what waits: «Только запись» or the paused queue
await step('saved recording says what waits', async () => {
  const r = await page.evaluate(() => {
    const out = {};
    const eco = window.economyOn, paused = state.queuePaused;
    window.economyOn = () => true; out.eco = recordSavedKey();
    window.economyOn = () => false; state.queuePaused = true; out.paused = recordSavedKey();
    state.queuePaused = false; out.queued = recordSavedKey();
    window.economyOn = eco; state.queuePaused = paused;
    return out;
  });
  expect(r.eco === 'recordSavedEconomy' && r.paused === 'recordSavedPaused' && r.queued === 'recordSavedQueued', `the saved toast: ${JSON.stringify(r)}`);
});

// The search of the tasks does not find the empty fields («null»); the names of people have no Latin letter in a
// Russian one
await step('task search and given names', async () => {
  const r = await page.evaluate(() => {
    const q = TK.q;
    TK.q = 'null';
    const nullFound = tkMatchesPeopleAndSearch({ what: 'Прислать смету', who: null, meeting_title: null, quote: undefined });
    TK.q = q;
    return { nullFound, mixed: [...GIVEN_NAMES].filter(n => /[а-яё]/.test(n) && /[a-z]/.test(n)) };
  });
  expect(!r.nullFound, '«null» finds a task with empty fields');
  expect(!r.mixed.length, `names with Latin letters: ${r.mixed}`);
});

// «Изменить текст» of a task works in «Карточки» too (it looked for a row of the list only)
await step('task text edited in the cards', async () => {
  await page.evaluate(() => switchAppView('tasks'));
  await until(() => (TK.data.tasks || []).length > 0, 'no tasks', 5000);
  const r = await page.evaluate(() => {
    const view = TK.view, scope = TK.scope;
    TK.scope = 'all';  // the full list: the summary by person has no cards
    setTasksView('cards');
    const id = TK.data.tasks[0].id;
    editTaskText(id);
    const input = document.querySelector(`.tk-tcard[data-tid="${id}"] input.tk-row-edit`);
    const ok = !!input && document.activeElement === input;
    if (input) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    setTasksView(view);
    TK.scope = scope;
    return ok;
  });
  expect(r, 'no field to edit the text of a card');
});

// A column of «Записи» dropped on itself stays where it was (it went one place before the last)
await step('column dropped on itself stays', async () => {
  await page.evaluate(() => switchAppView('libtable'));
  await page.click('[data-lt-cols]');
  const r = await page.evaluate(() => {
    const before = ltPrefs().order.join(',');
    const row = document.querySelector('#lt-cols-pop [data-colrow]');
    const dt = new DataTransfer();
    row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    row.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    row.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    return { before, after: ltPrefs().order.join(',') };
  });
  await page.evaluate(() => closeLibTableColumnsMenu());
  expect(r.before === r.after, `the order changed: ${r.before} → ${r.after}`);
});

// No recognition button in the toolbar of the text: «Распознать заново…» is in «⋯» (and the panel)
await step('one transcribe-again button', async () => {
  await page.evaluate(async () => { switchAppView('library'); await openMeeting(1); switchWorkspaceTab('transcript'); });
  await sleep(500);
  const r = await page.evaluate(() => {
    const shown = [...document.querySelectorAll('#tx-subbar button')].filter(b => b.getClientRects().length && /Recog|recReconfigure|merge/i.test(b.dataset.click || ''));
    return shown.map(b => b.dataset.click);
  });
  expect(r.length === 0, `the buttons: ${r}`);
  await page.click('#tx-model-chip');
  await sleep(300);
  const menu = (await page.$$eval('#text-menu button', els => els.map(e => e.textContent))).join(' | ');
  await page.keyboard.press('Escape');
  expect(menu.includes('Распознать заново…'), `«Распознать заново…» is not in «Текст ▾»: ${menu}`);
});

// The notices stand clear of the player's controls and the assistant's question (the notice of an update covered them)
await step('notices clear of the player and the question', async () => {
  const covered = async (sel) => page.evaluate((sel) => [...document.querySelectorAll(sel)].filter(b => b.getClientRects().length).filter(b => {
    const r = b.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('#toast');
  }).map(b => b.id || b.className), sel);
  const notice = () => page.evaluate(() => { document.getElementById('toast').innerHTML = ''; showToast('Доступна версия 9.9.9', { label: 'Подробнее', onClick: () => {} }); });
  await page.evaluate(async () => { switchAppView('library'); await openMeeting(1); });
  await sleep(600);
  await notice();
  await sleep(400);
  const player = await covered('.rp-right button, .rp-right input');
  await page.evaluate(() => switchAppView('ask'));
  await sleep(400);
  const ask = await covered('#library-ask-btn, #library-question');
  await page.evaluate(() => { document.getElementById('toast').innerHTML = ''; switchAppView('library'); });
  expect(!player.length && !ask.length, `covered by a notice: ${[...player, ...ask]}`);
});

// A week of short meetings is scaled by its hours: the norm of hours set the scale and drew a row of marks at the axis
// (a PC check); the norm then is a faint line at the top edge, «above the scale»
await step('week load scaled by its hours', async () => {
  const r = await page.evaluate(() => {
    const keep = dbPrefs().charts;
    dbSave({ charts: { ...(keep || {}), load: 'col' } });
    const rows = [{ label: 'пн', value: 0.1, tip: '' }, { label: 'вт', value: 0.25, tip: '' }, { label: 'ср', value: 0, tip: '' }];
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;left:0;top:0;width:400px;height:160px';
    box.className = 'db-w-load';
    box.innerHTML = dbChartHtml('load', rows, 4);
    document.body.appendChild(box);
    const cols = [...box.querySelectorAll('.dbc-col > i')].map(i => parseFloat(i.style.height) || 0);
    const norm = box.querySelector('.dbc-norm');
    const out = { cols, off: norm.classList.contains('off'), at: norm.style.bottom, tip: norm.title };
    box.innerHTML = dbChartHtml('load', [{ label: 'пн', value: 3, tip: '' }, { label: 'вт', value: 5, tip: '' }], 4);
    const n2 = box.querySelector('.dbc-norm');
    out.full = { off: n2.classList.contains('off'), at: n2.style.bottom };
    box.remove();
    dbSave({ charts: keep });
    return out;
  });
  expect(r.cols[1] > 70 && r.off && parseFloat(r.at) === 100 && /выше шкалы/.test(r.tip), `a short week: ${JSON.stringify(r)}`);
  expect(!r.full.off && parseFloat(r.full.at) === 80, `a week near the norm: ${JSON.stringify(r.full)}`);
});

// A recording at night does not stretch the day's scale over the empty hours up to the working day: two or more empty
// hours outside it fold into one band (a PC check)
await step('today folds the empty hours of the night', async () => {
  const r = await page.evaluate(() => {
    const keep = { m: state.meetings, s: { ...state.system.settings }, cal: home.calConfigured, anchor: TD.cal.anchor };
    const p2 = n => String(n).padStart(2, '0'), d = new Date();
    const at = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} 00:05:00`;
    Object.assign(state.system.settings, { work_day_start: '20', work_day_end: '23' });
    home.calConfigured = false; TD.cal.anchor = null;
    state.meetings = [{ id: 9931, title: 'Ночная запись', duration: 600, recorded_at: at, created_at: at, status: 'completed' }];
    switchAppView('home'); renderHomeMeetings();
    const folds = [...document.querySelectorAll('#hm-timeline .hm-fold')].map(f => f.getAttribute('aria-label'));
    const h = document.getElementById('hm-timeline').getBoundingClientRect().height;
    state.meetings = keep.m; state.system.settings = keep.s; home.calConfigured = keep.cal; TD.cal.anchor = keep.anchor;
    renderHomeMeetings();
    return { folds, h };
  });
  expect(r.folds.length >= 1 && r.folds.every(f => /\d\d:00.*\d\d:00/.test(f)) && r.h < 12 * 44, `the night: ${JSON.stringify(r)}`);
});

// Without the user's name «Сегодня» asks for it once: one card, not «Срочные задачи» and «Ожидаю от других» with the
// same text and button (a PC check); with a name both are there
await step('today asks for the user\'s name once', async () => {
  const look = () => page.evaluate(() => ({
    me: document.querySelectorAll('#home-view .td-card-me').length,
    asks: document.querySelectorAll('#home-view [data-click="hmSetMyName"]').length,
    due: document.querySelectorAll('#home-view .td-card-due:not(.td-card-me)').length,
    wait: document.querySelectorAll('#home-view .td-card-waiting').length }));
  const keep = await page.evaluate(() => ({ needs: TD.data && TD.data.needs_me, basic: tdBasic() }));
  if (keep.basic) return;
  await page.evaluate(() => { switchAppView('home'); TD.data = { ...(TD.data || {}), needs_me: true, kpi: {}, waiting: [], due: [] }; tdRender(); });
  await sleep(200);
  const without = await look();
  await page.evaluate(() => { TD.data.needs_me = false; tdRender(); });
  await sleep(200);
  const withName = await look();
  await page.evaluate(n => { TD.data.needs_me = n; tdRender(); }, !!keep.needs);
  expect(without.me === 1 && without.asks === 1 && !without.due && !without.wait, `without a name: ${JSON.stringify(without)}`);
  expect(!withName.me && withName.due === 1 && withName.wait === 1, `with a name: ${JSON.stringify(withName)}`);
});

// In the studio its own «Начать запись» is right below: the red capsule leaves the top bar (no empty slot: asked by the
// user) and «Студия» shows as the place the user is in (a PC check: two start buttons); back, all as before
await step('studio: one start button, «Студия» shown as current', async () => {
  const box = () => page.evaluate(() => {
    const r = id => { const b = document.getElementById(id).getBoundingClientRect(); return Math.round(b.left); };
    const wrap = document.getElementById('tb-rec-wrap'), chip = document.getElementById('tb-rec-studio');
    return { imp: r('strip-import'), studio: r('tb-rec-studio'), vis: getComputedStyle(wrap).display, inert: wrap.inert,
      here: chip.classList.contains('is-here'), start: !!document.getElementById('studio-start-btn').offsetParent };
  });
  await page.evaluate(() => switchAppView('library'));
  await sleep(300);
  const out = await box();
  await page.evaluate(() => switchAppView('studio'));
  await sleep(400);
  const inn = await box();
  await page.evaluate(() => switchAppView('library'));
  await sleep(300);
  const back = await box();
  expect(out.vis !== 'none' && !out.here && inn.vis === 'none' && inn.inert && inn.here && inn.start,
    `the studio: ${JSON.stringify({ out, inn })}`);
  expect(inn.imp > out.imp, `«Импорт» did not take the capsule's place: ${JSON.stringify({ out, inn })}`);
  expect(back.vis !== 'none' && !back.inert && back.imp === out.imp && back.studio === out.studio,
    `the capsule did not come back as before: ${JSON.stringify(back)}`);
});

// Without a calendar the strip shows its chip and «Подключить» only: the long hint was cut to «По…» at 1100 px (a PC
// check); it is the chip's tooltip
await step('strip without a calendar: chip and button only', async () => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await sleep(500);
  const r = await page.evaluate(() => {
    const g = document.getElementById('strip-grow'), pill = document.getElementById('strip-pill');
    const acts = document.getElementById('strip-acts');
    return { text: g.textContent, tip: pill.title, btn: acts.textContent.trim(), kind: strip.kind, configured: strip.configured };
  });
  await page.setViewportSize({ width: 1300, height: 860 });
  if (r.kind !== 'free' || r.configured) return;  // a calendar in the data (an earlier step adds the demo one): no hint
  expect(!r.text && r.tip.includes('календар') && r.btn === 'Подключить', `the strip: ${JSON.stringify(r)}`);
});

// The tab chosen shows the keyboard's ring
await step('the chosen tab shows the focus', async () => {
  await page.evaluate(async () => { switchAppView('library'); await openMeeting(1); switchWorkspaceTab('transcript'); });
  await sleep(300);
  await page.focus('#nav-transcript');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  const r = await page.evaluate(() => { const e = document.activeElement; const s = getComputedStyle(e); return { id: e.id, outline: s.outlineStyle, w: s.outlineWidth }; });
  expect(r.id !== 'nav-transcript' || (r.outline !== 'none' && r.w !== '0px'), `no ring: ${JSON.stringify(r)}`);
});

// «Выбрать своё имя» is one button in one place on the cards of «Сегодня» (a link in one, a button in the other)
await step('set my name: one button on the cards', async () => {
  await page.evaluate(() => switchAppView('home'));
  await sleep(1200);
  const r = await page.evaluate(() => [...document.querySelectorAll('#home-view [data-click="hmSetMyName"]')].filter(b => b.getClientRects().length).map(b => {
    const r = b.getBoundingClientRect(), card = b.closest('.db-w, .td-card, section, [class*="card"]')?.getBoundingClientRect();
    return { cls: b.className, h: Math.round(r.height), w: Math.round(r.width), dx: card ? Math.round(r.left - card.left) : null };
  }));
  if (r.length < 2) return;  // the name is set in the data: nothing to compare
  expect(new Set(r.map(x => `${x.cls}|${x.h}|${x.w}|${x.dx}`)).size === 1, `the buttons differ: ${JSON.stringify(r)}`);
});

// Esc in the window of an update over the settings closes that window only; the deletion question is a dialog
await step('esc over the settings closes the top window', async () => {
  await page.evaluate(async () => {
    openModal('settings', 'general');
    updateState.info = updateState.info || { current: '0.0.0', latest: { version: '0.0.1', notes: '' }, download: {} };
    await openUpdateDialog();
  });
  await sleep(300);
  await page.evaluate(() => document.body.focus());
  await page.keyboard.press('Escape');
  await sleep(300);
  const r = await page.evaluate(() => ({ dlg: !!document.getElementById('upd-dlg'), settings: !document.getElementById('modal-settings').classList.contains('hidden') }));
  await page.evaluate(() => { document.getElementById('upd-dlg')?.remove(); closeModal('settings'); });
  expect(!r.dlg && r.settings, `after Esc: ${JSON.stringify(r)}`);
  const role = await page.evaluate(async () => {
    const ask = confirmDeleteDialog(state.meetings[0]);
    const w = document.querySelector('[aria-labelledby="del-dlg-title"]');
    const out = w ? `${w.getAttribute('role')}|${w.getAttribute('aria-modal')}` : '';
    w?.querySelector('button[data-a="no"]')?.click();
    await ask;
    return out;
  });
  expect(role === 'dialog|true', `the deletion question: «${role}»`);
});

// The assistant's conversations as the window closes (found in the audit: what changed in the last half-second was
// lost): pagehide sends what changed since the last save at once, with keepalive, and the server has it
await step('assistant chats saved on window close', async () => {
  await page.evaluate(() => { switchAppView('ask'); return assistantLoad(); });
  await until(() => ASSIST.ready, 'the conversations did not load');
  const sent = [];
  const seen = r => { if (r.url().includes('/api/assistant/chats')) sent.push(`${r.method()} ${r.url().replace(/^.*\/api/, '/api')}`); };
  page.on('request', seen);
  const id = await page.evaluate(() => {
    const chat = newChatObject();
    chat.title = 'Проверка при закрытии окна';
    chat.items.push({ id: 1, question: 'Что решили?', status: 'done', data: { answer: 'План согласован.' } });
    ASSIST.chats.unshift(chat);
    assistantSaveSoon();  // the save of half a second later never comes: the window closes first
    window.dispatchEvent(new Event('pagehide'));
    return chat.id;
  });
  await sleep(900);
  page.off('request', seen);
  const stored = await page.evaluate(id => fetch('/api/assistant/chats').then(r => r.json()).then(d => d.chats.some(c => c.id === id && c.title === 'Проверка при закрытии окна')), id);
  await page.evaluate(id => { ASSIST.chats = ASSIST.chats.filter(c => c.id !== id); window.dispatchEvent(new Event('pagehide')); }, id);
  await sleep(300);
  const gone = await page.evaluate(id => fetch('/api/assistant/chats').then(r => r.json()).then(d => !d.chats.some(c => c.id === id)), id);
  expect(stored && gone && sent.includes('POST /api/assistant/chats/merge') && !sent.some(x => x.startsWith('PUT')),
    `the conversation on closing: ${JSON.stringify({ stored, gone, sent })}`);
});

// The search of a section (found in the audit: 280px at four places, in «Люди» in the list on the left): the last control of
// the head in «Записи», «Задачи», «Словарь» and «Люди», at one x, y and width, 32px high, at the window's minimum too
await step('one place for the search', async () => {
  const boxes = {};
  for (const [w, h] of [[1300, 860], [1100, 700]]) {
    await page.setViewportSize({ width: w, height: h });
    for (const v of ['libtable', 'tasks', 'dict', 'people']) {
      await page.evaluate(x => switchAppView(x), v);
      await until(x => !document.getElementById(`${x}-view`).classList.contains('hidden'), `${v} did not open`, 5000, v);
      await sleep(400);  // the section fades in
      boxes[`${v}@${w}`] = await page.evaluate(x => {
        const head = document.querySelector(`#${x}-view .vx-shead`);
        const s = head && head.querySelector('.tk-search');
        if (!s) return null;
        const b = s.getBoundingClientRect(), view = document.getElementById(`${x}-view`).getBoundingClientRect();
        const last = [...head.querySelectorAll('button, label, input')].filter(e => e.offsetParent && !s.contains(e))
          .every(e => e.getBoundingClientRect().right <= b.left + 1 || e.getBoundingClientRect().bottom <= b.top + 1);
        return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height), gap: Math.round(view.right - b.right), last };
      }, v);
    }
    const list = Object.entries(boxes).filter(([k]) => k.endsWith(`@${w}`));
    const bad = list.filter(([, b]) => !b || Math.abs(b.w - 236) > 1 || Math.abs(b.h - 32) > 1 || Math.abs(b.gap - 24) > 1 || !b.last
      || Math.abs(b.x - list[0][1].x) > 1 || Math.abs(b.y - list[0][1].y) > 1);
    expect(!bad.length, `the search is not in one place at ${w}px: ${JSON.stringify(Object.fromEntries(list))}`);
  }
  await page.setViewportSize({ width: 1300, height: 860 });
});

// «Экспорт» of a recording: sections named by what they save; «Текст встречи» chooses what the document holds
// (the request carries it), the formats of every section are one row of buttons of one size on one grid, the
// bilingual translation turns off the formats that have no such version; the menu ends above the window's edge
// and is worked from the keyboard
await step('export menu', async () => {
  await page.evaluate(() => { switchAppView('library'); return openMeeting(1); });
  await until(() => state.activeMeeting && state.activeMeeting.id === 1 && !!document.querySelector('[data-click="toggleExportMenu"]')?.offsetParent, 'the recording did not open');
  const open = async () => {
    if (await page.evaluate(() => document.getElementById('export-menu').classList.contains('hidden'))) await page.click('[data-click="toggleExportMenu"]');
    await until(() => !document.getElementById('export-menu').classList.contains('hidden'), 'the export menu did not open');
  };
  await open();
  const heads = await page.evaluate(() => [...document.querySelectorAll('#export-menu .xm-head > span')].map(s => s.textContent));
  const want = await page.evaluate(() => [t('exportGroupMeeting'), t('exportGroupSubs'), t('exportGroupTr'), t('exportGroupVoice'), t('exportGroupSound'), t('obsTitle')]);
  expect(JSON.stringify(heads) === JSON.stringify(want), `the sections: ${JSON.stringify(heads)}`);
  // one grid: the buttons of every row of formats of one size, in the same columns
  const grid = await page.evaluate(() => [...document.querySelectorAll('#export-menu .xm-fmts')].map(r => [...r.children].map(b => {
    const q = b.getBoundingClientRect(); return [Math.round(q.left), Math.round(q.width), Math.round(q.height)]; })));
  const flat = grid.flat();
  expect(grid.length === 4 && flat.every(b => Math.abs(b[1] - flat[0][1]) <= 1 && Math.abs(b[2] - flat[0][2]) <= 1)
    && grid.every(row => row.every((b, i) => Math.abs(b[0] - grid[2][i][0]) <= 1)), `the rows of formats: ${JSON.stringify(grid)}`);

  // «Только итоги»: the options of the transcript keep their place, hidden; MD asks for the summary only
  const optsBefore = await page.evaluate(() => document.querySelector('#export-menu .xm-opts').getBoundingClientRect().height);
  await page.click('#export-menu [data-xm-key="content:summary"]');
  const st = await page.evaluate(() => ({ on: document.querySelector('#export-menu [data-xm-key="content:summary"]').getAttribute('aria-checked'),
    vis: getComputedStyle(document.querySelector('#export-menu .xm-opts')).visibility, h: document.querySelector('#export-menu .xm-opts').getBoundingClientRect().height }));
  expect(st.on === 'true' && st.vis === 'hidden' && Math.abs(st.h - optsBefore) < 1, `«Только итоги»: ${JSON.stringify(st)} (${optsBefore})`);
  const asked = [];
  const seen = r => { if (/\/export\/md\b/.test(r.url())) asked.push(r.url()); };
  page.on('request', seen);
  await page.evaluate(() => { window._xmPicker = window.showSaveFilePicker; window.showSaveFilePicker = async () => { throw new DOMException('cancel', 'AbortError'); }; });
  await page.click('#export-menu .xm-fmt[data-xm-key="doc:md::"]');
  await until(() => document.getElementById('export-menu').classList.contains('hidden'), 'the menu stayed open after MD');
  const end = Date.now() + 5000;
  while (!asked.length && Date.now() < end) await sleep(100);
  page.off('request', seen);
  expect(asked.length === 1 && new URL(asked[0]).searchParams.get('content') === 'summary', `the MD export asked: ${JSON.stringify(asked)}`);
  const md = await page.evaluate(u => fetch(u).then(r => r.text()), asked[0]);
  expect(md.includes('План согласован') && !md.includes('Расшифровка'), `the summary only: ${md.slice(0, 300)}`);
  await page.evaluate(() => { window.showSaveFilePicker = window._xmPicker; setExportContent('all'); });

  // «Двуязычный»: MD and TXT of the translation keep their place, turned off, with the reason in the tooltip
  await open();
  await page.click('#export-bilingual');
  const bi = await page.evaluate(() => [...document.querySelectorAll('#export-menu .xm-fmt[data-xm-key^="doc:"][data-xm-key*=":tr:"]')]
    .map(b => [b.textContent, b.getAttribute('aria-disabled') === 'true', b.hasAttribute('data-click'), b.title === t('exportBilingualOnly')]));
  expect(JSON.stringify(bi) === JSON.stringify([['DOCX', false, true, false], ['MD', true, false, true], ['TXT', true, false, true], ['SRT', false, true, false], ['VTT', false, true, false]]),
    `the bilingual translation: ${JSON.stringify(bi)}`);
  await page.click('#export-bilingual');
  expect(await page.evaluate(() => [...document.querySelectorAll('#export-menu .xm-fmt[data-xm-key^="doc:"][data-xm-key*=":tr:"]')].every(b => !b.hasAttribute('aria-disabled'))), 'the formats stayed off');
  await page.keyboard.press('Escape');
  await until(() => document.getElementById('export-menu').classList.contains('hidden'), 'Esc did not close the menu');

  // the keyboard: Enter opens it on its first control, ↓ ↓ → go to the options, DOCX, MD; Esc gives the focus back
  await page.focus('[data-click="toggleExportMenu"]');
  await page.keyboard.press('Enter');
  await until(() => document.activeElement?.dataset?.xmKey === 'content:all', 'the keyboard did not land in the menu');
  for (const k of ['ArrowDown', 'ArrowDown', 'ArrowRight']) await page.keyboard.press(k);
  const at = await page.evaluate(() => [document.activeElement.dataset.xmKey, getComputedStyle(document.activeElement).outlineStyle]);
  expect(at[0] === 'doc:md::' && at[1] !== 'none', `↓ ↓ → came to ${JSON.stringify(at)}`);
  await page.keyboard.press('Escape');
  await until(() => document.getElementById('export-menu').classList.contains('hidden') && document.activeElement?.dataset?.click === 'toggleExportMenu', 'Esc did not give the focus back');

  // a 1100×700 window: the menu ends above the window's edge, nothing covers it, it scrolls inside
  await page.setViewportSize({ width: 1100, height: 700 });
  await sleep(300);
  await open();
  const fit = await page.evaluate(() => {
    const m = document.getElementById('export-menu'), r = m.getBoundingClientRect();
    const under = document.elementFromPoint(r.left + r.width / 2, r.bottom - 6);
    return { bottom: r.bottom, h: innerHeight, right: r.right, w: innerWidth, top: m.contains(under), scrolls: m.scrollHeight > m.clientHeight };
  });
  expect(fit.bottom <= fit.h - 8 && fit.right <= fit.w && fit.top, `the menu at 1100×700: ${JSON.stringify(fit)}`);
  await page.evaluate(() => hideExportMenu());
  await page.setViewportSize({ width: 1300, height: 860 });
});

// Work modes (asked by the user): a card for each mode in the strip of «Сегодня» (the icon, the name, a line of what it
// does), the one in force marked; arrows move along them, the strip under them says what the mode does; the tile
// «Настроить…» opens «Режимы работы», where a change (the transcription, the note and one of its parts, the screen) is
// saved at once and the strip and the settings follow. Every card the same width and height in one row, whichever is on
// (measured, not by eye)
await step('work modes: switch, editor, strip', async () => {
  const strip = () => page.evaluate(() => document.getElementById('td-mode').textContent);
  await page.evaluate(() => { document.querySelectorAll('.modal-backdrop:not(.hidden)').forEach(m => m.classList.add('hidden')); dbSave({ span: 'day' }); switchAppView('home'); });
  await until(() => document.querySelectorAll('#td-modes [role="radio"]').length >= 4 && !document.getElementById('td-mode').classList.contains('hidden'),
    'the mode cards or their strip are not drawn');
  // folded at first (asked by the user: the block took much of the screen): one row with the mode, what it does,
  // «Развернуть» and «Настроить…»; «Развернуть» shows the cards and the steps, the choice kept after a reload of the view
  await page.evaluate(() => { try { localStorage.removeItem('verbaliox_modes_open'); } catch (e) {} renderModeStrip(); });
  // the cards fold away smoothly (their room eased to nothing, out of Tab's reach); the row of the mode and its buttons
  // stay where they are in both states (asked by the user: «Развернуть» moved them)
  const fold = async () => {
    await page.waitForTimeout(400);
    return page.evaluate(() => {
      const box = document.getElementById('td-mode'), btn = document.getElementById('td-mode-more'), f = document.getElementById('td-mode-fold');
      const at = el => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top - box.getBoundingClientRect().top), Math.round(r.width)].join(','); };
      return { h: Math.round(box.getBoundingClientRect().height), fold: Math.round(f.getBoundingClientRect().height), inert: f.inert,
        cards: !!document.querySelector('#td-mode-fold #td-modes [role="radio"]'), steps: !!document.querySelector('#td-mode-fold #td-mode-steps .wm-steps'),
        does: box.querySelector('.wm-plan-does').getClientRects().length > 0, more: at(btn), gear: at(document.getElementById('td-modes-gear')),
        expanded: btn.getAttribute('aria-expanded'), label: btn.innerText.trim(), sel: getComputedStyle(btn).userSelect };
    });
  };
  const folded = await fold();
  expect(folded.h <= 56 && folded.fold === 0 && folded.inert && folded.does && folded.expanded === 'false' && folded.label === 'Развернуть'
    && folded.sel === 'none', `the modes are not folded to one row: ${JSON.stringify(folded)}`);
  await page.click('#td-mode-more');
  const half = await page.evaluate(() => new Promise(r => setTimeout(() => r(Math.round(document.getElementById('td-mode-fold').getBoundingClientRect().height)), 90)));
  await page.evaluate(() => renderModeStrip());
  const open = await fold();
  expect(open.cards && open.steps && open.fold > 100 && !open.inert && open.does && open.expanded === 'true' && open.label === 'Свернуть',
    `«Развернуть» did not show the modes: ${JSON.stringify(open)}`);
  expect(half > 0 && half < open.fold, `the modes do not open smoothly: ${half} of ${open.fold}`);
  expect(open.gear === folded.gear && open.more === folded.more,
    `the row of the mode moved at «Развернуть»: ${JSON.stringify([folded.more, folded.gear, open.more, open.gear])}`);
  const cards = () => page.evaluate(() => [...document.querySelectorAll('#td-modes [role="radio"]')].map(c => {
    const r = c.getBoundingClientRect();
    return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)].join(',');
  }));
  const box = await page.evaluate(() => {
    const all = [...document.querySelectorAll('#td-modes [role="radio"]')].map(c => c.getBoundingClientRect());
    const radios = [...document.querySelectorAll('#td-modes [role="radio"]')];
    const on = radios.filter(b => b.getAttribute('aria-checked') === 'true');
    return { widths: [...new Set(all.map(b => Math.round(b.width)))], heights: [...new Set(all.map(b => Math.round(b.height)))],
      tops: [...new Set(all.map(b => Math.round(b.top)))], n: all.length,
      named: radios.every(b => b.querySelector('.wm-card-n').textContent.trim() && b.querySelector('.wm-card-d').textContent.trim()
        && b.title.startsWith(b.querySelector('.wm-card-n').textContent)),
      on: on.length, marked: on.length === 1 && on[0].classList.contains('on') && !!on[0].querySelector('.wm-card-mark svg')
        && radios.filter(b => b.querySelector('.wm-card-mark svg')).length === 1,
      inStrip: document.getElementById('td-mode').contains(document.getElementById('td-modes')),
      headRows: new Set([...document.querySelector('.td-head').children].filter(c => c.offsetParent)
        .map(c => Math.round(c.getBoundingClientRect().top + c.getBoundingClientRect().height / 2))).size };
  });
  expect(box.inStrip && box.headRows === 1, `the cards are not in their strip or the head wraps: ${JSON.stringify(box)}`);
  // the modes in one row at 1300 px, all of one size; every mode named and described; one marked
  expect(box.widths.length === 1 && box.heights.length === 1 && box.tops.length === 1 && box.n >= 4 && box.named && box.marked,
    `the mode cards are not aligned or not marked: ${JSON.stringify(box)}`);
  // at 1100 px too: the modes in one row, «Настроить…» beside the title, not a card wrapping to a row of its own
  await page.setViewportSize({ width: 1100, height: 700 });
  await sleep(300);
  const narrow = await page.evaluate(() => {
    const tops = new Set([...document.querySelectorAll('#td-modes [role="radio"]')].map(c => Math.round(c.getBoundingClientRect().top)));
    const g = document.getElementById('td-modes-gear').getBoundingClientRect(), h = document.getElementById('td-mode-head').getBoundingClientRect();
    return { rows: tops.size, gearByTitle: Math.abs((g.top + g.height / 2) - (h.top + h.height / 2)) < 6 && g.left > h.left };
  });
  await page.setViewportSize({ width: 1300, height: 860 });
  await sleep(300);
  expect(narrow.rows === 1 && narrow.gearByTitle, `at 1100 px: ${JSON.stringify(narrow)}`);
  const before = await cards();
  const first = await page.evaluate(() => document.querySelector('#td-modes [aria-checked="true"]').dataset.mode);
  // a click turns a mode on: its settings written, the strip says what it does
  await page.click('#td-modes [data-mode="sum"]');
  await until(() => document.querySelector('#td-modes [data-mode="sum"]').getAttribute('aria-checked') === 'true'
    && document.querySelector('#td-modes [data-mode="sum"]').classList.contains('on')
    && state.system.settings.meet_auto_all === 'true' && state.system.settings.call_auto_record === 'true', '«Запись и итоги» did not turn on');
  expect((await strip()).includes(await page.evaluate(() => t('wmRec_calendar_calls'))), `the strip: ${await strip()}`);
  const after = await cards();
  expect(JSON.stringify(after) === JSON.stringify(before), `a card moved or changed its size with the mode: ${before} → ${after}`);
  // the arrows move along the cards
  await page.focus('#td-modes [data-mode="sum"]');
  await page.keyboard.press('ArrowLeft');
  await until(() => document.querySelector('#td-modes [data-mode="rec"]').getAttribute('aria-checked') === 'true'
    && document.activeElement === document.querySelector('#td-modes [data-mode="rec"]') && state.system.settings.call_auto_record === 'false',
    'ArrowLeft did not move to «Только запись»');
  expect(JSON.stringify(await cards()) === JSON.stringify(before), 'a card moved or changed its size after the arrow');
  // «Настроить…» opens the editor on the mode in force
  await page.click('#td-modes-gear');
  await until(() => !document.getElementById('modal-modes').classList.contains('hidden') && document.getElementById('wm-name').value === t('wmName_rec'),
    'the editor did not open on «Только запись»');
  await page.selectOption('#wm-f-transcribe', 'manual');
  await until(() => document.getElementById('td-mode').textContent.includes(t('wmOff_tx'))
    && document.querySelector('#wm-f-summary').closest('.wm-row').hasAttribute('data-dim'), 'the strip did not follow «Расшифровка: вручную»');
  await page.selectOption('#wm-f-transcribe', 'now');
  await until(() => !document.querySelector('#wm-f-summary').closest('.wm-row').hasAttribute('data-dim'), 'the summary row stayed dimmed');
  await page.click(`#wm-body button[role="switch"][aria-label="${await page.evaluate(() => t('wmNote'))}"]`);
  await until(() => state.system.settings.obsidian_auto === 'true' && document.getElementById('td-mode').textContent.includes(t('wmNoteOn')),
    'the note switch did not reach the settings and the strip');
  await page.click('#wm-body input[data-part="stats"]');
  await until(() => state.system.settings.obsidian_stats === 'false' && !document.querySelector('#wm-body input[data-part="stats"]').checked,
    'a part of the note did not reach the settings');
  expect(await page.evaluate(() => fetch('/api/work-modes').then(r => r.json()).then(d => d.modes.find(m => m.id === 'rec').parts.stats === false)),
    'the part of the note was not saved in the mode');
  // the screen: the app records it itself; where it cannot (not Windows), the strip says the sound only is recorded
  await page.selectOption('#wm-f-screen', 'desktop');
  await until(() => state.system.settings.record_screen === 'desktop'
    && document.getElementById('td-mode').textContent.includes(WM.data.screen_supported ? t('wmScreenLine_desktop') : t('wmScreenUnsupported')),
    'the screen of the mode did not reach the strip');
  // Settings says which rows the mode decides
  await page.evaluate(() => closeModal('modes'));
  await page.evaluate(() => openModal('settings', 'general'));
  await until(() => (document.getElementById('set-analysis-after-meetings').closest('.sx-row').querySelector('.wm-gov') || {}).textContent?.includes(t('wmName_rec')),
    'the governed row of Settings does not say so');
  await page.evaluate(() => closeModal('settings'));
  // back as it was: the mode in force at the start, the mode's fields as they came
  await page.evaluate(async (first) => {
    await fetch('/api/work-modes/rec', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { transcribe: 'background', note: false, screen: 'none', parts: { stats: true } } }) });
    await wmPick(first);
    switchAppView('home');
  }, first);
  await until(() => state.system.settings.meet_auto_all === 'false' && state.system.settings.obsidian_stats === 'true', 'the settings did not come back');
});

// The screen a mode chose for its recording stays that mode's (found in the audit: after a mode with the whole screen,
// the Record button in «Без записи» recorded the desktop): with a mode of «Без экрана» in force the list of the Studio
// goes back to the user's own choice, by the mode's change and by the Record button itself
await step('work modes: the screen of a mode does not stay', async () => {
  const got = await page.evaluate(async () => {
    const sel = document.getElementById('record-video-select');
    const first = WM.data.effective.id, saved = localStorage.getItem('verbaliox_record_video');
    localStorage.setItem('verbaliox_record_video', '');
    sel.value = '';
    await fetch('/api/work-modes/rec', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: { screen: 'desktop' } }) });
    await wmPick('rec');
    WM.data.screen_supported = true;  // the app's own capture is on Windows only
    await wmApplyScreen(true);  // a recording the mode starts: the whole screen
    const byMode = sel.value;
    await wmPick('off');  // «Без записи»: no screen
    const afterSwitch = sel.value;
    sel.value = 'app_desktop'; WM.screenSet = 'app_desktop';  // left by a mode while the mode changed during a recording
    await wmApplyScreen(false);  // the Record button
    const byButton = sel.value;
    await fetch('/api/work-modes/rec', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: { screen: 'none' } }) });
    await wmPick(first);
    if (saved === null) localStorage.removeItem('verbaliox_record_video'); else localStorage.setItem('verbaliox_record_video', saved);
    return { byMode, afterSwitch, byButton };
  });
  expect(got.byMode === 'app_desktop' && got.afterSwitch === '' && got.byButton === '', `the screen of the mode stayed: ${JSON.stringify(got)}`);
});

// A mode picked by hand while a rule is in force holds until the rule's window ends (found in the audit: «Без записи»
// picked by hand, and a meeting whose own mode records was recorded all the same): a meeting starting in the hold goes
// by the mode picked by hand, a later one by its own
await step('work modes: a mode picked by hand holds over a meeting of its own', async () => {
  const got = await page.evaluate(() => {
    const keep = WM.data, now = Date.now();
    const at = min => ({ mode: 'sum', s: new Date(now + min * 60e3) });
    WM.data = { ...keep, effective: { id: 'off', reason: 'held', title: '', until: now / 1000 + 3600 } };
    const inHold = wmMeetingRecords(at(10)), later = wmMeetingRecords(at(120));
    WM.data = { ...keep, effective: { id: 'off', reason: 'hand', title: '', until: 0 } };
    const byHand = wmMeetingRecords(at(10));
    WM.data = keep;
    return { inHold, later, byHand };
  });
  expect(got.inHold === null && got.later === true && got.byHand === true, `a meeting's own mode beat the hold: ${JSON.stringify(got)}`);
});

// The switch, the strip and the captions of Settings are drawn by script: a change of the interface's language draws
// them again (found in the audit: the strip of «Сегодня» stayed in Russian in the English interface)
await step('work modes: drawn again in the language of the interface', async () => {
  const got = await page.evaluate(async () => {
    await wmLoad();
    const was = state.uiLang;
    setUILanguage(was === 'en' ? 'ru' : 'en');
    const strip = document.getElementById('td-mode').textContent, sw = document.querySelector('#td-modes [data-mode="off"]').title;
    const ok = strip.includes(t('wmGrpWhen')) && strip.includes(t('wmGrpAfter')) && sw.startsWith(t('wmName_off')) && sw.includes(t('wmDo_none'));
    setUILanguage(was);
    return { ok, strip: strip.slice(0, 80), sw };
  });
  expect(got.ok, `the work modes stayed in the other language: ${JSON.stringify(got)}`);
});

// «Режимы работы» opened from Settings: Esc closes the editor, Settings stay under it (found in the audit: Esc closed
// Settings and left the editor open over the main screen); a second Esc closes Settings
await step('work modes: Esc in the editor over Settings', async () => {
  const shown = id => page.evaluate(id => !document.getElementById(id).classList.contains('hidden'), id);
  await page.evaluate(() => openModal('settings', 'general'));
  await until(() => !document.getElementById('modal-settings').classList.contains('hidden'), 'Settings did not open');
  await page.evaluate(() => openModesEditor());
  await until(() => !document.getElementById('modal-modes').classList.contains('hidden'), 'the editor did not open');
  await sleep(150);
  await page.keyboard.press('Escape');
  await sleep(200);
  const after = { modes: await shown('modal-modes'), settings: await shown('modal-settings') };
  expect(!after.modes && after.settings, `Esc in the editor over Settings: ${JSON.stringify(after)}`);
  await page.keyboard.press('Escape');
  await until(() => document.getElementById('modal-settings').classList.contains('hidden'), 'the second Esc did not close Settings');
});

// The editor of the modes (found in the audit): an answer of the server older than a change saved since never draws over
// it; drawn again (a change saved, the «work_mode» event), it keeps the focus and the name being typed; a meeting's rule
// changed reads the meetings of «Сегодня» again (the chip and the recording by itself follow it, not in 5 minutes)
await step('work modes: the editor keeps up with the server', async () => {
  // the answer to the first of two changes comes late, after the answer to the second
  let late = true;
  await page.route('**/api/work-modes/rec', async route => {
    const resp = await route.fetch();
    if (late) { late = false; await new Promise(r => setTimeout(r, 800)); }
    await route.fulfill({ response: resp });
  });
  const got = await page.evaluate(async () => {
    openModesEditor('rec');
    await new Promise(r => setTimeout(r, 300));
    const quiet = wmMode('rec').quiet;
    const first = wmSave({ quiet: !quiet });
    await new Promise(r => setTimeout(r, 100));
    await wmSave({ quiet });
    await first;
    await new Promise(r => setTimeout(r, 300));
    const kept = wmMode('rec').quiet === quiet;
    // typing a name, then the mode drawn again by another change
    const name = document.getElementById('wm-name');
    name.focus();
    name.value = 'Черновик';
    await wmSave({ quiet });
    const field = document.getElementById('wm-name');
    const typing = document.activeElement === field && field.value === 'Черновик';
    // a meeting's rule: the meetings of «Сегодня» read again
    const load = window.hmLoadEvents;
    let forced = false;
    window.hmLoadEvents = (force, ...rest) => { if (force) forced = true; return load(force, ...rest); };
    await wmSave({ rules: { schedule: [], title: ['Демо'], people: [] } });
    await wmSave({ rules: { schedule: [], title: [], people: [] } });
    window.hmLoadEvents = load;
    // words typed, then «+ расписание» before the answer (found in a review: the words were lost), and two fast clicks
    wmRuleWords('title', 'Ретро');
    wmAddSchedule();
    await wmAddSchedule();
    const saved = await fetch('/api/work-modes').then(r => r.json()).then(d => d.modes.find(m => m.id === 'rec').rules);
    const both = saved.title.includes('Ретро') && saved.schedule.length === 2 && wmMode('rec').rules.schedule.length === 2;
    await wmSave({ rules: { schedule: [], title: [], people: [] } });
    closeModal('modes');
    return { kept, typing, forced, both };
  });
  await page.unroute('**/api/work-modes/rec');
  expect(got.kept && got.typing && got.forced && got.both, `the editor: ${JSON.stringify(got)}`);
});

// A time typed in a rule of the schedule is saved as typed: Chromium fires «change» at each key (empty while the hour is half
// typed) and the editor drawn again took the field; «0930» was saved «12:00» (found in a review)
await step('work modes: a time typed in the schedule', async () => {
  // a page of its own in Russian: the field has 24 hours there, as on the user's PC
  const ctx = await browser.newContext({ locale: 'ru-RU' });
  const ru = await ctx.newPage();
  try {
    await ru.goto(`${base}/?token=${token}`);
    await ru.waitForFunction(() => typeof openModesEditor === 'function' && typeof wmMode === 'function', null, { timeout: 15000 });
    await ru.evaluate(async () => {
      document.getElementById('first-run-wizard')?.remove();
      await wmLoad(); openModesEditor('rec'); await new Promise(r => setTimeout(r, 300)); await wmAddSchedule();
    });
    await ru.waitForFunction(() => document.querySelectorAll('#modal-modes .wm-time').length >= 2, null, { timeout: 5000 });
    // the hour first; headless Chromium keeps a 12-hour field whatever the locale: «A» sets the morning (no key in 24 hours)
    await ru.locator('#modal-modes .wm-time').first().focus();
    await ru.keyboard.type('0930A');
    await ru.locator('#modal-modes .wm-time').nth(1).focus();  // the field left
    const ok = await ru.waitForFunction(() => (wmMode('rec').rules.schedule[0] || {}).from === '09:30', null, { timeout: 5000 }).then(() => true, () => false);
    expect(ok, `the time typed was not saved as typed: ${JSON.stringify(await ru.evaluate(() => wmMode('rec').rules.schedule))}`);
    const saved = await ru.evaluate(() => fetch('/api/work-modes').then(r => r.json()).then(d => d.modes.find(m => m.id === 'rec').rules.schedule[0]));
    expect(saved && saved.from === '09:30', `the server keeps: ${JSON.stringify(saved)}`);
    // the answer to the first field's save comes while the second is typed in: the editor drawn again took that field and
    // saved it half typed («01:00» of «1745»; found on a PC)
    await ru.route('**/api/work-modes/rec', async r => { await new Promise(x => setTimeout(x, 400)); await r.continue(); });
    await ru.locator('#modal-modes .wm-time').first().focus();
    await ru.keyboard.type('0815A');
    await ru.locator('#modal-modes .wm-time').nth(1).focus();
    await ru.keyboard.type('05', { delay: 50 });
    await ru.waitForTimeout(900);
    await ru.keyboard.type('45P', { delay: 50 });
    const second = await ru.locator('#modal-modes .wm-time').nth(1).evaluate(e => e.value);
    await ru.evaluate(() => document.activeElement.blur());
    const both = await ru.waitForFunction(() => { const x = wmMode('rec').rules.schedule[0] || {}; return x.from === '08:15' && x.to === '17:45'; },
      null, { timeout: 5000 }).then(() => true, () => false);
    expect(second === '17:45' && both, `the second time, typed while the first was saved: ${second}, ${JSON.stringify(await ru.evaluate(() => wmMode('rec').rules.schedule))}`);
    await ru.unroute('**/api/work-modes/rec');
  } finally {
    await ru.evaluate(async () => { document.activeElement && document.activeElement.blur(); await new Promise(r => setTimeout(r, 200));
      await wmSave({ rules: { schedule: [], title: [], people: [] } }); }).catch(() => {});
    await ctx.close();
  }
});

// The mode in force by a schedule clicked in the switch becomes the mode picked by hand, kept once the schedule ends
// (found in the audit: the click did nothing, while a click on a mode held by hand was sent for nothing)
await step('work modes: a click on the mode in force by a schedule', async () => {
  const put = (rules) => page.evaluate(async rules => {
    await fetch('/api/work-modes/sub', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: { rules } }) });
    await wmLoad();
  }, rules);
  const first = await page.evaluate(async () => { switchAppView('home'); await wmLoad(); return WM.data.hand; });
  const h = await page.evaluate(() => new Date().getHours());
  const hh = x => `${String((x + 24) % 24).padStart(2, '0')}:00`;
  await put({ schedule: [{ days: [0, 1, 2, 3, 4, 5, 6], from: hh(h - 1), to: hh(h + 2) }], title: [], people: [] });
  await until(() => WM.data.effective.id === 'sub' && WM.data.effective.reason === 'schedule', 'the schedule did not turn «Субтитры и перевод» on');
  await page.click('#td-modes [data-mode="sub"]');
  await until(() => WM.data.hand === 'sub', 'the click on the mode in force by a schedule did nothing');
  await put({ schedule: [], title: [], people: [] });
  await page.evaluate(async first => { await wmPick(first); }, first);
  await until(f => WM.data.hand === f && WM.data.effective.id === f, 'the mode by hand did not come back', 5000, first);
});

// «Распознавание» in one place (reported by the user: on «Сведённая» the settings could not be opened, and the dialog
// of «Расшифровать заново» offered one model only). The top bar keeps the version and «⋯», no second merge button; the
// panel's actions are the same and in the same places for every version, unavailable only while a job runs (the tooltip
// says why); the one dialog opens on the merged text with its models, switches to one model, and dims the rows of the
// processing that do not apply to the models chosen
await step('recognition in one place', async () => {
  await page.evaluate(async () => { switchAppView('library'); await openMeeting(1); switchWorkspaceTab('transcript'); });
  await until(() => state.activeMeeting?.id === 1 && document.querySelectorAll('#transcript-container .segment-row').length > 0, 'the recording did not open', 8000);
  const fake = shown => page.evaluate(([shown]) => {
    for (const id of ['gigaam-v4', 'large-v3', 'parakeet-v3']) { const c = (state.whisperCatalog || []).find(i => i.id === id); if (c) c.installed = true; }
    const m = state.activeMeeting;
    const at = { 'gigaam-v4': '2026-11-30 10:00:00', 'large-v3': '2026-11-30 10:01:00', merged: '2026-11-30 10:05:00' };
    Object.assign(m, { status: 'completed', transcript_model: shown, transcript_at: at[shown], merged_models: shown === 'merged' ? ['gigaam-v4', 'large-v3'] : [],
      transcript_versions: Object.keys(at).filter(x => x !== shown).map(x => ({ model: x, at: at[x], lines: 10, ...(x === 'merged' ? { models: ['gigaam-v4', 'large-v3'] } : {}) })) });
    toggleTxModelBar(true);
  }, [shown]);
  const acts = () => page.evaluate(() => ['tx-recog-btn', 'tx-resplit-btn', 'tx-delete-version-btn'].map(id => {
    const b = document.getElementById(id), r = b.getBoundingClientRect();
    return { id, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), off: b.getAttribute('aria-disabled') === 'true' };
  }));
  await fake('merged');
  const quick = await page.evaluate(() => [...document.querySelectorAll('#tx-quick button')].filter(b => b.getClientRects().length).map(b => b.id));
  expect(quick.join() === 'tx-model-chip', `the top bar: ${quick}`);
  expect(!/Свести/.test(await page.textContent('#tx-subbar')), 'a merge button in the top bar');
  const onMerged = await acts();
  expect(onMerged.every(a => !a.off), `an action is off on «Сведённая»: ${JSON.stringify(onMerged)}`);
  await gone('#tx-merge-btn', '«Свести версии» with an up-to-date merged version');
  await fake('gigaam-v4');
  const onModel = await acts();
  expect(JSON.stringify(onModel) === JSON.stringify(onMerged), `the actions moved: ${JSON.stringify(onMerged)} → ${JSON.stringify(onModel)}`);
  // a model's version newer than the merged one: «Свести версии» comes, the others stay where they were
  await page.evaluate(() => { state.activeMeeting.transcript_at = '2026-11-30 11:00:00'; renderTxModelBar(); });
  expect(await page.isVisible('#tx-merge-btn'), 'no «Свести версии» with a version newer than the merged one');
  expect(JSON.stringify(await acts()) === JSON.stringify(onModel), 'the actions moved with «Свести версии»');
  // while a job runs: unavailable, the tooltip says why
  const busy = await page.evaluate(() => { state.activeMeeting.status = 'transcribing'; renderTxModelBar();
    const b = document.getElementById('tx-recog-btn'); const out = [b.getAttribute('aria-disabled'), b.title];
    state.activeMeeting.status = 'completed'; renderTxModelBar(); return out; });
  expect(busy[0] === 'true' && /обрабатывается/.test(busy[1]), `while busy: ${busy}`);
  // the dialog from «Сведённая»: several models, the merged one's
  await fake('merged');
  await page.click('#tx-model-chip');
  await sleep(200);
  await page.click('#text-menu button:has-text("Распознать заново…")');
  await until(() => !!document.querySelector('#recog-dlg .rg-models input'), 'the dialog did not open');
  const d1 = await page.evaluate(() => ({ several: document.querySelector('#recog-dlg input[value="several"]').checked,
    models: [...document.querySelectorAll('#recog-dlg .rg-models input:checked')].map(x => x.value).sort().join() }));
  expect(d1.several && d1.models === 'gigaam-v4,large-v3', `the dialog on «Сведённая»: ${JSON.stringify(d1)}`);
  await page.check('#recog-dlg input[value="one"]');
  await page.selectOption('#recog-dlg select[data-rg="one"]', 'gigaam-v4');
  const dim = () => page.evaluate(() => Object.fromEntries(['leveling', 'vad', 'denoise'].map(k => [k, document.querySelector(`#recog-dlg [data-row="${k}"]`).classList.contains('is-off')])));
  const d2 = await dim();
  expect(!(await page.isChecked('#recog-dlg input[value="several"]')) && d2.vad && !d2.leveling && !d2.denoise, `one model, GigaAM: ${JSON.stringify(d2)}`);
  await page.selectOption('#recog-dlg select[data-rg="one"]', 'large-v3');
  const d3 = await dim();
  expect(d3.leveling && !d3.vad, `one model, Whisper: ${JSON.stringify(d3)}`);
  expect(/Версия Whisper Pro/.test(await page.textContent('#recog-dlg .rg-note')), 'the line of what is replaced');
  await page.click('#recog-dlg button[data-a="no"]');
  await until(() => !document.getElementById('recog-dlg'), 'the dialog did not close');
  await page.evaluate(async () => { toggleTxModelBar(false); await selectMeeting(1, false); });
});

// «Задачи» personal (asked by the user: «95% of the tasks are not mine»): no name chosen, the tab asks for it and sums the
// others up by person, one row each with the right counts, a row unfolding to that person's tasks, the rows on the
// grid of the column names; with «Мария» chosen it opens on her own tasks (the done ones folded), «Жду от других»
// holds what she asked others for, and «Остальные» has no row of hers
await step('tasks: no name, the summary by person', async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(async () => {
    await tkSaveMyName('');
    const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toLocaleDateString('sv'); };
    const add = (what, who, due, to_whom = '') => fetch('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ what, who, who_kind: 'part', due_date: due, to_whom }) }).then(r => r.json());
    const made = [await add('Согласовать бюджет', 'Мария', day(-2)), await add('Отправить протокол', 'Мария', day(0)),
      await add('Разослать приглашения', 'Мария', day(1)), await add('Прислать смету', 'Олег', day(-3), 'Мария'),
      await add('Проверить договор', 'Анна', day(2), 'Мария'), await add('Сверить расписание', 'Анна', '')];
    await fetch(`/api/tasks/${made[2].id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'done' }) });
    window.__tkMade = made.map(x => x.id);
    Object.assign(TK, { scope: null, people: [], q: '', filter: 'open', view: 'list', by: 'due', rep: true });
    TK.pOpen.clear();
    document.getElementById('tk-q').value = '';
    switchAppView('tasks');
  });
  await until(() => TK.loaded && (TK.data.tasks || []).some(x => x.what === 'Сверить расписание') && document.querySelector('#tk-list .tk-prow'), 'no summary by person', 8000);
  const r = await page.evaluate(() => {
    const open = TK.data.tasks.filter(x => x.status !== 'done');
    const want = {};
    for (const x of open) {
      const k = (x.who || '').toLocaleLowerCase();
      const w = want[k] || (want[k] = { open: 0, over: 0 });
      w.open += 1;
      if (x.due_date && x.due_date < TK.data.today) w.over += 1;
    }
    const rows = [...document.querySelectorAll('#tk-list .tk-prow')];
    const got = Object.fromEntries(rows.map(row => [row.dataset.person, { open: +row.children[3].textContent, over: +row.children[4].textContent }]));
    return { ask: (document.querySelector('#tk-list .tk-meask')?.textContent || '').includes('Чтобы видеть свои задачи, выберите своё имя'),
      scope: tkScope(), want, got,
      keys: rows.map(row => row.dataset.person), taskRows: document.querySelectorAll('#tk-list .tk-row[data-tid]').length };
  });
  expect(r.ask, 'no prompt to choose one\'s name');
  expect(r.scope === 'others', `the tab did not open on the summary: ${r.scope}`);
  expect(new Set(r.keys).size === r.keys.length, `a person has two rows: ${r.keys}`);
  expect(JSON.stringify(Object.keys(r.want).sort()) === JSON.stringify([...r.keys].sort()), `not one row per person with open tasks: ${r.keys} / ${Object.keys(r.want)}`);
  expect(Object.entries(r.want).every(([k, w]) => r.got[k] && r.got[k].open === w.open && r.got[k].over === w.over), `the counts: ${JSON.stringify(r.got)} / ${JSON.stringify(r.want)}`);
  expect(r.taskRows === 0, 'the summary lists the tasks themselves');
  // the rows on the grid of the column names: each column at one x in the bar and in every row, the rows one height
  const g = await page.evaluate(() => {
    const x = el => Math.round(el.getBoundingClientRect().left);
    const bar = [...document.querySelectorAll('#tk-list > .tk-colbar[data-pbar] > span')];
    const rows = [...document.querySelectorAll('#tk-list .tk-prow')];
    return { n: bar.length, cols: [2, 3, 4, 5, 6].map(i => [x(bar[i]), ...rows.map(row => x(row.children[i]))]),
      h: rows.map(row => Math.round(row.getBoundingClientRect().height)) };
  });
  expect(g.n === 8 && g.cols.every(c => c.every(v => Math.abs(v - c[0]) <= 1)), `the columns of the summary are off: ${JSON.stringify(g)}`);
  expect(g.h.every(v => v === g.h[0]), `the rows of the summary differ in height: ${g.h}`);
  // a row unfolds to that person's open tasks, and folds again
  await page.click('#tk-list .tk-prow[data-person="анна"]');
  await until(() => document.querySelector('#tk-list .tk-ptasks .tk-row[data-tid]'), 'the row did not unfold', 3000);
  const opened = await page.evaluate(() => ({
    who: [...document.querySelectorAll('#tk-list .tk-ptasks .tk-row[data-tid]')].map(row => TK.data.tasks.find(x => x.id === +row.dataset.tid)?.who),
    want: TK.data.tasks.filter(x => x.who === 'Анна' && x.status !== 'done').length,
    expanded: document.querySelector('#tk-list .tk-prow[data-person="анна"] .tk-pchev').getAttribute('aria-expanded'),
  }));
  expect(opened.who.length === opened.want && opened.who.every(w => w === 'Анна') && opened.expanded === 'true', `the person's tasks: ${JSON.stringify(opened)}`);
  await page.click('#tk-list .tk-prow[data-person="анна"] .tk-pchev');
  await until(() => !document.querySelector('#tk-list .tk-ptasks'), 'the chevron did not fold the row', 3000);
  // «Мои» without a name: the prompt only
  await tkPick('scope', 'mine');
  await until(() => document.querySelector('#tk-list .tk-meask') && !document.querySelector('#tk-list .tk-row'), '«Мои» without a name shows tasks', 3000);
});

await step('tasks: my own first', async () => {
  // the name picked from the prompt: the tab opens on «Мои»
  await page.click('#tk-list .tk-meask .tk-mini:has-text("Мария")');
  await until(() => tkMe() === 'мария' && tkScope() === 'mine' && !document.querySelector('#tk-list .tk-meask') && document.querySelector('#tk-list .tk-row[data-tid]'), 'the name did not open «Мои»', 5000);
  const r = await page.evaluate(() => {
    const ids = sel => [...document.querySelectorAll(sel)].map(row => TK.data.tasks.find(x => x.id === +row.dataset.tid));
    const shown = ids('#tk-list .tk-group:not(.tk-fold) .tk-row[data-tid]');
    return { who: shown.map(x => x.who), n: shown.length, want: TK.data.tasks.filter(x => x.who === 'Мария' && x.status !== 'done').length,
      first: document.querySelector('#tk-list .tk-group')?.classList.contains('pcard-over'),
      fold: document.querySelector('#tk-list .tk-fold .pcd-n')?.textContent, foldRows: document.querySelectorAll('#tk-list .tk-fold .tk-row').length,
      head: document.getElementById('tk-sub').textContent, chip: (() => { const d = document.createElement('div'); d.innerHTML = tkFilterPopHtml(); return d.querySelector('[data-fk="scope"][data-fv="mine"] .lt-fo-n')?.textContent; })() };
  });
  expect(r.n === r.want && r.who.every(w => w === 'Мария'), `«Мои» holds others' tasks: ${JSON.stringify(r)}`);
  expect(r.first, 'the overdue ones are not first');
  expect(r.fold === '1' && r.foldRows === 0, `the done ones are not folded: ${JSON.stringify(r)}`);
  expect(r.head.startsWith('Мои задачи') && r.chip === String(r.want), `the head and the chip do not count mine: ${r.head} / ${r.chip}`);
  await page.click('#tk-list .tk-fold .tk-fold-btn');
  await until(() => document.querySelectorAll('#tk-list .tk-fold .tk-row.tk-done').length === 1, '«Выполнено» did not unfold', 3000);
  // «Жду от других»: what Мария asked others for
  await tkPick('scope', 'waiting');
  await sleep(200);
  const w = await page.evaluate(() => [...document.querySelectorAll('#tk-list .tk-row[data-tid]')].map(row => TK.data.tasks.find(x => x.id === +row.dataset.tid)?.what).sort());
  expect(JSON.stringify(w) === JSON.stringify(['Прислать смету', 'Проверить договор']), `«Жду от других»: ${w}`);
  // «Остальные»: no row of hers; «Все задачи» the full list
  await tkPick('scope', 'others');
  await until(() => document.querySelector('#tk-list .tk-prow'), 'no summary in «Остальные»', 3000);
  expect(await page.evaluate(() => !document.querySelector('#tk-list .tk-prow[data-person="мария"]') && tkFilterPopHtml().includes(t('tkStatusInSum'))),
    'the user has a row among the others, or the state is not greyed in the summary');
  await tkPick('scope', 'all');
  await until(() => document.querySelectorAll('#tk-list .tk-row[data-tid]').length === TK.data.tasks.filter(x => x.status !== 'done').length, '«Все задачи» is not the full list', 3000);
  if (shots) await page.screenshot({ path: `${shots}/tasks-mine.png` });
  await page.evaluate(async () => {
    for (const id of window.__tkMade || []) await fetch(`/api/tasks/${id}`, { method: 'DELETE' });
    await tkSaveMyName('');
    TK.scope = null; TK.doneOpen = false; TK.pOpen.clear();
    await loadTasks();
  });
  await page.setViewportSize({ width: 1300, height: 860 });
});

// The chosen segment of a segmented switch glides to the button picked (asked by the user): one pill under the
// buttons (core.js, segGlide), on the chosen button once it stops, carried by a transition of left and width; a
// redraw by innerHTML and a switch hidden and shown again leave it on the chosen one; no glide with less motion
await step('segmented switches: the chosen one glides', async () => {
  await page.evaluate(() => {
    switchAppView('dashboard'); DB.at = ''; setDashPeriod('week');
    window._segRun = [];
    if (!window._segRunOn) { window._segRunOn = true; document.addEventListener('transitionrun', e => { if (e.target.classList && e.target.classList.contains('seg-glide')) window._segRun.push(e.propertyName); }); }
  });
  const fit = (sel) => page.evaluate((sel) => {
    const box = document.querySelector(sel), p = box && box.querySelector(':scope > .seg-glide'), on = box && box.querySelector(':scope > .tk-on, :scope > .on');
    if (!p || !on) return false;
    const a = p.getBoundingClientRect(), b = on.getBoundingClientRect();
    return ['left', 'top', 'width', 'height'].every(k => Math.abs(a[k] - b[k]) <= 1) && getComputedStyle(on).backgroundColor === 'rgba(0, 0, 0, 0)';
  }, sel);
  const settled = (sel, what) => until((sel) => {
    const box = document.querySelector(sel), p = box && box.querySelector(':scope > .seg-glide'), on = box && box.querySelector(':scope > .tk-on, :scope > .on');
    if (!p || !on || p.getAnimations().length) return false;
    const a = p.getBoundingClientRect(), b = on.getBoundingClientRect();
    return ['left', 'top', 'width', 'height'].every(k => Math.abs(a[k] - b[k]) <= 1);
  }, what, 5000, sel);
  await settled('#db-periods', 'no pill on the chosen period');
  expect(await fit('#db-periods'), 'the chosen period keeps its own fill under the pill');
  await page.evaluate(() => { window._segRun = []; });
  await page.click('#db-periods button >> nth=2');
  await until(() => DB.data && DB.data.period === 'quarter', 'the quarter did not come');
  await until(() => window._segRun.includes('left') || window._segRun.includes('width'), 'the pill did not glide to the quarter');
  await settled('#db-periods', 'the pill did not stop on the quarter');
  // drawn again by innerHTML: still on the chosen one
  await page.evaluate(() => dbRenderHead());
  await settled('#db-periods', 'the pill left the chosen period after a redraw');
  // hidden and shown again: in place, no glide from the corner
  await page.evaluate(() => { switchAppView('home'); window._segRun = []; });
  await sleep(150);
  await page.evaluate(() => switchAppView('dashboard'));
  await settled('#db-periods', 'the pill is not on the chosen period after the section came back');
  expect(!(await page.evaluate(() => window._segRun.length)), 'the pill glided when the section came back');
  // less motion: in place at once
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    await page.evaluate(() => { window._segRun = []; });
    await page.click('#db-periods button >> nth=0');
    await until(() => DB.data && DB.data.period === 'week', 'the week did not come back');
    await settled('#db-periods', 'the pill did not come to the week with less motion');
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('#db-periods > .seg-glide')).transitionDuration.split(',').every(s => parseFloat(s) === 0)),
      'the pill has a transition with less motion');
    expect(!(await page.evaluate(() => window._segRun.length)), 'the pill glided with less motion');
  } finally { await page.emulateMedia({ reducedMotion: null }); }
});

// A widget with looks to switch keeps one height whatever look and whatever data (asked by the user: «Нагрузка
// недели» changed height between columns, bars, ring and line, and the cards below jumped with it); «Статистика»
// keeps its height from «С предыдущим» to «Год назад»
await step('dashboard widgets keep their height across views', async () => {
  const heights = async (id) => {
    const kinds = await page.evaluate(() => DB_CHART_KINDS.map(k => k[0]));
    const hs = [];
    for (const k of kinds) {
      // the look set as its menu sets it (the menu itself: the step «dashboard»); the heights are what this step checks
      await page.evaluate(([id, k]) => setDashChart(id, k), [id, k]);
      await until(([id, k]) => dbChartKind(id) === k && document.querySelector(`.db-w-${id} .db-chmore`), `the look ${k} of ${id} was not chosen`, 5000, [id, k]);
      hs.push(await page.evaluate((id) => Math.round(document.querySelector(`.db-w-${id} .db-c`).getBoundingClientRect().height), id));
    }
    return hs;
  };
  await page.evaluate(() => { switchAppView('dashboard'); DB.at = ''; setDashPeriod('week'); });
  await until(() => DB.data && DB.data.period === 'week' && !DB.data.past, 'the week did not come');
  const all = {};
  for (const id of ['time', 'load']) all[id] = await heights(id);
  await page.evaluate(() => { DB.at = '2020-01-06'; dbReload(); });
  await until(() => DB.data && DB.data.past, 'the past week did not come');
  await sleep(300);
  for (const id of ['time', 'load']) all[id].push(...await heights(id));
  await page.evaluate(() => { DB.at = ''; dbReload(); });
  for (const [id, hs] of Object.entries(all)) expect(new Set(hs).size === 1, `the body of ${id} changes height: ${hs.join(', ')}`);
  const kh = [];
  const was = await page.evaluate(() => dbPrefs().compare);
  for (const k of [0, 1]) {
    await page.click(`.db-w-kpis .db-wp button >> nth=${k}`);
    await until((k) => document.querySelectorAll('.db-w-kpis .db-wp button')[k]?.classList.contains('on'), 'the comparison was not chosen', 5000, k);
    await sleep(200);
    kh.push(await page.evaluate(() => Math.round(document.querySelector('.db-w-kpis').getBoundingClientRect().height)));
  }
  await page.evaluate((was) => setDashCompare(was), was);
  expect(kh[0] === kh[1], `«Статистика» changes height with the comparison: ${kh.join(', ')}`);
});

// The period's switch and its arrows in the head of «Обзор» stay put whatever period and whichever one is shown
// (asked by the user: the group is aligned right, and the name «30 ноября – 6 декабря» or «Декабрь 2026» moved it)
await step('dashboard head: the period switch and arrows stay put', async () => {
  const rects = () => page.evaluate(() => ['#db-periods', '#db-nav button[data-click="dbShiftPeriod"]'].flatMap(s => [...document.querySelectorAll(s)])
    .map(el => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)]; }));
  const was = await page.evaluate(() => state.uiLang);
  try {
    for (const lang of ['ru', 'en']) {
      await page.evaluate((lang) => { setUILanguage(lang); switchAppView('dashboard'); DB.at = ''; setDashPeriod('week'); }, lang);
      await until(() => DB.data && DB.data.period === 'week' && !DB.data.past, 'the week did not come');
      const first = JSON.stringify(await rects()), seen = [];
      for (const [k, p] of ['week', 'month', 'quarter', 'year'].entries()) {
        await page.click(`#db-periods button >> nth=${k}`);
        await until((p) => DB.data && DB.data.period === p, `the ${p} did not come`, 5000, p);
        seen.push(`${p}: ${await page.textContent('#db-nav .db-nav-name')}`);
        expect(JSON.stringify(await rects()) === first, `${lang}: the switch or the arrows moved with ${seen.at(-1)}`);
        for (let i = 0; i < 2; i++) {
          await page.click('#db-nav button[data-click="dbShiftPeriod"] >> nth=0');
          await until((i) => DB.data && DB.data.past, 'the period before did not come', 5000, i);
          await sleep(100);
          seen.push(`${p} ‹: ${await page.textContent('#db-nav .db-nav-name')}`);
          expect(JSON.stringify(await rects()) === first, `${lang}: the switch or the arrows moved with ${seen.at(-1)}`);
        }
        await page.click('#db-now button[data-click="dbToCurrent"]');
        await until(() => DB.data && !DB.data.past, 'the current period did not come back');
      }
    }
  } finally {
    await page.evaluate((was) => { setUILanguage(was); DB.at = ''; setDashPeriod('week'); }, was);
  }
});

// The automatic analysis after a transcription is a job of its own in the queue (asked by the user: often only the
// transcript is needed, and the analysis could not be cancelled during the transcription): in the drawer «Обработка»
// the recording running shows «Итоги» as its last step and «Без итогов» cancels only its analysis; a waiting
// recording's analysis is a row of «Дальше» with its own ✕
await step('queue window analysis row', async () => {
  let queue = [{ id: 9931, key: '9931:transcribe', state: 'running', kind: 'transcribe', follows: false, title: 'Обзор квартала', progress: 40, position: 0, stage_text: 'Распознавание речи...' },
    { id: 9931, key: '9931:analysis', state: 'waiting', kind: 'analysis', follows: true, title: 'Обзор квартала', progress: 40, position: 0 },
    { id: 9932, key: '9932:transcribe', state: 'waiting', kind: 'transcribe', follows: false, title: 'Планёрка отдела', progress: 0, position: 1 },
    { id: 9932, key: '9932:analysis', state: 'waiting', kind: 'analysis', follows: true, title: 'Планёрка отдела', progress: 0, position: 1 }];
  const cancelled = [], whole = [];
  const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/queue', r => json(r, queue));
  // the fake server keeps its pause: a poll after the click of «Пауза» read «not paused» and undid it (CPU_SLOW=4)
  let fakePaused = false;
  await page.route('**/api/queue/paused', r => json(r, { paused: fakePaused, meeting: false, hold: {}, window: {} }));
  await page.route('**/api/queue/*/analysis/cancel', r => {
    cancelled.push(r.request().url());
    const id = Number(r.request().url().match(/queue\/(\d+)\//)[1]);
    queue = queue.filter(q => !(q.kind === 'analysis' && q.id === id));
    return json(r, { ok: true });
  });
  await page.route('**/api/meetings/993*/cancel', r => { whole.push(r.request().url()); return json(r, {}); });
  try {
    await page.evaluate(() => loadQueue());
    await page.click('#q-btn');
    await until(() => !!document.querySelector('#q-pop .qd-now'), 'the drawer does not show the job running');
    const now = await page.evaluate(() => {
      const box = document.querySelector('#q-pop .qd-now');
      const [skip, stop] = [box.querySelector('.qd-pause-btn'), box.querySelector('.qd-stop')].map(b => {
        const r = b.getBoundingClientRect(), range = document.createRange();
        range.selectNodeContents(b);
        const tr = range.getBoundingClientRect();
        // the width unrounded: the row is shared in 1/64 px, two halves may round to two whole pixels
        return { w: Math.round(r.width * 100) / 100, mid: Math.round(r.left + r.width / 2), text: Math.round(tr.left + tr.width / 2), label: b.textContent.trim(), off: b.disabled, tip: b.title };
      });
      return { title: box.querySelector('.qd-n').textContent.trim(), steps: [...box.querySelectorAll('.qd-steps li')].map(li => `${li.textContent.replace('✓', '').trim()}:${li.className}`),
        meta: box.querySelector('.qd-stage').textContent.trim(), skip, stop };
    });
    expect(now.title === 'Обзор квартала', `the job running: ${now.title}`);
    expect(now.steps.join() === 'Звук:done,Текст:on,Голоса:qd-can,Итоги:qd-can', `the steps: ${now.steps}`);
    expect(now.meta.endsWith('40%'), `the progress: ${now.meta}`);
    // «Пауза» next to «Остановить» (reported by the user: only a switch at the foot, out of sight); the switch at the
    // foot is not shown while the job runs (no second «Пауза»)
    expect(now.skip.label === 'Пауза' && !now.skip.off && /Расшифровка остановится/.test(now.skip.tip), `«Пауза»: ${JSON.stringify(now.skip)}`);
    expect(await page.locator('#q-pop #qd-pause').count() === 0, 'a second «Пауза» at the foot while the job runs');
    expect(now.stop.label === 'Остановить' && Math.abs(now.skip.w - now.stop.w) < 0.5 && Math.abs(now.stop.mid - now.stop.text) <= 1 && Math.abs(now.skip.mid - now.skip.text) <= 1,
      `the two buttons are not of one width with their words centred: ${JSON.stringify(now)}`);
    // «Дальше»: the other recording and its analysis, each with its ✕ at the same place; the running one's analysis is not listed
    const rows = await page.$$eval('#q-pop .qd-next .qd-row', els => els.map(e => ({ kind: e.dataset.kind, val: e.querySelector('.qd-val').textContent.trim(),
      tip: e.querySelector('.q-x').title, x: Math.round(e.querySelector('.q-x').getBoundingClientRect().right) })));
    expect(rows.length === 2 && rows[0].kind === 'transcribe' && rows[1].kind === 'analysis' && rows[1].val === 'после расшифровки', `«Дальше»: ${JSON.stringify(rows)}`);
    expect(rows[1].tip === 'Отменить только анализ: расшифровка продолжится' && rows[0].x === rows[1].x, `the ✕ of «Дальше»: ${JSON.stringify(rows)}`);
    expect(await page.locator('#q-pop .qd-go').count() === 0, '«Начать сейчас» on a row nothing holds');
    if (process.env.SHOTS) await page.locator('#q-pop').screenshot({ path: `${process.env.SHOTS}/queue-analysis-row.png` });
    // «Пауза»: the whole queue paused, the switch at the foot says so
    await page.route('**/api/queue/pause', r => { fakePaused = true; return json(r, { paused: true }); });
    await page.click('#q-pop .qd-pause-btn');
    await until(() => state.queuePaused === true, '«Пауза» did not pause the queue');
    await page.unroute('**/api/queue/pause');
    fakePaused = false;
    await page.evaluate(() => { state.queuePaused = false; renderStatusbar(); });
    // the waiting recording's analysis: its ✕ cancels only it
    await page.click('#q-pop .qd-next .qd-row[data-kind="analysis"] .q-x');
    await until(() => document.querySelectorAll('#q-pop .qd-next .qd-row').length === 1, 'the analysis row did not go');
    expect(cancelled.length === 1 && /\/api\/queue\/9932\/analysis\/cancel$/.test(cancelled[0]) && whole.length === 0, `the cancel of the analysis: ${cancelled} ${whole}`);
    await page.evaluate(() => closeQueueDrawer());
  } finally {
    await page.unroute('**/api/queue');
    await page.unroute('**/api/queue/paused');
    await page.unroute('**/api/queue/*/analysis/cancel');
    await page.unroute('**/api/meetings/993*/cancel');
    await page.evaluate(() => loadQueue().catch(() => {}));
  }
});

// «Голоса» and «Итоги» of the transcription running, not begun yet, are turned off and on by a click on the step (asked
// by the user: what to prepare chosen in the card «Сейчас»); a step begun is no button; the steps keep their places
await step('queue window: the steps to come are turned off and on', async () => {
  let queue = [{ id: 9941, key: '9941:transcribe', state: 'running', kind: 'transcribe', follows: false, title: 'Разбор релиза', progress: 30, position: 0, stage_text: 'Распознавание речи...', voices: true },
    { id: 9941, key: '9941:analysis', state: 'waiting', kind: 'analysis', follows: true, title: 'Разбор релиза', progress: 30, position: 0 }];
  const posted = [];
  const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/queue', r => json(r, queue));
  await page.route('**/api/queue/paused', r => json(r, { paused: false, meeting: false, hold: {}, window: {} }));
  await page.route('**/api/queue/*/step', r => {
    const b = r.request().postDataJSON();
    posted.push(`${r.request().url().match(/queue\/(\d+)\//)[1]}:${b.step}:${b.on}`);
    if (b.step === 'voices') queue[0] = { ...queue[0], voices: b.on };
    if (b.step === 'summary') queue = b.on ? [queue[0], { ...queue[0], kind: 'analysis', follows: true, state: 'waiting', key: '9941:analysis' }] : [queue[0]];
    return json(r, { ok: true });
  });
  const steps = () => page.evaluate(() => [...document.querySelectorAll('#q-pop .qd-now .qd-steps li')].map(li => {
    const r = li.getBoundingClientRect(), b = li.querySelector('button');
    const pop = document.getElementById('q-pop').getBoundingClientRect();
    return { t: li.textContent.replace('✓', '').trim(), cls: li.className, btn: !!b, pressed: b ? b.getAttribute('aria-pressed') : '', tip: b ? b.title : '',
      at: `${Math.round(r.left)},${Math.round(r.top)}`, pop: `${Math.round(pop.left)},${Math.round(pop.width)}` };
  }));
  try {
    await page.evaluate(() => loadQueue());
    await page.click('#q-btn');
    await until(() => !!document.querySelector('#q-pop .qd-now .qd-st-btn'), 'the steps to come are no buttons');
    await sleep(500);  // the drawer slides in
    const a = await steps();
    expect(a.map(x => `${x.t}:${x.btn}:${x.pressed}`).join() === 'Звук:false:,Текст:false:,Голоса:true:true,Итоги:true:true', `the steps: ${JSON.stringify(a)}`);
    expect(a[2].tip === 'Не разделять по голосам' && a[3].tip === 'Не готовить итоги', `the hints: ${JSON.stringify(a)}`);
    await page.click('#q-pop .qd-now .qd-steps li:nth-child(3) button');
    await until(() => document.querySelector('#q-pop .qd-now .qd-steps li:nth-child(3)')?.classList.contains('skip'), '«Голоса» is not struck out');
    await page.click('#q-pop .qd-now .qd-steps li:nth-child(4) button');
    await until(() => document.querySelector('#q-pop .qd-now .qd-steps li:nth-child(4)')?.classList.contains('skip'), '«Итоги» is not struck out');
    await sleep(300);
    const b = await steps();
    expect(b[2].pressed === 'false' && b[2].tip === 'Разделить по голосам' && b[3].pressed === 'false' && b[3].tip === 'Подготовить итоги', `off: ${JSON.stringify(b)}`);
    expect(b.every((x, i) => x.at === a[i].at), `the steps moved: ${JSON.stringify([a, b])}`);
    if (process.env.SHOTS) await page.locator('#q-pop').screenshot({ path: `${process.env.SHOTS}/queue-steps-off.png` });
    await page.click('#q-pop .qd-now .qd-steps li:nth-child(4) button');
    await until(() => !document.querySelector('#q-pop .qd-now .qd-steps li:nth-child(4)')?.classList.contains('skip'), '«Итоги» did not come back');
    await page.click('#q-pop .qd-now .qd-steps li:nth-child(3) button');
    await until(() => !document.querySelector('#q-pop .qd-now .qd-steps li:nth-child(3)')?.classList.contains('skip'), '«Голоса» did not come back');
    expect(posted.join() === '9941:voices:false,9941:summary:false,9941:summary:true,9941:voices:true', `the requests: ${posted}`);
    // the split by voices begun: «Голоса» is the step going on, no button; «Итоги» still one
    queue[0] = { ...queue[0], progress: 70 };
    await page.evaluate(() => { const m = state.meetings.find(x => x.id === 9941) || (state.meetings.push({ id: 9941, title: 'Разбор релиза' }), state.meetings.at(-1)); m.status = 'diarizing'; return loadQueue(); });
    await until(() => document.querySelector('#q-pop .qd-now .qd-steps li:nth-child(3)')?.classList.contains('on'), '«Голоса» is not the step going on');
    const c = await steps();
    expect(!c[2].btn && c[3].btn, `a step begun is a button, or one to come is not: ${JSON.stringify(c)}`);
    await page.evaluate(() => closeQueueDrawer());
  } finally {
    await page.unroute('**/api/queue');
    await page.unroute('**/api/queue/paused');
    await page.unroute('**/api/queue/*/step');
    await page.evaluate(() => { state.meetings = state.meetings.filter(m => m.id !== 9941); return loadQueue().catch(() => {}); });
  }
});

// The player docked under the other sections (reported by the user: a recording played on after another section was
// opened, and nothing showed what was playing or where; then asked for the player itself, not a small copy). The same
// #player-footer element moves into #player-dock with its sizes kept, the section above gets shorter, play / pause
// works there, the title leads back (the bar back in its place), ✕ stops it; another recording opened takes the media
// and the dock goes; the playing recording deleted from the docked player stops and the dock goes
await step('player docked away from the recording', async () => {
  const docked = () => page.evaluate(() => { const d = document.getElementById('player-dock'); return !d.classList.contains('hidden') && d.contains(document.getElementById('player-footer')); });
  const paused = () => page.evaluate(() => document.getElementById('media-player').paused);
  const sizes = () => page.evaluate(() => ['play-pause-btn', 'speed-cycle-btn', 'rp-delete-btn', 'rp-min-btn', 'player-current-time'].map(id => {
    const r = document.getElementById(id).getBoundingClientRect(); return `${id}:${Math.round(r.width)}x${Math.round(r.height)}`; }).join(' '));
  await page.evaluate(() => switchAppView('library'));
  await page.evaluate(() => openMeeting(1));
  await until(() => state.activeMeeting && state.activeMeeting.id === 1 && document.getElementById('media-player').readyState >= 1, 'the recording did not load', 8000);
  await page.evaluate(() => switchWorkspaceTab('transcript'));
  const before = await sizes();
  // nothing played yet: no dock
  await page.evaluate(() => switchAppView('tasks'));
  await sleep(200);
  expect(!(await docked()), 'the player is docked before anything played');
  await page.evaluate(() => switchAppView('library'));
  await page.click('#play-pause-btn');
  await until(() => !document.getElementById('media-player').paused, 'the recording does not play');
  expect(!(await docked()), 'the player is docked in the recording\'s own view');
  await page.evaluate(() => { window.__footer = document.getElementById('player-footer'); });
  await page.evaluate(() => switchAppView('tasks'));
  await until(() => { const d = document.getElementById('player-dock'); return !d.classList.contains('hidden') && d.contains(window.__footer) && document.getElementById('player-footer') === window.__footer; }, 'the same player is not docked in «Задачи»');
  expect(await sizes() === before, `the controls changed their size in the dock: ${await sizes()} / ${before}`);
  const title = await page.evaluate(() => state.activeMeeting.title);
  expect((await page.textContent('#player-dock-title')).trim() === title, `the dock's title is not the recording's: ${await page.textContent('#player-dock-title')}`);
  const box = await page.evaluate(() => { const v = document.getElementById('tasks-view').getBoundingClientRect(), d = document.getElementById('player-dock').getBoundingClientRect(),
    s = document.getElementById('app-statusbar').getBoundingClientRect(), main = document.getElementById('player-dock').parentElement.getBoundingClientRect();
    return { over: v.bottom > d.top + 0.5, gap: Math.round(s.top - d.bottom), width: Math.round(main.width - d.width) }; });
  expect(!box.over && box.gap === 0 && box.width === 0, `the dock covers the section or is not above the status bar across the main area: ${JSON.stringify(box)}`);
  await page.click('#player-dock #play-pause-btn');
  await until(() => document.getElementById('media-player').paused, 'play / pause in the dock did not pause');
  expect(await docked(), 'the dock went away on a pause');
  await page.click('#player-dock #play-pause-btn');
  await until(() => !document.getElementById('media-player').paused, 'play / pause in the dock did not play again');
  const at = await page.evaluate(() => document.getElementById('media-player').currentTime);
  await page.click('#player-dock-title');
  await until(() => state.appView === 'library' && document.getElementById('player-dock').classList.contains('hidden')
    && document.getElementById('workspace-content').contains(window.__footer), 'the title did not lead back with the player in its place');
  expect(await page.evaluate(() => document.getElementById('media-player').currentTime) >= at && !(await paused()), 'the playback was lost on the way back');
  expect(await sizes() === before, `the controls changed their size back in place: ${await sizes()} / ${before}`);
  // the studio shows it docked too; the theatre is not entered by any of it
  await page.evaluate(() => switchAppView('studio'));
  await until(() => !document.getElementById('player-dock').classList.contains('hidden'), 'no docked player in the studio');
  expect(await page.evaluate(() => !document.getElementById('studio-view').classList.contains('hidden') && !state.theatre), 'the studio is not shown, or the theatre opened');
  await page.click('#player-dock .pd-x');
  await until(() => document.getElementById('media-player').paused && document.getElementById('player-dock').classList.contains('hidden')
    && document.getElementById('workspace-content').contains(window.__footer), '✕ did not stop and put the player back');
  await page.evaluate(() => switchAppView('tasks'));
  await sleep(200);
  expect(!(await docked()), 'the dock came back after ✕');
  // another recording opened while one plays: the media is the new one's, the dock does not stay with the old one
  await page.evaluate(() => switchAppView('library'));
  await page.click('#play-pause-btn');
  await until(() => !document.getElementById('media-player').paused, 'the recording does not play again');
  await page.evaluate(() => switchAppView('tasks'));
  await until(() => !document.getElementById('player-dock').classList.contains('hidden'), 'no dock the second time');
  await page.evaluate(() => openMeeting(2));
  await until(() => state.activeMeeting && state.activeMeeting.id === 2 && document.getElementById('media-player').readyState >= 1, 'the second recording did not load', 8000);
  await page.evaluate(() => switchAppView('tasks'));
  await sleep(200);
  expect(!(await docked()), 'the dock stayed with the recording that is no longer loaded');
  // the playing recording deleted from the docked player: the sound stops and the dock goes
  await page.evaluate(() => switchAppView('library'));
  await page.click('#play-pause-btn');
  await until(() => !document.getElementById('media-player').paused, 'the second recording does not play');
  await page.evaluate(() => switchAppView('home'));
  await until(() => !document.getElementById('player-dock').classList.contains('hidden'), 'no dock in «Сегодня»');
  await page.evaluate(() => { window.__ask = window.confirmDeleteDialog; window.confirmDeleteDialog = async () => ({}); });
  try {
    await page.click('#player-dock #rp-delete-btn');
    await until(() => !state.meetings.some(m => m.id === 2), 'the recording was not deleted', 8000);
    await until(() => document.getElementById('player-dock').classList.contains('hidden') && document.getElementById('media-player').paused
      && document.getElementById('workspace-content').contains(window.__footer), 'the deleted recording plays on or stays docked');
  } finally { await page.evaluate(() => { window.confirmDeleteDialog = window.__ask; }); }
  await page.evaluate(() => switchAppView('library'));
});

// «Кто был на встрече» (asked by the user: the speakers could not be renamed while the recording was recognized):
// while it is recognized the speakers' tab keeps a list of names (a rename tried in the text leads there), saved
// on the server; after it the voices left unnamed get a name of the list with one click each («Сопоставить голоса»)
await step('names listed while recognized, voices matched after', async () => {
  const id = 1;
  const put = names => page.evaluate(([mid, list]) => fetch(`/api/meetings/${mid}/attendees`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ names: list }) }).then(r => r.json()), [id, names]);
  await put([]);
  const real = await page.evaluate(mid => fetch(`/api/meetings/${mid}`).then(r => r.json()), id);
  const keys = ['SPEAKER_00', 'SPEAKER_01', 'SPEAKER_02'];
  let busy = true;
  const named = {};
  const patched = [];
  const fake = () => busy
    ? { ...real, status: 'transcribing', progress: 40, transcribing: true, speakers: { SPEAKER_00: { ...real.speakers.SPEAKER_00, name: 'Участник 1' } },
        segments: real.segments.map(s => ({ ...s, speaker: 'SPEAKER_00' })) }
    : { ...real, status: 'completed', transcribing: false,
        speakers: Object.fromEntries(keys.map((k, i) => [k, { ...real.speakers[k], name: named[k] || `Участник ${i + 1}` }])) };
  const handler = r => {
    if (r.request().method() === 'PATCH') {
      const body = r.request().postDataJSON();
      patched.push([body.speaker_id, body.name]);
      named[body.speaker_id] = body.name;
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fake()) });
  };
  const url = new RegExp(`/api/meetings/${id}(/speakers)?$`);
  await page.route(url, handler);
  try {
    await page.evaluate(mid => { switchAppView('library'); openRecordTab('transcript'); return selectMeeting(mid); }, id);
    await until(() => state.activeMeeting && state.activeMeeting.transcribing === true, 'the recording did not read as recognized');
    // a rename tried in the text: no request, the list of names instead
    await page.evaluate(() => renameSpeakerPrompt('SPEAKER_00'));
    await until(() => state.activeWorkspaceTab === 'speakers' && document.activeElement && document.activeElement.id === 'sp-att-input',
      'a rename while recognized did not lead to the list of names');
    expect(!patched.length, `a rename was sent while recognized: ${JSON.stringify(patched)}`);
    expect(await page.evaluate(() => document.getElementById('speakers-list').classList.contains('hidden')), 'the cards of «Участник 1» are shown while recognized');
    await page.fill('#sp-att-input', 'Вера Лосева');
    await page.press('#sp-att-input', 'Enter');
    await page.fill('#sp-att-input', 'Глеб Орлов, Дана Ким');
    await page.click('#sp-attendees .sp-att-add .an-btn');
    await until(() => document.querySelectorAll('#sp-att-chips .sp-att-chip').length === 3, 'the names did not appear as chips');
    // a refresh of the recording (its progress) keeps what is being typed
    await page.fill('#sp-att-input', 'Ник');
    await page.evaluate(() => renderSpeakersPanel());
    expect(await page.inputValue('#sp-att-input') === 'Ник', 'a refresh took what was typed');
    await page.fill('#sp-att-input', '');
    await until(mid => fetch(`/api/meetings/${mid}/people`).then(r => r.json()).then(d => d.attendees.join() === 'Вера Лосева,Глеб Орлов,Дана Ким'),
      'the list was not saved on the server', 5000, id);
    // the recognition ends: three voices without a name, the names of the list one click away
    busy = false;
    await page.evaluate(mid => selectMeeting(mid, false), id);
    await until(() => document.querySelectorAll('#sp-attendees .sp-match-row').length === 3, 'no «Сопоставить голоса» for three voices');
    // «Расшифровка» says so in one line; «Сопоставить» leads to the matching
    await page.evaluate(() => openRecordTab('transcript'));
    await until(() => !document.getElementById('tx-voices-hint').classList.contains('hidden'), 'no line about the voices on «Расшифровка»');
    const line = (await page.textContent('#tx-voices-text')).trim();
    expect(line === '3 голоса без имени', `the line: ${line}`);
    await page.click('#tx-voices-match');
    await until(() => state.activeWorkspaceTab === 'speakers' && document.querySelectorAll('#sp-attendees .sp-match-row').length === 3
      && document.getElementById('sp-attendees').getBoundingClientRect().top < innerHeight, '«Сопоставить» did not open «Сопоставить голоса»');
    const boxes = await page.evaluate(() => [...document.querySelectorAll('#sp-attendees .sp-match-row')].map(row => {
      const x = sel => Math.round(row.querySelector(sel).getBoundingClientRect().left);
      return { play: x('.sp-match-play'), chips: x('.sp-guests'), names: row.querySelectorAll('.sp-guests .sp-chip:not(.sp-chip-other)').length };
    }));
    expect(boxes.every(b => b.play === boxes[0].play && b.chips === boxes[0].chips && b.names === 3), `the rows are not aligned: ${JSON.stringify(boxes)}`);
    for (const [k, name] of [['SPEAKER_00', 'Вера Лосева'], ['SPEAKER_01', 'Глеб Орлов']]) {
      await page.click(`#sp-attendees .sp-match-row[data-spk="${k}"] .sp-chip:text-is("${name}")`);
      await until(([key, n]) => !document.querySelector(`#sp-attendees .sp-match-row[data-spk="${key}"]`)
        && ![...document.querySelectorAll('#sp-attendees .sp-chip')].some(c => c.textContent === n), `${name} is still offered`, 5000, [k, name]);
    }
    // two names for two voices are not guessed: the last one is still asked
    expect(await page.evaluate(() => document.querySelectorAll('#sp-attendees .sp-match-row').length === 1), 'the last voice was not asked');
    await page.click('#sp-attendees .sp-match-row[data-spk="SPEAKER_02"] .sp-chip:text-is("Дана Ким")');
    await until(() => document.getElementById('sp-attendees').classList.contains('hidden'), '«Сопоставить голоса» stayed with every voice named');
    expect(await page.evaluate(() => document.getElementById('tx-voices-hint').classList.contains('hidden')), 'the line about the voices stayed with every voice named');
    expect(JSON.stringify(patched) === JSON.stringify([['SPEAKER_00', 'Вера Лосева'], ['SPEAKER_01', 'Глеб Орлов'], ['SPEAKER_02', 'Дана Ким']]),
      `the renames sent: ${JSON.stringify(patched)}`);
  } finally {
    await page.unroute(url, handler);
    await put([]);
    await page.evaluate(mid => { document.querySelectorAll('#toast > *').forEach(x => x.remove()); return selectMeeting(mid, false); }, id).catch(() => {});
    await page.evaluate(() => openRecordTab('transcript')).catch(() => {});
  }
});

// A name typed at once after another recording was opened (its list still on its way) goes to that recording's own list:
// the previous recording's names were taken as its list and saved into it (found by an outside review)
await step('names typed after a switch of recordings stay with their recording', async () => {
  const put = (mid, names) => page.evaluate(([i, list]) => fetch(`/api/meetings/${i}/attendees`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ names: list }) }).then(r => r.json()), [mid, names]);
  await put(1, ['Вера Лосева']);
  await put(3, ['Дана Ким']);
  const real = {};
  for (const mid of [1, 3]) real[mid] = await page.evaluate(i => fetch(`/api/meetings/${i}`).then(r => r.json()), mid);
  const handler = r => {
    const mid = Number(r.request().url().match(/\/api\/meetings\/(\d+)$/)[1]);
    return r.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ...real[mid], status: 'transcribing', progress: 40, transcribing: true }) });
  };
  const url = /\/api\/meetings\/[13]$/;
  // the third recording's list comes late
  const slow = async r => { await new Promise(res => setTimeout(res, 1500)); return r.continue(); };
  const slowUrl = /\/api\/meetings\/3\/people$/;
  const sent = [];
  const watch = req => { if (req.method() === 'PUT' && /\/api\/meetings\/\d+\/attendees$/.test(req.url())) sent.push([req.url().match(/meetings\/(\d+)/)[1], req.postDataJSON().names]); };
  await page.route(url, handler);
  try {
    await page.evaluate(async () => { switchAppView('library'); await selectMeeting(1); openRecordTab('speakers'); });
    await until(() => [...document.querySelectorAll('#sp-att-chips .sp-att-chip')].some(c => c.textContent.includes('Вера Лосева')),
      'the first recording does not show its list', 8000);
    await page.route(slowUrl, slow);
    page.on('request', watch);
    await page.evaluate(async () => { await selectMeeting(3); openRecordTab('speakers'); });
    await until(() => state.activeMeeting && state.activeMeeting.id === 3 && document.getElementById('sp-att-input'), 'the third recording did not open');
    await page.fill('#sp-att-input', 'Ник Ветров');
    await page.press('#sp-att-input', 'Enter');
    await until(() => [...document.querySelectorAll('#sp-att-chips .sp-att-chip')].some(c => c.textContent.includes('Ник Ветров')),
      'the name typed did not appear', 6000);
    await until(() => fetch('/api/meetings/3/people').then(r => r.json()).then(d => d.attendees.includes('Ник Ветров')), 'the name was not saved', 6000);
    const second = await page.evaluate(() => fetch('/api/meetings/3/people').then(r => r.json()).then(d => d.attendees));
    expect(JSON.stringify(second) === JSON.stringify(['Дана Ким', 'Ник Ветров']), `the third recording's list: ${JSON.stringify(second)}`);
    expect(sent.every(([mid, names]) => mid === '3' && !names.includes('Вера Лосева')), `the lists sent: ${JSON.stringify(sent)}`);
  } finally {
    page.off('request', watch);
    await page.unroute(slowUrl, slow).catch(() => {});
    await page.unroute(url, handler);
    await put(1, []);
    await put(3, []);
    await page.evaluate(() => { document.querySelectorAll('#toast > *').forEach(x => x.remove()); return selectMeeting(1, false); }).catch(() => {});
    await page.evaluate(() => openRecordTab('transcript')).catch(() => {});
  }
});

// A recording being played, deleted or its sound removed: the player lets go of the file before the request goes
// (Windows does not delete a file being read: the source file stayed on the disk, found by an outside review);
// a deletion the server refuses loads the sound back
await step('the player lets go of a file before it is deleted', async () => {
  await page.evaluate(async () => { switchAppView('library'); await selectMeeting(1); });
  // the file itself may be gone (the demo recordings share one, deleted with the second recording above): the player's source counts
  await until(() => /\/api\/meetings\/1\/media/.test(document.getElementById('media-player').getAttribute('src') || ''), 'the sound was not given to the player', 8000);
  const held = [];
  const refuse = async r => {
    if (!['DELETE', 'POST'].includes(r.request().method())) return r.continue();
    held.push(await page.evaluate(() => !!document.getElementById('media-player').getAttribute('src')));
    return r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ detail: 'Запись занята' }) });
  };
  const url = /\/api\/meetings\/1(\/remove-media)?(\?.*)?$/;
  await page.route(url, refuse);
  await page.evaluate(() => { window.__askDel = window.confirmDeleteDialog; window.__ask = window.confirmDialog;
    window.confirmDeleteDialog = async () => ({ withSource: true }); window.confirmDialog = async () => true; });
  try {
    for (const fn of ['ctxDeleteRecording', 'ctxRemoveMedia']) {
      await page.evaluate(name => { state.contextMeetingId = 1; return window[name](); }, fn);
      await until(() => /\/api\/meetings\/1\/media/.test(document.getElementById('media-player').getAttribute('src') || ''),
        `${fn}: the sound was not loaded back after a refusal`);
    }
    expect(JSON.stringify(held) === '[false,false]', `the player still held the file when the request went: ${JSON.stringify(held)}`);
  } finally {
    await page.unroute(url, refuse);
    await page.evaluate(() => { window.confirmDeleteDialog = window.__askDel; window.confirmDialog = window.__ask;
      document.querySelectorAll('#toast > *').forEach(x => x.remove()); });
  }
});

// An export saved by itself after its job: its notice changes the folder it goes to (there is no setting for it, and a
// document saved by the page's «Сохранить как» does not tell the program its folder: found by an outside review)
await step('the folder of an export waiting for its job', async () => {
  const pick = r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, folder: 'D:\\Отчёты' }) });
  await page.route(/\/api\/export-dir\/pick$/, pick);
  try {
    await page.evaluate(() => { document.querySelectorAll('#toast > *').forEach(x => x.remove()); exportQueuedToast('translate', 'C:\\Документы'); });
    await until(() => [...document.querySelectorAll('#toast .toast-text')].some(x => x.textContent.includes('C:\\Документы')), 'no notice of the export');
    await page.click('#toast .toast-action');
    await until(() => [...document.querySelectorAll('#toast .toast-text')].some(x => x.textContent.includes('D:\\Отчёты')), 'the folder chosen is not told');
  } finally {
    await page.unroute(/\/api\/export-dir\/pick$/, pick);
    await page.evaluate(() => document.querySelectorAll('#toast > *').forEach(x => x.remove()));
  }
});

// «Язык анализа» changed in the settings: the open recording's «Язык» chip tells the language its next analysis
// is made in at once (it kept the former one until the recording was opened again: an outside review)
await step('the language of the analysis follows the setting', async () => {
  await page.evaluate(async () => { switchAppView('library'); await selectMeeting(1); });
  const pick = code => page.evaluate(c => { const sel = document.getElementById('set-analysis-lang');
    sel.value = c; sel.dispatchEvent(new Event('change', { bubbles: true })); }, code);
  await page.evaluate(() => openModal('settings', 'analysis'));
  try {
    await pick('de');
    await until(() => state.activeMeeting && state.activeMeeting.id === 1 && state.activeMeeting.analysis_lang_next === 'de',
      'the open recording kept the former language of its next analysis', 6000);
  } finally {
    await pick('auto');
    await until(() => state.activeMeeting && state.activeMeeting.analysis_lang_next !== 'de', 'the setting was not put back', 6000).catch(() => {});
    await page.evaluate(() => closeModal('settings'));
  }
});

// The interface «Основное» (ui_level): the rail keeps «Сегодня», «Записи», «Ассистент» and gives the rest under «Ещё»,
// «Студия» beside «Запись» goes; the switch, the settings, «Импорт» and «Запись» stay where they were; back to «Всё»
await step('the interface «Основное» and back', async () => {
  await page.evaluate(() => switchAppView('home'));
  const boxes = () => page.evaluate(() => Object.fromEntries(['rail-level', 'sb-settings-btn', 'rail-home', 'rail-libtable', 'tb-rec', 'strip-import', 'tb-bell'].map(id => {
    const r = document.getElementById(id).getBoundingClientRect(); return [id, [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)].join()];
  })));
  const before = await boxes();
  const saved = page.waitForResponse(r => r.url().endsWith('/api/settings') && r.request().method() === 'POST');
  await page.click('#rail-level');
  await saved;
  try {
    await until(() => document.documentElement.dataset.uiLevel === 'basic', 'the interface did not change');
    const shown = await page.evaluate(() => ['rail-dashboard', 'rail-tasks', 'rail-people', 'rail-dict', 'tb-rec-studio', 'rail-more']
      .map(id => !!document.getElementById(id).offsetParent));
    if (shown.join() !== 'false,false,false,false,false,true') throw new Error(`what «Основное» shows: ${shown.join()}`);
    if (await page.getAttribute('#rail-level', 'aria-checked') !== 'true') throw new Error('the switch does not say it is on');
    const after = await boxes();
    for (const id of ['rail-level', 'sb-settings-btn', 'rail-home', 'tb-rec', 'strip-import', 'tb-bell']) {  // «Студия» goes, left of them
      if (before[id] !== after[id]) throw new Error(`${id} moved: ${before[id]} -> ${after[id]}`);
    }
    const got = await page.evaluate(() => fetch('/api/system').then(r => r.json()));
    if ((got.settings || {}).ui_level !== 'basic') throw new Error('the choice was not saved');
    await page.click('#rail-more');
    await until(() => document.getElementById('text-menu'), 'no menu of «Ещё»');
    await page.click('#text-menu button:first-child');
    await until(() => state.appView === 'dashboard', 'the menu does not open «Обзор»');
    await until(() => { const i = document.querySelector('#app-rail .rail-ind').getBoundingClientRect();  // after its move
      const m = document.getElementById('rail-more').getBoundingClientRect(); return i.height > 0 && i.top >= m.top && i.bottom <= m.bottom; },
    'the rail does not mark «Ещё» for a section of it');
  } finally {
    await page.evaluate(() => { closeTextMenu(); switchAppView('home'); });
    if (await page.getAttribute('#rail-level', 'aria-checked') === 'true') {
      const back = page.waitForResponse(r => r.url().endsWith('/api/settings') && r.request().method() === 'POST');
      await page.click('#rail-level');
      await back;
    }
  }
  await until(() => document.documentElement.dataset.uiLevel === 'full' && !!document.getElementById('rail-tasks').offsetParent, 'not back to «Всё»');
});

// The assistant's answer shows its stages as the server reports them (the event «ask_stage» of /api/events, app/library_qa
// AskSteps): «Ищу в записях → Читаю фрагменты (5 из 8) → Пишу ответ»; under the answer «Как получен ответ: 3 этапа · 7 с»
// opens to the stages and the places of the recordings used. The model is replaced by a held answer
await step('assistant answer stages', async () => {
  await page.evaluate(async () => { switchAppView('ask'); await assistantLoad(); });
  await until(() => ASSIST.ready, 'the conversations did not load');
  let release;
  const held = new Promise(res => { release = res; });
  const asked = [];
  // two recordings of the library (earlier steps delete some of the demo ones)
  const recs = await page.evaluate(() => state.meetings.slice(0, 2).map(m => ({ id: m.id, title: m.title })));
  expect(recs.length === 2, 'fewer than two recordings');
  const answer = {
    found: true, mode: 'search', model: 'qwen2.5:7b', answer: 'Список задач готовит **Анна** [1], срок — пятница [2].',
    sources: [{ n: 1, meeting_id: recs[0].id, title: recs[0].title, date: '2026-11-20', start: 12, speaker: 'Анна', text: 'Разошлю список к пятнице' },
      { n: 2, meeting_id: recs[1].id, title: recs[1].title, date: '2026-11-21', start: 850, speaker: 'Олег', text: 'Срок — пятница' }],
    steps: [{ stage: 'search', ms: 900, records: 5 }, { stage: 'read', ms: 300, done: 8, total: 8 }, { stage: 'write', ms: 5800, cited: 2 }], ms: 7000,
  };
  await page.route('**/api/library/ask', async route => {
    asked.push(route.request().postDataJSON());
    await held;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) });
  });
  const steps = () => page.evaluate(() => [...document.querySelectorAll('#ask-thread .as-steps li')].map(li =>
    `${li.className || '-'}|${li.querySelector('.as-step-t').textContent}|${li.querySelector('small').textContent}`));
  try {
    await page.evaluate(() => {
      assistantNewChat();
      window.__modelOff = window.assistantModelOff;
      window.assistantModelOff = () => false;
      assistantSend('Кто отвечает за список задач?');
    });
    await until(() => document.querySelectorAll('#ask-thread .as-steps li').length === 3, 'no stages while the answer is prepared');
    let got = await steps();
    expect(got.join() === 'on|Ищу в записях|…,-|Читаю фрагменты|,-|Пишу ответ|', `at the start: ${got.join(' / ')}`);
    for (let i = 0; i < 30 && !asked.length; i++) await sleep(100);
    expect(asked.length === 1 && /^ask-\d+$/.test(asked[0].ask_id || ''), `the request: ${JSON.stringify(asked[0])}`);
    const askId = asked[0].ask_id;
    // the server's events: the search done, 5 fragments of 8 read; an event of another answer changes nothing
    await page.evaluate(id => {
      handleLiveEvent({ type: 'ask_stage', ask_id: 'ask-1', plan: ['write'], steps: [{ stage: 'write' }] });
      handleLiveEvent({ type: 'ask_stage', ask_id: id, plan: ['search', 'read', 'write'],
        steps: [{ stage: 'search', ms: 900, records: 5 }, { stage: 'read', done: 5, total: 8 }] });
    }, askId);
    got = await steps();
    expect(got.join() === 'done|Ищу в записях|найдено 5 записей,on|Читаю фрагменты|5 из 8,-|Пишу ответ|', `while reading: ${got.join(' / ')}`);
    const geo = await page.evaluate(() => {
      const ol = document.querySelector('#ask-thread .as-steps'), dots = [...ol.querySelectorAll('.as-step-dot')].map(d => d.getBoundingClientRect());
      return { tops: new Set(dots.map(d => Math.round(d.top))).size, w: Math.round(dots[0].width), green: getComputedStyle(ol.querySelector('.done .as-step-dot')).backgroundColor };
    });
    expect(geo.tops === 1 && geo.w === 22 && geo.green === 'rgb(48, 209, 88)', `the chain: ${JSON.stringify(geo)}`);
    if (shots) await page.screenshot({ path: `${shots}/assistant-stages-reading.png` });
    await page.evaluate(id => handleLiveEvent({ type: 'ask_stage', ask_id: id, plan: ['search', 'read', 'write'],
      steps: [{ stage: 'search', ms: 900, records: 5 }, { stage: 'read', ms: 300, done: 8, total: 8 }, { stage: 'write' }] }), askId);
    got = await steps();
    expect(got.join() === 'done|Ищу в записях|найдено 5 записей,done|Читаю фрагменты|8 фрагментов,on|Пишу ответ|…', `while writing: ${got.join(' / ')}`);
    release();
    await until(() => document.querySelector('#ask-thread .as-how-btn'), 'no «Как получен ответ» under the answer');
    const how = await page.evaluate(() => ({ text: document.querySelector('#ask-thread .as-how-btn').textContent.trim(),
      hidden: document.querySelector('#ask-thread .as-how-list').hidden, chain: !!document.querySelector('#ask-thread .as-steps') }));
    expect(how.text === 'Как получен ответ: 3 этапа · 7 с' && how.hidden && !how.chain, `under the answer: ${JSON.stringify(how)}`);
    await page.click('#ask-thread .as-how-btn');
    const open = await page.evaluate(() => ({
      expanded: document.querySelector('#ask-thread .as-how-btn').getAttribute('aria-expanded'),
      rows: [...document.querySelectorAll('#ask-thread .as-how-list > li')].map(li => `${li.querySelector('.as-how-t').textContent}|${li.querySelector('.as-how-note').textContent}|${li.querySelector('.as-how-ms').textContent}`),
      refs: [...document.querySelectorAll('#ask-thread .as-how-ref')].map(b => b.textContent.replace(/\s+/g, ' ').trim()),
    }));
    expect(open.expanded === 'true' && open.rows.join() === 'Поиск в записях|найдено 5 записей|0,9 с,Чтение фрагментов|8 фрагментов|0,3 с,Составление ответа|в ответе 2 места|5,8 с'
      && open.refs.join() === `▶ ${recs[0].title} · 00:12,▶ ${recs[1].title} · 14:10`, `the stages opened: ${JSON.stringify(open)}`);
    // opened, it stays open when the conversation is drawn again
    await page.evaluate(() => renderAssistant());
    expect(await page.evaluate(() => !document.querySelector('#ask-thread .as-how-list').hidden), 'the stages closed on a redraw');
    if (shots) await page.screenshot({ path: `${shots}/assistant-stages-how.png` });
    // a general answer has no search: no line under it
    await page.evaluate(() => {
      currentChat().items.push({ id: 994, question: 'Что такое RICE?', scope: state.askScope, scopeLabel: '', status: 'done', at: new Date().toISOString(),
        data: { found: true, mode: 'general', answer: 'Метод оценки.', sources: [], steps: [{ stage: 'write', ms: 2000 }], ms: 2100 } });
      renderAssistant();
    });
    expect(await page.evaluate(() => document.querySelectorAll('#ask-thread .as-how').length === 1), 'a general answer shows how it was made');
    await page.click('#ask-thread .as-how-ref >> nth=1');
    await until(id => state.appView === 'library' && state.activeMeeting && state.activeMeeting.id === id, 'a place does not open its recording', 5000, recs[1].id);
  } finally {
    release();
    await page.unroute('**/api/library/ask');
    await page.evaluate(() => {
      window.assistantModelOff = window.__modelOff;
      const chat = currentChat();
      if (chat) ASSIST.chats = ASSIST.chats.filter(c => c !== chat);
      ASSIST.chatId = null;
      assistantSaveSoon();
      switchAppView('home');
    });
  }
});

// «Сведения» as the processing history (both interfaces): «Звук ✓ → Текст ✓ → Голоса ✓ → Итоги ✓» from the recording's
// own data; a stage clicked shows what was done in it and «Переделать этот этап» opens the action the program has for it.
// The box of the details keeps its height from stage to stage (measured), the stages keep their places
await step('details: the processing history', async () => {
  await page.evaluate(() => { openMeeting(state.meetings[0].id); });
  await until(() => state.activeMeeting && (state.activeMeeting.segments || []).length > 0, 'the recording did not open');
  for (const level of ['full', 'basic']) {
    await page.evaluate(l => applyUiLevel(l), level);
    await page.evaluate(() => openRecordTab('info'));
    await until(() => document.querySelectorAll('#info-content .ih-steps [role="tab"]').length === 4, `${level}: no chain of four stages`);
    const chain = await page.$$eval('#info-content .ih-step', els => els.map(e => `${e.querySelector('[data-stage]').dataset.stage}:${e.className.replace('ih-step ', '')}`));
    expect(chain.join() === 'sound:ih-done,text:ih-done,voices:ih-done,summary:ih-done', `${level}: the chain ${chain}`);
    const sub = await page.textContent('#info-content [data-stage="text"] .ih-sub');
    expect(/GigaAM/.test(sub), `${level}: the text stage does not name its model: ${sub}`);
    const boxes = [];
    for (let i = 0; i < 4; i++) {
      await page.click(`#ih-tab-${i}`);
      boxes.push(await page.evaluate(() => { const d = document.getElementById('ih-detail').getBoundingClientRect();
        const s = document.getElementById('ih-tab-0').getBoundingClientRect(); return `${Math.round(d.height)}/${Math.round(s.x)}`; }));
    }
    expect(new Set(boxes).size === 1, `${level}: the details or the stages moved: ${boxes}`);
    expect(await page.getAttribute('#ih-tab-3', 'aria-selected') === 'true', `${level}: the stage clicked is not the one picked`);
    expect((await page.textContent('#ih-detail')).includes(await page.evaluate(() => t('ihSections'))), `${level}: the summary stage does not list its sections`);
    await page.click('#ih-tab-2');
    expect((await page.textContent('#ih-detail')).includes('Мария'), `${level}: the voices stage does not name the speakers`);
    await page.click('#ih-redo');
    await until(() => !!document.getElementById('sp-resplit-dlg'), `${level}: «Переделать этот этап» of the voices did not open the split by voices`);
    await page.evaluate(() => document.getElementById('sp-resplit-dlg')?.remove());
    await page.click('#ih-tab-1');
    await page.click('#ih-redo');
    await until(() => !!document.getElementById('recog-dlg'), `${level}: «Переделать этот этап» of the text did not open the recognition`);
    await page.click('#recog-dlg button[data-a="no"]');
    await until(() => !document.getElementById('recog-dlg'), 'the recognition dialog did not close');
  }
  await page.evaluate(() => { applyUiLevel('full'); openRecordTab('transcript'); });
});

// «Основное» in «Записи»: the name, the date, the length and the state, without the bar of the filters and views and
// «Обработать всё»; the search stays; the icon and the name of a row stay where they are; «Всё» gets its table back
await step('the interface «Основное»: «Записи»', async () => {
  await page.evaluate(() => { applyUiLevel('full'); switchAppView('libtable'); });
  await until(() => document.querySelectorAll('#lt-body .lt-row').length > 0, 'no rows in «Записи»');
  const cols = () => page.$$eval('#lt-body .lt-hrow [data-col]', els => els.map(e => e.dataset.col).join());
  const place = () => page.evaluate(() => { const r = document.querySelector('#lt-body .lt-row'); const k = r.querySelector('.lt-kind').getBoundingClientRect();
    const n = r.querySelector('.lt-c-name').getBoundingClientRect(); const q = document.getElementById('lt-q').getBoundingClientRect();
    return [k.x, n.x, q.x, q.width, q.height].map(Math.round).join(); });
  const full = await cols(), fullPlace = await place();
  await page.evaluate(() => applyUiLevel('basic'));
  try {
    expect(await cols() === 'name,date,duration,status', `the columns of «Основное»: ${await cols()}`);
    expect((await hid('#lt-bar')) && (await hid('#lt-process')), 'the bar of the filters or «Обработать всё» is shown');
    expect(await place() === fullPlace, `the icon, the name or the search moved: ${fullPlace} -> ${await place()}`);
    await page.fill('#lt-q', 'Планёрка');
    await until(() => document.querySelectorAll('#lt-body .lt-row').length === 1, 'the search of «Основное» does not find the recording');
    await page.fill('#lt-q', '');
    await page.evaluate(() => onLibTableSearch(''));
  } finally {
    await page.evaluate(() => applyUiLevel('full'));
  }
  expect(await cols() === full, `«Всё» did not get its columns back: ${await cols()}`);
  expect(await page.isVisible('#lt-bar'), 'the bar of the filters is not back in «Всё»');
});

// «Основное» on «Сегодня»: today only (no «Календарь» День · Неделя · Месяц), the mode in one line with «Изменить»,
// the captions of a recording and their translation in one click (the settings live_captions_auto and live_translate_to,
// as the studio's chips), «Мои задачи» and the day's meetings; «Всё» gets its cards back
await step('the interface «Основное»: «Сегодня»', async () => {
  await page.evaluate(() => { applyUiLevel('full'); switchAppView('home'); });
  await until(() => document.querySelectorAll('#td-cards .td-card').length > 1, 'no cards of the day in «Всё»');
  const saved = await page.evaluate(() => ({ cap: state.system.settings.live_captions_auto, tr: state.system.settings.live_translate_to }));
  const settings = () => page.evaluate(() => fetch('/api/system').then(r => r.json()).then(d => d.settings));
  await page.evaluate(() => applyUiLevel('basic'));
  try {
    await until(() => document.querySelectorAll('#td-cards .td-card').length === 1 && !!document.querySelector('#td-cards .td-card-mine'),
      'the cards of «Основное» are not «Мои задачи» alone');
    expect((await hid('#td-spans')) && (await hid('#td-mode')), 'the calendar or the cards of the modes are shown');
    expect(await page.isVisible('#td-day'), 'the meetings of the day are not shown');
    // the head of «Сегодня» starts where the head of «Записи» does (found by the user: «Основное» centred «Сегодня»
    // in a narrow column, the content jumped between the sections)
    const headX = () => page.evaluate(() => Math.round([...document.querySelectorAll('.vx-stile')].find(e => e.getClientRects().length).getBoundingClientRect().left));
    const todayX = await headX();
    await page.evaluate(() => switchAppView('libtable'));
    await until(() => document.querySelectorAll('#lt-body .lt-row').length > 0, 'no rows in «Записи»');
    const recX = await headX();
    expect(Math.abs(todayX - recX) <= 1, `the heads of «Сегодня» and «Записи» are not on one line: ${todayX} / ${recX}`);
    await page.evaluate(() => switchAppView('home'));
    await until(() => !!document.querySelector('#td-cards .td-card-mine'), '«Сегодня» did not come back');
    // «Мои задачи» is as wide as «Встречи сегодня» in a narrow window too (found by the user: under 1250 px it took
    // one cell of a grid, half of the width)
    const vp = page.viewportSize();
    for (const w of [1200, vp.width]) {
      await page.setViewportSize({ width: w, height: vp.height });
      await sleep(150);
      const ws = await page.evaluate(() => ['#td-cards .td-card-mine', '#td-day'].map(q => Math.round(document.querySelector(q).getBoundingClientRect().width)));
      expect(Math.abs(ws[0] - ws[1]) <= 1, `at ${w} px «Мои задачи» is ${ws[0]} px wide, «Встречи сегодня» ${ws[1]} px`);
    }
    await until(() => /\S/.test(document.querySelector('#td-basic-mode b')?.textContent || ''), 'the line of the mode does not name it');
    await page.click('#td-mode-change');
    await until(() => document.querySelectorAll('#text-menu [role="menuitem"], #text-menu button').length > 1, '«Изменить» does not list the modes');
    await page.evaluate(() => closeTextMenu());
    // the captions: one click turns them on as the studio's chip does, the setting follows
    await until(() => document.querySelectorAll('#td-tr-sel option').length > 2, 'the list of the translation is empty');
    const before = await page.getAttribute('#td-cap-sw', 'aria-checked');
    await page.click('#td-cap-sw');
    const after = before === 'true' ? 'false' : 'true';
    await until(a => document.getElementById('td-cap-sw').getAttribute('aria-checked') === a
      && document.getElementById('st-cap-pill').getAttribute('aria-checked') === a, 'the switch and the studio do not agree', 3000, after);
    await until(async a => (await fetch('/api/system').then(r => r.json())).settings.live_captions_auto === a, 'the captions were not saved', 4000, after);
    await page.selectOption('#td-tr-sel', 'en');
    await until(() => document.getElementById('live-translate-select').value === 'en', 'the studio did not take the language');
    await until(async () => (await fetch('/api/system').then(r => r.json())).settings.live_translate_to === 'en', 'the language was not saved', 4000);
    expect((await settings()).live_translate_to === 'en', 'the translation is not «en»');
  } finally {
    await page.evaluate(s => { saveUiSetting('live_captions_auto', s.cap || 'false'); saveUiSetting('live_translate_to', s.tr || '');
      studioPrefsFromSettings(); }, saved);
    await page.evaluate(() => applyUiLevel('full'));
  }
  await until(() => document.querySelectorAll('#td-cards .td-card').length > 1, '«Всё» did not get its cards back');
  expect(await page.isVisible('#td-spans'), '«Календарь» is not back in «Всё»');
});

// «Основное», the recording's screen: the captions' switch and the list of the translation in place of the chips, the
// models and the gear; the presets, the side rail and «Вопросы» are hidden; the row keeps its height between the levels
await step('the interface «Основное»: the recording screen', async () => {
  await page.evaluate(() => { applyUiLevel('full'); openLiveStudio(); });
  await until(() => !document.getElementById('studio-view').classList.contains('hidden'), 'the studio did not open');
  const saved = await page.evaluate(() => ({ cap: state.system.settings.live_captions_auto, tr: state.system.settings.live_translate_to }));
  const rowH = () => page.evaluate(() => Math.round(document.querySelector('#studio-view .st-tabrow').getBoundingClientRect().height));
  // the side rail is not in «Основное», so the tabs are measured from the start of their row
  const tabX = () => page.evaluate(() => Math.round(document.getElementById('st-tab-text').getBoundingClientRect().left
    - document.querySelector('#studio-view .st-tabrow').getBoundingClientRect().left));
  const fullH = await rowH(), fullX = await tabX();
  await page.evaluate(() => applyUiLevel('basic'));
  try {
    for (const sel of ['#st-cap-pill', '#st-tr-pill', '#st-models-pill', '#st-cap-more-btn', '#st-tab-ask', '#side-studio', '#studio-view .st-presets'])
      expect((await hid(sel)), `«Основное» shows ${sel} on the recording screen`);
    expect(await page.isVisible('#live-cap-sw') && await page.isVisible('#live-tr-sel'), 'the switch or the list is not shown');
    expect(await rowH() === fullH, `the row of the tabs changed its height: ${fullH} -> ${await rowH()}`);
    expect(await tabX() === fullX, `«Текст» moved: ${fullX} -> ${await tabX()}`);
    await until(() => document.querySelectorAll('#live-tr-sel option').length > 2, 'the list of the translation is empty');
    const before = await page.getAttribute('#live-cap-sw', 'aria-checked');
    const after = before === 'true' ? 'false' : 'true';
    await page.click('#live-cap-sw');
    await until(a => document.getElementById('live-cap-sw').getAttribute('aria-checked') === a
      && String(document.getElementById('live-captions-toggle').checked) === a, 'the switch did not turn the captions', 3000, after);
    await until(async a => (await fetch('/api/system').then(r => r.json())).settings.live_captions_auto === a, 'the captions were not saved', 4000, after);
    await page.selectOption('#live-tr-sel', 'de');
    await until(() => document.getElementById('live-translate-select').value === 'de', 'the studio did not take the language');
    await until(async () => (await fetch('/api/system').then(r => r.json())).settings.live_translate_to === 'de', 'the language was not saved', 4000);
  } finally {
    await page.evaluate(s => { saveUiSetting('live_captions_auto', s.cap || 'false'); saveUiSetting('live_translate_to', s.tr || '');
      studioPrefsFromSettings(); }, saved);
    await page.evaluate(() => applyUiLevel('full'));
  }
  expect(await page.isVisible('#st-cap-pill') && (await hid('#live-cap-sw')), '«Всё» did not get the chips back');
  await page.evaluate(() => switchAppView('home'));
});

// «Основное», the open recording: «Расшифровка», «Итоги», «Сведения»; the summary above the text with «Копировать
// итоги»; «Кто это?» at a voice without a name names it with one click; translation, export and recognition in «⋯»;
// the title and the tabs stay in place between the levels
await step('the interface «Основное»: the open recording', async () => {
  const h = { 'Content-Type': 'application/json' };
  const id = await page.evaluate(() => state.meetings.find(m => m.title === 'Планёрка отдела')?.id || 1);
  const was = await page.evaluate(async id => {
    const m = await fetch(`/api/meetings/${id}`).then(r => r.json());
    const p = await fetch(`/api/meetings/${id}/people`).then(r => r.json());
    const [spk] = Object.entries(m.speakers || {}).filter(([, s]) => s.name === 'Анна');
    return { spk: spk && spk[0], color: spk && spk[1].color, attendees: p.attendees_saved ? p.attendees : null };
  }, id);
  expect(!!was.spk, 'the demo recording has no «Анна»');
  await page.evaluate(async ([id, was, h]) => {
    await fetch(`/api/meetings/${id}/speakers`, { method: 'PATCH', headers: h, body: JSON.stringify({ speaker_id: was.spk, name: 'Участник 3', color: was.color }) });
    await fetch(`/api/meetings/${id}/attendees`, { method: 'PUT', headers: h, body: JSON.stringify({ names: ['Мария', 'Олег', 'Анна'] }) });
  }, [id, was, h]);
  await page.evaluate(async id => { applyUiLevel('full'); spCtx.data = null; await openMeeting(id); openRecordTab('transcript'); }, id);
  await until(() => document.querySelectorAll('#transcript-inner .segment-group').length > 2, 'the text is not shown');
  const place = () => page.evaluate(() => ['meeting-title-input', 'nav-transcript', 'nav-info'].map(i => {
    const r = document.getElementById(i).getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height)]; }));
  const fullPlace = await place();
  expect((await hid('#tx-sum')) && (await hid('#transcript-inner .spk-ask')), '«Всё» shows the parts of «Основное»');
  await page.evaluate(() => applyUiLevel('basic'));
  try {
    expect(JSON.stringify(await place()) === JSON.stringify(fullPlace), `the title or the tabs moved: ${JSON.stringify(fullPlace)} -> ${JSON.stringify(await place())}`);
    for (const sel of ['#nav-speakers', '#translate-menu-btn', '#meeting-features', '#tx-model-chip', '#tx-layout-chat', '#speaker-pills-container', '#chapters-bar'])
      expect((await hid(sel)), `«Основное» shows ${sel} in the recording`);
    expect(await page.textContent('#nav-summary .tb-lbl:not(.ui-full-only)') === await page.evaluate(() => t('tabSummaryBasic')), '«Анализ» is not «Итоги»');
    expect(await page.isVisible('#transcript-search'), 'the search in the text is gone');
    // the summary above the text and its copy
    await until(() => !document.getElementById('tx-sum').classList.contains('hidden') && /\S/.test(document.getElementById('tx-sum-body').textContent),
      'the summary is not above the text');
    await page.evaluate(() => { window.__copied = null; navigator.clipboard.writeText = async s => { window.__copied = s; }; });
    await page.click('#copy-sum');
    await until(() => (window.__copied || '').length > 5, '«Копировать итоги» copied nothing');
    // «Кто это?»: once, at the first block of the voice, with the free name
    await until(() => document.querySelectorAll('#transcript-inner .spk-ask').length === 1
      && [...document.querySelectorAll('#transcript-inner .spk-ask .spk-ask-chip')].some(b => b.textContent === 'Анна'), '«Кто это?» does not offer «Анна»');
    await page.click('#transcript-inner .spk-ask .spk-ask-chip:text-is("Анна")');
    await until(sp => state.activeMeeting.speakers[sp].name === 'Анна' && !document.querySelector('#transcript-inner .spk-ask'),
      'the click did not name the voice', 4000, was.spk);
    // «⋯»: translation is there for the open recording
    await page.click('[data-click="openActiveRecordingMenu"]');
    await until(() => !document.getElementById('ctx-translate-item').classList.contains('hidden'), '«⋯» has no «Перевести…»');
    await page.evaluate(() => hideContextMenu());
    await page.click('#tx-sum-more');
    await until(() => !document.getElementById('wview-summary')?.classList.contains('hidden'), '«Подробнее» did not open «Итоги»');
    await page.evaluate(() => openRecordTab('transcript'));
  } finally {
    await page.evaluate(async ([id, was, h]) => {
      await fetch(`/api/meetings/${id}/speakers`, { method: 'PATCH', headers: h, body: JSON.stringify({ speaker_id: was.spk, name: 'Анна', color: was.color }) });
      await fetch(`/api/meetings/${id}/attendees`, { method: 'PUT', headers: h, body: JSON.stringify({ names: was.attendees || [] }) });
      applyUiLevel('full');
      spCtx.data = null;
      await openMeeting(id);
    }, [id, was, h]);
  }
  expect(await page.isVisible('#nav-speakers') && (await hid('#tx-sum')), '«Всё» did not get «Участники» back');
  await page.click('[data-click="openActiveRecordingMenu"]');
  await until(() => document.getElementById('ctx-translate-item').classList.contains('hidden'), '«Всё» shows «Перевести…» in «⋯»');
  await page.evaluate(() => hideContextMenu());
});

// «Обработка» in the top strip: the chip left of «Импорт» in both levels, with the bell's place between them; Импорт
// and Запись never move when it comes or goes; a narrow window keeps the percent alone. Its drawer: «Готово сегодня»
// opens a recording, «Пауза обработки» pauses the queue, the status bar's queue opens it too; an import shows each file
// at once («Проверка файла…», then «Копирование › Звук › Текст › Итоги»)
await step('processing chip and drawer', async () => {
  const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  const running = [{ id: 9941, key: '9941:transcribe', state: 'running', kind: 'transcribe', follows: false, title: 'Синхронизация команды', progress: 45, position: 0 },
    { id: 9942, key: '9942:transcribe', state: 'waiting', kind: 'transcribe', follows: false, title: 'Обзор квартала', progress: 0, position: 1 },
    { id: 9943, key: '9943:translate', state: 'waiting', kind: 'translate', lang: 'en', follows: false, title: 'Планёрка отдела', progress: 0, position: 2 }];
  let queue = [];
  await page.route('**/api/queue', r => json(r, queue));
  await page.route('**/api/queue/paused', r => json(r, { paused: false, meeting: false, hold: {}, window: {} }));
  const was = await page.evaluate(() => document.documentElement.dataset.uiLevel);
  const box = (sel) => page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), h: Math.round(r.height), w: Math.round(r.width) }; }, sel);
  try {
    await page.evaluate(() => { switchAppView('home'); closeQueueDrawer(); });
    for (const level of ['full', 'basic']) {
      await page.evaluate((l) => applyUiLevel(l), level);
      queue = [];
      await page.evaluate(() => { qd.chip = ''; return loadQueue(); });
      await until(() => document.getElementById('q-btn').classList.contains('q-idle'), `${level}: the chip shows a job with nothing running`);
      const before = [await box('#strip-import'), await box('#tb-rec')];
      queue = running;
      await page.evaluate(() => loadQueue());
      await until(() => document.getElementById('q-btn').classList.contains('q-run'), `${level}: no chip while a job runs`);
      const after = [await box('#strip-import'), await box('#tb-rec')];
      expect(JSON.stringify(before) === JSON.stringify(after), `${level}: «Импорт» or «Запись» moved with the chip: ${JSON.stringify([before, after])}`);
      const chip = await box('#q-btn'), split = await box('.imp-split'), bell = await box('#tb-bell-slot');
      expect(chip.r <= split.l && chip.t === split.t && chip.h === split.h, `${level}: the chip is not left of «Импорт» on its line: ${JSON.stringify([chip, split])}`);
      const order = await page.evaluate(() => { const c = document.getElementById('q-btn'), b = document.getElementById('tb-bell-slot'), i = document.querySelector('.imp-split');
        return !!(c.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) && !!(b.compareDocumentPosition(i) & Node.DOCUMENT_POSITION_FOLLOWING); });
      expect(order && bell.w === 0, `${level}: the bell's place is not between the chip and «Импорт»: ${JSON.stringify(bell)}`);
      const text = await page.evaluate(() => [...document.querySelectorAll('#q-btn .q-long, #q-btn .q-short, #q-btn .q-more')].filter(s => s.getClientRects().length).map(s => s.textContent.trim()));
      expect(text[0] === 'Текст 45%' && text[1] === '+2', `${level}: the chip says ${JSON.stringify(text)}`);
    }
    // a narrow window: the percent alone
    await page.setViewportSize({ width: 900, height: 860 });
    await sleep(200);
    const narrow = await page.evaluate(() => [...document.querySelectorAll('#q-btn .q-long, #q-btn .q-short, #q-btn .q-more')].filter(s => s.getClientRects().length).map(s => s.textContent.trim()));
    expect(narrow[0] === '45%', `the narrow chip says ${JSON.stringify(narrow)}`);
    const n = [await box('#q-btn'), await box('.imp-split'), await box('#tb-rec')];
    expect(n[0].r <= n[1].l && n[1].r <= n[2].l && n[2].r <= 900, `the narrow strip: ${JSON.stringify(n)}`);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/processing-chip-900.png`, clip: { x: 0, y: 0, width: 900, height: 60 } });
    await page.setViewportSize({ width: 1300, height: 860 });
    await page.evaluate(() => applyUiLevel('full'));
    // the status bar's queue opens the same drawer
    await page.evaluate(() => openStatusbarQueue());
    await until(() => qd.open && !!document.querySelector('#q-pop .qd-now'), 'the status bar does not open the drawer');
    const next = await page.$$eval('#q-pop .qd-next .qd-row', els => els.map(e => e.querySelector('.qd-name').textContent.trim()));
    expect(next.join() === 'Обзор квартала,Планёрка отдела', `«Дальше»: ${next}`);
    // «Готово сегодня»: a recording finished today, a click opens it and closes the drawer
    const done = await page.evaluate(() => {
      const d = new Date(), p = (x) => String(x).padStart(2, '0');
      const m = state.meetings.find(x => x.status === 'completed');
      if (!m) return null;
      window._qdKeep = { id: m.id, at: m.completed_at };
      m.completed_at = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} 09:17:00`;
      renderQueueDrawer();
      return m.id;
    });
    expect(done != null, 'no finished recording in the demo data');
    const doneRows = await page.$$eval('#q-pop .qd-done .qd-row', els => els.map(e => e.textContent));
    expect(doneRows.length >= 1 && doneRows[0].includes('09:17'), `«Готово сегодня»: ${doneRows}`);
    // «Пауза» on the card of the job running pauses the queue, «Продолжить» in its place lets it go again
    await page.click('#q-pop .qd-pause-btn');
    await until(() => state.queuePaused === true && document.querySelector('#q-pop .qd-pause-btn')?.textContent === 'Продолжить', '«Пауза» did not pause the queue');
    // the job running stands still on «Пауза» (app/transcriber._hold_if_paused): no time left is told
    expect(await page.evaluate(() => jobTiming({ id: -1, started_at: Date.now() / 1000 - 120 }, 40) === null), 'a time left on «Пауза»');
    await page.click('#q-pop .qd-pause-btn');
    await until(() => state.queuePaused === false && document.querySelector('#q-pop .qd-pause-btn')?.textContent === 'Пауза', '«Продолжить» did not let the queue go');
    if (process.env.SHOTS) await page.locator('#q-pop').screenshot({ path: `${process.env.SHOTS}/processing-drawer.png` });
    await page.click('#q-pop .qd-done .qd-row');
    await until(() => !qd.open && state.activeMeeting && state.activeMeeting.id === window._qdKeep.id, 'a finished recording did not open');
    await page.evaluate(() => { const m = state.meetings.find(x => x.id === window._qdKeep.id); if (m) m.completed_at = window._qdKeep.at; switchAppView('home'); });
    // import: a row for each file at once, its check, its copy, then the steps of its recording
    queue = [];
    await page.evaluate(() => loadQueue());
    let release;
    const gate = new Promise(f => { release = f; });
    await page.route('**/api/meetings/upload', async r => { await gate; return json(r, { created: [{ id: 1 }] }); });
    await page.route('**/api/meetings/local-path', async r => { await gate; return json(r, { created: [{ id: 2 }] }); });
    await page.evaluate(() => {
      window._qdStubs = { requireRecognitionModel, askImportParams };
      window.requireRecognitionModel = () => true;
      window.askImportParams = () => false;
      uploadInBackground([new File(['x'.repeat(2048)], 'Встреча с партнёрами.mp4', { type: 'video/mp4' })], { source: 'import', model: 'x', language: 'ru', speakers: 0 }, null);
    });
    await until(() => qd.open && document.querySelectorAll('#q-pop .qd-imp .qd-row').length === 1, 'the drawer did not show the file at once');
    const first = await page.textContent('#q-pop .qd-imp .qd-row');
    expect(/Проверка файла…|Копирование/.test(first), `the file sent: ${first}`);
    const chipNow = await page.textContent('#q-btn .q-long');
    expect(/Проверка файла…|Копирование \d+%/.test(chipNow), `the chip during the import: ${chipNow}`);
    await page.evaluate(() => { importPaths(['D:\\Записи\\Интервью, часть 2.mp4', 'D:\\Записи\\Голосовая заметка.m4a']); });
    await until(() => document.querySelectorAll('#q-pop .qd-imp .qd-row').length === 3, 'the paths have no rows at once');
    const paths = await page.$$eval('#q-pop .qd-imp .qd-row', els => els.slice(1).map(e => e.textContent));
    expect(paths[0].includes('Проверка файла…') && paths[1].includes('ждёт'), `the paths: ${JSON.stringify(paths)}`);
    if (process.env.SHOTS) await page.locator('#q-pop').screenshot({ path: `${process.env.SHOTS}/processing-import.png` });
    release();
    await until(() => [...document.querySelectorAll('#q-pop .qd-imp .qd-row')].length === 3
      && [...document.querySelectorAll('#q-pop .qd-imp .qd-row')].every(r => r.querySelector('.qd-chain span')?.classList.contains('done')),
    'the files did not show their copy done', 8000);
    const steps = await page.$$eval('#q-pop .qd-imp .qd-row:first-child .qd-chain span', els => els.map(e => e.textContent.replace('✓', '').trim()));
    expect(steps.join(' › ') === 'Копирование › Звук › Текст › Итоги', `the chain: ${steps}`);
  } finally {
    await page.unroute('**/api/queue');
    await page.unroute('**/api/queue/paused');
    await page.unroute('**/api/meetings/upload').catch(() => {});
    await page.unroute('**/api/meetings/local-path').catch(() => {});
    await page.setViewportSize({ width: 1300, height: 860 });
    await page.evaluate((lvl) => {
      if (window._qdStubs) { window.requireRecognitionModel = window._qdStubs.requireRecognitionModel; window.askImportParams = window._qdStubs.askImportParams; }
      closeQueueDrawer(); qd.imports = []; applyUiLevel(lvl || 'full'); switchAppView('home');
      return loadQueue().catch(() => {});
    }, was);
  }
});

// «Обзор», a widget's bars by weeks: every bar starts at the same place whatever its label, and the scroll of more rows
// than fit is the app's thin one in a lane of its own, never over the values (the system's white one covered them)
await step('overview bars aligned, the scroll beside the values', async () => {
  await page.evaluate(async () => { switchAppView('dashboard'); setDashPeriod('quarter'); setDashChart('time', 'bar'); });
  try {
    await until(() => document.querySelectorAll('.db-w-time .dbc-hb').length > 6, 'no bars by weeks');
    const got = await page.evaluate(() => {
      const c = document.querySelector('.db-w-time .db-c');
      const starts = new Set([...c.querySelectorAll('.dbc-hb-t')].map(x => Math.round(x.getBoundingClientRect().left)));
      const v = [...c.querySelectorAll('.dbc-hb-v')].map(x => x.getBoundingClientRect().right);
      const cs = getComputedStyle(c);
      return { starts: starts.size, right: Math.max(...v), inner: c.getBoundingClientRect().right - parseFloat(cs.paddingRight),
        gutter: cs.scrollbarGutter, width: cs.scrollbarWidth };
    });
    expect(got.starts === 1, `the bars start at ${got.starts} places`);
    expect(got.gutter.includes('stable') && got.width === 'auto', `the scroll of the widget: ${JSON.stringify(got)}`);
    expect(got.right <= got.inner + 0.5, `a value reaches under the scroll: ${JSON.stringify(got)}`);
  } finally {
    await page.evaluate(() => { setDashChart('time', 'col'); setDashPeriod('week'); switchAppView('home'); });
  }
});

// «Модели»: the downloads of the status bar open the drawer at the right edge under the strip: the model downloading
// with its steps, size and «Отменить» across the card (no pause: the downloads have none), «Дальше» for a model asked
// for meanwhile, «Установлены» with «Удалить»; «Обработка» has a row of the download that opens it; «Отменить» stops
// the download and the model of «Дальше» starts
await step('models drawer', async () => {
  let active = true, cancels = 0;
  const started = [];
  await page.route('**/api/models/status', async route => {
    const resp = await route.fetch();
    const j = await resp.json();
    for (const m of j.whisper_catalog || []) {
      if (m.id === 'parakeet-v3') { m.installed = true; m.disk_mb = 640; }
      if (m.id === 'large-v3') m.installed = false;
    }
    j.setup_state = active
      ? { active: true, model_id: 'large-v3-turbo', progress: 62, downloaded_mb: 890, total_mb: 1450, status: 'Whisper Turbo: 890 МБ из 1450 МБ (62%)', logs: [] }
      : { active: false, model_id: 'large-v3-turbo', progress: 0, cancelled: true, status: 'Загрузка отменена', error: '', logs: [] };
    return route.fulfill({ response: resp, json: j });
  });
  await page.route('**/api/models/setup/cancel', route => { cancels++; active = false; return route.fulfill({ json: { ok: true } }); });
  await page.route('**/api/models/setup', route => { started.push(route.request().postDataJSON()); return route.fulfill({ json: { active: true } }); });
  try {
    await page.evaluate(() => fetch('/api/models/status').then(r => r.json()).then(updateWhisperModelsUI).then(renderStatusbar));
    await until(() => !document.getElementById('sb-dl').classList.contains('hidden'), 'the status bar shows no download');
    await page.click('#sb-dl');
    await until(() => md.open && !!document.querySelector('#md-pop .qd-now'), 'the downloads do not open «Модели»');
    // at the right edge under the strip, as «Обработка» (after its slide in)
    await until(w => { const p = document.getElementById('md-pop').getBoundingClientRect(), s = document.getElementById('app-strip').getBoundingClientRect();
      return Math.abs(p.top - s.bottom) < 2 && Math.abs(p.right - w) < 2; }, 'the drawer is not under the strip at the right edge', 3000, page.viewportSize().width);
    const now = await page.evaluate(() => {
      const card = document.querySelector('#md-pop .qd-now');
      const acts = card.querySelector('.qd-acts').getBoundingClientRect(), btn = card.querySelector('.qd-stop').getBoundingClientRect();
      return { title: card.querySelector('.qd-title').textContent, steps: [...card.querySelectorAll('.qd-steps li')].map(li => `${li.className}:${li.textContent.replace('✓', '').trim()}`),
        meta: card.querySelector('.qd-meta').textContent, btns: [...card.querySelectorAll('.qd-acts button')].map(b => b.textContent.trim()), full: Math.abs(acts.width - btn.width) < 1 };
    });
    expect(/Whisper Turbo/.test(now.title) && /распознавание речи/.test(now.title), `the model of «Сейчас»: ${now.title}`);
    expect(now.steps.join(' ') === 'done:Место on:Загрузка :Проверка :Готово', `the steps: ${now.steps}`);
    expect(/890 МБ из 1,4 ГБ · 62%/.test(now.meta), `the size and percent: ${now.meta}`);
    expect(now.btns.join() === 'Отменить' && now.full, `«Отменить» alone across the card: ${JSON.stringify(now)}`);
    const inst = await page.$$eval('#md-inst .qd-row', els => els.map(e => e.textContent));
    expect(inst.some(x => /Parakeet TDT v3.*640 МБ.*Удалить/.test(x)), `the installed models: ${JSON.stringify(inst)}`);
    // another Whisper model asked for meanwhile: «Дальше», not a silent refusal of the server
    await page.evaluate(() => startWhisperModelDownload('large-v3', true));
    await until(() => document.querySelectorAll('#md-next .qd-row').length === 1, 'the model asked for meanwhile is not in «Дальше»');
    expect(/Whisper Pro.*начнётся после текущей загрузки/.test(await page.textContent('#md-next')), 'the row of «Дальше»');
    expect(!started.length, 'the queued model was sent to the server at once');
    // the same rows keep their marks in one column: the size and «Удалить» / ✕ at the same x
    const cols = await page.evaluate(() => [...document.querySelectorAll('#md-pop .md-row')].map(r => {
      const s = r.querySelector('.md-size').getBoundingClientRect(), b = r.querySelector('button').getBoundingClientRect();
      return [Math.round(s.right), Math.round(b.right)];
    }));
    expect(cols.every(c => c[0] === cols[0][0] && c[1] === cols[0][1]), `the sizes and buttons are not in one column: ${JSON.stringify(cols)}`);
    if (shots) await page.locator('#md-pop').screenshot({ path: `${shots}/models-drawer.png` });
    await page.keyboard.press('Escape');
    await gone('#md-pop', 'Escape did not close «Модели»');
    // «Обработка» shows the download as a row that opens «Модели»
    await page.evaluate(() => openQueueDrawer());
    await until(() => !!document.querySelector('#qd-models .qd-row'), '«Обработка» has no row of the download');
    expect(/Whisper Turbo.*62%/.test(await page.textContent('#qd-models')), 'the row of the download in «Обработка»');
    await page.click('#qd-models .qd-row');
    await until(() => md.open && !qd.open, 'the row did not open «Модели» in place of «Обработка»');
    // «Отменить»: the download stops, the model of «Дальше» starts, as the main model stays
    await page.click('#md-pop .qd-stop');
    await until(() => !document.querySelector('#md-next'), 'the queued model did not leave «Дальше»', 6000);
    await sleep(300);
    expect(cancels === 1, `cancel asked ${cancels} times`);
    expect(started.length === 1 && started[0].whisper_model === 'large-v3' && started[0].select === false, `the queued model did not start: ${JSON.stringify(started)}`);
    // the server (here) has nothing running: the drawer says so
    await until(() => !document.querySelector('#md-pop .qd-now') && !!document.querySelector('#md-pop .qd-empty'), 'the drawer still shows a download', 6000);
    await page.evaluate(() => closeModelsDrawer());
    // from the settings of the models too
    await page.evaluate(() => openModal('settings', 'models'));
    await sleep(400);
    await page.click('#md-open-set');
    await until(() => md.open, 'the settings do not open «Модели»');
    await page.evaluate(() => { closeModelsDrawer(); closeModal('settings'); });
  } finally {
    await page.unroute('**/api/models/status');
    await page.unroute('**/api/models/setup/cancel');
    await page.unroute('**/api/models/setup');
    await page.evaluate(() => {
      clearInterval(window._whisperPollTimer); window._whisperPollTimer = null;
      md.queue = []; closeModelsDrawer(); closeQueueDrawer();
      return fetch('/api/models/status').then(r => r.json()).then(updateWhisperModelsUI).then(renderStatusbar);
    }).catch(() => {});
  }
});

// «Уведомления»: the bell stands between «Обработка» and «Импорт» in both levels and moves neither «Импорт» nor
// «Запись»; a recording that fails or is transcribed is told with its count on the bell, «Повторить» retries the
// failed one, «Отметить всё прочитанным» empties the count; the list and what was read are kept in this browser
await step('notifications', async () => {
  const was = await page.evaluate(() => document.documentElement.dataset.uiLevel || 'full');
  let retried = 0;
  await page.route('**/api/meetings/*/retry', route => { retried++; return route.fulfill({ json: { ok: true } }); });
  try {
    await page.evaluate(() => { try { localStorage.removeItem('verbaliox_notices'); } catch (e) {} ntLoad(); renderNoticeBell(); });
    for (const lvl of ['basic', 'full']) {
      await page.evaluate(l => applyUiLevel(l), lvl);
      await sleep(200);
      const m = await page.evaluate(() => {
        const box = id => document.getElementById(id).getBoundingClientRect();
        const withBell = [box('strip-import').left, box('tb-rec').left];
        const bell = box('tb-bell'), imp = box('strip-import');
        document.getElementById('tb-bell').style.display = 'none';
        const without = [box('strip-import').left, box('tb-rec').left];
        document.getElementById('tb-bell').style.display = '';
        return { withBell, without, bell: [bell.width, bell.height, bell.right], imp: [imp.left, imp.height], badge: document.getElementById('tb-bell-n').classList.contains('hidden') };
      });
      expect(m.withBell.every((x, i) => Math.abs(x - m.without[i]) < 0.5), `${lvl}: the bell moves «Импорт» or «Запись»: ${JSON.stringify(m)}`);
      expect(m.bell[0] === m.bell[1] && m.bell[2] < m.imp[0] && m.imp[0] - m.bell[2] < 16, `${lvl}: the bell is not just left of «Импорт»: ${JSON.stringify(m)}`);
      expect(m.badge, `${lvl}: a count with nothing new`);
    }
    // a recording that fails and one transcribed, as the events of the server tell them
    const ids = await page.evaluate(() => {
      const [a, b] = state.meetings.filter(m => m.status === 'completed').slice(0, 2);
      a.status = 'transcribing'; b.status = 'transcribing';
      handleLiveEvent({ type: 'progress', id: a.id, status: 'failed', error_message: 'Не хватило памяти' });
      handleLiveEvent({ type: 'progress', id: b.id, status: 'completed' });
      handleLiveEvent({ type: 'progress', id: b.id, status: 'completed' });  // told once
      return [a.id, b.id];
    });
    expect(await page.textContent('#tb-bell-n') === '2', `the count: ${await page.textContent('#tb-bell-n')}`);
    expect(/новых: 2/.test(await page.getAttribute('#tb-bell', 'title')), 'the title of the bell');
    await page.click('#tb-bell');
    await until(() => nt.open && document.querySelectorAll('#nt-new .nt').length === 2, 'the drawer does not list the two');
    const rows = await page.$$eval('#nt-new .nt', els => els.map(e => e.textContent));
    expect(/Расшифровка готова: «.+».*Открыть/.test(rows[0]) && /Не удалось обработать «.+».*Повторить/.test(rows[1]), `the rows: ${JSON.stringify(rows)}`);
    if (shots) await page.locator('#nt-pop').screenshot({ path: `${shots}/notifications.png` });
    // the failed one as the server has it now: no text (one with a text gets the dialog «Распознать заново»)
    await page.route(`**/api/meetings/${ids[0]}`, route => route.request().method() === 'GET'
      ? route.fulfill({ json: { id: ids[0], status: 'failed', segments: [], transcript_model: '' } }) : route.fallback());
    await page.click('#nt-new .nt:nth-child(2) .nt-act');
    await until(() => !nt.open, '«Повторить» did not close the drawer');
    await sleep(300);
    expect(retried === 1, `retry asked ${retried} times`);
    await page.unroute(`**/api/meetings/${ids[0]}`);
    expect(await page.textContent('#tb-bell-n') === '1', 'the retried one is still new');
    await page.click('#tb-bell');
    await until(() => nt.open, 'the bell does not open the drawer again');
    // one read by its own button (asked by the user: without opening the recording): under «Ранее», the drawer open
    expect(await page.locator('#nt-new .nt-seen').count() === 1 && await page.locator('#nt-old .nt-seen').count() === 0,
      'a new row has no «Отметить прочитанным», or a read one has');
    await page.click('#nt-new .nt-seen');
    await until(() => document.getElementById('tb-bell-n').classList.contains('hidden'), '«Отметить прочитанным» left a count');
    expect(await page.evaluate(() => nt.open) && await page.isVisible('#nt-pop') && await page.locator('#nt-old .nt').count() === 2 && retried === 1,
      'the one marked read did not go under «Ранее», or the drawer closed, or it was sent again');
    // all read: «Отметить всё прочитанным» fades out, its place kept (asked by the user: it showed with nothing new);
    // a read row is quiet beside a new one
    await until(() => !document.querySelector('#nt-pop .nt-read-all.is-on') && getComputedStyle(document.querySelector('#nt-pop .nt-read-all')).visibility === 'hidden',
      '«Отметить всё прочитанным» stays with nothing new');
    await gone('#nt-pop .nt-read-all', '«Отметить всё прочитанным» visible with nothing new');
    await page.evaluate(() => { nt.items[0].read = false; ntSave(); renderNoticeBell(); renderNoticeDrawer(); });
    await until(() => document.querySelector('#nt-pop .nt-read-all.is-on') && getComputedStyle(document.querySelector('#nt-pop .nt-read-all')).opacity === '1',
      '«Отметить всё прочитанным» did not come back with something new');
    const look = await page.evaluate(() => {
      const st = s => { const b = document.querySelector(s); return b && [getComputedStyle(b).fontWeight, getComputedStyle(b).color]; };
      return { fresh: st('#nt-new .nt .nt-b > b'), old: st('#nt-old .nt .nt-b > b'), bg: getComputedStyle(document.querySelector('#nt-new .nt')).backgroundColor };
    });
    expect(look.fresh && look.old && look.fresh[0] === '600' && look.old[0] === '400' && look.fresh[1] !== look.old[1] && look.bg !== 'rgba(0, 0, 0, 0)',
      `new and read rows look alike: ${JSON.stringify(look)}`);
    await page.click('#nt-pop .nt-read-all');
    await until(() => document.getElementById('tb-bell-n').classList.contains('hidden'), '«Отметить всё прочитанным» left a count');
    expect(await page.locator('#nt-old .nt').count() === 2 && await page.locator('#nt-new').count() === 0, 'the read ones are not under «Ранее»');
    expect(/новых нет/.test(await page.getAttribute('#tb-bell', 'title')), 'the title of the bell when all is read');
    await page.keyboard.press('Escape');
    await gone('#nt-pop', 'Escape did not close the drawer');
    // kept in this browser
    const kept = await page.evaluate(() => { ntLoad(); return [nt.items.length, nt.items.every(x => x.read)]; });
    expect(kept[0] === 2 && kept[1], `the list was not kept: ${kept}`);
    // a click on the row of the failed one opens the recording, it does not send it again (found in a review)
    await page.evaluate(() => { window._ntOpenWas = ntOpenMeeting; window._ntOpened = []; ntOpenMeeting = id => window._ntOpened.push(id); });
    await page.click('#tb-bell');
    await until(() => nt.open, 'the bell does not open the drawer a third time');
    await page.locator('#nt-old .nt', { hasText: 'Не удалось обработать' }).click({ position: { x: 8, y: 8 } });
    await sleep(300);
    const opened = await page.evaluate(() => { const o = window._ntOpened; ntOpenMeeting = window._ntOpenWas; return o; });
    expect(retried === 1 && opened.length === 1 && opened[0] === ids[0], `the row: retried ${retried}, opened ${JSON.stringify(opened)}`);
    await page.evaluate(ids => ids.forEach(id => { const m = state.meetings.find(x => x.id === id); if (m) m.status = 'completed'; }), ids);
  } finally {
    await page.unroute('**/api/meetings/*/retry');
    await page.evaluate(l => { closeNoticeDrawer(); applyUiLevel(l); return loadMeetingsList(); }, was).catch(() => {});
  }
});

// The card of a new version: first in «Уведомления» and at the top of Settings → Обновления, «Скачано → Подпись
// проверена → Установится при выходе», «Перезапустить сейчас» installs, «Что нового» shows the notes; while it
// downloads, its percent and no restart
// A part shown or hidden by the class «hidden» fades in and out (asked by the user: things blinked); the class is the
// state at once; a swap (one hidden, one shown) does not stand both at once; «less motion» has none
await step('parts fade in and out', async () => {
  const r = await page.evaluate(async () => {
    const tick = (ms = 0) => new Promise(res => setTimeout(res, ms));
    const box = document.createElement('div');
    box.innerHTML = '<div id="fp-a" style="height:20px"><button>a</button></div><div id="fp-b" class="hidden" style="height:20px">b</div>'
      + '<div id="fp-c" class="hidden" style="height:40px"><span id="fp-c1" class="hidden">c</span></div><div id="fp-list"></div>'
      + '<div id="fp-d" class="macos-menu" style="position:static">d</div>';
    document.body.appendChild(box);
    await tick(400);  // nothing shown in the last 350 ms
    const a = document.getElementById('fp-a'), b = document.getElementById('fp-b'), c = document.getElementById('fp-c');
    const out = {};
    a.classList.add('hidden'); await tick();
    out.leaving = [a.classList.contains('hidden'), getComputedStyle(a).display, a.getAnimations().length, getComputedStyle(a).pointerEvents, a.inert];
    await tick(260);
    out.left = [getComputedStyle(a).display, a.style.display + a.style.pointerEvents, a.style.height, a.inert, a.classList.contains('vx-fading-out')];
    a.classList.remove('hidden'); await tick();
    out.entering = a.getAnimations().length;
    a.classList.add('hidden'); b.classList.remove('hidden'); await tick();
    out.swap = [getComputedStyle(a).display, b.getAnimations().length];
    // a band shown with its button: only the band fades in
    c.classList.remove('hidden'); document.getElementById('fp-c1').classList.remove('hidden'); await tick();
    out.nested = [c.getAnimations().length, document.getElementById('fp-c1').getAnimations().length];
    await tick(400);
    // a list drawn again in the same moment as its empty state is hidden: the empty state goes at once
    b.classList.add('hidden'); document.getElementById('fp-list').innerHTML = '<p>row</p>'; await tick();
    out.drawn = getComputedStyle(b).display;
    await tick(400);
    // a part with its own entrance does not play it again on the way out
    const d = document.getElementById('fp-d');
    d.classList.add('hidden'); await tick(20);
    out.own = [getComputedStyle(d).display, d.getAnimations().filter(x => x.animationName).length];
    await tick(300);
    // a filter typed (vxQuiet): no motion
    c.classList.add('hidden'); vxQuiet(); await tick();
    out.quiet = getComputedStyle(c).display;
    await tick(400);
    // shown again while it fades out and focused at once (a menu reopened from the keyboard): the focus lands
    a.classList.remove('hidden'); await tick(400);
    a.classList.add('hidden'); await tick(20);
    a.classList.remove('hidden'); a.querySelector('button').focus();
    out.refocus = document.activeElement === a.querySelector('button');
    box.remove();
    return out;
  });
  expect(r.leaving[0] && r.leaving[1] === 'block' && r.leaving[2] === 1 && r.leaving[3] === 'none' && r.leaving[4], `leaving: ${r.leaving}`);
  expect(r.left[0] === 'none' && r.left[1] === '' && r.left[2] === '20px' && !r.left[3] && !r.left[4], `left: ${r.left}`);
  expect(r.entering === 1, `entering: ${r.entering}`);
  expect(r.swap[0] === 'none' && r.swap[1] === 1, `a swap: ${r.swap}`);
  expect(r.nested[0] === 1 && r.nested[1] === 0, `nested: ${r.nested}`);
  expect(r.drawn === 'none', `a list drawn with its empty state hidden: ${r.drawn}`);
  expect(r.own[0] === 'block' && r.own[1] === 0, `its own entrance played on the way out: ${r.own}`);
  expect(r.quiet === 'none', `a quiet change faded: ${r.quiet}`);
  expect(r.refocus, 'a part shown again while fading out did not take the focus');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    const still = await page.evaluate(async () => {
      const a = document.createElement('div'); a.textContent = 'a'; document.body.appendChild(a);
      await new Promise(res => setTimeout(res, 400));
      a.classList.add('hidden'); await new Promise(res => setTimeout(res, 0));
      const d = getComputedStyle(a).display; a.remove(); return d;
    });
    expect(still === 'none', `with less motion: ${still}`);
  } finally { await page.emulateMedia({ reducedMotion: null }); }
});

await step('update card', async () => {
  const info = { current: '0.9.8', available: true, auto: true, enabled: true, signature_checked: true, git_checkout: false, can_install: true, checked_at: 1,
    latest: { version: '9.9.9', zip_size: 50331648, notes: '## 9.9.9 — English\n\n- New.\n\n## 9.9.9\n\n- Новое.', url: '' },
    download: { active: false, done: true, progress: 100, version: '9.9.9' } };
  let installs = 0;
  await page.route(/\/api\/update(\?.*)?$/, route => route.fulfill({ json: info }));  // the hourly check of the page too
  await page.route('**/api/update/install', route => { installs++; return route.fulfill({ json: { ok: true } }); });
  const ask = await page.evaluate(() => { window._ntAsk = window.askConfirm; window.askConfirm = async () => true; return true; });
  try {
    await page.evaluate(async () => { updateState.info = await (await fetch('/api/update')).json(); renderUpdateStatus(); });
    expect(await page.textContent('#tb-bell-n') === '1', 'the new version is not counted on the bell');
    await page.click('#tb-bell');
    await until(() => nt.open && !!document.querySelector('#nt-pop .vcard'), 'no card in the drawer');
    const card = await page.evaluate(() => {
      const c = document.querySelector('#nt-pop .vcard');
      return { first: c.previousElementSibling.classList.contains('qd-sec') && !c.previousElementSibling.previousElementSibling.classList.contains('qd-sec'),
        title: c.querySelector('.vcard-h').textContent, steps: [...c.querySelectorAll('.qd-steps li')].map(li => `${li.className}:${li.textContent.replace('✓', '').trim()}`),
        btns: [...c.querySelectorAll('.qd-acts button')].map(b => b.textContent.trim()) };
    });
    expect(card.first, 'the card is not first under «Новое»');
    expect(/Версия 9\.9\.9 готова к установке.*48 МБ/.test(card.title), `the title: ${card.title}`);
    expect(card.steps.join(' ') === 'done:Скачано done:Подпись проверена on:Установится при выходе', `the steps: ${card.steps}`);
    expect(card.btns.join() === 'Перезапустить сейчас,Что нового', `the buttons: ${card.btns}`);
    if (shots) await page.locator('#nt-pop').screenshot({ path: `${shots}/update-card.png` });
    await page.click('#nt-pop .vcard .qd-acts button:nth-child(2)');
    await until(() => !!document.getElementById('upd-dlg'), '«Что нового» did not open the notes');
    expect((await page.textContent('#upd-dlg')).includes('Новое'), 'the notes of the version');
    await page.evaluate(() => document.getElementById('upd-dlg')?.remove());
    if ((await hid('#nt-pop'))) await page.click('#tb-bell');
    await page.click('#nt-pop .vcard .qd-acts button:nth-child(1)');
    await until(() => installs === 1, '«Перезапустить сейчас» did not install', 3000).catch(() => {});
    expect(installs === 1, `install asked ${installs} times`);
    // at the top of Settings → Обновления
    await page.evaluate(() => { closeNoticeDrawer(); openModal('settings', 'updates'); });
    await sleep(400);
    const set = await page.evaluate(() => {
      const slot = document.getElementById('upd-card-set');
      return { shown: !!slot.querySelector('.vcard') && slot.getClientRects().length > 0, first: slot.previousElementSibling.classList.contains('sx-section-head') };
    });
    expect(set.shown && set.first, `the card of the settings: ${JSON.stringify(set)}`);
    // as wide as the card of settings under it, its buttons at the right; the row under it does not repeat the card
    const fit = await page.evaluate(() => {
      const c = document.querySelector('#upd-card-set .vcard').getBoundingClientRect();
      const s = document.querySelector('#upd-card-set + .settings-card').getBoundingClientRect();
      const b = [...document.querySelectorAll('#upd-card-set .qd-acts button')].pop().getBoundingClientRect();
      return { l: Math.round(c.left - s.left), r: Math.round(c.right - s.right), btn: Math.round(c.right - b.right),
        dup: !document.getElementById('update-install-btn').classList.contains('hidden'), text: document.getElementById('update-status-text').textContent };
    });
    expect(!fit.l && !fit.r && fit.btn === 17 && !fit.dup && fit.text === 'Установлена версия 0.9.8.', `the card in the settings: ${JSON.stringify(fit)}`);
    // shown while the settings are open: it comes in with a fade
    await page.evaluate(() => { const i = updateState.info; updateState.info = { ...i, available: false }; renderUpdateStatus(); updateState.info = i; renderUpdateStatus(); });
    expect(await page.evaluate(() => document.getElementById('upd-card-set').classList.contains('vcard-in')), 'the card did not fade in');
    // downloading: the percent on «Скачано», no restart yet
    info.download = { active: true, done: false, progress: 40 };
    await page.evaluate(async () => { updateState.info = await (await fetch('/api/update')).json(); renderUpdateStatus(); });
    const dl = await page.evaluate(() => { const c = document.querySelector('#upd-card-set .vcard');
      return [c.querySelector('.vcard-h b').textContent, c.querySelector('.qd-steps li.on')?.textContent || '', c.querySelector('.qd-acts button').disabled]; });
    expect(/скачивается/.test(dl[0]) && /Скачано\s*40%/.test(dl[1]) && dl[2], `the card while downloading: ${dl}`);
    if (shots) await page.screenshot({ path: `${shots}/update-card-settings.png` });
    await page.evaluate(() => { ntReadAll(); });
    expect(await page.evaluate(() => document.getElementById('tb-bell-n').classList.contains('hidden')), 'the version read is still counted');
  } finally {
    await page.unroute(/\/api\/update(\?.*)?$/);
    await page.unroute('**/api/update/install');
    if (ask) await page.evaluate(() => { window.askConfirm = window._ntAsk; });
    await page.evaluate(async () => {
      document.getElementById('upd-dlg')?.remove();
      closeNoticeDrawer(); closeModal('settings');
      try { updateState.info = await (await fetch('/api/update')).json(); } catch (e) { updateState.info = null; }
      renderUpdateStatus();
    }).catch(() => {});
  }
});

// «Основное»: the status bar tells which models are loaded and what is at work (asked by the user: otherwise it is not
// clear whether the processing works at all), without the processor and the memory; the window lists the models
// «Основное»: the text of a recording has «Распознать заново…» in its toolbar (asked by the user: there was no way to
// recognize it again; in «Всё» it is in «⋯»); it opens the dialog of the recognition
await step('the interface «Основное»: recognize again', async () => {
  await page.evaluate(() => { applyUiLevel('full'); openMeeting(1); });
  await until(() => document.querySelectorAll('#transcript-container .segment-row').length > 0, 'no transcript lines', 8000);
  await page.evaluate(() => applyUiLevel('basic'));
  try {
    expect(await page.isVisible('#tx-redo-basic'), 'no «Распознать заново…» in «Основное»');
    expect(await hid('#tx-model-chip'), 'the version is shown in «Основное»');
    await page.click('#tx-redo-basic');
    await until(() => !!document.getElementById('recog-dlg-title'), '«Распознать заново…» did not open the dialog');
    await page.keyboard.press('Escape');
    await until(() => !document.getElementById('recog-dlg-title'), 'the dialog did not close');
  } finally {
    await page.evaluate(() => applyUiLevel('full'));
  }
  expect((await hid('#tx-redo-basic')) && await page.isVisible('#tx-model-chip'), '«Всё» did not get «Текст ▾» back');
});

await step('the interface «Основное»: the models in the status bar', async () => {
  await page.evaluate(() => applyUiLevel('basic'));
  // the models are put and read in one call: the poll of the memory (every 5 s) would put the real ones back
  const show = chips => page.evaluate(c => {
    vram.data = { ...(vram.data || {}), chips: c }; onVramData();
    return document.getElementById('sb-load-lead').textContent;
  }, chips);
  const whisper = busy => ({ kind: 'whisper', name: 'large-v3-turbo', label: 'Whisper', loaded: true, in_use: busy, where: 'cpu' });
  const demo = { kind: 'ollama', name: 'demo', label: 'Demo', loaded: true, in_use: false, where: 'cpu', size_gb: 2 };
  try {
    let lead = await show([]);
    expect(await page.isVisible('#sb-load') && await page.isVisible('#sb-load-lead'), 'no models in the status bar of «Основное»');
    expect((await hid('#sb-cpu')) && (await hid('#sb-ram')), 'the processor or the memory is shown in «Основное»');
    expect(/при начале обработки|when processing starts/.test(lead), `nothing loaded: ${lead}`);
    lead = await show([whisper(true), demo]);
    expect(/В работе: расшифровка|At work: transcription/.test(lead), `at work: ${lead}`);
    lead = await show([whisper(false), demo]);
    expect(/Готово к работе · в памяти 2 модели|Ready · 2 models in memory/.test(lead), `ready: ${lead}`);
    const text = await page.evaluate(c => {
      vram.data = { ...vram.data, chips: c }; toggleLoadPop();
      return document.getElementById('load-pop').textContent;
    }, [whisper(false), demo]);
    expect(await page.isVisible('#load-pop'), 'the models window did not open');
    expect(!text.includes('CPU') && text.includes('Whisper') && text.includes('Demo'), `the models window of «Основное»: ${text.slice(0, 200)}`);
    await page.keyboard.press('Escape');
  } finally {
    await page.evaluate(() => applyUiLevel('full'));
  }
  expect(await page.isVisible('#sb-cpu'), 'the processor is not back in «Всё»');
});

// The copy of a recording's title, date, length and number (asked by the user: to tell an agent which meeting to
// search): the icon in the header of the recording, the icon of a row in «Записи» (with the pointer on it; a click
// copies and opens nothing), the item of the recording's menu
await step('copy the reference of a recording', async () => {
  await page.evaluate(() => { window.__copied = null; navigator.clipboard.writeText = async s => { window.__copied = s; }; });
  const copied = async () => { for (let i = 0; i < 20; i++) { const c = await page.evaluate(() => window.__copied); if (c) return c; await sleep(50); } return ''; };
  const ref = /^Встреча «.+» — .+, \d+ мин, запись № \d+$|^Meeting “.+” — .+, \d+ min, recording #\d+$/;
  await page.evaluate(() => openMeeting(1));
  await page.waitForSelector('#meeting-copy-ref', { state: 'visible' });
  await page.click('#meeting-copy-ref');
  let c = await copied();
  expect(ref.test(c) && (c.includes("№ 1") || c.includes("#1")), `the header's copy: «${c}»`);

  await page.evaluate(() => { window.__copied = null; switchAppView('libtable'); });
  const row = page.locator('#lt-body [data-mid]').first();
  await row.waitFor();
  const id = Number(await row.getAttribute('data-mid'));
  expect(await row.locator('.lt-copy').evaluate(e => getComputedStyle(e).visibility) === 'hidden', 'the row\'s copy is seen without the pointer');
  await row.hover();
  const left = () => page.evaluate(() => [...document.querySelectorAll('#lt-body [data-mid] .lt-name .lt-ell')].map(e => Math.round(e.getBoundingClientRect().left)));
  const l = await left();
  expect(l.every(x => x === l[0]), `the titles are not in one column: ${l}`);
  await row.locator('.lt-copy').click();
  c = await copied();
  expect(ref.test(c) && (c.includes(`№ ${id}`) || c.includes(`#${id}`)), `the row's copy: «${c}»`);
  expect(await page.evaluate(() => state.appView) === 'libtable' && await page.evaluate(() => state.multi.size) === 0, 'the copy opened or selected the recording');

  await page.evaluate(() => { window.__copied = null; });
  await row.click({ button: 'right' });
  await page.click('#recording-context-menu [data-click="ctxCopyMeetingRef"]');
  c = await copied();
  expect(ref.test(c) && (c.includes(`№ ${id}`) || c.includes(`#${id}`)), `the menu's copy: «${c}»`);
  await page.evaluate(() => switchAppView('library'));
});

// «Спросить о записи» (asked by the user: the small button opened a small field): a card of «Итоги» with ready
// questions and a field; the answer, its sources and the follow-ups come in the card as in the assistant, the
// question is asked about this recording only, the conversation is kept (tied to the recording) and survives a
// redraw of «Итоги», the field keeps its text and focus, «В Ассистенте» goes on there
await step('questions about the recording', async () => {
  let asked = null;
  await page.route('**/api/library/ask', async r => {
    asked = JSON.parse(r.request().postData() || '{}');
    await sleep(400);
    await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ found: true, model: 'demo',
      answer: 'Перенесли срок на пятницу [1], подробнее — [00:34].', sources: [{ n: 1, meeting_id: asked.meeting_ids?.[0] || 1, title: 'Демо', date: '2026-12-10', start: 12, speaker: 'Анна', text: 'Переносим на пятницу' }],
      steps: [{ stage: 'search', ms: 100, records: 1 }, { stage: 'write', ms: 300, cited: 1 }] }) });
  });
  await page.evaluate(() => {
    window.__ai = window.aiAvailable; window.aiAvailable = () => true;
    window.__off = window.assistantModelOff; window.assistantModelOff = () => false;
    switchAppView('library'); openMeeting(1);
  });
  try {
    await page.waitForFunction(() => state.activeMeeting && state.activeMeeting.id === 1);
    await page.evaluate(() => openRecordTab('summary'));
    await page.waitForSelector('#rec-ask-input', { state: 'visible' });
    const id = await page.evaluate(() => state.activeMeeting.id);
    expect(await page.locator('#rec-ask .rec-ask-sugg .as-chip-q').count() === 3 || await page.locator('#rec-ask-thread .as-q').count() > 0, 'no ready questions in the empty card');
    expect(await page.isDisabled('#rec-ask-send'), '«Отправить» with an empty field');
    await page.fill('#rec-ask-input', 'Что решили по сроку?');
    await page.keyboard.press('Shift+Enter');  // a new line, not a send
    expect(asked === null && (await page.inputValue('#rec-ask-input')).includes('\n'), 'Shift+Enter sent the question');
    await page.fill('#rec-ask-input', 'Что решили по сроку?');
    await page.focus('#rec-ask-input');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#rec-ask-thread .as-steps');
    expect(await page.evaluate(() => document.getElementById('rec-ask-send').classList.contains('as-send-stop')), 'no «Стоп» while the answer is made');
    await page.waitForSelector('#rec-ask-thread [data-as-answer] .as-ref');
    expect(asked && asked.question === 'Что решили по сроку?' && JSON.stringify(asked.meeting_ids) === JSON.stringify([id]), `not asked about this recording: ${JSON.stringify(asked)}`);
    expect(await page.inputValue('#rec-ask-input') === '', 'the field kept the question sent');
    // a time the model wrote itself («[00:34]», the moment inside the fragment found) seeks there too: the source's
    // own link goes to the fragment's start (found on a PC: «▶ 00:00» for words at 00:34)
    const seek = await page.evaluate(async () => {
      const b = document.querySelector('#rec-ask-thread [data-as-answer] .ts-link');
      if (!b) return null;
      const was = window.selectMeetingAndSeek; let got = null;
      window.selectMeetingAndSeek = (mid, sec) => { got = [mid, sec]; };
      try { b.click(); } finally { window.selectMeetingAndSeek = was; }
      return [b.textContent, got];
    });
    expect(seek && seek[0] === '00:34' && seek[1] && seek[1][0] === id && seek[1][1] === 34, `the time in the answer is not a link to it: ${JSON.stringify(seek)}`);
    const card = await page.evaluate(() => [document.getElementById('rec-ask').getBoundingClientRect().width, document.querySelector('#rec-ask-thread .as-actions').scrollWidth <= document.querySelector('#rec-ask-thread .as-actions').clientWidth + 1]);
    expect(card[0] >= 270 && card[1], `the card is narrow or its buttons stick out: ${card}`);
    // a redraw of «Итоги» keeps the conversation, the text being typed and the focus
    await page.fill('#rec-ask-input', 'А кто отвечает?');
    await page.evaluate(() => renderSummaryPanel());
    expect(await page.locator('#rec-ask-thread .as-q').count() === 1, 'the conversation went with a redraw');
    expect(await page.inputValue('#rec-ask-input') === 'А кто отвечает?' && await page.evaluate(() => document.activeElement.id === 'rec-ask-input'), 'the field lost its text or focus');
    const chat = await page.evaluate(i => { const c = ASSIST.chats.find(x => x.meeting === i); return c && [c.items.length, c.items[0].scope]; }, id);
    expect(chat && chat[0] === 1 && chat[1].type === 'meeting' && chat[1].id === id, `the conversation is not tied to the recording: ${JSON.stringify(chat)}`);
    if (shots) await page.locator('#rec-ask').screenshot({ path: `${shots}/rec-ask.png` });
    await page.click('#rec-ask .rec-ask-open');
    await page.waitForFunction(() => state.appView === 'ask');
    expect(await page.locator('#ask-thread .as-q').count() === 1 && /А кто отвечает/.test(await page.inputValue('#library-question')), '«В Ассистенте» did not go on in the conversation');
  } finally {
    await page.unroute('**/api/library/ask');
    await page.evaluate(() => {
      window.aiAvailable = window.__ai; window.assistantModelOff = window.__off;
      document.getElementById('library-question').value = ''; REC_ASK.draft = '';
      const c = ASSIST.chats.find(x => x.meeting != null); if (c) assistantDeleteChat(c.id);
      switchAppView('library');
    });
  }
});

await browser.close();
if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log('UI scenarios passed');
