const form = document.querySelector('#idea-form');
const ideaInput = document.querySelector('#idea');
const previewButton = document.querySelector('#preview-button');
const refineForm = document.querySelector('#refine-form');
const feedbackInput = document.querySelector('#feedback');
const updateButton = document.querySelector('#update-button');
const renderButton = document.querySelector('#render-button');
const screenplay = document.querySelector('#screenplay');
const previewSection = document.querySelector('#preview-section');
const progress = document.querySelector('#progress');
const progressBar = document.querySelector('#progress-bar');
const statusText = document.querySelector('#status-text');
const video = document.querySelector('#result-video');
const saveButton = document.querySelector('#save-button');
const errorBanner = document.querySelector('#error-banner');

let story = null;
let finishedVideoPath = null;
let busy = false;

function setBusy(value) {
  busy = value;
  previewButton.disabled = value;
  ideaInput.disabled = value;
  updateButton.disabled = value || !story;
  feedbackInput.disabled = value;
  renderButton.disabled = value || !story;
}

function showError(message) {
  errorBanner.classList.remove('warning');
  errorBanner.textContent = message;
  errorBanner.hidden = false;
}

function showWarning(message) {
  errorBanner.classList.add('warning');
  errorBanner.textContent = message;
  errorBanner.hidden = false;
}

function clearError() {
  errorBanner.classList.remove('warning');
  errorBanner.textContent = '';
  errorBanner.hidden = true;
}

function renderPreview(nextStory) {
  story = nextStory;
  screenplay.replaceChildren();

  const title = document.createElement('h3');
  title.className = 'story-title';
  title.textContent = story.title;
  screenplay.append(title);

  const promptCard = document.createElement('article');
  promptCard.className = 'scene-card';
  const promptHeading = document.createElement('h4');
  promptHeading.textContent = 'Master Screenplay Prompt';
  const prompt = document.createElement('p');
  prompt.className = 'master-prompt';
  prompt.textContent = story.master_prompt;
  promptCard.append(promptHeading, prompt);

  screenplay.append(promptCard);

  story.storyboard.forEach((scene) => {
    const card = document.createElement('article');
    card.className = 'scene-card';
    const heading = document.createElement('h4');
    heading.textContent = `Scene ${scene.scene_number}`;
    const visual = document.createElement('p');
    visual.className = 'master-prompt';
    visual.textContent = scene.visual_prompt;
    const dialogue = document.createElement('p');
    dialogue.className = 'scene-dialogue';
    dialogue.textContent = `“${scene.dialogue}”`;
    card.append(heading, visual, dialogue);
    screenplay.append(card);
  });

  previewSection.hidden = false;
  renderButton.disabled = busy;
  updateButton.disabled = busy;
}

function updateProgress(update) {
  if (!update || typeof update.message !== 'string') return;
  statusText.textContent = update.message;
  if (Number.isFinite(update.percent)) {
    progressBar.value = Math.max(0, Math.min(100, update.percent));
  }
  progress.hidden = false;
}

function loadCompletedVideo(result) {
  if (!result || typeof result.path !== 'string' || typeof result.url !== 'string') {
    return;
  }
  finishedVideoPath = result.path;
  video.src = result.url;
  video.load();
  saveButton.disabled = false;
  if (result.warnings?.length) {
    showWarning(result.warnings.join('\n'));
  } else {
    clearError();
  }
}

window.cartoonApp.onProgress(updateProgress);
window.cartoonApp.onComplete(loadCompletedVideo);

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError();
  setBusy(true);
  video.pause();
  video.removeAttribute('src');
  saveButton.disabled = true;
  finishedVideoPath = null;
  previewSection.hidden = true;
  progressBar.value = 0;
  statusText.textContent = 'Connecting to Ollama on this Mac…';
  progress.hidden = false;

  try {
    renderPreview(await window.cartoonApp.generateStory(ideaInput.value));
  } catch (error) {
    showError(error.message);
  } finally {
    setBusy(false);
  }
});

refineForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!story || busy) return;
  clearError();
  setBusy(true);

  try {
    renderPreview(
      await window.cartoonApp.refineStory(story, feedbackInput.value),
    );
    feedbackInput.value = '';
  } catch (error) {
    showError(error.message);
  } finally {
    setBusy(false);
  }
});

renderButton.addEventListener('click', async () => {
  if (!story || busy) return;
  clearError();
  setBusy(true);
  renderButton.textContent = 'Rendering…';
  saveButton.disabled = true;

  try {
    const result = await window.cartoonApp.render(story);
    loadCompletedVideo(result);
  } catch (error) {
    showError(error.message);
  } finally {
    setBusy(false);
    renderButton.textContent = 'Render Cartoon';
  }
});

saveButton.addEventListener('click', async () => {
  if (!finishedVideoPath) return;
  clearError();
  saveButton.disabled = true;
  try {
    const result = await window.cartoonApp.saveAs(finishedVideoPath);
    if (!result.canceled) {
      statusText.textContent = `Saved to ${result.path}`;
    }
  } catch (error) {
    showError(error.message);
  } finally {
    saveButton.disabled = !finishedVideoPath;
  }
});
