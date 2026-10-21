import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const electronBinary = require('electron');
const modelReadyMessage = 'Модель успішно завантажена';
const startupTimeoutMs = 5 * 60 * 1000;

let ttsServer;
let electronApp;
let stopping = false;

function forwardOutput(stream, target) {
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    target.write(chunk);
  });
}

function waitForTtsReady(child) {
  return new Promise((resolve, reject) => {
    let buffered = '';
    let timeout;
    const cleanup = () => {
      clearTimeout(timeout);
      child.stdout.removeListener('data', onOutput);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
    };
    timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for the Kokoro TTS model to load.'));
    }, startupTimeoutMs);
    const onOutput = (chunk) => {
      buffered = (buffered + chunk).slice(-4096);
      if (buffered.includes(modelReadyMessage)) {
        cleanup();
        resolve();
      }
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(
        new Error(
          `Kokoro TTS server exited before startup (code ${code}, signal ${signal}).`,
        ),
      );
    };

    child.stdout.on('data', onOutput);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const forceKillTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }, 5000);
  forceKillTimer.unref();
}

function stopAll(signal) {
  if (stopping) return;
  stopping = true;
  stopChild(electronApp);
  stopChild(ttsServer);
  if (signal) process.exitCode = signal === 'SIGINT' ? 130 : 143;
}

process.once('SIGINT', () => stopAll('SIGINT'));
process.once('SIGTERM', () => stopAll('SIGTERM'));

try {
  ttsServer = spawn(process.execPath, ['js_server.js'], {
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  forwardOutput(ttsServer.stdout, process.stdout);
  forwardOutput(ttsServer.stderr, process.stderr);

  console.log('Starting local Kokoro TTS server and waiting for model load…');
  await waitForTtsReady(ttsServer);

  electronApp = spawn(electronBinary, ['.'], {
    cwd: __dirname,
    stdio: 'inherit',
  });
  const electronExitCode = await new Promise((resolve, reject) => {
    electronApp.once('error', reject);
    electronApp.once('exit', (code, signal) => {
      if (signal && !stopping) {
        reject(new Error(`Electron exited due to signal ${signal}.`));
        return;
      }
      resolve(code ?? (stopping ? process.exitCode : 1));
    });
  });
  if (electronExitCode !== 0) process.exitCode = electronExitCode ?? 1;
} catch (error) {
  console.error(`[Startup] ${error.message}`);
  process.exitCode = 1;
} finally {
  stopAll();
}
