const $ = (selector) => document.querySelector(selector);
const stored = (() => {
  try { return { ...JSON.parse(localStorage.getItem("printer-config") || "{}"), apiKey: "" }; } catch { return {}; }
})();
const defaults = { protocol: "octoprint", host: "", port: 80, basePath: "", apiKey: "", https: false };
let config = { ...defaults, ...stored };
let selectedFile = null;
let toastTimer;

function persist() {
  config = {
    protocol: $("#protocol").value,
    host: $("#host").value.trim(),
    port: Number($("#port").value),
    basePath: $("#basepath").value.trim(),
    apiKey: $("#api-key").value,
    https: $("#https").checked
  };
  localStorage.setItem("printer-config", JSON.stringify({ ...config, apiKey: "" }));
  return config;
}

function loadForm() {
  $("#protocol").value = config.protocol;
  $("#host").value = config.host;
  $("#port").value = config.port;
  $("#basepath").value = config.basePath;
  $("#api-key").value = config.apiKey;
  $("#https").checked = Boolean(config.https);
  updateProtocolFields();
}

function updateProtocolFields() {
  const raw = $("#protocol").value === "raw";
  $("#basepath-wrap").hidden = raw;
  if ($("#protocol").value === "moonraker" && $("#port").value === "80") $("#port").value = "7125";
  if ($("#protocol").value === "octoprint" && $("#port").value === "7125") $("#port").value = "80";
}

function setConnection(connected, message) {
  $("#status-dot").className = `dot ${connected ? "connected" : "error"}`;
  $("#side-dot").className = `dot ${connected ? "connected" : "error"}`;
  $("#status-text").textContent = connected ? "Connecté" : "Non connecté";
  $("#side-status").textContent = connected ? "En ligne" : "Hors ligne";
  $("#connection-message").textContent = message;
}

function notify(message, error = false) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.style.borderColor = error ? "#ad5555" : "";
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
}

async function run(action, successMessage) {
  try {
    const result = await action();
    if (successMessage) notify(successMessage);
    return result;
  } catch (error) {
    notify(error.message || "Une erreur est survenue.", true);
    $("#console-output").textContent = error.message || String(error);
    return undefined;
  }
}

function tempValue(value) {
  if (typeof value === "number") return value;
  if (value && typeof value === "object") return value.actual ?? value.current ?? value.temperature;
  return undefined;
}

function updateTemps(status) {
  const octo = status?.temperature;
  const heaters = status?.result?.status || status;
  const hotend = octo?.tool0 || heaters?.extruder;
  const bed = octo?.bed || heaters?.heater_bed;
  const hotNow = tempValue(hotend?.actual ?? hotend);
  const hotTarget = tempValue(hotend?.target);
  const bedNow = tempValue(bed?.actual ?? bed);
  const bedTarget = tempValue(bed?.target);
  if (hotNow !== undefined) $("#hotend-now").textContent = Math.round(hotNow);
  if (hotTarget !== undefined) $("#hotend-target").textContent = Math.round(hotTarget);
  if (bedNow !== undefined) $("#bed-now").textContent = Math.round(bedNow);
  if (bedTarget !== undefined) $("#bed-target").textContent = Math.round(bedTarget);
  $("#last-update").textContent = `Mis à jour à ${new Date().toLocaleTimeString("fr-FR")}`;
}

async function refreshStatus() {
  const current = persist();
  const data = await window.printer.status(current);
  updateTemps(data);
  return data;
}

loadForm();

$("#protocol").addEventListener("change", () => { updateProtocolFields(); persist(); });
$("#connect").addEventListener("click", async () => {
  const current = persist();
  $("#connect").disabled = true;
  try {
    const result = await window.printer.test(current);
    setConnection(true, result.message);
    notify(result.message);
    await refreshStatus();
  } catch (error) {
    setConnection(false, error.message);
    notify(error.message, true);
  } finally {
    $("#connect").disabled = false;
  }
});

$("#step-size").addEventListener("change", () => { $("#z-value").textContent = `${$("#step-size").value} mm`; });
document.querySelectorAll("[data-command]").forEach((button) => {
  button.addEventListener("click", () => {
    const distance = $("#step-size").value;
    const length = Math.max(1, Math.min(100, Number($("#extrude-length").value) || 5));
    const command = button.dataset.command.replaceAll("{distance}", distance).replaceAll("{length}", String(length));
    run(async () => {
      const result = await window.printer.command(persist(), command);
      $("#console-output").textContent = typeof result === "string" ? result : JSON.stringify(result);
      return result;
    }, "Commande envoyée.");
  });
});

$("#send-gcode").addEventListener("click", async () => {
  const input = $("#gcode-input");
  if (!input.value.trim()) return;
  const command = input.value;
  const result = await run(() => window.printer.command(persist(), command), "G-code envoyé.");
  if (result !== undefined) $("#console-output").textContent = typeof result === "string" ? result : JSON.stringify(result);
  input.value = "";
});
$("#gcode-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter") $("#send-gcode").click();
});

document.querySelectorAll("[data-temp]").forEach((button) => {
  button.addEventListener("click", async () => {
    const isBed = button.dataset.temp === "bed";
    const input = isBed ? $("#bed-set") : $("#hotend-set");
    if (!input.value) return notify("Saisissez une température cible.", true);
    const target = Math.max(0, Math.min(isBed ? 130 : 300, Number(input.value)));
    const command = `${isBed ? "M140 S" : "M104 S"}${target}`;
    await run(() => window.printer.command(persist(), command), `Cible réglée à ${target} °C.`);
    await refreshStatus().catch(() => {});
  });
});

$("#refresh").addEventListener("click", () => run(refreshStatus, "Données actualisées."));
$("#refresh-text").addEventListener("click", () => run(refreshStatus, "Données actualisées."));

$("#gcode-file").addEventListener("change", (event) => {
  selectedFile = event.target.files?.[0] || null;
  $("#file-name").textContent = selectedFile?.name || "Aucun fichier sélectionné";
  $("#upload").disabled = !selectedFile;
  $("#start-file").disabled = !selectedFile;
});
$("#upload").addEventListener("click", async () => {
  if (!selectedFile) return;
  $("#upload").disabled = true;
  try {
    await window.printer.upload(persist(), selectedFile);
    notify("Fichier envoyé à l’imprimante.");
  } catch (error) {
    notify(error.message, true);
  } finally {
    $("#upload").disabled = false;
  }
});
$("#start-file").addEventListener("click", async () => {
  if (!selectedFile) return;
  await run(() => window.printer.startUploaded(persist(), selectedFile.name), "Impression démarrée.");
});
document.querySelectorAll("[data-job]").forEach((button) => {
  button.addEventListener("click", () => {
    const action = button.dataset.job;
    if (action === "cancel" && !confirm("Annuler l’impression en cours ?")) return;
    run(() => window.printer.job(persist(), action), "Action envoyée à l’imprimante.");
  });
});
