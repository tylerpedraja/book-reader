# Desktop audiobooks

Your always-on computer makes a book's whole audiobook with a local voice (Qwen3-TTS) and a local
director (Qwen3 14B through llama.cpp), free. The phone streams each paragraph as it's made.

## What it needs (in `%USERPROFILE%\book-reader-local`)
- `llama\llama-server.exe`: a llama.cpp Windows Vulkan build
- `models\llm\Qwen3-14B-Q4_K_M.gguf`
- `models\Qwen3-TTS-12Hz-1.7B-VoiceDesign` and `models\wavlm-base-plus-sv` (Hugging Face)
- `tts-venv`: Python 3.10 with ROCm torch for the GPU, `qwen-tts` (installed without its torch), librosa, soundfile
- `ffmpeg` on PATH; Node 24+

Paths and the narrator's voice are in `config.json`, written on first run with a random `token`
(the "Desktop code" for the phone's Settings). Nothing machine-specific is kept in this repository.

## Run
```powershell
node desktop\server.ts
```
It listens on 127.0.0.1:8790 only. To reach it from the phone, install Tailscale on the desktop
and the iPhone (same account), then on the desktop:
```powershell
tailscale serve --bg 8790
```
Put the `https://….ts.net` address it prints into Settings → Desktop audiobooks, with the code.

## How it works
The phone sends the book's paragraphs (as it cuts them for reading aloud) and where you are. The
desktop directs about an hour of reading at a time (who speaks, mood, a fixed voice description
per character, cast once and kept), then voices it. Each character's first line makes a reference
of their voice; lines that drift too far from it are made again, so a character sounds the same all
book. One finished file per paragraph, AAC, with the pause before it built in.
