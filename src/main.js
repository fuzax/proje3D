const { app, BrowserWindow, ipcMain } = require("electron");
const net = require("node:net");
const path = require("node:path");

const protocols = new Set(["octoprint", "moonraker", "raw"]);
let window;

function createWindow() {
  window = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 1050,
    minHeight: 720,
    backgroundColor: "#0b1118",
    title: "Proje3D Control",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  window.loadFile(path.join(__dirname, "index.html"));
}

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

function validateConfig(config) {
  if (!config || !protocols.has(config.protocol)) {
    throw new Error("Choisissez un protocole de connexion valide.");
  }
  const host = String(config.host || "").trim();
  if (!host || /[\s/\\]/.test(host)) {
    throw new Error("Saisissez une adresse IP ou un nom d’hôte valide.");
  }
  const port = Number(config.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Le port doit être compris entre 1 et 65535.");
  }
  return { ...config, host, port };
}

function baseUrl(config) {
  const scheme = config.https ? "https" : "http";
  const prefix = String(config.basePath || "").replace(/^\/+|\/+$/g, "");
  return `${scheme}://${config.host}:${config.port}${prefix ? `/${prefix}` : ""}`;
}

async function httpRequest(config, route, options = {}) {
  const headers = { ...options.headers };
  if (config.apiKey) headers["X-Api-Key"] = config.apiKey;
  const response = await fetch(`${baseUrl(config)}${route}`, {
    ...options,
    headers,
    signal: AbortSignal.timeout(12000)
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = text;
  }
  if (!response.ok) {
    const reason = typeof data === "object" ? data?.error || data?.message : data;
    throw new Error(`Erreur HTTP ${response.status}${reason ? ` : ${reason}` : ""}`);
  }
  return data;
}

function rawRequest(config, command, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: config.host, port: config.port });
    let response = "";
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(response.trim() || "Connexion établie.");
    };

    socket.setEncoding("utf8");
    socket.setTimeout(timeout);
    socket.on("connect", () => socket.write(`${command.trim()}\n`));
    socket.on("data", (chunk) => {
      response += chunk;
      if (response.includes("\n") || response.length > 2000) finish();
    });
    socket.on("timeout", () => finish());
    socket.on("error", (error) => finish(new Error(`Connexion TCP impossible : ${error.message}`)));
    socket.on("close", () => finish());
    setTimeout(() => finish(), timeout + 250).unref();
  });
}

async function sendGcode(config, command) {
  const script = String(command || "").trim();
  if (!script || script.length > 2000 || /[\0]/.test(script)) {
    throw new Error("La commande G-code est vide ou invalide.");
  }
  if (config.protocol === "raw") return rawRequest(config, script);
  if (config.protocol === "octoprint") {
    return httpRequest(config, "/api/printer/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commands: script.split(/\r?\n/).filter(Boolean) })
    });
  }
  return httpRequest(config, "/printer/gcode/script", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ script })
  });
}

ipcMain.handle("printer:test", async (_event, input) => {
  const config = validateConfig(input);
  if (config.protocol === "raw") {
    const response = await rawRequest(config, "M115");
    return { connected: true, message: response };
  }
  const route = config.protocol === "octoprint" ? "/api/version" : "/server/info";
  const result = await httpRequest(config, route);
  const version = result?.server || result?.text || result?.api || result?.version;
  return { connected: true, message: version ? `Connecté · ${version}` : "Connexion établie." };
});

ipcMain.handle("printer:command", async (_event, input) => {
  const config = validateConfig(input.config);
  return sendGcode(config, input.command);
});

ipcMain.handle("printer:status", async (_event, input) => {
  const config = validateConfig(input);
  if (config.protocol === "raw") {
    return { response: await rawRequest(config, "M105") };
  }
  if (config.protocol === "octoprint") {
    return httpRequest(config, "/api/printer", { headers: { Accept: "application/json" } });
  }
  const result = await httpRequest(config, "/printer/objects/query?extruder&heater_bed&print_stats");
  return result?.result?.status || result;
});

ipcMain.handle("printer:job", async (_event, input) => {
  const config = validateConfig(input.config);
  const action = String(input.action || "");
  if (config.protocol === "raw") {
    const commands = { resume: "M24", pause: "M25", cancel: "M524" };
    if (!commands[action]) throw new Error("Action d’impression non prise en charge.");
    return sendGcode(config, commands[action]);
  }
  if (config.protocol === "octoprint") {
    const routes = {
      resume: ["/api/job", { command: "pause", action: "resume" }],
      pause: ["/api/job", { command: "pause", action: "pause" }],
      cancel: ["/api/job", { command: "cancel" }]
    };
    const entry = routes[action];
    if (!entry) throw new Error("Action d’impression non reconnue.");
    return httpRequest(config, entry[0], {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(entry[1])
    });
  }
  const endpoints = {
    resume: "/printer/print/resume",
    pause: "/printer/print/pause",
    cancel: "/printer/print/cancel"
  };
  const route = endpoints[action];
  if (!route) throw new Error("Action d’impression non reconnue.");
  return httpRequest(config, route, { method: "POST" });
});

ipcMain.handle("printer:upload", async (_event, input) => {
  const config = validateConfig(input.config);
  if (config.protocol === "raw") {
    throw new Error("L’envoi de fichier nécessite OctoPrint ou Moonraker. En TCP brut, chargez le fichier autrement.");
  }
  const name = String(input.name || "").split(/[\\/]/).pop();
  const bytes = Buffer.from(input.bytes || []);
  if (!/\.(gcode|gco|g)$/i.test(name) || bytes.length === 0 || bytes.length > 200 * 1024 * 1024) {
    throw new Error("Sélectionnez un fichier G-code non vide de moins de 200 Mo.");
  }

  const form = new FormData();
  form.append("file", new Blob([bytes]), name);
  if (config.protocol === "octoprint") {
    const uploaded = await httpRequest(config, "/api/files/local", {
      method: "POST",
      body: form
    });
    return uploaded;
  }
  return httpRequest(config, "/server/files/upload?root=gcodes", {
    method: "POST",
    body: form
  });
});

ipcMain.handle("printer:start-uploaded", async (_event, input) => {
  const config = validateConfig(input.config);
  const name = String(input.name || "").split(/[\\/]/).pop();
  if (config.protocol === "raw") throw new Error("Le démarrage d’un fichier n’est pas disponible en TCP brut.");
  if (config.protocol === "octoprint") {
    return httpRequest(config, `/api/files/local/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: "select", filename: name, print: true })
    });
  }
  return httpRequest(config, `/printer/print/start?filename=${encodeURIComponent(name)}`, { method: "POST" });
});
