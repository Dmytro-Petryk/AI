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
const DRAW_THINGS_TXT2IMG_URL = localServiceUrl(
  process.env.DRAW_THINGS_TXT2IMG_URL ??
    'http://127.0.0.1:7860/sdapi/v1/txt2img',
  'Draw Things',
).href;
const COMFYUI_WORKFLOW_PATH =
  process.env.COMFYUI_WORKFLOW_PATH
    ? path.resolve(process.env.COMFYUI_WORKFLOW_PATH)
    : path.join(app.getPath('userData'), 'comfyui-t2v-api-workflow.json');
const COMFYUI_POLL_INTERVAL_MS = 1_500;
const COMFYUI_TIMEOUT_MS = 30 * 60 * 1_000;
const STYLE_PROMPT =
  'cinematic 3D cartoon animation, fluid continuous movement, expressive facial animation, consistent character design, cinematic lighting, 24fps';
const ROBOT_CHARACTER_ANCHOR =
  'A cute little clean white round robot with blue eyes and a solid seamless metal body; preserve this exact character design throughout the entire video';
const NEGATIVE_PROMPT =
  'text, watermark, blurry, extra limbs, malformed, comic panels, collage, grid, multiple panels';
const VIDEO_WIDTH = 1024;
const VIDEO_HEIGHT = 1024;
const FPS = 24;
const VIDEO_FRAME_COUNT = 360;
const VIDEO_DURATION_SECONDS = VIDEO_FRAME_COUNT / FPS;
const FALLBACK_VOICE = 'Samantha';
const STORYBOARD_FRAME_COUNT = 10;
const SCREENPLAY_JSON_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    master_prompt: { type: 'string' },
    storyboard: {
      type: 'array',
      minItems: STORYBOARD_FRAME_COUNT,
      maxItems: STORYBOARD_FRAME_COUNT,
      items: {
        type: 'object',
        properties: {
          scene_number: { type: 'integer', minimum: 1, maximum: STORYBOARD_FRAME_COUNT },
          visual_prompt: { type: 'string' },
          dialogue: { type: 'string' },
        },
        required: ['scene_number', 'visual_prompt', 'dialogue'],
        additionalProperties: false,
      },
    },
  },
  required: ['title', 'master_prompt', 'storyboard'],
  additionalProperties: false,
};
const IMAGE_WIDTH = 1024;
const IMAGE_HEIGHT = 1024;
const VIDEO_OUTPUT_WIDTH = 1280;
const VIDEO_OUTPUT_HEIGHT = 720;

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
    typeof story.master_prompt !== 'string' ||
    !story.master_prompt.trim() ||
    !Array.isArray(story.storyboard) ||
    story.storyboard.length !== STORYBOARD_FRAME_COUNT
  ) {
    throw new Error(
      `The screenplay must include a title, master prompt, and exactly ${STORYBOARD_FRAME_COUNT} scenes.`,
    );
  }
  if (story.title.length > 200 || story.master_prompt.length > 20_000) {
    throw new Error('The screenplay title or master prompt is too long.');
  }

  for (const [index, scene] of story.storyboard.entries()) {
    if (
      !scene ||
      scene.scene_number !== index + 1 ||
      typeof scene.visual_prompt !== 'string' ||
      !scene.visual_prompt.trim() ||
      typeof scene.dialogue !== 'string' ||
      !scene.dialogue.trim()
    ) {
      throw new Error(
        `Scene ${index + 1} must have its chronological scene number, visual prompt, and narration.`,
      );
    }
    if (scene.visual_prompt.length > 4_000 || scene.dialogue.length > 500) {
      throw new Error(`Scene ${index + 1} prompt or narration is too long.`);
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
        format: SCREENPLAY_JSON_SCHEMA,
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
          ? new Error(`Ollama returned invalid screenplay JSON: ${error.message}`)
          : error;
      if (attempt === 0) {
        currentPrompt = [
          prompt,
          'CORRECTION: Your previous response failed validation.',
          `Return a valid JSON object containing a title, one continuous master_prompt, and exactly ${STORYBOARD_FRAME_COUNT} chronological storyboard scenes.`,
          'Each scene must contain a sequential scene_number, one visual_prompt, and one short narration sentence in dialogue.',
          `Validation error: ${lastError.message}`,
        ].join('\n\n');
      }
    }
  }

  throw new Error(
    `Ollama could not produce a valid screenplay after one correction attempt: ${lastError?.message ?? 'unknown validation error'}`,
  );
}

ipcMain.handle('story:generate', async (_event, idea) => {
  if (typeof idea !== 'string' || !idea.trim() || idea.length > 4000) {
    throw new Error('Enter a story idea of 1–4,000 characters.');
  }
  sendProgress('story', 'Writing your continuous cartoon screenplay locally…', 0);
  const story = await requestStory(
    [
      'You are an expert animation screenplay director for kids’ YouTube cartoons.',
      `Write one detailed continuous master_prompt and also divide the action into exactly ${STORYBOARD_FRAME_COUNT} chronological scenes for an optional animated-still fallback.`,
      'The master_prompt describes the complete continuous action, preserving character identity, appearance, props, setting, and temporal continuity.',
      'Each storyboard visual_prompt describes one clear chronological moment suitable for a 1024x1024 cartoon illustration. Keep the character and setting consistent across all ten prompts.',
      'Each scene dialogue must be one short narration sentence in chronological order; the ten dialogue sentences together should form one continuous narration of approximately 30–40 spoken words.',
      `Include this consistent recurring character: ${ROBOT_CHARACTER_ANCHOR}. Use motion/animation cues such as ${STYLE_PROMPT}.`,
      'Output valid JSON only with title, master_prompt, and storyboard fields matching the schema. Each storyboard item has scene_number, visual_prompt, dialogue.',
      `Story idea: ${idea.trim()}`,
    ].join('\n'),
  );
  sendProgress(
    'story',
    'Continuous screenplay preview ready. Review or refine before rendering.',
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
        'Revise this kids’ cartoon screenplay according to the user feedback.',
        `Return valid JSON only with a title, one detailed continuous master_prompt, and exactly ${STORYBOARD_FRAME_COUNT} storyboard scenes numbered in order.`,
        'Preserve continuous action, character appearance, props, and setting unless the feedback explicitly changes them.',
        `Each scene has a visual_prompt and a short chronological narration sentence. Together, the ten sentences should make around 30–40 spoken words. Include motion cues such as ${STYLE_PROMPT}.`,
        `Current screenplay JSON:\n${JSON.stringify(story)}`,
        `User feedback:\n${feedback.trim()}`,
      ].join('\n\n'),
    );
    sendProgress('story', 'Updated continuous screenplay is ready.', 100);
    return revised;
  },
);

async function makeImage(prompt, destination, seed) {
  const anchoredPrompt = `${ROBOT_CHARACTER_ANCHOR}. ${prompt}. ${STYLE_PROMPT}`;
  const result = await requestJson(
    DRAW_THINGS_TXT2IMG_URL,
    {
      prompt: anchoredPrompt,
      negative_prompt: NEGATIVE_PROMPT,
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
  if (!imageBuffer.length) {
    throw new Error('Draw Things returned an empty image.');
  }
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

function findVideoOutputs(outputs) {
  const files = [];
  const seen = new Set();
  const videoExtension = /\.mp4$/i;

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
      `ComfyUI is generating the continuous video… ${elapsedSeconds}s elapsed (status poll ${pollCount})`,
      estimate,
    );
    await new Promise((resolve) =>
      setTimeout(resolve, COMFYUI_POLL_INTERVAL_MS),
    );
  }

  throw new Error('ComfyUI video generation timed out after 30 minutes.');
}

async function generateContinuousVideo({ prompt, seed, destination, onProgress }) {
  if (!prompt || !destination || typeof onProgress !== 'function') {
    throw new Error('Video generation requires a prompt, destination, and progress callback.');
  }

  const workflow = await loadComfyWorkflow();
  const counts = {};
  const promptGraph = replaceWorkflowValues(
    workflow,
    {
      PROMPT: prompt,
      NEGATIVE_PROMPT,
      WIDTH: VIDEO_WIDTH,
      HEIGHT: VIDEO_HEIGHT,
      FRAMES: VIDEO_FRAME_COUNT,
      FPS,
      SEED: seed,
    },
    counts,
  );
  const requiredPlaceholders = ['PROMPT', 'WIDTH', 'HEIGHT', 'FRAMES', 'FPS'];
  const missingPlaceholders = requiredPlaceholders.filter(
    (placeholder) => !counts[placeholder],
  );
  if (missingPlaceholders.length) {
    throw new Error(
      `ComfyUI text-to-video workflow must use these placeholders: ${missingPlaceholders.map((placeholder) => `{{${placeholder}}}`).join(', ')}.`,
    );
  }

  onProgress('Submitting one continuous text-to-video workflow to ComfyUI…', 20);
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

  onProgress('ComfyUI accepted the continuous video workflow…', 25);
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

function muxVideoAndVoice(videoPath, audioPath, destination) {
  return new Promise((resolve, reject) => {
    ffmpeg(videoPath)
      .input(audioPath)
      .outputOptions([
        '-map 0:v:0',
        '-map 1:a:0',
        '-c:v copy',
        '-c:a aac',
        '-shortest',
        '-movflags +faststart',
      ])
      .on('error', reject)
      .on('end', resolve)
      .save(destination);
  });
}

function renderStillSegment({ imagePath, audioPath, destination, sceneIndex }) {
  const panOffset = sceneIndex % 2 === 0 ? 0.35 : 0.65;
  const videoFilters = [
    `scale=${VIDEO_OUTPUT_WIDTH}:${VIDEO_OUTPUT_HEIGHT}:force_original_aspect_ratio=increase`,
    `crop=${VIDEO_OUTPUT_WIDTH}:${VIDEO_OUTPUT_HEIGHT}`,
    'setsar=1',
    `zoompan=z='min(zoom+0.0005,1.10)':x='(iw-iw/zoom)*(${panOffset}+0.15*sin(on/150))':y='(ih-ih/zoom)*(0.5+0.15*cos(on/180))':d=1:s=${VIDEO_OUTPUT_WIDTH}x${VIDEO_OUTPUT_HEIGHT}:fps=${FPS}`,
  ];

  return new Promise((resolve, reject) => {
    ffmpeg(imagePath)
      .inputOptions(['-loop 1', `-framerate ${FPS}`])
      .input(audioPath)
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

function joinSegments(listPath, destination) {
  return new Promise((resolve, reject) => {
    ffmpeg()
      .input(listPath)
      .inputOptions(['-f concat', '-safe 0'])
      .videoFilters(['format=yuv420p'])
      .outputOptions([
        '-c:v libx264',
        '-preset medium',
        '-crf 20',
        '-c:a aac',
        '-b:a 128k',
        '-ar 44100',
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
    const warnings = [];
    const seed = Math.floor(Math.random() * 888888888) + 111111111;
    const generatedVideoPath = path.join(workDir, 'generated_video.mp4');
    let useVideoFallback = false;
    const masterPrompt = [
      ROBOT_CHARACTER_ANCHOR,
      story.master_prompt,
      STYLE_PROMPT,
      `Generate exactly ${VIDEO_FRAME_COUNT} frames at ${FPS} fps, ${VIDEO_WIDTH}x${VIDEO_HEIGHT}.`,
    ].join('. ');

    try {
      await generateContinuousVideo({
        prompt: masterPrompt,
        seed,
        destination: generatedVideoPath,
        onProgress: (message, percent) => {
          sendProgress('video', message, Math.min(75, percent));
        },
      });
    } catch (error) {
      useVideoFallback = true;
      const warning = `ComfyUI video generation unavailable; using the animated still fallback. (${error.message})`;
      warnings.push(warning);
      console.warn(`[Render] ${warning}`);
      sendProgress('fallback', warning, 5);
    }

    if (useVideoFallback) {
      const segments = [];
      for (const [index, scene] of story.storyboard.entries()) {
        const number = String(index + 1).padStart(2, '0');
        const imagePath = path.join(workDir, `scene-${number}.png`);
        const audioPath = path.join(workDir, `scene-${number}.wav`);
        const segmentPath = path.join(workDir, `scene-${number}.mp4`);
        const progressPercent = Math.round((index / STORYBOARD_FRAME_COUNT) * 85);
        sendProgress(
          'image',
          `Generating fallback scene ${index + 1} of ${STORYBOARD_FRAME_COUNT}…`,
          progressPercent,
        );
        await makeImage(scene.visual_prompt, imagePath, seed);
        sendProgress('voice', `Synthesizing narration ${index + 1}…`, progressPercent + 3);
        const voiceResult = await makeVoice(scene.dialogue, audioPath);
        if (voiceResult.warning) {
          warnings.push(`Scene ${index + 1}: ${voiceResult.warning}`);
        }
        sendProgress(
          'assemble',
          `Animating scene ${index + 1} to match its narration…`,
          progressPercent + 6,
        );
        await renderStillSegment({
          imagePath,
          audioPath: voiceResult.audioPath,
          destination: segmentPath,
          sceneIndex: index,
        });
        segments.push(segmentPath);
      }
      const concatPath = path.join(workDir, 'segments.txt');
      await fs.writeFile(
        concatPath,
        `${segments.map(concatEntry).join('\n')}\n`,
        'utf8',
      );
      sendProgress('assemble', 'Joining all animated scenes into one MP4…', 95);
      await joinSegments(concatPath, stagedOutputPath);
    } else {
      const audioPath = path.join(workDir, 'full_speech.wav');
      sendProgress('voice', 'Synthesizing the continuous narration…', 80);
      const voiceResult = await makeVoice(
        story.storyboard.map((scene) => scene.dialogue).join(' '),
        audioPath,
      );
      if (voiceResult.warning) warnings.push(voiceResult.warning);
      sendProgress('assemble', 'Muxing the continuous video and narration…', 92);
      await muxVideoAndVoice(
        generatedVideoPath,
        voiceResult.audioPath,
        stagedOutputPath,
      );
    }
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
        ? 'Your cartoon is ready; one or more local services used a fallback.'
        : 'Your cartoon is ready to watch.',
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
