const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("printer", {
  test: (config) => ipcRenderer.invoke("printer:test", config),
  command: (config, command) => ipcRenderer.invoke("printer:command", { config, command }),
  status: (config) => ipcRenderer.invoke("printer:status", config),
  job: (config, action) => ipcRenderer.invoke("printer:job", { config, action }),
  upload: async (config, file) =>
    ipcRenderer.invoke("printer:upload", {
      config,
      name: file.name,
      bytes: await file.arrayBuffer()
    }),
  startUploaded: (config, name) => ipcRenderer.invoke("printer:start-uploaded", { config, name })
});
