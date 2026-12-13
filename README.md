<p align="center"><img src="static/brand/logo-256.png" alt="Verbaliox logo" width="128" height="128"></p>

<h1 align="center">Verbaliox</h1>

<p align="center">Records, transcribes and analyzes meetings on your computer<br>Записывает, расшифровывает и анализирует встречи на вашем компьютере</p>

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6.svg)](#requirements)
[![Support on Ko-fi](https://img.shields.io/badge/Ko--fi-Support-FF5E5B.svg?logo=ko-fi&logoColor=white)](https://ko-fi.com/pravken)

[English](#english) | [Русский](#русский)

---

<a name="english"></a>
## English

**Verbaliox** is a Windows desktop app for transcribing audio and video on your own computer. It recognizes speech, splits it by speaker, and can optionally summarize the transcript or answer questions about it with a local language model through [Ollama](https://ollama.com).

Recordings and transcripts are processed and stored locally (NVIDIA GPU via CUDA, or CPU). The app needs no account or API key, and the text of recordings is analysed on your computer too. Network access is described [below](#network-access).

<p align="center"><img src="docs/images/analysis.webp" alt="A recording: the analysis with decisions, tasks and topics linked to moments of the meeting" width="100%"></p>

<details>
<summary><b>More screenshots</b> (the interface is shown in Russian; English is chosen in Settings → General)</summary>

| | |
| :---: | :---: |
| <img src="docs/images/today.webp" alt="Today: the week's meetings from the calendar" width="100%"><br>Today | <img src="docs/images/overview.webp" alt="Overview: statistics and widgets" width="100%"><br>Overview |
| <img src="docs/images/recordings.webp" alt="Recordings as a table" width="100%"><br>Recordings | <img src="docs/images/transcript.webp" alt="A transcript as a chat with speakers" width="100%"><br>Transcript |
| <img src="docs/images/tasks.webp" alt="Tasks from all recordings" width="100%"><br>Tasks | <img src="docs/images/people.webp" alt="People: participants, roles and their recordings" width="100%"><br>People |
| <img src="docs/images/dictionary.webp" alt="Dictionary with the features panel" width="100%"><br>Dictionary and features | <img src="docs/images/assistant.webp" alt="Assistant: an answer with links to moments of recordings" width="100%"><br>Assistant |
| <img src="docs/images/studio.webp" alt="Recording studio" width="100%"><br>Recording studio | <img src="docs/images/settings.webp" alt="Settings: local analysis models" width="100%"><br>Settings |

The screenshots show demo data with fictional people and meetings.

</details>

### Features

- **Speech recognition** with [faster-whisper](https://github.com/SYSTRAN/faster-whisper) and Silero VAD. Models: `large-v3-turbo`, `large-v3`; GigaAM v4 and Parakeet TDT v3 on ONNX Runtime; recordings that mix languages are recognized phrase by phrase. Compute precision (`float16`, `int8_float16`, `int8`) is chosen from available VRAM, with fallback to CPU.
- **A model per language:** Russian speech can have a model of its own (GigaAM), other languages the main one; with the language left to detection, the first minute decides.
- **Several models, one text.** Each model's transcript of a recording is kept; the dropdown above the text switches between them. "Merge versions" makes one text from them: where the models agree, their word; the places they heard differently are chosen by the analysis model (only among the variants) and stay underlined, a click shows every model's variant.
- **Speaker separation** by clustering SpeechBrain ECAPA-TDNN voice embeddings. Works without tokens. Optionally (Settings → Recognition), **NVIDIA Nemotron 3 Diarization** marks who speaks when across the whole recording, up to 8 speakers; it is downloaded on request and mixed people up about three times less often on test meetings. Accuracy drops with overlapping speech, very short replies, or similar voices, so check the result and fix speakers where needed.
- **Optional audio cleanup** before recognition: FFmpeg filters for noise reduction, click removal and loudness leveling. A simple voice filter is also available in the player.
- **Filler-word removal** ("uh", "um", "э-э", "ммм"…). The original text is kept and can be restored.
- **Local summaries and Q&A** via Ollama (by default Gemma 4 E4B on GPUs with 8 GB and more, Gemma 4 E2B on smaller GPUs and without one). Language models can make mistakes; treat summaries as a draft, not a source of truth. Long recordings are summarized in parts.
- **Transcript editor and player**: click a word to jump to it, edit segments, merge them, rename speakers, waveform, playback speed.
- **Recording** from a microphone, system audio, or both, with saved presets for one-click starts. System audio is captured directly (WASAPI loopback), without a screen-share prompt.
- **Sections on a rail** on the left: **Today** (the calendar by day, week or month with the cards of the day), **Overview** (statistics tiles with trends and charts of the period), **Recordings** (table, cards or folders, with «Columns», search in the texts and a selection bar), **Tasks** (table, cards or calendar), **People**, **Dictionary** and **Assistant** (Ctrl+1…6); «Settings» and «Quit» at the bottom. Back and forward work like in a browser (Alt+← / Alt+→).
- **Meeting strip on top**: what is going on now (free time, a meeting in N minutes, recording, waiting for transcription, results ready) with the button for that moment, «＋ Import ▾» and «● Record ▾»; the processing queue shows there as one item with its progress.
- **A recording**: Transcript as a chat or as text; Analysis as cards (summary, decisions, tasks, topics) with ▶ links to the moments; Participants; Details with «Transcribe again» and «Recreate the analysis»; a player at the bottom that folds into one line.
- **Recording studio**: microphone, system audio or both, live captions with real-time translation (off by default), my notes and marks during the meeting, the next meetings from the calendar; can fill the whole window. The recording time on the red button opens it.
- **Assistant**: questions about one recording, a folder or the whole library, answered with ▶ links to the moments it used; general questions are answered from the model's own knowledge and marked so. It remembers the last three questions of a conversation; conversations are kept on this computer.
- **Features**: themes and projects (with keywords and terms) that group recordings, tasks and Overview; managed in a panel opened from Overview, Recordings, a recording's feature chip or the Dictionary.
- **Live captions** during recording, optionally translated as you speak.
- **Chapters** with titles generated for long recordings, and **Q&A across a folder or the whole library**: a small folder is read in full, a large one is searched; answers cite moments of the recordings.
- **Folders in the library**: recordings made in the app go to *Recordings*, imported files to *Imported*; create nested folders and sort by dragging. Videos show a thumbnail; the **Details** tab shows where the file is, its format, dates and processing state.
- **Names from the content**: a recording with a generic title ("Recording 14-05", "zoom_0") gets one from its transcript after processing.
- **Voice profiles**: once you name a speaker, their voice is recognised in new recordings (stored only in the local database).
- **Tray icon** that shows what the app is doing and starts or stops a recording from its menu. «Quit» at the bottom of the rail minimizes to the tray or quits completely (Ctrl+Q). Notifications, the tray menu and meeting reminders follow the interface language.
- **Automatic updates** from GitHub Releases: a new version downloads in the background and installs when you close the app (or by hand, if you turn that off); the download is verified against the release checksums, and your data, models and settings stay untouched.
- **Search** across all recordings.
- **Memory and load**: CPU, RAM and video memory in the status bar; a click lists the models in memory, each with «Unload». Models are unloaded after a configurable time without use (Settings → General). «Don't disturb in meetings» holds transcription and model loading while a meeting goes on.
- **Recordings folder** of your choice (Settings → Recording); imported copies and files added by their path are kept apart.
- **Convenience**: drag files onto the window to import them, keyboard shortcuts (press `?` for the list), and a "Subtitles" player layout with the current phrase under the video.
- **Dictionary** of names, projects and terms, with their recognition variants and groups, passed to speech recognition and used to correct the text.
- **My programs** (off by default): how the working time is split between programs. Only the program's name is kept (no window titles, keystrokes or screenshots), and it never leaves the computer.
- **Appearance**: one dark look for every window and menu, with an accent colour of your choice (Settings → General).
- **Export** to Word (`.docx`), Markdown, plain text, SRT subtitles, JSON and video with subtitles, all from one menu. A translated or dubbed export that does not exist yet is made first and then saved to the export folder by itself.
- **Obsidian**: a note per meeting (properties, summary, overview, tasks as a checklist, transcript) named `{date} {title}`, saved by hand or automatically after processing (Settings → Export).
- **Translate & dub (optional)**: translates a finished recording with Ollama and re-voices it in each speaker's cloned voice over the original background. See [Translate & dub](#translate-dub).
- **Model comparison** (Settings → Experimental → Model comparison): every downloaded speech model recognizes a fragment of a recording you have corrected, and you see its error rate (WER), speed and memory; language models write the same protocol and you see how many points the transcript does not support.
- **Checked summaries**: each point of an overview gets the time it comes from, and points the transcript does not support are marked `[?]`. **My notes** taken during the meeting go into every summary; your own summary templates.
- **Promises across meetings**: who promised what to whom and by when, collected after each summary, shown before the next meeting of the series, exported to Obsidian, Todoist (CSV) or Markdown, and a follow-up email draft.
- **Calendar** (an `.ics` file or link, read only): a recording made during a meeting gets its title and participants; the Studio lists the next meetings with a brief.
- **Dictation into any program**: `Ctrl+Alt+D` records the microphone and types the text where the cursor is. `Ctrl+Alt+T` does the same with translation: speak Russian, and the English text (or another language chosen in Settings → Recording) is typed. The local Ollama model translates.
- **Import by link** (YouTube and other sites, via yt-dlp installed on first use); **noise cleanup** export; **privacy** options: delete the sound after transcription or after N days.
- **Translate text**: machine translation of a transcript with your local Ollama model, shown under or instead of the original, exported as translated or bilingual files and as video subtitles. See [Translate text](#translate-text).

### Requirements

- Windows 10/11 (64-bit)
- [FFmpeg](https://ffmpeg.org): either in `PATH` (e.g. `winget install Gyan.FFmpeg`) or, when there is none, downloaded by the app at its first start (a pinned build, checked by SHA-256; also **Settings → Download FFmpeg**)
- An NVIDIA GPU with CUDA and a recent driver is recommended; a CPU works but is noticeably slower
- An internet connection for the first start, which installs the Python environment
- Disk space: about 7 GB for the Python environment (`.venv`, mostly PyTorch with CUDA), about 0.5–3 GB per Whisper model, plus Ollama models if you use summaries

### Getting started

**Option A — installer.** Download `Verbaliox-Installer-vX.Y.Z.exe` from [Releases](https://github.com/pravken/Verbaliox/releases) and run it: it installs the program for your user (no administrator rights) into `%LOCALAPPDATA%\Programs\Verbaliox`, adds it to the Start menu and to «Installed apps» (uninstalling asks whether to remove the recordings and models too), then starts it. Built with [Inno Setup](https://jrsoftware.org/isinfo.php) from [`installer/verbaliox.iss`](installer/verbaliox.iss).

**Option A2 — portable archive.** Download `Verbaliox-vX.Y.Z.zip` from [Releases](https://github.com/pravken/Verbaliox/releases), check it against `SHA256SUMS.txt`, unpack it and run `Verbaliox.exe`. The launcher is built from [`build_exe.py`](build_exe.py) by the [release workflow](.github/workflows/release.yml).

Unpack the archive to a regular folder you can write to, such as `D:\Verbaliox`, not `Program Files`: the app creates `.venv` and `models` next to itself. The `.exe` alone is not enough, it is only the launcher for the program files in the archive. On the first start the launcher opens a setup window: it lists what the program needs and what each part is for (the program environment, FFmpeg, the NVIDIA driver check, Ollama if you want local AI analysis) and installs it once you press **Install**, with progress and a log instead of a console. CUDA needs no separate install: it comes with the environment; only the NVIDIA driver is needed. This downloads several gigabytes and usually takes 10–20 minutes, depending on your connection. Later starts take seconds, and new versions are installed from **Settings → General**.

`Verbaliox.exe` is not code-signed. On the first start Windows SmartScreen may say "Windows protected your PC": click **More info → Run anyway** (compare the file with `SHA256SUMS.txt` first). If Windows blocks the scripts of the unpacked folder, right-click the downloaded `.zip` → **Properties → Unblock** before unpacking. Keep the folder path short (under about 150 characters, e.g. `D:\Verbaliox`): some CUDA libraries and model files have long names, and Windows refuses paths over 260 characters unless long paths are turned on.

**Option B — from source.**

```bash
git clone https://github.com/pravken/Verbaliox.git
cd Verbaliox
start.bat
```

The setup window runs `setup.bat`, which creates a Python virtual environment (`.venv`) and installs the exact package versions from `requirements.txt` (a lock file with SHA-256 hashes, generated from `requirements.in`); it can also be run by hand. The app then opens a welcome screen with ready sets of speech models and the choice of AI analysis. To build the launcher yourself, run `python build_exe.py`; it uses the C# compiler bundled with the .NET Framework.

In a folder cloned with git the app still reports new versions but never installs them itself: run `update.bat` (or `update.bat <branch>` to switch branches). It puts files changed in the folder aside with `git stash`, updates the branch and installs the packages when `requirements.txt` changed.

**"This app is partially blocked" (Smart App Control).** Windows 11 with Smart App Control on blocks program files without a digital signature, and Python libraries often have none. `setup.bat` notices it and builds the environment on the signed Python from python.org (installing Python 3.11 with winget if needed), but some library files may still be blocked. If the app does not start or a feature fails, turn Smart App Control off: **Windows Security → App & browser control → Smart App Control settings → Off** (it cannot be turned back on without reinstalling Windows; Defender keeps protecting the PC). An environment made by an older `setup.bat` uses an unsigned Python: delete the `.venv` folder and run `setup.bat` again.

<a name="translate-text"></a>
### Translate text

The **Translate** button in a recording's header translates every segment with the selected Ollama model on this
computer (nothing is sent anywhere). It runs as a job in the processing queue, with progress, time estimate and **Cancel**;
what was translated before a cancel is kept.

- **Viewing:** the transcript toolbar gets an **Original / Translation / Both** switch. Playback highlighting and
  click-to-seek work on translated text at segment level (a translation has no word timings).
- **Edits:** a segment edited or merged after translation is marked *outdated* and keeps its old translation until you
  click **Update** in the Translate window, which re-translates only changed and new segments.
- **Export:** translated Word, Markdown, text and SRT, plus bilingual Word and SRT, from the **Export** menu.
- **Video subtitles** (from the Translate window): a separate `.srt`; a copy of the video with a switchable subtitle track
  (streams are copied, takes seconds; `mov_text` in MP4, SRT in MKV, with a language tag); or a copy with subtitles burned
  into the picture (re-encoded with libx264 as a queue job). Files go to the `exports` subfolder of the data folder or
  wherever you choose; the original file is never modified.
- **Limitations:** quality depends on the model, so check names and terms; segments are translated in batches of 10
  with only those lines as context; long segments are split into several subtitles with time shared in proportion to
  text length, so timing inside a segment is approximate; burning in re-encodes the whole video and copies the audio
  as is (an audio codec MP4 cannot hold makes the job fail).

<a name="translate-dub"></a>
### Translate & dub

The **Dub** button in a recording's header translates every phrase with your local Ollama model, synthesizes it in the
original speaker's voice with [VoxCPM2](https://github.com/OpenBMB/VoxCPM) (OpenBMB; 23 languages here,
including Russian and English), keeps the music and ambience separated by [Demucs](https://github.com/adefossez/demucs),
fits each phrase to the original timing and saves a new file to the `dubs` subfolder of the data folder (`%LOCALAPPDATA%\Verbaliox\dubs`). It runs as a normal job in the
processing queue, with progress and **Cancel**.

- **Install once:** click **Install** in the Dub window (or run `setup_dub.bat`). It creates a separate environment `.venv-dub` (~6 GB of packages); about
  5 GB of model weights are downloaded into `models\dub\` on the first job. The separate environment keeps the
  voice model's libraries apart from the main app's.
- **Requirements:** NVIDIA GPU with ~7 GB free VRAM for the TTS (measured peak 5.7–6.4 GB) plus whatever your Ollama
  model needs during translation (the LLM is unloaded before synthesis). A 7B+ Ollama model is recommended for
  translation quality.
- **Speed (RTX 3090):** VoxCPM2 voices a second of speech in about 1.45 s (bench-report/tts-candidates.md);
  expect roughly 2–2.5 minutes of processing per minute of speech. Details in [docs/dubbing.md](docs/dubbing.md).
- **Consent and labelling:** the app asks you to confirm that the speakers agreed to having their voices cloned.
  Output files carry `.AI-dub.<lang>.` in the name, an "AI-generated dub" notice in the file metadata, an
  "AI dub … synthetic cloned voice" audio-track title and the inaudible Perth watermark on every phrase. The original
  audio is kept as a second track, and the translation is saved as `.srt` next to the file.
- **Limitations:** no lip-sync; phrases are sped up (max 1.6×) or trimmed to fit; some accent of the source
  language remains; overlapping speech and diarization errors are carried into the dub; translation can be
  wrong, especially with small models.
- **Licenses of the dubbing environment:** everything in it is free for commercial use. Numbers are read as
  words with [num2words](https://github.com/savoirfairelinux/num2words) (**LGPL-2.1**), which runs only in the
  separate dubbing process and is downloaded by the installer, not shipped with Verbaliox.

<a name="network-access"></a>
### Network access

Verbaliox has no telemetry. It connects to the internet only for these actions:

| When | Where |
| :--- | :--- |
| First-time setup (the setup window, `setup.bat`) | PyPI and download.pytorch.org (Python packages); if `uv` is missing, winget (package `astral-sh.uv`) or else github.com (the pinned `uv` release archive of `astral-sh/uv`, checked by SHA-256); Python 3.11: uv downloads it from github.com (`astral-sh/python-build-standalone` releases), or winget installs it from python.org (package `Python.Python.3.11`) when uv cannot be used or Smart App Control is on; winget for Ollama when it is ticked |
| You download a speech model (Whisper, GigaAM, Parakeet with the Silero VAD) or a speaker model | Hugging Face (`huggingface.co`); for GigaAM and Parakeet the first time also PyPI (`onnx-asr`, checked by its hash) |
| The first start of version 0.9.16 or later with GigaAM v3 downloaded, once | Hugging Face: GigaAM v4 in its place (about 1.4 GB, `istupakov/gigaam-v4-onnx` at a fixed commit), in the background; GigaAM v3 is deleted. PyPI: `onnx-asr` 0.13 (checked by its hash) if the update did not bring it |
| App start with an NVIDIA video card, once (Settings → Recognition, "GigaAM and Parakeet on the video card"; on by default) | PyPI: the GPU build of ONNX Runtime (`onnxruntime-gpu`, about 300 MB, checked by its hash) |
| You import by link | The site of the link, and PyPI the first time (yt-dlp) |
| You set a calendar link (Settings → Recording → Calendar) | That link, at most every 15 minutes, to read the calendar; within an hour before a meeting at most every 5 minutes, so a moved or cancelled meeting is seen in time |
| You download an Ollama model | Ollama's model registry, via your local Ollama |
| You download a translation model for live captions (Hy-MT3) | huggingface.co (`hf.co/tencent/Hy-MT3-*-GGUF`), via your local Ollama |
| You confirm installing Ollama | winget (package `Ollama.Ollama`) |
| You install the dubbing environment (optional) | PyPI and download.pytorch.org |
| Your first dubbing job | Hugging Face (VoxCPM2 and Demucs weights) |
| First start without FFmpeg in `PATH` (or **Download FFmpeg** in Settings) | github.com (release `9.0.2` of `GyanD/codexffmpeg`) |
| **Download the filter** in Settings → Recording (optional) | github.com (release `v0.5.6` of `Rikorose/DeepFilterNet`, checked by SHA-256) |
| App start, at most every 6 hours (can be turned off in Settings → General) | api.github.com: the number of the latest Verbaliox release, nothing about you or your computer; when api.github.com does not answer (its limit of requests), github.com (`releases.atom`, the list of releases, and the release's `SHA256SUMS.txt`) and raw.githubusercontent.com (`CHANGELOG.md` of that release) |
| A newer release is found and automatic updates are on (Settings → General → Updates, on by default) | github.com: the release archive and `SHA256SUMS.txt` are downloaded in the background; the update is installed when you click **Restart** or when the app is closed |
| You click **Install** for an update | github.com: the release archive and `SHA256SUMS.txt`; PyPI and download.pytorch.org if the new version needs other Python packages. The checksum proves the archive arrived complete and unchanged. Once the author's release key is set up, `SHA256SUMS.txt` is also signed (`SHA256SUMS.txt.minisig`, minisign format) and the app installs only releases signed with it ([docs/release-signing.md](docs/release-signing.md)) |

The user interface, fonts and scripts are served locally. The built-in server listens only on `127.0.0.1`. Every launch creates a random session token, so other websites open in your browser cannot read or control the app.

### Where your data is stored

Recordings, extracted audio, the database and exports are kept in `%LOCALAPPDATA%\Verbaliox` (shown in Settings). Set the `VERBALIOX_DATA_DIR` environment variable to use another folder. Speech models stay in the program's `models` folder (`VERBALIOX_MODELS_DIR` overrides it). Earlier versions kept data in the program's `data` folder; it is moved automatically on the first start (copied, verified, then removed, with a `MOVED.txt` note left behind). Files you added by disk path are never moved.

### Removing the program

`uninstall.bat` in the program folder (or «Remove Verbaliox completely» in the Start menu of an installed copy) removes the program and everything it made, for a portable folder and an installed copy alike:
- the program folder with its Python environments and models;
- the data folder (recordings kept by the program, transcripts, settings, logs), the folders of the old name VerbaScribe;
- «Start with Windows», the installer's entry in Installed apps, the shortcuts, `OLLAMA_MODELS` when it points to the program's models, temporary files.

It closes the program first and asks before deleting. Ollama, uv and Python 3.11 that the setup may have installed are asked about separately (other programs may use them). A recordings folder chosen in Settings outside the data folder, files imported without a copy, exports and Obsidian notes are never deleted. `uninstall.bat -KeepData` keeps the recordings and settings; `-Yes` asks nothing (and keeps the shared tools).

### Licenses

Verbaliox's own code is released under the [MIT License](LICENSE). Models and libraries keep their own licenses; check them yourself before commercial use:

| Component | License |
| :--- | :--- |
| Whisper models (OpenAI) / faster-whisper | MIT |
| Silero VAD | MIT |
| [GigaAM v4](https://huggingface.co/ai-sage/GigaAM-v4) (Sber, ONNX export by istupakov) / onnx-asr | MIT |
| [NVIDIA Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) (ONNX export by istupakov) | [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/): credit "Parakeet TDT 0.6B v3 by NVIDIA" |
| BGE-M3 embeddings (BAAI) | MIT |
| SpeechBrain ECAPA-TDNN (`spkrec-ecapa-voxceleb`) | Apache 2.0 |
| [NVIDIA Nemotron 3 Diarization](https://huggingface.co/nvidia/Nemotron-3-Diarization) (rev. 52a43267, optional download; its folder keeps the license text and notices) | [OpenMDW-1.1](https://huggingface.co/nvidia/Nemotron-3-Diarization): commercial use allowed; keep the license text and notices when redistributing. Credit: "Nemotron 3 Diarization by NVIDIA" |
| Hugging Face Transformers (runs Nemotron) | Apache 2.0 |
| safetensors / regex / typer, rich, markdown-it-py, mdurl / shellingham / Pygments (Transformers dependencies) | Apache 2.0 / Apache 2.0 AND CNRI-Python / MIT / ISC / BSD-2-Clause |
| Gemma 4 E4B / E2B ([google/gemma-4-E4B-it](https://huggingface.co/google/gemma-4-E4B-it) rev. 4ecc2ba6, [google/gemma-4-E2B-it](https://huggingface.co/google/gemma-4-E2B-it) rev. 4adf1574; Ollama `gemma4:e4b` dc35e8d9c606, `gemma4:e2b` b37049369adf) | Apache 2.0 |
| Tencent Hy-MT3 7B / 1.8B ([tencent/Hy-MT3-7B-GGUF](https://huggingface.co/tencent/Hy-MT3-7B-GGUF), [tencent/Hy-MT3-1.8B-GGUF](https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF) Q4_K_M; optional download, live caption translation only; the program re-creates the 1.8B in Ollama as `hy-mt3-1.8b` with the chat template of `tencent/Hy-MT3-1.8B`, since the one in its GGUF does not pass the text; checked files at rev. f7f0f5c2 / 4c4370b3, sha256 of `Hy-MT3-7B-Q4_K_M.gguf` `e08a5098918c6615e1a84fbe714637237bfdc832e17761bdde4bb65878eb17c9`, of `Hy-MT3-1.8B-Q4_K_M.gguf` `bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942`: Ollama pulls the newest files of the repository, and one that differs is marked in Settings) | Apache 2.0 |
| Ollama, FastAPI, pywebview | MIT / BSD-3 |
| ONNX Runtime, CTranslate2, pythonnet | MIT |
| scikit-learn, httpx, uvicorn | BSD-3 |
| NVIDIA CUDA libraries (`nvidia-*` packages for the video card) | NVIDIA's own license: free to use and to ship with applications, not open source |
| Microsoft Edge WebView2 Runtime (the app window, part of Windows) | Microsoft's license |
| Tailwind CSS, marked (in `static/vendor`) | MIT |
| DOMPurify (in `static/vendor`) | Apache 2.0 or MPL 2.0 |
| PyTorch, torchaudio | BSD-3 |
| SoundCard (system audio recording) | BSD-3 |
| soundfile (reads and writes sound files; its Windows build includes the libsndfile library as a separate DLL) | BSD-3 (soundfile) / LGPL 2.1 or later (libsndfile) |
| tzdata (time zones of calendar events) | Apache 2.0 |
| holidays (public holidays of a country and its regions, offline) | MIT |
| python-dateutil (needed by holidays) | Apache 2.0 / BSD-3-Clause |
| six (needed by python-dateutil) | MIT |
| yt-dlp (installed when you first import by link) | Unlicense |
| FFmpeg (downloaded at the first start when missing, Gyan.dev essentials build) | GPL v3 |
| [DeepFilterNet 3](https://github.com/Rikorose/DeepFilterNet) `deep-filter.exe` (optional microphone cleanup, downloaded in Settings → Recording) | MIT or Apache 2.0 (code and weights) |
| [VoxCPM2](https://huggingface.co/openbmb/VoxCPM2) TTS (optional dubbing) | Apache 2.0 |
| Perth watermark `resemble-perth` (optional dubbing) | MIT |
| Demucs `htdemucs` (optional dubbing) | MIT |
| num2words (optional dubbing: numbers as words) | LGPL 2.1 |
| lameenc (needed by Demucs, optional dubbing: MP3 encoding) | LGPL 3.0 or later |
| soxr (needed by librosa, optional dubbing: resampling) | LGPL 2.1 or later |
| Inter, JetBrains Mono fonts | SIL Open Font License |
| Inno Setup (builds `Verbaliox-Installer.exe`; its setup code is inside the installer) | [Inno Setup License](https://jrsoftware.org/files/is/license.txt): free, also for commercial use |

Not every Qwen 2.5 size is Apache 2.0 (the 3B and 72B models use a different license). Only Gemma 4 is Apache 2.0: earlier Gemma versions (Gemma 3 and older) use Google's own terms of use. If you download other models through Ollama, check their terms.

### Support

Verbaliox is free. If it saves you time, you can support its development on [Ko-fi](https://ko-fi.com/pravken).

### Development

```bash
.venv\Scripts\python.exe -m unittest discover -s tests -t .
```

Front-end libraries (Tailwind CSS, marked, DOMPurify, fonts) are pinned in `package.json`, and their built copies are committed to `static/vendor/`. The UI is `static/index.html` (markup), `static/js/*.js` (logic, in parts loaded in order: core, menus, settings, library, workspace, player, studio, video, app), `static/i18n.js` (Russian and English strings) and `static/styles.css`. You only need Node.js if you change Tailwind classes in `index.html` or `static/js`. In that case, rebuild with:

```bash
npm install
npm run vendor
```

To update Python dependencies, edit `requirements.in` and regenerate the lock (command at the top of `requirements.in`).

---

<a name="русский"></a>
## Русский

**Verbaliox** — настольное приложение для Windows, которое расшифровывает аудио и видео на вашем компьютере. Оно распознаёт речь, разделяет её по спикерам и, если нужно, составляет краткое содержание или отвечает на вопросы по тексту с помощью локальной языковой модели через [Ollama](https://ollama.com).

Записи и расшифровки обрабатываются и хранятся локально (видеокарта NVIDIA через CUDA или процессор). Аккаунт и API-ключи не нужны, текст записей анализируется тоже на компьютере. Какие сетевые подключения бывают, описано [ниже](#сеть).

<p align="center"><img src="docs/images/analysis.webp" alt="Запись: анализ с решениями, задачами и темами со ссылками на моменты встречи" width="100%"></p>

<details>
<summary><b>Другие снимки экрана</b></summary>

| | |
| :---: | :---: |
| <img src="docs/images/today.webp" alt="Сегодня: встречи недели из календаря" width="100%"><br>Сегодня | <img src="docs/images/overview.webp" alt="Обзор: статистика и виджеты" width="100%"><br>Обзор |
| <img src="docs/images/recordings.webp" alt="Записи в виде таблицы" width="100%"><br>Записи | <img src="docs/images/transcript.webp" alt="Расшифровка в виде чата по участникам" width="100%"><br>Расшифровка |
| <img src="docs/images/tasks.webp" alt="Задачи из всех записей" width="100%"><br>Задачи | <img src="docs/images/people.webp" alt="Люди: участники, роли и их записи" width="100%"><br>Люди |
| <img src="docs/images/dictionary.webp" alt="Словарь с панелью фич" width="100%"><br>Словарь и фичи | <img src="docs/images/assistant.webp" alt="Ассистент: ответ со ссылками на моменты записей" width="100%"><br>Ассистент |
| <img src="docs/images/studio.webp" alt="Студия записи" width="100%"><br>Студия записи | <img src="docs/images/settings.webp" alt="Настройки: локальные модели анализа" width="100%"><br>Настройки |

На снимках — демонстрационные данные с вымышленными участниками и встречами.

</details>

### Возможности

- **Распознавание речи**: [faster-whisper](https://github.com/SYSTRAN/faster-whisper) и Silero VAD. Модели `large-v3-turbo`, `large-v3`, а также GigaAM v4 и Parakeet TDT v3 на ONNX Runtime; записи на нескольких языках распознаются пофразово. Точность вычислений (`float16`, `int8_float16`, `int8`) подбирается под объём видеопамяти, при необходимости работа переходит на CPU.
- **Модель под язык:** для русской речи можно выбрать отдельную модель (GigaAM), для остальных языков работает основная; если язык не указан, его определяет первая минута записи.
- **Несколько моделей — один текст.** Расшифровка каждой модели хранится отдельно, список над текстом переключает между ними. «Свести версии» собирает из них один текст: где модели согласны — их слово, места, которые они услышали по-разному, выбирает модель анализа (только из вариантов). Такие места остаются подчёркнутыми, щелчок показывает вариант каждой модели.
- **Разделение по спикерам**: кластеризация голосовых эмбеддингов SpeechBrain ECAPA-TDNN, без токенов. По желанию («Настройки → Распознавание») — **NVIDIA Nemotron 3 Diarization**: размечает, кто когда говорит, по всей записи сразу, до 8 участников; скачивается по запросу, на тестовых совещаниях путала людей примерно втрое реже. Точность снижается при перебиваниях, очень коротких репликах и похожих голосах, поэтому результат стоит проверять и при необходимости поправлять спикеров вручную.
- **Очистка звука перед распознаванием** (по желанию): фильтры FFmpeg для шумоподавления, удаления щелчков и выравнивания громкости. В плеере также есть простой голосовой фильтр.
- **Удаление слов-паразитов** («э-э», «ммм», «uh», «um»…). Исходный текст сохраняется, его можно вернуть.
- **Локальные саммари и ответы на вопросы** через Ollama (по умолчанию Gemma 4 E4B на видеокартах от 8 ГБ, Gemma 4 E2B на меньших и без видеокарты). Языковые модели могут ошибаться, поэтому считайте саммари черновиком, а не источником истины. Длинные записи обрабатываются по частям.
- **Редактор расшифровки и плеер**: клик по слову перематывает к нему, реплики можно править и склеивать, спикеров — переименовывать; есть звуковая дорожка и выбор скорости.
- **Запись** с микрофона, системного звука или обоих источников, с пресетами для запуска в один клик. Системный звук захватывается напрямую (WASAPI loopback), без запроса на показ экрана.
- **Разделы на панели слева**: **Сегодня** (календарь по дням, неделям или месяцам с карточками дня), **Обзор** (плитки статистики с динамикой и диаграммы за период), **Записи** (таблица, карточки или папки, с «Колонками», поиском по текстам и панелью выделения), **Задачи** (таблица, карточки или календарь), **Люди**, **Словарь** и **Ассистент** (Ctrl+1…6); внизу «Настройки» и «Выход». Кнопки «Назад» и «Вперёд» работают как в браузере (Alt+← / Alt+→).
- **Полоса встречи сверху**: что происходит сейчас (свободное время, встреча через N минут, идёт запись, ожидает расшифровки, итоги готовы) с кнопкой для этого момента, «＋ Импорт ▾» и «● Запись ▾»; очередь обработки показывается там же одним элементом с прогрессом.
- **Запись**: расшифровка в виде чата или текста; анализ карточками (кратко, решения, задачи, темы) со ссылками ▶ на моменты; участники; сведения с «Расшифровать заново» и «Пересоздать анализ»; плеер внизу, который сворачивается в одну строку.
- **Студия записи**: микрофон, системный звук или оба источника, живые субтитры с переводом в реальном времени (по умолчанию выключены), мои заметки и отметки во время встречи, ближайшие встречи из календаря; можно развернуть на всё окно. Время записи на красной кнопке открывает студию.
- **Ассистент**: вопросы к одной записи, к папке или ко всей медиатеке; в ответе — ссылки ▶ на использованные моменты. Общие вопросы модель отвечает из своих знаний и помечает это. Ассистент помнит три последних вопроса разговора; разговоры хранятся на этом компьютере.
- **Фичи**: темы и проекты (с ключевыми словами и терминами), по которым группируются записи, задачи и «Обзор»; управляются в панели, которая открывается из «Обзора», «Записей», чипа фичи у записи или «Словаря».
- **Живые субтитры** во время записи, по желанию — сразу с переводом.
- **Главы** с заголовками для длинных записей и **вопросы к папке или ко всей медиатеке**: небольшая папка читается целиком, большая — через поиск; в ответе есть ссылки на моменты записей.
- **Папки в медиатеке**: записи из программы попадают в «Из студии», импортированные файлы — в «Импортированные»; можно создавать вложенные папки и раскладывать записи перетаскиванием. У видео есть превью, а на вкладке **«Сведения»** видно, где лежит файл, его формат, даты и состояние обработки.
- **Названия по содержанию**: запись с безликим названием («Запись 14-05», «zoom_0») после обработки получает название по тексту.
- **Профили голосов**: стоит один раз назвать участника по имени, и в новых записях его голос узнаётся автоматически (хранится только в локальной базе).
- **Значок в трее** показывает, чем занято приложение, и запускает или останавливает запись из меню. «Выход» внизу панели разделов сворачивает программу в трей или закрывает её полностью (Ctrl+Q). Уведомления, меню значка и напоминания о встречах следуют языку интерфейса.
- **Автообновление** из GitHub Releases: новая версия скачивается в фоне и ставится при закрытии программы (или вручную, если это отключить); архив сверяется с контрольными суммами релиза, ваши данные, модели и настройки не затрагиваются.
- **Поиск** по всем записям.
- **Память и нагрузка**: CPU, RAM и видеопамять в строке состояния; щелчок показывает модели в памяти, у каждой — «Выгрузить». Модели выгружаются через заданное время простоя (Настройки → Общие). «Не мешать на встречах» откладывает расшифровку и загрузку моделей, пока идёт встреча.
- **Папка для записей** на ваш выбор (Настройки → Запись); импортированные копии и файлы, добавленные по пути, хранятся отдельно.
- **Удобство**: файлы можно перетащить в окно, есть горячие клавиши (список — по клавише `?`) и вид плеера «Субтитры» с текущей фразой под видео.
- **Словарь** имён, проектов и терминов с вариантами распознавания и группами: передаётся распознаванию речи и используется для исправления текста.
- **Мои программы** (по умолчанию выключено): как рабочее время распределяется между программами. Сохраняется только название программы (без заголовков окон, нажатий клавиш и снимков экрана), данные не покидают компьютер.
- **Оформление**: единый тёмный вид всех окон и меню, цвет акцента на выбор (Настройки → Общие).
- **Экспорт** в Word (`.docx`), Markdown, текст, субтитры SRT, JSON и видео с субтитрами — всё в одном меню. Если нужного перевода или дубляжа ещё нет, он сначала выполняется, а файл затем сам сохраняется в папку экспорта.
- **Obsidian**: заметка на каждую встречу (свойства, резюме, обзор, задачи чек-листом, расшифровка) с именем `{дата} {название}` — вручную или автоматически после обработки (Настройки → Экспорт).
- **Перевод и дубляж (по желанию)**: готовая запись переводится через Ollama и озвучивается клонами голосов участников поверх исходного фона. Подробнее — в разделе [Перевод и дубляж](#дубляж).
- **Сравнение моделей** («Настройки → Эксперименты → Сравнение моделей»): каждая скачанная модель распознавания расшифровывает фрагмент исправленной вами записи — видно долю ошибок (WER), скорость и память; языковые модели пишут один и тот же протокол — видно, сколько пунктов не подтверждает расшифровка.
- **Проверенные саммари**: у каждого пункта обзора есть время, откуда он взят, а пункты, которых нет в расшифровке, помечены `[?]`. **Мои заметки** во время встречи учитываются в каждом саммари; свои шаблоны саммари.
- **Обещания между встречами**: кто, что, кому и к какому сроку пообещал — собирается после саммари, показывается перед следующей встречей серии, выгружается в Obsidian, Todoist (CSV) или Markdown; черновик письма по итогам.
- **Календарь** (файл или ссылка `.ics`, только чтение): запись во время встречи получает её название и участников; в Студии видны ближайшие встречи со справкой.
- **Диктовка в любую программу**: `Ctrl+Alt+D` записывает микрофон и печатает текст там, где стоит курсор. `Ctrl+Alt+T` делает то же с переводом: говорите по-русски, а вставляется английский текст (или другой язык из «Настройки → Запись»). Переводит локальная модель Ollama.
- **Импорт по ссылке** (YouTube и другие сайты, через yt-dlp, который ставится при первом использовании); экспорт **с очисткой шума**; **приватность**: удаление звука после расшифровки или через N дней.
- **Перевод текста**: машинный перевод расшифровки локальной моделью Ollama — под оригиналом или вместо него, экспорт переведённых и двуязычных файлов, субтитры для видео. Подробнее — в разделе [Перевод текста](#перевод-текста).

### Требования

- Windows 10/11 (64-bit)
- [FFmpeg](https://ffmpeg.org): в `PATH` (например, `winget install Gyan.FFmpeg`) или, если его нет, скачивается программой при первом запуске (закреплённая сборка с проверкой SHA-256; также **Настройки → Скачать FFmpeg**)
- Желательна видеокарта NVIDIA с CUDA и свежим драйвером; на процессоре работает, но заметно медленнее
- Интернет при первом запуске: в это время устанавливается окружение Python
- Место на диске: около 7 ГБ под окружение Python (`.venv`, в основном PyTorch с CUDA), примерно 0,5–3 ГБ на модель Whisper и ещё место под модели Ollama, если нужны саммари

### Как начать

**Вариант А — установщик.** Скачайте `Verbaliox-Installer-vX.Y.Z.exe` со страницы [Releases](https://github.com/pravken/Verbaliox/releases) и запустите: программа ставится для вашего пользователя (без прав администратора) в `%LOCALAPPDATA%\Programs\Verbaliox`, появляется в меню «Пуск» и в «Установленных приложениях» (при удалении спросит, стирать ли записи и модели) и сразу запускается. Собирается [Inno Setup](https://jrsoftware.org/isinfo.php) из [`installer/verbaliox.iss`](installer/verbaliox.iss).

**Вариант А2 — портативный архив.** Скачайте `Verbaliox-vX.Y.Z.zip` со страницы [Releases](https://github.com/pravken/Verbaliox/releases), сверьте его с `SHA256SUMS.txt`, распакуйте и запустите `Verbaliox.exe`. Лаунчер собирается из [`build_exe.py`](build_exe.py) в [workflow релиза](.github/workflows/release.yml).

Распакуйте архив в обычную папку с правом записи, например `D:\Verbaliox`, а не в `Program Files`: рядом с программой создаются `.venv` и `models`. Одного `.exe` недостаточно, это лишь лаунчер для файлов программы из архива. При первом запуске лаунчер открывает окно установки: в нём перечислено, что нужно программе и для чего каждая часть (среда программы, FFmpeg, проверка драйвера NVIDIA, Ollama — если нужен ИИ-анализ на компьютере), и всё ставится по кнопке **Установить**, с прогрессом и журналом вместо консоли. CUDA отдельно ставить не нужно: она входит в среду программы, нужен только драйвер NVIDIA. Скачивается несколько гигабайт, обычно это занимает 10–20 минут, в зависимости от скорости интернета. Следующие запуски занимают секунды, а новые версии устанавливаются из **Настройки → Общие**.

`Verbaliox.exe` не подписан цифровой подписью. При первом запуске SmartScreen может показать «Система Windows защитила ваш компьютер»: нажмите **Подробнее → Выполнить в любом случае** (перед этим сверьте файл с `SHA256SUMS.txt`). Если Windows блокирует скрипты распакованной папки, перед распаковкой откройте свойства скачанного `.zip` и отметьте **Разблокировать**. Путь к папке лучше держать коротким (не длиннее ~150 символов, например `D:\Verbaliox`): у некоторых библиотек CUDA и файлов моделей длинные имена, а Windows не принимает пути длиннее 260 символов, если не включены длинные пути.

**Вариант Б — из исходников.**

```bash
git clone https://github.com/pravken/Verbaliox.git
cd Verbaliox
start.bat
```

Окно установки запускает `setup.bat`: он создаёт виртуальное окружение Python (`.venv`) и ставит точные версии пакетов из `requirements.txt` (lock-файл с хешами SHA-256, собирается из `requirements.in`); его можно запустить и вручную. Затем программа открывает приветствие с готовыми наборами моделей распознавания и выбором ИИ-анализа. Чтобы собрать лаунчер самостоятельно, выполните `python build_exe.py`; он использует компилятор C# из комплекта .NET Framework.

В папке, склонированной через git, приложение сообщает о новых версиях, но само их не устанавливает: запустите `update.bat` (или `update.bat <ветка>`, чтобы перейти на другую ветку). Он откладывает изменённые в папке файлы через `git stash`, обновляет ветку и ставит пакеты, если изменился `requirements.txt`.

**«Это приложение частично заблокировано» (интеллектуальное управление приложениями).** В Windows 11 с включённым Smart App Control блокируются файлы программ без цифровой подписи, а у библиотек Python её часто нет. `setup.bat` это замечает и собирает окружение на подписанном Python с python.org (при необходимости ставит Python 3.11 через winget), но отдельные файлы библиотек всё равно могут блокироваться. Если приложение не запускается или какая-то функция не работает, выключите эту защиту: **Безопасность Windows → Управление приложениями/браузером → Параметры интеллектуального управления приложениями → Выкл.** (обратно её включить можно только переустановкой Windows; Defender продолжает защищать компьютер). Окружение, созданное старым `setup.bat`, использует неподписанный Python: удалите папку `.venv` и снова запустите `setup.bat`.

<a name="дубляж"></a>
<a name="перевод-текста"></a>
### Перевод текста

Кнопка **Перевод** в шапке записи переводит каждую реплику выбранной моделью Ollama на этом компьютере (текст никуда
не отправляется). Работает как задача в очереди обработки, с прогрессом, оценкой времени и кнопкой **Отменить**;
переведённое до отмены сохраняется.

- **Просмотр:** в панели над текстом появляется переключатель **Оригинал / Перевод / Оба**. Подсветка при воспроизведении
  и перемотка по клику работают и в переводе — на уровне реплики (у перевода нет таймкодов отдельных слов).
- **Правки:** реплика, изменённая или объединённая после перевода, помечается как *устаревшая* и показывает старый
  перевод, пока вы не нажмёте **Обновить** в окне «Перевод» — тогда переводятся только изменённые и новые реплики.
- **Экспорт:** переведённые Word, Markdown, текст и SRT, а также двуязычные Word и SRT — в меню **Экспорт**.
- **Субтитры для видео** (в окне «Перевод»): отдельный `.srt`; копия видео с отключаемой дорожкой субтитров (потоки
  копируются, занимает секунды; `mov_text` в MP4, SRT в MKV, с меткой языка); или копия с субтитрами, вшитыми в изображение
  (перекодирование libx264, задача в очереди). Файлы сохраняются в подпапку `exports` папки данных или туда, куда вы
  укажете; исходный файл никогда не изменяется.
- **Ограничения:** качество зависит от модели — имена и термины стоит проверить; реплики переводятся пачками по 10,
  контекстом служат только они; длинные реплики делятся на несколько субтитров, время делится пропорционально длине
  текста, поэтому тайминг внутри реплики приблизительный; вшивание перекодирует всё видео, а звук копирует как есть
  (если кодек звука не подходит для MP4, задача завершится ошибкой).

### Перевод и дубляж

Кнопка **Дубляж** в шапке записи переводит каждую фразу локальной моделью Ollama, озвучивает её голосом участника
через [VoxCPM2](https://github.com/OpenBMB/VoxCPM) (OpenBMB; здесь 23 языка, в том числе русский и английский),
сохраняет музыку и фон, отделённые [Demucs](https://github.com/adefossez/demucs), подгоняет фразы под исходный тайминг
и записывает новый файл в подпапку `dubs` папки данных (`%LOCALAPPDATA%\Verbaliox\dubs`). Работает как обычная задача в очереди обработки, с прогрессом и кнопкой
**Отменить**.

- **Установка один раз:** нажмите **Установить** в окне «Дубляж» (или запустите `setup_dub.bat`). Создаётся отдельное окружение `.venv-dub` (~6 ГБ пакетов);
  ещё ~5 ГБ весов моделей скачиваются в `models\dub\` при первом дубляже. Отдельное окружение держит библиотеки
  модели голоса отдельно от основного приложения.
- **Требования:** видеокарта NVIDIA, ~7 ГБ свободной видеопамяти под синтез (замеренный пик 5,7–6,4 ГБ) плюс память под
  модель Ollama на этапе перевода (перед синтезом LLM выгружается). Для качества перевода рекомендуется модель 7B+.
- **Скорость (RTX 3090):** VoxCPM2 озвучивает секунду речи примерно за 1,45 с (bench-report/tts-candidates.md);
  ориентир — 2–2,5 минуты обработки на минуту речи. Подробности в [docs/dubbing.md](docs/dubbing.md).
- **Согласие и маркировка:** приложение просит подтвердить, что участники согласны на клонирование голоса.
  Итоговые файлы помечены: `.AI-dub.<язык>.` в имени, пометка «AI-generated dub» в метаданных, название аудиодорожки
  «AI dub … synthetic cloned voice» и неслышимый водяной знак Perth на каждой фразе. Оригинальный звук сохраняется второй
  дорожкой, перевод — рядом в `.srt`.
- **Ограничения:** нет синхронизации губ; фразы ускоряются (до 1,6×) или обрезаются под тайминг; остаётся акцент
  исходного языка; перебивания и ошибки диаризации переходят в дубляж; перевод может быть неточным, особенно на
  маленьких моделях.
- **Лицензии окружения дубляжа:** всё в нём бесплатно и для коммерческого использования. Числа читаются словами
  через [num2words](https://github.com/savoirfairelinux/num2words) (**LGPL-2.1**): он работает только в отдельном
  процессе дубляжа и скачивается установщиком, в поставку Verbaliox не входит.

<a name="сеть"></a>
### Сетевые подключения

Телеметрии в Verbaliox нет. В интернет приложение обращается только в этих случаях:

| Когда | Куда |
| :--- | :--- |
| Первичная установка (окно установки, `setup.bat`) | PyPI и download.pytorch.org (пакеты Python); если нет `uv` — winget (пакет `astral-sh.uv`), а если он не помог — github.com (закреплённый архив релиза `uv` из `astral-sh/uv`, проверка SHA-256); Python 3.11: uv скачивает его с github.com (релизы `astral-sh/python-build-standalone`), а если uv не подходит или включено Smart App Control — winget ставит его с python.org (пакет `Python.Python.3.11`); winget для Ollama, если она отмечена |
| Вы скачиваете модель распознавания (Whisper, GigaAM, Parakeet вместе с Silero VAD) или модель спикеров | Hugging Face (`huggingface.co`); для GigaAM и Parakeet в первый раз ещё PyPI (`onnx-asr`, проверяется по хешу) |
| Первый запуск версии 0.9.16 или новее со скачанной GigaAM v3, один раз | Hugging Face: GigaAM v4 вместо неё (около 1,4 ГБ, `istupakov/gigaam-v4-onnx` на закреплённом коммите), в фоне; GigaAM v3 удаляется. PyPI: `onnx-asr` 0.13 (проверяется по хешу), если обновление его не принесло |
| Запуск приложения с видеокартой NVIDIA, один раз («Настройки → Распознавание», «GigaAM и Parakeet на видеокарте»; включено по умолчанию) | PyPI: сборка ONNX Runtime для видеокарты (`onnxruntime-gpu`, около 300 МБ, проверяется по хешу) |
| Вы импортируете запись по ссылке | Сайт ссылки, а в первый раз — PyPI (yt-dlp) |
| Вы указали ссылку на календарь («Настройки → Запись → Календарь») | Эта ссылка, не чаще раза в 15 минут, чтобы прочитать календарь; за час до встречи — не чаще раза в 5 минут, чтобы вовремя увидеть перенос или отмену |
| Вы скачиваете модель Ollama | Реестр моделей Ollama, через вашу локальную Ollama |
| Вы скачиваете модель перевода живых субтитров (Hy-MT3) | huggingface.co (`hf.co/tencent/Hy-MT3-*-GGUF`), через вашу локальную Ollama |
| Вы подтверждаете установку Ollama | winget (пакет `Ollama.Ollama`) |
| Вы устанавливаете окружение дубляжа (по желанию) | PyPI и download.pytorch.org |
| Первый запуск дубляжа | Hugging Face (веса VoxCPM2 и Demucs) |
| Первый запуск без FFmpeg в `PATH` (или **Скачать FFmpeg** в настройках) | github.com (релиз `9.0.2` репозитория `GyanD/codexffmpeg`) |
| **Скачать фильтр** в Настройки → Запись (по желанию) | github.com (релиз `v0.5.6` репозитория `Rikorose/DeepFilterNet`, проверка SHA-256) |
| Запуск приложения, не чаще раза в 6 часов (отключается в «Настройки → Общие») | api.github.com: номер последней версии Verbaliox, без каких-либо данных о вас или компьютере; если api.github.com не отвечает (лимит запросов) — github.com (`releases.atom`, список релизов, и `SHA256SUMS.txt` релиза) и raw.githubusercontent.com (`CHANGELOG.md` этого релиза) |
| Найдена новая версия и включено автоматическое обновление («Настройки → Общие → Обновления», включено по умолчанию) | github.com: архив релиза и `SHA256SUMS.txt` скачиваются в фоне; обновление ставится по кнопке **Перезапустить** или при закрытии программы |
| Вы нажимаете **Установить** для обновления | github.com: архив релиза и `SHA256SUMS.txt`; PyPI и download.pytorch.org, если новой версии нужны другие пакеты Python. Контрольная сумма подтверждает, что архив дошёл целым и неизменным. Когда настроен ключ автора, `SHA256SUMS.txt` ещё и подписан (`SHA256SUMS.txt.minisig`, формат minisign), и программа ставит только релизы с этой подписью ([docs/release-signing.md](docs/release-signing.md)) |

Интерфейс, шрифты и скрипты загружаются локально. Встроенный сервер слушает только `127.0.0.1`. При каждом запуске создаётся случайный токен сессии, поэтому другие сайты, открытые в браузере, не могут читать данные приложения или управлять им.

### Где хранятся данные

Записи, извлечённый звук, база и экспорт лежат в `%LOCALAPPDATA%\Verbaliox` (путь виден в настройках). Другую папку можно задать переменной окружения `VERBALIOX_DATA_DIR`. Модели распознавания остаются в папке программы `models` (переопределяется `VERBALIOX_MODELS_DIR`). Раньше данные хранились в папке программы `data`; при первом запуске она переносится автоматически (копирование, проверка, затем удаление; на старом месте остаётся `MOVED.txt`). Файлы, добавленные по пути на диске, не переносятся.

### Удаление программы

`uninstall.bat` в папке программы (или «Удалить Verbaliox полностью» в меню «Пуск» установленной копии) удаляет программу и всё, что она создала. Подходит и для переносной папки, и для установленной копии:
- папку программы со средами Python и моделями;
- папку данных (записи, сохранённые программой, расшифровки, настройки, журналы) и папки старого названия VerbaScribe;
- автозапуск с Windows, запись установщика в «Установленных приложениях», ярлыки, `OLLAMA_MODELS`, если она указывает на модели программы, временные файлы.

Сначала он закрывает программу и спрашивает подтверждение. Про Ollama, uv и Python 3.11, которые могла поставить настройка, спрашивает отдельно: ими могут пользоваться другие программы. Не удаляются папка записей, выбранная в настройках вне папки данных, файлы, импортированные без копирования, экспорт и заметки Obsidian. `uninstall.bat -KeepData` оставляет записи и настройки; `-Yes` ничего не спрашивает (и не трогает общие инструменты).

### Лицензии

Код Verbaliox распространяется по [лицензии MIT](LICENSE). У моделей и библиотек свои лицензии; перед коммерческим использованием проверьте их самостоятельно (таблица выше, в английском разделе). Не все размеры Qwen 2.5 выпущены под Apache 2.0: у моделей 3B и 72B другая лицензия. Под Apache 2.0 только Gemma 4: у прежних версий Gemma (Gemma 3 и старше) собственные условия Google. В необязательном окружении дубляжа есть библиотеки под LGPL: num2words (LGPL 2.1, числа словами), lameenc (LGPL 3.0, кодирование MP3 для Demucs) и soxr (LGPL 2.1, передискретизация для librosa), см. [Перевод и дубляж](#дубляж). Библиотека soundfile (BSD-3) в сборке для Windows содержит libsndfile (LGPL 2.1) отдельной DLL. Библиотеки под LGPL подключаются динамически и не изменяются. Если скачиваете через Ollama другие модели, проверьте и их условия.

### Поддержать проект

Verbaliox бесплатна. Если она экономит вам время, можно поддержать разработку на [Ko-fi](https://ko-fi.com/pravken).

### Разработка

Тесты: `.venv\Scripts\python.exe -m unittest discover -s tests -t .`

Фронтенд-библиотеки (Tailwind CSS, marked, DOMPurify, шрифты) закреплены по версиям в `package.json`, а их собранные копии лежат в `static/vendor/`. Интерфейс: `static/index.html` (разметка), `static/js/*.js` (логика, по частям, которые загружаются по порядку: core, menus, settings, library, workspace, player, studio, video, app), `static/i18n.js` (строки на русском и английском), `static/styles.css`. Node.js нужен, только если вы меняете классы Tailwind в `index.html` или `static/js`. После этого пересоберите библиотеки командами `npm install` и `npm run vendor`.
