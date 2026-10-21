# Local Cartoon Maker for macOS

An offline-first Electron desktop app that turns a story idea into a cartoon.
Ollama writes a continuous master prompt, ten chronological image prompts, and
matching narration lines. If an optional ComfyUI text-to-video workflow is
available, it generates the video directly. If ComfyUI or its workflow is
unavailable, Draw Things generates ten stills and FFmpeg applies smooth
pan-and-zoom motion, matching each clip to its narration before joining them.
macOS `say` is used only as a fallback if neural TTS is unavailable.

The running app does not use a cloud API or require internet access. Ollama and
Draw Things must be installed, have their models downloaded, and be running
locally. ComfyUI is optional. The app talks to Ollama at `127.0.0.1:11434`,
Draw Things at `127.0.0.1:7860`, optional ComfyUI at `127.0.0.1:8188`, and
neural TTS at `127.0.0.1:8000`.

## Project files

- `main.js` — Electron main process, Ollama screenplay orchestration, local
  video/voice generation, FFmpeg muxing, progress events, and Save As dialog.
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

### ComfyUI text-to-video

ComfyUI is optional. If installed, configure a local text-to-video
workflow/model and launch its API, usually at `http://127.0.0.1:8188`. The app
submits one workflow to ComfyUI's `/prompt` queue, polls
`/history/{prompt_id}`, and downloads the generated video using `/view`.
Missing workflow files, offline service, or other generation errors are logged
as warnings and automatically use the Draw Things/FFmpeg fallback.

Export a workflow in **API format** from ComfyUI and save it as
`comfyui-t2v-api-workflow.json` in Electron's user data directory (typically
`~/Library/Application Support/local-cartoon-maker/`). In the workflow:

1. Use a text-to-video graph with no `Load Image` input.
2. Set a positive text-encoder input to the exact string `{{PROMPT}}`.
3. Use the exact placeholders `{{WIDTH}}`, `{{HEIGHT}}`, `{{FRAMES}}`, and
   `{{FPS}}` in the corresponding model/sampler inputs. The app substitutes
   1024×1024, 360 frames, and 24 fps (15 seconds). `{{NEGATIVE_PROMPT}}` and
   `{{SEED}}` are optional placeholders.
4. Include a video save/output node that writes an MP4 artifact. MP4 is
   required because FFmpeg stream-copies the generated video while adding AAC
   narration audio.

Node schemas and supported frame lengths differ between video models and
custom nodes; use a workflow/model capable of producing the requested 360
frames in one continuous generation. Set `COMFYUI_URL` or
`COMFYUI_WORKFLOW_PATH` to override the local service or workflow file location.
If you do not configure ComfyUI, proceed directly to rendering; the app uses
the animated-still fallback.

### Draw Things fallback

For operation without ComfyUI, load an SDXL-compatible model in Draw Things and
enable its SD-compatible HTTP API at `http://127.0.0.1:7860`. The app uses
`/sdapi/v1/txt2img` to generate ten 1024×1024 scene images. Set
`DRAW_THINGS_TXT2IMG_URL` if your local compatibility layer uses another
loopback URL. FFmpeg creates one smooth, narration-timed pan-and-zoom video
clip per image and concatenates all ten into the final MP4.

### Local neural voice (Kokoro API)

`npm start` launches the local Node.js Kokoro TTS server and waits for the model
to finish loading before it opens Electron. The app sends JSON to
`http://127.0.0.1:8000/v1/audio/speech`:

```json
{
  "input": "One chronological narration sentence for the scene.",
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
using system voice fallback”** and synthesizes the narration with macOS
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
install FFmpeg or Node.js to run the packaged app. Ollama, Draw Things, and
optional ComfyUI remain separate local applications and must already be
installed with their models; they are not bundled. Packaging/signing and notarization are not configured,
so macOS may show the usual Gatekeeper warning for an unsigned local build.

The build itself requires dependencies to be available locally (npm cache or
`node_modules`). Once built, generation is offline and does not fetch models,
software, or services.

## Render and save

1. Start Ollama and Draw Things locally. ComfyUI is optional; if you use it,
   ensure the text-to-video workflow is saved in the user data directory.
2. From the project folder, run `npm start`. The launcher starts
   `js_server.js`, waits until the Kokoro model reports that it has loaded,
   then opens Electron. Closing Electron also stops the local TTS process.
3. Enter a story idea.
4. Choose **Generate Preview**, then review the master screenplay prompt,
   ten scene prompts, and chronological narration.
5. Enter feedback and choose **Update** as needed.
6. Choose **Render Cartoon**. The app tries ComfyUI once when configured. If
   unavailable, Draw Things generates ten 1024×1024 scene images, Kokoro
   synthesizes narration for each scene (or uses the visible system voice
   fallback), and FFmpeg creates and joins ten pan-and-zoom clips. In either
   path, only `final_cartoon.mp4` is retained in the user's Movies folder under
   `Local Cartoon Maker`; the player loads it automatically when generation
   completes.
7. Play the result in the built-in video player or choose **Download / Save
   As…** to export it to another location.

Generated work files are removed from the OS temporary directory after
rendering. The next successful render replaces the previous
`final_cartoon.mp4`.

## Adjust local defaults

The model, voice, seed, duration, frame rate, and output resolution are
constants near the top of `main.js`. Set `DRAW_THINGS_TXT2IMG_URL`,
`COMFYUI_URL`, or
`COMFYUI_WORKFLOW_PATH` to override the local ComfyUI service or workflow file
location. Configure neural speech with `TTS_API_URL` and `TTS_VOICE`. Keep
Ollama, Draw Things, ComfyUI, and the TTS server bound to localhost; the app
accepts only loopback HTTP URLs for these services.
