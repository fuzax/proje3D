const { app, BrowserWindow, desktopCapturer, ipcMain, session } = require("electron");
const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");

const protocols = new Set(["octoprint", "moonraker", "raw"]);
let window;
let desktopSources = new Map();
let activeDesktopSource;
let mouseBridge;
let mouseBridgeReady;
let wasAlwaysOnTop = false;

const mouseBridgeScript = `
$utf8 = New-Object System.Text.UTF8Encoding
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Proje3DMouseBridge {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X, Y; }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  static IntPtr lastTarget = IntPtr.Zero;
  static uint buttonState = 0;
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr extra);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr hWnd, POINT point, uint flags);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr hWnd, ref POINT point);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint message, UIntPtr wParam, IntPtr lParam);
  static IntPtr PackPoint(POINT point) {
    return (IntPtr)((point.Y & 0xFFFF) << 16 | (point.X & 0xFFFF));
  }
  static uint ButtonMask(string button) {
    return button == "right" ? 0x0002u : button == "middle" ? 0x0010u : 0x0001u;
  }
  static uint MouseMessage(string button, bool down) {
    if (button == "right") return down ? 0x0204u : 0x0205u;
    if (button == "middle") return down ? 0x0207u : 0x0208u;
    return down ? 0x0201u : 0x0202u;
  }
  public static void Release() {
    if (lastTarget != IntPtr.Zero) {
      PostMessage(lastTarget, 0x0202, UIntPtr.Zero, IntPtr.Zero);
      PostMessage(lastTarget, 0x0205, UIntPtr.Zero, IntPtr.Zero);
      PostMessage(lastTarget, 0x0208, UIntPtr.Zero, IntPtr.Zero);
    }
    buttonState = 0;
  }
  static IntPtr Find(string title) {
    IntPtr result = IntPtr.Zero;
    EnumWindows((hWnd, extra) => {
      if (!IsWindowVisible(hWnd)) return true;
      var text = new StringBuilder(1024);
      GetWindowText(hWnd, text, text.Capacity);
      if (String.Equals(text.ToString(), title, StringComparison.Ordinal)) {
        result = hWnd;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return result;
  }
  public static bool Send(string title, double x, double y, string action, string button, int wheel) {
    if (action == "release") {
      Release();
      return true;
    }
    IntPtr hWnd = Find(title);
    if (hWnd == IntPtr.Zero) return false;
    lastTarget = hWnd;
    if (action == "focus") return SetForegroundWindow(hWnd);
    RECT rect;
    if (!GetWindowRect(hWnd, out rect)) return false;
    int width = Math.Max(1, rect.Right - rect.Left);
    int height = Math.Max(1, rect.Bottom - rect.Top);
    POINT screenPoint = new POINT {
      X = rect.Left + Math.Min(width - 1, Math.Max(0, (int)(x * width))),
      Y = rect.Top + Math.Min(height - 1, Math.Max(0, (int)(y * height)))
    };
    POINT clientPoint = screenPoint;
    ScreenToClient(hWnd, ref clientPoint);
    IntPtr target = hWnd;
    for (int i = 0; i < 8; i++) {
      IntPtr child = ChildWindowFromPointEx(target, clientPoint, 0x0001 | 0x0002 | 0x0004);
      if (child == IntPtr.Zero || child == target) break;
      target = child;
      clientPoint = screenPoint;
      ScreenToClient(target, ref clientPoint);
    }
    if (clientPoint.X < 0 || clientPoint.Y < 0) return false;
    if (action == "move") return PostMessage(target, 0x0200, new UIntPtr(buttonState), PackPoint(clientPoint));
    if (action == "down") {
      buttonState |= ButtonMask(button);
      return PostMessage(target, MouseMessage(button, true), new UIntPtr(buttonState), PackPoint(clientPoint));
    }
    if (action == "up") {
      buttonState &= ~ButtonMask(button);
      return PostMessage(target, MouseMessage(button, false), new UIntPtr(buttonState), PackPoint(clientPoint));
    }
    if (action == "wheel") {
      long delta = ((long)(short)wheel << 16) | buttonState;
      return PostMessage(target, 0x020A, new UIntPtr(unchecked((ulong)delta)), PackPoint(screenPoint));
    }
    return true;
  }
}
"@
[Console]::Out.WriteLine("READY")
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $item = ConvertFrom-Json -InputObject $line
    $null = [Proje3DMouseBridge]::Send([string]$item.title, [double]$item.x, [double]$item.y, [string]$item.action, [string]$item.button, [int]$item.wheel)
  } catch {
    [Console]::Error.WriteLine($_.Exception.Message)
  }
}
`;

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
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    if (!activeDesktopSource) {
      callback({});
      return;
    }
    try {
      const sources = await listDesktopWindows();
      const source = sources.find((item) => item.id === activeDesktopSource.sourceId);
      callback(source ? { video: source } : {});
    } catch {
      callback({});
    }
  }, { useSystemPicker: false });
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("before-quit", stopMouseBridge);

function assertLocalRenderer(event) {
  if (!window || event.sender !== window.webContents) {
    throw new Error("Action non autorisée.");
  }
}

function listDesktopWindows() {
  return desktopCapturer.getSources({
    types: ["window"],
    thumbnailSize: { width: 1, height: 1 },
    fetchWindowIcons: false
  });
}

function startMouseBridge() {
  if (process.platform !== "win32") {
    throw new Error("Le contrôle à la souris du bureau est disponible dans la version Windows.");
  }
  if (mouseBridge && mouseBridgeReady) return mouseBridgeReady;

  const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", mouseBridgeScript], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"]
  });
  mouseBridge = child;
  let output = "";
  let errorOutput = "";
  let ready = false;
  let timeout;
  mouseBridgeReady = new Promise((resolve, reject) => {
    const fail = (error) => {
      if (ready) return;
      clearTimeout(timeout);
      ready = true;
      mouseBridgeReady = undefined;
      reject(error);
    };
    timeout = setTimeout(() => fail(new Error("Impossible de démarrer le contrôle de la souris.")), 10000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("READY")) {
        clearTimeout(timeout);
        ready = true;
        resolve();
      }
    });
    child.stderr.on("data", (chunk) => { errorOutput += chunk; });
    child.on("error", (error) => fail(new Error(`PowerShell n’a pas pu démarrer : ${error.message}`)));
    child.on("exit", (code) => {
      if (mouseBridge === child) {
        mouseBridge = undefined;
        mouseBridgeReady = undefined;
        activeDesktopSource = undefined;
      }
      if (!ready) fail(new Error(errorOutput.trim() || `Le contrôle s’est arrêté (code ${code}).`));
    });
  });
  return mouseBridgeReady;
}

function stopMouseBridge() {
  const child = mouseBridge;
  mouseBridge = undefined;
  mouseBridgeReady = undefined;
  activeDesktopSource = undefined;
  if (window && !window.isDestroyed() && !wasAlwaysOnTop) window.setAlwaysOnTop(false);
  wasAlwaysOnTop = false;
  if (!child || child.killed) return;
  try {
    child.stdin.write(`${JSON.stringify({ title: "", action: "release", x: 0, y: 0, button: "left", wheel: 0 })}\n`);
    child.stdin.end();
  } catch {
    child.kill();
  }
  const timer = setTimeout(() => child.kill(), 1000);
  child.once("exit", () => clearTimeout(timer));
}

ipcMain.handle("desktop:list-windows", async (event) => {
  assertLocalRenderer(event);
  const sources = await listDesktopWindows();
  desktopSources = new Map(
    sources
      .filter((source) => source.name && !source.name.includes("Proje3D Control"))
      .map((source) => [source.id, source.name])
  );
  return sources
    .filter((source) => desktopSources.has(source.id))
    .map(({ id, name }) => ({ id, name }));
});

ipcMain.handle("desktop:start", async (event, sourceId) => {
  assertLocalRenderer(event);
  const title = desktopSources.get(sourceId);
  if (!title) throw new Error("Fenêtre introuvable. Actualisez la liste et réessayez.");
  if (activeDesktopSource) throw new Error("Arrêtez d’abord le contrôle en cours.");
  await startMouseBridge();
  activeDesktopSource = { sourceId, title };
  wasAlwaysOnTop = window.isAlwaysOnTop();
  window.setAlwaysOnTop(true);
  if (!mouseBridge.stdin.write(`${JSON.stringify({ title, action: "focus", x: 0, y: 0, button: "left", wheel: 0 })}\n`)) {
    stopMouseBridge();
    throw new Error("Le contrôle de la souris ne répond pas.");
  }
  return { title };
});

ipcMain.handle("desktop:stop", (event) => {
  assertLocalRenderer(event);
  stopMouseBridge();
  return true;
});

ipcMain.handle("desktop:input", async (event, input) => {
  assertLocalRenderer(event);
  if (!activeDesktopSource || !mouseBridge || !mouseBridge.stdin.writable) {
    throw new Error("Le contrôle du bureau n’est pas actif.");
  }
  if (!input || !["move", "down", "up", "wheel"].includes(input.action)) {
    throw new Error("Action souris invalide.");
  }
  const x = Number(input.x);
  const y = Number(input.y);
  const button = input.button || "left";
  const wheel = Number(input.wheel || 0);
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1 ||
      !["left", "right", "middle"].includes(button) || !Number.isInteger(wheel) || Math.abs(wheel) > 1200) {
    throw new Error("Position ou action souris invalide.");
  }
  const message = {
    title: activeDesktopSource.title,
    x,
    y,
    action: input.action,
    button,
    wheel
  };
  if (!mouseBridge.stdin.write(`${JSON.stringify(message)}\n`)) {
    throw new Error("Le contrôle de la souris ne répond pas.");
  }
  return true;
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
