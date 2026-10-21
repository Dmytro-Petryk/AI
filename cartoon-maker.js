import { exec as execCallback, execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import ffmpeg from 'fluent-ffmpeg';

const exec = promisify(execCallback);
const execFile = promisify(execFileCallback);
const FPS = 30;
const VIDEO_SIZE = '1280x720';
const IMAGE_SIZE = 1024;
const VIDEO_FRAMES = Number(process.env.VIDEO_FRAMES ?? 49);
const CHARACTER_PROMPT =
  '2D cartoon style, a cute little dragon named Sparky, flat colors';
const NEGATIVE_PROMPT =
  'photorealistic, 3D, text, watermark, blurry, extra limbs, malformed';

const ollamaUrl = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434/api/generate';
const ollamaModel = process.env.OLLAMA_MODEL ?? 'llama3';
const stableDiffusionUrl =
  process.env.SD_URL ?? 'http://127.0.0.1:7860/sdapi/v1/txt2img';
const drawThingsCli = process.env.DRAWTHINGS_CLI ?? 'draw-things-cli';
const videoModel =
  process.env.DRAWTHINGS_VIDEO_MODEL ?? 'wan_v2.2_5b_ti2v_q8p.ckpt';
const outputDir = path.resolve(process.env.OUTPUT_DIR ?? './output_cartoons');
const workRoot = path.resolve('./.cartoon-work');
const seed = Number(process.env.SEED ?? 424242);
const voice = process.env.SAY_VOICE ?? 'Samantha';

if (!Number.isSafeInteger(seed) || seed < 0) {
  throw new Error('SEED must be a non-negative integer.');
}

if (!Number.isSafeInteger(VIDEO_FRAMES) || VIDEO_FRAMES < 9) {
  throw new Error('VIDEO_FRAMES must be an integer of at least 9.');
}

async function postJson(url, body, timeoutMs) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const responseText = await response.text();

  if (!response.ok) {
    throw new Error(`${url} returned HTTP ${response.status}: ${responseText}`);
  }

  try {
    return JSON.parse(responseText);
  } catch (error) {
    throw new Error(`${url} returned invalid JSON: ${error.message}`);
  }
}

async function generateStory() {
  const prompt = [
    'Create a short, child-friendly, self-contained cartoon story starring Sparky, a cute little dragon.',
    'Return only JSON with this exact shape:',
    '{"title":"short title","scenes":[{"action":"visual action only","dialogue":"spoken dialogue"}]}',
    'Include exactly 3 scenes in story order. Give each scene a concise visual action and natural spoken dialogue.',
    'Do not describe Sparky’s appearance; it must remain consistent across scenes.',
  ].join(' ');

  const result = await postJson(
    ollamaUrl,
    { model: ollamaModel, prompt, format: 'json', stream: false },
    180_000,
  );

  if (typeof result.response !== 'string') {
    throw new Error('Ollama response did not contain a generated story.');
  }

  let story;
  try {
    story = JSON.parse(result.response);
  } catch (error) {
    throw new Error(`Ollama generated invalid story JSON: ${error.message}`);
  }

  if (
    typeof story.title !== 'string' ||
    !story.title.trim() ||
    !Array.isArray(story.scenes) ||
    story.scenes.length !== 3 ||
    story.scenes.some(
      (scene) =>
        typeof scene.action !== 'string' ||
        !scene.action.trim() ||
        typeof scene.dialogue !== 'string' ||
        !scene.dialogue.trim(),
    )
  ) {
    throw new Error(
      'Ollama story must have a title and exactly 3 scenes with non-empty action and dialogue strings.',
    );
  }

  return story;
}

async function generateImage(action, destination) {
  const result = await postJson(
    stableDiffusionUrl,
    {
      prompt: `${CHARACTER_PROMPT}, ${action}`,
      negative_prompt: NEGATIVE_PROMPT,
      seed,
      width: IMAGE_SIZE,
      height: IMAGE_SIZE,
      steps: 24,
      cfg_scale: 7,
      batch_size: 1,
      n_iter: 1,
    },
    300_000,
  );

  const encodedImage = result.images?.[0];
  if (typeof encodedImage !== 'string' || encodedImage.length === 0) {
    throw new Error('Stable Diffusion response did not contain an image.');
  }

  const base64 = encodedImage.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
  await fs.writeFile(destination, Buffer.from(base64, 'base64'));
}

async function generateVideo(imagePath, action, destination) {
  // Draw Things' SD-compatible HTTP endpoint generates images only. Use its
  // local CLI and a video-capable image-to-video model for actual motion.
  const args = [
    'generate',
    '--model',
    videoModel,
    '--prompt',
    `${CHARACTER_PROMPT}, ${action}`,
    '--image',
    imagePath,
    '--frames',
    String(VIDEO_FRAMES),
    '--seed',
    String(seed),
    '--video-format',
    'h264',
    '--disable-preview',
    '--output',
    destination,
  ];

  try {
    await execFile(drawThingsCli, args, { maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    const details = error.stderr?.trim() || error.message;
    throw new Error(
      `Draw Things video generation failed for ${path.basename(destination)}: ${details}`,
    );
  }

  const video = await fs.stat(destination).catch((error) => {
    throw new Error(
      `Draw Things CLI completed without creating ${destination}: ${error.message}`,
    );
  });
  if (video.size === 0) {
    throw new Error(`Draw Things CLI created an empty video: ${destination}`);
  }
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function generateVoice(dialogue, destination) {
  const command = [
    'say',
    '-v',
    shellQuote(voice),
    '-o',
    shellQuote(destination),
    '--file-format=WAVE',
    '--data-format=LEI16@22050',
    shellQuote(dialogue),
  ].join(' ');

  await exec(command);
}

function renderScene(videoPath, audioPath, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(videoPath)
      .inputOptions(['-stream_loop -1'])
      .input(audioPath)
      .videoFilters([
        `scale=${VIDEO_SIZE}:force_original_aspect_ratio=decrease`,
        `pad=${VIDEO_SIZE}:(ow-iw)/2:(oh-ih)/2`,
        'setsar=1',
        `fps=${FPS}`,
      ])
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
      .save(outputPath);
  });
}

function concatListEntry(filePath) {
  const escapedPath = filePath.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
  return `file '${escapedPath}'`;
}

function concatenateScenes(listPath, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg()
      .input(listPath)
      .inputOptions(['-f concat', '-safe 0'])
      .outputOptions(['-c copy', '-movflags +faststart'])
      .on('error', reject)
      .on('end', resolve)
      .save(outputPath);
  });
}

function fileSlug(value) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'cartoon'
  );
}

async function main() {
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
  const workDir = path.join(workRoot, runId);
  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(outputDir, { recursive: true });

  console.log(`Generating a story with Ollama (${ollamaModel})...`);
  const story = await generateStory();
  const sceneFiles = [];

  for (const [index, scene] of story.scenes.entries()) {
    const number = String(index + 1).padStart(2, '0');
    const imagePath = path.join(workDir, `scene-${number}-keyframe.png`);
    const videoPath = path.join(workDir, `scene-${number}-motion.mp4`);
    const audioPath = path.join(workDir, `scene-${number}.wav`);
    const clipPath = path.join(workDir, `scene-${number}.mp4`);

    console.log(`Generating SDXL keyframe for scene ${index + 1}/3...`);
    await generateImage(scene.action, imagePath);
    await generateVoice(scene.dialogue, audioPath);
    console.log(`Generating ${VIDEO_FRAMES}-frame video with ${videoModel}...`);
    await generateVideo(imagePath, scene.action, videoPath);
    await renderScene(videoPath, audioPath, clipPath);
    sceneFiles.push(clipPath);
  }

  const concatListPath = path.join(workDir, 'scenes.txt');
  await fs.writeFile(
    concatListPath,
    `${sceneFiles.map(concatListEntry).join('\n')}\n`,
    'utf8',
  );

  const outputPath = path.join(
    outputDir,
    `${fileSlug(story.title)}-${runId}.mp4`,
  );
  console.log('Joining the scenes...');
  await concatenateScenes(concatListPath, outputPath);
  console.log(`Cartoon saved to ${outputPath}`);
  console.log(`Intermediate assets are in ${workDir}`);
}

main().catch((error) => {
  console.error(`Cartoon generation failed: ${error.message}`);
  process.exitCode = 1;
});
