import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegPath from 'ffmpeg-static';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const execFile = promisify(execFileCallback);
const OLLAMA_URL = 'http://127.0.0.1:11434/api/generate';
const OLLAMA_MODEL = 'llama3';
function localServiceUrl(value, serviceName) {
  const url = new URL(value);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  ) {
    throw new Error(`${serviceName} URL must use HTTP on the local loopback host.`);
  }
  return url;
}

const DRAW_THINGS_TXT2IMG_URL = localServiceUrl(
  process.env.DRAW_THINGS_TXT2IMG_URL ??
    'http://127.0.0.1:7860/sdapi/v1/txt2img',
  'Draw Things',
).href;

function localHttpOrigin(value) {
  return localServiceUrl(value, 'COMFYUI').origin;
}
const COMFYUI_URL = localHttpOrigin(
  process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188',
);
const TTS_API_URL = localServiceUrl(
  process.env.TTS_API_URL ?? 'http://127.0.0.1:8000/v1/audio/speech',
  'Local TTS',
).href;
const TTS_VOICE = process.env.TTS_VOICE ?? 'af_bella';
const TTS_TIMEOUT_MS = 120_000;
const COMFYUI_WORKFLOW_PATH =
  process.env.COMFYUI_WORKFLOW_PATH
    ? path.resolve(process.env.COMFYUI_WORKFLOW_PATH)
    : path.join(app.getPath('userData'), 'comfyui-i2v-api-workflow.json');
const COMFYUI_POLL_INTERVAL_MS = 1_500;
const COMFYUI_TIMEOUT_MS = 10 * 60 * 1_000;
const STYLE_PROMPT =
  'cinematic cartoon animation, mid-motion action shot, physics-based fluid movement, animated facial expressions, Pixar style 3D animation, ambient particle movement, 24fps cinema style';
const ROBOT_CHARACTER_ANCHOR =
  'Cinematic 3D Pixar style shot of a specific continuous character: a cute little clean white round robot with blue eyes, solid metal body, seamless chassis, identical design; preserve this exact robot appearance in every frame';
const NEGATIVE_PROMPT =
  'text, watermark, blurry, extra limbs, malformed, comic panels, collage, grid, multiple panels';
const IMAGE_WIDTH = 1024;
const IMAGE_HEIGHT = 1024;
const VIDEO_WIDTH = 1280;
const VIDEO_HEIGHT = 720;
const FPS = 30;
const I2V_WIDTH = 1024;
const I2V_HEIGHT = 576;
const I2V_FRAMES = 96;
const I2V_FPS = 24;
const FINAL_VIDEO_DURATION_SECONDS = 15;
const FALLBACK_VOICE = 'Samantha';
const STORYBOARD_FRAME_COUNT = 10;
const MAX_DIALOGUE_WORDS = 5;
const STORYBOARD_JSON_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    storyboard: {
      type: 'array',
      minItems: STORYBOARD_FRAME_COUNT,
      maxItems: STORYBOARD_FRAME_COUNT,
      items: {
        type: 'object',
        properties: {
          scene_number: {
            type: 'integer',
            minimum: 1,
            maximum: STORYBOARD_FRAME_COUNT,
          },
          visual_prompt: { type: 'string' },
          dialogue: { type: 'string' },
        },
        required: ['scene_number', 'visual_prompt', 'dialogue'],
        additionalProperties: false,
      },
    },
  },
  required: ['title', 'storyboard'],
  additionalProperties: false,
};

if (!ffmpegPath) {
  throw new Error('Bundled FFmpeg binary was not found. Reinstall dependencies.');
}
ffmpeg.setFfmpegPath(ffmpegPath);

let mainWindow;
let renderInProgress = false;
const generatedVideos = new Set();

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1160,
    height: 860,
    minWidth: 900,
    minHeight: 700,
    backgroundColor: '#101114',
    title: 'Local Cartoon Maker',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== pathToFileURL(path.join(__dirname, 'index.html')).href) {
      event.preventDefault();
    }
  });

  void mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

function sendProgress(phase, message, percent) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('cartoon:progress', {
      phase,
      message,
      percent,
    });
  }
}

async function fetchJson(url, options, timeoutMs) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(
      `Could not reach the local service at ${url}. Confirm it is running. (${error.message})`,
    );
  }

  const content = await response.text();
  if (!response.ok) {
    throw new Error(`Local service returned HTTP ${response.status}: ${content}`);
  }

  try {
    return JSON.parse(content);
  } catch (error) {
    throw new Error(`Local service returned invalid JSON: ${error.message}`);
  }
}

async function requestJson(url, body, timeoutMs) {
  return fetchJson(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );
}

function validateStory(story) {
  if (
    !story ||
    typeof story.title !== 'string' ||
    !story.title.trim() ||
    !Array.isArray(story.storyboard) ||
    story.storyboard.length !== STORYBOARD_FRAME_COUNT
  ) {
    throw new Error(
      `The screenplay must have a title and exactly ${STORYBOARD_FRAME_COUNT} storyboard frames.`,
    );
  }

  let sharedAnchor;
  for (const [index, scene] of story.storyboard.entries()) {
    const expectedNumber = index + 1;
    if (
      !scene ||
      scene.scene_number !== expectedNumber ||
      typeof scene.visual_prompt !== 'string' ||
      !scene.visual_prompt.trim() ||
      typeof scene.dialogue !== 'string' ||
      !scene.dialogue.trim()
    ) {
      throw new Error(
        `Storyboard frame ${expectedNumber} must have scene_number ${expectedNumber}, a visual_prompt, and dialogue.`,
      );
    }

    const anchorMatch = scene.visual_prompt.match(
      /^CHARACTER ANCHOR: (.+?) \|\| ACTION: /s,
    );
    if (!anchorMatch?.[1]?.trim()) {
      throw new Error(
        `Frame ${expectedNumber} visual_prompt must start with "CHARACTER ANCHOR: <same character description> || ACTION:".`,
      );
    }
    if (sharedAnchor === undefined) sharedAnchor = anchorMatch[1];
    else if (anchorMatch[1] !== sharedAnchor) {
      throw new Error(
        `Frame ${expectedNumber} does not use the exact same character anchor as frame 1.`,
      );
    }

    const dialogueWords =
      scene.dialogue
        .replace(/\[\[[^\]]*\]\]/g, ' ')
        .match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];
    if (dialogueWords.length > MAX_DIALOGUE_WORDS) {
      throw new Error(
        `Frame ${expectedNumber} dialogue has ${dialogueWords.length} words; keep each line to ${MAX_DIALOGUE_WORDS} words or fewer.`,
      );
    }
  }
  return story;
}

async function requestStory(prompt) {
  let lastError;
  let currentPrompt = prompt;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await requestJson(
      OLLAMA_URL,
      {
        model: OLLAMA_MODEL,
        prompt: currentPrompt,
        format: STORYBOARD_JSON_SCHEMA,
        stream: false,
        options: { temperature: attempt === 0 ? 0.7 : 0.2 },
      },
      180_000,
    );
    if (typeof result.response !== 'string') {
      throw new Error('Ollama response did not contain a screenplay.');
    }

    try {
      return validateStory(JSON.parse(result.response));
    } catch (error) {
      lastError =
        error instanceof SyntaxError
          ? new Error(`Ollama returned invalid storyboard JSON: ${error.message}`)
          : error;
      if (attempt === 0) {
        currentPrompt = [
          prompt,
          'CORRECTION: Your previous response failed validation.',
          `Return a valid JSON object with exactly ${STORYBOARD_FRAME_COUNT} frames numbered 1 through ${STORYBOARD_FRAME_COUNT} in order.`,
          'Repeat the exact same character anchor text in every visual_prompt. Each visual_prompt must start "CHARACTER ANCHOR: <same description> || ACTION: <this frame’s visible action>".',
          `Keep every dialogue line to ${MAX_DIALOGUE_WORDS} words or fewer.`,
          `Validation error: ${lastError.message}`,
        ].join('\n\n');
      }
    }
  }

  throw new Error(
    `Ollama could not produce a valid 10-frame storyboard after one correction attempt: ${lastError?.message ?? 'unknown validation error'}`,
  );
}

ipcMain.handle('story:generate', async (_event, idea) => {
  if (typeof idea !== 'string' || !idea.trim() || idea.length > 4000) {
    throw new Error('Enter a story idea of 1–4,000 characters.');
  }
  sendProgress('story', 'Drafting your 10-frame storyboard locally…', 0);
  const story = await requestStory(
    [
      'You are an expert animation storyboard director for kids’ YouTube cartoons.',
      `Break the user's idea into exactly ${STORYBOARD_FRAME_COUNT} sequential, chronological frames for a 15-second fast-paced cartoon, approximately 1.5 seconds per frame.`,
      'Every frame must logically follow the previous one. Maintain strict continuity of character identity, appearance, clothing, props, and environment.',
      'Choose one concise, distinctive character seed anchor from the idea. Repeat its exact text verbatim at the start of all 10 visual_prompt fields using this format: "CHARACTER ANCHOR: <same complete character description> || ACTION: <frame-specific shot and visible action>".',
      'Describe one clear step in the ongoing action for each frame. The action must progress frame by frame; do not create unrelated shots, resets, alternate characters, comic panels, collages, or grids.',
      `Make each visual_prompt suitable for image-to-video generation and include cinematic motion cues such as ${STYLE_PROMPT}.`,
      `Keep each dialogue line to at most ${MAX_DIALOGUE_WORDS} spoken words, ideally 3–5 words. Use short, expressive phrases.`,
      'Output valid JSON only, without markdown or conversational filler, matching this exact schema:',
      '{"title":"short title","storyboard":[{"scene_number":1,"visual_prompt":"CHARACTER ANCHOR: <same anchor> || ACTION: <frame 1 action>","dialogue":"Short line!"},{"scene_number":2,"visual_prompt":"CHARACTER ANCHOR: <same anchor> || ACTION: <frame 2 action>","dialogue":"Short line!"}]}',
      `The storyboard array must contain exactly ${STORYBOARD_FRAME_COUNT} objects, with scene_number values 1 through ${STORYBOARD_FRAME_COUNT} in order.`,
      `Story idea: ${idea.trim()}`,
    ].join('\n'),
  );
  sendProgress(
    'story',
    '10-frame storyboard preview ready. Review or refine before rendering.',
    100,
  );
  return story;
});

ipcMain.handle(
  'story:refine',
  async (_event, { story, feedback } = {}) => {
    validateStory(story);
    if (
      typeof feedback !== 'string' ||
      !feedback.trim() ||
      feedback.length > 2000
    ) {
      throw new Error('Enter refinement feedback of 1–2,000 characters.');
    }

    sendProgress('story', 'Applying your story changes locally…', 0);
    const revised = await requestStory(
      [
        'Revise this kids’ cartoon storyboard according to the user feedback.',
        `Return valid JSON only with a title and exactly ${STORYBOARD_FRAME_COUNT} storyboard frames, numbered 1 through ${STORYBOARD_FRAME_COUNT} in order.`,
        'Keep the chronological action continuous; preserve character appearance, clothing, props, and setting unless the feedback explicitly changes them.',
        'Repeat the same exact character seed anchor at the start of every visual_prompt using "CHARACTER ANCHOR: <same description> || ACTION: <frame-specific action>".',
        `Each visual_prompt must be animation-ready and include motion cues such as ${STYLE_PROMPT}. Each dialogue line must have no more than ${MAX_DIALOGUE_WORDS} spoken words.`,
        `Current storyboard JSON:\n${JSON.stringify(story)}`,
        `User feedback:\n${feedback.trim()}`,
      ].join('\n\n'),
    );
    sendProgress('story', 'Updated 10-frame storyboard is ready.', 100);
    return revised;
  },
);

async function makeImage(prompt, destination, seed) {
  const anchoredPrompt = `${ROBOT_CHARACTER_ANCHOR}; ${prompt}`;
  const result = await requestJson(
    DRAW_THINGS_TXT2IMG_URL,
    {
      prompt: anchoredPrompt,
      seed,
      width: IMAGE_WIDTH,
      height: IMAGE_HEIGHT,
      steps: 20,
    },
    300_000,
  );
  const encoded = result.images?.[0];
  if (typeof encoded !== 'string' || !encoded.length) {
    throw new Error('Draw Things did not return an image.');
  }
  const imageBuffer = Buffer.from(
    encoded.replace(/^data:image\/[^;]+;base64,/, ''),
    'base64',
  );
  if (!imageBuffer.length) throw new Error('Draw Things returned an empty image.');
  await fs.writeFile(destination, imageBuffer);
}

function replaceWorkflowValues(value, replacements, counts) {
  if (Array.isArray(value)) {
    return value.map((entry) =>
      replaceWorkflowValues(entry, replacements, counts),
    );
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        replaceWorkflowValues(entry, replacements, counts),
      ]),
    );
  }
  if (typeof value !== 'string') return value;

  const exact = value.match(/^\{\{([A-Z_]+)\}\}$/);
  if (exact && Object.hasOwn(replacements, exact[1])) {
    counts[exact[1]] = (counts[exact[1]] ?? 0) + 1;
    return replacements[exact[1]];
  }

  return value.replace(/\{\{([A-Z_]+)\}\}/g, (token, key) => {
    if (!Object.hasOwn(replacements, key)) return token;
    counts[key] = (counts[key] ?? 0) + 1;
    return String(replacements[key]);
  });
}

async function loadComfyWorkflow() {
  let source;
  try {
    source = await fs.readFile(COMFYUI_WORKFLOW_PATH, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(
        `No ComfyUI API workflow found at ${COMFYUI_WORKFLOW_PATH}.`,
      );
    }
    throw error;
  }

  try {
    const workflow = JSON.parse(source);
    if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) {
      throw new Error('Workflow root must be a JSON object.');
    }
    return workflow;
  } catch (error) {
    throw new Error(`Could not parse ComfyUI workflow JSON: ${error.message}`);
  }
}

async function uploadComfyImage(imagePath) {
  const image = await fs.readFile(imagePath);
  const form = new FormData();
  form.append('image', new Blob([image], { type: 'image/png' }), path.basename(imagePath));
  form.append('type', 'input');
  form.append('overwrite', 'true');

  let response;
  try {
    response = await fetch(`${COMFYUI_URL}/upload/image`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(
      `Could not reach local ComfyUI at ${COMFYUI_URL}. (${error.message})`,
    );
  }

  const body = await response.text();
  if (!response.ok) {
    throw new Error(`ComfyUI image upload failed (HTTP ${response.status}): ${body}`);
  }

  let uploaded;
  try {
    uploaded = JSON.parse(body);
  } catch (error) {
    throw new Error(`ComfyUI upload returned invalid JSON: ${error.message}`);
  }
  if (typeof uploaded.name !== 'string' || !uploaded.name) {
    throw new Error('ComfyUI upload response did not include the image name.');
  }
  return uploaded.name;
}

function findVideoOutputs(outputs) {
  const files = [];
  const seen = new Set();
  const videoExtension = /\.(mp4|mov|webm|mkv|gif)$/i;

  function visit(value) {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== 'object') return;

    if (typeof value.filename === 'string' && videoExtension.test(value.filename)) {
      const key = `${value.type ?? 'output'}:${value.subfolder ?? ''}:${value.filename}`;
      if (!seen.has(key)) {
        files.push({
          filename: value.filename,
          subfolder: value.subfolder ?? '',
          type: value.type ?? 'output',
        });
        seen.add(key);
      }
    }
    for (const child of Object.values(value)) visit(child);
  }

  visit(outputs);
  return files;
}

async function downloadComfyVideo(output, destination) {
  const url = new URL('/view', COMFYUI_URL);
  url.searchParams.set('filename', output.filename);
  url.searchParams.set('subfolder', output.subfolder);
  url.searchParams.set('type', output.type);

  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    throw new Error(`Could not download generated ComfyUI video: ${error.message}`);
  }
  if (!response.ok) {
    throw new Error(`ComfyUI video download failed (HTTP ${response.status}).`);
  }

  const video = Buffer.from(await response.arrayBuffer());
  if (!video.length) throw new Error('ComfyUI returned an empty video file.');
  await fs.writeFile(destination, video);
}

async function waitForComfyVideo(promptId, destination, onProgress) {
  const startedAt = Date.now();
  let pollCount = 0;
  const historyUrl = `${COMFYUI_URL}/history/${encodeURIComponent(promptId)}`;

  while (Date.now() - startedAt < COMFYUI_TIMEOUT_MS) {
    const history = await fetchJson(historyUrl, { method: 'GET' }, 15_000);
    const job = history[promptId];

    if (job) {
      const messages = JSON.stringify(job.status?.messages ?? []);
      if (/execution_error|execution_interrupted|execution_failed/i.test(messages)) {
        throw new Error(`ComfyUI workflow failed: ${messages}`);
      }

      const videos = findVideoOutputs(job.outputs);
      if (job.status?.completed && videos.length > 0) {
        await downloadComfyVideo(videos[0], destination);
        return;
      }
      if (job.status?.completed && videos.length === 0) {
        throw new Error(
          'ComfyUI workflow completed but produced no video output. Check that the workflow includes a video save node.',
        );
      }
    }

    pollCount += 1;
    const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1_000);
    const estimate = Math.min(84, 35 + Math.floor(elapsedSeconds / 6));
    onProgress(
      `ComfyUI is generating scene motion… ${elapsedSeconds}s elapsed (status poll ${pollCount})`,
      estimate,
    );
    await new Promise((resolve) =>
      setTimeout(resolve, COMFYUI_POLL_INTERVAL_MS),
    );
  }

  throw new Error('ComfyUI video generation timed out after 10 minutes.');
}

async function generateVideoFromImage(
  imagePath,
  { prompt, seed, destination, onProgress },
) {
  if (!prompt || !destination || typeof onProgress !== 'function') {
    throw new Error('Video generation requires a prompt, destination, and progress callback.');
  }

  const workflow = await loadComfyWorkflow();
  onProgress('Uploading scene image to local ComfyUI…', 32);
  const uploadedImageName = await uploadComfyImage(imagePath);
  const counts = {};
  const promptGraph = replaceWorkflowValues(
    workflow,
    {
      IMAGE: uploadedImageName,
      PROMPT: `${prompt}, ${STYLE_PROMPT}`,
      NEGATIVE_PROMPT,
      WIDTH: I2V_WIDTH,
      HEIGHT: I2V_HEIGHT,
      FRAMES: I2V_FRAMES,
      FPS: I2V_FPS,
      SEED: seed,
    },
    counts,
  );
  if (!counts.IMAGE) {
    throw new Error(
      'ComfyUI workflow must use the {{IMAGE}} placeholder in its Load Image node.',
    );
  }

  const queued = await requestJson(
    `${COMFYUI_URL}/prompt`,
    { prompt: promptGraph },
    30_000,
  );
  if (typeof queued.prompt_id !== 'string' || !queued.prompt_id) {
    throw new Error(
      `ComfyUI did not queue the workflow: ${JSON.stringify(queued)}`,
    );
  }

  onProgress('ComfyUI accepted the image-to-video workflow…', 36);
  await waitForComfyVideo(queued.prompt_id, destination, onProgress);
}

async function synthesizeNeuralAudio(text, voiceSampleName, destination) {
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    typeof voiceSampleName !== 'string' ||
    !voiceSampleName.trim() ||
    typeof destination !== 'string'
  ) {
    throw new Error('Neural TTS requires dialogue, a voice ID, and output path.');
  }

  const outputPath = destination.replace(/\.[^.]+$/, '.wav');
  const temporaryPath = `${outputPath}.part`;
  try {
    const response = await fetch(TTS_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'audio/wav',
      },
      body: JSON.stringify({ input: text, voice: voiceSampleName }),
      signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
    });
    if (!response.ok) {
      const details = await response.text();
      throw new Error(
        `Local TTS API returned HTTP ${response.status}: ${details}`,
      );
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (
      contentType &&
      !contentType.toLowerCase().includes('audio/wav') &&
      !contentType.toLowerCase().includes('audio/wave') &&
      !contentType.toLowerCase().includes('application/octet-stream')
    ) {
      throw new Error(
        `Kokoro returned an unexpected audio content type: ${contentType}.`,
      );
    }
    const audioBuffer = Buffer.from(await response.arrayBuffer());
    if (audioBuffer.length < 12) {
      throw new Error('Kokoro returned an empty or truncated WAV file.');
    }
    await fs.writeFile(temporaryPath, audioBuffer);
    const handle = await fs.open(temporaryPath, 'r');
    try {
      const { size } = await handle.stat();
      if (size < 12) {
        throw new Error('Kokoro returned an empty or truncated WAV file.');
      }
      const header = Buffer.alloc(12);
      await handle.read(header, 0, header.length, 0);
      if (
        header.subarray(0, 4).toString('ascii') !== 'RIFF' ||
        header.subarray(8, 12).toString('ascii') !== 'WAVE'
      ) {
        throw new Error('Kokoro response is not a valid WAV file.');
      }
    } finally {
      await handle.close();
    }
    await fs.rename(temporaryPath, outputPath);
    return outputPath;
  } catch (error) {
    console.error(
      `[TTS] Neural audio request/validation failed at ${TTS_API_URL}: ${error.message}`,
    );
    await fs.rm(temporaryPath, { force: true });
    throw error;
  }
}

async function synthesizeSystemVoice(text, destination) {
  await execFile(
    '/usr/bin/say',
    [
      '-v',
      FALLBACK_VOICE,
      '-o',
      destination,
      '--file-format=WAVE',
      '--data-format=LEI16@22050',
      text,
    ],
    { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
  );
  return destination;
}

async function makeVoice(dialogue, destination) {
  try {
    return {
      audioPath: await synthesizeNeuralAudio(
        dialogue,
        TTS_VOICE,
        destination,
      ),
      warning: null,
    };
  } catch (error) {
    await fs.rm(`${destination}.part`, { force: true });
    console.error(`[TTS] Switching to macOS voice fallback: ${error.message}`);
    const warning =
      `Local TTS server offline, using system voice fallback. (${error.message})`;
    try {
      return {
        audioPath: await synthesizeSystemVoice(dialogue, destination),
        warning,
      };
    } catch (fallbackError) {
      throw new Error(
        `${warning} macOS voice fallback also failed: ${fallbackError.message}`,
      );
    }
  }
}

function renderScene({ imagePath, videoPath, audioPath, destination }) {
  return new Promise((resolve, reject) => {
    const command = videoPath ? ffmpeg(videoPath) : ffmpeg(imagePath);
    command
      .inputOptions(
        videoPath ? ['-stream_loop -1'] : ['-loop 1', `-framerate ${FPS}`],
      )
      .input(audioPath);

    const videoFilters = [
        `scale=${VIDEO_WIDTH}:${VIDEO_HEIGHT}:force_original_aspect_ratio=decrease`,
        `pad=${VIDEO_WIDTH}:${VIDEO_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=black`,
        'setsar=1',
      ];
    if (!videoPath) {
      videoFilters.push(
        `zoompan=z='min(zoom+0.0005,1.08)':x='(iw-iw/zoom)*(0.4+0.2*sin(on/180))':y='ih/2-(ih/zoom/2)':d=1:s=${VIDEO_WIDTH}x${VIDEO_HEIGHT}:fps=${FPS}`,
      );
    } else {
      videoFilters.push(`fps=${FPS}`);
    }

    command
      .videoFilters(videoFilters)
      .outputOptions([
        '-map 0:v:0',
        '-map 1:a:0',
        '-c:v libx264',
        '-preset medium',
        '-crf 20',
        '-pix_fmt yuv420p',
        '-c:a aac',
        '-b:a 128k',
        '-ar 44100',
        '-shortest',
        '-movflags +faststart',
      ])
      .on('error', reject)
      .on('end', resolve)
      .save(destination);
  });
}

function concatEntry(filePath) {
  return `file '${filePath.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}

function joinScenes(listPath, destination) {
  return new Promise((resolve, reject) => {
    ffmpeg()
      .input(listPath)
      .inputOptions(['-f concat', '-safe 0'])
      .videoFilters([
        `tpad=stop_mode=clone:stop_duration=${FINAL_VIDEO_DURATION_SECONDS}`,
        `fps=${FPS}`,
        'format=yuv420p',
      ])
      .audioFilters('apad')
      .outputOptions([
        '-c:v libx264',
        '-preset medium',
        '-crf 20',
        '-c:a aac',
        '-b:a 128k',
        '-ar 44100',
        `-t ${FINAL_VIDEO_DURATION_SECONDS}`,
        '-movflags +faststart',
      ])
      .on('error', reject)
      .on('end', resolve)
      .save(destination);
  });
}

ipcMain.handle('cartoon:render', async (_event, story) => {
  validateStory(story);
  if (renderInProgress) throw new Error('A render is already in progress.');
  renderInProgress = true;

  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
  const workDir = path.join(app.getPath('temp'), 'local-cartoon-maker', runId);
  const outputDir = path.join(app.getPath('videos'), 'Local Cartoon Maker');
  const outputPath = path.join(outputDir, 'final_cartoon.mp4');
  const stagedOutputPath = path.join(workDir, 'final_cartoon.mp4');
  let renderError = null;

  try {
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    const clips = [];
    const warnings = [];
    const finalLockedSeed = Math.floor(Math.random() * 888888888) + 111111111;
    let previousImagePath = null;

    for (const [index, scene] of story.storyboard.entries()) {
      const number = String(index + 1).padStart(2, '0');
      const imagePath = path.join(workDir, `scene-${number}.png`);
      const videoPath = path.join(workDir, `scene-${number}-i2v.mp4`);
      const audioPath = path.join(workDir, `scene-${number}.wav`);
      const clipPath = path.join(workDir, `scene-${number}.mp4`);
      const sceneProgress = Math.round(
        (index / story.storyboard.length) * 90,
      );

      sendProgress(
        'image',
        `Generating scene ${index + 1} image at 1024 × 1024…`,
        sceneProgress,
      );
      await makeImage(scene.visual_prompt, imagePath, finalLockedSeed);

      let generatedVideoPath = null;
      try {
        await generateVideoFromImage(imagePath, {
          prompt: scene.visual_prompt,
          seed: finalLockedSeed,
          destination: videoPath,
          onProgress: (message, percent) => {
            sendProgress(
              'video',
              `Scene ${index + 1}: ${message}`,
              sceneProgress + 5 + Math.round((percent / 100) * 18),
            );
          },
        });
        generatedVideoPath = videoPath;
      } catch (error) {
        const warning =
          `Scene ${index + 1}: ${error.message} Falling back to the animated pan-and-zoom still.`;
        warnings.push(warning);
        sendProgress('fallback', warning, sceneProgress + 23);
      }

      sendProgress(
        'voice',
        `Synthesizing neural voice for scene ${index + 1}…`,
        sceneProgress + 25,
      );
      const voiceResult = await makeVoice(scene.dialogue, audioPath);
      if (voiceResult.warning) {
        warnings.push(`Scene ${index + 1}: ${voiceResult.warning}`);
        sendProgress(
          'fallback',
          `Scene ${index + 1}: ${voiceResult.warning}`,
          sceneProgress + 28,
        );
      }
      sendProgress(
        'assemble',
        `Matching scene ${index + 1} video to dialogue length…`,
        sceneProgress + 27,
      );
      await renderScene({
        imagePath,
        videoPath: generatedVideoPath,
        audioPath: voiceResult.audioPath,
        destination: clipPath,
      });
      clips.push(clipPath);
    }

    const concatPath = path.join(workDir, 'concat.txt');
    await fs.writeFile(concatPath, `${clips.map(concatEntry).join('\n')}\n`, 'utf8');
    sendProgress('assemble', 'Joining scenes into the finished cartoon…', 95);
    await joinScenes(concatPath, stagedOutputPath);
    await fs.copyFile(stagedOutputPath, `${outputPath}.part-${runId}`);
    await fs.rename(`${outputPath}.part-${runId}`, outputPath);
    generatedVideos.add(outputPath);
    const completedVideo = {
      path: outputPath,
      url: pathToFileURL(outputPath).href,
      warnings,
    };
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('cartoon:complete', completedVideo);
    }
    sendProgress(
      'complete',
      warnings.length
        ? 'Your 15-second cartoon is ready; one or more local services used a fallback.'
        : 'Your 15-second cartoon is ready to watch.',
      100,
    );
    return completedVideo;
  } catch (error) {
    renderError = error;
    sendProgress('error', error.message, 0);
    throw error;
  } finally {
    renderInProgress = false;
    try {
      await fs.rm(workDir, { recursive: true, force: true });
      await fs.rm(`${outputPath}.part-${runId}`, { force: true });
    } catch (cleanupError) {
      console.error(
        `[Render] Could not clean temporary render files: ${cleanupError.message}`,
      );
      if (!renderError) throw cleanupError;
    }
  }
});

ipcMain.handle('cartoon:save-as', async (_event, sourcePath) => {
  if (
    typeof sourcePath !== 'string' ||
    !generatedVideos.has(sourcePath) ||
    path.extname(sourcePath).toLowerCase() !== '.mp4'
  ) {
    throw new Error('Invalid video selected for export.');
  }

  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Save Cartoon',
    defaultPath: path.basename(sourcePath),
    filters: [{ name: 'MP4 Video', extensions: ['mp4'] }],
  });
  if (canceled || !filePath) return { canceled: true };
  await fs.copyFile(sourcePath, filePath);
  return { canceled: false, path: filePath };
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  generatedVideos.clear();
});
