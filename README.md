# Local Cartoon Maker for macOS

An offline-first Electron desktop app that turns a story idea into a
10-frame, approximately 15-second cartoon. Ollama writes and revises a strictly
sequential storyboard, Draw Things generates one 1024×1024 image per frame,
and an optional local ComfyUI image-to-video
workflow animates each image. A local neural TTS API creates dialogue audio;
macOS `say` is used only as a fallback if neural TTS is unavailable. Bundled
FFmpeg matches video length to dialogue and assembles the MP4. If ComfyUI is
unavailable or a video workflow fails, the app falls back to its animated
pan-and-zoom still renderer.

The running app does not use a cloud API or require internet access. Ollama and
Draw Things must already be installed, have their models downloaded, and be
running locally. The app talks to Ollama at `127.0.0.1:11434`, Draw Things at
`127.0.0.1:7860`, optional ComfyUI at `127.0.0.1:8188`, and neural TTS at
`127.0.0.1:8000`.

## Project files

- `main.js` — Electron main process, strict 10-frame Ollama orchestration,
  local image/voice generation, FFmpeg rendering, progress events, and Save As
  dialog.
- `preload.cjs` — restricted `contextBridge` API between the renderer and main.
  It uses CommonJS because Electron's sandboxed preload scripts have the most
  reliable support in `.cjs`; the main process and renderer use ES modules.
- `renderer.js` and `index.html` — dark-mode UI, story preview/refinement,
  progress indicator, video player, and export button.

## Prepare local services

### Ollama

Install Ollama, start its local service, and download the configured model:

```sh
ollama pull llama3
```

The app expects `http://127.0.0.1:11434/api/generate`.

### Draw Things

In Draw Things, load an SDXL Base model and enable its SD-compatible HTTP API.
The app expects:

```text
http://127.0.0.1:7860/sdapi/v1/txt2img
```

The app sends only `prompt`, `seed`, `width`, `height`, and `steps` to Draw
Things, using 1024×1024 and 20 steps. The prompt is the scene's `visual_prompt`.
A single random seed is generated for each cartoon and reused for all ten
Draw Things image requests (and passed into the ComfyUI workflow when it uses
`{{SEED}}`). Draw Things must be running locally and have the SDXL model loaded
when you render. Set `DRAW_THINGS_TXT2IMG_URL` if your local compatibility layer
uses a different loopback URL. A shared seed can help consistency, but changing
prompts can still alter character details.

### Optional: ComfyUI image-to-video

Install ComfyUI and a local image-to-video model/workflow (for example SVD or
AnimateDiff). Launch it with its local API enabled, usually at
`http://127.0.0.1:8188`. The app uses ComfyUI's `/upload/image`, `/prompt`,
`/history/{prompt_id}`, and `/view` endpoints. It does not assume A1111 or Forge
exposes a standard video-generation route.

Export a workflow in **API format** from ComfyUI and save it as
`comfyui-i2v-api-workflow.json` in Electron's user data directory (typically
`~/Library/Application Support/local-cartoon-maker/`). In the workflow:

1. Use a `Load Image` node for the input frame and set its `image` value to the
   exact string `{{IMAGE}}`.
2. Optionally put `{{PROMPT}}` and `{{NEGATIVE_PROMPT}}` into positive and
   negative text-encoder nodes.
3. Optionally use `{{WIDTH}}`, `{{HEIGHT}}`, `{{FRAMES}}`, `{{FPS}}`, and
   `{{SEED}}` as values in compatible model or sampler nodes. Defaults are
   1024×576, 96 frames, 24 fps, and the per-cartoon locked seed (four seconds
   nominal duration).
4. Include a video save/output node that writes a video artifact. The app polls
   the queued job and downloads an MP4/MOV, WebM, MKV, or GIF result.

Node schemas differ between SVD, AnimateDiff, and custom nodes; use only
placeholders supported by the workflow you installed. The workflow must accept
the uploaded image and produce a video output. If the workflow is missing, the
server is offline, or generation fails, rendering continues with pan-and-zoom
fallback and displays a warning.

### Local neural voice (Kokoro API)

`npm start` launches the local Node.js Kokoro TTS server and waits for the model
to finish loading before it opens Electron. The app sends JSON to
`http://127.0.0.1:8000/v1/audio/speech`:

```json
{
  "input": "Dialogue for this scene",
  "voice": "af_bella"
}
```

The endpoint should return raw WAV bytes with `Content-Type: audio/wav`.
Configure its loopback URL and Kokoro voice ID before launching if needed:

```sh
TTS_API_URL=http://127.0.0.1:8000/v1/audio/speech \
TTS_VOICE=af_bella \
npm run start
```

The default voice is `af_bella`. The app reads the WAV response as an
`ArrayBuffer`, writes it to a temporary `.wav` file, validates its RIFF/WAVE
header, then passes that exact path to FFmpeg. If the local TTS API is unreachable, times out, returns an
error, or produces an invalid WAV, the app reports **“Local TTS server offline,
using system voice fallback”** and synthesizes that scene with macOS
`/usr/bin/say` (`Samantha`). If that fallback also fails, the render reports
both errors.

## Run in development

Install Node.js and npm once, then from this project directory:

```sh
npm install
npm run start
```

Dependency installation downloads Electron and the FFmpeg binary if they are
not already cached. After installation, `npm run start` and the app's render
pipeline work locally without internet access.

## Build a standalone Apple Silicon app

On an Apple Silicon Mac, with dependencies installed:

```sh
npm run build:mac
```

The build creates a macOS `.app` and distributable `.dmg`/`.zip` under `dist/`.
The application packages an arm64 FFmpeg binary, so users do not need to
install FFmpeg or Node.js to run the packaged app. Ollama and Draw Things remain
separate local applications and must already be installed with their models;
they are not bundled. Packaging/signing and notarization are not configured,
so macOS may show the usual Gatekeeper warning for an unsigned local build.

The build itself requires dependencies to be available locally (npm cache or
`node_modules`). Once built, generation is offline and does not fetch models,
software, or services.

## Render and save

1. Start Ollama and Draw Things locally.
2. From the project folder, run `npm start`. The launcher starts
   `js_server.js`, waits until the Kokoro model reports that it has loaded,
   then opens Electron. Closing Electron also stops the local TTS process.
3. Enter a story idea.
4. Choose **Generate Preview**, then review the 10 chronological frames,
   character anchor, visual prompts, and short dialogue lines.
5. Enter feedback and choose **Update** as needed.
6. Choose **Render Cartoon**. All ten frames use Draw Things txt2img with the
   minimal supported payload and the same locked seed. Each frame then gets an
   optional ComfyUI motion clip and a neural voice track (or the visible system
   voice fallback). Temporary images, audio, clips, and the concat instruction
   file stay in a private temporary workspace. FFmpeg concatenates the scene
   segments into one 15-second MP4, padding the tail when needed or trimming
   excess duration. Only `final_cartoon.mp4` is retained in the user's Movies
   folder under `Local Cartoon Maker`; the player loads it automatically when
   assembly completes.
6. Play the result in the built-in video player or choose **Download / Save
   As…** to export it to another location.

Generated work files are removed from the OS temporary directory after
rendering. The next successful render replaces the previous
`final_cartoon.mp4`.

## Adjust local defaults

The model, voice, seed, endpoints, and output resolution are constants near the
top of `main.js`. Set `COMFYUI_URL` or `COMFYUI_WORKFLOW_PATH` to override the
local ComfyUI service or workflow file location. Configure neural speech with
`TTS_API_URL` and `TTS_VOICE`. The SDXL payload is
deliberately fixed at 1024×1024. Keep Ollama, Draw Things, ComfyUI, and the TTS
server bound to localhost; the app accepts only loopback HTTP URLs for ComfyUI
and neural TTS.

> A fixed seed and shared screenplay prompts encourage character consistency,
> but txt2img does not guarantee identical details across frames. Actual
> generated motion requires a compatible ComfyUI image-to-video workflow and
> locally installed model.
