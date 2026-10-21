const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cartoonApp', {
  generateStory: (idea) => ipcRenderer.invoke('story:generate', idea),
  refineStory: (story, feedback) =>
    ipcRenderer.invoke('story:refine', { story, feedback }),
  render: (story) => ipcRenderer.invoke('cartoon:render', story),
  saveAs: (sourcePath) => ipcRenderer.invoke('cartoon:save-as', sourcePath),
  onProgress: (callback) => {
    if (typeof callback !== 'function') {
      throw new TypeError('Progress listener must be a function.');
    }
    const listener = (_event, update) => callback(update);
    ipcRenderer.on('cartoon:progress', listener);
    return () => ipcRenderer.removeListener('cartoon:progress', listener);
  },
  onComplete: (callback) => {
    if (typeof callback !== 'function') {
      throw new TypeError('Completion listener must be a function.');
    }
    const listener = (_event, result) => callback(result);
    ipcRenderer.on('cartoon:complete', listener);
    return () => ipcRenderer.removeListener('cartoon:complete', listener);
  },
});
