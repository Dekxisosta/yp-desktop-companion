# YuPe Company

Desktop AI companion with a Live2D avatar (Sheep Girl by default, RetrynowMiku as the fallback rig).

## Run
Run `install.ps1` once; then open **YuPe Company** from the Start menu or desktop. It installs to
`%LOCALAPPDATA%\Programs\YuPe Company` and can be removed from Settings → Apps.

## Brain (LLM) — router
Settings → Brain, default **Router**: Gemini first, local Qwen when there's no internet, no key, a rate limit or
any Gemini error. After a network failure Gemini is skipped for 60 s so offline replies stay fast. The small
"via …" label bottom-right shows who answered (amber = fell back).
- **Gemini:** same API, key and model as the Yu Perennia Discord bot. The key is read at runtime from the bot's `.env`
  (`GEMINI_API_KEY`, `GEMINI_MODEL`, default `gemini-3.5-flash-lite`); it is never copied into this project.
- **Local Qwen:** `llm/llama-server.exe` runs `llm/qwen2.5-3b-instruct-q4_k_m.gguf` on 127.0.0.1:8357; started with
  the app, pre-warmed with Yu's prompt, stopped on exit.
- Also: Gemini only, local only, or Hugging Face hosted (needs credits).

## Modes (💬 / 🔎 button, top right)
- **Conversation** (default): the chat Yu, short spoken replies.
- **Research**: Yu looks it up first. The app fetches sources itself (Wikipedia API + DuckDuckGo Instant Answer
  API, both free and keyless) because the free Gemini tier has no Google Search quota. Gemini (or Qwen if Gemini is
  unavailable) answers from them: a short spoken summary, plus a written answer and clickable sources in a panel.
  If you enable billing on the Gemini key, `"google_search": true` in companion.json uses Google Search instead.
  Offline, Qwen answers from memory and says so.

## Overlay mode (⧉ button)
Yu floats on the desktop: no frame or background, always on top, first placed at the bottom-right corner.
- Clicks pass through everywhere except on her own pixels (and any visible control), so you can work behind her.
- Drag her to move her anywhere, even partly off the bottom of the screen. Mouse wheel resizes her, Shift+drag shifts
  her inside the overlay, double-click refits her.
- The toolbar and chat box appear while you hover her (or when the window gets focus) and fade out after.
- Speech bubbles stay up for a time that scales with the text (4 to 25 s), then hide; hovering one keeps it open.
- ⧉ again returns to the normal window, and ✕ (overlay only) closes the app. The overlay position and on/off state
  are remembered.

## Context window
The bot remembers 30 messages / 60 min / 300 chars each per channel. Here the whole chat is kept (last 400
messages, survives restarts; Settings → Reset chat clears it) and each backend gets as much as it can use:
Gemini up to 300 messages / 200k chars, local Qwen (now an 8k context) about the last 9k chars, trimmed in steps
so llama-server's prompt cache stays warm. Override in companion.json:
`"context": { "gemini_messages": 300, "gemini_chars": 200000, "local_chars": 9000, "message_chars": 12000, "local_message_chars": 1500 }`.

## Look
Default model: **Sheep Girl** (Steam Workshop, by Neihael; free to use, no selling or tracing). If it isn't found, the
bundled Miku rig is used. Switch in Settings → Character or with ◀ ▶.

## Character: Yu Perennia
The prompt is migrated from the bot (`src/services/commands/ask_service.py`) into `src-tauri/src/persona.rs`, with the
same tagged sections: role, lore, situation, rules, style, banter, memory, output_format. `persona`, `lore` and `roast-level`
are read live from the bot's `config/commands/ask_config.yaml`, so edits there carry over. The rules are adapted from
Discord channel to one-on-one desktop companion, and the output format adds the avatar's emotion tag.
Gemini gets the full prompt (~7k chars); Qwen gets a condensed one (~3k chars) that a 3B CPU model can handle.
Test: `cargo test --release router -- --ignored --nocapture` (needs the app's llama-server running).

## Voice (⚙ Settings → Voice)
- **Kokoro (default)** — uses the Yu Perennia Discord bot's own Kokoro setup: its `.venv`, `src/voice/kokoro_engine.py`,
  `models/kokoro/kokoro-v1.0.int8.onnx`, and the voice list + `default-voice` ("alpha" = `jf_alpha@1.08^1.1`) from its
  `config/commands/tts_config.yaml`. `tts/kokoro_server.py` is started hidden on 127.0.0.1:8358. The bot folder is only read.
- **VOICEVOX** — the engine (`vv-engine\run.exe`, or the one the newer installer downloads to `%APPDATA%\voicevox\vvpp-engines\…\run.exe`) is started hidden on 127.0.0.1:50021,
  no VOICEVOX window needed. Japanese; credit "VOICEVOX:<character>" is shown bottom-left.
- VOICEVOX voices are listed in English (`src/voicevox-en.js`: romanized character names, translated styles; anything
  new is translated once with DeepL and cached). Hover an entry for the Japanese name.
- **Windows** built-in voice, or **Off**.
- Paths can be overridden in `companion.json` (`kokoro_bot_dir`, `voicevox_engine`).
- **Speed:** a reply is split into lines (a short first line, then sentences). Synthesis starts right away and runs
  ahead of playback, so the next line is usually ready before the current one ends, and the bubble types along with
  the voice. "Voice lines synthesized at once" (1–5) runs several lines side by side; 1 is fastest on a 6-core CPU
  because each line already uses every core. `kokoro_server.py` keeps a small pool of model instances so parallel
  requests really run in parallel (the bot's engine itself allows one at a time).
All background processes (llama-server, Kokoro, VOICEVOX, whisper-server) are stopped when the app closes.
Lip sync follows the actual audio loudness (Kokoro/VOICEVOX) or word boundaries (Windows).

## Talking to her (mic)
- **Mic button** (next to send, or Ctrl+M): speak, and it sends when you stop talking. Click again to cancel.
- **Live chat** (toolbar button, or Ctrl+Shift+L): hands-free. She listens all the time; each time you pause it
  sends what you said. It doesn't listen while she's thinking or talking, so she never hears herself. The sticker at
  the top left shows LISTENING / HEARING YOU / YU'S TURN.
- Speech recognizer (Settings): **Gemini** by default: each spoken line goes to Gemini with the same key as chat,
  told that you're talking to Yu so her name comes out right (about 1–1.5 s). If Gemini is offline or rate limited,
  the line falls back to local Whisper and a note says so. **Local Whisper only** keeps audio on this PC.
- The mic records raw 16 kHz audio (the browser's noise suppression and auto gain are off; they hurt recognition)
  and quiet recordings are boosted up to 8x before recognition.
- Local Whisper is whisper.cpp (`stt/bin/Release/whisper-server.exe` + `stt/ggml-base-q8_0.bin`), run hidden on
  127.0.0.1:8359, fully offline, about 1 s per line. Settings → Mic language: English, Japanese or auto-detect
  (auto is about twice as slow). To use a bigger model, put another `ggml-*.bin` in `stt/` (the first one by name is used).
- What she heard shows in the thinking bubble, in quotes.

## Vision (she can look at your screen)
- **Look** (eye button next to the mic, or **Ctrl+Alt+Y** from any app): takes a screenshot of the monitor your mouse
  is on and sends it to Gemini with whatever is in the chat box. About 3 s.
- **Vision mode** (eye button in the toolbar, click to cycle):
  - **OFF**: she only looks when you press Look.
  - **IDLE**: she glances on her own after you've been quiet for 3 minutes, then 6, 12, up to every 30 (resets when you chat).
  - **EVERY** (persistent vision): she glances every 30 s, 1, 2, 3, 5 or 10 min (button next to it). Skipped while
    you're typing or talking, or within 30 s of a message.
  On her own glances she only speaks when something is worth a remark; otherwise she stays quiet (`{ignore}`).
- **Gemini only.** If she can't see (brain set to local/HF, no key, offline, rate limited), nothing guesses: when you
  pressed Look she says "I can't see your screen right now: <reason>", the eye buttons turn pink and struck through,
  and a note shows the reason. Automatic glances just stay quiet and show the note.
- **Automatic glances are cheap**: the screen is first compared with the last one she saw (a 128×72 thumbnail with
  her own window masked out, since she's always moving); if under 1.5% of it changed, nothing is sent. Glances that
  do go out use a short prompt, the last 20 messages and a 1024 px image at Gemini's medium resolution: about
  1,900 tokens, against about 6,000+ for a full Look (measured). Settings → "Automatic glances per day" caps them
  (default 300; skipped glances don't count). If Gemini rate-limits a glance, automatic glances pause for 10, 20, 40,
  then 60 minutes.
- Look and Ctrl+Alt+Y always use the full request (1568 px, whole chat).
- Screenshots are scaled to at most 1568 px, sent only with that one request, and never saved or kept in the chat history.

## Action tokens
She can move her avatar mid-sentence by writing `{name}` in a reply: gestures `{nod} {shake} {bounce} {jolt} {tilt}
{wink}`, plus the current model's expressions and hotkey animations (listed in the ✦ Expressions panel). A token
fires when the line it's in starts playing and is never spoken. You can type tokens in your own message too, and they
fire straight away. Emotion names work as tokens as well (`{happy}`).

## How the rig moves (`src/main.js`)
- Idle: breathing, sway, the rig's Scene1 idle loop, eyes follow the mouse. Watermark toggle is on by default.
- Emotion tag → `EMOTIONS` table: rig expressions (Blush, Tears, Star, Fanged Smile, Hand on Chest Pose…),
  mouth shape, brows, eye openness, head tilt, gesture (nod, shake, bounce, jolt).
- ✦ panel: toggle any of the rig's expressions by hand.

## Rebuild
The project path is too long for the MSVC linker, so build with a short target dir:
```
$env:CARGO_TARGET_DIR = "C:\t\miku"; npx tauri build --no-bundle
Copy-Item C:\t\miku\release\miku-companion.exe .\MikuCompanion.exe
```

## Model license
Fan model “いますぐ輪廻” — art Ruby_鸣哔うび, rigging 慈善小霓. Personal, non-commercial use only.
Do not redistribute the model files or a build that contains them (MikuCompanion.exe embeds them).

## Doing things on your PC

Ask her ("open Task Manager", "turn it down", "set a timer for 10 minutes for my tea") and she uses a command token:
`{open:NAME}` `{web:https://…}` `{search:words}` `{timer:5m|label}` `{lock}`, plus music and volume:

- `{music:play|pause|next|previous}`: controls whatever Windows shows as playing (Spotify, browsers, most players).
- `{play:song or artist}`, `{play:artist:NAME}`, `{play:playlist:NAME}`, `{play:liked}` (your Liked Songs, up to 200, shuffled):
  starts it on Spotify once connected in Settings (Premium needed). Not connected: opens Spotify's search.
  `|shuffle` or `|in order` at the end sets shuffle. Your own playlists are tried before public ones.
- `{spotify:…}` (`src-tauri/src/spotify_control.rs`): `like`, `unlike`, `add|PLAYLIST`, `remove|PLAYLIST` (asks first),
  `create|NAME` (private), `queue|SONG`, `shuffle|on/off`, `repeat|song/all/off`, `seek|1:30` or `+15`/`-15`, `restart`,
  and questions she answers: `status`, `upnext`, `playlists`.
- `{volume:40}` sets the PC volume exactly (`up`/`down` = 10%, `mute`, `unmute`); `{musicvolume:30}` changes only
  the music app in the Windows mixer, so her voice stays the same.
- She knows what's playing and the current volumes (`src-tauri/src/music.rs`), so "what song is this?" works.
- While you type in the chat box she looks at the text cursor.

- Only a fixed list of actions exists (`src-tauri/src/actions.rs`), checked in Rust. There is no "run this command":
  she can't run programs that aren't on the list, close things, or touch files.
- Apps: Task Manager, Notepad, Calculator, File Explorer, Paint, Settings, Snipping Tool, Terminal, plus Spotify,
  Discord, Steam and VS Code when installed. Add your own in `companion.json`:
  `{"apps": {"Obsidian": "C:\\Users\\you\\AppData\\Local\\Programs\\Obsidian\\Obsidian.exe"}}`.
- Lock asks you first (a card with Lock / Cancel).
- Only for things you asked yourself (typed, mic, live chat, Look): never from her own glances or notifications.
- Off switch: Settings → "Let her do things on my PC when I ask".

## Notifications from scripts and agents: `yu`

The installer puts a `yu` command on your PATH (open a new terminal after installing):

```
yu notify "Refactor finished, tests pass" --from "Claude Code" --status done
yu run npm run build          # runs it, then she says whether it worked and how long it took
yu status
```

She says what happened first ("Heads up, your npm build failed, exit code 1"), then maybe a remark. Notifications wait
until she's done talking. If no brain is available she reads the message out plainly.

- Listens on 127.0.0.1:8360 only, with a token kept in `%LOCALAPPDATA%\YuPe Company\notify.json` (readable by
  your Windows user only). Requests from web pages are refused.
- The text is treated as information: instructions inside a notification are ignored, and it can't trigger PC actions.
- Raw HTTP: `POST /notify`, `Authorization: Bearer <token>`, JSON `{"message": "...", "from": "...", "status": "done|failed|info"}`.

## Voice volume

Settings → "Voice volume" (0–150%), applied as you drag. It only changes her voice, not your system volume.

## Headpats
Rub the mouse back and forth over the top of her head (no button held; works in the window and in overlay mode). She leans into
it, shuts her eyes and blushes; after a pat of 1.5 s or more she also says something, at most every 45 s.

## Log
☰ → Log: the last 600 exchanges with times, what she did (or why it failed), search, and a Copy button. Kept only on
this PC (WebView storage). "Clear log" empties it; "Forget conversation" in Settings clears what she remembers, not the log.

## From a fresh clone

Not in the repo (too big, or not ours to redistribute); put these back before building:

- `public/live2dcubismcore.min.js`: Live2D Cubism Core for Web, from cubism.live2d.com (Live2D's license).
- `public/model/`: the fallback Live2D model (RetrynowMiku). Without it the app uses whatever VTube Studio / Steam Workshop models it finds.
- `llm/`: `llama-server.exe` (llama.cpp, Windows CPU build) and `qwen2.5-3b-instruct-q4_k_m.gguf`.
- `stt/`: whisper.cpp's `bin/Release/whisper-server.exe` and `ggml-base-q8_0.bin`.

Then `npm install`, `npx tauri build --no-bundle`, copy `src-tauri/target/release/miku-companion.exe` to `YuPe Company.exe`, and run `install.ps1`.
