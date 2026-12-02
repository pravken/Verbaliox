# Аудит кода Verbaliox (`v0.9.5..fa90959`)

- **Диапазон:** `v0.9.5..fa90959` (ветка `claude/sweet-maxwell-uaextf`, **85** немардж-коммитов / 101 коммит с учётом слияний, 94 изменённых файла, `+9902 / -966` строк; релизы `0.9.6`, `0.9.7` и коммиты до `fa90959`).
- **Дата проверки:** 2026-12-02.
- **Среда проверки:** Windows 11, Python 3.11.17 (`.venv` репозитория без изменений), Node.js 24.21.0, изолированный Playwright 1.49.1 + Chrome. Все запуски велись строго на временных `VERBALIOX_DATA_DIR` и `VERBALIOX_MODELS_DIR` в `%TEMP%\vx-audit-dec\`.
- **Прогоны:**
  - `python -m compileall -q app run.py build_exe.py tests tools` — **exit 0**.
  - `PYTHONPATH=tests/stubs python -m unittest discover -s tests -t .` — **1413 тестов за 105 с**, 3 пропущено, **4 падения** (`test_series.UrlImportTest.test_download_then_queue` и 3 теста `test_url_playlist.PlaylistTest` — все из-за новой точки вызова `media_date.probe()` на Windows с `ffprobe` в `PATH`, см. **G-31**).
  - `node tests/ui/smoke.mjs` — **exit 0**; `node tests/ui/scenarios.mjs` — **exit 1** на Windows (шаг мастера первого запуска `[[1,4,4],[2,5,5]]`, см. **G-31**); целевой Playwright-прогон по новым экранам (`1280×800`, `1440×900`, `1920×1080`, `ru`/`en`) и 13 динамических воспроизведений багов (7 бэкенд + 6 фронтенд).

---

## Сводка

| Серьёзность | Количество | Номера |
| :--- | :---: | :--- |
| **Критично** | **4** | `G-01` – `G-04` |
| **Высокая** | **12** | `G-05` – `G-16` |
| **Средняя** | **16** | `G-17` – `G-32` |
| **Низкая** | **6** | `G-33` – `G-38` |
| **Итого** | **38** | — |

### Три главных риска
1. **Скрытая запись экрана и потеря настроек пользователя в «Режимах работы»:** после срабатывания режима с экраном ручной старт в режиме «Без экрана» молча пишет весь рабочий стол (`G-01`), а клик по режиму в трее до `work_modes.ensure()` навсегда стирает пред-обновленческие настройки пользователя (`G-02`).
2. **Срыв автозаписи и порча данных участников:** гонка `call_watch` и `hmJoinTick` в режиме «Запись и итоги» способна мгновенно остановить только что начатую запись (`G-03`), а переключение записей во время загрузки «Кто был на встрече» копирует участников одной встречи в другую (`G-04`).
3. **Windows-краш парсера метаданных и расхождение языка анализа:** даты-заглушки (`1970-01-01`, `1904-01-01`, `9999-12-31`) роняют `media_date.py` с `OSError [Errno 22]` при импорте и навсегда обрывают фоновый `backfill_once` (`G-05`), а `analysis_chain._lang()` вставляет русские секции в многоязычные и нерусские протоколы (`G-06`).

### Покрытие тем аудита

| № | Тема | Полнота | Что проверено и почему частично (если применимо) |
| :-: | :--- | :---: | :--- |
| 1 | **Корректность** | Полностью | Все 7 новых модулей, дифф всех 85 коммитов, расписания через полночь, `start==end`, пустые списки, даты без времени, правила режимов, язык анализа, экспорт и заметки. |
| 2 | **Параллельность и состояние** | Полностью | Циклы `work_modes` ↔ `update_settings` (подтверждено: рекурсивных циклов и deadlock `_db_lock` нет), гонки `queue_window`/`CpuTracker`, `transcriber`, `pending`, `meeting_guard`, `home.js`/`studio.js`, `people.js`, `modes.js`. |
| 3 | **Сохранность данных** | Полностью | Миграции `work_modes.ensure()`, `obsidian_parts_v1`, `_one_notes_folder`, восстановление старых бэкапов v0.9.5, удаление проигрываемой записи (`with_source=true`). |
| 4 | **Безопасность и приватность** | Полностью | Все новые API-маршруты (`api/modes.py`, `attendees`, `analysis-lang`, `process-pending`, `screen/meeting-window`), `subprocess` (`ffprobe`, `gdigrab`), все новые `innerHTML`/`pageCall`/CSP, скан диффа на PII/почты/пути и проверка `RELEASE_PUBLIC_KEY`. |
| 5 | **Производительность и ресурсы** | Частично | Проверены интервалы поллинга, DOM-перерисовки, NVML-буфер, COM/HANDLE утечки и фоновый `backfill`. Реальная загрузка GPU/CPU и работа с живыми моделями ASR/Ollama под нагрузкой требуют проверки на ПК. |
| 6 | **Windows-специфика** | Частично | Проверены пути, CRT `mktime` (`OSError 22`), `CREATE_NO_WINDOW`, `ctypes` (`OpenProcess`, `CoInitializeEx`, `AppendMenuW`), `ffprobe` с `subprocess.run`. Живое окно WebView2, системный трей, реальный захват экрана `gdigrab` и UIA Teams требуют проверки на ПК. |
| 7 | **Интерфейс** | Частично | Проверены в Playwright `1280×800`, `1440×900`, `1920×1080` (`ru`/`en`), перенос шапки «Сегодня», режимы, таблицы, настройки, док-плеер, `Escape`/`Delete`, пустые состояния. Светлой темы в программе нет (`hasLightTheme=false`, по `CLAUDE.md` тема только тёмная). |
| 8 | **Тексты** | Полностью | Автопроверка паритета `i18n.js` (`ru`/`en`), AST-проверка `server_text.js` по `app/`, ручной разбор новых ключей на деловой тон, сокращения, род и остатки «Obsidian». |
| 9 | **Тесты** | Полностью | Прогон всех 1413 юнит-тестов, `smoke.mjs`, `scenarios.mjs` + чтение всех новых тестовых файлов на пробелы, флаки и закрепление багов. |
| 10 | **Сопровождаемость** | Полностью | Поиск дублирования логики сервер↔клиент, мёртвых/устаревших ключей (`obsidian_subfolder`, `export_dir`, `SETTINGS_RESET`), несоответствия комментариев и правил `CLAUDE.md`. |
| 11 | **Лицензии** | Полностью | `git diff --stat v0.9.5..fa90959 -- requirements* package.json README.md` пуст: новых пакетов и моделей в диапазоне не добавлялось, нарушения отсутствуют. |

---

## Критично

### G-01. Скрытая запись всего рабочего стола после переключения на режим «Без экрана»
- Серьёзность: Критично · Тема: Безопасность и приватность · Статус: воспроизведено
- Где: `static/js/modes.js:193-222` (`wmApplyScreen`), `static/js/shell.js:391-395` (`shellQuickRecord`), `static/js/studio.js:434` (`applyRecordPreset`), коммит `bf38235`
- Сценарий: ранее сработал режим с `screen: "desktop"` (или `"window"`) → `wmApplyScreen` записал `'app_desktop'` в `#record-video-select` → позже включился режим с `screen: "none"` («Без экрана») → пользователь нажимает красную кнопку «Запись» (`shellQuickRecord` с `state.recByMode === false`) или «Начать запись» в Студии → встроенные наборы (`call`, `note`, `system`) не задают `p.video`, `applyRecordPreset` не трогает `#record-video-select`, а `wmApplyScreen(false)` при `want === 'none'` и `!auto` просто выходит → `startLiveRecording()` незаметно записывает весь рабочий стол без предупреждения, хотя выбран режим «Без экрана».
- Доказательство: воспроизведено в Playwright (`fe_repro.mjs`): при `sel.value = 'app_desktop'` и `cur.screen = 'none'` вызов `await wmApplyScreen(false)` вернул `{"before": "app_desktop", "after_wmApplyScreen_false": "app_desktop"}`.
  ```js
  // static/js/modes.js:197-200
  if (want === 'none') {
    if (auto) { sel.value = ''; if (typeof syncRecordWindowSelect === 'function') syncRecordWindowSelect(); }
    return;
  }
  ```
- Исправление: запоминать флаг `WM.screenSetByMode = true` (и предыдущее ручное значение `#record-video-select`) при изменении селекта из `wmApplyScreen`; при переключении режима на `screen === 'none'` в `wmTake()` и при завершении/отмене записи восстанавливать прежнее значение (сбрасывать на `''`).

### G-02. Выбор режима в трее до `work_modes.ensure()` после обновления безвозвратно стирает настройки пользователя
- Серьёзность: Критично · Тема: Сохранность данных · Статус: воспроизведено
- Где: `run.py:777-792, 1515, 1557` (`TrayController._mode_items`, `_pick_mode`, `main`), `app/work_modes.py:470-489, 624-646` (`pick`, `tray_items`, `tray_label`), коммит `d018493`
- Сценарий: пользователь обновился с `0.9.5`–`0.9.7` (у него настроены `meet_auto_all=true`, `call_auto_record=true`, `auto_summary=true`) → `run.py:1515` поднимает трей раньше старта `uvicorn` (`lifespan` → `work_modes.start()` → `ensure()` запускается позже в `_on_gui_ready`) → пользователь открывает меню трея (видит ложное «Режим: Без записи», т.к. `effective()` откатывается к `modes[0] = "off"`) и выбирает любой режим → `pick()` записывает настройки выбранного режима поверх пользовательских настроек, не сохранив `work_modes` → затем стартует `ensure()`, видит пустой `work_modes` и формирует режимы уже из затёртых настроек, профиль «Мои настройки» (`mine`) не создаётся и исходные настройки навсегда потеряны.
- Доказательство: воспроизведено скриптом (при пустых `work_modes`/`work_mode` и включённых `meet_auto_all`/`call_auto_record`/`auto_summary` вызов `work_modes.pick("off")`, затем `work_modes.ensure()`):
  ```json
  {"has_mine_mode": false, "active_id": "off", "meet_auto_all_lost": "false"}
  ```
- Исправление: вызывать `ensure()` в начале `work_modes.pick()`, `tray_items()` и `tray_label()` (и/или вызывать `work_modes.ensure()` в `run.py` сразу после `init_db()` до создания трея).

### G-03. Гонка `call_watch` и `hmJoinTick` в режиме «Запись и итоги» способна сразу остановить начатую запись и ложно пометить встречу остановленной вручную
- Серьёзность: Критично · Тема: Параллельность и состояние · Статус: по коду
- Где: `static/js/studio.js:561-578` (`handleCallEvent`), `static/js/home.js:661-695` (`hmStartAuto`, `hmJoinTick`), `static/js/shell.js:377-402` (`shellQuickRecord`), коммиты `dba2e98`, `bf38235`
- Сценарий: во встроенном режиме «Запись и итоги» одновременно включены `call_auto_record=true` и `meet_auto_all=true`. (1) При старте звонка `handleCallEvent` вызывает `quickRecord()`, который **не** ставит `_quickRecBusy = true`. Пока `prepareStudio()`/`startLiveRecording()` выполняется асинхронно (`_recStarting = true`, `isRecording() = false`), `hmJoinTick` не проверяет `_recStarting` и `state.callRecording`, и вызывает `hmStartAuto` → `shellQuickRecord()`. Если к моменту `if (isRecording())` (`shell.js:383`) первая запись уже стартовала, `shellQuickRecord()` **тут же её останавливает**. (2) Даже без гонки `call_watch` (`START_DELAY_SEC=5s`) срабатывает раньше `hmJoinTick` (`HM_CALL_JOIN_MS=8s`), и через 4 с строка `home.js:682` (`if (isRecording() && !hmAutoRec)`) ложно добавляет текущую встречу в `hmUserStopped()`, отключая повторный подхват при переподключении.
- Доказательство:
  ```js
  // static/js/home.js:682-683, 692
  if (isRecording() && !hmAutoRec) for (const x of home.events) if (due(x)) hmUserStopped().add(x.key);
  if (hmAutoRec || isRecording() || _quickRecBusy || hmCallWatch === false) { hmJoin = null; return; }
  ...
  if (now - hmJoin.since < HM_CALL_JOIN_MS || hmAutoRec || isRecording() || _quickRecBusy) return;
  ```
  В `studio.js:565-569` `_quickRecBusy` не устанавливается; `shellQuickRecord()` работает как переключатель start/stop.
- Исправление: проверять `_recStarting || state.callRecording` в `hmJoinTick`/`hmAutoTick`/`hmRecordNow`; в `home.js:682` добавлять в `hmUserStopped()` только при `!state.callRecording`; для автостарта и автостопа в `home.js` вызывать раздельные функции старта/стопа вместо toggle `shellQuickRecord()`.

### G-04. Утечка списка участников между записями и потеря сохранений в «Кто был на встрече»
- Серьёзность: Критично · Тема: Сохранность данных · Статус: воспроизведено
- Где: `static/js/people.js:13-33` (`loadSpeakersContext`), `static/js/people.js:133-144, 154-188` (`spAttAdd`, `spAttSave`, `spAttSend`), коммиты `ea93ffd`, `f3a87c3`, `71ef06c`
- Сценарий: (1) Открыта запись A (в `spCtx.data` её участники `["Анна", "Борис"]`) → пользователь открывает запись B (идёт расшифровка, поле ввода `#sp-att-input` доступно сразу) → `loadSpeakersContext()` обновляет `spCtx.id = B`, **не обнуляя `spCtx.data`** → пользователь добавляет `"Глеб"` до завершения `GET /api/meetings/B/people` → `spAttAdd()` берёт `spCtx.data` записи A и шлёт `PUT /api/meetings/B/attendees` с `["Анна", "Борис", "Глеб"]`, затирая календарных участников записи B (пришедший позже `GET` отбрасывается проверкой `spAttQ.ver !== ver`). (2) `spAttQ.next` хранит один слот без привязки к `id`: если переключиться с записи 1 (пока летит `PUT`) на запись 2 и отредактировать её, `spAttQ.next` записи 2 перезаписывает и теряет отложенную правку записи 1. (3) При ошибке `PUT` оптимистично обновлённый `spCtx.data` не откатывается.
- Доказательство: воспроизведено в Playwright (`fe_repro.mjs`): после загрузки записи 1 и запуска `loadSpeakersContext()` для записи 2 синхронно получено `{"spCtx_id": 2, "still_has_m1_data": true}`.
- Исправление: сбрасывать `spCtx.data = null` в `loadSpeakersContext()` при `spCtx.id !== m.id`; в `spAttAdd`/`spAttRemove` ждать загрузки контекста (или блокировать форму до `spCtx.data !== null`); заменить `spAttQ.next` на `Map<meetingId, names>`; при ошибке `PUT` вызывать `loadSpeakersContext(true)`.

---

## Высокая

### G-05. Краш `OSError: [Errno 22]` на Windows при датах `<=1970-01-01` / `>=3002-01-01` в метаданных ломает импорт и навсегда обрывает `backfill_once()`
- Серьёзность: Высокая · Тема: Windows-специфика · Статус: воспроизведено
- Где: `app/media_date.py:48, 69, 108-110, 157` (`_parse`, `probe`, `backfill_once`), коммит `ce8bda3`
- Сценарий: пользователь импортирует медиафайл с тегом `date`/`date_recorded`/`creation_date` (без `Z`), содержащим дату-заглушку (`1970-01-01`, `1904-01-01`, `9999-12-31`) или архивную дату до 1970 г. → на Windows `datetime.astimezone()` на naive `datetime` обращается к CRT `mktime` и бросает `OSError: [Errno 22] Invalid argument` **до** проверки `_valid(dt)` → в `probe()` строка 110 (`return creation_time(...)`) лежит **вне** `try/except` → `POST /api/meetings/upload` (`app/api/library.py:379`) падает с HTTP 500 (оставляя утечку файла в `UPLOADS_DIR`), `local-path` и `watch_folder` падают, `url_import` переводит загрузку в `failed`, а фоновый `backfill_once()` прерывается на первой же такой записи, не проставляет ей `recorded_from` и повторяет краш на **каждом** запуске программы.
- Доказательство: воспроизведено на Windows:
  ```json
  "1_media_date_oserror": {
    "1970-01-01": "OSError: [Errno 22] Invalid argument",
    "1904-01-01": "OSError: [Errno 22] Invalid argument",
    "9999-12-31": "OSError: [Errno 22] Invalid argument",
    "1970-01-01T00:00:00": "OSError: [Errno 22] Invalid argument"
  }
  ```
- Исправление: в `_parse()` проверять `EARLIEST_YEAR <= dt.year <= 2999` до `.astimezone()` и оборачивать `.astimezone()`/`timestamp()` в `try/except (OSError, OverflowError, ValueError): return None`; внести `creation_time(...)` внутрь `try` в `probe()`; в `backfill_once()` перехватывать ошибки на уровне одного файла.

### G-06. `analysis_chain._lang()` возвращает `"ru"` для `mixed` и неподдерживаемых языков (`pl`, `tr`, `ko`), вставляя русские секции в протокол
- Серьёзность: Высокая · Тема: Корректность · Статус: воспроизведено
- Где: `app/analysis_chain.py:34-42, 300-309` (`_lang`, `run`), коммиты `0b24b34`, `19ca098`
- Сценарий: запись многоязычная (`analysis_lang.resolve()` возвращает `"mixed"`) или на языке вне `_LANG_PHRASES` (`"pl"`, `"tr"`, `"ko"`) → при включённом по умолчанию `analysis_chain=true` функция `_lang()` делает `return None if base in _LANG_PHRASES else "ru"` → так как `"mixed"` и `"pl"` отсутствуют в `_LANG_PHRASES`, возвращается `"ru"` → шаг 3 вызывает `replace_section(..., lang="ru")` и дописывает в конец польского/турецкого протокола русские секции (`## Решения / Решений не принималось`, `(срок: ...)`), а в английских заголовках смешанной встречи подменяет содержимое русскими заглушками.
- Доказательство: воспроизведено в Python:
  ```json
  "2_analysis_chain_lang": {"mixed": "ru", "pl": "ru", "tr": "ru"},
  "2b_polish_injected_ru": true
  ```
- Исправление: в `app/analysis_chain.py:_lang()` возвращать `"ru"` только при пустом `answer_lang` (или `"ru"`), а для всех прочих кодов вне `_WORDS` возвращать `None`.

### G-07. Настройки «После встречи» режима по правилу встречи откатываются в `e["end"]` и не применяются к самой этой встрече
- Серьёзность: Высокая · Тема: Корректность · Статус: по коду
- Где: `app/work_modes.py:373` (`rule_in_force`), `app/api/recording.py:869-874` (`_mix_in_background`), `app/transcriber.py:1822, 2636` (`_extra_summary`, `_process_meeting_job`), коммит `d018493`
- Сценарий: базовый режим пользователя — «Без записи» (`transcribe: "manual"`, `summary: ""`, `note: False`), а на режим «Запись и итоги» (`transcribe: "now"`, `summary: "protocol"`, `note: True`) стоит правило на встречу 14:00–15:00 → в 15:00:00 `rule_in_force()` (`now < e["end"]`) заканчивается, и `_loop()` возвращает настройки базового режима → автозапись останавливается в 15:01 (`home.js:622`, а при затянувшемся звонке ещё позже), сведение и расшифровка занимают минуты → `recording.py:869` (`record_transcribe`), `transcriber.py:2636` (`auto_summary`), `transcriber.py:1822` (`auto_summary_extra`) и `obsidian_auto` читаются из **текущих** (уже откатившихся) настроек → встреча вообще не расшифровывается и не получает итогов/заметки.
- Доказательство: `app/work_modes.py:373`: `if e["start"] - timedelta(seconds=PREROLL_SEC) <= now < e["end"]:`; `app/api/recording.py:869`: `how = get_all_settings().get("record_transcribe") or "background"`.
- Исправление: фиксировать снимок параметров постобработки активного режима (`record_transcribe`, `auto_summary`, `auto_summary_extra`, `obsidian_auto` и части заметки) в `processing_json` записи в момент создания/завершения записи (и/или удерживать правило встречи, пока идёт её запись).

### G-08. Ручное переключение на «Без записи» (`work_mode_hold`) игнорируется автозаписью встречи с правилом режима
- Серьёзность: Высокая · Тема: Корректность · Статус: по коду
- Где: `static/js/modes.js:80-83` (`wmMeetingRecords`), `static/js/home.js:201-212, 635, 679` (`hmMeetingState`, `hmAutoTick`, `hmJoinTick`), коммит `bf38235`
- Сценарий: на встречу «Демо» (14:00–15:00) задано правило режима `sum`/`sub` (`record: "calendar"`) → пользователь вручную переключается на «Без записи» (`work_mode_hold` до 15:00, `meet_auto_all = false`) → `hmMeetingState(ev)` вызывает `wmMeetingRecords(ev)`, который проверяет `ev.mode` безусловно, не учитывая `WM.data.effective.reason === 'held'` → возвращает `true`, и в 14:00 `hmJoinTick()`/`hmAutoTick()` запускает автозапись вопреки ручному «Без записи» (и аналогично в обратную сторону).
- Доказательство:
  ```js
  // static/js/modes.js:80-83
  function wmMeetingRecords(ev) {
    const m = ev && ev.mode ? wmMode(ev.mode) : null;
    return m ? (m.record === 'calendar' || m.record === 'calendar_calls') : null;
  }
  ```
- Исправление: в `wmMeetingRecords(ev)` возвращать `null` (делегируя текущему `meet_auto_all`), если `WM.data?.effective?.reason === 'held'` и встреча попадает в окно удержания (`!ev.s || ev.s.getTime() < WM.data.effective.until * 1000`).

### G-09. «Расшифровка: сразу» (`record_transcribe == "now"`) всё равно ждёт расписания/простоя «Фоновой обработки» на этапе сведения дорожек
- Серьёзность: Высокая · Тема: Корректность · Статус: по коду
- Где: `app/api/recording.py:768-776, 867-874` (`_wait_for_meeting_end`, `_mix_in_background`), коммит `d018493`
- Сценарий: «Фоновая обработка» (`queue_when`) настроена на расписание (например, 19:00–08:00) или простой; активен встроенный режим «Запись и итоги» (`sum`, `record_transcribe: "now"` — «Сразу после записи, без ожидания фоновой обработки») → завершается созвон длиннее 3 минут (`MIX_AT_ONCE_SEC=180`) → `_mix_in_background()` вызывает `_wait_for_meeting_end()`, где строка 770 проверяет `meeting_guard.window_hold()` без учёта `record_transcribe == "now"` → запись часами висит в статусе «Сведение дорожек: ждёт расписания» и не доходит до `enqueue_meeting_job(..., manual=True)`.
- Доказательство: `app/api/recording.py:768-770`: `window = meeting_guard.window_hold() if until is None else {}` (проверка `how == "now"` есть только ниже на строке 869).
- Исправление: не вызывать `meeting_guard.window_hold()` в `_wait_for_meeting_end()`, если `record_transcribe == "now"`.

### G-10. Набор записи (`preset`) из режима игнорируется после первого открытия Студии и не синхронизируется с Настройками
- Серьёзность: Высокая · Тема: Корректность · Статус: по коду
- Где: `static/js/modes.js:30-36, 46-56` (`WM_SETTINGS_CONTROLS`, `wmTake`), `static/js/shell.js:393` (`shellQuickRecord`), коммит `bf38235`
- Сценарий: пользователь однажды открыл Студию или записал встречу (`state.recPresetId = 'call'`) → переключил режим на режим с другим `preset` (например, `note` или пользовательский) → запускается автозапись или нажата кнопка «Запись» → `wmTake()` не обновляет `state.recPresetId`, а `shell.js:393` вызывает `prepareStudio(state.recPresetId || defaultRecordPresetId())`, записывая со старым набором `'call'`. Кроме того, `#set-record-preset` отсутствует в `WM_SETTINGS_CONTROLS`, поэтому в Настройках нет пометки «Задаётся режимом …» и селект не обновляется при смене режима.
- Доказательство: `static/js/shell.js:393`: `await prepareStudio(state.recPresetId || defaultRecordPresetId());`; в `static/js/modes.js:30-36` ключ `record_default_preset` отсутствует.
- Исправление: добавить `['set-record-preset', 'record_default_preset', 'value']` в `WM_SETTINGS_CONTROLS`, в `wmTake()` синхронизировать `state.recPresetId` при смене `record_default_preset`, а в `shell.js:393` при `state.recByMode` всегда брать `defaultRecordPresetId()`.

### G-11. `hmRecordNow` теряет `online: true` (обрывает затянувшийся онлайн-звонок), а переключение встреч Teams и ручной стоп оставляют устаревший `hmAutoRec`
- Серьёзность: Высокая · Тема: Корректность · Статус: по коду
- Где: `static/js/home.js:424-432, 604-631, 701-721` (`hmRecordNow`, `hmAutoTick`, `hmCallEndTick`), `static/js/studio.js:636-692, 2916-2948` (`meetingFollowTick`, `meetingSwitchTo`, `stopAndTranscribeRecording`), коммиты `e169dc6`, `765a2b6`
- Сценарий: (1) При запуске записи онлайн-встречи кнопкой «Записать» на ленте/карточке `hmRecordNow` создаёт `hmAutoRec = { key, end, title }` **без `online: !!ev.online`** → в `hmAutoTick:614` защита от обрыва затянувшегося звонка (`hmAutoRec.online && hmAutoRec.seenAt`) не срабатывает и **обрывает запись через 1 мин после планового конца**, а в `hmCallEndTick:706` звонок в браузере не останавливается сам. (2) При переходе на следующую встречу Teams (`meetingSwitchTo`) `hmAutoRec` не сбрасывается и остаётся указывать на первую встречу (ложный тост `hmCallOverrun` и неверный заголовок уведомления). (3) При ручном стопе `hmAutoRec` не очищается до 20 с (до следующего `hmAutoTick`), блокируя `hmRecordNow` для следующей встречи.
- Доказательство: `static/js/home.js:429` не задаёт `online`; `studio.js` нигде не сбрасывает `hmAutoRec`.
- Исправление: передавать `online: !!ev.online` в `hmRecordNow`/`hmAskAnswer`; сбрасывать `hmAutoRec` в `meetingSwitchTo`, `meetingFollowTick` (при автостопе) и при ручном стопе/отмене записи.

### G-12. Гонка потоков в `queue_window.tick()` и `CpuTracker`: двойное `CloseHandle` и утечка Windows `HANDLE`
- Серьёзность: Высокая · Тема: Параллельность и состояние · Статус: по коду
- Где: `app/queue_window.py:237-262, 292-328` (`sample`, `tick`, `settings_changed`), `app/procstat.py:148-192` (`CpuTracker.read`, `CpuTracker.forget`), коммиты `b4adf56`, `9ec4286`, `08ea4d7`
- Сценарий: `_loop()` вызывает `tick()` каждые 15 с, а изменение настроек `queue_*` запускает параллельный поток `queue_window_now` → `tick()`. Ни `tick()`/`_prev`, ни `CpuTracker` не защищены локом. (1) При переключении `queue_when` на `"always"` во время `sample()` поток `settings_changed` вызывает `_cpu_tracker[0].forget()` → `CloseHandle(h)`, пока `CpuTracker.read()` в `_loop()` работает с теми же `h` и повторно вызывает `CloseHandle(h)` (double-close Windows `HANDLE` способен закрыть чужой переиспользованный хэндл файла/сокета). (2) При изменении `queue_cpu_max` два параллельных `CpuTracker.read()` открывают по два `HANDLE` на PID, перезаписывая `_handles[pid]` с утечкой первого `HANDLE`.
- Доказательство: `app/procstat.py:170-185` (`self._handles` без лока) и `app/queue_window.py:292-328` (`_lock` охватывает только присваивания в `_state`).
- Исправление: добавить `_tick_lock = threading.Lock()` вокруг всего `tick()` в `queue_window.py` и `self._lock = threading.Lock()` в `CpuTracker`.

### G-13. Автоматический анализ застревает в `_queue`/`_active_jobs` на часы при удержании «Фоновой обработкой»
- Серьёзность: Высокая · Тема: Параллельность и состояние · Статус: по коду
- Где: `app/transcriber.py:281-295, 1228-1244` (`_window_holds`, `enqueue_analysis_job`), коммит `5e3a2b9`
- Сценарий: (1) Во время ручной задачи `J1` `_window_said[0]` уже равен `"idle"` → ПК на короткое время освобождается, `meeting_guard.check()` ставит автоанализ в очередь (`status="summarizing"`, запись в `_active_jobs`) → нагрузка возвращается (`window_hold() == {"kind": "idle"}`) → `J1` завершается, `_window_holds()` видит `kind == _window_said[0]` и **не вызывает `park_window_analyses()`** (то же при переходе `"schedule"` → `"idle"`). Запись часами остаётся в `_active_jobs` со статусом `"summarizing"`, блокируя удаление/нарезку/повтор ошибкой «Запись уже обрабатывается». (2) В `enqueue_analysis_job:1238-1243` `_enqueue_side_job` отправляет задачу в `_executor` **до** установки `q["auto"] = not asked`, из-за чего `park_window_analyses()` может пропустить задачу.
- Доказательство: `app/transcriber.py:288-294`: `if kind != _window_said[0]: ... if kind and not was: ... park_window_analyses`; `transcriber.py:1238-1243`.
- Исправление: передавать `auto=not asked` в `_enqueue_side_job` до `_submit_job`; в `_window_holds()` при любом непустом `kind` проверять наличие неначатых `auto`-анализов в `_queue` и запускать `park_window_analyses()`; сбрасывать `_window_said[0] = ""` при открытии окна в `queue_window.tick()`.

### G-14. Чекбоксы программ для автозаписи звонков (`#call-apps`) никогда не сохраняются
- Серьёзность: Высокая · Тема: Интерфейс · Статус: воспроизведено
- Где: `static/js/settings.js:1866-1867, 3288-3296` (`fillCallSettings`), коммит `6f1e52f`
- Сценарий: Настройки → Запись → «Автоматическая запись» → пользователь включает или снимает галочки у Zoom / Teams / Telegram / Discord → `e.target` в обработчике `change` — это `<input type="checkbox" data-call-app="zoom">` без атрибута `id` (`id="call-apps"` стоит на родительском `<div>`) → строка 3291 `if (!el?.id || !el.closest?.('#modal-settings')) return;` немедленно выходит → `POST /api/settings` не отправляется, выбор программ молча теряется.
- Доказательство: воспроизведено в Playwright (`fe_repro.mjs`): после переключения чекбокса `#call-apps input[data-call-app]` и события `change` получено `{"call_apps_autosave_fired": false}`.
- Исправление: в `settings.js:3291` пропускать элементы, для которых `el.closest?.('#call-apps')` (или `el.hasAttribute('data-call-app')`), либо задавать чекбоксам `id="set-call-app-${id}"`.

### G-15. `anyModalOpen()` не видит динамические диалоги — клавиша `Delete` срабатывает поверх открытых модалок и дублирует окно удаления
- Серьёзность: Высокая · Тема: Интерфейс · Статус: воспроизведено
- Где: `static/js/video.js:344-347` (`anyModalOpen`), `static/js/menus.js:887-897`, `static/js/library.js:1602`, `static/js/redesign_player.js:1233`, коммит `023a889`
- Сценарий: открыта запись → пользователь нажимает `Delete` (открывается `confirmDeleteDialog` без префикса `id="modal-"`) или открывает динамический диалог (`#sp-dir-dlg`, `#pc-dlg`, `#sp-split-dlg`, `#templates-editor`) → нажимает `Delete` → `anyModalOpen()` ищет только `[id^="modal-"]`, возвращает `false`, и поверх открывается ещё один `confirmDeleteDialog` (или запускается удаление записи поверх другого окна; аналогично срабатывают хоткеи `J/K/L/A/B/M` плеера).
- Доказательство: воспроизведено в Playwright (`fe_repro.mjs`): два нажатия `Delete` на открытой записи оставили `{"delete_stacked_dialogs": 2}`.
- Исправление: расширить `anyModalOpen()` проверкой `!!document.querySelector('.modal-backdrop:not(.hidden), [aria-modal="true"]:not(.hidden), #upd-after')` (исключая `#settings-view`).

### G-16. Переключение языка интерфейса не перерисовывает элементы «Режимов работы», а `work_modes.ensure()` создаёт «Мои настройки» только на русском
- Серьёзность: Высокая · Тема: Тексты · Статус: воспроизведено
- Где: `static/js/core.js:463-533` (`setUILanguage`), `app/work_modes.py:231, 306` (`_normalize`, `ensure`), коммиты `d018493`, `bf38235`
- Сценарий: (1) Пользователь переключает язык интерфейса на английский (`setUILanguage('en')`) → `setUILanguage()` не вызывает `renderModeSwitch()`, `renderModeStrip()`, `wmMarkSettings()` и `renderModesEditor()` → на экране «Сегодня» вся карточка режима (`Режим «Мои настройки»`, `КОГДА ЗАПИСЫВАТЬ`, `ВО ВРЕМЯ ВСТРЕЧИ`, `ПОСЛЕ ВСТРЕЧИ`) и подписи в Настройках остаются на русском. (2) При первом запуске/обновлении в английском интерфейсе `work_modes.ensure()` создаёт режим с захардкоженным русским именем `"Мои настройки"` (и `_normalize` подставляет `"Мой режим"`).
- Доказательство: воспроизведено в Playwright (скриншот `%TEMP%\vx-audit-dec\shots-new\today_en_1280x800.png` — вся карточка режима на русском в английском UI) и в Python (`"7_ensure_en_mine_name": "Мои настройки"` при `ui_lang="en"`).
- Исправление: добавить вызовы `renderModeSwitch()`, `renderModeStrip()`, `wmMarkSettings()`, `renderModesEditor()` в `setUILanguage()`; в `work_modes.py:231, 306` использовать `tr("Мой режим", "My mode")` и `tr("Мои настройки", "My settings")`.

---

## Средняя

### G-17. Неполная валидация в `work_modes._clean_rules()` и `_time()`: HTTP 500 и невалидные строки времени
- Серьёзность: Средняя · Тема: Безопасность и приватность · Статус: воспроизведено
- Где: `app/work_modes.py:140-150, 202-218` (`_time`, `_clean_rules`), `app/api/modes.py:61-71`, коммит `d018493`
- Сценарий: отправка `PUT /api/work-modes/rec` с `{"fields": {"rules": {"schedule": 123}}}` вызывает неперехваченный `TypeError` → **HTTP 500**; `days: ["²"]` проходит `.isdigit()` и отдаёт сырой английский `ValueError`; `_time("-0:05")` и `_time("09: 5")` принимаются валидными и ломают `<input type="time">`.
- Доказательство: воспроизведено через `TestClient`:
  ```json
  "3_work_modes_validation": {
    "schedule_123_status": 500,
    "days_superscript_status": 400,
    "days_superscript_detail": "invalid literal for int() with base 10: '²'",
    "time_minus0": "-0:05",
    "time_space": "09: 5"
  }
  ```
- Исправление: проверять `isinstance(..., list)` для `schedule` и `days`, принимать `days` только как `int` (`0..6`, не `bool`), а в `_time()` проверять `re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", text)`.

### G-18. `media_date.probe()` передаёт путь в `ffprobe` без `-i`, игнорирует `returncode != 0`, а `backfill_once()` не пропускает UNC-пути
- Серьёзность: Средняя · Тема: Безопасность и приватность · Статус: по коду
- Где: `app/media_date.py:102-110, 150-163` (`probe`, `backfill_once`), `app/api/library.py:627`, коммит `ce8bda3`
- Сценарий: (1) `probe()` передаёт `str(path)` позиционно без `"-i"` и `.resolve()` (в `api_add_local_path` передаётся неразрешённый `mf`, поэтому относительный путь на `"-"` трактуется `ffprobe` как флаг). (2) Код возврата `proc.returncode != 0` не проверяется — временная ошибка доступа даёт пустой stdout → `""` («даты нет») вместо `None` («ошибка чтения»). (3) `backfill_once()` не проверяет `is_network_path(r["media_path"])`, вызывая 20–30-секундные зависания SMB на недоступных UNC-путях старых записей и фиксируя `recorded_from = 'file'` при таймауте.
- Доказательство: `app/media_date.py:103, 107, 151-163`.
- Исправление: передавать `["-i", str(path.resolve())]`, возвращать `None` при `proc.returncode != 0`, и пропускать `is_network_path()` в `backfill_once()`.

### G-19. `people.meeting_roster()` игнорирует список «Кто был на встрече» (`attendees`) при автоанализе, задачах и заметках
- Серьёзность: Средняя · Тема: Корректность · Статус: воспроизведено
- Где: `app/people.py:612-639` (`meeting_roster`), коммит `4993f07`
- Сценарий: пользователь вводит участников в «Кто был на встрече» во время расшифровки (`PUT /api/meetings/{id}/attendees`) для записи без календаря (или правит список из календаря) → после расшифровки запускаются автоанализ, извлечение задач и экспорт заметки → `meeting_roster()` на строке 624 вызывает `calendar_attendees(meeting)` вместо `meeting_attendees(meeting)[0]` → введённые имена вообще не попадают в ростер модели.
- Доказательство: воспроизведено через `TestClient`:
  ```json
  "5_meeting_roster_ignores_attendees": {
    "put_status": 200,
    "saved_attendees": ["Вера Лосева", "Глеб Орлов"],
    "roster_names": []
  }
  ```
- Исправление: заменить `calendar_attendees(meeting)` на `meeting_attendees(meeting)[0]` в `app/people.py:624`.

### G-20. Несогласованный язык анализа в `sync_next_steps()`, `commitments.extract()`/`verify()` и гонка `summary_lang` в `_auto_analysis` / `obsidian._prepare`
- Серьёзность: Средняя · Тема: Корректность · Статус: по коду
- Где: `app/analysis_chain.py:204` (`sync_next_steps`), `app/commitments.py:80-86, 221-261, 575` (`language_note`, `verify`, `extract`), `app/transcriber.py:1792, 1803, 1841`, `app/obsidian.py:609`, коммиты `0b24b34`, `19ca098`
- Сценарий: (1) `sync_next_steps()` берёт `m.get("language")` вместо `m.get("summary_lang") or analysis_lang.resolve(m)` (в английский протокол русской встречи дописываются `(срок: ...)`). (2) `commitments.language_note()` работает только для `en` (остальные 10 языков чипа и `MIXED` получают задачи на русском), а `verify()` не принимает `answer_lang` вообще и может переписать английские задачи на русский. (3) `_auto_analysis` (`transcriber.py:1792`) и `obsidian._prepare` (`obsidian.py:609`) вызывают `merge_summaries()` без `lang=answer_lang`: если пользователь поменял чип языка во время генерации, `summary_lang` в БД помечается новым языком для старого протокола, и кнопка «Пересоздать на …» не подсвечивается.
- Доказательство: сравните `app/api/analysis.py:1120` (передаёт `lang=answer_lang`) с `app/transcriber.py:1792` и `app/obsidian.py:609` (не передают); `app/commitments.py:83-84, 221, 575`; `app/analysis_chain.py:204`.
- Исправление: использовать `summary_lang or analysis_lang.resolve(m)` в `sync_next_steps()`; использовать `_lang_phrase(answer_lang)` в `language_note()` и передавать `answer_lang` в `verify()`; передавать зафиксированный `lang=answer_lang` в `merge_summaries()` и во все шаги `_auto_analysis`/`obsidian._prepare`.

### G-21. Удаление или очистка медиа проигрываемой записи отправляет `DELETE` до остановки плеера — на Windows `with_source=true` оставляет файл на диске
- Серьёзность: Средняя · Тема: Сохранность данных · Статус: по коду
- Где: `static/js/menus.js:212-221, 899-918` (`ctxRemoveMedia`, `ctxDeleteRecording`), `static/js/library.js:1484-1507` (`bulkDelete`), `app/database.py:2283-2288` (`delete_meeting`), коммиты `023a889`, `b10f6e0`
- Сценарий: запись играет в основном или док-плеере → пользователь удаляет её (с галочкой «Удалить исходный файл») или жмёт «Удалить звук» → `fetch(DELETE)` уходит **до** `leaveDeletedRecording()` (`p.pause(); p.removeAttribute('src'); p.load()`) → открытый на Windows поток `FileResponse` вызывает `PermissionError` при `unlink()`. В `database.py:2286` удаление `with_source=True` идёт через прямой `Path.unlink()` (минуя `delete_file()`/`pending_deletes`), поэтому ошибка молча печатается в лог, UI сообщает «Запись удалена», а исходный файл навсегда остаётся на диске.
- Доказательство: `static/js/menus.js:907-915` (`leaveDeletedRecording` вызывается только после `await fetch`); `app/database.py:2286` (прямой `unlink` вместо `delete_file`).
- Исправление: выгружать `#media-player` (`pause`, `removeAttribute('src')`, `load`) **до** отправки `DELETE` / `remove-media` (возвращая `src` при отказе сервера), а в `database.py:2286` обрабатывать занятый файл через `delete_file()` или возвращать предупреждение.

### G-22. Граничные гонки очереди: `run_now()` под субтитрами, откат статуса в `pending.queue_transcription()` и застревание в `meeting_guard._sent`
- Серьёзность: Средняя · Тема: Параллельность и состояние · Статус: по коду
- Где: `app/transcriber.py:157-160, 1134-1152` (`run_now`, `_analysis_runner`), `app/pending.py:78-96` (`queue_transcription`), `app/meeting_guard.py:375, 400-410`, коммиты `8be6988`, `dbfe54e`, `213f256`, `5e3a2b9`
- Сценарий: (1) При активном `queue_when="idle"` (`_window_said[0] == "idle"`) и живых субтитрах пользователь подтверждает «Начать сейчас» для ручной записи (`id in _manual`) → `run_now()` проверяет `bool(_window_said[0])` без учёта `_manual`, считает `meeting_first = True` и не добавляет `id` в `_forced_captions` → задача продолжает ждать конца субтитров. (2) В `pending.queue_transcription()` при гонке с `/retry` или `/reconfigure` откат на строках 94–95 затирает чужой статус `"queued"`/`"extracting_audio"` старым снимком `"failed"`/`"added"`. (3) Если `_analysis_runner` вернул `"Анализ ждёт модель анализа: она недоступна"` (или попал на короткий звонок быстрее 20-секундного тика), `meeting_id` остаётся в `meeting_guard._sent` и больше не ставится в очередь даже после запуска Ollama.
- Доказательство: `app/transcriber.py:157-160, 1134-1151`; `app/pending.py:89-96`; `app/meeting_guard.py:400-410`.
- Исправление: в `run_now()` проверять `bool(_window_said[0]) and int(meeting_id) not in _manual`; перенести `update_meeting_progress(status="queued")` внутрь `enqueue_meeting_job` после захвата `_active_jobs`; вызывать `meeting_guard.sent_again(meeting_id)` при откате по `busy` и проверять `llm.available()` в `meeting_guard.check()`.

### G-23. Запись экрана в режиме «Окно встречи»: свёрнутый Teams, гонка `loadScreenWindows()` и срыв всей аудиозаписи при сбое `gdigrab`
- Серьёзность: Средняя · Тема: Windows-специфика · Статус: по коду / проверить на ПК
- Где: `app/screen_capture.py:160-173` (`meeting_window`), `static/js/studio.js:790, 2568` (`prepareStudio`, `startLiveRecording`), `static/js/modes.js:207-219`, коммиты `d018493`, `bf38235`
- Сценарий: (1) В `screen_capture.meeting_window()` для Zoom проверяется `not w.get("minimized")`, а для Teams (`meeting_watch.teams_windows()`) свёрнутое окно (`IsIconic`) не отбрасывается → `gdigrab` даёт чёрный кадр или ошибку. (2) `prepareStudio()` вызывает `loadScreenWindows()` без `await`, что гоняется с `wmApplyScreen()` и способно перезаписать `#record-window-select` чужим окном. (3) Любой сбой `startAppScreenCapture()` (`studio.js:2568`, например смена заголовка окна Teams при демонстрации экрана) прерывает `startLiveRecording()` целиком — встреча остаётся даже без аудиозаписи.
- Доказательство: `app/screen_capture.py:169-170`; `static/js/studio.js:790, 2568`.
- Исправление: фильтровать `IsIconic(hwnd)` для Teams в `meeting_window()`; ждать `loadScreenWindows()` в `prepareStudio()`; при сбое `startAppScreenCapture` в `state.recByMode` делать fallback на `desktop` или предупреждать и продолжать аудиозапись.

### G-24. Переполнение буфера 64 сэмплов в `vram.gpu_process_utilization()` (`NVML_ERROR_INSUFFICIENT_SIZE`) и пропуск нагрузки GPU при прогретой Ollama
- Серьёзность: Средняя · Тема: Производительность и ресурсы · Статус: по коду / проверить на ПК
- Где: `app/vram.py:127-147` (`gpu_process_utilization`), `app/queue_window.py:222-235` (`_gpu_other`), коммит `b4adf56`
- Сценарий: `gpu_process_utilization()` выделяет фиксированный массив на 64 записи для окна `SAMPLE_SEC=15.0` с. При 5 активных GPU-процессах Windows (`dwm`, браузер, WebView2, Verbaliox, Ollama) NVML возвращает >64 сэмплов → `rc = 7` (`NVML_ERROR_INSUFFICIENT_SIZE`) → функция возвращает `None` без повтора с `count.value`. В `_gpu_other()` при `per is None` и прогретой (но простаивающей) модели в Ollama возвращается `None`, и 95% загрузка GPU чужой программой полностью игнорируется.
- Доказательство: `app/vram.py:134-141` (`count = ctypes.c_uint(64)`, нет обработки `rc == 7`).
- Исправление: при `rc == 7` повторять вызов с размером `min(2048, max(64, count.value))` и сократить окно опроса до 2–3 с (согласовав с мгновенным `gpu_utilization()`).

### G-25. Утечка COM refcount (`CoInitializeEx` без `CoUninitialize`) и 32-битный `OpenProcess` `HANDLE` в `call_watch.py` и `meeting_watch.py`
- Серьёзность: Средняя · Тема: Windows-специфика · Статус: по коду
- Где: `app/call_watch.py:129, 169-176` (`capturing_processes`), `app/meeting_watch.py:73-81` (`teams_windows`), коммиты `dba2e98`, `d018493`
- Сценарий: `call_watch.capturing_processes()` вызывает `ole32.CoInitializeEx(None, 0)` каждые 2 с (и из FastAPI-потоков `/api/calls/status`), нигде не вызывая `CoUninitialize()`. И `call_watch.py:169`, и `meeting_watch.py:73` вызывают `kernel32.OpenProcess`/`CloseHandle` без `restype = wintypes.HANDLE` и `argtypes`, что на 64-битной Windows усекает хэндлы >32 бит.
- Доказательство: `app/call_watch.py:129, 169-176`; `app/meeting_watch.py:73-81`.
- Исправление: проверять `hr = ole32.CoInitializeEx(None, 0)` и вызывать `CoUninitialize()` в `finally` при `hr in (0, 1)`; использовать `procstat._open(pid)` или явные `wintypes.HANDLE`.

### G-26. После удаления «Папки для экспорта» (`b7fba9f`) невозможно сменить папку автосохранения отложенных экспортов документов
- Серьёзность: Средняя · Тема: Интерфейс · Статус: по коду
- Где: `app/api/export.py:52-57`, `static/js/app.js:1560-1597` (`exportMeetingById`), `app/pending_exports.py:106, 135, 232`, коммит `b7fba9f`
- Сценарий: коммит `b7fba9f` удалил UI выбора `export_dir`, рассчитывая, что каждый «Сохранить как» обновляет папку через `_remember_export_dir`. Однако экспорт документов и субтитров (DOCX, MD, TXT, SRT, VTT, JSON) в `exportMeetingById()` использует браузерный `showSaveFilePicker`/`<a download>`, который никогда не передаёт путь серверу. В итоге пользователь, ставящий отложенный экспорт переведённых документов (`pending_exports.py`), не может сменить папку сохранения без ручной правки БД.
- Доказательство: grep по `_remember_export_dir` показывает вызовы только из серверных диалогов (видео, нарезка, аудио, дубляж, экспорт задач одной встречи), но не при экспорте документов.
- Исправление: либо сохранять документы через серверный нативный диалог с `_remember_export`, либо добавить выбор папки прямо в уведомление/меню отложенного экспорта.

### G-27. `Escape` в редакторе режимов (`#modal-modes`), открытом из Настроек, закрывает Настройки под ним и оставляет редактор открытым
- Серьёзность: Средняя · Тема: Интерфейс · Статус: воспроизведено
- Где: `static/js/settings.js:4035-4042`, `static/index.html:61, 66`, коммит `bf38235`
- Сценарий: Настройки → «Настроить режим» (открывается `#modal-modes` поверх `#modal-settings`) → нажатие `Escape` → слушатель в `settings.js:4035` (подключённый раньше `video.js`) проверяет только `#llm-picker, #first-run-wizard`, закрывает `#modal-settings` и вызывает `e.preventDefault()`, из-за чего `#modal-modes` остаётся открытым поверх основного экрана.
- Доказательство: воспроизведено в Playwright (`fe_repro.mjs`): `{"settings_hidden_after_esc": true, "modes_still_open_after_esc": true}`.
- Исправление: в `settings.js:4039` пропускать `Escape`, если открыто любое модальное окно поверх Настроек (`.modal-backdrop:not(.hidden)`).

### G-28. В док-плеере «Показать в тексте» (`rpJumpToText`) не возвращает на экран записи
- Серьёзность: Средняя · Тема: Интерфейс · Статус: воспроизведено
- Где: `static/js/redesign_player.js:636-655` (`rpJumpToText`), коммит `b10f6e0`
- Сценарий: запись играет, открытая вкладка записи — `'transcript'` (по умолчанию), пользователь ушёл в «Сегодня»/«Задачи»/«Записи» (плеер пристыкован снизу) → клик по имени/субтитру «Показать в тексте» или двойной клик по волне → `rpJumpToText` проверяет `if (state.activeWorkspaceTab !== 'transcript' ...)`, условие ложно, и экран не переключается на `'library'`.
- Доказательство: воспроизведено в Playwright (`fe_repro.mjs`): после `switchAppView('home')` и `rpJumpToText(10)` получено `{"rpJumpToText_view_after": "home"}`.
- Исправление: проверять `state.appView !== 'library' || state.activeWorkspaceTab !== 'transcript'` (аналогично `rpInfoToSound` на строке 1188).

### G-29. Зависимые строки настроек `#call-apps`, `#set-call-preset` и `#nemotron-box` не блокируются при выключенном родителе
- Серьёзность: Средняя · Тема: Интерфейс · Статус: воспроизведено
- Где: `static/js/settings.js:1782-1797, 1930-1933, 2776-2797`, `static/js/core.js:985-991` (`syncVoiceProfilesToggle`), коммиты `70dcd45`, `6f1e52f`
- Сценарий: при выключении «Записывать звонки автоматически» (`#set-call-record`) `renderCallSettings()` лишь вешает `opacity-50` без `disabled` на `#call-apps` и `#set-call-preset`; при выключении «Разделять говорящих по голосам» (`#set-diarization`) `syncVoiceProfilesToggle()` блокирует `#voice-profiles-box`, но забывает зависимую строку `#nemotron-box` (`class="sx-row sx-dep"`), а `syncSettingsFormFromState()` не вызывает `syncVoiceProfilesToggle()`.
- Доказательство: воспроизведено в Playwright (`fe_repro.mjs`):
  ```json
  "dep_rows": {
    "call_apps_disabled_when_parent_off": false,
    "call_preset_disabled_when_parent_off": false,
    "voice_profiles_disabled_when_diar_off": true,
    "nemotron_disabled_when_diar_off": false
  }
  ```
- Исправление: использовать `syncDepRows` в `renderCallSettings()`; включить `#nemotron-box` в `syncVoiceProfilesToggle()` (с учётом `st.library`) и вызывать его из `syncSettingsFormFromState()`.

### G-30. Гонки ответов `WM.seq`, сброс фокуса при перерисовке редактора режимов и 5-минутное устаревание чипов правил в «Сегодня»
- Серьёзность: Средняя · Тема: Интерфейс · Статус: по коду
- Где: `static/js/modes.js:40-65, 267-305, 378`, `static/js/home.js:92-95`, коммит `bf38235`
- Сценарий: (1) `wmSave`/`wmPick`/`wmCreate`/`wmDelete` не инкрементируют `WM.seq`: при быстрых кликах по чекбоксам или параллельном SSE `work_mode` → `wmLoad()` более старый ответ может перезаписать новый. (2) Любое сохранение/SSE полностью переписывает `body.innerHTML` редактора, сбрасывая фокус клавиатуры в `document.body` и затирая недопечатанный текст в `#wm-name`/`.wm-words`. (3) После правки правил встреч (`title`/`people`) `wmTake()` перерисовывает «Сегодня» по 5-минутному кэшу `home.events`, где `ev.mode` устарел.
- Доказательство: `static/js/modes.js:40, 61-63, 267-273, 378`.
- Исправление: инкрементировать и сверять `WM.seq` во всех мутациях; сохранять/восстанавливать фокус и активный ввод в `renderModesEditor()`; сбрасывать `home.eventsAt = 0` и вызывать `hmLoad(true)` (или вычислять `ev.mode` на клиенте) при изменении правил.

### G-31. 4 юнит-теста и браузерные `scenarios.mjs` падают на Windows
- Серьёзность: Средняя · Тема: Тесты · Статус: воспроизведено
- Где: `tests/test_url_playlist.py:56, 110`, `tests/test_series.py:559`, `app/media_date.py:102`, `tests/ui/scenarios.mjs:584-605, 773-791`, коммиты `ce8bda3`, `6aa8bcc`
- Сценарий: (1) Тесты `test_series.UrlImportTest.test_download_then_queue` и 3 теста `test_url_playlist.PlaylistTest` глобально мокают `threading.Thread` (`SimpleNamespace` без `.join()`). После добавления `media_date.recorded_time()` в `url_import._download_one()` на Windows с `ffprobe` в `PATH` вызов `subprocess.run()` создаёт внутренние `stdout_thread`/`stderr_thread` и падает с `AttributeError: 'types.SimpleNamespace' object has no attribute 'join'` (4 падения из 1413 тестов). (2) В `tests/ui/scenarios.mjs` на Windows шаг `first run wizard` падает с `the step in the head: [[1,4,4],[2,5,5]]` (на Windows добавляется 5-й шаг автозаписи звонков, и счётчик шагов скачет с `1 из 4` на `2 из 5`), не снимает мок `/api/settings` в `finally` и оставляет `#first-run-wizard` открытым, роняя все последующие шаги.
- Доказательство: воспроизведено запуском `unittest` (`FAILED (failures=4, skipped=3)`) и `node tests/ui/scenarios.mjs` (`SCENARIOS_EXIT=1`).
- Исправление: в тестах URL-импорта мокать `url_import.threading.Thread` (или `media_date.probe`) вместо глобального `threading.Thread`; починить расчёт общего числа шагов мастера первого запуска на Windows (чтобы с 1-го шага было `из 5`, а не `из 4`) и снимать `page.unrouteAll()` в `finally` в `scenarios.mjs`.

### G-32. Дублирующие чипы времени встреч в шапке «Сегодня» и нарушение `CLAUDE.md` в трейлерах 37 коммитов
- Серьёзность: Средняя · Тема: Интерфейс · Статус: воспроизведено
- Где: `static/js/home.js` / `static/js/today.js`, коммит `5dfb40c`; `git log v0.9.5..fa90959` (правило `CLAUDE.md:44`)
- Сценарий: (1) На экране «Сегодня» рядом на одной строке выводятся два почти одинаковых чипа: `0,8 ч во встречах` (по календарю) и `на встречах 46 мин` (прошедшее/записанное время, см. скриншоты `today_ru_1280x800.png` и `today_en_1280x800.png` в `%TEMP%\vx-audit-dec\shots-new\`), что визуально выглядит как дубль с разными цифрами. (2) В 37 коммитах диапазона `v0.9.5..fa90959` присутствует трейлер `Co-Authored-By` с идентификатором модели Claude, что нарушает явное правило `CLAUDE.md:44` («В коммитах, PR и коде не пиши идентификаторы моделей Claude»).
- Доказательство: скриншоты `today_ru_1280x800.png` (`[1 встреча] [0,8 ч во встречах] [на встречах 46 мин] [отработано 5 мин]`) и `git log v0.9.5..fa90959` (37 коммитов).
- Исправление: объединить два чипа времени во встречах в один ясный индикатор (например, «46 мин из 45 мин во встречах» или оставить плановое время в тултипе); не добавлять идентификаторы моделей в коммиты и PR (при сквоше ветки перед PR — вычистить трейлеры).

---

## Низкая

### G-33. Неэкранированные `&` и `\t` в названиях режимов и встреч в Win32-меню трея
- Серьёзность: Низкая · Тема: Windows-специфика · Статус: по коду
- Где: `app/tray.py:371-374` (`Tray._show_menu`), `app/work_modes.py:616, 633, 643`, коммит `d018493`
- Сценарий: режим `"R&D"` или встреча `"Sales & Marketing"` в Win32 `AppendMenuW` теряет `&` (следующая буква подчёркивается как мнемоника), а `\t` сдвигает хвост строки вправо.
- Доказательство: `app/work_modes.py:633, 643` передают `m["name"]` и `title` в `AppendMenuW` без экранирования `&` → `&&`.
- Исправление: экранировать `&` → `&&` и заменять `\t`/`\r`/`\n` на пробел в `tray_items()` и `tray_label()`.

### G-34. «Тихий режим» (`ce65436`) пропускает уведомление `_set_economy`, а очередь `_notices` не потокобезопасна
- Серьёзность: Низкая · Тема: Параллельность и состояние · Статус: по коду
- Где: `run.py:773` (`TrayController._set_economy`), `app/app_status.py:81, 108-123` (`_notices`, `take_notices`), коммит `ce65436`
- Сценарий: в «Тихом режиме» `TrayController._set_economy` вызывает `self.tray.notify(...)` напрямую в обход `self._notify()` (и `_quiet()`); в `app_status.py` `take_notices()` делает `list(_notices); _notices.clear()` без лока, рискуя потерять уведомление между этими двумя строками.
- Доказательство: `run.py:773`; `app/app_status.py:120-121`.
- Исправление: заменить `self.tray.notify` на `self._notify` в `run.py:773` и защитить `_notices` мьютексом в `app_status.py`.

### G-35. Мелкие дефекты состояния: `wmPick`, `hmStartAuto`, `semantic._gpu_busy`, `clear_results` и PID reuse в `_cpu_other`
- Серьёзность: Низкая · Тема: Корректность · Статус: по коду
- Где: `static/js/modes.js:111, 356`, `static/js/home.js:661-668`, `app/semantic.py:191-201`, `app/database.py:2344-2347`, `app/queue_window.py:180-195`, коммиты `bf38235`, `dba2e98`, `b4adf56`, `0b24b34`
- Сценарий: (1) В `modes.js:111` условие `effective.reason !== 'held'` инвертировано: клик по режиму, активному по расписанию/встрече, не позволяет закрепить его вручную (а на строке 356 нет fallback-опции для удалённого набора записи). (2) `hmStartAuto` показывает тост «Запись началась» до проверки `if (isRecording())`. (3) `semantic._gpu_busy()` не проверяет `meeting_guard.window_hold()`, запуская `bge-m3` во время удержания фоновой обработки. (4) `database.clear_results()` не очищает `transcript_made_with` и `summary_lang`. (5) `queue_window._cpu_other()` хранит `_prev["own"]` без `started`, теряя CPU-время при переиспользовании PID на Windows.
- Доказательство: `static/js/modes.js:111, 356`; `static/js/home.js:666-667`; `app/semantic.py:191-201`; `app/database.py:2344-2347`; `app/queue_window.py:182, 190-194`.
- Исправление: заменить `!== 'held'` на `=== 'hand'` в `modes.js:111`; перенести тост внутрь `if (isRecording())` в `home.js:666`; добавить `window_hold()` в `semantic._gpu_busy()`; обнулить `transcript_made_with`/`summary_lang` в `clear_results()`; хранить `(sec, started)` в `_prev["own"]`.

### G-36. Несогласованность дат, заголовков и остаточного `obsidian_subfolder` в экспорте и заметках
- Серьёзность: Низкая · Тема: Сопровождаемость · Статус: по коду
- Где: `app/exporter.py:94, 150, 198, 243`, `app/obsidian.py:255, 404-406, 715`, `app/settings_schema.py:217`, `app/api/export.py:347`, `static/js/libtable.js:44-52, 405`, `static/js/settings.js:2828-2831`, коммиты `ce8bda3`, `490fa6f`, `b798955`, `0b24b34`
- Сценарий: (1) `exporter.py` пишет в строку «Дата:» внутри DOCX/TXT/MD дату добавления `created_at` вместо `recorded_at`, хотя имя файла строится по `recorded_at`, а в JSON вообще нет `recorded_at`. (2) `obsidian.py:255, 715` выбирают язык заголовков заметки по `m["language"]` вместо `summary_lang`. (3) `POST /api/settings` по-прежнему принимает устаревший ключ `obsidian_subfolder`, который `vault_dir()` и `_one_notes_folder()` затем повторно доклеивают к `obsidian_vault`. (4) В `libtable.js:44` отсутствует `LT_ICON.added` (при группировке по дню добавления показывается иконка списка вместо календаря), а в `settings.js:2828` смена `analysis_lang` не обновляет чип открытой записи.
- Доказательство: указанные строки файлов.
- Исправление: использовать `recorded_at or created_at` в `exporter.py`, `summary_lang` в `obsidian.py`, игнорировать/сбрасывать `obsidian_subfolder` в `settings_schema`/`api_pick_obsidian_vault`, добавить `LT_ICON.added = LT_ICON.day` и обновлять активную запись при смене `analysis_lang`.

### G-37. Несогласованность текстов и правил тона `CLAUDE.md` в новых строках
- Серьёзность: Низкая · Тема: Тексты · Статус: по коду
- Где: `static/i18n.js:1406, 3584, 3647, 3703, 7360, 7416`, `static/parts/settings.html:179`, коммиты `2bc9e1f`, `5f575ca`, `bf38235`
- Сценарий: (1) В новых ключах режимов `wmNoteOn`/`wmNote` осталось старое название «Заметка в Obsidian» / «Obsidian note» вместо «Заметка (Markdown)» / «Markdown note». (2) После переименования `economyToggle` в «Пауза обработки» (ж.р.) опция `economyOff` осталась в мужском роде `'Выключен'`. (3) В обновлённой строке `voiceProfilesHint` (`i18n.js:1406`) осталось сокращение «ПК» вместо «компьютере» (`CLAUDE.md`: без сокращений слов).
- Доказательство: `static/i18n.js:1406, 3584, 3647, 3703, 7360, 7416`.
- Исправление: заменить на «Заметка (Markdown)» / «Markdown note», `'Выключена'` и «на этом компьютере».

### G-38. Флаки-тест в 23:59 и пробелы в тестовом покрытии новых модулей
- Серьёзность: Низкая · Тема: Тесты · Статус: по коду
- Где: `tests/test_work_modes.py:260-264`, `tests/test_meeting_guard.py:278-281, 470-476`, `tests/test_process_pending.py:170-178`, коммиты `d018493`, `b4adf56`, `dbfe54e`
- Сценарий: (1) `test_tray_menu` использует реальное системное время с расписанием `00:00–23:59` и падает при запуске в `23:59:xx`. (2) `test_meeting_guard.py:278` не изолирует `queue_when` и может зависнуть от состояния предыдущего теста, а строки 470–476 содержат жёсткое 3-секундное окно. (3) `test_process_pending.py:170-178` фактически закрепляет гонку перезаписи статуса из `G-22`. (4) Отсутствуют тесты на pre-1970 даты в `test_media_date.py`, `mixed`/`pl` в `analysis_chain.run()`, `PUT /api/work-modes/{id}` с невалидными типами, `pick()` до `ensure()`, `record_transcribe="now"` в `_wait_for_meeting_end()` и конкурентный `CpuTracker`.
- Доказательство: `tests/test_work_modes.py:260-264`, `tests/test_meeting_guard.py:278-281`, `tests/test_process_pending.py:170-178`.
- Исправление: передавать фиксированный `now` в `test_tray_menu`, сбрасывать `queue_when` в `test_meeting_guard`, переписать `test_a_recording_queued_meanwhile_keeps_its_status` на проверку сохранения статуса конкурента и добавить регрессионные тесты для `G-01`–`G-20`.

---

## Вопросы и подозрения

- **Привязка date-only записей (12:00) к встречам календаря:** `media_date._parse()` и `url_import.py:314` сохраняют даты без времени как `YYYY-MM-DD 12:00:00`. В `app/api/home.py:101, 172` импортированный аудиофайл или ролик YouTube с такой датой может ошибочно привязаться к календарной встрече в 12:00.
- **Сведение дорожек при `record_transcribe == "manual"`:** в режиме «Без записи» при ручной записи длиннее 3 мин сведение дорожек ждёт `queue_window` (до вечера), и до нажатия «Свести сейчас» запись нельзя ни прослушать, ни расшифровать вручную — стоит уточнить, желаемо ли такое поведение.
- **Порог `STALE_SEC = 30.0` в `app/queue_window.py:242, 261`:** на сильно нагруженном ПК, если сам `sample()` + `sleep(15)` превысят 30 с, каждый тик будет считаться «после сна» и бесконечно сбрасывать `low_since = 0.0`.
- **Зависший `work_mode_hold` после удаления правила:** если пользователь вручную переключился во время действия правила (установилось `work_mode_hold` до 15:00), а затем удалил это правило, плашка «выбран вручную до 15:00» сохранится до 15:00.
- **Перекрывающиеся встречи в `hmJoinTick` (`static/js/home.js:684`):** за 2 мин до встречи B (10:30–11:00) `due(A)` ещё истинно для непосещённой A (10:00–10:30), поэтому ранний вход в B запишется с названием и концом A.
- **Запись `_state["last"] = None` вне `with _lock:` (`app/work_modes.py:549, 601`) и узкое окно между `update_settings` и `settings_written` (`app/database.py:848-851`):** стоит занести сброс `_state["last"]` внутрь `_lock`.
- **Уведомление об окончании записи при `record_transcribe == "manual"` (`run.py:843`):** текст говорит «отправлена на расшифровку», хотя в этом режиме запись остаётся в `status="added"`.
- **Кнопки токенов `#file-name-tokens` (`static/js/app.js:1761-1768`) и неиспользуемый `SETTINGS_RESET` (`static/js/settings.js:3195-3226`):** клик по токену меняет `input.value` программно без `scheduleSettingsSave()`; в `SETTINGS_RESET` дефолт `economy_for: '0'` включает паузу вместо `'off'`.
- **Клавиатурная навигация в `#bulk-menu` и `Tab` внутри `#recording-context-menu` (`static/js/menus.js:394, 608`):** `Tab` выпускает фокус из контекстного меню на страницу под ним, а у `#bulk-menu` нет стрелочной навигации.
- **Непокрытые форматы дат EXIF (`YYYY:MM:DD HH:MM:SS`) в `media_date._parse()`** и отсутствие `serverText()` на ошибках экспорта в `static/js/menus.js:240, 270, 300, 320`.
